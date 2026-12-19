import type { SessionDeps } from './session.js';
import { FRAME_MS, OUT_FRAME_BYTES, type OpusCodec } from './opus.js';

const fixed = new Set(['I’m listening.', 'Let me look.', 'I’m facing straight ahead.',
  'I’ll check your calendar and route.', 'I’ll work through that.']);

// One instance per voice connection. Store post-gain PCM, never stateful Opus packets.
export function cachedSpeech(codec: OpusCodec, source: SessionDeps['synthesize']) {
  const clips = new Map<string, Buffer[]>();
  async function* stream(text: string, signal: AbortSignal) {
    if (signal.aborted) return;
    const hit = clips.get(text);
    if (hit) {
      for (const frame of hit) {
        if (signal.aborted) return;
        yield codec.encodeFrame(Buffer.from(frame));
      }
      return;
    }
    let pending: Buffer[] | undefined = fixed.has(text) ? [] : undefined;
    for await (const pcm of source(text, signal)) {
      if (signal.aborted) return;
      if (pending && pending.length < 30 && pcm.length === OUT_FRAME_BYTES) pending.push(Buffer.from(pcm));
      else pending = undefined;
      yield codec.encodeFrame(pcm);
    }
    if (pending?.length && !signal.aborted) {
      clips.set(text, pending);
    }
  }
  return {
    synthesize: (text: string, signal: AbortSignal) => stream(text, signal),
    duration: (text: string) => (clips.get(text)?.length ?? 0) * FRAME_MS,
  };
}
