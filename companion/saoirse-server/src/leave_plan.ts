import type { NeonQueryFunction } from '@neondatabase/serverless';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { getLeaveRoute } from './directions.js';
import type { DirectionsHandoff } from './directions_handoff.js';
import type { LeaveAppointment } from './icloud_calendar.js';
import { validWatchId } from './bus_watch.js';

const TEN_MINUTES = 10 * 60_000;
const ROUTE_LIFETIME_AFTER_APPOINTMENT = 2 * 60 * 60_000;
const DELIVERY_TIMEOUT_MS = 20_000;

export const LEAVE_PLAN_TOPIC = 'saoirse-leave-plan';
export type LeavePlanTick = { id: string; stage: 'review' | 'remind' };
export type ScheduleLeavePlan = (tick: LeavePlanTick, delaySeconds: number, expiresAt: number) => Promise<void>;
type Status = 'scheduled' | 'reminded' | 'cancelled' | 'expired' | 'failed';
export type LeavePlan = {
  id: string;
  title: string;
  appointmentAt: number;
  leaveAt: number;
  arrivalAt: number;
  createdAt: number;
  status: Status;
  route: DirectionsHandoff;
};
type StoredPlan = Omit<LeavePlan, 'status'> & {
  state: Exclude<Status, 'expired'> | 'sending';
  origin: string;
  destination: string;
  reviewed: boolean;
  claimedAt: number | null;
};
type StartResult = { result: 'scheduled'; plan: LeavePlan } | { result: 'busy' | 'late' | 'unavailable' };

export function readLeavePlanTick(value: unknown): LeavePlanTick | undefined {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('stage' in value)) return;
  if (validWatchId(value.id) && (value.stage === 'review' || value.stage === 'remind')) {
    return { id: value.id, stage: value.stage };
  }
}

function publicPlan(plan: StoredPlan, now: number): LeavePlan {
  const { id, title, appointmentAt, leaveAt, arrivalAt, createdAt, route } = plan;
  let status: Status;
  if (plan.state === 'sending') status = (plan.claimedAt ?? 0) > now - DELIVERY_TIMEOUT_MS ? 'scheduled' : 'failed';
  else status = plan.state === 'scheduled' && appointmentAt <= now ? 'expired' : plan.state;
  return { id, title, appointmentAt, leaveAt, arrivalAt, createdAt, route, status };
}

export class LeavePlans {
  constructor(
    private readonly sql: NeonQueryFunction<false, false>,
    private readonly schedule: ScheduleLeavePlan | undefined,
    private readonly remind: (plan: { id: string; expiresAt: number }) => Promise<boolean>,
  ) {}

  private async read(id?: string): Promise<StoredPlan | undefined> {
    const [row] = await this.sql`SELECT id, title, origin, destination, appointment_at::float8 AS "appointmentAt",
        leave_at::float8 AS "leaveAt", arrival_at::float8 AS "arrivalAt", created_at::float8 AS "createdAt",
        state, route, reviewed, claimed_at::float8 AS "claimedAt"
      FROM companion_leave_plan WHERE slot AND (${id ?? null}::uuid IS NULL OR id = ${id ?? null}::uuid)`;
    return row as StoredPlan | undefined;
  }

  async latest(id?: string): Promise<LeavePlan | null> {
    const plan = await this.read(id);
    const now = Date.now();
    return plan && plan.route.expiresAt > now ? publicPlan(plan, now) : null;
  }

