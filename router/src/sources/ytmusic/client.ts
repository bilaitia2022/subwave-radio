// InnerTube (youtubei.js) session wrapper for YouTube Music.
// Adapted from Radio_AI's ytmusic.client.ts with cookie authentication and account index.

import { Innertube, Log, Utils } from 'youtubei.js';
import { isUnavailable, YtMusicAuthError } from './errors.js';
import { LIKED_PLAYLIST_ID, type UpstreamItem } from './mapping.js';
import { pageOf, rowsOf, walk, type Page } from './paging.js';

function collectSetIds(node: unknown, out: { videoId: string; setVideoId: string }[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectSetIds(item, out);
    return;
  }
  const rec = node as Record<string, unknown>;
  const pid = rec.playlistItemData as { videoId?: unknown; playlistSetVideoId?: unknown } | undefined;
  if (pid && typeof pid.videoId === 'string' && typeof pid.playlistSetVideoId === 'string') {
    out.push({ videoId: pid.videoId, setVideoId: pid.playlistSetVideoId });
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') collectSetIds(val, out);
  }
}

export interface AlbumPageResult {
  id: string;
  title: string;
  artist?: string;
  artistId?: string;
  year?: number;
  artwork?: string;
  items: UpstreamItem[];
}

export interface ArtistPageResult {
  id: string;
  name: string;
  artwork?: string;
  albums: UpstreamItem[];
}

export class YtMusicClient {
  private constructor(private readonly inner: Innertube) {}

  static fromInnertube(inner: Innertube): YtMusicClient {
    return new YtMusicClient(inner);
  }

  static async create(fetchFn: typeof fetch, cookie: string, accountIndex = 0): Promise<YtMusicClient> {
    Log.setLevel(Log.Level.NONE);
    const inner = await Innertube.create({
      cookie,
      account_index: accountIndex,
      fetch: (input, init) => fetchFn(input, init),
      retrieve_player: false,
    });
    return new YtMusicClient(inner);
  }

  /**
   * Verify the cookie against the account endpoint (never search, which works signed out,
   * and never an empty library section, which throws the same ParsingError as signed-out).
   */
  async assertSignedIn(): Promise<string> {
    try {
      const info = await this.inner.account.getInfo();
      const accounts =
        (info as { contents?: { contents?: { account_name?: { text?: string } }[] } })?.contents?.contents ?? [];
      const name = accounts[0]?.account_name?.text?.trim();
      if (!name) {
        throw new YtMusicAuthError('YouTube Music did not accept the cookie (no signed-in account found)');
      }
      return name;
    } catch (error) {
      if (error instanceof YtMusicAuthError) throw error;
      const msg = error instanceof Error ? error.message : String(error);
      throw new YtMusicAuthError(`YouTube Music did not accept the cookie: ${msg}`);
    }
  }

  private async libraryFilter(filter: 'Playlists' | 'Albums' | 'Songs' | 'Artists'): Promise<UpstreamItem[]> {
    try {
      const library = await this.inner.music.getLibrary();
      const filtered = await library.applyFilter(filter);
      return rowsOf((filtered as { contents?: unknown[] })?.contents?.[0] ?? filtered);
    } catch (error) {
      if (!(error instanceof Utils.ParsingError)) throw error;
      await this.assertSignedIn();
      return [];
    }
  }

  libraryPlaylists(): Promise<UpstreamItem[]> {
    return this.libraryFilter('Playlists');
  }

  libraryAlbums(): Promise<UpstreamItem[]> {
    return this.libraryFilter('Albums');
  }

  librarySongs(): Promise<UpstreamItem[]> {
    return this.libraryFilter('Songs');
  }

  libraryArtists(): Promise<UpstreamItem[]> {
    return this.libraryFilter('Artists');
  }

  async playlistPage(playlistId: string): Promise<Page> {
    return pageOf(await this.inner.music.getPlaylist(playlistId));
  }

  async likedPlaylist(): Promise<{ name?: string; items: UpstreamItem[] } | undefined> {
    try {
      const playlist = await this.inner.music.getPlaylist(LIKED_PLAYLIST_ID);
      const header = (playlist as { header?: { title?: { text?: string } } })?.header?.title?.text;
      return { name: header, items: rowsOf(playlist) };
    } catch {
      return undefined;
    }
  }

  async searchSongs(query: string, limit?: number): Promise<UpstreamItem[]> {
    const results = await this.inner.music.search(query, { type: 'song' });
    return walk(pageOf(results), limit);
  }

  async searchAlbums(query: string, limit?: number): Promise<UpstreamItem[]> {
    const results = await this.inner.music.search(query, { type: 'album' });
    return walk(pageOf(results), limit);
  }

  async searchArtists(query: string, limit?: number): Promise<UpstreamItem[]> {
    const results = await this.inner.music.search(query, { type: 'artist' });
    return walk(pageOf(results), limit);
  }

