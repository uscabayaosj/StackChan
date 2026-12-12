import { DirectionsError, type DirectionsRoute } from './directions.js';
import { activeDirections, directionsLifetimeSeconds, makeDirectionsHandoff, type DirectionsHandoff } from './directions_handoff.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createCipheriv, createDecipheriv, createHash, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, randomUUID, type KeyObject } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { neon, type NeonQueryFunction } from '@neondatabase/serverless';
import { bearerMatches } from './auth.js';
import { createDirectionsPushSender, type PushEnvironment, type PushResult } from './apns.js';
import { BusWatches, validWatchId, type BusWatchTick, type ScheduleBusWatch } from './bus_watch.js';
import type { BusWatchRequest } from './bus_watch_request.js';
import { LeavePlans, type LeavePlanTick, type ScheduleLeavePlan } from './leave_plan.js';
import { ICloudCalendar } from './icloud_calendar.js';
import { ICloudDav } from './icloud_dav.js';
import { HomeControls, type HomeRequest } from './home_control.js';
import { HomeBridge } from './home_bridge.js';
import { HomeRoutines, routineReminderRequest, runRoutine, type HomeRoutine } from './home_routines.js';
import { HomeActivity, type HomeActivityInput, type HomeActivityOutcome } from './home_activity.js';
import { AssistantFeatures, makeMorningBrief, readBriefOrigin, speakMorningBrief, type AssistantFeatureRequest, type AssistantFeatureResult } from './assistant_features.js';
import { RoomHistory } from './room_history.js';
import { transportTool, type LiveCard } from './live_cards.js';
import { directionsTool } from './directions_tool.js';
import { ELMS_ROAD } from './transport_request.js';
import { formatPersonalDueAt, type PersonalRequest } from './personal_request.js';
import { PersonalTasks, type PersonalReminderTick, type SchedulePersonalReminder } from './personal_tasks.js';
import { readRoomSample, RoomMonitor, type RoomRuleInput } from './room_monitor.js';
import type { Config } from './config.js';
import {
  configuredProfile, controlAcknowledgement, controlReadings, defaultProfile, integer, json, maxJpeg, prefix, read, RequestError,
  send, validateCommand, validateProfile, type Command, type CompanionService, type Profile,
  type ControlReadings, type RobotPresence,
} from './companion.js';

export interface RelayCache {
  get(key: string): Promise<unknown>;
  set(key: string, value: number | RobotPresence | DirectionsHandoff, options: { ttl: number }): Promise<unknown>;
}

const pushEnvironments = { development: 'sandbox', production: 'production' } as const;
type RelayJobs = { busWatch?: ScheduleBusWatch; leavePlan?: ScheduleLeavePlan; personalReminder?: SchedulePersonalReminder };

function keyPair() { return generateKeyPairSync('x25519'); }

function publicKey(key: KeyObject) {
  return key.export({ type: 'spki', format: 'der' }).toString('base64url');
}

function secret(privateKey: KeyObject, encodedPublicKey: string) {
  const publicKey = createPublicKey({ key: Buffer.from(encodedPublicKey, 'base64url'), format: 'der', type: 'spki' });
  return createHash('sha256').update(diffieHellman({ privateKey, publicKey })).digest();
}

function seal(frame: Buffer, recipient: string): string {
  const sender = keyPair();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', secret(sender.privateKey, recipient), iv);
  const data = Buffer.concat([cipher.update(frame), cipher.final()]);
  return [publicKey(sender.publicKey), ...[iv, cipher.getAuthTag(), data].map(v => v.toString('base64url'))].join('.');
}

function openFrame(value: string, recipient: KeyObject): Buffer {
  const [sender, iv, tag, data] = value.split('.');
  const decipher = createDecipheriv('aes-256-gcm', secret(recipient, sender), Buffer.from(iv, 'base64url'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]);
}

export class CloudCompanion implements CompanionService {
  private readonly sql: NeonQueryFunction<false, false>;
  private readonly push = createDirectionsPushSender();
  private readonly watches: BusWatches;
  private readonly departurePlans: LeavePlans;
  private readonly personal: PersonalTasks;
  private readonly rooms: RoomMonitor;
  private readonly homeBridge?: HomeBridge;
  private readonly home?: HomeControls;
  private readonly routines: HomeRoutines;
  private readonly activity: HomeActivity;
  private readonly assistantFeatures: AssistantFeatures;
  private readonly roomHistory: RoomHistory;
  readonly robotURL: string;

