'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Headphones,
  Mic,
  MicOff,
  Pin,
  PinOff,
  Radio,
  RefreshCw,
  SlidersVertical,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { useAdminMutation, useAdminQuery, type AdminFetch } from '../../lib/admin-query';
import { cn } from '../../lib/cn';
import { errorMessage, notify } from '../../lib/notify';
import { createMixerSession, fetchMixerStatus, mixerKeys, setMixerOutputVolume, type MixerStatus } from './mixer/queries';

interface AudioDeviceItem {
  deviceId: string;
  label: string;
}

interface MicChannelNodes {
  deviceId: string;
  stream: MediaStream;
  source: MediaStreamAudioSourceNode;
  gainNode: GainNode;
  analyser: AnalyserNode;
}

function computeRmsLevel(analyser: AnalyserNode | null, scratch: Uint8Array<ArrayBuffer>): number {
  if (!analyser) return 0;
  analyser.getByteTimeDomainData(scratch);
  let sum = 0;
  for (let i = 0; i < scratch.length; i++) {
    const v = ((scratch[i] ?? 128) - 128) / 128;
    sum += v * v;
  }
  const rms = Math.sqrt(sum / scratch.length);
  return Math.min(100, Math.round(rms * 240));
}

function formatGainPct(gain: number): string {
  return `${Math.round(gain * 100)}%`;
}

