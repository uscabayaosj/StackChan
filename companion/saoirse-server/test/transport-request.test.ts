import { expect, it } from 'vitest';
import { ELMS_ROAD, parseBusRequest, parseRailRequest, resolveElmsRoadStop } from '../src/transport_request.js';

it('preserves the stop, letter and direction from the transcript', () => {
  const request = parseBusRequest('Show me live bus arrivals at Clapham Common, stop D towards Stockwell.');
  expect(request).toEqual({ mode: 'bus', stop: 'Clapham Common, stop D towards Stockwell' });
  expect(parseBusRequest('What about the 50?', request)).toEqual({ ...request, route: '50' });
  expect(parseBusRequest('Towards Brixton?', request)).toEqual({ ...request, direction: 'Brixton' });
  expect(parseBusRequest('Stop E.', request)).toEqual({ ...request, letter: 'E' });
  expect(parseBusRequest('50')).toBeUndefined();
  expect(parseBusRequest('Buses from Clapham Common tomorrow')).toBeUndefined();
});

it.each([
  ['When is the next northbound bus arriving?', 'C'],
  ['When is the next southbound bus arriving?', 'J'],
  ['When’s the next south-bound bus coming?', 'J'],
  ['Show me north bound bus arrivals, please.', 'C'],
])('defaults %j to Elms Road Stop %s', (speech, letter) => {
  expect(parseBusRequest(speech, { mode: 'bus', stop: 'Victoria', route: '24' })).toEqual({
    mode: 'bus', stop: 'Elms Road / Windmill on the Common', letter,
  });
});

it('applies the stop default only to unnamed live bus requests', () => {
  expect(parseBusRequest('When is the next northbound bus arriving at Victoria?')).toBeUndefined();
  expect(parseBusRequest('When is the next northbound Tube arriving?')).toBeUndefined();
  expect(parseBusRequest('When is the first southbound bus arriving tomorrow?')).toBeUndefined();
  const local = parseBusRequest('Next northbound bus');
  expect(parseBusRequest('What about the 155?', local)).toEqual({ ...local, route: '155' });
  expect(parseBusRequest('Stop J', local)).toEqual({ ...local, letter: 'J' });
});

it.each([
  'Please check the nearest northbound bus arrival at Elms Road',
  'Check the bus arrivals from Stop C, Elms Road-Windmill on the Common.',
  'I said, "Elmshrode, women will on the common stop see."',
  "Okay. Elms Road when you're on the common. Stop C",
  'Hi, Stack Chan. Can you check bus arrivals from Windmill on the Common, Stop Sea?',
  'When’s the next bus coming from Elms Road?',
])('routes %j directly to the familiar Stop C', speech => {
  expect(parseBusRequest(speech)).toEqual({ mode: 'bus', stop: ELMS_ROAD, letter: 'C' });
});

it('keeps route and destination filters and honors a request for the other platform', () => {
  expect(parseBusRequest('Please check the nearest southbound bus arrival at Elms Road')).toEqual({
    mode: 'bus', stop: ELMS_ROAD, letter: 'J',
  });
  expect(parseBusRequest('Could you check the next N155 bus from Elms Road stop Jay towards Clapham?')).toEqual({
    mode: 'bus', stop: ELMS_ROAD, letter: 'J', route: 'N155', direction: 'Clapham',
  });
  expect(parseBusRequest('Live bus arrivals from Stop C, Elm’s Road for route 50 towards Stockwell.')).toEqual({
    mode: 'bus', stop: ELMS_ROAD, letter: 'C', route: '50', direction: 'Stockwell',
  });
});

it('uses the known local platform for a correction without a letter', () => {
  const north = { mode: 'bus', stop: ELMS_ROAD, letter: 'C' };
  const south = { ...north, letter: 'J', route: '155' };
  expect(parseBusRequest('I said Elms Grove and yes it is Windmill and the Common')).toBeUndefined();
  expect(parseBusRequest('I said Elms Grove and yes it is Windmill and the Common', north)).toEqual(north);
  expect(parseBusRequest('I said Elms Grove and yes it is Windmill and the Common', south)).toEqual(south);
  expect(parseBusRequest('How about Stop See?', south)).toEqual({ ...south, letter: 'C' });
  const garbledNorthboundCorrection = 'I said. "Stop two," Elmsfield, Windmill and the Common';
  expect(parseBusRequest(garbledNorthboundCorrection, north)).toEqual(north);
  expect(parseBusRequest(garbledNorthboundCorrection, south)).toBeUndefined();
  expect(parseBusRequest(garbledNorthboundCorrection)).toBeUndefined();
});

