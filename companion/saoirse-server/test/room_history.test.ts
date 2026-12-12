import type { NeonQueryFunction } from '@neondatabase/serverless';
import { describe, expect, it, vi } from 'vitest';
import { parseAssistantFeature } from '../src/assistant_features.js';
import { RoomHistory, type RoomHistoryRequest } from '../src/room_history.js';

function setup() {
  const now = Date.parse('2026-07-03T19:30:00Z');
  const query = vi.fn<(strings: TemplateStringsArray, ...parameters: unknown[]) => Promise<Record<string, unknown>[]>>();
  const history = new RoomHistory(query as unknown as NeonQueryFunction<false, false>, () => now);
  return { now, query, history };
}

describe('hourly room history', () => {
  const peak: RoomHistoryRequest = { kind: 'room history', metric: 'humidity', extreme: 'highest', days: 7 };
  it('routes room comparisons, keeping alerts, current readings and outside weather separate', () => {
    expect(parseAssistantFeature('Hi, Stack Chan. When does this room get most humid?')).toEqual(peak);
    expect(parseAssistantFeature('Please show me my humidity history.')).toEqual(peak);
    expect(parseAssistantFeature('Saoirse, when is my room warmest over the last 30 days?'))
      .toEqual({ ...peak, metric: 'temperature', days: 30 });
    expect(parseAssistantFeature('When was the room coldest in the past 24 hours?'))
      .toEqual({ ...peak, metric: 'temperature', days: 1, extreme: 'lowest' });
    expect(parseAssistantFeature('When is this room driest?')).toEqual({ ...peak, extreme: 'lowest' });
    expect(parseAssistantFeature('When is indoor air pressure lowest?'))
      .toEqual({ ...peak, metric: 'pressure', extreme: 'lowest' });
    for (const text of [
      'Tell me when the room stays above 30 degrees Celsius for ten minutes.',
      'Show me my temperature history.', 'When is the temperature highest?', 'What is the room temperature?',
      'When does humidity peak tomorrow?', 'When is my room warmest over the past 60 days?',
    ]) expect(parseAssistantFeature(text)).toBeUndefined();
  });

  it('returns bounded hourly buckets without phantom measurements', async () => {
    const { now, query, history } = setup();
    const hour = 3_600_000;
    const end = now - hour / 2;
    query.mockResolvedValueOnce([{ at: end, humidityPercent: 65, temperatureC: null, pressureHpa: null, sampleCount: 30 }]);
    await expect(history.list('1')).resolves.toEqual({
      days: 1, buckets: [{ at: end, humidityPercent: 65, sampleCount: 30 }],
    });
    expect(query.mock.calls[0].slice(1)).toEqual([end - 23 * hour, end, 24]);
    await expect(history.list('31')).rejects.toMatchObject({ status: 400 });
    expect(query).toHaveBeenCalledOnce();
  });

  it('uses local hours from a single bounded, sample-weighted query', async () => {
    const { now, query, history } = setup();
    query.mockResolvedValueOnce([{ hour: 19, humidity: 73 }, { hour: 20, humidity: 65 }]);
    await expect(history.speak('Europe/London', peak)).resolves.toContain("seven o'clock in the evening, at 73 percent humidity");
    const end = now - 1_800_000;
    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0].slice(1)).toEqual(['Europe/London', end - 167 * 3_600_000, end]);
    expect(query.mock.calls[0][0].join('?')).toContain('sum(humidity_sum) / nullif(sum(humidity_count), 0)');
  });

  it('selects the right minimum and units without confusing missing values with zero', async () => {
    const { query, history } = setup();
    const rows = [{ hour: 0, temperature: -1.32, pressure: 1014 }, { hour: 4, temperature: null },
      { hour: 12, temperature: 0, pressure: 1009 }];
    query.mockResolvedValue(rows);
    await expect(history.speak('UTC', { ...peak, metric: 'temperature', extreme: 'lowest', days: 1 }))
      .resolves.toContain('past 24 hours, the lowest hourly average was around midnight, at -1.3 degrees Celsius');
    await expect(history.speak('UTC', { ...peak, metric: 'pressure', extreme: 'lowest', days: 30 }))
      .resolves.toContain('past 30 days, the lowest hourly average was around noon, at 1009 hectopascals');
    expect(query.mock.calls[1][3] as number - (query.mock.calls[1][2] as number)).toBe(719 * 3_600_000);
  });

  it('reports absent, sparse and flat measurements without inventing a peak hour', async () => {
    const { query, history } = setup();
    query.mockResolvedValueOnce([{ hour: 0, temperature: 19 }]);
    await expect(history.speak('Europe/London', peak)).resolves.toMatch(/no room humidity readings/);
    query.mockResolvedValueOnce([{ hour: 0, humidity: 40 }]);
    await expect(history.speak('Europe/London', peak)).resolves.toMatch(/need readings from more times of day/);
    query.mockResolvedValueOnce([{ hour: 0, humidity: 40 }, { hour: 1, humidity: 40 }]);
    await expect(history.speak('Europe/London', peak)).resolves.toContain('averaged 40 percent humidity');
  });
});
