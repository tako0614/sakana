import { spawn } from 'node:child_process';
import type { Message } from 'discord.js';

const MAX_IMAGES = 3;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_MOTION_BYTES = 8 * 1024 * 1024;
const MAX_FRAME_BYTES = 6 * 1024 * 1024;
const MOTION_TIMEOUT_MS = 5_000;
const FFMPEG = process.env.REPORT_MEDIA_FFMPEG || 'ffmpeg';

function discordMediaUrl(value: string): URL | null {
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
  if (url.hostname === 'cdn.discordapp.com' || url.hostname === 'media.discordapp.net') {
    if (!/^\/attachments\/\d+\/\d+\/[^/]+$/i.test(url.pathname)) return null;
  } else if (!/^images-ext-\d{1,2}\.discordapp\.net$/.test(url.hostname) || !url.pathname.startsWith('/external/')) {
    return null;
  }
  url.hash = '';
  for (const key of [...url.searchParams.keys()]) {
    if (!['ex', 'is', 'hm'].includes(key)) url.searchParams.delete(key);
  }
  return url;
}

function discordPreview(value: string, gif: boolean): URL | null {
  const url = discordMediaUrl(value);
  if (!url) return null;
  if (url.hostname === 'cdn.discordapp.com') url.hostname = 'media.discordapp.net';
  url.searchParams.set('width', '1024');
  url.searchParams.set('format', gif ? 'png' : 'webp');
  url.searchParams.set('animated', 'false');
  return url;
}

async function readBoundedResponse(url: URL, types: readonly string[], limit: number): Promise<{ mime: string; bytes: Buffer }> {
  const res = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(6000) });
  const mime = res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  if (Number(res.headers.get('content-length')) > limit) {
    await res.body?.cancel();
    throw new Error('Discord media too large');
  }
  if (!res.ok || !res.body || !mime || !types.includes(mime)) {
    await res.body?.cancel();
    throw new Error('Discord media unavailable');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > limit) { await res.body.cancel(); throw new Error('Discord media too large'); }
    chunks.push(chunk);
  }
  return { mime, bytes: Buffer.concat(chunks) };
}

function isImageSignature(mime: string, bytes: Buffer): boolean {
  return mime === 'image/png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
    : mime === 'image/jpeg' ? bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
    : bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP';
}

async function loadPreview(url: URL): Promise<string> {
  const { mime, bytes } = await readBoundedResponse(url, ['image/png', 'image/jpeg', 'image/webp'], MAX_BYTES);
  if (!isImageSignature(mime, bytes)) throw new Error('Invalid image signature');
  return `data:${mime};base64,${bytes.toString('base64')}`;
}

function validMotionSignature(mime: string, bytes: Buffer): boolean {
  if (mime === 'image/gif') return bytes.subarray(0, 4).toString() === 'GIF8';
  if (mime === 'video/mp4' || mime === 'video/quicktime') return bytes.subarray(4, 8).toString() === 'ftyp';
  if (mime === 'video/webm') return bytes.subarray(0, 4).toString('hex') === '1a45dfa3';
  return false;
}

function splitJpegs(bytes: Buffer): Buffer[] {
  const frames: Buffer[] = [];
  let start = -1;
  for (let i = 0; i + 1 < bytes.length; i++) {
    if (start < 0 && bytes[i] === 0xff && bytes[i + 1] === 0xd8) start = i;
    else if (start >= 0 && bytes[i] === 0xff && bytes[i + 1] === 0xd9) {
      frames.push(bytes.subarray(start, i + 2));
      start = -1;
      if (frames.length >= MAX_IMAGES) break;
    }
  }
  return frames;
}

