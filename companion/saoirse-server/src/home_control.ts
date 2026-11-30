import { setTimeout as delay } from 'node:timers/promises';
import { RequestError } from './companion.js';

type HomeDevice = { id: string; name: string; type: 'light' | 'switch'; dimmable: boolean };
export type HomeState = Omit<HomeDevice, 'dimmable'> & {
  state: 'on' | 'off' | 'unavailable';
  brightnessPercent?: number;
};
type Action = 'on' | 'off' | 'brightness';
export type HomeRequest = { action: Action | 'status'; name: string; brightnessPercent?: number } | { action: 'list' };

const deviceNumbers: Record<string, string> = { one: '1', two: '2', three: '3', four: '4' };

function alias(value: string): string {
  return value.trim().toLowerCase().replace(/^(?:the|my)\s+/, '').replace(/\s+/g, ' ')
    .replace(/^tapo (?:light(?: bulb)?|bulb)[ -]+(?=(?:(?:number|no\.) |# ?)?(?:one|two|three|four|[1-4])$)/, 'tapo bulb ')
    .replace(/\b(outlet|bulb) (?:(?:number|no\.) |# ?)?(one|two|three|four|[1-4])$/, (_, device: string, number: string) =>
      `${device} ${deviceNumbers[number] ?? number}`);
}

function lightWords(name: string): string {
  return name.replace(/[.,:‐‑–—-]/g, ' ').replace(/\s+/g, ' ').trim();
}

function numberedLightAlias(name: string): { number: string; tapo: boolean } | undefined {
  const match = /^(?:(tapo|tap o|tap oh|tap a|tappo|taco|tp link tapo) )?(?:bulb|light(?: bulb)?) (?:(?:number|no) |# ?)?(one|won|two|three|four|[1-4])$/
    .exec(lightWords(name));
  if (match) {
    const spoken = match[2];
    return { number: spoken === 'won' ? '1' : deviceNumbers[spoken] ?? spoken, tapo: Boolean(match[1]) };
  }
}

function matchesLightAlias(device: HomeDevice, lookup: { number: string; tapo: boolean }): boolean {
  if (device.type !== 'light') return false;
  const name = lightWords(alias(device.name));
  if (lookup.tapo && !/^(?:tp link )?tapo\b/.test(name)) return false;
  const number = /(?:^| )#?(one|two|three|four|[1-4])$/.exec(name)?.[1];
  return number !== undefined && (deviceNumbers[number] ?? number) === lookup.number;
}

export function parseHomeRequest(text: string): HomeRequest | undefined {
  const words = text.trim()
    .replace(/^(?:(?:okay|ok)[\s,.!?]+)?(?:(?:(?:hi|hey)[,\s]+)?(?:stack[ -]?(?:chan|chen)|saoirse)[\s,.!?]+)?/i, '')
    .replace(/^(?:(?:okay|ok|please)[\s,.!?]+)?(?:(?:can|could|would) you\s+)?(?:please,?\s+)?/i, '')
    .replace(/[.?!]+$/, '').replace(/,?\s+please$/i, '');
  if (/^(?:list|show me) (?:my |the )?smart home devices$/i.test(words)) return { action: 'list' };
  const prefix = /^smart home[, ]+(.+)$/i.exec(words);
  const command = prefix?.[1] ?? words;
  const dim = /^(?:dim|set)\s+(.+?)(?:\s+brightness)?\s+(?:to|at)\s+(\d{1,3})\s*(?:%|percent)$/i.exec(command);
  const prefixAction = /^(?:turn|switch)\s+(on|off)\s+(.+)$/i.exec(command);
  const suffixAction = /^(?:turn|switch)\s+(.+?)\s+(on|off)$/i.exec(command);
  const change = prefixAction?.[1] ?? suffixAction?.[2];
  const state = /^(?:is|are)\s+(.+?)\s+(?:on|off)$/i.exec(command);
  const target = dim?.[1] ?? prefixAction?.[2] ?? suffixAction?.[1] ?? state?.[1];
  if (!target) {
    const name = alias(command);
    if (numberedLightAlias(name)) return { action: 'status', name };
    return;
  }
  if (target.length > 80 || /\b(?:and|then|or|your|saoirse|stack[ -]?chan)\b/i.test(target)) return;
  const name = alias(target);
  if (!prefix && !/\b(?:lights?|lamp|bulb|outlet|plug|switch)\b/i.test(name)) return;
  if (dim) return { name, action: 'brightness', brightnessPercent: Number(dim[2]) };
  if (change) return { name, action: change.toLowerCase() as 'on' | 'off' };
  return { name, action: 'status' };
}

type HomeWrite =
  | { action: 'on' | 'off'; id: string }
  | { action: 'brightness'; id: string; brightnessPercent: number };
export type HomeCommand = HomeWrite | { action: 'read'; id: string } | { action: 'list'; ids: string[] };
export type HomeExchange = (command: HomeCommand, signal: AbortSignal) => Promise<unknown>;
type HomeReadback = Pick<HomeState, 'id' | 'state' | 'brightnessPercent'>;
const entityId = /^(?:light|switch)\.[a-z0-9_]{1,80}$/;
const lightGroup = /^(?:all (?:the )?)?lights$/;
const LIGHT_GROUP_TIMEOUT_MS = 32_000;

export function isLightGroupPowerRequest(request: HomeRequest): boolean {
  return (request.action === 'on' || request.action === 'off') && lightGroup.test(request.name);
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
          typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 60 ||
          devices.some(device => device.id === entry.id || alias(device.name) === alias(entry.name))) return;
      const type = entry.id.startsWith('light.') ? 'light' : 'switch';
      devices.push({ id: entry.id, name: entry.name.trim(), type, dimmable: type === 'light' && entry.dimmable === true });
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

  async speak(request: HomeRequest, signal: AbortSignal, report?: (outcome: string) => void): Promise<string> {
    if (request.action === 'list') return `The approved devices are ${this.devices.map(device => device.name).join(', ')}.`;
    try {
      if (lightGroup.test(request.name)) return await this.speakLights(request.action, signal);
      const exact = this.devices.find(candidate => alias(candidate.name) === request.name);
      let device = exact;
      if (!device) {
        const lookup = numberedLightAlias(request.name);
        if (lookup) {
          const matches = this.devices.filter(candidate => matchesLightAlias(candidate, lookup));
          if (matches.length > 1) {
            report?.('numbered light alias is ambiguous');
            return `I found more than one approved light numbered ${lookup.number}. Say the full name of the one you want.`;
          }
          device = matches[0];
        }
      }
      if (!device) {
        report?.('no approved device matched');
        return 'I couldn’t match that name to an approved smart-home device.';
      }
      const [state] = await this.execute({ ...request, action: request.action === 'status' ? 'read' : request.action, id: device.id }, signal);
      if (state.state === 'unavailable') {
        report?.('device state unavailable');
        return `I couldn’t read ${device.name} just now.`;
      }
      report?.(`${request.action} confirmed via ${exact ? 'device name' : 'numbered light alias'}`);
      return request.action === 'brightness' && state.state === 'on'
        ? `${device.name} is set to ${state.brightnessPercent} percent.` : `${device.name} is ${state.state}.`;
    } catch (error) {
      report?.(signal.aborted ? 'request interrupted' : error instanceof RequestError
        ? `request failed with code ${error.status}` : 'request could not be confirmed');
      return error instanceof RequestError ? error.message : 'The smart-home request couldn’t be confirmed.';
    }
  }

  private async speakLights(action: Action | 'status', signal: AbortSignal): Promise<string> {
    const lights = this.devices.filter(device => device.type === 'light');
    if (!lights.length) return 'There are no approved lights to control.';
    if (action === 'brightness') return 'Tell me which light you want to dim.';
    if (action === 'status') {
      const states = await this.execute({ action: 'list', ids: lights.map(light => light.id) }, signal);
      return states.map(light => light.state === 'unavailable'
        ? `I couldn’t read ${light.name}.` : `${light.name} is ${light.state}.`).join(' ');
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(LIGHT_GROUP_TIMEOUT_MS)]);
    let confirmed = 0;
    // The outbound bridge accepts one command at a time. Check each light before sending the next write.
    for (const light of lights) {
      if (deadline.aborted) break;
      try {
        await this.execute({ id: light.id, action }, deadline);
        confirmed++;
      } catch {
        signal.throwIfAborted();
      }
    }
    if (lights.length === 1) return confirmed ? `${lights[0].name} is ${action}.` : `I couldn’t confirm ${lights[0].name} is ${action}.`;
    if (confirmed === lights.length) return `All ${confirmed} approved lights are ${action}.`;
    if (!confirmed) return `I couldn’t confirm any of the ${lights.length} approved lights are ${action}.`;
    return `I confirmed ${confirmed} of the ${lights.length} approved lights ${confirmed === 1 ? 'is' : 'are'} ${action}.`;
  }
}
