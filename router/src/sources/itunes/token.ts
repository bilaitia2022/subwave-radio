// Apple Music developer token: ES256 JWT signed with the operator's MusicKit .p8 key.
// Copied and adapted from Radio_AI's plugins/apple-music/src/applemusic.token.ts.

import { createSign } from 'node:crypto';

export const TOKEN_LIFETIME_S = 15_552_000;
export const TOKEN_SKEW_MS = 60 * 60_000;

export interface DeveloperKey {
  teamId: string;
  keyId: string;
  privateKey: string;
}

export interface MintedToken {
  token: string;
  expiresAt: number;
}

const base64url = (value: Buffer | string): string => Buffer.from(value).toString('base64url');

/**
 * Reconstruct valid 64-char PEM lines if newlines were escaped (`\n`) or
 * collapsed to spaces when pasted into a single-line password input.
 */
export function normalizePrivateKey(raw: string): string {
  const unescaped = raw.replace(/\\n/g, '\n').trim();
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(unescaped);
  if (!match) return unescaped;
  const header = match[1]!;
  const body = match[2]!.replace(/\s+/g, '');
  const lines = body.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${header}-----\n${lines.join('\n')}\n-----END ${header}-----\n`;
}

export function signDeveloperToken(key: DeveloperKey, nowMs: number = Date.now()): MintedToken {
  const issuedAt = Math.floor(nowMs / 1000);
  const expiry = issuedAt + TOKEN_LIFETIME_S;

  const header = base64url(JSON.stringify({ alg: 'ES256', kid: key.keyId.trim(), typ: 'JWT' }));
  const payload = base64url(JSON.stringify({ iss: key.teamId.trim(), iat: issuedAt, exp: expiry }));
  const signing = `${header}.${payload}`;

  // ieee-p1363 is required: DER signatures are rejected by Apple with HTTP 401.
  const pem = normalizePrivateKey(key.privateKey);
  const signature = createSign('SHA256').update(signing).sign({ key: pem, dsaEncoding: 'ieee-p1363' });

  return { token: `${signing}.${signature.toString('base64url')}`, expiresAt: expiry * 1000 };
}

export class DeveloperTokenSource {
  private minted: MintedToken | undefined;

  constructor(
    private readonly key: DeveloperKey,
    private readonly now: () => number = Date.now,
  ) {}

  get(): string {
    const now = this.now();
    if (this.minted === undefined || this.minted.expiresAt - TOKEN_SKEW_MS <= now) {
      this.minted = signDeveloperToken(this.key, now);
    }
    return this.minted.token;
  }
}