  constructor(
    private readonly cfg: Config, private readonly token: string,
    private readonly deviceId: string, connection: string, private readonly cache?: RelayCache,
    private readonly defer?: (work: Promise<void>) => void, jobs?: RelayJobs,
  ) {
    if (!cfg.deviceToken || !cfg.otaSecret || cfg.deviceToken === token || cfg.otaSecret === token ||
        cfg.otaSecret === cfg.deviceToken || !/^[A-Za-z0-9_-]{32,128}$/.test(token)) {
      throw new Error('Configure distinct companion, device and OTA secrets.');
    }
    const url = new URL(cfg.publicWsUrl);
    if (url.protocol !== 'wss:' || url.pathname !== '/api/ws' || url.username || url.password) {
      throw new Error('Configure a public wss://…/api/ws URL.');
    }
    url.protocol = 'https:';
    this.robotURL = new URL(prefix + '/robot', url).href;
    this.sql = neon(connection);
    const bridgeToken = process.env.SAOIRSE_HOME_BRIDGE_TOKEN?.trim();
    if (bridgeToken && ![token, cfg.deviceToken, cfg.otaSecret].includes(bridgeToken)) {
      this.homeBridge = HomeBridge.fromEnvironment(this.sql, process.env, cache);
    }
    this.home = this.homeBridge?.controls ?? HomeControls.fromEnvironment();
    this.routines = new HomeRoutines(this.sql, this.deviceId);
    this.activity = new HomeActivity(this.sql, this.deviceId);
    this.assistantFeatures = new AssistantFeatures(this.sql, this.deviceId);
    this.roomHistory = new RoomHistory(this.sql);
    const push = this.push;
    this.watches = new BusWatches(this.sql, jobs?.busWatch, async watch =>
      push ? this.notify(registration => push.sendBusWatch(registration, watch)) : false);
    this.departurePlans = new LeavePlans(this.sql, jobs?.leavePlan, async plan =>
      push ? this.notify(registration => push.sendLeavePlan(registration, { ...plan, stage: 'reminder' })) : false);
    this.personal = new PersonalTasks(this.sql, this.deviceId, jobs?.personalReminder, async reminder =>
      push ? this.notify(registration => push.sendPersonalReminder(registration, reminder)) : false);
    this.rooms = new RoomMonitor(this.sql, async rule =>
      push ? this.notify(registration => push.sendRoomMonitor(registration, rule)) : false, this.defer);
  }

  static fromEnvironment(cfg: Config, cache?: RelayCache, defer?: (work: Promise<void>) => void,
    jobs?: RelayJobs): CloudCompanion | undefined {
    const { COMPANION_DATABASE_URL, COMPANION_TOKEN, COMPANION_DEVICE_ID } = process.env;
    if (!COMPANION_DATABASE_URL) return;
    if (!COMPANION_TOKEN || !COMPANION_DEVICE_ID || !/^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(COMPANION_DEVICE_ID)) {
      throw new Error('Set COMPANION_TOKEN and COMPANION_DEVICE_ID (Wi-Fi MAC address).');
    }
    return new CloudCompanion(cfg, COMPANION_TOKEN, COMPANION_DEVICE_ID.toLowerCase(), COMPANION_DATABASE_URL, cache, defer, jobs);
  }

  owns(id: string): boolean { return id.toLowerCase() === this.deviceId; }

  private get cacheKey() { return 'saoirse-relay:' + this.deviceId; }

  private async presence(): Promise<RobotPresence | undefined> {
    if (!this.cache) return undefined;
    try {
      const value = await this.cache.get(this.cacheKey + ':controls');
      const cached = value as RobotPresence | null;
      if (!cached || typeof cached.lastSeen !== 'number') return undefined;
      return { ...cached, online: Date.now() - cached.lastSeen < 30_000 };
    } catch {
      return undefined;
    }
  }

  private async cachePresence(snapshot: RobotPresence) {
    try { await this.cache?.set(this.cacheKey + ':controls', snapshot, { ttl: 31 }); }
    catch { /* The durable snapshot is available if the cache is down. */ }
  }

  private async wake() {
    try { await this.cache?.set(this.cacheKey + ':wake', 1, { ttl: 17 }); }
    catch { /* A cache outage may fall back to polling the database. */ }
  }

  async voiceConfiguration() {
    const sql = this.sql;
    const [row] = await sql`SELECT data FROM companion_profiles WHERE id =
        (SELECT active_profile FROM companion_settings WHERE slot)`;
    const profile = row?.data as Profile | undefined;
    return profile ? { config: configuredProfile(this.cfg, profile), persona: profile.persona } :
      { config: this.cfg, persona: '' };
  }

  async archive(session: string, at: number, user: string, reply: string) {
    const sql = this.sql;
    await sql`INSERT INTO companion_turns(session, at, user_text, reply)
      SELECT ${session}, ${at}, ${user.slice(0, 8000)}, ${reply.slice(0, 16000)}
      FROM companion_settings WHERE slot AND recording`;
  }

  async publishDirections(route: DirectionsRoute) {
    if (!this.cache) return;
    const handoff = makeDirectionsHandoff(route);
    await this.cache.set(this.cacheKey + ':directions', handoff, { ttl: directionsLifetimeSeconds });
    if (this.push) {
      const delivery = this.notifyDirections(handoff).catch(() => console.warn('[companion] route notification delivery failed'));
      this.defer?.(delivery);
    }
  }

  private async setNotifications(input: Record<string, unknown>) {
    const { installationId, token, environment, enabled } = input;
    if (typeof installationId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(installationId) ||
        typeof enabled !== 'boolean') throw new RequestError(400, 'Invalid notification preferences.');
    const id = installationId.toLowerCase();
    const sql = this.sql;
    if (!enabled) {
      await sql`DELETE FROM companion_notification_devices WHERE installation_id = ${id}`;
      return;
    }
    if (typeof token !== 'string' || !/^(?:[a-f0-9]{2}){1,256}$/.test(token) ||
        (environment !== 'development' && environment !== 'production')) {
      throw new RequestError(400, 'Invalid notification registration.');
    }
    const apnsEnvironment = pushEnvironments[environment];
    if (!this.push?.supports(apnsEnvironment)) throw new RequestError(503, 'Push notifications are unavailable on this relay.');
    await sql.transaction([
      sql`DELETE FROM companion_notification_devices WHERE token = ${token} AND environment = ${apnsEnvironment} AND installation_id <> ${id}`,
      sql`INSERT INTO companion_notification_devices (installation_id, token, environment) VALUES (${id}, ${token}, ${apnsEnvironment})
          ON CONFLICT (installation_id) DO UPDATE SET token = EXCLUDED.token, environment = EXCLUDED.environment, updated_at = now()`,
    ]);
  }

