import { describe, expect, it } from 'vitest';
import { formatPersonalDueAt, parsePersonalRequest, resolvePersonalReminderChoice } from '../src/personal_request.js';

describe('follow-up speech', () => {
  const at = Date.parse('2026-07-03T08:00:00Z');
  const london = 'Europe/London';

  it('uses nine in the configured time zone for a date-only request', () => {
    expect(parsePersonalRequest('Remind me to chase the invoice on Monday if I haven’t marked it done.', at, london))
      .toEqual({ action: 'create', kind: 'follow-up', text: 'chase the invoice', dueAt: Date.parse('2026-07-06T08:00:00Z') });
  });

  it('preserves the follow-up when the speaker chooses AM or PM', () => {
    const request = parsePersonalRequest('Follow up on renew the permit tomorrow at nine.', at, london);
    if (request?.action !== 'clarify' || !request.reminderTimeChoice) throw new Error('Expected a follow-up time choice');
    expect(resolvePersonalReminderChoice('In the morning', request.reminderTimeChoice, at)).toEqual({
      action: 'create', kind: 'follow-up', text: 'renew the permit', dueAt: Date.parse('2026-07-04T08:00:00Z'),
    });
  });

  it('rejects a nonexistent local time and asks for a name when the reference is vague', () => {
    const spring = Date.parse('2026-03-28T10:00:00Z');
    expect(parsePersonalRequest('Follow up on the invoice tomorrow at one thirty am.', spring, london)?.action).toBe('clarify');
    expect(parsePersonalRequest('Remind me to chase this on Monday if I haven’t marked it done.', at, london))
      .toMatchObject({ action: 'clarify', message: expect.stringContaining('task name') });
  });

  it('recognizes explicit private list and completion requests', () => {
    expect(parsePersonalRequest('Show me my open follow-ups.', at, london)).toEqual({ action: 'listFollowUps' });
    expect(parsePersonalRequest('Mark follow-up chase the invoice as done.', at, london)).toEqual({
      action: 'completeFollowUp', text: 'chase the invoice',
    });
    expect(parsePersonalRequest('Did she mark follow-up chase the invoice done?', at, london)).toBeUndefined();
  });
});

const now = Date.parse('2026-11-29T12:00:00Z');
const zone = 'Europe/London';

