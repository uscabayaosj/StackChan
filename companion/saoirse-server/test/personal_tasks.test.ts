import type { NeonQueryFunction } from '@neondatabase/serverless';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PersonalTasks, readPersonalReminderTick } from '../src/personal_tasks.js';

const now = Date.parse('2026-11-29T12:00:00Z');
const owner = 'test-owner';
const id = '25732c42-7b4b-42d2-8f15-617ff10007bb';
const tick = { id, step: 0 };
const minute = 60_000;
const day = 24 * 60 * minute;

function setup() {
  const transaction = vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[][]>>();
  const sql = Object.assign(vi.fn<(...args: unknown[]) => Promise<Record<string, unknown>[]>>().mockResolvedValue([]), { transaction });
  const schedule = vi.fn(async () => {});
  const remind = vi.fn(async () => true);
  const tasks = new PersonalTasks(sql as unknown as NeonQueryFunction<false, false>, owner, schedule, remind);
  return { sql, transaction, schedule, remind, tasks };
}

function reminder(dueAt = now - minute, state = 'scheduled') {
  return { id, text: 'Take the adapter', dueAt, createdAt: now - day, state, claimedAt: null };
}

describe('durable personal items', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); });
  afterEach(() => vi.useRealTimers());

  it('only reads the requested personal data for voice and applies the brief limit after filtering', async () => {
    const { sql, transaction, tasks } = setup();
    sql.mockResolvedValueOnce([{ id, text: 'Pick up batteries', createdAt: now, updatedAt: now }]);
    expect((await tasks.latestNotes())[0].text).toBe('Pick up batteries');
    const note = (sql.mock.calls[0][0] as string[]).join('?');
    expect(note).toContain('FROM companion_notes WHERE owner = ?');
    expect(note).toContain('LIMIT 2');
    sql.mockResolvedValueOnce([{ ...reminder(now, 'sending'), claimedAt: now }, reminder(now - minute, 'reminded')]);
    expect((await tasks.pendingReminders(2)).map(item => item.status)).toEqual(['scheduled', 'reminded']);
    await tasks.pendingReminders(8);
    expect(sql).toHaveBeenCalledTimes(3);
    expect(transaction).not.toHaveBeenCalled();
    for (const [index, limit] of [[1, 2], [2, 8]]) {
      const [query, ...bindings] = sql.mock.calls[index];
      const statement = (query as string[]).join('?');
      expect(statement).toContain('FROM companion_reminders WHERE owner = ?');
      expect(statement).not.toContain('companion_notes');
      expect(bindings).toEqual([owner, now - 15 * minute, now - 30_000, limit]);
    }
  });

  it('saves notes under the owner without scheduling and refuses invalid input', async () => {
    const { sql, transaction, schedule, tasks } = setup();
    transaction.mockResolvedValueOnce([[], [{ id }]]);
    await expect(tasks.create({ kind: 'note', text: ' Bring batteries\nAnd a charger ' })).resolves.toMatchObject({
      text: 'Bring batteries\nAnd a charger', createdAt: now, updatedAt: now,
    });
    expect(sql.mock.calls[0]).toContain('saoirse-personal:' + owner);
    expect(sql.mock.calls[1]).toContain(owner);
    expect(schedule).not.toHaveBeenCalled();
    await expect(tasks.create({ kind: 'note', text: 'bad\0note' })).rejects.toMatchObject({ status: 400 });
    await expect(tasks.create({ kind: 'reminder', text: 'Past', dueAt: now })).rejects.toMatchObject({ status: 400 });
    expect(transaction).toHaveBeenCalledOnce();
  });

  it('schedules a reminder through bounded queue steps and requeues before it is due', async () => {
    const { sql, transaction, schedule, remind, tasks } = setup();
    const distantDue = now + 30 * day;
    transaction.mockResolvedValueOnce([[], [{ id }]]);
    const created = await tasks.create({ kind: 'reminder', text: 'Renew permit', dueAt: distantDue });
    expect(created).toMatchObject({ dueAt: distantDue, status: 'scheduled' });
    expect(schedule).toHaveBeenCalledWith({ id: created.id, step: 0 }, 6 * 86_400, now + 6 * day + 15 * minute);
    sql.mockResolvedValueOnce([reminder(distantDue)]);
    await tasks.check(tick);
    expect(schedule).toHaveBeenLastCalledWith({ id, step: 1 }, 6 * 86_400, now + 6 * day + 15 * minute);
    expect(remind).not.toHaveBeenCalled();
  });

  it('only delivers from the worker that claims the due reminder', async () => {
    const { sql, remind, tasks } = setup();
    sql.mockResolvedValueOnce([reminder()]).mockResolvedValueOnce([reminder()])
      .mockResolvedValueOnce([{ id }]).mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    await Promise.all([tasks.check(tick), tasks.check(tick)]);
    expect(remind).toHaveBeenCalledOnce();
    expect(remind).toHaveBeenCalledWith({ id, expiresAt: now + 14 * minute });
    expect(sql.mock.calls[4]).toContain('reminded');
    expect(sql.mock.calls.every(call => call.includes(owner))).toBe(true);
  });

  it('leaves completed or cancelled reminders alone and expires late alerts', async () => {
    const { sql, remind, schedule, tasks } = setup();
    sql.mockResolvedValueOnce([reminder(now - minute, 'completed')]);
    sql.mockResolvedValueOnce([reminder(now - minute, 'cancelled')]);
    sql.mockResolvedValueOnce([reminder(now - 16 * minute)]);
    await tasks.check(tick);
    await tasks.check(tick);
    await tasks.check(tick);
    expect(sql.mock.calls[3][0]).toEqual(expect.arrayContaining([expect.stringContaining("SET state = 'failed'")]));
    expect(remind).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
    expect(readPersonalReminderTick({ id, step: 18 })).toBeUndefined();
  });

  it('uses the existing delivery queue for a new follow-up and marks its state against the due time', async () => {
    const { sql, transaction, schedule, tasks } = setup();
    const dueAt = now + minute;
    transaction.mockResolvedValueOnce([[], [{ id }]]);
    const item = await tasks.create({ kind: 'follow-up', text: 'Chase the invoice', dueAt });
    expect(item).toMatchObject({ dueAt, status: 'pending' });
    expect(sql.mock.calls[1]).toContain(true);
    expect(schedule).toHaveBeenCalledWith({ id: item.id, step: 0 }, 60, dueAt + 15 * minute);
    sql.mockResolvedValueOnce([
      reminder(dueAt), reminder(now - minute, 'reminded'),
      { ...reminder(now - minute, 'completed'), completedAt: now },
    ]);
    expect((await tasks.listFollowUps()).map(row => row.status)).toEqual(['pending', 'overdue', 'completed']);
  });

  it('only completes an unambiguous follow-up by voice and skips a later delivery once complete', async () => {
    const { sql, remind, tasks } = setup();
    sql.mockResolvedValueOnce([{ matchCount: 2 }]);
    await expect(tasks.completeFollowUpByName('Take the adapter')).rejects.toMatchObject({ status: 409 });
    expect(sql.mock.calls[0]).toContain('take the adapter');
    expect((sql.mock.calls[0][0] as string[]).join('?')).toContain('(SELECT count(*) FROM matches) = 1');
    const complete = { ...reminder(now + minute, 'completed'), followUp: true, completedAt: now };
    sql.mockResolvedValueOnce([{ ...complete, matchCount: 1 }]);
    await expect(tasks.completeFollowUpByName('Take the adapter.')).resolves.toMatchObject({ status: 'completed', completedAt: now });
    sql.mockResolvedValueOnce([complete]);
    await tasks.check(tick);
    expect(remind).not.toHaveBeenCalled();
  });

  it('allows an existing completed follow-up to be read back after completing it by ID', async () => {
    const { sql, tasks } = setup();
    sql.mockResolvedValueOnce([{ ...reminder(now + minute, 'completed'), completedAt: now - 1 }]);
    await expect(tasks.completeFollowUp(id)).resolves.toMatchObject({ id, status: 'completed', completedAt: now - 1 });
  });

  it('preserves a queued reminder when the spoken confirmation is interrupted', async () => {
    const { sql, transaction, schedule, tasks } = setup();
    transaction.mockResolvedValueOnce([[], [{ id }]]);
    const controller = new AbortController();
    schedule.mockImplementationOnce(async () => { controller.abort(); });
    const input = { kind: 'reminder', text: 'Adapter', dueAt: now + minute };
    const saved = await tasks.create(input, controller.signal);
    expect(saved).toMatchObject({ status: 'scheduled' });
    expect(sql.mock.calls).toHaveLength(2);
    sql.mockResolvedValueOnce([{ ...reminder(input.dueAt), id: saved.id, text: input.text, createdAt: now }]);
    await expect(tasks.create(input)).resolves.toEqual(saved);
    expect(sql.mock.calls[2]).toContain(saved.id);
    expect(transaction).toHaveBeenCalledOnce();
    expect(schedule).toHaveBeenCalledOnce();
  });

  it('checks the current state before reusing a recently queued reminder', async () => {
    const { sql, transaction, schedule, tasks } = setup();
    const input = { kind: 'reminder', text: 'Adapter', dueAt: now + minute };
    transaction.mockResolvedValue([[], [{ id }]]);
    const saved = await tasks.create(input);
    sql.mockResolvedValueOnce([{ ...reminder(input.dueAt, 'cancelled'), id: saved.id, text: input.text }]);
    const replacement = await tasks.create(input);
    expect(replacement.id).not.toBe(saved.id);
    expect(schedule).toHaveBeenCalledTimes(2);
  });

  it('does not enqueue a draft aborted while reserving its database row', async () => {
    const { sql, transaction, schedule, tasks } = setup();
    const controller = new AbortController();
    transaction.mockImplementationOnce(async () => { controller.abort(); return [[], [{ id }]]; });
    await expect(tasks.create({ kind: 'reminder', text: 'Adapter', dueAt: now + minute }, controller.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(schedule).not.toHaveBeenCalled();
    expect(sql.mock.calls[2][0]).toEqual(expect.arrayContaining([expect.stringContaining("SET state = 'failed'")]));
  });

  it('marks a rejected queue send as failed and does not acknowledge creation', async () => {
    const { sql, transaction, schedule, tasks } = setup();
    transaction.mockResolvedValueOnce([[], [{ id }]]);
    schedule.mockRejectedValueOnce(new Error('queue unavailable'));
    await expect(tasks.create({ kind: 'reminder', text: 'Adapter', dueAt: now + minute }))
      .rejects.toMatchObject({ status: 503 });
    expect(sql.mock.calls[2][0]).toEqual(expect.arrayContaining([expect.stringContaining("SET state = 'failed'")]));
  });

  it('edits notes, completes reminders and reports an in-progress send before deletion', async () => {
    const { sql, tasks } = setup();
    const changed = { id, text: 'Bring a spare battery', createdAt: now - day, updatedAt: now };
    sql.mockResolvedValueOnce([changed]);
    await expect(tasks.update(id, { text: 'Bring a spare battery' })).resolves.toEqual(changed);
    sql.mockResolvedValueOnce([reminder(now - minute, 'completed')]);
    await expect(tasks.update(id, { status: 'completed' })).resolves.toMatchObject({ status: 'completed' });
    sql.mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...reminder(now - minute, 'sending'), claimedAt: now }]);
    await expect(tasks.remove(id)).rejects.toMatchObject({ status: 409 });
    expect(sql.mock.calls.every(call => call.includes(owner))).toBe(true);
  });
});
