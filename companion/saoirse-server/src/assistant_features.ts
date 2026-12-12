import { randomUUID } from 'node:crypto';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { RequestError } from './companion.js';
import { validWatchId } from './bus_watch.js';
import { getLeaveRoute, type DirectionsMode, type DirectionsRoute } from './directions.js';
import type { LeaveAppointment } from './icloud_calendar.js';
import type { LiveCard } from './live_cards.js';
import type { ElmsRoadStopLetter } from './transport_request.js';
import type { PersonalItems } from './personal_tasks.js';
import { formatLocalTime } from './clock.js';
import { parseRoomHistory, type RoomHistoryRequest } from './room_history.js';
import { parseRoutineRequest } from './home_routines.js';

type Sql = NeonQueryFunction<false, false>;
type ShortcutAction = { kind: 'bus'; stop: 'C' | 'J' } |
  { kind: 'route'; origin: string; destination: string; mode: DirectionsMode };
export type VoiceShortcut = ShortcutAction & { id: string; name: string };
export type AssistantFeatureResult = { reply: string; card?: LiveCard; busStop?: ElmsRoadStopLetter };
export type AssistantFeatureRequest =
  | { kind: 'shortcut'; name: string }
  | { kind: 'brief'; origin?: string; send: boolean }
  | { kind: 'routine'; name: string }
  | RoomHistoryRequest
  | { kind: 'activity' };
export type MorningBrief = {
  id: string;
  generatedAt: number;
  appointment?: LeaveAppointment;
  departure?: { leaveAt: number; arrivalAt: number; route: DirectionsRoute };
  reminders: { text: string; dueAt: number }[];
  notices: string[];
};
const MAX_SHORTCUTS = 16;
const routeModes = new Set(['walk', 'cycle', 'drive', 'transit']);
const MAX_BRIEF_AGE_MS = 24 * 60 * 60_000;

export function shortcutKey(name: string): string {
  return name.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '').trimEnd();
}

