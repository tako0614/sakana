import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { createHostPolityStack, pollAndDispatchWebActions, syncWebPortalMetadata } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';
import { VEX_BOT_LAW_POLICY } from '../laws/society/vex-bot/index.ts';
import { buildSystemPrompt } from '../engines/vex-bot/agent/prompt.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'complete-suite-signing-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-observer-complete';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function waitFor(predicate, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return false;
}

async function testLiveWatchdogHotReloadAndMirror() {
  const repoDir = mkdtempSync(join(tmpdir(), 'polity-hotreload-repo-'));
  const bareMirrorDir = mkdtempSync(join(tmpdir(), 'polity-mirror-bare-'));
  const runtimeRootDir = mkdtempSync(join(tmpdir(), 'polity-hotreload-slots-'));
  const heartbeatFile = join(runtimeRootDir, 'heartbeat.txt');

  try {
    git(bareMirrorDir, ['init', '--bare']);
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Polity Test']);
    git(repoDir, ['config', 'user.email', 'test@sakana.local']);
    git(repoDir, ['remote', 'add', 'mirror', bareMirrorDir]);

    cpSync(join(REPO_ROOT, 'constitution'), join(repoDir, 'constitution'), { recursive: true });
    mkdirSync(join(repoDir, 'host'), { recursive: true });
    mkdirSync(join(repoDir, 'laws', 'society', 'daemon'), { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'hotreload-test', type: 'module' }));
    writeFileSync(
      join(repoDir, 'laws', 'society', 'daemon', 'config.ts'),
      `export const DAEMON_VERSION = 'v1';\nexport const SHOULD_CRASH_MS = 0;\n`,
    );
    writeFileSync(
      join(repoDir, 'host', 'daemon-entry.ts'),
      `import { writeFileSync } from 'node:fs';
import { DAEMON_VERSION, SHOULD_CRASH_MS } from '../laws/society/daemon/config.js';
if (process.argv.includes('--health-check')) { console.log('ok'); process.exit(0); }
const hb = process.env.HEARTBEAT_FILE!;
writeFileSync(hb, SHOULD_CRASH_MS > 0 ? DAEMON_VERSION : DAEMON_VERSION + ':' + (process.env.POLITY_ACTIVE_SLOT ?? ''), 'utf8');
if (SHOULD_CRASH_MS > 0) {
  setTimeout(() => process.exit(1), SHOULD_CRASH_MS);
} else {
  setInterval(() => {}, 1000);
  process.on('SIGTERM', () => process.exit(0));
}
`,
    );
    execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(repoDir, 'node_modules')]);
    git(repoDir, ['add', 'constitution', 'host', 'laws', 'package.json']);
    git(repoDir, ['commit', '-m', 'genesis daemon v1']);
    const genesis = git(repoDir, ['rev-parse', 'HEAD']);

    const watchdog = new PolityWatchdog({
      repoDir,
      runtimeRootDir,
      signingKey: SIGNING_KEY,
      entryRelPath: 'host/daemon-entry.ts',
      publicMirrorRemote: 'mirror',
    });
    watchdog.initializeGenesis(genesis);

    const transitions = [];
    watchdog.watchAndRunActiveProcess({
      pollIntervalMs: 250,
      crashGraceMs: 5000,
      gracefulStopMs: 2000,
      env: { HEARTBEAT_FILE: heartbeatFile },
      onTransition: (ev) => transitions.push(ev),
    });

    try {
      assert.equal(await waitFor(() => existsSync(heartbeatFile) && readFileSync(heartbeatFile, 'utf8') === 'v1:slot-a'), true);
      assert.equal(git(bareMirrorDir, ['rev-parse', 'refs/heads/polity-active']), genesis);

      // Enact v2 -> Watchdog MUST hot-reload live child process onto slot-b automatically!
      const v2Patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesis,
        proposalId: 'prop-v2',
        commitMessage: 'upgrade daemon to v2',
        edits: [
          {
            path: 'laws/society/daemon/config.ts',
            op: 'write',
            content: `export const DAEMON_VERSION = 'v2';\nexport const SHOULD_CRASH_MS = 0;\n`,
          },
        ],
      });
      const v2Res = watchdog.activateProposal(v2Patch.candidateCommit, {
        proposalId: 'prop-v2',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Daemon v2',
        summary: 'Live hot-reload test',
        proposedAtMs: Date.now(),
        evaluatedAtMs: Date.now(),
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [],
        mode: 'enact',
      });
      assert.equal(v2Res.ok, true);
      assert.equal(v2Res.mirrorPushed, true);
      assert.equal(await waitFor(() => readFileSync(heartbeatFile, 'utf8') === 'v2:slot-b'), true);
      assert.equal(git(bareMirrorDir, ['rev-parse', 'refs/heads/polity-active']), v2Patch.candidateCommit);

      // Enact v3-crash (passes --health-check, crashes 200ms after live boot) -> automatic live crash rollback to v2!
      const v3Patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: v2Patch.candidateCommit,
        proposalId: 'prop-v3-crash',
        commitMessage: 'crashing daemon v3',
        edits: [
          {
            path: 'laws/society/daemon/config.ts',
            op: 'write',
            content: `export const DAEMON_VERSION = 'v3-crashing';\nexport const SHOULD_CRASH_MS = 200;\n`,
          },
        ],
      });
      const v3Res = watchdog.activateProposal(v3Patch.candidateCommit, {
        proposalId: 'prop-v3-crash',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Daemon v3 crash',
        summary: 'Crash test',
        proposedAtMs: Date.now(),
        evaluatedAtMs: Date.now(),
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [],
        mode: 'enact',
      });
      assert.equal(v3Res.ok, true);
      assert.equal(
        await waitFor(() => watchdog.readState()?.activeCommit === v2Patch.candidateCommit && readFileSync(heartbeatFile, 'utf8').startsWith('v2:')),
        true,
      );
      assert.ok(transitions.some((t) => t.kind === 'reload'));
      assert.ok(transitions.some((t) => t.kind === 'crash_rollback'));
      assert.equal(git(bareMirrorDir, ['rev-parse', 'refs/heads/polity-active']), v2Patch.candidateCommit);
    } finally {
      await watchdog.stopAll(2000);
    }
    console.log('[PASS] 1. Watchdog live hot-reload, startup crash auto-rollback & public Git mirror push');
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(bareMirrorDir, { recursive: true, force: true });
    rmSync(runtimeRootDir, { recursive: true, force: true });
  }
}

