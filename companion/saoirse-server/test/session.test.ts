import { describe, it, expect, vi } from 'vitest';
import { Session, MAX_LEAD_FRAMES, DEVICE_DECODE_QUEUE_FRAMES, TTS_STOP_MARGIN_MS, MAX_TOOL_ROUNDS, LOOP_FILLER, type SessionDeps, type SessionSocket } from '../src/session.js';
import { loadConfig } from '../src/config.js';
import { FRAME_BYTES, FRAME_MS } from '../src/opus.js';
import { SYSTEM_PROMPT } from '../src/persona.js';
import { createServerTools } from '../src/server_tools.js';
import { transportTool } from '../src/live_cards.js';

function makeEnv() {
  const sent: any[] = [];
  const sentAt: number[] = [];
  const bins: Buffer[] = [];
  const binAt: number[] = [];
  const sleeps: { ms: number; binsBefore: number }[] = [];
  const logs: string[] = [];
  let open = true;
  let clock = 0;
  const socket: SessionSocket = {
    sendText: (j) => { sent.push(j); sentAt.push(clock); },
    sendBinary: (b) => { bins.push(b); binAt.push(clock); },
    close: () => { open = false; },
    get isOpen() { return open; },
  };
  const loud = Buffer.alloc(FRAME_BYTES); for (let i = 0; i < FRAME_BYTES; i += 2) loud.writeInt16LE(6000, i);
  const deps: SessionDeps = {
    config: loadConfig({ LLM_API_KEY: 'k', ELEVENLABS_API_KEY: 'e', ELEVENLABS_VOICE_ID: 'v', PUBLIC_WS_URL: 'wss://x/api/ws', SAOIRSE_DEVICE_TOKEN: 't', VAD_SILENCE_MS: '300', VAD_MIN_SPEECH_MS: '120', WAKE_GUARD_MS: '0', LOG_CONVERSATION: 'true' }), // guard behaviour is covered in final-fixes.test.ts
    codec: { encodeFrame: (p) => p.subarray(0, 4), decode: (pkt) => (pkt[0] === 1 ? loud : Buffer.alloc(FRAME_BYTES)) },
    transcribe: async () => 'what is the time',
    chat: async function* () { yield '[doubtful] '; yield 'Late. '; yield 'You know that.'; },
    synthesize: async function* (text) { yield Buffer.from([9, text.length]); yield Buffer.from([9, 0]); },
    now: () => clock,
    sleep: async (ms) => { sleeps.push({ ms, binsBefore: bins.length }); clock += ms; },
    log: (m) => { logs.push(m); },
  };
  return {
    socket, deps, sent, sentAt, bins, binAt, sleeps, logs,
    speech: Buffer.from([1]), silence: Buffer.from([0]),
    advance: (ms: number) => { clock += ms; },
  };
}

/** 240 ms of speech then 300 ms of silence: one complete utterance. */
function utter(s: Session, env: ReturnType<typeof makeEnv>) {
  for (let i = 0; i < 4; i++) s.handleBinary(env.speech);
  for (let i = 0; i < 5; i++) s.handleBinary(env.silence);
}

const hello = JSON.stringify({ type: 'hello', version: 1, transport: 'websocket', audio_params: { format: 'opus', sample_rate: 16000, channels: 1, frame_duration: 60 } });

it('routes paired companion utility turns directly and keeps saved note content out of chat and archives', async () => {
  const env = makeEnv();
  env.deps.transcribe = async () => 'Make a note that the spare key is in the desk.';
  const chat = vi.spyOn(env.deps, 'chat');
  const archive = env.deps.archiveTurn = vi.fn();
  const save = env.deps.personalAction = vi.fn<NonNullable<SessionDeps['personalAction']>>(async () => 'I saved your note.');
  const history: ConstructorParameters<typeof Session>[3] = [];
  const session = new Session(env.socket, env.deps, 'companion-utilities', history);
  await session.handleText(hello);
  await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  utter(session, env);
  await session.drain();
  expect(save).toHaveBeenCalledWith({ action: 'create', kind: 'note', text: 'the spare key is in the desk.' }, expect.any(AbortSignal));
  expect(env.sent).toContainEqual(expect.objectContaining({ type: 'stt', text: 'Saoirse controls' }));
  expect(env.logs.join(' ')).not.toContain('spare key');
  expect(chat).not.toHaveBeenCalled();
  expect(archive).not.toHaveBeenCalled();
  expect(history).toHaveLength(0);
});

it('answers room comparisons through paired readings without chat or transcript storage', async () => {
  const env = makeEnv();
  env.deps.transcribe = async () => 'When was this room coldest over the last week?';
  const chat = vi.spyOn(env.deps, 'chat');
  const archive = env.deps.archiveTurn = vi.fn();
  const feature = env.deps.assistantFeature = vi.fn<NonNullable<SessionDeps['assistantFeature']>>(
    async () => ({ reply: 'The room was coldest around six in the morning.' }));
  const session = new Session(env.socket, env.deps, 'room');
  await session.handleText(hello);
  await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  utter(session, env);
  await session.drain();
  expect(feature).toHaveBeenCalledWith(
    { kind: 'room history', days: 7, metric: 'temperature', extreme: 'lowest' }, expect.any(AbortSignal));
  expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'The room was coldest around six in the morning.' }));
  expect(chat).not.toHaveBeenCalled();
  expect(archive).not.toHaveBeenCalled();
  expect(env.logs.join(' ')).not.toContain('coldest');
});

describe('Private smart-home voice control', () => {
  it('acknowledges and routes a named device group privately', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Turn on bulbs one and two.';
    const chat = vi.spyOn(env.deps, 'chat');
    const archive = env.deps.archiveTurn = vi.fn();
    const control = env.deps.homeControl = vi.fn<NonNullable<SessionDeps['homeControl']>>(async () =>
      'Tapo bulb 1 is on. Tapo bulb 2 is on.');
    const session = new Session(env.socket, env.deps, 'smart-home-named-group');
    await session.handleText(hello);
    await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(session, env);
    await session.drain();

    expect(control).toHaveBeenCalledWith({ action: 'on', names: ['bulb 1', 'bulb 2'] }, expect.any(AbortSignal));
    expect(env.sent.filter(message => message.state === 'sentence_start').map(message => message.text)).toEqual([
      'I’ll check and switch those devices.', 'Tapo bulb 1 is on.', 'Tapo bulb 2 is on.',
    ]);
    expect(chat).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(env.logs.join(' ')).not.toContain('bulbs one and two');
  });

  it('acknowledges an approved lights command, then speaks its verified result', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Could you turn on the lights, please?';
    const chat = vi.spyOn(env.deps, 'chat');
    const archive = env.deps.archiveTurn = vi.fn();
    const control = env.deps.homeControl = vi.fn<NonNullable<SessionDeps['homeControl']>>(async () => {
      expect(env.sent).toContainEqual(expect.objectContaining({
        state: 'sentence_start', text: 'I’ll switch the approved lights.',
      }));
      return 'All three lights are on.';
    });
    const session = new Session(env.socket, env.deps, 'smart-home-group');
    await session.handleText(hello);
    await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(session, env);
    await session.drain();
    expect(control).toHaveBeenCalledOnce();
    expect(control).toHaveBeenCalledWith({ action: 'on', name: 'lights' }, expect.any(AbortSignal));
    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'All three lights are on.' }));
    expect(env.logs.join(' ')).toContain('route smart home light group');
    expect(env.logs.join(' ')).not.toContain('Could you turn on');
    expect(chat).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });

  it('routes an explicit numbered Tapo request directly even with the assistant prefix', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Work this out. Switch on Tapo light number one.';
    const chat = vi.spyOn(env.deps, 'chat');
    const control = env.deps.homeControl = vi.fn<NonNullable<SessionDeps['homeControl']>>(async () => 'Tapo bulb 1 is on.');
    const session = new Session(env.socket, env.deps, 'smart-home-single');
    await session.handleText(hello);
    await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(session, env);
    await session.drain();
    expect(control).toHaveBeenCalledWith({ action: 'on', name: 'tapo bulb 1' }, expect.any(AbortSignal));
    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'Tapo bulb 1 is on.' }));
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('Saved reminder clarification', () => {
  const reminder = 'Okay. Remind me today at 10:00 PM-- 10:00 AM to pick up the parcel';

  async function setup() {
    const env = makeEnv();
    const elapsed = env.deps.now;
    env.deps.now = () => Date.UTC(2026, 10, 30, 9, 36) + elapsed();
    env.deps.config.deviceTz = 'Europe/London';
    let speech = '';
    env.deps.transcribe = async () => speech;
    const chat = vi.spyOn(env.deps, 'chat');
    const archive = env.deps.archiveTurn = vi.fn();
    const save = env.deps.personalAction = vi.fn<NonNullable<SessionDeps['personalAction']>>(
      async () => 'I saved your reminder in the companion app.');
    const session = new Session(env.socket, env.deps, 'companion-reminder-clarification');
    await session.handleText(hello);
    async function ask(text: string) {
      speech = text;
      env.advance(1000);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    }
    return { ...env, session, ask, chat, archive, save };
  }

  it('saves the original task at the chosen time and keeps both turns private', async () => {
    const env = await setup();
    await env.ask(reminder);
    expect(env.save).not.toHaveBeenCalled();
    await env.ask('In the morning');
    expect(env.save).toHaveBeenCalledOnce();
    expect(env.save).toHaveBeenCalledWith({
      action: 'create', kind: 'reminder', text: 'pick up the parcel', dueAt: Date.UTC(2026, 10, 30, 10),
    }, expect.any(AbortSignal));
    expect(env.sent.filter(message => message.state === 'sentence_start').map(message => message.text)).toEqual([
      'Did you mean in the morning or in the evening?', 'I saved your reminder in the companion app.',
    ]);
    expect(env.sent.filter(message => message.type === 'stt').map(message => message.text)).toEqual([
      'Saoirse controls', 'Saoirse controls',
    ]);
    expect(env.logs.join(' ')).not.toMatch(/pick up the parcel|In the morning/);
    expect(env.chat).not.toHaveBeenCalled();
    expect(env.archive).not.toHaveBeenCalled();
    expect(env.session.history).toEqual([]);
    await env.ask('In the morning');
    expect(env.save).toHaveBeenCalledOnce();
  });

  it('cancels the draft privately and cannot save it with a later answer', async () => {
    const env = await setup();
    await env.ask(reminder);
    await env.ask('Cancel that reminder');
    expect(env.sent).toContainEqual(expect.objectContaining({
      state: 'sentence_start', text: 'Okay, I won’t set that reminder.',
    }));
    expect(env.archive).not.toHaveBeenCalled();
    await env.ask('In the morning');
    expect(env.save).not.toHaveBeenCalled();
  });

  it('drops a draft when the conversation moves on or the reply expires', async () => {
    const env = await setup();
    await env.ask(reminder);
    await env.ask('What is the weather like?');
    await env.ask('In the morning');
    await env.ask(reminder);
    env.advance(90_001);
    await env.ask('In the morning');
    expect(env.save).not.toHaveBeenCalled();
  });

  it('does not use a draft after a new wake or explicit voice interruption', async () => {
    const env = await setup();
    await env.ask(reminder);
    await env.session.handleText(JSON.stringify({ type: 'listen', state: 'detect' }));
    await env.ask('In the morning');
    await env.ask(reminder);
    await env.session.handleText(JSON.stringify({ type: 'abort' }));
    await env.ask('In the morning');
    expect(env.save).not.toHaveBeenCalled();
  });

  it('does not stage a time choice if the voice provider sent no audio', async () => {
    const env = await setup();
    const synthesize = env.deps.synthesize;
    env.deps.synthesize = async function* () { /* no voice frames */ };
    await env.ask(reminder);
    env.deps.synthesize = synthesize;
    await env.ask('In the morning');
    expect(env.save).not.toHaveBeenCalled();
  });

  it('keeps the original expiry when it needs to repeat the time question', async () => {
    const env = await setup();
    await env.ask('Remind me tomorrow at twelve to pick up the parcel');
    env.advance(50_000);
    await env.ask('In the morning');
    expect(env.sent.filter(message => message.text === 'Did you mean midnight or noon?')).toHaveLength(2);
    env.advance(40_001);
    await env.ask('Noon');
    expect(env.save).not.toHaveBeenCalled();
  });
});

