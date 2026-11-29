import { RequestError } from './companion.js';

type HomeDevice = { id: string; name: string; type: 'light' | 'switch'; dimmable: boolean };
type HomeState = Omit<HomeDevice, 'dimmable'> & {
  state: 'on' | 'off' | 'unavailable';
  brightnessPercent?: number;
};
type Action = 'on' | 'off' | 'brightness';
export type HomeRequest = { action: Action | 'status'; name: string; brightnessPercent?: number } | { action: 'list' };

function alias(value: string): string {
  return value.trim().toLowerCase().replace(/^(?:the|my)\s+/, '').replace(/\s+/g, ' ');
}

export function parseHomeRequest(text: string): HomeRequest | undefined {
  const words = text.trim().replace(/^(?:(?:hi|hey)[,\s]+(?:stack[ -]?(?:chan|chen)|saoirse)[\s,.!?]+)?(?:please,?\s+)?/i, '')
    .replace(/[.?!]+$/, '');
  if (/^(?:list|show me) (?:my |the )?smart home devices$/i.test(words)) return { action: 'list' };
  const prefix = /^smart home[, ]+(.+)$/i.exec(words);
  const command = prefix?.[1] ?? words;
  const dim = /^(?:dim|set)\s+(.+?)(?:\s+brightness)?\s+(?:to|at)\s+(\d{1,3})\s*(?:%|percent)$/i.exec(command);
  const prefixAction = /^turn\s+(on|off)\s+(.+)$/i.exec(command);
  const suffixAction = /^turn\s+(.+?)\s+(on|off)$/i.exec(command);
  const change = prefixAction?.[1] ?? suffixAction?.[2];
  const state = /^(?:is|are)\s+(.+?)\s+(?:on|off)$/i.exec(command);
  const target = dim?.[1] ?? prefixAction?.[2] ?? suffixAction?.[1] ?? state?.[1];
  if (!target || target.length > 80 || /\b(?:and|then|or|your|saoirse|stack[ -]?chan)\b/i.test(target)) return;
  const name = alias(target);
  if (!prefix && !/\b(?:lights?|lamp|bulb|outlet|plug|switch)\b/i.test(name)) return;
  if (dim) return { name, action: 'brightness', brightnessPercent: Number(dim[2]) };
  if (change) return { name, action: change.toLowerCase() as 'on' | 'off' };
  return { name, action: 'status' };
}

export class HomeControls {
  private constructor(private readonly origin: string, private readonly token: string,
    private readonly devices: HomeDevice[], private readonly fetchImpl: typeof fetch) {}

  static fromEnvironment(env: NodeJS.ProcessEnv = process.env, fetchImpl: typeof fetch = fetch): HomeControls | undefined {
    const { SAOIRSE_HOME_ASSISTANT_URL, SAOIRSE_HOME_ASSISTANT_TOKEN, SAOIRSE_HOME_ASSISTANT_DEVICES } = env;
    if (!SAOIRSE_HOME_ASSISTANT_URL || !SAOIRSE_HOME_ASSISTANT_TOKEN?.trim() || !SAOIRSE_HOME_ASSISTANT_DEVICES) return;
    try {
      const url = new URL(SAOIRSE_HOME_ASSISTANT_URL);
      if (url.protocol !== 'https:' || url.pathname !== '/' || url.username || url.password || url.search || url.hash) return;
      const entries: unknown = JSON.parse(SAOIRSE_HOME_ASSISTANT_DEVICES);
      if (!Array.isArray(entries) || entries.length < 1 || entries.length > 16) return;
      const devices: HomeDevice[] = [];
      for (const entry of entries) {
        if (!entry || typeof entry.id !== 'string' || !/^(?:light|switch)\.[a-z0-9_]{1,80}$/.test(entry.id) ||
            typeof entry.name !== 'string' || !entry.name.trim() || entry.name.length > 60 ||
            devices.some(device => device.id === entry.id || alias(device.name) === alias(entry.name))) return;
        const type = entry.id.startsWith('light.') ? 'light' : 'switch';
        devices.push({ id: entry.id, name: entry.name.trim(), type, dimmable: type === 'light' && entry.dimmable === true });
      }
      return new HomeControls(url.origin, SAOIRSE_HOME_ASSISTANT_TOKEN.trim(), devices, fetchImpl);
    } catch { return undefined; }
  }

