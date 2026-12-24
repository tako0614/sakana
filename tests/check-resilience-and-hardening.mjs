import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyAuditChain } from '../constitution/audit.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { ConstitutionalRuntime } from '../constitution/runtime.ts';
import { appendAuditToStorage, createHostPolityStack, syncSlashCommandsIfChanged } from '../host/boot.ts';
import { PhysicsAiClient, setPhysicsAiRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { runIsolatedConstitutionalGate } from '../host/watchdog/gate.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { WatchdogIpcClient, WatchdogIpcServer } from '../host/watchdog/ipc.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';
import { PoliceRuleEngine } from '../laws/police/rules.ts';
import { isProposalActive } from '../worker/src/polity/views.ts';
import { signSession } from '../worker/src/wiki/auth.ts';
import workerEntry from '../worker/src/index.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-obs-resilience';
const SIGNING_KEY = 'resilience-test-signing-key-0123456789abcdef0123456789abcdef';
const SESSION_SECRET = 'resilience-session-secret-0123456789abcdef';
const API_TOKEN = 'resilience-api-token';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function createSqliteD1() {
  const db = new Database(':memory:');
  db.exec(readFileSync(join(REPO_ROOT, 'worker/migrations/0009_polity_os.sql'), 'utf8'));
  db.exec(readFileSync(join(REPO_ROOT, 'worker/migrations/0010_polity_native_console.sql'), 'utf8'));
  db.exec(readFileSync(join(REPO_ROOT, 'worker/migrations/0011_autonomous_governance.sql'), 'utf8'));
  db.exec(readFileSync(join(REPO_ROOT, 'worker/migrations/0012_executive_veto.sql'), 'utf8'));
  db.exec(`CREATE TABLE IF NOT EXISTS memory_site_access (guild_id TEXT PRIMARY KEY, access TEXT NOT NULL, updated_at INTEGER NOT NULL, updated_by TEXT);`);
  const bindStmt = (sql, params = []) => {
    const ordered = [];
    const normalizedSql = sql.replace(/\?(\d+)/g, (_m, n) => {
      ordered.push(params[Number(n) - 1]);
      return '?';
    });
    const finalParams = ordered.length > 0 ? ordered : params;
    return {
      bind(...nextParams) {
        return bindStmt(sql, nextParams);
      },
      async run() {
        db.prepare(normalizedSql).run(...finalParams);
        return { success: true };
      },
      async first() {
        return db.prepare(normalizedSql).get(...finalParams) ?? null;
      },
      async all() {
        return { results: db.prepare(normalizedSql).all(...finalParams) };
      },
      _execSync() {
        db.prepare(normalizedSql).run(...finalParams);
      },
    };
  };
  return {
    db,
    prepare(sql) {
      return bindStmt(sql);
    },
    async batch(stmts) {
      const tx = db.transaction(() => {
        for (const s of stmts) s._execSync();
      });
      tx();
      return stmts.map(() => ({ success: true }));
    },
  };
}

async function main() {
  console.log('=== Verifying Full-System Resilience, Concurrency, Git Linear History, Security & Self-Healing ===');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'polity-resilience-'));
  const repoDir = join(tmpRoot, 'repo');
  const runtimeRootDir = join(tmpRoot, 'runtime');
  const prevSecret = process.env.POLITY_SIGNING_KEY;
  const prevDiscord = process.env.DISCORD_TOKEN;

  try {
    process.env.POLITY_SIGNING_KEY = 'CANARY-WATCHDOG-SECRET-MUST-NOT-LEAK';
    process.env.DISCORD_TOKEN = 'CANARY-DISCORD-TOKEN-MUST-NOT-LEAK';

    // Build synthetic git repo with real constitution/ + secret-checking health probe!
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Resilience']);
    git(repoDir, ['config', 'user.email', 'res@sakana.local']);
    cpSync(join(REPO_ROOT, 'constitution'), join(repoDir, 'constitution'), { recursive: true });
    mkdirSync(join(repoDir, 'laws/society/a'), { recursive: true });
    mkdirSync(join(repoDir, 'laws/society/b'), { recursive: true });
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repoDir, 'laws/society/a/index.ts'), 'export const a = 1;\n');
    writeFileSync(join(repoDir, 'laws/society/b/index.ts'), 'export const b = 1;\n');
    // Health probe verifies ZERO production secrets leak into verifySlotBootHealth!
    writeFileSync(
      join(repoDir, 'probe.mjs'),
      [
        "if (process.argv.includes('--health-check')) {",
        "  if (process.env.POLITY_SIGNING_KEY || process.env.DISCORD_TOKEN) {",
        "    console.error('SECRET LEAKED INTO HEALTH CHECK!');",
        "    process.exit(2);",
        "  }",
        "  console.log('health-clean');",
        "  process.exit(0);",
        "}",
        "setTimeout(() => process.exit(1), 160);",
      ].join('\n'),
    );
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'genesis']);
    execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(repoDir, 'node_modules')]);
    const genesisCommit = git(repoDir, ['rev-parse', 'HEAD']);

    const watchdog = new PolityWatchdog({
      repoDir,
      runtimeRootDir,
      signingKey: SIGNING_KEY,
      entryRelPath: 'probe.mjs',
    });
    watchdog.initializeGenesis(genesisCommit);
    console.log('[PASS] 1. Watchdog verifySlotBootHealth strips ALL production secrets from candidate code');

    // 2. Linear History Enforcement + Automated Clean Cherry-Pick Rebase + Conflict Rejection
    const patchA = createAndVerifyProposalPatch({
      repoDir,
      baseCommit: genesisCommit,
      proposalId: 'prop-a-stale',
      commitMessage: 'amend laws/society/a',
      edits: [{ path: 'laws/society/a/index.ts', op: 'write', content: 'export const a = 2;\n' }],
    });
    const patchB = createAndVerifyProposalPatch({
      repoDir,
      baseCommit: genesisCommit,
      proposalId: 'prop-b-first',
      commitMessage: 'amend laws/society/b',
      edits: [{ path: 'laws/society/b/index.ts', op: 'write', content: 'export const b = 2;\n' }],
    });
    const patchConflict = createAndVerifyProposalPatch({
      repoDir,
      baseCommit: genesisCommit,
      proposalId: 'prop-c-conflict',
      commitMessage: 'conflicting edit to laws/society/b',
      edits: [{ path: 'laws/society/b/index.ts', op: 'write', content: 'export const b = 999;\n' }],
    });

    const mkEvidence = (proposalId, extra = {}) => ({
      proposalId,
      guildId: GUILD_ID,
      proposerDomain: 'governance',
      title: proposalId,
      summary: proposalId,
      proposedAtMs: 0,
      evaluatedAtMs: 1000,
      testsPassed: true,
      testSummary: 'ok',
      courtApproved: true,
      courtNotes: 'ok',
      observerRoleId: OBSERVER_ROLE,
      signedActions: [],
      mode: 'enact',
      ...extra,
    });

    // Enact Proposal B first -> activeCommit becomes commitB
    const enactedB = watchdog.activateProposal(patchB.candidateCommit, mkEvidence('prop-b-first'));
    assert.equal(enactedB.ok, true);
    const commitB = enactedB.state.activeCommit;

    // Raw H_old gate MUST physically reject stale Proposal A against commitB (`linear_history` fails)
    const rawStaleVerdict = runIsolatedConstitutionalGate({
      request: {
        repoDir,
        oldCommit: commitB,
        newCommit: patchA.candidateCommit,
        evidence: mkEvidence('prop-a-stale'),
      },
      signingKey: SIGNING_KEY,
    });
    assert.equal(rawStaleVerdict.approved, false);
    assert.match(rawStaleVerdict.reason, /not an ancestor/i);

    // Watchdog activates stale Proposal A -> cleanly cherry-pick rebases onto commitB -> BOTH a=2 AND b=2 live!
    const enactedA = watchdog.activateProposal(patchA.candidateCommit, mkEvidence('prop-a-stale'));
    assert.equal(enactedA.ok, true, `Clean stale rebase failed: ${enactedA.error}`);
    assert.equal(enactedA.rebasedFromCommit, patchA.candidateCommit);
    assert.notEqual(enactedA.state.activeCommit, patchA.candidateCommit);
    assert.match(readFileSync(join(watchdog.activeLinkPath, 'laws/society/a/index.ts'), 'utf8'), /a = 2/);
    assert.match(readFileSync(join(watchdog.activeLinkPath, 'laws/society/b/index.ts'), 'utf8'), /b = 2/, 'Proposal B MUST NOT be overwritten!');
    const commitARebased = enactedA.state.activeCommit;

    // Conflicting stale Proposal C -> cleanly rejected as `staleConflict: true` without touching active slot
    const conflictRes = watchdog.activateProposal(patchConflict.candidateCommit, mkEvidence('prop-c-conflict'));
    assert.equal(conflictRes.ok, false);
    assert.equal(conflictRes.staleConflict, true);
    assert.equal(watchdog.readState().activeCommit, commitARebased);
    console.log('[PASS] 2. Linear history enforcement, automated cherry-pick rebase & merge-conflict rejection verified');

    // 3. Surgical Multi-Commit Post-Veto Rollback (`git revert` undoes Proposal B while keeping Proposal A!)
    const vetoVoteB = signHumanAction(
      {
        actionId: 'veto-b-1',
        kind: 'observer_rollback',
        guildId: GUILD_ID,
        actorUserId: 'obs-1',
        actorRoleIds: [OBSERVER_ROLE],
        targetId: 'prop-b-first',
        source: 'web_oauth',
        timestampMs: 2000,
        data: { choice: 'rollback' },
      },
      SIGNING_KEY,
    );
    const surgicalRevert = watchdog.evaluatePostVetoAndMaybeRollback(
      mkEvidence('prop-b-first', {
        mode: 'post_veto_check',
        targetCommit: commitB,
        signedActions: [vetoVoteB],
      }),
    );
    assert.equal(surgicalRevert.rolledBack, true);
    assert.match(readFileSync(join(watchdog.activeLinkPath, 'laws/society/b/index.ts'), 'utf8'), /b = 1/, 'Vetoed Proposal B must be surgically reverted');
    assert.match(readFileSync(join(watchdog.activeLinkPath, 'laws/society/a/index.ts'), 'utf8'), /a = 2/, 'Unrelated newer Proposal A must stay intact!');
    assert.ok((watchdog.readState().commitHistory ?? []).length >= 2, 'Commit history stack must track multiple fallback commits');
    console.log('[PASS] 3. Surgical multi-commit post-veto `git revert` preserves newer enactments & commit history');

    // 4. Watchdog Post-Grace Crash Auto-Restart with Exponential Backoff
    const transitions = [];
    let resolveCrashLoop;
    const crashLoopHit = new Promise((r) => {
      resolveCrashLoop = r;
    });
    watchdog.watchAndRunActiveProcess({
      pollIntervalMs: 5000,
      crashGraceMs: 50, // probe.mjs exits after 160ms (> crashGraceMs), exercising post-grace restart!
      restartBackoffBaseMs: 60,
      maxCrashesInWindow: 3,
      exitOnCrashLoop: false,
      onTransition: (ev) => {
        transitions.push(ev);
        if (ev.kind === 'crash_loop_exit') resolveCrashLoop();
      },
    });
    await Promise.race([crashLoopHit, new Promise((r) => setTimeout(r, 5000))]);
    await watchdog.stopAll(2000);
    assert.ok(transitions.some((t) => t.kind === 'crash_restart'), 'Watchdog MUST auto-restart after post-grace crash');
    assert.ok(transitions.some((t) => t.kind === 'crash_loop_exit'), 'Watchdog MUST trip crash-loop circuit breaker after repeated crashes');
    console.log('[PASS] 4. Watchdog post-grace auto-restart backoff & crash-loop supervisor escalation verified');

    // 5. WatchdogIpcServer Live Role Verification for `observer_executive_veto` (Fail-Closed!)
    const storage = new PolityStorage({
      polityDbPath: join(tmpRoot, 'polity.sqlite'),
      databaseDbPath: join(tmpRoot, 'database.sqlite'),
      archiveDbPath: join(tmpRoot, 'archive.sqlite'),
      memoryDbPath: join(tmpRoot, 'memory.sqlite'),
    });
    const sockPath = join(tmpRoot, 'wd-resilience.sock');
    let mockRestRoles = [];
    const ipcServer = new WatchdogIpcServer({
      socketPath: sockPath,
      watchdog,
      storage,
      signingKey: SIGNING_KEY,
      roleFetcher: async () => mockRestRoles,
    });
    const ipcClient = new WatchdogIpcClient(sockPath);
    try {
      // Spoofed/revoked Observer submits executive veto claiming OBSERVER_ROLE -> IPC strips spoofed role!
      const revokedExecVeto = signHumanAction(
        {
          actionId: 'exec-veto-revoked',
          kind: 'observer_executive_veto',
          guildId: GUILD_ID,
          actorUserId: 'ex-observer',
          actorRoleIds: [OBSERVER_ROLE],
          targetId: 'run-1',
          source: 'web_oauth',
          timestampMs: 5000,
          data: { choice: 'veto' },
        },
        SIGNING_KEY,
      );
      const verified = await ipcClient.call('verify_web_action', { action: revokedExecVeto });
      assert.deepEqual(verified.actorRoleIds, [], 'IPC MUST override stale/spoofed Web role claims with live Discord REST roles for observer_executive_veto');

      // Discord REST outage -> fail-closed (reject instead of trusting stale claims!)
      mockRestRoles = null;
      await assert.rejects(
        () => ipcClient.call('verify_web_action', { action: revokedExecVeto }),
        /Failed to independently verify Observer roles/,
      );
    } finally {
      await ipcServer.close();
    }
    console.log('[PASS] 5. WatchdogIpcServer live role re-verification & fail-closed guard on observer_executive_veto verified');

    // 6. ConstitutionalRuntime In-Flight Schedule Lock + Runtime Capability Proxy Enforcement
    let concurrentRuns = 0;
    let totalRuns = 0;
    let capVerified = false;
    const schedRuntime = new ConstitutionalRuntime({
      modules: [
        {
          manifest: {
            domain: 'society/slow-test',
            title: 'Slow Test',
            version: '1.0.0',
            summary: 'test',
            capabilities: ['db.polity.read'],
            schedules: [{ id: 'slow-tick', intervalMs: 1000, timeoutMs: 5000 }],
          },
          async onSchedule(_id, ctx) {
            concurrentRuns += 1;
            assert.equal(concurrentRuns, 1, 'Schedule MUST NEVER overlap concurrently!');
            totalRuns += 1;
            if (!capVerified) {
              // Verify runtime capability proxy physically blocks ungranted capabilities!
              assert.equal(ctx.host.watchdog, null, 'Domain without watchdog.* MUST receive null watchdog');
              assert.equal(ctx.host.cloudflare, null, 'Domain without web.sync MUST receive null cloudflare');
              assert.equal(ctx.host.discord, null, 'Domain without discord.* MUST receive null discord');
              await assert.rejects(() => ctx.host.canonicalAi({ spec: INITIAL_CONSTITUTION.canonicalLawModel, messages: [], domain: 'society/slow-test', role: 'x' }), /Capability denied/);
              // Read-only polityDb allows SELECT, blocks INSERT/UPDATE/DELETE at runtime!
              const roStorage = ctx.host.storage;
              assert.ok(Array.isArray(roStorage.polityDb.prepare(`SELECT 1 AS n`).all()));
              assert.throws(
                () => roStorage.polityDb.prepare(`DELETE FROM law_kv`),
                /Capability denied.*db\.polity\.write/,
              );
              assert.throws(() => roStorage.setLawKv('society/slow-test', 'k', 1), /Capability denied.*db\.polity\.write/);
              assert.throws(() => roStorage.getDatabaseDb(), /Capability denied.*db\.xp/);
              capVerified = true;
            }
            await new Promise((r) => setTimeout(r, 80));
            concurrentRuns -= 1;
          },
        },
      ],
      host: {
        repoDir,
        activeCommit: genesisCommit,
        canonicalAi: async () => ({ provider: 'openai', model: 'gpt-6-luna', text: '', toolCalls: [], finishReason: 'stop', usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0 } }),
        storage,
        discord: { fake: true },
        cloudflare: { fake: true },
        watchdog: { fake: true },
      },
    });
    await Promise.all([
      schedRuntime.runSchedule('society/slow-test', 'slow-tick'),
      schedRuntime.runSchedule('society/slow-test', 'slow-tick'),
      schedRuntime.runSchedule('society/slow-test', 'slow-tick'),
    ]);
    assert.equal(capVerified, true, 'Runtime capability proxy enforcement checks must have executed');
    assert.equal(totalRuns, 1, 'Overlapping schedule invocations must be skipped while in-flight');
    await schedRuntime.runSchedule('society/slow-test', 'slow-tick');
    assert.equal(totalRuns, 2, 'Schedule must execute cleanly again after lock releases');
    console.log('[PASS] 6. ConstitutionalRuntime schedule in-flight lock & runtime capability proxy enforcement verified');

    // 7. AI Physical Daily Budget + Emergency +20% Citizen DM Defense Reserve
    const ai = new PhysicsAiClient({ storage, dailyBudgetUsd: 0.01 });
    setPhysicsAiRequesterForTests(async () => ({
      provider: 'openai',
      model: 'gpt-6-luna',
      text: '{"guilty":false}',
      toolCalls: [],
      finishReason: 'stop',
      usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, estimatedUsd: 0.0005 },
    }));
    storage.recordAiSpend({
      guildId: GUILD_ID,
      domain: 'governance',
      role: 'periodic_governance_planner',
      provider: 'openai',
      model: 'gpt-6-luna',
      promptTokens: 1000,
      completionTokens: 500,
      cachedTokens: 0,
      estimatedUsd: 0.0105,
      status: 'ok',
    });
    await assert.rejects(
      () =>
        ai.complete({
          spec: INITIAL_CONSTITUTION.canonicalLawModel,
          messages: [{ role: 'user', content: 'hi' }],
          domain: 'governance',
          role: 'periodic_governance_planner',
        }),
      /Daily AI budget exceeded/,
    );
    // Citizen DM defense still succeeds within +20% emergency reserve ($0.0105 < $0.012)!
    const defenseRes = await ai.complete({
      spec: INITIAL_CONSTITUTION.canonicalLawModel,
      messages: [{ role: 'user', content: 'defense' }],
      domain: 'police',
      role: 'case_adjudication',
    });
    assert.equal(defenseRes.text, '{"guilty":false}');
    setPhysicsAiRequesterForTests(null);
    console.log('[PASS] 7. AI daily budget hard brake + emergency +20% citizen DM defense reserve verified');

    // 8. Atomic Monotonic Audit Chain + Hash-Gated Slash Command Sync + Stale `running` Recovery + Police Memory Pruning
    const blocks = [];
    for (let i = 0; i < 20; i++) {
      blocks.push(appendAuditToStorage(storage, { eventType: 'burst_audit', guildId: GUILD_ID, payload: { i } }));
    }
    for (let i = 1; i < blocks.length; i++) {
      assert.ok(blocks[i].createdAtMs > blocks[i - 1].createdAtMs, 'Audit timestamps must be strictly monotonic');
    }
    assert.equal(verifyAuditChain(blocks).ok, true);

    // Insert stale crashed `running` cycle -> reconcileAll recovers it cleanly!
    storage.polityDb
      .prepare(
        `INSERT INTO executive_runs (run_id, guild_id, trigger_id, trigger_reason, status, summary, actions_json, started_at_ms)
         VALUES ('stale-run-1', ?, 'periodic', 'test', 'running', '', '[]', ?)`,
      )
      .run(GUILD_ID, Date.now() - 3600_000);

    const { runtime } = createHostPolityStack({ repoDir: REPO_ROOT, storage, discord: null, cloudflare: null, signingKey: SIGNING_KEY });
    await runtime.reconcileAll();
    const recoveredRun = storage.polityDb.prepare(`SELECT status FROM executive_runs WHERE run_id = 'stale-run-1'`).get();
    assert.equal(recoveredRun.status, 'failed', 'Stale running cycle must auto-recover to failed on reconcile');

    let slashSyncCalls = 0;
    const mockDiscordSync = {
      async syncSlashCommands() {
        slashSyncCalls += 1;
      },
    };
    const sync1 = await syncSlashCommandsIfChanged({ guildId: GUILD_ID, discord: mockDiscordSync, runtime, storage });
    const sync2 = await syncSlashCommandsIfChanged({ guildId: GUILD_ID, discord: mockDiscordSync, runtime, storage });
    assert.equal(sync1.synced, true);
    assert.equal(sync2.synced, false, 'Unchanged command schema hash must skip redundant Discord REST sync');
    assert.equal(slashSyncCalls, 1);

    // Police engine bounded memory pruning
    const engine = new PoliceRuleEngine();
    for (let i = 0; i < 320; i++) {
      engine.evaluate({ guildId: GUILD_ID, channelId: 'ch1', messageId: `m${i}`, authorId: `u${i}`, content: 'hello', nowMs: 1_000 });
    }
    engine.evaluate({ guildId: GUILD_ID, channelId: 'ch1', messageId: 'm-later', authorId: 'u-fresh', content: 'hello', nowMs: 1_000 + 10 * 60_000 });
    assert.ok(engine.getTrackedStateSize().windows <= 2, 'Police engine must prune expired windows to bound memory');
    await runtime.shutdown();
    console.log('[PASS] 8. Atomic audit chain, hash-gated slash sync, stale cycle recovery & bounded police memory verified');

    // 9. Worker Zero-Downtime Snapshot Sync, Audit Batch Backfill, Dynamic Charter MaxChars & Active Status Accuracy
    assert.equal(isProposalActive('finalized'), false);
    assert.equal(isProposalActive('ballot_rejected'), false);
    assert.equal(isProposalActive('stale_conflict'), false);
    assert.equal(isProposalActive('voting_window'), true);

    const d1 = createSqliteD1();
    const env = {
      LAWS: d1,
      GOVERNANCE_LAW_API_TOKEN: API_TOKEN,
      POLITY_SIGNING_KEY: SIGNING_KEY,
      SESSION_SECRET,
      DEFAULT_GUILD_ID: GUILD_ID,
      MEMORY_GUILD_IDS: GUILD_ID,
      MEMORY_SITE_ORIGIN: 'https://sakana.takos.jp',
    };
    const pushApi = async (path, body) =>
      workerEntry.fetch(
        new Request(`https://sakana.takos.jp${path}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
          body: JSON.stringify(body),
        }),
        env,
      );

    // Zero-downtime code snapshot UPSERT + prune
    await pushApi('/api/polity/code-snapshot', {
      guildId: GUILD_ID,
      commitSha: 'c1',
      updatedAtMs: 1000,
      files: [
        { path: 'constitution/charter.ts', tier: 'constitutional', sha256: 'a', sizeBytes: 10, content: 'v1' },
        { path: 'laws/old/index.ts', tier: 'ordinary', sha256: 'b', sizeBytes: 10, content: 'old' },
      ],
    });
    await pushApi('/api/polity/code-snapshot', {
      guildId: GUILD_ID,
      commitSha: 'c2',
      updatedAtMs: Date.now() + 5000,
      files: [
        { path: 'constitution/charter.ts', tier: 'constitutional', sha256: 'a2', sizeBytes: 10, content: 'v2' },
        { path: 'laws/new/index.ts', tier: 'ordinary', sha256: 'c', sizeBytes: 10, content: 'new' },
      ],
    });
    const codeRows = d1.db.prepare(`SELECT path, content FROM polity_code_files WHERE guild_id = ? ORDER BY path`).all(GUILD_ID);
    assert.deepEqual(codeRows, [
      { path: 'constitution/charter.ts', content: 'v2' },
      { path: 'laws/new/index.ts', content: 'new' },
    ]);

    // Audit batch self-healing backfill + `?afterSeq=` pagination
    const batchRes = await pushApi('/api/polity/audit-batch', { blocks: blocks.slice(0, 10) });
    assert.equal(batchRes.status, 200);
    const chainAll = await (await workerEntry.fetch(new Request(`https://sakana.takos.jp/${GUILD_ID}/api/audit-chain`), env)).json();
    assert.equal(chainAll.blocks.length, 10);
    const chainAfter = await (await workerEntry.fetch(new Request(`https://sakana.takos.jp/${GUILD_ID}/api/audit-chain?afterSeq=7`), env)).json();
    assert.equal(chainAfter.blocks.length, 3);

    // Dynamic charter `maxCitizenContextChars = 3500` takes effect on BOTH GET & POST `/context`!
    await pushApi('/api/polity/meta', {
      guildId: GUILD_ID,
      key: 'charter',
      value: { version: '4.1.0', maxCitizenContextChars: 3500 },
      updatedAtMs: Date.now(),
    });
    const loggedOutCtxHtml = await (await workerEntry.fetch(new Request(`https://sakana.takos.jp/${GUILD_ID}/context`), env)).text();
    assert.match(loggedOutCtxHtml, /3,500 文字/);

    const sessionToken = await signSession(
      { g: GUILD_ID, uid: 'u-long-ctx', name: 'LongCitizen', avatar: null, exp: Math.floor(Date.now() / 1000) + 3600 },
      SESSION_SECRET,
    );
    const longText = 'あ'.repeat(2600);
    const form = new FormData();
    form.set('action', 'save');
    form.set('humanText', longText);
    const saveRes = await workerEntry.fetch(
      new Request(`https://sakana.takos.jp/${GUILD_ID}/context`, {
        method: 'POST',
        headers: { origin: 'https://sakana.takos.jp', cookie: `sk_session_${GUILD_ID}=${sessionToken}` },
        body: form,
      }),
      env,
    );
    assert.equal(saveRes.status, 303);
    const savedRow = d1.db.prepare(`SELECT human_text, max_chars FROM polity_citizen_contexts WHERE user_id = 'u-long-ctx'`).get();
    assert.equal(savedRow.human_text.length, 2600, 'Web /context POST must respect amended Charter maxCitizenContextChars (3500), not hardcoded 2000');
    assert.equal(savedRow.max_chars, 3500);

    // Malformed JSON to Host Sync API returns clean 400 (never unhandled 500)
    const badJsonRes = await workerEntry.fetch(
      new Request('https://sakana.takos.jp/api/polity/meta', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${API_TOKEN}` },
        body: '{invalid-json',
      }),
      env,
    );
    assert.equal(badJsonRes.status, 400);
    console.log('[PASS] 9. Worker zero-downtime snapshot UPSERT, audit backfill, dynamic Charter maxChars, 400 JSON guard & CLOSED_STATUSES verified');

    d1.db.close();
    storage.close();
  } finally {
    if (prevSecret === undefined) delete process.env.POLITY_SIGNING_KEY;
    else process.env.POLITY_SIGNING_KEY = prevSecret;
    if (prevDiscord === undefined) delete process.env.DISCORD_TOKEN;
    else process.env.DISCORD_TOKEN = prevDiscord;
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('ALL RESILIENCE, CONCURRENCY, GIT INTEGRITY & HARDENING TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
