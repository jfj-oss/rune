// The Soloist zone: Spotify songs played by Spotify Soloist on this PC, with rune's own queue.
//
// rune keeps the queue (the same pure queue logic as the pc zone) and tells Soloist one song at a time: `play {uri}`
// for the current song and `add_to_queue {uri}` for the one after it, so transitions are gapless. When Soloist reports
// `track_changed` to the song rune queued next, the cursor moves on. When it reports a song rune never asked for, rune
// FOLLOWS Soloist: Spotify's autoplay after the last song of the list (like Spotify's own radio), or a song picked in a
// Spotify app on this device, is adopted as the current item (a placeholder named from Soloist's own metadata) and the
// controls act on it. The one exception: Soloist moving on by itself while rune's queue still has a next song (an
// add_to_queue that was lost) — then rune's song plays, not autoplay. Position comes from `position_sync` anchors: no
// polling, and not one Web API request.
//
// Soloist is a Spotify Connect client, and only ONE device of an account plays at a time. While another device is the
// active one (a Spotify app playing on its own speakers), Soloist's events
// describe THAT device's playback and its commands remote-control THAT device. None of it is this zone's: such events
// are not followed and nothing is sent, or rune's queue here would be played into the other player's session (the song
// shown there and the song heard then differ). The zone waits, paused, until rune starts a song on it again, which
// first makes Soloist the active device (`activate`).
//
// `output` says where the sound goes: the PC speakers, or the rune-phone sink that the phone hears over HLS. The state's
// `rev` is bumped whenever a new HLS program starts (play, skip, seek), which is the phone's cue to reload its player;
// a song that simply follows the previous one keeps the program, so the phone hears it gapless.
import type { PlayerCommand, PlayerState, QueueItem } from '@liner/shared';
import type { PlaybackZone } from '../modules.js';
import {
  clear as queueClear,
  createQueue,
  currentItem,
  enqueue as queueEnqueue,
  jump as queueJump,
  move as queueMove,
  next as queueNext,
  prev as queuePrev,
  play as queuePlay,
  remove as queueRemove,
  setRepeat as queueSetRepeat,
  setShuffle as queueSetShuffle,
  upcoming as queueUpcoming,
  type QueueState,
} from '../play/queue.js';
import { idOfUri, type SoloistCommand, type SoloistEntity, type SoloistEvent, type SoloistView } from './client.js';
import type { SoloistOutput } from './audio.js';

/** What the zone needs from the Soloist client (the real one, or a fake in tests). */
export interface SoloistLink {
  readonly view: SoloistView;
  send(cmd: SoloistCommand): Promise<void>;
  onEvent(fn: (ev: SoloistEvent) => void): () => void;
  onView(fn: (v: SoloistView) => void): () => void;
  positionMs(at?: number): number | null;
}

export interface SoloistZoneDeps {
  link: SoloistLink;
  /** rune's own records of the songs (title, artists, cover) by id; Spotify songs only. */
  loadItems(ids: string[]): QueueItem[];
  /** Where the sound goes now; the zone bumps `rev` so the phone reloads when `newProgram` is called. */
  output(): SoloistOutput;
  /** Start a new HLS program (play, skip, seek while the phone listens). */
  newProgram?(): void;
  /** Is Soloist's own sound stream there and running (PipeWire)? null: unknown. Second opinion on "not the active device". */
  sounding?(): Promise<boolean | null>;
  now?(): number;
  log?(obj: Record<string, unknown>, msg: string): void;
  /** How long before the end of a song its next one goes into Soloist's queue (default QUEUE_AHEAD_MS; tests: Infinity). */
  queueAheadMs?: number;
}

export const SOLOIST_ZONE = 'soloist';

/** The last signal-path step while the phone hears the stream. The web keys on "to the phone" (player/routing.ts). */
export const PHONE_STREAM_STEP = 'AAC stream to the phone';

/** A song rune did not choose, shown as the current item because Soloist plays it. */
export interface AdoptedSong {
  queueId: string;
  /** Spotify id. */
  id: string;
  /** `autoplay`: Soloist went on by itself after rune's song (autoplay, its own context). `takeover`: a Spotify app on
   *  the account started it in the middle of rune's song. */
  reason: 'autoplay' | 'takeover';
}

/** A song that ended this close to its length ended by itself: what plays next was Soloist's own next, not a takeover. */
const END_SLACK_MS = 5000;
/**
 * The next song goes into Soloist's queue only this close to the end of the current one (enough for a gapless change).
 * Queued any earlier, a skip in the middle of the song left it behind there (Soloist's queue cannot be edited): it
 * sounded again later and rune skipped once more to correct it, so the two queues fought over every skip.
 */
const QUEUE_AHEAD_MS = 20_000;

/** A snapshot saying "not the active device" this soon after rune's own play may describe the moment before it. */
const OWN_PLAY_GRACE_MS = 2000;
/** How long after rune's own play a same-titled song under another id counts as Spotify relinking rune's song. */
const RELINK_WINDOW_MS = 15_000;
/**
 * While rune starts a song (taking the session over from another device if need be, then the play): Spotify first resumes whatever
 * that session last played, for a moment, before rune's song lands. A song that is not rune's in this window is that
 * leftover, never a takeover (adopting it parked the pc queue: the bar showed "paused 0:00" while the song played).
 */
const STARTING_GRACE_MS = 5000;

/** Titles equal once case, punctuation and a trailing " - Remastered ..." style suffix are ignored. */
export function sameTitle(a: string, b: string): boolean {
  const norm = (t: string) => t.toLowerCase().replace(/\s+-\s+.*$/, '').replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const x = norm(a), y = norm(b);
  return x.length > 0 && x === y;
}
/** After rune's own play: when Soloist is asked whether it really became the active device. */
const OWN_PLAY_CHECK_MS = 2500;
/** A song rune did not ask for is acted on once Soloist confirmed it is the device playing it; at the latest after this. */
const CONFIRM_MS = 400;
/** A seek Soloist refused while the song was loading is tried again once it sounds, waiting at most this long. */
const SEEK_RETRY_MS = 3000;
const SEEK_RETRY_STEP_MS = 250;

