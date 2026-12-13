// Maps YouTube Music InnerTube nodes onto SUB/WAVE's canonical Song, Album, Artist, Playlist shapes.
// Adapted from Radio_AI's ytmusic plugin.

import type { Album, Artist, ArtistRef, Playlist, Song } from '../../sdk/index.js';

export const ARTWORK_SUFFIX = 'w544-h544-l90-rj';
export const EXPLICIT_BADGE_ICON = 'MUSIC_EXPLICIT_BADGE';
export const LIKED_PLAYLIST_ID = 'VLLM';
export const LIKED_PLAYLIST_NAME = 'Liked Music';

export const sameList = (a: string, b: string): boolean => a.replace(/^VL/, '') === b.replace(/^VL/, '');

export interface UpstreamBadge {
  icon_type?: string;
  label?: string;
}

export interface UpstreamThumbnail {
  url: string;
  width?: number;
  height?: number;
}

export interface UpstreamArtist {
  name?: string;
  channel_id?: string;
}

export interface UpstreamItem {
  id?: string;
  video_id?: string;
  item_type?: string;
  title?: string | { text?: string };
  name?: string;
  duration?: { seconds?: number; text?: string };
  album?: { id?: string; name?: string };
  artists?: UpstreamArtist[];
  author?: string | { name?: string; channel_id?: string };
  badges?: UpstreamBadge[] | { contents?: UpstreamBadge[] };
  year?: string | number;
  item_count?: string | number | null;
  song_count?: string | number;
  subtitle?: string | { text?: string };
  thumbnails?: UpstreamThumbnail[];
  thumbnail?: UpstreamThumbnail[] | { contents?: UpstreamThumbnail[] };
}

export const textOf = (value: string | { text?: string } | undefined): string | undefined => {
  if (typeof value === 'string') return value.trim() || undefined;
  const text = value?.text?.trim();
  return text || undefined;
};

export function rawThumbnailUrl(item: UpstreamItem): string | undefined {
  const thumb = item.thumbnail;
  const candidates =
    item.thumbnails ??
    (Array.isArray(thumb) ? thumb : thumb?.contents) ??
    [];
  const raw = candidates[0]?.url;
  if (!raw || !/^https?:\/\//i.test(raw)) return undefined;
  return raw;
}

export function resizeArtworkUrl(raw: string, size = 544): string {
  const s = Math.max(60, Math.min(1200, Math.round(size)));
  if (raw.includes('lh3.googleusercontent.com') || raw.includes('yt3.ggpht.com')) {
    const base = raw.split('=')[0];
    return `${base}=w${s}-h${s}-l90-rj`;
  }
  return raw;
}

export function badgesOf(item: UpstreamItem): UpstreamBadge[] {
  if (Array.isArray(item.badges)) return item.badges;
  const contents = (item.badges as { contents?: UpstreamBadge[] } | undefined)?.contents;
  return Array.isArray(contents) ? contents : [];
}

export const explicitStatusOf = (item: UpstreamItem): 'explicit' | undefined =>
  badgesOf(item).some((b) => b?.icon_type === EXPLICIT_BADGE_ICON) ? 'explicit' : undefined;

const parseYear = (value: string | number | undefined): number | undefined => {
  if (typeof value === 'number') return Number.isInteger(value) && value > 1000 ? value : undefined;
  if (typeof value === 'string') {
    const m = value.match(/\b(19\d{2}|20\d{2})\b/);
    return m ? Number(m[1]) : undefined;
  }
  return undefined;
};

function extractArtistRefs(item: UpstreamItem): ArtistRef[] | undefined {
  const out: ArtistRef[] = [];
  for (const a of item.artists ?? []) {
    const name = a?.name?.trim();
    if (!name) continue;
    out.push({ id: a.channel_id?.trim() || '', name });
  }
  if (!out.length && item.author) {
    const name = typeof item.author === 'string' ? item.author.trim() : item.author.name?.trim();
    const id = typeof item.author === 'string' ? '' : item.author.channel_id?.trim() || '';
    if (name) out.push({ id, name });
  }
  return out.length ? out : undefined;
}

export function mapSong(item: UpstreamItem | undefined, fallbackAlbum?: { id?: string; name?: string }): Song | undefined {
  const id = (item?.id ?? item?.video_id)?.trim();
  if (!id) return undefined;
  if (item?.item_type && !['song', 'video', 'non_music_track', 'unknown'].includes(item.item_type)) return undefined;

  const title = textOf(item?.title) ?? item?.name?.trim();
  if (!title) return undefined;

  const artists = extractArtistRefs(item!);
  const lead = artists?.[0];
  const albumName = item?.album?.name?.trim() || fallbackAlbum?.name?.trim();
  const albumId = item?.album?.id?.trim() || fallbackAlbum?.id?.trim();
  const seconds = item?.duration?.seconds;
  const year = parseYear(item?.year) ?? parseYear(textOf(item?.subtitle));
  const explicit = explicitStatusOf(item!);

  return {
    id,
    title,
    album: albumName,
    albumId,
    artist: lead?.name,
    artistId: lead?.id || undefined,
    artists,
    year,
    coverArt: id,
    contentType: 'audio/mp4',
    suffix: 'm4a',
    duration: typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds) : undefined,
    ...(explicit ? { explicitStatus: explicit } : {}),
  };
}

