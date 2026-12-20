// Download an explicitly selected private Kaggle Output through the user's
// already-authenticated local browser. No cookies or signed URLs are logged.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export async function downloadOutput({ version, relativePath, destination, timeoutMs = 180000 }) {
  if (!/^\d+$/.test(String(version)) || relativePath.startsWith('/') ||
      relativePath.split('/').some(p => !p || p === '.' || p === '..')) {
    throw new Error('Invalid pinned output identity');
  }
  destination = path.resolve(destination);
  await fs.mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  try { await fs.stat(destination); throw new Error('Destination already exists'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const temporary = await fs.mkdtemp(path.join(path.dirname(destination), '.browser-download-'));
  const metadata = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  const ws = new WebSocket(metadata.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let sequence = 0, targetId, guid, frameId, timer, rejectDownload, completed = false;
  const pending = new Map();
  const call = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000);
    pending.set(id, { resolve, reject, timeout });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  let resolveDownload;
  const downloaded = new Promise((resolve, reject) => { resolveDownload = resolve; rejectDownload = reject; });
  // Attach a handler immediately: an early browser error must not be unhandled.
  downloaded.catch(() => {});
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      const item = pending.get(message.id);
      pending.delete(message.id); clearTimeout(item.timeout);
      if (message.error) item.reject(new Error(`CDP command failed: ${message.error.code}`));
      else item.resolve(message.result);
    } else if (message.method === 'Browser.downloadWillBegin' && message.params.frameId === frameId) {
      guid = message.params.guid;
    } else if (message.method === 'Browser.downloadProgress' && message.params.guid === guid) {
      if (message.params.state === 'completed') { completed = true; resolveDownload(); }
      if (message.params.state === 'canceled') rejectDownload(new Error('Pinned output download was canceled'));
    }
  };
  try {
    ({ targetId } = await call('Target.createTarget', { url: 'about:blank', background: true }));
    const { sessionId } = await call('Target.attachToTarget', { targetId, flatten: true });
    const { frameTree } = await call('Page.getFrameTree', {}, sessionId);
    frameId = frameTree.frame.id;
    await call('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: temporary, eventsEnabled: true });
    const url = new URL(`https://www.kaggle.com/code/out/${version}`);
    url.searchParams.set('path', relativePath);
    timer = setTimeout(() => rejectDownload(new Error('Pinned output download timed out')), timeoutMs);
    await call('Page.navigate', { url: url.href }, sessionId);
    if (/\.jsonl?$/.test(relativePath)) {
      // JSON Outputs are often rendered inline instead of emitting download
      // events. Accept only the expected GCS object, never a login/error page.
      const expectedPath = `/kaggle-script-versions/${version}/output/${relativePath}`;
      for (let attempt = 0; attempt < 60; attempt++) {
        const result = await call('Runtime.evaluate', {
          expression: `location.origin === 'https://storage.googleapis.com' && decodeURIComponent(location.pathname) === ${JSON.stringify(expectedPath)} ? document.body?.innerText : null`,
          returnByValue: true,
        }, sessionId);
        const body = result.result?.value;
        if (body) {
          try {
            if (relativePath.endsWith('.jsonl')) {
              for (const line of body.trim().split('\n')) JSON.parse(line);
            } else JSON.parse(body);
          }
          catch { await new Promise(resolve => setTimeout(resolve, 500)); continue; }
          await fs.writeFile(destination, body, { mode: 0o600, flag: 'wx' });
          return { version: String(version), relativePath, destination, bytes: Buffer.byteLength(body) };
        }
        await new Promise(resolve => setTimeout(resolve, 500));
      }
      throw new Error('Pinned JSON output did not become available');
    }
    await downloaded;
    const source = path.join(temporary, guid);
    await fs.chmod(source, 0o600);
    await fs.link(source, destination); // Refuse overwriting an existing artifact.
    await fs.unlink(source);
    return { version: String(version), relativePath, destination, bytes: (await fs.stat(destination)).size };
  } finally {
    clearTimeout(timer);
    if (guid && !completed) await call('Browser.cancelDownload', { guid }).catch(() => {});
    await call('Browser.setDownloadBehavior', { behavior: 'default', eventsEnabled: false }).catch(() => {});
    if (targetId) await call('Target.closeTarget', { targetId }).catch(() => {});
    for (const item of pending.values()) clearTimeout(item.timeout);
    ws.close();
    // Other browser downloads could have arrived during this brief window;
    // never delete nonempty directories or files that do not belong to us.
    await fs.rmdir(temporary).catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [version, relativePath, destination] = process.argv.slice(2);
  if (!version || !relativePath || !destination) {
    throw new Error('Usage: node kaggle-output-download.mjs VERSION RELATIVE_PATH DESTINATION');
  }
  console.log(JSON.stringify(await downloadOutput({ version, relativePath, destination })));
}
