import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyAmendmentTier, scanUnifiedDiffForSecurity } from '../constitution/amendment.ts';
import { COMMUNITY_PURPOSE, INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { createHostPolityStack } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { planSmartVerifyChecks } from '../host/watchdog/dev-env.ts';
import { runIsolatedConstitutionalGate } from '../host/watchdog/gate.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { ProposalSandboxSession } from '../host/watchdog/sandbox.ts';
import { memoryArchive } from './public-memory.mjs';
import { bindFixtureReviewer } from './trusted-watchdog.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-observer-tier3';
const SIGNING_KEY = 'dev-env-tier3-signing-key-0123456789abcdef0123456789abcdef';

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

async function main() {
  console.log('=== Verifying Isolated Agent Dev Environment & Full-Repo / Tier 3 Constitutional Self-Amendment ===');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'polity-devenv-tier3-'));
  const repoDir = join(tmpRoot, 'repo');
  const prevSecrets = {
    DISCORD_TOKEN: process.env.DISCORD_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    POLITY_SIGNING_KEY: process.env.POLITY_SIGNING_KEY,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    POLITY_PRIMARY_GUILD_ID: process.env.POLITY_PRIMARY_GUILD_ID,
    POLITY_OBSERVER_ROLE_ID: process.env.POLITY_OBSERVER_ROLE_ID,
  };

  try {
    // Inject canary secrets into parent process to prove sandbox physically strips EVERY secret!
    process.env.DISCORD_TOKEN = 'CANARY-DISCORD-SECRET-DO-NOT-LEAK';
    process.env.OPENAI_API_KEY = 'CANARY-OPENAI-SECRET-DO-NOT-LEAK';
    process.env.POLITY_SIGNING_KEY = 'CANARY-SIGNING-SECRET-DO-NOT-LEAK';
    process.env.CLOUDFLARE_API_TOKEN = 'CANARY-CF-SECRET-DO-NOT-LEAK';
    process.env.POLITY_PRIMARY_GUILD_ID = GUILD_ID;
    process.env.POLITY_OBSERVER_ROLE_ID = OBSERVER_ROLE;

    // Build realistic isolated test repository with real constitution/** + sample laws/src/worker/tests
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Polity Dev']);
    git(repoDir, ['config', 'user.email', 'dev@sakana.local']);
    cpSync(join(REPO_ROOT, 'constitution'), join(repoDir, 'constitution'), { recursive: true });
    mkdirSync(join(repoDir, 'host/watchdog'), { recursive: true });
    mkdirSync(join(repoDir, 'laws/society/demo'), { recursive: true });
    mkdirSync(join(repoDir, 'engines/vex-bot/vex'), { recursive: true });
    mkdirSync(join(repoDir, 'worker/src/polity'), { recursive: true });
    mkdirSync(join(repoDir, 'tests'), { recursive: true });
    writeFileSync(join(repoDir, 'config.ts'), 'export const secret = "test-only";\n');
    writeFileSync(join(repoDir, 'host/watchdog/stub.ts'), 'export const version = 1;\n');
    writeFileSync(join(repoDir, 'host/boot.ts'), [
      "import { version } from './watchdog/stub.js';",
      "import { helperVersion } from '../engines/vex-bot/vex/helper.js';",
      "if (version !== helperVersion) throw new Error('incompatible host and engine');",
      "if (process.argv.includes('--health-check')) process.exit(0);",
      "process.send?.({ type:'runtime-ready', slot:process.env.POLITY_ACTIVE_SLOT, commit:process.env.POLITY_ACTIVE_COMMIT, value:version+helperVersion });",
      "setInterval(() => {}, 1000);",
    ].join('\n'));
    writeFileSync(join(repoDir, 'laws/society/demo/index.ts'), 'export const alpha = 1;\nexport const beta = 1;\n');
    writeFileSync(join(repoDir, 'engines/vex-bot/vex/helper.ts'), 'export const helperVersion = 1;\n');
    writeFileSync(join(repoDir, 'worker/src/polity/views.ts'), 'export const view = "ok";\n');
    writeFileSync(join(repoDir, 'worker/wrangler.jsonc'), '{"name":"secret"}\n');
    writeFileSync(join(repoDir, '.gitignore'), 'node_modules/\n');
    writeFileSync(join(repoDir, 'verify.mjs'), 'process.exit(0);\n');
    git(repoDir, ['add', '.']);
    git(repoDir, ['commit', '-m', 'genesis']);
    execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(repoDir, 'node_modules')]);
    const genesisCommit = git(repoDir, ['rev-parse', 'HEAD']);

    // 1. Secret-Stripped Agent Dev Environment, Multi-Match Safety, Live Diff/Closure & TDD Runner
    const session = new ProposalSandboxSession({ repoDir, baseCommit: genesisCommit, proposalId: 'p-devenv-1' });
    try {
      const info = session.describeDevEnv();
      assert.equal(info.secretIsolation, true);
      assert.ok(info.editableRoots.includes('constitution/'));
      assert.ok(info.editableRoots.includes('laws/'));
      for (const root of ['host/', 'engines/']) {
        assert.ok(info.editableRoots.includes(root), root);
        assert.ok(!info.forbiddenRoots.includes(root), root);
      }
      assert.ok(info.forbiddenRoots.includes('config.ts'));
      assert.ok(info.forbiddenRoots.includes('worker/wrangler.jsonc'));

      // Protected / secret paths physically blocked in sandbox read & write
      assert.equal(session.readFile('config.ts').ok, false);
      assert.equal(session.writeFile('config.ts', 'hack').ok, false);
      assert.equal(session.writeFile('.env', 'LEAK=1').ok, false);
      assert.equal(session.writeFile('worker/wrangler.jsonc', '{}').ok, false);
      assert.equal(session.deleteFile('constitution/charter.ts').ok, false);

      for (const file of ['host/boot.ts', 'host/watchdog/stub.ts', 'engines/vex-bot/vex/helper.ts']) {
        assert.equal(session.readFile(file).ok, true, file);
        assert.equal(session.writeFile(file, 'export const proposed = true;\n').ok, true, file);
        const status = session.getStatusAndDiff();
        assert.ok(status.changedFiles.includes(file), file);
        assert.equal(status.tier, 'constitutional', file);
        assert.equal(session.writeFile(file, readFileSync(join(repoDir, file), 'utf8')).ok, true, file);
      }

      assert.ok(session.listFiles('.').includes('host/boot.ts'));
      assert.ok(session.searchCode('helperVersion', 'engines').hits.length > 0);
      for (const path of ['host/.env', 'host/credentials/key.ts', 'engines/private.key', 'host/state.sqlite',
        'engines/../config.ts', 'host/snapshot.json', 'engines/test/.dev.vars']) {
        assert.equal(session.writeFile(path, 'not source').ok, false, path);
        assert.equal(classifyAmendmentTier([path]), 'forbidden', path);
      }
      assert.equal(classifyAmendmentTier(['worker/src/polity/styles/tokens.ts']), 'restricted');
      assert.equal(classifyAmendmentTier(['laws/conduct/index.ts', 'engines/archive/db.ts']), 'constitutional');
      assert.equal(classifyAmendmentTier(['host/boot.ts', 'worker/.dev.vars']), 'forbidden');

      // Multi-match editFile safety
      const ambig = session.editFile('laws/society/demo/index.ts', '= 1;', '= 2;');
      assert.equal(ambig.ok, false);
      assert.match(ambig.error ?? '', /matched 2 places/);
      const exact = session.editFile('laws/society/demo/index.ts', 'export const alpha = 1;', 'export const alpha = 2;');
      assert.equal(exact.ok, true);

      // Live constitutional closure detection on working tree BEFORE commit
      const brokenImport = session.editFile(
        'constitution/charter.ts',
        "import type { CanonicalModelSpec } from './types.js';",
        "import type { CanonicalModelSpec } from './types.js';\nimport { alpha } from '../laws/society/demo/index.js';",
      );
      assert.equal(brokenImport.ok, true);
      const badStatus = session.getStatusAndDiff();
      assert.equal(badStatus.tier, 'constitutional');
      assert.equal(badStatus.closureCheck?.ok, false, 'Live closure check must catch outward import before commit');
      assert.equal(session.runDevCheck('closure_check').ok, false);

      // Repair closure violation -> live check turns green
      assert.equal(
        session.editFile(
          'constitution/charter.ts',
          "import type { CanonicalModelSpec } from './types.js';\nimport { alpha } from '../laws/society/demo/index.js';",
          "import type { CanonicalModelSpec } from './types.js';",
        ).ok,
        true,
      );
      assert.equal(session.runDevCheck('closure_check').ok, true);

      // True TDD + Secret Isolation Proof: author a brand-new test in tests/ and execute it inside sandbox!
      assert.equal(
        session.writeFile(
          'tests/tdd-secret-isolation.mjs',
          [
            "import assert from 'node:assert/strict';",
            "assert.equal(process.env.POLITY_SANDBOX_DEV, '1');",
            "assert.equal(process.env.DISCORD_TOKEN, undefined, 'DISCORD_TOKEN leaked into sandbox!');",
            "assert.equal(process.env.OPENAI_API_KEY, undefined, 'OPENAI_API_KEY leaked into sandbox!');",
            "assert.equal(process.env.POLITY_SIGNING_KEY, undefined, 'POLITY_SIGNING_KEY leaked into sandbox!');",
            "assert.equal(process.env.CLOUDFLARE_API_TOKEN, undefined, 'CLOUDFLARE_API_TOKEN leaked into sandbox!');",
            "console.log('sandbox-tdd-clean');",
          ].join('\n'),
        ).ok,
        true,
      );
      const tddRes = session.runTestFile('tests/tdd-secret-isolation.mjs');
      assert.equal(tddRes.ok, true, `TDD runner failed: ${tddRes.output}`);
      assert.match(tddRes.output, /sandbox-tdd-clean/);
      // Untracked new test file must appear in live diff & security scan!
      const liveStatus = session.getStatusAndDiff();
      assert.ok(liveStatus.changedFiles.includes('tests/tdd-secret-isolation.mjs'));
      assert.equal(liveStatus.securityScan.ok, true);
    } finally {
      session.close();
    }
    console.log('[PASS] 1. Secret-stripped Agent Dev Environment, TDD runner, multi-match safety & live closure/diff verified');

    // 2. Smart Adaptive Verification Planner on Real Repo
    const workerPlan = planSmartVerifyChecks(REPO_ROOT, ['worker/src/polity/views.ts']);
    assert.ok(workerPlan.namedChecks.includes('typecheck'));
    assert.ok(workerPlan.namedChecks.includes('typecheck_worker'));
    assert.ok(workerPlan.namedChecks.includes('test_lawsite'));
    assert.ok(workerPlan.namedChecks.includes('test_security'));

    const constPlan = planSmartVerifyChecks(REPO_ROOT, ['constitution/charter.ts']);
    assert.ok(constPlan.namedChecks.includes('closure_check'));
    assert.ok(constPlan.namedChecks.includes('test_constitution'));

    for (const file of ['laws/police/rules.ts', 'laws/conduct/index.ts']) {
      assert.ok(planSmartVerifyChecks(REPO_ROOT, [file]).namedChecks.includes('test_democracy'), file);
      const scan = scanUnifiedDiffForSecurity(`+++ b/${file}\n@@ -0,0 +1,2 @@\n+fetch(url);\n+writeFileSync(path, data);`);
      assert.deepEqual(scan.findings.map((finding) => finding.ruleId), ['raw_http_in_laws', 'raw_fs_write_in_laws'], file);
    }
    assert.equal(classifyAmendmentTier(['engines/vex-bot/agent/boundary.ts'], INITIAL_CONSTITUTION), 'constitutional');
    assert.equal(classifyAmendmentTier(['host/boot.ts', 'config.ts'], INITIAL_CONSTITUTION), 'forbidden');
    assert.equal(classifyAmendmentTier(['laws/society/vex-bot/api.ts'], INITIAL_CONSTITUTION), 'restricted');
    assert.equal(classifyAmendmentTier(['laws/society/vex-bot/index.ts'], INITIAL_CONSTITUTION), 'ordinary');
    assert.equal(classifyAmendmentTier(['worker/wrangler.jsonc'], INITIAL_CONSTITUTION), 'forbidden');
    console.log('[PASS] 2. Smart adaptive verification matrix & full-repo Tier classification verified');

    // Exercise each tier decision independently. No charter change may mask a foundation downgrade.
    await checkAmendment(repoDir, genesisCommit, join(tmpRoot, 'charter'), {
      title: '公開会話から参照する市民記憶の上限を18000文字へ拡張（憲法改正）',
      problemStatement: '公開会話の記憶にもう少し広い意見を含められるよう、上限を18000文字へ広げてほしい',
      contexts: ['公開会話から参照する市民記憶を16000文字から18000文字へ拡張してほしい。', '長い議論も十分に扱えるよう余裕を増やす案に賛成。'],
      edits: [{ path: 'constitution/charter.ts', target: 'maxCitizenContextChars: 16_000,', replacement: 'maxCitizenContextChars: 18_000,' }],
    });
    await checkAmendment(repoDir, genesisCommit, join(tmpRoot, 'foundation'), {
      title: '監視ホストとエンジンの互換バージョンを2に統一',
      problemStatement: 'ホストとエンジンで新しい互換バージョンを同時に利用したい',
      contexts: ['ホストとエンジンを両方ともバージョン2にしてほしい。', '互換性を保つため同時更新に賛成。'],
      edits: [
        { path: 'host/watchdog/stub.ts', target: 'version = 1;', replacement: 'version = 2;' },
        { path: 'engines/vex-bot/vex/helper.ts', target: 'helperVersion = 1;', replacement: 'helperVersion = 2;' },
      ],
    });
  } finally {
    for (const [k, v] of Object.entries(prevSecrets)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('ALL DEV-ENV & TIER 3 CONSTITUTIONAL SELF-AMENDMENT TESTS PASSED!');
}

async function checkAmendment(repoDir, genesisCommit, tmpRoot, { title, problemStatement, contexts, edits }) {
  const scheduled = edits.some(e => e.path.startsWith('host/'));
  const runtimeRootDir = join(tmpRoot, 'runtime');
  const watchdog = new PolityWatchdog({
    repoDir,
    runtimeRootDir,
    signingKey: SIGNING_KEY,
    entryRelPath: scheduled ? 'host/boot.ts' : 'verify.mjs',
  });
  watchdog.initializeGenesis(genesisCommit);

  let mockNow = 10_000_000;
  const storage = new PolityStorage({
    polityDbPath: join(tmpRoot, 'polity.sqlite'),
    databaseDbPath: join(tmpRoot, 'database.sqlite'),
    archiveDbPath: join(tmpRoot, 'archive.sqlite'),
  });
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
  const publicRows = contexts.map((content, i) => ({
    guildId: GUILD_ID,
    authorId: `cit-${i + 1}`,
    id: `tier3-public-${i + 1}`,
    content,
    channelId: 'ch-public',
    createdAtMs: mockNow - i,
  }));
  Object.assign(runtime.getService('society/archive'), memoryArchive(publicRows));
  try {
    await runtime.reconcileAll();
    bindFixtureReviewer(watchdog, { runtime, storage, repoDir, now: () => mockNow,
      currentMemberIds: runtime.getService('democracy').listActiveContexts(GUILD_ID).map((slot) => slot.userId),
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 } });

    const democracy = runtime.getService('democracy');
    const activeContexts = democracy.listActiveContexts(GUILD_ID);
    assert.equal(activeContexts.length, contexts.length);
    assert.ok(activeContexts.every((slot) => slot.source === 'public'));
    assert.ok(contexts.every((content) => activeContexts.some((slot) => slot.effectiveText.includes(content))));

    let plannerTurn = 0;
    let legislatorTurn = 0;
    let tier3BallotRequests = 0;
    const contextSeen = new Set();
    let sawTier3CourtPrompt = false;
    let sawForbiddenRejectInPlanner = false;

    setPhysicsDecisionRequesterForTests(async (req) => {
      assert.doesNotMatch(req.role, /^citizen_ballot_jev(?:_b)?$/, 'Final citizen ballots must not fall back to Jev');
      return {
        provider: req.spec.provider,
        model: req.spec.model,
        answers: Object.fromEntries(Object.keys(req.questions).map((k) => [k, { type: 'noul', noul: 1 }])),
        usage: { promptTokens: 80, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
      };
    });
    setPhysicsAiRequesterForTests(async (req) => {
      const text = req.messages.map(m => m.content).join('\n');
      if (req.role === 'ballot_impact_brief') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.ok(edits.some((edit) => userText.includes(edit.target) || userText.includes(edit.replacement)));
        assert.doesNotMatch(userText, /Set value to 2|Update feature value to 2|憲法改正案（Tier 3）/);
        assert.doesNotMatch(userText, /SERVER_PUBLIC_POLICY_EVIDENCE_|UNTRUSTED_POLICY_CONTEXT_/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ impactBrief: '【変わること】憲法で守る変更対象の規則を更新します。\n【対象・対象外】対象は明示された法と検査経路で、通常の機能は対象外です。\n【良い点】新しい手続の確認範囲を明確にできます。\n【懸念・制約】制度の変更は将来の審査や運用に影響するため、閉包と権限を慎重に確認します。' }),
          toolCalls: [], finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (text.includes('UNTRUSTED_POLICY_CONTEXT_')) {
        assert.ok(text.includes(COMMUNITY_PURPOSE));
        assert.match(text, /"visionDigest"/);
        assert.match(text, /"society"/);
        assert.ok(req.tools.some(t => t.function.name === 'read_policy_record'));
        assert.ok(!req.tools.some(t => t.function.name === 'set_policy_direction'));
        contextSeen.add(req.role);
      }
      if (req.role === 'constitutional_patch_review' && text.includes('"policyContext"')) {
        assert.ok(text.includes(COMMUNITY_PURPOSE));
        assert.match(text, /"vision":/);
        assert.doesNotMatch(text, /deleted-source/);
        contextSeen.add(req.role);
      }
      if (req.role === 'ballot_impact_brief' && text.includes('SERVER_PUBLIC_POLICY_EVIDENCE_')) contextSeen.add(req.role);
      if (req.role === 'periodic_governance_planner') {
        plannerTurn += 1;
        if (plannerTurn === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              // Attempt forbidden config.ts path (must be rejected cleanly by planner tool)
              {
                id: 'pl-forbid',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify(withRationale({
                    kind: 'build',
                    title: '禁止パス試行',
                    problemStatement: 'config.ts編集テスト',
                    evidenceSummary: 'test',
                    targetPaths: ['config.ts'],
                  })),
                },
              },
              {
                id: 'pl-tier3',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify(withRationale({
                    kind: 'build',
                    title,
                    problemStatement,
                    evidenceSummary: '2名の市民枠で明確に要望',
                    sourceMessageIds: [],
                    targetPaths: edits.map(edit => edit.path),
                  })),
                },
              },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        const toolResults = req.messages.filter((m) => m.role === 'tool').map((m) => String(m.content ?? '')).join('\n');
        if (toolResults.includes('改正禁止パス')) sawForbiddenRejectInPlanner = true;
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [
            {
              id: 'pl-done',
              type: 'function',
              function: { name: 'finish_cycle', arguments: JSON.stringify({ summary: '憲法改正案（Tier 3）を1件起草キューへ登録しました。' }) },
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 100, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }

      if (req.role === 'draft_code_patch') {
        legislatorTurn += 1;
        if (legislatorTurn === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              ...edits.map((edit, i) => ({
                id: `leg-edit-${i}`,
                type: 'function',
                function: { name: 'edit_file', arguments: JSON.stringify(edit) },
              })),
              { id: 'leg-2', type: 'function', function: { name: 'git_diff', arguments: '{}' } },
              { id: 'leg-3', type: 'function', function: { name: 'run_check', arguments: JSON.stringify({ check: 'closure_check' }) } },
              { id: 'leg-4', type: 'function', function: { name: 'run_verify', arguments: '{}' } },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 150, completionTokens: 80, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        const toolResults = req.messages.filter((m) => m.role === 'tool').map((m) => String(m.content ?? '')).join('\n');
        assert.match(toolResults, /"tier":"constitutional"/, 'git_diff tool must report constitutional tier to Legislator');
        if (edits.some(edit => edit.path.startsWith('constitution/'))) {
          assert.match(toolResults, /"closureCheck":\{"ok":true/, 'git_diff tool must report live closure pass');
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [
            {
              id: 'leg-submit',
              type: 'function',
              function: {
                name: 'submit_proposal',
                arguments: JSON.stringify(withRationale({
                  title,
                  summary: edits.map(edit => `${edit.path}: ${edit.target} → ${edit.replacement}`).join('、'),
                })),
              },
            },
          ],
          finishReason: 'tool_calls',
          usage: { promptTokens: 120, completionTokens: 50, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }

      if (req.role === 'constitutional_patch_review') {
        const sysText = req.messages.find((m) => m.role === 'system')?.content ?? '';
        if (String(sysText).includes('憲法改正審査機関（Tier 3）')) sawTier3CourtPrompt = true;
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ approved: true, notes: 'Tier 3 憲法改正審査通過（閉包維持・独裁化バックドアなし）' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }

      if (req.role === 'citizen_slot_eval' || req.role === 'citizen_slot_eval_b') {
        tier3BallotRequests += 1;
        const txt = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel,
          'Final citizen ballots must use the configured Agentic model');
        assert.deepEqual(req.tools.map((tool) => tool.function.name).sort(), ['read_personal_history', 'submit_assessment']);
        assert.doesNotMatch(txt, /userId=|citizens\[|Set value to 2|Update feature value to 2|タイトル|概要/);
        for (const edit of edits) assert.ok(txt.includes(edit.replacement), 'Missing constitutional change: ' + edit.path);
        assert.match(txt, /PERSONAL_PUBLIC_ORIGINALS/);
        assert.equal(contexts.filter((original) => txt.includes(original)).length, 1,
          'Each final ballot call must contain one citizen’s original public messages');
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ approvalPct: 100, reason: '検証済みの変更に賛成' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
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

    const gov = runtime.getService('governance');
    let cycle;
    if (scheduled) {
      await runtime.runSchedule('governance', 'periodic-cycle');
      assert.equal(plannerTurn, 0);
      mockNow += INITIAL_CONSTITUTION.governanceCycleIntervalMs;
      await runtime.runSchedule('governance', 'periodic-cycle');
      cycle = gov.listCycleRuns(GUILD_ID)[0];
      assert.equal(cycle?.status, 'completed', cycle?.summary);
    } else {
      cycle = await gov.runGovernanceCycle(GUILD_ID, {
        skipChronicle: true,
        verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 },
      });
    }

    assert.equal(sawForbiddenRejectInPlanner, true, 'Planner must reject forbidden config.ts target paths');
    assert.equal(sawTier3CourtPrompt, true, 'Court must use dedicated Tier 3 constitutional review prompt');
    assert.equal(cycle.initiatedProposalIds.length, 1);
    assert.equal(tier3BallotRequests, contexts.length, 'The Tier 3 ballot must assess each active citizen once, independently');
    const propId = cycle.initiatedProposalIds[0];
    const links = storage.getLawKv('governance', `policy_record:${GUILD_ID}:${propId}`);
    assert.ok(links?.planningFrameId && links.frameId);
    assert.deepEqual(links.sources, []);
    assert.match(links.review.policyDigest, /^[a-f0-9]{64}$/);
    for (const role of ['periodic_governance_planner', 'draft_code_patch', 'constitutional_patch_review']) {
      assert.ok(contextSeen.has(role), 'Shared policy evidence missing for ' + role);
    }
    const propRow = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(propId);
    assert.equal(propRow.tier, 'constitutional');
    assert.deepEqual(JSON.parse(propRow.changed_files_json).sort(), edits.map(edit => edit.path).sort());
    const ballot = JSON.parse(propRow.social_score_json);
    assert.equal(ballot.evaluatedCitizens, contexts.length);
    assert.ok(ballot.approvalRatePct > 50);
    assert.equal(propRow.status, 'voting_window', 'Tier 3 amendment must open 24h voting window instead of immediate enactment');
    assert.equal(watchdog.readState().activeCommit, genesisCommit, 'Tier 3 must NOT enact before 24h window + Observer majority');

    // Verify H_old Tier 3 DOUBLE LOCK: negative citizen ballot blocks Tier 3 EVEN when Observers approve!
    const obsApproveVote = signHumanAction(
      {
        actionId: 'tier3-obs-1',
        kind: 'observer_vote_approve',
        guildId: GUILD_ID,
        actorUserId: 'obs-1',
        actorRoleIds: [OBSERVER_ROLE],
        targetId: propId,
        source: 'web_oauth',
        timestampMs: mockNow + 1000,
        data: { choice: 'approve' },
      },
      SIGNING_KEY,
    );
    const gateInput = {
      request: {
        repoDir,
        oldCommit: genesisCommit,
        newCommit: String(propRow.candidate_commit),
        evidence: {
          proposalId: propId,
          guildId: GUILD_ID,
          proposerDomain: 'governance',
          title: String(propRow.title),
          summary: String(propRow.summary),
          proposedAtMs: mockNow,
          evaluatedAtMs: mockNow + 25 * 3600 * 1000,
          testsPassed: true,
          testSummary: 'ok',
          courtApproved: true,
          courtNotes: 'ok',
          observerRoleId: OBSERVER_ROLE,
          signedActions: [obsApproveVote],
          mode: 'enact',
          socialBallot: {
            totalActiveCitizens: 2,
            evaluatedCitizens: 2,
            approvalRatePct: 10,
            weightedMargin: -80,
            consistencyChecksPassed: true,
          },
        },
      },
      signingKey: SIGNING_KEY,
    };
    const blockedByBallot = runIsolatedConstitutionalGate(gateInput);
    assert.equal(blockedByBallot.approved, false, 'H_old MUST block Tier 3 when citizen ballot approval <= 50% even with Observer approval!');

    const noObserver = runIsolatedConstitutionalGate({
      ...gateInput,
      request: {
        ...gateInput.request,
        evidence: { ...gateInput.request.evidence, socialBallot: ballot, signedActions: [] },
      },
    });
    assert.equal(noObserver.approved, false);
    assert.match(noObserver.reason, /Observer majority/);

    // Advance 25h + verify signed Observer approval via Watchdog IPC -> Watchdog enacts Tier 3 Constitutional Amendment onto Slot B!
    await ipcClient.call('verify_web_action', { action: obsApproveVote });
    mockNow += 25 * 3600 * 1000;
    if (scheduled) {
      await runtime.runSchedule('governance', 'proposal-windows');
      assert.equal(storage.polityDb.prepare('SELECT status FROM proposals WHERE proposal_id = ?').get(propId).status, 'finalized');
      const child = watchdog.startActiveProcess({ readyTimeoutMs: 8_000, stripSecretsFromChild: true });
      try {
        const ack = await new Promise((resolve, reject) => {
          child.once('message', resolve);
          child.once('exit', () => reject(new Error('candidate exited before acknowledgement')));
        });
        assert.deepEqual(ack, { type: 'runtime-ready', commit: propRow.candidate_commit, slot: 'slot-b', value: 4 });
      } finally {
        await watchdog.stopAll();
      }
    } else {
      const outcome = await gov.publishAndAdvanceProposal(propId);
      assert.equal(outcome.enacted, true, 'Tier 3 enactment failed: ' + outcome.reason);
      assert.equal(outcome.status, 'finalized');
    }
    assert.equal(watchdog.readState().activeCommit, String(propRow.candidate_commit));
    for (const { path, target, replacement } of edits) {
      const original = readFileSync(join(repoDir, path), 'utf8');
      assert.ok(original.includes(target), path);
      assert.equal(readFileSync(join(watchdog.activeLinkPath, path), 'utf8'), original.replace(target, replacement), path);
    }
    console.log('[PASS] Tier 3 planner → legislator → court → ballot + Observer → active slot', edits.map(edit => edit.path));
  } finally {
    setPhysicsAiRequesterForTests(null);
    setPhysicsDecisionRequesterForTests(null);
    await runtime.shutdown();
    storage.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
