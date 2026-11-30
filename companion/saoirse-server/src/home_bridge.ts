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
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const idleKey = 'saoirse:home-bridge:idle';
const wakeKey = 'saoirse:home-bridge:wake';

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

  async claim(): Promise<BridgeJob | undefined> {
    if (this.cache) {
      try {
        const [idle, wake] = await Promise.all([this.cache.get(idleKey), this.cache.get(wakeKey)]);
        if (idle === 1 && wake !== 1) return;
      } catch { /* Read the durable slot when the cache cannot be reached. */ }
    }
    // Only queued jobs can transition to claimed, even after a worker reconnects.
    const [job] = await this.sql`UPDATE companion_home_bridge SET state = 'claimed'
      WHERE slot AND state = 'queued' AND expires_at > clock_timestamp() + interval '2 seconds'
      RETURNING id, command, EXTRACT(EPOCH FROM expires_at)::float8 * 1000 AS "expiresAt"`;
    if (job) return { id: job.id, command: job.command, expiresAt: Math.floor(Number(job.expiresAt)) };
    // Separate idle and wake keys prevent a racing empty poll from overwriting a new wake.
    if (this.cache) {
      try { await this.cache.set(idleKey, 1, { ttl: 600 }); } catch { /* Cache is optional. */ }
    }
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
    await this.sql`UPDATE companion_home_bridge SET state = 'done', result = ${JSON.stringify(readback)}::jsonb
      WHERE slot AND id = ${id} AND state = 'claimed' AND expires_at > clock_timestamp()`;
  }

  private async exchange(command: HomeCommand, signal: AbortSignal): Promise<HomeState[]> {
    const result = await this.runJob(command, signal);
    if (result?.ok) return result.states;

    const unconfirmed = new RequestError(502, 'The home bridge could not confirm the device state.');
    if (command.action === 'list' || command.action === 'read') throw unconfirmed;

    // A worker can acknowledge a failed confirmation after the outlet has changed.
    // Its completed job is consumed before we enqueue a fresh read of the same entity.
    try {
      const confirmation = AbortSignal.any([signal, AbortSignal.timeout(7000)]);
      const observed = await this.runJob({ action: 'read', id: command.id }, confirmation);
      if (observed?.ok) return this.controls.confirm(command, observed.states);
    } catch (error) {
      if (!(error instanceof RequestError)) throw error;
    }
    throw unconfirmed;
  }

  private async runJob(command: HomeCommand, signal: AbortSignal): Promise<WorkerReadback> {
    signal.throwIfAborted();
    const id = randomUUID();
    const until = Date.now() + 13_000;
    const [job] = await this.sql`INSERT INTO companion_home_bridge(slot, id, command, state, expires_at)
      VALUES (true, ${id}, ${JSON.stringify(command)}::jsonb, 'queued', clock_timestamp() + interval '13 seconds')
      ON CONFLICT (slot) DO UPDATE SET id = excluded.id, command = excluded.command, state = 'queued',
        result = null, expires_at = excluded.expires_at
      WHERE companion_home_bridge.state = 'consumed' OR companion_home_bridge.expires_at <= clock_timestamp()
      RETURNING id`;
    if (!job) throw new RequestError(409, 'The home bridge is finishing another request. Try again shortly.');
    let nextWake = 0;
    let received = false;
    try {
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
      throw new RequestError(504, 'The home bridge did not confirm the request. Check that the Mac and Home Assistant are online.');
    } catch (error) {
      if (signal.aborted) throw new RequestError(504, 'The home bridge did not confirm the request.');
      throw error;
    } finally {
      // Cancel an action abandoned before pickup. A claimed physical action is never re-queued.
      if (!received) await this.sql`UPDATE companion_home_bridge SET state = 'consumed'
        WHERE slot AND id = ${id} AND state = 'queued'`;
    }
  }
}
