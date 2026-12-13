// Maps iTunes Search API and Apple Music API responses onto SUB/WAVE's canonical shapes.
// Copied and adapted from Radio_AI's plugins/apple-music/src/applemusic.mapping.ts.

import type { Album, Artist, Playlist, Song } from '../../sdk/index.js';

export const DEFAULT_ARTWORK_SIZE = 600;

export interface AppleSongAttributes {
  name?: string;
  artistName?: string;
  albumName?: string;
  durationInMillis?: number;
  isrc?: string;
  releaseDate?: string;
  contentRating?: string;
  genreNames?: string[];
  artwork?: { url?: string; width?: number; height?: number };
  previews?: { url?: string }[];
  trackNumber?: number;
  discNumber?: number;
}

export interface AppleSong {
  id?: string;
  attributes?: AppleSongAttributes;
}

export interface AppleAlbumAttributes {
  name?: string;
  artistName?: string;
  trackCount?: number;
  releaseDate?: string;
  genreNames?: string[];
  artwork?: { url?: string };
  isCompilation?: boolean;
}

export interface AppleAlbum {
  id?: string;
  attributes?: AppleAlbumAttributes;
  relationships?: {
    tracks?: { data?: AppleSong[] };
    artists?: { data?: { id?: string; attributes?: { name?: string } }[] };
  };
}

export interface AppleArtist {
  id?: string;
  attributes?: { name?: string; artwork?: { url?: string } };
  relationships?: { albums?: { data?: AppleAlbum[] } };
}

export interface ApplePlaylist {
  id?: string;
  attributes?: {
    name?: string;
    description?: { standard?: string; short?: string };
    curatorName?: string;
    lastModifiedDate?: string;
  };
  relationships?: { tracks?: { data?: AppleSong[] } };
}

export interface ItunesRow {
  wrapperType?: string;
  kind?: string;
  artistId?: number;
  collectionId?: number;
  trackId?: number;
  artistName?: string;
  collectionName?: string;
  trackName?: string;
  previewUrl?: string;
  artworkUrl100?: string;
  releaseDate?: string;
  trackExplicitness?: string;
  collectionExplicitness?: string;
  discNumber?: number;
  trackNumber?: number;
  trackCount?: number;
  trackTimeMillis?: number;
  primaryGenreName?: string;
}

export function yearOf(releaseDate: string | undefined): number | undefined {
  if (typeof releaseDate !== 'string') return undefined;
  const year = Number(releaseDate.slice(0, 4));
  return Number.isInteger(year) && year > 1000 ? year : undefined;
}

/**
 * `notExplicit` is deliberately left undefined (not `'clean'`), because it means
 * no explicit counterpart exists rather than an edited clean version.
 */
export function explicitStatusOf(word: string | undefined): 'explicit' | 'clean' | undefined {
  switch (word?.toLowerCase()) {
    case 'explicit':
      return 'explicit';
    case 'clean':
    case 'cleaned':
      return 'clean';
    default:
      return undefined;
  }
}

export function artworkAt(url: string | undefined, size = DEFAULT_ARTWORK_SIZE): string | undefined {
  if (typeof url !== 'string' || url === '') return undefined;
  const s = Math.max(60, Math.min(2000, Math.round(size)));
  if (url.includes('{w}') || url.includes('{h}')) {
    return url.replace('{w}', String(s)).replace('{h}', String(s));
  }
  return url.replace(/\/\d+x\d+bb\.(jpg|png)$/, `/${s}x${s}bb.$1`);
}

export interface MappedItunesSong {
  song: Song;
  previewUrl?: string;
  rawArtUrl?: string;
  album?: Album;
  artist?: Artist;
}

