import { QueueClient } from '@vercel/queue';

export const companionQueue = new QueueClient();

export async function scheduleCompanionCheck(topic: string, message: object, key: string, delaySeconds: number, expiresAt: number) {
  await companionQueue.send(topic, message, {
    delaySeconds,
    retentionSeconds: Math.max(60, Math.ceil((expiresAt - Date.now()) / 1000) + 60),
    idempotencyKey: key,
  });
}
