import { Temporal } from '@js-temporal/polyfill';
import { localHourMinute, spokenTime } from './clock.js';
import { MAX_PERSONAL_REMINDER_DAYS, MAX_PERSONAL_TEXT } from './personal_tasks.js';

export type PersonalRequest =
  | { action: 'list'; kind: 'note' | 'reminder' }
  | { action: 'create'; kind: 'note'; text: string }
  | { action: 'create'; kind: 'reminder'; text: string; dueAt: number }
  | { action: 'clarify'; message: string };

const PREFIX = /^(?:(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+)?(?:please[\s,]+)?(?:(?:can|could|would) you\s+)?/i;
const LIST = /^(?:what are|list|show(?: me)?|read(?: me)?)\s+my\s+(?:(?:saved\s+)?(notes)|saved\s+(reminders))[.!?]*$/i;
const NOTE = /^(?:make|take|add|write)(?: me)? a note\b(?:\s+(?:that|saying)\b)?[\s,:-]*/i;
const REMINDER = /^(?:remind me|set a reminder)\b[\s,:-]*/i;
const RELATIVE_TIME = /\b(?:in|after)\s+(?:[\w.-]+\s+){1,5}(?:seconds?|minutes?|hours?)\b/i;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
const DATE = String.raw`(?:the day after tomorrow|day after tomorrow|tomorrow|today|\d{4}-\d{2}-\d{2}|\d{1,2}(?:st|nd|rd|th)?\s+(?:${MONTHS.join('|')})\s+\d{4})`;
const DAY_THEN_TIME = new RegExp(`^(?:on\\s+)?(${DATE})\\s+at\\s+(.+)$`, 'i');
const TIME_THEN_DAY = new RegExp(`^at\\s+(.+?)\\s+(?:on\\s+)?(${DATE})$`, 'i');
const TASK_THEN_SCHEDULE = new RegExp(`^to\\s+(.+?)\\s+((?:on\\s+)?${DATE}\\s+at\\s+.+|at\\s+.+?\\s+(?:on\\s+)?${DATE})$`, 'i');
const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty'];
const DATE_TIME_PROMPT = 'What date and time should I use? Say the whole reminder again with both, for example tomorrow at nine in the morning.';

function numberWord(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const small = SMALL.indexOf(value);
  if (small >= 0) return small;
  const [tens, ones] = value.split(/[ -]/);
  const ten = TENS.indexOf(tens);
  const one = ones ? SMALL.indexOf(ones) : 0;
  return ten >= 0 && one >= 0 && one <= 9 ? (ten + 2) * 10 + one : -1;
}

function parseTime(value: string): { hour: number; minute: number } | undefined {
  const text = value.trim();
  if (text === 'noon' || text === 'midday') return { hour: 12, minute: 0 };
  if (text === 'midnight') return { hour: 0, minute: 0 };
  const period = /\s*([ap])\.?\s*m\.?$|\s+in the (morning|afternoon|evening)$/.exec(text);
  const early = period?.[1] === 'a' || period?.[2] === 'morning';
  const clock = text.slice(0, period?.index ?? text.length);
  const parts = /^(\d{1,2}|[a-z]+)(?:(?::|\s+)(\d{1,2}|[a-z]+(?:[- ][a-z]+)?))?$/.exec(clock);
  if (!parts) return;
  let hour = numberWord(parts[1]);
  const minute = parts[2] === undefined ? 0 : numberWord(parts[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return;
  if (period) {
    if (hour < 1 || hour > 12) return;
    hour = hour % 12 + (early ? 0 : 12);
  } else if (hour <= 12 && !/^0\d?:\d{2}$/.test(clock)) {
    return;
  }
  return { hour, minute };
}

function localDate(value: string, today: Temporal.PlainDate): Temporal.PlainDate {
  if (value === 'today') return today;
  if (value === 'tomorrow') return today.add({ days: 1 });
  if (value.endsWith('day after tomorrow')) return today.add({ days: 2 });
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return Temporal.PlainDate.from(value, { overflow: 'reject' });
  const [date, month, year] = value.split(/\s+/);
  return Temporal.PlainDate.from({ day: Number(date.replace(/(?:st|nd|rd|th)$/, '')),
    month: MONTHS.indexOf(month) + 1, year: Number(year) }, { overflow: 'reject' });
}

function dueTime(phrase: string, now: number, zone: string): number | undefined {
  const value = phrase.trim().toLowerCase().replace(/[!?]+$/, '').replace(/\.$/, '');
  const dayFirst = DAY_THEN_TIME.exec(value);
  const timeFirst = dayFirst ? undefined : TIME_THEN_DAY.exec(value);
  const day = dayFirst?.[1] ?? timeFirst?.[2];
  const clock = dayFirst?.[2] ?? timeFirst?.[1];
  if (!day || !clock) return;
  const time = parseTime(clock);
  if (!time) return;
  try {
    const today = Temporal.Instant.fromEpochMilliseconds(now).toZonedDateTimeISO(zone).toPlainDate();
    return localDate(day, today).toPlainDateTime(time).toZonedDateTime(zone, { disambiguation: 'reject' }).epochMilliseconds;
  } catch {
    return;
  }
}

function validText(text: string): boolean {
  return text.length > 0 && text.length <= MAX_PERSONAL_TEXT;
}

export function parsePersonalRequest(text: string, now: number, zone: string): PersonalRequest | undefined {
  const words = text.trim().replace(PREFIX, '');
  const list = LIST.exec(words);
  if (list) return { action: 'list', kind: list[1] ? 'note' : 'reminder' };
  const note = NOTE.exec(words);
  if (note) {
    const content = words.slice(note[0].length).trim();
    return validText(content) ? { action: 'create', kind: 'note', text: content }
      : { action: 'clarify', message: 'What should the note say? Try saying “Make a note” followed by a short note.' };
  }
  const reminder = REMINDER.exec(words);
  if (!reminder) return;
  const rest = words.slice(reminder[0].length);
  const taskFirst = TASK_THEN_SCHEDULE.exec(rest.replace(/[.!?]+$/, ''));
  const scheduleFirst = taskFirst ? undefined : /^(.+?)\s+(?:to|about)\s+(.+)$/is.exec(rest);
  const schedule = scheduleFirst?.[1] ?? taskFirst?.[2];
  const content = (scheduleFirst?.[2] ?? taskFirst?.[1] ?? '').trim();
  const dueAt = schedule ? dueTime(schedule, now, zone) : undefined;
  if (dueAt === undefined) {
    // Short countdown-style reminders still go through the robot's normal tools.
    if (RELATIVE_TIME.test(schedule ?? rest)) return;
    return { action: 'clarify', message: DATE_TIME_PROMPT };
  }
  if (dueAt <= now || dueAt > now + MAX_PERSONAL_REMINDER_DAYS * 86_400_000) {
    return { action: 'clarify', message: `Give me a future date and time within ${MAX_PERSONAL_REMINDER_DAYS} days.` };
  }
  if (!validText(content)) return { action: 'clarify', message: 'Say the reminder again with a short description.' };
  return { action: 'create', kind: 'reminder', text: content, dueAt };
}

export function formatPersonalDueAt(timestamp: number, zone: string): string {
  const at = new Date(timestamp);
  const date = new Intl.DateTimeFormat('en-GB', { timeZone: zone, weekday: 'long', day: 'numeric', month: 'long' }).format(at);
  const { hour, minute } = localHourMinute(at, zone);
  return `${date} at ${spokenTime(hour, minute)}`;
}