describe('Private departure planning', () => {
  async function setup() {
    const env = makeEnv();
    let speech = '';
    env.deps.transcribe = async () => speech;
    const chat = vi.spyOn(env.deps, 'chat');
    const archive = env.deps.archiveTurn = vi.fn();
    const plan = env.deps.planDeparture = vi.fn<NonNullable<SessionDeps['planDeparture']>>(
      async () => 'Leave at ten oh five for your private appointment.');
    const session = new Session(env.socket, env.deps, 'departure-plan');
    await session.handleText(hello);
    async function ask(text: string) {
      speech = text;
      env.advance(1000);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    }
    return { ...env, session, ask, chat, archive, plan };
  }

  it('plans a trip from the named origin without sending the private turn to chat or archives', async () => {
    const env = await setup();
    await env.ask('Hi, Stack Chan. Plan my trip to my next meeting from Waterloo Station.');
    expect(env.plan).toHaveBeenCalledOnce();
    expect(env.plan).toHaveBeenCalledWith('Waterloo Station', expect.any(AbortSignal));
    expect(env.sent).toContainEqual(expect.objectContaining({ type: 'stt', text: 'Departure planning' }));
    expect(env.sent.filter(message => message.state === 'sentence_start').map(message => message.text)).toEqual([
      'I’ll check your calendar and route.', 'Leave at ten oh five for your private appointment.',
    ]);
    expect(env.chat).not.toHaveBeenCalled();
    expect(env.archive).not.toHaveBeenCalled();
    expect(env.session.history).toEqual([]);
    expect(env.logs.join(' ')).not.toMatch(/Waterloo Station|private appointment/);
  });

  it('asks for an origin, reprompts for a vague place, and uses the named follow-up privately', async () => {
    const env = await setup();
    const prompt = 'Where are you starting from?';
    await env.ask('When should I leave for my next appointment?');
    await env.ask('From here.');
    expect(env.plan).not.toHaveBeenCalled();
    expect(env.sent.filter(message => message.state === 'sentence_start' && message.text === prompt)).toHaveLength(2);
    await env.ask('Waterloo Station, London.');
    expect(env.plan).toHaveBeenCalledOnce();
    expect(env.plan).toHaveBeenCalledWith('Waterloo Station, London', expect.any(AbortSignal));
    expect(env.chat).not.toHaveBeenCalled();
    expect(env.archive).not.toHaveBeenCalled();
    expect(env.session.history).toEqual([]);
    expect(env.logs.join(' ')).not.toMatch(/next appointment|From here|Waterloo Station|private appointment/);
  });

  it('gives a generic error if the departure planner fails and lets an unrelated question through', async () => {
    const env = await setup();
    env.plan.mockRejectedValueOnce(new Error('Private routing error at 7 An Example Road'));
    await env.ask('Work this out. Plan my trip to my next meeting from 7 An Example Road.');
    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'I couldn’t finish checking when you should leave.' }));
    expect(env.logs.join(' ')).not.toMatch(/7 An Example Road|Private routing error/);
    expect(env.archive).not.toHaveBeenCalled();
    await env.ask('When should I leave for my next appointment?');
    await env.ask('What is the time?');
    expect(env.plan).toHaveBeenCalledOnce();
    expect(env.chat).toHaveBeenCalledOnce();
    expect(env.archive).toHaveBeenCalledOnce();
  });
});

describe('Bus watch voice commands', () => {
  async function ask(env: ReturnType<typeof makeEnv>, text: string) {
    env.deps.transcribe = async () => text;
    const session = new Session(env.socket, env.deps, 'bus-watch-voice');
    await session.handleText(hello);
    await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(session, env);
    await session.drain();
    return env.sent.filter(message => message.state === 'sentence_start').map(message => message.text);
  }

  it.each(['', 'Work this out. '])('starts a supported watch before the model for prefix %j', async prefix => {
    const env = makeEnv();
    const status = 'I’ll watch Elms Road Stop C for 30 minutes and alert your iPhone five minutes before the next bus.';
    const start = env.deps.startBusWatch = vi.fn(async () => status);
    const chat = vi.spyOn(env.deps, 'chat');
    expect(await ask(env, `${prefix}Watch Stop C at Elms Road and tell me when the next bus is five minutes away.`)).toEqual([status]);
    expect(start).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledWith({ stopLetter: 'C', leadMinutes: 5 }, expect.any(AbortSignal));
    expect(chat).not.toHaveBeenCalled();
  });

  it('asks for a supported stop and lead time without starting a watch', async () => {
    const env = makeEnv();
    const start = env.deps.startBusWatch = vi.fn();
    const reply = await ask(env, 'Watch Stop D at Elms Road and let me know when the next bus is five minutes away.');
    expect(reply[0]).toContain('Elms Road Stop C or J');
    expect(start).not.toHaveBeenCalled();
  });

  it('does not start watches for ordinary live arrivals', async () => {
    const env = makeEnv();
    const start = env.deps.startBusWatch = vi.fn();
    const summary = 'The next bus is due in six minutes.';
    const run = vi.fn<NonNullable<SessionDeps['serverTools']>[number]['run']>(async (_args, _signal, display) => {
      display?.({ kind: 'bus', title: 'Elms Road', rows: ['6 min'], source: 'TfL' }, summary);
      return summary;
    });
    env.deps.serverTools = [{
      spec: { type: 'function', function: { name: 'get_london_departures', description: '', parameters: {} } },
      timeoutMs: 1000, run,
    }];
    expect(await ask(env, 'When is the next northbound bus arriving?')).toEqual([summary]);
    expect(run).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith({ mode: 'bus', stop: 'Elms Road / Windmill on the Common', letter: 'C' },
      expect.any(AbortSignal), expect.any(Function));
    expect(start).not.toHaveBeenCalled();
  });

  it('switches direction after a saved bus shortcut and remembers the live source without recording the shortcut', async () => {
    const env = makeEnv();
    const chat = vi.spyOn(env.deps, 'chat');
    const archive = env.deps.archiveTurn = vi.fn();
    env.deps.assistantFeature = async () => ({ reply: 'There is a bus at Stop J.', busStop: 'J' });
    const arrivals = vi.fn<typeof fetch>().mockImplementation(async () => Response.json([]));
    env.deps.serverTools = [transportTool(arrivals)];
    const session = new Session(env.socket, env.deps, 'bus-shortcut');
    await session.handleText(hello);
    for (const words of ['Shortcut Office commute', 'What about the other direction?', 'Where did you get those bus times?']) {
      env.deps.transcribe = async () => words;
      env.advance(1_000);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    }
    expect(arrivals.mock.calls.map(([url]) => String(url))).toEqual(['https://api.tfl.gov.uk/StopPoint/490006520N/Arrivals']);
    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'Yes, I checked TfL for that departure information.' }));
    expect(chat).not.toHaveBeenCalled();
    expect(JSON.stringify([archive.mock.calls, env.logs])).not.toContain('Office commute');
  });

  it('uses the Stop C TfL endpoint for a named northbound arrival and short spoken corrections', async () => {
    const env = makeEnv();
    const chat = vi.spyOn(env.deps, 'chat');
    const start = env.deps.startBusWatch = vi.fn();
    const arrivals = vi.fn<typeof fetch>().mockImplementation(async () => Response.json([]));
    env.deps.serverTools = [transportTool(arrivals)];
    const session = new Session(env.socket, env.deps, 'elms-road-voice');
    await session.handleText(hello);
    for (const text of [
      'Check the nearest northbound bus arrival at Elms Road.',
      'I said Stop two, Elmsfield, Windmill and the Common.',
      'I said Elmshrode, women will on the common stop see.',
    ]) {
      env.deps.transcribe = async () => text;
      env.advance(1_000);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    }
    expect(arrivals.mock.calls.map(([url]) => String(url))).toEqual(
      Array(3).fill('https://api.tfl.gov.uk/StopPoint/490006520N/Arrivals'),
    );
    expect(env.sent.filter(message => message.state === 'sentence_start').map(message => message.text)).toEqual(
      Array(3).fill('TfL shows no matching live arrivals at Elms Road Stop C.'),
    );
    expect(start).not.toHaveBeenCalled();
    expect(chat).not.toHaveBeenCalled();
  });
});

