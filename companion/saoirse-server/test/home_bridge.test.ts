import { describe, expect, it, vi } from 'vitest';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { HomeBridge } from '../src/home_bridge.js';
import { HomeControls } from '../src/home_control.js';

const env = {
  SAOIRSE_HOME_BRIDGE_TOKEN: 'A'.repeat(48),
  SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([
    { id: 'switch.desk', name: 'Desk outlet' },
    { id: 'light.bulb', name: 'Desk bulb', dimmable: true },
  ]),
};
const id = 'b63195a7-64ff-4a35-8d93-53c00b5a17ae';
const set = { action: 'brightness' as const, id: 'light.bulb', brightnessPercent: 49 };
const signal = new AbortController().signal;

function database() {
  const call = vi.fn<(chunks: TemplateStringsArray, ...args: unknown[]) => Promise<Record<string, unknown>[]>>();
  return { call, sql: call as unknown as NeonQueryFunction<false, false> };
}

describe('outbound Home Assistant bridge', () => {
  it('requires a dedicated strong token and approved named devices, independently of HA credentials', () => {
    const { sql } = database();
    const bridge = HomeBridge.fromEnvironment(sql, env)!;
    expect(bridge.authorized('Bearer ' + env.SAOIRSE_HOME_BRIDGE_TOKEN)).toBe(true);
    expect(bridge.authorized('Bearer wrong')).toBe(false);
    for (const key of ['COMPANION_TOKEN', 'SAOIRSE_DEVICE_TOKEN', 'OTA_SECRET', 'SAOIRSE_HOME_ASSISTANT_TOKEN']) {
      expect(HomeBridge.fromEnvironment(sql, { ...env, [key]: env.SAOIRSE_HOME_BRIDGE_TOKEN })).toBeUndefined();
    }
    expect(HomeBridge.fromEnvironment(sql, { ...env, SAOIRSE_HOME_BRIDGE_TOKEN: 'short' })).toBeUndefined();
    expect(HomeBridge.fromEnvironment(sql, { ...env, SAOIRSE_HOME_ASSISTANT_DEVICES: '[]' })).toBeUndefined();
  });

  it('accepts only pinned private console addresses for the HA worker and preserves cloud HTTPS rules', () => {
    const local = { ...env, SAOIRSE_HOME_ASSISTANT_TOKEN: 'fixture' };
    for (const address of ['http://192.168.1.20:8123','http://127.0.0.1:8123','http://localhost:8123','https://[fd12:3456::1]:8123']) {
      expect(HomeControls.fromWorkerEnvironment({ ...local, SAOIRSE_HOME_ASSISTANT_URL: address })).toBeDefined();
    }
    for (const address of ['https://example.test','http://100.30.0.2','https://127.0.0.1@8.8.8.8','http://192.168.1.2/path','http://127.0.0.1?token=1']) {
      expect(HomeControls.fromWorkerEnvironment({ ...local, SAOIRSE_HOME_ASSISTANT_URL: address })).toBeUndefined();
    }
    expect(HomeControls.fromEnvironment({ ...local, SAOIRSE_HOME_ASSISTANT_URL: 'http://192.168.1.20:8123' })).toBeUndefined();
  });

  it('rejects unsupported outlets or ambiguous names before enqueue, and lists approved names by voice locally', async () => {
    const { sql, call } = database();
    const controls = HomeBridge.fromEnvironment(sql, env)!.controls;
    await expect(controls.apply({ action:'on', id:'switch.other' },signal)).rejects.toMatchObject({ status:404 });
    await expect(controls.apply({ action:'brightness', id:'switch.desk', brightnessPercent:50 },signal)).rejects.toMatchObject({ status:400 });
    await expect(controls.apply({ action:'list' },signal)).rejects.toMatchObject({ status:400 });
    expect(await controls.speak({ action:'list' },signal)).toMatch(/Desk outlet, Desk bulb/);
    expect(call).not.toHaveBeenCalled();
  });

  it('claims a live job once and serializes PostgreSQL sub-ms lease times to integer Unix ms', async () => {
    const { sql, call } = database();
    call.mockResolvedValueOnce([{ id, command:set, expiresAt:1_799_999_987_333.753 }]).mockResolvedValueOnce([]);
    const bridge = HomeBridge.fromEnvironment(sql,env)!;
    expect(await bridge.claim()).toEqual({ id,command:set, expiresAt:1_799_999_987_333 });
    expect(await bridge.claim()).toBeUndefined();
    const statement = call.mock.calls[0][0].join('?');
    expect(statement).toMatch(/SET state = 'claimed'/);
    expect(statement).toMatch(/state = 'queued' AND expires_at >/);
  });

  it('skips idle database polls and falls back to the durable slot on cache failure', async () => {
    const { sql, call } = database();
    const get = vi.fn(async (key: string) => key.endsWith('idle') ? 1 : null);
    const cache = {get, set:vi.fn(async () => {})};
    const bridge = HomeBridge.fromEnvironment(sql,env,cache)!;
    expect(await bridge.claim()).toBeUndefined();
    expect(call).not.toHaveBeenCalled();
    get.mockRejectedValueOnce(new Error('cache offline'));
    call.mockResolvedValueOnce([]);
    expect(await bridge.claim()).toBeUndefined();
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('only stores matching measurements and builds names and capability data from the relay allowlist', async () => {
    const { sql, call } = database();
    call.mockResolvedValueOnce([{ command:set }]).mockResolvedValueOnce([]);
    const bridge = HomeBridge.fromEnvironment(sql,env)!;
    await bridge.finish({ id,ok:true,states:[{id:'light.bulb',state:'on',brightnessPercent:50,name:'external',extra:'never store this'}]});
    const stored = JSON.parse(String(call.mock.calls[1][1]));
    expect(stored).toEqual({ ok:true,states:[{ id:'light.bulb',state:'on',brightnessPercent:50,type:'light',name:'Desk bulb' }] });
  });

  it.each([
    [{id:'switch.desk',state:'on'}], [{id:'light.bulb',state:'off'}], [{id:'light.bulb',state:'on',brightnessPercent:100}],
  ])('records failed confirmation for an incorrect readback (%j)',async state => {
    const { sql,call } = database();
    call.mockResolvedValueOnce([{ command:set }]).mockResolvedValueOnce([]);
    await HomeBridge.fromEnvironment(sql,env)!.finish({id,ok:true,states:[state]});
    expect(JSON.parse(String(call.mock.calls[1][1]))).toEqual({ok:false});
  });

  it('ignores a repeated or expired ACK and rejects malformed ACK IDs',async () => {
    const { sql,call } = database();
    call.mockResolvedValue([]);
    const bridge = HomeBridge.fromEnvironment(sql,env)!;
    await bridge.finish({id,ok:false});
    await expect(bridge.finish({ id:'unknown', ok:true, states:[] })).rejects.toMatchObject({status:400});
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].join('')).toMatch(/^SELECT/);
  });

  it('returns a busy result without overwriting an active job',async () => {
    const { sql,call } = database();
    let now = 1_800_000_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    call.mockImplementationOnce(async () => { now += 20_000; return []; });
    try {
      await expect(HomeBridge.fromEnvironment(sql,env)!.controls.apply(set,signal)).rejects.toMatchObject({status:409});
    } finally { clock.mockRestore(); }
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0].join('')).toContain("state = 'consumed' OR companion_home_bridge.expires_at");
  });

  it('serializes three overlapping requests across different relay instances', async () => {
    const { sql, call } = database();
    const admitted: { id: string; power: string; device: string }[] = [];
    let active: typeof admitted[number] | undefined;
    call.mockImplementation(async (chunks, ...params) => {
      const statement = chunks.join('');
      const jobId = String(params[0]);
      if (statement.startsWith('INSERT')) {
        if (active) return [];
        const command = JSON.parse(String(params[1]));
        active = { id: jobId, power: command.action, device: command.id };
        admitted.push(active);
        return [{ id: jobId, expiresAt: Date.now() + 13_000 }];
      }
      if (statement.includes('RETURNING result') && active?.id === jobId) {
        const result = { ok: true, states: [{ id: active.device, state: active.power }] };
        active = undefined;
        return [{ result }];
      }
      throw new Error('Unexpected bridge query');
    });
    const devices = ['light.bulb', 'switch.desk', 'light.bulb'];
    const powers = ['on', 'off', 'off'];
    const results = await Promise.all(devices.map((id, index) => HomeBridge.fromEnvironment(sql, env)!.controls
      .apply({ action: powers[index], id }, signal)));
    expect(results.map(device => ({ id: device.id, state: device.state }))).toEqual(devices.map((id, index) => ({ id, state: powers[index] })));
    expect(admitted).toHaveLength(3);
    expect(new Set(admitted.map(job => job.id)).size).toBe(3);
    expect(call.mock.calls.filter(([chunks]) => chunks[0].startsWith('INSERT')).length).toBeGreaterThan(3);
  });

  it('stops waiting for a busy slot when the requester cancels', async () => {
    const { sql, call } = database();
    const controller = new AbortController();
    call.mockImplementationOnce(async () => { controller.abort(); return []; });
    await expect(HomeBridge.fromEnvironment(sql, env)!.controls.apply(set, controller.signal)).rejects.toMatchObject({ status: 504 });
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0][0][0]).toMatch(/^INSERT/);
  });

  it('returns the confirmed state from a completed request',async () => {
    const { sql,call } = database();
    call.mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }])
      .mockResolvedValueOnce([{ result:{ok:true,states:[{id:'light.bulb',state:'on',brightnessPercent:49}]} }]);
    const actual = await HomeBridge.fromEnvironment(sql,env)!.controls.apply(set,signal);
    expect(actual).toMatchObject({id:'light.bulb',state:'on',brightnessPercent:49});
    expect(JSON.parse(String(call.mock.calls[0][2]))).toEqual(set);
  });

  it('checks the same device after a failed confirmation without enqueueing another write', async () => {
    const { sql, call } = database();
    call.mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }]).mockResolvedValueOnce([{ result: { ok: false } }])
      .mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }]).mockResolvedValueOnce([{
        result: { ok: true, states: [{ id: 'light.bulb', state: 'on', brightnessPercent: 49 }] },
      }]);
    const result = await HomeBridge.fromEnvironment(sql, env)!.controls.apply(set, signal);
    expect(result).toMatchObject({ id: 'light.bulb', state: 'on', brightnessPercent: 49 });
    expect([call.mock.calls[0], call.mock.calls[2]].map(args => JSON.parse(String(args[2])))).toEqual([
      set, { action: 'read', id: 'light.bulb' },
    ]);
  });

  it('reads back the same device after an accepted write misses its acknowledgement deadline', async () => {
    const { sql, call } = database();
    call.mockResolvedValueOnce([{ id, expiresAt: Date.now() - 1 }]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }]).mockResolvedValueOnce([{
        result: { ok: true, states: [{ id: 'light.bulb', state: 'on', brightnessPercent: 49 }] },
      }]);
    const result = await HomeBridge.fromEnvironment(sql, env)!.controls.apply(set, signal);
    expect(result).toMatchObject({ id: 'light.bulb', state: 'on', brightnessPercent: 49 });
    expect(call.mock.calls.filter(([chunks]) => chunks[0].startsWith('INSERT')).map((args) => JSON.parse(String(args[2]))))
      .toEqual([set, { action: 'read', id: 'light.bulb' }]);
    expect(call.mock.calls[1][0].join('')).toMatch(/AND state = 'queued'/);
  });

  it('does not replay a possibly admitted write if its database response is lost', async () => {
    const { sql, call } = database();
    call.mockRejectedValueOnce(new Error('lookup response lost')).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }]).mockResolvedValueOnce([{
        result: { ok: true, states: [{ id: 'light.bulb', state: 'on', brightnessPercent: 49 }] },
      }]);
    await expect(HomeBridge.fromEnvironment(sql, env)!.controls.apply(set, signal)).resolves.toMatchObject({ state: 'on', brightnessPercent: 49 });
    expect(call.mock.calls.filter(([chunks]) => chunks[0].startsWith('INSERT')).map((args) => JSON.parse(String(args[2]))))
      .toEqual([set, { action: 'read', id: 'light.bulb' }]);
  });

  it('keeps reporting an unconfirmed change when the follow-up state remains wrong', async () => {
    const { sql, call } = database();
    call.mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }]).mockResolvedValueOnce([{ result: { ok: false } }])
      .mockResolvedValueOnce([{ id, expiresAt: Date.now() + 13_000 }]).mockResolvedValueOnce([{
        result: { ok: true, states: [{ id: 'light.bulb', state: 'on', brightnessPercent: 100 }] },
      }]);
    await expect(HomeBridge.fromEnvironment(sql, env)!.controls.apply(set, signal)).rejects.toMatchObject({ status: 502 });
    expect(call).toHaveBeenCalledTimes(4);
  });

  it('cancels a queued action safely when the requesting client aborts',async () => {
    const { sql,call } = database();
    const controller = new AbortController();
    call.mockImplementationOnce(async () => { controller.abort(); return [{ id, expiresAt: Date.now() + 13_000 }]; }).mockResolvedValue([]);
    await expect(HomeBridge.fromEnvironment(sql,env)!.controls.apply(set,controller.signal)).rejects.toMatchObject({status:504});
    expect(call.mock.calls.at(-1)![0].join('')).toMatch(/AND state = 'queued'/);
  });
});
