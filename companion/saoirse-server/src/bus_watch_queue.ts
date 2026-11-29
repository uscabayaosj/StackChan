import { QueueClient } from '@vercel/queue';
import { BUS_WATCH_TOPIC, type ScheduleBusWatch } from './bus_watch.js';

export const busWatchQueue = new QueueClient();

export const scheduleBusWatch: ScheduleBusWatch = async (tick, delaySeconds, expiresAt) => {
  await busWatchQueue.send(BUS_WATCH_TOPIC, tick, {
    delaySeconds,
    retentionSeconds: Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000) + 60),
    idempotencyKey: `${tick.id}:${tick.check}`,
  });
};