  async start(origin: string, appointment: LeaveAppointment, signal: AbortSignal): Promise<StartResult> {
    const schedule = this.schedule;
    if (!schedule || !appointment.location) return { result: 'unavailable' };
    const destination = appointment.location;
    const appointmentAt = appointment.startAt;
    const journey = await getLeaveRoute(origin, destination, appointmentAt - TEN_MINUTES, signal);
    const now = Date.now();
    const leaveAt = Math.max(now, journey.departureAt);
    if (leaveAt >= appointmentAt) return { result: 'late' };
    const id = randomUUID();
    const route = { ...journey.route, id, createdAt: now, expiresAt: appointmentAt + ROUTE_LIFETIME_AFTER_APPOINTMENT };
    const review = leaveAt - now > TEN_MINUTES;
    signal.throwIfAborted();
    const [saved] = await this.sql`INSERT INTO companion_leave_plan
        (slot, id, title, origin, destination, appointment_at, leave_at, arrival_at, created_at, state, route, reviewed)
      VALUES (true, ${id}, ${appointment.title}, ${origin}, ${destination}, ${appointmentAt}, ${leaveAt}, ${journey.arrivalAt},
        ${now}, 'scheduled', ${JSON.stringify(route)}::jsonb, ${!review})
      ON CONFLICT (slot) DO UPDATE SET id = EXCLUDED.id, title = EXCLUDED.title, origin = EXCLUDED.origin,
        destination = EXCLUDED.destination, appointment_at = EXCLUDED.appointment_at, leave_at = EXCLUDED.leave_at,
        arrival_at = EXCLUDED.arrival_at, created_at = EXCLUDED.created_at, state = 'scheduled', route = EXCLUDED.route,
        reviewed = EXCLUDED.reviewed, claimed_at = NULL
      WHERE (companion_leave_plan.state <> 'scheduled' OR companion_leave_plan.appointment_at <= ${now})
        AND (companion_leave_plan.state <> 'sending' OR companion_leave_plan.claimed_at <= ${now - DELIVERY_TIMEOUT_MS})
      RETURNING id`;
    if (!saved) return { result: 'busy' };
    try {
      signal.throwIfAborted();
      const firstCheck = review ? leaveAt - TEN_MINUTES : leaveAt;
      await schedule({ id, stage: review ? 'review' : 'remind' }, Math.max(5, Math.ceil((firstCheck - now) / 1000)), appointmentAt);
      signal.throwIfAborted();
      return { result: 'scheduled', plan: { id, title: appointment.title, appointmentAt, leaveAt,
        arrivalAt: journey.arrivalAt, createdAt: now, status: 'scheduled', route } };
    } catch {
      await this.sql`UPDATE companion_leave_plan SET state = 'failed' WHERE slot AND id = ${id} AND state = 'scheduled'`;
      return { result: 'unavailable' };
    }
  }

  async cancel(id: string): Promise<boolean> {
    const [cancelled] = await this.sql`UPDATE companion_leave_plan SET state = 'cancelled'
      WHERE slot AND id = ${id} AND state = 'scheduled' AND appointment_at > ${Date.now()} RETURNING id`;
    return Boolean(cancelled);
  }

  async check(tick: LeavePlanTick): Promise<void> {
    const plan = await this.read(tick.id);
    if (!plan || plan.state !== 'scheduled' || plan.appointmentAt <= Date.now()) return;
    if (tick.stage === 'review') {
      await this.review(plan);
      return;
    }
    const remaining = plan.leaveAt - Date.now();
    if (remaining > 2_000) throw new Error('Departure reminder received before its scheduled time');
    if (remaining > 0) await wait(remaining);
    const now = Date.now();
    const [claimed] = await this.sql`UPDATE companion_leave_plan SET state = 'sending', claimed_at = ${now}
      WHERE slot AND id = ${plan.id} AND state = 'scheduled' AND leave_at <= ${now} AND appointment_at > ${now} RETURNING id`;
    if (!claimed) return;
    const sent = await this.remind({ id: plan.id, expiresAt: plan.appointmentAt }).catch(() => false);
    await this.sql`UPDATE companion_leave_plan SET state = ${sent ? 'reminded' : 'failed'}
      WHERE slot AND id = ${plan.id} AND state = 'sending'`;
  }

  private async review(plan: StoredPlan): Promise<void> {
    if (!this.schedule) return;
    if (!plan.reviewed) {
      let { leaveAt, arrivalAt, route } = plan;
      try {
        const updated = await getLeaveRoute(plan.origin, plan.destination, plan.appointmentAt - TEN_MINUTES, AbortSignal.timeout(12_000));
        leaveAt = Math.min(leaveAt, Math.max(Date.now(), updated.departureAt));
        if (updated.arrivalAt > plan.appointmentAt) leaveAt = Math.min(leaveAt, Date.now());
        arrivalAt = updated.arrivalAt;
        route = { ...updated.route, id: route.id, createdAt: route.createdAt, expiresAt: route.expiresAt };
      } catch {
        // A temporary transport outage leaves the saved route and reminder in place.
        console.warn('[leave plan] TfL recheck unavailable');
      }
      await this.sql`UPDATE companion_leave_plan SET leave_at = ${leaveAt}, arrival_at = ${arrivalAt},
        route = ${JSON.stringify(route)}::jsonb, reviewed = true
        WHERE slot AND id = ${plan.id} AND state = 'scheduled' AND NOT reviewed AND appointment_at > ${Date.now()}`;
    }
    const reviewed = await this.read(plan.id);
    const now = Date.now();
    if (!reviewed || reviewed.state !== 'scheduled' || reviewed.appointmentAt <= now) return;
    await this.schedule({ id: plan.id, stage: 'remind' }, Math.max(0, Math.ceil((reviewed.leaveAt - now) / 1000)), reviewed.appointmentAt);
  }
}
