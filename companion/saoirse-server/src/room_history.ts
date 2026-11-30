import type { NeonQueryFunction } from '@neondatabase/serverless';
import { localHourMinute, spokenTime } from './clock.js';
import { RequestError } from './companion.js';
import type { RoomSample } from './room_monitor.js';

const HOUR = 3_600_000;
const HISTORY_REQUEST = /^(?:when (?:does|is) (?:this|my|the) room (?:get )?(?:the )?most humid|(?:what time|when) (?:is|does) (?:the )?humidity (?:peak|highest)|(?:show(?: me)?|check|read) (?:the |my )?humidity history)$/i;
const WAKE_PREFIX = /^(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+/i;

export type RoomBucket = RoomSample & { sampleCount: number };
export type RoomHistorySnapshot = { days: 1 | 7 | 30; buckets: RoomBucket[] };

export function asksForRoomHistory(text: string): boolean {
  const utterance = text.trim().replace(WAKE_PREFIX, '').replace(/^please[\s,]+/i, '').replace(/[.!?]+$/, '');
  return HISTORY_REQUEST.test(utterance);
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

  async speak(zone: string): Promise<string> {
    const { buckets } = await this.list(7);
    const humidity = buckets.filter((bucket): bucket is RoomBucket & { humidityPercent: number } =>
      typeof bucket.humidityPercent === 'number');
    if (humidity.length === 0) return 'I have no room humidity readings yet.';
    const hourly = new Map<number, { total: number; count: number }>();
    for (const bucket of humidity) {
      const { hour } = localHourMinute(new Date(bucket.at + HOUR / 2), zone);
      const previous = hourly.get(hour) ?? { total: 0, count: 0 };
      hourly.set(hour, { total: previous.total + bucket.humidityPercent, count: previous.count + 1 });
    }
    if (hourly.size < 2) return 'I need readings from more times of day to tell when this room is most humid.';
    const [peak] = [...hourly.entries()].sort((left, right) => right[1].total / right[1].count - left[1].total / left[1].count);
    const [hour, measurement] = peak;
    const average = Math.round(measurement.total / measurement.count);
    return `In the room readings I have, the highest hourly average was around ${spokenTime(hour, 0)}, at ${average} percent humidity.`;
  }
}