export function mapSongs(items: readonly (UpstreamItem | undefined)[] | undefined, fallbackAlbum?: { id?: string; name?: string }): Song[] {
  return (items ?? []).map((item) => mapSong(item, fallbackAlbum)).filter((s): s is Song => s !== undefined);
}

export function mapAlbum(item: UpstreamItem | undefined): Album | undefined {
  const id = item?.id?.trim();
  if (!id) return undefined;
  if (item?.item_type && item.item_type !== 'album' && item.item_type !== 'playlist') return undefined;

  const name = textOf(item?.title) ?? item?.name?.trim();
  if (!name) return undefined;

  const artists = extractArtistRefs(item!);
  const lead = artists?.[0];
  const year = parseYear(item?.year) ?? parseYear(textOf(item?.subtitle));
  const count = countOf(item?.song_count ?? item?.item_count ?? undefined);

  return {
    id,
    name,
    artist: lead?.name,
    artistId: lead?.id || undefined,
    artists,
    coverArt: id,
    songCount: count,
    year,
  };
}

export function mapArtist(item: UpstreamItem | undefined): Artist | undefined {
  const id = item?.id?.trim();
  if (!id) return undefined;
  if (item?.item_type && item.item_type !== 'artist' && item.item_type !== 'library_artist') return undefined;

  const name = textOf(item?.title) ?? item?.name?.trim();
  if (!name) return undefined;

  return {
    id,
    name,
    coverArt: id,
  };
}

const countOf = (value: string | number | null | undefined): number | undefined => {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  const digits = value.match(/\d[\d,]*/)?.[0]?.replace(/,/g, '');
  return digits ? Number(digits) : undefined;
};

export interface PlaylistMeta {
  id: string;
  name: string;
  comment?: string;
  trackCount?: number;
  artwork?: string;
}

export function mapPlaylistMeta(item: UpstreamItem | undefined): PlaylistMeta | undefined {
  if (!item?.id || item.item_type !== 'playlist') return undefined;
  const name = textOf(item.title) ?? item.name?.trim();
  if (!name) return undefined;
  return {
    id: item.id,
    name,
    comment: textOf(item.subtitle),
    trackCount: countOf(item.item_count),
    artwork: rawThumbnailUrl(item),
  };
}

export function toPlaylist(meta: PlaylistMeta, songs: Song[], owner = 'YouTube Music'): Playlist {
  return {
    id: meta.id,
    name: meta.name,
    comment: meta.comment,
    public: false,
    owner,
    songs,
  };
}
