import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getLeaveRoute, type DirectionsRoute } from '../src/directions.js';
import { LeavePlans, readLeavePlanTick } from '../src/leave_plan.js';

vi.mock('../src/directions.js', () => ({ getLeaveRoute: vi.fn() }));

const now = Date.UTC(2026, 10, 29, 12);
const minute = 60_000;
const id = '4bde5129-6a92-4a37-b924-44fc8c7a7541';
const appointment = { title: 'Meeting', location: 'Westminster', startAt: now + 60 * minute };
const route: DirectionsRoute = {
  origin: 'Waterloo', destination: 'Westminster', mode: 'transit', originCoordinate: [51.5, -0.114],
  destinationCoordinate: [51.5, -0.125], durationMinutes: 25, distanceMeters: 800, geometry: [],
  steps: [], totalSteps: 0, source: 'TfL',
};

function storedPlan() {
  return {
    id, title: appointment.title, origin: 'Waterloo', destination: appointment.location, createdAt: now - minute,
    appointmentAt: appointment.startAt, leaveAt: now + 25 * minute, arrivalAt: now + 50 * minute,
    route: { ...route, id, createdAt: now - minute, expiresAt: now + 3 * 60 * minute }, state: 'scheduled', reviewed: false,
  };
}

function testService() {
  const sql = vi.fn<(...parameters: unknown[]) => Promise<Record<string, unknown>[]>>();
  const schedule = vi.fn(async () => {});
  const remind = vi.fn(async () => true);
  const plans = new LeavePlans(sql as unknown as NeonQueryFunction<false, false>, schedule, remind);
  return { sql, schedule, remind, plans };
}

describe('Leave on Time scheduling', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    vi.mocked(getLeaveRoute).mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('plans for ten minutes before the appointment and queues a transport recheck', async () => {
    const { sql, schedule, plans } = testService();
    const signal = new AbortController().signal;
    sql.mockResolvedValueOnce([{ id }]);
    vi.mocked(getLeaveRoute).mockResolvedValue({ route, departureAt: now + 25 * minute, arrivalAt: now + 50 * minute });
    const outcome = await plans.start('Waterloo', appointment, signal);
    expect(outcome.result).toBe('scheduled');
    if (outcome.result !== 'scheduled') return;
    expect(getLeaveRoute).toHaveBeenCalledWith('Waterloo', 'Westminster', now + 50 * minute, signal);
    expect(schedule).toHaveBeenCalledWith({ id: outcome.plan.id, stage: 'review' }, 900, appointment.startAt);
    expect(outcome.plan.route).toMatchObject({ id: outcome.plan.id, expiresAt: now + 180 * minute });
  });

  it('updates an earlier leave time and enqueues the reminder using the saved recheck', async () => {
    const { sql, schedule, remind, plans } = testService();
    const plan = storedPlan();
    const earlier = now + 5 * minute;
    vi.mocked(getLeaveRoute).mockResolvedValue({ route, departureAt: earlier, arrivalAt: now + 48 * minute });
    const reviewed = { ...plan, leaveAt: earlier, reviewed: true };
    sql.mockResolvedValueOnce([plan]).mockResolvedValueOnce([]).mockResolvedValueOnce([reviewed]);
    sql.mockResolvedValueOnce([reviewed]).mockResolvedValueOnce([reviewed]);
    schedule.mockRejectedValueOnce(new Error('temporary queue issue'));
    await expect(plans.check({ id, stage: 'review' })).rejects.toThrow('temporary queue issue');
    await plans.check({ id, stage: 'review' });
    expect(getLeaveRoute).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenLastCalledWith({ id, stage: 'remind' }, 300, appointment.startAt);
    expect(remind).not.toHaveBeenCalled();
  });

  it('only delivers from the worker that claims the due reminder', async () => {
    const { sql, remind, plans } = testService();
    const plan = { ...storedPlan(), leaveAt: now - 500, reviewed: true };
    sql.mockResolvedValueOnce([plan]).mockResolvedValueOnce([plan])
      .mockResolvedValueOnce([{ id }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await Promise.all([plans.check({ id, stage: 'remind' }), plans.check({ id, stage: 'remind' })]);
    expect(remind).toHaveBeenCalledOnce();
    expect(remind).toHaveBeenCalledWith({ id, expiresAt: appointment.startAt });
    expect(sql.mock.calls[4]).toContain('reminded');
  });

  it('skips cancelled and past appointments and does not expose expired routes', async () => {
    const { sql, schedule, remind, plans } = testService();
    const plan = storedPlan();
    sql.mockResolvedValueOnce([{ ...plan, state: 'cancelled' }]);
    sql.mockResolvedValueOnce([{ ...plan, appointmentAt: now }]);
    sql.mockResolvedValueOnce([{ ...plan, route: { ...plan.route, expiresAt: now } }]);
    await plans.check({ id, stage: 'review' });
    await plans.check({ id, stage: 'remind' });
    await expect(plans.latest(id)).resolves.toBeNull();
    expect(getLeaveRoute).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(remind).not.toHaveBeenCalled();
    expect(readLeavePlanTick({ id, stage: 'unknown' })).toBeUndefined();
  });
});
