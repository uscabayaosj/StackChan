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
