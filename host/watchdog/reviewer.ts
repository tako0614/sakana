import { execFileSync, fork } from 'node:child_process';
import { chmodSync, chownSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PhysicsAiClient } from '../physics/ai.js';
import { PhysicsAiError } from '../physics/ai-providers.js';
import { fetchElectorate } from './electorate.js';
import type { IndependentReviewer, ReviewEvidence } from './review-contract.js';
import type { Reply, Request, ReviewMessage, ReviewStart } from './review-worker.js';

export interface ReviewerConfig {
  repoDir: string;
  uid?: number;
  gid?: number;
  polityDbPath: string;
  archiveDbPath: string;
  guildIds: readonly string[];
  discordToken: string;
  /** Trusted host dependency, never an RPC parameter. */
  electorate?: typeof fetchElectorate;
}

// Provider and Discord credentials remain in the parent.
async function broker(body: Request, id: number, guild: string, save: Parameters<IndependentReviewer>[1]): Promise<Reply> {
  if (body.op === 'checkpoint') {
    await save(body.progress);
    return { id, ok: true };
  }
  if (!Number.isFinite(body.spent) || body.spent < 0 || body.req?.guildId !== guild) throw new Error('Invalid review scope');
  const { role, domain } = body.req;
  const isCourt = role === 'constitutional_patch_review' && domain === 'governance';
  const isImpact = role === 'ballot_impact_brief' && domain === 'democracy';
  const isPerson = domain === 'democracy' && (body.op === 'decide'
    ? ['citizen_ballot_jev', 'citizen_ballot_jev_b'] : ['citizen_slot_eval', 'citizen_slot_eval_b']).includes(role);
  if (!isPerson && (body.op !== 'complete' || !(isCourt || isImpact))) throw new Error('Invalid review operation');
  const spend: NonNullable<Reply['spend']> = [];
  const client = new PhysicsAiClient({ storage: {
    getDailyNonOpenAiSpendUsd: () => body.spent, recordAiSpend: entry => spend.push(entry),
  } });
  try {
    const data = body.op === 'decide' ? await client.decide(body.req) : await client.complete({ ...body.req, strictCanonical: true });
    return { id, ok: true, data, spend };
  } catch (error) {
    if (isPerson && error instanceof PhysicsAiError && error.status === 429) {
      return { id, ok: false, spend, rateLimitedMs: error.retryAfterMs };
    }
    return { id, ok: false, spend };
  }
}

function runChild(config: ReviewerConfig, root: string, input: ReviewStart, save: Parameters<IndependentReviewer>[1]) {
  const dir = join(root, input.op);
  mkdirSync(dir, { mode: 0o700 });
  const privileged = process.getuid?.() === 0;
  if (privileged) {
    if (!config.uid || !config.gid) throw new Error('Unprivileged review user required');
    chownSync(dir, config.uid, config.gid);
  }
  const env: NodeJS.ProcessEnv = {
    PATH: '/usr/local/bin:/usr/bin:/bin', TMPDIR: dir, HOME: dir, TSX_DISABLE_CACHE: '1',
    ARCHIVE_DB_PATH: ':memory:', DATABASE_PATH: ':memory:', POLITY_DB_PATH: ':memory:',
  };
  // Nested review tests run inside the parent's existing Bubblewrap jail.
  // runCandidate also requires its read-only mount before using that jail.
  if (process.env.SAKANA_IN_CANDIDATE_JAIL === '1') env.SAKANA_IN_CANDIDATE_JAIL = '1';
  for (const key of ['POLITY_COURT_CHANNEL_ID', 'POLITY_INTERNAL_CHANNEL_ID', 'POLITY_PARLIAMENT_CHANNEL_ID']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const worker = join(root, 'source', 'host', 'watchdog', 'review-worker.ts');
  const child = fork(worker, [], {
    execPath: process.execPath, cwd: dir, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: ['--import', join(config.repoDir, 'node_modules/tsx/dist/loader.mjs')],
    ...(privileged ? { uid: config.uid, gid: config.gid } : {}),
  });
  return new Promise<ReviewEvidence | { ok: boolean; summary: string }>((done, fail) => {
    let result: ReviewEvidence | { ok: boolean; summary: string } | undefined;
    let failure: Error | undefined;
    const stop = (error: Error) => { failure ??= error; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop(new Error('Review worker timeout')), 25 * 60_000);
    child.once('error', error => { clearTimeout(timer); fail(error); });
    child.once('exit', code => {
      clearTimeout(timer);
      if (failure || code !== 0 || !result) fail(failure ?? new Error('Review worker interrupted'));
      else done(result);
    });
    child.on('message', (msg: ReviewMessage) => {
      if (msg.op === 'failed') { stop(new Error('Independent review failed: ' + msg.reason)); return; }
      if (msg.op === 'done') { result = msg.result; return; }
      if (input.op !== 'assess' || input.job.verifyOnly || result) {
        stop(new Error('Worker has no broker permissions')); return;
      }
      void broker(msg, msg.id, input.job.binding.guildId, save).then(response => {
        if (child.connected) child.send(response, err => { if (err) stop(err); });
      }).catch(stop);
    });
    child.send(input, err => { if (err) stop(err); });
  });
}

/** Load H_old from the trusted object store independently of the draft. */
export function createIndependentReviewer(config: ReviewerConfig): IndependentReviewer {
  return async (job, save) => {
    const { guildId, baseCommit, candidateCommit } = job.binding;
    if (!config.guildIds.includes(guildId)) throw new Error('Unconfigured review guild');
    const repoDir = resolve(config.repoDir);
    const root = mkdtempSync(join(tmpdir(), 'sakana-review-'));
    const sourceDir = join(root, 'source');
    try {
      const archive = join(root, 'base.tar');
      mkdirSync(sourceDir);
      const opts = { cwd: repoDir, stdio: 'pipe' as const, timeout: 30_000,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', GIT_NO_REPLACE_OBJECTS: '1', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } };
      execFileSync('git', ['archive', '--format=tar', '--output=' + archive, baseCommit], opts);
      execFileSync('tar', ['--no-same-owner', '-xf', archive, '-C', sourceDir], opts);
      rmSync(archive);
      symlinkSync(join(repoDir, 'node_modules'), join(sourceDir, 'node_modules'));
      chmodSync(root, 0o711);
      let checked = { ok: true, summary: '' };
      if (!job.verifyOnly) {
        const result = await runChild(config, root, { op: 'tests', repoDir,
          options: { baseCommit, candidateCommit, changedFiles: job.changedFiles } }, save);
        if (!('ok' in result)) throw new Error('Invalid test result');
        if (!result.ok) return { testPassed: false, testSummary: result.summary, courtApproved: false, courtNotes: '' };
        checked = result;
      }
      const electorate = await (config.electorate ?? fetchElectorate)(guildId, config.discordToken);
      const result = await runChild(config, root, {
        op: 'assess', job, repoDir, sourceDir, checked, supportsFlex: true,
        channels: electorate.publicChannelIds, members: electorate.memberIds,
        polityDbPath: resolve(config.polityDbPath), archiveDbPath: resolve(config.archiveDbPath),
      }, save);
      if ('ok' in result) throw new Error('Invalid assessment result');
      return result;
    } finally { rmSync(root, { recursive: true, force: true }); }
  };
}
