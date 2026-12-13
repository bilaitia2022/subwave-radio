// Error classification for youtubei.js calls. Adapted from Radio_AI's ytmusic plugin.
// A ParsingError on an authenticated call (library/playlists) means YouTube returned
// a signed-out page because the cookie expired; on a public call it is an upstream change.

import { Utils } from 'youtubei.js';

export type CallKind = 'authenticated' | 'public';

const SIGNED_OUT = 'you must be signed in';
const NO_PAGE = 'page contents not found';
const UNAVAILABLE = 'this video is unavailable';

const REFUSALS = [
  'not available in your country',
  'age-restricted',
  'age restricted',
  'sign in to confirm your age',
  'private video',
  'members-only',
];

const has = (haystack: string, needle: string): boolean => haystack.toLowerCase().includes(needle);

export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

export class YtMusicAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YtMusicAuthError';
  }
}

export function isUnavailable(error: unknown): boolean {
  return has(errorText(error), UNAVAILABLE);
}

export function isAuthFailure(error: unknown): boolean {
  if (error instanceof YtMusicAuthError) return true;
  const text = errorText(error);
  return has(text, SIGNED_OUT) || has(text, NO_PAGE);
}

export function toUpstreamError(error: unknown, kind: CallKind): Error {
  if (error instanceof YtMusicAuthError) return error;
  const text = errorText(error);
  if (error instanceof Utils.ParsingError) {
    return kind === 'authenticated'
      ? new YtMusicAuthError(`YouTube Music answered a signed-out page — the cookie may be expired or invalid: ${text}`)
      : new Error(`YouTube Music returned an unreadable response: ${text}`);
  }
  if (has(text, SIGNED_OUT) || has(text, NO_PAGE)) {
    return new YtMusicAuthError(`YouTube Music did not accept the cookie: ${text}`);
  }
  if (has(text, UNAVAILABLE) || REFUSALS.some((p) => has(text, p))) {
    return new Error(text);
  }
  return new Error(`YouTube Music request failed: ${text}`);
}
