import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readReportMedia, describeReportMedia } from '../host/physics/report-media.ts';

const dir = mkdtempSync(join(tmpdir(), 'report-motion-'));
const savedFetch = globalThis.fetch;
const files = new Map();
try {
  const gifPath = join(dir, 'motion.gif');
  const mp4Path = join(dir, 'motion.mp4');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=4:duration=2', '-loop', '0', gifPath]);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=4:duration=2', '-an', '-c:v', 'mpeg4', '-pix_fmt', 'yuv420p', mp4Path]);
  files.set('https://cdn.discordapp.com/attachments/111/222/motion.gif', { type: 'image/gif', bytes: readFileSync(gifPath) });
  files.set('https://cdn.discordapp.com/attachments/111/222/motion.mp4', { type: 'video/mp4', bytes: readFileSync(mp4Path) });
  globalThis.fetch = async (url, options) => {
    assert.equal(options.redirect, 'error');
    const file = files.get(String(url));
    if (!file) return new Response(null, { status: 404 });
    return new Response(file.bytes, { headers: { 'content-type': file.type, 'content-length': String(file.bytes.length) } });
  };
  const attachment = (name, contentType) => ({ url: `https://cdn.discordapp.com/attachments/111/222/${name}`, proxyURL: `https://cdn.discordapp.com/attachments/111/222/${name}`, name, contentType });
  const message = item => ({ content: '', embeds: [], attachments: new Map([['motion', item]]) });
  const gif = await readReportMedia(message(attachment('motion.gif', 'image/gif')), true);
  assert.equal(gif.animated, true);
  assert.equal(gif.incomplete, false);
  assert.ok(gif.images.length >= 2, `expected multiple GIF frames, got ${gif.images.length}`);
  assert.ok(gif.images.every(frame => frame.startsWith('data:image/jpeg;base64,/9j/')));
  assert.match(describeReportMedia(gif), /複数時点から確認用フレーム/);
  const video = await readReportMedia(message(attachment('motion.mp4', 'video/mp4')), true);
  assert.equal(video.incomplete, false);
  assert.ok(video.images.length >= 2, `expected multiple video frames, got ${video.images.length}`);
  assert.match(describeReportMedia(video), /動画から代表フレームを抽出済み/);
  const noVision = await readReportMedia(message(attachment('motion.gif', 'image/gif')), false);
  assert.equal(noVision.incomplete, true);
  const denied = await readReportMedia({ content: '', embeds: [], attachments: new Map([['bad', { ...attachment('motion.mp4', 'video/mp4'), url: 'https://example.com/motion.mp4', proxyURL: 'https://example.com/motion.mp4' }]]) }, true);
  assert.equal(denied.images.length, 0);
  assert.equal(denied.incomplete, true);
  const unavailable = await readReportMedia(message(attachment('missing.gif', 'image/gif')), true);
  assert.equal(unavailable.images.length, 0);
  assert.equal(unavailable.incomplete, true);
  assert.doesNotMatch(describeReportMedia(unavailable), /抽出済み/);
  console.log('[PASS] bounded GIF/video frame extraction and host rejection');
} finally {
  globalThis.fetch = savedFetch;
  rmSync(dir, { recursive: true, force: true });
}
