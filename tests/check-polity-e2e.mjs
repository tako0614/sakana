import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyAuditChain } from '../constitution/audit.ts';
import { createHostPolityStack } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { createInProcessWatchdogIpc } from '../host/watchdog/ipc.ts';
import { aggregateSocialScores } from '../laws/democracy/index.ts';
import { handlePolityNativeRequest } from '../worker/src/polity/router.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'e2e-physical-signing-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-obs-e2e';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
  console.log('=== Sakana Polity OS Full E2E Verification ===');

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
    await runtime.reconcileAll();

    // 1. Verify all 7 clean Law Modules loaded (4 society + democracy + police + governance)
    const status = runtime.getStatus();
    assert.equal(status.loadedDomains.length, 7);
    assert.ok(status.loadedDomains.includes('democracy'));
    assert.ok(status.loadedDomains.includes('police'));
    assert.ok(status.loadedDomains.includes('governance'));
    assert.ok(status.commandNames.includes('mycontext'));
    assert.ok(status.commandNames.includes('govern'));
    assert.equal(status.commandNames.includes('poll'), false);
    assert.ok(status.commandNames.includes('top'));
    console.log(`[PASS] 1. All ${status.loadedDomains.length} Law Modules booted cleanly (${status.commandNames.length} commands)`);

    // 2. Context Democracy: unified 1-slot C(u), active auto-generation, human edit precedence, delete opt-out
    const contextApi = runtime.getService('democracy');
    assert.ok(contextApi);
    contextApi.updateAutoDraftHelper(GUILD_ID, 'user-a', '自動抽出ドラフト');
    const draftOnlySlot = contextApi.getCitizenContext(GUILD_ID, 'user-a');
    assert.equal(draftOnlySlot.autoDraft, '自動抽出ドラフト');
    assert.equal(draftOnlySlot.source, 'auto_draft', 'Auto-generated C(u) must be active for citizens who have not edited or opted out');
    assert.equal(draftOnlySlot.effectiveText, '自動抽出ドラフト');
    assert.equal(contextApi.listActiveContexts(GUILD_ID).some((s) => s.userId === 'user-a' && s.source === 'auto_draft'), true);
    contextApi.setHumanContext(GUILD_ID, 'user-a', '新規参加者に優しいコミュニティにしたい。過剰な制限は反対。');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'user-a').source, 'human');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'user-a').autoUpdateEnabled, true);
    assert.match(contextApi.getCitizenContext(GUILD_ID, 'user-a').effectiveText, /新規参加者に優しい/);
    // Hybrid default allows merged auto-update while preserving humanText snapshot:
    contextApi.updateAutoDraftHelper(GUILD_ID, 'user-a', '新規参加者に優しいコミュニティにしたい。最近は技術雑談にも関心。');
    assert.match(contextApi.getCitizenContext(GUILD_ID, 'user-a').effectiveText, /最近は技術雑談にも関心/);
    assert.match(contextApi.getCitizenContext(GUILD_ID, 'user-a').humanText, /新規参加者に優しい/);
    // Explicit manual lock (`autoUpdateEnabled: false`) blocks automatic updates completely:
    contextApi.setHumanContext(GUILD_ID, 'user-a', '新規参加者に優しいコミュニティにしたい。手動固定。', { autoUpdateEnabled: false });
    contextApi.updateAutoDraftHelper(GUILD_ID, 'user-a', '上書き試行');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'user-a').source, 'human');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'user-a').autoUpdateEnabled, false);
    assert.match(contextApi.getCitizenContext(GUILD_ID, 'user-a').effectiveText, /手動固定/);

    contextApi.setHumanContext(GUILD_ID, 'user-del', 'いったん書く');
    contextApi.deleteHumanContext(GUILD_ID, 'user-del');
    contextApi.updateAutoDraftHelper(GUILD_ID, 'user-del', '削除後の自動抽出はブロックされるべき');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'user-del').source, 'unknown');
    assert.equal(contextApi.getCitizenContext(GUILD_ID, 'user-del').effectiveText, '');
    assert.equal(contextApi.listActiveContexts(GUILD_ID).some((s) => s.userId === 'user-del'), false);

    // Deterministic social-choice check: 0%–100% weighted approval rate (>50% passes; irrelevant = abstention)
    // - 2 strong supporters (100%, 100%) beat 1 strong opponent (0%): avg = 66.7% > 50% -> passes
    const majorityWin = aggregateSocialScores([
      { userId: 'u1', relevant: true, approvalPct: 100, weight: 1, reason: 'good' },
      { userId: 'u2', relevant: true, approvalPct: 100, weight: 1, reason: 'good' },
      { userId: 'u3', relevant: true, approvalPct: 0, weight: 1, reason: 'harm' },
    ]);
    assert.equal(majorityWin.approvalRatePct, 66.7);
    assert.equal(majorityWin.recommended, true);
    assert.equal(majorityWin.strongOpposeCount, 1);

    // - Strong opponent (0%) outweighs mild supporter (75%): avg = 37.5% <= 50% -> rejected
    const intensityBlock = aggregateSocialScores([
      { userId: 'u1', relevant: true, approvalPct: 75, weight: 1, reason: 'mild' },
      { userId: 'u2', relevant: true, approvalPct: 0, weight: 1, reason: 'strong harm' },
    ]);
    assert.equal(intensityBlock.approvalRatePct, 37.5);
    assert.equal(intensityBlock.recommended, false);

    // - Exact 50% tie with Status Quo does NOT pass: avg = 50% <= 50% -> rejected
    const tieScore = aggregateSocialScores([
      { userId: 'u1', relevant: true, approvalPct: 75, weight: 1, reason: 'ok' },
      { userId: 'u2', relevant: true, approvalPct: 25, weight: 1, reason: 'no' },
    ]);
    assert.equal(tieScore.approvalRatePct, 50);
    assert.equal(tieScore.recommended, false);
    console.log('[PASS] 2. Context Democracy C(u) sovereignty, delete-unknown & generalized-majority social choice');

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

    // 4. Zero-rule Genesis + Private Court Case Filing (rules start empty; Court still supports private DM cases)
    assert.equal(
      status.loadedDomains.filter((d) => d.startsWith('rules/')).length,
      0,
      'Genesis must start with zero pre-baked behavioral rules',
    );
    const policeApi = runtime.getService('police');
    await policeApi.fileCase({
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
    setPhysicsDecisionRequesterForTests(async (req) => ({
      provider: req.spec.provider,
      model: req.spec.model,
      answers: Object.fromEntries(
        Object.keys(req.questions).map((k) => [
          k,
          { type: 'choice', choice: 'support', probabilities: { support: 0.95, oppose: 0.05, irrelevant: 0 } },
        ]),
      ),
      usage: { promptTokens: 120, completionTokens: 0, cachedTokens: 0, estimatedUsd: 0.00001 },
    }));
    setPhysicsAiRequesterForTests(async (req) => {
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
      if (req.role === 'citizen_slot_eval') {
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: JSON.stringify({ relevant: true, approvalPct: 95, reason: '新規参加者に優しい方向性と強く合致' }),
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
      targetPaths: ['laws/society/community-life/index.ts'],
    });
    assert.ok(proposed);
    assert.equal(proposed.tier, 'ordinary');
    assert.equal(proposed.courtApproved, true);
    assert.ok(proposed.candidateCommit);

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

    // Verify private DM defense adjudication via police
    const adjudicated = await policeApi.submitPrivateDefense(cases[0].case_id, cases[0].target_user_id, 'テスト鍵でした、即失効済みです');
    assert.equal(adjudicated.status, 'acquitted');

    // Verify SHA-256 Audit Hash Chain integrity across all recorded events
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
    assert.equal(verifyAuditChain(blocks).ok, true);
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