  private async notifyDirections(handoff: DirectionsHandoff) {
    const push = this.push;
    if (push) await this.notify(registration => push.send(registration, handoff));
  }

  private async notify(sendPush: (registration: { environment: PushEnvironment; token: string }) => Promise<PushResult>): Promise<boolean> {
    const sql = this.sql;
    const rows = await sql`SELECT installation_id, token, environment, updated_at::text AS revision FROM companion_notification_devices`;
    const sent = await Promise.all(rows.map(async row => {
      const environment = row.environment as PushEnvironment;
      if (!this.push?.supports(environment)) return false;
      const status = await sendPush({ environment, token: row.token }).catch(() => 'unavailable');
      if (status === 'invalid') {
        try {
          await sql`DELETE FROM companion_notification_devices WHERE installation_id = ${row.installation_id}
              AND token = ${row.token} AND environment = ${environment} AND updated_at = ${row.revision}::timestamptz`;
        } catch {
          console.warn('[companion] could not remove an inactive notification registration');
        }
      }
      return status === 'sent';
    }));
    return sent.some(Boolean);
  }

  private async hasPushRegistration(): Promise<boolean> {
    if (!this.push) return false;
    const devices = await this.sql`SELECT DISTINCT environment FROM companion_notification_devices`;
    return devices.some(row => this.push?.supports(row.environment as PushEnvironment));
  }

  async startBusWatch(request: BusWatchRequest, signal: AbortSignal): Promise<string> {
    if (!await this.hasPushRegistration()) {
      return 'Turn on Saoirse alerts in the companion app, then ask me to start the bus watch again.';
    }
    const status = await this.watches.start(request, signal);
    if (status === 'busy') return 'There’s already a bus watch running. You can cancel it in the companion app.';
    if (status === 'unavailable') return 'I couldn’t start the bus watch. Please try again in a moment.';
    const bus = request.line ? `the next ${request.line} bus` : 'the next bus';
    const lead = `${request.leadMinutes} ${request.leadMinutes === 1 ? 'minute' : 'minutes'}`;
    return `I’ll watch Elms Road, stop ${request.stopLetter}, for up to 30 minutes. I’ll alert your iPhone when ${bus} is within ${lead}.`;
  }

  async checkBusWatch(tick: BusWatchTick): Promise<void> {
    await this.watches.check(tick);
  }

  async planDeparture(origin: string, signal: AbortSignal): Promise<string> {
    const settings = this.cfg.iCloudCalendar;
    if (!settings) return 'I need a connected calendar to plan when you should leave.';
    const [canNotify, current] = await Promise.all([this.hasPushRegistration(), this.departurePlans.latest()]);
    if (!canNotify) return 'Turn on Saoirse alerts in the companion app, then ask me again.';
    if (current?.status === 'scheduled') return 'You already have a departure reminder. Open Leave on Time in the companion app to see or cancel it.';
    signal.throwIfAborted();

    const calendar = new ICloudCalendar(new ICloudDav(settings, fetch), this.cfg.deviceTz, settings.name);
    let appointment;
    try { appointment = await calendar.nextAppointment(Date.now(), signal); }
    catch {
      signal.throwIfAborted();
      return 'I couldn’t check your iCloud calendar just now. Please try again in a moment.';
    }
    if (!appointment) return 'I couldn’t find an upcoming timed appointment in the next two days.';
    if (!appointment.location || /^\s*(?:online|virtual|zoom|teams|video (?:call|meeting)|tbd)\b/i.test(appointment.location) ||
        /\b(?:https?:\/\/|www\.)/i.test(appointment.location)) {
      return 'Your next appointment needs a place or street address in the calendar before I can plan a trip.';
    }

    let result;
    try { result = await this.departurePlans.start(origin, appointment, signal); }
    catch (error) {
      signal.throwIfAborted();
      return error instanceof DirectionsError ? error.message : 'I couldn’t save the departure plan just now.';
    }
    if (result.result === 'busy') return 'There’s already a departure reminder in Leave on Time in the companion app.';
    if (result.result === 'late') return 'TfL’s first usable journey leaves after the appointment starts. I couldn’t schedule a departure reminder.';
    if (result.result !== 'scheduled') return 'I couldn’t schedule the departure reminder. Check Leave on Time in the companion app.';

    const plan = result.plan;
    const push = this.push;
    if (push && plan.leaveAt > Date.now() + 15_000) {
      const delivery = this.notify(registration => push.sendLeavePlan(registration, {
        id: plan.id, expiresAt: plan.leaveAt, stage: 'ready',
      })).then(() => undefined).catch(() => console.warn('[companion] departure plan notification delivery failed'));
      this.defer?.(delivery);
    }
    const at = new Intl.DateTimeFormat('en-GB', {
      timeZone: this.cfg.deviceTz, weekday: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
    });
    const leaving = plan.leaveAt <= Date.now() + 30_000 ? 'Leave now' : `Leave by ${at.format(plan.leaveAt)}`;
    const late = plan.arrivalAt > plan.appointmentAt ? ' TfL currently estimates you’ll arrive after your appointment starts.' : '';
    return `${leaving}. Your route is in the iPhone companion, and I’ve set a departure reminder.${late}`;
  }

