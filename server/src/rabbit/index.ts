// Rabbit hole radio: wanders from artist to artist and keeps the trail, steerable with thumbs.
//
//   createRabbit(deps) -> Rabbit
//   registerRabbitRoutes(app, rabbit) adds (under /api):
//     POST /rabbit/start        { zone, from: 'track' | 'artist', id, allowNew? }  -> RabbitState
//     GET  /rabbit/:zone                                                           -> RabbitState
//     POST /rabbit/:zone/thumb  { dir: 'up' | 'down' }                             -> RabbitState
//     POST /rabbit/:zone/stop                                                      -> RabbitState
//
// The SERVER owns everything: the session (one per zone, small, saved in app_state so a restart does not lose or crash
// it) and the queue (songs are enqueued a few ahead on the zone's own server queue). The browser only shows the trail
// and sends thumbs.
//
// A hop = one artist + 1-2 of their songs. Next artist, in order of preference:
//   1. similar artists (ListenBrainz, Last.fm when configured) that the user OWNS songs by, weighted by similarity;
//   2. when nothing owned exists and the zone can play Spotify: the best similar artist's top songs the user does not
//      own, through the budgeted Spotify gateway (never a direct call);
//   3. rune's own artist graph (shared credits / genres), saying so in the reason, when no online source answered.
// An artist is never visited twice in a session.
import type { FastifyInstance } from 'fastify';
import type { PlayerState, RabbitHop, RabbitState, RabbitStartRequest } from '@liner/shared';
import type { Db } from '../db/index.js';
import { normalizeName } from '../db/index.js';
import type { PlaybackZone } from '../modules.js';
import type { SimilarArtistsResult } from '../discover/service.js';
import type { DiscoverItem, DiscoverStatus } from '../discover/types.js';
import { isInterludeTitle, trackKey } from '../radio/engine.js';
import type { RadioPick } from '../radio/index.js';

/** Session songs we try to keep queued after the playing one. */
const AHEAD_TARGET = 4;
const AHEAD_MIN = 3;
const MAX_HOPS_PER_TOPUP = 3;
const SIMILAR_LIMIT = 30;
const NEW_TRY_ARTISTS = 3;
const MAX_TRAIL = 200;
const STATE_PREFIX = 'rabbit.session.';
const LIKED_ID = 'pl:sp:liked';

export interface RabbitDeps {
  db: Db;
  /** The zone's server queue, or undefined for an unknown zone. */
  zoneFor(zone: string): Promise<PlaybackZone | undefined>;
  /** Similar artists (ListenBrainz, then Last.fm); `source: null` when offline or unknown. */
  similarArtists(artist: { name: string; mbid?: string }, limit?: number): Promise<SimilarArtistsResult>;
  /** Songs by an artist the user does not own, via the budgeted gateway. Omit to never offer new songs. */
  newSongsBy?(name: string, count: number): Promise<{ status: DiscoverStatus; items: DiscoverItem[] }>;
  /** rune's own artist graph (credits / genres): picks similar to an artist. */
  radioFromArtist(artistId: string, count: number): RadioPick[];
  now?: () => number;
  rng?: () => number;
  log?: (obj: Record<string, unknown>, msg: string) => void;
}

export interface Rabbit {
  start(req: RabbitStartRequest): Promise<RabbitState>;
  state(zone: string): Promise<RabbitState>;
  thumb(zone: string, dir: 'up' | 'down'): Promise<RabbitState>;
  stop(zone: string): Promise<RabbitState>;
  /** Detach every listener (server shutdown / tests). */
  close(): void;
}

export class RabbitError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'RabbitError';
  }
}

interface Session {
  zone: string;
  startedAt: number;
  hops: RabbitHop[];
  /** Normalized names of every artist visited (and so excluded from the rest of the session). */
  visited: string[];
  allowNew: boolean;
  notice?: string;
  /** Epoch ms before which a failed top-up is not retried (an exhausted graph must not be hammered). */
  stalledUntil?: number;
}

interface ArtistRow {
  id: string;
  name: string;
  mbid: string | null;
}

interface SongRow {
  id: string;
  albumId: string;
  title: string;
  source: string;
}

