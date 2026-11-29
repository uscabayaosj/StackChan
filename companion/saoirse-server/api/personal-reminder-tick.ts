import { companionQueue } from '../src/companion_queue.js';
import { readPersonalReminderTick } from '../src/personal_tasks.js';
import { schedulePersonalReminder } from '../src/personal_queue.js';
import { CloudCompanion } from '../src/cloud_companion.js';
import { loadConfig } from '../src/config.js';

const relay = CloudCompanion.fromEnvironment(loadConfig(), undefined, undefined, { personalReminder: schedulePersonalReminder });

export default companionQueue.handleNodeCallback(async message => {
  const tick = readPersonalReminderTick(message);
  if (tick) await relay?.checkPersonalReminder(tick);
});