async function extractFrames(bytes: Buffer, mime: string): Promise<string[]> {
  return await new Promise(resolve => {
    let child;
    try {
      const format = mime === 'image/gif' ? 'gif' : mime === 'video/webm' ? 'matroska' : 'mov';
      child = spawn(FFMPEG, [
        '-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'pipe',
        '-max_alloc', '16777216', '-probesize', '1048576', '-analyzeduration', '1000000',
        '-threads', '1', '-filter_threads', '1', '-f', format, '-i', 'pipe:0', '-an', '-sn', '-dn', '-t', '12',
        '-vf', 'fps=1,scale=512:512:force_original_aspect_ratio=decrease',
        '-frames:v', String(MAX_IMAGES), '-c:v', 'mjpeg', '-f', 'mjpeg', 'pipe:1',
      ], {
        stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
        env: { PATH: process.env.PATH || '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
      });
    } catch { resolve([]); return; }
    const output: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (frames: string[]) => { if (!done) { done = true; clearTimeout(timer); resolve(frames); } };
    const timer = setTimeout(() => { child.kill('SIGKILL'); finish([]); }, MOTION_TIMEOUT_MS);
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FRAME_BYTES) { child.kill('SIGKILL'); finish([]); return; }
      output.push(chunk);
    });
    child.on('error', () => finish([]));
    child.on('close', code => {
      if (code !== 0) { finish([]); return; }
      const frames = splitJpegs(Buffer.concat(output)).slice(0, MAX_IMAGES);
      finish(frames.map(frame => `data:image/jpeg;base64,${frame.toString('base64')}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(bytes);
  });
}

function motionType(path: string, declared?: string): string | null {
  if (declared === 'image/gif' || /\.gif$/i.test(path)) return 'image/gif';
  if (declared === 'video/mp4' || /\.mp4$/i.test(path)) return 'video/mp4';
  if (declared === 'video/webm' || /\.webm$/i.test(path)) return 'video/webm';
  if (declared === 'video/quicktime' || /\.mov$/i.test(path)) return 'video/quicktime';
  return null;
}

export async function readReportMedia(message: Message, visionEnabled: boolean) {
  const urls = new Map<string, { sources: URL[]; previews: URL[]; motionMime: string | null }>();
  let incomplete = false;
  let animated = false;
  let gifFrames = 0;
  let videoFrames = 0;
  const failureCodes = new Set<string>();
  const add = (source?: string | null, knownMotionMime?: string | null, fallback?: string | null) => {
    const mediaUrl = source ? discordMediaUrl(source) : null;
    const fallbackUrl = fallback ? discordMediaUrl(fallback) : null;
    if (!mediaUrl && !fallbackUrl) { incomplete = true; failureCodes.add('unsupported_or_unapproved_media'); return; }
    const selected = mediaUrl ?? fallbackUrl!;
    const mime = knownMotionMime || motionType(selected.pathname);
    animated ||= mime === 'image/gif';
    const key = selected.href;
    const entry = urls.get(key) ?? { sources: [], previews: [], motionMime: mime };
    for (const candidate of [mediaUrl, fallbackUrl]) {
      if (candidate && !entry.sources.some(existing => existing.href === candidate.href)) entry.sources.push(candidate);
      if (candidate && !mime && !entry.previews.some(existing => existing.href === candidate.href)) entry.previews.push(candidate);
      const preview = candidate && (!mime || mime === 'image/gif') ? discordPreview(candidate.href, mime === 'image/gif') : null;
      if (preview && !entry.previews.some(existing => existing.href === preview.href)) entry.previews.push(preview);
    }
    urls.set(key, entry);
  };
  for (const item of message.attachments?.values?.() ?? []) {
    const mime = item.contentType?.split(';')[0]?.toLowerCase();
    const motion = motionType(item.name ?? '', mime);
    if (motion) add(item.proxyURL || item.url, motion, item.url);
    else if (mime?.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(item.name ?? '')) add(item.proxyURL || item.url, null, item.url);
    else { incomplete = true; failureCodes.add('unsupported_or_unapproved_media'); }
  }
  if ((message.attachments?.size ?? 0) > 0 && !urls.size) incomplete = true;
  for (const embed of message.embeds ?? []) {
    if (embed.image) add(embed.image.proxyURL || embed.image.url, null, embed.image.url);
    else if (embed.data?.type === 'gifv') {
      const video = embed.data.video as { url?: string; proxy_url?: string } | undefined;
      const videoUrl = video?.proxy_url || video?.url;
      if (videoUrl) add(videoUrl, 'video/mp4', video?.url);
      else if (embed.thumbnail) add(embed.thumbnail.proxyURL || embed.thumbnail.url, 'image/gif', embed.thumbnail.url);
      else incomplete = true;
    } else if (embed.thumbnail && embed.data?.type === 'image') {
      add(embed.thumbnail.proxyURL || embed.thumbnail.url, null, embed.thumbnail.url);
    }
  }
  for (const link of (message.content ?? '').match(/https?:\/\/[^\s<>]+/gi) ?? []) {
    if (/\.(png|jpe?g|webp|gif|mp4|webm|mov)(?:[?#]|$)/i.test(link)) add(link);
  }
  const images: string[] = [];
  if (visionEnabled) {
    const allEntries = [...urls.values()];
    const entries = allEntries.slice(0, MAX_IMAGES);
    if (allEntries.length > MAX_IMAGES) failureCodes.add('media_limit_exceeded');
    for (const entry of entries) {
      if (images.length >= MAX_IMAGES) { incomplete = true; break; }
      try {
        if (entry.motionMime) {
          let loaded: { mime: string; bytes: Buffer } | null = null;
          for (const source of entry.sources) {
            try { loaded = await readBoundedResponse(source, [entry.motionMime], MAX_MOTION_BYTES); break; } catch { /* try the other approved Discord URL */ }
          }
          if (!loaded) { failureCodes.add('media_fetch_failed'); throw new Error('Discord media unavailable'); }
          const { mime, bytes } = loaded;
          if (!validMotionSignature(mime, bytes)) { failureCodes.add('invalid_media_signature'); throw new Error('Invalid motion signature'); }
          const frames = await extractFrames(bytes, mime);
          if (!frames.length) { failureCodes.add('frame_extraction_failed'); throw new Error('No frames'); }
          const accepted = frames.slice(0, entries.length > 1 ? 1 : MAX_IMAGES - images.length);
          images.push(...accepted);
          if (mime === 'image/gif') gifFrames += accepted.length;
          else videoFrames += accepted.length;
        } else if (entry.previews.length) {
          let loaded: string | null = null;
          const failures = new Set<string>();
          for (const preview of entry.previews) {
            try { loaded = await loadPreview(preview); break; }
            catch (error) {
              const reason = error instanceof Error ? error.message : '';
              failures.add(reason === 'Discord media too large' ? 'media_too_large'
                : reason === 'Invalid image signature' ? 'invalid_media_signature' : 'media_fetch_failed');
            }
          }
          if (loaded) images.push(loaded);
          else { for (const code of failures) failureCodes.add(code); incomplete = true; }
        } else incomplete = true;
      } catch {
        // The Discord proxy can still supply a static GIF preview when decoding is unavailable.
        if (entry.motionMime === 'image/gif' && entry.previews.length) {
          let still: string | null = null;
          for (const preview of entry.previews) { still = await loadPreview(preview).catch(() => null); if (still) break; }
          if (still) { images.push(still); continue; }
        }
        incomplete = true;
      }
    }
  }
  if (!visionEnabled && urls.size) failureCodes.add('vision_unavailable');
  return { images, animated, gifFrames, videoFrames, incomplete: incomplete || images.length < urls.size, failureCodes: [...failureCodes] };
}

export const REPORT_MEDIA_MARKER = '【通報画像】';
export function describeReportMedia(media?: Awaited<ReturnType<typeof readReportMedia>>): string {
  if (!media || (!media.images.length && !media.incomplete)) return '';
  return REPORT_MEDIA_MARKER + [
    `確認用画像${media.images.length}枚`,
    media.animated ? (media.gifFrames > 1 ? 'GIFの複数時点から確認用フレームを抽出済み' : 'GIFの動きは未確認') : '',
    media.videoFrames ? '動画から代表フレームを抽出済み' : '',
    media.animated || media.videoFrames ? '静止画のみ。連続した動きや音声は未確認' : '',
    media.incomplete ? '取得またはフレーム抽出ができなかった添付あり。内容は未確認' : '',
  ].filter(Boolean).join('。');
}
