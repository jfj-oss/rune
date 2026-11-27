// Rabbit hole radio contracts. Re-exported from ./index.ts.
import type { Id } from './index.js';

/** One stop on the trail: an artist, why it was chosen, and the songs queued for it. */
export interface RabbitHop {
  /** Library artist id when the artist is in the library (null for a new-to-you artist). */
  artistId: Id | null;
  name: string;
  /** Short human reason: "Portishead is similar to Radiohead (ListenBrainz)". */
  reason: string;
  /** Where the hop came from. 'library' = rune's own credits/genres graph (no online similarity was available). */
  via: 'seed' | 'listenbrainz' | 'lastfm' | 'library';
  /** True when the songs are new to the user (Spotify, through the budgeted gateway). */
  newToYou: boolean;
  trackIds: Id[];
  /** liked = thumbs up (stay near), skipped = thumbs down (steered away). */
  status: 'ok' | 'liked' | 'skipped';
}

/** GET /rabbit/:zone and the answer of every rabbit hole call. */
export interface RabbitState {
  active: boolean;
  zone: string;
  /** The trail so far, oldest first. */
  hops: RabbitHop[];
  /** Index into `hops` of the artist that is playing now (null when the playing song is not the session's). */
  currentHop: number | null;
  /** A short note when something degraded, e.g. "Spotify is rate-limited: staying with your library". */
  notice?: string;
}

export interface RabbitStartRequest {
  zone: string;
  from: 'track' | 'artist';
  id: Id;
  /** Allow new-to-you songs (through the budgeted Spotify gateway) when nothing owned exists. Default: pc and Spotify zones. */
  allowNew?: boolean;
}
