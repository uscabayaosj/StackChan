import { generateKeyPairSync, verify } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { OutgoingHttpHeaders } from 'node:http2';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createDirectionsPushSender } from '../src/apns.js';

const http2 = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock('node:http2', () => ({ connect: http2.connect }));
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const env = {
  SAOIRSE_APNS_TEAM_ID: 'TEAMID1234',
  SAOIRSE_APNS_SANDBOX_KEY_ID: 'SANDBOX123',
  SAOIRSE_APNS_SANDBOX_PRIVATE_KEY: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().replace(/\n/g, '\\n'),
};
const registration = { environment: 'sandbox', token: 'ab'.repeat(32) } as const;
const route = { id: 'route-id', expiresAt: Date.now() + 600_000, destination: 'private location' };

function mockResponse(status?: number) {
  const end = vi.fn((_body: string) => {
    if (status !== undefined) queueMicrotask(() => request.emit('response', { ':status': status }));
  });
  const request = Object.assign(new EventEmitter(), { end });
  const open = vi.fn((_headers: OutgoingHttpHeaders) => request);
  const destroy = vi.fn();
  http2.connect.mockReturnValue(Object.assign(new EventEmitter(), { request: open, destroy }));
  return { open, end, destroy };
}

beforeEach(() => http2.connect.mockReset());

it.each([
  ['sendRoomMonitor', 'room-monitor', 'ruleId', 'Room temperature alert.'],
  ['sendPersonalReminder', 'personal-reminder', 'reminderId', 'You have a reminder due.'],
] as const)('keeps %s notification content private', async (method, kind, idKey, body) => {
  const { open, end } = mockResponse(200);
  const id = '4bde5129-6a92-4a37-b924-44fc8c7a7541';
  const notice = { id, expiresAt: Date.now() + 120_000, text: 'private detail', thresholdC: 19.5 };
  expect(await createDirectionsPushSender(env)![method](registration, notice)).toBe('sent');
  expect(open.mock.calls[0][0]['apns-collapse-id']).toBe(kind + ':' + id);
  expect(JSON.parse(end.mock.calls[0][0])).toEqual({
    aps: { alert: { title: 'Saoirse', body }, sound: 'default' }, kind, [idKey]: id,
  });
});

describe('Leave on Time alerts', () => {
  const id = '4bde5129-6a92-4a37-b924-44fc8c7a7541';

  it.each([['ready', 'Your travel plan is ready.'], ['reminder', 'It’s time to leave.']] as const)(
    'keeps the %s alert private and sends it to the matching departure plan', async (stage, body) => {
      const { open, end } = mockResponse(200);
      const plan = { id, expiresAt: Date.now() + 120_000, stage, title: 'A private event', destination: 'A private place' };
      expect(await createDirectionsPushSender(env)!.sendLeavePlan(registration, plan)).toBe('sent');
      expect(open.mock.calls[0][0]['apns-collapse-id']).toBe(`leave-${stage}:${id}`);
      expect(JSON.parse(end.mock.calls[0][0])).toEqual({
        aps: { alert: { title: 'Saoirse', body }, sound: 'default' }, kind: 'leave-plan', planId: id,
      });
    },
  );
});

