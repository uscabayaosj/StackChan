import { getCache, waitUntil } from '@vercel/functions';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { loadConfig } from '../src/config.js';
import { CloudCompanion } from '../src/cloud_companion.js';
import { prefix, send } from '../src/companion.js';
import { schedulePersonalReminder } from '../src/personal_queue.js';

const onVercel = !!process.env.VERCEL;
const relay = CloudCompanion.fromEnvironment(loadConfig(), onVercel ? getCache() : undefined,
  onVercel ? waitUntil : undefined, onVercel ? { personalReminder: schedulePersonalReminder } : undefined);

export default function handler(req: IncomingMessage, res: ServerResponse) {
  if (!relay) return send(res, 404, { error: 'The companion relay is disabled.' });
  const url = new URL(req.url ?? '/', 'http://localhost');
  const route = url.pathname.startsWith(prefix + '/')
    ? url.pathname.slice(prefix.length)
    : '/' + (url.searchParams.get('route') ?? '');
  return relay.handle(req, res, route);
}
