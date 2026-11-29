import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { BusWatches, dueArrival, readWatchTick } from '../src/bus_watch.js';
import { readBusWatchArrivals } from '../src/bus_watch_request.js';

vi.mock('../src/bus_watch_request.js', () => ({ readBusWatchArrivals: vi.fn() }));

const id = '8e994104-35d6-4f64-bd95-f7d6e77f67da';
const request = { stopLetter: 'C' as const, leadMinutes: 5 };
const tick = { id, check: 0 };

function activeWatch() {
  const createdAt = Date.now() - 3000;
  return { ...request, line: null, id, createdAt, expiresAt: createdAt + 1_800_000, state: 'active' };
}

function dependencies() {
  const sql = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>();
  const schedule = vi.fn(async () => {});
  const send = vi.fn(async () => true);
  const watches = new BusWatches(sql as unknown as NeonQueryFunction<false, false>, schedule, send);
  return { sql, schedule, send, watches };
}

describe('Timed bus watch', () => {
  beforeEach(() => vi.mocked(readBusWatchArrivals).mockReset());

  it('ignores expired predictions, other routes and buses beyond the requested lead', () => {
    const now = Date.now();
    const arrival = { id: 'prediction', line: '137', destination: 'London', expectedAt: now + 300_000 };
    expect(dueArrival([
      { ...arrival, expectedAt: now - 1 }, { ...arrival, line: '35', expectedAt: now + 60_000 },
      arrival, { ...arrival, expectedAt: now + 300_001 },
    ], { ...request, line: '137' }, now)).toEqual({ line: '137', destination: 'London', expectedAt: now + 300_000 });
    expect(readWatchTick({ id, check: 61 })).toBeUndefined();
  });

  it('schedules another check when the bus is still too far away', async () => {
    const { sql, schedule, send, watches } = dependencies();
    const watch = activeWatch();
    sql.mockResolvedValue([watch]);
    vi.mocked(readBusWatchArrivals).mockResolvedValue([
      { id: 'later', line: '137', destination: 'London', expectedAt: Date.now() + 360_000 },
    ]);
    await watches.check(tick);
    expect(schedule).toHaveBeenCalledWith({ id, check: 1 }, 30, watch.expiresAt);
    expect(send).not.toHaveBeenCalled();
  });

  it('only sends from the worker that claimed the still-active watch', async () => {
    const { sql, schedule, send, watches } = dependencies();
    const watch = activeWatch();
    const expectedAt = Date.now() + 60_000;
    vi.mocked(readBusWatchArrivals).mockResolvedValue([{ id: 'prediction', line: '137', destination: 'London', expectedAt }]);
    // Two workers read the same row. Only the first conditional UPDATE gets it back.
    sql.mockResolvedValueOnce([watch]).mockResolvedValueOnce([watch])
      .mockResolvedValueOnce([{ id }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await Promise.all([watches.check(tick), watches.check(tick)]);
    expect(send).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledWith({ id, expiresAt: watch.expiresAt, line: '137', expectedAt });
    expect(schedule).not.toHaveBeenCalled();
    expect(sql.mock.calls[4]).toContain('notified');
  });

  it('does no external work for an expired or cancelled watch', async () => {
    const { sql, schedule, send, watches } = dependencies();
    sql.mockResolvedValueOnce([{ ...activeWatch(), expiresAt: Date.now() - 1 }]);
    sql.mockResolvedValueOnce([{ ...activeWatch(), state: 'cancelled' }]);
    await watches.check(tick);
    await watches.check(tick);
    expect(readBusWatchArrivals).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not acknowledge a watch whose first check could not be scheduled', async () => {
    const { sql, schedule, watches } = dependencies();
    sql.mockResolvedValueOnce([{ id }]).mockResolvedValueOnce([]);
    schedule.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(watches.start(request, new AbortController().signal)).resolves.toBe('unavailable');
    expect(sql.mock.calls[1][0]).toEqual(expect.arrayContaining([expect.stringContaining("SET state = 'failed'")]));
  });
});