function checkedName(value: unknown): string {
  if (typeof value === 'string') {
    const key = shortcutKey(value);
    if (key.length > 1 && key.length <= 50 && /^[\p{L}\p{N}][\p{L}\p{N} '\u2019-]*$/u.test(key)) {
      return value.trim().replace(/[.!?]+$/, '').trimEnd();
    }
  }
  throw new RequestError(400, 'Give the shortcut a name of two to fifty letters, numbers, or spaces.');
}

function place(value: unknown): string {
  if (typeof value === 'string' && value.trim().length >= 2 && value.length <= 160 &&
      !/[\p{Cc}]/u.test(value) && !/^(?:here|there|near me|(?:my |our )?(?:home|work|(?:current )?location))$/i.test(value.trim())) {
    return value.trim();
  }
  throw new RequestError(400, 'Give a specific station, landmark, or address.');
}

export function readBriefOrigin(input: Record<string, unknown>): string | undefined {
  if (input.origin !== undefined && input.origin !== '') return place(input.origin);
}

export function parseAssistantFeature(text: string): AssistantFeatureRequest | undefined {
  const words = text.trim()
    .replace(/^(?:(?:hi|hey)[,\s]+)?(?:saoirse|stack[ -]*ch(?:an|en))[,.!?:\s-]+/i, '')
    .replace(/^(?:(?:okay|ok|please)[,.\s]+)?(?:(?:can|could|would) you\s+)?/i, '')
    .replace(/[.!?]+$/, '').trim();
  const shortcut = /^(?:run (?:the )?)?shortcut[:, ]+(.{2,50})$/i.exec(words);
  if (shortcut) return { kind: 'shortcut', name: shortcut[1] };
  if (/^(?:my bus|heading home)$/i.test(words)) return { kind: 'shortcut', name: words };
  const brief = /^(?:(send|share)(?: me| my)? (?:the |my )?(?:morning|daily) brief(?:ing)?(?: to my (?:iphone|phone))?|(?:give me |read me |show me )?(?:my |the )?(?:morning|daily) brief(?:ing)?|what should i know today|what(?:[’']s| is) my day like|brief me)(?: from (.{2,160}))?$/i.exec(words);
  if (brief) return { kind: 'brief', send: Boolean(brief[1]), origin: brief[2] };
  const routine = parseRoutineRequest(text);
  if (routine) return { kind: 'routine', name: routine };
  if (/^(?:what did you just do|what have you done|show(?: me)? (?:my |the )?activity log|read(?: me)? (?:my |the )?activity log)$/i.test(words)) {
    return { kind: 'activity' };
  }
  return parseRoomHistory(words);
}

export class AssistantFeatures {
  constructor(private readonly sql: Sql, private readonly owner: string) {}

  async listShortcuts(): Promise<VoiceShortcut[]> {
    const rows = await this.sql`SELECT id, name, action FROM companion_voice_shortcuts
      WHERE owner = ${this.owner} ORDER BY name_key LIMIT ${MAX_SHORTCUTS}`;
    return rows.map(row => ({ ...row.action, id: row.id, name: row.name } as VoiceShortcut));
  }

  async shortcut(name: string): Promise<ShortcutAction | undefined> {
    const key = shortcutKey(name);
    if (key.length < 2 || key.length > 50) return;
    const [row] = await this.sql`SELECT action FROM companion_voice_shortcuts
      WHERE owner = ${this.owner} AND name_key = ${key}`;
    return (row?.action as ShortcutAction | undefined) ?? (key === 'my bus' ? { kind: 'bus', stop: 'C' } : undefined);
  }

  async saveShortcut(input: Record<string, unknown>): Promise<VoiceShortcut> {
    const name = checkedName(input.name), key = shortcutKey(name);
    let action: ShortcutAction;
    if (input.kind === 'bus' && (input.stop === 'C' || input.stop === 'J')) {
      action = { kind: 'bus', stop: input.stop };
    } else if (input.kind === 'route' && typeof input.mode === 'string' && routeModes.has(input.mode)) {
      action = { kind: 'route', origin: place(input.origin), destination: place(input.destination), mode: input.mode as DirectionsMode };
    } else throw new RequestError(400, 'Choose Elms Road Stop C or J, or give a route and a mode of travel.');
    const sql = this.sql;
    const encoded = JSON.stringify(action);
    const id = input.id === undefined ? randomUUID() : input.id;
    if (!validWatchId(id)) throw new RequestError(400, 'Choose a valid shortcut.');
    try {
      if (input.id !== undefined) {
        const [updated] = await sql`UPDATE companion_voice_shortcuts SET name = ${name}, name_key = ${key}, action = ${encoded}::jsonb
          WHERE owner = ${this.owner} AND id = ${id} RETURNING id`;
        if (!updated) throw new RequestError(404, 'That shortcut is no longer available.');
      } else {
        const [, inserted] = await sql.transaction([
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${'saoirse-shortcuts:' + this.owner}, 0))`,
          sql`INSERT INTO companion_voice_shortcuts(owner,id,name,name_key,action)
            SELECT ${this.owner}, ${id}, ${name}, ${key}, ${encoded}::jsonb
            WHERE (SELECT count(*) FROM companion_voice_shortcuts WHERE owner = ${this.owner}) < ${MAX_SHORTCUTS}
            RETURNING id`,
        ]);
        if (!inserted.length) throw new RequestError(409, 'Remove a shortcut before adding another.');
      }
    } catch (error) {
      if ((error as { code?: string })?.code === '23505') throw new RequestError(409, 'A shortcut already has that name.');
      throw error;
    }
    return { ...action, id, name };
  }

  async removeShortcut(id: unknown): Promise<void> {
    if (!validWatchId(id)) throw new RequestError(400, 'Choose a valid shortcut.');
    const [removed] = await this.sql`DELETE FROM companion_voice_shortcuts WHERE owner = ${this.owner} AND id = ${id} RETURNING id`;
    if (!removed) throw new RequestError(404, 'That shortcut is no longer available.');
  }

  async brief(): Promise<MorningBrief | null> {
    const [row] = await this.sql`SELECT brief FROM companion_morning_brief
      WHERE owner = ${this.owner} AND generated_at >= ${Date.now() - MAX_BRIEF_AGE_MS}`;
    return (row?.brief as MorningBrief | undefined) ?? null;
  }

  async briefOrigin(): Promise<string | undefined> {
    const [row] = await this.sql`SELECT origin FROM companion_morning_brief WHERE owner = ${this.owner}`;
    return typeof row?.origin === 'string' ? row.origin : undefined;
  }

  async saveBrief(brief: MorningBrief, origin?: string): Promise<void> {
    await this.sql`INSERT INTO companion_morning_brief(owner, generated_at, origin, brief)
      VALUES (${this.owner}, ${brief.generatedAt}, ${origin ?? null}, ${JSON.stringify(brief)}::jsonb)
      ON CONFLICT (owner) DO UPDATE SET generated_at = excluded.generated_at,
      origin = COALESCE(excluded.origin, companion_morning_brief.origin), brief = excluded.brief
      WHERE companion_morning_brief.generated_at <= excluded.generated_at`;
  }
}

type BriefDeps = {
  appointment?: (now: number, signal: AbortSignal) => Promise<LeaveAppointment | null | undefined>;
  personal: () => Promise<Pick<PersonalItems, 'reminders'>>;
  savedOrigin?: () => Promise<string | undefined>;
  leaveRoute?: typeof getLeaveRoute;
};

export async function makeMorningBrief(deps: BriefDeps, now: number, signal: AbortSignal, origin?: string): Promise<MorningBrief> {
  signal.throwIfAborted();
  const [calendar, personal, start] = await Promise.allSettled([
    deps.appointment?.(now, signal), deps.personal(), origin ?? (deps.appointment && deps.savedOrigin?.()),
  ]);
  signal.throwIfAborted();
  const brief: MorningBrief = { id: randomUUID(), generatedAt: now, reminders: [], notices: [] };
  if (!deps.appointment) brief.notices.push('Connect a calendar to include your next appointment.');
  else if (calendar.status === 'rejected') brief.notices.push('I couldn’t check your calendar just now.');
  else if (!calendar.value) brief.notices.push('I found no upcoming timed appointment in the next two days.');
  else brief.appointment = calendar.value;
  if (personal.status === 'fulfilled') {
    brief.reminders = personal.value.reminders.filter(reminder => reminder.status === 'scheduled' || reminder.status === 'reminded')
      .slice(0, 8).map(({ text, dueAt }) => ({ text, dueAt }));
  } else brief.notices.push('I couldn’t check your saved reminders just now.');
  const { appointment } = brief;
  if (!appointment) return brief;
  if (!appointment.location || /^\s*(?:online|virtual|zoom|teams|video (?:call|meeting)|tbd)\b/i.test(appointment.location) ||
      /\b(?:https?:\/\/|www\.)/i.test(appointment.location)) return brief;
  if (start.status === 'rejected') {
    brief.notices.push('I couldn’t check your saved starting place for travel.');
    return brief;
  }
  if (!start.value) {
    brief.notices.push('Add a starting place in the companion to check travel to your appointment.');
    return brief;
  }
  try {
    const routeSignal = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    const travel = await (deps.leaveRoute ?? getLeaveRoute)(start.value, appointment.location, appointment.startAt, routeSignal);
    signal.throwIfAborted();
    brief.departure = { leaveAt: travel.departureAt, arrivalAt: travel.arrivalAt, route: travel.route };
    if (travel.arrivalAt > appointment.startAt) brief.notices.push('The live route is currently estimated to arrive after the appointment starts.');
    brief.notices.push(...(travel.route.disruptions ?? []).slice(0, 3));
  } catch {
    signal.throwIfAborted();
    brief.notices.push('I couldn’t confirm a live route to your appointment.');
  }
  return brief;
}

export function speakMorningBrief(brief: MorningBrief, zone: string): string {
  const local = (time: number) => formatLocalTime(new Date(time), zone);
  return [
    brief.appointment && `Your next appointment is ${brief.appointment.title} at ${local(brief.appointment.startAt)}.`,
    brief.departure && (brief.departure.leaveAt <= Date.now() + 30_000 ? 'Leave now for the current route.' :
      `Leave by ${local(brief.departure.leaveAt)}. TfL estimates arrival at ${local(brief.departure.arrivalAt)}.`),
    brief.reminders.length ? `You have ${brief.reminders.length} saved reminder${brief.reminders.length === 1 ? '' : 's'} in the brief. The first is ${brief.reminders[0].text}.` : '',
    ...brief.notices.slice(0, 3),
  ].filter(Boolean).join(' ') || 'There are no appointments or reminders in your brief.';
}
