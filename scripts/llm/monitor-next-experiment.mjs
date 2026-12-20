// Recover one pinned private run. Browser outages are retried; the completed
// Output manifest, not notebook display errors, is the training authority.
import fs from 'node:fs/promises';
import {createReadStream} from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn} from 'node:child_process';
import {downloadOutput} from './kaggle-output-download.mjs';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
export function inspect(text, platformStatus) {
  const platformTerminal = ['COMPLETE', 'ERROR', 'CANCEL_ACKNOWLEDGED'].includes(platformStatus);
  const markers = [...text.matchAll(/NEXT_RUN_SAVED\s+(\{[^\n]+\})/g)];
  if (markers.length) {
    try { return {terminal: true, saved: JSON.parse(markers.at(-1)[1])}; } catch {}
  }
  if (/NEXT_RUN_FAILED |NOTEBOOK_CONTROLLER_FAILED/.test(text)) return {terminal: true, failure: true};
  const steps = [...text.matchAll(/step\s+(\d+)\/(\d+)\s+loss\s+([\d.]+)[^\n]*target_tokens=(\d+)/g)];
  const last = steps.at(-1);
  if (last && Number(last[2]) <= 204) return {
    terminal: platformTerminal, phase_hint: text.includes('BENCH_FINITE_STATE_READY') ? 'baseline_evaluation' : 'benchmarking',
    benchmark_step: Number(last[1]), supervised_tokens: null,
  };
  return {terminal: platformTerminal ||
      /second run - (successful|error)/i.test(text),
    phase_hint: last ? 'training_or_evaluating' : 'starting_or_waiting_for_logs',
    step: last ? Number(last[1]) : null, last_batch_loss: last ? Number(last[3]) : null,
    supervised_tokens: last ? Number(last[4]) : null};
}
export function validateManifest(value, expected) {
  if (value.plan_sha256 !== expected) throw Error('Pinned plan mismatch');
  const cp = value.latest_checkpoint;
  if (!cp || !/^next-run\/(foundation|persona)\/(latest|ckpt-[et]\d+)\.pt$/.test(cp.path) ||
      !/^[a-f0-9]{64}$/.test(cp.sha256) || !Number.isSafeInteger(cp.bytes) || cp.bytes < 1) {
    throw Error('Missing or invalid checkpoint identity');
  }
  return cp;
}
async function sha(file) {
  const h = crypto.createHash('sha256');
  for await (const b of createReadStream(file)) h.update(b);
  return h.digest('hex');
}
async function cdp(url, method, params) {
  const ws = new WebSocket(url);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.close(); reject(Error(`Browser timeout: ${method}`)); }, 20000);
    ws.onopen = () => ws.send(JSON.stringify({id: 1, method, params}));
    ws.onerror = () => { clearTimeout(timer); ws.close(); reject(Error('Browser unavailable')); };
    ws.onmessage = e => {
      const r = JSON.parse(e.data);
      if (r.id !== 1) return;
      clearTimeout(timer); ws.close();
      if (r.error || r.result?.exceptionDetails) reject(Error(`Browser command failed: ${method}`));
      else resolve(r.result);
    };
  });
}
async function json(url) {
  const response = await fetch(url, {signal: AbortSignal.timeout(8000)});
  if (!response.ok) throw Error('Browser discovery unavailable');
  return response.json();
}

