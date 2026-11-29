import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, type ClientHttp2Session, type OutgoingHttpHeaders } from 'node:http2';

export type PushEnvironment = 'sandbox' | 'production';
export type PushResult = 'sent' | 'invalid' | 'unavailable';

export interface DirectionsPushSender {
  supports(environment: PushEnvironment): boolean;
  send(registration: { token: string; environment: PushEnvironment },
    direction: { id: string; expiresAt: number }): Promise<PushResult>;
}

const HOSTS = {
  sandbox: 'https://api.sandbox.push.apple.com',
  production: 'https://api.push.apple.com',
};
const PUSH_TIMEOUT_MS = 2_000;
const TOKEN_LIFETIME_SECONDS = 50 * 60;

function base64url(value: object): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function providerToken(teamId: string, keyId: string | undefined, pem: string | undefined): (() => string) | undefined {
  if (!keyId || !/^[A-Z0-9]{10}$/.test(keyId) || !pem) return;
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey(pem.replace(/\\n/g, '\n'));
  } catch {
    return;
  }
  if (privateKey.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return;

  const header = base64url({ alg: 'ES256', kid: keyId });
  let issuedAt = -Infinity;
  let jwt = '';
  return () => {
    const now = Math.floor(Date.now() / 1000);
    if (now >= issuedAt && now - issuedAt < TOKEN_LIFETIME_SECONDS) return jwt;
    const claims = base64url({ iss: teamId, iat: now });
    const message = `${header}.${claims}`;
    const signature = sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    jwt = `${message}.${signature.toString('base64url')}`;
    issuedAt = now;
    return jwt;
  };
}

function postAlert(host: string, headers: OutgoingHttpHeaders, body: string): Promise<PushResult> {
  return new Promise(resolve => {
    let session: ClientHttp2Session | undefined;
    let finished = false;
    const timeout = setTimeout(() => finish('unavailable'), PUSH_TIMEOUT_MS);
    function finish(result: PushResult) {
      if (finished) return;
      finished = true;
      clearTimeout(timeout);
      session?.destroy();
      resolve(result);
    }
    try {
      session = connect(host);
      session.on('error', () => finish('unavailable'));
      session.once('close', () => finish('unavailable'));
      const request = session.request(headers);
      request.on('error', () => finish('unavailable'));
      // HTTP 410 is specific to an inactive token. A 400 or 403 can be a
      // provider configuration error and must not delete a valid registration.
      request.once('response', response => {
        const status = response[':status'];
        finish(status === 200 ? 'sent' : status === 410 ? 'invalid' : 'unavailable');
      });
      request.end(body);
    } catch {
      finish('unavailable');
    }
  });
}

export function createDirectionsPushSender(env: NodeJS.ProcessEnv = process.env): DirectionsPushSender | undefined {
  const teamId = env.SAOIRSE_APNS_TEAM_ID?.trim();
  if (!teamId || !/^[A-Z0-9]{10}$/.test(teamId)) return;
  const topic = env.SAOIRSE_APNS_TOPIC?.trim() || 'com.uscabayao.SaoirseCompanion';
  if (!/^[A-Za-z0-9.-]{1,255}$/.test(topic)) return;
  const shared = providerToken(teamId, env.SAOIRSE_APNS_KEY_ID?.trim(), env.SAOIRSE_APNS_PRIVATE_KEY);
  const sandbox = env.SAOIRSE_APNS_SANDBOX_KEY_ID || env.SAOIRSE_APNS_SANDBOX_PRIVATE_KEY
    ? providerToken(teamId, env.SAOIRSE_APNS_SANDBOX_KEY_ID?.trim(), env.SAOIRSE_APNS_SANDBOX_PRIVATE_KEY) : shared;
  const production = env.SAOIRSE_APNS_PRODUCTION_KEY_ID || env.SAOIRSE_APNS_PRODUCTION_PRIVATE_KEY
    ? providerToken(teamId, env.SAOIRSE_APNS_PRODUCTION_KEY_ID?.trim(), env.SAOIRSE_APNS_PRODUCTION_PRIVATE_KEY) : shared;
  if (!sandbox && !production) return;
  const tokens = { sandbox, production };

  return {
    supports: environment => Boolean(tokens[environment]),
    async send(registration, direction) {
      const token = tokens[registration.environment];
      if (!token || !/^(?:[0-9a-f]{2}){1,256}$/i.test(registration.token) ||
          !Number.isFinite(direction.expiresAt) || direction.expiresAt <= Date.now()) return 'unavailable';
      return postAlert(HOSTS[registration.environment], {
        ':method': 'POST',
        ':path': '/3/device/' + registration.token,
        'authorization': 'bearer ' + token(),
        'apns-topic': topic,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-expiration': String(Math.floor(direction.expiresAt / 1000)),
        'apns-collapse-id': 'directions',
        'content-type': 'application/json',
      }, JSON.stringify({
        aps: { alert: { title: 'Saoirse', body: 'Directions are ready.' }, sound: 'default' },
        kind: 'directions',
        routeId: direction.id,
      }));
    },
  };
}