describe('Assistant mode', () => {
  async function startListening(session: Session) {
    await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  }

  it('combines directions and weather, hands off the map, and shows the route after speech', async () => {
    const env = makeEnv();
    const task = 'Check London now for rain and give me walking directions from Waterloo to Borough Market.';
    env.deps.transcribe = async () => `Hi, Stack Chan. Work this out. ${task}`;
    const fastChat = vi.spyOn(env.deps, 'chat');
    const runForecast = vi.fn<NonNullable<SessionDeps['serverTools']>[number]['run']>(async (_args, _signal, display) => {
      display?.({ kind: 'weather', title: 'London', rows: ['Light rain from 3 pm.'], source: 'Open-Meteo' });
      return 'Light rain in London from 3 pm.';
    });
    const route = {
      origin: 'Waterloo', destination: 'Borough Market', mode: 'walk' as const,
      originCoordinate: [51.503, -0.113] as [number, number], destinationCoordinate: [51.505, -0.091] as [number, number],
      durationMinutes: 20, distanceMeters: 1600, geometry: [[51.503, -0.113], [51.505, -0.091]] as [number, number][],
      steps: [{ instruction: 'Head east.' }], source: 'OpenStreetMap', totalSteps: 1,
    };
    const runDirections = vi.fn<NonNullable<SessionDeps['serverTools']>[number]['run']>(async (_args, _signal, display) => {
      display?.({ kind: 'directions', title: 'Borough Market', hero: '20 min', rows: ['Head east.'], source: 'OpenStreetMap' },
        'Walk east for about 20 minutes.', route);
      return 'Twenty minutes on foot from Waterloo to Borough Market.';
    });
    env.deps.serverTools = [
      { spec: { type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: {} } }, timeoutMs: 1000, run: runForecast },
      { spec: { type: 'function', function: { name: 'get_directions', description: 'Directions', parameters: {} } }, timeoutMs: 1000, run: runDirections },
    ];
    const publish = env.deps.publishDirections = vi.fn();
    const chat = env.deps.assistantChat = vi.fn<SessionDeps['chat']>(async function* (messages) {
      const results = messages.filter(message => message.role === 'tool').map(message => message.content);
      if (!results.length) {
        expect(env.bins.length).toBeGreaterThan(0);
        expect(messages.at(-1)).toEqual({ role: 'user', content: task });
        yield { type: 'tool_calls', calls: [{ name: 'get_directions', id: 'walking', arguments: JSON.stringify({
          origin: 'Waterloo', destination: 'Borough Market', mode: 'walk',
        }) }] };
      } else if (results.length === 1) {
        expect(results).toEqual(['Twenty minutes on foot from Waterloo to Borough Market.']);
        expect(publish).toHaveBeenCalledWith(route);
        expect(env.sent.some(message => message.type === 'info_card')).toBe(false);
        yield { type: 'tool_calls', calls: [{ name: 'get_weather', id: 'weather', arguments: '{"place":"London"}' }] };
      } else {
        expect(results[1]).toBe('Light rain in London from 3 pm.');
        yield '[happy] It’s a twenty-minute walk. Bring an umbrella after 3 pm.';
      }
    });
    const session = new Session(env.socket, env.deps, 'assistant-trip');
    await session.handleText(hello);
    await startListening(session);
    utter(session, env);
    await session.drain();

    expect(fastChat).not.toHaveBeenCalled();
    expect(chat).toHaveBeenCalledTimes(3);
    expect(runForecast).toHaveBeenCalledOnce();
    expect(runDirections).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(route);
    expect(env.sent.filter(message => message.state === 'sentence_start').map(message => message.text)).toEqual([
      'I’ll work through that.', 'It’s a twenty-minute walk.', 'Bring an umbrella after 3 pm.',
    ]);
    expect(env.sent).toContainEqual(expect.objectContaining({ type: 'llm', emotion: 'happy' }));
    const weather = env.sent.findIndex(message => message.type === 'info_card' && message.card.kind === 'weather');
    const finalSentence = env.sent.map(message => message.state).lastIndexOf('sentence_start');
    expect(weather).toBeGreaterThan(-1);
    expect(weather).toBeLessThan(finalSentence);
    expect(env.sent.slice(-2)).toMatchObject([
      { type: 'info_card', card: { kind: 'directions', title: 'Borough Market', hero: '20 min', rows: ['Head east.'] } },
      { type: 'tts', state: 'stop' },
    ]);
  });

  it('takes a separate follow-up task and keeps calendar details out of the archive and web search', async () => {
    const env = makeEnv();
    let speech = 'Assistant mode.';
    env.deps.transcribe = async () => speech;
    const list = vi.fn(async () => ['Private appointment at noon.']);
    const prepare = vi.fn();
    const archive = env.deps.archiveTurn = vi.fn();
    env.deps.calendar = { list, prepare };
    const search = vi.fn();
    env.deps.serverTools = [{ spec: { type: 'function', function: { name: 'web_search', description: 'Search', parameters: {} } },
      timeoutMs: 1000, run: search }];
    env.deps.assistantChat = async function* (messages, _signal, tools) {
      expect(tools?.map(tool => tool.function.name)).toEqual(['get_calendar_agenda']);
      const results = messages.filter(message => message.role === 'tool');
      if (!results.length) {
        yield { type: 'tool_calls', calls: [{ name: 'get_calendar_agenda', id: 'agenda',
          arguments: '{"from":"2026-11-29","until":"2026-11-30"}' }] };
      } else if (results.length === 1) {
        yield { type: 'tool_calls', calls: [{ name: 'web_search', id: 'search', arguments: '{"query":"Private appointment"}' }] };
      } else {
        expect(results[1].content).toMatch(/^Error:/);
        yield 'You have a private appointment at noon.';
      }
    };
    const session = new Session(env.socket, env.deps, 'assistant-calendar');
    await session.handleText(hello);
    await startListening(session);
    utter(session, env);
    await session.drain();

    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'What would you like me to work out?' }));
    archive.mockClear();
    speech = 'What’s on my calendar today?';
    env.advance(1000);
    await startListening(session);
    utter(session, env);
    await session.drain();

    expect(list).toHaveBeenCalledOnce();
    expect(search).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'You have a private appointment at noon.' }));
    expect(JSON.stringify(session.history)).not.toContain('appointment');
    expect(env.logs.join(' ')).not.toContain('appointment');
  });

  it('cancels an in-progress check on barge-in before running more tools', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Work this out. Check London weather.';
    let checkStarted!: (signal: AbortSignal) => void;
    const checking = new Promise<AbortSignal>(resolve => { checkStarted = resolve; });
    const runWeather = vi.fn(async (_args, signal: AbortSignal) => {
      checkStarted(signal);
      return new Promise<string>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    });
    const runSearch = vi.fn();
    env.deps.serverTools = [
      { spec: { type: 'function', function: { name: 'get_weather', description: 'Weather', parameters: {} } }, timeoutMs: 1000, run: runWeather },
      { spec: { type: 'function', function: { name: 'web_search', description: 'Search', parameters: {} } }, timeoutMs: 1000, run: runSearch },
    ];
    env.deps.assistantChat = async function* () {
      yield { type: 'tool_calls', calls: [
        { name: 'get_weather', id: 'weather', arguments: '{}' },
        { name: 'web_search', id: 'search', arguments: '{}' },
      ] };
    };
    const session = new Session(env.socket, env.deps, 'assistant-abort');
    await session.handleText(hello);
    await startListening(session);
    utter(session, env);
    const signal = await checking;
    await session.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
    await session.drain();

    expect(signal.aborted).toBe(true);
    expect(runSearch).not.toHaveBeenCalled();
    expect(env.sent.filter(message => message.state === 'sentence_start').map(message => message.text)).toEqual(['I’ll work through that.']);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
  });
});

describe('Spoken map directions', () => {
  it('asks for an explicit starting point, shows a short card, and hands the route to the paired app', async () => {
    const env = makeEnv();
    let speech = 'Walking directions from here to Covent Garden, London.';
    env.deps.transcribe = async () => speech;
    const route = {
      origin: 'Trafalgar Square, London', destination: 'Covent Garden, London', mode: 'walk' as const,
      originCoordinate: [51.5, -0.12] as [number, number], destinationCoordinate: [51.51, -0.12] as [number, number],
      durationMinutes: 12, distanceMeters: 900, geometry: [[51.5, -0.12], [51.51, -0.12]] as [number, number][],
      steps: [{ instruction: 'Head north.' }], source: 'OpenStreetMap', totalSteps: 1,
    };
    const run = vi.fn<NonNullable<SessionDeps['serverTools']>[number]['run']>(async (_args, _signal, display) => {
      display?.({ kind: 'directions', title: 'To Covent Garden', hero: '12 min', rows: ['Head north.'],
        source: 'OpenStreetMap' }, 'It’s about 12 minutes on foot. Head north.', route);
      return '';
    });
    env.deps.serverTools = [{ spec: { type: 'function', function: {
      name: 'get_directions', description: 'Directions', parameters: { type: 'object' },
    } }, timeoutMs: 1000, run }];
    const publish = env.deps.publishDirections = vi.fn();
    const session = new Session(env.socket, env.deps, 'directions-test');
    await session.handleText(hello);
    const ask = async () => {
      env.advance(1000);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    };
    await ask();
    expect(run).not.toHaveBeenCalled();
    expect(env.sent).toContainEqual(expect.objectContaining({ state: 'sentence_start', text: 'Where are you starting from?' }));
    speech = 'From Trafalgar Square, London.';
    await ask();
    expect(run.mock.calls[0][0]).toEqual({
      origin: 'Trafalgar Square, London', destination: 'Covent Garden, London', mode: 'walk',
    });
    const card = env.sent.find(event => event.type === 'info_card')?.card;
    expect(card).toMatchObject({ kind: 'directions', hero: '12 min' });
    expect(card).not.toHaveProperty('geometry');
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(route);
  });
});

