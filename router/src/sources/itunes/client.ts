// HTTP clients for the iTunes Search API (keyless) and Apple Music API (MusicKit key).
// Copied and adapted from Radio_AI's plugins/apple-music/src/applemusic.client.ts.

import type { Album, Artist, GenreCount, Playlist, RandomSongsFilter, SearchLimits, SearchResult, Song } from '../../sdk/index.js';
import {
  artworkAt,
  mapAppleAlbum,
  mapApplePlaylist,
  mapAppleSong,
  mapItunesAlbum,
  mapItunesArtist,
  mapItunesSong,
  type AppleAlbum,
  type AppleArtist,
  type ApplePlaylist,
  type AppleSong,
  type ItunesRow,
} from './mapping.js';
import type { DeveloperTokenSource } from './token.js';

export const ITUNES_ORIGIN = 'https://itunes.apple.com';
export const APPLE_API_ORIGIN = 'https://api.music.apple.com/v1';

const SEED_TTL_MS = 15 * 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface CatalogStore {
  songs: Map<string, Song>;
  albums: Map<string, Album>;
  artists: Map<string, Artist>;
  albumSongs: Map<string, Song[]>;
  previews: Map<string, string>;
  artworks: Map<string, string>;
  genres: Map<string, Set<string>>;
}

function createStore(): CatalogStore {
  return {
    songs: new Map(),
    albums: new Map(),
    artists: new Map(),
    albumSongs: new Map(),
    previews: new Map(),
    artworks: new Map(),
    genres: new Map(),
  };
}

function recordGenre(store: CatalogStore, genres: string[] | undefined, songId: string): void {
  for (const g of genres ?? []) {
    const key = g.trim();
    if (!key) continue;
    let set = store.genres.get(key);
    if (!set) {
      set = new Set();
      store.genres.set(key, set);
    }
    set.add(songId);
  }
}

