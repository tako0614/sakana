import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyAuditChain } from '../constitution/audit.ts';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { appendAuditToStorage, createHostPolityStack } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { aggregateSocialScores } from '../laws/democracy/index.ts';
import { setParticipation, isParticipating } from '../laws/democracy/store.ts';
import { memoryArchive } from './public-memory.mjs';
import { bindFixtureReviewer } from './trusted-watchdog.mjs';
import { handlePolityNativeRequest } from '../worker/src/polity/router.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'e2e-physical-signing-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-obs-e2e';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function fixtureRationale(issue, proposedChange) {
  return {
    issue,
    currentState: '現行タグラインと利用者への伝わり方を確認する。',
    proposedChange,
    expectedBurden: 'タグラインの一行を変更し、既存の確認コマンドを実行する。',
    observableResult: 'アクティブな候補で新しいタグライン文字列を確認する。',
  };
}

function makeMiniPolityRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'polity-e2e-repo-'));
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Polity E2E']);
  git(dir, ['config', 'user.email', 'e2e@sakana.local']);

  cpSync(join(REPO_ROOT, 'constitution'), join(dir, 'constitution'), { recursive: true });
  mkdirSync(join(dir, 'laws', 'society', 'community-life'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'mini-polity', type: 'module' }, null, 2));
  writeFileSync(
    join(dir, 'laws', 'society', 'community-life', 'index.ts'),
    'export const WELCOME_TAGLINE = "v1-default";\n',
  );
  execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules')]);

  git(dir, ['add', 'constitution', 'laws', 'package.json']);
  git(dir, ['commit', '-m', 'genesis e2e']);
  return { dir, genesisCommit: git(dir, ['rev-parse', 'HEAD']) };
}

function makeMockD1() {
  const tables = {
    polity_proposals: new Map(),
    polity_chronicles: new Map(),
    polity_audit_chain: new Map(),
    polity_citizen_contexts: new Map(),
    polity_signed_web_actions: new Map(),
  };
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...b) {
          args = b;
          return this;
        },
        async run() {
          if (sql.includes('INSERT INTO polity_proposals')) {
            tables.polity_proposals.set(`${args[0]}:${args[1]}`, {
              guild_id: args[0],
              proposal_id: args[1],
              tier: args[2],
              status: args[3],
              title: args[4],
              summary: args[5],
              base_commit: args[6],
              candidate_commit: args[7],
              diff_text: args[8],
              changed_files_json: args[9],
              test_passed: args[10],
              test_summary: args[11],
              court_approved: args[12],
              court_notes: args[13],
              social_score_json: args[14],
              tally_json: args[15],
              window_ends_at_ms: args[16],
              discord_links_json: args[17],
              created_at_ms: args[18],
              updated_at_ms: args[19],
            });
          } else if (sql.includes('INSERT INTO polity_chronicles')) {
            tables.polity_chronicles.set(`${args[0]}:${args[1]}`, {
              guild_id: args[0],
              doc_key: args[1],
              kind: args[2],
              title: args[3],
              content_md: args[4],
              version: args[5],
              updated_at_ms: args[6],
            });
          } else if (sql.includes('INSERT OR IGNORE INTO polity_audit_chain')) {
            tables.polity_audit_chain.set(args[8], {
              seq: args[0],
              guild_id: args[1],
              created_at_ms: args[2],
              event_type: args[3],
              old_commit: args[4],
              new_commit: args[5],
              payload_json: args[6],
              prev_hash: args[7],
              entry_hash: args[8],
            });
          }
          return { success: true };
        },
        async first() {
          if (sql.includes('FROM polity_proposals')) {
            return tables.polity_proposals.get(`${args[0]}:${args[1]}`) ?? null;
          }
          return null;
        },
        async all() {
          if (sql.includes('FROM polity_proposals')) return { results: [...tables.polity_proposals.values()] };
          if (sql.includes('FROM polity_chronicles')) return { results: [...tables.polity_chronicles.values()] };
          if (sql.includes('FROM polity_audit_chain')) return { results: [...tables.polity_audit_chain.values()] };
          return { results: [] };
        },
      };
    },
  };
}

