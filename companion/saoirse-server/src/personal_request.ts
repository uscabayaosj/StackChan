import { Temporal } from '@js-temporal/polyfill';
import { localHourMinute, spokenTime } from './clock.js';
import { MAX_PERSONAL_REMINDER_DAYS, MAX_PERSONAL_TEXT } from './personal_tasks.js';

type Clock = { hour: number; minute: number };

export type ReminderTimeChoice = { text: string; clock: Clock; amDueAt?: number; pmDueAt?: number; kind?: 'follow-up' };

export type PersonalRequest =
  | { action: 'list'; kind: 'note' | 'reminder' }
  | { action: 'create'; kind: 'note'; text: string }
  | { action: 'create'; kind: 'reminder'; text: string; dueAt: number }
  | { action: 'create'; kind: 'follow-up'; text: string; dueAt: number }
  | { action: 'listFollowUps' }
  | { action: 'completeFollowUp'; text: string }
  | { action: 'clarify'; message: string; reminderTimeChoice?: ReminderTimeChoice };

const PREFIX = /^(?:(?:okay|ok)[\s,.:!?-]+)?(?:(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+)?(?:please[\s,]+)?(?:(?:can|could|would) you\s+)?/i;
const LIST = /^(?:what are|list|show(?: me)?|read(?: me)?)\s+my\s+(?:(?:saved\s+)?(notes)|saved\s+(reminders))[.!?]*$/i;
const NOTE = /^(?:make|take|add|write)(?: me)? a note\b(?:\s+(?:that|saying)\b)?[\s,:-]*/i;
const REMINDER = /^(?:remind me|set a reminder)\b[\s,:-]*/i;
const FOLLOW_UP = /^(?:(?:set|add|create) (?:a )?follow[ -]up(?: (?:for|on|to))?|follow up on)\b[\s,:-]*/i;
const INCOMPLETE = /,?\s+if i(?: (?:haven['’]t|have not)|['’]ve not) (?:marked (?:it|that) (?:as )?done|completed it|finished it)(?: by then)?[.!?]*$/i;
const FOLLOW_UP_LIST = /^(?:what are|list|show(?: me)?|read(?: me)?)\s+my\s+(?:(?:open|pending)\s+)?follow[ -]ups[.!?]*$/i;
const FOLLOW_UP_COMPLETE = /^(?:mark (?:the )?follow[ -]up\s+(.+?)\s+(?:as )?done|complete (?:the )?follow[ -]up\s+(.+?))[.!?]*$/i;
const RELATIVE_TIME = /\b(?:in|after)\s+(?:[\w.-]+\s+){1,5}(?:seconds?|minutes?|hours?)\b/i;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DATE = String.raw`(?:the day after tomorrow|day after tomorrow|tomorrow|today|\d{4}-\d{2}-\d{2}|\d{1,2}(?:st|nd|rd|th)?\s+(?:${MONTHS.join('|')})\s+\d{4})`;
const DAY_THEN_TIME = new RegExp(`^(?:on\\s+)?(${DATE})\\s+at\\s+(.+)$`, 'i');
const TIME_THEN_DAY = new RegExp(`^at\\s+(.+?)\\s+(?:on\\s+)?(${DATE})$`, 'i');
const TASK_THEN_SCHEDULE = new RegExp(`^to\\s+(.+?)\\s+((?:on\\s+)?${DATE}\\s+at\\s+.+|at\\s+.+?\\s+(?:on\\s+)?${DATE})$`, 'i');
const WEEKDAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const FOLLOW_UP_DATE = `(?:${DATE}|(?:next )?(?:${WEEKDAYS.join('|')}))`;
const FOLLOW_UP_DAY_THEN_TIME = new RegExp(`^(?:(?:on|by)\\s+)?(${FOLLOW_UP_DATE})(?:\\s+at\\s+(.+))?$`, 'i');
const FOLLOW_UP_TIME_THEN_DAY = new RegExp(`^at\\s+(.+?)\\s+(?:on\\s+)?(${FOLLOW_UP_DATE})$`, 'i');
const FOLLOW_UP_TASK_THEN_SCHEDULE = new RegExp(
  `^(?:to\\s+)?(.+?)\\s+((?:(?:on|by)\\s+)?${FOLLOW_UP_DATE}(?:\\s+at\\s+.+)?|at\\s+.+?\\s+(?:on\\s+)?${FOLLOW_UP_DATE})$`, 'i');
const FOLLOW_UP_PROMPT = 'Say the full follow-up and when it is due, for example “Follow up on the invoice on Friday at nine in the morning.”';
const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty'];
const DATE_TIME_PROMPT = 'What date and time should I use? Say the whole reminder again with both, for example tomorrow at nine in the morning.';
const FUTURE_PROMPT = `Give me a future date and time within ${MAX_PERSONAL_REMINDER_DAYS} days.`;
const TIME_CHOICE_PROMPT = 'Did you mean in the morning or in the evening?';
const TWELVE_CHOICE_PROMPT = 'Did you mean midnight or noon?';
const TWELVE_WITH_MINUTES_PROMPT = 'Did you mean a.m. or p.m.?';
const CHANGED_TIME_PROMPT = 'Say the whole reminder again with the date and time you want.';
const PERIOD_SUFFIX = String.raw`(?:\s*[ap]\.?\s*m\.?|\s+in the (?:morning|afternoon|evening))`;
const TIME_PERIOD = new RegExp(`${PERIOD_SUFFIX}$`);
const TIME_ALTERNATIVES = new RegExp(`^(.+?${PERIOD_SUFFIX})(?:\\s+or\\s+|\\s*[-–—]+\\s*)(.+)$`);
const AM_REPLY = /^a\.?\s*m\.?$/;
const PM_REPLY = /^p\.?\s*m\.?$/;
const MORNING_REPLY = /^(?:in the )?morning$/;
const EVENING_REPLY = /^(?:(?:in the )?(?:afternoon|evening)|(?:at )?night)$/;
const CANCEL_REPLY = /^(?:cancel(?: (?:it|(?:the|that) reminder))?|never mind|forget it)$/;
const DAYPART_SUFFIX = /\s+(?:in the (?:morning|afternoon|evening)|at night)$/;

type ParsedClock = Clock & { period?: 'am' | 'pm'; ambiguous?: true };

function numberWord(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const small = SMALL.indexOf(value);
  if (small >= 0) return small;
  const [tens, ones] = value.split(/[ -]/);
  const ten = TENS.indexOf(tens);
  const one = ones ? SMALL.indexOf(ones) : 0;
  return ten >= 0 && one >= 0 && one <= 9 ? (ten + 2) * 10 + one : -1;
}

function parseTime(value: string): ParsedClock | undefined {
  const text = value.trim();
  if (text === 'noon' || text === 'midday') return { hour: 12, minute: 0 };
  if (text === 'midnight') return { hour: 0, minute: 0 };
  const period = TIME_PERIOD.exec(text);
  const clock = text.slice(0, period?.index ?? text.length);
  const parts = /^(\d{1,2}|[a-z]+)(?:(?::|\s+)(\d{1,2}|[a-z]+(?:[- ][a-z]+)?))?$/.exec(clock);
  if (!parts) return;
  const hour = numberWord(parts[1]);
  const minute = parts[2] === undefined ? 0 : numberWord(parts[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return;
  if (period) {
    if (hour < 1 || hour > 12) return;
    const suffix = period[0].trim();
    const early = AM_REPLY.test(suffix) || MORNING_REPLY.test(suffix);
    return { hour: hour % 12 + (early ? 0 : 12), minute, period: early ? 'am' : 'pm' };
  }
  if (hour <= 12 && !/^0\d?:\d{2}$/.test(clock)) return hour === 0 ? undefined : { hour, minute, ambiguous: true };
  return { hour, minute };
}

function parseClockOptions(value: string): { exact: Clock } | { am: Clock; pm: Clock } | undefined {
  const time = parseTime(value);
  if (time?.ambiguous) {
    const { hour, minute } = time;
    return { am: { hour: hour % 12, minute }, pm: { hour: hour % 12 + 12, minute } };
  }
  if (time) return { exact: time };
  const alternatives = TIME_ALTERNATIVES.exec(value);
  if (!alternatives) return;
  const first = parseTime(alternatives[1]);
  const second = parseTime(alternatives[2]);
  if (!first?.period || !second?.period || first.period === second.period ||
      first.hour % 12 !== second.hour % 12 || first.minute !== second.minute) return;
  return first.period === 'am' ? { am: first, pm: second } : { am: second, pm: first };
}

function localDate(value: string, today: Temporal.PlainDate): Temporal.PlainDate {
  if (value === 'today') return today;
  if (value === 'tomorrow') return today.add({ days: 1 });
  if (value.endsWith('day after tomorrow')) return today.add({ days: 2 });
  const weekday = WEEKDAYS.indexOf(value.replace(/^next /, ''));
  if (weekday >= 0) {
    const days = (weekday + 1 - today.dayOfWeek + 7) % 7;
    return today.add({ days: days === 0 && value.startsWith('next ') ? 7 : days });
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Temporal.PlainDate.from(value, { overflow: 'reject' });
  const [date, month, year] = value.split(/\s+/);
  return Temporal.PlainDate.from({ day: Number(date.replace(/(?:st|nd|rd|th)$/, '')),
    month: MONTHS.indexOf(month) + 1, year: Number(year) }, { overflow: 'reject' });
}

function cleanReply(phrase: string): string {
  return phrase.trim().toLowerCase().replace(/[.!?]+$/, '').trimEnd();
}

function toEpoch(date: Temporal.PlainDate, { hour, minute }: Clock, zone: string): number | undefined {
  try {
    return date.toPlainDateTime({ hour, minute }).toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds;
  } catch {
    return;
  }
}

function dueTime(phrase: string, now: number, zone: string, followUp = false): { dueAt: number } | Omit<ReminderTimeChoice, 'text'> | undefined {
  const value = cleanReply(phrase);
  const dayFirst = (followUp ? FOLLOW_UP_DAY_THEN_TIME : DAY_THEN_TIME).exec(value);
  const timeFirst = dayFirst ? undefined : (followUp ? FOLLOW_UP_TIME_THEN_DAY : TIME_THEN_DAY).exec(value);
  const day = dayFirst?.[1] ?? timeFirst?.[2];
  const clock = dayFirst?.[2] ?? timeFirst?.[1];
  if (!day) return;
  const times = clock ? parseClockOptions(clock) : followUp ? { exact: { hour: 9, minute: 0 } } : undefined;
  if (!times) return;
  try {
    const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();
    const date = localDate(day, today);
    if ('exact' in times) {
      const dueAt = toEpoch(date, times.exact, zone);
      return dueAt === undefined ? undefined : { dueAt };
    }
    const { hour, minute } = times.am;
    return {
      amDueAt: toEpoch(date, times.am, zone), pmDueAt: toEpoch(date, times.pm, zone),
      clock: { hour, minute },
    };
  } catch {
    return;
  }
}

function validText(text: string): boolean {
  return text.length > 0 && text.length <= MAX_PERSONAL_TEXT;
}

function isFutureReminder(dueAt: number | undefined, now: number): dueAt is number {
  return dueAt !== undefined && dueAt > now && dueAt <= now + MAX_PERSONAL_REMINDER_DAYS * 86_400_000;
}

function askForTimeChoice(choice: ReminderTimeChoice): PersonalRequest {
  const { hour, minute } = choice.clock;
  const message = hour !== 0 ? TIME_CHOICE_PROMPT : minute === 0 ? TWELVE_CHOICE_PROMPT : TWELVE_WITH_MINUTES_PROMPT;
  return { action: 'clarify', message, reminderTimeChoice: choice };
}

export function resolvePersonalReminderChoice(text: string, choice: ReminderTimeChoice, now: number): PersonalRequest | undefined {
  const reply = cleanReply(text.trim().replace(PREFIX, ''))
    .replace(/^(?:(?:yes|yeah|actually|sorry)[\s,.:!?-]+|no\s*[,.:!?-]+\s*)/, '')
    .replace(/(?:,?\s+(?:please|thanks|thank you))$/, '')
    .trim();
  if (CANCEL_REPLY.test(reply)) return { action: 'clarify', message: 'Okay, I won’t set that reminder.' };
  const morning = MORNING_REPLY.test(reply);
  const evening = EVENING_REPLY.test(reply);
  if (choice.clock.hour === 0 && (morning || evening)) return askForTimeChoice(choice);
  let period = AM_REPLY.test(reply) || morning ? 'am' : PM_REPLY.test(reply) || evening ? 'pm' : undefined;
  if (!period) {
    const clockPhrase = reply.replace(/^at\s+/, '');
    const nightHour = /^(.+)\s+at night$/.exec(clockPhrase)?.[1];
    const clock = parseTime(nightHour ? `${nightHour} pm` : clockPhrase);
    if (!clock) {
      const datedClock = DAY_THEN_TIME.exec(reply)?.[2] ?? TIME_THEN_DAY.exec(`at ${clockPhrase}`)?.[1];
      if (datedClock && parseClockOptions(datedClock)) {
        return { action: 'clarify', message: CHANGED_TIME_PROMPT };
      }
      return;
    }
    if (clock.hour % 12 !== choice.clock.hour || clock.minute !== choice.clock.minute) {
      return { action: 'clarify', message: CHANGED_TIME_PROMPT };
    }
    if (clock.ambiguous || choice.clock.hour === 0 && DAYPART_SUFFIX.test(clockPhrase)) {
      return askForTimeChoice(choice);
    }
    period = clock.hour < 12 ? 'am' : 'pm';
  }
  const dueAt = period === 'am' ? choice.amDueAt : choice.pmDueAt;
  if (!isFutureReminder(dueAt, now)) return { action: 'clarify', message: DATE_TIME_PROMPT };
  return { action: 'create', kind: choice.kind ?? 'reminder', text: choice.text, dueAt };
}

export function parsePersonalRequest(text: string, now: number, zone: string): PersonalRequest | undefined {
  const words = text.trim().replace(PREFIX, '');
  if (FOLLOW_UP_LIST.test(words)) return { action: 'listFollowUps' };
  const completed = FOLLOW_UP_COMPLETE.exec(words);
  if (completed) {
    const title = (completed[1] ?? completed[2]).trim();
    if (validText(title)) return { action: 'completeFollowUp', text: title };
    return { action: 'clarify', message: 'Say the full name of the follow-up you finished.' };
  }
  const list = LIST.exec(words);
  if (list) return { action: 'list', kind: list[1] ? 'note' : 'reminder' };
  const note = NOTE.exec(words);
  if (note) {
    const content = words.slice(note[0].length).trim();
    return validText(content) ? { action: 'create', kind: 'note', text: content }
      : { action: 'clarify', message: 'What should the note say? Try saying “Make a note” followed by a short note.' };
  }
  const declaredFollowUp = FOLLOW_UP.exec(words);
  const reminder = declaredFollowUp ?? REMINDER.exec(words);
  if (!reminder) return;
  const followUp = !!declaredFollowUp || INCOMPLETE.test(words);
  const rest = words.slice(reminder[0].length).replace(INCOMPLETE, '');
  const taskFirst = (followUp ? FOLLOW_UP_TASK_THEN_SCHEDULE : TASK_THEN_SCHEDULE).exec(rest.replace(/[.!?]+$/, ''));
  const scheduleFirst = taskFirst ? undefined : /^(.+?)\s+(?:to|about)\s+(.+)$/is.exec(rest);
  const schedule = scheduleFirst?.[1] ?? taskFirst?.[2];
  const content = (scheduleFirst?.[2] ?? taskFirst?.[1] ?? '').trim();
  const requestedTime = schedule ? dueTime(schedule, now, zone, followUp) : undefined;
  if (!requestedTime) {
    if (followUp) return { action: 'clarify', message: FOLLOW_UP_PROMPT };
    // Short countdown-style reminders still go through the robot's normal tools.
    if (RELATIVE_TIME.test(schedule ?? rest)) return;
    return { action: 'clarify', message: DATE_TIME_PROMPT };
  }
  const missingText = followUp ? FOLLOW_UP_PROMPT : 'Say the reminder again with a short description.';
  if (followUp && /^(?:(?:chase|do|finish|complete|follow up on)\s+)?(?:this|it|that|this task)$/i.test(content)) {
    return { action: 'clarify', message: 'What should I follow up on? Say the task name and when it is due.' };
  }
  if ('dueAt' in requestedTime) {
    const { dueAt } = requestedTime;
    if (!isFutureReminder(dueAt, now)) return { action: 'clarify', message: FUTURE_PROMPT };
    if (!validText(content)) return { action: 'clarify', message: missingText };
    return { action: 'create', kind: followUp ? 'follow-up' : 'reminder', text: content, dueAt };
  }
  const amDueAt = isFutureReminder(requestedTime.amDueAt, now) ? requestedTime.amDueAt : undefined;
  const pmDueAt = isFutureReminder(requestedTime.pmDueAt, now) ? requestedTime.pmDueAt : undefined;
  if (amDueAt === undefined && pmDueAt === undefined) return { action: 'clarify', message: FUTURE_PROMPT };
  if (!validText(content)) return { action: 'clarify', message: missingText };
  return askForTimeChoice({ text: content, clock: requestedTime.clock, amDueAt, pmDueAt, ...(followUp ? { kind: 'follow-up' } : {}) });
}

export function formatPersonalDueAt(timestamp: number, zone: string): string {
  const at = new Date(timestamp);
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long' }).format(at);
  const { hour, minute } = localHourMinute(at, zone);
  return `${date} at ${spokenTime(hour, minute)}`;
}