  async checkLeavePlan(tick: LeavePlanTick): Promise<void> {
    await this.departurePlans.check(tick);
  }

  async checkPersonalReminder(tick: PersonalReminderTick): Promise<void> {
    await this.personal.check(tick);
  }

  private async requireAlerts(message: string) {
    if (!await this.hasPushRegistration()) throw new RequestError(409, message);
  }

  async personalAction(request: PersonalRequest, signal: AbortSignal): Promise<string> {
    if (request.action === 'clarify') return request.message;
    if (request.action === 'completeFollowUp') {
      signal.throwIfAborted();
      const completed = await this.personal.completeFollowUpByName(request.text);
      return `I marked ${completed.text} done.`;
    }
    if (request.action === 'listFollowUps') {
      const followUps = (await this.personal.listFollowUps()).filter(item => item.status !== 'completed');
      if (!followUps.length) return 'You have no open follow-ups.';
      const overdue = followUps.filter(item => item.status === 'overdue').length;
      return `You have ${followUps.length} open follow-up${followUps.length === 1 ? '' : 's'}.` +
        (overdue ? ` ${overdue} ${overdue === 1 ? 'is' : 'are'} overdue.` : '') +
        ` The first is ${followUps[0].text}. See Follow-ups in the companion for details.`;
    }
    if (request.action === 'list') {
      const items = request.kind === 'note' ? await this.personal.latestNotes() : await this.personal.pendingReminders(2);
      if (!items.length) return request.kind === 'note' ? 'You have no saved notes.' : 'You have no pending reminders.';
      const first = items[0];
      const due = 'dueAt' in first && first.status === 'scheduled'
        ? ' It’s due ' + formatPersonalDueAt(first.dueAt, this.cfg.deviceTz) + '.' : '';
      const more = items.length > 1 ? ' The rest are in the companion app.' : '';
      return `Your first ${request.kind} is “${first.text}”.${due}${more}`;
    }
    if (request.kind !== 'note') await this.requireAlerts('Turn on Saoirse alerts in the companion app to set a reminder.');
    await this.personal.create(request, signal);
    return request.kind === 'note' ? 'I saved your note in the companion app.' :
      `I’ll remind you ${formatPersonalDueAt(request.dueAt, this.cfg.deviceTz)}.`;
  }

  async setRoomRule(request: RoomRuleInput, signal: AbortSignal): Promise<string> {
    await this.requireAlerts('Turn on Saoirse alerts in the companion app to monitor this room.');
    signal.throwIfAborted();
    const rule = await this.rooms.set(request);
    const duration = rule.durationMinutes === 1 ? 'a minute' : `${rule.durationMinutes} minutes`;
    return `I’ll alert your iPhone if the room stays ${rule.direction} ${rule.thresholdC} degrees Celsius for ${duration}.`;
  }

  async homeControl(request: HomeRequest, signal: AbortSignal): Promise<string> {
    if (!this.home) return 'Smart Home isn’t connected yet.';
    let outcomes: HomeActivityOutcome[] = [];
    try {
      return await this.home.speak(request, signal, outcome => console.info(`[smart home] ${outcome}`), result => { outcomes = result; });
    } finally {
      await this.recordActivity({ source: 'voice', action: 'device control', outcomes });
    }
  }

  private async recordActivity(entry: HomeActivityInput): Promise<void> {
    await this.activity.record(entry).catch(() => console.warn('[companion] could not save activity outcome'));
  }

  private async runSavedRoutine(routine: HomeRoutine, signal: AbortSignal) {
    const now = Date.now();
    const zone = this.cfg.deviceTz;
    const home = this.home;
    if (routine.steps.some(step => step.kind === 'reminder')) {
      await this.requireAlerts('Turn on Saoirse alerts before running a routine with a reminder.');
    }
    const result = await runRoutine(routine, {
      prepareDevice: step => {
        if (!home) throw new RequestError(503, 'Smart Home isn’t connected yet.');
        return home.prepareDeviceAction(step);
      },
      runDevice: (device, stepSignal) => home!.runDeviceAction(device, stepSignal),
      checkReminder: step => { routineReminderRequest(step, now, zone); },
      remind: (step, stepSignal) => this.personal.create(routineReminderRequest(step, now, zone), stepSignal),
    }, signal);
    await this.recordActivity({ source: 'routine', action: 'routine run', outcomes: result.outcomes });
    return result;
  }

  private async generateBrief(origin: string | undefined, signal: AbortSignal) {
    const settings = this.cfg.iCloudCalendar;
    const calendar = settings ? new ICloudCalendar(new ICloudDav(settings, fetch), this.cfg.deviceTz, settings.name) : undefined;
    const brief = await makeMorningBrief({
      appointment: calendar?.nextAppointment.bind(calendar),
      personal: async () => ({ reminders: await this.personal.pendingReminders(8) }),
      savedOrigin: () => this.assistantFeatures.briefOrigin(),
    }, Date.now(), signal, origin);
    signal.throwIfAborted();
    await this.assistantFeatures.saveBrief(brief, origin);
    return brief;
  }

