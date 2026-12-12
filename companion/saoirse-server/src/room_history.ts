import type { NeonQueryFunction } from '@neondatabase/serverless';
import { spokenTime } from './clock.js';
import { RequestError } from './companion.js';
import type { RoomSample } from './room_monitor.js';

const HOUR = 3_600_000;
const WAKE_PREFIX = /^(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+/i;

export type RoomBucket = RoomSample & { sampleCount: number };
export type RoomHistorySnapshot = { days: 1 | 7 | 30; buckets: RoomBucket[] };
export type RoomHistoryRequest = {
  kind: 'room history';
  metric: 'temperature' | 'humidity' | 'pressure';
  extreme: 'highest' | 'lowest';
  days: RoomHistorySnapshot['days'];
};

export function parseRoomHistory(text: string): RoomHistoryRequest | undefined {
  const words = text.trim().toLowerCase().replace(WAKE_PREFIX, '').replace(/^please[\s,]+/, '')
    .replace(/[.!?]+$/, '').replace(/,?\s+please$/, '').replace(/\s+/g, ' ');
  const period = / (?:over|in|during) the (?:past|last) (24 hours|day|7 days|week|30 days)$/.exec(words);
  const days = period?.[1] === '30 days' ? 30 : period?.[1] === '24 hours' || period?.[1] === 'day' ? 1 : 7;
  const question = period ? words.slice(0, period.index) : words;
  const room = /^(?:when|what time)(?: of day)? (?:does|is|was) (?:this|my|the) room (?:get )?(?:the )?(most humid|least humid|driest|warmest|hottest|coolest|coldest)$/.exec(question);
  if (room) {
    const metric = /humid|driest/.test(room[1]) ? 'humidity' : 'temperature';
    const extreme = /least humid|driest|coolest|coldest/.test(room[1]) ? 'lowest' : 'highest';
    return { kind: 'room history', metric, extreme, days };
  }
  const reading = /^(?:what time|when) (?:is|was|does) (?:the |my |this )?(?:room |indoor )?(humidity|temperature|air pressure) (?:the )?(peak|highest|lowest)$/.exec(question);
  const history = /^(?:show(?: me)?|check|read) (?:the |my )?(?:room |indoor )?(humidity|temperature|air pressure) history$/.exec(question);
  const name = reading?.[1] ?? history?.[1];
  if (!name || (name !== 'humidity' && !/\b(room|indoor)\b/.test(question))) return;
  return { kind: 'room history', metric: name === 'air pressure' ? 'pressure' : name === 'temperature' ? 'temperature' : 'humidity',
    extreme: reading?.[2] === 'lowest' ? 'lowest' : 'highest', days };
}

export class RoomHistory {
  constructor(private readonly sql: NeonQueryFunction<false, false>, private readonly now = Date.now) {}

  async list(requested: unknown = 7): Promise<RoomHistorySnapshot> {
    const days = requested === null || requested === undefined ? 7 :
      typeof requested === 'string' && /^(1|7|30)$/.test(requested) ? Number(requested) : requested;
    if (days !== 1 && days !== 7 && days !== 30) throw new RequestError(400, 'Choose room history for 1, 7 or 30 days.');
    const end = Math.floor(this.now() / HOUR) * HOUR;
    const hours = days * 24;
    const rows = await this.sql`SELECT at::float8 AS at, sample_count AS "sampleCount",
        temperature_sum / nullif(temperature_count, 0) AS "temperatureC",
        humidity_sum / nullif(humidity_count, 0) AS "humidityPercent",
        pressure_sum / nullif(pressure_count, 0) AS "pressureHpa"
      FROM companion_room_hourly WHERE at BETWEEN ${end - (hours - 1) * HOUR} AND ${end} ORDER BY at LIMIT ${hours}`;
    const buckets = rows.map(row => ({
      at: row.at as number, sampleCount: row.sampleCount as number,
      ...(typeof row.temperatureC === 'number' ? { temperatureC: row.temperatureC } : {}),
      ...(typeof row.humidityPercent === 'number' ? { humidityPercent: row.humidityPercent } : {}),
      ...(typeof row.pressureHpa === 'number' ? { pressureHpa: row.pressureHpa } : {}),
    }));
    return { days, buckets };
  }

  async speak(zone: string, { metric, extreme, days }: RoomHistoryRequest): Promise<string> {
    const end = Math.floor(this.now() / HOUR) * HOUR;
    // Group by the local midpoint of each UTC bucket, including across clock changes.
    // Use each sensor's valid sample count so a partial hour doesn't outweigh a full one.
    const rows = await this.sql`SELECT
        extract(hour FROM to_timestamp(at / 1000.0 + 1800) AT TIME ZONE ${zone})::int AS hour,
        sum(temperature_sum) / nullif(sum(temperature_count), 0) AS temperature,
        sum(humidity_sum) / nullif(sum(humidity_count), 0) AS humidity,
        sum(pressure_sum) / nullif(sum(pressure_count), 0) AS pressure
      FROM companion_room_hourly WHERE at BETWEEN ${end - (days * 24 - 1) * HOUR} AND ${end}
      GROUP BY 1 ORDER BY 1`;
    const hourly = rows.flatMap(row => {
      const value = row[metric];
      return typeof value === 'number' && Number.isFinite(value) ? [{ hour: Number(row.hour), value }] : [];
    });
    const period = days === 1 ? '24 hours' : days + ' days';
    const label = metric === 'pressure' ? 'air pressure' : metric;
    if (!hourly.length) return `I have no room ${label} readings from the past ${period}.`;
    if (hourly.length === 1) return `I need readings from more times of day to compare room ${label}.`;
    const best = hourly.reduce((a, b) => (extreme === 'highest' ? b.value > a.value : b.value < a.value) ? b : a);
    const measured = metric === 'humidity' ? `${Math.round(best.value)} percent humidity`
      : metric === 'temperature' ? `${Number(best.value.toFixed(1))} degrees Celsius` : `${Math.round(best.value)} hectopascals`;
    if (hourly.every(item => item.value === best.value)) return `All recorded hours in the past ${period} averaged ${measured}.`;
    return `In the past ${period}, the ${extreme} hourly average was around ${spokenTime(best.hour, 0)}, at ${measured}.`;
  }
}
