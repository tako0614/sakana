import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { readReportMedia } from '../host/physics/report-media.ts';

const dir = mkdtempSync(join(tmpdir(), 'report-media-fallback-'));
const savedFetch = globalThis.fetch;
const files = new Map();
try {
  const videoPath = join(dir, 'motion.mp4');
  const ffmpeg = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=4:duration=2', '-an', '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', videoPath]);
  const videoBytes = ffmpeg.status === 0 ? readFileSync(videoPath) : null;
  const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  const staticPng = name => `https://cdn.discordapp.com/attachments/111/222/${name}.png`;
  files.set(staticPng('original'), { type: 'image/png', bytes: png });
  files.set(staticPng('second'), { type: 'image/png', bytes: png });
  files.set(staticPng('third'), { type: 'image/png', bytes: png });
  if (videoBytes) files.set('https://cdn.discordapp.com/attachments/111/222/motion.mp4', { type: 'video/mp4', bytes: videoBytes });
  const jpeg = Buffer.concat([Buffer.from('ffd8ff', 'hex'), Buffer.alloc(453257), Buffer.from('ffd9', 'hex')]);
  const jpegProxy = 'https://media.discordapp.net/attachments/111/222/large.jpg?ex=signed&hm=opaque';
  files.set(jpegProxy, { type: 'image/jpeg', bytes: jpeg });
  globalThis.fetch = async url => {
    const value = String(url);
    if (value.includes('ex=original-preview')) return new Response(null, { status: 404 });
    if (value === 'https://cdn.discordapp.com/attachments/111/222/large.jpg') return new Response(Buffer.alloc(2365283), { headers: { 'content-type': 'image/jpeg' } });
    if (value.includes('format=webp')) return new Response(Buffer.alloc(4958368), { headers: { 'content-type': 'image/png' } });
    const file = files.get(value) ?? [...files].find(([key]) => value.includes(key.split('/').at(-1)))?.[1];
    return file ? new Response(file.bytes, { headers: { 'content-type': file.type, 'content-length': String(file.bytes.length) } }) : new Response(null, { status: 404 });
  };
  const imageUrl = staticPng('original');
  const fallback = await readReportMedia({
    content: '', embeds: [],
    attachments: new Map([['image', { url: imageUrl, proxyURL: 'https://media.discordapp.net/attachments/111/222/original.png?ex=original-preview', name: 'original.png', contentType: 'image/png' }]]),
  }, true);
  assert.equal(fallback.images.length, 1, 'original image URL should be tried after preview failure');
  assert.equal(fallback.incomplete, false);
  assert.deepEqual(fallback.failureCodes, []);

  const large = await readReportMedia({ content: '', embeds: [], attachments: new Map([['large', { url: 'https://cdn.discordapp.com/attachments/111/222/large.jpg', proxyURL: jpegProxy, name: 'large.jpg', contentType: 'image/jpeg' }]]) }, true);
  assert.equal(large.images.length, 1, 'raw Discord proxy JPEG should be tried before oversized transformed PNG');
  assert.equal(large.incomplete, false);

  const unreadable = await readReportMedia({ content: '', embeds: [], attachments: new Map([['missing', { url: 'https://cdn.discordapp.com/attachments/111/222/missing.png', proxyURL: 'https://media.discordapp.net/attachments/111/222/missing.png', name: 'missing.png', contentType: 'image/png' }]]) }, true);
  assert.equal(unreadable.incomplete, true);
  assert.ok(unreadable.failureCodes.includes('media_fetch_failed'));
  assert.ok(unreadable.failureCodes.every(code => !code.includes('/') && !code.includes('missing')));

  if (videoBytes) {
  const gifv = await readReportMedia({
    content: '', attachments: new Map(),
    embeds: [{ data: { type: 'gifv', video: { url: 'https://cdn.discordapp.com/attachments/111/222/motion.mp4' } }, thumbnail: { url: staticPng('third'), proxyURL: staticPng('third') } }],
  }, true);
  assert.ok(gifv.videoFrames > 1, 'GIFV video URL should be read instead of its image thumbnail');
  assert.equal(gifv.incomplete, false);
  assert.deepEqual(gifv.failureCodes, []);

  const mixed = await readReportMedia({
    content: '', embeds: [],
    attachments: new Map([
      ['video', { url: 'https://cdn.discordapp.com/attachments/111/222/motion.mp4', proxyURL: 'https://cdn.discordapp.com/attachments/111/222/motion.mp4', name: 'motion.mp4', contentType: 'video/mp4' }],
      ...['original', 'second'].map(name => [name, { url: staticPng(name), proxyURL: staticPng(name), name: `${name}.png`, contentType: 'image/png' }]),
    ]),
  }, true);
  assert.equal(mixed.images.length, 3);
  assert.equal(mixed.videoFrames, 1, 'a video should leave image slots for other attachments');
  assert.equal(mixed.incomplete, false);
  assert.deepEqual(mixed.failureCodes, []);
  }
  console.log('[PASS] original URL fallback, raw Discord JPEG, GIFV video source, and per-attachment frame cap');
} finally {
  globalThis.fetch = savedFetch;
  rmSync(dir, { recursive: true, force: true });
}