  async assistantFeature(request: AssistantFeatureRequest, signal: AbortSignal): Promise<AssistantFeatureResult> {
    switch (request.kind) {
      case 'room history': return { reply: await this.roomHistory.speak(this.cfg.deviceTz, request) };
      case 'activity': {
        const [last] = await this.activity.list(1);
        if (!last) return { reply: 'There are no recorded device or routine actions yet.' };
        const results = last.outcomes.map(step => `${step.target}, ${step.action}, ${step.status}`).slice(0, 5);
        return { reply: `My last action was ${last.action === 'routine run' ? 'a routine' : 'a device command'}. ${results.join('. ')}.` +
          (last.outcomes.length > results.length ? ' Open Activity for every step.' : '') };
      }
      case 'routine': {
        const routine = await this.routines.find(request.name);
        signal.throwIfAborted();
        return routine ? await this.runSavedRoutine(routine, signal) : { reply: 'I couldn’t find that saved routine. Check its name in the companion app.' };
      }
      case 'brief': {
        const brief = await this.generateBrief(readBriefOrigin(request), signal);
        const spoken = speakMorningBrief(brief, this.cfg.deviceTz);
        if (!request.send) return { reply: spoken };
        const push = this.push;
        const sent = push && await this.notify(registration => push.sendMorningBrief(registration, { id: brief.id, expiresAt: Date.now() + 60 * 60_000 }));
        return { reply: sent ? 'I sent your morning brief to your iPhone.' : 'I saved the brief in the companion app. The phone alert couldn’t be confirmed.' };
      }
      case 'shortcut': {
        const shortcut = await this.assistantFeatures.shortcut(request.name);
        if (!shortcut) return { reply: 'I couldn’t find that shortcut. Check its name in the companion app.' };
        signal.throwIfAborted();
        let card: LiveCard | undefined;
        let summary: string | undefined;
        let directions: DirectionsRoute | undefined;
        const display = (value: LiveCard, spoken?: string, route?: DirectionsRoute) => { card = value; summary = spoken; directions = route; };
        const result = shortcut.kind === 'bus'
          ? await transportTool(fetch).run({ mode: 'bus', stop: ELMS_ROAD, letter: shortcut.stop }, signal, display)
          : await directionsTool(fetch).run({ origin: shortcut.origin, destination: shortcut.destination, mode: shortcut.mode }, signal, display);
        signal.throwIfAborted();
        if (directions) await this.publishDirections(directions).catch(() => console.warn('[companion] shortcut route handoff failed'));
        return { reply: summary ?? result.replace(/^Error: /, ''), card,
          busStop: card && shortcut.kind === 'bus' ? shortcut.stop : undefined };
      }
    }
  }

  private async latestDirections(): Promise<DirectionsHandoff | null> {
    try { return activeDirections(await this.cache?.get(this.cacheKey + ':directions')); }
    catch { return null; }
  }

