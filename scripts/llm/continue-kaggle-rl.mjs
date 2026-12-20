// Read the completion of one pinned Kaggle FT run, verify its final artifact,
// then execute the frozen small RL comparison locally without consuming GPUs.
// Does not publish candidates or change any Kaggle training session.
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
    if (await digest(filename) !== checksum) throw new Error(`Frozen RL package changed: ${path.basename(filename)}`);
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
    child.on('exit', (code, signal) => code === 0 ? resolve() : reject(new Error(`RL child exited: ${code ?? signal}`)));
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
      if (/\[sft\] step|PIPELINE_(COMPLETE|FAILED|PAUSED)/.test(view.text)) break;
    }
    const url = new URL(view.url);
    if (url.hostname !== 'www.kaggle.com' || url.searchParams.get('scriptVersionId') !== String(config.version)) {
      throw new Error('Pinned monitor identity changed; no training was started');
    }
    if (view.text.includes('PIPELINE_FAILED') || view.text.includes('PIPELINE_PAUSED')) {
      throw new Error('Pinned FT run failed or paused; final RL cannot start');
    }
    if (view.text.includes('PIPELINE_COMPLETE PT 3epoch + SFT 3epoch')) { complete = true; break; }
    const steps = [...view.text.matchAll(/\[sft\] step (\d+)\/(\d+)/g)];
    const current = steps.at(-1);
    if (current) highestStep = Math.max(highestStep, Number(current[1]));
    await status('waiting_for_sft', { step: highestStep || null,
                                   total_steps: current ? Number(current[2]) : null });
    // Let the large log finish loading during the interval. Reloading right
    // before inspection can repeatedly expose only the first streamed chunk.
    await rpc(monitorId, 'Page.reload', {});
    await delay(60000);
  }
  if (!complete) throw new Error('FT did not finish during the 24-hour monitoring window');
  await status('downloading_completed_sft');
  const manifestPath = path.join(directory, 'session-manifest.json');
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.access(manifestPath).catch(() => downloadOutput({ version: config.version,
        relativePath: 'session-manifest.json', destination: manifestPath }));
      break;
    } catch (error) {
      if (attempt >= 9) throw error;
      await status('waiting_for_output_publication', { attempt: attempt + 1 });
      await delay(60000);
    }
  }
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  if (manifest.status !== 'complete' || manifest.stages?.finetune !== 'complete' ||
      manifest.stages?.pretrain !== 'complete' || manifest.runner_sha256 !== config.runner_sha256 ||
      manifest.plan_identity_sha256 !== config.plan_identity_sha256 ||
      manifest.dataset_id !== config.dataset_id || manifest.sft_total_epochs !== 3) {
    throw new Error('Completed FT manifest does not match the pinned training plan');
  }
  const final = manifest.epoch_checkpoints?.finetune?.['ckpt-e3.pt'];
  if (!final || final.stage !== 'finetune' || !/^[a-f0-9]{64}$/.test(final.sha256)) {
    throw new Error('Completed FT manifest does not contain the final epoch checkpoint');
  }
  const checkpoint = path.join(directory, 'ckpt-e3.pt');
  try { await fs.access(checkpoint); }
  catch { await downloadOutput({ version: config.version, relativePath: final.relative_path, destination: checkpoint }); }
  if (await digest(checkpoint) !== final.sha256) throw new Error('Downloaded FT checkpoint hash mismatch');
  await status('training_rl', { checkpoint_sha256: final.sha256, device: 'cpu', threads: 4,
                              provisional: false, adopted: false });
  await runPython([config.trainer, '--init', checkpoint, '--init-sha256', final.sha256,
                   '--data', config.data, '--out', config.output, '--device', 'cpu', '--threads', '4']);
  await runPython([config.evaluator, '--data', config.data, '--run', config.output]);
  await status('rl_trained_AI_review_pending', { output: config.output, adopted: false });
} catch (error) {
  await status('failed', { error: error.message, adopted: false });
  process.exitCode = 1;
} finally {
  if (monitorId) await rpc(monitorId, 'Target.closeTarget', { targetId: monitorId }).catch(() => {});
  for (const item of browserPending.values()) clearTimeout(item.timer);
  browser?.close();
  await fs.unlink(lockFile).catch(() => {});
}