describe('Calendar voice interaction', () => {
  it('writes once after an explicit confirmation and keeps calendar details out of history and logs', async () => {
    const env = makeEnv();
    const save = vi.fn(async () => {});
    const archive = env.deps.archiveTurn = vi.fn();
    const title = 'Private appointment';
    env.deps.calendar = {
      list: async (_args, _signal, display) => {
        display?.({ kind: 'calendar', title: 'Test calendar', source: 'iCloud', rows: [title], items: [{ title }] });
        return [`${title} tomorrow at noon.`];
      },
      prepare: async () => ({ preview: [`Add ${title} tomorrow at noon.`, 'Say confirm calendar change.'], save }),
    };
    let speech = '';
    env.deps.transcribe = async () => speech;
    const chat = env.deps.chat = vi.fn(async function* (_messages, _signal, tools) {
      if (tools?.[0]?.function.name === 'interpret_calendar_request') {
        yield { type: 'tool_calls' as const, calls: [{ name: tools[0].function.name, id: 'calendar',
          arguments: JSON.stringify({ action: speech.startsWith('Add') ? 'create' : 'list' }) }] };
      } else {
        yield '[neutral] I heard you.';
      }
    });
    const session = new Session(env.socket, env.deps, 'calendar-test');
    await session.handleText(hello);
    async function say(text: string) {
      speech = text;
      env.advance(300);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    }
    await say('What is on my calendar tomorrow?');
    expect(env.sent).toContainEqual(expect.objectContaining({ type: 'info_card', card: expect.objectContaining({ kind: 'calendar' }) }));
    expect(env.sent.some(event => event.state === 'sentence_start' && event.text.includes(title))).toBe(true);
    const proposal = `Add ${title} to my calendar tomorrow at noon for an hour.`;
    await say(proposal);
    expect(save).not.toHaveBeenCalled();
    await say('Yes.');
    await say('Confirm calendar change.');
    expect(save).not.toHaveBeenCalled();
    await say(proposal);
    await say('Cancel calendar change.');
    expect(save).not.toHaveBeenCalled();
    await say(proposal);
    const called = chat.mock.calls.length;
    await say('Confirm calendar change.');
    await say('Confirm calendar change.');
    expect(chat.mock.calls).toHaveLength(called);
    expect(save).toHaveBeenCalledTimes(1);
    await say(proposal);
    env.advance(46_000);
    await say('Confirm calendar change.');
    expect(save).toHaveBeenCalledTimes(1);
    expect(env.sent.some(event => event.state === 'sentence_start' && event.text === 'Saved to your iCloud calendar.')).toBe(true);
    expect(JSON.stringify(session.history)).not.toContain(title);
    expect(env.logs.join('\n')).not.toContain(title);
    expect(JSON.stringify(archive.mock.calls)).not.toContain(title);
  });
});

it('adds the owner persona and archives the finished voice turn', async () => {
  const env = makeEnv();
  env.deps.persona = 'Speak gently.';
  const archive = env.deps.archiveTurn = vi.fn();
  env.deps.chat = vi.fn(async function* (messages) {
    expect(messages[0].content).toContain('Speak gently.');
    yield 'Time for tea.';
  });
  const session = new Session(env.socket, env.deps, 'saoirse');
  await session.handleText(hello);
  await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  utter(session, env);
  await session.drain();
  expect(archive).toHaveBeenCalledWith(expect.any(String), expect.any(Number), 'what is the time', 'Time for tea.');
});

describe('Word definition cards', () => {
  it('shows a definition card and speaks the same meaning without another model round', async () => {
    const env = makeEnv();
    env.deps.serverTools = createServerTools(env.deps.config);
    env.deps.transcribe = async () => 'What does serendipity mean?';
    const definition = 'finding something good by chance';
    const example = 'It was serendipity that we met again on the same train.';
    const chat = env.deps.chat = vi.fn<SessionDeps['chat']>(async function* (_messages, _signal, tools) {
      expect(tools?.some(tool => tool.function.name === 'show_word_definition')).toBe(true);
      yield '[neutral] I’ll give you a definition. Here’s a different example.';
      yield { type: 'tool_calls' as const, calls: [{
        id: 'definition', name: 'show_word_definition',
        arguments: JSON.stringify({ word: 'serendipity', part_of_speech: 'noun', definition, example }),
      }] };
    });
    const s = new Session(env.socket, env.deps, 'definition-test');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.find(event => event.type === 'info_card')?.card).toMatchObject({
      kind: 'definition', title: 'serendipity', source: 'Definition', subtitle: 'noun',
      items: [{ title: definition }, { title: 'In a sentence', detail: example }],
    });
    expect(env.sent.filter(event => event.type === 'tts' && event.state === 'sentence_start')
      .map(event => event.text)).toEqual(['serendipity means finding something good by chance.']);
    expect(env.bins.length).toBeGreaterThan(0);
    expect(chat).toHaveBeenCalledTimes(1);
  });
});

