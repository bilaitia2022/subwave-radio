// iTunes / Apple Music as a SUB/WAVE router source.
// Copied and adapted from Radio_AI's plugins/apple-music: runs out-of-the-box on the
// public iTunes Search API (streaming previewUrl M4A audio), or switches to the Apple
// Music API when optional MusicKit credentials (Team ID, Key ID, .p8 key) are supplied.

import { defineSource, type SourcePlugin } from '../../sdk/index.js';
import { AppleMusicCatalog, ItunesCatalog } from './client.js';
import { DeveloperTokenSource } from './token.js';

function hasDeveloperKey(config: Readonly<Record<string, string | number | boolean | undefined>>): boolean {
  return (
    typeof config.teamId === 'string' &&
    config.teamId.trim() !== '' &&
    typeof config.keyId === 'string' &&
    config.keyId.trim() !== '' &&
    typeof config.privateKey === 'string' &&
    config.privateKey.includes('BEGIN')
  );
}

export default defineSource((ctx) => {
  const storefront = String(ctx.config.storefront ?? 'us').trim().toLowerCase() || 'us';
  const seedRaw = String(ctx.config.seedTerms ?? 'pop,rock,electronic,jazz');
  const seedTerms = seedRaw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const itunes = new ItunesCatalog(ctx.fetch, storefront, seedTerms);
  const apple = hasDeveloperKey(ctx.config)
    ? new AppleMusicCatalog(
        ctx.fetch,
        storefront,
        new DeveloperTokenSource({
          teamId: String(ctx.config.teamId),
          keyId: String(ctx.config.keyId),
          privateKey: String(ctx.config.privateKey),
        }),
        itunes,
      )
    : undefined;

  const base: SourcePlugin = {
    async song(id) {
      return apple ? apple.song(id) : itunes.song(id);
    },

    async album(id) {
      return apple ? apple.album(id) : itunes.album(id);
    },

    async artist(id) {
      return apple ? apple.artist(id) : itunes.artist(id);
    },

    async artists() {
      return itunes.artists();
    },

    async genres() {
      return itunes.genres();
    },

    async albumList(type, size, offset) {
      return itunes.albumList(type, size, offset);
    },

    async songsByGenre(genre, count, offset) {
      return itunes.songsByGenre(genre, count, offset);
    },

    async randomSongs(size, filter) {
      return itunes.randomSongs(size, filter);
    },

    async search(query, limits) {
      return apple ? apple.search(query, limits) : itunes.search(query, limits);
    },

    async topSongs(artistName, count) {
      return itunes.topSongs(artistName, count);
    },

    async stream(id) {
      const url = apple ? await apple.streamUrl(id) : await itunes.previewUrl(id);
      return url ? { url } : undefined;
    },

    async coverArt(id, size) {
      const url = apple ? await apple.coverArtUrl(id, size) : await itunes.coverArtUrl(id, size);
      return url ? { url } : undefined;
    },

    async stats() {
      return itunes.stats();
    },
  };

  if (apple) {
    base.playlists = () => apple.playlists();
    base.playlist = (id) => apple.playlist(id);
  }

  return base;
});
