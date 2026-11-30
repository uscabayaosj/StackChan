import { execFile } from 'node:child_process';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { HomeCommand, HomeExchange, HomeState } from './home_control.js';

type Reading = Pick<HomeState, 'id' | 'state' | 'brightnessPercent'>;
const prefix = 'light.saoirse_tapo_';
const bulbId = /^light\.saoirse_tapo_[a-z0-9_]{1,67}$/;
const maxSize = 4096;

function readTargets(directory: string): ReadonlySet<string> {
  const uid = process.getuid?.();
  if (!isAbsolute(directory)) throw new Error('Tapo directory must be absolute.');
  const dir = lstatSync(directory);
  if (!dir.isDirectory() || dir.uid !== uid || (dir.mode & 0o077) !== 0) throw new Error('Tapo directory must be private.');

  const fd = openSync(join(directory, 'targets.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== uid || (file.mode & 0o077) !== 0 || file.size > maxSize) {
      throw new Error('Tapo targets file must be private and bounded.');
    }
    const bytes = Buffer.alloc(maxSize + 1);
    const length = readSync(fd, bytes, 0, bytes.length, null);
    if (length > maxSize) throw new Error('Tapo targets file is too large.');
    const value: unknown = JSON.parse(bytes.toString('utf8', 0, length));
    const ids = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value) : [];
    if (!ids.length || ids.length > 3 || ids.some(id => !bulbId.test(id))) throw new Error('Invalid Tapo target IDs.');
    return new Set(ids);
  } finally {
    closeSync(fd);
  }
}

function runHelper(directory: string, command: HomeCommand, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(join(directory, 'venv/bin/python'), ['-B', join(directory, 'tapo_lights.py'), directory], {
      env: {}, encoding: 'utf8', signal, maxBuffer: maxSize, killSignal: 'SIGKILL',
      timeout: command.action === 'list' || command.action === 'read' ? 3500 : 7500,
    }, (error, output) => error ? reject(new Error('Tapo helper could not confirm the device state.')) : resolve(output));
    child.stdin?.on('error', reject);
    child.stdin?.end(JSON.stringify(command));
  });
}

function parseReadings(input: string, ids: readonly string[]): Reading[] {
  const value: unknown = JSON.parse(input);
  if (!Array.isArray(value) || value.length !== ids.length) throw new Error('Invalid Tapo readback.');
  return ids.map(id => {
    const row = value.find(candidate => candidate && typeof candidate === 'object' && candidate.id === id);
    if (!row || !['on', 'off', 'unavailable'].includes(row.state)) throw new Error('Invalid Tapo readback.');
    const { state, brightnessPercent } = row as Reading;
    return { id, state, brightnessPercent: state === 'on' && typeof brightnessPercent === 'number' &&
      Number.isInteger(brightnessPercent) && brightnessPercent >= 1 && brightnessPercent <= 100 ? brightnessPercent : undefined };
  });
}

function unavailable(ids: readonly string[]): Reading[] {
  return ids.map(id => ({ id, state: 'unavailable' }));
}

export function routeTapoBulbs(directory: string): (homeAssistant: HomeExchange) => HomeExchange {
  let targets: ReadonlySet<string> = new Set();
  try {
    targets = readTargets(directory);
  } catch {
    console.warn('Tapo bulbs are unavailable. Check the local target configuration.');
  }

  async function exchange(command: HomeCommand, signal: AbortSignal): Promise<Reading[]> {
    const ids = command.action === 'list' ? command.ids : [command.id];
    const present = ids.filter(id => targets.has(id));
    if (!present.length) return unavailable(ids);
    try {
      const request = command.action === 'list' ? { ...command, ids: present } : command;
      const output = await runHelper(directory, request, signal);
      return [...parseReadings(output, present), ...unavailable(ids.filter(id => !targets.has(id)))];
    } catch {
      signal.throwIfAborted();
      return unavailable(ids);
    }
  }

  return homeAssistant => async (command, signal) => {
    if (command.action !== 'list') {
      return command.id.startsWith(prefix) ? exchange(command, signal) : homeAssistant(command, signal);
    }
    const tapoIds = command.ids.filter(id => id.startsWith(prefix));
    const homeIds = command.ids.filter(id => !id.startsWith(prefix));
    if (!tapoIds.length) return homeAssistant(command, signal);
    if (!homeIds.length) return exchange(command, signal);
    const [homeStates, tapoStates] = await Promise.all([
      homeAssistant({ action: 'list', ids: homeIds }, signal),
      exchange({ action: 'list', ids: tapoIds }, signal),
    ]);
    if (!Array.isArray(homeStates)) throw new Error('Invalid Home Assistant readback.');
    return [...homeStates, ...tapoStates];
  };
}
