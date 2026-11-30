import type { NeonQueryFunction } from '@neondatabase/serverless';
import { describe, expect, it, vi } from 'vitest';
import { HomeActivity } from '../src/home_activity.js';
import { HomeRoutines, parseRoutineRequest, routineReminderRequest, runRoutine, type HomeRoutine } from '../src/home_routines.js';

const id = '25732c42-7b4b-42d2-8f15-617ff10007bb';
const owner = 'saoirse-fixture-owner';
const now = Date.parse('2026-11-30T16:00:00Z');
const routine: HomeRoutine = { id, name: 'Good night', createdAt: now, updatedAt: now, steps: [
  { kind: 'device', name: 'Desk lamp', action: 'brightness', brightnessPercent: 30 },
  { kind: 'reminder', text: 'Prepare the test bag', day: 'tomorrow', time: '09:00' },
  { kind: 'device', name: 'Reading light', action: 'off' },
] };

function database() {
  const transaction = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[][]>>();
  const call = Object.assign(vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>().mockResolvedValue([]), { transaction });
  return { call, transaction, sql: call as unknown as NeonQueryFunction<false, false> };
}

describe('smart-home routines', () => {
  it('only starts a routine after an explicit command and preserves its entire name', () => {
    expect(parseRoutineRequest('Hi, Stack Chan. Please run routine Good night.')).toBe('Good night');
    expect(parseRoutineRequest('Run the routine Wait Please.')).toBe('Wait Please');
    expect(parseRoutineRequest('Run routine Good night, please.')).toBe('Good night');
    expect(parseRoutineRequest('Okay, start routine: Good night.')).toBe('Good night');
    expect(parseRoutineRequest('Tell me about the routine Good night.')).toBeUndefined();
    expect(parseRoutineRequest('Do not run routine Good night.')).toBeUndefined();
  });

  it('creates validated owner-scoped steps and looks up the full normalized name', async () => {
    const { call, sql, transaction } = database();
    const service = new HomeRoutines(sql, owner);
    transaction.mockResolvedValueOnce([[], [routine]]);
    await expect(service.create({ name: 'Good  night', steps: routine.steps.map(step => ({ ...step, token: 'never store' })) })).resolves.toEqual(routine);
    const insert = call.mock.calls[1];
    expect(insert).toContain(owner);
    expect(insert).toContain('good night');
    expect(insert).toContain(JSON.stringify(routine.steps));
    expect(insert.join(' ')).not.toContain('never store');
    call.mockResolvedValueOnce([routine]);
    await expect(service.find('  GOOD night ')).resolves.toEqual(routine);
    expect(call.mock.calls[2]).toContain(owner);
    expect(call.mock.calls[2]).toContain('good night');
    await expect(service.create({ name: 'Empty', steps: [] })).rejects.toMatchObject({ status: 400 });
    await expect(service.create({ name: 'Too bright', steps: [
      { kind: 'device', name: 'Desk lamp', action: 'brightness', brightnessPercent: 101 },
    ] })).rejects.toMatchObject({ status: 400 });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it('updates and removes only approved routine identifiers', async () => {
    const { call, sql, transaction } = database();
    const service = new HomeRoutines(sql, owner);
    transaction.mockResolvedValueOnce([[], [routine]]);
    await expect(service.update(id, { name: routine.name, steps: routine.steps })).resolves.toEqual(routine);
    expect(call.mock.calls[1]).toContain(owner);
    expect(call.mock.calls[1]).toContain(id);
    await expect(service.remove('not-an-id')).rejects.toMatchObject({ status: 400 });
    call.mockResolvedValueOnce([{ id }]);
    await expect(service.remove(id)).resolves.toBeUndefined();
    expect(call.mock.calls[2]).toContain(owner);
    expect(call.mock.calls[2]).toContain(id);
    await expect(service.remove(id)).rejects.toMatchObject({ status: 404 });
  });

  it('preflights every target and reminder before dispatch and runs in saved order', async () => {
    const order: string[] = [];
    const deps = {
      prepareDevice: vi.fn(step => { order.push('check ' + step.name); return step; }),
      checkReminder: vi.fn(() => { order.push('check reminder'); }),
      runDevice: vi.fn(async step => { order.push('run ' + step.name); }),
      remind: vi.fn(async () => { order.push('run reminder'); }),
    };
    const signal = new AbortController().signal;
    await expect(runRoutine(routine, deps, signal)).resolves.toMatchObject({ reply: 'I confirmed all 3 steps in Good night.' });
    expect(order).toEqual(['check Desk lamp', 'check reminder', 'check Reading light', 'run Desk lamp', 'run reminder', 'run Reading light']);
    deps.runDevice.mockClear();
    deps.remind.mockClear();
    deps.prepareDevice.mockImplementation(step => { if (step.name === 'Reading light') throw new Error('Unapproved'); return step; });
    await expect(runRoutine(routine, deps, signal)).rejects.toThrow('Unapproved');
    expect(deps.runDevice).not.toHaveBeenCalled();
    expect(deps.remind).not.toHaveBeenCalled();
  });

  it('does not repeat a failed step and reports later steps skipped after interruption', async () => {
    const controller = new AbortController();
    const deps = {
      prepareDevice: vi.fn(step => step),
      runDevice: vi.fn(async () => { controller.abort(); throw new Error('Lost confirmation'); }),
      remind: vi.fn(),
    };
    const result = await runRoutine(routine, deps, controller.signal);
    expect(result.outcomes.map(outcome => outcome.status)).toEqual(['unconfirmed', 'skipped', 'skipped']);
    expect(result.outcomes[1]).toEqual({ kind: 'reminder', target: 'Reminder', action: 'reminder', status: 'skipped' });
    expect(deps.runDevice).toHaveBeenCalledOnce();
    expect(deps.remind).not.toHaveBeenCalled();
  });

  it('resolves exact local reminder times and refuses expired or ambiguous times', () => {
    const step = { kind: 'reminder' as const, text: 'Bring the fixture', day: 'tomorrow' as const, time: '10:00' };
    expect(routineReminderRequest(step, now, 'Europe/London')).toEqual({
      action: 'create', kind: 'reminder', text: step.text, dueAt: Date.parse('2026-12-01T10:00:00Z'),
    });
    expect(() => routineReminderRequest({ ...step, day: 'today' }, now, 'Europe/London')).toThrow(/time has passed/);
    expect(() => routineReminderRequest({ ...step, time: '01:30' }, Date.parse('2026-10-24T12:00:00Z'), 'Europe/London')).toThrow(/unavailable/);
  });
});

describe('smart-home activity', () => {
  it('logs only bounded, owner-scoped outcome fields and redacts reminder text', async () => {
    const { call, sql, transaction } = database();
    const service = new HomeActivity(sql, owner);
    transaction.mockResolvedValueOnce([[], [], []]);
    await service.record({ source: 'routine', action: 'routine run', outcomes: [
      { kind: 'reminder', target: 'Private reminder', action: 'reminder', status: 'confirmed' },
      { kind: 'device', target: 'Desk lamp', action: 'brightness', status: 'unconfirmed' },
    ] });
    const insert = call.mock.calls[1];
    const payload = String(insert.at(-1));
    expect(payload).not.toContain('Private reminder');
    expect(JSON.parse(payload)).toEqual([
      { kind: 'reminder', target: 'Reminder', action: 'reminder', status: 'confirmed' },
      { kind: 'device', target: 'Desk lamp', action: 'brightness', status: 'unconfirmed' },
    ]);
    expect(insert).toContain(owner);
    expect(call.mock.calls[2]).toContain(100);
    await service.list();
    expect(call.mock.calls[3]).toContain(owner);
    expect(call.mock.calls[3]).toContain(100);
  });
});
