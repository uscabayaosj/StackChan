import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { bearerMatches } from './auth.js';
import { RequestError } from './companion.js';
import { HomeControls, type HomeCommand, type HomeState } from './home_control.js';

type Sql = NeonQueryFunction<false, false>;
interface BridgeCache {
  get(key: string): Promise<unknown>;
  set(key: string, value: number, options: { ttl: number }): Promise<unknown>;
}
type BridgeJob = { id: string; expiresAt: number; command: HomeCommand };
type WorkerReadback = { ok: true; states: HomeState[] } | { ok: false };
const admissionWaitMs = 20_000;
const confirmationReadMs = 7_000;

class UnconfirmedBridgeJob extends RequestError {
  constructor() {
    super(504, 'The home bridge did not confirm the request. Check that the Mac and Home Assistant are online.');
  }
}
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const idleKey = 'saoirse:home-bridge:idle';
const wakeKey = 'saoirse:home-bridge:wake';
const handoffKey = 'saoirse:home-bridge:handoff';
const HANDOFF_WINDOW_MS = 1_600;

export class HomeBridge {
  readonly controls: HomeControls;

  private constructor(private readonly sql: Sql, private readonly token: string, private readonly cache: BridgeCache | undefined,
    controls: HomeControls) {
    this.controls = controls;
  }

  static fromEnvironment(sql: Sql, env: NodeJS.ProcessEnv = process.env, cache?: BridgeCache): HomeBridge | undefined {
    const token = env.SAOIRSE_HOME_BRIDGE_TOKEN;
    if (!token || !/^[A-Za-z0-9_-]{32,128}$/.test(token) ||
        [env.COMPANION_TOKEN, env.SAOIRSE_DEVICE_TOKEN, env.OTA_SECRET, env.SAOIRSE_HOME_ASSISTANT_TOKEN].includes(token)) return;
    let bridge: HomeBridge;
    const controls = HomeControls.fromExchange(env, (command, signal) => bridge.exchange(command, signal));
    if (controls) {
      bridge = new HomeBridge(sql, token, cache, controls);
      return bridge;
    }
  }

  authorized(header: string): boolean { return bearerMatches(header, this.token); }

  async claim(signal?: AbortSignal): Promise<BridgeJob | undefined> {
    if (this.cache) {
      try {
        const [idle, wake] = await Promise.all([this.cache.get(idleKey), this.cache.get(wakeKey)]);
        if (idle === 1 && wake !== 1) return;
      } catch { /* Read the durable slot when the cache cannot be reached. */ }
    }
    let job = await this.claimOnce(signal);
    if (job) return job;
    let justFinished = false;
    try { justFinished = await this.cache?.get(handoffKey) === 1; } catch { /* Cache is optional. */ }
    // The worker polls immediately after a result. Let the caller consume that result
    // and enqueue its next command before the worker goes back to its five-second idle interval.
    if (justFinished) {
      const until = Date.now() + HANDOFF_WINDOW_MS;
      while (!signal?.aborted && Date.now() < until) {
        try { await delay(Math.min(240, Math.max(0, until - Date.now())), undefined, { signal }); }
        catch (error) { if (signal?.aborted) return; throw error; }
        job = await this.claimOnce(signal);
        if (job) return job;
      }
    }
    // Separate idle and wake keys prevent a racing empty poll from overwriting a new wake.
    if (this.cache) {
      try { await this.cache.set(idleKey, 1, { ttl: 600 }); } catch { /* Cache is optional. */ }
    }
  }

  private async claimOnce(signal?: AbortSignal): Promise<BridgeJob | undefined> {
    if (signal?.aborted) return;
    // Only queued jobs can transition to claimed, even after a worker reconnects.
    const [job] = await this.sql`UPDATE companion_home_bridge SET state = 'claimed'
      WHERE slot AND state = 'queued' AND expires_at > clock_timestamp() + interval '2 seconds'
      RETURNING id, command, EXTRACT(EPOCH FROM expires_at)::float8 * 1000 AS "expiresAt"`;
    if (job) return { id: job.id, command: job.command, expiresAt: Math.floor(Number(job.expiresAt)) };
  }

