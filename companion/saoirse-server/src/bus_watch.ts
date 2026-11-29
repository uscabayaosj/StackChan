import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { readBusWatchArrivals, type BusWatchArrival, type BusWatchRequest } from './bus_watch_request.js';

const WATCH_SECONDS = 30 * 60;
const CHECK_SECONDS = 30;
const MAX_CHECK = WATCH_SECONDS / CHECK_SECONDS;
const DELIVERY_TIMEOUT_MS = 20_000;

export const BUS_WATCH_TOPIC = 'saoirse-bus-watch';
export type BusWatchTick = { id: string; check: number };
export type ScheduleBusWatch = (tick: BusWatchTick, delaySeconds: number, expiresAt: number) => Promise<void>;
type WatchStatus = 'active' | 'notified' | 'expired' | 'cancelled' | 'failed';
type Arrival = Pick<BusWatchArrival, 'line' | 'destination' | 'expectedAt'>;
type StoredWatch = Omit<BusWatchRequest, 'line'> & {
  id: string;
  line: string | null;
  createdAt: number;
  expiresAt: number;
  state: Exclude<WatchStatus, 'expired'> | 'sending';
  claimedAt: number | null;
  arrival: Arrival | null;
};

export type BusWatch = BusWatchRequest & {
  id: string;
  createdAt: number;
  expiresAt: number;
  status: WatchStatus;
  arrival?: Arrival;
};

export function validWatchId(id: unknown): id is string {
  return typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id);
}

export function readWatchTick(input: unknown): BusWatchTick | undefined {
  if (typeof input !== 'object' || input === null || !('id' in input) || !('check' in input)) return;
  const { id, check } = input;
  if (validWatchId(id) && typeof check === 'number' && Number.isInteger(check) && check >= 0 && check <= MAX_CHECK) {
    return { id, check };
  }
}

function statusOf(watch: StoredWatch, now: number): WatchStatus {
  if (watch.state === 'sending') return (watch.claimedAt ?? 0) > now - DELIVERY_TIMEOUT_MS ? 'active' : 'failed';
  if (watch.state === 'active' && watch.expiresAt <= now) return 'expired';
  return watch.state;
}

export function dueArrival(arrivals: BusWatchArrival[], watch: BusWatchRequest, now: number): Arrival | undefined {
  const deadline = now + watch.leadMinutes * 60_000;
  for (const arrival of arrivals) {
    if (arrival.expectedAt <= now || arrival.expectedAt > deadline || (watch.line && arrival.line !== watch.line)) continue;
    const { line, destination, expectedAt } = arrival;
    return { line, destination, expectedAt };
  }
}

export class BusWatches {
  constructor(
    private readonly sql: NeonQueryFunction<false, false>,
    private readonly schedule: ScheduleBusWatch | undefined,
    private readonly send: (notification: { id: string; expiresAt: number; line: string; expectedAt: number }) => Promise<boolean>,
  ) {}

  private async read(id?: string): Promise<StoredWatch | undefined> {
    const [row] = await this.sql`SELECT id, stop_letter AS "stopLetter", line, lead_minutes AS "leadMinutes",
        created_at::float8 AS "createdAt", expires_at::float8 AS "expiresAt", state, claimed_at::float8 AS "claimedAt", arrival
      FROM companion_bus_watch WHERE slot AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)`;
    return row as StoredWatch | undefined;
  }

  async latest(id?: string): Promise<BusWatch | null> {
    const watch = await this.read(id);
    if (!watch) return null;
    return {
      id: watch.id, stopLetter: watch.stopLetter, line: watch.line ?? undefined,
      createdAt: watch.createdAt, expiresAt: watch.expiresAt, leadMinutes: watch.leadMinutes,
      status: statusOf(watch, Date.now()), arrival: watch.arrival ?? undefined,
    };
  }

  async start(request: BusWatchRequest, signal: AbortSignal): Promise<'started' | 'busy' | 'unavailable'> {
    const schedule = this.schedule;
    if (!schedule) return 'unavailable';
    const id = randomUUID();
    const now = Date.now();
    const expiresAt = now + WATCH_SECONDS * 1000;
    signal.throwIfAborted();
    const [watch] = await this.sql`INSERT INTO companion_bus_watch
        (slot, id, stop_letter, line, lead_minutes, created_at, expires_at, state)
        VALUES (true, ${id}, ${request.stopLetter}, ${request.line ?? null}, ${request.leadMinutes}, ${now}, ${expiresAt}, 'active')
      ON CONFLICT (slot) DO UPDATE SET id = EXCLUDED.id, stop_letter = EXCLUDED.stop_letter, line = EXCLUDED.line,
        lead_minutes = EXCLUDED.lead_minutes, created_at = EXCLUDED.created_at, expires_at = EXCLUDED.expires_at,
        state = 'active', claimed_at = NULL, arrival = NULL
      WHERE (companion_bus_watch.state <> 'active' OR companion_bus_watch.expires_at <= ${now})
        AND (companion_bus_watch.state <> 'sending' OR companion_bus_watch.claimed_at <= ${now - DELIVERY_TIMEOUT_MS})
      RETURNING id`;
    if (!watch) return 'busy';
    try {
      signal.throwIfAborted();
      await schedule({ id, check: 0 }, 5, expiresAt);
      signal.throwIfAborted();
      return 'started';
    } catch {
      await this.sql`UPDATE companion_bus_watch SET state = 'failed' WHERE slot AND id = ${id} AND state = 'active'`;
      return 'unavailable';
    }
  }

  async cancel(id: string): Promise<boolean> {
    const [cancelled] = await this.sql`UPDATE companion_bus_watch SET state = 'cancelled'
      WHERE slot AND id = ${id} AND state = 'active' AND expires_at > ${Date.now()} RETURNING id`;
    return Boolean(cancelled);
  }

  async check(tick: BusWatchTick): Promise<void> {
    const watch = await this.read(tick.id);
    if (!watch || watch.state !== 'active' || watch.expiresAt <= Date.now()) return;
    const request = { stopLetter: watch.stopLetter, line: watch.line ?? undefined, leadMinutes: watch.leadMinutes };
    let arrivals: BusWatchArrival[];
    try {
      arrivals = await readBusWatchArrivals(request, AbortSignal.timeout(5_000));
    } catch {
      console.warn('[bus watch] TfL check unavailable');
      arrivals = [];
    }
    const now = Date.now();
    if (watch.expiresAt <= now) return;
    const arrival = dueArrival(arrivals, request, now);
    if (!arrival) {
      const delay = Math.min(CHECK_SECONDS, Math.ceil((watch.expiresAt - now) / 1000));
      if (tick.check < MAX_CHECK && delay > 0) await this.schedule?.({ id: watch.id, check: tick.check + 1 }, delay, watch.expiresAt);
      return;
    }
    // Claim delivery before contacting Apple. Duplicate jobs or a cancelled watch cannot submit an alert.
    const [claimed] = await this.sql`UPDATE companion_bus_watch SET state = 'sending', claimed_at = ${now},
        arrival = ${JSON.stringify(arrival)}::jsonb WHERE slot AND id = ${watch.id} AND state = 'active'
        AND expires_at > ${now} RETURNING id`;
    if (!claimed) return;
    const sent = await this.send({ id: watch.id, expiresAt: watch.expiresAt,
      line: arrival.line, expectedAt: arrival.expectedAt }).catch(() => false);
    await this.sql`UPDATE companion_bus_watch SET state = ${sent ? 'notified' : 'failed'}
      WHERE slot AND id = ${watch.id} AND state = 'sending'`;
  }
}
