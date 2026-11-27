// "Dusty shelf": music the user LOVED but has not played in a while.
//
// Love is read from what rune really knows (there is no star rating or user review table):
//   - counted plays and how many of them were played to the end,
//   - how concentrated the plays were (30 plays in one month is an obsession),
//   - Liked Songs (the synced 'pl:sp:liked' playlist) and membership of other playlists.
// Anything played inside the window is not dusty. Scoring is pure (scoreSong / scoreAlbum) and tested on its own.
import { createHash } from 'node:crypto';
import type { DustyAlbum, DustyResponse, DustySong } from '@liner/shared';
import type { Db } from '../db/index.js';
import { trackKey } from '../radio/engine.js';

const DAY_MS = 86_400_000;
const BURST_WINDOW_MS = 30 * DAY_MS;
export const DEFAULT_DUSTY_DAYS = 180;
export const DEFAULT_DUSTY_SONGS = 25;
export const DEFAULT_DUSTY_ALBUMS = 12;
const MAX_LIMIT = 100;
/** Fewer than this many played songs on the shelf: it is leaning on liked songs and says so. */
const THIN_SHELF = 5;
/** A song may appear this often per album / per artist on the shelf, so one record cannot fill the mix. */
const SONGS_PER_ALBUM = 2;
const SONGS_PER_ARTIST = 3;
const LIKED_ID = 'pl:sp:liked';

/** What is known about one song, before any scoring. */
export interface SongSignals {
  plays: number;
  completed: number;
  /** Epoch ms of every counted play, ascending. */
  times: number[];
  liked: boolean;
  /** When it was added to Liked Songs (epoch ms), when Spotify said so. */
  likedAt?: number | null;
  /** Playlists (other than Liked Songs) holding it. */
  playlists: number;
}

export interface Scored {
  score: number;
  reason: string;
}

