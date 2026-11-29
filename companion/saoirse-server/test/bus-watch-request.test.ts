import { describe, expect, it, vi } from 'vitest';
import { asksForBusWatch, parseBusWatchRequest, readBusWatchArrivals } from '../src/bus_watch_request.js';

describe('spoken bus watch requests', () => {
  it.each([
    ['Watch Stop C at Elms Road and tell me when the next bus is five minutes away.', { stopLetter: 'C', leadMinutes: 5 }],
    ['Hi, Stack Chan. Please watch the 155 at Elms Road, Stop C.', { stopLetter: 'C', leadMinutes: 5, line: '155' }],
    ['Watch route N155 at Windmill on the Common Stop J and alert me when it’s 15 minutes away.',
      { stopLetter: 'J', leadMinutes: 15, line: 'N155' }],
    ['Let me know when the next bus at Elms Road Stop See is one minute away.', { stopLetter: 'C', leadMinutes: 1 }],
    ['Watch the southbound bus at Elms Road.', { stopLetter: 'J', leadMinutes: 5 }],
    ['Watch line N 155 at Elms Road Stop J.', { stopLetter: 'J', leadMinutes: 5, line: 'N155' }],
  ])('parses %j', (speech, expected) => {
    expect(parseBusWatchRequest(speech)).toEqual(expected);
  });

  it.each([
    'Watch Stop D at Elms Road.',
    'Watch Stop C at Clapham Common.',
    'Watch Stop C.',
    'Watch Elms Road.',
    'Watch the southbound bus at Elms Road Stop C.',
    'Watch Stop C at Elms Road when the bus is twenty five minutes away.',
    'Watch Stop C at Elms Road when it is 16 minutes away.',
    'Watch Stop C at Elms Road when it is 2.5 minutes away.',
    'Watch Stop C at Elms Road when it is zero minutes away.',
    'Watch Stop C at Elms Road when it is -2 minutes away.',
    'Watch Stop C at Elms Road when it is one hour away.',
    'Watch Stop C at Elms Road tomorrow.',
    'Watch Stop C at Elms Road at 6 pm.',
    'Watch Stop C at Elms Road for 10 minutes.',
    'Watch Stop C at Elms Road for route 50 and route 155.',
    'Watch Stop C at Elms Road for route 50 or 155.',
    'Watch Stop C at Elms Road for route 1550.',
  ])('keeps unsupported requests out of the watch service for %j', speech => {
    expect(asksForBusWatch(speech)).toBe(true);
    expect(parseBusWatchRequest(speech)).toBeUndefined();
  });

  it.each([
    'Show the next bus at Elms Road Stop C.',
    'Tell me when the next bus is arriving at Stop C at Elms Road.',
    'Don’t watch Stop C at Elms Road.',
    'Cancel the bus watch at Elms Road Stop C.',
    'Watch the weather in London.',
  ])('leaves other voice commands alone for %j', speech => {
    expect(asksForBusWatch(speech)).toBe(false);
    expect(parseBusWatchRequest(speech)).toBeUndefined();
  });
});

describe('bus watch predictions', () => {
  it('reads the exact TfL stop and returns only current matching buses in arrival order', async () => {
    const now = Date.now();
    const prediction = (id: string, minutes: number, lineName: string, fields: Record<string, unknown> = {}) => ({
      id, modeName: 'bus', lineName, expectedArrival: new Date(now + minutes * 60_000).toISOString(), ...fields,
    });
    const upstream = vi.fn<typeof fetch>(async () => Response.json([
      prediction('second', 4, 'N155', { destinationName: '  Aldwych  ' }),
      prediction('other-line', 1, '50'),
      prediction('first', 2, 'n155', { destinationName: '', towards: 'Elephant & Castle' }),
      prediction('past', -1, 'N155'),
      prediction('not-a-bus', 1, 'N155', { modeName: 'tube' }),
      prediction('other-stop', 1, 'N155', { naptanId: '490006520N' }),
      prediction('bad-time', 1, 'N155', { expectedArrival: 'unknown' }),
      prediction('', 1, 'N155'),
    ]));
    const { signal } = new AbortController();
    await expect(readBusWatchArrivals({ stopLetter: 'J', line: 'n155', leadMinutes: 5 }, signal, upstream)).resolves.toEqual([
      { id: 'first', line: 'N155', destination: 'Elephant & Castle', expectedAt: now + 2 * 60_000 },
      { id: 'second', line: 'N155', destination: 'Aldwych', expectedAt: now + 4 * 60_000 },
    ]);
    expect(upstream).toHaveBeenCalledWith('https://api.tfl.gov.uk/StopPoint/490006520S/Arrivals', { signal, redirect: 'error' });
  });

  it('distinguishes an empty board from a feed failure', async () => {
    const { signal } = new AbortController();
    const request = { stopLetter: 'C', leadMinutes: 5 } as const;
    await expect(readBusWatchArrivals(request, signal, async () => Response.json([]))).resolves.toEqual([]);
    await expect(readBusWatchArrivals(request, signal, async () => new Response(null, { status: 503 })))
      .rejects.toThrow('TfL feed returned HTTP 503');
    await expect(readBusWatchArrivals(request, signal, async () => Response.json({ message: 'limit' })))
      .rejects.toThrow('TfL did not return predictions');
  });
});