export async function main(config) {
  const directory = path.resolve(config.directory);
  await fs.mkdir(directory, {recursive: true, mode: 0o700});
  const lock = path.join(directory, 'monitor.lock');
  await fs.writeFile(lock, `${process.pid}\n`, {flag: 'wx', mode: 0o600});
  let target, failures = 0;
  const status = async (phase, extra = {}) => {
    const value = {phase, version: config.version, time: new Date().toISOString(), adopted: false, ...extra};
    await fs.writeFile(path.join(directory, 'status.tmp'), JSON.stringify(value, null, 2) + '\n', {mode: 0o600});
    await fs.rename(path.join(directory, 'status.tmp'), path.join(directory, 'status.json'));
    console.log(JSON.stringify(value));
  };
  const logUrl = `https://www.kaggle.com/code/shoutatomi/evex-6-luna/log?scriptVersionId=${config.version}`;
  const artifact = async (relativePath, localName) => {
    const destination = path.join(directory, localName);
    try { await fs.access(destination); return destination; } catch {}
    for (let attempt = 1; attempt <= 12; attempt++) {
      try {
        await downloadOutput({version: config.version, relativePath, destination, timeoutMs: 600000});
        return destination;
      } catch {
        await status('retrying_output_download', {file: relativePath, attempt});
        if (attempt === 12) throw Error(`Output unavailable: ${relativePath}`);
        await delay(60000);
      }
    }
  };
  try {
    const deadline = Date.now() + 24 * 3600000;
    let terminal = false;
    while (Date.now() < deadline) {
      try {
        const pages = await json('http://127.0.0.1:9222/json/list');
        let page = pages.find(p => p.id === target && p.type === 'page');
        if (!page) {
          // A visible background tab can be rediscovered/recreated after Chrome
          // cleanup; unlike a session-owned hidden target it does not disappear
          // on a transient websocket disconnect.
          page = pages.find(p => p.type === 'page' && p.url === logUrl);
          if (!page) {
            const browser = await json('http://127.0.0.1:9222/json/version');
            target = (await cdp(browser.webSocketDebuggerUrl, 'Target.createTarget', {url: logUrl, background: true})).targetId;
            await status('opening_pinned_log');
            await delay(30000);
            continue;
          }
          target = page.id;
        }
        const result = await cdp(page.webSocketDebuggerUrl, 'Runtime.evaluate', {
          expression: `(async () => {
            const view = {url: location.href, text: document.body?.innerText ?? ''};
            if (location.hostname !== 'www.kaggle.com') return view;
            const headers = {'content-type': 'application/json', 'x-xsrf-token':
              decodeURIComponent(document.cookie.split('; ').find(x => x.startsWith('XSRF-TOKEN='))?.split('=').slice(1).join('=') || '')};
            try {
              const response = await fetch('/api/i/kernels.LegacyKernelsService/GetKernelViewModel', {
                method: 'POST', headers, signal: AbortSignal.timeout(8000),
                body: JSON.stringify({authorUserName: 'shoutatomi', kernelSlug: 'evex-6-luna',
                  kernelVersionId: ${Number(config.version)}, tab: 'log'})});
              if (response.ok) {
                const value = await response.json(), run = value.kernelRun;
                if (run?.id === ${Number(config.version)}) view.platform_status = run.status;
              }
            } catch {}
            return view;
          })()`,
          returnByValue: true, awaitPromise: true, timeout: 15000});
        const view = result.result.value;
        const url = new URL(view.url);
        if (url.hostname !== 'www.kaggle.com' || url.searchParams.get('scriptVersionId') !== String(config.version)) {
          await status('browser_login_or_pinned_page_required');
          target = null;
          await delay(60000);
          continue;
        }
        const progress = inspect(view.text, view.platform_status);
        failures = 0;
        await fs.writeFile(path.join(directory, 'latest-log.private.txt'), view.text, {mode: 0o600});
        await status(progress.terminal ? 'recovering_saved_output' : progress.phase_hint,
          {...progress, platform_status: view.platform_status ?? null});
        if (progress.terminal) { terminal = true; break; }
        await cdp(page.webSocketDebuggerUrl, 'Page.reload', {});
      } catch {
        failures++;
        await status('browser_retry_training_status_unknown', {consecutive_browser_errors: failures});
        if (failures >= 3) target = null;
      }
      await delay(60000);
    }
    if (!terminal) throw Error('Monitoring deadline reached; training status must be refreshed');
    const manifestFile = await artifact('next-run/run-manifest.json', 'run-manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestFile, 'utf8'));
    const cp = validateManifest(manifest, config.plan_sha256);
    const checkpoint = await artifact(cp.path, 'selected-full-state.pt');
    if (await sha(checkpoint) !== cp.sha256 || (await fs.stat(checkpoint)).size !== cp.bytes) {
      throw Error('Downloaded checkpoint hash/size mismatch');
    }
    await new Promise((resolve, reject) => {
      const child = spawn(config.python, [config.verifier, '--checkpoint', checkpoint,
        '--plan', config.plan, '--out', path.join(directory, 'checkpoint-verification.json')], {
        cwd: config.workspace, stdio: 'inherit', env: {...process.env, OMP_NUM_THREADS: '4', MKL_NUM_THREADS: '4'}});
      child.on('error', reject);
      child.on('exit', code => code === 0 ? resolve() : reject(Error('Full-state verification failed')));
    });
    if (manifest.status !== 'boundary_complete_AI_review_pending') {
      await status('saved_checkpoint_recovered_stage_incomplete', {manifest_status: manifest.status, checkpoint_sha256: cp.sha256});
      return;
    }
    for (const when of ['before', 'after']) for (const name of ['metrics.json', 'samples.private.jsonl']) {
      await artifact(`next-run/${manifest.stage}-${when}/${name}`, `${when}-${name}`);
    }
    const before = (await fs.readFile(path.join(directory, 'before-samples.private.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    const after = (await fs.readFile(path.join(directory, 'after-samples.private.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
    if (before.length !== after.length) throw Error('Unpaired generation count');
    const blind = [], key = {};
    for (let i = 0; i < before.length; i++) {
      const a = before[i], b = after[i];
      for (const field of ['id', 'seed', 'persona', 'prefix']) if (a[field] !== b[field]) throw Error('Unpaired generation identity');
      // Vary the hidden order per run; a previously opened A/B key must not
      // reveal the order for every later comparison on the same contexts.
      const order = crypto.createHash('sha256').update(`luna-next-blind:${config.version}:${cp.sha256}:${i}`).digest()[0] % 2;
      const names = order ? ['after', 'before'] : ['before', 'after'];
      const cases = {before: a.response, after: b.response};
      const id = `case-${String(i).padStart(3, '0')}`;
      blind.push({id, persona: a.persona, prefix: a.prefix, candidates: {A: cases[names[0]], B: cases[names[1]]}});
      key[id] = {A: names[0], B: names[1]};
    }
    await fs.writeFile(path.join(directory, 'blind-review.private.jsonl'), blind.map(r => JSON.stringify(r)).join('\n') + '\n', {mode: 0o600});
    await fs.writeFile(path.join(directory, 'blind-key.private.json'), JSON.stringify(key, null, 2) + '\n', {mode: 0o600});
    await status('checkpoint_verified_AI_comparison_ready', {checkpoint_sha256: cp.sha256, cases: blind.length,
      supervised_tokens: manifest.supervised_tokens, next_action: 'AI compare outputs, record receipt, then resume authorized plan'});
  } catch (error) {
    await status('monitor_needs_recovery', {error: error.message});
    throw error;
  } finally {
    await fs.unlink(lock).catch(() => {});
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main(JSON.parse(await fs.readFile(process.argv[2], 'utf8')));
}
