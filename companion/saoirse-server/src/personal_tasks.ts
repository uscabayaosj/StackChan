import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { RequestError } from './companion.js';
import { validWatchId } from './bus_watch.js';

export const PERSONAL_REMINDER_TOPIC = 'saoirse-personal-reminder';
export const MAX_PERSONAL_TEXT = 500;
export const MAX_PERSONAL_REMINDER_DAYS = 90;
const DAY_MS = 86_400_000;
const MAX_DELAY_SECONDS = 6 * 86_400;
const MAX_STEP = Math.ceil(MAX_PERSONAL_REMINDER_DAYS / 6) + 2;
const NOTIFICATION_WINDOW_MS = 15 * 60_000;
const DELIVERY_TIMEOUT_MS = 30_000;
const REMINDER_RETRY_MS = 90_000;
const MAX_NOTES = 200;
const MAX_REMINDERS = 100;

export type PersonalReminderTick = { id: string; step: number };
export type SchedulePersonalReminder = (tick: PersonalReminderTick, delaySeconds: number, expiresAt: number) => Promise<void>;
export type PersonalNote = { id: string; text: string; createdAt: number; updatedAt: number };
export type PersonalReminderStatus = 'scheduled' | 'reminded' | 'completed' | 'cancelled' | 'failed';
export type PersonalReminder = { id: string; text: string; dueAt: number; createdAt: number; status: PersonalReminderStatus };
export type FollowUp = {
  id: string; text: string; dueAt: number; createdAt: number;
  status: 'pending' | 'overdue' | 'completed'; completedAt?: number;
};
export type PersonalItems = { notes: PersonalNote[]; reminders: PersonalReminder[] };
export type PersonalItem = PersonalNote | PersonalReminder;
type StoredReminder = Omit<PersonalReminder, 'status'> & {
  state: PersonalReminderStatus | 'sending';
  claimedAt: number | null;
  followUp?: boolean;
  completedAt?: number | null;
};

export function readPersonalReminderTick(value: unknown): PersonalReminderTick | undefined {
  if (typeof value !== 'object' || value === null || !('id' in value) || !('step' in value)) return;
  if (validWatchId(value.id) && typeof value.step === 'number' && Number.isInteger(value.step) &&
      value.step >= 0 && value.step <= MAX_STEP) return { id: value.id, step: value.step };
}

function itemId(value: unknown): string {
  if (!validWatchId(value)) throw new RequestError(400, 'Choose a valid note or reminder.');
  return value;
}

function itemText(value: unknown): string {
  if (typeof value === 'string') {
    const text = value.trim();
    // Preserve line breaks and tabs in typed notes, while excluding input Postgres or speech cannot use.
    if (text && text.length <= MAX_PERSONAL_TEXT && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text)) return text;
  }
  throw new RequestError(400, `Enter between 1 and ${MAX_PERSONAL_TEXT} characters.`);
}

function reminderView(row: StoredReminder, now: number): PersonalReminder {
  const { id, text, dueAt, createdAt, state, claimedAt } = row;
  const overdue = now >= dueAt + NOTIFICATION_WINDOW_MS;
  const status = state === 'sending' ? ((claimedAt ?? 0) <= now - DELIVERY_TIMEOUT_MS ? 'failed' : 'scheduled')
    : state === 'scheduled' && overdue ? 'failed' : state;
  return { id, text, dueAt, createdAt, status };
}

function followUpView(row: Pick<StoredReminder, 'id' | 'text' | 'dueAt' | 'createdAt' | 'state' | 'completedAt'>, now: number): FollowUp {
  const { id, text, dueAt, createdAt, state, completedAt } = row;
  const status = state === 'completed' ? 'completed' : dueAt <= now ? 'overdue' : 'pending';
  return { id, text, dueAt, createdAt, status, ...(completedAt == null ? {} : { completedAt }) };
}

function delayFor(dueAt: number, now: number): number {
  return Math.min(MAX_DELAY_SECONDS, Math.max(0, Math.ceil((dueAt - now) / 1000)));
}

export class PersonalTasks {
  private recentReminder?: Pick<PersonalReminder, 'id' | 'dueAt' | 'createdAt'>;

  constructor(
    private readonly sql: NeonQueryFunction<false, false>,
    private readonly owner: string,
    private readonly schedule?: SchedulePersonalReminder,
    private readonly remind?: (notice: { id: string; expiresAt: number }) => Promise<boolean>,
  ) {}

