// Rabbit hole radio client. The server owns the session and the queue; this only asks and shows.
import type { RabbitState, RabbitStartRequest } from '@liner/shared';
import { http, isMock } from './api';

const idle = (zone: string): RabbitState => ({ active: false, zone, hops: [], currentHop: null });
const z = (zone: string) => encodeURIComponent(zone);

export const rabbitApi = {
  start(req: RabbitStartRequest): Promise<RabbitState> {
    if (isMock) return Promise.reject(new Error('Rabbit hole needs the real rune server (it is not part of the demo data).'));
    return http('/rabbit/start', { method: 'POST', body: JSON.stringify(req) });
  },
  async state(zone: string): Promise<RabbitState> {
    if (isMock) return idle(zone);
    return http(`/rabbit/${z(zone)}`);
  },
  thumb(zone: string, dir: 'up' | 'down'): Promise<RabbitState> {
    return http(`/rabbit/${z(zone)}/thumb`, { method: 'POST', body: JSON.stringify({ dir }) });
  },
  stop(zone: string): Promise<RabbitState> {
    return http(`/rabbit/${z(zone)}/stop`, { method: 'POST' });
  },
};
