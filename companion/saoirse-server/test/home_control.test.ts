import { describe, expect, it, vi } from 'vitest';
import { HomeControls, parseHomeRequest } from '../src/home_control.js';

const devices = [
  { id: 'light.desk_bulb', name: 'Desk bulb', dimmable: true },
  { id: 'switch.outlet_2', name: 'Desk outlet' },
  { id: 'switch.outlet_3', name: 'Reading outlet' },
];
const config = {
  SAOIRSE_HOME_ASSISTANT_URL: 'https://home.example.test',
  SAOIRSE_HOME_ASSISTANT_TOKEN: 'fixture-token',
  SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify(devices),
};
const signal = new AbortController().signal;

describe('smart home controls', () => {
  it('recognizes a single selected outlet and leaves robot lighting alone', () => {
    expect(parseHomeRequest('Hi, Stack Chan. Turn my desk outlet on.')).toEqual({ name: 'desk outlet', action: 'on' });
    expect(parseHomeRequest('Turn off the reading outlet.')).toEqual({ name: 'reading outlet', action: 'off' });
    expect(parseHomeRequest('Turn off your lights.')).toBeUndefined();
    expect(parseHomeRequest('Turn off the desk bulb and outlet.')).toBeUndefined();
  });

  it('switches just the specified outlet and reports its read-back state', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ state: 'on' }));
    const home = HomeControls.fromEnvironment(config, request)!;
    await expect(home.apply({ id: 'switch.outlet_2', action: 'on' }, signal)).resolves.toEqual({
      id: 'switch.outlet_2', name: 'Desk outlet', type: 'switch', state: 'on',
    });
    expect(request.mock.calls.map(call => call[0])).toEqual([
      'https://home.example.test/api/services/switch/turn_on', 'https://home.example.test/api/states/switch.outlet_2',
    ]);
    expect(request.mock.calls[0][1]).toMatchObject({
      method: 'POST', body: '{"entity_id":"switch.outlet_2"}', redirect: 'error',
    });
  });

  it('rejects unapproved entities, dimming outlets and mismatched readback', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ state: 'on', attributes: { brightness: 255 } }));
    const home = HomeControls.fromEnvironment(config, request)!;
    await expect(home.apply({ id: 'switch.outlet_1', action: 'on' }, signal)).rejects.toMatchObject({ status: 404 });
    await expect(home.apply({ id: 'switch.outlet_2', action: 'brightness', brightnessPercent: 25 }, signal))
      .rejects.toMatchObject({ status: 400 });
    expect(request).not.toHaveBeenCalled();
    await expect(home.apply({ id: 'light.desk_bulb', action: 'brightness', brightnessPercent: 25 }, signal))
      .rejects.toMatchObject({ status: 502 });
  });

  it('only accepts an HTTPS origin and unique approved names', () => {
    expect(HomeControls.fromEnvironment({ ...config, SAOIRSE_HOME_ASSISTANT_URL: 'http://home.example.test' })).toBeUndefined();
    expect(HomeControls.fromEnvironment({ ...config, SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([
      devices[0], { id: 'switch.outlet_2', name: 'My desk bulb' },
    ]) })).toBeUndefined();
  });
});
