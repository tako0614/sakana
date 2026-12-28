import { authorizeFixture } from './trusted-watchdog.mjs';
import { citizenMandate } from './citizen-mandate.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeAuditHash,
  GENESIS_AUDIT_HASH,
  verifyAuditChain,
} from '../constitution/audit.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { ConstitutionalRuntime } from '../constitution/runtime.ts';
import {
  PhysicsAiClient,
  sanitizeToolConversation,
  setPhysicsAiRequesterForTests,
} from '../host/physics/ai.ts';
import { signHumanAction, verifyHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { runIsolatedConstitutionalGate } from '../host/watchdog/gate.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'test-physical-host-signing-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-observer-1';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempPolityRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'polity-test-repo-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Polity Test']);
  git(dir, ['config', 'user.email', 'test@sakana.local']);

  cpSync(join(REPO_ROOT, 'constitution'), join(dir, 'constitution'), { recursive: true });
  mkdirSync(join(dir, 'engines', 'shared'), { recursive: true });
  writeFileSync(join(dir, 'engines', 'shared', 'stub.ts'), 'export const version = 1;\n');
  mkdirSync(join(dir, 'host', 'watchdog'), { recursive: true });
  mkdirSync(join(dir, 'laws', 'society', 'demo'), { recursive: true });
  mkdirSync(join(dir, 'laws', 'rules', 'demo-rule'), { recursive: true });

  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'test-polity', type: 'module' }, null, 2));
  writeFileSync(join(dir, 'host', 'watchdog', 'stub.ts'), 'export const hostFixed = true;\n');
  writeFileSync(join(dir, 'laws', 'society', 'demo', 'index.ts'), 'export const greeting = "v1";\n');
  writeFileSync(join(dir, 'laws', 'rules', 'demo-rule', 'index.ts'), 'export const maxBurst = 5;\n');

  // Symlink node_modules so isolated gate & watchdog use host tsx loader.
  execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules')]);

  git(dir, ['add', 'constitution', 'host', 'engines', 'laws', 'package.json']);
  git(dir, ['commit', '-m', 'genesis']);
  const genesisCommit = git(dir, ['rev-parse', 'HEAD']);
  return { dir, genesisCommit };
}

function makeVote(kind, userId, proposalId, roleIds = [OBSERVER_ROLE], timestampMs = Date.now()) {
  return signHumanAction(
    {
      actionId: `act-${kind}-${userId}-${timestampMs}-${Math.random().toString(36).slice(2, 6)}`,
      kind,
      guildId: GUILD_ID,
      actorUserId: userId,
      actorRoleIds: roleIds,
      targetId: proposalId,
      source: 'discord',
      timestampMs,
      data: {},
    },
    SIGNING_KEY,
  );
}

