import { describe, expect, it, vi } from 'vitest';
import { HomeControls, isGroupPowerRequest, parseHomeRequest, type HomeCommand } from '../src/home_control.js';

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
  it.each([
    'Turn on the Tapo bulb one.',
    'Okay. Turn on Tapo bulb 1.',
    'Hi, Stack Chan. Could you please turn on Tapo light number one?',
    'Switch Tapo bulb #1 on, please.',
  ])('recognizes the approved numbered Tapo bulb in %j', text => {
    expect(parseHomeRequest(text)).toEqual({ action: 'on', name: 'tapo bulb 1' });
  });

  it('treats a bare numbered Tapo bulb name as a status request', () => {
    expect(parseHomeRequest('Tapo bulb one?')).toEqual({ action: 'status', name: 'tapo bulb 1' });
    expect(parseHomeRequest('Tap oh—bulb one?')).toEqual({ action: 'status', name: 'tap oh—bulb 1' });
    expect(parseHomeRequest('Light one?')).toEqual({ action: 'status', name: 'light one' });
    expect(parseHomeRequest('Switch on your lights, please.')).toBeUndefined();
  });

  const tapo1 = { id: 'light.saoirse_tapo_1', name: 'Tapo bulb 1' };
  const tapo2 = { id: 'light.saoirse_tapo_2', name: 'Tapo bulb 2' };
  const outlet1 = { id: 'switch.outlet_1', name: 'Bedroom outlet 1' };

  it.each([
    'Turn on the tap o bulb one.',
    'Turn on Tap-oh light 1.',
    'Turn on tap a bulb number one.',
    'Turn on Tappo bulb #1.',
    'Turn on Taco bulb one.',
    'Turn on TP-Link Tapo, bulb No. 1.',
    'Turn on Tapo—bulb one.',
    'Turn on bulb one.',
    'Turn on Tapo bulb won.',
    'Turn on light won.',
    'Turn light one on.',
  ])('matches an anchored numbered-light alias for %j', async phrase => {
    const exchange = vi.fn(async () => [{ id: tapo1.id, state: 'on' }]);
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2, outlet1]) }, exchange)!;
    const report = vi.fn();
    const request = parseHomeRequest(phrase);
    expect(request?.action).toBe('on');
    await expect(home.speak(request!, signal, report)).resolves.toBe('Tapo bulb 1 is on.');
    expect(exchange).toHaveBeenCalledOnce();
    expect(exchange).toHaveBeenCalledWith({ action: 'on', id: tapo1.id }, signal);
    expect(report.mock.calls).toEqual([['on confirmed via numbered light alias']]);
  });

  it('clarifies an ambiguous numbered light and prioritizes an exact name or brand', async () => {
    const desk = { id: 'light.desk', name: 'Desk lamp 1' };
    const exchange = vi.fn(async () => [{ id: tapo1.id, state: 'off' }]);
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, desk, outlet1]) }, exchange)!;
    await expect(home.speak(parseHomeRequest('Turn off bulb one.')!, signal)).resolves.toMatch(/more than one approved light numbered 1/);
    expect(exchange).not.toHaveBeenCalled();
    await expect(home.speak(parseHomeRequest('Turn off tap o bulb one.')!, signal)).resolves.toBe('Tapo bulb 1 is off.');
    expect(exchange).toHaveBeenCalledWith({ action: 'off', id: tapo1.id }, signal);

    const labelled = { id: 'light.labeled', name: 'Light 1' };
    exchange.mockResolvedValueOnce([{ id: labelled.id, state: 'off' }]);
    const homeWithExactName = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, labelled]) }, exchange)!;
    await expect(homeWithExactName.speak(parseHomeRequest('Turn off light 1.')!, signal)).resolves.toBe('Light 1 is off.');
    expect(exchange).toHaveBeenLastCalledWith({ action: 'off', id: labelled.id }, signal);
  });

  it('never guesses an outlet, another brand, another number or a conversational follow-up', async () => {
    const exchange = vi.fn();
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo2, outlet1]) }, exchange)!;
    for (const phrase of ['Turn on light one.', 'Turn on Hue bulb two.', 'Turn on Tap o bulb one.']) {
      await expect(home.speak(parseHomeRequest(phrase)!, signal)).resolves.toMatch(/couldn’t match/);
    }
    expect(parseHomeRequest('Turn on tap o bulb two and then tell me about its power usage.')).toBeUndefined();
    expect(exchange).not.toHaveBeenCalled();
  });

  it.each([
    ['Turn on bulbs one and two.', { action: 'on', names: ['bulb 1', 'bulb 2'] }],
    ['Turn both Tapo bulbs number one and two off.', { action: 'off', names: ['tapo bulb 1', 'tapo bulb 2'] }],
    ['Turn on Tap oh bulbs won, two, and three.', { action: 'on', names: ['tap oh bulb won', 'tap oh bulb 2', 'tap oh bulb 3'] }],
    ['Switch on Tapo bulb one and Tapo bulb two.', { action: 'on', names: ['tapo bulb 1', 'tapo bulb 2'] }],
    ['Turn on TP-Link Tapo, bulb No. 1 and Tapo bulb two.', { action: 'on', names: ['tp-link tapo, bulb 1', 'tapo bulb 2'] }],
    ['Switch Tapo bulb one and bedroom outlet number one off.', { action: 'off', names: ['tapo bulb 1', 'bedroom outlet 1'] }],
  ])('parses the named power request %j', (phrase, expected) => {
    const request = parseHomeRequest(phrase)!;
    expect(request).toEqual(expected);
    expect(isGroupPowerRequest(request)).toBe(true);
  });

  it.each([
    'Turn on Tapo bulb 1 and then Tapo bulb 2.',
    'Turn on Tapo bulb 1 or Tapo bulb 2.',
    'Turn on Tapo bulb one and not Tapo bulb two.',
    'Turn on bedroom outlets one and two.',
    'Turn on the lights and bedroom outlet one.',
    'Turn on both bulbs one, two, and three.',
    'Dim Tapo bulbs one and two to 50 percent.',
  ])('does not infer a named power action from %j', phrase => {
    expect(parseHomeRequest(phrase)).toBeUndefined();
  });

  it('confirms both selected bulbs and an explicitly named outlet once in request order', async () => {
    const exchange = vi.fn(async (command: HomeCommand) => {
      if (command.action === 'list') throw new Error('Unexpected list');
      return [{ id: command.id, state: 'on' }];
    });
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2, outlet1]) }, exchange)!;
    const request = parseHomeRequest('Turn on bulbs one, two, Tap oh bulb one, and Bedroom outlet 1.')!;
    await expect(home.speak(request, signal)).resolves.toBe('Tapo bulb 1, Tapo bulb 2 and Bedroom outlet 1 are on.');
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([tapo1, tapo2, outlet1].map(({ id }) => ({ id, action: 'on' })));
  });

  it('checks every target for approval before dispatch, including numbered switches named as bulbs', async () => {
    const exchange = vi.fn();
    const renamedSwitch = { id: 'switch.renamed', name: 'Bulb 3' };
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2, outlet1, renamedSwitch]) }, exchange)!;
    await expect(home.speak(parseHomeRequest('Turn on bulbs one and three.')!, signal)).resolves.toMatch(/couldn’t match one/);
    await expect(home.speak(parseHomeRequest('Turn on Tapo bulb one and Bedroom outlet two.')!, signal)).resolves.toMatch(/couldn’t match one/);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('asks for a full name and sends no writes when a later numbered target is ambiguous', async () => {
    const exchange = vi.fn();
    const desk = { id: 'light.desk', name: 'Light 2' };
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2, desk]) }, exchange)!;
    await expect(home.speak(parseHomeRequest('Turn off lights 1 and 2.')!, signal)).resolves.toMatch(/more than one approved light numbered 2/);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('reports confirmed and unconfirmed named devices individually, without resending writes', async () => {
    const exchange = vi.fn()
      .mockResolvedValueOnce([{ id: tapo1.id, state: 'off' }])
      .mockResolvedValueOnce([{ id: tapo2.id, state: 'on' }]);
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2]) }, exchange)!;
    const report = vi.fn();
    await expect(home.speak(parseHomeRequest('Turn off bulbs one and two.')!, signal, report))
      .resolves.toBe('Tapo bulb 1 is off. I couldn’t confirm Tapo bulb 2.');
    expect(report.mock.calls).toEqual([['named group off confirmed 1 of 2']]);
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([tapo1, tapo2].map(({ id }) => ({ id, action: 'off' })));
  });

  it('executes two different confirmed actions in one utterance', async () => {
    const exchange = vi.fn().mockResolvedValueOnce([{ id: tapo1.id, state: 'on' }])
      .mockResolvedValueOnce([{ id: tapo2.id, state: 'off' }]);
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2, outlet1]) }, exchange)!;
    const request = parseHomeRequest('Turn on bulb one and turn off bulb two.')!;
    expect(request).toEqual({ action: 'mixed', actions: [{ action: 'on', name: 'bulb 1' }, { action: 'off', name: 'bulb 2' }] });
    expect(isGroupPowerRequest(request)).toBe(true);
    const activity = vi.fn();
    await expect(home.speak(request, signal, undefined, activity)).resolves.toBe('Tapo bulb 1 is on. Tapo bulb 2 is off.');
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([
      { id: tapo1.id, action: 'on' }, { id: tapo2.id, action: 'off' },
    ]);
    expect(activity).toHaveBeenCalledWith([
      { kind: 'device', target: tapo1.name, action: 'on', status: 'confirmed' },
      { kind: 'device', target: tapo2.name, action: 'off', status: 'confirmed' },
    ]);
  });

  it('rejects conflicting aliases or an unapproved mixed target before any writes', async () => {
    const exchange = vi.fn();
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([tapo1, tapo2, outlet1]) }, exchange)!;
    await expect(home.speak(parseHomeRequest('Turn on bulb one and turn off Tap oh bulb one.')!, signal)).resolves.toMatch(/conflicting actions/);
    await expect(home.speak(parseHomeRequest('Turn on bulb one and turn off reading outlet.')!, signal)).resolves.toMatch(/couldn’t match/);
    expect(exchange).not.toHaveBeenCalled();
  });

  it('shares approved dimming checks with routine execution', async () => {
    const exchange = vi.fn(async () => [{ id: tapo1.id, state: 'on', brightnessPercent: 35 }]);
    const home = HomeControls.fromExchange({ SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([{ ...tapo1, dimmable: true }, outlet1]) }, exchange)!;
    expect(() => home.prepareDeviceAction({ name: outlet1.name, action: 'brightness', brightnessPercent: 35 })).toThrow(/approved dimmable light/);
    expect(() => home.prepareDeviceAction({ name: 'Tapo bulb one hundred', action: 'on' })).toThrow(/approved device/);
    const prepared = home.prepareDeviceAction({ name: tapo1.name, action: 'brightness', brightnessPercent: 35 });
    await expect(home.runDeviceAction(prepared, signal)).resolves.toMatchObject({ id: tapo1.id, brightnessPercent: 35 });
    expect(exchange).toHaveBeenCalledWith({ id: tapo1.id, action: 'brightness', brightnessPercent: 35 }, signal);
  });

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

  const groupEnv = { SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([
    ...devices, { id: 'light.reading_lamp', name: 'Reading lamp' },
  ]) };

  it.each([
    { spoken: 'Turn on the lights.', power: 'on' },
    { spoken: 'Turn all the lights off.', power: 'off' },
  ])('dispatches $spoken only to approved lights in bridge order', async ({ spoken, power }) => {
    const order: string[] = [];
    const exchange = vi.fn(async (command: HomeCommand) => {
      if (command.action === 'list') throw new Error('Unexpected list');
      order.push(`start ${command.id}`);
      await Promise.resolve();
      order.push(`done ${command.id}`);
      return [{ id: command.id, state: power }];
    });
    const home = HomeControls.fromExchange(groupEnv, exchange)!;
    const request = parseHomeRequest(spoken)!;
    const report = vi.fn();
    expect(isGroupPowerRequest(request)).toBe(true);
    await expect(home.speak(request, signal, report)).resolves.toBe(`All 2 approved lights are ${power}.`);
    expect(report.mock.calls).toEqual([[`light group ${power} confirmed 2 of 2`]]);
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([
      { action: power, id: 'light.desk_bulb' }, { action: power, id: 'light.reading_lamp' },
    ]);
    expect(order).toEqual([
      'start light.desk_bulb', 'done light.desk_bulb', 'start light.reading_lamp', 'done light.reading_lamp',
    ]);
  });

  it('reports only confirmed group changes without retrying an unconfirmed write', async () => {
    const exchange = vi.fn()
      .mockResolvedValueOnce([{ id: 'light.desk_bulb', state: 'unavailable' }])
      .mockResolvedValueOnce([{ id: 'light.reading_lamp', state: 'on' }]);
    const home = HomeControls.fromExchange(groupEnv, exchange)!;
    await expect(home.speak({ action: 'on', name: 'lights' }, signal)).resolves.toBe('I confirmed 1 of the 2 approved lights is on.');
    expect(exchange.mock.calls.map(([command]) => command)).toEqual([
      { action: 'on', id: 'light.desk_bulb' }, { action: 'on', id: 'light.reading_lamp' },
    ]);
  });

  it('leaves unattempted lights alone after the caller aborts', async () => {
    const controller = new AbortController();
    const exchange = vi.fn(async () => {
      controller.abort();
      return [{ id: 'light.desk_bulb', state: 'on' }];
    });
    const home = HomeControls.fromExchange(groupEnv, exchange)!;
    await home.speak({ action: 'on', name: 'lights' }, controller.signal);
    expect(exchange).toHaveBeenCalledOnce();
  });

  it('reads a light group in one list call and asks for an individual light to dim', async () => {
    const exchange = vi.fn(async () => [
      { id: 'light.desk_bulb', state: 'on' }, { id: 'light.reading_lamp', state: 'unavailable' },
    ]);
    const home = HomeControls.fromExchange(groupEnv, exchange)!;
    await expect(home.speak({ action: 'status', name: 'all lights' }, signal))
      .resolves.toBe('Desk bulb is on. I couldn’t read Reading lamp.');
    await expect(home.speak({ action: 'brightness', name: 'lights', brightnessPercent: 30 }, signal))
      .resolves.toBe('Tell me which light you want to dim.');
    expect(exchange).toHaveBeenCalledOnce();
    expect(exchange).toHaveBeenCalledWith({ action: 'list', ids: ['light.desk_bulb', 'light.reading_lamp'] }, signal);
  });
});

