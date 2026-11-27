// similarArtists / newSongsBy of the Discover module (used by rabbit hole radio). The network is mocked:
// the ListenBrainz body is the recorded fixture from tests/fixtures/discover.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db/index.js';
import type { Config } from '../src/config.js';
import { createDiscover } from '../src/discover/service.js';
import { fakeFetch, jsonResponse } from './spotify-helpers.js';

const CFG: Config = { libraryRoots: [], dataDir: '/tmp/liner-discover-tests', port: 4545, audioDevice: 'none', userAgent: 'liner-tests', spotifyClientId: 'x' };
const RADIOHEAD = 'a74b1b7f-71a5-4011-9441-d0b5e4122711';
const lbBody = JSON.parse(readFileSync(new URL('./fixtures/discover/lb-similar-artists.json', import.meta.url), 'utf8'));

function make(fl: ReturnType<typeof fakeFetch>, cfg: Config = CFG) {
  const db = openDb(':memory:');
  return createDiscover(db, cfg, undefined, {
    fetch: fl.fetch as unknown as typeof globalThis.fetch,
    mb: { searchArtist: async () => undefined } as never,
    sleep: async () => undefined,
    onWarn: () => undefined,
    backgroundRefresh: false,
  });
}

describe('discover.similarArtists', () => {
  it('reads ListenBrainz similar artists when the MBID is known', async () => {
    const fl = fakeFetch((url) => (url.pathname.endsWith('/similar-artists/json') ? jsonResponse(200, lbBody) : jsonResponse(404, {})));
    const res = await make(fl).similarArtists({ name: 'Radiohead', mbid: RADIOHEAD }, 5);
    expect(res.source).toBe('listenbrainz');
    expect(res.artists[0]).toMatchObject({ name: 'Nirvana', mbid: '5b11f4ce-a62d-471e-81fc-a69a8278c7da' });
    expect(res.artists.length).toBe(5);
  });

  it('falls back to Last.fm when ListenBrainz has nothing, and to nothing when offline', async () => {
    const fl = fakeFetch((url) => {
      if (url.pathname.endsWith('/similar-artists/json')) return jsonResponse(200, []);
      if (url.hostname.includes('audioscrobbler')) return jsonResponse(200, { similarartists: { artist: [{ name: 'Portishead', match: 0.9 }] } });
      return jsonResponse(404, {});
    });
    const res = await make(fl, { ...CFG, lastfmApiKey: 'k' }).similarArtists({ name: 'Radiohead', mbid: RADIOHEAD });
    expect(res).toMatchObject({ source: 'lastfm', artists: [{ name: 'Portishead' }] });

    const down = fakeFetch(() => {
      throw new Error('offline');
    });
    const none = await make(down).similarArtists({ name: 'Radiohead', mbid: RADIOHEAD });
    expect(none).toEqual({ source: null, artists: [] });
  });

  it('newSongsBy is unavailable without Spotify and never calls the network', async () => {
    const fl = fakeFetch(() => jsonResponse(200, []));
    const res = await make(fl).newSongsBy('Nirvana', 2);
    expect(res).toEqual({ status: 'unavailable', items: [] });
    expect(fl.calls.length).toBe(0);
  });
});