  private async reminder(id: string): Promise<StoredReminder | undefined> {
    const [row] = await this.sql`SELECT id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt",
      state, claimed_at::float8 AS "claimedAt", follow_up AS "followUp", completed_at::float8 AS "completedAt"
      FROM companion_reminders WHERE owner = ${this.owner} AND id = ${id}`;
    return row as StoredReminder | undefined;
  }

  async list(): Promise<PersonalItems> {
    const sql = this.sql;
    const [notes, reminders] = await sql.transaction([
      sql`SELECT id, text, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"
        FROM companion_notes WHERE owner = ${this.owner} ORDER BY updated_at DESC, id LIMIT ${MAX_NOTES}`,
      sql`SELECT id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt",
        state, claimed_at::float8 AS "claimedAt" FROM companion_reminders WHERE owner = ${this.owner}
        ORDER BY (state IN ('scheduled','sending')) DESC, due_at ASC, id LIMIT ${MAX_REMINDERS}`,
    ]);
    const now = Date.now();
    return { notes: notes as PersonalNote[], reminders: (reminders as StoredReminder[]).map(row => reminderView(row, now)) };
  }

  // Voice reads one item and uses the second only to indicate there are more.
  async latestNotes(): Promise<PersonalNote[]> {
    const rows = await this.sql`SELECT id, text, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"
      FROM companion_notes WHERE owner = ${this.owner} ORDER BY updated_at DESC, id LIMIT 2`;
    return rows as PersonalNote[];
  }

  async pendingReminders(limit: 2 | 8): Promise<PersonalReminder[]> {
    const now = Date.now();
    // Apply reminderView's delivery windows before LIMIT so failed jobs cannot displace live ones.
    const rows = await this.sql`SELECT id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt",
      state, claimed_at::float8 AS "claimedAt" FROM companion_reminders WHERE owner = ${this.owner}
        AND ((state = 'scheduled' AND due_at > ${now - NOTIFICATION_WINDOW_MS})
          OR (state = 'sending' AND claimed_at > ${now - DELIVERY_TIMEOUT_MS})
          OR state = 'reminded')
      ORDER BY (state IN ('scheduled','sending')) DESC, due_at ASC, id LIMIT ${limit}`;
    return (rows as StoredReminder[]).map(row => reminderView(row, now));
  }

