import { getCache, waitUntil } from '@vercel/functions';
import { createAppServer } from '../src/server.js';
import { CloudCompanion } from '../src/cloud_companion.js';
import { loadConfig } from '../src/config.js';
import { scheduleBusWatch } from '../src/bus_watch_queue.js';
import { scheduleLeavePlan } from '../src/leave_plan_queue.js';
import { schedulePersonalReminder } from '../src/personal_queue.js';

const cfg = loadConfig();
const server = createAppServer(cfg, undefined, undefined,
  CloudCompanion.fromEnvironment(cfg, process.env.VERCEL ? getCache() : undefined, waitUntil,
    process.env.VERCEL ? { busWatch: scheduleBusWatch, leavePlan: scheduleLeavePlan, personalReminder: schedulePersonalReminder } : undefined));
export default server;
