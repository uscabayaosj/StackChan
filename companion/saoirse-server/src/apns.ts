import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { connect, type ClientHttp2Session, type OutgoingHttpHeaders } from 'node:http2';

export type PushEnvironment = 'sandbox' | 'production';
export type PushResult = 'sent' | 'invalid' | 'unavailable';
type PushRegistration = { token: string; environment: PushEnvironment };

export interface DirectionsPushSender {
  supports(environment: PushEnvironment): boolean;
  send(registration: PushRegistration, direction: { id: string; expiresAt: number }): Promise<PushResult>;
  sendBusWatch(registration: PushRegistration,
    watch: { id: string; expiresAt: number; line: string; expectedAt: number }): Promise<PushResult>;
  sendLeavePlan(registration: PushRegistration,
    plan: { id: string; expiresAt: number; stage: 'ready' | 'reminder' }): Promise<PushResult>;
  sendRoomMonitor(registration: PushRegistration, rule: { id: string; expiresAt: number }): Promise<PushResult>;
  sendPersonalReminder(registration: PushRegistration, reminder: { id: string; expiresAt: number }): Promise<PushResult>;
  sendMorningBrief(registration: PushRegistration, brief: { id: string; expiresAt: number }): Promise<PushResult>;
}

const validAlertId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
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

  async function sendAlert(registration: PushRegistration, alert: {
    expiresAt: number;
    collapseId: string;
    body: string;
    data: { kind: 'directions'; routeId: string } | { kind: 'bus-watch'; watchId: string } | { kind: 'leave-plan'; planId: string } |
      { kind: 'room-monitor'; ruleId: string } | { kind: 'personal-reminder'; reminderId: string } | { kind: 'morning-brief'; briefId: string };
  }): Promise<PushResult> {
    const token = tokens[registration.environment];
    if (!token || !/^(?:[0-9a-f]{2}){1,256}$/i.test(registration.token) ||
        !Number.isFinite(alert.expiresAt) || alert.expiresAt <= Date.now()) return 'unavailable';
    return postAlert(HOSTS[registration.environment], {
      ':method': 'POST',
      ':path': '/3/device/' + registration.token,
      'authorization': 'bearer ' + token(),
      'apns-topic': topic,
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(alert.expiresAt / 1000)),
      'apns-collapse-id': alert.collapseId,
      'content-type': 'application/json',
    }, JSON.stringify({
      aps: { alert: { title: 'Saoirse', body: alert.body }, sound: 'default' },
      ...alert.data,
    }));
  }

  return {
    supports: environment => Boolean(tokens[environment]),
    send(registration, direction) {
      return sendAlert(registration, {
        expiresAt: direction.expiresAt,
        collapseId: 'directions',
        body: 'Directions are ready.',
        data: { kind: 'directions', routeId: direction.id },
      });
    },
    async sendBusWatch(registration, watch) {
      // The ten-byte prefix plus the identifier must fit APNs' 64-byte limit.
      if (typeof watch.id !== 'string' || !/^[a-z0-9_-]{1,54}$/i.test(watch.id) ||
          !Number.isFinite(watch.expiresAt) || !Number.isFinite(watch.expectedAt)) return 'unavailable';
      const line = typeof watch.line === 'string' ? watch.line.trim().toUpperCase() : '';
      return sendAlert(registration, {
        expiresAt: Math.min(watch.expiresAt, watch.expectedAt),
        collapseId: 'bus-watch:' + watch.id,
        body: /^[A-Z]{0,3}\d{1,4}[A-Z]?$/.test(line) ? `Your ${line} bus is due soon.` : 'Your bus is due soon.',
        data: { kind: 'bus-watch', watchId: watch.id },
      });
    },
    async sendLeavePlan(registration, plan) {
      if (!validAlertId.test(plan.id)) return 'unavailable';
      return sendAlert(registration, {
        expiresAt: plan.expiresAt,
        collapseId: `leave-${plan.stage}:${plan.id}`,
        body: plan.stage === 'ready' ? 'Your travel plan is ready.' : 'It’s time to leave.',
        data: { kind: 'leave-plan', planId: plan.id },
      });
    },
    async sendRoomMonitor(registration, rule) {
      if (!validAlertId.test(rule.id)) return 'unavailable';
      return sendAlert(registration, {
        expiresAt: rule.expiresAt,
        collapseId: 'room-monitor:' + rule.id,
        body: 'Room temperature alert.',
        data: { kind: 'room-monitor', ruleId: rule.id },
      });
    },
    async sendPersonalReminder(registration, reminder) {
      if (!validAlertId.test(reminder.id)) return 'unavailable';
      return sendAlert(registration, {
        expiresAt: reminder.expiresAt,
        collapseId: 'personal-reminder:' + reminder.id,
        body: 'You have a reminder due.',
        data: { kind: 'personal-reminder', reminderId: reminder.id },
      });
    },
    async sendMorningBrief(registration, brief) {
      if (!validAlertId.test(brief.id)) return 'unavailable';
      return sendAlert(registration, {
        expiresAt: brief.expiresAt,
        collapseId: 'morning-brief',
        body: 'Your morning brief is ready.',
        data: { kind: 'morning-brief', briefId: brief.id },
      });
    },
  };
}
