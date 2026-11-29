import { scheduleCompanionCheck } from './companion_queue.js';
import { PERSONAL_REMINDER_TOPIC, type SchedulePersonalReminder } from './personal_tasks.js';

export const schedulePersonalReminder: SchedulePersonalReminder = (tick, delaySeconds, expiresAt) =>
  scheduleCompanionCheck(PERSONAL_REMINDER_TOPIC, tick, `${tick.id}:${tick.step}`, delaySeconds, expiresAt);
