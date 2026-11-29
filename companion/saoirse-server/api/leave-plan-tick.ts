import { companionQueue } from '../src/companion_queue.js';
import { readLeavePlanTick } from '../src/leave_plan.js';
import { scheduleLeavePlan } from '../src/leave_plan_queue.js';
import { CloudCompanion } from '../src/cloud_companion.js';
import { loadConfig } from '../src/config.js';

const relay = CloudCompanion.fromEnvironment(loadConfig(), undefined, undefined, { leavePlan: scheduleLeavePlan });

export default companionQueue.handleNodeCallback(async message => {
  const tick = readLeavePlanTick(message);
  if (tick) await relay?.checkLeavePlan(tick);
});