  async handle(req: IncomingMessage, res: ServerResponse, path: string) {
    const route = path.startsWith(prefix + '/') ? path.slice(prefix.length) : path;
    try {
      const target = new URL(req.url ?? '/', 'http://localhost');
      if (route === '/home-bridge/poll' || route === '/home-bridge/result') {
        const bridge = this.homeBridge;
        if (!bridge) return send(res, 404, { error: 'Companion endpoint not found.' });
        if (!bridge.authorized(req.headers.authorization ?? '')) return send(res, 401, { error: 'Check the bridge credential.' });
        if (req.method === 'GET' && route === '/home-bridge/poll') {
          const disconnect = new AbortController();
          const cancel = () => disconnect.abort();
          res.once('close', cancel);
          try {
            const job = await bridge.claim(disconnect.signal);
            return job ? send(res, 200, job) : send(res, 204);
          } finally { res.off('close', cancel); }
        }
        if (req.method === 'POST' && route === '/home-bridge/result') {
          await bridge.finish(await json(req));
          return send(res, 204);
        }
        return send(res, 405, { error: 'Unsupported method.' });
      }
      const robot = route === '/robot/poll' || route === '/robot/result';
      if (!bearerMatches(req.headers.authorization ?? '', robot ? this.cfg.deviceToken : this.token) ||
          (robot && !this.owns(String(req.headers['device-id'] ?? '')))) {
        return send(res, 401, { error: 'Check the pairing credentials.' });
      }
      const sql = this.sql;
      switch (req.method + ' ' + route) {
        case 'GET /status': {
          const [presence, directions] = await Promise.all([this.presence(), this.latestDirections()]);
          const directionsId = directions?.id;
          if (presence) return send(res, 200, { ...presence, directionsId });
          const [row] = await sql`SELECT last_seen::float8 AS "lastSeen", control_readings,
            COALESCE(last_seen > (EXTRACT(EPOCH FROM clock_timestamp()) * 1000 - 25000), false) AS online
            FROM companion_settings WHERE slot`;
          return send(res, 200, { online: row?.online ?? false, lastSeen: row?.lastSeen ?? null,
            ...row?.control_readings, directionsId });
        }
        case 'GET /directions':
          return send(res, 200, { route: await this.latestDirections() });
        case 'GET /bus-watch': {
          const id = target.searchParams.get('id');
          if (id !== null && !validWatchId(id)) throw new RequestError(400, 'Choose the bus watch to view.');
          return send(res, 200, { watch: await this.watches.latest(id ?? undefined) });
        }
        case 'DELETE /bus-watch': {
          const id = target.searchParams.get('id');
          if (!validWatchId(id)) throw new RequestError(400, 'Choose the bus watch to cancel.');
          if (!await this.watches.cancel(id)) throw new RequestError(409, 'This bus watch is no longer active.');
          return send(res, 204);
        }
        case 'GET /leave-plan': {
          const id = target.searchParams.get('id');
          if (id !== null && !validWatchId(id)) throw new RequestError(400, 'Choose the departure plan to view.');
          return send(res, 200, { plan: await this.departurePlans.latest(id ?? undefined) });
        }
        case 'DELETE /leave-plan': {
          const id = target.searchParams.get('id');
          if (!validWatchId(id)) throw new RequestError(400, 'Choose the departure reminder to cancel.');
          if (!await this.departurePlans.cancel(id)) throw new RequestError(409, 'This departure reminder is no longer scheduled.');
          return send(res, 204);
        }
        case 'GET /personal-items':
          return send(res, 200, await this.personal.list());
        case 'POST /personal-items': {
          const input = await json(req);
          if (input.kind === 'follow-up') throw new RequestError(400, 'Open Follow-ups to save a follow-up.');
          if (input.kind === 'reminder') await this.requireAlerts('Turn on Saoirse alerts in the companion app to set a reminder.');
          return send(res, 201, await this.personal.create(input));
        }
        case 'PATCH /personal-items':
          return send(res, 200, await this.personal.update(target.searchParams.get('id'), await json(req)));
        case 'DELETE /personal-items':
          await this.personal.remove(target.searchParams.get('id'));
          return send(res, 204);
        case 'GET /follow-ups':
          return send(res, 200, { followUps: await this.personal.listFollowUps() });
        case 'POST /follow-ups': {
          const { text, dueAt } = await json(req);
          await this.requireAlerts('Turn on Saoirse alerts in the companion app to save a follow-up.');
          return send(res, 201, await this.personal.create({ kind: 'follow-up', text, dueAt }));
        }
        case 'PATCH /follow-ups': {
          if ((await json(req)).status !== 'completed') throw new RequestError(400, 'Choose a follow-up to complete.');
          return send(res, 200, await this.personal.completeFollowUp(target.searchParams.get('id')));
        }
        case 'GET /room-history':
          return send(res, 200, await this.roomHistory.list(target.searchParams.get('days') ?? undefined));
        case 'GET /shortcuts':
          return send(res, 200, { shortcuts: await this.assistantFeatures.listShortcuts() });
        case 'POST /shortcuts':
          return send(res, 200, await this.assistantFeatures.saveShortcut(await json(req)));
        case 'DELETE /shortcuts':
          await this.assistantFeatures.removeShortcut(target.searchParams.get('id'));
          return send(res, 204);
        case 'GET /morning-brief':
          return send(res, 200, { brief: await this.assistantFeatures.brief() });
        case 'POST /morning-brief':
          return send(res, 200, { brief: await this.generateBrief(readBriefOrigin(await json(req)), AbortSignal.timeout(25_000)) });
        case 'GET /routines':
          return send(res, 200, { routines: await this.routines.list() });
        case 'POST /routines':
          return send(res, 201, await this.routines.create(await json(req)));
        case 'PATCH /routines':
          return send(res, 200, await this.routines.update(target.searchParams.get('id'), await json(req)));
        case 'DELETE /routines':
          await this.routines.remove(target.searchParams.get('id'));
          return send(res, 204);
        case 'POST /routines/run': {
          const routine = await this.routines.get((await json(req)).id);
          if (!routine) throw new RequestError(404, 'That saved routine is no longer available.');
          const disconnect = new AbortController();
          const cancel = () => disconnect.abort();
          res.once('close', cancel);
          if (res.destroyed) cancel();
          try {
            const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(42_000)]);
            return send(res, 200, await this.runSavedRoutine(routine, signal));
          } finally { res.off('close', cancel); }
        }
        case 'GET /activity':
          return send(res, 200, { activity: await this.activity.list() });
        case 'GET /room-monitor':
          return send(res, 200, await this.rooms.latest());
        case 'PUT /room-monitor':
          await this.requireAlerts('Turn on Saoirse alerts in the companion app to monitor this room.');
          return send(res, 200, await this.rooms.set(await json(req)));
        case 'DELETE /room-monitor': {
          const id = target.searchParams.get('id');
          if (!validWatchId(id)) throw new RequestError(400, 'Choose the room monitor to cancel.');
          if (!await this.rooms.cancel(id)) throw new RequestError(409, 'This room monitor is no longer active.');
          return send(res, 204);
        }
        case 'GET /smart-home':
        case 'POST /smart-home': {
          const write = req.method === 'POST';
          if (!this.home) {
            if (write) throw new RequestError(503, 'Smart Home isn’t connected yet.');
            return send(res, 200, { configured: false, devices: [] });
          }
          const disconnect = new AbortController();
          const cancel = () => disconnect.abort();
          res.once('close', cancel);
          if (res.destroyed) cancel();
          const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(write ? 42_000 : 34_000)]);
          try {
            if (!write) return send(res, 200, { configured: true, devices: await this.home.list(signal) });
            const input = await json(req);
            const result = await this.home.apply(input, signal);
            if (input.action === 'on' || input.action === 'off' || input.action === 'brightness') {
              await this.recordActivity({ source: 'app', action: 'device control', outcomes: [
                { target: result.name, kind: 'device', action: input.action, status: 'confirmed' },
              ] });
            }
            return send(res, 200, result);
          } finally { res.off('close', cancel); }
        }
        case 'GET /notifications':
          return send(res, 200, { environments: Object.entries(pushEnvironments)
            .filter(([, environment]) => this.push?.supports(environment)).map(([environment]) => environment) });
        case 'POST /notifications':
          await this.setNotifications(await json(req));
          return send(res, 204);
        case 'GET /robot/poll': {
          const sample = readRoomSample(req.headers);
          if (sample) {
            try {
              res.setHeader('X-Saoirse-Climate-Ack', await this.rooms.accept(sample));
            } catch {
              console.warn('[companion] room sample was not acknowledged');
            }
          }
          return await this.poll(controlReadings(req), res);
        }
        case 'POST /robot/result':
          return await this.result(req, res);
        case 'POST /command':
          return await this.command(validateCommand(await json(req)), res);
        case 'GET /profiles': {
          const [row] = await sql`SELECT active_profile AS active,
            COALESCE((SELECT json_agg(
              json_build_object('id', id, 'savedAt', saved_at, 'profile', data) ORDER BY saved_at DESC
            ) FROM companion_profiles), '[]'::json) AS profiles FROM companion_settings WHERE slot`;
          return send(res, 200, { ...row, defaults: defaultProfile(this.cfg),
            backends: this.cfg.fallbackLlm ? ['primary', 'fallback'] : ['primary'] });
        }
        case 'POST /profiles': {
          const profile = validateProfile(await json(req), this.cfg);
          const id = randomUUID();
          const inserted = await sql`INSERT INTO companion_profiles(id, saved_at, data)
            SELECT ${id}, ${Date.now()}, ${JSON.stringify(profile)}::jsonb
            WHERE (SELECT COUNT(*) FROM companion_profiles) < 100 RETURNING id`;
          if (!inserted.length) throw new RequestError(409, 'The profile archive is full.');
          return send(res, 201, { id });
        }
        case 'PUT /active-profile': {
          const { id } = await json(req);
          if (id !== null && typeof id !== 'string') throw new RequestError(400, 'Choose a profile to apply.');
          if (typeof id === 'string') {
            const [row] = await sql`SELECT data FROM companion_profiles WHERE id = ${id}`;
            if (!row) throw new RequestError(404, 'That profile is no longer available.');
            validateProfile(row.data, this.cfg);
          }
          await sql`UPDATE companion_settings SET active_profile = ${id} WHERE slot`;
          return send(res, 204);
        }
        case 'DELETE /profiles': {
          const id = target.searchParams.get('id');
          if (!id) throw new RequestError(400, 'Choose a profile to remove.');
          const [row] = await sql`SELECT active_profile FROM companion_settings WHERE slot`;
          if (row?.active_profile === id) throw new RequestError(409, 'Switch profiles before removing the active one.');
          await sql`DELETE FROM companion_profiles WHERE id = ${id}`;
          return send(res, 204);
        }
        case 'GET /history': {
          const raw = target.searchParams.get('before');
          const before = raw === null ? Number.MAX_SAFE_INTEGER : integer(Number(raw), 1, Number.MAX_SAFE_INTEGER);
          const [settings, turns] = await sql.transaction([
            sql`SELECT recording FROM companion_settings WHERE slot`,
            sql`SELECT id::float8 AS id, session, at::float8 AS at, user_text AS "user", reply
                FROM companion_turns WHERE id < ${before} ORDER BY id DESC LIMIT 51`,
          ]);
          const more = turns.length > 50;
          if (more) turns.pop();
          return send(res, 200, { recording: settings[0]?.recording ?? false, turns, next: more ? turns.at(-1)!.id : null });
        }
        case 'PUT /history': {
          const { recording } = await json(req);
          if (typeof recording !== 'boolean') throw new RequestError(400, 'Choose whether to archive conversations.');
          await sql`UPDATE companion_settings SET recording = ${recording} WHERE slot`;
          return send(res, 204);
        }
        case 'DELETE /history':
          await sql`DELETE FROM companion_turns`;
          return send(res, 204);
        default:
          return send(res, 404, { error: 'Companion endpoint not found.' });
      }
    } catch (error) {
      if (error instanceof RequestError) return send(res, error.status, { error: error.message });
      console.error('[companion] cloud operation failed', error instanceof Error ? error.name : 'unknown');
      return send(res, 500, { error: 'The relay could not complete the request.' });
    }
  }

  private async poll(readings: ControlReadings, res: ServerResponse) {
    res.setHeader('Retry-After', '6');
    const now = Date.now();
    const snapshot = { ...readings, lastSeen: now, online: true };
    if (this.cache) {
      try {
        const [seen, wake] = await Promise.all([
          this.presence(), this.cache.get(this.cacheKey + ':wake'),
        ]);
        if (seen?.lastSeen && readings.volume === seen.volume && readings.brightness === seen.brightness && wake !== 1) {
          if (now - seen.lastSeen >= 17_000) await this.cache.set(this.cacheKey + ':controls', snapshot, { ttl: 31 });
          return send(res, 204);
        }
      } catch {
        // The presence hint is an optimisation. Keep serving commands from Postgres.
      }
    }
    const sql = this.sql;
    const [row] = await sql`WITH heartbeat AS (
        UPDATE companion_settings SET last_seen = ${now}, control_readings = ${JSON.stringify(readings)}::jsonb
        WHERE slot AND (last_seen IS NULL OR last_seen <= ${now})
          AND (last_seen IS NULL OR last_seen < ${now - 17_000} OR control_readings IS DISTINCT FROM ${JSON.stringify(readings)}::jsonb)
      ), expired AS (
        DELETE FROM companion_command WHERE slot AND expires_at <= now()
      )
      UPDATE companion_command SET state = 'sent'
      WHERE slot AND state = 'queued' AND expires_at > now()
      RETURNING id, payload`;
    await this.cachePresence(snapshot);
    return row ? send(res, 200, { id: row.id, ...row.payload }) : send(res, 204);
  }

  private async command(command: Command, res: ServerResponse) {
    const sql = this.sql;
    const id = randomUUID();
    const camera = command.action === 'photo' || command.action === 'streamStart' || command.action === 'frame';
    const recipient = camera ? keyPair() : undefined;
    const pub = recipient ? publicKey(recipient.publicKey) : null;
    const presence = await this.presence();
    const [row] = await sql`WITH available AS (
        SELECT COALESCE(${presence?.online ?? null}::boolean, last_seen > ${Date.now() - 25000}) AS online
        FROM companion_settings WHERE slot
      ), inserted AS (
        INSERT INTO companion_command(slot, id, payload, state, recipient, expires_at)
        SELECT true, ${id}, ${JSON.stringify(command)}::jsonb, 'queued', ${pub}, now() + interval '13 seconds'
        FROM available WHERE online
        ON CONFLICT (slot) DO UPDATE
        SET id = excluded.id, payload = excluded.payload, state = 'queued',
            recipient = excluded.recipient, result = null, expires_at = excluded.expires_at
        WHERE companion_command.expires_at <= now()
        RETURNING id
      ) SELECT (SELECT online FROM available) AS online, (SELECT id FROM inserted) AS accepted`;
    if (!row?.online) throw new RequestError(503, 'Saoirse is offline. Check her power and Wi-Fi.');
    if (!row.accepted) throw new RequestError(409, 'Saoirse is finishing another command. Try again.');
    const until = Date.now() + 12500;
    let nextWake = 0;
    try {
      while (!res.destroyed && Date.now() < until) {
        if (this.cache && Date.now() >= nextWake) {
          nextWake = Date.now() + 5000;
          await this.wake();
        }
        const [answer] = await sql`DELETE FROM companion_command WHERE slot AND id = ${id}
          AND state IN ('ok', 'error') RETURNING state, result`;
        if (answer?.state === 'error') {
          throw new RequestError(422, camera ? 'The camera is busy or unavailable. Try again when Saoirse is idle.' :
            'Saoirse could not apply the control. Check her position and try again.');
        }
        if (answer && !res.destroyed) {
          if (!recipient) {
            const ack = answer.result ? JSON.parse(answer.result) : undefined;
            return send(res, ack ? 200 : 204, ack);
          }
          const frame = openFrame(answer.result, recipient.privateKey);
          res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
          res.end(frame);
          return;
        }
        await delay(150);
      }
      throw new RequestError(504, 'Saoirse did not confirm the command.');
    } finally {
      if (res.destroyed) await sql`DELETE FROM companion_command WHERE slot AND id = ${id} AND state = 'queued'`;
    }
  }

  private async result(req: IncomingMessage, res: ServerResponse) {
    const sql = this.sql;
    const id = req.headers['x-command-id'];
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new RequestError(404, 'Command expired.');
    const body = await read(req, maxJpeg);
    const [job] = await sql`SELECT recipient, payload FROM companion_command
      WHERE slot AND id = ${id} AND state = 'sent' AND expires_at > now()`;
    if (!job) throw new RequestError(404, 'Command expired.');
    const ok = req.headers['x-command-result'] === 'ok' && (!job.recipient || (
      req.headers['content-type'] === 'image/jpeg' && body.length >= 4 &&
      body.readUInt16BE(0) === 0xffd8 && body.readUInt16BE(body.length - 2) === 0xffd9));
    const now = Date.now();
    const readings = controlReadings(req);
    const ack = controlAcknowledgement(job.payload as Command, readings, now);
    const result = ok && job.recipient ? seal(body, job.recipient) : ok && ack ? JSON.stringify(ack) : null;
    const saved = await sql`WITH accepted AS (
      UPDATE companion_command SET state = ${ok ? 'ok' : 'error'}, result = ${result}
      WHERE slot AND id = ${id} AND state = 'sent' AND expires_at > now() RETURNING id
    ), heartbeat AS (
      UPDATE companion_settings SET last_seen = ${now}, control_readings = ${JSON.stringify(readings)}::jsonb
      WHERE slot AND EXISTS (SELECT 1 FROM accepted) AND (last_seen IS NULL OR last_seen <= ${now})
        AND (last_seen IS NULL OR last_seen < ${now - 17_000} OR control_readings IS DISTINCT FROM ${JSON.stringify(readings)}::jsonb)
    ) SELECT id FROM accepted`;
    if (!saved.length) throw new RequestError(404, 'Command expired.');
    await this.cachePresence({ ...readings, lastSeen: now, online: true });
    return send(res, 204);
  }
}