  private itemLimitLock() {
    return this.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'saoirse-personal:' + this.owner}, 0))`;
  }

  async listFollowUps(): Promise<FollowUp[]> {
    const rows = await this.sql`SELECT id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt",
        state, completed_at::float8 AS "completedAt"
      FROM companion_reminders WHERE owner = ${this.owner} AND follow_up AND state <> 'cancelled'
      ORDER BY (state = 'completed'), due_at, id LIMIT ${MAX_REMINDERS}`;
    const now = Date.now();
    return rows.map(row => followUpView(row as StoredReminder, now));
  }

  async completeFollowUp(rawId: unknown): Promise<FollowUp> {
    const id = itemId(rawId);
    const now = Date.now();
    const [updated] = await this.sql`UPDATE companion_reminders
      SET state = 'completed', completed_at = coalesce(completed_at, ${now})
      WHERE owner = ${this.owner} AND id = ${id} AND follow_up AND state <> 'cancelled'
        AND (state <> 'sending' OR claimed_at <= ${now - DELIVERY_TIMEOUT_MS})
      RETURNING id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt",
        state, completed_at::float8 AS "completedAt"`;
    if (updated) return followUpView(updated as StoredReminder, now);
    const existing = await this.reminder(id);
    if (existing?.followUp && existing.state === 'sending') {
      throw new RequestError(409, 'The reminder is being sent. Try completing the follow-up again in a moment.');
    }
    throw new RequestError(404, 'That follow-up is no longer available.');
  }

  async completeFollowUpByName(name: string): Promise<FollowUp> {
    const title = itemText(name).toLowerCase().replace(/[.!?]+$/, '').replace(/\s+/g, ' ').trimEnd();
    if (!title) throw new RequestError(400, 'Say the full name of the follow-up you finished.');
    const now = Date.now();
    const [row] = await this.sql`WITH matches AS MATERIALIZED (
      SELECT id FROM companion_reminders WHERE owner = ${this.owner} AND follow_up
        AND state NOT IN ('completed', 'cancelled')
        AND rtrim(regexp_replace(rtrim(lower(text), '.!?'), '[[:space:]]+', ' ', 'g')) = ${title}
      LIMIT 2
    ), changed AS (
      UPDATE companion_reminders SET state = 'completed', completed_at = ${now}
      WHERE owner = ${this.owner} AND follow_up AND id IN (SELECT id FROM matches)
        AND (SELECT count(*) FROM matches) = 1 AND state NOT IN ('completed', 'cancelled')
        AND (state <> 'sending' OR claimed_at <= ${now - DELIVERY_TIMEOUT_MS})
      RETURNING id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt",
        state, completed_at::float8 AS "completedAt"
    )
    SELECT changed.*, match_count AS "matchCount"
    FROM (SELECT count(*)::integer AS match_count FROM matches) AS summary LEFT JOIN changed ON true`;
    if (row?.id) return followUpView(row as StoredReminder, now);
    if (row?.matchCount === 2) throw new RequestError(409, 'More than one open follow-up has that name. Choose the right one in the companion app.');
    if (row?.matchCount === 1) throw new RequestError(409, 'That follow-up is being updated. Check the companion app and try again.');
    throw new RequestError(404, 'I couldn’t match that name to an open follow-up.');
  }

  async create(input: Record<string, unknown> & { kind: 'follow-up' }, signal?: AbortSignal): Promise<FollowUp>;
  async create(input: Record<string, unknown>, signal?: AbortSignal): Promise<PersonalItem | FollowUp>;
  async create(input: Record<string, unknown>, signal?: AbortSignal): Promise<PersonalItem | FollowUp> {
    const { kind } = input;
    if (kind !== 'note' && kind !== 'reminder' && kind !== 'follow-up') throw new RequestError(400, 'Choose a note, a reminder or a follow-up.');
    const isFollowUp = kind === 'follow-up';
    const text = itemText(input.text);
    const sql = this.sql;
    const id = randomUUID();
    const createdAt = Date.now();
    signal?.throwIfAborted();
    if (kind === 'note') {
      const [, rows] = await sql.transaction([
        this.itemLimitLock(),
        sql`INSERT INTO companion_notes (owner, id, text, created_at, updated_at)
          SELECT ${this.owner}, ${id}, ${text}, ${createdAt}, ${createdAt}
          WHERE (SELECT count(*) FROM companion_notes WHERE owner = ${this.owner}) < ${MAX_NOTES}
          RETURNING id`,
      ]);
      if (!rows.length) throw new RequestError(409, 'Your notes are full. Remove a note to add another.');
      return { id, text, createdAt, updatedAt: createdAt };
    }

    const { dueAt } = input;
    if (typeof dueAt !== 'number' || !Number.isSafeInteger(dueAt) || dueAt <= createdAt ||
        dueAt > createdAt + MAX_PERSONAL_REMINDER_DAYS * DAY_MS) {
      throw new RequestError(400, `Choose a future reminder time within ${MAX_PERSONAL_REMINDER_DAYS} days.`);
    }
    const schedule = this.schedule;
    if (!schedule) throw new RequestError(503, 'Reminder scheduling is unavailable on this relay.');
    const recent = this.recentReminder;
    if (recent?.dueAt === dueAt && createdAt - recent.createdAt < REMINDER_RETRY_MS) {
      const existing = await this.reminder(recent.id);
      signal?.throwIfAborted();
      if (existing?.state === 'scheduled' && !!existing.followUp === isFollowUp && existing.text === text && existing.dueAt === dueAt) {
        return isFollowUp ? followUpView(existing, createdAt) : reminderView(existing, createdAt);
      }
    }
    const [, rows] = await sql.transaction([
      this.itemLimitLock(),
      sql`INSERT INTO companion_reminders (owner, id, text, created_at, due_at, state, follow_up)
        SELECT ${this.owner}, ${id}, ${text}, ${createdAt}, ${dueAt}, 'scheduled', ${isFollowUp}
        WHERE (SELECT count(*) FROM companion_reminders WHERE owner = ${this.owner}) < ${MAX_REMINDERS}
        RETURNING id`,
    ]);
    if (!rows.length) throw new RequestError(409, 'Your reminders are full. Remove a reminder to add another.');
    try {
      signal?.throwIfAborted();
      const now = Date.now();
      const delay = Math.max(5, delayFor(dueAt, now));
      await schedule({ id, step: 0 }, delay, now + delay * 1000 + NOTIFICATION_WINDOW_MS);
    } catch {
      await sql`UPDATE companion_reminders SET state = 'failed'
        WHERE owner = ${this.owner} AND id = ${id} AND state = 'scheduled'`;
      signal?.throwIfAborted();
      throw new RequestError(503, 'I couldn’t schedule that reminder. Check your reminders before trying again.');
    }
    // A barge-in can stop the confirmation audio after the queue accepted the reminder.
    this.recentReminder = { id, dueAt, createdAt };
    if (isFollowUp) return followUpView({ id, text, dueAt, createdAt, state: 'scheduled' }, createdAt);
    return { id, text, dueAt, createdAt, status: 'scheduled' };
  }

  async update(rawId: unknown, input: Record<string, unknown>): Promise<PersonalItem> {
    const id = itemId(rawId);
    const now = Date.now();
    const sql = this.sql;
    if (Object.hasOwn(input, 'text') && !Object.hasOwn(input, 'status')) {
      const [note] = await sql`UPDATE companion_notes SET text = ${itemText(input.text)}, updated_at = ${now}
        WHERE owner = ${this.owner} AND id = ${id}
        RETURNING id, text, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"`;
      if (!note) throw new RequestError(404, 'That note is no longer available.');
      return note as PersonalNote;
    }
    if (Object.hasOwn(input, 'text') || (input.status !== 'completed' && input.status !== 'cancelled')) {
      throw new RequestError(400, 'Choose what to change about that note or reminder.');
    }
    const [reminder] = await sql`UPDATE companion_reminders SET state = ${input.status},
      completed_at = CASE WHEN follow_up AND ${input.status} = 'completed' THEN coalesce(completed_at, ${now}) ELSE completed_at END
      WHERE owner = ${this.owner} AND id = ${id}
      AND (state <> 'sending' OR claimed_at <= ${now - DELIVERY_TIMEOUT_MS})
      AND (state NOT IN ('completed','cancelled') OR state = ${input.status})
      AND (${input.status} <> 'cancelled' OR state IN ('scheduled','cancelled'))
      RETURNING id, text, due_at::float8 AS "dueAt", created_at::float8 AS "createdAt", state, claimed_at::float8 AS "claimedAt"`;
    if (!reminder) {
      if (!await this.reminder(id)) throw new RequestError(404, 'That reminder is no longer available.');
      throw new RequestError(409, 'That reminder can no longer be changed this way.');
    }
    return reminderView(reminder as StoredReminder, now);
  }

  async remove(rawId: unknown): Promise<void> {
    const id = itemId(rawId);
    const sql = this.sql;
    const [note] = await sql`DELETE FROM companion_notes WHERE owner = ${this.owner} AND id = ${id} RETURNING id`;
    if (note) return;
    const [reminder] = await sql`DELETE FROM companion_reminders WHERE owner = ${this.owner} AND id = ${id}
      AND (state <> 'sending' OR claimed_at <= ${Date.now() - DELIVERY_TIMEOUT_MS}) RETURNING id`;
    if (!reminder) {
      if (await this.reminder(id)) throw new RequestError(409, 'That reminder is being sent. Try again in a moment.');
      throw new RequestError(404, 'That note or reminder is no longer available.');
    }
  }

  async check(tick: PersonalReminderTick): Promise<void> {
    const row = await this.reminder(tick.id);
    if (!row || row.state !== 'scheduled') return;
    const now = Date.now();
    const expiresAt = row.dueAt + NOTIFICATION_WINDOW_MS;
    if (now < row.dueAt) {
      if (!this.schedule || tick.step >= MAX_STEP) throw new Error('Reminder continuation unavailable');
      const delay = delayFor(row.dueAt, now);
      await this.schedule({ id: row.id, step: tick.step + 1 }, delay, now + delay * 1000 + NOTIFICATION_WINDOW_MS);
      return;
    }
    const sql = this.sql;
    if (now >= expiresAt) {
      await sql`UPDATE companion_reminders SET state = 'failed'
        WHERE owner = ${this.owner} AND id = ${row.id} AND state = 'scheduled'`;
      return;
    }
    const [claimed] = await sql`UPDATE companion_reminders SET state = 'sending', claimed_at = ${now}
      WHERE owner = ${this.owner} AND id = ${row.id} AND state = 'scheduled' AND due_at <= ${now} RETURNING id`;
    if (!claimed) return;
    const sent = await this.remind?.({ id: row.id, expiresAt }).catch(() => false);
    await sql`UPDATE companion_reminders SET state = ${sent ? 'reminded' : 'failed'}
      WHERE owner = ${this.owner} AND id = ${row.id} AND state = 'sending'`;
  }
}
