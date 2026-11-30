import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runHomeBridgeWorker } from '../src/home_bridge_worker.js';
import { HomeControls } from '../src/home_control.js';
import { routeTapoBulbs } from '../src/tapo_bulbs.js';

const bulb = 'light.saoirse_tapo_1';
const missing = 'light.saoirse_tapo_2';
const unapproved = 'light.saoirse_tapo_3';
const outlet = 'switch.desk';
const env = {
  SAOIRSE_HOME_RELAY_URL: 'https://relay.example.test',
  SAOIRSE_HOME_BRIDGE_TOKEN: 'b'.repeat(40),
  SAOIRSE_HOME_ASSISTANT_URL: 'http://192.168.10.4:8123',
  SAOIRSE_HOME_ASSISTANT_TOKEN: 'local-fixture-token',
  SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([
    { id: outlet, name: 'Desk outlet' }, { id: bulb, name: 'Tapo bulb 1', dimmable: true },
    { id: missing, name: 'Tapo bulb 2', dimmable: true },
  ]),
};
const dirs: string[] = [];
const signal = new AbortController().signal;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(directory => rm(directory, { recursive: true, force: true })));
});

async function fixture(readings: unknown, mode = 0o600) {
  const directory = await mkdtemp(join(tmpdir(), 'saoirse-tapo-test-'));
  dirs.push(directory);
  const commandLog = join(directory, 'commands.jsonl');
  const executable = join(directory, 'venv/bin/python');
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  await mkdir(join(directory, 'venv/bin'), { recursive: true });
  await writeFile(join(directory, 'targets.json'), JSON.stringify({
    [bulb]: { host: '192.168.10.5', mac: '000000000005' },
    [unapproved]: { host: '192.168.10.6', mac: '000000000006' },
  }), { mode });
  const program = `
    const fs = require('node:fs');
    const command = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (process.env.SAOIRSE_HOME_ASSISTANT_TOKEN) process.exit(9);
    fs.appendFileSync(${JSON.stringify(commandLog)}, JSON.stringify(command) + '\\n');
    process.stdout.write(${JSON.stringify(JSON.stringify(readings))});`;
  await writeFile(executable, `#!/bin/sh\nexec ${quote(process.execPath)} -e ${quote(program)}\n`, { mode: 0o700 });
  return { directory, commandLog };
}

describe('local Tapo bulb routing', () => {
  it('routes one approved bulb write through the worker without handing it either Home Assistant route or credential', async () => {
    vi.stubEnv('SAOIRSE_HOME_ASSISTANT_TOKEN', 'must-not-reach-helper');
    const { directory, commandLog } = await fixture([{ id: bulb, state: 'on', brightnessPercent: 42 }]);
    const stop = new AbortController();
    const id = '8d467f83-16b1-457f-a350-398ef1462511';
    const command = { action: 'brightness', id: bulb, brightnessPercent: 42 };
    const base = env.SAOIRSE_HOME_RELAY_URL + '/api/companion/home-bridge';
    let delivered = false;
    const request = vi.fn<typeof fetch>(async (url) => {
      if (url === base + '/poll' && !delivered) {
        delivered = true;
        return Response.json({ id, expiresAt: Date.now() + 13_000, command });
      }
      return new Response(null, { status: 204 });
    });
    await runHomeBridgeWorker({ ...env, SAOIRSE_TAPO_DIRECTORY: directory }, stop.signal, request, async () => { stop.abort(); });
    expect(request.mock.calls.every(([url]) => String(url).startsWith(base))).toBe(true);
    const ack = request.mock.calls.find(([url]) => url === base + '/result')?.[1];
    expect(JSON.parse(String(ack?.body))).toMatchObject({
      id, ok: true, states: [{ id: bulb, name: 'Tapo bulb 1', state: 'on', brightnessPercent: 42 }],
    });
    expect(await readFile(commandLog, 'utf8')).toBe(JSON.stringify(command) + '\n');
  });

  it.each([
    { readings: [{ id: bulb, state: 'on' }], expected: 'on' },
    { readings: [{ id: missing, state: 'on' }], expected: 'unavailable' },
  ])('preserves outlet readback when a bulb returns $expected or has no local pin', async ({ readings, expected }) => {
    const { directory, commandLog } = await fixture(readings);
    const request = vi.fn<typeof fetch>(async () => Response.json({ state: 'off' }));
    const home = HomeControls.fromWorkerEnvironment(env, request, routeTapoBulbs(directory))!;
    await expect(home.list(signal)).resolves.toMatchObject([
      { id: outlet, state: 'off' }, { id: bulb, state: expected }, { id: missing, state: 'unavailable' },
    ]);
    expect(request.mock.calls.map(([url]) => url)).toEqual([env.SAOIRSE_HOME_ASSISTANT_URL + '/api/states/' + outlet]);
    expect(JSON.parse(await readFile(commandLog, 'utf8'))).toEqual({ action: 'list', ids: [bulb] });
    await expect(home.apply({ action: 'on', id: unapproved }, signal)).rejects.toMatchObject({ status: 404 });
    await expect(home.apply({ action: 'on', id: missing }, signal)).rejects.toMatchObject({ status: 502 });
    expect((await readFile(commandLog, 'utf8')).trim().split('\n')).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('fails closed for a nonprivate target file while preserving Home Assistant', async () => {
    const { directory, commandLog } = await fixture([], 0o644);
    const request = vi.fn<typeof fetch>(async () => Response.json({ state: 'off' }));
    const home = HomeControls.fromWorkerEnvironment(env, request, routeTapoBulbs(directory))!;
    await expect(home.list(signal)).resolves.toMatchObject([
      { id: outlet, state: 'off' }, { id: bulb, state: 'unavailable' }, { id: missing, state: 'unavailable' },
    ]);
    expect(request).toHaveBeenCalledTimes(1);
    await expect(readFile(commandLog)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
