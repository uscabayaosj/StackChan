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
    expect(parseHomeRequest('Dim Tapo bulb number two to 40 percent.')).toEqual({
      name: 'tapo bulb 2', action: 'brightness', brightnessPercent: 40,
    });
    expect(parseHomeRequest('Turn off your lights.')).toBeUndefined();
    expect(parseHomeRequest('Turn off the desk bulb and outlet.')).toBeUndefined();
  });

  it.each(['one', 'two', 'three', 'four'])('matches spoken outlet number %s to an approved numeric name', async (number) => {
    const digit = ['one', 'two', 'three', 'four'].indexOf(number) + 1;
    const request = parseHomeRequest(`Turn on bedroom outlet number ${number}`)!;
    const exchange = vi.fn(async () => [{ id: `switch.outlet_${digit}`, state: 'on' }]);
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify(
      [1, 2, 3, 4].map(index => ({ id: `switch.outlet_${index}`, name: `Bedroom outlet ${index}` })),
    ) }, exchange)!;
    await expect(home.speak(request, signal)).resolves.toBe(`Bedroom outlet ${digit} is on.`);
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(exchange).toHaveBeenCalledWith({ id: `switch.outlet_${digit}`, action: 'on' }, signal);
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

  it('waits for Matter to report the requested state without repeating the command', async () => {
    const request = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ state: 'off' }))
      .mockResolvedValueOnce(Response.json({ state: 'on' }));
    const home = HomeControls.fromEnvironment(config, request)!;
    await expect(home.apply({ id: 'switch.outlet_2', action: 'on' }, signal)).resolves.toMatchObject({ state: 'on' });
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET', 'GET']);
  });

  it('verifies the state after an ambiguous service failure without resending the command', async () => {
    const request = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new DOMException('The operation timed out', 'TimeoutError'))
      .mockResolvedValueOnce(Response.json({ state: 'off' }));
    const home = HomeControls.fromEnvironment(config, request)!;
    await expect(home.apply({ id: 'switch.outlet_2', action: 'off' }, signal)).resolves.toMatchObject({ state: 'off' });
    expect(request.mock.calls.map(([, options]) => options?.method)).toEqual(['POST', 'GET']);
  });

  it('keeps explicit Home Assistant service rejections visible', async () => {
    const request = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 403 }));
    const home = HomeControls.fromEnvironment(config, request)!;
    await expect(home.apply({ id: 'switch.outlet_2', action: 'on' }, signal)).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(1);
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
