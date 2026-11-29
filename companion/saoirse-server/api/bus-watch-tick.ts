import { busWatchQueue, scheduleBusWatch } from '../src/bus_watch_queue.js';
import { readWatchTick } from '../src/bus_watch.js';
import { CloudCompanion } from '../src/cloud_companion.js';
import { loadConfig } from '../src/config.js';

const relay = CloudCompanion.fromEnvironment(loadConfig(), undefined, undefined, scheduleBusWatch);

export default busWatchQueue.handleNodeCallback(async message => {
  const tick = readWatchTick(message);
  if (tick) await relay?.checkBusWatch(tick);
});
