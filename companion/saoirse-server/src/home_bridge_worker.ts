import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { HomeControls, type HomeState } from './home_control.js';
import { routeTapoBulbs } from './tapo_bulbs.js';

type Job = { id: string; expiresAt: number; command: Record<string, unknown> };
type Result = { id: string; ok: false } | { id: string; ok: true; states: HomeState[] };
type Wait = (ms: number, signal: AbortSignal) => Promise<void>;
const waitFor: Wait = (ms, signal) => delay(ms, undefined, { signal });
const idleMs = 5_000;
const retryMs = 750;
const dispatchWindowMs = 2_000;
const ackReserveMs = 500;

function readJob(input: unknown): Job {
  if (typeof input === 'object' && input !== null && 'id' in input &&
      typeof input.id === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.id) &&
      'expiresAt' in input && typeof input.expiresAt === 'number' && Number.isSafeInteger(input.expiresAt) &&
      'command' in input && typeof input.command === 'object' && input.command !== null && !Array.isArray(input.command)) {
    return { id: input.id.toLowerCase(), expiresAt: input.expiresAt, command: input.command as Record<string, unknown> };
  }
  throw new Error('Invalid bridge job.');
}

function relayOrigin(address?: string): string {
  if (address && /^https:\/\/[^/?#@\\\s]+\/?$/i.test(address)) {
    const url = URL.parse(address);
    if (url?.protocol === 'https:' && url.hostname && url.pathname === '/') return url.origin;
  }
  throw new Error('Configure SAOIRSE_HOME_RELAY_URL as a trusted HTTPS origin.');
}

export async function runHomeBridgeWorker(env: NodeJS.ProcessEnv, signal: AbortSignal,
  fetchImpl: typeof fetch = fetch, wait: Wait = waitFor): Promise<void> {
  const origin = relayOrigin(env.SAOIRSE_HOME_RELAY_URL);
  const token = env.SAOIRSE_HOME_BRIDGE_TOKEN;
  if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token) || token === env.SAOIRSE_HOME_ASSISTANT_TOKEN?.trim()) {
    throw new Error('Configure a separate SAOIRSE_HOME_BRIDGE_TOKEN with 32 to 128 base64url characters.');
  }
  const tapo = env.SAOIRSE_TAPO_DIRECTORY;
  const home = HomeControls.fromWorkerEnvironment(env, fetchImpl, tapo ? routeTapoBulbs(tapo) : undefined);
  if (!home) throw new Error('Configure a local Home Assistant origin, token and approved devices.');
  const headers = { authorization: `Bearer ${token}` };
  const base = `${origin}/api/companion/home-bridge`;
  const completed = new Map<string, { expiresAt: number; result: Result }>();
  let pollingFailed = false;
  try {
    while (!signal.aborted) {
      const now = Date.now();
      for (const [id, previous] of completed) if (previous.expiresAt <= now) completed.delete(id);
      let job: Job | undefined;
      try {
        const response = await fetchImpl(`${base}/poll`, { headers, redirect: 'error', cache: 'no-store',
          signal: AbortSignal.any([signal, AbortSignal.timeout(6_000)]) });
        if (response.status === 200) job = readJob(await response.json());
        else if (response.status !== 204) {
          await response.body?.cancel();
          throw new Error('Poll unavailable.');
        }
        pollingFailed = false;
      } catch {
        if (signal.aborted) break;
        if (!pollingFailed) console.warn('Home bridge cannot poll the relay. Retrying.');
        pollingFailed = true;
        await wait(idleMs, signal);
        continue;
      }
      if (!job) { await wait(idleMs, signal); continue; }
      const remaining = job.expiresAt - Date.now();
      if (signal.aborted || remaining <= 0) continue;
      let result = completed.get(job.id)?.result;
      if (!result) {
        result = { id: job.id, ok: false };
        if (remaining >= dispatchWindowMs) {
          const budget = AbortSignal.timeout(Math.min(remaining - ackReserveMs, 8_000));
          try {
            const states = await home.execute(job.command, AbortSignal.any([signal, budget]));
            result = { id: job.id, ok: true, states };
          } catch { /* A failure can follow an applied action. Only retry the acknowledgement. */ }
        }
        completed.set(job.id, { expiresAt: job.expiresAt, result });
      }
      const body = JSON.stringify(result);
      while (!signal.aborted && Date.now() < job.expiresAt) {
        const budget = Math.max(1, Math.min(job.expiresAt - Date.now(), 5_000));
        try {
          const response = await fetchImpl(`${base}/result`, { method: 'POST', redirect: 'error',
            headers: { ...headers, 'content-type': 'application/json' }, body,
            signal: AbortSignal.any([signal, AbortSignal.timeout(budget)]) });
          await response.body?.cancel();
          if (response.ok || (response.status < 500 && response.status !== 408 && response.status !== 429)) break;
        } catch { /* An acknowledgement may have been received even when its response was lost. */ }
        const remaining = job.expiresAt - Date.now();
        if (remaining <= 0 || signal.aborted) break;
        await wait(Math.min(remaining, retryMs), signal);
      }
    }
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stop = new AbortController();
  process.once('SIGINT', () => stop.abort());
  process.once('SIGTERM', () => stop.abort());
  runHomeBridgeWorker(process.env, stop.signal).catch(() => {
    console.error('Home bridge could not start. Check the relay, bridge token, and local Home Assistant settings.');
    process.exitCode = 1;
  });
}