export function mapItunesSong(row: ItunesRow): MappedItunesSong | undefined {
  if (row.wrapperType !== undefined && row.wrapperType !== 'track') return undefined;
  if (row.kind !== undefined && row.kind !== 'song') return undefined;
  if (row.trackId === undefined || !row.trackName || !row.artistName) return undefined;

  const id = String(row.trackId);
  const albumId = row.collectionId !== undefined ? String(row.collectionId) : undefined;
  const artistId = row.artistId !== undefined ? String(row.artistId) : undefined;
  const genre = row.primaryGenreName?.trim();
  const year = yearOf(row.releaseDate);
  const explicit = explicitStatusOf(row.trackExplicitness);
  const duration = typeof row.trackTimeMillis === 'number' && row.trackTimeMillis > 0
    ? Math.round(row.trackTimeMillis / 1000)
    : undefined;

  const song: Song = {
    id,
    title: row.trackName,
    album: row.collectionName,
    albumId,
    artist: row.artistName,
    artistId,
    artists: artistId ? [{ id: artistId, name: row.artistName }] : undefined,
    track: row.trackNumber,
    discNumber: row.discNumber,
    year,
    genres: genre ? [genre] : undefined,
    coverArt: albumId ?? id,
    contentType: 'audio/mp4',
    suffix: 'm4a',
    duration,
    ...(explicit ? { explicitStatus: explicit } : {}),
  };

  const album: Album | undefined =
    albumId && row.collectionName
      ? {
          id: albumId,
          name: row.collectionName,
          artist: row.artistName,
          artistId,
          artists: artistId ? [{ id: artistId, name: row.artistName }] : undefined,
          coverArt: albumId,
          songCount: row.trackCount,
          year,
          genres: genre ? [genre] : undefined,
        }
      : undefined;

  const artist: Artist | undefined =
    artistId
      ? {
          id: artistId,
          name: row.artistName,
          coverArt: artistId,
        }
      : undefined;

  return {
    song,
    previewUrl: row.previewUrl,
    rawArtUrl: row.artworkUrl100,
    album,
    artist,
  };
}

export function mapItunesAlbum(row: ItunesRow): { album: Album; rawArtUrl?: string } | undefined {
  if (row.wrapperType !== undefined && row.wrapperType !== 'collection') return undefined;
  if (row.collectionId === undefined || !row.collectionName) return undefined;

  const id = String(row.collectionId);
  const artistId = row.artistId !== undefined ? String(row.artistId) : undefined;
  const genre = row.primaryGenreName?.trim();
  const album: Album = {
    id,
    name: row.collectionName,
    artist: row.artistName,
    artistId,
    artists: artistId && row.artistName ? [{ id: artistId, name: row.artistName }] : undefined,
    coverArt: id,
    songCount: row.trackCount,
    year: yearOf(row.releaseDate),
    genres: genre ? [genre] : undefined,
  };
  return { album, rawArtUrl: row.artworkUrl100 };
}

export function mapItunesArtist(row: ItunesRow): Artist | undefined {
  if (row.wrapperType !== undefined && row.wrapperType !== 'artist') return undefined;
  if (row.artistId === undefined || !row.artistName) return undefined;
  return {
    id: String(row.artistId),
    name: row.artistName,
    coverArt: String(row.artistId),
  };
}

export function mapAppleSong(song: AppleSong, albumId?: string): { song: Song; previewUrl?: string; rawArtUrl?: string } | undefined {
  const attr = song.attributes;
  if (!song.id || !attr?.name || !attr.artistName) return undefined;
  const explicit = explicitStatusOf(attr.contentRating);
  const genres = (attr.genreNames ?? []).filter((g) => g && g !== 'Music');
  return {
    song: {
      id: song.id,
      title: attr.name,
      album: attr.albumName,
      albumId,
      artist: attr.artistName,
      track: attr.trackNumber,
      discNumber: attr.discNumber,
      year: yearOf(attr.releaseDate),
      genres: genres.length ? genres : undefined,
      coverArt: albumId ?? song.id,
      contentType: 'audio/mp4',
      suffix: 'm4a',
      duration: typeof attr.durationInMillis === 'number' && attr.durationInMillis > 0 ? Math.round(attr.durationInMillis / 1000) : undefined,
      ...(explicit ? { explicitStatus: explicit } : {}),
    },
    previewUrl: attr.previews?.[0]?.url,
    rawArtUrl: attr.artwork?.url,
  };
}

export function mapAppleAlbum(album: AppleAlbum): { album: Album; rawArtUrl?: string } | undefined {
  const attr = album.attributes;
  if (!album.id || !attr?.name) return undefined;
  const genres = (attr.genreNames ?? []).filter((g) => g && g !== 'Music');
  const leadArtist = album.relationships?.artists?.data?.[0];
  return {
    album: {
      id: album.id,
      name: attr.name,
      artist: attr.artistName,
      artistId: leadArtist?.id,
      coverArt: album.id,
      songCount: attr.trackCount,
      year: yearOf(attr.releaseDate),
      genres: genres.length ? genres : undefined,
      isCompilation: attr.isCompilation,
    },
    rawArtUrl: attr.artwork?.url,
  };
}

export function mapApplePlaylist(playlist: ApplePlaylist, songs: Song[] = []): Playlist | undefined {
  const attr = playlist.attributes;
  if (!playlist.id || !attr?.name) return undefined;
  return {
    id: playlist.id,
    name: attr.name,
    comment: attr.description?.short ?? attr.description?.standard,
    public: true,
    owner: attr.curatorName ?? 'Apple Music',
    changed: attr.lastModifiedDate,
    songs,
  };
}
