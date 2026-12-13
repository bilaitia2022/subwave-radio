import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import type { Writable } from 'node:stream';
import { config } from '../config.js';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TICKET_TTL_MS = 60_000;
const TICKETS = new Map<string, number>();

let cachedSourcePassword: string | null = null;
let activeSession: {
  socket: Duplex;
  ffmpeg: ChildProcessByStdio<Writable, null, NodeJS.ReadableStream>;
  cleanup: (reason?: string) => void;
} | null = null;

/** Resolve the shared Icecast/Harbor source password from env or state/icecast-secrets.env. */
export async function resolveSourcePassword(): Promise<string | null> {
  if (process.env.ICECAST_SOURCE_PASSWORD) return process.env.ICECAST_SOURCE_PASSWORD;
  if (cachedSourcePassword) return cachedSourcePassword;
  try {
    const raw = await readFile(join(config.stateRoot, 'icecast-secrets.env'), 'utf8');
    const m = raw.match(/^ICECAST_SOURCE_PASSWORD=(.*)$/m);
    if (m) {
      cachedSourcePassword = m[1].trim().replace(/^["']|["']$/g, '');
      return cachedSourcePassword;
    }
  } catch {
    /* file absent until broadcast boots */
  }
  return null;
}

/** Mint a short-lived single-use ticket authorizing one live mic WebSocket upgrade. */
export function createLiveMixerTicket(): { ticket: string; expiresInMs: number } {
  const now = Date.now();
  for (const [k, exp] of TICKETS) {
    if (exp <= now) TICKETS.delete(k);
  }
  const ticket = randomBytes(24).toString('hex');
  TICKETS.set(ticket, now + TICKET_TTL_MS);
  return { ticket, expiresInMs: TICKET_TTL_MS };
}

function consumeTicket(ticket: string | null): boolean {
  if (!ticket) return false;
  const now = Date.now();
  const exp = TICKETS.get(ticket);
  TICKETS.delete(ticket);
  return typeof exp === 'number' && exp > now;
}

export function isLiveMixerActive(): boolean {
  return activeSession !== null;
}

function sendControlFrame(socket: Duplex, opcode: number, payload: Buffer = Buffer.alloc(0)): void {
  if (socket.destroyed || !socket.writable) return;
  const len = Math.min(payload.length, 125);
  const frame = Buffer.allocUnsafe(2 + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  frame[1] = len;
  payload.copy(frame, 2, 0, len);
  try {
    socket.write(frame);
  } catch {
    /* ignore write after close */
  }
}

function rejectUpgrade(socket: Duplex, status = 401, reason = 'Unauthorized'): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
  } catch {
    /* ignore */
  }
  try {
    socket.destroy();
  } catch {
    /* ignore */
  }
}

/** Attach the `/dj/mixer/live` RFC 6455 binary WebSocket handler to the HTTP server. */
export function attachLiveMixerWebSocket(server: Server): void {
  server.on('upgrade', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const rawUrl = req.url || '/';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl, 'http://localhost');
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    if (parsedUrl.pathname !== '/dj/mixer/live') {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const wsKey = req.headers['sec-websocket-key'];
    const ticket = parsedUrl.searchParams.get('ticket');
    if (typeof wsKey !== 'string' || !wsKey || !consumeTicket(ticket)) {
      rejectUpgrade(socket, 401, 'Unauthorized');
      return;
    }

    const password = await resolveSourcePassword();
    if (!password) {
      rejectUpgrade(socket, 503, 'Broadcast password unavailable');
      return;
    }

    const rawRate = Number(parsedUrl.searchParams.get('sampleRate') || '44100');
    const sampleRate = Number.isFinite(rawRate) && rawRate >= 8000 && rawRate <= 192000
      ? Math.round(rawRate)
      : 44100;

    // Tear down any previous live mic session before accepting the new one.
    if (activeSession) {
      activeSession.cleanup('replaced by newer live mixer session');
    }

    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n`
      + '\r\n',
    );

    const harborHost = process.env.LIQUIDSOAP_HOST || 'broadcast';
    const ff = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'warning',
        '-f',
        's16le',
        '-ar',
        String(sampleRate),
        '-ac',
        '2',
        '-i',
        'pipe:0',
        '-f',
        'mp3',
        '-c:a',
        'libmp3lame',
        '-ar',
        '44100',
        '-ac',
        '2',
        '-b:a',
        '192k',
        '-write_xing',
        '0',
        '-flush_packets',
        '1',
        '-content_type',
        'audio/mpeg',
        '-legacy_icecast',
        '1',
        `icecast://source:${password}@${harborHost}:8005/live-mic`,
      ],
      { stdio: ['pipe', 'ignore', 'pipe'] },
    );

    let closed = false;
    let buffer: Buffer = head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);

    const cleanup = (reason?: string) => {
      if (closed) return;
      closed = true;
      if (activeSession?.socket === socket) activeSession = null;
      if (reason) console.log(`[mixer-live] closed (${reason})`);
      try {
        ff.stdin.end();
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        if (!ff.killed && ff.exitCode === null) {
          try {
            ff.kill('SIGTERM');
          } catch {
            /* ignore */
          }
        }
      }, 300);
      if (!socket.destroyed) {
        try {
          socket.destroy();
        } catch {
          /* ignore */
        }
      }
    };

    const session = { socket, ffmpeg: ff, cleanup };
    activeSession = session;
    console.log(`[mixer-live] streaming browser mix (${sampleRate} Hz stereo PCM) -> harbor /live-mic`);

    ff.stderr.on('data', (chunk: Buffer) => {
      const msg = chunk.toString().trim();
      if (msg) console.warn(`[mixer-live:ffmpeg] ${msg}`);
    });
    ff.on('error', err => {
      console.error(`[mixer-live] ffmpeg error: ${err.message}`);
      cleanup('ffmpeg error');
    });
    ff.on('exit', (code, signal) => {
      cleanup(`ffmpeg exited (${code ?? signal ?? 'unknown'})`);
    });
    ff.stdin.on('error', () => {
      /* handled by ffmpeg exit */
    });

    const parseFrames = () => {
      while (buffer.length >= 2 && !closed) {
        const b0 = buffer[0];
        const b1 = buffer[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          const bigLen = buffer.readBigUInt64BE(2);
          if (bigLen > BigInt(1024 * 1024)) {
            cleanup('frame too large');
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;

        const framePayload = Buffer.allocUnsafe(payloadLen);
        if (masked) {
          const mask = buffer.subarray(offset, offset + 4);
          const dataStart = offset + 4;
          for (let i = 0; i < payloadLen; i++) {
            framePayload[i] = buffer[dataStart + i] ^ mask[i & 3];
          }
        } else {
          buffer.copy(framePayload, 0, offset, offset + payloadLen);
        }
        buffer = buffer.subarray(offset + maskLen + payloadLen);

        if (opcode === 0x8) {
          sendControlFrame(socket, 0x8);
          cleanup('client close');
          return;
        }
        if (opcode === 0x9) {
          sendControlFrame(socket, 0xA, framePayload);
          continue;
        }
        if (opcode === 0x2 || opcode === 0x0) {
          if (framePayload.length > 0 && ff.stdin.writable) {
            ff.stdin.write(framePayload);
          }
        }
      }
    };

    if (buffer.length > 0) parseFrames();

    socket.on('data', (chunk: Buffer) => {
      buffer = buffer.length > 0 ? Buffer.concat([buffer, chunk]) : chunk;
      parseFrames();
    });
    socket.on('close', () => cleanup('socket closed'));
    socket.on('error', err => cleanup(`socket error: ${err.message}`));
  });
}