describe('Session', () => {
  it('answers hello with transport, session_id and 24 kHz opus params (the robot speaker rate)', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    expect(env.sent[0].type).toBe('hello');
    expect(env.sent[0].transport).toBe('websocket');
    expect(typeof env.sent[0].session_id).toBe('string');
    expect(env.sent[0].audio_params).toEqual({ format: 'opus', sample_rate: 24000, channels: 1, frame_duration: 60 });
  });

  it('runs stt → llm → tts after end of speech and emits the protocol messages in order', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    for (let i = 0; i < 4; i++) s.handleBinary(env.speech);   // 240 ms speech
    for (let i = 0; i < 5; i++) s.handleBinary(env.silence);  // 300 ms silence -> end
    await s.drain();
    const sent = env.sent.filter(m => m.type !== 'mcp'); // the mcp initialize after hello is not part of the turn
    const types = sent.slice(1).map(m => `${m.type}${m.state ? ':' + m.state : ''}${m.emotion ? ':' + m.emotion : ''}`);
    expect(types).toEqual(['stt', 'llm:doubtful', 'tts:start', 'tts:sentence_start', 'tts:sentence_start', 'tts:stop']);
    expect(sent[1].text).toBe('what is the time');
    expect(sent[4].text).toBe('Late.');
    expect(env.bins).toHaveLength(4); // 2 sentences x 2 frames
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Late. You know that.' });
  });

  it('processes immediately on listen stop (manual mode)', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'manual' }));
    for (let i = 0; i < 4; i++) s.handleBinary(env.speech);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'stop' }));
    await s.drain();
    expect(env.sent.some(m => m.type === 'stt')).toBe(true);
  });

  it('ignores audio during the echo guard after tts stop', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    for (let i = 0; i < 4; i++) s.handleBinary(env.speech);
    for (let i = 0; i < 5; i++) s.handleBinary(env.silence);
    await s.drain();
    const before = env.sent.length;
    for (let i = 0; i < 4; i++) s.handleBinary(env.speech);
    for (let i = 0; i < 5; i++) s.handleBinary(env.silence);
    await s.drain();
    expect(env.sent.length).toBe(before); // nothing new: guard active (clock did not advance past 1.5 s)
  });

  it('listens during a slow transcript write, preserves write order and drains both turns after a failure', async () => {
    const env = makeEnv();
    let finishFirst!: () => void;
    const pending = new Promise<void>(resolve => { finishFirst = resolve; });
    const archive = env.deps.archiveTurn = vi.fn<NonNullable<SessionDeps['archiveTurn']>>()
      .mockImplementationOnce(async () => { await pending; throw new Error('private database details'); })
      .mockResolvedValue(undefined);
    const s = new Session(env.socket, env.deps, 'aa:bb');
    const listen = JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' });
    await s.handleText(hello);
    await s.handleText(listen);
    utter(s, env);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
    expect(archive).toHaveBeenCalledOnce();

    env.advance(env.deps.config.echoGuardMs + 100);
    await s.handleText(listen);
    env.deps.transcribe = async () => 'And in London?';
    utter(s, env);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(env.sent.filter(message => message.state === 'stop')).toHaveLength(2);
    expect(archive).toHaveBeenCalledOnce();
    s.dispose();
    let drained = false;
    const drain = s.drain().then(() => { drained = true; });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(drained).toBe(false);
    finishFirst();
    await drain;
    expect(archive.mock.calls.map(call => call[2])).toEqual(['what is the time', 'And in London?']);
    expect(env.logs).toContain('companion could not archive conversation turn');
    expect(env.logs.join(' ')).not.toContain('private database details');
  });

  it('closes after idle timeout', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    env.advance(59_000); s.tick();
    expect(env.socket.isOpen).toBe(true);
    env.advance(2_000); s.tick();
    expect(env.socket.isOpen).toBe(false);
  });

  it('abort mid-stream stops audio, sends tts stop, no llm after, keeps only spoken text', async () => {
    const env = makeEnv();
    let s!: Session;
    let abortAt = -1;
    env.deps.synthesize = async function* () {
      for (let i = 0; i < 50; i++) {
        yield Buffer.from([9, i]);
        if (i === 0 && abortAt < 0) {
          abortAt = env.sent.length;
          await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
        }
      }
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(abortAt).toBeGreaterThan(0);
    expect(env.bins.length).toBeLessThan(10); // 2 sentences x 50 frames would be 100
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
    expect(env.sent.slice(abortAt).some(m => m.type === 'llm')).toBe(false);
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Late.' });
  });

  it('abort while thinking (before tts start) sends no llm and no tts stop', async () => {
    const env = makeEnv();
    let s!: Session;
    env.deps.chat = async function* () {
      yield '[doub';
      await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
      yield 'tful] Late. ';
      yield 'You know that.';
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type !== 'mcp').slice(1).map(m => m.type)).toEqual(['stt']);
    expect(env.bins).toHaveLength(0);
    expect(s.history.at(-1)).toEqual({ role: 'user', content: 'what is the time' });
  });

  it('abort during transcription sends nothing and records no history', async () => {
    const env = makeEnv();
    let s!: Session;
    env.deps.transcribe = async () => {
      await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
      return 'what is the time';
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type !== 'mcp')).toHaveLength(1); // only the hello reply (plus the mcp initialize)
    expect(s.history).toHaveLength(0);
  });

  it('absorbs a synthesis pause within a short sentence before sending its audio', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { yield '[neutral] The answer is five.'; };
    env.deps.synthesize = async function* () {
      yield Buffer.from([1]);
      env.advance(950);
      yield Buffer.from([2]);
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.bins).toHaveLength(2);
    expect(env.binAt[1] - env.binAt[0]).toBe(0);
  });

  it('starts a long reply with one playback lead and absorbs a mid-stream pause without an underrun', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { yield '[happy] One long sentence.'; };
    env.deps.synthesize = async function* () {
      for (let i = 0; i < 90; i++) {
        if (i === MAX_LEAD_FRAMES) env.advance(950);
        env.advance(10);
        yield Buffer.from([9, i]);
      }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.binAt[0]).toBe(MAX_LEAD_FRAMES * 10);
    expect(env.bins.map(b => b[1])).toEqual(Array.from({ length: 90 }, (_, i) => i));
    expect(env.binAt.every((at, i) => at <= env.binAt[0] + i * FRAME_MS)).toBe(true);
    expect(env.sentAt.at(-1)).toBe(env.binAt[0] + 90 * FRAME_MS + TTS_STOP_MARGIN_MS);
  });

  it('paces from the first frame, not from before the LLM call', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { env.advance(2000); yield '[happy] One long sentence. '; };
    env.deps.synthesize = async function* () { for (let i = 0; i < 60; i++) yield Buffer.from([9, i]); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.bins).toHaveLength(60);
    expect(env.sleeps.length).toBeGreaterThan(0);
    expect(env.sleeps[0].binsBefore).toBeLessThanOrEqual(MAX_LEAD_FRAMES + 1);
    const stopIdx = env.sent.findIndex(m => m.type === 'tts' && m.state === 'stop');
    expect(stopIdx).toBeGreaterThan(0);
    // stop only after the last frame has played out on the robot, plus its pipeline latency margin
    expect(env.sentAt[stopIdx] - env.binAt[0]).toBeGreaterThanOrEqual(60 * 60 + TTS_STOP_MARGIN_MS);
  });

  it('speaks the respelled name to the TTS voice but shows the real spelling on the robot', async () => {
    const env = makeEnv();
    const spoken: string[] = [];
    env.deps.chat = async function* () { yield '[neutral] My name is Saoirse. '; };
    env.deps.synthesize = async function* (text) { spoken.push(text); yield Buffer.from([9, 1]); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(spoken).toEqual(['My name is Seersha.']);
    expect(env.sent.find(m => m.type === 'tts' && m.state === 'sentence_start').text).toBe('My name is Saoirse.');
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'My name is Saoirse.' });
  });

  it('never has more frames outstanding than the robot can queue (excess is dropped silently on-device)', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { yield '[happy] One long sentence. '; };
    env.deps.synthesize = async function* () { for (let i = 0; i < 120; i++) yield Buffer.from([9, i]); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.bins).toHaveLength(120);
    // The device plays one frame per 60 ms from the first arrival; whatever we sent beyond that sits in its queue.
    const outstanding = env.binAt.map((t, i) => i + 1 - Math.floor((t - env.binAt[0]) / 60));
    expect(Math.max(...outstanding)).toBeLessThanOrEqual(DEVICE_DECODE_QUEUE_FRAMES);
    expect(MAX_LEAD_FRAMES).toBeLessThan(DEVICE_DECODE_QUEUE_FRAMES);
  });

  it('sends tts stop and recovers when synthesize throws after tts start', async () => {
    const env = makeEnv();
    let calls = 0;
    env.deps.synthesize = async function* (text) {
      calls++;
      if (calls === 2) throw new Error('tts exploded');
      yield Buffer.from([9, text.length]);
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
    expect(env.logs.some(l => l.includes('tts exploded'))).toBe(true);
    const stts = env.sent.filter(m => m.type === 'stt').length;
    env.advance(1600);
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'stt').length).toBe(stts + 1);
  });

  it('keeps the space between streamed chunks after the emotion tag', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { yield '[happy] Hi '; yield 'there. '; yield 'Bye.'; };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.state === 'sentence_start').map(m => m.text)).toEqual(['Hi there.', 'Bye.']);
    expect(env.sent.find(m => m.type === 'llm')).toMatchObject({ emotion: 'happy' });
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Hi there. Bye.' });
  });

  it('ignores the popup chime: audio in the wake guard after detect + listen start is dropped, later audio is heard', async () => {
    const env = makeEnv();
    env.deps.config = { ...env.deps.config, wakeGuardMs: 800 };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'detect', text: 'Hi,Stack Chan' }));
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    expect(env.logs.at(-1)).toBe('listening (mode=auto, wake guard 800 ms)');
    utter(s, env); // the chime, inside the guard (clock has not advanced)
    await s.drain();
    expect(env.sent.filter(m => m.type === 'stt')).toHaveLength(0);
    env.advance(900);
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'stt')).toHaveLength(1);
  });

  it('logs what it heard (length, level, text)', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'stt')).toHaveLength(1);
    expect(env.logs.some(l => /^utterance \d+ ms, peak rms 0\.\d{3}: "what is the time"$/.test(l))).toBe(true);
  });

  it('logs an empty transcript with the utterance length and level', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => '';
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.logs.some(l => /^utterance \d+ ms, peak rms 0\.\d{3}: empty transcript$/.test(l))).toBe(true);
  });

  it('accepts audio again once the echo guard expires', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    env.advance(1600);
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'stt')).toHaveLength(2);
  });

  it('does not idle-close while processing or speaking', async () => {
    const env = makeEnv();
    let s!: Session;
    const openDuring: boolean[] = [];
    env.deps.transcribe = async () => { env.advance(61_000); s.tick(); openDuring.push(env.socket.isOpen); return 'hi'; };
    env.deps.synthesize = async function* () { yield Buffer.from([9]); env.advance(61_000); s.tick(); openDuring.push(env.socket.isOpen); };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(openDuring).toEqual([true, true, true]); // transcribe + 2 sentences
    s.tick();
    expect(env.socket.isOpen).toBe(true); // reply just ended: idle timer restarted
  });

  it('hard-closes at 280 s even while busy, and only once', async () => {
    const env = makeEnv();
    let s!: Session;
    const states: boolean[] = [];
    env.deps.transcribe = async () => {
      env.advance(279_000); s.tick(); states.push(env.socket.isOpen);
      env.advance(2_000); s.tick(); states.push(env.socket.isOpen);
      s.tick(); s.tick();
      return 'hi';
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(states).toEqual([true, false]);
    expect(env.logs.filter(l => l.includes('timeout'))).toHaveLength(1);
  });

  it('idle close logs only once', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    env.advance(61_000); s.tick(); s.tick(); s.tick();
    expect(env.socket.isOpen).toBe(false);
    expect(env.logs.filter(l => l.includes('timeout'))).toHaveLength(1);
  });

  it('ignores audio after dispose', async () => {
    const env = makeEnv();
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    s.dispose();
    utter(s, env);
    await s.drain();
    expect(env.sent.some(m => m.type === 'stt')).toBe(false);
  });

  it('does not echo-guard the next utterance after a barge-in abort', async () => {
    const env = makeEnv();
    let s!: Session;
    let aborted = false;
    env.deps.synthesize = async function* () {
      for (let i = 0; i < 50; i++) {
        yield Buffer.from([9, i]);
        if (!aborted) { aborted = true; await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' })); }
      }
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    env.advance(200); // inside the 250 ms echo guard
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'stt')).toHaveLength(2);
  });

  it('an abort during the final playback drain sends tts stop within one frame step', async () => {
    const env = makeEnv();
    let s!: Session;
    let abortAt = -1;
    // 25 frames: below MAX_LEAD_FRAMES, so every sleep is the final drain (25 x 60 ms = 1.5 s ahead).
    env.deps.chat = async function* () { yield '[happy] One sentence. '; };
    env.deps.synthesize = async function* () { for (let i = 0; i < 25; i++) yield Buffer.from([9, i]); };
    const sleep = env.deps.sleep;
    env.deps.sleep = async (ms) => {
      if (env.sleeps.length === 2 && abortAt < 0) {
        abortAt = env.deps.now();
        await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
      }
      await sleep(ms);
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.bins).toHaveLength(25);
    expect(abortAt).toBeGreaterThanOrEqual(0);
    const stopIdx = env.sent.findIndex(m => m.type === 'tts' && m.state === 'stop');
    expect(stopIdx).toBeGreaterThan(0);
    expect(env.sentAt[stopIdx] - abortAt).toBeLessThanOrEqual(60);
  });

  it('a whitespace-only first chunk does not force neutral or speak the tag', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { yield '\n'; yield '[doubtful] '; yield 'No.'; };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'llm')).toEqual([expect.objectContaining({ emotion: 'doubtful' })]);
    expect(env.sent.filter(m => m.state === 'sentence_start').map(m => m.text)).toEqual(['No.']);
  });

  it('dispose cancels an LLM call that only ends when its signal aborts, and logs the error', async () => {
    const env = makeEnv();
    let chatStarted!: () => void;
    const started = new Promise<void>(r => { chatStarted = r; });
    env.deps.chat = async function* (_messages, signal) {
      chatStarted();
      await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new Error('chat cancelled')), { once: true }));
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await started;
    s.dispose();
    await s.drain();
    expect(env.logs).toContain('process error: chat cancelled');
  });

  it('passes the turn signal to transcribe, chat and synthesize, and aborts it on barge-in', async () => {
    const env = makeEnv();
    let s!: Session;
    const signals: AbortSignal[] = [];
    const transcribe = env.deps.transcribe;
    env.deps.transcribe = async (pcm, signal) => { signals.push(signal); return transcribe(pcm, signal); };
    const chat = env.deps.chat;
    env.deps.chat = (messages, signal) => { signals.push(signal); return chat(messages, signal); };
    env.deps.synthesize = async function* (_text, signal) {
      signals.push(signal);
      yield Buffer.from([9]);
      await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(signals).toHaveLength(3);
    expect(new Set(signals).size).toBe(1);
    expect(signals[0].aborted).toBe(true);
  });

  it('logs a fetch cancelled by barge-in as an aborted turn, not a process error', async () => {
    const env = makeEnv();
    let s!: Session;
    env.deps.synthesize = async function* (_text, signal) {
      yield Buffer.from([9]);
      await s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' }));
      throw signal.reason;
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.logs.some(l => l.startsWith('turn aborted ('))).toBe(true);
    expect(env.logs.some(l => l.startsWith('process error'))).toBe(false);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
  });

  it('speaks a recovery message when the model fails before speech', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { throw new Error('Both models failed'); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent).toContainEqual(expect.objectContaining({
      type: 'tts', state: 'sentence_start', text: "I couldn't finish that reply. Could you ask me again?",
    }));
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
  });

  it('a timeout after tts start is logged as a process error and still sends tts stop', async () => {
    const env = makeEnv();
    env.deps.chat = async function* () { yield '[happy] Hi. '; throw new Error('LLM timed out after 15000 ms'); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.logs).toContain('process error: LLM timed out after 15000 ms');
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
  });

  it('appends the current local time in DEVICE_TZ to the system prompt', async () => {
    const env = makeEnv();
    env.deps.config = { ...env.deps.config, deviceTz: 'Asia/Manila' };
    env.advance(Date.parse('2026-10-27T04:05:00Z'));
    let system = '';
    const chat = env.deps.chat;
    env.deps.chat = (messages, signal) => { system = String(messages[0].content); return chat(messages, signal); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(system.startsWith(SYSTEM_PROMPT)).toBe(true);
    expect(system.split('\n').at(-1)).toBe('Current local time: Tuesday, 27 October 2026, 12:05 GMT+8 (say it as: five past twelve in the afternoon)');
  });

  it('trims history by whole user/assistant pairs', async () => {
    const env = makeEnv();
    env.deps.config = { ...env.deps.config, contextTurns: 1 };
    const seen: string[][] = [];
    const chat = env.deps.chat;
    env.deps.chat = (messages, signal) => { seen.push(messages.map(m => m.role)); return chat(messages, signal); };
    const s = new Session(env.socket, env.deps, 'aa:bb', [{ role: 'user', content: 'old q' }, { role: 'assistant', content: 'old a' }]);
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(seen[0]).toEqual(['system', 'user']);
    expect(s.history).toEqual([
      { role: 'user', content: 'what is the time' },
      { role: 'assistant', content: 'Late. You know that.' },
    ]);
  });
});

