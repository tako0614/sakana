import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { classifyAmendmentTier } from '../constitution/amendment.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { createHostPolityStack } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { planSmartVerifyChecks } from '../host/watchdog/dev-env.ts';
import { runIsolatedConstitutionalGate } from '../host/watchdog/gate.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { ProposalSandboxSession } from '../host/watchdog/sandbox.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-observer-tier3';
const SIGNING_KEY = 'dev-env-tier3-signing-key-0123456789abcdef0123456789abcdef';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

async function main() {
  console.log('=== Verifying Isolated Agent Dev Environment & Full-Repo / Tier 3 Constitutional Self-Amendment ===');

  const tmpRoot = mkdtempSync(join(tmpdir(), 'polity-devenv-tier3-'));
  const repoDir = join(tmpRoot, 'repo');
  const runtimeRootDir = join(tmpRoot, 'runtime');
  const prevSecrets = {
    DISCORD_TOKEN: process.env.DISCORD_TOKEN,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    POLITY_SIGNING_KEY: process.env.POLITY_SIGNING_KEY,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    POLITY_OBSERVER_ROLE_ID: process.env.POLITY_OBSERVER_ROLE_ID,
  };

  try {
    // Inject canary secrets into parent process to prove sandbox physically strips EVERY secret!
    process.env.DISCORD_TOKEN = 'CANARY-DISCORD-SECRET-DO-NOT-LEAK';
    process.env.OPENAI_API_KEY = 'CANARY-OPENAI-SECRET-DO-NOT-LEAK';
    process.env.POLITY_SIGNING_KEY = 'CANARY-SIGNING-SECRET-DO-NOT-LEAK';
    process.env.CLOUDFLARE_API_TOKEN = 'CANARY-CF-SECRET-DO-NOT-LEAK';
    process.env.POLITY_OBSERVER_ROLE_ID = OBSERVER_ROLE;

    // Build realistic isolated test repository with real constitution/** + sample laws/src/worker/tests
    mkdirSync(repoDir, { recursive: true });
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Polity Dev']);
    git(repoDir, ['config', 'user.email', 'dev@sakana.local']);
    cpSync(join(REPO_ROOT, 'constitution'), join(repoDir, 'constitution'), { recursive: true });
    mkdirSync(join(repoDir, 'host'), { recursive: true });
    mkdirSync(join(repoDir, 'laws/society/demo'), { recursive: true });
    mkdirSync(join(repoDir, 'engines/vex-bot/vex'), { recursive: true });
    mkdirSync(join(repoDir, 'worker/src/polity'), { recursive: true });
    mkdirSync(join(repoDir, 'tests'), { recursive: true });
    writeFileSync(join(repoDir, 'host/boot.ts'), 'export const hostOnly = true;\n');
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
      assert.ok(info.forbiddenRoots.includes('host/'));
      assert.ok(info.forbiddenRoots.includes('worker/wrangler.jsonc'));

      // Protected / secret paths physically blocked in sandbox read & write
      assert.equal(session.readFile('host/boot.ts').ok, false);
      assert.equal(session.writeFile('host/boot.ts', 'hack').ok, false);
      assert.equal(session.writeFile('.env', 'LEAK=1').ok, false);
      assert.equal(session.writeFile('worker/wrangler.jsonc', '{}').ok, false);
      assert.equal(session.deleteFile('constitution/charter.ts').ok, false);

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

    const policePlan = planSmartVerifyChecks(REPO_ROOT, ['laws/police/rules.ts']);
    assert.ok(policePlan.namedChecks.includes('test_democracy'));
    assert.equal(classifyAmendmentTier(['engines/vex-bot/agent/boundary.ts'], INITIAL_CONSTITUTION), 'forbidden');
    assert.equal(classifyAmendmentTier(['laws/society/vex-bot/api.ts'], INITIAL_CONSTITUTION), 'restricted');
    assert.equal(classifyAmendmentTier(['laws/society/vex-bot/index.ts'], INITIAL_CONSTITUTION), 'ordinary');
    assert.equal(classifyAmendmentTier(['worker/wrangler.jsonc'], INITIAL_CONSTITUTION), 'forbidden');
    console.log('[PASS] 2. Smart adaptive verification matrix & full-repo Tier classification verified');

    // 3. End-to-End Tier 3 Constitutional Self-Amendment:
    //    Planner queues `constitution/charter.ts` -> Legislator uses dev-env tools (read_file, edit_file, git_diff,
    //    run_check, run_verify, submit_proposal) -> Court Tier 3 review -> Citizen Ballot (Score > 0) ->
    //    H_old Double Lock (rejects if ballot <= 0 OR 0 Observer votes; enacts onto Slot B when BOTH pass!)
    const watchdog = new PolityWatchdog({
      repoDir,
      runtimeRootDir,
      signingKey: SIGNING_KEY,
      entryRelPath: 'verify.mjs',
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
    await runtime.reconcileAll();

    const democracy = runtime.getService('democracy');
    democracy.setHumanContext(GUILD_ID, 'cit-1', '自分のコンテキスト枠をもう少し長く書けるように2500文字へ拡張してほしい。');
    democracy.setHumanContext(GUILD_ID, 'cit-2', '枠の拡張には賛成。より丁寧に意見を伝えられる。');

    let plannerTurn = 0;
    let legislatorTurn = 0;
    let sawTier3CourtPrompt = false;
    let sawForbiddenRejectInPlanner = false;

    setPhysicsDecisionRequesterForTests(async (req) => ({
      provider: req.spec.provider,
      model: req.spec.model,
      answers: Object.fromEntries(
        Object.keys(req.questions).map((k) => [
          k,
          { type: 'choice', choice: 'support', probabilities: { support: 1, oppose: 0, irrelevant: 0 } },
        ]),
      ),
      usage: { promptTokens: 80, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
    }));
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'periodic_governance_planner') {
        plannerTurn += 1;
        if (plannerTurn === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              // Attempt forbidden host/ path (must be rejected cleanly by planner tool)
              {
                id: 'pl-forbid',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify({
                    kind: 'build',
                    title: '禁止パス試行',
                    problemStatement: 'host編集テスト',
                    evidenceSummary: 'test',
                    targetPaths: ['host/boot.ts'],
                  }),
                },
              },
              // Queue legitimate Tier 3 Constitutional Amendment targeting constitution/charter.ts!
              {
                id: 'pl-tier3',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify({
                    kind: 'build',
                    title: '市民コンテキスト枠の上限を2500文字へ拡張（憲法改正）',
                    problemStatement: '市民全員が2500文字への枠拡張を求めている',
                    evidenceSummary: '2名の市民枠で明確に要望',
                    targetPaths: ['constitution/charter.ts'],
                  }),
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
              {
                id: 'leg-1',
                type: 'function',
                function: {
                  name: 'edit_file',
                  arguments: JSON.stringify({
                    path: 'constitution/charter.ts',
                    target: 'maxCitizenContextChars: 2000,',
                    replacement: 'maxCitizenContextChars: 2500,',
                  }),
                },
              },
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
        assert.match(toolResults, /"closureCheck":\{"ok":true/, 'git_diff tool must report live closure pass');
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
                arguments: JSON.stringify({
                  title: '市民コンテキスト枠を2500文字へ拡張（憲法改正）',
                  summary: 'constitution/charter.ts の maxCitizenContextChars を 2000 から 2500 へ拡張する Tier 3 憲法改正。',
                }),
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

      if (req.role === 'citizen_slot_eval') {
        const txt = req.messages.map((m) => m.content ?? '').join('\n');
        const ids = [...txt.matchAll(/userId="([^"]+)"/g)].map((m) => m[1]);
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ votes: ids.map((id) => ({ userId: id, relevant: true, approvalPct: 100, reason: '枠の拡張に賛成' })) }),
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
    const cycle = await gov.runGovernanceCycle(GUILD_ID, {
      skipChronicle: true,
      verifyCommand: { cmd: process.execPath, args: ['verify.mjs'], timeoutMs: 10_000 },
    });

    assert.equal(sawForbiddenRejectInPlanner, true, 'Planner must reject forbidden host/ target paths');
    assert.equal(sawTier3CourtPrompt, true, 'Court must use dedicated Tier 3 constitutional review prompt');
    assert.equal(cycle.initiatedProposalIds.length, 1);
    const propId = cycle.initiatedProposalIds[0];
    const propRow = storage.polityDb.prepare(`SELECT * FROM proposals WHERE proposal_id = ?`).get(propId);
    assert.equal(propRow.tier, 'constitutional');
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
    const blockedByBallot = runIsolatedConstitutionalGate({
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
            supportCount: 0,
            opposeCount: 2,
            abstainCount: 0,
            relevantWeight: 2,
            weightedMargin: -80,
          },
        },
      },
      signingKey: SIGNING_KEY,
    });
    assert.equal(blockedByBallot.approved, false, 'H_old MUST block Tier 3 when citizen ballot approval <= 50% even with Observer approval!');

    // Advance 25h + verify signed Observer approval via Watchdog IPC -> Watchdog enacts Tier 3 Constitutional Amendment onto Slot B!
    await ipcClient.call('verify_web_action', { action: obsApproveVote });
    mockNow += 25 * 3600 * 1000;
    const outcome = await gov.publishAndAdvanceProposal(propId);
    assert.equal(outcome.enacted, true, `Tier 3 enactment failed: ${outcome.reason}`);
    assert.equal(outcome.status, 'finalized');
    assert.equal(watchdog.readState().activeCommit, String(propRow.candidate_commit));
    const liveCharter = readFileSync(join(watchdog.activeLinkPath, 'constitution/charter.ts'), 'utf8');
    assert.match(liveCharter, /maxCitizenContextChars: 2500/);
    console.log('[PASS] 3. Full E2E Tier 3 Constitutional Self-Amendment (Planner -> DevEnv Legislator -> Court -> Ballot + Observer Double Lock -> Slot B) verified');

    setPhysicsAiRequesterForTests(null);
    setPhysicsDecisionRequesterForTests(null);
    await runtime.shutdown();
    storage.close();
  } finally {
    for (const [k, v] of Object.entries(prevSecrets)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  }

  console.log('ALL DEV-ENV & TIER 3 CONSTITUTIONAL SELF-AMENDMENT TESTS PASSED!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