interface Base {
  name: string;
  mbid?: string;
  artistId: string | null;
}

function weightedIndex(weights: number[], rng: () => number): number {
  const total = weights.reduce((a, w) => a + Math.max(0, w), 0);
  if (total <= 0) return 0;
  let r = rng() * total;
  for (let i = 0; i < weights.length; i++) {
    r -= Math.max(0, weights[i]!);
    if (r <= 0) return i;
  }
  return weights.length - 1;
}

export function createRabbit(deps: RabbitDeps): Rabbit {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const rng = deps.rng ?? Math.random;
  const log = deps.log ?? (() => undefined);
  db.exec('CREATE TABLE IF NOT EXISTS app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  const sessions = new Map<string, Session>();
  const listeners = new Map<string, () => void>();
  const locks = new Map<string, Promise<unknown>>();

  // ---------- persistence ----------

  function save(s: Session): void {
    db.prepare('INSERT INTO app_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
      STATE_PREFIX + s.zone,
      JSON.stringify(s),
    );
  }
  function drop(zone: string): void {
    sessions.delete(zone);
    listeners.get(zone)?.();
    listeners.delete(zone);
    db.prepare('DELETE FROM app_state WHERE key = ?').run(STATE_PREFIX + zone);
  }
  function load(zone: string): Session | undefined {
    const hit = sessions.get(zone);
    if (hit) return hit;
    const row = db.prepare('SELECT value FROM app_state WHERE key = ?').get(STATE_PREFIX + zone) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      const s = JSON.parse(row.value) as Session;
      if (!s || s.zone !== zone || !Array.isArray(s.hops) || !Array.isArray(s.visited)) throw new Error('bad session');
      sessions.set(zone, s);
      return s;
    } catch {
      // A damaged or old-format row is just a lost session.
      db.prepare('DELETE FROM app_state WHERE key = ?').run(STATE_PREFIX + zone);
      return undefined;
    }
  }

  /** One job at a time per zone (thumbs, top-ups and starts must not interleave). */
  function exclusive<T>(zone: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(zone) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    locks.set(zone, tail);
    void tail.then(() => {
      if (locks.get(zone) === tail) locks.delete(zone);
    });
    return next;
  }

  // ---------- library lookups ----------

  const OWNED = `(t.source = 'local' OR a.in_library = 1 OR t.id IN (SELECT track_id FROM playlist_tracks))`;
  const hasPlaylists = (): boolean =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='playlist_tracks'").get() !== undefined;

  let nameIndex: { at: number; map: Map<string, ArtistRow[]> } | null = null;
  function artistByName(name: string): ArtistRow[] {
    const key = normalizeName(name);
    if (!key) return [];
    if (!nameIndex || now() - nameIndex.at > 30_000) {
      const map = new Map<string, ArtistRow[]>();
      for (const a of db.prepare('SELECT id, name, mbid FROM artists').all() as ArtistRow[]) {
        const k = normalizeName(a.name);
        const list = map.get(k);
        if (list) list.push(a);
        else map.set(k, [a]);
      }
      nameIndex = { at: now(), map };
    }
    return nameIndex.map.get(key) ?? [];
  }
  function artistByMbid(mbid: string): ArtistRow | undefined {
    return db.prepare('SELECT id, name, mbid FROM artists WHERE mbid = ?').get(mbid) as ArtistRow | undefined;
  }
  function artistById(id: string): ArtistRow | undefined {
    return db.prepare('SELECT id, name, mbid FROM artists WHERE id = ?').get(id) as ArtistRow | undefined;
  }

  /** Playable songs of an artist the user owns; local files only when the zone cannot play Spotify. */
  function ownedSongs(artistId: string, spotifyOk: boolean): SongRow[] {
    if (!hasPlaylists()) return [];
    const rows = db
      .prepare(
        `SELECT t.id, t.album_id AS albumId, t.title, t.source
           FROM tracks t JOIN albums a ON a.id = t.album_id
          WHERE (a.artist_id = @a OR t.id IN (SELECT track_id FROM track_artists WHERE artist_id = @a))
            AND t.duration_ms >= 60000 AND ${OWNED}`,
      )
      .all({ a: artistId }) as SongRow[];
    return rows.filter((r) => (spotifyOk || r.source === 'local') && !isInterludeTitle(r.title));
  }

  const usedKeys = (s: Session): Set<string> => {
    const used = new Set<string>();
    for (const h of s.hops) for (const id of h.trackIds) used.add(id);
    return used;
  };

  /** Pick up to `n` songs, favourites first, a long-unplayed one preferred over one heard this week. */
  function pickSongs(artistName: string, songs: SongRow[], n: number, taken: Set<string>): SongRow[] {
    const fresh: SongRow[] = [];
    const keys = new Set<string>();
    // Local file first, so a Spotify twin never beats the file on disk.
    for (const r of [...songs].sort((a, b) => (a.source === 'local' ? 0 : 1) - (b.source === 'local' ? 0 : 1))) {
      if (taken.has(r.id)) continue;
      const k = trackKey(artistName, r.title);
      if (keys.has(k)) continue;
      keys.add(k);
      fresh.push(r);
    }
    if (fresh.length === 0) return [];
    const ids = fresh.map((r) => r.id);
    const stat = new Map<string, { plays: number; completed: number; last: number }>();
    const mark = ids.map(() => '?').join(',');
    for (const r of db
      .prepare(`SELECT track_id AS id, COUNT(*) AS plays, COALESCE(SUM(completed), 0) AS completed, MAX(started_at) AS last FROM plays WHERE track_id IN (${mark}) GROUP BY track_id`)
      .all(...ids) as { id: string; plays: number; completed: number; last: number }[]) {
      stat.set(r.id, r);
    }
    const liked = new Set(
      (db.prepare(`SELECT track_id AS id FROM playlist_tracks WHERE playlist_id = ? AND track_id IN (${mark})`).all(LIKED_ID, ...ids) as { id: string }[]).map((r) => r.id),
    );
    const weight = (r: SongRow): number => {
      const st = stat.get(r.id);
      let w = 1;
      if (st) w += 0.6 * Math.log(1 + st.plays) * (st.completed / st.plays);
      if (liked.has(r.id)) w += 1.5;
      if (st && now() - st.last < 3 * 86_400_000) w *= 0.2;
      return w;
    };
    const out: SongRow[] = [];
    const pool = [...fresh];
    while (out.length < n && pool.length) {
      const candidates = pool.filter((r) => !out.some((o) => o.albumId === r.albumId));
      const from = candidates.length ? candidates : pool;
      const pick = from[weightedIndex(from.map(weight), rng)]!;
      out.push(pick);
      pool.splice(pool.indexOf(pick), 1);
    }
    return out;
  }

  const songCount = (): number => (rng() < 0.5 ? 1 : 2);

  // ---------- planning ----------

  function resolveLocal(name: string, mbid: string | undefined, spotifyOk: boolean, visited: Set<string>): { artist: ArtistRow; songs: SongRow[] } | null {
    const rows: ArtistRow[] = [];
    if (mbid) {
      const hit = artistByMbid(mbid);
      if (hit) rows.push(hit);
    }
    for (const a of artistByName(name)) if (!rows.some((r) => r.id === a.id)) rows.push(a);
    for (const artist of rows) {
      if (visited.has(normalizeName(artist.name))) return null;
      const songs = ownedSongs(artist.id, spotifyOk);
      if (songs.length) return { artist, songs };
    }
    return null;
  }

  const spotifyZone = (zone: string): boolean => zone === 'pc' || zone.startsWith('spotify:');

  /** Plan one more hop from `base`; null when there is nowhere to go. */
  async function planHop(s: Session, base: Base): Promise<RabbitHop | null> {
    const visited = new Set(s.visited);
    const taken = usedKeys(s);
    const spotifyOk = spotifyZone(s.zone);

    let sim: SimilarArtistsResult = { source: null, artists: [] };
    try {
      sim = await deps.similarArtists({ name: base.name, ...(base.mbid ? { mbid: base.mbid } : {}) }, SIMILAR_LIMIT);
    } catch (err) {
      log({ err }, 'rabbit: similar artists failed');
    }
    const via = sim.source === 'lastfm' ? 'lastfm' : 'listenbrainz';
    const label = sim.source === 'lastfm' ? 'Last.fm' : 'ListenBrainz';
    const cands = sim.artists.filter((a) => !visited.has(normalizeName(a.name)));

    // 1. similar artists the user owns songs by
    const owned: { artist: ArtistRow; songs: SongRow[]; score: number }[] = [];
    for (const c of cands) {
      const hit = resolveLocal(c.name, c.mbid, spotifyOk, visited);
      if (hit && !owned.some((o) => o.artist.id === hit.artist.id)) owned.push({ ...hit, score: c.score });
    }
    if (owned.length) {
      const top = Math.max(1e-9, ...owned.map((o) => o.score));
      // The closer to the best match, the likelier; the exponent keeps the walk adventurous but near.
      const i = weightedIndex(owned.map((o) => Math.pow(Math.max(0.05, o.score / top), 2)), rng);
      const pick = owned[i]!;
      const songs = pickSongs(pick.artist.name, pick.songs, songCount(), taken);
      if (songs.length) {
        return {
          artistId: pick.artist.id,
          name: pick.artist.name,
          reason: `${pick.artist.name} is similar to ${base.name} (${label})`,
          via,
          newToYou: false,
          trackIds: songs.map((x) => x.id),
          status: 'ok',
        };
      }
    }

    // 2. nothing owned: songs new to the user, only when the zone can play them and the gateway is free
    if (cands.length && deps.newSongsBy && s.allowNew && spotifyOk) {
      for (const c of cands.slice(0, NEW_TRY_ARTISTS)) {
        const res = await deps.newSongsBy(c.name, songCount());
        if (res.status === 'rate_limited') {
          s.allowNew = false;
          s.notice = 'Spotify is rate-limited, so the trail stays with songs you own';
          break;
        }
        const items = res.items.filter((it) => !taken.has(it.track.id));
        if (items.length) {
          return {
            artistId: null,
            name: c.name,
            reason: `${c.name} is similar to ${base.name} (${label}), new to you`,
            via,
            newToYou: true,
            trackIds: items.map((it) => it.track.id),
            status: 'ok',
          };
        }
      }
    }

    // 3. rune's own graph (shared credits and genres)
    const anchor = base.artistId ? base : lastLocalBase(s);
    if (anchor?.artistId) {
      let picks: RadioPick[] = [];
      try {
        picks = deps.radioFromArtist(anchor.artistId, 40);
      } catch (err) {
        log({ err }, 'rabbit: library graph failed');
      }
      const byArtist = new Map<string, { artist: ArtistRow; songs: { id: string; reason: string }[] }>();
      const info = db.prepare('SELECT t.id AS id, t.title AS title, t.source AS source, a.artist_id AS artistId FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.id = ?');
      for (const p of picks) {
        const row = info.get(p.trackId) as { id: string; title: string; source: string; artistId: string } | undefined;
        if (!row || taken.has(row.id) || (!spotifyOk && row.source !== 'local')) continue;
        const artist = artistById(row.artistId);
        if (!artist || visited.has(normalizeName(artist.name)) || normalizeName(artist.name) === 'various artists') continue;
        const e = byArtist.get(artist.id) ?? { artist, songs: [] };
        e.songs.push({ id: row.id, reason: p.reason });
        byArtist.set(artist.id, e);
      }
      const first = [...byArtist.values()][0];
      if (first) {
        const n = Math.min(first.songs.length, songCount());
        const online = sim.source ? '' : ', online similarity unavailable';
        return {
          artistId: first.artist.id,
          name: first.artist.name,
          reason: `${first.artist.name}: ${first.songs[0]!.reason} (from your library${online})`,
          via: 'library',
          newToYou: false,
          trackIds: first.songs.slice(0, n).map((x) => x.id),
          status: 'ok',
        };
      }
    }
    return null;
  }

  /** The newest hop that is a library artist (a new-to-you hop has nothing for the library graph to start from). */
  function lastLocalBase(s: Session): Base | null {
    for (let i = s.hops.length - 1; i >= 0; i--) {
      const h = s.hops[i]!;
      if (h.artistId && h.status !== 'skipped') return { name: h.name, artistId: h.artistId };
    }
    return null;
  }

  function baseOf(h: RabbitHop): Base {
    const a = h.artistId ? artistById(h.artistId) : undefined;
    return { name: h.name, artistId: h.artistId, ...(a?.mbid ? { mbid: a.mbid } : {}) };
  }

  function addHop(s: Session, hop: RabbitHop): void {
    s.hops.push(hop);
    s.visited.push(normalizeName(hop.name));
    if (s.hops.length > MAX_TRAIL) s.hops = s.hops.slice(-MAX_TRAIL);
  }

  /** The base for the next hop: the newest hop that was not thumbed down. */
  function chainBase(s: Session): Base {
    for (let i = s.hops.length - 1; i >= 0; i--) if (s.hops[i]!.status !== 'skipped') return baseOf(s.hops[i]!);
    return baseOf(s.hops[0]!);
  }

  // ---------- queue side ----------

  const sessionIds = (s: Session): Set<string> => usedKeys(s);

  function hopIndexOf(s: Session, trackId: string | undefined): number | null {
    if (!trackId) return null;
    for (let i = s.hops.length - 1; i >= 0; i--) if (s.hops[i]!.trackIds.includes(trackId)) return i;
    return null;
  }

  function aheadOf(s: Session, st: PlayerState): number {
    const ids = sessionIds(s);
    let n = 0;
    for (let i = Math.max(0, st.index + 1); i < st.queue.length; i++) if (ids.has(st.queue[i]!.track.id)) n++;
    return n;
  }

  /** Add hops until AHEAD_TARGET session songs wait in the queue; enqueue their songs. */
  async function topUp(s: Session, zone: PlaybackZone): Promise<void> {
    if (s.stalledUntil && now() < s.stalledUntil) return;
    let ahead = aheadOf(s, zone.state());
    for (let i = 0; i < MAX_HOPS_PER_TOPUP && ahead < AHEAD_TARGET; i++) {
      const hop = await planHop(s, chainBase(s));
      if (!hop) {
        s.stalledUntil = now() + 60_000;
        s.notice = s.notice ?? 'The trail has run out of new artists to visit';
        break;
      }
      addHop(s, hop);
      await zone.command({ type: 'enqueue', trackIds: hop.trackIds });
      const after = aheadOf(s, zone.state());
      if (after <= ahead) {
        // The zone took none of them (e.g. Spotify songs a browser zone cannot play): do not keep walking blindly.
        s.hops.pop();
        s.stalledUntil = now() + 60_000;
        break;
      }
      ahead = after;
    }
    save(s);
  }

  /** Remove the queued session songs after the playing one that belong to hops accepted by `drop`. */
  async function removeUpcoming(s: Session, zone: PlaybackZone, dropHop: (i: number) => boolean): Promise<void> {
    const st = zone.state();
    for (let i = st.queue.length - 1; i > st.index; i--) {
      const item = st.queue[i]!;
      const h = hopIndexOf(s, item.track.id);
      if (h !== null && dropHop(h)) await zone.command({ type: 'remove', queueId: item.queueId });
    }
  }

  function snapshot(s: Session | undefined, zoneId: string, st?: PlayerState): RabbitState {
    if (!s) return { active: false, zone: zoneId, hops: [], currentHop: null };
    const cur = st && st.index >= 0 ? hopIndexOf(s, st.queue[st.index]?.track.id) : null;
    return { active: true, zone: zoneId, hops: s.hops, currentHop: cur, ...(s.notice ? { notice: s.notice } : {}) };
  }

  /** Watch the zone: top up as the queue drains, end the session when the user plays something else. */
  function attach(s: Session, zone: PlaybackZone): void {
    if (listeners.has(s.zone)) return;
    const off = zone.onChange((st) => {
      const cur = sessions.get(s.zone);
      if (cur !== s) return;
      const playing = st.status === 'playing' || st.status === 'loading' || st.status === 'paused';
      const here = st.index >= 0 ? hopIndexOf(s, st.queue[st.index]?.track.id) : null;
      if (playing && st.index >= 0 && here === null) {
        // Something that is not the trail's started: the session is over.
        drop(s.zone);
        return;
      }
      if (st.queue.length === 0 && st.status === 'stopped' && now() - s.startedAt > 10_000) {
        drop(s.zone);
        return;
      }
      if (aheadOf(s, st) >= AHEAD_MIN) return;
      void exclusive(s.zone, async () => {
        if (sessions.get(s.zone) !== s) return;
        await topUp(s, zone);
      }).catch((err) => log({ err, zone: s.zone }, 'rabbit: top-up failed'));
    });
    listeners.set(s.zone, off);
  }

  async function need(zoneId: string): Promise<PlaybackZone> {
    const z = await deps.zoneFor(zoneId);
    if (!z) throw new RabbitError(404, 'unknown zone');
    return z;
  }

  // ---------- public API ----------

  async function start(req: RabbitStartRequest): Promise<RabbitState> {
    if (!req || typeof req.zone !== 'string' || !req.zone) throw new RabbitError(400, 'zone required');
    if (req.from !== 'track' && req.from !== 'artist') throw new RabbitError(400, 'from must be track or artist');
    if (typeof req.id !== 'string' || !req.id) throw new RabbitError(400, 'id required');
    const zone = await need(req.zone);
    return exclusive(req.zone, async () => {
      const spotifyOk = spotifyZone(req.zone);
      let artist: ArtistRow | undefined;
      let seedTrack: SongRow | undefined;
      let from: string;
      if (req.from === 'track') {
        const row = db
          .prepare(
            `SELECT t.id, t.album_id AS albumId, t.title, t.source, a.artist_id AS artistId,
                    COALESCE((SELECT ta.artist_id FROM track_artists ta WHERE ta.track_id = t.id ORDER BY ta.position LIMIT 1), a.artist_id) AS first
               FROM tracks t JOIN albums a ON a.id = t.album_id WHERE t.id = ?`,
          )
          .get(req.id) as (SongRow & { artistId: string; first: string }) | undefined;
        if (!row) throw new RabbitError(404, 'unknown song');
        seedTrack = row;
        artist = artistById(row.first) ?? artistById(row.artistId);
        from = `“${row.title}”`;
      } else {
        artist = artistById(req.id);
        from = artist?.name ?? '';
      }
      if (!artist) throw new RabbitError(404, 'unknown artist');

      if (sessions.has(req.zone)) drop(req.zone);
      const s: Session = {
        zone: req.zone,
        startedAt: now(),
        hops: [],
        visited: [],
        allowNew: req.allowNew ?? spotifyOk,
      };
      const taken = new Set<string>();
      let first: string[];
      if (seedTrack) {
        first = [seedTrack.id];
        taken.add(seedTrack.id);
        const more = pickSongs(artist.name, ownedSongs(artist.id, spotifyOk), 1, taken);
        if (more.length && rng() < 0.5) first.push(more[0]!.id);
      } else {
        first = pickSongs(artist.name, ownedSongs(artist.id, spotifyOk), songCount(), taken).map((r) => r.id);
      }
      if (first.length === 0) throw new RabbitError(409, `Nothing by ${artist.name} to play on this zone`);
      addHop(s, { artistId: artist.id, name: artist.name, reason: `started from ${from}`, via: 'seed', newToYou: false, trackIds: first, status: 'ok' });
      sessions.set(s.zone, s);

      // Plan the first hops before playing, so the first queue already holds a short trail.
      let ahead = first.length;
      for (let i = 0; i < MAX_HOPS_PER_TOPUP && ahead < AHEAD_TARGET + 1; i++) {
        const hop = await planHop(s, chainBase(s));
        if (!hop) {
          s.notice = s.notice ?? 'The trail has run out of new artists to visit';
          break;
        }
        addHop(s, hop);
        ahead += hop.trackIds.length;
      }
      save(s);
      try {
        await zone.command({ type: 'shuffle', on: false });
      } catch {
        /* a zone that cannot shuffle is already in order */
      }
      const all = s.hops.flatMap((h) => h.trackIds);
      try {
        await zone.command({ type: 'play', trackIds: all, startIndex: 0 });
      } catch (err) {
        drop(s.zone);
        throw err;
      }
      attach(s, zone);
      return snapshot(s, s.zone, zone.state());
    });
  }

  async function state(zoneId: string): Promise<RabbitState> {
    const s = load(zoneId);
    if (!s) return snapshot(undefined, zoneId);
    const zone = await deps.zoneFor(zoneId);
    if (!zone) return snapshot(s, zoneId);
    attach(s, zone); // after a restart the saved session starts watching again on first contact
    return snapshot(s, zoneId, zone.state());
  }

  async function thumb(zoneId: string, dir: 'up' | 'down'): Promise<RabbitState> {
    if (dir !== 'up' && dir !== 'down') throw new RabbitError(400, 'dir must be up or down');
    const s = load(zoneId);
    if (!s) throw new RabbitError(409, 'No rabbit hole is running on this zone');
    const zone = await need(zoneId);
    attach(s, zone);
    return exclusive(zoneId, async () => {
      if (sessions.get(zoneId) !== s) throw new RabbitError(409, 'No rabbit hole is running on this zone');
      const st = zone.state();
      const cur = st.index >= 0 ? hopIndexOf(s, st.queue[st.index]?.track.id) : null;
      if (cur === null) throw new RabbitError(409, 'The playing song is not part of the rabbit hole');
      const hop = s.hops[cur]!;
      s.notice = undefined;
      s.stalledUntil = undefined;

      if (dir === 'up') {
        // Stay near: forget the hops queued after this one, play one more song by this artist, and walk on from here.
        hop.status = 'liked';
        await removeUpcoming(s, zone, (h) => h > cur);
        s.hops = s.hops.slice(0, cur + 1);
        const spotifyOk = spotifyZone(zoneId);
        const extra = hop.artistId ? pickSongs(hop.name, ownedSongs(hop.artistId, spotifyOk), 1, usedKeys(s)) : [];
        if (extra.length) {
          hop.trackIds.push(extra[0]!.id);
          await zone.command({ type: 'enqueue', trackIds: [extra[0]!.id], next: true });
        }
      } else {
        // Steer away: drop everything queued from this artist onward, walk on from the hop before it, skip now.
        hop.status = 'skipped';
        await removeUpcoming(s, zone, (h) => h >= cur);
        s.hops = s.hops.slice(0, cur + 1);
        const base = chainBase(s);
        const next = await planHop(s, base);
        if (next) {
          next.reason = `${next.reason}; steered away from ${hop.name}`;
          addHop(s, next);
          await zone.command({ type: 'enqueue', trackIds: next.trackIds, next: true });
        } else {
          s.notice = 'Nowhere left to steer to: the trail has run out of new artists';
        }
        await zone.command({ type: 'next' });
      }
      save(s);
      await topUp(s, zone);
      return snapshot(s, zoneId, zone.state());
    });
  }

  async function stop(zoneId: string): Promise<RabbitState> {
    if (sessions.has(zoneId) || load(zoneId)) drop(zoneId);
    return snapshot(undefined, zoneId);
  }

  return {
    start,
    state,
    thumb,
    stop,
    close() {
      for (const off of listeners.values()) off();
      listeners.clear();
      sessions.clear();
    },
  };
}

export function registerRabbitRoutes(app: FastifyInstance, rabbit: Rabbit): void {
  const guard = async <T>(reply: { code(n: number): { send(b: unknown): unknown } }, fn: () => Promise<T>) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof RabbitError) return reply.code(err.status).send({ error: err.message });
      const msg = err instanceof Error && err.constructor === Error ? err.message : 'the rabbit hole could not start';
      return reply.code(500).send({ error: msg });
    }
  };
  app.post<{ Body: RabbitStartRequest }>('/rabbit/start', async (req, reply) => guard(reply, () => rabbit.start(req.body)));
  app.get<{ Params: { zone: string } }>('/rabbit/:zone', async (req, reply) => guard(reply, () => rabbit.state(req.params.zone)));
  app.post<{ Params: { zone: string }; Body: { dir?: unknown } }>('/rabbit/:zone/thumb', async (req, reply) =>
    guard(reply, () => rabbit.thumb(req.params.zone, req.body?.dir as 'up' | 'down')),
  );
  app.post<{ Params: { zone: string } }>('/rabbit/:zone/stop', async (req, reply) => guard(reply, () => rabbit.stop(req.params.zone)));
}