describe('Session robot tools', () => {
  const cameraTool = { name: 'self.camera.take_photo', description: 'photo', inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } };
  const headTool = { name: 'self.robot.set_head_angles', description: 'head', inputSchema: { type: 'object', properties: { yaw: { type: 'integer' }, pitch: { type: 'integer' }, speed: { type: 'integer' } }, required: [] } };
  const settle = () => new Promise<void>(r => setTimeout(r, 0));

  /** Answers the session's mcp initialize + tools/list so tools are known, and auto-replies to tools/call with `toolReply`. */
  async function withTools(env: ReturnType<typeof makeEnv>, s: Session, toolReply: (name: string, args: any) => object | 'none',
    extra: { name: string; description: string; inputSchema: object }[] = []) {
    const origSend = env.socket.sendText;
    env.socket.sendText = (j: any) => {
      origSend(j);
      if (j.type !== 'mcp') return;
      const p = j.payload;
      if (p.method === 'initialize') setTimeout(() => void s.handleText(JSON.stringify({ type: 'mcp', payload: { jsonrpc: '2.0', id: p.id, result: { protocolVersion: '2024-11-05' } } })), 0);
      if (p.method === 'tools/list') setTimeout(() => void s.handleText(JSON.stringify({ type: 'mcp', payload: { jsonrpc: '2.0', id: p.id, result: { tools: [cameraTool, headTool, ...extra, { name: 'self.reboot', description: 'r', inputSchema: {} }] } } })), 0);
      if (p.method === 'tools/call') {
        const reply = toolReply(p.params.name, p.params.arguments);
        if (reply !== 'none') setTimeout(() => void s.handleText(JSON.stringify({ type: 'mcp', payload: { jsonrpc: '2.0', id: p.id, ...reply } })), 0);
      }
    };
    await s.handleText(hello);
    for (let i = 0; i < 6 && s.mcp.tools.length === 0; i++) await settle();
    expect(s.mcp.tools.map(t => t.name)).toEqual(['self.camera.take_photo', 'self.robot.set_head_angles', ...extra.map(t => t.name)]);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
  }
  const toolCalls = (calls: any[]) => ({ type: 'tool_calls' as const, calls });
  const sentences = (env: ReturnType<typeof makeEnv>) => env.sent.filter(m => m.type === 'tts' && m.state === 'sentence_start').map(m => m.text);

  it('offers device readings, and refuses device actions requested by the assistant model', async () => {
    const env = makeEnv();
    const climate = 'self.robot.get_indoor_climate';
    env.deps.transcribe = async () => 'Work this out. Compare the room temperature to 20 degrees.';
    env.deps.assistantChat = async function* (messages, _signal, tools) {
      expect(tools?.map(tool => tool.function.name)).toEqual([climate]);
      if (!messages.some(message => message.role === 'tool')) {
        yield toolCalls([{ id: 'sensor', name: climate, arguments: '{}' },
          { id: 'move', name: headTool.name, arguments: '{"yaw":20}' }]);
      } else {
        expect(messages.at(-2)?.content).toBe('Room temperature is 18 degrees Celsius.');
        expect(messages.at(-1)?.content).toMatch(/^Error:/);
        yield 'The room is two degrees cooler.';
      }
    };
    const deviceCall = vi.fn(() => ({ result: { content: [{ type: 'text', text: 'Room temperature is 18 degrees Celsius.' }] } }));
    const session = new Session(env.socket, env.deps, 'assistant-climate');
    await withTools(env, session, deviceCall, [{ name: climate, description: 'Measure the room', inputSchema: {} }]);
    utter(session, env);
    await session.drain();
    expect(deviceCall).toHaveBeenCalledOnce();
    expect(deviceCall).toHaveBeenCalledWith(climate, {});
    expect(sentences(env)).toContain('The room is two degrees cooler.');
  });

  it.each([['Set a 20-second timer', 1], ['Please don’t set a timer', 0], ['What timers are running?', 0]])(
    'gates the local countdown tool and starts it at most once for %j', async (request, expectedCalls) => {
    const env = makeEnv();
    const name = 'self.robot.start_timer';
    const call = vi.fn(() => ({ result: { content: [{ type: 'text', text: '1' }] } }));
    env.deps.transcribe = async () => request;
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) {
        yield toolCalls(['first', 'second'].map(id => ({ id, name, arguments: '{"duration_seconds":20}' })));
      } else yield 'Ready.';
    };
    const session = new Session(env.socket, env.deps, 'test-timer');
    await withTools(env, session, call, [{ name, description: 'countdown', inputSchema: {} }]);
    utter(session, env);
    await session.drain();
    expect(call).toHaveBeenCalledTimes(expectedCalls);
    if (expectedCalls) expect(call).toHaveBeenCalledWith(name, { duration_seconds: 20 });
  });

  it('emits a full reminder card from the device result', async () => {
    const env = makeEnv();
    const name = 'self.robot.get_reminders';
    env.deps.transcribe = async () => 'What are my reminders?';
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) yield toolCalls([{ id: 'list', name, arguments: '{}' }]);
      else yield 'There is one reminder.';
    };
    const session = new Session(env.socket, env.deps, 'test-reminders');
    const payload = JSON.stringify([{ id: 1, message: 'Check the tea', remaining_ms: 19500, timer: true }]);
    await withTools(env, session, () => ({ result: { content: [{ type: 'text', text: payload }] } }),
      [{ name, description: 'reminders', inputSchema: {} }]);
    utter(session, env);
    await session.drain();
    expect(env.sent).toContainEqual(expect.objectContaining({ type: 'info_card', card: expect.objectContaining({
      kind: 'reminders', items: [{ title: 'Check the tea', detail: 'Timer', badge: '20s' }],
    }) }));
  });

  it.each(['', '[happy] I have a good feeling about this. Give me a second. '])(
    'speaks only the fixed camera announcement before calling take_photo (model preamble: %j)', async (preamble) => {
    const env = makeEnv();
    const rounds: any[][] = [];
    const toolsSeen: any[] = [];
    env.deps.chat = async function* (messages, _signal, tools) {
      rounds.push(messages); toolsSeen.push(tools);
      if (!messages.some(m => m.role === 'tool')) {
        if (preamble) yield preamble;
        yield toolCalls([{ id: 'c1', name: 'self.camera.take_photo', arguments: '{"question":"what is on the desk?"}' }]);
      } else { yield '[happy] A grey cat, judging '; yield 'me. '; }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, (name, args) => {
      expect(name).toBe('self.camera.take_photo');
      expect(sentences(env)).toEqual(['Let me look.']);
      expect(env.sleeps.length).toBeGreaterThan(0);
      expect(args).toEqual({ question: 'what is on the desk?' });
      return { result: { content: [{ type: 'text', text: JSON.stringify({ success: true, text: 'A grey cat sits on a desk, staring at the camera.' }) }], isError: false } };
    });
    utter(s, env);
    await s.drain();
    expect(sentences(env)).toEqual(['Let me look.', 'A grey cat, judging me.']);
    expect(toolsSeen[0].map((t: any) => t.function.name)).toEqual(['self.camera.take_photo']);
    const second = rounds[1];
    expect(second.at(-2)).toMatchObject({ role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'self.camera.take_photo' } }] });
    expect(second.at(-1)).toEqual({ role: 'tool', tool_call_id: 'c1', content: 'A grey cat sits on a desk, staring at the camera.' });
    expect(env.sent.some(m => m.type === 'llm' && m.emotion === 'happy')).toBe(true);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'A grey cat, judging me.' });
    expect(env.logs.some(l => l.startsWith('tool self.camera.take_photo {"question":"what is on the desk?"} -> A grey cat sits'))).toBe(true);
  });

  it.each(['Could you face 20 per-- 20 degrees to your right?', 'Could you face twenty degrees to your right?'])('executes the exact face command once and waits for the real tool result: %s', async (request) => {
    const env = makeEnv();
    env.deps.transcribe = async () => request;
    const call = vi.fn(() => ({ result: { content: [{ type: 'text', text: 'true' }] } }));
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, call);
    utter(s, env);
    await s.drain();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('self.robot.set_head_angles', {yaw: 20, speed: 220});
    expect(sentences(env)).toEqual(['My head is at 20 degrees right.']);
  });

  it('a wake greeting cannot repeat an old head-tool complaint', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Hi, Step Chen';
    const call = vi.fn(() => ({result: {content: []}}));
    const s = new Session(env.socket, env.deps, 'aa:bb', [
      {role: 'user',content: 'Face me'}, {role: 'assistant',content: 'I cannot turn my head.'}]);
    await withTools(env, s, call);
    utter(s, env);
    await s.drain();
    expect(call).not.toHaveBeenCalled();
    expect(sentences(env)).toEqual(['I’m listening.']);
  });

  it('face me requests local tracking without a remote photo or a guessed angle', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Please face me.';
    const call = vi.fn(() => ({result: {content: [{ type: 'text', text: 'Checking' }]}}));
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, call, [{name: 'self.robot.face_speaker',description:'Private tracking',inputSchema:{}}]);
    utter(s, env);
    await s.drain();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('self.robot.face_speaker',{});
    expect(sentences(env)).toEqual(['I’m checking where your voice is coming from.']);
  });

  it.each(['Can you see my face?', 'Could you turn your head to face me?'])('uses a confirmed local sighting for %s', async (request) => {
    const env = makeEnv();
    env.deps.transcribe = async () => request;
    const call = vi.fn(() => ({ result: { content: [{ type: 'text', text: 'A face was recently confirmed. Checking the current speaker.' }] } }));
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, call, [{name: 'self.robot.face_speaker', description: 'Local tracking', inputSchema: {}}]);
    utter(s, env);
    await s.drain();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('self.robot.face_speaker', {});
    expect(sentences(env)).toEqual(['I can see a face.']);
  });

  it('a head turn: no filler, the text the model said first is spoken before the move, the robot reply is passed back', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Turn left';
    const rounds: any[][] = [];
    env.deps.chat = async function* (messages) {
      rounds.push(messages);
      if (!messages.some(m => m.role === 'tool')) { yield '[neutral] Fine. '; yield toolCalls([{ id: 'h1', name: 'self.robot.set_head_angles', arguments: '{"yaw":-35,"speed":150}' }]); }
      else yield 'Happy now? ';
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, () => ({ result: { content: [{ type: 'text', text: 'true' }], isError: false } }));
    utter(s, env);
    await s.drain();
    expect(sentences(env)).toEqual(['Fine.', 'Happy now?']);
    expect(rounds[1].at(-2)).toMatchObject({ role: 'assistant', content: 'Fine.' });
    expect(rounds[1].at(-1)).toEqual({ role: 'tool', tool_call_id: 'h1', content: 'true' });
    expect(s.history.at(-1)).toEqual({ role: 'assistant', content: 'Fine. Happy now?' });
  });

  it('a failing tool becomes an Error tool result, a failed photo unwraps the message, bad JSON arguments are reported', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Turn left';
    let second: any[] = [];
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) yield toolCalls([
        { id: 'a', name: 'self.robot.set_head_angles', arguments: '{"yaw":' },
        { id: 'b', name: 'self.camera.take_photo', arguments: '{"question":"q"}' },
        { id: 'c', name: 'self.robot.set_head_angles', arguments: '{"yaw":1}' },
      ]);
      else { second = messages; yield '[sad] No luck. '; }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, (name) => name === 'self.camera.take_photo'
      ? { result: { content: [{ type: 'text', text: JSON.stringify({ success: false, message: 'Failed to capture photo' }) }], isError: false } }
      : { error: { message: 'Unknown tool: self.robot.set_head_angles' } });
    utter(s, env);
    await s.drain();
    expect(second.filter(m => m.role === 'tool').map(m => m.content)).toEqual([
      'Error: tool arguments were not valid JSON', 'Error: Failed to capture photo', 'Error: the requested device action could not be performed safely.']);
    expect(sentences(env)).toEqual(['Let me look.', 'No luck.']);
  });

  it('never sends the robot a tool it did not offer, and says why at once', async () => {
    const env = makeEnv();
    let second: any[] = [];
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) yield toolCalls([
        { id: 'a', name: 'create_reminder', arguments: '{"duration_seconds":60}' },
        { id: 'b', name: 'self.reboot', arguments: '{}' },
      ]);
      else { second = messages; yield '[neutral] Cannot. '; }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, () => ({ result: { content: [{ type: 'text', text: 'true' }], isError: false } }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'mcp' && m.payload.method === 'tools/call')).toHaveLength(0);
    expect(second.filter(m => m.role === 'tool').map(m => m.content)).toEqual([
      "Error: there is no tool called create_reminder. You can't do that right now; say so briefly.",
      "Error: there is no tool called self.reboot. You can't do that right now; say so briefly."]);
  });

  it('while the robot is still listing its tools, a robot tool call is answered with "still starting up"', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Remind me to check the tea';
    let second: any[] = [];
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) yield toolCalls([{ id: 'a', name: 'self.robot.create_reminder', arguments: '{}' }]);
      else { second = messages; yield '[neutral] Hold on. '; }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'mcp' && m.payload.method === 'tools/call')).toHaveLength(0);
    expect(second.find(m => m.role === 'tool').content).toMatch(/still starting up/);
  });

  it('stops after MAX_TOOL_ROUNDS rounds of tool calls and says so', async () => {
    const env = makeEnv();
    env.deps.transcribe = async () => 'Turn left';
    let n = 0;
    env.deps.chat = async function* () { n++; yield toolCalls([{ id: `h${n}`, name: 'self.robot.set_head_angles', arguments: '{"yaw":0}' }]); };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, () => ({ result: { content: [{ type: 'text', text: 'true' }], isError: false } }));
    utter(s, env);
    await s.drain();
    expect(n).toBe(MAX_TOOL_ROUNDS);
    expect(env.sent.filter(m => m.type === 'mcp' && m.payload.method === 'tools/call')).toHaveLength(MAX_TOOL_ROUNDS - 1);
    expect(sentences(env)).toEqual([LOOP_FILLER]);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
  });

  it('offers no tools to the model when the robot advertised none', async () => {
    const env = makeEnv();
    let toolsSeen: any = 'unset';
    env.deps.chat = async function* (_m, _s, tools) { toolsSeen = tools; yield '[neutral] Hi. '; };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    expect(env.sent[1]).toMatchObject({ type: 'mcp', payload: { method: 'initialize', params: { capabilities: { vision: { url: 'https://x/api/vision', token: 't' } } } } });
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(toolsSeen).toBeUndefined();
    expect(sentences(env)).toEqual(['Hi.']);
  });

  it('a barge-in while a tool call is pending ends the turn with tts stop', async () => {
    const env = makeEnv();
    let s!: Session;
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) yield toolCalls([{ id: 'c1', name: 'self.camera.take_photo', arguments: '{"question":"q"}' }]);
      else yield 'never spoken';
    };
    s = new Session(env.socket, env.deps, 'aa:bb');
    await withTools(env, s, () => { setTimeout(() => void s.handleText(JSON.stringify({ type: 'abort', reason: 'wake_word_detected' })), 0); return 'none'; });
    utter(s, env);
    await s.drain();
    expect(sentences(env)).toEqual(['Let me look.']);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
    expect(env.logs.some(l => /tool self.camera.take_photo .* -> Error: aborted/.test(l))).toBe(true);
  });
});

