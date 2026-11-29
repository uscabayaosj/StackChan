import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseRoomRequest, readRoomSample, RoomMonitor } from '../src/room_monitor.js';

const id = '1539a747-2c45-4f0e-b997-c2b4ebef610c';
const sampleId = '0123456789abcdef-00000001';
const now = Date.parse('2026-11-29T22:30:00Z');
const ruleInput = { direction: 'below' as const, thresholdC: 18, durationMinutes: 30 };

function setup(notify = vi.fn(async (_notice: { id: string; expiresAt: number }) => true), defer?: (work: Promise<void>) => void) {
  const transaction = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[][]>>();
  const sql = Object.assign(vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>().mockResolvedValue([]), { transaction });
  return { sql, notify, transaction,
    room: new RoomMonitor(sql as unknown as NeonQueryFunction<false, false>, notify, defer) };
}

describe('room inputs', () => {
  it('reads the firmware boot-and-sequence ID and optional decimal metrics', () => {
    expect(readRoomSample({
      'x-saoirse-climate-id': sampleId,
      'x-saoirse-temperature-c': '-5.00',
      'x-saoirse-pressure-hpa': '1015.04',
    })).toEqual({ id: sampleId, temperatureC: -5, pressureHpa: 1015.04 });
    expect(readRoomSample({ 'x-saoirse-climate-id': sampleId, 'x-saoirse-humidity-percent': '0.00' }))
      .toEqual({ id: sampleId, humidityPercent: 0 });
  });

  it('refuses missing, corrupt, duplicated and out-of-range header values', () => {
    expect(readRoomSample({ 'x-saoirse-climate-id': sampleId })).toBeUndefined();
    expect(readRoomSample({ 'x-saoirse-climate-id': 'test-id', 'x-saoirse-temperature-c': '17.50' })).toBeUndefined();
    for (const invalid of ['99e2', 'NaN', '100.01', ' ', ['82.00', '83.00']]) {
      expect(readRoomSample({
        'x-saoirse-climate-id': sampleId, 'x-saoirse-temperature-c': '17.50', 'x-saoirse-humidity-percent': invalid,
      })).toBeUndefined();
    }
  });

  it.each([
    ['Tell me if this room stays below 18 degrees for half an hour.', ruleInput],
    ['Hi, Stack Chan. Alert me when the room temperature remains above twenty-six degrees Celsius for two hours.',
      { direction: 'above', thresholdC: 26, durationMinutes: 120 }],
    ['Let me know if the room is under minus five point five degrees for a quarter of an hour.',
      { direction: 'below', thresholdC: -5.5, durationMinutes: 15 }],
    ['Notify me when the temperature stays over 21.5°C for 45 minutes.',
      { direction: 'above', thresholdC: 21.5, durationMinutes: 45 }],
  ])('interprets an explicit continuous rule from %j', (speech, expected) => {
    expect(parseRoomRequest(speech)).toEqual(expected);
  });

  it.each([
    'Turn up the heater if the room stays below 18 degrees for 30 minutes.',
    'What is the room temperature?',
    'Tell me if the room stays below 18 degrees.',
    'Tell me if the room stays below minus minus five degrees for 30 minutes.',
    'Tell me if the room stays below 18 degrees Fahrenheit for 30 minutes.',
    'Tell me if the room stays below 61 degrees for 30 minutes.',
    'Tell me if the room stays below 18 degrees for three hours.',
  ])('does not set a rule for %j', speech => {
    expect(parseRoomRequest(speech)).toBeUndefined();
  });
});

describe('durable room monitoring', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); });
  afterEach(() => vi.useRealTimers());

  it('bounds history, returns optional metrics, and stops showing an unobserved temperature streak', async () => {
    const { room, transaction, sql } = setup();
    transaction.mockResolvedValueOnce([[{ at: now - 150_000, temperatureC: 17, humidityPercent: null, pressureHpa: 1013 }],
      [{ ...ruleInput, id, state: 'watching', since: now - 480_000, lastAt: now - 150_000, claimedAt: null }]]);
    await expect(room.latest()).resolves.toEqual({
      samples: [{ at: now - 150_000, temperatureC: 17, pressureHpa: 1013 }],
      rule: { ...ruleInput, id, status: 'watching' },
    });
    expect(sql.mock.calls[0]).toContain(now - 2 * 60 * 60_000);
    expect(sql.mock.calls[0]).toContain(120);
  });

  it('takes the advisory lock before replacing or cancelling a rule', async () => {
    const { room, transaction, sql } = setup();
    await expect(room.set({ ...ruleInput, durationMinutes: 121 })).rejects.toMatchObject({ status: 400 });
    transaction.mockResolvedValueOnce([[], [{ id }]]).mockResolvedValueOnce([[], [{ id }]]);
    const rule = await room.set(ruleInput);
    expect(rule).toMatchObject({ ...ruleInput, status: 'watching' });
    await expect(room.cancel(rule.id)).resolves.toBe(true);
    expect(sql.mock.calls[0][0]).toEqual(expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]));
    expect(sql.mock.calls[2][0]).toEqual(expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]));
  });

  it('acknowledges the durable sample before its deferred push and never pushes for duplicates', async () => {
    const work: Promise<void>[] = [];
    let complete!: (sent: boolean) => void;
    const pending = new Promise<boolean>(resolve => { complete = resolve; });
    const notify = vi.fn(async (_: { id: string; expiresAt: number }) => pending);
    const { room, transaction, sql } = setup(notify, promise => work.push(promise));
    transaction.mockResolvedValueOnce([[], [{ id, state: 'sending' }], []]).mockResolvedValueOnce([[], [], []]);
    await expect(room.accept({ id: sampleId, temperatureC: 17 })).resolves.toBe(sampleId);
    await expect(room.accept({ id: sampleId, temperatureC: 17 })).resolves.toBe(sampleId);
    expect(notify).toHaveBeenCalledWith({ id, expiresAt: now + 15 * 60_000 });
    expect(notify).toHaveBeenCalledOnce();
    expect(work).toHaveLength(1);
    complete(true);
    await Promise.all(work);
    expect(sql.mock.calls.at(-1)).toContain('notified');
    expect(sql.mock.calls[1]).toContain(135_000);
  });
});
