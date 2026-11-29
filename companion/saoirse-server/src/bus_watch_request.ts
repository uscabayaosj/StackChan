import { ELMS_ROAD_STOPS, elmsRoadStopForLetter, TFL_STOP_POINT_URL, type ElmsRoadStopLetter } from './transport_request.js';

export interface BusWatchRequest {
  stopLetter: ElmsRoadStopLetter;
  line?: string;
  leadMinutes: number;
}

export interface BusWatchArrival {
  id: string;
  line: string;
  destination: string;
  expectedAt: number;
}

const WAKE_AND_POLITE_PREFIX = /^(?:(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+)?(?:please[\s,]+)?(?:(?:can|could|would) you\s+)?/i;
const WATCH_COMMAND = /^(?:watch\b|(?:start|set(?: up)?|create)\s+(?:a\s+)?(?:bus\s+)?watch\b)/i;
const ALERT_COMMAND = /^(?:alert me|notify me|tell me|let me know)\s+when\b/i;
const BUS_TARGET = /\b(?:bus(?:es)?|stop|elms road|windmill on the common)\b/i;
const LOCAL_STOP = /\b(?:elms\s+road|windmill\s+on\s+the\s+common)\b/i;
const DEFER_OR_NEGATE = /\b(?:tomorrow|tonight|later|next (?:day|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|don't|don’t|do not|never mind|cancel)\b/i;
const CLOCK_TIME = /\b(?:at|from|starting)\s+\d{1,2}(?::\d{2}\b|\s*[ap]\.?m\b)/i;
const MINUTE_AMOUNT = /(?:([+-]?\d+(?:\.\d+)?)|\b((?:(?:minus|negative|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\s-]+\w+)|[a-z]+))[\s-]+(?:minutes?|mins?)\b/gi;
const MINUTE_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen'];

export function asksForBusWatch(text: string): boolean {
  const command = text.trim().replace(WAKE_AND_POLITE_PREFIX, '');
  return BUS_TARGET.test(command) && (WATCH_COMMAND.test(command) ||
    (ALERT_COMMAND.test(command) && /\b(?:minutes?|mins?)\s+away\b/i.test(command)));
}

export function parseBusWatchRequest(text: string): BusWatchRequest | undefined {
  if (!asksForBusWatch(text) || !LOCAL_STOP.test(text) || DEFER_OR_NEGATE.test(text) || CLOCK_TIME.test(text) || /\bor\b/i.test(text)) return;
  const letters = [...text.matchAll(/\bstop\s+([a-z]{1,2}|sea|see|jay)\b/gi)].map(match => {
    const letter = match[1].toUpperCase();
    return letter === 'SEA' || letter === 'SEE' ? 'C' : letter === 'JAY' ? 'J' : letter;
  });
  const directions = [...text.matchAll(/\b(north|south)[ -]*bound\b/gi)];
  const stopLetters = new Set([...letters, ...directions.map(match => match[1].toLowerCase() === 'north'
    ? ELMS_ROAD_STOPS.northbound.letter : ELMS_ROAD_STOPS.southbound.letter)]);
  if (stopLetters.size !== 1) return;
  const [letter] = stopLetters;
  const stop = elmsRoadStopForLetter(letter);
  if (!stop) return;

  const amounts = [...text.matchAll(MINUTE_AMOUNT)];
  if (amounts.length > 1 || /\b(?:seconds?|hours?|days?|weeks?|hundred|thousand)\b/i.test(text)) return;
  const amount = amounts[0];
  if (amount) {
    const before = text.slice(0, amount.index);
    const after = text.slice(amount.index + amount[0].length);
    if (!/\bwithin\s*$/i.test(before) && !/^[’']?\s+(?:away|out|before|notice|warning|alert)\b/i.test(after)) return;
  }
  const [, digit, word] = amount ?? [];
  const leadMinutes = digit ? Number(digit) : word ? MINUTE_WORDS.indexOf(word.toLowerCase()) : 5;
  if (!Number.isInteger(leadMinutes) || leadMinutes < 1 || leadMinutes > 15) return;

  const lines = new Set([...text.matchAll(/\b(?:bus(?:\s+number)?|route|line|next|the)\s+([a-z]?[ ]*\d{1,3})\b(?![\s-]+(?:minutes?|mins?)\b)|\b([a-z]?[ ]*\d{1,3})\s+bus\b/gi)]
    .map(match => (match[1] ?? match[2]).replace(/ /g, '').toUpperCase()));
  if (lines.size > 1 || (!lines.size && /\b(?:routes?|lines?|bus number)\b/i.test(text))) return;
  const [line] = lines;
  return { stopLetter: stop.letter, leadMinutes, ...(line ? { line } : {}) };
}

export async function readBusWatchArrivals(request: BusWatchRequest, signal: AbortSignal,
  fetchImpl: typeof fetch = fetch): Promise<BusWatchArrival[]> {
  signal.throwIfAborted();
  const stop = elmsRoadStopForLetter(request.stopLetter);
  if (!stop) throw new Error('Unknown Elms Road bus stop');
  const response = await fetchImpl(`${TFL_STOP_POINT_URL}/${stop.id}/Arrivals`, { signal, redirect: 'error' });
  if (!response.ok) throw new Error(`TfL feed returned HTTP ${response.status}`);
  const predictions: unknown = await response.json();
  if (!Array.isArray(predictions)) throw new Error('TfL did not return predictions');
  signal.throwIfAborted();

  const now = Date.now();
  const filter = request.line?.toUpperCase();
  const arrivals: BusWatchArrival[] = [];
  for (const prediction of predictions) {
    if (!prediction || prediction.modeName !== 'bus' || typeof prediction.id !== 'string' || !prediction.id.trim()) continue;
    if (typeof prediction.expectedArrival !== 'string' || (prediction.naptanId && prediction.naptanId !== stop.id)) continue;
    const expectedAt = Date.parse(prediction.expectedArrival);
    if (!Number.isFinite(expectedAt) || expectedAt < now) continue;
    const lineName = [prediction.lineName, prediction.lineId].find(value => typeof value === 'string' && value.trim());
    const line = lineName?.trim().toUpperCase() || '';
    if (!/^[A-Z]?\d{1,3}$/.test(line) || (filter && line !== filter)) continue;
    const destination = [prediction.destinationName, prediction.towards].find(name => typeof name === 'string' && name.trim());
    arrivals.push({ id: prediction.id, line, destination: destination?.trim().slice(0, 120) || 'destination unknown', expectedAt });
  }
  return arrivals.sort((a, b) => a.expectedAt - b.expectedAt);
}
