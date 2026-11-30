import type { NeonQueryFunction } from '@neondatabase/serverless';
import { describe, expect, it, vi } from 'vitest';
import { asksForRoomHistory, RoomHistory } from '../src/room_history.js';

function setup() {
  const now = Date.parse('2026-07-03T19:30:00Z');
  const query = vi.fn<(strings: TemplateStringsArray, ...parameters: unknown[]) => Promise<Record<string, unknown>[]>>();
  const history = new RoomHistory(query as unknown as NeonQueryFunction<false, false>, () => now);
  return { now, query, history };
}

describe('hourly room history', () => {
  it('handles humidity history queries independently of alerts and unrelated requests', () => {
    expect(asksForRoomHistory('Hi, Stack Chan. When does this room get most humid?')).toBe(true);
    expect(asksForRoomHistory('Please show me my humidity history.')).toBe(true);
    expect(asksForRoomHistory('Tell me when the room stays above 30 degrees Celsius for ten minutes.')).toBe(false);
    expect(asksForRoomHistory('Show me my temperature history.')).toBe(false);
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

  it('speaks the measured peak hour in the configured time zone', async () => {
    const { query, history } = setup();
    query.mockResolvedValueOnce([
      { at: Date.parse('2026-07-02T18:00:00Z'), humidityPercent: 70, sampleCount: 55 },
      { at: Date.parse('2026-07-03T18:00:00Z'), humidityPercent: 76, sampleCount: 55 },
      { at: Date.parse('2026-07-03T19:00:00Z'), humidityPercent: 65, sampleCount: 30 },
    ]);
    await expect(history.speak('Europe/London')).resolves.toContain("seven o'clock in the evening, at 73 percent humidity");
  });

  it('states when humidity data is missing or too narrowly sampled', async () => {
    const { query, history } = setup();
    query.mockResolvedValueOnce([{ at: 0, sampleCount: 1, temperatureC: 19 }]);
    await expect(history.speak('Europe/London')).resolves.toMatch(/no room humidity readings/);
    query.mockResolvedValueOnce([{ at: 0, sampleCount: 1, humidityPercent: 40 }]);
    await expect(history.speak('Europe/London')).resolves.toMatch(/need readings from more times of day/);
  });
});
