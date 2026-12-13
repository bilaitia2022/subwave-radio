// HTTP client for the ytaudio (yt-dlp) audio-URL resolver sidecar.
// Adapted from Radio_AI's ytmusic.resolver.ts. Every resolve runs signed out;
// the YouTube cookie never leaves the router plugin.

import type { StreamResult } from '../../sdk/index.js';

const RESOLVE_TIMEOUT_MS = 23_000;
const HEALTH_TIMEOUT_MS = 5_000;
const DEFAULT_MEMO_MS = 5 * 60_000;

interface ResolvedBody {
  url?: string;
  expiresAt?: number;
  mimeType?: string;
}

interface RefusalBody {
  code?: string;
  message?: string;
}

interface CachedResolve {
  url: string;
  expiresAt: number;
}

/**
 * Strip the `&range=0-...` query hint added by ytaudio's `whole_range` when the
 * caller is making an explicit HTTP Range request (e.g. seek / conformance probe).
 */
export function applyRangeCompatibility(url: string, range: string | undefined): string {
  if (!range) return url;
  return url.replace(/([?&])range=0-\d+(&|$)/, (_m, sep: string, tail: string) => (sep === '?' && tail === '&' ? '?' : tail === '&' ? sep : ''));
}

export class ResolverClient {
  private readonly cache = new Map<string, CachedResolve>();

  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly baseUrl: string,
  ) {}

  private endpoint(path: string): string {
    return `${this.baseUrl.replace(/\/+$/, '')}${path}`;
  }

  async checkHealth(): Promise<void> {
    let resp: Response;
    try {
      resp = await this.fetchFn(this.endpoint('/health'), {
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Audio resolver (ytaudio) at ${this.baseUrl} is unreachable: ${msg}`);
    }
    if (!resp.ok) {
      throw new Error(`Audio resolver (ytaudio) at ${this.baseUrl} answered HTTP ${resp.status}`);
    }
  }

  async resolve(videoId: string, range?: string): Promise<StreamResult | undefined> {
    const now = Date.now();
    const cached = this.cache.get(videoId);
    if (cached && cached.expiresAt - 60_000 > now) {
      return { url: applyRangeCompatibility(cached.url, range) };
    }

    let resp: Response;
    try {
      resp = await this.fetchFn(this.endpoint('/resolve'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ videoId }),
        signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`ytaudio resolver unreachable for ${videoId}: ${msg}`);
    }

    if (resp.ok) {
      const body = (await resp.json().catch(() => undefined)) as ResolvedBody | undefined;
      if (!body?.url) return undefined;
      const expiresAt = typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt) ? body.expiresAt : now + DEFAULT_MEMO_MS;
      this.cache.set(videoId, { url: body.url, expiresAt });
      return { url: applyRangeCompatibility(body.url, range) };
    }

    const body = (await resp.json().catch(() => undefined)) as RefusalBody | undefined;
    if (resp.status === 410 || resp.status === 404 || body?.code === 'unavailable' || body?.code === 'needs-account') {
      return undefined;
    }
    throw new Error(body?.message || `ytaudio returned HTTP ${resp.status} for ${videoId}`);
  }

  clear(): void {
    this.cache.clear();
  }
}