const uriOf = (item: QueueItem): string | null => item.track.spotifyUri ?? (item.track.id.startsWith('sp:') ? `spotify:track:${item.track.id.slice(3)}` : null);
const idOf = (item: QueueItem): string | null => idOfUri(uriOf(item));

/** A Spotify song rune knows nothing about yet: `describe` fills it from Soloist's events. */
const placeholder = (id: string, queueId: string): QueueItem => ({
  queueId,
  track: { id: `sp:${id}`, albumId: 'sp:unknown', source: 'spotify', title: '', artists: [], disc: 1, number: 1, durationMs: 0, spotifyUri: `spotify:track:${id}` },
  album: { id: 'sp:unknown', title: '' },
});

export class SoloistZone implements PlaybackZone {
  readonly zone = SOLOIST_ZONE;
  private q: QueueState = createQueue();
  private status: PlayerState['status'] = 'stopped';
  private volume = 100;
  private rev = 0;
  private updatedAt: number;
  private positionMs = 0;
  /** When `positionMs` was true (the anchor the live position counts from); `updatedAt` is bumped for any change. */
  private anchorAt: number;
  /** Soloist's position anchor at the last track change: it still describes the song before. */
  private staleAnchor: SoloistView['position'] = null;
  /** The song rune queued in Soloist after the current one (its queue index), to tell a natural end from a takeover. */
  private queuedNext: { index: number; id: string } | null = null;
  /** The Spotify id Soloist should be playing now; a track_changed to anything else is looked at. */
  private expected: string | null = null;
  /** The song Soloist plays that rune never queued (see `adopted()`); stays set while that item is the current one. */
  private adoptedSong: AdoptedSong | null = null;
  private adoptSeq = 0;
  /** Where each song Soloist listed in its own queue (queue_changed: previous and upcoming) came from, by Spotify id. */
  private soloistSources = new Map<string, string>();
  /**
   * What Soloist will play after the current song, by its last queue_changed (Spotify ids, next first). Its user queue
   * (`queue` entries) outlives a `play {uri}` and cannot be edited: a song rune queued for a list it then left (a new
   * play, Next, a clear) is still in it and plays before anything added later. See `syncNext` and `onTrack`.
   */
  private soloistUpcoming: { id: string; source: string }[] = [];
  /** The "Soloist's queue holds songs rune no longer wants" line was logged (once per run). */
  private staleLogged = false;
  /** Soloist's own shuffle/repeat were switched off once (rune orders the queue). */
  private modesChecked = false;
  private modesSet = false;
  /**
   * Soloist is the device that plays (or nothing plays anywhere). False once Soloist said another Connect device is the
   * active one: its events and commands then belong to that device's session (see the top of this file).
   */
  private mine = true;
  /** When rune last started a song on Soloist itself (which makes it the active device). */
  private ownPlayAt = Number.NEGATIVE_INFINITY;
  /** When rune last began starting a song (before any session takeover), see STARTING_GRACE_MS. */
  private startingAt = Number.NEGATIVE_INFINITY;
  private ownPlayCheck: ReturnType<typeof setTimeout> | null = null;
  /** A song rune did not ask for, held until Soloist says whether it is the active device (`confirm`). */
  private pending: { id: string; live: boolean; ended: boolean; left: boolean; timer: ReturnType<typeof setTimeout> } | null = null;
  /** The "not believed" line was logged (once per run). */
  private doubted = false;
  /** A volume set while another device was the active one: Soloist gets it when it plays again. */
  private volumeDue = false;
  /** The last seek asked for was refused by Soloist (the song plays on where it was). */
  refusedSeek = false;
  private readonly subs = new Set<(s: PlayerState) => void>();
  private readonly offs: (() => void)[] = [];
  private readonly now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  private aheadTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly deps: SoloistZoneDeps) {
    this.now = deps.now ?? Date.now;
    this.updatedAt = this.now();
    this.anchorAt = this.updatedAt;
    this.volume = deps.link.view.volume;
    this.offs.push(deps.link.onEvent((ev) => this.onEvent(ev)));
  }

  // ----- PlaybackZone -----

  state(): PlayerState {
    const cur = currentItem(this.q);
    return {
      zone: this.zone,
      status: cur ? this.status : 'stopped',
      queue: this.q.items,
      index: this.q.index,
      positionMs: this.livePosition(),
      volume: this.volume,
      shuffle: this.q.shuffle,
      repeat: this.q.repeat,
      signalPath: ['Spotify', 'Soloist on the PC', this.deps.output() === 'phone' ? PHONE_STREAM_STEP : 'PipeWire'],
      rev: this.rev,
      output: 'spotify',
      updatedAt: this.updatedAt,
    };
  }

  command(cmd: PlayerCommand): Promise<PlayerState> {
    // One command at a time: a Next landing while a Play is still being sent would race Soloist's queue.
    const run = this.chain.then(() => this.apply(cmd));
    this.chain = run.catch(() => undefined);
    return run.then(() => this.state());
  }

  onChange(cb: (s: PlayerState) => void): () => void {
    this.subs.add(cb);
    return () => { this.subs.delete(cb); };
  }

  async close(): Promise<void> {
    if (this.aheadTimer) { clearTimeout(this.aheadTimer); this.aheadTimer = null; }
    for (const off of this.offs) off();
    this.subs.clear();
    this.dropPending();
    if (this.ownPlayCheck) clearTimeout(this.ownPlayCheck);
    this.ownPlayCheck = null;
  }

  /** Another Spotify Connect device is the active one: Soloist is silent and this zone waits (see the top of this file). */
  playsElsewhere(): boolean {
    return !this.mine;
  }

  /** The current item is a song Soloist plays that rune never queued (autoplay, a Spotify app), or null. */
  adopted(): AdoptedSong | null {
    const cur = currentItem(this.q);
    return cur && this.adoptedSong && cur.queueId === this.adoptedSong.queueId ? this.adoptedSong : null;
  }

  /**
   * The server-owned pc queue edited the songs after the current one: the current song keeps playing, the rest of the
   * zone's queue becomes `items` (play order). A song already queued in Soloist is corrected when its track_changed comes.
   */
  setUpcoming(items: QueueItem[]): Promise<PlayerState> {
    const run = this.chain.then(() => this.replaceUpcoming(items));
    this.chain = run.catch(() => undefined);
    return run.then(() => this.state());
  }

  private async replaceUpcoming(items: QueueItem[]): Promise<void> {
    const cur = currentItem(this.q);
    if (!cur) return;
    const list = [cur, ...items.filter((i) => i.track.source === 'spotify' && uriOf(i))];
    // The driver orders the queue (shuffle included): this zone plays it straight.
    this.q = { ...this.q, items: list, index: 0, shuffle: false };
    await this.syncNext();
  }

  // ----- commands -----

  private async apply(cmd: PlayerCommand): Promise<void> {
    switch (cmd.type) {
      case 'play': {
        const items = this.playable(cmd.trackIds);
        if (!items.length) throw new Error('None of these songs is a Spotify song');
        this.q = queuePlay(this.q, items, cmd.startIndex ?? 0, Math.random, cmd.shuffle === true);
        await this.startCurrent({ positionMs: cmd.positionMs ?? 0, paused: cmd.paused === true });
        return;
      }
      case 'enqueue': {
        const items = this.playable(cmd.trackIds);
        if (!items.length) throw new Error('None of these songs is a Spotify song');
        const wasEmpty = this.q.items.length === 0 || this.status === 'stopped';
        this.q = queueEnqueue(this.q, items, { next: cmd.next });
        if (wasEmpty) await this.startCurrent({ positionMs: 0, paused: false });
        else await this.syncNext();
        return;
      }
      case 'pause':
        // Not Soloist's session: a pause would stop the other device.
        if (this.mine) await this.deps.link.send({ command: 'pause' });
        this.setStatus('paused');
        return;
      case 'resume':
        if (!currentItem(this.q)) return;
        // A bare `play` resumes whatever the active device holds: after another device took over, rune's song is started anew.
        if (this.status === 'stopped' || this.deps.link.view.status === 'idle' || !this.mine) { await this.startCurrent({ positionMs: this.positionMs, paused: false }); return; }
        await this.deps.link.send({ command: 'play' });
        this.setStatus('playing');
        return;
      case 'next': {
        const r = queueNext(this.q);
        if (r.ended) {
          // Skipping a song rune only follows (autoplay): Soloist's own next, and that one is followed too.
          if (this.adopted() && this.mine) { await this.deps.link.send({ command: 'skip_next' }); this.newProgram(); return; }
          await this.stopAll();
          return;
        }
        this.q = r.state;
        await this.startCurrent({ positionMs: 0, paused: this.status === 'paused' });
        return;
      }
      case 'prev': {
        const r = queuePrev(this.q, this.livePosition(), cmd.force === true);
        this.q = r.state;
        if (r.restart) { await this.seekTo(0); return; }
        await this.startCurrent({ positionMs: 0, paused: this.status === 'paused' });
        return;
      }
      case 'seek':
        await this.seekTo(Math.max(0, Math.round(cmd.positionMs)));
        return;
      case 'jump': {
        const before = this.q.index;
        this.q = queueJump(this.q, cmd.index);
        if (this.q.index !== before) await this.startCurrent({ positionMs: 0, paused: false });
        return;
      }
      case 'remove': {
        const cur = currentItem(this.q);
        this.q = queueRemove(this.q, cmd.queueId);
        const now = currentItem(this.q);
        if (!now) { await this.stopAll(); return; }
        if (cur && now.queueId !== cur.queueId) await this.startCurrent({ positionMs: 0, paused: this.status === 'paused' });
        else await this.syncNext();
        return;
      }
      case 'move':
        this.q = queueMove(this.q, cmd.queueId, cmd.toIndex);
        await this.syncNext();
        return;
      case 'clear':
        this.q = queueClear(this.q);
        await this.stopAll();
        return;
      case 'volume': {
        const v = Math.max(0, Math.min(100, Math.round(cmd.volume)));
        // Not Soloist's session: the level is kept and set when Soloist plays again, the other device keeps its own.
        if (this.mine) await this.deps.link.send({ command: 'set_volume', volume: v });
        else this.volumeDue = true;
        this.volume = v;
        this.bump();
        return;
      }
      case 'shuffle':
        this.q = queueSetShuffle(this.q, cmd.on);
        await this.syncNext();
        return;
      case 'repeat':
        this.q = queueSetRepeat(this.q, cmd.mode);
        await this.syncNext();
        return;
      default: {
        const exhaustive: never = cmd;
        throw new Error(`unknown player command ${JSON.stringify(exhaustive)}`);
      }
    }
  }

  private playable(ids: string[]): QueueItem[] {
    return this.deps.loadItems(ids).filter((i) => i.track.source === 'spotify' && uriOf(i));
  }

  /** Tell Soloist to play the current song (and queue the next one), as a new HLS program. */
  private async startCurrent(opts: { positionMs: number; paused: boolean }): Promise<void> {
    const cur = currentItem(this.q);
    const uri = cur && uriOf(cur);
    if (!cur || !uri) { await this.stopAll(); return; }
    if (!this.deps.link.view.connected || !this.deps.link.view.loggedIn) throw new Error('Soloist is not running or not paired yet — see Settings');
    // Another Connect device holds the session (playing or paused): Soloist's commands would act on THAT device, so it
    // is made the active device first. With nothing active anywhere, a play alone does that.
    const takeover = !this.deps.link.view.isActive && this.deps.link.view.status !== 'idle';
    // Spotify resumes the session's last song for a moment before rune's own lands, whether rune takes the session over
    // or already holds it (a local song in between, a skip, a new list): the grace covers every start of rune's own.
    this.startingAt = this.now();
    if (takeover) await this.deps.link.send({ command: 'activate' }).catch((err) => this.deps.log?.({ err: String(err) }, 'soloist: could not become the active device'));
    else await this.ensureModes();
    this.adoptedSong = null;
    this.dropPending();
    // The song rune queued next is the next one in Soloist's queue: skipping to it uses that entry up. A play would
    // leave it in Soloist's queue, to sound again after this song.
    const head = this.soloistUpcoming[0];
    const skip = !takeover && this.mine && this.soloistLive() && opts.positionMs === 0 && !opts.paused && !!this.queuedNext && this.queuedNext.id === idOf(cur) && head?.source === 'queue' && head.id === this.queuedNext.id;
    this.expected = idOf(cur);
    this.queuedNext = null;
    // The song's own events can arrive before the play is acknowledged: from here on they are this zone's.
    const was = this.mine;
    this.mine = true;
    this.ownPlayAt = this.now();
    try {
      await this.deps.link.send(skip ? { command: 'skip_next' } : { command: 'play', uri });
    } catch (err) {
      this.mine = was;
      this.ownPlayAt = Number.NEGATIVE_INFINITY;
      throw err;
    }
    this.ownPlayAt = this.now();
    this.checkOwnPlay();
    if (takeover) {
      // The options seen so far were the other device's: Soloist's own are checked now that the session is its own.
      this.modesChecked = false;
      await this.ensureModes();
    }
    if (this.volumeDue) {
      this.volumeDue = false;
      await this.deps.link.send({ command: 'set_volume', volume: this.volume }).catch(() => undefined);
    }
    let at = opts.positionMs;
    if (at > 0 && !(await this.seekStarted(Math.round(at)))) at = 0;
    if (opts.paused) await this.deps.link.send({ command: 'pause' });
    this.setPos(at);
    this.status = opts.paused ? 'paused' : 'playing';
    this.newProgram();
    await this.syncNext();
  }

  /**
   * Seek in a song just started. Soloist refuses a seek while the song is still loading ("seek_to_restricted"): it is
   * tried again once the song sounds. A song that still cannot be moved plays from its start rather than failing the
   * whole play (the song already sounds). False: it plays from the start.
   */
  private async seekStarted(ms: number): Promise<boolean> {
    const until = Date.now() + SEEK_RETRY_MS; // real time: a test's frozen clock must not keep this going
    const id = this.expected;
    for (let tries = 0; ; tries++) {
      try {
        await this.deps.link.send({ command: 'seek', position_ms: ms });
        return true;
      } catch (err) {
        if (!this.deps.link.view.connected) throw err;
        if (Date.now() >= until || this.expected !== id) {
          this.deps.log?.({ err: String(err) }, 'soloist: could not seek in the song just started; it plays from the start');
          return false;
        }
        // Once the song sounds, and a little later on each further try.
        await this.whenView((v) => !v.connected || (v.status === 'playing' && idOfUri(v.item?.uri) === id), Math.max(0, until - Date.now()));
        await new Promise((r) => setTimeout(r, SEEK_RETRY_STEP_MS * tries));
      }
    }
  }

  /** Resolves once `ok(view)` holds, or after `ms`. */
  private whenView(ok: (v: SoloistView) => boolean, ms: number): Promise<void> {
    if (ok(this.deps.link.view)) return Promise.resolve();
    return new Promise((done) => {
      let off: () => void = () => undefined;
      const timer = setTimeout(() => { off(); done(); }, ms);
      off = this.deps.link.onView((v) => { if (ok(v)) { clearTimeout(timer); off(); done(); } });
    });
  }

  /** Soloist's own shuffle and repeat would reorder or loop what rune sends: off, once per session. */
  private async ensureModes(): Promise<void> {
    if (this.modesChecked) return;
    this.modesChecked = true;
    const v = this.deps.link.view;
    try {
      if (v.shuffle) await this.deps.link.send({ command: 'set_shuffle', enabled: false });
      if (v.repeat !== 'off') {
        await this.deps.link.send({ command: 'set_repeat_track', enabled: false });
        await this.deps.link.send({ command: 'set_repeat_context', enabled: false });
      }
      this.modesSet = true;
    } catch (err) {
      this.modesChecked = false;
      this.deps.log?.({ err: String(err) }, 'soloist: could not switch off shuffle/repeat');
    }
  }

  /** Queue the song after the current one in Soloist (once per song; Soloist's queue cannot be edited). */
  private async syncNext(): Promise<void> {
    this.bump();
    if (this.status === 'stopped') return;
    // Not Soloist's session: the song would land in the other device's queue and play there.
    if (!this.mine) return;
    const nextEntry = this.q.repeat === 'one' ? undefined : queueUpcoming(this.q, 1)[0];
    const id = nextEntry ? idOf(nextEntry.item) : null;
    if (!nextEntry || !id) return;
    if (this.queuedNext?.id === id) return;
    if (this.queuedNext) return; // already queued another song: corrected when track_changed comes
    const uri = uriOf(nextEntry.item);
    if (!uri) return;
    // Not yet near the end of this song: queued later (see QUEUE_AHEAD_MS), so a skip until then leaves nothing behind.
    const cur = currentItem(this.q);
    const ahead = this.deps.queueAheadMs ?? QUEUE_AHEAD_MS;
    if (cur && Number.isFinite(ahead) && cur.track.durationMs > 0) {
      const left = cur.track.durationMs - this.livePosition();
      if (left > ahead) {
        if (this.aheadTimer) clearTimeout(this.aheadTimer);
        this.aheadTimer = setTimeout(() => { this.aheadTimer = null; this.chain = this.chain.then(() => this.syncNext()).catch(() => undefined); }, Math.max(1000, left - ahead));
        (this.aheadTimer as { unref?: () => void }).unref?.();
        return;
      }
    }
    // Soloist's queue still holds songs rune queued for a list it left: a song added now would play only after them.
    // Nothing is added; at the end of this song Soloist goes on with the oldest of them, and rune starts its own next
    // song then (`onTrack`). Each change uses one of them up, so the queue drains and gapless changes come back.
    const left = this.soloistUpcoming.filter((e) => e.source === 'queue');
    if (left.length) {
      if (left[0]!.id === id) { this.queuedNext = { index: nextEntry.queueIndex, id }; return; }
      if (!this.staleLogged) this.deps.log?.({ songs: left.length }, 'soloist: its queue still holds songs rune queued earlier; rune starts each next song itself until they are used up');
      this.staleLogged = true;
      return;
    }
    try {
      await this.deps.link.send({ command: 'add_to_queue', uri });
      this.queuedNext = { index: nextEntry.queueIndex, id };
    } catch (err) {
      this.deps.log?.({ err: String(err) }, 'soloist: add_to_queue failed');
    }
  }

  private async seekTo(ms: number): Promise<void> {
    this.refusedSeek = false;
    // Not Soloist's session: the place is kept for when rune's song starts here again.
    if (!this.mine) { this.setPos(ms); this.bump(); return; }
    try {
      await this.deps.link.send({ command: 'seek', position_ms: ms });
    } catch (err) {
      if (!/seek_to_restricted/.test(String(err))) throw err;
      // Soloist refuses a seek while the song is loading, in an ad, or where Spotify does not allow one. Loading: tried
      // again once the song sounds. Still refused: the song plays on where it was, the queue is untouched, no error.
      if (!(await this.seekStarted(ms))) {
        this.deps.log?.({ ms }, 'soloist: Spotify does not allow a seek in this song right now (an ad or a restricted context); it plays on');
        this.refusedSeek = true;
        return;
      }
    }
    this.refusedSeek = false;
    this.setPos(ms);
    this.updatedAt = this.now();
    this.newProgram();
    this.emit();
    await this.syncNext();
  }

  private async stopAll(): Promise<void> {
    if (this.aheadTimer) { clearTimeout(this.aheadTimer); this.aheadTimer = null; }
    this.expected = null;
    this.queuedNext = null;
    this.dropPending();
    if (this.mine && this.deps.link.view.connected && this.deps.link.view.status !== 'idle') await this.deps.link.send({ command: 'pause' }).catch(() => undefined);
    this.status = 'stopped';
    this.setPos(0);
    this.bump();
  }

  // ----- events from Soloist -----

  private onEvent(ev: SoloistEvent): void {
    // Who plays comes first: everything else in an event is only this zone's while Soloist is the active device.
    if (ev.type === 'device_changed') { this.setMine(!!ev.is_active); return; }
    if (ev.type === 'auth_state') { void this.onActiveWord(typeof ev.is_active === 'boolean' ? ev.is_active : null); return; }
    if (ev.type === 'playback_state' && typeof ev.is_active === 'boolean') {
      // "Not the active device" is checked before it is believed, and such a snapshot describes another device's playback.
      if (ev.is_active) this.setMine(true);
      else {
        void this.onActiveWord(false);
        if (ev.status !== 'idle') return;
      }
    }
    if (!this.mine) {
      // Nothing plays anywhere any more (Soloist may give the device up before it says "idle" at the end of a queue).
      const idle = (ev.type === 'playback_changed' || ev.type === 'playback_state') && ev.status === 'idle';
      if (idle && this.status !== 'stopped' && currentItem(this.q)) { this.status = 'stopped'; this.bump(); }
      return;
    }
    switch (ev.type) {
      case 'track_changed': {
        this.describe(ev.item);
        this.staleAnchor = this.deps.link.view.position;
        const id = idOfUri(ev.item?.uri);
        // The song came off the top of Soloist's own queue (the queue_changed saying so comes after this event).
        const head = this.soloistUpcoming[0];
        const fromQueue = !!id && head?.id === id && head.source === 'queue';
        if (id && head?.id === id) this.soloistUpcoming = this.soloistUpcoming.slice(1);
        // rune's own song is on: the leftover window of a session takeover is over
        if (id && id === this.expected) {
          this.startingAt = Number.NEGATIVE_INFINITY;
          // (a leftover song held for Soloist's word before rune's own landed is superseded by it)
          if (this.pending && this.pending.id !== id && !this.pending.left) this.dropPending();
        }
        this.onTrack(id, { fromQueue });
        return;
      }
      case 'playback_changed': {
        if (ev.status === 'idle') {
          if (this.status !== 'stopped' && currentItem(this.q)) { this.status = 'stopped'; this.bump(); }
          return;
        }
        const cur = currentItem(this.q);
        if (ev.status === 'paused') {
          // A pause while rune shows nothing playing is no sign of life (rune's own stop pauses Soloist).
          if (!cur || this.status === 'stopped') return;
          this.setStatus('paused');
          return;
        }
        // Soloist sounds: rune shows what it plays, even when it thought nothing was playing (a Spotify app pressed
        // Play on this device, or started a song of its own). While rune plays, track_changed says which song it is.
        if (!cur || this.status === 'stopped') this.onTrack(idOfUri(this.deps.link.view.item?.uri));
        // A song rune did not ask for is held until Soloist says who plays it: the status comes with that decision.
        if (this.pending || !currentItem(this.q)) return;
        this.setStatus(ev.status === 'buffering' ? 'loading' : 'playing');
        return;
      }
      case 'playback_state': {
        const live = ev.status === 'playing' || ev.status === 'buffering';
        if (ev.item) {
          this.describe(ev.item);
          this.onTrack(idOfUri(ev.item.uri), { snapshot: true, live });
        }
        if (!currentItem(this.q)) return;
        // A level set while another device played is Soloist's to take, not the other way round (`volumeDue`).
        if (typeof ev.volume === 'number' && !this.volumeDue) this.volume = ev.volume;
        // A snapshot of a song that is not rune's current one (held until Soloist says who plays it, or about to be
        // replaced by rune's own next song) says nothing about rune's song: its place and status are not taken. Taken,
        // the old song would show as started again from 0:00, and a tab following this zone took the real change that
        // comes next for someone else's song and stopped following.
        const itemId = ev.item ? idOfUri(ev.item.uri) : null;
        if (this.pending || (itemId && itemId !== this.expected)) return;
        if (ev.position) this.setPos(ev.position.position_ms, ev.position.timestamp_ms);
        if (ev.status === 'idle') this.status = 'stopped';
        else if (this.status !== 'stopped' || live) this.status = ev.status === 'paused' ? 'paused' : ev.status === 'buffering' ? 'loading' : 'playing';
        this.bump();
        return;
      }
      case 'queue_changed':
        // Soloist's own queue: a song it lists (its context, autoplay, add_to_queue) is its own next, never a takeover.
        if (this.soloistSources.size > 2000) this.soloistSources.clear();
        for (const e of [...(ev.previous ?? []), ...(ev.upcoming ?? [])]) {
          const id = idOfUri(e.item?.uri);
          if (id) this.soloistSources.set(id, e.source);
        }
        this.soloistUpcoming = (ev.upcoming ?? []).flatMap((e) => { const id = idOfUri(e.item?.uri); return id ? [{ id, source: e.source }] : []; });
        return;
      case 'position_sync':
        // While a song is held (`confirm`), the anchor already describes that song, not the current item.
        if (!currentItem(this.q) || this.status === 'stopped' || this.pending) return;
        this.setPos(ev.position.position_ms + (ev.position.speed > 0 ? Math.max(0, this.now() - ev.position.timestamp_ms) : 0));
        this.updatedAt = this.now();
        this.emit();
        return;
      case 'volume_changed':
        if (!this.volumeDue && ev.volume !== this.volume) { this.volume = ev.volume; this.bump(); }
        return;
      case 'options_changed':
        // rune orders the queue: anyone switching Soloist's shuffle/repeat back on gets it switched off again.
        if (this.modesSet && (ev.options?.shuffle || (ev.options?.repeat && ev.options.repeat !== 'off'))) {
          this.modesChecked = false;
          void this.ensureModes();
        }
        return;
      default:
        return;
    }
  }

  /** Is Soloist sounding right now (by its last word)? */
  private soloistLive(): boolean {
    const s = this.deps.link.view.status;
    return s === 'playing' || s === 'buffering';
  }

  /** rune thought nothing was playing, but Soloist sounds the current song: show it playing. */
  private revive(live: boolean): void {
    if (this.status !== 'stopped' || !live) return;
    this.status = 'playing';
    this.setPos(this.deps.link.positionMs(this.now()) ?? 0);
    this.bump();
  }

  /** Was the song as good as over (by rune's clock) when Soloist moved on? Then what follows is Soloist's own next. */
  private nearEnd(item: QueueItem): boolean {
    const dur = item.track.durationMs;
    if (dur <= 0 || this.status === 'stopped') return false;
    // Soloist's last anchor still describes this song until its next position_sync; rune's own clock is the fallback.
    const pos = Math.max(this.deps.link.positionMs(this.now()) ?? 0, this.livePosition());
    return pos >= dur - END_SLACK_MS;
  }

  /**
   * Soloist now plays `id`: our song, the one we queued next, another of ours, or a song rune never queued. `snapshot`:
   * from a playback_state (sent on connect and for get_state), which may describe a moment before rune's own play
   * landed, so it only ever changes the cursor while rune shows nothing playing.
   */
  private onTrack(id: string | null, opts: { snapshot?: boolean; live?: boolean; fromQueue?: boolean } = {}): void {
    if (!id) return;
    const live = opts.live ?? this.soloistLive();
    // Soloist went on with a song left in its own queue from a list rune has since left (see `soloistUpcoming`): not
    // rune's next song, even when it is a song of rune's list (or the very song that just ended). rune's own next song
    // plays. Right after rune's own play the song is that play's (a play does not use the queue up).
    if (opts.fromQueue && this.queuedNext?.id !== id && currentItem(this.q) && this.status !== 'stopped' && this.now() - this.ownPlayAt >= OWN_PLAY_GRACE_MS) {
      this.confirm(id, live, true, true);
      return;
    }
    // The song is held until Soloist says who plays it (`confirm`): a snapshot of it decides nothing meanwhile.
    if (this.pending?.id === id) return;
    // The same song listed twice: the queued copy coming off Soloist's queue is a change of song all the same.
    if (id === this.expected && !(opts.fromQueue && this.queuedNext?.id === id)) { this.revive(live); return; }
    const cur = currentItem(this.q);
    if (this.queuedNext && id === this.queuedNext.id) {
      // The natural end of the current song: Soloist moved on to what rune queued (gapless, same HLS program). The
      // queue may have been edited since it was queued: the cursor goes to that song wherever it is now, and a song
      // edited out of the queue is handled below like any other song rune did not ask for.
      const r = queueNext(this.q, { auto: true });
      const queuedAt = this.queuedNext.index;
      const same = (index: number) => { const item = this.q.items[index]; return !!item && idOf(item) === id; };
      const at = !r.ended && same(r.state.index) ? r.state.index : same(queuedAt) ? queuedAt : this.q.items.findIndex((i) => idOf(i) === id);
      this.queuedNext = null;
      if (at >= 0) {
        this.q = at === r.state.index ? r.state : { ...this.q, index: at };
        this.expected = id;
        this.setPos(0);
        this.updatedAt = this.now();
        if (this.status === 'stopped' && live) this.status = 'playing';
        void this.chain.then(() => this.syncNext());
        return;
      }
    }
    const at = this.q.items.findIndex((i) => idOf(i) === id);
    if (at >= 0 && at !== this.q.index) {
      this.q = { ...this.q, index: at };
      this.expected = id;
      this.queuedNext = null;
      this.setPos(0);
      if (this.status === 'stopped' && live) this.status = 'playing';
      this.bump();
      void this.chain.then(() => this.syncNext());
      return;
    }
    if (at === this.q.index && cur) { this.expected = id; this.revive(live); return; }
    // A song rune never asked for: what happens with it depends on which device plays it. A snapshot said so itself;
    // otherwise Soloist is asked first (another device taking over shows up as a song change here too).
    const ended = !!cur && this.nearEnd(cur);
    if (opts.snapshot) this.unasked(id, { snapshot: true, live, ended });
    else this.confirm(id, live, ended);
  }

  /**
   * Hold a song rune did not ask for until Soloist says whether it is the active device (its answer to get_auth_state
   * comes after every event of the same change, device_changed included). `ended`: rune's song was as good as over
   * when the change came, noted now because the next position_sync already describes the new song.
   */
  private confirm(id: string, live: boolean, ended: boolean, left = false): void {
    this.dropPending();
    const timer = setTimeout(() => this.settlePending(), CONFIRM_MS);
    (timer as { unref?: () => void }).unref?.();
    this.pending = { id, live, ended, left, timer };
    this.deps.link.send({ command: 'get_auth_state' }).catch(() => this.settlePending());
  }

  private dropPending(): void {
    if (this.pending) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  /** Soloist answered (or did not, in time): the held song is acted on if Soloist is the device playing it. */
  private settlePending(): void {
    const p = this.pending;
    if (!p) return;
    this.dropPending();
    if (!this.mine) return;
    // Soloist's status may have moved on while the song was held (its "playing" follows the track change).
    this.unasked(p.id, { live: p.live || this.soloistLive(), ended: p.ended, left: p.left });
  }

  /** Soon after rune's own play, a different id with the same title as the song rune asked for. */
  private isRelinkOfExpected(id: string): boolean {
    const cur = currentItem(this.q);
    if (!cur || !this.expected || id === this.expected || idOf(cur) !== this.expected) return false;
    if (this.now() - this.ownPlayAt > RELINK_WINDOW_MS) return false;
    const item = this.deps.link.view.item;
    const name = idOfUri(item?.uri) === id ? item?.decorations?.identity?.name : undefined;
    return !!name && sameTitle(name, cur.track.title);
  }

  /** Soloist itself plays a song rune never queued here: go on with rune's queue, or follow it. */
  private unasked(id: string, opts: { snapshot?: boolean; live: boolean; ended: boolean; left?: boolean }): void {
    const live = opts.live;
    const cur = currentItem(this.q);
    // `left`: a song left in Soloist's queue, which may be the current song once more (it sounds again from 0:00).
    if (id === this.expected && !opts.left) { this.revive(live); return; }
    // Spotify relinking: rune asked for a song and, just after, Soloist plays the same song under another id (a
    // regional or re-released copy). It is rune's song, not a takeover; adopting it parked rune's queue and stopped.
    if (this.isRelinkOfExpected(id)) {
      this.deps.log?.({ asked: this.expected, playing: id }, 'soloist: Spotify plays rune\'s song under another id (relinked)');
      this.expected = id;
      this.revive(live);
      this.bump();
      return;
    }
    // rune is starting its own song: what sounds before it lands is the old session's leftover (see STARTING_GRACE_MS)
    if (!opts.ended && this.now() - this.startingAt < STARTING_GRACE_MS) {
      this.deps.log?.({ id, asked: this.expected }, 'soloist: a leftover song while rune starts its own; not a takeover');
      return;
    }
    // Soloist's own next (autoplay after rune's song, its context, a song queued in a Spotify app) is one it listed in
    // its queue, or one that began as rune's song ran out; anything else is a takeover.
    const natural = !!opts.left || this.soloistSources.has(id) || opts.ended;
    const r = queueNext(this.q, { auto: true });
    if (natural && !r.ended && cur && this.status !== 'stopped') {
      if (opts.snapshot) return;
      // Soloist went on by itself although rune's queue has a next song (the add_to_queue was lost or came too late,
      // or a song left in its queue came first): rune's song plays, not Soloist's.
      this.deps.log?.({ id, ...(opts.left ? { leftInQueue: true } : {}) }, 'soloist: went on by itself while rune had a next song; playing it');
      this.q = r.state;
      this.chain = this.chain.then(() => this.startCurrent({ positionMs: 0, paused: false })).catch((err) => this.deps.log?.({ err: String(err) }, 'soloist: could not continue the queue'));
      return;
    }
    // rune's list is over and Soloist plays its current song once more from its queue: that is simply what sounds.
    if (id === this.expected) { this.setPos(0); this.revive(live); this.bump(); return; }
    // A snapshot may be older than rune's own play: it only ever adopts a song while rune shows nothing playing.
    if (opts.snapshot && !(live && (this.status === 'stopped' || !cur))) return;
    // Nothing sounds and nothing is about to: nothing to follow (a playing/buffering playback_changed comes back here).
    if (!live && this.deps.link.view.status === 'idle') return;
    this.adopt(id, natural ? 'autoplay' : 'takeover', live);
  }

  // ----- which device plays -----

  /**
   * Soloist's word on whether it is the active device (auth_state, a snapshot), then the held song. "Not active" is not
   * believed when it may predate rune's own play, nor while Soloist's own sound stream is running: silencing a zone
   * that audibly plays would be the worse mistake. (device_changed, the event for the change itself, needs no check.)
   */
  private async onActiveWord(active: boolean | null): Promise<void> {
    if (active === false && this.mine) {
      if (this.now() - this.ownPlayAt < OWN_PLAY_GRACE_MS) active = null;
      else if (this.status === 'playing' && this.deps.sounding) {
        const sounding = await this.deps.sounding().catch(() => null);
        if (sounding === true) {
          if (!this.doubted) this.deps.log?.({}, 'soloist: says it is not the active device while its own stream runs; not believed');
          this.doubted = true;
          active = null;
        }
      }
    }
    if (active !== null) this.setMine(active);
    this.settlePending();
  }

  /** Soloist stopped being, or became, the device that plays. */
  private setMine(mine: boolean): void {
    if (mine === this.mine) return;
    if (!mine) {
      // Another device took the session over: Soloist is silent. rune's song waits where it was (Play starts it here
      // again), and what the other device plays from now on is not followed.
      const was = this.status;
      if (was === 'playing' || was === 'loading') {
        this.setPos(this.livePosition());
        this.status = 'paused';
      }
      this.mine = false;
      this.queuedNext = null;
      this.dropPending();
      if (was !== 'stopped' && currentItem(this.q)) this.deps.log?.({}, 'soloist: another Spotify device plays now; rune\'s queue here waits');
      this.bump();
      return;
    }
    // Soloist became the active device without rune asking (picked in a Spotify app): what it plays is followed again.
    this.mine = true;
    if (this.soloistLive()) this.onTrack(idOfUri(this.deps.link.view.item?.uri));
    this.bump();
  }

  /**
   * A while after rune's own play, Soloist is asked whether it really became the active device. If it says no (and its
   * own sound stream is not running either, see `onActiveWord`), the song went into another device's session and this
   * zone must not act as if it played.
   */
  private checkOwnPlay(): void {
    if (this.ownPlayCheck) clearTimeout(this.ownPlayCheck);
    const timer = setTimeout(() => {
      if (this.ownPlayCheck === timer) this.ownPlayCheck = null;
      if (!this.mine || this.status !== 'playing' || !this.deps.link.view.connected) return;
      this.deps.link.send({ command: 'get_auth_state' }).catch(() => undefined);
    }, OWN_PLAY_CHECK_MS);
    (timer as { unref?: () => void }).unref?.();
    this.ownPlayCheck = timer;
  }

  /**
   * Follow a song Soloist plays that rune never queued: it becomes the current item (a placeholder until `describe`
   * names it from Soloist's metadata, or rune's own record when it has one), right after rune's songs so far. A second
   * adopted song replaces the first (the queue does not grow with every autoplay song), and rune's songs still queued
   * stay after it (Next plays them; they are also queued into Soloist as usual). The HLS program is kept: the phone
   * hears the change as the gapless transition it is.
   */
  private adopt(id: string, reason: AdoptedSong['reason'], live: boolean): void {
    const queueId = `soloist:${++this.adoptSeq}:${id}`;
    const known = this.deps.loadItems([`sp:${id}`]).find((i) => idOf(i) === id);
    const item: QueueItem = known ? { ...known, queueId } : placeholder(id, queueId);
    const cur = currentItem(this.q);
    if (cur && this.adoptedSong && cur.queueId === this.adoptedSong.queueId) {
      this.q = { ...this.q, items: this.q.items.map((it, i) => (i === this.q.index ? item : it)) };
    } else if (!cur) {
      this.q = queuePlay(this.q, [item], 0);
    } else {
      this.q = queueJump(queueEnqueue(this.q, [item], { next: true }), this.q.index + 1);
    }
    this.adoptedSong = { queueId, id, reason };
    this.expected = id;
    this.queuedNext = null;
    const view = this.deps.link.view;
    this.setPos((idOfUri(view.item?.uri) === id ? this.deps.link.positionMs(this.now()) : null) ?? 0);
    this.status = live ? 'playing' : view.status === 'paused' ? 'paused' : view.status === 'buffering' ? 'loading' : 'stopped';
    this.deps.log?.({ id, reason }, 'soloist: following a song rune did not queue');
    this.bump();
    if (idOfUri(view.item?.uri) === id) this.describe(view.item);
    void this.chain.then(() => this.syncNext());
  }

  /**
   * A song rune never stored (a placeholder with no title) gets its title, artists, album, cover and length from what
   * Soloist says about it: metadata from Soloist's own events, not one Web API request.
   */
  private describe(entity: SoloistEntity | null | undefined): void {
    const id = idOfUri(entity?.uri);
    const d = entity?.decorations;
    if (!id || !d?.identity?.name) return;
    let changed = false;
    const items = this.q.items.map((item) => {
      if (idOf(item) !== id || item.track.title) return item;
      changed = true;
      const artists = (d.creators ?? [])
        .map((c) => c.entity)
        .filter((e): e is SoloistEntity => !!e?.uri && !!e.decorations?.identity?.name)
        .map((e) => ({ id: `sp:${idOfUri(e.uri) ?? e.uri.split(':').pop() ?? ''}`, name: e.decorations!.identity!.name! }));
      const album = d.parent?.entity;
      const albumId = album?.uri ? `sp:${album.uri.split(':').pop() ?? ''}` : item.album.id;
      const covers = [...(d.visual_identity?.cover ?? [])];
      const cover = covers.find((c) => c.size === 'large')?.url ?? covers[0]?.url;
      const durationMs = d.playback?.duration_ms ?? item.track.durationMs;
      return {
        ...item,
        track: { ...item.track, title: d.identity!.name!, artists: artists.length ? artists : item.track.artists, albumId, durationMs },
        album: { id: albumId, title: album?.decorations?.identity?.name ?? item.album.title, ...(cover ? { coverUrl: cover } : {}) },
      };
    });
    if (!changed) return;
    this.q = { ...this.q, items };
    this.bump();
  }

  // ----- state plumbing -----

  private livePosition(): number {
    const p = this.deps.link.positionMs(this.now());
    if (p !== null && this.deps.link.view.position !== this.staleAnchor && this.mine && this.status !== 'stopped' && this.expected && idOfUri(this.deps.link.view.item?.uri) === this.expected) return p;
    return this.status === 'playing' ? this.positionMs + Math.max(0, this.now() - this.anchorAt) : this.positionMs;
  }

  private setPos(ms: number, at = this.now()): void {
    this.positionMs = ms;
    this.anchorAt = at;
  }

  private setStatus(status: PlayerState['status']): void {
    if (status === this.status) return;
    this.setPos(this.livePosition());
    this.status = status;
    this.bump();
  }

  private newProgram(): void {
    this.rev++;
    if (this.deps.output() === 'phone') this.deps.newProgram?.();
  }

  private bump(): void {
    this.updatedAt = this.now();
    this.emit();
  }

  private emit(): void {
    const s = this.state();
    for (const f of this.subs) f(s);
  }
}
