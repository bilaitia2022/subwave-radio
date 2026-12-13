// Tests for the YouTube Music built-in router source: manifest, mapping,
// paging, cookie auth error classification, and ytaudio resolver client.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Utils } from 'youtubei.js';
import { loadPlugin } from '../src/host/loader.js';
import { resolveConfig } from '../src/host/manifest.js';
import { prefixedCodec } from '../src/host/ids.js';
import { YtMusicClient } from '../src/sources/ytmusic/client.js';
import { YtMusicAuthError, toUpstreamError } from '../src/sources/ytmusic/errors.js';
import {
  EXPLICIT_BADGE_ICON,
  mapAlbum,
  mapPlaylistMeta,
  mapSong,
  resizeArtworkUrl,
} from '../src/sources/ytmusic/mapping.js';
import { PageCursor, pageOf, rowsOf, walk } from '../src/sources/ytmusic/paging.js';
import { ResolverClient, applyRangeCompatibility } from '../src/sources/ytmusic/resolver.js';

const here = dirname(fileURLToPath(import.meta.url));
const YTMUSIC_DIR = resolve(here, '../src/sources/ytmusic');

test('ytmusic manifest loads and requires cookie + resolverUrl', async () => {
  const loaded = await loadPlugin(YTMUSIC_DIR, true);
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.manifest?.name, 'ytmusic');
  assert.equal(loaded.manifest?.idPrefix, 'ytm');
  assert.equal(typeof loaded.factory, 'function');

  const missing = resolveConfig(loaded.manifest!, {});
  assert.deepEqual(missing.missing, ['cookie']);
  assert.equal(missing.values.resolverUrl, 'http://ytaudio:9322');
});

test('ytmusic maps songs, albums, playlists, explicit badges, and stable artwork URLs', () => {
  const codec = prefixedCodec('ytm');
  const song = mapSong({
    id: 'dQw4w9WgXcQ',
    item_type: 'song',
    title: 'Never Gonna Give You Up',
    artists: [{ name: 'Rick Astley', channel_id: 'UCuAXFkgsw1L7xaCfnd5JJOw' }],
    album: { id: 'MPREb_12345', name: 'Whenever You Need Somebody' },
    duration: { seconds: 213 },
    year: '1987',
    badges: [{ icon_type: EXPLICIT_BADGE_ICON, label: 'Explicit' }],
    thumbnails: [{ url: 'https://lh3.googleusercontent.com/abc=w120-h120-l90-rj' }],
  });
  assert.ok(song);
  assert.equal(song.title, 'Never Gonna Give You Up');
  assert.equal(song.artist, 'Rick Astley');
  assert.equal(song.album, 'Whenever You Need Somebody');
  assert.equal(song.duration, 213);
  assert.equal(song.year, 1987);
  assert.equal(song.explicitStatus, 'explicit');
  assert.ok(codec.encode(song.id));

  assert.equal(
    resizeArtworkUrl('https://lh3.googleusercontent.com/abc=w120-h120-l90-rj', 512),
    'https://lh3.googleusercontent.com/abc=w512-h512-l90-rj',
  );

  const album = mapAlbum({ id: 'MPREb_12345', item_type: 'album', title: 'Dummy', year: 1994 });
  assert.equal(album?.name, 'Dummy');
  assert.equal(album?.year, 1994);

  // Non-playlist UI items (e.g. "New playlist" button) are ignored.
  assert.equal(mapPlaylistMeta({ item_type: 'endpoint', title: 'New playlist' }), undefined);
  const pl = mapPlaylistMeta({ id: 'VLPL123', item_type: 'playlist', title: 'Late Night', item_count: '42 songs' });
  assert.deepEqual(pl, { id: 'VLPL123', name: 'Late Night', comment: undefined, trackCount: 42, artwork: undefined });
});

test('ytmusic paging handles search shelves, continuations, and PageCursor', async () => {
  assert.equal(rowsOf({ contents: [{ contents: [{ id: 'a' }] }, { contents: [{ id: 'b' }] }] }).length, 2);
  assert.equal(rowsOf({ contents: { contents: [{ id: 'c' }] } }).length, 1);

  let pageCalls = 0;
  const makePage = (n: number): any => ({
    items: [{ id: `t${n}` }],
    ...(n < 3 ? { getContinuation: async () => makePage(n + 1) } : {}),
  });
  const walked = await walk(pageOf(makePage(1)), 2);
  assert.deepEqual(walked.map((x) => x.id), ['t1', 't2']);

  const cursor = new PageCursor(async () => {
    pageCalls++;
    return { items: [{ id: '1' }], next: async () => ({ items: [{ id: '2' }] }) };
  });
  assert.equal((await cursor.through(1)).length, 1);
  assert.equal((await cursor.through(2)).length, 2);
  assert.equal(pageCalls, 1, 'PageCursor reuses the initial fetch across offsets');
});

