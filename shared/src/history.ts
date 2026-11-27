// Listening history contracts (worker I). Re-exported from ./index.ts.
import type { Id } from './index.js';

/** One row of "Recently played": an album plus when/how often it was played. */
export interface RecentAlbum {
  albumId: Id;
  /** Epoch ms of the most recent counted play. */
  lastPlayedAt: number;
  /** Number of counted plays (not raw playback attempts). */
  plays: number;
}

/**
 * An album suggested by "Rediscover": either never played or last played before
 * the requested window. Ordering is deterministic for a given UTC day.
 */
export interface RediscoverAlbum {
  albumId: Id;
  /** Null when the album has never been played. */
  lastPlayedAt: number | null;
  plays: number;
}

/** Play stats for an album id or a track id. */
export interface HistoryStats {
  plays: number;
  lastPlayedAt: number | null;
}

/**
 * Body of POST /history/played, used by the browser zone (audio played inside
 * the tab, so the server never sees its PlayerState). The album is resolved
 * from the track id; the server applies the same play-counting rule as
 * PlayerState tracking (>= 30 s or >= 50% of the track).
 */
export interface HistoryPlayRequest {
  trackId: Id;
  zone: string;
  /** Epoch ms. Defaults to now. */
  startedAt?: number;
  playedMs: number;
  completed?: boolean;
}

export interface HistoryPlayResponse {
  /** False when the submitted listen was too short to count as a play. */
  recorded: boolean;
}

/** A song on the Dusty shelf: loved once, not played lately. */
export interface DustySong {
  trackId: Id;
  albumId: Id;
  title: string;
  artistName: string;
  albumTitle: string;
  /** Plays counted in rune's history (0 for a liked song never played here). */
  plays: number;
  lastPlayedAt: number | null;
  liked: boolean;
  /** Higher = more loved. Only the order matters. */
  score: number;
  /** One short human line: "played 34 times, last in March 2026". */
  reason: string;
}

/** An album on the Dusty shelf. */
export interface DustyAlbum {
  albumId: Id;
  title: string;
  artistName: string;
  plays: number;
  lastPlayedAt: number | null;
  score: number;
  reason: string;
}

/** GET /history/dusty */
export interface DustyResponse {
  /** Nothing played within this many days counts as dusty. */
  windowDays: number;
  songs: DustySong[];
  albums: DustyAlbum[];
  /** True when there is so little history that the shelf leans on liked songs. */
  thin: boolean;
}
