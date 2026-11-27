import { describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { openDb, type Db } from '../src/db/index.js';
import { createHistory, ensureHistorySchema, registerHistoryRoutes } from '../src/history/index.js';
import { ensureSpotifyLibrarySchema } from '../src/spotify/library-schema.js';
import { densestMonth, scoreAlbum, scoreSong } from '../src/history/dusty.js';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 27);

function seed(): Db {
  const db = openDb(':memory:');
  ensureSpotifyLibrarySchema(db);
  ensureHistorySchema(db);
  const ar = (id: string, name: string) => db.prepare('INSERT INTO artists (id, name) VALUES (?, ?)').run(id, name);
  const al = (id: string, title: string, artist: string) =>
    db.prepare(`INSERT INTO albums (id, source, title, artist_id, added_at) VALUES (?, 'local', ?, ?, 1)`).run(id, title, artist);
  const tr = (id: string, album: string, title: string, n: number, artist: string) => {
    db.prepare(`INSERT INTO tracks (id, album_id, source, title, number, duration_ms) VALUES (?, ?, 'local', ?, ?, 200000)`).run(id, album, title, n);
    db.prepare('INSERT INTO track_artists (track_id, artist_id, position) VALUES (?, ?, 0)').run(id, artist);
  };
  ar('ar:a', 'Alpha');
  ar('ar:b', 'Beta');
  al('la:1', 'First', 'ar:a');
  al('la:2', 'Second', 'ar:b');
  for (let i = 1; i <= 5; i++) tr(`l:a${i}`, 'la:1', `Song A${i}`, i, 'ar:a');
  for (let i = 1; i <= 3; i++) tr(`l:b${i}`, 'la:2', `Song B${i}`, i, 'ar:b');
  return db;
}

function play(db: Db, track: string, album: string, daysAgo: number, completed = 1) {
  db.prepare('INSERT INTO plays (track_id, album_id, zone, started_at, played_ms, completed) VALUES (?, ?, ?, ?, 100000, ?)').run(
    track, album, 'pc', NOW - daysAgo * DAY, completed,
  );
}

describe('dusty scoring', () => {
  it('finds the densest 30 days', () => {
    const t = [0, 1, 2, 3, 100, 101].map((d) => d * DAY);
    expect(densestMonth(t).count).toBe(4);
  });

  it('ranks many plays above few, and an obsession gets its own reason', () => {
    const spread = Array.from({ length: 30 }, (_, i) => NOW - (400 + i * 20) * DAY).reverse();
    const bingeTimes = Array.from({ length: 30 }, (_, i) => NOW - (300 + i * 0.5) * DAY).reverse();
    const a = scoreSong({ plays: 30, completed: 30, times: spread, liked: false, playlists: 0 }, NOW, 180)!;
    const b = scoreSong({ plays: 30, completed: 30, times: bingeTimes, liked: false, playlists: 0 }, NOW, 180)!;
    const few = scoreSong({ plays: 3, completed: 3, times: [1, 2, 3].map((d) => NOW - (300 + d) * DAY), liked: false, playlists: 0 }, NOW, 180)!;
    expect(a.score).toBeGreaterThan(few.score);
    expect(a.reason).toMatch(/^played 30 times, last in /);
    expect(b.reason).toMatch(/^an obsession: 30 plays in a month, /);
    expect(b.score).toBeGreaterThan(a.score);
  });

  it('ignores songs that were barely loved and always-skipped ones count less', () => {
    expect(scoreSong({ plays: 1, completed: 1, times: [NOW - 400 * DAY], liked: false, playlists: 0 }, NOW, 180)).toBeNull();
    expect(scoreSong({ plays: 2, completed: 2, times: [1, 2], liked: false, playlists: 0 }, NOW, 180)).toBeNull();
    const t = [1, 2, 3, 4].map((d) => NOW - (300 + d) * DAY);
    const done = scoreSong({ plays: 4, completed: 4, times: t, liked: false, playlists: 0 }, NOW, 180)!;
    const skipped = scoreSong({ plays: 4, completed: 0, times: t, liked: false, playlists: 0 }, NOW, 180)!;
    expect(skipped.score).toBeLessThan(done.score);
  });

  it('a liked song never played falls back to a liked reason', () => {
    const r = scoreSong({ plays: 0, completed: 0, times: [], liked: true, playlists: 0 }, NOW, 180)!;
    expect(r.reason).toBe('in your Liked Songs, not played here yet');
  });

  it('scores albums and needs real love', () => {
    expect(scoreAlbum({ plays: 2, tracksPlayed: 1, likedTracks: 0, lastPlayedAt: NOW - 300 * DAY }, NOW, 180)).toBeNull();
    const r = scoreAlbum({ plays: 48, tracksPlayed: 9, likedTracks: 0, lastPlayedAt: Date.UTC(2026, 2, 5) }, NOW, 180)!;
    expect(r.reason).toBe('played 48 times across 9 songs, last in March 2026');
  });
});

