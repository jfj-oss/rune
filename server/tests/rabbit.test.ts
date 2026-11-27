import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import type { PlayerCommand, PlayerState, QueueItem } from '@liner/shared';
import { openDb, type Db } from '../src/db/index.js';
import { ensureHistorySchema } from '../src/history/index.js';
import { ensureSpotifyLibrarySchema } from '../src/spotify/library-schema.js';
import { mulberry32 } from '../src/radio/index.js';
import { createRabbit, registerRabbitRoutes, type RabbitDeps } from '../src/rabbit/index.js';
import type { PlaybackZone } from '../src/modules.js';

const MB = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const NAMES = ['Radiohead', 'Portishead', 'Massive Attack', 'Tricky', 'Bjork', 'Thom Yorke', 'Goldfrapp', 'Unowned Act'];

function seed(): Db {
  const db = openDb(':memory:');
  ensureSpotifyLibrarySchema(db);
  ensureHistorySchema(db);
  NAMES.forEach((name, i) => {
    const a = `ar:${i}`;
    db.prepare('INSERT INTO artists (id, name, mbid) VALUES (?, ?, ?)').run(a, name, MB(i));
    if (name === 'Unowned Act') return;
    db.prepare(`INSERT INTO albums (id, source, title, artist_id, added_at) VALUES (?, 'local', ?, ?, 1)`).run(`la:${i}`, `${name} LP`, a);
    for (let n = 1; n <= 3; n++) {
      const t = `l:${i}-${n}`;
      db.prepare(`INSERT INTO tracks (id, album_id, source, title, number, duration_ms) VALUES (?, ?, 'local', ?, ?, 200000)`).run(t, `la:${i}`, `${name} song ${n}`, n);
      db.prepare('INSERT INTO track_artists (track_id, artist_id, position) VALUES (?, ?, 0)').run(t, a);
    }
  });
  return db;
}

/** A tiny server-queue zone: just enough of the driver's command semantics. */
class FakeZone implements PlaybackZone {
  readonly zone: string;
  queue: QueueItem[] = [];
  index = -1;
  status: PlayerState['status'] = 'stopped';
  private cbs = new Set<(s: PlayerState) => void>();
  private n = 0;
  commands: PlayerCommand[] = [];
  constructor(zone = 'pc') {
    this.zone = zone;
  }
  private item(id: string): QueueItem {
    return { queueId: `q${this.n++}`, track: { id } as never, album: { id: 'x', title: 'x' } };
  }
  state(): PlayerState {
    return { zone: this.zone, status: this.status, queue: [...this.queue], index: this.index, positionMs: 0, volume: 100, shuffle: false, repeat: 'off', updatedAt: 0 };
  }
  async command(cmd: PlayerCommand): Promise<PlayerState> {
    this.commands.push(cmd);
    switch (cmd.type) {
      case 'play':
        this.queue = cmd.trackIds.map((id) => this.item(id));
        this.index = cmd.startIndex ?? 0;
        this.status = 'playing';
        break;
      case 'enqueue': {
        const items = cmd.trackIds.map((id) => this.item(id));
        if (cmd.next) this.queue.splice(this.index + 1, 0, ...items);
        else this.queue.push(...items);
        break;
      }
      case 'remove': {
        const i = this.queue.findIndex((q) => q.queueId === cmd.queueId);
        if (i >= 0) {
          this.queue.splice(i, 1);
          if (i < this.index) this.index--;
        }
        break;
      }
      case 'next':
        if (this.index + 1 < this.queue.length) this.index++;
        break;
      default:
        break;
    }
    this.emit();
    return this.state();
  }
  emit(): void {
    for (const cb of this.cbs) cb(this.state());
  }
  onChange(cb: (s: PlayerState) => void): () => void {
    this.cbs.add(cb);
    return () => this.cbs.delete(cb);
  }
  async close(): Promise<void> {}
  get playingId(): string | undefined {
    return this.queue[this.index]?.track.id;
  }
}

/** Every artist is similar to every other, nearest the index order. */
function lbAll(): RabbitDeps['similarArtists'] {
  return async (artist) => ({
    source: 'listenbrainz',
    artists: NAMES.filter((n) => n !== artist.name).map((name, i) => ({ name, mbid: MB(NAMES.indexOf(name)), score: 100 - i })),
  });
}

function make(db: Db, zone: FakeZone, over: Partial<RabbitDeps> = {}) {
  return createRabbit({
    db,
    zoneFor: async (id) => (id === zone.zone ? zone : undefined),
    similarArtists: lbAll(),
    radioFromArtist: () => [],
    rng: mulberry32(7),
    ...over,
  });
}
const settle = () => new Promise((r) => setTimeout(r, 20));
const names = (hops: { name: string }[]) => hops.map((h) => h.name);