async function runE2E() {
  console.log('=== Lexernel Full E2E Verification ===');

  const tmpDir = mkdtempSync(join(tmpdir(), 'polity-e2e-db-'));
  const { dir: repoDir, genesisCommit } = makeMiniPolityRepo();
  const runtimeRootDir = mkdtempSync(join(tmpdir(), 'polity-e2e-slots-'));
  process.env.POLITY_OBSERVER_ROLE_ID = OBSERVER_ROLE;
  process.env.POLITY_ACTIVE_COMMIT = genesisCommit;

  const storage = new PolityStorage({
    polityDbPath: join(tmpDir, 'polity.sqlite'),
    databaseDbPath: join(tmpDir, 'database.sqlite'),
    archiveDbPath: join(tmpDir, 'archive.sqlite'),
  });
  activateConduct(storage, 1, 'fixture-genesis');

  try {
    // Seed realistic public messages into archive.sqlite
    const archiveDb = storage.getArchiveDb(false);
    archiveDb.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        author_id TEXT NOT NULL,
        author_bot INTEGER DEFAULT 0,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        deleted INTEGER DEFAULT 0
      );
    `);
    const now = Date.now();
    archiveDb
      .prepare(`INSERT INTO messages (id, guild_id, channel_id, author_id, author_bot, content, created_at, deleted) VALUES (?, ?, ?, ?, 0, ?, ?, 0)`)
      .run('m1', GUILD_ID, 'ch-general', 'user-a', '新規さんのウェルカム文言をもう少し親しみやすくしてほしいな', now - 10000);
    archiveDb
      .prepare(`INSERT INTO messages (id, guild_id, channel_id, author_id, author_bot, content, created_at, deleted) VALUES (?, ?, ?, ?, 0, ?, ?, 0)`)
      .run('m2', GUILD_ID, 'ch-general', 'user-b', '賛成！自己紹介しやすい案内があると助かる', now - 5000);

    const watchdog = new PolityWatchdog({ repoDir, runtimeRootDir, signingKey: SIGNING_KEY });
    watchdog.initializeGenesis(genesisCommit);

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
      { guildId: GUILD_ID, authorId: 'user-a', id: 'm1', content: '新規さんのウェルカム文言をもう少し親しみやすくしてほしいな', channelId: 'ch-general', createdAtMs: now - 10000 },
      { guildId: GUILD_ID, authorId: 'user-a', id: 'm1b', content: '自己紹介しやすい案内もあると助かる', channelId: 'ch-general', createdAtMs: now - 7000 },
      { guildId: GUILD_ID, authorId: 'user-b', id: 'm2', content: '賛成！自己紹介しやすい案内があると助かる', channelId: 'ch-general', createdAtMs: now - 5000 },
      { guildId: GUILD_ID, authorId: 'user-old', id: 'm-old', content: '過去の公開発言', channelId: 'ch-general', createdAtMs: now - 60 * 24 * 60 * 60 * 1000 },
    ];
    Object.assign(runtime.getService('society/archive'), memoryArchive(publicRows));
    await runtime.reconcileAll();
    bindFixtureReviewer(watchdog, { runtime, storage, repoDir, now: () => mockNow,
      currentMemberIds: runtime.getService('democracy').listActiveContexts(GUILD_ID).map((slot) => slot.userId),
      verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 } });

    // 1. Verify all 7 clean Law Modules loaded (4 society + democracy + police + governance)
    const status = runtime.getStatus();
    assert.equal(status.loadedDomains.length, 7);
    assert.ok(status.loadedDomains.includes('democracy'));
    assert.ok(status.loadedDomains.includes('police'));
    assert.ok(status.loadedDomains.includes('governance'));
    assert.ok(status.commandNames.includes('govern'));
    assert.equal(status.commandNames.includes('poll'), false);
    assert.ok(status.commandNames.includes('top'));
    console.log(`[PASS] 1. All ${status.loadedDomains.length} Law Modules booted cleanly (${status.commandNames.length} commands)`);

    // 2. Public memory: active recent public messages form the context; participation is the only stop control.
    const contextApi = runtime.getService('democracy');
    assert.ok(contextApi);
    const contexts = contextApi.listActiveContexts(GUILD_ID);
    const userA = contexts.find((s) => s.userId === 'user-a');
    assert.ok(userA);
    assert.equal(userA.source, 'public');
    assert.match(userA.effectiveText, /新規さんのウェルカム文言/);
    assert.match(userA.effectiveText, /自己紹介しやすい案内/);
    assert.equal(userA.memory.totalMessages, 2);
    assert.deepEqual(userA.memory.selectedIds, ['m1', 'm1b']);
    assert.equal(contexts.some((s) => s.userId === 'user-old'), false, 'Posts older than 30 days do not make an active voter');
    setParticipation(storage, GUILD_ID, 'user-a', false, mockNow);
    assert.equal(isParticipating(storage, GUILD_ID, 'user-a'), false);
    assert.equal(contextApi.listActiveContexts(GUILD_ID).some((s) => s.userId === 'user-a'), false, 'A stopped citizen is excluded');
    setParticipation(storage, GUILD_ID, 'user-a', true, mockNow + 1);

    // Deterministic social-choice check: each active citizen contributes one 0%–100% score; 50% is neutral.
    // - 2 strong supporters (100%, 100%) beat 1 strong opponent (0%): avg = 66.7% > 50% -> passes
    const majorityWin = aggregateSocialScores([
      { userId: 'u1', approvalPct: 100, reason: 'good' },
      { userId: 'u2', approvalPct: 100, reason: 'good' },
      { userId: 'u3', approvalPct: 0, reason: 'harm' },
    ]);
    assert.equal(majorityWin.approvalRatePct, 66.66667);
    assert.equal(majorityWin.recommended, true);
    assert.equal(majorityWin.totalActiveCitizens, 3);
    assert.equal(majorityWin.evaluatedCitizens, 3);

    // - Strong opponent (0%) outweighs mild supporter (75%): avg = 37.5% <= 50% -> rejected
    const intensityBlock = aggregateSocialScores([
      { userId: 'u1', approvalPct: 75, reason: 'mild' },
      { userId: 'u2', approvalPct: 0, reason: 'strong harm' },
    ]);
    assert.equal(intensityBlock.approvalRatePct, 37.5);
    assert.equal(intensityBlock.recommended, false);

    // - Exact 50% tie with Status Quo does NOT pass: avg = 50% <= 50% -> rejected
    const tieScore = aggregateSocialScores([
      { userId: 'u1', approvalPct: 75, reason: 'ok' },
      { userId: 'u2', approvalPct: 25, reason: 'no' },
    ]);
    assert.equal(tieScore.approvalRatePct, 50);
    assert.equal(tieScore.recommended, false);
    console.log('[PASS] 2. Context Democracy C(u) sovereignty, delete-unknown & equal-average social choice');

    // 3. Society community-life XP compatibility
    await runtime.dispatchEvent({
      type: 'messageCreate',
      message: {
        id: 'msg-xp-1',
        guildId: GUILD_ID,
        channelId: 'ch-general',
        authorId: 'user-xp-1',
        authorUsername: 'alice',
        authorIsBot: false,
        content: 'こんにちは！',
        createdAtMs: mockNow,
        referenceMessageId: null,
        isThreadStarter: false,
        raw: null,
      },
    });
    const communityApi = runtime.getService('society/community-life');
    const top = communityApi.getTopXp(GUILD_ID, 'text', 'all', 5);
    assert.equal(top.length, 1);
    assert.equal(top[0].userId, 'user-xp-1');
    assert.ok(top[0].xp >= 15 && top[0].xp <= 25);
    console.log('[PASS] 3. Society community-life XP recorded cleanly to database.sqlite');

    // 4. Zero-rule Genesis + Court Case Filing (rules start empty)
    assert.equal(
      status.loadedDomains.filter((d) => d.startsWith('rules/')).length,
      0,
      'Genesis must start with zero pre-baked behavioral rules',
    );
    const policeApi = runtime.getService('police');
    await policeApi.fileCase({
      occurredAtMs: mockNow,
      guildId: GUILD_ID,
      ruleId: 'police/member-report',
      targetUserId: 'user-oops',
      channelId: 'ch-general',
      messageId: 'msg-report-1',
      severity: 'low',
      evidenceSummary: '非公開確認のテスト案件',
    });
    const cases = storage.polityDb.prepare(`SELECT * FROM law_cases WHERE guild_id = ?`).all(GUILD_ID);
    assert.equal(cases.length, 1);
    console.log(`[PASS] 4. Real-time police private case recorded (${cases.length} private case)`);

    // 5. Full Periodic Governance Loop: Chronicle -> Sandbox Patch -> Court (違憲審査) -> Final Ballot -> Watchdog A/B Enactment -> Post-Veto Rollback!
    let e2eBallotRequests = 0;
    setPhysicsDecisionRequesterForTests(async (req) => {
      assert.doesNotMatch(req.role, /^citizen_ballot_jev(?:_b)?$/, 'Final citizen ballots must not fall back to Jev');
      return {
        provider: req.spec.provider,
        model: req.spec.model,
        answers: Object.fromEntries(Object.keys(req.questions).map((k) => [k, { type: 'noul', noul: 0.95 }])),
        usage: { promptTokens: 120, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
      };
    });
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'ballot_impact_brief') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.match(userText, /WELCOME_TAGLINE|v2-friendly/);
        assert.doesNotMatch(userText, /新規歓迎文言の改善|新規参加者向けタグライン/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ impactBrief: '【変わること】歓迎タグラインを新しい表現に変えます。\n【対象・対象外】対象は案内文で、ほかの機能は変わりません。\n【良い点】新規参加者が自己紹介しやすくなる可能性があります。\n【懸念・制約】文言の受け止め方には個人差があり、実際の効果は観察が必要です。' }),
          toolCalls: [], finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'compile_chronicle') {
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: JSON.stringify({
            whitepaperMd: '# コミュニティ歴史白書 v1\n新規参加者への親しみやすい案内を望む声が確認された。',
            dossiers: [],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 200, completionTokens: 120, cachedTokens: 0, estimatedUsd: 0.0005 },
        };
      }
      if (req.role === 'draft_code_patch') {
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: JSON.stringify({
            shouldPropose: true,
            title: '新規歓迎タグラインの親しみやすい更新',
            summary: 'society/community-life の WELCOME_TAGLINE を v2-friendly へ更新する。',
            edits: [
              {
                path: 'laws/society/community-life/index.ts',
                op: 'write',
                content: 'export const WELCOME_TAGLINE = "v2-friendly";\n',
              },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 300, completionTokens: 150, cachedTokens: 0, estimatedUsd: 0.0008 },
        };
      }
      if (req.role === 'citizen_slot_eval' || req.role === 'citizen_slot_eval_b') {
        e2eBallotRequests += 1;
        assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel,
          'Final citizen ballots must use the configured Agentic model');
        assert.deepEqual(req.tools.map((tool) => tool.function.name).sort(), ['read_personal_history', 'submit_assessment']);
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.doesNotMatch(userText, /userId=|citizens\[|新規歓迎文言の改善|新規参加者向けタグライン/);
        assert.match(userText, /WELCOME_TAGLINE|v2-friendly/);
        assert.match(userText, /PERSONAL_PUBLIC_ORIGINALS/);
        const originals = publicRows.filter(row => userText.includes(row.content));
        const authors = [...new Set(originals.map(row => row.authorId))];
        assert.equal(authors.length, 1, 'The ballot may include several messages by one person only');
        assert.deepEqual(originals, publicRows.filter(row => row.authorId === authors[0]));
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: JSON.stringify({ approvalPct: 95, reason: '新規参加者に優しい方向性と強く合致' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 150, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0002 },
        };
      }
      if (req.role === 'constitutional_patch_review') {
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: JSON.stringify({ approved: true, notes: '非制約の改善パッチであり憲法適合。' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 200, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0003 },
        };
      }
      return {
        provider: req.spec.provider,
        model: req.spec.model,
        text: JSON.stringify({ guilty: false, reason: '弁明を認め無罪。' }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 100, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });

    const govApi = runtime.getService('governance');
    const { whitepaper } = await govApi.compileChronicle(GUILD_ID);
    assert.equal(whitepaper.version, 1);

    const proposed = await govApi.legislateAmendmentPlan(GUILD_ID, {
      kind: 'build',
      title: '新規歓迎文言の改善',
      problemStatement: '新規参加者向けタグラインを親しみやすい表現に更新する。',
      evidenceSummary: '市民コンテキストおよび一般チャンネルの議論より。',
      rationale: fixtureRationale('新規参加者に伝わる歓迎文言が必要', 'タグラインを親しみやすい表現へ更新する'),
      targetPaths: ['laws/society/community-life/index.ts'],
    });
    assert.ok(proposed);
    assert.equal(proposed.tier, 'ordinary');
    assert.equal(proposed.courtApproved, true);
    assert.ok(proposed.candidateCommit);
    assert.equal(e2eBallotRequests, contextApi.listActiveContexts(GUILD_ID).length,
      'The enactment ballot must assess each active citizen once, independently');

    // Watchdog MUST have already enacted Tier 1 onto slot-b with real amended file content!
    const activeAfterEnact = watchdog.readState();
    assert.equal(activeAfterEnact.activeSlot, 'slot-b');
    assert.equal(activeAfterEnact.activeCommit, proposed.candidateCommit);
    const activeCode = readFileSync(join(watchdog.activeLinkPath, 'laws/society/community-life/index.ts'), 'utf8');
    assert.match(activeCode, /v2-friendly/);

    // Observer submits physically signed Post-Veto rollback -> Watchdog immediately rolls back to Slot A!
    const rollbackAction = signHumanAction(
      {
        actionId: 'obs-rb-e2e-1',
        kind: 'observer_rollback',
        guildId: GUILD_ID,
        actorUserId: 'obs-user-1',
        actorRoleIds: [OBSERVER_ROLE],
        targetId: proposed.proposalId,
        source: 'web_oauth',
        timestampMs: mockNow + 1000,
        data: { choice: 'rollback' },
      },
      SIGNING_KEY,
    );
    await ipcClient.call('verify_web_action', { action: rollbackAction });
    const rbOutcome = await govApi.publishAndAdvanceProposal(proposed.proposalId);
    assert.equal(rbOutcome.rolledBack, true);
    assert.equal(rbOutcome.status, 'rolled_back');
    assert.equal(watchdog.readState().activeCommit, genesisCommit);
    const rolledCode = readFileSync(join(watchdog.activeLinkPath, 'laws/society/community-life/index.ts'), 'utf8');
    assert.match(rolledCode, /v1-default/);

    // Verify defense adjudication via the police service
    const adjudicated = await policeApi.submitPrivateDefense(cases[0].case_id, cases[0].target_user_id, 'テスト鍵でした、即失効済みです');
    assert.equal(adjudicated.status, 'acquitted');

    // Verify SHA-256 Audit Hash Chain integrity across all recorded events
    const optional = appendAuditToStorage(storage, { eventType: 'test_optional_projection', guildId: GUILD_ID,
      payload: { deployment: undefined, details: { missing: undefined, count: 1 } } });
    assert.deepEqual(optional.payload, { details: { count: 1 } });
    const auditRows = storage.polityDb.prepare(`SELECT * FROM audit_chain ORDER BY seq ASC`).all();
    const blocks = auditRows.map((r) => ({
      seq: Number(r.seq),
      createdAtMs: Number(r.created_at_ms),
      eventType: String(r.event_type),
      guildId: r.guild_id ? String(r.guild_id) : null,
      oldCommit: r.old_commit ? String(r.old_commit) : null,
      newCommit: r.new_commit ? String(r.new_commit) : null,
      payload: JSON.parse(String(r.payload_json)),
      prevHash: String(r.prev_hash),
      entryHash: String(r.entry_hash),
    }));
    assert.ok(blocks.length >= 4);
    const integrity = verifyAuditChain(blocks);
    assert.equal(integrity.ok, true, integrity.reason);
    console.log(`[PASS] 5. Full autonomous loop (Chronicle -> Code Patch -> Court -> Slot B Enactment -> Post-Veto Rollback -> ${blocks.length}-block SHA-256 Audit Chain)`);

    // 6. Cloudflare Worker Native Polity Console rendering & API sync
    const mockEnv = { LAWS: makeMockD1(), POLITY_SIGNING_KEY: SIGNING_KEY, GOVERNANCE_LAW_API_TOKEN: 'e2e-api-token' };
    const putReq = new Request('https://sakana.takos.jp/api/polity/proposal', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', authorization: 'Bearer e2e-api-token' },
      body: JSON.stringify({
        guildId: GUILD_ID,
        proposalId: proposed.proposalId,
        tier: proposed.tier,
        status: 'enacted_post_veto',
        title: proposed.title,
        summary: proposed.summary,
        baseCommit: proposed.baseCommit,
        candidateCommit: proposed.candidateCommit,
        diffText: proposed.diffText,
        changedFiles: proposed.changedFiles,
        testPassed: true,
        courtApproved: true,
        courtNotes: proposed.courtNotes,
      }),
    });
    const putRes = await handlePolityNativeRequest(putReq, mockEnv, new URL(putReq.url));
    assert.equal(putRes.status, 200);

    const viewUrl = new URL(`https://sakana.takos.jp/${GUILD_ID}/parliament/${encodeURIComponent(proposed.proposalId)}`);
    const viewRes = await handlePolityNativeRequest(new Request(viewUrl), mockEnv, viewUrl);
    assert.equal(viewRes.status, 200);
    const html = await viewRes.text();
    assert.match(html, /v2-friendly/);
    assert.match(html, /diff-add/);
    console.log('[PASS] 6. Cloudflare Worker Native Polity Console API sync & Git diff HTML rendering');

    setPhysicsAiRequesterForTests(null);
    setPhysicsDecisionRequesterForTests(null);
    await runtime.shutdown();
  } finally {
    delete process.env.POLITY_ACTIVE_COMMIT;
    storage.close();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(runtimeRootDir, { recursive: true, force: true });
  }

  console.log('ALL POLITY OS E2E TESTS PASSED!');
}

runE2E().catch((err) => {
  console.error(err);
  process.exit(1);
});