describe('dusty shelf', () => {
  it('excludes anything played inside the window and ranks by love', () => {
    const db = seed();
    for (let i = 0; i < 12; i++) play(db, 'l:a1', 'la:1', 300 + i);
    for (let i = 0; i < 4; i++) play(db, 'l:a2', 'la:1', 250 + i);
    for (let i = 0; i < 9; i++) play(db, 'l:b1', 'la:2', 400 + i);
    play(db, 'l:b1', 'la:2', 5); // played this week: B1 and album 2 are not dusty
    const h = createHistory(db, { now: () => NOW });
    const res = h.dusty({ olderThanDays: 180 });
    const ids = res.songs.map((s) => s.trackId);
    expect(ids).toEqual(['l:a1', 'l:a2']);
    expect(res.songs[0]!.reason).toMatch(/played 12 times|obsession/);
    expect(res.albums.map((a) => a.albumId)).toEqual(['la:1']);
    expect(res.thin).toBe(true);
  });

  it('thin history falls back to liked songs and may be empty', () => {
    const db = seed();
    const h = createHistory(db, { now: () => NOW });
    expect(h.dusty()).toMatchObject({ songs: [], albums: [], thin: true });
    db.prepare("INSERT INTO playlists (id, source, name, updated_at) VALUES ('pl:sp:liked', 'spotify', 'Liked Songs', 1)").run();
    db.prepare("INSERT INTO playlist_tracks (playlist_id, position, track_id) VALUES ('pl:sp:liked', 0, 'l:b2')").run();
    const res = h.dusty();
    expect(res.songs).toHaveLength(1);
    expect(res.songs[0]).toMatchObject({ trackId: 'l:b2', liked: true, reason: 'in your Liked Songs, not played here yet' });
    db.prepare("UPDATE playlist_tracks SET added_at = ? WHERE track_id = 'l:b2'").run(Date.UTC(2021, 2, 9));
    expect(h.dusty().songs[0]!.reason).toBe('liked in March 2021, not played here yet');
  });

  it('caps songs per album and respects the limit', () => {
    const db = seed();
    for (const id of ['l:a1', 'l:a2', 'l:a3', 'l:a4']) for (let i = 0; i < 6; i++) play(db, id, 'la:1', 300 + i);
    const h = createHistory(db, { now: () => NOW });
    expect(h.dusty().songs).toHaveLength(2);
    expect(h.dusty({ limit: 1 }).songs).toHaveLength(1);
  });

  it('serves GET /history/dusty and keeps /history/rediscover', async () => {
    const db = seed();
    for (let i = 0; i < 6; i++) play(db, 'l:a1', 'la:1', 300 + i);
    const h = createHistory(db, { now: () => NOW });
    const app = Fastify();
    registerHistoryRoutes(app, h);
    const res = await app.inject({ method: 'GET', url: '/history/dusty?limit=5&olderThanDays=100' });
    expect(res.statusCode).toBe(200);
    expect(res.json().songs[0].trackId).toBe('l:a1');
    expect((await app.inject({ method: 'GET', url: '/history/rediscover' })).statusCode).toBe(200);
  });
});