it('switches the Elms Road platform without carrying an old destination across the road', () => {
  const north = parseBusRequest('When is the next 155 bus from Elms Road Stop C towards Stockwell?')!;
  const south = { mode: 'bus', stop: ELMS_ROAD, letter: 'J', route: '155' };
  for (const words of ['Stop Jay', 'What about southbound?', 'The other way', 'How about the other direction?',
    'I meant Elms Road Stop J']) {
    expect(parseBusRequest(words, north)).toEqual(south);
  }
  expect(parseBusRequest('What about northbound?', south)).toEqual({ ...south, letter: 'C' });
  expect(parseBusRequest('Stop C', north)).toEqual(north);
  expect(parseBusRequest('I meant Elms Road Stop J towards Clapham', north)).toEqual({ ...south, direction: 'Clapham' });
  expect(parseBusRequest('The other way')).toBeUndefined();
  expect(parseBusRequest('The other way', { mode: 'bus', stop: 'Victoria' })).toBeUndefined();
  expect(parseBusRequest('The other way', { mode: 'bus', stop: ELMS_ROAD })).toBeUndefined();
});

it.each(['next Monday', 'on Sunday', 'tonight', 'later'])('keeps requests for "%s" off the live board', time => {
  expect(parseBusRequest(`Buses from Elms Road ${time}`)).toBeUndefined();
  expect(parseBusRequest(`Buses at Victoria ${time}`)).toBeUndefined();
});

it('does not remap another stop, future timetable, or unqualified numerical stop to the favorite', () => {
  expect(parseBusRequest('Check bus arrivals at Five Elms Road, Stop C')).toEqual({
    mode: 'bus', stop: 'Five Elms Road, Stop C',
  });
  expect(parseBusRequest('Check bus arrivals at Windmill Drive, Stop C')).toEqual({
    mode: 'bus', stop: 'Windmill Drive, Stop C',
  });
  expect(parseBusRequest('Check bus arrivals from Elmsfield.')).toEqual({ mode: 'bus', stop: 'Elmsfield' });
  expect(parseBusRequest('Check bus arrivals at Elms Road, Stop C tomorrow')).toBeUndefined();
  expect(parseBusRequest('Stop two', { mode: 'bus', stop: ELMS_ROAD, letter: 'C' })).toBeUndefined();
});

it('only selects a fixed local platform when a letter, direction, or fallback is available', () => {
  expect(resolveElmsRoadStop(ELMS_ROAD)).toBeUndefined();
  expect(resolveElmsRoadStop(ELMS_ROAD, { fallbackLetter: 'c' })).toEqual({ letter: 'C' });
  expect(resolveElmsRoadStop('Stop C, Elms Road', { direction: 'south-bound' })).toBe('ambiguous');
  expect(resolveElmsRoadStop('Elms Road Stop J', { letter: 'C' })).toBe('ambiguous');
  expect(resolveElmsRoadStop('Elms Road Stop D', { fallbackLetter: 'C' })).toBe('ambiguous');
  expect(resolveElmsRoadStop('Elms Road Stop 2', { fallbackLetter: 'C' })).toBe('ambiguous');
  expect(resolveElmsRoadStop(ELMS_ROAD, { direction: 'south bound' })).toEqual({ letter: 'J' });
  expect(resolveElmsRoadStop('Elm’s Road – Windmill on the Common', { letter: 'see', direction: 'Stockwell' }))
    .toEqual({ letter: 'C', direction: 'Stockwell' });
});

it.each([
  'When is the next train from London Waterloo to Clapham Junction?',
  'When the next train from Waterloo to Clapham Junction is',
  'Show me trains from Waterloo to Clapham Junction, please.',
])('recognizes the live Waterloo to Clapham Junction journey in %j', speech => {
  expect(parseRailRequest(speech)).toEqual({ mode: 'rail', stop: 'WAT', destination_crs: 'CLJ' });
});

it('keeps the journey direction and leaves future timetable requests to the model', () => {
  expect(parseRailRequest('When is the next train from Clapham Junction to London Waterloo?'))
    .toEqual({ mode: 'rail', stop: 'CLJ', destination_crs: 'WAT' });
  expect(parseRailRequest('When is the next train from Waterloo to Clapham Junction tomorrow?')).toBeUndefined();
  expect(parseRailRequest('When is the last train from Waterloo to Clapham Junction?')).toBeUndefined();
});
