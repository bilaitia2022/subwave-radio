// YouTube Music as a SUB/WAVE router source: cookie-authenticated catalog via
// youtubei.js + signed-out audio URL resolution via the ytaudio (yt-dlp) sidecar,
// following the architecture of Radio_AI's ytmusic plugin.

import { defineSource, type Album, type Artist, type Playlist, type Song } from '../../sdk/index.js';
import { YtMusicClient } from './client.js';
import { toUpstreamError } from './errors.js';
import {
  LIKED_PLAYLIST_ID,
  LIKED_PLAYLIST_NAME,
  mapAlbum,
  mapArtist,
  mapPlaylistMeta,
  mapSong,
  mapSongs,
  rawThumbnailUrl,
  resizeArtworkUrl,
  sameList,
  toPlaylist,
  type PlaylistMeta,
  type UpstreamItem,
} from './mapping.js';
import { PageCursor } from './paging.js';
import { ResolverClient } from './resolver.js';

const LIBRARY_TTL_MS = 5 * 60_000;
const PLAYLIST_MEMO_TTL_MS = 60_000;
const DEFAULT_GENRES = ['Pop', 'Rock', 'Hip-Hop', 'Electronic', 'Indie', 'Jazz', 'R&B', 'Lo-Fi'];

interface LibrarySnapshot {
  at: number;
  albums: Album[];
  albumSongs: Map<string, Song[]>;
  songs: Map<string, Song>;
  artists: Map<string, Artist>;
  playlists: PlaylistMeta[];
  starred: Map<string, string>;
}

const isPlaylistId = (id: string): boolean => /^(?:VL|PL|LM|RD)/.test(id);

