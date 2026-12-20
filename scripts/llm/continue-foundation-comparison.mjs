// Monitor one pinned foundation-extension run, verify the selected checkpoint,
// and compare it locally with preserved v13 FT. No training, adoption or publishing
// is performed by this monitor; the Kaggle notebook owns PT and SFT execution.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { downloadOutput } from './kaggle-output-download.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const config = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const directory = path.resolve(config.checkpoint_directory);
await fs.mkdir(directory, { recursive: true, mode: 0o700 });
const statusFile = path.resolve(config.status_file);
const lockFile = `${statusFile}.lock`;
await fs.writeFile(lockFile, String(process.pid) + '\n', { flag: 'wx', mode: 0o600 });
async function status(phase, extra = {}) {
  const record = { phase, script_version: config.version, monitor_target: monitorId,
                   time: new Date().toISOString(), ...extra };
  await fs.writeFile(`${statusFile}.tmp`, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 });
  await fs.rename(`${statusFile}.tmp`, statusFile);
  console.log(JSON.stringify(record));
}
async function digest(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}
async function verifyPackage() {
  for (const [filename, checksum] of Object.entries(config.package_hashes)) {
    if (await digest(filename) !== checksum) throw new Error(`Frozen comparison package changed: ${path.basename(filename)}`);
  }
}
let browser, browserSequence = 0, monitorSession;
const browserPending = new Map();
async function connectBrowser() {
  const metadata = await (await fetch('http://127.0.0.1:9222/json/version')).json();
  browser = new WebSocket(metadata.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { browser.onopen = resolve; browser.onerror = reject; });
  browser.onmessage = event => {
    const value = JSON.parse(event.data), item = browserPending.get(value.id);
    if (!item) return;
    clearTimeout(item.timer); browserPending.delete(value.id);
    if (value.error || value.result?.exceptionDetails) item.reject(new Error(`Monitor command failed: ${item.method}`));
    else item.resolve(value.result);
  };
}
async function rpc(targetId, method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++browserSequence;
    const timer = setTimeout(() => { browserPending.delete(id); reject(new Error(`Monitor command timed out: ${method}`)); }, 15000);
    browserPending.set(id, { resolve, reject, timer, method });
    browser.send(JSON.stringify({ id, method, params,
      ...(targetId && !method.startsWith('Target.') ? { sessionId: monitorSession } : {}) }));
  });
}
async function runPython(arguments_) {
  await verifyPackage();
  await new Promise((resolve, reject) => {
    const child = spawn(path.resolve(config.python), arguments_, {
      cwd: path.resolve(config.workspace), stdio: 'inherit',
      env: { ...process.env, OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4' },
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`Comparison child exited: ${code ?? signal}`)));
  });
}

let monitorId;
try {
  await verifyPackage();
  await connectBrowser();
  // A session-owned hidden target survives ordinary tab cleanup, and does not
  // navigate or focus any user tab. Authentication still comes from the browser.
  const created = await rpc(null, 'Target.createTarget', { url: config.log_url, background: true, hidden: true });
  monitorId = created.targetId;
  monitorSession = (await rpc(null, 'Target.attachToTarget', { targetId: monitorId, flatten: true })).sessionId;
  let complete = false;
  let highestStep = 0;
  await delay(12000);
  const monitorDeadline = Date.now() + 24 * 3600000;
  for (let attempt = 0; Date.now() < monitorDeadline; attempt++) {
    let view;
    // Background Kaggle pages can take longer than the navigation event to
    // render logs. Wait for the data rather than repeatedly sampling a loader.
    for (let read = 0; read < 20; read++) {
      await delay(2000);
      const result = await rpc(monitorId, 'Runtime.evaluate', {
        expression: 'JSON.stringify({url:location.href,text:document.body?.innerText ?? ""})', returnByValue: true,
      });
      view = JSON.parse(result.result.value);
      if (/\[(foundation|persona)\] step|EXTENSION_(TRAINING_COMPLETE|FAILED)/.test(view.text)) break;
    }
    const url = new URL(view.url);
    if (url.hostname !== 'www.kaggle.com' || url.searchParams.get('scriptVersionId') !== String(config.version)) {
      throw new Error('Pinned monitor identity changed; no training was started');
    }
    if (view.text.includes('EXTENSION_FAILED') || view.text.includes('Traceback (most recent call last)')) {
      throw new Error('Pinned foundation run failed; no comparison candidate accepted');
    }
    if (view.text.includes('EXTENSION_TRAINING_COMPLETE;')) { complete = true; break; }
    const steps = [...view.text.matchAll(/\[(foundation|persona)\] step\s+(\d+)\/(\d+)/g)];
    const current = steps.at(-1);
    if (current) highestStep = Math.max(highestStep, Number(current[2]));
    await status('waiting_for_training', { stage: current?.[1] ?? null, step: current ? Number(current[2]) : null,
                                          total_steps: current ? Number(current[3]) : null });
    // Let the large log finish loading during the interval. Reloading right
    // before inspection can repeatedly expose only the first streamed chunk.
    await rpc(monitorId, 'Page.reload', {});
    await delay(60000);
  }
  if (!complete) throw new Error('Foundation/SFT did not finish during the 24-hour monitoring window');
  await status('downloading_selected_checkpoint');
  const manifestPath = path.join(directory, 'extension-manifest.json');
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.access(manifestPath).catch(() => downloadOutput({ version: config.version,
        relativePath: 'extension-manifest.json', destination: manifestPath }));
      break;
    } catch (error) {
      if (attempt >= 9) throw error;
      await status('waiting_for_output_publication', { attempt: attempt + 1 });
      await delay(60000);
    }
  }
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.status !== 'training_complete_comparison_pending' ||
      manifest.stages?.foundation?.status !== 'complete' || manifest.stages?.persona?.status !== 'complete' ||
      manifest.plan_sha256 !== config.plan_sha256 ||
      manifest.stages.foundation.epochs !== 2 || manifest.stages.persona.epochs !== 3) {
    throw new Error('Completed extension manifest does not match the pinned plan');
  }
  const final = manifest.candidate;
  if (!final || !/^[a-f0-9]{64}$/.test(final.sha256) ||
      final.sha256 !== manifest.stages.persona.selected_checkpoint?.sha256 ||
      final.path !== manifest.stages.persona.selected_checkpoint?.path) {
    throw new Error('Selected candidate identity is missing or inconsistent');
  }
  const checkpoint = path.join(directory, 'selected-persona.pt');
  try { await fs.access(checkpoint); }
  catch { await downloadOutput({ version: config.version, relativePath: final.path, destination: checkpoint }); }
  if (await digest(checkpoint) !== final.sha256) throw new Error('Downloaded candidate checkpoint hash mismatch');
  await status('comparing_with_v13', { checkpoint_sha256: final.sha256, selected_epoch: manifest.stages.persona.selected_epoch,
                                     device: 'cpu', threads: 4, adopted: false });
  await runPython([config.evaluator, '--reference', config.reference, '--reference-sha256', config.reference_sha256,
                   '--candidate', checkpoint, '--candidate-sha256', final.sha256,
                   '--data', config.data, '--out', config.output]);
  await status('comparison_complete_AI_review_pending', { output: config.output, adopted: false });
} catch (error) {
  await status('failed', { error: error.message, adopted: false });
  process.exitCode = 1;
} finally {
  if (monitorId) await rpc(monitorId, 'Target.closeTarget', { targetId: monitorId }).catch(() => {});
  for (const item of browserPending.values()) clearTimeout(item.timer);
  browser?.close();
  await fs.unlink(lockFile).catch(() => {});
}