function mixerWsUrl(wsPath: string, ticket: string, sampleRate: number): string {
  const apiBase = (process.env.NEXT_PUBLIC_API_URL as string | undefined) || '/api';
  const cleanPath = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  if (/^https?:\/\//i.test(apiBase)) {
    const url = new URL(`${apiBase.replace(/\/$/, '')}${cleanPath}`);
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    url.searchParams.set('ticket', ticket);
    url.searchParams.set('sampleRate', String(sampleRate));
    return url.toString();
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const prefix = apiBase.startsWith('/') ? apiBase.replace(/\/$/, '') : `/${apiBase.replace(/\/$/, '')}`;
  return `${proto}//${window.location.host}${prefix}${cleanPath}?ticket=${encodeURIComponent(ticket)}&sampleRate=${sampleRate}`;
}

export default function FloatingMixer({ adminFetch }: { adminFetch: AdminFetch }) {
  const [hovered, setHovered] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const hideTimerRef = useRef<number | null>(null);

  const [devices, setDevices] = useState<AudioDeviceItem[]>([]);
  const [scanningMics, setScanningMics] = useState(false);

  // Channel 1: SubWave output gain (0..1.5, synced with broadcast/controller)
  const [ch1GainOverride, setCh1GainOverride] = useState<number | null>(null);
  const [ch1RestoreGain, setCh1RestoreGain] = useState(1);
  const [autoDuck, setAutoDuck] = useState(true);
  const preDuckGainRef = useRef<number | null>(null);

  // Channel 2 & 3: Real USB / Webcam mics
  const [mic2DeviceId, setMic2DeviceId] = useState('');
  const [mic2Gain, setMic2Gain] = useState(1);
  const [mic2Muted, setMic2Muted] = useState(false);

  const [mic3DeviceId, setMic3DeviceId] = useState('');
  const [mic3Gain, setMic3Gain] = useState(1);
  const [mic3Muted, setMic3Muted] = useState(false);

  // Live Broadcast + Local Cue Monitor
  const [onAir, setOnAir] = useState(false);
  const [connecting, setConnecting] = useState(false);
  const [monitoring, setMonitoring] = useState(false);
  const [monitorMics, setMonitorMics] = useState(false);

  const statusQuery = useAdminQuery<MixerStatus>({
    key: mixerKeys.status(),
    adminFetch,
    refetchInterval: () => (onAir || hovered || pinned ? 4_000 : 12_000),
    request: fetchMixerStatus,
  });

  const volumeMutation = useAdminMutation<{ ok: boolean; subwaveGain: number }, number>({
    adminFetch,
    toastOnError: true,
    request: setMixerOutputVolume,
  });

  const sessionMutation = useAdminMutation({
    adminFetch,
    toastOnError: false,
    request: (_vars: void, fetcher) => createMixerSession(fetcher),
  });

  const ch1Gain = ch1GainOverride ?? statusQuery.data?.subwaveGain ?? 1;
  const ch1Muted = ch1Gain <= 0.001;

  const volTimerRef = useRef<number | null>(null);
  const volumeMutateRef = useRef(volumeMutation.mutateAsync);
  useEffect(() => {
    volumeMutateRef.current = volumeMutation.mutateAsync;
  }, [volumeMutation.mutateAsync]);

  const sendSubwaveGain = useCallback((gain: number, immediate = false) => {
    const clamped = Math.max(0, Math.min(1.5, gain));
    if (volTimerRef.current != null) {
      window.clearTimeout(volTimerRef.current);
      volTimerRef.current = null;
    }
    if (immediate) {
      void volumeMutateRef.current(clamped).catch(() => {});
      return;
    }
    volTimerRef.current = window.setTimeout(() => {
      volTimerRef.current = null;
      void volumeMutateRef.current(clamped).catch(() => {});
    }, 75);
  }, []);

  // AudioContext + mixer graph refs
  const audioCtxRef = useRef<AudioContext | null>(null);
  const mixBusRef = useRef<GainNode | null>(null);
  const limiterRef = useRef<DynamicsCompressorNode | null>(null);
  const micMonitorGainRef = useRef<GainNode | null>(null);
  const workletNodeRef = useRef<AudioNode | null>(null);
  const workletLoadedRef = useRef(false);
  const mic2NodesRef = useRef<MicChannelNodes | null>(null);
  const mic3NodesRef = useRef<MicChannelNodes | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  // Monitor audio element for Channel 1 VU + headphone cue
  const monitorAudioRef = useRef<HTMLAudioElement | null>(null);
  const monitorAnalyserRef = useRef<AnalyserNode | null>(null);
  const monitorGainNodeRef = useRef<GainNode | null>(null);

  // Live VU meter refs (60fps DOM width/height updates without React re-render overhead)
  const vu1Ref = useRef<HTMLDivElement | null>(null);
  const vu2Ref = useRef<HTMLDivElement | null>(null);
  const vu3Ref = useRef<HTMLDivElement | null>(null);

  const ensureAudioGraph = useCallback(async (): Promise<AudioContext> => {
    if (!audioCtxRef.current || audioCtxRef.current.state === 'closed') {
      const AC = window.AudioContext || (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AC) throw new Error('Web Audio API is not supported in this browser');
      const ctx = new AC({ sampleRate: 44100 });
      const mixBus = ctx.createGain();
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = -2;
      limiter.ratio.value = 12;
      limiter.attack.value = 0.003;
      limiter.release.value = 0.12;
      const micMonitorGain = ctx.createGain();
      micMonitorGain.gain.value = 0;

      mixBus.connect(limiter);
      limiter.connect(micMonitorGain);
      micMonitorGain.connect(ctx.destination);

      audioCtxRef.current = ctx;
      mixBusRef.current = mixBus;
      limiterRef.current = limiter;
      micMonitorGainRef.current = micMonitorGain;
      workletLoadedRef.current = false;
    }
    if (audioCtxRef.current.state === 'suspended') {
      await audioCtxRef.current.resume();
    }
    return audioCtxRef.current;
  }, []);

  const refreshDevices = useCallback(async (promptPermission = false) => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    if (promptPermission) setScanningMics(true);
    try {
      if (promptPermission && navigator.mediaDevices.getUserMedia) {
        const temp = await navigator.mediaDevices.getUserMedia({ audio: true });
        for (const t of temp.getTracks()) t.stop();
      }
      const list = await navigator.mediaDevices.enumerateDevices();
      const inputs = list
        .filter(d => d.kind === 'audioinput')
        .map((d, idx) => ({
          deviceId: d.deviceId,
          label: d.label || `USB / Audio Input ${idx + 1}`,
        }));
      setDevices(inputs);
    } catch (err) {
      if (promptPermission) notify.err(`mic access: ${errorMessage(err)}`);
    } finally {
      if (promptPermission) setScanningMics(false);
    }
  }, []);

  useEffect(() => {
    void refreshDevices(false);
    const md = navigator.mediaDevices;
    if (!md?.addEventListener) return;
    const onChange = () => void refreshDevices(false);
    md.addEventListener('devicechange', onChange);
    return () => md.removeEventListener('devicechange', onChange);
  }, [refreshDevices]);

  const detachMic = useCallback((slot: 2 | 3) => {
    const ref = slot === 2 ? mic2NodesRef : mic3NodesRef;
    const prev = ref.current;
    if (!prev) return;
    try {
      prev.source.disconnect();
      prev.gainNode.disconnect();
      prev.analyser.disconnect();
    } catch {
      /* ignore */
    }
    for (const track of prev.stream.getTracks()) track.stop();
    ref.current = null;
  }, []);

  const bindMic = useCallback(
    async (slot: 2 | 3, deviceId: string, gainValue: number, muted: boolean) => {
      const ref = slot === 2 ? mic2NodesRef : mic3NodesRef;
      if (!deviceId) {
        detachMic(slot);
        return;
      }
      if (ref.current?.deviceId === deviceId) {
        ref.current.gainNode.gain.value = muted ? 0 : gainValue;
        return;
      }
      detachMic(slot);
      try {
        const ctx = await ensureAudioGraph();
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            deviceId: { exact: deviceId },
            echoCancellation: false,
            noiseSuppression: true,
            autoGainControl: false,
          },
        });
        const source = ctx.createMediaStreamSource(stream);
        const gainNode = ctx.createGain();
        gainNode.gain.value = muted ? 0 : gainValue;
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;

        source.connect(gainNode);
        gainNode.connect(analyser);
        if (mixBusRef.current) gainNode.connect(mixBusRef.current);

        ref.current = { deviceId, stream, source, gainNode, analyser };
        await refreshDevices(false);
      } catch (err) {
        notify.err(`Channel ${slot} mic: ${errorMessage(err)}`);
        if (slot === 2) setMic2DeviceId('');
        else setMic3DeviceId('');
      }
    },
    [detachMic, ensureAudioGraph, refreshDevices],
  );

  useEffect(() => {
    void bindMic(2, mic2DeviceId, mic2Gain, mic2Muted);
  }, [bindMic, mic2DeviceId, mic2Gain, mic2Muted]);

  useEffect(() => {
    void bindMic(3, mic3DeviceId, mic3Gain, mic3Muted);
  }, [bindMic, mic3DeviceId, mic3Gain, mic3Muted]);

  // Update self-monitor gain for mics cleanly
  useEffect(() => {
    if (micMonitorGainRef.current) {
      micMonitorGainRef.current.gain.value = monitorMics ? 0.85 : 0;
    }
  }, [monitorMics]);

  // Handle Ch1 Monitor audio element & analyser
  const toggleMonitor = useCallback(async () => {
    if (monitoring) {
      if (monitorAudioRef.current) {
        monitorAudioRef.current.pause();
        monitorAudioRef.current.src = '';
      }
      setMonitoring(false);
      return;
    }
    try {
      const ctx = await ensureAudioGraph();
      let audio = monitorAudioRef.current;
      if (!audio) {
        audio = new Audio();
        audio.preload = 'none';
        monitorAudioRef.current = audio;
        const source = ctx.createMediaElementSource(audio);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        const monGain = ctx.createGain();
        monGain.gain.value = 0.85;
        source.connect(analyser);
        analyser.connect(monGain);
        monGain.connect(ctx.destination);
        monitorAnalyserRef.current = analyser;
        monitorGainNodeRef.current = monGain;
      }
      audio.src = `/stream.mp3?t=${Date.now()}`;
      await audio.play();
      setMonitoring(true);
    } catch (err) {
      notify.err(`monitor: ${errorMessage(err)}`);
    }
  }, [ensureAudioGraph, monitoring]);

  // Stop live broadcast session cleanly
  const stopLiveBroadcast = useCallback(() => {
    const node = workletNodeRef.current;
    if (node) {
      if ('onaudioprocess' in node) {
        (node as ScriptProcessorNode).onaudioprocess = null;
      }
      try {
        limiterRef.current?.disconnect(node);
        node.disconnect();
      } catch {
        /* ignore */
      }
      workletNodeRef.current = null;
    }
    if (wsRef.current) {
      try {
        wsRef.current.close();
      } catch {
        /* ignore */
      }
      wsRef.current = null;
    }
    setOnAir(false);
    const restore = preDuckGainRef.current;
    preDuckGainRef.current = null;
    if (restore != null) {
      setCh1GainOverride(restore);
      sendSubwaveGain(restore, true);
    }
  }, [sendSubwaveGain]);

  const startLiveBroadcast = useCallback(async () => {
    if (onAir || connecting) return;
    setConnecting(true);
    try {
      // Ensure at least one physical mic is active or prompt to unlock/bind the first USB mic
      if (!mic2DeviceId && !mic3DeviceId) {
        await refreshDevices(true);
        const list = await navigator.mediaDevices.enumerateDevices();
        const firstMic = list.find(d => d.kind === 'audioinput');
        if (!firstMic) {
          throw new Error('No USB mic or webcam audio input found');
        }
        setMic2DeviceId(firstMic.deviceId);
        await bindMic(2, firstMic.deviceId, mic2Gain, mic2Muted);
      }

      const ctx = await ensureAudioGraph();
      const limiter = limiterRef.current;
      if (!limiter) throw new Error('Audio mix bus not initialized');

      const { ticket, wsPath } = await sessionMutation.mutateAsync();
      const ws = new WebSocket(mixerWsUrl(wsPath, ticket, ctx.sampleRate));
      ws.binaryType = 'arraybuffer';

      await new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error('live mixer WebSocket timeout')), 6_000);
        ws.onopen = () => {
          window.clearTimeout(timeout);
          resolve();
        };
        ws.onerror = () => {
          window.clearTimeout(timeout);
          reject(new Error('live mixer WebSocket connection failed'));
        };
      });

      wsRef.current = ws;

      // Wire AudioWorklet PCM sender (fall back to ScriptProcessorNode if worklet context is unavailable)
      await ctx.resume();
      let senderNode: AudioNode | null = null;
      if (typeof AudioWorkletNode !== 'undefined' && ctx.audioWorklet) {
        try {
          if (!workletLoadedRef.current) {
            await ctx.audioWorklet.addModule('/subwave-pcm-worklet.js');
            workletLoadedRef.current = true;
          }
          const worklet = new AudioWorkletNode(ctx, 'subwave-pcm-sender', {
            numberOfInputs: 1,
            numberOfOutputs: 1,
            outputChannelCount: [2],
          });
          worklet.port.onmessage = (e: MessageEvent<ArrayBuffer>) => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(e.data);
            }
          };
          const silent = ctx.createGain();
          silent.gain.value = 0;
          worklet.connect(silent);
          silent.connect(ctx.destination);
          senderNode = worklet;
        } catch {
          senderNode = null;
        }
      }

      if (!senderNode) {
        const proc = ctx.createScriptProcessor(2048, 2, 2);
        proc.onaudioprocess = ev => {
          if (ws.readyState !== WebSocket.OPEN) return;
          const chL = ev.inputBuffer.getChannelData(0);
          const chR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : chL;
          const pcm = new Int16Array(chL.length * 2);
          for (let i = 0; i < chL.length; i++) {
            const l = Math.max(-1, Math.min(1, chL[i] ?? 0));
            const r = Math.max(-1, Math.min(1, chR[i] ?? 0));
            pcm[i * 2] = l < 0 ? l * 0x8000 : l * 0x7fff;
            pcm[i * 2 + 1] = r < 0 ? r * 0x8000 : r * 0x7fff;
          }
          ws.send(pcm.buffer);
        };
        const silent = ctx.createGain();
        silent.gain.value = 0;
        proc.connect(silent);
        silent.connect(ctx.destination);
        senderNode = proc;
      }

      limiter.connect(senderNode);
      workletNodeRef.current = senderNode;

      ws.onclose = () => {
        if (wsRef.current === ws) {
          stopLiveBroadcast();
        }
      };

      setOnAir(true);
      if (autoDuck && !ch1Muted && ch1Gain > 0.25) {
        preDuckGainRef.current = ch1Gain;
        setCh1GainOverride(0.25);
        sendSubwaveGain(0.25, true);
      }
      notify.ok('DJ mics live on air');
    } catch (err) {
      stopLiveBroadcast();
      notify.err(`go live: ${errorMessage(err)}`);
    } finally {
      setConnecting(false);
    }
  }, [
    autoDuck,
    bindMic,
    ch1Gain,
    ch1Muted,
    connecting,
    ensureAudioGraph,
    mic2DeviceId,
    mic2Gain,
    mic2Muted,
    mic3DeviceId,
    onAir,
    refreshDevices,
    sendSubwaveGain,
    sessionMutation,
    stopLiveBroadcast,
  ]);

  // 60fps VU meter loop updating bar heights directly on DOM refs
  useEffect(() => {
    const scratch1 = new Uint8Array(256);
    const scratch2 = new Uint8Array(256);
    const scratch3 = new Uint8Array(256);
    let raf = 0;
    const tick = () => {
      if (vu1Ref.current) {
        const lvl = monitoring
          ? computeRmsLevel(monitorAnalyserRef.current, scratch1)
          : Math.round(Math.min(100, (ch1Muted ? 0 : ch1Gain) * 58));
        vu1Ref.current.style.height = `${lvl}%`;
      }
      if (vu2Ref.current) {
        const lvl = mic2DeviceId && !mic2Muted
          ? computeRmsLevel(mic2NodesRef.current?.analyser ?? null, scratch2)
          : 0;
        vu2Ref.current.style.height = `${lvl}%`;
      }
      if (vu3Ref.current) {
        const lvl = mic3DeviceId && !mic3Muted
          ? computeRmsLevel(mic3NodesRef.current?.analyser ?? null, scratch3)
          : 0;
        vu3Ref.current.style.height = `${lvl}%`;
      }
      raf = window.requestAnimationFrame(tick);
    };
    raf = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(raf);
  }, [ch1Gain, ch1Muted, mic2DeviceId, mic2Muted, mic3DeviceId, mic3Muted, monitoring]);

  // Cleanup only on component unmount (never re-run on re-render)
  const unmountCleanupRef = useRef<() => void>(() => {});
  useEffect(() => {
    unmountCleanupRef.current = () => {
      stopLiveBroadcast();
      detachMic(2);
      detachMic(3);
      if (monitorAudioRef.current) {
        monitorAudioRef.current.pause();
        monitorAudioRef.current.src = '';
      }
      if (audioCtxRef.current) {
        void audioCtxRef.current.close().catch(() => {});
        audioCtxRef.current = null;
        mixBusRef.current = null;
        limiterRef.current = null;
        micMonitorGainRef.current = null;
        workletLoadedRef.current = false;
      }
    };
  }, [detachMic, stopLiveBroadcast]);

  useEffect(() => {
    return () => {
      unmountCleanupRef.current();
    };
  }, []);

  // Auto-hide drawer handlers
  const cancelHide = () => {
    if (hideTimerRef.current != null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };
  const openDrawer = () => {
    cancelHide();
    setHovered(true);
  };
  const scheduleHide = () => {
    cancelHide();
    hideTimerRef.current = window.setTimeout(() => {
      setHovered(false);
    }, 650);
  };

  const expanded = hovered || pinned || menuOpen;
  const activeMicCount = (mic2DeviceId ? 1 : 0) + (mic3DeviceId ? 1 : 0);

  const onCh1Slider = (pct: number) => {
    const next = Math.max(0, Math.min(1.5, pct / 100));
    setCh1GainOverride(next);
    if (next > 0.001) setCh1RestoreGain(next);
    sendSubwaveGain(next, false);
  };

  const toggleCh1Mute = () => {
    if (ch1Muted) {
      const restored = ch1RestoreGain > 0.01 ? ch1RestoreGain : 1;
      setCh1GainOverride(restored);
      sendSubwaveGain(restored, true);
    } else {
      setCh1RestoreGain(ch1Gain);
      setCh1GainOverride(0);
      sendSubwaveGain(0, true);
    }
  };

  const mixerOfflineHint =
    statusQuery.data && !statusQuery.data.available
      ? 'Broadcast image needs rebuild for Ch1 server gain'
      : null;

  return (
    <aside
      aria-label="Floating live audio mixer"
      onMouseEnter={openDrawer}
      onMouseLeave={scheduleHide}
      onFocusCapture={openDrawer}
      className={cn(
        'fixed top-1/2 right-0 z-40 flex -translate-y-1/2 items-stretch transition-transform duration-200 ease-out',
        expanded ? 'translate-x-0' : 'translate-x-[calc(100%-2.5rem)]',
      )}
    >
      {/* Slim right-edge pull handle — always visible */}
      <button
        type="button"
        onClick={() => (expanded ? setHovered(false) : openDrawer())}
        aria-expanded={expanded}
        aria-label={expanded ? 'Hide floating mixer' : 'Open floating mixer'}
        className={cn(
          'flex w-10 shrink-0 cursor-pointer flex-col items-center justify-between border border-r-0 border-ink py-3 text-ink shadow-md transition-colors',
          onAir ? 'bg-vermilion text-white' : 'bg-[var(--card-bg)] hover:bg-[var(--overlay)]',
        )}
      >
        <SlidersVertical className="size-4" aria-hidden="true" />
        <span className="my-2 rotate-180 font-mono text-[10px] font-bold tracking-[0.22em] uppercase [writing-mode:vertical-rl]">
          Mixer {onAir ? '· On Air' : ''}
        </span>
        <div className="flex flex-col items-center gap-1 font-mono text-[9px] font-bold">
          <span>{formatGainPct(ch1Muted ? 0 : ch1Gain)}</span>
          <span className="opacity-75">{activeMicCount}M</span>
        </div>
      </button>

      {/* Main 3-Channel Mixer Console */}
      <div className="w-[388px] max-w-[calc(100vw-2.5rem)] border border-r-0 border-ink bg-[var(--card-bg)] p-3 shadow-xl">
        <div className="mb-2.5 flex items-center justify-between gap-2 border-b border-separator-strong pb-2">
          <div>
            <div className="flex items-center gap-1.5 text-[11px] font-bold tracking-[0.18em] text-ink uppercase">
              <span>Live Desk</span>
              {onAir && (
                <span className="inline-flex items-center gap-1 bg-vermilion px-1.5 py-0.5 text-[9px] text-white">
                  ON AIR
                </span>
              )}
            </div>
            <div className="text-[10px] text-muted">
              {devices.length === 0 ? 'No mic labels until granted' : `${devices.length} audio input${devices.length === 1 ? '' : 's'} detected`}
            </div>
          </div>

          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => void refreshDevices(true)}
              disabled={scanningMics}
              title="Scan USB mics and webcams"
              aria-label="Scan USB mics and webcams"
              className="inline-flex h-7 items-center gap-1 border border-separator-strong px-2 text-[9px] font-bold tracking-[0.12em] text-ink uppercase hover:bg-[var(--overlay)] disabled:opacity-50"
            >
              <RefreshCw className={cn('size-3', scanningMics && 'animate-spin')} aria-hidden="true" />
              USB Mics
            </button>
            <button
              type="button"
              onClick={() => setPinned(p => !p)}
              title={pinned ? 'Unpin so mixer auto-hides to right' : 'Pin mixer open'}
              aria-label={pinned ? 'Unpin mixer' : 'Pin mixer open'}
              aria-pressed={pinned}
              className={cn(
                'inline-flex size-7 items-center justify-center border',
                pinned ? 'border-ink bg-ink text-[var(--card-bg)]' : 'border-separator-strong text-muted hover:text-ink',
              )}
            >
              {pinned ? <Pin className="size-3.5" aria-hidden="true" /> : <PinOff className="size-3.5" aria-hidden="true" />}
            </button>
          </div>
        </div>

        {mixerOfflineHint && (
          <div className="mb-2 border border-vermilion/50 bg-vermilion/10 px-2 py-1 text-[10px] text-vermilion">
            {mixerOfflineHint}
          </div>
        )}

        {/* 3 Channel Strips */}
        <div className="grid grid-cols-3 gap-2">
          {/* Channel 1: SubWave Broadcast Output */}
          <div className="flex flex-col border border-separator-strong p-2">
            <div className="mb-1 text-center">
              <div className="text-[9px] font-bold tracking-[0.16em] text-muted uppercase">CH 1</div>
              <div className="truncate text-[11px] font-bold text-ink" title="SubWave outgoing broadcast volume">
                SubWave Out
              </div>
            </div>

            <div className="my-2 flex flex-1 items-center justify-center gap-2">
              {/* Vertical VU */}
              <div className="relative h-28 w-2 overflow-hidden border border-separator-strong bg-[var(--overlay)]">
                <div
                  ref={vu1Ref}
                  className="absolute right-0 bottom-0 left-0 bg-ink transition-[height] duration-75"
                />
              </div>
              {/* Vertical slider */}
              <input
                type="range"
                min={0}
                max={150}
                step={1}
                value={Math.round((ch1Muted ? 0 : ch1Gain) * 100)}
                onChange={e => onCh1Slider(Number(e.target.value))}
                aria-label="Channel 1 SubWave output volume"
                className="h-28 w-5 rotate-180 cursor-pointer accent-[var(--accent)] [writing-mode:vertical-lr]"
              />
            </div>

            <div className="mono-num mb-1.5 text-center text-[11px] font-bold text-ink">
              {formatGainPct(ch1Muted ? 0 : ch1Gain)}
            </div>

            <button
              type="button"
              onClick={toggleCh1Mute}
              className={cn(
                'mb-1 inline-flex h-7 w-full items-center justify-center gap-1 border text-[9px] font-bold tracking-[0.14em] uppercase',
                ch1Muted ? 'border-vermilion bg-vermilion text-white' : 'border-separator-strong text-ink hover:bg-[var(--overlay)]',
              )}
            >
              {ch1Muted ? <VolumeX className="size-3" aria-hidden="true" /> : <Volume2 className="size-3" aria-hidden="true" />}
              {ch1Muted ? 'Muted' : 'Out On'}
            </button>
            <div className="h-7 text-center text-[9px] leading-tight text-muted">
              Stream bus
            </div>
          </div>

          {/* Channel 2: USB / Webcam Mic 1 */}
          <div className="flex flex-col border border-separator-strong p-2">
            <div className="mb-1 text-center">
              <div className="text-[9px] font-bold tracking-[0.16em] text-muted uppercase">CH 2</div>
              <div className="truncate text-[11px] font-bold text-ink">DJ Mic 1</div>
            </div>

            <div className="my-2 flex flex-1 items-center justify-center gap-2">
              <div className="relative h-28 w-2 overflow-hidden border border-separator-strong bg-[var(--overlay)]">
                <div
                  ref={vu2Ref}
                  className="absolute right-0 bottom-0 left-0 bg-vermilion transition-[height] duration-75"
                />
              </div>
              <input
                type="range"
                min={0}
                max={150}
                step={1}
                value={Math.round((mic2Muted ? 0 : mic2Gain) * 100)}
                onChange={e => {
                  const v = Number(e.target.value) / 100;
                  setMic2Gain(v);
                  if (v > 0.001 && mic2Muted) setMic2Muted(false);
                }}
                aria-label="Channel 2 DJ Mic 1 gain"
                className="h-28 w-5 rotate-180 cursor-pointer accent-[var(--accent)] [writing-mode:vertical-lr]"
              />
            </div>

            <div className="mono-num mb-1.5 text-center text-[11px] font-bold text-ink">
              {formatGainPct(mic2Muted ? 0 : mic2Gain)}
            </div>

            <button
              type="button"
              disabled={!mic2DeviceId}
              onClick={() => setMic2Muted(m => !m)}
              className={cn(
                'mb-1 inline-flex h-7 w-full items-center justify-center gap-1 border text-[9px] font-bold tracking-[0.14em] uppercase disabled:opacity-40',
                mic2DeviceId && !mic2Muted
                  ? 'border-vermilion bg-vermilion/15 text-vermilion'
                  : 'border-separator-strong text-muted hover:text-ink',
              )}
            >
              {mic2Muted || !mic2DeviceId ? <MicOff className="size-3" aria-hidden="true" /> : <Mic className="size-3" aria-hidden="true" />}
              {!mic2DeviceId ? 'Empty' : mic2Muted ? 'Muted' : 'Live'}
            </button>

            <select
              aria-label="Assign microphone to Channel 2"
              value={mic2DeviceId}
              onFocus={() => setMenuOpen(true)}
              onBlur={() => setMenuOpen(false)}
              onClick={() => {
                if (devices.length === 0) void refreshDevices(true);
              }}
              onChange={e => setMic2DeviceId(e.target.value)}
              className="h-7 w-full border border-separator-strong bg-[var(--card-bg)] px-1 text-[10px] text-ink focus:border-ink focus:outline-none"
            >
              <option value="">+ Add mic…</option>
              {devices.map(d => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
          </div>

          {/* Channel 3: USB / Webcam Mic 2 */}
          <div className="flex flex-col border border-separator-strong p-2">
            <div className="mb-1 text-center">
              <div className="text-[9px] font-bold tracking-[0.16em] text-muted uppercase">CH 3</div>
              <div className="truncate text-[11px] font-bold text-ink">DJ Mic 2</div>
            </div>

            <div className="my-2 flex flex-1 items-center justify-center gap-2">
              <div className="relative h-28 w-2 overflow-hidden border border-separator-strong bg-[var(--overlay)]">
                <div
                  ref={vu3Ref}
                  className="absolute right-0 bottom-0 left-0 bg-vermilion transition-[height] duration-75"
                />
              </div>
              <input
                type="range"
                min={0}
                max={150}
                step={1}
                value={Math.round((mic3Muted ? 0 : mic3Gain) * 100)}
                onChange={e => {
                  const v = Number(e.target.value) / 100;
                  setMic3Gain(v);
                  if (v > 0.001 && mic3Muted) setMic3Muted(false);
                }}
                aria-label="Channel 3 DJ Mic 2 gain"
                className="h-28 w-5 rotate-180 cursor-pointer accent-[var(--accent)] [writing-mode:vertical-lr]"
              />
            </div>

            <div className="mono-num mb-1.5 text-center text-[11px] font-bold text-ink">
              {formatGainPct(mic3Muted ? 0 : mic3Gain)}
            </div>

            <button
              type="button"
              disabled={!mic3DeviceId}
              onClick={() => setMic3Muted(m => !m)}
              className={cn(
                'mb-1 inline-flex h-7 w-full items-center justify-center gap-1 border text-[9px] font-bold tracking-[0.14em] uppercase disabled:opacity-40',
                mic3DeviceId && !mic3Muted
                  ? 'border-vermilion bg-vermilion/15 text-vermilion'
                  : 'border-separator-strong text-muted hover:text-ink',
              )}
            >
              {mic3Muted || !mic3DeviceId ? <MicOff className="size-3" aria-hidden="true" /> : <Mic className="size-3" aria-hidden="true" />}
              {!mic3DeviceId ? 'Empty' : mic3Muted ? 'Muted' : 'Live'}
            </button>

            <select
              aria-label="Assign microphone to Channel 3"
              value={mic3DeviceId}
              onFocus={() => setMenuOpen(true)}
              onBlur={() => setMenuOpen(false)}
              onClick={() => {
                if (devices.length === 0) void refreshDevices(true);
              }}
              onChange={e => setMic3DeviceId(e.target.value)}
              className="h-7 w-full border border-separator-strong bg-[var(--card-bg)] px-1 text-[10px] text-ink focus:border-ink focus:outline-none"
            >
              <option value="">+ Add mic…</option>
              {devices.map(d => (
                <option key={d.deviceId} value={d.deviceId}>
                  {d.label}
                </option>
              ))}
            </select>
          </div>
        </div>

        {/* Master Broadcast & Monitor Strip */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-separator-strong pt-2.5">
          <button
            type="button"
            disabled={connecting}
            onClick={() => void (onAir ? stopLiveBroadcast() : startLiveBroadcast())}
            className={cn(
              'inline-flex h-8 flex-1 items-center justify-center gap-1.5 border px-2.5 text-[10px] font-bold tracking-[0.16em] uppercase transition-colors disabled:opacity-50',
              onAir
                ? 'border-vermilion bg-vermilion text-white'
                : 'border-ink bg-ink text-[var(--card-bg)] hover:opacity-90',
            )}
          >
            <Radio className="size-3.5" aria-hidden="true" />
            {connecting ? 'Connecting…' : onAir ? 'End Mics On Air' : 'Go On Air (Mics)'}
          </button>

          <button
            type="button"
            onClick={() => void toggleMonitor()}
            aria-pressed={monitoring}
            title="Listen to SubWave output stream in headphones & meter Ch 1"
            className={cn(
              'inline-flex h-8 items-center gap-1 border px-2 text-[10px] font-bold tracking-[0.12em] uppercase',
              monitoring ? 'border-ink bg-ink/10 text-ink' : 'border-separator-strong text-muted hover:text-ink',
            )}
          >
            <Headphones className="size-3.5" aria-hidden="true" />
            {monitoring ? 'Cue On' : 'Cue'}
          </button>
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-[10px] text-muted">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={autoDuck}
              onChange={e => setAutoDuck(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            <span>Auto-duck Ch 1 to 25% when On Air</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5" title="Route mics to local speakers/headphones (use headphones to avoid echo)">
            <input
              type="checkbox"
              checked={monitorMics}
              onChange={e => setMonitorMics(e.target.checked)}
              className="accent-[var(--accent)]"
            />
            <span>Hear mics</span>
          </label>
        </div>
      </div>
    </aside>
  );
}