describe('Directions alerts', () => {
  it('uses the registered APNs environment, a valid ES256 token, and a generic alert', async () => {
    const { open, end, destroy } = mockResponse(200);
    const sender = createDirectionsPushSender(env)!;
    expect(sender.supports('sandbox')).toBe(true);
    expect(sender.supports('production')).toBe(false);
    expect(await sender.send(registration, route)).toBe('sent');
    expect(http2.connect).toHaveBeenCalledWith('https://api.sandbox.push.apple.com');
    const headers = open.mock.calls[0][0];
    expect(headers).toMatchObject({
      ':method': 'POST', ':path': '/3/device/' + registration.token,
      'apns-topic': 'com.uscabayao.SaoirseCompanion', 'apns-push-type': 'alert',
      'apns-expiration': String(Math.floor(route.expiresAt / 1000)), 'apns-collapse-id': 'directions',
    });
    const bearer = String(headers.authorization).replace(/^bearer /, '');
    const [header, payload, signature] = bearer.split('.');
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ alg: 'ES256', kid: 'SANDBOX123' });
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString())).toMatchObject({ iss: 'TEAMID1234' });
    expect(verify('sha256', Buffer.from(`${header}.${payload}`), { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'))).toBe(true);
    expect(JSON.parse(end.mock.calls[0][0])).toEqual({
      aps: { alert: { title: 'Saoirse', body: 'Directions are ready.' }, sound: 'default' },
      kind: 'directions', routeId: 'route-id',
    });
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('classifies stale device tokens separately from provider and network failures', async () => {
    const sender = createDirectionsPushSender(env)!;
    mockResponse(410);
    expect(await sender.send(registration, route)).toBe('invalid');
    mockResponse(403);
    expect(await sender.send(registration, route)).toBe('unavailable');
    expect(http2.connect).toHaveBeenCalledTimes(2);
  });

  it('times out a stalled connection, closing the socket', async () => {
    vi.useFakeTimers();
    try {
      const { destroy } = mockResponse();
      const sent = createDirectionsPushSender(env)!.send(registration, route);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(await sent).toBe('unavailable');
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('skips missing credentials, expired handoffs and malformed tokens without opening a socket', async () => {
    expect(createDirectionsPushSender({})).toBeUndefined();
    const sender = createDirectionsPushSender(env)!;
    expect(await sender.send({ ...registration, environment: 'production' }, route)).toBe('unavailable');
    expect(await sender.send(registration, { ...route, expiresAt: 0 })).toBe('unavailable');
    expect(await sender.send({ ...registration, token: '../something' }, route)).toBe('unavailable');
    expect(http2.connect).not.toHaveBeenCalled();
  });
});

describe('Bus Watch alerts', () => {
  const watchId = '25732c42-7b4b-42d2-8f15-617ff10007bb';

  it.each([
    { expiresAfter: 4, expectedAfter: 2 },
    { expiresAfter: 2, expectedAfter: 4 },
  ])('uses the earlier of watch expiry ($expiresAfter min) and expected arrival ($expectedAfter min)',
    async ({ expiresAfter, expectedAfter }) => {
      const { open, end } = mockResponse(200);
      const sender = createDirectionsPushSender(env)!;
      const now = Date.now();
      const watch = {
        id: watchId,
        expiresAt: now + expiresAfter * 60_000,
        expectedAt: now + expectedAfter * 60_000,
        line: ' sl7 ',
        stop: 'Private stop',
        destination: 'Private destination',
      };

      expect(await sender.sendBusWatch(registration, watch)).toBe('sent');
      expect(open.mock.calls[0][0]).toMatchObject({
        'apns-collapse-id': 'bus-watch:' + watchId,
        'apns-expiration': String(Math.floor(Math.min(watch.expiresAt, watch.expectedAt) / 1000)),
      });
      expect(JSON.parse(end.mock.calls[0][0])).toEqual({
        aps: { alert: { title: 'Saoirse', body: 'Your SL7 bus is due soon.' }, sound: 'default' },
        kind: 'bus-watch',
        watchId,
      });
    });

  it('uses a generic alert if the line includes stop or destination details', async () => {
    const { end } = mockResponse(410);
    const sender = createDirectionsPushSender(env)!;
    expect(await sender.sendBusWatch(registration, {
      id: watchId,
      expiresAt: Date.now() + 300_000,
      expectedAt: Date.now() + 120_000,
      line: 'SL7 to Private destination',
    })).toBe('invalid');
    expect(JSON.parse(end.mock.calls[0][0]).aps.alert.body).toBe('Your bus is due soon.');
  });

  it('skips expired watches, passed arrivals and malformed metadata without opening a socket', async () => {
    const sender = createDirectionsPushSender(env)!;
    const watch = { id: watchId, expiresAt: Date.now() + 300_000, expectedAt: Date.now() + 120_000, line: 'N87' };
    const rejected = [
      { ...watch, expiresAt: 0 },
      { ...watch, expectedAt: 0 },
      { ...watch, expectedAt: Infinity },
      { ...watch, id: 'a'.repeat(55) },
      { ...watch, id: 'watch\r\ninvalid' },
    ];
    await expect(Promise.all(rejected.map(item => sender.sendBusWatch(registration, item))))
      .resolves.toEqual(rejected.map(() => 'unavailable'));
    expect(http2.connect).not.toHaveBeenCalled();
  });
});
