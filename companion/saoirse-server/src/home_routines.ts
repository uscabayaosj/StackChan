import { randomUUID } from 'node:crypto';
import { Temporal } from '@js-temporal/polyfill';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { validWatchId } from './bus_watch.js';
import { RequestError } from './companion.js';
import type { HomeActivityOutcome } from './home_activity.js';
import type { HomeDeviceAction } from './home_control.js';
import type { PersonalRequest } from './personal_request.js';
import { MAX_PERSONAL_TEXT } from './personal_tasks.js';

const maxRoutines = 32;
const maxSteps = 8;
const maxName = 60;
const voiceName = /^[\p{L}\p{N}][\p{L}\p{M}\p{N} ’'-]*$/u;
const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const unsafeText = /[\u0000-\u001f\u007f-\u009f]/;

export type HomeDeviceStep = HomeDeviceAction & { kind: 'device' };
export type HomeReminderStep = { kind: 'reminder'; text: string; day: 'today' | 'tomorrow'; time: string };
export type HomeRoutineStep = HomeDeviceStep | HomeReminderStep;
export type HomeRoutine = { id: string; name: string; steps: HomeRoutineStep[]; createdAt: number; updatedAt: number };
export type HomeRoutineResult = { reply: string; outcomes: HomeActivityOutcome[] };

function nameKey(name: string): string {
  return name.normalize('NFC').trim().replace(/\s+/g, ' ').replaceAll('’', "'").toLowerCase();
}

export function parseRoutineRequest(text: string): string | undefined {
  const words = text.trim()
    .replace(/^(?:okay[,.! ]+)?(?:(?:hi|hey)[, ]+)?(?:saoirse|stack[ -]?(?:chan|chen))[,.! ]+/i, '')
    .replace(/^(?:(?:okay|ok|please)[,. ]+)?(?:(?:can|could|would) you\s+)?(?:please[, ]+)?/i, '')
    .replace(/[.!?]+$/, '').replace(/,\s*please$/i, '');
  const name = /^(?:run|start) (?:the )?routine[:, ]+(.+)$/i.exec(words)?.[1].trim();
  if (name && name.length <= maxName && voiceName.test(name.normalize('NFC'))) return name;
}

function readRoutine(input: Record<string, unknown>): Pick<HomeRoutine, 'name' | 'steps'> {
  const name = typeof input.name === 'string' ? input.name.normalize('NFC').trim().replace(/ +/g, ' ') : '';
  if (!name || name.length > maxName || !voiceName.test(name)) {
    throw new RequestError(400, 'Give the routine a short name with letters or numbers.');
  }
  if (!Array.isArray(input.steps) || !input.steps.length || input.steps.length > maxSteps) {
    throw new RequestError(400, 'Use between one and eight steps in a routine.');
  }
  const steps = input.steps.map((step: unknown): HomeRoutineStep => {
    if (!step || typeof step !== 'object' || !('kind' in step)) throw new RequestError(400, 'Choose a routine step.');
    if (step.kind === 'device' && 'name' in step && 'action' in step) {
      const name = typeof step.name === 'string' ? step.name.trim() : '';
      if (!name || name.length > maxName || unsafeText.test(name)) throw new RequestError(400, 'Choose an approved device.');
      const { action } = step;
      if (action === 'on' || action === 'off') return { kind: 'device', name, action };
      if (action === 'brightness' && 'brightnessPercent' in step && typeof step.brightnessPercent === 'number' &&
          Number.isInteger(step.brightnessPercent) && step.brightnessPercent >= 0 && step.brightnessPercent <= 100) {
        return { kind: 'device', name, action, brightnessPercent: step.brightnessPercent };
      }
      throw new RequestError(400, 'Choose on, off or a whole-number brightness from 0 to 100.');
    }
    if (step.kind === 'reminder' && 'text' in step && 'day' in step && 'time' in step) {
      const text = typeof step.text === 'string' ? step.text.trim() : '';
      if (text && text.length <= MAX_PERSONAL_TEXT && !unsafeText.test(text) &&
          (step.day === 'today' || step.day === 'tomorrow') && typeof step.time === 'string' && clock.test(step.time)) {
        return { kind: 'reminder', text, day: step.day, time: step.time };
      }
      throw new RequestError(400, 'Choose today or tomorrow, a valid time, and what to remember.');
    }
    throw new RequestError(400, 'Choose a device action or a reminder.');
  });
  return { name, steps };
}

function routineId(value: unknown): string {
  if (!validWatchId(value)) throw new RequestError(400, 'Choose a saved routine.');
  return value;
}

export class HomeRoutines {
  constructor(private readonly sql: NeonQueryFunction<false, false>, private readonly owner: string) {}

  private limitLock() {
    return this.sql`SELECT pg_advisory_xact_lock(hashtextextended(${'saoirse-home-routines:' + this.owner}, 0))`;
  }

  async list(): Promise<HomeRoutine[]> {
    return await this.sql`SELECT id, name, steps, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"
      FROM companion_home_routines WHERE owner = ${this.owner} ORDER BY name_key, id LIMIT ${maxRoutines}` as HomeRoutine[];
  }

  async get(value: unknown): Promise<HomeRoutine | undefined> {
    const [routine] = await this.sql`SELECT id, name, steps, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"
      FROM companion_home_routines WHERE owner = ${this.owner} AND id = ${routineId(value)}`;
    return routine as HomeRoutine | undefined;
  }

  async find(name: string): Promise<HomeRoutine | undefined> {
    const [routine] = await this.sql`SELECT id, name, steps, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"
      FROM companion_home_routines WHERE owner = ${this.owner} AND name_key = ${nameKey(name)}`;
    return routine as HomeRoutine | undefined;
  }

  async create(input: Record<string, unknown>): Promise<HomeRoutine> {
    const { name, steps } = readRoutine(input);
    const id = randomUUID();
    const now = Date.now();
    const sql = this.sql;
    const [, [routine]] = await sql.transaction([
      this.limitLock(),
      sql`INSERT INTO companion_home_routines (owner, id, name, name_key, steps, created_at, updated_at)
        SELECT ${this.owner}, ${id}, ${name}, ${nameKey(name)}, ${JSON.stringify(steps)}::jsonb, ${now}, ${now}
        WHERE (SELECT count(*) FROM companion_home_routines WHERE owner = ${this.owner}) < ${maxRoutines}
        ON CONFLICT (owner, name_key) DO NOTHING
        RETURNING id, name, steps, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"`,
    ]);
    if (!routine) throw new RequestError(409, 'That routine name is in use or your saved routine list is full.');
    return routine as HomeRoutine;
  }

  async update(value: unknown, input: Record<string, unknown>): Promise<HomeRoutine> {
    const id = routineId(value);
    const { name, steps } = readRoutine(input);
    const key = nameKey(name);
    const sql = this.sql;
    const [, [routine]] = await sql.transaction([
      this.limitLock(),
      sql`UPDATE companion_home_routines SET name = ${name}, name_key = ${key}, steps = ${JSON.stringify(steps)}::jsonb,
        updated_at = ${Date.now()} WHERE owner = ${this.owner} AND id = ${id}
        AND NOT EXISTS (SELECT 1 FROM companion_home_routines WHERE owner = ${this.owner} AND name_key = ${key} AND id <> ${id})
        RETURNING id, name, steps, created_at::float8 AS "createdAt", updated_at::float8 AS "updatedAt"`,
    ]);
    if (routine) return routine as HomeRoutine;
    if (!await this.get(id)) throw new RequestError(404, 'That saved routine is no longer available.');
    throw new RequestError(409, 'That routine name is already in use.');
  }

  async remove(value: unknown): Promise<void> {
    const [routine] = await this.sql`DELETE FROM companion_home_routines
      WHERE owner = ${this.owner} AND id = ${routineId(value)} RETURNING id`;
    if (!routine) throw new RequestError(404, 'That saved routine is no longer available.');
  }
}

export function routineReminderRequest(step: HomeReminderStep, now: number, zone: string):
  Extract<PersonalRequest, { action: 'create'; kind: 'reminder' }> {
  try {
    const day = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();
    const date = step.day === 'tomorrow' ? day.add({ days: 1 }) : day;
    const dueAt = date.toPlainDateTime(step.time).toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds;
    if (dueAt > now) return { action: 'create', kind: 'reminder', text: step.text, dueAt };
  } catch { /* Local time is invalid or ambiguous for this day. */ }
  throw new RequestError(400, 'The reminder time has passed or is unavailable on that day. Change the routine time.');
}

type RoutineActions<Device extends { name: string }> = {
  prepareDevice(step: HomeDeviceStep): Device;
  runDevice(device: Device, signal: AbortSignal): Promise<unknown>;
  checkReminder?(step: HomeReminderStep): void;
  remind(step: HomeReminderStep, signal: AbortSignal): Promise<unknown>;
};

export async function runRoutine<Device extends { name: string }>(routine: HomeRoutine, actions: RoutineActions<Device>,
  signal: AbortSignal): Promise<HomeRoutineResult> {
  signal.throwIfAborted();
  const planned = routine.steps.map(step => {
    if (step.kind === 'device') return { kind: 'device' as const, step, device: actions.prepareDevice(step) };
    actions.checkReminder?.(step);
    return { kind: 'reminder' as const, step };
  });
  const outcomes: HomeActivityOutcome[] = [];
  for (const item of planned) {
    const outcome: HomeActivityOutcome = item.kind === 'device'
      ? { kind: 'device', target: item.device.name, action: item.step.action, status: 'skipped' }
      : { kind: 'reminder', target: 'Reminder', action: 'reminder', status: 'skipped' };
    if (!signal.aborted) {
      try {
        if (item.kind === 'device') await actions.runDevice(item.device, signal);
        else await actions.remind(item.step, signal);
        outcome.status = 'confirmed';
      } catch {
        outcome.status = 'unconfirmed';
      }
    }
    outcomes.push(outcome);
  }
  const confirmed = outcomes.filter(outcome => outcome.status === 'confirmed').length;
  const reply = confirmed === outcomes.length ? `I confirmed all ${confirmed} steps in ${routine.name}.`
    : `I confirmed ${confirmed} of the ${outcomes.length} steps in ${routine.name}. Check Activity for each result.`;
  return { reply, outcomes };
}
