import { parseDirectionsOrigin } from './directions_tool.js';

interface LeaveRequest { origin?: string }

const REQUEST_PREFIX = /^(?:(?:(?:hi|hey)[\s,]+)?(?:saoirse|stack[\s-]*chan)[\s,.:!?-]+)?(?:please[\s,]+)?(?:(?:can|could|would) you\s+)?/i;
const LEAVE_REQUEST = /^(?:(?:when|what time) (?:should|do) i (?:need to )?(?:leave|set off) for|plan (?:my|the) (?:trip|journey|route) to)\s+(?:my|the)\s+next\s+(?:appointment|meeting)\b/i;
const EXPLICIT_ORIGIN = /^(?:from|start(?:ing)? (?:from|at))\b/i;
const VAGUE_ORIGIN = /^(?:here|home|work|current location|where i am|my (?:location|address|home|office|work))[.!?]*$/i;
const OTHER_COMMAND = /^(?:check|open|close|search|look|move|stop|watch|forget it|don['’]t worry)\b/i;

function cleanSpeech(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();
}

export function parseLeaveRequest(text: string): LeaveRequest | undefined {
  const words = cleanSpeech(text).replace(REQUEST_PREFIX, '');
  const request = LEAVE_REQUEST.exec(words);
  if (!request) return;
  const rest = words.slice(request[0].length).replace(/^[\s,]+/, '');
  return EXPLICIT_ORIGIN.test(rest) ? parseLeaveOrigin(rest) ?? {} : {};
}

/** Accept a place when the robot just asked for one, or recognise a vague answer for a second prompt. */
export function parseLeaveOrigin(text: string): LeaveRequest | undefined {
  const words = cleanSpeech(text);
  const explicit = EXPLICIT_ORIGIN.test(words);
  if (!explicit && OTHER_COMMAND.test(words)) return;
  const origin = parseDirectionsOrigin(words);
  if (origin && origin.length <= 160) return { origin };
  if (explicit || VAGUE_ORIGIN.test(words)) return {};
}