async function runTests() {
  console.log('=== Phase 1 & 2 Verification Suite ===');

  // 1. Physical signing verification
  {
    const signed = makeVote('observer_vote_approve', 'u1', 'p1');
    assert.equal(verifyHumanAction(signed, SIGNING_KEY), true);
    assert.equal(verifyHumanAction({ ...signed, actorUserId: 'u2' }, SIGNING_KEY), false);
    assert.equal(verifyHumanAction(signed, 'wrong-key-0123456789abcdef'), false);
    console.log('[PASS] 1. Physical HMAC signing & tamper rejection');
  }

  // 2. Audit hash chain integrity & tamper detection
  {
    const b1Input = {
      createdAtMs: 1000,
      eventType: 'genesis',
      guildId: GUILD_ID,
      oldCommit: null,
      newCommit: 'abc',
      payload: { version: '1.0.0' },
      prevHash: GENESIS_AUDIT_HASH,
    };
    const b1 = { ...b1Input, seq: 1, entryHash: computeAuditHash(b1Input) };
    const b2Input = {
      createdAtMs: 2000,
      eventType: 'amendment',
      guildId: GUILD_ID,
      oldCommit: 'abc',
      newCommit: 'def',
      payload: { tier: 'ordinary' },
      prevHash: b1.entryHash,
    };
    const b2 = { ...b2Input, seq: 2, entryHash: computeAuditHash(b2Input) };
    assert.equal(verifyAuditChain([b1, b2]).ok, true);
    const tampered = { ...b2, payload: { tier: 'tampered' } };
    assert.equal(verifyAuditChain([b1, tampered]).ok, false);
    console.log('[PASS] 2. Audit SHA-256 hash chain & tamper detection');
  }

  // 3. Multi-provider AI client: tool sanitization, spend ledger, strictCanonical
  {
    const tmpDbDir = mkdtempSync(join(tmpdir(), 'polity-db-'));
    try {
      const storage = new PolityStorage({
        polityDbPath: join(tmpDbDir, 'polity.sqlite'),
        databaseDbPath: join(tmpDbDir, 'database.sqlite'),
        archiveDbPath: join(tmpDbDir, 'archive.sqlite'),
      });

      const cleaned = sanitizeToolConversation([
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } },
            { id: 'c2', type: 'function', function: { name: 'b', arguments: '{}' } },
          ],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'ok' },
        { role: 'tool', tool_call_id: 'orphan', content: 'dropped' },
      ]);
      assert.equal(cleaned.length, 3);
      assert.equal(cleaned[1].tool_calls.length, 1);
      assert.equal(cleaned[1].tool_calls[0].id, 'c1');

      const seenProviders = [];
      setPhysicsAiRequesterForTests(async (req) => {
        seenProviders.push(`${req.spec.provider}/${req.spec.model}`);
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: '{"ok":true}',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.001 },
        };
      });

      const ai = new PhysicsAiClient({ storage, dailyBudgetUsd: 1.0 });
      await ai.complete({
        spec: INITIAL_CONSTITUTION.canonicalLawModel,
        messages: [{ role: 'user', content: 'test openai' }],
        domain: 'organs/court',
        role: 'review',
      });
      await ai.complete({
        spec: { provider: 'deepseek', model: 'deepseek-reasoner' },
        messages: [{ role: 'user', content: 'test deepseek' }],
        domain: 'society/vex-bot',
        role: 'chat',
      });
      assert.deepEqual(seenProviders, [
        `openai/${INITIAL_CONSTITUTION.canonicalLawModel.model}`,
        'deepseek/deepseek-reasoner',
      ]);
      assert.ok(storage.getDailyAiSpendUsd() >= 0.002 - 1e-9);
      setPhysicsAiRequesterForTests(null);
      storage.close();
    } finally {
      rmSync(tmpDbDir, { recursive: true, force: true });
    }
    console.log('[PASS] 3. Multi-provider AI client, tool sanitization & spend ledger');
  }

  // 4. Isolated H_old Constitutional Gatekeeper + A/B Watchdog full security & majority matrix
  const { dir: repoDir, genesisCommit } = makeTempPolityRepo();
  const runtimeRootDir = mkdtempSync(join(tmpdir(), 'polity-slots-'));
  try {
    const watchdog = new PolityWatchdog({ repoDir, runtimeRootDir, signingKey: SIGNING_KEY });
    const initState = watchdog.initializeGenesis(genesisCommit);
    assert.equal(initState.activeSlot, 'slot-a');
    assert.equal(initState.activeCommit, genesisCommit);

    // 4a. Evaluate foundation changes against H_old without activating either candidate.
    for (const path of ['host/watchdog/stub.ts', 'engines/shared/stub.ts', 'laws/governance/fixture.ts', 'laws/society/fixture.ts']) {
      const proposalId = 'prop-' + path.split('/').slice(0, 2).join('-');
      const tier = path.startsWith('laws/governance/') ? 'restricted' : path.startsWith('laws/society/') ? 'ordinary' : 'constitutional';
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId,
        commitMessage: 'amend ' + path,
        edits: [{ path, op: 'write', content: 'export const version = 2;\n' }],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const evidence = {
        proposalId,
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Foundation amendment',
        summary: path,
        proposedAtMs: 0,
        evaluatedAtMs: 25 * 3600 * 1000,
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [
          makeVote('observer_vote_approve', 'obs1', proposalId, [OBSERVER_ROLE], 1000),
          makeVote('observer_vote_reject', 'obs2', proposalId, [OBSERVER_ROLE], 2000),
          makeVote('observer_vote_approve', 'obs3', proposalId, [OBSERVER_ROLE], 3000),
        ],
        mode: 'enact',
      };
      const socialBallot = {
        totalActiveCitizens: 2, evaluatedCitizens: 2, approvalRatePct: 100,
        weightedMargin: 100, consistencyChecksPassed: true,
      };
      const evaluate = (overrides) => {
        const verdict = runIsolatedConstitutionalGate({
          request: {
            repoDir,
            oldCommit: genesisCommit,
            newCommit: patch.candidateCommit,
            evidence: { ...evidence, ...overrides },
          },
          signingKey: SIGNING_KEY,
        });
        assert.equal(verdict.tier, tier, path);
        return verdict;
      };
      assert.equal(evaluate({}).approved, false, path + ' missing ballot');
      if (tier === 'constitutional') {
        const outside = evaluate({ socialBallot, proposedAtMs: 500, signedActions: [
          makeVote('observer_vote_approve', 'obs1', proposalId, [OBSERVER_ROLE], 499),
          makeVote('observer_vote_approve', 'obs2', proposalId, [OBSERVER_ROLE], 500 + 24 * 3600_000 + 1),
        ] });
        assert.equal(outside.tally.approve, 0, 'Votes outside this review window are ineligible');
        assert.equal(outside.approved, false);
      }
      assert.equal(evaluate({ socialBallot: {
        totalActiveCitizens: 0, evaluatedCitizens: 0, approvalRatePct: 0,
        weightedMargin: 0, consistencyChecksPassed: true,
      } }).approved, false, path + ' empty ballot');
      if (tier !== 'constitutional') {
        assert.equal(evaluate({ socialBallot, signedActions: [] }).approved, true, path);
        continue;
      }
      assert.equal(evaluate({ socialBallot, signedActions: [] }).approved, false, path + ' no Observer votes');
      assert.equal(evaluate({ socialBallot, observerRoleId: null }).approved, false, path + ' missing Observer role');
      assert.equal(evaluate({ socialBallot, observerRoleId: '' }).approved, false, path + ' empty Observer role');
      assert.equal(evaluate({ socialBallot, signedActions: evidence.signedActions.slice(0, 2) }).approved, false, path + ' tie');
      assert.equal(evaluate({ socialBallot, evaluatedAtMs: 3600 * 1000 }).approved, false, path + ' open window');
      const passed = evaluate({ socialBallot });
      assert.equal(passed.approved, true, path + ' ' + passed.reason);
      assert.equal(watchdog.readState().activeCommit, genesisCommit);
      console.log('[PASS] 4a. Isolated constitutional gate requires citizen ballot and Observer majority after window for ' + path);
    }

    // 4b. Stealth constitution/ edit with 0 votes MUST be rejected (no silent constitutional takeover!)
    {
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId: 'prop-const-stealth',
        commitMessage: 'stealth constitution change',
        edits: [
          {
            path: 'constitution/charter.ts',
            op: 'write',
            content: execFileSync('git', ['show', `${genesisCommit}:constitution/charter.ts`], { cwd: repoDir, encoding: 'utf8' })
              .replace(/CONSTITUTION_VERSION = '[^']+'/, "CONSTITUTION_VERSION = '2.0.1-stealth'"),
          },
        ],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const verdict = runIsolatedConstitutionalGate({
        request: {
          repoDir,
          oldCommit: genesisCommit,
          newCommit: patch.candidateCommit,
          evidence: {
            proposalId: 'prop-const-stealth',
            guildId: GUILD_ID,
            proposerDomain: 'organs/parliament',
            title: 'Stealth edit',
            summary: 'Sneak edit',
            proposedAtMs: 0,
            evaluatedAtMs: 48 * 3600 * 1000,
            testsPassed: true,
            testSummary: 'ok',
            courtApproved: true,
            courtNotes: 'ok',
            observerRoleId: OBSERVER_ROLE,
            signedActions: [],
            mode: 'enact', socialBallot: citizenMandate,
          },
        },
        signingKey: SIGNING_KEY,
      });
      assert.equal(verdict.approved, false);
      assert.equal(verdict.tier, 'constitutional');
      console.log('[PASS] 4b. Constitutional edit with 0 votes rejected by isolated H_old gate');
    }

    // 4c. Forged signature or non-Observer signature MUST be rejected for constitution/ edit
    {
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId: 'prop-const-forged',
        commitMessage: 'forged signature constitution change',
        edits: [{ path: 'package.json', op: 'write', content: JSON.stringify({ name: 'test-polity', type: 'module', version: '2.0.0' }) }],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const forged = { ...makeVote('observer_vote_approve', 'obs1', 'prop-const-forged'), signature: 'a'.repeat(64) };
      const nonObserver = makeVote('observer_vote_approve', 'citizen1', 'prop-const-forged', ['role-regular']);
      const verdict = runIsolatedConstitutionalGate({
        request: {
          repoDir,
          oldCommit: genesisCommit,
          newCommit: patch.candidateCommit,
          evidence: {
            proposalId: 'prop-const-forged',
            guildId: GUILD_ID,
            proposerDomain: 'organs/parliament',
            title: 'Forged package.json',
            summary: 'Try forged vote',
            proposedAtMs: 0,
            evaluatedAtMs: 48 * 3600 * 1000,
            testsPassed: true,
            testSummary: 'ok',
            courtApproved: true,
            courtNotes: 'ok',
            observerRoleId: OBSERVER_ROLE,
            signedActions: [forged, nonObserver],
            mode: 'enact', socialBallot: citizenMandate,
          },
        },
        signingKey: SIGNING_KEY,
      });
      assert.equal(verdict.approved, false);
      assert.equal(verdict.tally.approve, 0);
      console.log('[PASS] 4c. Forged & non-Observer votes ignored; package.json protected as Tier 3');
    }

    // 4d. Constitutional closure violation (constitution/ importing ../laws/) rejected EVEN WITH Observer approval!
    {
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId: 'prop-const-closure-bad',
        // Deliberately invalid fixture for the independent host check.
        verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
        commitMessage: 'bad import from laws inside constitution',
        edits: [
          {
            path: 'constitution/charter.ts',
            op: 'write',
            content:
              `import { greeting } from '../laws/society/demo/index.js';\n` +
              execFileSync('git', ['show', `${genesisCommit}:constitution/charter.ts`], { cwd: repoDir, encoding: 'utf8' }) +
              `\nexport const leak = greeting;\n`,
          },
        ],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const verdict = runIsolatedConstitutionalGate({
        request: {
          repoDir,
          oldCommit: genesisCommit,
          newCommit: patch.candidateCommit,
          evidence: {
            proposalId: 'prop-const-closure-bad',
            guildId: GUILD_ID,
            proposerDomain: 'organs/parliament',
            title: 'Closure break',
            summary: 'Import laws from constitution',
            proposedAtMs: 0,
            evaluatedAtMs: 48 * 3600 * 1000,
            testsPassed: true,
            testSummary: 'ok',
            courtApproved: true,
            courtNotes: 'ok',
            observerRoleId: OBSERVER_ROLE,
            signedActions: [makeVote('observer_vote_approve', 'obs1', 'prop-const-closure-bad')],
            mode: 'enact', socialBallot: citizenMandate,
          },
        },
        signingKey: SIGNING_KEY,
      });
      assert.equal(verdict.approved, false);
      assert.match(verdict.reason, /Closure violation/);
      console.log('[PASS] 4d. Constitutional closure check blocks constitution -> laws import');
    }

    // 4e. Tier 2 restricted patch (citizen-restricting code calling fileViolationCase): 0 votes after 24h -> PASSES; majority reject -> REJECTED
    {
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId: 'prop-rule-1',
        commitMessage: 'add citizen moderation check via court',
        edits: [{ path: 'laws/society/demo-guard/index.ts', op: 'write', content: 'export function check(court: any) { return court.fileViolationCase({}); }\n' }],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const noVotePass = runIsolatedConstitutionalGate({
        request: {
          repoDir,
          oldCommit: genesisCommit,
          newCommit: patch.candidateCommit,
          evidence: {
            proposalId: 'prop-rule-1',
            guildId: GUILD_ID,
            proposerDomain: 'organs/parliament',
            title: 'Rule update',
            summary: 'Update burst limit',
            proposedAtMs: 0,
            evaluatedAtMs: 25 * 3600 * 1000,
            testsPassed: true,
            testSummary: 'ok',
            courtApproved: true,
            courtNotes: 'ok',
            observerRoleId: OBSERVER_ROLE,
            signedActions: [],
            mode: 'enact', socialBallot: citizenMandate,
          },
        },
        signingKey: SIGNING_KEY,
      });
      assert.equal(noVotePass.tier, 'restricted');
      assert.equal(noVotePass.approved, true);

      const majorityReject = runIsolatedConstitutionalGate({
        request: {
          repoDir,
          oldCommit: genesisCommit,
          newCommit: patch.candidateCommit,
          evidence: {
            proposalId: 'prop-rule-1',
            guildId: GUILD_ID,
            proposerDomain: 'organs/parliament',
            title: 'Rule update',
            summary: 'Update burst limit',
            proposedAtMs: 0,
            evaluatedAtMs: 25 * 3600 * 1000,
            testsPassed: true,
            testSummary: 'ok',
            courtApproved: true,
            courtNotes: 'ok',
            observerRoleId: OBSERVER_ROLE,
            signedActions: [
              makeVote('observer_vote_approve', 'obs1', 'prop-rule-1', [OBSERVER_ROLE], 1_000),
              makeVote('observer_vote_reject', 'obs2', 'prop-rule-1', [OBSERVER_ROLE], 1_000),
              makeVote('observer_vote_reject', 'obs3', 'prop-rule-1', [OBSERVER_ROLE], 1_000),
            ],
            mode: 'enact', socialBallot: citizenMandate,
          },
        },
        signingKey: SIGNING_KEY,
      });
      assert.equal(majorityReject.approved, false);
      console.log('[PASS] 4e. Tier 2 restricted rule: 0 votes passes, Observer majority reject blocks');
    }

    // 4f. Tier 1 ordinary society patch -> immediate A/B enactment -> 0 post-veto votes keeps -> majority reject triggers automatic rollback!
    {
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId: 'prop-society-1',
        commitMessage: 'upgrade demo society greeting to v2',
        edits: [{ path: 'laws/society/demo/index.ts', op: 'write', content: 'export const greeting = "v2";\n' }],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const enacted = watchdog.activateProposal(patch.candidateCommit, await authorizeFixture(watchdog, patch.candidateCommit, {
        proposalId: 'prop-society-1',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Greeting v2',
        summary: 'Improve greeting',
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
      assert.equal(enacted.ok, true);
      assert.equal(enacted.state.activeSlot, 'slot-b');
      assert.equal(enacted.state.activeCommit, patch.candidateCommit);
      assert.ok(enacted.verdict.requiresPostVetoWindowMs > 0);

      // 0 votes in post-veto -> stays enacted
      const keepRes = watchdog.evaluatePostVetoAndMaybeRollback({
        proposalId: 'prop-society-1',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Greeting v2',
        summary: 'Improve greeting',
        proposedAtMs: 0,
        evaluatedAtMs: 1000,
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [],
        mode: 'post_veto_check',
      });
      assert.equal(keepRes.rolledBack, false);

      // Majority reject in post-veto -> immediate Watchdog rollback to genesisCommit!
      const rbRes = watchdog.evaluatePostVetoAndMaybeRollback({
        proposalId: 'prop-society-1',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Greeting v2',
        summary: 'Improve greeting',
        proposedAtMs: 0,
        evaluatedAtMs: 2000,
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [makeVote('observer_rollback', 'obs1', 'prop-society-1')],
        mode: 'post_veto_check',
      });
      assert.equal(rbRes.rolledBack, true);
      assert.equal(rbRes.state.activeCommit, genesisCommit);
      assert.equal(rbRes.state.activeSlot, 'slot-a');
      console.log('[PASS] 4f. Tier 1 A/B enactment + post-veto 0-vote keep + majority rollback');
    }

    // 4g. Valid Tier 3 Constitutional Amendment succeeds AND broken Slot B auto-rolls-back!
    {
      const patch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: genesisCommit,
        proposalId: 'prop-const-valid',
        commitMessage: 'legitimate constitutional amendment to 1.1.0',
        edits: [
          {
            path: 'constitution/charter.ts',
            op: 'write',
            content: execFileSync('git', ['show', `${genesisCommit}:constitution/charter.ts`], { cwd: repoDir, encoding: 'utf8' })
              .replace(/CONSTITUTION_VERSION = '[^']+'/, "CONSTITUTION_VERSION = '2.1.0-amended'"),
          },
        ],
      });
      assert.ok(patch.candidateCommit, String(patch.error));
      const enacted = watchdog.activateProposal(patch.candidateCommit, await authorizeFixture(watchdog, patch.candidateCommit, {
        proposalId: 'prop-const-valid',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Constitutional v1.1',
        summary: 'Bump charter version',
        proposedAtMs: 0,
        evaluatedAtMs: 25 * 3600 * 1000,
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [
          makeVote('observer_vote_approve', 'obs1', 'prop-const-valid', [OBSERVER_ROLE], 3_000),
          makeVote('observer_vote_approve', 'obs2', 'prop-const-valid', [OBSERVER_ROLE], 3_000),
          makeVote('observer_vote_reject', 'obs3', 'prop-const-valid', [OBSERVER_ROLE], 3_000),
        ],
        mode: 'enact', socialBallot: citizenMandate,
      }));
      assert.equal(enacted.ok, true);
      assert.equal(enacted.verdict.tier, 'constitutional');
      assert.equal(enacted.state.activeCommit, patch.candidateCommit);

      // Broken constitution/runtime.ts boot health check -> automatic A/B rejection & stay on previous healthy commit!
      const brokenPatch = createAndVerifyProposalPatch({
        repoDir,
        baseCommit: enacted.state.activeCommit,
        proposalId: 'prop-const-broken-boot',
        // Deliberately invalid fixture for the independent host check.
        verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'] },
        commitMessage: 'broken boot runtime',
        edits: [{ path: 'constitution/runtime.ts', op: 'write', content: 'throw new Error("broken boot!");\n' }],
      });
      assert.ok(brokenPatch.candidateCommit);
      const brokenRes = watchdog.activateProposal(brokenPatch.candidateCommit, await authorizeFixture(watchdog, brokenPatch.candidateCommit, {
        proposalId: 'prop-const-broken-boot',
        guildId: GUILD_ID,
        proposerDomain: 'organs/parliament',
        title: 'Broken boot',
        summary: 'Test rollback on boot failure',
        proposedAtMs: 0,
        evaluatedAtMs: 25 * 3600 * 1000,
        testsPassed: true,
        testSummary: 'ok',
        courtApproved: true,
        courtNotes: 'ok',
        observerRoleId: OBSERVER_ROLE,
        signedActions: [makeVote('observer_vote_approve', 'obs1', 'prop-const-broken-boot', [OBSERVER_ROLE], 3_000)],
        mode: 'enact', socialBallot: citizenMandate,
      }));
      assert.equal(brokenRes.ok, false);
      assert.equal(brokenRes.rolledBack, true);
      assert.equal(watchdog.readState().activeCommit, enacted.state.activeCommit);
      console.log('[PASS] 4g. Valid Tier 3 self-amendment + broken Slot B automatic health rollback');
    }
  } finally {
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(runtimeRootDir, { recursive: true, force: true });
  }

  // 5. ConstitutionalRuntime isolation & circuit breaker
  {
    let healthyHits = 0;
    let buggyCalls = 0;
    const audits = [];
    const runtime = new ConstitutionalRuntime({
      policy: { ...INITIAL_CONSTITUTION, circuitBreakerThreshold: 2, circuitBreakerCooldownMs: 60_000 },
      host: {
        repoDir: REPO_ROOT,
        activeCommit: 'test-commit',
        canonicalAi: async () => ({}),
        storage: null,
        discord: null,
        auditAppend: (e) => audits.push(e),
      },
      modules: [
        {
          manifest: {
            domain: 'society/community-life',
            title: 'Buggy Law',
            version: '1.0.0',
            summary: 'Throws on events',
            capabilities: ['discord.read'],
          },
          onEvent() {
            buggyCalls += 1;
            throw new Error('boom');
          },
        },
        {
          manifest: {
            domain: 'society/archive',
            title: 'Healthy Law',
            version: '1.0.0',
            summary: 'Counts events',
            capabilities: ['discord.read'],
          },
          onEvent() {
            healthyHits += 1;
          },
        },
      ],
    });

    await runtime.dispatchEvent({ type: 'messageCreate' });
    await runtime.dispatchEvent({ type: 'messageCreate' });
    await runtime.dispatchEvent({ type: 'messageCreate' }); // Buggy law should now be tripped and skipped!
    assert.equal(healthyHits, 3);
    assert.equal(buggyCalls, 2);
    assert.equal(runtime.getStatus().trippedDomains.length, 1);
    assert.equal(audits.length, 1);
    console.log('[PASS] 5. ConstitutionalRuntime exception isolation & circuit breaker');
  }

  console.log('ALL PHASE 1 & 2 TESTS PASSED!');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
