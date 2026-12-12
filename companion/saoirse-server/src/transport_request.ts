export const ELMS_ROAD = 'Elms Road / Windmill on the Common';
export const ELMS_ROAD_STOPS = {
  northbound: { id: '490006520N', letter: 'C' },
  southbound: { id: '490006520S', letter: 'J' },
} as const;
export type ElmsRoadStopLetter = (typeof ELMS_ROAD_STOPS)[keyof typeof ELMS_ROAD_STOPS]['letter'];
export const TFL_STOP_POINT_URL = 'https://api.tfl.gov.uk/StopPoint';

export function elmsRoadStopForLetter(letter: string) {
  return Object.values(ELMS_ROAD_STOPS).find(stop => stop.letter === letter.trim().toUpperCase());
}

const localStopLetter = /\b(?:bus )?stop (?:letter )?([a-z]{1,2}|cee|see|sea|jay|two|[0-9]+)\b/g;
const localCompass = /\b(north|south) *bound\b/g;
const roadName = 'elms (?:road|rd)';
const windmillName = 'windmill (?:on |and )?(?:the )?common';
const distortedWindmillName = 'women will (?:on |and )?(?:the )?common|when youre on the common';
const elmsRoadName = new RegExp(
  `^(?:${roadName}|windmill (?:on|and) (?:the )?common` +
  `|(?:${roadName}|elmshrode|elmsfield|elms grove) (?:and yes it is )?${windmillName}` +
  `|(?:${roadName}|elmshrode) (?:${distortedWindmillName}))$`,
);

function localWords(text: string): string {
  return text.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
}

function spokenLocalLetter(letter: string): ElmsRoadStopLetter | undefined {
  const word = localWords(letter).replace(/^stop (?:letter )?/, '');
  if (word === 'c' || word === 'cee' || word === 'sea' || word === 'see') return 'C';
  if (word === 'j' || word === 'jay') return 'J';
}

/** Resolve this one named junction without guessing at a different stop with a similar name. */
export function resolveElmsRoadStop(target: string, options: {
  letter?: string;
  direction?: string;
  fallbackLetter?: string;
} = {}): { letter: ElmsRoadStopLetter; direction?: string } | 'ambiguous' | undefined {
  const words = localWords(target).replace(/^the /, '');
  const name = words.replace(localStopLetter, ' ').replace(localCompass, ' ').replace(/ +/g, ' ').trim();
  if (!elmsRoadName.test(name)) return;

  const fallback = spokenLocalLetter(options.fallbackLetter ?? '');
  const observedCorrection = fallback === 'C' && /^stop (?:two|2) elmsfield windmill and the common$/.test(words);
  const indicators = [...words.matchAll(localStopLetter)].map(match =>
    observedCorrection && /^(?:two|2)$/.test(match[1]) ? 'C' : spokenLocalLetter(match[1]));
  if (options.letter?.trim()) indicators.push(spokenLocalLetter(options.letter));
  for (const [, compass] of words.matchAll(localCompass)) {
    indicators.push(compass === 'north' ? 'C' : 'J');
  }

  const requestedDirection = options.direction?.trim();
  const compass = requestedDirection && /^(north|south) *bound$/.exec(localWords(requestedDirection));
  if (compass) indicators.push(compass[1] === 'north' ? 'C' : 'J');
  const distinct = new Set(indicators);
  if (distinct.has(undefined) || distinct.size > 1) return 'ambiguous';
  const letter = indicators[0] ?? fallback;
  if (letter) return { letter, ...(requestedDirection && !compass ? { direction: requestedDirection } : {}) };
}

export const LOCAL_RAIL_STATIONS = {
  WAT: 'London Waterloo',
  CLJ: 'Clapham Junction',
} as const;

