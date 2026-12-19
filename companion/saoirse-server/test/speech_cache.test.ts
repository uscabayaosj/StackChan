import {it,expect,vi,afterEach} from 'vitest';
import {loadConfig} from '../src/config.js';
import {cachedSpeech} from '../src/speech_cache.js';
import {createDeps} from '../src/server.js';
import {createCodec,OUT_FRAME_BYTES} from '../src/opus.js';
const cfg=loadConfig({LLM_API_KEY:'test',ELEVENLABS_API_KEY:'test',ELEVENLABS_VOICE_ID:'test',PUBLIC_WS_URL:'ws://localhost/api/ws'});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
const pcm = Buffer.alloc(OUT_FRAME_BYTES * 14);
for (let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(Math.round(5400*Math.sin(i*.04)),i);
const signal = new AbortController().signal;
async function collect(frames: AsyncGenerator<Buffer>) {
  const result = [];
  for await (const f of frames) result.push(f);
  return result;
}

it('never stores private, partial, failed, oversize or cancelled speech', async () => {
  const codec = {encodeFrame:(x:Buffer)=>x,decode:(x:Buffer)=>x};
  let count=0;
  const cache = cachedSpeech(codec, async function* () {
    count++;
    yield Buffer.alloc(OUT_FRAME_BYTES);
    if(count===2) throw Error('interrupted');
    if(count===3) for(let i=0;i<30;i++) yield Buffer.alloc(OUT_FRAME_BYTES);
  });
  const text='Let me look.';
  for await (const _ of cache.synthesize(text,signal)) break;
  await expect(collect(cache.synthesize(text,signal))).rejects.toThrow();
  await collect(cache.synthesize(text,signal));
  expect(!!cache.duration(text)).toBe(false);
  await collect(cache.synthesize('private',signal));
  expect(!!cache.duration('private')).toBe(false);
  await collect(cache.synthesize(text,signal));
  expect(!!cache.duration(text)).toBe(true);
  expect(await collect(cache.synthesize(text,AbortSignal.abort()))).toEqual([]);
});

it('preserves packet bytes across mixed cached and uncached turns',async()=>{
  const results:Buffer[][]=[];
  for(const lab of ['0','1']) {
    vi.stubEnv('SAOIRSE_VOICE_CACHE',lab);
    const codec=createCodec();
    const deps=createDeps(cfg,codec,async()=>new Response(new Uint8Array(pcm)));
    const frames:Buffer[]=[];
    for(const phrase of ['Let me look.','Different text.','Let me look.']) {
      frames.push(...await collect(deps.synthesize(phrase,signal)));
    }
    results.push(frames);
    codec.dispose?.();
  }
  expect(results[0]).toHaveLength(42);
  expect(results[1]).toEqual(results[0]);
});