  async track(trackId: string): Promise<UpstreamItem | undefined> {
    try {
      const info = await this.inner.music.getInfo(trackId);
      const basic = (info as { basic_info?: Record<string, unknown> })?.basic_info;
      if (!basic) return undefined;

      return {
        id: (basic.id as string | undefined) ?? trackId,
        title: basic.title as string | undefined,
        duration: { seconds: basic.duration as number | undefined },
        artists: basic.author ? [{ name: basic.author as string, channel_id: basic.channel_id as string | undefined }] : [],
        thumbnails: basic.thumbnail as { url: string }[] | undefined,
      };
    } catch (error) {
      if (isUnavailable(error)) return undefined;
      throw error;
    }
  }

  async getAlbum(albumId: string): Promise<AlbumPageResult | undefined> {
    try {
      const album = await this.inner.music.getAlbum(albumId);
      const header = album.header as
        | {
            title?: { text?: string };
            subtitle?: { text?: string };
            author?: { name?: string; channel_id?: string };
            thumbnails?: { url: string }[];
            thumbnail?: { contents?: { url: string }[] };
          }
        | undefined;
      const title = header?.title?.text?.trim();
      if (!title) return undefined;
      const subText = header?.subtitle?.text ?? '';
      const yearMatch = subText.match(/\b(19\d{2}|20\d{2})\b/);
      const artwork = header?.thumbnails?.[0]?.url ?? header?.thumbnail?.contents?.[0]?.url;
      return {
        id: albumId,
        title,
        artist: header?.author?.name?.trim(),
        artistId: header?.author?.channel_id?.trim(),
        year: yearMatch ? Number(yearMatch[1]) : undefined,
        artwork,
        items: (album.contents ?? []) as unknown as UpstreamItem[],
      };
    } catch (error) {
      if (isUnavailable(error)) return undefined;
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes('not found') || msg.includes('404') || msg.includes('400')) return undefined;
      throw error;
    }
  }

  async getArtist(artistId: string): Promise<ArtistPageResult | undefined> {
    try {
      const artist = await this.inner.music.getArtist(artistId);
      const header = artist.header as
        | {
            title?: { text?: string };
            thumbnail?: { contents?: { url: string }[] };
            thumbnails?: { url: string }[];
          }
        | undefined;
      const name = header?.title?.text?.trim();
      if (!name) return undefined;
      const artwork = header?.thumbnails?.[0]?.url ?? header?.thumbnail?.contents?.[0]?.url;
      const albums: UpstreamItem[] = [];
      for (const section of artist.sections ?? []) {
        const contents = (section as { contents?: UpstreamItem[] })?.contents ?? [];
        for (const item of contents) {
          if (item?.item_type === 'album') albums.push(item);
        }
      }
      return { id: artistId, name, artwork, albums };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes('not found') || msg.includes('404') || msg.includes('400')) return undefined;
      throw error;
    }
  }

  async getLyrics(trackId: string): Promise<string[] | null> {
    try {
      const shelf = await this.inner.music.getLyrics(trackId);
      const text = (shelf as { description?: { text?: string } } | undefined)?.description?.text;
      if (!text) return null;
      const lines = text
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l, i, arr) => l.length > 0 || (i > 0 && arr[i - 1]!.length > 0));
      return lines.length ? lines : null;
    } catch {
      return null;
    }
  }

  async getUpNext(trackId: string, limit: number): Promise<UpstreamItem[]> {
    try {
      const panel = await this.inner.music.getUpNext(trackId);
      const items = (panel as { contents?: UpstreamItem[] })?.contents ?? [];
      return items
        .filter((item) => (item?.video_id ?? item?.id) && (item?.video_id ?? item?.id) !== trackId)
        .slice(0, limit);
    } catch {
      return [];
    }
  }

  private rawPlaylistId(playlistId: string): string {
    return playlistId.replace(/^VL/, '');
  }

  private assertEditablePlaylistId(playlistId: string): string {
    const rawId = this.rawPlaylistId(playlistId);
    if (!rawId || rawId === 'LM') {
      throw new Error('Liked Music cannot be modified or deleted as a playlist');
    }
    return rawId;
  }

  private async playlistEntriesForEdit(
    playlistId: string,
  ): Promise<{ editable: boolean; entries: { videoId: string; setVideoId: string }[] } | undefined> {
    const rawId = this.assertEditablePlaylistId(playlistId);
    const entries: { videoId: string; setVideoId: string }[] = [];
    let webLoaded = false;

    try {
      let current = await this.inner.getPlaylist(rawId);
      webLoaded = true;
      if (current.info?.is_editable === false) {
        throw new Error(`Playlist ${playlistId} is not editable by this YouTube Music account`);
      }
      for (let page = 0; page < 40; page++) {
        for (const item of current.items ?? []) {
          const rec = item as unknown as { id?: string; set_video_id?: string };
          if (rec.id && rec.set_video_id) {
            entries.push({ videoId: rec.id, setVideoId: rec.set_video_id });
          }
        }
        if (!current.has_continuation) break;
        try {
          current = await current.getContinuation();
        } catch {
          break;
        }
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes('is not editable')) throw error;
      if (msg.toLowerCase().includes('not found') || msg.includes('404') || msg.toLowerCase().includes('does not exist')) {
        return undefined;
      }
      if (!(error instanceof Utils.ParsingError)) throw error;
    }

    if (!webLoaded || entries.length === 0) {
      try {
        let musicPl = await this.inner.music.getPlaylist(playlistId);
        for (let page = 0; page < 40; page++) {
          collectSetIds(musicPl.page, entries);
          if (!musicPl.has_continuation) break;
          musicPl = await musicPl.getContinuation();
        }
      } catch (error) {
        if (!webLoaded) {
          const msg = error instanceof Error ? error.message : String(error);
          if (msg.toLowerCase().includes('not found') || msg.includes('404')) return undefined;
          throw error;
        }
      }
    }
    return { editable: true, entries };
  }

  private async executeEditActions(rawId: string, actions: Record<string, unknown>[]): Promise<void> {
    const CHUNK = 100;
    for (let i = 0; i < actions.length; i += CHUNK) {
      const batch = actions.slice(i, i + CHUNK);
      const res = await this.inner.actions.execute('browse/edit_playlist', {
        playlistId: rawId,
        actions: batch,
      });
      if (!res.success) {
        throw new Error(`YouTube Music failed to edit playlist (${res.status_code})`);
      }
    }
  }

  async createPlaylist(title: string, videoIds: string[]): Promise<string> {
    const first = videoIds.slice(0, 100);
    const rest = videoIds.slice(100);
    const res = await this.inner.actions.execute('playlist/create', {
      title,
      privacyStatus: 'PRIVATE',
      ...(first.length ? { videoIds: first } : {}),
    });
    const createdId = (res.data as { playlistId?: string } | undefined)?.playlistId;
    if (!res.success || !createdId) {
      throw new Error(`YouTube Music failed to create playlist (${res.status_code})`);
    }
    if (rest.length) {
      await this.executeEditActions(
        createdId,
        rest.map((id) => ({ action: 'ACTION_ADD_VIDEO', addedVideoId: id })),
      );
    }
    return `VL${createdId}`;
  }

  async overwritePlaylist(playlistId: string, name: string | undefined, songIds: string[]): Promise<boolean> {
    const rawId = this.assertEditablePlaylistId(playlistId);
    const current = await this.playlistEntriesForEdit(playlistId);
    if (!current) return false;

    const actions: Record<string, unknown>[] = [];
    for (const entry of current.entries) {
      actions.push({ action: 'ACTION_REMOVE_VIDEO', setVideoId: entry.setVideoId });
    }
    for (const id of songIds) {
      actions.push({ action: 'ACTION_ADD_VIDEO', addedVideoId: id });
    }
    if (name !== undefined && name.trim() !== '') {
      actions.push({ action: 'ACTION_SET_PLAYLIST_NAME', playlistName: name.trim() });
    }
    if (actions.length) {
      await this.executeEditActions(rawId, actions);
    }
    return true;
  }

  async updatePlaylist(
    playlistId: string,
    patch: { name?: string; comment?: string; addIds?: string[]; removeIndexes?: number[] },
  ): Promise<boolean> {
    const rawId = this.assertEditablePlaylistId(playlistId);
    const needEntries = Boolean(patch.removeIndexes?.length);
    const current = needEntries ? await this.playlistEntriesForEdit(playlistId) : undefined;
    if (needEntries && !current) return false;

    if (!needEntries) {
      // Verify playlist exists even when only patching metadata or adding tracks.
      try {
        await this.inner.music.getPlaylist(playlistId);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (msg.toLowerCase().includes('not found') || msg.includes('404')) return false;
        throw error;
      }
    }

    const actions: Record<string, unknown>[] = [];
    if (patch.name !== undefined && patch.name.trim() !== '') {
      actions.push({ action: 'ACTION_SET_PLAYLIST_NAME', playlistName: patch.name.trim() });
    }
    if (patch.comment !== undefined) {
      actions.push({ action: 'ACTION_SET_PLAYLIST_DESCRIPTION', playlistDescription: patch.comment });
    }
    for (const idx of patch.removeIndexes ?? []) {
      const entry = current?.entries[idx];
      if (entry) {
        actions.push({ action: 'ACTION_REMOVE_VIDEO', setVideoId: entry.setVideoId });
      }
    }
    for (const id of patch.addIds ?? []) {
      actions.push({ action: 'ACTION_ADD_VIDEO', addedVideoId: id });
    }
    if (actions.length) {
      await this.executeEditActions(rawId, actions);
    }
    return true;
  }

  async deletePlaylist(playlistId: string): Promise<boolean> {
    const rawId = this.assertEditablePlaylistId(playlistId);
    try {
      await this.inner.music.getPlaylist(playlistId);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.toLowerCase().includes('not found') || msg.includes('404')) return false;
      throw error;
    }
    const res = await this.inner.actions.execute('playlist/delete', { playlistId: rawId });
    if (!res.success) {
      throw new Error(`YouTube Music failed to delete playlist (${res.status_code})`);
    }
    return true;
  }
}