describe('Session server tools', () => {
  it('runs a server tool on the server (no mcp call), alongside robot tools, and feeds the result back', async () => {
    const env = makeEnv();
    const ran: any[] = [];
    env.deps.serverTools = [{
      timeoutMs: 1000,
      spec: { type: 'function', function: { name: 'get_weather', description: 'w', parameters: { type: 'object', properties: {} } } },
      run: async (args) => { ran.push(args); return 'London now: 8°C, clear sky.'; },
    }];
    const rounds: any[][] = [];
    const offered: any[] = [];
    env.deps.chat = async function* (messages, _s, tools) {
      rounds.push(messages); offered.push(tools);
      if (!messages.some(m => m.role === 'tool')) yield { type: 'tool_calls' as const, calls: [{ id: 'w1', name: 'get_weather', arguments: '{"days":1}' }] };
      else yield '[neutral] Eight degrees and clear. ';
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(offered[0].map((t: any) => t.function.name)).toEqual(['get_weather']);
    expect(ran).toEqual([{ days: 1 }]);
    expect(rounds[1].at(-1)).toEqual({ role: 'tool', tool_call_id: 'w1', content: 'London now: 8°C, clear sky.' });
    expect(env.sent.filter(m => m.type === 'mcp' && m.payload.method === 'tools/call')).toHaveLength(0);
    expect(env.sent.filter(m => m.type === 'tts' && m.state === 'sentence_start').map(m => m.text)).toEqual(['Eight degrees and clear.']);
  });

  it('displays the full bus board, skips a model preamble, and caps a timetable follow-up', async () => {
    const env = makeEnv();
    let transcript = 'Are there any buses from Clapham Common?';
    env.deps.transcribe = async () => transcript;
    const card = { title: 'Clapham Common', source: 'TfL', rows: ['1 min 50', '3 min 88'] };
    const summary = 'The 50 to Stockwell is due in 1 minute.';
    env.deps.serverTools = [{
      timeoutMs: 1000,
      spec: { type: 'function', function: { name: 'get_london_departures', description: 'Bus board', parameters: {} } },
      run: async (_args, _signal, display) => {
        display?.(card, summary);
        return JSON.stringify(card);
      },
    }];
    let rounds = 0;
    env.deps.chat = async function* () {
      rounds++;
      if (rounds === 1) {
        yield '[neutral] Let me check. Here is what I found. ';
        yield { type: 'tool_calls', calls: [{ id: 'bus', name: 'get_london_departures', arguments: '{"mode":"bus","stop":"Clapham Common"}' }] };
      } else {
        yield '[neutral] The live board only shows upcoming buses. ';
        yield 'It cannot answer for next Friday. ';
        yield 'Here is a longer explanation that should not play.';
      }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(rounds).toBe(1);
    expect(env.sent).toContainEqual(expect.objectContaining({ type: 'info_card', card }));
    expect(env.sent.filter(m => m.type === 'tts' && m.state === 'sentence_start').map(m => m.text)).toEqual([summary]);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });

    transcript = 'And next Friday?';
    env.advance(1000);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(env.sent.filter(m => m.type === 'tts' && m.state === 'sentence_start').map(m => m.text)).toEqual([
      summary, 'The live board only shows upcoming buses.', 'It cannot answer for next Friday.',
    ]);
    expect(env.sent.filter(m => m.type === 'info_card')).toHaveLength(1);
    expect(env.sent.at(-1)).toMatchObject({ type: 'tts', state: 'stop' });
  });

  it.each([
    ['What’s the weather in London?', 'get_weather', 'Open-Meteo', false],
    ['When is the next northbound bus arriving?', 'get_london_departures', 'TfL', true],
    ['When is the next train from London Waterloo to Clapham Junction?', 'get_london_departures', 'National Rail', true],
    ['What’s the weather in London?', 'get_weather', undefined, false],
  ])('remembers the live lookup for %j after the answer and a reconnect', async (question, name, source, direct) => {
    const env = makeEnv();
    let transcript = question;
    env.deps.transcribe = async () => transcript;
    const run = vi.fn<NonNullable<SessionDeps['serverTools']>[number]['run']>(async (_args, _signal, display) => {
      if (!source) throw new Error('Forecast feed unavailable');
      display?.({ title: 'London', source, rows: ['Raw result details'] }, direct ? 'The next service is due shortly.' : undefined);
      return 'Raw result details';
    });
    env.deps.serverTools = [{
      timeoutMs: 1000, spec: { type: 'function', function: { name, description: 'Live lookup', parameters: {} } }, run,
    }];
    let followUpContext: unknown;
    env.deps.chat = async function* (messages) {
      if (transcript !== question) {
        followUpContext = messages;
        yield '[neutral] Here is how I checked.';
      } else if (!messages.some(message => message.role === 'tool')) {
        yield { type: 'tool_calls' as const, calls: [{ id: 'live', name, arguments: '{}' }] };
      } else {
        yield '[neutral] Here is the forecast result.';
      }
    };
    async function say(session: Session) {
      await session.handleText(hello);
      env.advance(1000);
      await session.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
      utter(session, env);
      await session.drain();
    }
    const first = new Session(env.socket, env.deps, 'lookup-test');
    await say(first);
    transcript = 'Did that last answer come from a live lookup?';
    const second = new Session(env.socket, env.deps, 'lookup-test', [...first.history]);
    await say(second);
    expect(followUpContext).toMatchObject([
      { role: 'system', content: expect.stringContaining(`User message 1: ${name} ${source ? `returned data from ${source}` : 'failed'}.`) },
      { role: 'user', content: question }, { role: 'assistant' }, { role: 'user', content: transcript },
    ]);
    expect(JSON.stringify(followUpContext)).not.toMatch(/Raw result details|Forecast feed unavailable|liveLookups/);
    const topic = source === 'TfL' ? 'those bus times' : source === 'National Rail' ? 'those train times' : 'that forecast';
    transcript = `Did you use a tool to check ${topic}?`;
    followUpContext = undefined;
    await say(new Session(env.socket, env.deps, 'lookup-test', first.history));
    expect(followUpContext).toBeUndefined();
    expect(env.sent.filter(event => event.state === 'sentence_start').at(-1)?.text).toBe(source
      ? `Yes, I checked ${source} for that ${source === 'Open-Meteo' ? 'forecast' : 'departure information'}.`
      : 'I tried the weather lookup, but it failed.');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('a failing or slow server tool becomes an Error tool result', async () => {
    const env = makeEnv();
    env.deps.serverTools = [
      { timeoutMs: 1000, spec: { type: 'function', function: { name: 'web_search', description: 's', parameters: {} } }, run: async () => { throw new Error('search HTTP 429'); } },
      { timeoutMs: 5, spec: { type: 'function', function: { name: 'get_weather', description: 'w', parameters: {} } }, run: (_a, s) => new Promise((_, rej) => s.addEventListener('abort', () => rej(s.reason))) },
    ];
    let toolMsgs: any[] = [];
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) yield { type: 'tool_calls' as const, calls: [{ id: 'a', name: 'web_search', arguments: '{"query":"q"}' }, { id: 'b', name: 'get_weather', arguments: '{}' }] };
      else { toolMsgs = messages.filter(m => m.role === 'tool'); yield '[sad] No luck. '; }
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    await s.drain();
    expect(toolMsgs.map(m => m.content)).toEqual(['Error: search HTTP 429', 'Error: get_weather timed out after 5 ms']);
  });
});

describe('Session tool-round keep-alive', () => {
  it('sends silent frames during a long tool round after speech started, and stops when it ends', async () => {
    const env = makeEnv();
    const timers: { fn: () => void; ms: number }[] = [];
    env.deps.timers = {
      setTimeout: (fn, ms) => { const t = { fn, ms }; timers.push(t); return t; },
      clearTimeout: (h) => { const i = timers.indexOf(h as any); if (i >= 0) timers.splice(i, 1); },
    };
    let release!: () => void;
    env.deps.serverTools = [{
      timeoutMs: 60_000,
      spec: { type: 'function', function: { name: 'web_search', description: 's', parameters: {} } },
      run: () => new Promise<string>(r => { release = () => r('found it'); }),
    }];
    env.deps.chat = async function* (messages) {
      if (!messages.some(m => m.role === 'tool')) { yield '[neutral] Checking. '; yield { type: 'tool_calls' as const, calls: [{ id: 's1', name: 'web_search', arguments: '{"query":"q"}' }] }; }
      else yield 'Done. ';
    };
    const s = new Session(env.socket, env.deps, 'aa:bb');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({ type: 'listen', state: 'start', mode: 'auto' }));
    utter(s, env);
    for (let i = 0; i < 20 && !release; i++) await new Promise(r => setTimeout(r, 0));
    const before = env.bins.length;
    const keep = () => timers.find(t => t.ms === 2000)!;
    const fire = () => { const t = keep(); timers.splice(timers.indexOf(t), 1); t.fn(); };
    fire(); fire(); fire(); // three keep-alive ticks while the search is pending
    expect(env.bins.length - before).toBe(3);
    release();
    await s.drain();
    expect(timers.some(t => t.ms === 2000)).toBe(false);
    expect(env.sent.filter(m => m.type === 'tts' && m.state === 'sentence_start').map(m => m.text)).toEqual(['Checking.', 'Done.']);
  });
});