  async finish(input: Record<string, unknown>): Promise<void> {
    const { id, ok, states } = input;
    if (typeof id !== 'string' || !uuid.test(id) || typeof ok !== 'boolean' || (ok && !Array.isArray(states))) {
      throw new RequestError(400, 'Invalid home bridge acknowledgement.');
    }
    const [job] = await this.sql`SELECT command FROM companion_home_bridge
      WHERE slot AND id = ${id} AND state = 'claimed' AND expires_at > clock_timestamp()`;
    // Retried and superseded acknowledgements are safe, including after the requester consumed its result.
    if (!job) return;
    let readback: WorkerReadback = { ok: false };
    if (ok) {
      try { readback = { ok: true, states: this.controls.confirm(job.command, states) }; }
      catch (error) { if (!(error instanceof RequestError)) throw error; }
    }
    const [finished] = await this.sql`UPDATE companion_home_bridge SET state = 'done', result = ${JSON.stringify(readback)}::jsonb
      WHERE slot AND id = ${id} AND state = 'claimed' AND expires_at > clock_timestamp() RETURNING id`;
    if (finished && this.cache) {
      try { await this.cache.set(handoffKey, 1, { ttl: 3 }); } catch { /* Cache is optional. */ }
    }
  }

  private async exchange(command: HomeCommand, signal: AbortSignal): Promise<HomeState[]> {
    let unconfirmed: RequestError;
    try {
      const result = await this.runJob(command, signal);
      if (result.ok) return result.states;
      unconfirmed = new RequestError(502, 'The home bridge could not confirm the device state.');
    } catch (error) {
      if (!(error instanceof UnconfirmedBridgeJob) || signal.aborted) throw error;
      unconfirmed = error;
    }

    if (command.action === 'list' || command.action === 'read') throw unconfirmed;

    // A lost or unsuccessful acknowledgement can follow a physical change. Read the same entity once.
    try {
      const confirmation = AbortSignal.any([signal, AbortSignal.timeout(confirmationReadMs)]);
      const observed = await this.runJob({ action: 'read', id: command.id }, confirmation);
      if (observed.ok) return this.controls.confirm(command, observed.states);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
    }
    throw unconfirmed;
  }

  private async runJob(command: HomeCommand, signal: AbortSignal): Promise<WorkerReadback> {
    signal.throwIfAborted();
    const id = randomUUID();
    const encoded = JSON.stringify(command);
    const admissionDeadline = Date.now() + admissionWaitMs;
    let submitted = false;
    let received = false;
    try {
      let until: number;
      while (true) {
        signal.throwIfAborted();
        if (Date.now() >= admissionDeadline) throw new RequestError(409, 'The home bridge stayed busy. Try again shortly.');
        submitted = true;
        const [job] = await this.sql`INSERT INTO companion_home_bridge(slot, id, command, state, expires_at)
          VALUES (true, ${id}, ${encoded}::jsonb, 'queued', clock_timestamp() + interval '13 seconds')
          ON CONFLICT (slot) DO UPDATE SET id = excluded.id, command = excluded.command, state = 'queued',
            result = null, expires_at = excluded.expires_at
          WHERE companion_home_bridge.state = 'consumed' OR companion_home_bridge.expires_at <= clock_timestamp()
          RETURNING id, EXTRACT(EPOCH FROM expires_at)::float8 * 1000 AS "expiresAt"`;
        if (job) {
          until = Number(job.expiresAt);
          break;
        }
        // Only an explicit contention result is safe to retry. Use one ID for all admission attempts.
        submitted = false;
        const remaining = admissionDeadline - Date.now();
        if (remaining > 0) await delay(Math.min(remaining, 350 + Math.random() * 300), undefined, { signal });
      }

      let nextWake = 0;
      while (Date.now() < until) {
        signal.throwIfAborted();
        if (this.cache && Date.now() >= nextWake) {
          nextWake = Date.now() + 2000;
          try { await this.cache.set(wakeKey, 1, { ttl: 15 }); } catch { /* Renew the hint until the command is confirmed. */ }
        }
        const [answer] = await this.sql`UPDATE companion_home_bridge SET state = 'consumed'
          WHERE slot AND id = ${id} AND state = 'done' AND expires_at > clock_timestamp() RETURNING result`;
        if (answer) {
          received = true;
          return answer.result as WorkerReadback;
        }
        await delay(350, undefined, { signal });
      }
      throw new UnconfirmedBridgeJob();
    } catch (error) {
      if (signal.aborted) throw new RequestError(504, submitted ? 'The home bridge did not confirm the request.' :
        'The request stopped while waiting for the home bridge.');
      if (submitted && !(error instanceof RequestError)) throw new UnconfirmedBridgeJob();
      throw error;
    } finally {
      // Cancel an action abandoned before pickup. A claimed physical action is never re-queued.
      if (submitted && !received) {
        try {
          await this.sql`UPDATE companion_home_bridge SET state = 'consumed'
            WHERE slot AND id = ${id} AND state = 'queued'`;
        } catch { /* If the database is unreachable, the lease limits how long the worker may claim it. */ }
      }
    }
  }
}
