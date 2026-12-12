import { describe, expect, it, vi } from 'vitest';
import { makeMorningBrief, parseAssistantFeature, readBriefOrigin, shortcutKey, speakMorningBrief } from '../src/assistant_features.js';
import type { DirectionsRoute } from '../src/directions.js';

const now = Date.UTC(2026, 10, 30, 8);
const signal = new AbortController().signal;
const appointment = { title: 'Planning meeting', location: 'Paddington Station', startAt: now + 3_600_000 };
const route: DirectionsRoute = {
  origin: 'Waterloo Station', destination: 'Paddington Station', mode: 'transit',
  durationMinutes: 25, steps: [], totalSteps: 0, geometry: [], source: 'TfL',
  disruptions: ['Some services are delayed.'],
};

describe('personal assistant features', () => {
  it('recognizes narrow voice intents and stable shortcut names', () => {
    expect(parseAssistantFeature('Hi, Stack Chan. My bus?')).toEqual({ kind: 'shortcut', name: 'My bus' });
    expect(parseAssistantFeature('Shortcut Weekend Train.')).toEqual({ kind: 'shortcut', name: 'Weekend Train' });
    expect(parseAssistantFeature('Send me my morning brief to my iPhone.')).toMatchObject({ kind: 'brief', send: true });
    expect(parseAssistantFeature('Morning brief from Waterloo Station')).toEqual({ kind: 'brief', send: false, origin: 'Waterloo Station' });
    expect(parseAssistantFeature('Run routine Wind down')).toEqual({ kind: 'routine', name: 'Wind down' });
    expect(parseAssistantFeature('What did you just do?')).toEqual({ kind: 'activity' });
    expect(parseAssistantFeature('What is a travel briefing?')).toBeUndefined();
    expect(shortcutKey('  WEEKEND  Train? ')).toBe('weekend train');
    expect(() => readBriefOrigin({ origin: 'here' })).toThrow(/specific/);
  });

  it('combines the next appointment, TfL journey and saved reminders', async () => {
    const lookup = vi.fn(async () => ({ route, departureAt: now + 30 * 60_000, arrivalAt: now + 55 * 60_000 }));
    const brief = await makeMorningBrief({
      appointment: async () => appointment,
      personal: async () => ({ notes: [], reminders: [
        { id: 'pending', text: 'Bring the adapter', createdAt: now, dueAt: appointment.startAt, status: 'scheduled' },
        { id: 'done', text: 'Send the note', createdAt: now, dueAt: now, status: 'completed' },
      ] }),
      leaveRoute: lookup,
    }, now, signal, 'Waterloo Station');
    expect(lookup).toHaveBeenCalledWith('Waterloo Station', appointment.location, appointment.startAt, expect.any(AbortSignal));
    expect(brief).toMatchObject({
      appointment, generatedAt: now, departure: { leaveAt: now + 30 * 60_000, route },
      reminders: [{ text: 'Bring the adapter', dueAt: appointment.startAt }],
      notices: ['Some services are delayed.'],
    });
    expect(speakMorningBrief(brief, 'Europe/London')).toContain('Bring the adapter');
  });

  it('keeps usable results when another source fails and skips travel for online meetings', async () => {
    const lookup = vi.fn<typeof import('../src/directions.js').getLeaveRoute>().mockRejectedValue(new Error('offline'));
    const personal = vi.fn().mockRejectedValue(new Error('offline'));
    const failed = await makeMorningBrief({ appointment: async () => appointment, personal, leaveRoute: lookup }, now, signal, 'Waterloo Station');
    expect(failed.appointment).toEqual(appointment);
    expect(failed.departure).toBeUndefined();
    expect(failed.notices).toHaveLength(2);
    lookup.mockClear();
    await makeMorningBrief({ appointment: async () => ({ ...appointment, location: 'https://example.com' }), personal,
      leaveRoute: lookup }, now, signal, 'Waterloo Station');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('starts independent brief reads together and gives an explicit origin precedence', async () => {
    let resolveStart!: (origin: string) => void;
    const savedOrigin = vi.fn(() => new Promise<string>(resolve => { resolveStart = resolve; }));
    const next = vi.fn(async () => appointment);
    const personal = vi.fn(async () => ({ reminders: [] }));
    const leaveRoute = vi.fn(async () => ({ route, departureAt: now, arrivalAt: now + 1000 }));
    const deps = { appointment: next, personal, savedOrigin, leaveRoute };
    const pending = makeMorningBrief(deps, now, signal);
    expect(next).toHaveBeenCalledOnce();
    expect(personal).toHaveBeenCalledOnce();
    expect(savedOrigin).toHaveBeenCalledOnce();
    resolveStart('Waterloo Station');
    await pending;
    expect(leaveRoute).toHaveBeenCalledWith('Waterloo Station', appointment.location, appointment.startAt, expect.any(AbortSignal));
    await makeMorningBrief(deps, now, signal, 'Brixton Station');
    expect(savedOrigin).toHaveBeenCalledOnce();
    expect(leaveRoute).toHaveBeenLastCalledWith('Brixton Station', appointment.location, appointment.startAt, expect.any(AbortSignal));
  });

  it('keeps the brief when the saved place is unavailable and skips all reads after cancellation', async () => {
    const deps = {
      appointment: vi.fn(async () => appointment),
      savedOrigin: vi.fn(async () => { throw new Error('offline'); }),
      personal: vi.fn(async () => ({ reminders: [] })),
      leaveRoute: vi.fn(),
    };
    const brief = await makeMorningBrief(deps, now, signal);
    expect(brief.appointment).toEqual(appointment);
    expect(brief.notices.join(' ')).toMatch(/saved starting place/);
    expect(deps.leaveRoute).not.toHaveBeenCalled();
    await expect(makeMorningBrief(deps, now, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
    expect(deps.personal).toHaveBeenCalledOnce();
    expect(deps.appointment).toHaveBeenCalledOnce();
    expect(deps.savedOrigin).toHaveBeenCalledOnce();
  });
});