export class ItunesCatalog {
  private readonly store = createStore();
  private seededAt = 0;
  private seedInFlight: Promise<void> | null = null;

  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly storefront: string,
    private readonly seedTerms: string[],
  ) {}

  private async getJson<T>(path: string, params: Record<string, string | number>): Promise<T> {
    const url = new URL(`${ITUNES_ORIGIN}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    url.searchParams.set('country', this.storefront);

    const resp = await this.fetchFn(url.toString(), { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    if (!resp.ok) throw new Error(`iTunes Search API ${path} → HTTP ${resp.status}`);
    return (await resp.json()) as T;
  }

  private ingestItunesSong(row: ItunesRow): Song | undefined {
    const mapped = mapItunesSong(row);
    if (!mapped) return undefined;
    const { song, previewUrl, rawArtUrl, album, artist } = mapped;
    this.store.songs.set(song.id, song);
    if (previewUrl) this.store.previews.set(song.id, previewUrl);
    if (rawArtUrl) {
      this.store.artworks.set(song.id, rawArtUrl);
      if (song.albumId) this.store.artworks.set(song.albumId, rawArtUrl);
    }
    if (album && !this.store.albums.has(album.id)) this.store.albums.set(album.id, album);
    if (artist && !this.store.artists.has(artist.id)) this.store.artists.set(artist.id, artist);
    recordGenre(this.store, song.genres, song.id);
    if (song.albumId) {
      const list = this.store.albumSongs.get(song.albumId) ?? [];
      if (!list.some((s) => s.id === song.id)) {
        list.push(song);
        this.store.albumSongs.set(song.albumId, list);
      }
    }
    return song;
  }

  async ensureSeeded(): Promise<void> {
    if (this.seededAt && Date.now() - this.seededAt < SEED_TTL_MS && this.store.albums.size > 0) return;
    if (this.seedInFlight) return this.seedInFlight;

    this.seedInFlight = (async () => {
      const terms = this.seedTerms.length ? this.seedTerms.slice(0, 6) : ['pop', 'rock', 'electronic', 'jazz'];
      const results = await Promise.allSettled(
        terms.map((term) =>
          this.getJson<{ results?: ItunesRow[] }>('search', {
            term,
            entity: 'song',
            media: 'music',
            limit: 50,
          }),
        ),
      );
      let anyOk = false;
      let firstError: unknown;
      for (const res of results) {
        if (res.status === 'fulfilled') {
          anyOk = true;
          for (const row of res.value.results ?? []) this.ingestItunesSong(row);
        } else if (!firstError) {
          firstError = res.reason;
        }
      }
      if (!anyOk && firstError) throw firstError;
      this.seededAt = Date.now();
    })();

    try {
      await this.seedInFlight;
    } finally {
      this.seedInFlight = null;
    }
  }

  async song(id: string): Promise<Song | undefined> {
    const cached = this.store.songs.get(id);
    if (cached) return cached;
    if (!/^\d+$/.test(id)) return undefined;
    const body = await this.getJson<{ results?: ItunesRow[] }>('lookup', { id });
    const row = body.results?.[0];
    return row ? this.ingestItunesSong(row) : undefined;
  }

  async album(id: string): Promise<{ album: Album; songs: Song[] } | undefined> {
    if (!/^\d+$/.test(id)) return undefined;
    const body = await this.getJson<{ results?: ItunesRow[] }>('lookup', { id, entity: 'song', limit: 200 });
    const rows = body.results ?? [];
    const colRow = rows.find((r) => r.wrapperType === 'collection');
    const mappedAlbum = colRow ? mapItunesAlbum(colRow) : undefined;
    if (!mappedAlbum) return undefined;
    if (mappedAlbum.rawArtUrl) this.store.artworks.set(mappedAlbum.album.id, mappedAlbum.rawArtUrl);
    this.store.albums.set(mappedAlbum.album.id, mappedAlbum.album);

    const songs = rows
      .filter((r) => r.wrapperType === 'track' && r.kind === 'song')
      .map((r) => this.ingestItunesSong(r))
      .filter((s): s is Song => s !== undefined);
    this.store.albumSongs.set(mappedAlbum.album.id, songs);
    return { album: mappedAlbum.album, songs };
  }

  async artist(id: string): Promise<{ artist: Artist; albums: Album[] } | undefined> {
    if (!/^\d+$/.test(id)) return undefined;
    const body = await this.getJson<{ results?: ItunesRow[] }>('lookup', { id, entity: 'album', limit: 50 });
    const rows = body.results ?? [];
    const artistRow = rows.find((r) => r.wrapperType === 'artist');
    const artist = artistRow ? mapItunesArtist(artistRow) : undefined;
    if (!artist) return undefined;
    this.store.artists.set(artist.id, artist);

    const albums: Album[] = [];
    for (const r of rows) {
      if (r.wrapperType !== 'collection') continue;
      const mapped = mapItunesAlbum(r);
      if (!mapped) continue;
      if (mapped.rawArtUrl) this.store.artworks.set(mapped.album.id, mapped.rawArtUrl);
      this.store.albums.set(mapped.album.id, mapped.album);
      albums.push(mapped.album);
    }
    return { artist: { ...artist, albumCount: albums.length }, albums };
  }

  async artists(): Promise<Artist[]> {
    await this.ensureSeeded();
    return [...this.store.artists.values()];
  }

  async genres(): Promise<GenreCount[]> {
    await this.ensureSeeded();
    return [...this.store.genres.entries()].map(([name, set]) => ({ name, songCount: set.size }));
  }

  async albumList(type: 'alphabeticalByName' | 'newest' | 'frequent' | 'random', size: number, offset: number): Promise<Album[]> {
    await this.ensureSeeded();
    const list = [...this.store.albums.values()];
    if (type === 'alphabeticalByName') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (type === 'newest') list.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
    else if (type === 'frequent') list.sort((a, b) => (b.songCount ?? 0) - (a.songCount ?? 0));
    else if (type === 'random') return list.sort(() => Math.random() - 0.5).slice(0, size);
    return list.slice(offset, offset + size);
  }

  async songsByGenre(genre: string, count: number, offset: number): Promise<Song[]> {
    await this.ensureSeeded();
    const target = genre.trim().toLowerCase();
    let matches = [...this.store.songs.values()].filter((s) => (s.genres ?? []).some((g) => g.toLowerCase() === target));
    if (matches.length < offset + count) {
      const body = await this.getJson<{ results?: ItunesRow[] }>('search', {
        term: genre,
        entity: 'song',
        media: 'music',
        limit: Math.min(200, Math.max(50, offset + count)),
      });
      const fetched = (body.results ?? [])
        .map((r) => this.ingestItunesSong(r))
        .filter((s): s is Song => s !== undefined);
      const seen = new Set(matches.map((s) => s.id));
      for (const s of fetched) {
        if (!seen.has(s.id)) {
          seen.add(s.id);
          matches.push(s);
        }
      }
    }
    return matches.slice(offset, offset + count);
  }

  async randomSongs(size: number, filter: RandomSongsFilter): Promise<Song[]> {
    await this.ensureSeeded();
    let pool = [...this.store.songs.values()];
    if (filter.genre) {
      const target = filter.genre.toLowerCase();
      pool = pool.filter((s) => (s.genres ?? []).some((g) => g.toLowerCase() === target));
      if (pool.length === 0) pool = await this.songsByGenre(filter.genre, Math.max(size, 25), 0);
    }
    if (filter.fromYear !== undefined) pool = pool.filter((s) => (s.year ?? 0) >= filter.fromYear!);
    if (filter.toYear !== undefined) pool = pool.filter((s) => (s.year ?? 0) <= filter.toYear!);
    return pool.sort(() => Math.random() - 0.5).slice(0, size);
  }

  async search(query: string, limits: SearchLimits): Promise<SearchResult> {
    const term = query.trim();
    if (!term) {
      await this.ensureSeeded();
      return {
        artists: [...this.store.artists.values()].slice(0, limits.artistCount),
        albums: [...this.store.albums.values()].slice(0, limits.albumCount),
        songs: [...this.store.songs.values()].slice(0, limits.songCount),
      };
    }

    const [songsBody, albumsBody, artistsBody] = await Promise.all([
      limits.songCount > 0
        ? this.getJson<{ results?: ItunesRow[] }>('search', { term, entity: 'song', media: 'music', limit: Math.min(200, limits.songCount) })
        : Promise.resolve({ results: [] }),
      limits.albumCount > 0
        ? this.getJson<{ results?: ItunesRow[] }>('search', { term, entity: 'album', media: 'music', limit: Math.min(200, limits.albumCount) })
        : Promise.resolve({ results: [] }),
      limits.artistCount > 0
        ? this.getJson<{ results?: ItunesRow[] }>('search', { term, entity: 'musicArtist', media: 'music', limit: Math.min(200, limits.artistCount) })
        : Promise.resolve({ results: [] }),
    ]);

    const songs = (songsBody.results ?? []).map((r) => this.ingestItunesSong(r)).filter((s): s is Song => s !== undefined).slice(0, limits.songCount);
    const albums: Album[] = [];
    for (const r of albumsBody.results ?? []) {
      const mapped = mapItunesAlbum(r);
      if (!mapped) continue;
      if (mapped.rawArtUrl) this.store.artworks.set(mapped.album.id, mapped.rawArtUrl);
      this.store.albums.set(mapped.album.id, mapped.album);
      albums.push(mapped.album);
    }
    const artists = (artistsBody.results ?? [])
      .map((r) => {
        const a = mapItunesArtist(r);
        if (a) this.store.artists.set(a.id, a);
        return a;
      })
      .filter((a): a is Artist => a !== undefined)
      .slice(0, limits.artistCount);

    return { artists, albums: albums.slice(0, limits.albumCount), songs };
  }

  async topSongs(artistName: string, count: number): Promise<Song[]> {
    const body = await this.getJson<{ results?: ItunesRow[] }>('search', {
      term: artistName,
      entity: 'song',
      media: 'music',
      attribute: 'artistTerm',
      limit: Math.min(200, Math.max(1, count)),
    });
    return (body.results ?? []).map((r) => this.ingestItunesSong(r)).filter((s): s is Song => s !== undefined).slice(0, count);
  }

  async previewUrl(id: string): Promise<string | undefined> {
    const cached = this.store.previews.get(id);
    if (cached) return cached;
    await this.song(id);
    return this.store.previews.get(id);
  }

  async coverArtUrl(id: string, size: number): Promise<string | undefined> {
    const cached = this.store.artworks.get(id);
    if (cached) return artworkAt(cached, size);
    if (!/^\d+$/.test(id)) return undefined;
    const body = await this.getJson<{ results?: ItunesRow[] }>('lookup', { id });
    const row = body.results?.[0];
    if (!row?.artworkUrl100) return undefined;
    this.store.artworks.set(id, row.artworkUrl100);
    return artworkAt(row.artworkUrl100, size);
  }

  async stats(): Promise<{ artists: number; albums: number; songs: number; genres: number }> {
    await this.ensureSeeded();
    return {
      artists: this.store.artists.size,
      albums: this.store.albums.size,
      songs: this.store.songs.size,
      genres: this.store.genres.size,
    };
  }
}

export class AppleMusicCatalog {
  private readonly previews = new Map<string, string>();
  private readonly artworks = new Map<string, string>();

  constructor(
    private readonly fetchFn: typeof fetch,
    private readonly storefront: string,
    private readonly tokens: DeveloperTokenSource,
    private readonly itunesFallback: ItunesCatalog,
  ) {}

  private async get<T>(path: string, params: Record<string, string | number> = {}): Promise<T | undefined> {
    const url = new URL(`${APPLE_API_ORIGIN}/catalog/${this.storefront}/${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const resp = await this.fetchFn(url.toString(), {
      headers: { authorization: `Bearer ${this.tokens.get()}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (resp.status === 404) return undefined;
    if (!resp.ok) throw new Error(`Apple Music API ${path} → HTTP ${resp.status}`);
    return (await resp.json()) as T;
  }

  private ingestSong(raw: AppleSong, albumId?: string): Song | undefined {
    const mapped = mapAppleSong(raw, albumId);
    if (!mapped) return undefined;
    if (mapped.previewUrl) this.previews.set(mapped.song.id, mapped.previewUrl);
    if (mapped.rawArtUrl) this.artworks.set(mapped.song.id, mapped.rawArtUrl);
    return mapped.song;
  }

  async song(id: string): Promise<Song | undefined> {
    const body = await this.get<{ data?: AppleSong[] }>(`songs/${encodeURIComponent(id)}`);
    const raw = body?.data?.[0];
    return raw ? this.ingestSong(raw) : undefined;
  }

  async album(id: string): Promise<{ album: Album; songs: Song[] } | undefined> {
    const body = await this.get<{ data?: AppleAlbum[] }>(`albums/${encodeURIComponent(id)}`);
    const raw = body?.data?.[0];
    const mapped = raw ? mapAppleAlbum(raw) : undefined;
    if (!raw || !mapped) return undefined;
    if (mapped.rawArtUrl) this.artworks.set(mapped.album.id, mapped.rawArtUrl);
    const songs = (raw.relationships?.tracks?.data ?? [])
      .map((s) => this.ingestSong(s, mapped.album.id))
      .filter((s): s is Song => s !== undefined);
    return { album: mapped.album, songs };
  }

  async artist(id: string): Promise<{ artist: Artist; albums: Album[] } | undefined> {
    const body = await this.get<{ data?: AppleArtist[] }>(`artists/${encodeURIComponent(id)}`, { include: 'albums' });
    const raw = body?.data?.[0];
    if (!raw?.id || !raw.attributes?.name) return undefined;
    if (raw.attributes.artwork?.url) this.artworks.set(raw.id, raw.attributes.artwork.url);
    const albums = (raw.relationships?.albums?.data ?? [])
      .map((a) => {
        const m = mapAppleAlbum(a);
        if (m?.rawArtUrl) this.artworks.set(m.album.id, m.rawArtUrl);
        return m?.album;
      })
      .filter((a): a is Album => a !== undefined);
    return { artist: { id: raw.id, name: raw.attributes.name, coverArt: raw.id, albumCount: albums.length }, albums };
  }

  async playlists(): Promise<Playlist[]> {
    const body = await this.get<{ results?: { playlists?: { data?: ApplePlaylist[] }[] } }>('charts', {
      types: 'playlists',
      limit: 20,
    });
    const groups = body?.results?.playlists ?? [];
    const list: Playlist[] = [];
    for (const group of groups) {
      for (const raw of group.data ?? []) {
        const pl = mapApplePlaylist(raw);
        if (pl) list.push(pl);
      }
    }
    return list;
  }

  async playlist(id: string): Promise<Playlist | undefined> {
    const body = await this.get<{ data?: ApplePlaylist[] }>(`playlists/${encodeURIComponent(id)}`, { include: 'tracks' });
    const raw = body?.data?.[0];
    if (!raw) return undefined;
    const songs = (raw.relationships?.tracks?.data ?? [])
      .map((s) => this.ingestSong(s))
      .filter((s): s is Song => s !== undefined);
    return mapApplePlaylist(raw, songs);
  }

  async search(query: string, limits: SearchLimits): Promise<SearchResult> {
    const term = query.trim();
    if (!term) return this.itunesFallback.search(query, limits);
    const body = await this.get<{
      results?: {
        songs?: { data?: AppleSong[] };
        albums?: { data?: AppleAlbum[] };
        artists?: { data?: AppleArtist[] };
      };
    }>('search', {
      term,
      types: 'songs,albums,artists',
      limit: Math.min(25, Math.max(limits.songCount, limits.albumCount, limits.artistCount, 1)),
    });
    const songs = (body?.results?.songs?.data ?? [])
      .map((s) => this.ingestSong(s))
      .filter((s): s is Song => s !== undefined)
      .slice(0, limits.songCount);
    const albums = (body?.results?.albums?.data ?? [])
      .map((a) => {
        const m = mapAppleAlbum(a);
        if (m?.rawArtUrl) this.artworks.set(m.album.id, m.rawArtUrl);
        return m?.album;
      })
      .filter((a): a is Album => a !== undefined)
      .slice(0, limits.albumCount);
    const artists = (body?.results?.artists?.data ?? [])
      .filter((a): a is AppleArtist & { id: string; attributes: { name: string } } => Boolean(a.id && a.attributes?.name))
      .map((a) => {
        if (a.attributes.artwork?.url) this.artworks.set(a.id, a.attributes.artwork.url);
        return { id: a.id, name: a.attributes.name, coverArt: a.id };
      })
      .slice(0, limits.artistCount);
    return { artists, albums, songs };
  }

  async streamUrl(id: string): Promise<string | undefined> {
    const cached = this.previews.get(id);
    if (cached) return cached;
    await this.song(id);
    return this.previews.get(id) ?? this.itunesFallback.previewUrl(id);
  }

  async coverArtUrl(id: string, size: number): Promise<string | undefined> {
    const cached = this.artworks.get(id);
    if (cached) return artworkAt(cached, size);
    return this.itunesFallback.coverArtUrl(id, size);
  }
}