export default defineSource((ctx) => {
  const cookie = String(ctx.config.cookie ?? '').trim();
  const resolverUrl = String(ctx.config.resolverUrl ?? 'http://ytaudio:9322').trim();
  const rawIdx = Number(ctx.config.accountIndex ?? 0);
  const accountIndex = Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx <= 9 ? rawIdx : 0;

  if (!cookie) throw new Error('YouTube Music requires a signed-in Cookie header');
  if (!resolverUrl) throw new Error('YouTube Music requires an audio resolver URL');

  const resolver = new ResolverClient(ctx.fetch, resolverUrl);

  let clientPromise: Promise<YtMusicClient> | null = null;
  function getClient(): Promise<YtMusicClient> {
    clientPromise ??= YtMusicClient.create(ctx.fetch, cookie, accountIndex);
    clientPromise.catch(() => {
      clientPromise = null;
    });
    return clientPromise;
  }

  const artCache = new Map<string, string>();
  const songCache = new Map<string, Song>();
  const playlistMemo = new Map<string, { at: number; cursor: PageCursor }>();

  function rememberItemArt(id: string | undefined, item: UpstreamItem | undefined, fallback?: string): void {
    if (!id) return;
    const raw = (item ? rawThumbnailUrl(item) : undefined) ?? fallback;
    if (raw) artCache.set(id, raw);
  }

  function rememberSongs(items: readonly UpstreamItem[], fallbackAlbum?: { id?: string; name?: string }): Song[] {
    const mapped: Song[] = [];
    for (const item of items) {
      const s = mapSong(item, fallbackAlbum);
      if (!s) continue;
      songCache.set(s.id, s);
      rememberItemArt(s.id, item);
      if (s.albumId) rememberItemArt(s.albumId, item);
      mapped.push(s);
    }
    return mapped;
  }

  async function cursorFor(client: YtMusicClient, playlistId: string): Promise<PageCursor> {
    const now = Date.now();
    const cached = playlistMemo.get(playlistId);
    if (cached && now - cached.at < PLAYLIST_MEMO_TTL_MS) {
      cached.at = now;
      return cached.cursor;
    }
    const cursor = new PageCursor(() => client.playlistPage(playlistId));
    playlistMemo.set(playlistId, { at: now, cursor });
    return cursor;
  }

  let libSnapshot: LibrarySnapshot | null = null;
  let libInFlight: Promise<LibrarySnapshot> | null = null;

  async function getLibrarySnapshot(force = false): Promise<LibrarySnapshot> {
    if (!force && libSnapshot && Date.now() - libSnapshot.at < LIBRARY_TTL_MS) {
      return libSnapshot;
    }
    if (libInFlight) return libInFlight;

    libInFlight = (async (): Promise<LibrarySnapshot> => {
      const client = await getClient();
      await client.assertSignedIn();

      const [rawPlaylists, rawAlbums, rawSongs, rawArtists, liked] = await Promise.all([
        client.libraryPlaylists(),
        client.libraryAlbums(),
        client.librarySongs(),
        client.libraryArtists(),
        client.likedPlaylist(),
      ]);

      const songs = new Map<string, Song>();
      const artists = new Map<string, Artist>();
      const albumSongs = new Map<string, Song[]>();
      const albumsMap = new Map<string, Album>();
      const starred = new Map<string, string>();
      const playlists: PlaylistMeta[] = [];

      const recordSong = (s: Song) => {
        songs.set(s.id, s);
        songCache.set(s.id, s);
        if (s.artistId && s.artist && !artists.has(s.artistId)) {
          artists.set(s.artistId, { id: s.artistId, name: s.artist, coverArt: s.artistId });
        }
      };

      for (const item of rawArtists) {
        const a = mapArtist(item);
        if (!a) continue;
        artists.set(a.id, a);
        rememberItemArt(a.id, item);
      }

      for (const item of rawAlbums) {
        const a = mapAlbum(item);
        if (!a) continue;
        albumsMap.set(a.id, a);
        rememberItemArt(a.id, item);
      }

      for (const s of rememberSongs(rawSongs)) {
        recordSong(s);
      }

      for (const item of rawPlaylists) {
        const meta = mapPlaylistMeta(item);
        if (!meta) continue;
        playlists.push(meta);
        if (meta.artwork) artCache.set(meta.id, meta.artwork);
      }

      if (liked && liked.items.length > 0) {
        const likedSongs = rememberSongs(liked.items, { id: LIKED_PLAYLIST_ID, name: liked.name ?? LIKED_PLAYLIST_NAME });
        const epoch = new Date(0).toISOString();
        for (const s of likedSongs) {
          recordSong(s);
          starred.set(s.id, epoch);
        }
        if (!playlists.some((p) => sameList(p.id, LIKED_PLAYLIST_ID))) {
          playlists.unshift({
            id: LIKED_PLAYLIST_ID,
            name: liked.name ?? LIKED_PLAYLIST_NAME,
            trackCount: likedSongs.length,
          });
        }
        albumSongs.set(LIKED_PLAYLIST_ID, likedSongs);
        if (!albumsMap.has(LIKED_PLAYLIST_ID)) {
          albumsMap.set(LIKED_PLAYLIST_ID, {
            id: LIKED_PLAYLIST_ID,
            name: liked.name ?? LIKED_PLAYLIST_NAME,
            artist: 'YouTube Music',
            coverArt: likedSongs[0]?.id ?? LIKED_PLAYLIST_ID,
            songCount: likedSongs.length,
            duration: likedSongs.reduce((acc, s) => acc + (s.duration ?? 0), 0),
          });
        }
      }

      // Surface user playlists as albums too when not already represented, so
      // SUB/WAVE's albumList -> album library walk indexes all playlist tracks.
      for (const pl of playlists) {
        if (albumsMap.has(pl.id)) continue;
        albumsMap.set(pl.id, {
          id: pl.id,
          name: pl.name,
          artist: 'YouTube Music',
          coverArt: pl.id,
          songCount: pl.trackCount,
        });
      }

      // Group saved library songs into a synthetic album if no albums/playlists exist.
      if (albumsMap.size === 0 && songs.size > 0) {
        const savedList = [...songs.values()];
        albumsMap.set('YTLIBSONGS', {
          id: 'YTLIBSONGS',
          name: 'YouTube Music Library',
          artist: 'YouTube Music',
          coverArt: savedList[0]?.id ?? 'YTLIBSONGS',
          songCount: savedList.length,
          duration: savedList.reduce((acc, s) => acc + (s.duration ?? 0), 0),
        });
        albumSongs.set('YTLIBSONGS', savedList);
      }

      const snap: LibrarySnapshot = {
        at: Date.now(),
        albums: [...albumsMap.values()],
        albumSongs,
        songs,
        artists,
        playlists,
        starred,
      };
      libSnapshot = snap;
      return snap;
    })();

    try {
      return await libInFlight;
    } finally {
      libInFlight = null;
    }
  }

  function invalidatePlaylistCaches(playlistId?: string): void {
    libSnapshot = null;
    if (!playlistId) {
      playlistMemo.clear();
      return;
    }
    const raw = playlistId.replace(/^VL/, '');
    playlistMemo.delete(playlistId);
    playlistMemo.delete(raw);
    playlistMemo.delete(`VL${raw}`);
  }

  async function playlistWithSongs(client: YtMusicClient, playlistId: string, nameHint?: string): Promise<Playlist | undefined> {
    try {
      const cursor = await cursorFor(client, playlistId);
      const items = await cursor.through();
      const songs = rememberSongs(items, { id: playlistId, name: nameHint ?? 'YouTube Music' });
      const snap = libSnapshot;
      const meta = snap?.playlists.find((p) => sameList(p.id, playlistId));
      return toPlaylist(meta ?? { id: playlistId, name: nameHint ?? playlistId }, songs);
    } catch (error) {
      throw toUpstreamError(error, 'authenticated');
    }
  }

  async function resolveSongsFallback(songIds: string[]): Promise<Song[]> {
    const out: Song[] = [];
    for (const id of songIds) {
      const s = await getSongById(id).catch(() => undefined);
      out.push(s ?? { id, title: id });
    }
    return out;
  }

  async function getSongById(id: string): Promise<Song | undefined> {
    const cached = songCache.get(id) ?? libSnapshot?.songs.get(id);
    if (cached) return cached;
    const client = await getClient();
    try {
      const item = await client.track(id);
      if (!item) return undefined;
      return rememberSongs([item])[0];
    } catch (error) {
      throw toUpstreamError(error, 'public');
    }
  }

  return {
    song: getSongById,

    async album(id) {
      const snap = await getLibrarySnapshot().catch(() => null);
      if (id === 'YTLIBSONGS' && snap) {
        const al = snap.albums.find((a) => a.id === id);
        const list = snap.albumSongs.get(id) ?? [];
        return al ? { album: al, songs: list } : undefined;
      }
      const client = await getClient();
      if (isPlaylistId(id) || snap?.playlists.some((p) => sameList(p.id, id))) {
        const cachedSongs = snap?.albumSongs.get(id);
        const meta = snap?.playlists.find((p) => sameList(p.id, id));
        if (cachedSongs) {
          return {
            album: {
              id,
              name: meta?.name ?? LIKED_PLAYLIST_NAME,
              artist: 'YouTube Music',
              coverArt: cachedSongs[0]?.id ?? id,
              songCount: cachedSongs.length,
              duration: cachedSongs.reduce((acc, s) => acc + (s.duration ?? 0), 0),
            },
            songs: cachedSongs,
          };
        }
        const pl = await playlistWithSongs(client, id, meta?.name);
        if (!pl) return undefined;
        return {
          album: {
            id: pl.id,
            name: pl.name,
            artist: 'YouTube Music',
            coverArt: pl.songs[0]?.id ?? pl.id,
            songCount: pl.songs.length,
            duration: pl.songs.reduce((acc, s) => acc + (s.duration ?? 0), 0),
          },
          songs: pl.songs,
        };
      }

      try {
        const hit = await client.getAlbum(id);
        if (!hit) return undefined;
        if (hit.artwork) artCache.set(id, hit.artwork);
        const songs = rememberSongs(hit.items, { id: hit.id, name: hit.title });
        const album: Album = {
          id: hit.id,
          name: hit.title,
          artist: hit.artist,
          artistId: hit.artistId,
          coverArt: hit.id,
          songCount: songs.length,
          duration: songs.reduce((acc, s) => acc + (s.duration ?? 0), 0),
          year: hit.year,
        };
        return { album, songs };
      } catch (error) {
        throw toUpstreamError(error, 'public');
      }
    },

    async artist(id) {
      const client = await getClient();
      try {
        const hit = await client.getArtist(id);
        if (!hit) {
          const cached = libSnapshot?.artists.get(id);
          return cached ? { artist: cached, albums: [] } : undefined;
        }
        if (hit.artwork) artCache.set(id, hit.artwork);
        const albums = hit.albums
          .map((item) => {
            const a = mapAlbum(item);
            if (a) rememberItemArt(a.id, item);
            return a;
          })
          .filter((a): a is Album => a !== undefined);
        return {
          artist: { id: hit.id, name: hit.name, coverArt: hit.id, albumCount: albums.length },
          albums,
        };
      } catch (error) {
        throw toUpstreamError(error, 'public');
      }
    },

    async artists() {
      const snap = await getLibrarySnapshot();
      return [...snap.artists.values()];
    },

    async genres() {
      return DEFAULT_GENRES.map((name) => ({ name }));
    },

    async albumList(type, size, offset) {
      const snap = await getLibrarySnapshot();
      const list = [...snap.albums];
      if (type === 'alphabeticalByName') {
        list.sort((a, b) => a.name.localeCompare(b.name));
      } else if (type === 'random') {
        list.sort(() => Math.random() - 0.5);
        return list.slice(0, size);
      } else if (type === 'newest') {
        list.sort((a, b) => (b.year ?? 0) - (a.year ?? 0));
      } else if (type === 'frequent') {
        list.sort((a, b) => (b.songCount ?? 0) - (a.songCount ?? 0));
      }
      return list.slice(offset, offset + size);
    },

    async songsByGenre(genre, count, offset) {
      const client = await getClient();
      try {
        const rows = await client.searchSongs(genre, offset + count);
        return rememberSongs(rows).slice(offset, offset + count);
      } catch (error) {
        throw toUpstreamError(error, 'public');
      }
    },

    async randomSongs(size, filter) {
      const snap = await getLibrarySnapshot();
      let pool = [...snap.songs.values()];
      if (filter.fromYear !== undefined) pool = pool.filter((s) => (s.year ?? 0) >= filter.fromYear!);
      if (filter.toYear !== undefined) pool = pool.filter((s) => (s.year ?? 0) <= filter.toYear!);

      if (pool.length === 0 || filter.genre) {
        const client = await getClient();
        const rows = await client.searchSongs(filter.genre || 'music', Math.max(size, 25));
        pool = rememberSongs(rows);
        if (filter.fromYear !== undefined) pool = pool.filter((s) => (s.year ?? 0) >= filter.fromYear!);
        if (filter.toYear !== undefined) pool = pool.filter((s) => (s.year ?? 0) <= filter.toYear!);
      }
      return [...pool].sort(() => Math.random() - 0.5).slice(0, size);
    },

    async search(query, limits) {
      const q = query.trim();
      if (!q) {
        const snap = await getLibrarySnapshot();
        return {
          artists: [...snap.artists.values()].slice(0, limits.artistCount),
          albums: snap.albums.slice(0, limits.albumCount),
          songs: [...snap.songs.values()].slice(0, limits.songCount),
        };
      }
      const client = await getClient();
      try {
        const [rawSongs, rawAlbums, rawArtists] = await Promise.all([
          limits.songCount > 0 ? client.searchSongs(q, limits.songCount) : Promise.resolve([]),
          limits.albumCount > 0 ? client.searchAlbums(q, limits.albumCount) : Promise.resolve([]),
          limits.artistCount > 0 ? client.searchArtists(q, limits.artistCount) : Promise.resolve([]),
        ]);
        const songs = rememberSongs(rawSongs).slice(0, limits.songCount);
        const albums = rawAlbums
          .map((item) => {
            const a = mapAlbum(item);
            if (a) rememberItemArt(a.id, item);
            return a;
          })
          .filter((a): a is Album => a !== undefined)
          .slice(0, limits.albumCount);
        const artists = rawArtists
          .map((item) => {
            const a = mapArtist(item);
            if (a) rememberItemArt(a.id, item);
            return a;
          })
          .filter((a): a is Artist => a !== undefined)
          .slice(0, limits.artistCount);
        return { artists, albums, songs };
      } catch (error) {
        throw toUpstreamError(error, 'public');
      }
    },

    async similarSongs(id, count) {
      const client = await getClient();
      const rows = await client.getUpNext(id, count);
      return rememberSongs(rows);
    },

    async topSongs(artistName, count) {
      const client = await getClient();
      try {
        const rows = await client.searchSongs(artistName, count);
        return rememberSongs(rows).slice(0, count);
      } catch (error) {
        throw toUpstreamError(error, 'public');
      }
    },

    async starred() {
      const snap = await getLibrarySnapshot();
      return snap.starred;
    },

    async starredSongs() {
      const snap = await getLibrarySnapshot();
      return [...snap.starred.keys()].map((id) => snap.songs.get(id)).filter((s): s is Song => s !== undefined);
    },

    async playlists() {
      const snap = await getLibrarySnapshot();
      const client = await getClient();
      const out: Playlist[] = [];
      for (const meta of snap.playlists) {
        const cached = snap.albumSongs.get(meta.id);
        if (cached) {
          out.push(toPlaylist(meta, cached));
        } else {
          const pl = await playlistWithSongs(client, meta.id, meta.name);
          if (pl) out.push(pl);
        }
      }
      return out;
    },

    async playlist(id) {
      const snap = await getLibrarySnapshot().catch(() => null);
      const cached = snap?.albumSongs.get(id);
      const meta = snap?.playlists.find((p) => sameList(p.id, id));
      if (cached && meta) return toPlaylist(meta, cached);
      const client = await getClient();
      return playlistWithSongs(client, id, meta?.name);
    },

    async createPlaylist(name, songIds) {
      const client = await getClient();
      try {
        const id = await client.createPlaylist(name, songIds);
        invalidatePlaylistCaches(id);
        const pl = await playlistWithSongs(client, id, name).catch(() => undefined);
        if (pl && (songIds.length === 0 || pl.songs.length > 0)) return pl;
        return toPlaylist({ id, name }, await resolveSongsFallback(songIds));
      } catch (error) {
        throw toUpstreamError(error, 'authenticated');
      }
    },

    async overwritePlaylist(id, name, songIds) {
      const client = await getClient();
      try {
        const ok = await client.overwritePlaylist(id, name, songIds);
        if (!ok) return undefined;
        invalidatePlaylistCaches(id);
        const pl = await playlistWithSongs(client, id, name).catch(() => undefined);
        if (pl && (songIds.length === 0 || pl.songs.length > 0)) return pl;
        return toPlaylist({ id, name: name ?? id }, await resolveSongsFallback(songIds));
      } catch (error) {
        throw toUpstreamError(error, 'authenticated');
      }
    },

    async updatePlaylist(id, patch) {
      const client = await getClient();
      try {
        const ok = await client.updatePlaylist(id, patch);
        if (!ok) return undefined;
        invalidatePlaylistCaches(id);
        const pl = await playlistWithSongs(client, id, patch.name).catch(() => undefined);
        return pl ?? toPlaylist({ id, name: patch.name ?? id }, []);
      } catch (error) {
        throw toUpstreamError(error, 'authenticated');
      }
    },

    async deletePlaylist(id) {
      const client = await getClient();
      try {
        const ok = await client.deletePlaylist(id);
        if (ok) invalidatePlaylistCaches(id);
        return ok;
      } catch (error) {
        throw toUpstreamError(error, 'authenticated');
      }
    },

    async lyrics(id) {
      const s = await getSongById(id);
      if (!s) return undefined;
      const client = await getClient();
      const lines = await client.getLyrics(id);
      return lines ? { displayArtist: s.artist, displayTitle: s.title, lines } : null;
    },

    async stream(id, { range }) {
      return resolver.resolve(id, range);
    },

    async coverArt(id, size) {
      const cached = artCache.get(id);
      if (cached) return { url: resizeArtworkUrl(cached, size) };
      if (/^[A-Za-z0-9_-]{11}$/.test(id)) {
        return { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` };
      }
      const client = await getClient();
      const item = await client.track(id).catch(() => undefined);
      const raw = item ? rawThumbnailUrl(item) : undefined;
      if (raw) {
        artCache.set(id, raw);
        return { url: resizeArtworkUrl(raw, size) };
      }
      return undefined;
    },

    async stats() {
      const client = await getClient();
      await Promise.all([client.assertSignedIn(), resolver.checkHealth()]);
      const snap = await getLibrarySnapshot();
      return {
        artists: snap.artists.size,
        albums: snap.albums.length,
        songs: snap.songs.size,
        genres: DEFAULT_GENRES.length,
      };
    },

    close() {
      libSnapshot = null;
      playlistMemo.clear();
      songCache.clear();
      artCache.clear();
      resolver.clear();
      clientPromise = null;
    },
  };
});