export function monthYear(ms: number): string {
  return new Date(ms).toLocaleDateString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

/** Most plays inside any 30-day span (times ascending). */
export function densestMonth(times: number[]): { count: number; startedAt: number } {
  let best = { count: 0, startedAt: 0 };
  let lo = 0;
  for (let hi = 0; hi < times.length; hi++) {
    while (times[hi]! - times[lo]! > BURST_WINDOW_MS) lo++;
    const count = hi - lo + 1;
    if (count > best.count) best = { count, startedAt: times[lo]! };
  }
  return best;
}

const times = (n: number): string => (n === 1 ? 'once' : `${n} times`);

/** Past-love score of one song, or null when it is not a loved song at all. */
export function scoreSong(s: SongSignals, nowMs: number, windowDays: number): Scored | null {
  const n = s.plays;
  const loved = n >= 3 || s.liked || (n >= 1 && s.playlists >= 1);
  if (!loved) return null;
  const last = n > 0 ? s.times[s.times.length - 1]! : null;

  let score = 2.2 * Math.log(1 + n);
  const rate = n > 0 ? s.completed / n : 1;
  if (n >= 3 && rate < 0.2) score *= 0.6; // played and played, but always cut short
  let binge: { count: number; startedAt: number } | null = null;
  if (n >= 8) {
    const d = densestMonth(s.times);
    if (d.count / n >= 0.7) binge = d;
  }
  if (binge) score += 1.5;
  if (s.liked) score += 3;
  // A like that has stood for years says more than one from last week.
  if (s.liked && s.likedAt) score += 0.3 * Math.log(1 + Math.max(0, nowMs - s.likedAt) / (365 * DAY_MS));
  score += 0.7 * Math.min(2, s.playlists);
  if (last !== null) score += 0.4 * Math.log(1 + (nowMs - last) / (windowDays * DAY_MS));

  let reason: string;
  if (n === 0) {
    reason = s.liked
      ? s.likedAt
        ? `liked in ${monthYear(s.likedAt)}, not played here yet`
        : 'in your Liked Songs, not played here yet'
      : `on ${s.playlists} of your playlists, not played here yet`;
  } else if (binge) {
    reason = `an obsession: ${binge.count} plays in a month, ${monthYear(binge.startedAt)}`;
  } else {
    const base = `played ${times(n)}, last in ${monthYear(last!)}`;
    reason = s.liked ? `liked, ${base}` : base;
  }
  return { score, reason };
}

export interface AlbumSignals {
  plays: number;
  tracksPlayed: number;
  likedTracks: number;
  lastPlayedAt: number | null;
}

export function scoreAlbum(a: AlbumSignals, nowMs: number, windowDays: number): Scored | null {
  if (a.plays < 5 && a.likedTracks < 2) return null;
  let score = 1.6 * Math.log(1 + a.plays) + 1.0 * Math.log(1 + a.tracksPlayed) + 0.8 * Math.min(a.likedTracks, 6);
  if (a.lastPlayedAt !== null) score += 0.4 * Math.log(1 + (nowMs - a.lastPlayedAt) / (windowDays * DAY_MS));
  const parts: string[] = [];
  if (a.plays > 0) parts.push(`played ${times(a.plays)} across ${a.tracksPlayed} ${a.tracksPlayed === 1 ? 'song' : 'songs'}`);
  if (a.likedTracks > 0) parts.push(`${a.likedTracks} liked ${a.likedTracks === 1 ? 'song' : 'songs'}`);
  let reason = parts.join(', ');
  reason += a.lastPlayedAt !== null ? `, last in ${monthYear(a.lastPlayedAt)}` : ', not played here yet';
  return { score, reason };
}

/** +/-12% that changes each UTC day, so the shelf is not frozen but is stable within a day. */
function jitter(day: number, id: string): number {
  const h = createHash('sha1').update(`${day}:${id}`).digest().readUInt16BE(0) / 65535;
  return 1 + (h - 0.5) * 0.24;
}

interface TrackRow {
  id: string;
  albumId: string;
  title: string;
  albumTitle: string;
  artistName: string | null;
}

export function dusty(
  db: Db,
  opts: { now: number; windowDays?: number; songLimit?: number; albumLimit?: number },
): DustyResponse {
  const windowDays = Number.isFinite(opts.windowDays) ? Math.max(1, opts.windowDays!) : DEFAULT_DUSTY_DAYS;
  const clampN = (n: number | undefined, d: number) =>
    n === undefined || !Number.isFinite(n) ? d : Math.min(Math.max(Math.trunc(n), 1), MAX_LIMIT);
  const songLimit = clampN(opts.songLimit, DEFAULT_DUSTY_SONGS);
  const albumLimit = clampN(opts.albumLimit, DEFAULT_DUSTY_ALBUMS);
  const cutoff = opts.now - windowDays * DAY_MS;
  const day = Math.floor(opts.now / DAY_MS);

  const hasPlaylists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='playlist_tracks'").get() !== undefined;

  // Every counted play, per track, oldest first.
  const byTrack = new Map<string, number[]>();
  const completedBy = new Map<string, number>();
  const playRows = db.prepare('SELECT track_id AS t, started_at AS s, completed AS c FROM plays ORDER BY track_id, started_at').all() as {
    t: string;
    s: number;
    c: number;
  }[];
  for (const r of playRows) {
    let list = byTrack.get(r.t);
    if (!list) byTrack.set(r.t, (list = []));
    list.push(r.s);
    if (r.c) completedBy.set(r.t, (completedBy.get(r.t) ?? 0) + 1);
  }

  const liked = new Map<string, number | null>();
  const playlisted = new Map<string, number>();
  if (hasPlaylists) {
    for (const r of db.prepare('SELECT playlist_id AS p, track_id AS t, added_at AS at FROM playlist_tracks').all() as { p: string; t: string; at: number | null }[]) {
      if (r.p === LIKED_ID) liked.set(r.t, r.at);
      else playlisted.set(r.t, (playlisted.get(r.t) ?? 0) + 1);
    }
  }

  // Tracks that are in the library (local files, saved Spotify albums, or liked / playlisted Spotify songs).
  const rows = db
    .prepare(
      `SELECT t.id, t.album_id AS albumId, t.title, a.title AS albumTitle,
              COALESCE((SELECT ar.name FROM track_artists ta JOIN artists ar ON ar.id = ta.artist_id
                         WHERE ta.track_id = t.id ORDER BY ta.position LIMIT 1), aa.name) AS artistName
         FROM tracks t JOIN albums a ON a.id = t.album_id LEFT JOIN artists aa ON aa.id = a.artist_id
        WHERE t.source = 'local' OR a.in_library = 1
           OR t.id IN (SELECT track_id FROM plays) ${hasPlaylists ? 'OR t.id IN (SELECT track_id FROM playlist_tracks)' : ''}`,
    )
    .all() as TrackRow[];

  const lastOfAlbum = new Map<string, number>();
  const albumAgg = new Map<string, { plays: number; tracks: number; liked: number }>();
  const songs: (DustySong & { _rank: number })[] = [];
  for (const row of rows) {
    const ts = byTrack.get(row.id) ?? [];
    const last = ts.length ? ts[ts.length - 1]! : null;
    if (last !== null) lastOfAlbum.set(row.albumId, Math.max(lastOfAlbum.get(row.albumId) ?? 0, last));
    const isLiked = liked.has(row.id);
    const likedAt = liked.get(row.id) ?? null;
    const agg = albumAgg.get(row.albumId) ?? { plays: 0, tracks: 0, liked: 0 };
    agg.plays += ts.length;
    if (ts.length) agg.tracks++;
    if (isLiked) agg.liked++;
    albumAgg.set(row.albumId, agg);

    if (last !== null && last >= cutoff) continue;
    const sc = scoreSong(
      { plays: ts.length, completed: completedBy.get(row.id) ?? 0, times: ts, liked: isLiked, likedAt, playlists: playlisted.get(row.id) ?? 0 },
      opts.now,
      windowDays,
    );
    if (!sc) continue;
    songs.push({
      trackId: row.id,
      albumId: row.albumId,
      title: row.title,
      artistName: row.artistName ?? 'Unknown artist',
      albumTitle: row.albumTitle,
      plays: ts.length,
      lastPlayedAt: last,
      liked: isLiked,
      score: Math.round(sc.score * 100) / 100,
      reason: sc.reason,
      _rank: sc.score * jitter(day, row.id),
    });
  }

  songs.sort((a, b) => b._rank - a._rank || a.trackId.localeCompare(b.trackId));
  const seenSong = new Set<string>();
  const perAlbum = new Map<string, number>();
  const perArtist = new Map<string, number>();
  const outSongs: DustySong[] = [];
  for (const s of songs) {
    if (outSongs.length >= songLimit) break;
    const key = trackKey(s.artistName, s.title);
    if (seenSong.has(key)) continue; // a local file and its Spotify twin
    const na = perAlbum.get(s.albumId) ?? 0;
    const nr = perArtist.get(s.artistName) ?? 0;
    if (na >= SONGS_PER_ALBUM || nr >= SONGS_PER_ARTIST) continue;
    seenSong.add(key);
    perAlbum.set(s.albumId, na + 1);
    perArtist.set(s.artistName, nr + 1);
    const { _rank: _drop, ...song } = s;
    outSongs.push(song);
  }

  // Albums: nothing on them played inside the window.
  const albumInfo = db
    .prepare(
      `SELECT a.id, a.title, ar.name AS artistName FROM albums a LEFT JOIN artists ar ON ar.id = a.artist_id
        WHERE a.source = 'local' OR a.in_library = 1`,
    )
    .all() as { id: string; title: string; artistName: string | null }[];
  const albums: (DustyAlbum & { _rank: number })[] = [];
  for (const a of albumInfo) {
    const agg = albumAgg.get(a.id);
    if (!agg) continue;
    const last = lastOfAlbum.get(a.id) ?? null;
    if (last !== null && last >= cutoff) continue;
    const sc = scoreAlbum({ plays: agg.plays, tracksPlayed: agg.tracks, likedTracks: agg.liked, lastPlayedAt: last }, opts.now, windowDays);
    if (!sc) continue;
    albums.push({
      albumId: a.id,
      title: a.title,
      artistName: a.artistName ?? 'Unknown artist',
      plays: agg.plays,
      lastPlayedAt: last,
      score: Math.round(sc.score * 100) / 100,
      reason: sc.reason,
      _rank: sc.score * jitter(day, a.id),
    });
  }
  albums.sort((a, b) => b._rank - a._rank || a.albumId.localeCompare(b.albumId));
  const outAlbums = albums.slice(0, albumLimit).map(({ _rank: _drop, ...a }) => a);

  return { windowDays, songs: outSongs, albums: outAlbums, thin: outSongs.filter((s) => s.plays > 0).length < THIN_SHELF };
}