export function parseRailRequest(text: string) {
  const request = /^(?:please,?\s+)?(?:(?:show me|tell me|check|find|when is|what is|(?:when|what)['’]s|when)\s+)?(?:the\s+)?(?:next\s+|live\s+)?trains?\s+from\s+((?:London\s+)?Waterloo|Clapham\s+Junction)\s+to\s+((?:London\s+)?Waterloo|Clapham\s+Junction)(?:\s+(?:is|leaves|departs))?(?:,?\s+please)?[.!?]*$/i.exec(text.trim());
  if (!request) return;
  const stop = /waterloo$/i.test(request[1]) ? 'WAT' : 'CLJ';
  const destination_crs = /waterloo$/i.test(request[2]) ? 'WAT' : 'CLJ';
  if (stop !== destination_crs) return { mode: 'rail', stop, destination_crs };
}

/** Keep exact stop names and resolve short corrections against the current bus board. */
export function parseBusRequest(text: string, previous?: Record<string, unknown>): Record<string, unknown> | undefined {
  const words = text.trim().replace(/^(?:(?:hi|hey)[,\s]+)?(?:saoirse|stack[ -]*ch(?:an|en))[,.!?:\s-]+/i, '')
    .replace(/[?.!]+$/, '').trim();
  if (/\b(?:tomorrow|next week|first|last)\b|\b(?:at|after|before)\s+\d/i.test(words)) return;
  const deferred = /\b(?:today at|tonight|later|next (?:day|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|on (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|don't|don’t|do not|cancel)\b/i;
  if (deferred.test(words)) return;
  const named = /^(?:please,?\s+)?(?:(?:can|could|would) you\s+)?(?:(?:show me|tell me|check|find|what (?:is|are)|when (?:is|are|does|do|will)|(?:what|when)['’]s)\s+)?(?:the\s+)?(?:(?:next|live|nearest|upcoming)\s+)?(?:(north|south)[\s-]*bound\s+)?(?:(?:route\s+)?([a-z]?\d{1,3})\s+)?bus(?:es)?(?:\s+(?:arrival(?:s)?|departures|times|arrive|arrives|arriving|coming|due))?\s+(?:at|from|for)\s+(.+?)(?:,?\s+please)?$/i.exec(words);
  const previousLocal = previous?.mode === 'bus' && typeof previous.stop === 'string'
    ? resolveElmsRoadStop(previous.stop, {
      letter: typeof previous.letter === 'string' ? previous.letter : undefined,
      direction: typeof previous.direction === 'string' ? previous.direction : undefined,
    })
    : undefined;
  const corrected = /^(?:i (?:said|meant)|no|actually|okay|ok|yes|sorry)[\s,.:!?"“”]+(.+)$/i.exec(words);
  let target = named?.[3] ?? corrected?.[1];
  if (!target && previousLocal && previousLocal !== 'ambiguous') {
    const change = /^(?:(?:and|what about|how about)\s+)?(?:the\s+)?(stop (?:[a-z]{1,2}|cee|see|sea|jay)|(?:north|south)[\s-]*bound|other (?:way|direction))(?:,?\s+please)?$/i.exec(words);
    target = words;
    if (change) {
      const indicator = /^other /i.test(change[1]) ? (previousLocal.letter === 'C' ? 'southbound' : 'northbound') : change[1];
      target = ELMS_ROAD + ' ' + indicator;
    }
  }
  if (target) {
    const toward = /[, ]+towards?\s+(.+)$/i.exec(target);
    const place = toward ? target.slice(0, toward.index) : target;
    const route = /[, ]+(?:(?:for|on)\s+)?(?:route|line)\s+([a-z]?\d{1,3})$/i.exec(place);
    const direction = toward?.[1] ?? (named?.[1] ? `${named[1]}bound` : undefined);
    const name = route ? place.slice(0, route.index) : place;
    const resolved = resolveElmsRoadStop(named?.[1] && toward ? `${named[1]}bound ${name}` : name, {
      direction,
      fallbackLetter: named ? 'C' : previousLocal && previousLocal !== 'ambiguous' ? previousLocal.letter : undefined,
    });
    if (resolved && resolved !== 'ambiguous') {
      const line = named?.[2] ?? route?.[1] ?? (previousLocal && !named && typeof previous?.route === 'string' ? previous.route : undefined);
      // Keep the route, but the old destination may exclude every bus on the new platform.
      const destination = resolved.direction ?? (!named && previousLocal && previousLocal !== 'ambiguous' &&
        previousLocal.letter === resolved.letter ? previousLocal.direction : undefined);
      return { mode: 'bus', stop: ELMS_ROAD, letter: resolved.letter,
        ...(line ? { route: line } : {}), ...(destination ? { direction: destination } : {}) };
    }
  }
  const request = /^(?:please,?\s+)?(?:(?:show me|tell me|check|find|what are|when are|when is)\s+)?(?:the\s+)?(?:next\s+|live\s+)?(?:buses|bus)\b(?:\s+(?:arrivals|departures|schedules?|times))?\s+(?:at|from)\s+(.+)$/i.exec(words);
  if (request) return { mode: 'bus', stop: request[1] };
  const local = /^(?:please,?\s+)?(?:(?:show me|tell me|check|find|what (?:is|are)|when (?:is|are|will)|(?:what|when)['’]s)\s+)?(?:the\s+)?(?:next\s+|live\s+)?(north|south)[\s-]*bound\s+bus(?:es)?(?:\s+(?:arriv(?:e|ing|als?)|coming|due|departures|times))?(?:,?\s+please)?$/i.exec(words);
  if (local) {
    const { letter } = local[1].toLowerCase() === 'north' ? ELMS_ROAD_STOPS.northbound : ELMS_ROAD_STOPS.southbound;
    return { mode: 'bus', stop: ELMS_ROAD, letter };
  }
  if (!previous || previous.mode !== 'bus' || typeof previous.stop !== 'string') return;
  const route = /^(?:(?:and|what about|how about|only)\s+)?(?:(?:the|route|bus)\s+)?([a-z]?\d{1,3})$/i.exec(words);
  const direction = /^(?:(?:and|what about|how about)\s+)?towards?\s+(.+)$/i.exec(words);
  const letter = /^(?:(?:and|what about|how about)\s+)?stop\s+([a-z]{1,2}|cee|see|sea|jay)$/i.exec(words);
  if (route) return { ...previous, route: route[1] };
  if (direction) return { ...previous, direction: direction[1] };
  if (letter && letter[1].length <= 2) return { ...previous, letter: letter[1] };
}