describe('bedroom Tapo strip names', () => {
  const names = ['Heater', 'Spare', 'Fan', 'Desk Lamp'];
  const strip = names.map((_, i) => ({
    id: 'switch.smart_wi_fi_power_strip_switch_' + (i + 1), name: 'Bedroom outlet ' + (i + 1),
  }));
  const env = { SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify(strip) };
  it.each(names.map((name, i) => [name, i] as const))('routes %s and keeps old routines working', async (name, i) => {
    const { id, name: old } = strip[i];
    const exchange = vi.fn(async (cmd: HomeCommand) => {
      if (cmd.action === 'list') throw Error();
      return [{ id: cmd.id, state: cmd.action === 'on' ? 'on' : 'off' }];
    });
    const home = HomeControls.fromExchange(env, exchange)!;
    expect(home.prepareDeviceAction({ name: old, action: 'off' }).id).toBe(id);
    for (const [phrase, action] of [
      ['Is the ' + name + ' on?', 'read'], ['Turn on the ' + name, 'on'],
      ['Switch the ' + name + ' off', 'off'], ['Turn off ' + old, 'off'],
      ['Turn off plug ' + ['one','two','three','four'][i], 'off'],
    ]) {
      await home.speak(parseHomeRequest(phrase)!, signal);
      expect(exchange).toHaveBeenLastCalledWith({ id, action }, expect.any(AbortSignal));
    }
    expect(exchange).toHaveBeenCalledTimes(5);
  });
  it('lists the new names and leaves unapproved outlets unreachable', async () => {
    const exchange = vi.fn(async () => strip.map(({ id }) => ({ id, state: 'off' })));
    const home = HomeControls.fromExchange(env, exchange)!;
    expect((await home.list(signal)).map(d => d.name)).toEqual(names);
    const other = HomeControls.fromExchange(config, exchange)!;
    await expect(other.speak(parseHomeRequest('Turn on the heater')!, signal)).resolves.toContain('couldn’t match');
    expect(exchange).toHaveBeenCalledTimes(1);
  });
});
