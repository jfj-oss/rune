import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RabbitState } from '@liner/shared';

const api = vi.hoisted(() => ({ start: vi.fn(), state: vi.fn(), thumb: vi.fn(), stop: vi.fn() }));
vi.mock('../rabbitApi', () => ({ rabbitApi: api }));

import { useRabbit } from './rabbit';
import { usePlayer } from './player';

const trail = (over: Partial<RabbitState> = {}): RabbitState => ({
  active: true,
  zone: 'pc',
  hops: [{ artistId: 'ar:1', name: 'Radiohead', reason: 'started from “Creep”', via: 'seed', newToYou: false, trackIds: ['l:1'], status: 'ok' }],
  currentHop: 0,
  ...over,
});

describe('rabbit store', () => {
  beforeEach(() => {
    Object.values(api).forEach((f) => f.mockReset());
    useRabbit.setState({ byZone: {}, busy: false });
    usePlayer.setState({ zone: 'pc' });
  });

  it('keeps exactly what the server says, per zone', async () => {
    api.start.mockResolvedValue(trail());
    await useRabbit.getState().start('artist', 'ar:1');
    expect(api.start).toHaveBeenCalledWith({ zone: 'pc', from: 'artist', id: 'ar:1' });
    expect(useRabbit.getState().byZone.pc?.hops[0]?.name).toBe('Radiohead');

    api.thumb.mockResolvedValue(trail({ hops: [{ ...trail().hops[0]!, status: 'liked' }] }));
    await useRabbit.getState().thumb('up');
    expect(api.thumb).toHaveBeenCalledWith('pc', 'up');
    expect(useRabbit.getState().byZone.pc?.hops[0]?.status).toBe('liked');
    expect(useRabbit.getState().busy).toBe(false);
  });

  it('a failed thumb re-reads the server instead of guessing', async () => {
    api.thumb.mockRejectedValue(new Error('No rabbit hole is running on this zone'));
    api.state.mockResolvedValue({ active: false, zone: 'pc', hops: [], currentHop: null });
    useRabbit.setState({ byZone: { pc: trail() } });
    await useRabbit.getState().thumb('down');
    await vi.waitFor(() => expect(api.state).toHaveBeenCalledWith('pc'));
    expect(useRabbit.getState().byZone.pc?.active).toBe(false);
  });

  it('stop stores the idle state', async () => {
    api.stop.mockResolvedValue({ active: false, zone: 'pc', hops: [], currentHop: null });
    useRabbit.setState({ byZone: { pc: trail() } });
    await useRabbit.getState().stop();
    expect(useRabbit.getState().byZone.pc?.active).toBe(false);
  });
});
