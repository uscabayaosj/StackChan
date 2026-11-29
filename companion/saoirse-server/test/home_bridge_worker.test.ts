import { describe, expect, it, vi } from 'vitest';
import { runHomeBridgeWorker } from '../src/home_bridge_worker.js';

const env = {
  SAOIRSE_HOME_RELAY_URL: 'https://relay.example.test',
  SAOIRSE_HOME_BRIDGE_TOKEN: 'b'.repeat(40),
  SAOIRSE_HOME_ASSISTANT_URL: 'http://192.168.10.4:8123',
  SAOIRSE_HOME_ASSISTANT_TOKEN: 'local-fixture-token',
  SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([{ id: 'switch.desk', name: 'Desk outlet' }]),
};
const id = '8d467f83-16b1-457f-a350-398ef1462511';
const command = { action: 'on', id: 'switch.desk' };
const base = env.SAOIRSE_HOME_RELAY_URL + '/api/companion/home-bridge';
const state = { id: 'switch.desk', name: 'Desk outlet', type: 'switch', state: 'on' };
const empty = () => new Response(null, { status: 204 });

describe('local Home Assistant bridge worker', () => {
  it('executes a claimed command once, retries a lost ACK and recognizes a redelivery', async () => {
    const stop = new AbortController();
    const job = { id, command, expiresAt: Date.now() + 13_000 };
    let polls = 0;
    let acknowledgements = 0;
    const request = vi.fn<typeof fetch>(async (url) => {
      if (url === base + '/poll') {
        polls++;
        if (polls === 1) return Response.json(job);
        return polls === 2 ? Response.json({ ...job, id: id.toUpperCase() }) : empty();
      }
      if (url === base + '/result') {
        if (++acknowledgements === 1) throw new Error('lost reply');
        return empty();
      }
      if (url === env.SAOIRSE_HOME_ASSISTANT_URL + '/api/services/switch/turn_on') return empty();
      if (url === env.SAOIRSE_HOME_ASSISTANT_URL + '/api/states/switch.desk') return Response.json({ state: 'on' });
      throw new Error('Unexpected address');
    });
    const wait = vi.fn(async (ms: number) => { if (ms === 5_000) stop.abort(); });
    await runHomeBridgeWorker(env, stop.signal, request, wait);
    const calls = request.mock.calls;
    const home = calls.filter(([url]) => String(url).startsWith(env.SAOIRSE_HOME_ASSISTANT_URL));
    expect(home.map(([url]) => url)).toEqual([
      env.SAOIRSE_HOME_ASSISTANT_URL + '/api/services/switch/turn_on',
      env.SAOIRSE_HOME_ASSISTANT_URL + '/api/states/switch.desk',
    ]);
    for (const [url, options] of calls) {
      const token = String(url).startsWith(base) ? env.SAOIRSE_HOME_BRIDGE_TOKEN : env.SAOIRSE_HOME_ASSISTANT_TOKEN;
      expect(new Headers(options?.headers).get('Authorization')).toBe('Bearer ' + token);
      expect(options?.redirect).toBe('error');
    }
    const acks = calls.filter(([url]) => url === base + '/result').map(([, options]) => JSON.parse(String(options?.body)));
    expect(acks).toEqual(Array(3).fill({ id, ok: true, states: [state] }));
    expect(wait.mock.calls.map(([ms]) => ms)).toEqual([750, 5_000]);
  });

  it.each([
    { remaining: -500, value: command, expectedAck: false },
    { remaining: 650, value: command, expectedAck: true },
    { remaining: 13_000, value: { action: 'on', id: 'switch.unknown' }, expectedAck: true },
  ])('avoids local dispatch for stale, imminent or unapproved jobs: $remaining, $value.id', async ({ remaining, value, expectedAck }) => {
    const stop = new AbortController();
    let polls = 0;
    const request = vi.fn<typeof fetch>(async (url) => {
      if (url === base + '/poll' && ++polls === 1) return Response.json({ id, command: value, expiresAt: Date.now() + remaining });
      return empty();
    });
    await runHomeBridgeWorker(env, stop.signal, request, async () => { stop.abort(); });
    expect(request.mock.calls.every(([url]) => String(url).startsWith(base))).toBe(true);
    const acks = request.mock.calls.filter(([url]) => url === base + '/result');
    expect(acks.map(([, options]) => JSON.parse(String(options?.body)))).toEqual(expectedAck ? [{ id, ok: false }] : []);
  });

  it('stops retrying results once their lease expires', async () => {
    const stop = new AbortController();
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      let delivered = false;
      const job = { id, expiresAt: now + 1_400, command };
      const request = vi.fn<typeof fetch>(async (url) => {
        if (url === base + '/poll') {
          if (delivered) return empty();
          delivered = true;
          return Response.json(job);
        }
        return new Response(null, { status: 503 });
      });
      const wait = vi.fn(async (ms: number) => { if (ms === 5_000) stop.abort(); else now += ms; });
      await runHomeBridgeWorker(env, stop.signal, request, wait);
      expect(wait.mock.calls.map(([ms]) => ms)).toEqual([750, 650, 5_000]);
      expect(request.mock.calls.filter(([url]) => url === base + '/result')).toHaveLength(2);
    } finally { clock.mockRestore(); }
  });

  it.each([
    { SAOIRSE_HOME_RELAY_URL: 'http://relay.example.test' },
    { SAOIRSE_HOME_RELAY_URL: 'https://name:password@relay.example.test' },
    { SAOIRSE_HOME_RELAY_URL: 'https://relay.example.test/admin' },
    { SAOIRSE_HOME_RELAY_URL: 'https://relay.example.test/path/..' },
    { SAOIRSE_HOME_RELAY_URL: 'https://relay.example.test/?secret=1' },
    { SAOIRSE_HOME_RELAY_URL: 'https://relay.example.test/#frag' },
    { SAOIRSE_HOME_BRIDGE_TOKEN: 'short' },
    { SAOIRSE_HOME_BRIDGE_TOKEN: 'x'.repeat(129) },
    { SAOIRSE_HOME_BRIDGE_TOKEN: '='.repeat(32) },
    { SAOIRSE_HOME_ASSISTANT_TOKEN: env.SAOIRSE_HOME_BRIDGE_TOKEN },
    { SAOIRSE_HOME_ASSISTANT_URL: 'https://public.example.test' },
  ])('validates both endpoints and credential separation before polling', async (overrides) => {
    const request = vi.fn<typeof fetch>();
    await expect(runHomeBridgeWorker({ ...env, ...overrides }, new AbortController().signal, request)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});
