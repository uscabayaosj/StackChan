import { setTimeout as delay } from 'node:timers/promises';
import { RequestError } from './companion.js';
import type { HomeActivityOutcome } from './home_activity.js';

type HomeDevice = { id: string; name: string; type: 'light' | 'switch'; dimmable: boolean };
type DeviceMatch = { device: HomeDevice; source: 'device name' | 'numbered light alias' } | { ambiguousNumber: string };
export type HomeState = Omit<HomeDevice, 'dimmable'> & {
  state: 'on' | 'off' | 'unavailable';
  brightnessPercent?: number;
};
type Power = 'on' | 'off';
type Action = Power | 'brightness';
export type HomeDeviceAction = { name: string; action: Action; brightnessPercent?: number };
export type HomeRequest = { action: Action | 'status'; name: string; brightnessPercent?: number } |
  { action: Power; names: string[] } | { action: 'mixed'; actions: HomeDeviceAction[] } | { action: 'list' };

const deviceNumbers: Record<string, string> = { one: '1', two: '2', three: '3', four: '4' };

function alias(value: string): string {
  return value.trim().toLowerCase().replace(/^(?:the|my)\s+/, '').replace(/\s+/g, ' ')
    .replace(/^tapo (?:light(?: bulb)?|bulb)[ -]+(?=(?:(?:number|no\.) |# ?)?(?:one|two|three|four|[1-4])$)/, 'tapo bulb ')
    .replace(/\b(outlet|plug|bulb) (?:(?:number|no\.) |# ?)?(one|two|three|four|[1-4])$/, (_, device: string, number: string) =>
      `${device} ${deviceNumbers[number] ?? number}`);
}

function lightWords(name: string): string {
  return name.replace(/[.,:‐‑–—-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function numberedLightAlias(name: string): { number: string; tapo: boolean; family: string } | undefined {
  const match = /^((?:(tapo|tap o|tap oh|tap a|tappo|taco|tp link tapo) )?(?:bulb|light(?: bulb)?)) (?:(?:number|no) |# ?)?(one|won|two|three|four|[1-4])$/
    .exec(lightWords(name));
  if (match) {
    const [, family, brand, spoken] = match;
    return { number: spoken === 'won' ? '1' : deviceNumbers[spoken] ?? spoken, tapo: Boolean(brand), family };
  }
}

function matchesLightAlias(device: HomeDevice, lookup: { number: string; tapo: boolean }): boolean {
  if (device.type !== 'light') return false;
  const name = lightWords(alias(device.name));
  if (lookup.tapo && !/^(?:tp link )?tapo\b/.test(name)) return false;
  const number = /(?:^| )#?(one|two|three|four|[1-4])$/.exec(name)?.[1];
  return number !== undefined && (deviceNumbers[number] ?? number) === lookup.number;
}

// The bridge authorizes entity IDs. Only relabel the four known strip endpoints.
const stripNames = ['Heater', 'Spare', 'Fan', 'Desk Lamp'] as const;
function stripNumber(id: string): number | undefined {
  const match = /^switch\.smart_wi_fi_power_strip_switch_([1-4])$/.exec(id);
  return match ? Number(match[1]) : undefined;
}

const homeDeviceWord = /^(?:heater|fan|spare)$|\b(?:lights?|lamp|bulb|outlet|plug|switch)\b/i;
const bareNumber = /^(?:(?:number|no) |# ?)?(?:one|won|two|three|four|[1-4])$/;
const bareDeviceWord = /^(?:all (?:the )?)?(?:lights?|lamps?|bulbs?|outlets?|plugs?|switch(?:es)?)$/;
const additionalCommand = /^(?:(?:turn|switch)\s+(?:on|off)\b|(?:turn|switch)\s+.+\s+(?:on|off)$|(?:not|except|but)\b)/;

function singularLight(name: string): string {
  const singular = alias(name.replace(/\b(bulb|light)s(?=\s)/, '$1'));
  return numberedLightAlias(singular) ? singular : name;
}

function powerTargets(target: string, explicitSmartHome: boolean): string[] | undefined {
  const both = /^both\s+/i.test(target);
  const parts = target.replace(/^both\s+/i, '').replace(/,\s*and\s+/gi, ' and ').split(/\s+and\s+/i)
    .flatMap(part => numberedLightAlias(singularLight(alias(part))) ? [part] : part.split(/\s*,\s*/));
  if (parts.length < 2 || parts.length > 16 || (both && parts.length !== 2)) return;
  const names: string[] = [];
  let family: string | undefined;
  for (const part of parts) {
    let name = alias(part);
    if (!name || name.length > 80 || bareDeviceWord.test(name) || additionalCommand.test(name)) return;
    if (bareNumber.test(lightWords(name))) {
      if (!family) return;
      name = alias(`${family} ${name}`);
    }
    name = singularLight(name);
    family = numberedLightAlias(name)?.family;
    names.push(name);
  }
  if (explicitSmartHome || names.some(name => homeDeviceWord.test(name))) return names;
}

function powerClause(clause: string): { action: Power; target: string } | undefined {
  const first = /^(?:turn|switch)\s+(on|off)\s+(.+)$/i.exec(clause);
  if (first) return { action: first[1].toLowerCase() as Power, target: first[2] };
  const last = /^(?:turn|switch)\s+(.+?)\s+(on|off)$/i.exec(clause);
  if (last) return { action: last[2].toLowerCase() as Power, target: last[1] };
}

function mixedPower(command: string, explicitSmartHome: boolean): HomeDeviceAction[] | undefined {
  if (command.length > 300) return;
  const parts = command.split(/\s*,?\s+(?:and(?:\s+then)?|then)\s+/i);
  if (parts.length < 2 || parts.length > 8) return;
  const actions: HomeDeviceAction[] = [];
  for (const clause of parts) {
    const power = powerClause(clause);
    if (!power || power.target.length > 80 || /\b(?:and|then|or|your|saoirse|stack[ -]?chan)\b/i.test(power.target)) return;
    const name = alias(power.target);
    if (!name || bareDeviceWord.test(name) || additionalCommand.test(name)) return;
    actions.push({ name, action: power.action });
  }
  if (explicitSmartHome || actions.some(action => homeDeviceWord.test(action.name))) return actions;
}

export function parseHomeRequest(text: string): HomeRequest | undefined {
  const words = text.trim()
    .replace(/^(?:(?:okay|ok)[\s,.!?]+)?(?:(?:(?:hi|hey)[,\s]+)?(?:stack[ -]?(?:chan|chen)|saoirse)[\s,.!?]+)?/i, '')
    .replace(/^(?:(?:okay|ok|please)[\s,.!?]+)?(?:(?:can|could|would) you\s+)?(?:please,?\s+)?/i, '')
    .replace(/[.?!]+$/, '').replace(/,?\s+please$/i, '');
  if (/^(?:list|show me) (?:my |the )?smart home devices$/i.test(words)) return { action: 'list' };
  const prefix = /^smart home[, ]+(.+)$/i.exec(words);
  const command = prefix?.[1] ?? words;
  const mixed = mixedPower(command, Boolean(prefix));
  if (mixed) return { action: 'mixed', actions: mixed };
  const dim = /^(?:dim|set)\s+(.+?)(?:\s+brightness)?\s+(?:to|at)\s+(\d{1,3})\s*(?:%|percent)$/i.exec(command);
  const power = powerClause(command);
  const change = power?.action;
  const state = /^(?:is|are)\s+(.+?)\s+(?:on|off)$/i.exec(command);
  const target = dim?.[1] ?? power?.target ?? state?.[1];
  if (!target) {
    const name = alias(command);
    if (numberedLightAlias(name)) return { action: 'status', name };
    return;
  }
  if (/\b(?:then|or|your|saoirse|stack[ -]?chan)\b/i.test(target)) return;
  if (change && target.length <= 256 && /\band\b/i.test(target)) {
    const names = powerTargets(target, Boolean(prefix));
    if (names) return { action: change, names };
  }
  if (target.length > 80 || /\band\b/i.test(target)) return;
  const name = alias(target);
  if (!prefix && !homeDeviceWord.test(name)) return;
  if (dim) return { name, action: 'brightness', brightnessPercent: Number(dim[2]) };
  if (change) return { name, action: change };
  return { name, action: 'status' };
}

type HomeWrite =
  | { action: 'on' | 'off'; id: string }
  | { action: 'brightness'; id: string; brightnessPercent: number };
export type HomePreparedAction = HomeWrite & { name: string };
export type HomeCommand = HomeWrite | { action: 'read'; id: string } | { action: 'list'; ids: string[] };
export type HomeExchange = (command: HomeCommand, signal: AbortSignal) => Promise<unknown>;
type HomeReadback = Pick<HomeState, 'id' | 'state' | 'brightnessPercent'>;
const entityId = /^(?:light|switch)\.[a-z0-9_]{1,80}$/;
const lightGroup = /^(?:all (?:the )?)?lights$/;
const LIGHT_GROUP_TIMEOUT_MS = 32_000;
const spokenNames = new Intl.ListFormat('en-GB');

export function isGroupPowerRequest(request: HomeRequest): boolean {
  return request.action === 'mixed' ||
    (request.action === 'on' || request.action === 'off') && ('names' in request || lightGroup.test(request.name));
}

function targetState(command: HomeWrite): 'on' | 'off' {
  return command.action === 'off' || command.action === 'brightness' && command.brightnessPercent === 0 ? 'off' : 'on';
}

function matchesTarget(command: HomeWrite, measured: HomeReadback): boolean {
  return measured.state === targetState(command) &&
    (command.action !== 'brightness' || measured.state === 'off' ||
      measured.brightnessPercent !== undefined && Math.abs(measured.brightnessPercent - command.brightnessPercent) <= 1);
}

function approvedDevices(env: NodeJS.ProcessEnv): HomeDevice[] | undefined {
  try {
    const entries: unknown = JSON.parse(env.SAOIRSE_HOME_ASSISTANT_DEVICES ?? '');
    if (!Array.isArray(entries) || entries.length < 1 || entries.length > 16) return;
    const devices: HomeDevice[] = [];
    for (const entry of entries) {
      if (!entry || typeof entry.id !== 'string' || !entityId.test(entry.id) ||
          typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 60) return;
      const number = stripNumber(entry.id);
      const name = number ? stripNames[number - 1] : entry.name.trim();
      if (devices.some(device => device.id === entry.id || alias(device.name) === alias(name))) return;
      const type = entry.id.startsWith('light.') ? 'light' : 'switch';
      devices.push({ id: entry.id, name, type, dimmable: type === 'light' && entry.dimmable === true });
    }
    return devices;
  } catch { return; }
}

// The Mac operator pins a private address; arbitrary DNS names are not trusted for a local HA bearer.
function privateHost(host: string): boolean {
  if (host === 'localhost' || host === '[::1]') return true;
  if (host.startsWith('[')) return /^\[(?:f[cd][0-9a-f]{2}|fe[89ab][0-9a-f]):/i.test(host);
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || a === 127 || a === 192 && b === 168 || a === 172 && b >= 16 && b <= 31;
}

function haExchange(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, local: boolean): HomeExchange | undefined {
  const token = env.SAOIRSE_HOME_ASSISTANT_TOKEN?.trim();
  if (!token) return;
  let url: URL;
  try { url = new URL(env.SAOIRSE_HOME_ASSISTANT_URL ?? ''); } catch { return; }
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) return;
  if (local ? !['http:', 'https:'].includes(url.protocol) || !privateHost(url.hostname) : url.protocol !== 'https:') return;

  function request(path: string, signal: AbortSignal, body?: Record<string, unknown>) {
    return fetchImpl(`${url.origin}/api/${path}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
  }
  async function read(id: string, signal: AbortSignal): Promise<HomeReadback> {
    try {
      const response = await request(`states/${id}`, signal);
      if (!response.ok) {
        await response.body?.cancel();
        return { id, state: 'unavailable' };
      }
      const value = await response.json();
      const state = value?.state === 'on' || value?.state === 'off' ? value.state : 'unavailable';
      const brightness = value?.attributes?.brightness;
      return { id, state, brightnessPercent: state === 'on' && Number.isFinite(brightness) && brightness >= 0 && brightness <= 255
        ? Math.round(brightness * 100 / 255) : undefined };
    } catch { signal.throwIfAborted(); return { id, state: 'unavailable' }; }
  }
  return async (command, signal) => {
    if (command.action === 'list') return Promise.all(command.ids.map(id => read(id, signal)));
    if (command.action === 'read') return [await read(command.id, signal)];

    const target = targetState(command);
    const domain = command.id.split('.')[0];
    const body = { entity_id: command.id, ...(command.action === 'brightness' && target === 'on' ? { brightness_pct: command.brightnessPercent } : {}) };
    try {
      const response = await request(`services/${domain}/turn_${target}`, signal, body);
      await response.body?.cancel();
      if (!response.ok && response.status < 500 && response.status !== 408) {
        throw new RequestError(503, 'Home Assistant did not accept the smart-home command.');
      }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof RequestError) throw error;
      // A timeout or lost response can follow an applied command. Only read the state.
    }

    const confirmation = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
    let measured: HomeReadback = { id: command.id, state: 'unavailable' };
    try {
      while (!confirmation.aborted) {
        measured = await read(command.id, confirmation);
        if (matchesTarget(command, measured)) break;
        await delay(250, undefined, { signal: confirmation });
      }
    } catch (error) {
      if (!confirmation.aborted) throw error;
    }
    signal.throwIfAborted();
    return [measured];
  };
}

function validPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100;
}

function outcomeFor(device: HomePreparedAction, status: HomeActivityOutcome['status']): HomeActivityOutcome {
  return { kind: 'device', target: device.name, action: device.action, status };
}

export class HomeControls {
  private constructor(private readonly devices: HomeDevice[], private readonly exchange: HomeExchange) {}

  static fromExchange(env: NodeJS.ProcessEnv, exchange: HomeExchange): HomeControls | undefined {
    const devices = approvedDevices(env);
    if (devices) return new HomeControls(devices, exchange);
  }

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): HomeControls | undefined {
    const exchange = haExchange(env, fetchImpl, false);
    if (exchange) return HomeControls.fromExchange(env, exchange);
  }

  static fromWorkerEnvironment(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch = fetch,
    route?: (homeAssistant: HomeExchange) => HomeExchange): HomeControls | undefined {
    const exchange = haExchange(env, fetchImpl, true);
    if (exchange) return HomeControls.fromExchange(env, route ? route(exchange) : exchange);
  }

  private find(id: unknown): HomeDevice {
    const device = this.devices.find(candidate => candidate.id === id);
    if (!device) throw new RequestError(404, 'Choose an approved smart-home device.');
    return device;
  }

  // Both the relay and the LAN worker validate their own allowlist before dispatching a command.
  private command(input: Record<string, unknown>): HomeCommand {
    const { action, id, brightnessPercent } = input;
    if (action === 'list') {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 16 || new Set(input.ids).size !== input.ids.length) {
        throw new RequestError(400, 'Choose approved devices to read.');
      }
      return { action, ids: input.ids.map(value => this.find(value).id) };
    }
    const device = this.find(id);
    if (action === 'read' || action === 'on' || action === 'off') return { action, id: device.id };
    if (action !== 'brightness') throw new RequestError(400, 'Choose a supported control.');
    if (!device.dimmable || !validPercent(brightnessPercent)) {
      throw new RequestError(400, 'Choose a brightness between zero and 100 for an approved dimmable light.');
    }
    return { action, id: device.id, brightnessPercent };
  }

  async execute(input: Record<string, unknown>, signal: AbortSignal): Promise<HomeState[]> {
    signal.throwIfAborted();
    const command = this.command(input);
    return this.confirm(command, await this.exchange(command, signal));
  }

  confirm(command: HomeCommand, rows: unknown): HomeState[] {
    const ids = command.action === 'list' ? command.ids : [command.id];
    const unconfirmed = () => new RequestError(502, 'The request was sent, but Saoirse could not confirm the device state.');
    if (!Array.isArray(rows) || rows.length !== ids.length) throw unconfirmed();
    const states = ids.map(id => {
      const row = rows.find(value => value?.id === id);
      if (!row || !['on', 'off', 'unavailable'].includes(row.state)) throw unconfirmed();
      const { name, type, dimmable } = this.find(id);
      const brightnessPercent = dimmable && row.state === 'off' ? 0 :
        dimmable && row.state === 'on' && validPercent(row.brightnessPercent) ? row.brightnessPercent : undefined;
      return { id, name, type, state: row.state as HomeState['state'], brightnessPercent };
    });
    if (command.action !== 'list' && command.action !== 'read' && !matchesTarget(command, states[0])) throw unconfirmed();
    return states;
  }

  list(signal: AbortSignal): Promise<HomeState[]> {
    return this.execute({ action: 'list', ids: this.devices.map(device => device.id) }, signal);
  }

  async apply(input: Record<string, unknown>, signal: AbortSignal): Promise<HomeState> {
    if (!['on', 'off', 'brightness'].includes(String(input.action))) throw new RequestError(400, 'Choose a supported control.');
    return (await this.execute(input, signal))[0];
  }

  private namedDevice(name: string): HomeDevice | undefined {
    const numbered = /^(?:bedroom )?(?:plug|outlet) ([1-4])$/.exec(name);
    const matches = this.devices.filter(device => alias(device.name) === name ||
      (numbered && stripNumber(device.id) === Number(numbered[1])));
    return matches.length === 1 ? matches[0] : undefined;
  }

  prepareDeviceAction(step: HomeDeviceAction, voice = false): HomePreparedAction {
    const name = alias(step.name);
    const exact = this.namedDevice(name);
    const target = voice ? this.matchName(name, true) : exact && { device: exact };
    if (!target) throw new RequestError(404, 'I couldn’t match one of those names. Choose an approved device.');
    if ('ambiguousNumber' in target) {
      throw new RequestError(409, `I found more than one approved light numbered ${target.ambiguousNumber}. Say its full name.`);
    }
    const device = target.device;
    if (step.action === 'brightness') {
      if (!device.dimmable || !validPercent(step.brightnessPercent)) {
        throw new RequestError(400, 'Choose a brightness between zero and 100 for an approved dimmable light.');
      }
      return { id: device.id, name: device.name, action: step.action, brightnessPercent: step.brightnessPercent };
    }
    return { id: device.id, name: device.name, action: step.action };
  }

  runDeviceAction(device: HomePreparedAction, signal: AbortSignal): Promise<HomeState> {
    return this.apply(device, signal);
  }

  async speak(request: HomeRequest, signal: AbortSignal, report?: (outcome: string) => void,
    record?: (outcomes: HomeActivityOutcome[]) => void): Promise<string> {
    if (request.action === 'list') return `The approved devices are ${this.devices.map(device => device.name).join(', ')}.`;
    let outcome: HomeActivityOutcome | undefined;
    try {
      if (request.action === 'mixed') return await this.speakMixed(request.actions, signal, report, record);
      if ('names' in request) return await this.speakNamedGroup(request.names, request.action, signal, report, record);
      if (lightGroup.test(request.name)) return await this.speakLights(request.action, signal, report, record);
      const target = this.matchName(request.name);
      if (!target) {
        report?.('no approved device matched');
        return 'I couldn’t match that name to an approved smart-home device.';
      }
      if ('ambiguousNumber' in target) {
        report?.('numbered light alias is ambiguous');
        return `I found more than one approved light numbered ${target.ambiguousNumber}. Say the full name of the one you want.`;
      }
      const { device, source } = target;
      if (request.action !== 'status') outcome = { kind: 'device', target: device.name, action: request.action, status: 'unconfirmed' };
      const [state] = await this.execute({ ...request, action: request.action === 'status' ? 'read' : request.action, id: device.id }, signal);
      if (state.state === 'unavailable') {
        report?.('device state unavailable');
        return `I couldn’t read ${device.name} just now.`;
      }
      if (outcome) outcome.status = 'confirmed';
      report?.(`${request.action} confirmed via ${source}`);
      return request.action === 'brightness' && state.state === 'on'
        ? `${device.name} is set to ${state.brightnessPercent} percent.` : `${device.name} is ${state.state}.`;
    } catch (error) {
      report?.(signal.aborted ? 'request interrupted' : error instanceof RequestError
        ? `request failed with code ${error.status}` : 'request could not be confirmed');
      return error instanceof RequestError ? error.message : 'The smart-home request couldn’t be confirmed.';
    } finally {
      if (outcome) record?.([outcome]);
    }
  }

  private matchName(name: string, namedGroup = false): DeviceMatch | undefined {
    const lookup = numberedLightAlias(name);
    const exact = this.namedDevice(name);
    if (exact && (!namedGroup || !lookup || (lookup.tapo && exact.type === 'light'))) return { device: exact, source: 'device name' };
    if (!lookup) return;
    const matches = this.devices.filter(candidate => matchesLightAlias(candidate, lookup));
    if (matches.length > 1) return { ambiguousNumber: lookup.number };
    if (matches.length === 1) return { device: matches[0], source: 'numbered light alias' };
  }

  private async speakNamedGroup(names: string[], action: Power, signal: AbortSignal,
    report?: (outcome: string) => void, record?: (outcomes: HomeActivityOutcome[]) => void): Promise<string> {
    if (names.length < 2 || names.length > 16) return 'Give me between two and sixteen approved device names.';
    const selected = new Map<string, HomeDevice>();
    for (const name of names) {
      const target = this.matchName(name, true);
      if (!target) {
        report?.('named group had an unapproved target');
        return 'I couldn’t match one of those names. Say the full names of the approved devices.';
      }
      if ('ambiguousNumber' in target) {
        report?.('named group had an ambiguous target');
        return `I found more than one approved light numbered ${target.ambiguousNumber}. Say its full name.`;
      }
      selected.set(target.device.id, target.device);
    }
    const outcomes = await this.runGroup([...selected.values()].map(({ id, name }) => ({ id, name, action })), signal);
    record?.(outcomes);
    const succeeded = outcomes.filter(result => result.status === 'confirmed').map(result => result.target);
    const unconfirmed = outcomes.filter(result => result.status !== 'confirmed').map(result => result.target);
    report?.(`named group ${action} confirmed ${succeeded.length} of ${selected.size}`);
    const success = succeeded.length ? `${spokenNames.format(succeeded)} ${succeeded.length === 1 ? 'is' : 'are'} ${action}.` : '';
    const failure = unconfirmed.length ? `I couldn’t confirm ${spokenNames.format(unconfirmed)}.` : '';
    return [success, failure].filter(Boolean).join(' ');
  }

  private async speakMixed(steps: HomeDeviceAction[], signal: AbortSignal, report?: (outcome: string) => void,
    record?: (outcomes: HomeActivityOutcome[]) => void): Promise<string> {
    if (steps.length < 2 || steps.length > 8) return 'Name the devices and actions for between two and eight steps.';
    const selected = new Map<string, HomePreparedAction>();
    for (const step of steps) {
      const device = this.prepareDeviceAction(step, true);
      const previous = selected.get(device.id);
      if (previous && (previous.action !== device.action ||
          previous.action === 'brightness' && device.action === 'brightness' && previous.brightnessPercent !== device.brightnessPercent)) {
        report?.('mixed group contained conflicting actions');
        return `I heard conflicting actions for ${device.name}. Choose one action for each device.`;
      }
      selected.set(device.id, device);
    }
    const outcomes = await this.runGroup([...selected.values()], signal);
    record?.(outcomes);
    const confirmed = outcomes.filter(outcome => outcome.status === 'confirmed');
    report?.(`mixed group confirmed ${confirmed.length} of ${outcomes.length}`);
    return outcomes.map(outcome => outcome.status === 'confirmed'
      ? outcome.action === 'brightness' ? `${outcome.target} brightness is set.` : `${outcome.target} is ${outcome.action}.`
      : `I couldn’t confirm ${outcome.target}.`).join(' ');
  }

  private async speakLights(action: Action | 'status', signal: AbortSignal,
    report?: (outcome: string) => void, record?: (outcomes: HomeActivityOutcome[]) => void): Promise<string> {
    const lights = this.devices.filter(device => device.type === 'light');
    if (!lights.length) return 'There are no approved lights to control.';
    if (action === 'brightness') return 'Tell me which light you want to dim.';
    if (action === 'status') {
      const states = await this.execute({ action: 'list', ids: lights.map(light => light.id) }, signal);
      return states.map(light => light.state === 'unavailable'
        ? `I couldn’t read ${light.name}.` : `${light.name} is ${light.state}.`).join(' ');
    }
    const outcomes = await this.runGroup(lights.map(({ id, name }) => ({ id, name, action })), signal);
    record?.(outcomes);
    const confirmed = outcomes.filter(outcome => outcome.status === 'confirmed').length;
    report?.(`light group ${action} confirmed ${confirmed} of ${lights.length}`);
    if (lights.length === 1) return confirmed ? `${lights[0].name} is ${action}.` : `I couldn’t confirm ${lights[0].name} is ${action}.`;
    if (confirmed === lights.length) return `All ${confirmed} approved lights are ${action}.`;
    if (!confirmed) return `I couldn’t confirm any of the ${lights.length} approved lights are ${action}.`;
    return `I confirmed ${confirmed} of the ${lights.length} approved lights ${confirmed === 1 ? 'is' : 'are'} ${action}.`;
  }

  private async runGroup(devices: HomePreparedAction[], signal: AbortSignal): Promise<HomeActivityOutcome[]> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(LIGHT_GROUP_TIMEOUT_MS)]);
    const outcomes: HomeActivityOutcome[] = [];
    // The outbound bridge accepts one command at a time. Check each device before sending the next write.
    for (const device of devices) {
      const outcome = outcomeFor(device, 'skipped');
      if (!deadline.aborted) {
        try {
          await this.runDeviceAction(device, deadline);
          outcome.status = 'confirmed';
        } catch {
          outcome.status = 'unconfirmed';
        }
      }
      outcomes.push(outcome);
    }
    return outcomes;
  }
}
