import type { RabbitState } from '@liner/shared';
import { create } from 'zustand';
import { ApiError } from '../api';
import { rabbitApi } from '../rabbitApi';
import { usePlayer } from './player';
import { useUi } from './ui';

interface RabbitStore {
  /** The trail per zone, exactly as the server last told us. */
  byZone: Record<string, RabbitState>;
  busy: boolean;
  /** Read the zone's session (the server is the only owner). */
  refresh(zone?: string): Promise<void>;
  start(from: 'track' | 'artist', id: string): Promise<void>;
  thumb(dir: 'up' | 'down'): Promise<void>;
  stop(): Promise<void>;
}

const say = (e: unknown, fallback: string) => {
  const msg = e instanceof ApiError ? e.serverMessage : e instanceof Error ? e.message : undefined;
  useUi.getState().toast(msg || fallback);
};

export const useRabbit = create<RabbitStore>((set, get) => {
  const put = (s: RabbitState) => set((st) => ({ byZone: { ...st.byZone, [s.zone]: s } }));
  return {
    byZone: {},
    busy: false,
    async refresh(zone = usePlayer.getState().zone) {
      try { put(await rabbitApi.state(zone)); } catch { /* the server is away: keep showing what we had */ }
    },
    async start(from, id) {
      const zone = usePlayer.getState().zone;
      set({ busy: true });
      try {
        put(await rabbitApi.start({ zone, from, id }));
        useUi.getState().toast('Rabbit hole started: thumbs up to stay near an artist, thumbs down to steer away');
      } catch (e) {
        say(e, 'Could not start the rabbit hole');
      } finally {
        set({ busy: false });
      }
    },
    async thumb(dir) {
      if (get().busy) return;
      const zone = usePlayer.getState().zone;
      set({ busy: true });
      try {
        put(await rabbitApi.thumb(zone, dir));
      } catch (e) {
        say(e, 'Could not send that thumb');
        void get().refresh(zone);
      } finally {
        set({ busy: false });
      }
    },
    async stop() {
      const zone = usePlayer.getState().zone;
      try { put(await rabbitApi.stop(zone)); } catch (e) { say(e, 'Could not stop the rabbit hole'); }
    },
  };
});

/** The trail of the zone this page controls (null when none is running). */
export function useRabbitTrail(): RabbitState | null {
  const zone = usePlayer((s) => s.zone);
  const s = useRabbit((r) => r.byZone[zone]);
  return s?.active ? s : null;
}