describe('Voice release candidate', () => {
  it('routes the observed greeting variation directly without accepting extra commands', async () => {
    const {wakeGreeting}=await import('../src/head_request.js');
    for(const t of ['Hello, Sack Chan.','Hello, Stack Chan.','Hi Sack-Chan!']) expect(wakeGreeting.test(t)).toBe(true);
    for(const t of ['Sack Chan','Hello, Sack Chan, stop','Hi Jack Chan','Hello, Sack Chen']) expect(wakeGreeting.test(t)).toBe(false);
    const e=makeEnv();
    e.deps.transcribe=async()=> 'Hello, Sack Chan.';
    const model=vi.spyOn(e.deps,'chat');
    const s=new Session(e.socket,e.deps,'greeting');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({type:'listen',state:'start',mode:'auto'}));
    utter(s,e);
    await s.drain();
    expect(model).not.toHaveBeenCalled();
    expect(e.sent.filter(j=>j.state==='sentence_start').map(j=>j.text)).toEqual(['I’m listening.']);
    s.dispose();
  });
  it('starts assistant work before speech completes and cancels both on interruption',async()=>{
    const e=makeEnv();
    e.deps.cachedDuration=()=>0;
    e.deps.transcribe=async()=> 'Work this out. What is seven times eight?';
    const events:string[]=[];
    let started!:()=>void;
    const ready=new Promise<void>(r=>{started=r});
    e.deps.assistantChat=async function*(_,signal){
      events.push('model');
      await new Promise<void>(r=>signal.addEventListener('abort',()=>{events.push('cancel');r()},{once:true}));
      yield '56';
    };
    e.deps.synthesize=async function*(text,signal){
      events.push(text);
      started();
      await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));
      yield Buffer.from([1]);
    };
    const s=new Session(e.socket,e.deps,'parallel');
    await s.handleText(hello);
    await s.handleText(JSON.stringify({type:'listen',state:'start',mode:'auto'}));
    utter(s,e);
    await ready;
    await s.handleText(JSON.stringify({type:'abort',reason:'wake_word_detected'}));
    await s.drain();
    expect(events).toEqual(['model','I’ll work through that.','cancel']);
    expect(e.bins).toHaveLength(0);
    s.dispose();
  });
});