  private async request(path: string, signal: AbortSignal, body?: Record<string, unknown>) {
    const response = await this.fetchImpl(`${this.origin}/api/${path}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    });
    if (!response.ok) throw new RequestError(503, 'Saoirse could not reach Home Assistant.');
    return response;
  }

  private async read(device: HomeDevice, signal: AbortSignal): Promise<HomeState> {
    const { id, name, type, dimmable } = device;
    try {
      const value = await (await this.request(`states/${id}`, signal)).json();
      const state = value?.state === 'on' || value?.state === 'off' ? value.state : 'unavailable';
      const brightness = value?.attributes?.brightness;
      const brightnessPercent = dimmable && state === 'off' ? 0 :
        dimmable && state === 'on' && Number.isFinite(brightness) && brightness >= 0 && brightness <= 255
          ? Math.round(brightness * 100 / 255) : undefined;
      return { id, name, type, state, brightnessPercent };
    } catch { return { id, name, type, state: 'unavailable' }; }
  }

  async list(signal: AbortSignal): Promise<HomeState[]> {
    return Promise.all(this.devices.map(device => this.read(device, signal)));
  }

  async apply(input: Record<string, unknown>, signal: AbortSignal): Promise<HomeState> {
    const device = this.devices.find(candidate => candidate.id === input.id);
    if (!device) throw new RequestError(404, 'Choose an approved smart-home device.');
    const { action, brightnessPercent } = input;
    if (action !== 'on' && action !== 'off' && action !== 'brightness') throw new RequestError(400, 'Choose a supported control.');
    if (action === 'brightness' && (!device.dimmable || typeof brightnessPercent !== 'number' ||
        !Number.isInteger(brightnessPercent) || brightnessPercent < 0 || brightnessPercent > 100)) {
      throw new RequestError(400, 'Choose a brightness between zero and 100 for an approved dimmable light.');
    }
    const target = action === 'off' || action === 'brightness' && brightnessPercent === 0 ? 'off' : 'on';
    const body = { entity_id: device.id, ...(action === 'brightness' && target === 'on' ? { brightness_pct: brightnessPercent } : {}) };
    const response = await this.request(`services/${device.type}/turn_${target}`, signal, body);
    await response.body?.cancel();
    const state = await this.read(device, signal);
    if (state.state !== target || action === 'brightness' && target === 'on' &&
        (state.brightnessPercent === undefined || Math.abs(state.brightnessPercent - (brightnessPercent as number)) > 1)) {
      throw new RequestError(502, 'The command was sent, but Saoirse could not confirm the device state.');
    }
    return state;
  }

  async speak(request: HomeRequest, signal: AbortSignal): Promise<string> {
    if (request.action === 'list') return `The approved devices are ${this.devices.map(device => device.name).join(', ')}.`;
    const device = this.devices.find(candidate => alias(candidate.name) === request.name);
    if (!device) return 'I couldn’t match that name to an approved smart-home device.';
    try {
      const state = request.action === 'status' ? await this.read(device, signal) :
        await this.apply({ ...request, id: device.id }, signal);
      if (state.state === 'unavailable') return `I couldn’t read ${device.name} just now.`;
      return request.action === 'brightness' && state.state === 'on'
        ? `${device.name} is set to ${state.brightnessPercent} percent.` : `${device.name} is ${state.state}.`;
    } catch (error) {
      return error instanceof RequestError ? error.message : 'The smart-home request couldn’t be confirmed.';
    }
  }
}