test('ytmusic classifies ParsingError on authenticated calls as cookie auth failure', () => {
  const err = new Utils.ParsingError('Expected Grid, got ItemSection');
  assert.ok(toUpstreamError(err, 'authenticated') instanceof YtMusicAuthError);
  assert.equal(toUpstreamError(err, 'public') instanceof YtMusicAuthError, false);
});

test('ytmusic ResolverClient resolves URLs from ytaudio and strips range= when Range header is set', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.url === '/resolve') {
      res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          url: 'https://rr1.googlevideo.com/videoplayback?expire=9999999999&itag=140&range=0-4095',
          expiresAt: Date.now() + 600_000,
          mimeType: 'audio/mp4',
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address() as { port: number };
  try {
    const client = new ResolverClient(fetch, `http://127.0.0.1:${addr.port}`);
    await client.checkHealth();
    const whole = (await client.resolve('dQw4w9WgXcQ')) as { url: string };
    assert.match(whole.url, /&range=0-4095$/);

    const ranged = (await client.resolve('dQw4w9WgXcQ', 'bytes=0-1023')) as { url: string };
    assert.equal(ranged.url, 'https://rr1.googlevideo.com/videoplayback?expire=9999999999&itag=140');
    assert.equal(applyRangeCompatibility('https://x/v?range=0-10&a=1', 'bytes=0-1'), 'https://x/v?a=1');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('ytmusic supports createPlaylist, overwritePlaylist, updatePlaylist, and deletePlaylist', async () => {
  const executed: { endpoint: string; args: Record<string, unknown> }[] = [];
  const fakeInner = {
    actions: {
      async execute(endpoint: string, args: Record<string, unknown>) {
        executed.push({ endpoint, args });
        if (endpoint === 'playlist/create') {
          return { success: true, status_code: 200, data: { playlistId: 'PL_CREATED_1' } };
        }
        return { success: true, status_code: 200, data: {} };
      },
    },
    async getPlaylist(rawId: string) {
      assert.equal(rawId, 'PL_EXIST_1');
      return {
        info: { is_editable: true },
        items: [
          { id: 'oldVid1', set_video_id: 'SET_1' },
          { id: 'oldVid2', set_video_id: 'SET_2' },
        ],
        has_continuation: false,
      };
    },
    music: {
      async getPlaylist() {
        return { items: [], page: {}, has_continuation: false };
      },
    },
  } as any;

  const client = YtMusicClient.fromInnertube(fakeInner);

  const createdId = await client.createPlaylist('My Mix', ['vidA', 'vidB']);
  assert.equal(createdId, 'VLPL_CREATED_1');
  assert.equal(executed[0]!.endpoint, 'playlist/create');
  assert.deepEqual(executed[0]!.args, { title: 'My Mix', privacyStatus: 'PRIVATE', videoIds: ['vidA', 'vidB'] });

  const overwritten = await client.overwritePlaylist('VLPL_EXIST_1', 'Renamed Mix', ['vidNew1']);
  assert.equal(overwritten, true);
  assert.equal(executed[1]!.endpoint, 'browse/edit_playlist');
  assert.deepEqual(executed[1]!.args, {
    playlistId: 'PL_EXIST_1',
    actions: [
      { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'SET_1' },
      { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'SET_2' },
      { action: 'ACTION_ADD_VIDEO', addedVideoId: 'vidNew1' },
      { action: 'ACTION_SET_PLAYLIST_NAME', playlistName: 'Renamed Mix' },
    ],
  });

  const updated = await client.updatePlaylist('VLPL_EXIST_1', {
    name: 'Patched',
    comment: 'Desc',
    addIds: ['vidC'],
    removeIndexes: [1],
  });
  assert.equal(updated, true);
  assert.equal(executed[2]!.endpoint, 'browse/edit_playlist');
  assert.deepEqual(executed[2]!.args, {
    playlistId: 'PL_EXIST_1',
    actions: [
      { action: 'ACTION_SET_PLAYLIST_NAME', playlistName: 'Patched' },
      { action: 'ACTION_SET_PLAYLIST_DESCRIPTION', playlistDescription: 'Desc' },
      { action: 'ACTION_REMOVE_VIDEO', setVideoId: 'SET_2' },
      { action: 'ACTION_ADD_VIDEO', addedVideoId: 'vidC' },
    ],
  });

  const deleted = await client.deletePlaylist('VLPL_EXIST_1');
  assert.equal(deleted, true);
  assert.equal(executed[3]!.endpoint, 'playlist/delete');
  assert.deepEqual(executed[3]!.args, { playlistId: 'PL_EXIST_1' });

  await assert.rejects(client.overwritePlaylist('VLLM', 'Liked Music', ['vid1']), /Liked Music cannot be modified/);
});
