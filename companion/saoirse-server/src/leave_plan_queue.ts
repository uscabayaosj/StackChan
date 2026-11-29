import { scheduleCompanionCheck } from './companion_queue.js';
import { LEAVE_PLAN_TOPIC, type ScheduleLeavePlan } from './leave_plan.js';

export const scheduleLeavePlan: ScheduleLeavePlan = (tick, delaySeconds, expiresAt) =>
  scheduleCompanionCheck(LEAVE_PLAN_TOPIC, tick, `${tick.id}:${tick.stage}`, delaySeconds, expiresAt);