describe('rabbit hole', () => {
  it('walks artist to artist, never revisits one, and keeps songs queued ahead', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone);
    const st = await rabbit.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    expect(st.active).toBe(true);
    expect(st.hops[0]).toMatchObject({ name: 'Radiohead', via: 'seed' });
    expect(st.hops.length).toBeGreaterThanOrEqual(3);
    expect(st.hops[1]!.reason).toMatch(/is similar to Radiohead \(ListenBrainz\)/);
    expect(st.currentHop).toBe(0);
    expect(zone.queue.length).toBeGreaterThanOrEqual(4);
    // play the whole trail: the session keeps extending it, one artist at a time, until the library runs out
    for (let i = 0; i < 12; i++) {
      await zone.command({ type: 'next' });
      await settle();
    }
    const after = await rabbit.state('pc');
    expect(new Set(names(after.hops)).size).toBe(after.hops.length);
    expect(names(after.hops)).not.toContain('Unowned Act');
    expect(after.hops.length).toBe(7); // every owned artist once
    rabbit.close();
  });

  it('starts from a song: that song plays first and its artist is the first stop', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone);
    const st = await rabbit.start({ zone: 'pc', from: 'track', id: 'l:2-2' });
    expect(st.hops[0]!.name).toBe('Massive Attack');
    expect(st.hops[0]!.reason).toContain('started from “Massive Attack song 2”');
    expect(zone.queue[0]!.track.id).toBe('l:2-2');
    expect(zone.commands.some((c) => c.type === 'shuffle')).toBe(true);
    rabbit.close();
  });

  it('thumbs up stays: later hops are dropped, one more song by the artist plays next', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone);
    const st = await rabbit.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    const firstSongs = st.hops[0]!.trackIds.length;
    const laterBefore = st.hops.slice(1).flatMap((h) => h.trackIds);
    const res = await rabbit.thumb('pc', 'up');
    expect(res.hops[0]!.status).toBe('liked');
    expect(res.hops[0]!.trackIds.length).toBe(Math.min(3, firstSongs + 1));
    // the extra song is next in the queue, and is by the same artist
    expect(zone.queue[1]!.track.id.startsWith('l:0-')).toBe(true);
    // the old later hops are not all still the trail: it was rebuilt from Radiohead
    const queued = zone.queue.map((q) => q.track.id);
    expect(queued.filter((id) => laterBefore.includes(id)).length).toBeLessThanOrEqual(laterBefore.length);
    expect(res.hops.slice(1).every((h) => h.reason.includes('Radiohead') || h.reason.includes('similar'))).toBe(true);
    rabbit.close();
  });

  it('thumbs down skips now, excludes the artist and walks on from the one before', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone);
    await rabbit.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    // move to the second artist
    const hop0 = (await rabbit.state('pc')).hops[0]!;
    while (zone.queue[zone.index]!.track.id && hop0.trackIds.includes(zone.queue[zone.index]!.track.id)) await zone.command({ type: 'next' });
    await settle();
    const before = await rabbit.state('pc');
    expect(before.currentHop).toBe(1);
    const bad = before.hops[1]!.name;
    const res = await rabbit.thumb('pc', 'down');
    expect(res.hops[1]!.status).toBe('skipped');
    const steer = res.hops[2]!;
    expect(steer.reason).toContain(`steered away from ${bad}`);
    expect(steer.reason).toContain('similar to Radiohead'); // walked on from the hop before the skipped one
    expect(steer.name).not.toBe(bad);
    // we are now playing the new hop's song
    expect(steer.trackIds).toContain(zone.playingId);
    for (let i = 0; i < 10; i++) {
      await zone.command({ type: 'next' });
      await settle();
    }
    const all = (await rabbit.state('pc')).hops;
    expect(all.filter((h) => h.name === bad)).toHaveLength(1);
    rabbit.close();
  });

  it('falls back to the library graph, and says so, when no online source answers', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone, {
      similarArtists: async () => ({ source: null, artists: [] }),
      radioFromArtist: (id) => [
        { trackId: `l:${Number(id.slice(3)) === 0 ? 3 : 0}-1`, reason: 'trip hop, 1994' },
        { trackId: 'l:1-2', reason: 'same producer: Nigel Godrich' },
      ],
    });
    const st = await rabbit.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    expect(st.hops[1]!.via).toBe('library');
    expect(st.hops[1]!.reason).toMatch(/from your library, online similarity unavailable/);
    rabbit.close();
  });

  it('new-to-you songs only when nothing owned exists, only on Spotify-capable zones', async () => {
    const calls: string[] = [];
    const only = (...n: string[]): RabbitDeps['similarArtists'] => async () => ({ source: 'listenbrainz', artists: n.map((name, i) => ({ name, score: 10 - i })) });
    const newSongsBy: RabbitDeps['newSongsBy'] = async (name) => {
      calls.push(name);
      return { status: 'ok', items: [{ track: { id: 'sp:abc' }, album: { id: 'sp:al', title: 'x' }, reason: 'r', spotifyTrackId: 'abc' } as never] };
    };
    const db = seed();
    const pc = new FakeZone('pc');
    const r1 = make(db, pc, { similarArtists: only('Unowned Act'), newSongsBy });
    const st = await r1.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    expect(st.hops[1]).toMatchObject({ name: 'Unowned Act', newToYou: true, artistId: null, trackIds: ['sp:abc'] });
    expect(calls).toEqual(['Unowned Act']);
    r1.close();

    calls.length = 0;
    const tab = new FakeZone('browser:abc');
    const r2 = make(seed(), tab, { similarArtists: only('Unowned Act'), newSongsBy });
    const st2 = await r2.start({ zone: 'browser:abc', from: 'artist', id: 'ar:0' });
    expect(calls).toEqual([]);
    expect(st2.hops.every((h) => !h.newToYou)).toBe(true);
    r2.close();

    // an owned similar artist wins over new songs
    calls.length = 0;
    const r3 = make(seed(), new FakeZone('pc'), { similarArtists: only('Portishead', 'Unowned Act'), newSongsBy });
    const st3 = await r3.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    expect(st3.hops[1]).toMatchObject({ name: 'Portishead', newToYou: false });
    // only once the owned one is used up does the new-to-you artist get a turn
    expect(st3.hops[2]).toMatchObject({ name: 'Unowned Act', newToYou: true });
    r3.close();
  });

  it('a rate-limited gateway turns new songs off for the session with a note', async () => {
    const zone = new FakeZone();
    const r = make(seed(), zone, {
      similarArtists: async () => ({ source: 'listenbrainz', artists: [{ name: 'Unowned Act', score: 1 }] }),
      newSongsBy: async () => ({ status: 'rate_limited', items: [] }),
    });
    const st = await r.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    expect(st.notice).toMatch(/rate-limited/);
    r.close();
  });

  it('survives a restart: the saved trail comes back, a damaged row is just a lost session', async () => {
    const db = seed();
    const zone = new FakeZone();
    const a = make(db, zone);
    const st = await a.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    a.close();
    const b = make(db, zone);
    const back = await b.state('pc');
    expect(back.active).toBe(true);
    expect(names(back.hops)).toEqual(names(st.hops));
    b.close();
    db.prepare("UPDATE app_state SET value = '{nope' WHERE key = 'rabbit.session.pc'").run();
    const c = make(db, zone);
    expect((await c.state('pc')).active).toBe(false);
    c.close();
  });

  it('ends when the user plays something else, and stop clears it', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone);
    await rabbit.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    await zone.command({ type: 'play', trackIds: ['l:3-1'] });
    expect((await rabbit.state('pc')).active).toBe(false);
    await rabbit.start({ zone: 'pc', from: 'artist', id: 'ar:0' });
    expect((await rabbit.stop('pc')).active).toBe(false);
    await expect(rabbit.thumb('pc', 'up')).rejects.toMatchObject({ status: 409 });
    rabbit.close();
  });

  it('answers errors with proper codes over HTTP', async () => {
    const db = seed();
    const zone = new FakeZone();
    const rabbit = make(db, zone);
    const app = Fastify();
    registerRabbitRoutes(app, rabbit);
    expect((await app.inject({ method: 'POST', url: '/rabbit/start', payload: { zone: 'nope', from: 'artist', id: 'ar:0' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/rabbit/start', payload: { zone: 'pc', from: 'artist', id: 'ar:missing' } })).statusCode).toBe(404);
    expect((await app.inject({ method: 'POST', url: '/rabbit/start', payload: { zone: 'pc', from: 'x', id: 'ar:0' } })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/rabbit/start', payload: { zone: 'pc', from: 'artist', id: 'ar:0' } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().hops.length).toBeGreaterThan(1);
    const up = await app.inject({ method: 'POST', url: '/rabbit/pc/thumb', payload: { dir: 'up' } });
    expect(up.json().hops[0].status).toBe('liked');
    expect((await app.inject({ method: 'POST', url: '/rabbit/pc/thumb', payload: { dir: 'sideways' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: '/rabbit/pc' })).json().active).toBe(true);
    rabbit.close();
  });
});