async function testSelfHealingParliamentAndSocietyFeatures() {
  const tmpDir = mkdtempSync(join(tmpdir(), 'polity-complete-db-'));
  const repoDir = mkdtempSync(join(tmpdir(), 'polity-complete-repo-'));
  const runtimeRootDir = mkdtempSync(join(tmpdir(), 'polity-complete-slots-'));
  process.env.POLITY_OBSERVER_ROLE_ID = OBSERVER_ROLE;

  try {
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Polity Complete']);
    git(repoDir, ['config', 'user.email', 'complete@sakana.local']);
    cpSync(join(REPO_ROOT, 'constitution'), join(repoDir, 'constitution'), { recursive: true });
    mkdirSync(join(repoDir, 'laws', 'society', 'feature'), { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'complete-polity', type: 'module' }));
    writeFileSync(join(repoDir, 'laws', 'society', 'feature', 'index.mjs'), 'export const value = 1;\n');
    writeFileSync(
      join(repoDir, 'verify.mjs'),
      `import { value } from './laws/society/feature/index.mjs';\nif (value !== 2) { console.error('Expected value===2, got ' + value); process.exit(1); }\nconsole.log('verify ok');\n`,
    );
    execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(repoDir, 'node_modules')]);
    git(repoDir, ['add', 'constitution', 'laws', 'package.json', 'verify.mjs']);
    git(repoDir, ['commit', '-m', 'genesis']);
    const genesis = git(repoDir, ['rev-parse', 'HEAD']);
    process.env.POLITY_ACTIVE_COMMIT = genesis;

    const storage = new PolityStorage({
      polityDbPath: join(tmpDir, 'polity.sqlite'),
      databaseDbPath: join(tmpDir, 'database.sqlite'),
      archiveDbPath: join(tmpDir, 'archive.sqlite'),
    });

    // Seed archive messages for auto-draft helper test
    const arch = storage.getArchiveDb(false);
    arch.exec(`CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, author_id TEXT, author_bot INTEGER DEFAULT 0, content TEXT, created_at INTEGER, deleted INTEGER DEFAULT 0);`);
    const now = Date.now();
    const DAY_MS = 24 * 60 * 60 * 1000;
    for (let i = 0; i < 4; i++) {
      arch.prepare(`INSERT INTO messages VALUES (?, ?, 'ch1', 'u-auto', 0, ?, ?, 0)`).run(`ma-${i}`, GUILD_ID, `Rustと型安全の雑談をしたい ${i}`, now - 1000 * i);
      arch.prepare(`INSERT INTO messages VALUES (?, ?, 'ch1', 'u-human', 0, ?, ?, 0)`).run(`mh-${i}`, GUILD_ID, `自由な議論が好き ${i}`, now - 1000 * i);
      arch.prepare(`INSERT INTO messages VALUES (?, ?, 'ch1', 'u-deleted', 0, ?, ?, 0)`).run(`md-${i}`, GUILD_ID, `削除予定の発言テスト ${i}`, now - 1000 * i);
      arch.prepare(`INSERT INTO messages VALUES (?, ?, 'ch1', 'u-noise', 0, ?, ?, 0)`).run(`mn-${i}`, GUILD_ID, `おはよう挨拶テスト ${i}`, now - 1000 * i);
      // Dormant user who only spoke 60 days ago (outside 30-day active window!)
      arch.prepare(`INSERT INTO messages VALUES (?, ?, 'ch1', 'u-dormant', 0, ?, ?, 0)`).run(`mold-${i}`, GUILD_ID, `昔よく喋っていた話題 ${i}`, now - 60 * DAY_MS - 1000 * i);
    }

    const watchdog = new PolityWatchdog({ repoDir, runtimeRootDir, signingKey: SIGNING_KEY });
    watchdog.initializeGenesis(genesis);

    let mockNow = now;
    const ipcClient = createInProcessWatchdogIpc({
      watchdog,
      signingKey: SIGNING_KEY,
      observerRoleId: OBSERVER_ROLE,
      roleFetcher: async () => [OBSERVER_ROLE],
      now: () => mockNow,
    });
    const { runtime } = createHostPolityStack({
      repoDir,
      storage,
      discord: null,
      cloudflare: null,
      ipcClient,
      now: () => mockNow,
    });
    await runtime.reconcileAll();

    // 2. Vexちゃん Live Law Policy injection check
    const prompt = buildSystemPrompt({ browserFull: false }, { governanceAvailable: true });
    assert.ok(prompt.includes(VEX_BOT_LAW_POLICY.personaAddendum));
    assert.ok(prompt.includes('/mycontext'));
    console.log('[PASS] 2. Vexちゃん system prompt dynamically injects live society/vex-bot Law Policy');

    // 3. Multi-turn tool-assisted self-healing Parliament (fails verify on turn 2, self-heals on turn 3, submits on turn 4)
    let parliamentTurn = 0;
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'draft_code_patch') {
        parliamentTurn += 1;
        if (parliamentTurn === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              { id: 't1', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'laws/society/feature/index.mjs' }) } },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        if (parliamentTurn === 2) {
          // Deliberate buggy edit (value = 999) + run_verify -> verify.mjs will fail!
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              { id: 't2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'laws/society/feature/index.mjs', target: 'value = 1', replacement: 'value = 999' }) } },
              { id: 't3', type: 'function', function: { name: 'run_verify', arguments: '{}' } },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 150, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0002 },
          };
        }
        if (parliamentTurn === 3) {
          // Verify error feedback was actually handed back to AI!
          const lastToolMsg = req.messages.at(-1)?.content ?? '';
          assert.match(lastToolMsg, /Expected value===2, got 999/);
          // Self-heal edit (value = 2) + run_verify
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              { id: 't4', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'laws/society/feature/index.mjs', target: 'value = 999', replacement: 'value = 2' }) } },
              { id: 't5', type: 'function', function: { name: 'run_verify', arguments: '{}' } },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 200, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0002 },
          };
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [
            { id: 't6', type: 'function', function: { name: 'submit_proposal', arguments: JSON.stringify({ title: 'Self-healed feature v2', summary: 'Updated value to 2 after verifying failure' }) } },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 200, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0002 },
        };
      }
      if (req.role === 'optional_auto_draft') {
        const userMsg = req.messages.map((m) => String(m.content ?? '')).join('\n');
        if (userMsg.includes('おはよう挨拶テスト')) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: JSON.stringify({ hasClearContext: false, context: '' }),
            toolCalls: [],
            finishReason: 'stop',
            usage: { promptTokens: 80, completionTokens: 15, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ hasClearContext: true, context: 'Rustや型安全な技術雑談を好む傾向。' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'constitutional_patch_review') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ approved: true, notes: 'ok' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'case_adjudication') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ guilty: false, timeoutMinutes: 0, reason: '正当な事情を認め無罪・制裁解除。' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({ relevant: true, approvalPct: 85, reason: 'good' }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 50, completionTokens: 10, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });

    const govApi = runtime.getService('governance');
    const prop = await govApi.legislateAmendmentPlan(
      GUILD_ID,
      {
        kind: 'build',
        title: 'Set value to 2',
        problemStatement: 'Update feature value to 2',
        evidenceSummary: 'test',
        targetPaths: ['laws/society/feature/index.mjs'],
      },
      { verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 } },
    );
    assert.ok(prop);
    assert.equal(parliamentTurn, 4);
    assert.equal(prop.testPassed, true);
    assert.equal(prop.courtApproved, true);
    assert.equal(watchdog.readState().activeCommit, prop.candidateCommit);
    console.log('[PASS] 3. Multi-turn tool-assisted Legislator self-healed verify failure and enacted patch');

    // 4. Active-User-Only Context Democracy:
    //    - Auto-generates ONLY for active 30-day speakers (ignores 60-day dormant `u-dormant`!)
    //    - Dormant auto_draft & 120-day stale manual slots are excluded from active voters & ballots
    //    - Equal 1.0 ballot weight (1 person = 1 vote) across both `auto_draft` and `human` slots
    //    - Hybrid Auto+Manual editing: human edits keep auto-update ON by default, merge preserves human base,
    //      and explicit manual lock (`autoUpdateEnabled: false`) blocks auto-overwrite!
    const contextApi = runtime.getService('democracy');
    contextApi.setHumanContext(GUILD_ID, 'u-human', '本人が書いた内容（手動固定）', { autoUpdateEnabled: false });
    contextApi.deleteHumanContext(GUILD_ID, 'u-deleted');
    // Pre-seed a dormant auto_draft (60d ago) & a stale manual slot (120d ago) to confirm both stay excluded!
    storage.polityDb
      .prepare(`INSERT OR REPLACE INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, auto_updated_at_ms, deleted_at_ms) VALUES (?, ?, '', ?, NULL, ?, NULL)`)
      .run(GUILD_ID, 'u-dormant-auto', '60日前の自動生成枠', now - 60 * DAY_MS);
    storage.polityDb
      .prepare(`INSERT OR REPLACE INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, auto_updated_at_ms, deleted_at_ms) VALUES (?, ?, ?, '', ?, NULL, NULL)`)
      .run(GUILD_ID, 'u-stale-manual', '120日前に書いて放置した枠', now - 120 * DAY_MS);

    const draftedCount = await contextApi.runAutoDraftBatch(GUILD_ID, 20);
    assert.equal(draftedCount, 1, 'Only active 30-day speaker u-auto with substantive messages should generate auto_draft (u-dormant excluded)');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'u-dormant').source, 'unknown', '60-day dormant speaker must NEVER be auto-generated');
    const autoSlot = contextApi.getCitizenContext(GUILD_ID, 'u-auto');
    assert.ok(autoSlot.autoDraft.length > 0);
    assert.equal(autoSlot.source, 'auto_draft', 'Auto-generated C(u) must be active immediately for active speaker');
    assert.equal(autoSlot.autoUpdateEnabled, true);
    assert.match(autoSlot.effectiveText, /Rustや型安全な技術雑談/);
    const activeIds = contextApi.listActiveContexts(GUILD_ID).map((s) => s.userId);
    assert.equal(activeIds.includes('u-auto'), true);
    assert.equal(activeIds.includes('u-human'), true);
    assert.equal(activeIds.includes('u-dormant-auto'), false, 'Dormant auto_draft must be excluded from active voters');
    assert.equal(activeIds.includes('u-stale-manual'), false, '120-day inactive manual slot must be excluded from active voters');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'u-human').source, 'human');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'u-human').autoUpdateEnabled, false);
    contextApi.updateAutoDraftHelper(GUILD_ID, 'u-human', '手動固定への自動上書きは拒否されるべき');
    assert.match(contextApi.getCitizenContext(GUILD_ID, 'u-human').effectiveText, /本人が書いた内容（手動固定）/);
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'u-deleted').source, 'unknown', 'Deleted citizen must stay opted-out');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'u-noise').source, 'unknown', 'No-opinion citizen must stay unknown');

    // Verify equal 1.0 ballot weight (1 person = 1 vote) across auto_draft & human, plus dormant exclusion:
    // Give u-auto (auto_draft, weight 1.0) 100% and u-human (human, weight 1.0) 0%.
    // Equal-weight approval rate MUST be (1.0*100 + 1.0*0) / 2.0 = 50% (exact tie -> recommended === false),
    // and dormant accounts must NOT appear in evaluated entries!
    let lastAutoDraftUserPrompt = '';
    setPhysicsDecisionRequesterForTests(async (req) => {
      const citizens = req.state?.citizens ?? {};
      return {
        provider: req.spec.provider,
        model: req.spec.model,
        answers: Object.fromEntries(
          Object.keys(req.questions).map((k) => {
            const text = String(citizens[k] ?? '');
            const isAuto = text.includes('Rust') || text.includes('型安全');
            return [
              k,
              isAuto
                ? { type: 'choice', choice: 'support', probabilities: { support: 1, oppose: 0, irrelevant: 0 } }
                : { type: 'choice', choice: 'oppose', probabilities: { support: 0, oppose: 1, irrelevant: 0 } },
            ];
          }),
        ),
        usage: { promptTokens: 60, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
      };
    });
    const prevRequester = setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'citizen_slot_eval') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            votes: [
              { userId: 'u-auto', relevant: true, approvalPct: 100, reason: '自動更新コンテキストから賛成' },
              { userId: 'u-human', relevant: true, approvalPct: 0, reason: '手動固定コンテキストから反対' },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'optional_auto_draft') {
        lastAutoDraftUserPrompt = req.messages.map((m) => m.content).join('\n');
        const hasManualBase = lastAutoDraftUserPrompt.includes('自分で書き直した方針');
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            hasClearContext: true,
            context: hasManualBase
              ? '自分で書き直した方針：RustもGoも歓迎。さらに最近の公開発言から型安全な議論を好む傾向も反映。'
              : 'Rustや型安全な技術雑談を好む傾向。',
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({ guilty: false, timeoutMinutes: 0, reason: '正当な事情を認め無罪・制裁解除。' }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });
    const equalBallot = await contextApi.evaluateProposal(GUILD_ID, {
      proposalId: 'prop-weight-check',
      title: 'Equal weight check',
      summary: 'Verify equal weight 1.0 across auto and human contexts plus dormant exclusion',
      diffText: '+const test = 1;',
    });
    assert.equal(equalBallot.totalActiveCitizens, 2, 'Only active u-auto and u-human may vote (dormant & deleted excluded)');
    const autoVote = equalBallot.entries.find((e) => e.userId === 'u-auto');
    const humanVote = equalBallot.entries.find((e) => e.userId === 'u-human');
    assert.equal(autoVote?.weight, 1, 'auto_draft slot must have equal 1.0 weight (1 person = 1 vote)');
    assert.equal(humanVote?.weight, 1, 'human slot must have equal 1.0 weight (1 person = 1 vote)');
    assert.equal(equalBallot.approvalRatePct, 50);
    assert.equal(equalBallot.recommended, false, 'Exact 50% tie (1.0 vs 1.0) must not pass');
    void prevRequester;

    // Re-running immediately with no new messages skips for $0!
    const secondDraftCount = await contextApi.runAutoDraftBatch(GUILD_ID, 20);
    assert.equal(secondDraftCount, 0, 'Unchanged active authors must be skipped without redundant regeneration');
    // Verify Web UI shows equal 1 person = 1 vote copy, hybrid autoUpdate checkbox, and Save + Reflect buttons
    const { renderContextView } = await import('../worker/src/polity/views/context.ts');
    const autoViewHtml = renderContextView({
      guildId: GUILD_ID,
      session: { uid: 'u-auto', name: 'AutoUser', avatar: null },
      row: { human_text: '', auto_draft: autoSlot.autoDraft, effective_text: autoSlot.effectiveText, auto_update_enabled: 1, max_chars: 2000, updated_at_ms: now },
      myEvals: [],
      saved: false,
      returnTo: `/${GUILD_ID}/context`,
    });
    assert.match(autoViewHtml, /公開発言から自動更新 ON/);
    assert.match(autoViewHtml, /Rustや型安全な技術雑談を好む傾向。/);
    assert.match(autoViewHtml, /name="autoUpdate" value="1" checked/);
    assert.match(autoViewHtml, /name="action" value="save" class="btn">保存する<\/button>/);
    assert.match(autoViewHtml, /name="action" value="lock" class="btn btn-secondary">手動固定にする<\/button>/);
    assert.match(autoViewHtml, /name="action" value="auto" class="btn btn-secondary">発言から反映<\/button>/);
    assert.equal(autoViewHtml.includes('重み 0.5'), false, 'Web UI must not show unequal 0.5 weight');
    // Hybrid Auto+Manual workflow: citizen edits manually (autoUpdateEnabled stays true by default),
    // and refreshing merges recent public speech WHILE preserving the human-written base!
    const editedSlot = contextApi.setHumanContext(GUILD_ID, 'u-auto', '自分で書き直した方針：RustもGoも歓迎。');
    assert.equal(editedSlot.source, 'human');
    assert.equal(editedSlot.autoUpdateEnabled, true, 'Manual edits keep auto-update ON by default for hybrid mode');
    assert.match(editedSlot.effectiveText, /自分で書き直した方針/);
    const mergedSlot = await contextApi.enableAutoContextAndRefresh(GUILD_ID, 'u-auto');
    assert.equal(mergedSlot.autoUpdateEnabled, true);
    assert.match(lastAutoDraftUserPrompt, /自分で書き直した方針/, 'Hybrid auto-refresh MUST pass human-written base to merge prompt');
    assert.match(mergedSlot.effectiveText, /自分で書き直した方針/, 'Hybrid auto-refresh MUST preserve human-written values');
    assert.match(mergedSlot.effectiveText, /型安全な議論を好む傾向/, 'Hybrid auto-refresh MUST integrate recent public speech');
    assert.match(mergedSlot.humanText, /自分で書き直した方針/, 'Original human snapshot remains preserved');
    // Also verify switching back from deleted/opted-out state via Auto-Update works cleanly
    const reactivated = await contextApi.enableAutoContextAndRefresh(GUILD_ID, 'u-deleted');
    assert.equal(reactivated.source, 'auto_draft', 'Auto-Update button can re-enable auto-generation even after opt-out');
    contextApi.deleteHumanContext(GUILD_ID, 'u-deleted');
    console.log('[PASS] 4. Active-user-only C(u), equal 1.0 weight, hybrid auto+manual merge & manual lock verified');

    // 5. Private DM Defense + Sanction Application + Acquittal Revocation + Expiry
    const policeApi = runtime.getService('police');
    const kase = await policeApi.fileCase({
      guildId: GUILD_ID,
      ruleId: 'police/channel-boundary',
      targetUserId: 'u-accused',
      severity: 'low',
      evidenceSummary: '外部招待リンク連続投稿の疑い',
    });
    const sanc = await policeApi.applySanction({
      guildId: GUILD_ID,
      caseId: kase.caseId,
      targetUserId: 'u-accused',
      kind: 'role',
      sanctionTier: 'mute',
      durationMs: 10 * 60_000,
      reason: '仮制裁',
    });
    assert.equal(sanc.status, 'active');
    assert.equal(sanc.kind, 'role');

    let dmPromptPayload = null;
    await runtime.dispatchEvent({
      type: 'directMessage',
      messageId: 'dm-1',
      userId: 'u-accused',
      username: 'accused',
      content: 'OSSプロジェクトの開発用リンクを共有しただけです',
      createdAtMs: mockNow + 1000,
      raw: { reply: async (payload) => { dmPromptPayload = payload; } },
    });
    assert.ok(dmPromptPayload && typeof dmPromptPayload === 'object', 'DM defense must show 2-button confirmation guard before consuming 1-shot defense');
    assert.match(String(dmPromptPayload.content ?? ''), /提出確認/);
    const confirmCustomId = dmPromptPayload.components?.[0]?.toJSON?.()?.components?.[0]?.custom_id ?? '';
    assert.equal(confirmCustomId, `polity:police:dmconfirm:${kase.caseId}`);
    // Before clicking confirm, sanction is STILL active (accidental DMs never burn defense!)
    assert.equal(
      storage.polityDb.prepare(`SELECT status FROM law_sanctions WHERE sanction_id = ?`).get(sanc.sanctionId).status,
      'active',
    );
    let dmVerdictText = '';
    await runtime.dispatchEvent({
      type: 'interaction',
      kind: 'button',
      nameOrId: confirmCustomId,
      userId: 'u-accused',
      raw: {
        customId: confirmCustomId,
        user: { id: 'u-accused' },
        deferUpdate: async () => {},
        editReply: async (p) => { dmVerdictText = typeof p === 'string' ? p : String(p?.content ?? ''); },
      },
    });
    assert.match(dmVerdictText, /無罪判決|処分取消/);
    const sancRow = storage.polityDb.prepare(`SELECT status FROM law_sanctions WHERE sanction_id = ?`).get(sanc.sanctionId);
    assert.equal(sancRow.status, 'revoked');

    // Expiry check (use a fresh open case; already-acquitted cases must refuse new sanctions)
    const kaseExp = await policeApi.fileCase({
      guildId: GUILD_ID,
      ruleId: 'police/channel-boundary',
      targetUserId: 'u-exp',
      severity: 'low',
      evidenceSummary: '期限テスト用案件',
    });
    const sancExp = await policeApi.applySanction({
      guildId: GUILD_ID,
      caseId: kaseExp.caseId,
      targetUserId: 'u-exp',
      kind: 'role',
      roleId: 'role-muted',
      durationMs: 60_000,
      reason: '期限テスト',
    });
    mockNow += 120_000;
    const expiredCount = await policeApi.expireDueSanctions();
    assert.equal(expiredCount, 1);
    assert.equal(storage.polityDb.prepare(`SELECT status FROM law_sanctions WHERE sanction_id = ?`).get(sancExp.sanctionId).status, 'expired');
    console.log('[PASS] 5. Private DM defense reception, sanction revocation & auto-expiry');

    // 6. Two-way Web OAuth sync (context edit + charter/laws meta sync)
    const metaStore = new Map();
    const mockBridge = {
      isConfigured: () => true,
      async pushJson(path, payload) {
        if (path === '/api/polity/meta') metaStore.set(payload.key, payload.value);
        return { ok: true, status: 200, text: '{}' };
      },
      async pullPendingWebActions() {
        return [
          signHumanAction(
            {
              actionId: 'web-ctx-1',
              kind: 'citizen_context_edit',
              guildId: GUILD_ID,
              actorUserId: 'u-web-citizen',
              actorRoleIds: [],
              targetId: 'u-web-citizen',
              source: 'web_oauth',
              timestampMs: mockNow + 500,
              data: { text: 'Webから登録した市民の方向性！' },
            },
            SIGNING_KEY,
          ),
        ];
      },
    };
    await syncWebPortalMetadata({ guildId: GUILD_ID, cloudflare: mockBridge, runtime });
    assert.ok(metaStore.has('charter'));
    assert.equal(metaStore.get('laws').modules.length, 7);
    await pollAndDispatchWebActions({
      guildId: GUILD_ID,
      sinceMs: 0,
      cloudflare: mockBridge,
      storage,
      runtime,
    });
    assert.match(contextApi.getCitizenContext(GUILD_ID, 'u-web-citizen').effectiveText, /Webから登録した市民/);
    // Simulate later Discord edit + process restart (`sinceMs: 0`) -> persisted dedupe MUST NOT replay old Web action!
    contextApi.setHumanContext(GUILD_ID, 'u-web-citizen', 'Discordから最新編集した内容');
    await pollAndDispatchWebActions({
      guildId: GUILD_ID,
      sinceMs: 0,
      cloudflare: mockBridge,
      storage,
      runtime,
    });
    assert.equal(
      contextApi.getCitizenContext(GUILD_ID, 'u-web-citizen').effectiveText,
      'Discordから最新編集した内容',
      'Persisted Web action dedupe must prevent replaying old Web edits across restarts',
    );
    console.log('[PASS] 6. Two-way Web OAuth action dispatch (at-most-once dedupe) & live Charter/Laws metadata sync');

    // 7. Strict Two-World Separation:
    //    (a) Real-time spam burst triggers $0 deterministic police case ONLY (ZERO governance AI calls!)
    //    (b) Periodic governance cycle executes full batch + Observer Veto auto-undo!
    let plannerAiCalls = 0;
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'periodic_governance_planner') {
        plannerAiCalls += 1;
        if (plannerAiCalls === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [{ id: 'p-1', type: 'function', function: { name: 'inspect_state', arguments: '{}' } }],
            finishReason: 'tool_calls',
            usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [
            {
              id: 'p-2',
              type: 'function',
              function: { name: 'finish_cycle', arguments: JSON.stringify({ summary: '定期統治バッチを完了しました。' }) },
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 100, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: '{}',
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });

    // Verify `@通報` without reply or mention in a channel with zero prior human messages reacts `❓` and NEVER files a self-incriminating case against the reporter!
    const casesBeforeAmbiguousReport = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_cases WHERE guild_id = ?`).get(GUILD_ID).c;
    let ambiguousReact = '';
    await runtime.dispatchEvent({
      type: 'messageCreate',
      message: {
        id: 'rep-ambiguous-1',
        guildId: GUILD_ID,
        channelId: 'ch-general',
        authorId: 'good-reporter',
        authorUsername: 'reporter',
        authorIsBot: false,
        content: '@通報 ちょっと困ってます',
        createdAtMs: mockNow,
        referenceMessageId: null,
        isThreadStarter: false,
        raw: { react: async (emoji) => { ambiguousReact = emoji; } },
      },
    });
    assert.equal(storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_cases WHERE guild_id = ?`).get(GUILD_ID).c, casesBeforeAmbiguousReport);
    assert.equal(ambiguousReact, '❓');

    const casesBeforeBurst = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_cases WHERE guild_id = ?`).get(GUILD_ID).c;
    for (let i = 0; i < 8; i += 1) {
      await runtime.dispatchEvent({
        type: 'messageCreate',
        message: {
          id: `flood-${i}`,
          guildId: GUILD_ID,
          channelId: 'ch-general',
          authorId: 'spammer-99',
          authorUsername: 'spammer',
          authorIsBot: false,
          content: `spam msg ${i}`,
          createdAtMs: mockNow + i * 500,
          referenceMessageId: null,
          isThreadStarter: false,
          raw: null,
        },
      });
    }
    const casesAfterBurst = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_cases WHERE guild_id = ?`).get(GUILD_ID).c;
    assert.equal(casesAfterBurst, casesBeforeBurst + 1, 'Real-time police must immediately file private case on flood burst');
    assert.equal(plannerAiCalls, 0, 'Real-time chat events must NEVER wake periodic governance AI!');

    // High-severity mass-mention abuse immediately applies a provisional timeout sanction (revoked if acquitted via DM)
    const sanctionsBeforePing = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_sanctions WHERE guild_id = ? AND status = 'active'`).get(GUILD_ID).c;
    for (let i = 0; i < 2; i += 1) {
      await runtime.dispatchEvent({
        type: 'messageCreate',
        message: {
          id: `ping-abuse-${i}`,
          guildId: GUILD_ID,
          channelId: 'ch-general',
          authorId: 'raider-77',
          authorUsername: 'raider',
          authorIsBot: false,
          content: `@everyone raid ${i}`,
          createdAtMs: mockNow + 20_000 + i * 500,
          referenceMessageId: null,
          isThreadStarter: false,
          raw: null,
        },
      });
    }
    const sanctionsAfterPing = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_sanctions WHERE guild_id = ? AND status = 'active'`).get(GUILD_ID).c;
    assert.equal(sanctionsAfterPing, sanctionsBeforePing + 1, 'High-severity mass-mention abuse must apply provisional cooldown timeout');

    // Now run periodic governance batch explicitly
    const cycleRun = await govApi.runGovernanceCycle(GUILD_ID, {
      reason: '定期統治テスト実行',
      skipChronicle: true,
    });
    assert.equal(cycleRun.status, 'completed');
    assert.ok(plannerAiCalls >= 2);
    console.log('[PASS] 7. Two-World Separation: real-time $0 police (0 governance AI calls) + periodic governance batch verified');

    // 8. Uniform Simple 1-Loop Multi-Amendment Execution + Same-Cycle Slot B Continuation
    const activeHeadBefore8 = watchdog.readState().activeCommit;
    const draftedTitlesOrder = [];
    let plannerStep8 = 0;

    const { runtime: runtime8 } = createHostPolityStack({
      repoDir,
      storage,
      discord: null,
      cloudflare: null,
      ipcClient,
      now: () => mockNow,
    });
    process.env.POLITY_ACTIVE_COMMIT = activeHeadBefore8;
    runtime8.host.activeCommit = activeHeadBefore8;
    await runtime8.reconcileAll();

    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'periodic_governance_planner') {
        plannerStep8 += 1;
        if (plannerStep8 === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [{ id: 'h-1', type: 'function', function: { name: 'inspect_state', arguments: '{}' } }],
            finishReason: 'tool_calls',
            usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        if (plannerStep8 === 2) {
          const toolReply = req.messages.filter((m) => m.role === 'tool').map((m) => String(m.content ?? '')).join('\n');
          assert.match(toolReply, /citizenContextStats/);
          assert.match(toolReply, /chronicleIndex/);
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              {
                id: 'h-2a',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify({
                    kind: 'build',
                    title: 'First Package',
                    problemStatement: 'Add primary notes file',
                    evidenceSummary: 'same loop part 1',
                    targetPaths: ['laws/society/feature/notes.mjs'],
                  }),
                },
              },
              {
                id: 'h-2b',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify({
                    kind: 'coordinate',
                    title: 'Second Package',
                    problemStatement: 'Add secondary helper file',
                    evidenceSummary: 'same loop part 2',
                    targetPaths: ['laws/society/feature/helper.mjs'],
                  }),
                },
              },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 120, completionTokens: 80, cachedTokens: 0, estimatedUsd: 0.0002 },
          };
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [
            {
              id: 'h-3',
              type: 'function',
              function: {
                name: 'finish_cycle',
                arguments: JSON.stringify({ summary: '必要な法整備を1ループで実行しました。' }),
              },
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 100, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'draft_code_patch') {
        const userText = req.messages.map((m) => String(m.content ?? '')).join('\n');
        const isFirst = userText.includes('First Package');
        const targetFile = isFirst ? 'laws/society/feature/notes.mjs' : 'laws/society/feature/helper.mjs';
        const title = isFirst ? 'First Package' : 'Second Package';
        const hasToolResult = req.messages.some((m) => m.role === 'tool');
        if (!hasToolResult) {
          draftedTitlesOrder.push(title);
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              { id: 'd-1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: targetFile, content: `export const label = ${JSON.stringify(title)};\n` }) } },
              { id: 'd-2', type: 'function', function: { name: 'run_verify', arguments: '{}' } },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 120, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0002 },
          };
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [
            { id: 'd-3', type: 'function', function: { name: 'submit_proposal', arguments: JSON.stringify({ title, summary: `${title} implemented cleanly` }) } },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 120, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0002 },
        };
      }
      if (req.role === 'constitutional_patch_review') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ approved: true, notes: 'ok' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({
          votes: contextApi.listActiveContexts(GUILD_ID).map((c) => ({ userId: c.userId, relevant: true, approvalPct: 90, reason: '賛成' })),
        }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });
    setPhysicsDecisionRequesterForTests(async (req) => ({
      provider: req.spec.provider,
      model: req.spec.model,
      answers: Object.fromEntries(
        Object.keys(req.questions).map((k) => [
          k,
          { type: 'choice', choice: 'support', probabilities: { support: 0.9, oppose: 0.1, irrelevant: 0 } },
        ]),
      ),
      usage: { promptTokens: 80, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
    }));

    const govApi8 = runtime8.getService('governance');
    const uniformRun = await govApi8.runGovernanceCycle(GUILD_ID, {
      reason: '統一1ループテスト',
      skipChronicle: true,
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 },
    });
    assert.equal(uniformRun.status, 'completed');
    assert.equal(uniformRun.initiatedProposalIds.length, 1);
    assert.equal(draftedTitlesOrder[0], 'First Package');
    const queuedAfterSlot1 = govApi8.listPendingAmendments(GUILD_ID);
    assert.equal(queuedAfterSlot1.length, 1);
    assert.equal(queuedAfterSlot1[0].cycleRunId, uniformRun.runId);

    const commitAfterSlot1 = watchdog.readState().activeCommit;
    assert.notEqual(commitAfterSlot1, activeHeadBefore8);
    runtime8.host.activeCommit = commitAfterSlot1;
    const resumed = await govApi8.drainPendingAmendments(GUILD_ID, {
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 },
    });
    assert.equal(resumed.proposals.length, 1);
    assert.equal(draftedTitlesOrder[1], 'Second Package');
    assert.equal(govApi8.listPendingAmendments(GUILD_ID).length, 0);
    const finalCycleRow = govApi8.listCycleRuns(GUILD_ID, 5).find((r) => r.runId === uniformRun.runId);
    assert.ok(finalCycleRow);
    assert.equal(finalCycleRow.initiatedProposalIds.length, 2, 'Resumed Slot B proposal must attach to the exact same cycle record');
    await runtime8.shutdown();
    console.log('[PASS] 8. Uniform 1-loop multi-amendment execution & same-cycle Slot B continuation verified');

    setPhysicsAiRequesterForTests(null);
    setPhysicsDecisionRequesterForTests(null);
    await runtime.shutdown();
    storage.close();
  } finally {
    delete process.env.POLITY_ACTIVE_COMMIT;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(runtimeRootDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log('=== Sakana Polity OS Complete Feature Verification ===');
  await testLiveWatchdogHotReloadAndMirror();
  await testSelfHealingParliamentAndSocietyFeatures();
  console.log('ALL COMPLETE POLITY OS TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
