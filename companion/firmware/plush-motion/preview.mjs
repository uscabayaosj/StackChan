// Package the actual LVGL framebuffers. Each row segment contains unchanged
// RGB565 words, without colour conversion or video compression on the way in.
import { deflateSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const capture = process.argv[2];
if (!capture) throw Error('Pass the output directory from reproduce.sh');
const W = 320,
  H = 240,
  count = 379;

async function track(name, folder = capture) {
  const raw = await readFile(join(folder, name, 'frames.rgb565'));
  if (raw.length !== W * H * 2 * count) throw Error('Unexpected frame count');
  const blocks = [];
  const stride = 2 * W * H;
  for (let f = 0; f < count; ++f) {
    const rows = [];
    for (let y = 0; y < H; ++y) {
      const start = stride * f + 2 * W * y;
      const row = raw.subarray(start, start + 2 * W);
      let l = 0,
        r = W;
      if (f) {
        const prev = raw.subarray(start - stride, start - stride + 2 * W);
        while (l < W && row.readUInt16LE(2 * l) === prev.readUInt16LE(2 * l)) ++l;
        if (l === W) continue;
        while (r > l && row.readUInt16LE(2 * r - 2) === prev.readUInt16LE(2 * r - 2)) --r;
      }
      const hdr = Buffer.alloc(6);
      hdr.writeUInt32LE(y * W + l);
      hdr.writeUInt16LE(r - l, 4);
      rows.push(hdr, row.subarray(l * 2, r * 2));
    }
    blocks.push(Buffer.from([rows.length / 2]), ...rows);
  }
  return deflateSync(Buffer.concat(blocks), { level: 9 }).toString('base64');
}

const [before, after, template] = await Promise.all([
  track('baseline'),
  track('candidate'),
  readFile(join(root, 'compare.html'), 'utf8'),
]);
await mkdir(join(root, 'preview'), { recursive: true });
async function viewer(file, original, blinkReview = false) {
  const html = template
    .replace('/* CAPTURES */', () => JSON.stringify([original, after]))
    .replace('const blinkReview = false;', `const blinkReview = ${blinkReview};`);
  await writeFile(join(root, 'preview', file), html);
}
await viewer('Saoirse.html', before);
if (process.argv[3]) await viewer('Blink.html', await track('candidate', process.argv[3]), true);
