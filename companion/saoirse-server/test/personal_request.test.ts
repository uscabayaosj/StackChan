import { describe, expect, it } from 'vitest';
import { formatPersonalDueAt, parsePersonalRequest } from '../src/personal_request.js';

const now = Date.parse('2026-11-29T12:00:00Z');
const zone = 'Europe/London';

describe('spoken personal items', () => {
  it('keeps the private note text and identifies list requests', () => {
    expect(parsePersonalRequest('Hi, Stack Chan. Make a note: bring batteries.', now, zone))
      .toEqual({ action: 'create', kind: 'note', text: 'bring batteries.' });
    expect(parsePersonalRequest('What are my saved reminders?', now, zone)).toEqual({ action: 'list', kind: 'reminder' });
    expect(parsePersonalRequest('What are my reminders?', now, zone)).toBeUndefined();
    expect(parsePersonalRequest('What are my notes?', now, zone)).toEqual({ action: 'list', kind: 'note' });
  });

  it.each([
    'Remind me tomorrow at 9 am to take the adapter.',
    'Remind me at nine in the morning tomorrow to take the adapter.',
    'Remind me to take the adapter at 9 a.m. tomorrow.',
    'Remind me on 30 November 2026 at 09:00 to take the adapter.',
  ])('resolves explicit time and date for %j', speech => {
    expect(parsePersonalRequest(speech, now, zone)).toMatchObject({
      action: 'create', kind: 'reminder', text: expect.stringMatching(/^take the adapter\.?$/),
      dueAt: Date.parse('2026-11-30T09:00:00Z'),
    });
  });

  it('preserves a second “to” in the reminder and uses the local day across midnight', () => {
    const nearMidnight = Date.parse('2026-07-04T23:10:00Z'); // July 5 in London.
    const dueAt = Date.parse('2026-07-06T08:30:00Z'); // 9:30 BST.
    expect(parsePersonalRequest('Remind me to talk to Ada tomorrow at nine thirty am.', nearMidnight, zone)).toEqual({
      action: 'create', kind: 'reminder', text: 'talk to Ada', dueAt,
    });
    expect(formatPersonalDueAt(dueAt, zone)).toMatch(/^Monday,? 6 July at half past nine in the morning$/);
  });

  it.each([
    'Remind me tomorrow at 9 to pack.',
    'Remind me at 9 am to pack.',
    'Remind me on 2026-11-31 at 9 am to pack.',
    'Remind me today at 9 am to pack.',
    'Remind me to take the adapter.',
  ])('asks for a clear future date and time without guessing for %j', speech => {
    expect(parsePersonalRequest(speech, now, zone)?.action).toBe('clarify');
  });

  it('asks for another time during a DST gap or fold', () => {
    expect(parsePersonalRequest('Remind me tomorrow at 1:30 am to pack.', Date.parse('2026-03-28T12:00:00Z'), zone)?.action)
      .toBe('clarify');
    expect(parsePersonalRequest('Remind me tomorrow at 1:30 am to pack.', Date.parse('2026-10-24T12:00:00Z'), zone)?.action)
      .toBe('clarify');
  });

  it.each([
    'Set a timer for five minutes.',
    'Remind me in five minutes to take the adapter.',
    'Remind me to take the adapter in 10 minutes.',
    'What is the weather?',
  ])('leaves countdowns and ordinary conversation on their normal path for %j', speech => {
    expect(parsePersonalRequest(speech, now, zone)).toBeUndefined();
  });
});