function timeChoice(speech: string, at = now) {
  const request = parsePersonalRequest(speech, at, zone);
  if (request?.action !== 'clarify' || !request.reminderTimeChoice) throw new Error('Expected a reminder time choice');
  return request.reminderTimeChoice;
}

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

  it('asks for the intended period after conflicting STT and retains the task for “in the morning”', () => {
    const at = Date.parse('2026-11-30T08:00:00Z');
    const choice = timeChoice('Okay. Remind me today at 10:00 PM-- 10:00 AM to put the kettle on.', at);
    expect(resolvePersonalReminderChoice('In the morning.', choice, at + 1_000)).toEqual({
      action: 'create', kind: 'reminder', text: 'put the kettle on.', dueAt: Date.parse('2026-11-30T10:00:00Z'),
    });
  });

  it.each([
    'Remind me tomorrow at nine thirty-five to pack.',
    'Okay, remind me tomorrow at nine thirty-five p.m. — nine thirty-five a.m. to pack.',
    'Remind me to pack at 9:35 AM or 9:35 PM tomorrow.',
  ])('asks AM or PM for %j', speech => {
    const choice = timeChoice(speech);
    expect(resolvePersonalReminderChoice('A.M.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T09:35:00Z'),
    });
    expect(resolvePersonalReminderChoice('At night.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T21:35:00Z'),
    });
  });

  it.each([
    'Remind me tomorrow at 9 AM or 10 PM to pack.',
    'Remind me tomorrow at 9:20 AM - 9:30 PM to pack.',
    'Remind me tomorrow at 9 AM - 9 AM to pack.',
    'Remind me tomorrow at 9 AM or 21:00 to pack.',
    'Remind me tomorrow at 9 AM or 9 PM or 10 PM to pack.',
    'Remind me today at 10 AM or 10 PM to pack.',
  ])('asks for a new schedule without staging unsupported or past alternatives for %j', speech => {
    const request = parsePersonalRequest(speech, Date.parse('2026-11-29T23:00:00Z'), zone);
    expect(request?.action).toBe('clarify');
    expect(request).not.toHaveProperty('reminderTimeChoice');
  });

  it('anchors a chosen time to the original date and refuses a time that has passed', () => {
    const beforeMidnight = Date.parse('2026-07-04T22:59:50Z'); // Still July 4 in London.
    const choice = timeChoice('Remind me tomorrow at nine to pack.', beforeMidnight);
    expect(resolvePersonalReminderChoice('In the evening', choice, beforeMidnight + 20_000)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-07-05T20:00:00Z'),
    });
    expect(resolvePersonalReminderChoice('In the morning', choice, Date.parse('2026-07-05T08:00:00Z'))?.action)
      .toBe('clarify');
  });

  it('keeps an option outside the original scheduling window unavailable', () => {
    const at = Date.parse('2026-11-29T21:34:50Z');
    const choice = timeChoice('Remind me on 2027-02-27 at nine thirty-five to pack.', at);
    expect(resolvePersonalReminderChoice('AM', choice, at + 20_000)).toMatchObject({
      action: 'create', dueAt: Date.parse('2027-02-27T09:35:00Z'),
    });
    expect(resolvePersonalReminderChoice('PM', choice, at + 20_000)?.action).toBe('clarify');
  });

  it('distinguishes midnight and noon when the hour is twelve', () => {
    const speech = 'Remind me tomorrow at twelve to pack.';
    const choice = timeChoice(speech);
    expect(parsePersonalRequest(speech, now, zone)).toMatchObject({
      action: 'clarify', message: 'Did you mean midnight or noon?',
    });
    expect(resolvePersonalReminderChoice('At night.', choice, now)).toMatchObject({
      action: 'clarify', reminderTimeChoice: choice,
    });
    expect(resolvePersonalReminderChoice('Midnight.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T00:00:00Z'),
    });
    expect(resolvePersonalReminderChoice('Noon.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T12:00:00Z'),
    });
    expect(resolvePersonalReminderChoice('PM.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T12:00:00Z'),
    });
  });

  it.each([
    'Yes, in the morning.',
    'In the morning, please.',
    '9:35 AM.',
    'Yes, at nine thirty-five in the morning, please.',
    '09:35, thank you.',
  ])('accepts a period or matching full time in %j', reply => {
    const choice = timeChoice('Remind me tomorrow at nine thirty-five to pack.');
    expect(resolvePersonalReminderChoice(reply, choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T09:35:00Z'),
    });
  });

  it.each(['10:35 AM.', '9 AM.', 'At nine thirty-six in the morning.', 'Tomorrow at 9:35 AM.', '9:35 AM tomorrow.'])
    ('asks for the full reminder again when the reply gives a different time or supplies a date in %j', reply => {
      const choice = timeChoice('Remind me tomorrow at nine thirty-five to pack.');
      expect(resolvePersonalReminderChoice(reply, choice, now)).toEqual({
        action: 'clarify', message: 'Say the whole reminder again with the date and time you want.',
      });
    });

  it('asks for AM or PM when twelve includes minutes', () => {
    const speech = 'Remind me tomorrow at twelve thirty to pack.';
    const choice = timeChoice(speech);
    expect(parsePersonalRequest(speech, now, zone)).toMatchObject({
      action: 'clarify', message: 'Did you mean a.m. or p.m.?',
    });
    expect(resolvePersonalReminderChoice('At night.', choice, now)).toMatchObject({
      action: 'clarify', reminderTimeChoice: choice,
    });
    expect(resolvePersonalReminderChoice('Twelve thirty at night.', choice, now)).toMatchObject({
      action: 'clarify', reminderTimeChoice: choice,
    });
    expect(resolvePersonalReminderChoice('Noon.', choice, now)).toEqual({
      action: 'clarify', message: 'Say the whole reminder again with the date and time you want.',
    });
    expect(resolvePersonalReminderChoice('12:30 AM.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T00:30:00Z'),
    });
    expect(resolvePersonalReminderChoice('PM, please.', choice, now)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-11-30T12:30:00Z'),
    });
  });

  it('never substitutes the other time for an invalid choice or treats unrelated speech as a choice', () => {
    const beforeGap = Date.parse('2026-03-28T12:00:00Z');
    const choice = timeChoice('Remind me tomorrow at one thirty to pack.', beforeGap);
    expect(resolvePersonalReminderChoice('AM', choice, beforeGap)?.action).toBe('clarify');
    expect(resolvePersonalReminderChoice('PM', choice, beforeGap)).toMatchObject({
      action: 'create', dueAt: Date.parse('2026-03-29T12:30:00Z'),
    });
    expect(resolvePersonalReminderChoice('Cancel that reminder.', choice, beforeGap)).toEqual({
      action: 'clarify', message: 'Okay, I won’t set that reminder.',
    });
    expect(resolvePersonalReminderChoice('What’s the weather in the morning?', choice, beforeGap)).toBeUndefined();
    expect(resolvePersonalReminderChoice('Tomorrow at one thirty, is the weather okay?', choice, beforeGap)).toBeUndefined();
    expect(resolvePersonalReminderChoice('Morning, and turn off the light.', choice, beforeGap)).toBeUndefined();
    expect(resolvePersonalReminderChoice('Yes, at one thirty in the afternoon and turn off the light.', choice, beforeGap)).toBeUndefined();
    expect(resolvePersonalReminderChoice('No morning.', choice, beforeGap)).toBeUndefined();
    expect(resolvePersonalReminderChoice('Yes', choice, beforeGap)).toBeUndefined();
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
