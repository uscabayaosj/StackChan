import { BUS_WATCH_TOPIC, type ScheduleBusWatch } from './bus_watch.js';
import { scheduleCompanionCheck } from './companion_queue.js';

export const scheduleBusWatch: ScheduleBusWatch = (tick, delaySeconds, expiresAt) =>
  scheduleCompanionCheck(BUS_WATCH_TOPIC, tick, `${tick.id}:${tick.check}`, delaySeconds, expiresAt);
