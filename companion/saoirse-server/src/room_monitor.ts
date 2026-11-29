import { randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { NeonQueryFunction } from '@neondatabase/serverless';
import { validWatchId } from './bus_watch.js';
import { RequestError } from './companion.js';

const HISTORY_MS = 2 * 60 * 60_000;
const MAX_SAMPLES = 120;
const MAX_GAP_MS = 135_000;
const ALERT_WINDOW_MS = 15 * 60_000;
const DELIVERY_TIMEOUT_MS = 30_000;
const CLIMATE_ID = /^[a-f0-9]{16}-[a-f0-9]{8}$/;

type ClimateValues = { temperatureC?: number; humidityPercent?: number; pressureHpa?: number };
export type RoomSample = ClimateValues & { at: number };
export type RoomSampleInput = ClimateValues & { id: string };
export type RoomRuleInput = { direction: 'below' | 'above'; thresholdC: number; durationMinutes: number };
export type RoomRule = RoomRuleInput & {
  id: string;
  status: 'watching' | 'notified' | 'cancelled' | 'failed';
  since?: number;
};
export type RoomSnapshot = { samples: RoomSample[]; rule: RoomRule | null };
type StoredRule = Omit<RoomRule, 'status' | 'since'> & {
  state: RoomRule['status'] | 'sending';
  since: number | null;
  lastAt: number | null;
  claimedAt: number | null;
};

const CLIMATE_HEADERS = [
  ['temperatureC', 'x-saoirse-temperature-c', -50, 125],
  ['humidityPercent', 'x-saoirse-humidity-percent', 0, 100],
  ['pressureHpa', 'x-saoirse-pressure-hpa', 300, 1200],
] as const;

export function readRoomSample(headers: IncomingHttpHeaders): RoomSampleInput | undefined {
  const id = headers['x-saoirse-climate-id'];
  if (typeof id !== 'string' || !CLIMATE_ID.test(id)) return;
  const readings: RoomSampleInput = { id };
  for (const [field, header, min, max] of CLIMATE_HEADERS) {
    const raw = headers[header];
    if (raw === undefined) continue;
    if (typeof raw !== 'string' || !/^[+-]?\d{1,4}(?:\.\d{1,3})?$/.test(raw)) return;
    const value = Number(raw);
    if (value < min || value > max) return;
    readings[field] = value;
  }
  if (CLIMATE_HEADERS.some(([field]) => readings[field] !== undefined)) return readings;
}

function readRuleInput(input: Record<string, unknown>): RoomRuleInput | undefined {
  const { direction, thresholdC, durationMinutes } = input;
  if (direction !== 'below' && direction !== 'above') return;
  if (typeof thresholdC !== 'number' || !Number.isFinite(thresholdC) || thresholdC < -30 || thresholdC > 60) return;
  if (typeof durationMinutes !== 'number' || !Number.isInteger(durationMinutes) || durationMinutes < 1 || durationMinutes > 120) return;
  return { direction, thresholdC, durationMinutes };
}

const UNITS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven',
  'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];

function smallNumber(value: string): number {
  if (/^\d{1,3}$/.test(value)) return Number(value);
  if (value === 'a' || value === 'an') return 1;
  const small = UNITS.indexOf(value);
  if (small >= 0) return small;
  const [tens, ones, extra] = value.split(/[ -]/);
  const ten = TENS.indexOf(tens);
  const one = ones ? UNITS.indexOf(ones) : 0;
  return ten >= 0 && one >= 0 && one <= 9 && extra === undefined ? (ten + 2) * 10 + one : NaN;
}

function wordNumber(value: string): number {
  if (/^[+-]?\d{1,3}(?:\.\d{1,3})?$/.test(value)) return Number(value);
  const negative = /^(?:minus\s+|-)/.exec(value);
  const [whole, decimal, extra] = value.slice(negative?.[0].length ?? 0).split(' point ');
  if (extra !== undefined) return NaN;
  const hundred = /^one hundred(?: (?:and )?(.+))?$/.exec(whole);
  const integer = hundred ? 100 + (hundred[1] ? smallNumber(hundred[1]) : 0) : smallNumber(whole);
  const digit = decimal === undefined ? 0 : smallNumber(decimal);
  return (negative ? -1 : 1) * (integer + (digit >= 0 && digit <= 9 ? digit / 10 : NaN));
}

function roomDuration(value: string): number {
  if (/^half (?:an|one) hour$/.test(value)) return 30;
  if (/^(?:a quarter of an hour|a quarter hour)$/.test(value)) return 15;
  if (/^(?:one and a half hours|an hour and a half)$/.test(value)) return 90;
  const time = /^(.+?)\s+(minutes?|hours?)$/.exec(value);
  if (!time) return NaN;
  return wordNumber(time[1]) * (time[2].startsWith('hour') ? 60 : 1);
}

const ROOM_REQUEST = /^(?:(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+)?(?:please[\s,]+)?(?:tell me|alert me|notify me|let me know)\s+(?:if|when)\s+(?:(?:this|the|my)\s+)?(?:room(?:['’]s)?(?:\s+temperature)?|indoor temperature|temperature)\s+(?:stays?|remains?|is)\s+(below|under|above|over)\s+(.+?)\s*(?:degrees?(?:\s+(?:celsius|centigrade|c))?|°\s*c?|celsius)\s+for\s+(.+)$/i;

export function parseRoomRequest(text: string): RoomRuleInput | undefined {
  const speech = text.trim().toLowerCase().replace(/[.!?]+$/, '').replace(/,?\s+please$/, '').replace(/\s+/g, ' ');
  const match = ROOM_REQUEST.exec(speech);
  if (!match) return;
  return readRuleInput({
    direction: match[1] === 'below' || match[1] === 'under' ? 'below' : 'above',
    thresholdC: wordNumber(match[2].trim()),
    durationMinutes: roomDuration(match[3].trim()),
  });
}

function visibleRule(row: StoredRule, now: number): RoomRule {
  const { id, direction, thresholdC, durationMinutes, state, since, lastAt, claimedAt } = row;
  const status = state === 'sending' ? ((claimedAt ?? 0) <= now - DELIVERY_TIMEOUT_MS ? 'failed' : 'watching') : state;
  const continuous = status === 'watching' && lastAt !== null && now - lastAt <= MAX_GAP_MS;
  const showSince = since !== null && (continuous || status === 'notified');
  return { id, direction, thresholdC, durationMinutes, status, ...(showSince ? { since } : {}) };
}

export class RoomMonitor {
  constructor(
    private readonly sql: NeonQueryFunction<false, false>,
    private readonly notify?: (notice: { id: string; expiresAt: number }) => Promise<boolean>,
    private readonly defer?: (work: Promise<void>) => void,
  ) {}

  private lock() {
    return this.sql`SELECT pg_advisory_xact_lock(hashtextextended('saoirse-room-monitor', 0))`;
  }

  async latest(): Promise<RoomSnapshot> {
    const now = Date.now();
    const sql = this.sql;
    const [recent, rules] = await sql.transaction([
      sql`SELECT at::float8 AS at, temperature_c AS "temperatureC", humidity_percent AS "humidityPercent", pressure_hpa AS "pressureHpa"
        FROM companion_room_samples WHERE at >= ${now - HISTORY_MS} ORDER BY at DESC, id DESC LIMIT ${MAX_SAMPLES}`,
      sql`SELECT id, direction, threshold_c AS "thresholdC", duration_minutes AS "durationMinutes", state,
          since::float8 AS since, last_at::float8 AS "lastAt", claimed_at::float8 AS "claimedAt"
        FROM companion_room_rule WHERE slot`,
    ]);
    const samples = recent.reverse().map(row => ({
      at: row.at as number,
      ...(typeof row.temperatureC === 'number' ? { temperatureC: row.temperatureC } : {}),
      ...(typeof row.humidityPercent === 'number' ? { humidityPercent: row.humidityPercent } : {}),
      ...(typeof row.pressureHpa === 'number' ? { pressureHpa: row.pressureHpa } : {}),
    }));
    const rule = rules[0] as StoredRule | undefined;
    return { samples, rule: rule ? visibleRule(rule, now) : null };
  }

  async set(input: Record<string, unknown>): Promise<RoomRule> {
    const valid = readRuleInput(input);
    if (!valid) throw new RequestError(400, 'Choose above or below, a temperature from minus 30 to 60 Celsius, and 1 to 120 minutes.');
    const sql = this.sql;
    const now = Date.now();
    const id = randomUUID();
    const { direction, thresholdC, durationMinutes } = valid;
    const [, rows] = await sql.transaction([
      this.lock(),
      sql`INSERT INTO companion_room_rule (slot, id, direction, threshold_c, duration_minutes, state, created_at)
        VALUES (true, ${id}, ${direction}, ${thresholdC}, ${durationMinutes}, 'watching', ${now})
        ON CONFLICT (slot) DO UPDATE SET id = EXCLUDED.id, direction = EXCLUDED.direction, threshold_c = EXCLUDED.threshold_c,
          duration_minutes = EXCLUDED.duration_minutes, state = 'watching', created_at = EXCLUDED.created_at,
          since = NULL, last_at = NULL, claimed_at = NULL
        WHERE companion_room_rule.state <> 'sending' OR companion_room_rule.claimed_at <= ${now - DELIVERY_TIMEOUT_MS}
        RETURNING id`,
    ]);
    if (!rows.length) throw new RequestError(409, 'The previous room alert is being sent. Try again in a moment.');
    return { ...valid, id, status: 'watching' };
  }

  async cancel(id: unknown): Promise<boolean> {
    if (!validWatchId(id)) throw new RequestError(400, 'Choose a valid room alert.');
    const [, rows] = await this.sql.transaction([
      this.lock(),
      this.sql`UPDATE companion_room_rule SET state = 'cancelled', since = NULL, last_at = NULL
        WHERE slot AND id = ${id} AND state = 'watching' RETURNING id`,
    ]);
    return rows.length > 0;
  }

  /** Acknowledging the same retained sample again never advances the rule. */
  async accept(sample: RoomSampleInput): Promise<string> {
    const sql = this.sql;
    const now = Date.now();
    const [, changed] = await sql.transaction([
      this.lock(),
      sql`WITH accepted AS (
        INSERT INTO companion_room_samples (id, at, temperature_c, humidity_percent, pressure_hpa)
        VALUES (${sample.id}, ${now}, ${sample.temperatureC ?? null}, ${sample.humidityPercent ?? null}, ${sample.pressureHpa ?? null})
        ON CONFLICT (id) DO NOTHING RETURNING at, temperature_c
      ), progress AS (
        SELECT r.id, s.at,
          CASE WHEN s.temperature_c IS NULL
              OR (r.direction = 'below' AND s.temperature_c >= r.threshold_c)
              OR (r.direction = 'above' AND s.temperature_c <= r.threshold_c) THEN NULL
            WHEN r.since IS NULL OR r.last_at IS NULL OR s.at - r.last_at > ${MAX_GAP_MS} THEN s.at
            ELSE r.since END AS since
        FROM companion_room_rule r CROSS JOIN accepted s
        WHERE r.slot AND r.state = 'watching' AND s.at >= r.created_at AND (r.last_at IS NULL OR s.at > r.last_at)
      )
      UPDATE companion_room_rule r SET since = p.since, last_at = p.at,
        state = CASE WHEN p.since IS NOT NULL AND p.at - p.since >= r.duration_minutes * 60000 THEN 'sending' ELSE 'watching' END,
        claimed_at = CASE WHEN p.since IS NOT NULL AND p.at - p.since >= r.duration_minutes * 60000 THEN p.at ELSE NULL END
      FROM progress p WHERE r.id = p.id AND r.state = 'watching' RETURNING r.id, r.state`,
      sql`DELETE FROM companion_room_samples WHERE at < ${now - HISTORY_MS} OR id IN (
        SELECT id FROM companion_room_samples ORDER BY at DESC, id DESC OFFSET ${MAX_SAMPLES}
      )`,
    ]);
    const claim = changed.find(row => row.state === 'sending');
    if (claim) {
      const delivery = this.deliver(claim.id as string, now + ALERT_WINDOW_MS)
        .catch(() => console.warn('[room monitor] couldn’t confirm alert delivery'));
      if (this.defer) {
        try { this.defer(delivery); }
        catch { await delivery; }
      } else {
        await delivery;
      }
    }
    return sample.id;
  }

  private async deliver(id: string, expiresAt: number): Promise<void> {
    const sent = await this.notify?.({ id, expiresAt }).catch(() => false);
    await this.sql`UPDATE companion_room_rule SET state = ${sent ? 'notified' : 'failed'}
      WHERE slot AND id = ${id} AND state = 'sending'`;
  }
}
