import './configured-server.mjs';
import { citizenMandate } from './citizen-mandate.mjs';
import assert from 'node:assert/strict';
import { MessageFlags } from 'discord.js';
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
import { activateConduct } from '../laws/conduct/effect.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';
import { VEX_BOT_LAW_POLICY } from '../laws/society/vex-bot/index.ts';
import { buildSystemPrompt } from '../engines/vex-bot/agent/prompt.ts';
import { setParticipation, isParticipating } from '../laws/democracy/store.ts';
import { memoryArchive } from './public-memory.mjs';
import { authorizeFixture, bindFixtureReviewer } from './trusted-watchdog.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'complete-suite-signing-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-observer-complete';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function withRationale(input) {
  const issue = String(input.problemStatement ?? input.summary ?? input.title ?? 'fixture policy change');
  return {
    ...input,
    rationale: {
      issue,
      currentState: '現行動作と比較対象を確認する。',
      proposedChange: String(input.summary ?? input.title ?? issue),
      expectedBurden: '対象ファイルの変更と既存の確認コマンドを実行する。',
      observableResult: '差分と検証結果で変更後の動作を確認する。',
    },
  };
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
if (DAEMON_VERSION === 'unready') {
  process.send?.({ type: 'runtime-ready', commit: 'wrong', slot: process.env.POLITY_ACTIVE_SLOT });
  setInterval(() => {}, 1000);
} else if (SHOULD_CRASH_MS > 0) {
  setTimeout(() => process.exit(1), SHOULD_CRASH_MS);
} else {
  process.send?.({ type: 'runtime-ready', commit: process.env.POLITY_ACTIVE_COMMIT, slot: process.env.POLITY_ACTIVE_SLOT });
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
      readyTimeoutMs: 2500,
      crashGraceMs: 5000,
      gracefulStopMs: 2000,
      env: { HEARTBEAT_FILE: heartbeatFile },
      onTransition: (ev) => transitions.push(ev),
    });

    try {
      assert.equal(await waitFor(() => existsSync(heartbeatFile) && readFileSync(heartbeatFile, 'utf8') === 'v1:slot-a'), true);
      assert.equal(await waitFor(() => transitions.some(t => t.kind === 'ready' && t.commit === genesis)), true);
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
      const v2Res = watchdog.activateProposal(v2Patch.candidateCommit, await authorizeFixture(watchdog, v2Patch.candidateCommit, {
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
        mode: 'enact', socialBallot: citizenMandate,
      }));
      assert.equal(v2Res.ok, true);
      assert.equal(v2Res.mirrorPushed, true);
      assert.throws(() => watchdog.activateProposal(v2Patch.candidateCommit, { mode: 'enact' }), /handoff/);
      assert.equal(await waitFor(() => readFileSync(heartbeatFile, 'utf8') === 'v2:slot-b'), true);
      assert.equal(git(bareMirrorDir, ['rev-parse', 'refs/heads/polity-active']), v2Patch.candidateCommit);

      assert.equal(await waitFor(() => transitions.some(t => t.kind === 'ready' && t.commit === v2Patch.candidateCommit)), true);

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
      const v3Res = watchdog.activateProposal(v3Patch.candidateCommit, await authorizeFixture(watchdog, v3Patch.candidateCommit, {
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
        mode: 'enact', socialBallot: citizenMandate,
      }));
      assert.equal(v3Res.ok, true);
      assert.equal(
        await waitFor(() => watchdog.readState()?.activeCommit === v2Patch.candidateCommit && readFileSync(heartbeatFile, 'utf8').startsWith('v2:')),
        true,
      );
      assert.ok(transitions.some((t) => t.kind === 'reload'));
      assert.ok(transitions.some((t) => t.kind === 'crash_rollback'));
      assert.equal(git(bareMirrorDir, ['rev-parse', 'refs/heads/polity-active']), v2Patch.candidateCommit);
      assert.equal(await waitFor(() => transitions.filter(t => t.kind === 'ready' && t.commit === v2Patch.candidateCommit).length === 2), true);
      const stuck = createAndVerifyProposalPatch({
        repoDir, baseCommit: v2Patch.candidateCommit, proposalId: 'prop-hung', commitMessage: 'unready runtime',
        edits: [{ path: 'laws/society/daemon/config.ts', op: 'write',
          content: "export const DAEMON_VERSION = 'unready'; export const SHOULD_CRASH_MS = 0;\n" }],
      });
      assert.equal(watchdog.activateProposal(stuck.candidateCommit, await authorizeFixture(watchdog, stuck.candidateCommit, {
        proposalId: 'prop-hung', guildId: GUILD_ID, mode: 'enact', socialBallot: citizenMandate, proposerDomain: 'governance',
        title: 'Unready', summary: 'test', proposedAtMs: 1, evaluatedAtMs: 2, testsPassed: true,
        testSummary: 'ok', courtApproved: true, courtNotes: 'ok', observerRoleId: OBSERVER_ROLE, signedActions: [],
      })).ok, true);
      assert.ok(await waitFor(() => transitions.filter(t => t.kind === 'ready' && t.commit === v2Patch.candidateCommit).length === 3, 12000));
      assert.equal(watchdog.readState().activeCommit, v2Patch.candidateCommit);
      assert.equal(transitions.filter(t => t.kind === 'crash_rollback').length, 2);
      assert.ok(!transitions.some(t => t.kind === 'ready' && t.commit === stuck.candidateCommit));
      assert.deepEqual(watchdog.readState().startupRollback, { proposalId: 'prop-hung', commit: stuck.candidateCommit });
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
    activateConduct(storage, 1, 'fixture-genesis');

    // Preserve the SQL archive fixture for archive-domain checks; public-memory
    // democracy reads use the same explicitly public, recent message rows below.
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
    const publicRows = [
      { guildId: GUILD_ID, authorId: 'u-auto', id: 'auto-1', content: 'Rustと型安全な技術雑談をしたい', channelId: 'ch1', createdAtMs: now - 1000 },
      { guildId: GUILD_ID, authorId: 'u-auto', id: 'auto-2', content: '型安全な議論を歓迎します', channelId: 'ch1', createdAtMs: now - 2000 },
      { guildId: GUILD_ID, authorId: 'u-human', id: 'human-1', content: '自由な議論が好き', channelId: 'ch1', createdAtMs: now - 1500 },
      { guildId: GUILD_ID, authorId: 'u-human', id: 'human-2', content: '過剰な規制には反対です', channelId: 'ch1', createdAtMs: now - 2500 },
      { guildId: GUILD_ID, authorId: 'u-dormant', id: 'dormant-1', content: '昔よく喋っていた話題', channelId: 'ch1', createdAtMs: now - 60 * DAY_MS },
    ];
    Object.assign(runtime.getService('society/archive'), memoryArchive(publicRows));
    await runtime.reconcileAll();
    bindFixtureReviewer(watchdog, { runtime, storage, repoDir, now: () => mockNow,
      currentMemberIds: runtime.getService('democracy').listActiveContexts(GUILD_ID).map((slot) => slot.userId),
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 } });

    // 2. Vexちゃん Live Law Policy injection check
    const prompt = buildSystemPrompt({ browserFull: false }, { governanceAvailable: true });
    assert.ok(prompt.includes(VEX_BOT_LAW_POLICY.personaAddendum));
    console.log('[PASS] 2. Vexちゃん system prompt dynamically injects live society/vex-bot Law Policy');

    // 3. Multi-turn tool-assisted self-healing Parliament (fails verify on turn 2, self-heals on turn 3, submits on turn 4)
    let parliamentTurn = 0;
    let splitBallot = false;
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'ballot_impact_brief') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.doesNotMatch(userText, /Self-healed feature v2|Set value to 2|Update feature value to 2/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ impactBrief: '【変わること】機能の値を検証後の値に更新します。\n【対象・対象外】対象は機能値で、無関係な法や権限は変わりません。\n【良い点】意図した設定値を実際の機能で利用できます。\n【懸念・制約】利用時の挙動は今後の実行結果でも確認する必要があります。' }),
          toolCalls: [], finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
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
            { id: 't6', type: 'function', function: { name: 'submit_proposal', arguments: JSON.stringify(withRationale({ title: 'Self-healed feature v2', summary: 'Updated value to 2 after verifying failure' })) } },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 200, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0002 },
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
      if (req.role === 'citizen_slot_eval' || req.role === 'citizen_slot_eval_b') {
        assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel);
        assert.deepEqual(req.tools.map((tool) => tool.function.name).sort(), ['read_personal_history', 'submit_assessment']);
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.doesNotMatch(userText, /userId=|タイトル|概要|CITIZEN_SLOTS.*citizens\[/);
        assert.match(userText, /Rustと型安全|自由な議論/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ approvalPct: !splitBallot || /Rustと型安全|型安全な議論/.test(userText) ? 100 : 0, reason: '本人の公開原文と差分を照合' }), toolCalls: [], finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 10, cachedTokens: 0, estimatedUsd: 0.0001 },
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
        text: JSON.stringify({ approvalPct: 85, reason: 'good' }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 50, completionTokens: 10, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });

    setPhysicsDecisionRequesterForTests(async req => ({
      provider: req.spec.provider, model: req.spec.model,
      answers: Object.fromEntries(Object.keys(req.questions).map(id =>
        [id, { type: 'noul', noul: 1 }])),
      usage: { promptTokens: 1, completionTokens: 1, cachedTokens: 0, estimatedUsd: 0 },
    }));
    const govApi = runtime.getService('governance');
    const prop = await govApi.legislateAmendmentPlan(
      GUILD_ID,
      {
        kind: 'build',
        title: 'Set value to 2',
        problemStatement: 'Update feature value to 2',
        evidenceSummary: 'test',
        rationale: withRationale({ title: 'Set value to 2', problemStatement: 'Update feature value to 2' }).rationale,
        targetPaths: ['laws/society/feature/index.mjs'],
      },
      { verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 } },
    );
    assert.ok(prop);
    assert.equal(parliamentTurn, 4);
    assert.equal(prop.testPassed, true, prop.testSummary ?? 'Trusted review did not provide a test summary');
    assert.equal(prop.courtApproved, true);
    assert.equal(watchdog.readState().activeCommit, prop.candidateCommit);
    console.log('[PASS] 3. Multi-turn tool-assisted Legislator self-healed verify failure and enacted patch');

    // 4. Public-memory democracy: recent public posts are used intact, dormant
    // speakers are absent, and participation stop removes a speaker from voting.
    const contextApi = runtime.getService('democracy');
    const publicContexts = contextApi.listActiveContexts(GUILD_ID);
    const autoContext = publicContexts.find((slot) => slot.userId === 'u-auto');
    const humanContext = publicContexts.find((slot) => slot.userId === 'u-human');
    assert.ok(autoContext && humanContext);
    assert.equal(autoContext.source, 'public');
    assert.equal(humanContext.source, 'public');
    assert.match(autoContext.effectiveText, /Rustと型安全な技術雑談をしたい/);
    assert.match(autoContext.effectiveText, /型安全な議論を歓迎します/);
    assert.equal(autoContext.memory.totalMessages, 2);
    assert.deepEqual(autoContext.memory.selectedIds, ['auto-2', 'auto-1']);
    assert.equal(publicContexts.some((slot) => slot.userId === 'u-dormant'), false, 'A speaker without a post in the active window is excluded');
    setParticipation(storage, GUILD_ID, 'u-human', false, mockNow);
    assert.equal(isParticipating(storage, GUILD_ID, 'u-human'), false);
    assert.equal(contextApi.listActiveContexts(GUILD_ID).some((slot) => slot.userId === 'u-human'), false, 'Stopping excludes public memory from active ballots');
    setParticipation(storage, GUILD_ID, 'u-human', true, mockNow + 1);

    // Two public-memory voters give opposite scores: equal arithmetic mean is
    // exactly neutral, so the ballot is recorded but not recommended.
    setPhysicsDecisionRequesterForTests(async (req) => {
      assert.doesNotMatch(req.role, /^citizen_ballot_jev(?:_b)?$/, 'Final citizen ballots must not use the Jev decision path');
      throw new Error('Final citizen ballot unexpectedly used Decision API');
    });
    splitBallot = true;
    const equalBallot = await contextApi.evaluateProposal(GUILD_ID, {
      proposalId: 'prop-weight-check',
      title: 'Equal weight check',
      summary: 'Verify one equal score per active public-memory citizen and dormant exclusion',
      diffText: '+const test = 1;',
    });
    splitBallot = false;
    assert.equal(equalBallot.totalActiveCitizens, 2, 'Only active public speakers vote');
    const autoVote = equalBallot.entries.find((e) => e.userId === 'u-auto');
    const humanVote = equalBallot.entries.find((e) => e.userId === 'u-human');
    assert.deepEqual(Object.keys(autoVote ?? {}).sort(), ['approvalPct', 'memory', 'reason', 'userId']);
    assert.deepEqual(Object.keys(humanVote ?? {}).sort(), ['approvalPct', 'memory', 'reason', 'userId']);
    assert.equal(autoVote?.approvalPct, 100);
    assert.equal(humanVote?.approvalPct, 0);
    assert.equal(autoVote?.memory.totalMessages, 2);
    assert.deepEqual(autoVote?.memory.selectedIds, ['auto-2', 'auto-1']);
    assert.equal(equalBallot.approvalRatePct, 50);
    assert.equal(equalBallot.recommended, false, 'Exact 50% tie (1.0 vs 1.0) must not pass');
    console.log('[PASS] 4. Active public memory, participation stop, and equal-average ballot verified');

    // 5. Guild /appeal Defense + Sanction Application + Acquittal Revocation + Expiry
    const policeApi = runtime.getService('police');
    const kase = await policeApi.fileCase({
      occurredAtMs: mockNow,
      guildId: GUILD_ID,
      ruleId: 'police/invite-spam',
      targetUserId: 'u-accused',
      severity: 'low',
      evidenceSummary: '外部招待リンク連続投稿の疑い',
      arrested: true, arrestCriterionIndex: 1, arrestEvidence: '連投', arrestObservedText: '連投', arrestReason: '複数チャンネルへの連投が続いている',
    });
    const sanc = await policeApi.applySanction({
      guildId: GUILD_ID,
      caseId: kase.caseId,
      targetUserId: 'u-accused',
      kind: 'role',
      sanctionTier: 'arrest',
      durationMs: 10 * 60_000,
      reason: '仮制裁',
    });
    assert.equal(sanc.status, 'active');
    assert.equal(sanc.kind, 'role');

    // A legacy inbound event must neither prompt the accused nor consume the defense.
    const privateReplies = [];
    await runtime.dispatchEvent({
      type: 'directMessage', messageId: 'dm-1', userId: 'u-accused', username: 'accused',
      content: '誤送信です', createdAtMs: mockNow + 1000,
      raw: { reply: async (payload) => { privateReplies.push(payload); } },
    });
    assert.deepEqual(privateReplies, []);
    assert.equal(storage.polityDb.prepare('SELECT defense_text FROM law_cases WHERE case_id = ?').get(kase.caseId).defense_text, null);
    assert.equal(
      storage.polityDb.prepare(`SELECT status FROM law_sanctions WHERE sanction_id = ?`).get(sanc.sanctionId).status,
      'active',
    );
    let deferredFlags;
    let verdictText = '';
    await runtime.dispatchEvent({
      type: 'interaction', kind: 'command', nameOrId: 'appeal', guildId: GUILD_ID, userId: 'u-accused',
      raw: {
        guildId: GUILD_ID,
        user: { id: 'u-accused' },
        options: {
          getSubcommand: () => 'submit',
          getString: (key) => ({ defense: '訂正した弁明です', case_id: kase.caseId })[key] ?? null,
        },
        deferReply: async (p) => { deferredFlags = p.flags; },
        editReply: async (p) => { verdictText = String(p.content ?? ''); },
      },
    });
    assert.equal(deferredFlags, MessageFlags.Ephemeral);
    assert.match(verdictText, /無罪判決|処分取消/);
    const sancRow = storage.polityDb.prepare(`SELECT status FROM law_sanctions WHERE sanction_id = ?`).get(sanc.sanctionId);
    assert.equal(sancRow.status, 'revoked');
    assert.equal(storage.polityDb.prepare('SELECT defense_text FROM law_cases WHERE case_id = ?').get(kase.caseId).defense_text, '訂正した弁明です');

    // Expiry check (use a fresh open case; already-acquitted cases must refuse new sanctions)
    const kaseExp = await policeApi.fileCase({
      occurredAtMs: mockNow,
      guildId: GUILD_ID,
      ruleId: 'police/invite-spam',
      targetUserId: 'u-exp',
      severity: 'low',
      evidenceSummary: '期限テスト用案件',
      arrested: true, arrestCriterionIndex: 1, arrestEvidence: '連投', arrestObservedText: '連投', arrestReason: '連投が続いている',
    });
    const sancExp = await policeApi.applySanction({
      guildId: GUILD_ID,
      caseId: kaseExp.caseId,
      targetUserId: 'u-exp',
      kind: 'role',
      sanctionTier: 'arrest',
      durationMs: 60_000,
      reason: '期限テスト',
    });
    mockNow += 120_000;
    const expiredCount = await policeApi.expireDueSanctions();
    assert.equal(expiredCount, 1);
    assert.equal(storage.polityDb.prepare(`SELECT status FROM law_sanctions WHERE sanction_id = ?`).get(sancExp.sanctionId).status, 'expired');
    console.log('[PASS] 5. Guild /appeal defense reception, sanction revocation & auto-expiry');

    // 6. Web metadata remains readable; legacy Web profile edits are ignored.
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
    assert.equal(contextApi.listActiveContexts(GUILD_ID).some((slot) => slot.userId === 'u-web-citizen'), false,
      'Legacy Web profile edits must not create or replace public-memory context');
    await pollAndDispatchWebActions({
      guildId: GUILD_ID,
      sinceMs: 0,
      cloudflare: mockBridge,
      storage,
      runtime,
    });
    assert.equal(contextApi.listActiveContexts(GUILD_ID).some((slot) => slot.userId === 'u-web-citizen'), false,
      'Repeated legacy Web edits remain ignored');
    console.log('[PASS] 6. Legacy Web profile edits ignored & live Charter/Laws metadata sync');

    // 7. Strict Two-World Separation:
    //    (a) Real-time spam burst triggers $0 deterministic police case ONLY (ZERO governance AI calls!)
    //    (b) Periodic governance cycle executes full batch + Observer Veto auto-undo!
    let plannerAiCalls = 0;
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'ballot_impact_brief') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.match(userText, /feature\/notes\.mjs|feature\/helper\.mjs|export const label/);
        assert.doesNotMatch(userText, /題名:|概要:/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ impactBrief: '【変わること】機能ディレクトリに補足資料または補助コードを追加します。\n【対象・対象外】変更する追加ファイルだけが対象で、既存の警察や投票ルールは変わりません。\n【良い点】利用者が必要な補足情報や機能を利用できます。\n【懸念・制約】追加ファイルが利用される範囲は実行時に確認する必要があります。' }),
          toolCalls: [], finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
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
    const burstAt = mockNow;
    for (let i = 0; i < 8; i += 1) {
      mockNow = burstAt + i * 500;
      await runtime.dispatchEvent({
        type: 'messageCreate',
        message: {
          id: `flood-${i}`,
          guildId: GUILD_ID,
          channelId: 'ch-general',
          authorId: 'spammer-99',
          authorUsername: 'spammer',
          authorIsBot: false,
          content: '流し',
          createdAtMs: mockNow,
          referenceMessageId: null,
          isThreadStarter: false,
          raw: null,
        },
      });
    }
    const casesAfterBurst = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_cases WHERE guild_id = ?`).get(GUILD_ID).c;
    assert.equal(casesAfterBurst, casesBeforeBurst + 1, 'Real-time police must immediately file private case on flood burst');
    assert.equal(plannerAiCalls, 0, 'Real-time chat events must NEVER wake periodic governance AI!');

    // High-severity mass-mention abuse immediately applies a provisional timeout sanction (revoked if acquitted via /appeal)
    const sanctionsBeforePing = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_sanctions WHERE guild_id = ? AND status = 'active'`).get(GUILD_ID).c;
    for (let i = 0; i < 2; i += 1) {
      mockNow = burstAt + 20_000 + i * 500;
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
          createdAtMs: mockNow,
          referenceMessageId: null,
          isThreadStarter: false,
          raw: null,
        },
      });
    }
    const sanctionsAfterPing = storage.polityDb.prepare(`SELECT COUNT(*) AS c FROM law_sanctions WHERE guild_id = ? AND status = 'active'`).get(GUILD_ID).c;
    assert.equal(sanctionsAfterPing, sanctionsBeforePing + 1, 'High-severity mass-mention abuse must apply provisional cooldown timeout');

    // The old process must not issue a new review after its slot has changed.
    await govApi.runGovernanceCycle(GUILD_ID, { skipChronicle: true });
    assert.equal(plannerAiCalls, 0);
    await runtime.shutdown();
    const bootActive = async () => {
      process.env.POLITY_ACTIVE_COMMIT = watchdog.readState().activeCommit;
      const { runtime: active } = createHostPolityStack({
        repoDir, storage, discord: null, cloudflare: null, ipcClient, now: () => mockNow,
      });
      Object.assign(active.getService('society/archive'), memoryArchive(publicRows));
      await active.reconcileAll();
      bindFixtureReviewer(watchdog, { runtime: active, storage, repoDir, now: () => mockNow,
        currentMemberIds: active.getService('democracy').listActiveContexts(GUILD_ID).map((slot) => slot.userId),
        verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 } });
      return active;
    };
    const runtime8 = await bootActive();
    const govApi8 = runtime8.getService('governance');
    // Now run periodic governance batch explicitly
    const cycleRun = await govApi8.runGovernanceCycle(GUILD_ID, {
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

    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'ballot_impact_brief') return {
        provider: 'openai', model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({ impactBrief: '【変わること】新しい補助機能を一つ追加します。【対象・対象外】補助ファイルが対象です。【良い点】機能を選べます。【懸念・制約】操作が増えます。' }),
        toolCalls: [], finishReason: 'stop', usage: { promptTokens: 10, completionTokens: 10, cachedTokens: 0, estimatedUsd: 0 },
      };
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
                  arguments: JSON.stringify(withRationale({
                    kind: 'build',
                    title: 'First Package',
                    problemStatement: 'Add primary notes file',
                    evidenceSummary: 'same loop part 1',
                    targetPaths: ['laws/society/feature/notes.mjs'],
                  })),
                },
              },
              {
                id: 'h-2b',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify(withRationale({
                    kind: 'coordinate',
                    title: 'Second Package',
                    problemStatement: 'Add secondary helper file',
                    evidenceSummary: 'same loop part 2',
                    targetPaths: ['laws/society/feature/helper.mjs'],
                  })),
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
        const isFirst = userText.includes('題名: First Package');
        if (!isFirst) {
          assert.match(userText, /題名: Second Package/);
        }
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
            { id: 'd-3', type: 'function', function: { name: 'submit_proposal', arguments: JSON.stringify(withRationale({ title, summary: `${title} implemented cleanly` })) } },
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
      if (req.role === 'citizen_slot_eval' || req.role === 'citizen_slot_eval_b') {
        assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel);
        assert.deepEqual(req.tools.map((tool) => tool.function.name).sort(), ['read_personal_history', 'submit_assessment']);
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.doesNotMatch(userText, /userId=|タイトル|概要|CITIZEN_SLOTS.*citizens\[/);
        assert.match(userText, /First Package|Second Package/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ approvalPct: 90, reason: '賛成' }), toolCalls: [], finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({ approvalPct: 90, reason: '賛成' }),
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
          { type: 'noul', noul: 0.9 },
        ]),
      ),
      usage: { promptTokens: 80, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
    }));

    const uniformRun = await govApi8.runGovernanceCycle(GUILD_ID, {
      reason: '統一1ループテスト',
      skipChronicle: true,
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 },
    });
    assert.equal(uniformRun.status, 'completed');
    assert.equal(uniformRun.initiatedProposalIds.length, 1, 'Only the first amendment can be enacted before slot handoff');
    assert.equal(draftedTitlesOrder[0], 'First Package');
    const queuedAfterSlot1 = govApi8.listPendingAmendments(GUILD_ID);
    assert.equal(queuedAfterSlot1.length, 1);
    assert.equal(queuedAfterSlot1[0].cycleRunId, uniformRun.runId);

    const commitAfterSlot1 = watchdog.readState().activeCommit;
    assert.notEqual(commitAfterSlot1, activeHeadBefore8);
    const outgoing = await govApi8.drainPendingAmendments(GUILD_ID);
    assert.equal(outgoing.pausedForSlotSwitch, true);
    assert.equal(outgoing.proposals.length, 0);
    await runtime8.shutdown();
    const rebooted = await bootActive();
    const resumedApi = rebooted.getService('governance');
    const resumed = await resumedApi.drainPendingAmendments(GUILD_ID, {
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 },
    });
    assert.equal(resumed.proposals.length, 1);
    assert.equal(draftedTitlesOrder[1], 'Second Package');
    assert.equal(resumed.proposals[0].baseCommit, commitAfterSlot1);
    assert.equal(resumed.proposals[0].status, 'enacted_post_veto');
    assert.equal(watchdog.readState().activeCommit, resumed.proposals[0].candidateCommit);
    assert.equal(resumedApi.listPendingAmendments(GUILD_ID).length, 0);
    const finalCycleRow = resumedApi.listCycleRuns(GUILD_ID, 5).find((r) => r.runId === uniformRun.runId);
    assert.ok(finalCycleRow);
    assert.equal(finalCycleRow.initiatedProposalIds.length, 2, 'Resumed Slot B proposal must attach to the exact same cycle record');
    await rebooted.shutdown();
    console.log('[PASS] 8. Uniform 1-loop multi-amendment execution & same-cycle Slot B continuation verified');

    setPhysicsAiRequesterForTests(null);
    setPhysicsDecisionRequesterForTests(null);
    storage.close();
  } finally {
    delete process.env.POLITY_ACTIVE_COMMIT;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(runtimeRootDir, { recursive: true, force: true });
  }
}

async function main() {
  console.log('=== Lexernel Complete Feature Verification ===');
  await testLiveWatchdogHotReloadAndMirror();
  await testSelfHealingParliamentAndSocietyFeatures();
  console.log('ALL COMPLETE POLITY OS TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
