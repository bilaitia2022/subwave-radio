import { adminJson, type AdminFetch } from '../../../lib/admin-query';

export const mixerKeys = {
  all: ['mixer'] as const,
  status: () => ['mixer', 'status'] as const,
};

export interface MixerStatus {
  ok?: boolean;
  available: boolean;
  subwaveGain: number;
  liveMicConnected: boolean;
  liveSessionActive: boolean;
}

export function fetchMixerStatus(fetcher: AdminFetch, signal: AbortSignal): Promise<MixerStatus> {
  return adminJson<MixerStatus>(fetcher, '/dj/mixer', undefined, signal);
}

export interface MixerSessionResponse {
  ok: boolean;
  ticket: string;
  expiresInMs: number;
  wsPath: string;
}

export function createMixerSession(fetcher: AdminFetch): Promise<MixerSessionResponse> {
  return adminJson<MixerSessionResponse>(fetcher, '/dj/mixer/session', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
}

export function setMixerOutputVolume(
  gain: number,
  fetcher: AdminFetch,
): Promise<{ ok: boolean; subwaveGain: number }> {
  return adminJson<{ ok: boolean; subwaveGain: number }>(fetcher, '/dj/mixer/volume', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ gain }),
  });
}
