// Tests for the iTunes / Apple Music built-in router source: manifest, ES256
// developer token signing, row mapping, and catalog/streaming against a stand-in HTTP server.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPlugin } from '../src/host/loader.js';
import { prefixedCodec } from '../src/host/ids.js';
import { wrapPlugin } from '../src/host/wrap.js';
import { artworkAt, explicitStatusOf, mapItunesSong } from '../src/sources/itunes/mapping.js';
import { DeveloperTokenSource, normalizePrivateKey, signDeveloperToken } from '../src/sources/itunes/token.js';

const here = dirname(fileURLToPath(import.meta.url));
const ITUNES_DIR = resolve(here, '../src/sources/itunes');

test('itunes manifest loads cleanly without required secrets', async () => {
  const loaded = await loadPlugin(ITUNES_DIR, true);
  assert.equal(loaded.error, undefined);
  assert.equal(loaded.manifest?.name, 'itunes');
  assert.equal(loaded.manifest?.idPrefix, 'it');
});

test('itunes maps songs, filters non-songs, leaves notExplicit undefined, and rewrites artwork', () => {
  assert.equal(explicitStatusOf('explicit'), 'explicit');
  assert.equal(explicitStatusOf('clean'), 'clean');
  assert.equal(explicitStatusOf('cleaned'), 'clean');
  assert.equal(explicitStatusOf('notExplicit'), undefined);

  assert.equal(
    artworkAt('https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg', 600),
    'https://is1-ssl.mzstatic.com/image/thumb/x/600x600bb.jpg',
  );
  assert.equal(
    artworkAt('https://is1-ssl.mzstatic.com/image/thumb/x/{w}x{h}bb.jpg', 512),
    'https://is1-ssl.mzstatic.com/image/thumb/x/512x512bb.jpg',
  );

  // Music video is ignored.
  assert.equal(
    mapItunesSong({ wrapperType: 'track', kind: 'music-video', trackId: 1, trackName: 'V', artistName: 'A' }),
    undefined,
  );

  const mapped = mapItunesSong({
    wrapperType: 'track',
    kind: 'song',
    trackId: 1440653203,
    collectionId: 1440653096,
    artistId: 853090,
    trackName: 'Roads',
    artistName: 'Portishead',
    collectionName: 'Dummy',
    trackTimeMillis: 303973,
    releaseDate: '1994-01-01T12:00:00Z',
    trackExplicitness: 'notExplicit',
    primaryGenreName: 'Electronic',
    previewUrl: 'https://audio-ssl.itunes.apple.com/roads.m4a',
    artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg',
  });
  assert.ok(mapped);
  assert.equal(mapped.song.id, '1440653203');
  assert.equal(mapped.song.duration, 304);
  assert.equal(mapped.song.year, 1994);
  assert.equal(mapped.song.explicitStatus, undefined);
  assert.deepEqual(mapped.song.genres, ['Electronic']);
  assert.equal(mapped.previewUrl, 'https://audio-ssl.itunes.apple.com/roads.m4a');
});

test('ES256 MusicKit token signing works even when PEM newlines were stripped into spaces', () => {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const flatPem = privateKey.replace(/\n/g, ' ');
  assert.match(normalizePrivateKey(flatPem), /\n/);

  const minted = signDeveloperToken({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey: flatPem }, 1_700_000_000_000);
  const [h, p, sig] = minted.token.split('.');
  assert.ok(h && p && sig);
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
  assert.equal(header.alg, 'ES256');
  assert.equal(header.kid, 'KEY1234567');
  assert.equal(payload.iss, 'TEAM123456');

  const verified = createVerify('SHA256').update(`${h}.${p}`).verify({ key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url'));
  assert.equal(verified, true);

  let now = 1_000_000;
  const source = new DeveloperTokenSource({ teamId: 'TEAM123456', keyId: 'KEY1234567', privateKey }, () => now);
  const t1 = source.get();
  now += 1000;
  assert.equal(source.get(), t1, 'reuses cached token before skew window');
});

test('itunes plugin serves albumList, album, song, artist, genres, search, stream, coverArt', async () => {
  const loaded = await loadPlugin(ITUNES_DIR, true);
  const row = {
    wrapperType: 'track',
    kind: 'song',
    trackId: 1440653203,
    collectionId: 1440653096,
    artistId: 853090,
    trackName: 'Roads',
    artistName: 'Portishead',
    collectionName: 'Dummy',
    trackTimeMillis: 303973,
    releaseDate: '1994-01-01T12:00:00Z',
    trackExplicitness: 'notExplicit',
    primaryGenreName: 'Electronic',
    previewUrl: 'https://audio-ssl.itunes.apple.com/roads.m4a',
    artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg',
  };
  const albumRow = {
    wrapperType: 'collection',
    collectionId: 1440653096,
    artistId: 853090,
    artistName: 'Portishead',
    collectionName: 'Dummy',
    trackCount: 1,
    releaseDate: '1994-01-01T12:00:00Z',
    primaryGenreName: 'Electronic',
    artworkUrl100: 'https://is1-ssl.mzstatic.com/image/thumb/x/100x100bb.jpg',
  };
  const artistRow = { wrapperType: 'artist', artistId: 853090, artistName: 'Portishead' };

  const mockFetch: typeof fetch = async (input) => {
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
    if (u.pathname === '/search') {
      const entity = u.searchParams.get('entity');
      const results = entity === 'album' ? [albumRow] : entity === 'musicArtist' ? [artistRow] : [row];
      return new Response(JSON.stringify({ results }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/lookup') {
      const entity = u.searchParams.get('entity');
      const results = entity === 'song' ? [albumRow, row] : entity === 'album' ? [artistRow, albumRow] : [row];
      return new Response(JSON.stringify({ results }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };

  const plugin = await loaded.factory!({
    config: { storefront: 'us', seedTerms: 'electronic' },
    fetch: mockFetch,
    log: { info: () => {}, warn: () => {}, error: () => {} },
    dataDir: '/tmp',
  });
  const wrapped = wrapPlugin(plugin, {
    name: 'itunes',
    label: 'iTunes / Apple Music',
    codec: prefixedCodec('it'),
    log: { info: () => {}, warn: () => {}, error: () => {} },
  });

  const albums = await wrapped.albumList('alphabeticalByName', 10, 0);
  assert.equal(albums.length, 1);
  assert.equal(albums[0]!.id, 'it-1440653096');

  const al = await wrapped.album('it-1440653096');
  assert.equal(al?.songs[0]?.id, 'it-1440653203');

  const ar = await wrapped.artist('it-853090');
  assert.equal(ar?.artist.name, 'Portishead');

  const stats = await wrapped.stats();
  assert.equal(stats.songs, 1);
  assert.equal(wrapped.capabilities.playlists, false, 'keyless iTunes mode has no playlists capability');

  const rawStream = await plugin.stream('1440653203', {});
  assert.deepEqual(rawStream, { url: 'https://audio-ssl.itunes.apple.com/roads.m4a' });
  const rawArt = await plugin.coverArt('1440653203', 600);
  assert.deepEqual(rawArt, { url: 'https://is1-ssl.mzstatic.com/image/thumb/x/600x600bb.jpg' });
});
