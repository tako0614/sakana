import './configured-server.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { createHostPolityStack } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests, setPhysicsDecisionRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { WatchdogIpcClient, WatchdogIpcServer } from '../host/watchdog/ipc.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';
import { memoryArchive } from './public-memory.mjs';
import { bindFixtureReviewer } from './trusted-watchdog.mjs';
import { VEX_BOT_LAW_POLICY } from '../laws/society/vex-bot/index.ts';
import { runAgent } from '../engines/vex-bot/agent/llm.ts';
import { buildSystemPrompt } from '../engines/vex-bot/agent/prompt.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'gaps-filled-exclusive-watchdog-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-obs-gaps';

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

async function waitFor(fn, timeoutMs = 6000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (fn()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function runAllGapTests() {
  console.log('=== Verifying All 5 Architectural Gaps Filled ===');
  const tmpDir = mkdtempSync(join(tmpdir(), 'polity-gaps-db-'));
  const repoDir = mkdtempSync(join(tmpdir(), 'polity-gaps-repo-'));
  const runtimeRootDir = mkdtempSync(join(tmpdir(), 'polity-gaps-slots-'));
  const sockPath = join(runtimeRootDir, 'watchdog.sock');
  process.env.POLITY_OBSERVER_ROLE_ID = OBSERVER_ROLE;

  try {
    git(repoDir, ['init']);
    git(repoDir, ['config', 'user.name', 'Polity Gaps Test']);
    git(repoDir, ['config', 'user.email', 'gaps@sakana.local']);
    cpSync(join(REPO_ROOT, 'constitution'), join(repoDir, 'constitution'), { recursive: true });
    mkdirSync(join(repoDir, 'laws', 'society', 'policy'), { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), JSON.stringify({ name: 'gaps-polity', type: 'module' }));
    writeFileSync(join(repoDir, 'laws', 'society', 'policy', 'index.mjs'), 'export const mode = "default";\n');
    writeFileSync(
      join(repoDir, 'child-env-probe.ts'),
      `import { writeFileSync } from 'node:fs';
if (process.argv.includes('--health-check')) { console.log('ok'); process.exit(0); }
writeFileSync(process.env.PROBE_OUT!, JSON.stringify({ hasKey: Boolean(process.env.POLITY_SIGNING_KEY), hasKeyPath: Boolean(process.env.POLITY_SIGNING_KEY_PATH), sock: process.env.POLITY_WATCHDOG_SOCK ?? null }));
setInterval(() => {}, 1000);
process.on('SIGTERM', () => process.exit(0));
`,
    );
    execFileSync('ln', ['-s', join(REPO_ROOT, 'node_modules'), join(repoDir, 'node_modules')]);
    git(repoDir, ['add', 'constitution', 'laws', 'package.json', 'child-env-probe.ts']);
    git(repoDir, ['commit', '-m', 'genesis']);
    const genesis = git(repoDir, ['rev-parse', 'HEAD']);
    process.env.POLITY_ACTIVE_COMMIT = genesis;

    const storage = new PolityStorage({
      polityDbPath: join(tmpDir, 'polity.sqlite'),
      databaseDbPath: join(tmpDir, 'database.sqlite'),
      archiveDbPath: join(tmpDir, 'archive.sqlite'),
    });

    // Seed multi-year archive messages using REAL production archive.sqlite schema (message_id, is_bot, channels.is_private)
    const arch = storage.getArchiveDb(false);
    arch.exec(`
      CREATE TABLE IF NOT EXISTS channels (channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, name TEXT DEFAULT '', is_private INTEGER NOT NULL DEFAULT 0, message_count INTEGER NOT NULL DEFAULT 0, updated_at INTEGER);
      CREATE TABLE IF NOT EXISTS messages (message_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, author_id TEXT NOT NULL, is_bot INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0);
    `);
    const now = Date.now();
    const DAY = 24 * 60 * 60 * 1000;
    arch.prepare(`INSERT INTO channels VALUES ('ch-private', ?, 'staff-only', 1, 1, ?)`).run(GUILD_ID, now);
    arch.prepare(`INSERT INTO messages VALUES ('priv-1', ?, 'ch-private', 'u-staff', 0, '非公開チャンネルの秘密会話（絶対に漏れてはいけない）', ?, 0)`).run(GUILD_ID, now - DAY);
    for (let e = 0; e < 4; e++) {
      const baseTs = now - (400 - e * 100) * DAY;
      arch.prepare(`INSERT INTO channels VALUES (?, ?, ?, 0, 6, ?)`).run(`ch-ep-${e}`, GUILD_ID, `ep-${e}`, baseTs + 5 * 3600_000);
      for (let i = 0; i < 6; i++) {
        arch
          .prepare(`INSERT INTO messages VALUES (?, ?, ?, ?, 0, ?, ?, 0)`)
          .run(`ep-${e}-${i}`, GUILD_ID, `ch-ep-${e}`, `u-${i}`, `時代${e}の議論メッセージ番号${i}（コミュニティ文化）`, baseTs + i * 3600_000);
      }
    }
    arch.prepare(`INSERT INTO channels VALUES ('ch-general', ?, 'general', 0, 1, ?)`).run(GUILD_ID, now);
    // Enacted proposal 10 days ago with negative post-enactment feedback
    const enactedAt = now - 10 * DAY;
    storage.polityDb
      .prepare(
        `INSERT INTO proposals (proposal_id, guild_id, tier, status, title, summary, proposer_domain, base_commit, candidate_commit, changed_files_json, created_at_ms, enacted_at_ms)
         VALUES ('p-old-rule', ?, 'restricted', 'finalized', '過剰な旧制限ルール', 'テスト旧法', 'organs/parliament', ?, ?, '["laws/rules/spam-flood/index.ts"]', ?, ?)`,
      )
      .run(GUILD_ID, genesis, genesis, enactedAt - 1000, enactedAt);
    arch.prepare(`INSERT INTO messages VALUES ('after-1', ?, 'ch-general', 'u-1', 0, '旧制限ルールが厳しすぎて普通の会話まで引っかかる', ?, 0)`).run(GUILD_ID, enactedAt + 2 * DAY);

    // Watchdog + Privileged IPC server (Gap 3: child slot has ZERO signingKey!)
    const watchdog = new PolityWatchdog({ repoDir, runtimeRootDir, signingKey: SIGNING_KEY, entryRelPath: 'child-env-probe.ts' });
    watchdog.initializeGenesis(genesis);
    let watchdogNow = now;
    const ipcServer = new WatchdogIpcServer({
      socketPath: sockPath, observerRoleId: OBSERVER_ROLE, now: () => watchdogNow,
      watchdog,
      storage,
      signingKey: SIGNING_KEY,
      roleFetcher: async (_g, userId) => (userId === 'real-observer' ? [OBSERVER_ROLE] : ['role-regular']),
    });
    const ipcClient = new WatchdogIpcClient(sockPath);

    // Prove stripSecretsFromChild genuinely strips POLITY_SIGNING_KEY & POLITY_SIGNING_KEY_PATH from spawned child env!
    const probeOut = join(runtimeRootDir, 'probe.json');
    process.env.POLITY_SIGNING_KEY = SIGNING_KEY;
    process.env.POLITY_SIGNING_KEY_PATH = '/tmp/secret.key';
    watchdog.watchAndRunActiveProcess({
      pollIntervalMs: 300,
      stripSecretsFromChild: true,
      env: { PROBE_OUT: probeOut, POLITY_WATCHDOG_SOCK: sockPath },
    });
    assert.equal(await waitFor(() => existsSync(probeOut)), true);
    const probe = JSON.parse(readFileSync(probeOut, 'utf8'));
    assert.equal(probe.hasKey, false);
    assert.equal(probe.hasKeyPath, false);
    assert.equal(probe.sock, sockPath);
    await watchdog.stopAll(2000);
    delete process.env.POLITY_SIGNING_KEY;
    delete process.env.POLITY_SIGNING_KEY_PATH;

    // Also test IPC Observer signing-oracle defense + live roleFetcher verification:
    // 1. Compromised child CANNOT mint Observer votes via unsigned `seal_discord_action`!
    await assert.rejects(
      () =>
        ipcClient.call('seal_discord_action', {
          actionId: 'act-spoof',
          kind: 'observer_rollback',
          guildId: GUILD_ID,
          actorUserId: 'fake-observer',
          actorRoleIds: [OBSERVER_ROLE], // forged claim from compromised child!
          targetId: 'prop-ipc-1',
          timestampMs: now,
          data: {},
        }),
      /Observer actions cannot be sealed via unsigned child IPC/,
    );
    // 2. Non-observer citizen action seals cleanly with stripped roles (ignoring forged role claim)
    const citizenSealed = await ipcClient.call('seal_discord_action', {
      actionId: 'act-cit-1',
      kind: 'citizen_context_edit',
      guildId: GUILD_ID,
      actorUserId: 'fake-observer',
      actorRoleIds: [OBSERVER_ROLE],
      targetId: 'fake-observer',
      timestampMs: now,
      data: { text: 'hello' },
    });
    assert.deepEqual(citizenSealed.actorRoleIds, []);
    // 3. Forged HMAC on `verify_web_action` is strictly rejected, and valid HMAC has roles overwritten by live roleFetcher
    await assert.rejects(
      () =>
        ipcClient.call('verify_web_action', {
          action: { ...citizenSealed, kind: 'observer_rollback', signature: 'f'.repeat(64) },
        }),
      /Invalid HMAC/,
    );
    const spoofedWebVote = signHumanAction(
      {
        actionId: 'act-web-spoof-role',
        kind: 'observer_rollback',
        guildId: GUILD_ID,
        actorUserId: 'fake-observer',
        actorRoleIds: [OBSERVER_ROLE],
        targetId: 'prop-ipc-1',
        source: 'web_oauth',
        timestampMs: now,
        data: { choice: 'rollback' },
      },
      SIGNING_KEY,
    );
    const verifiedWebVote = await ipcClient.call('verify_web_action', { action: spoofedWebVote });
    assert.deepEqual(verifiedWebVote.actorRoleIds, ['role-regular']);
    console.log('[PASS] Gap 3: True OS secret-stripping, Unix-socket IPC signer, Observer oracle block & spoofed role/HMAC rejection');

    // Boot unprivileged stack wired ONLY to ipcClient (zero signingKey in child!)
    const editedDiscordCards = [];
    const mockDiscord = {
      client: {
        guilds: { fetch: async () => ({
          members: { fetch: async () => Array.from({ length: 25 }, (_, i) => ({
            id: `cit-${String(i).padStart(2, '0')}`, user: { bot: false },
          })) },
        }) },
        isReady: () => true,
        channels: {
          fetch: async () => ({
            id: 'ch-ballot',
            isTextBased: () => true,
            guildId: GUILD_ID,
            isDMBased: () => false,
            send: async (payload) => {
              const embedText = (payload.embeds ?? [])
                .map((e) => {
                  const j = typeof e?.toJSON === 'function' ? e.toJSON() : e;
                  return `${j?.title ?? ''}\n${j?.description ?? ''}\n${(j?.fields ?? []).map((f) => `${f.name}:${f.value}`).join('\n')}`;
                })
                .join('\n');
              editedDiscordCards.push({ op: 'send', content: `${payload.content ?? ''}\n${embedText}`.trim() });
              return { id: 'msg-card-1' };
            },
            messages: {
              fetch: async () => ({
                edit: async (payload) => {
                  const embedText = (payload.embeds ?? [])
                    .map((e) => {
                      const j = typeof e?.toJSON === 'function' ? e.toJSON() : e;
                      return `${j?.title ?? ''}\n${j?.description ?? ''}\n${(j?.fields ?? []).map((f) => `${f.name}:${f.value}`).join('\n')}`;
                    })
                    .join('\n');
                  editedDiscordCards.push({ op: 'edit', content: `${payload.content ?? ''}\n${embedText}`.trim() });
                },
              }),
            },
          }),
        },
      },
    };
    process.env.POLITY_PARLIAMENT_CHANNEL_ID = 'ch-ballot';

    const { runtime } = createHostPolityStack({
      repoDir,
      storage,
      ipcClient,
      discord: mockDiscord,
      cloudflare: null,
      now: () => now,
    });
    await runtime.reconcileAll();
    bindFixtureReviewer(watchdog, { runtime, storage, repoDir, now: () => now,
      verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 } });
    assert.equal(runtime.getStatus().loadedDomains.length, 7);

    // Gap 1: Stratified full-log Chronicle + Topic Dossiers + Post-Enactment Sunset Review
    let evalBatchCalls = 0;
    let draftCount = 0;
    const scaledBallotRequests = [];
    const unifiedAiProvidersSeen = [];
    const unifiedAiEffortsSeen = [];
    setPhysicsDecisionRequesterForTests(async () => assert.fail('No Decision API for final ballots'));
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'ballot_impact_brief') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.ok(userText.trim().length > 0);
        assert.doesNotMatch(userText, /方針モードの最適化|柔軟改善|テスト案/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ impactBrief: '【変わること】候補差分に示された動作や規則を変更します。\n【対象・対象外】対象は差分で変更された部分で、記載のない範囲には影響しません。\n【良い点】意図した改善を利用者に提供できる可能性があります。\n【懸念・制約】変更の影響を確認コマンドと実際の利用結果で確かめる必要があります。' }),
          toolCalls: [], finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.domain === 'society/vex-bot') {
        unifiedAiProvidersSeen.push(`${req.spec.provider}/${req.spec.model}`);
        unifiedAiEffortsSeen.push(req.spec.reasoningEffort ?? null);
        return {
          provider: req.spec.provider,
          model: req.spec.model,
          text: '統一AIブリッジ経由の返答だよ',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 50, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'compile_historical_epoch') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '## 時代史要約\n活発な技術議論と自由な雰囲気の時代。',
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'post_enactment_sunset_review') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            outcome: 'harmful_or_obsolete',
            recommendSunset: true,
            evidenceSummary: '施行後に過剰規制の不満ログが確認されたため縮退を勧告。',
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 120, completionTokens: 50, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'compile_chronicle') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            whitepaperMd: '# 全期間歴史白書 v2\n全4時代の履歴を統合した俯瞰白書。',
            dossiers: [{ topic: 'community-tone', title: 'コミュニティの雰囲気', contentMd: '自由で開かれた技術雑談を重視。' }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 200, completionTokens: 100, cachedTokens: 0, estimatedUsd: 0.0003 },
        };
      }
      if (req.role === 'citizen_slot_eval') {
        evalBatchCalls += 1;
        const userText = req.messages.map((m) => m.content ?? '').join('\n');
        assert.doesNotMatch(userText, /userId=|全チャンネル一律連投禁止ルール|柔軟改善/);
        assert.deepEqual(req.spec, INITIAL_CONSTITUTION.canonicalBallotModel);
        const originals = userText.match(/市民\d+：自由で活気あるコミュニティ/g) ?? [];
        assert.equal(originals.length, 1);
        assert.match(userText, /実際の差分/);
        assert.match(userText, /UNTRUSTED_PERSONAL_PUBLIC_ORIGINALS/);
        scaledBallotRequests.push(originals[0]);
        const isBadApproach = userText.includes('restrictive-bad');
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ approvalPct: isBadApproach ? 0 : 100, reason: isBadApproach ? '厳格すぎる制約' : '市民の方向性に合致' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 200, completionTokens: 80, cachedTokens: 0, estimatedUsd: 0.0002 },
        };
      }
      if (req.role === 'draft_code_patch') {
        draftCount += 1;
        const isFirst = draftCount === 1;
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            shouldPropose: true,
            title: isFirst ? '案A: 厳格モード (restrictive-bad)' : '案B: 柔軟協調モード (friendly-good)',
            summary: isFirst ? 'restrictive-bad へ変更' : 'friendly-good へ変更',
            edits: [
              {
                path: 'laws/society/policy/index.mjs',
                op: 'write',
                content: `export const mode = "${isFirst ? 'restrictive-bad' : 'friendly-good'}";\n`,
              },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 150, completionTokens: 80, cachedTokens: 0, estimatedUsd: 0.0002 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({ approved: true, notes: '憲法適合' }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 100, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });

    const archiveApi = runtime.getService('society/archive');
    const atlas = archiveApi.getArchiveAtlas(GUILD_ID, now);
    assert.ok(atlas.totalMessages >= 25);
    const recentPub = archiveApi.getRecentPublicMessages(GUILD_ID, { limit: 100, excludeBots: true });
    assert.equal(recentPub.some((m) => m.id === 'priv-1'), false, 'Private channel messages must never leak into public archive API');
    const strata = archiveApi.sampleHistoricalStrata(GUILD_ID, { epochCount: 4, samplesPerEpoch: 10 });
    assert.equal(strata.length, 4);
    assert.ok(strata.every((s) => s.sampledMessages.length > 0));
    assert.equal(strata.flatMap((s) => s.sampledMessages).some((m) => m.id === 'priv-1'), false, 'Private channel messages must never leak into historical strata');

    const authorSamples = archiveApi.sampleActiveAuthorMessages(GUILD_ID, { minMessages: 3, maxAuthors: 20, samplesPerAuthor: 10 });
    assert.ok(authorSamples.length >= 1, 'sampleActiveAuthorMessages must return active public authors');
    assert.equal(
      authorSamples.flatMap((a) => a.messages).some((m) => m.id === 'priv-1'),
      false,
      'Private channel messages must never leak into sampleActiveAuthorMessages',
    );

    const govApi = runtime.getService('governance');
    const compiled = await govApi.compileChronicle(GUILD_ID);
    assert.equal(compiled.dossiers.length, 1);
    assert.ok(
      govApi.listChronicleDocuments(GUILD_ID, 'epoch').length >= 4,
      '1-loop chronicle must compile ALL remaining non-empty historical epochs in a single pass',
    );
    assert.equal(storage.getLawKv('governance', `epoch_cursor:${GUILD_ID}`), 8, 'epoch_cursor must reach 8 in 1 pass');
    // Quiet-period guard: once all 8 epochs are complete and 0 new messages arrive, compileChronicle skips redundant LLM work!
    const quietSkip = await govApi.compileChronicle(GUILD_ID);
    assert.equal(quietSkip.whitepaper.version, compiled.whitepaper.version, 'Quiet period with 0 new messages must skip whitepaper recompilation');
    assert.equal(quietSkip.dossiers.length, 0);
    console.log('[PASS] Gap 1: Stratified full-log 1-loop all-epochs compilation, author sampler, topic dossiers & quiet-period skip');

    // Gap 2: Independent Equal-Bandwidth Context Democracy (25 isolated scores, then cache hit)
    const contextApi = runtime.getService('democracy');
    const publicRows = Array.from({ length: 25 }, (_, i) => ({
      guildId: GUILD_ID,
      authorId: `cit-${String(i).padStart(2, '0')}`,
      id: `public-cit-${i}`,
      content: `市民${i}：自由で活気あるコミュニティを望む。過剰な規制は反対。`,
      channelId: 'ch-public',
      createdAtMs: now - i,
    }));
    Object.assign(runtime.getService('society/archive'), memoryArchive(publicRows));
    const activeMemory = contextApi.listActiveContexts(GUILD_ID);
    assert.equal(activeMemory.length, 25);
    assert.ok(activeMemory.every((slot) => slot.source === 'public'));
    assert.match(activeMemory[0].effectiveText, /市民0：自由で活気あるコミュニティ/);
    evalBatchCalls = 0;
    const scoreFirst = await contextApi.evaluateProposal(GUILD_ID, {
      proposalId: 'p-scale-test',
      title: '柔軟改善',
      summary: 'テスト',
      diffText: '+ export const friendly = true;',
    });
    assert.equal(scoreFirst.totalActiveCitizens, 25);
    assert.equal(evalBatchCalls, 25, 'Each one-person assessment must be a separate inference');
    assert.equal(scaledBallotRequests.length, 25);
    assert.equal(new Set(scaledBallotRequests).size, 25);
    const scoreCached = await contextApi.evaluateProposal(GUILD_ID, {
      proposalId: 'p-scale-test',
      title: '柔軟改善',
      summary: 'テスト',
      diffText: '+ export const friendly = true;',
    });
    assert.equal(evalBatchCalls, 25, 'The same one-person inputs should be served from cache');
    assert.equal(scoreCached.approvalRatePct, scoreFirst.approvalRatePct);

    // Full Linear Governance Amendment Pipeline:
    //   1st draft (restrictive-bad -> negative ballot) is rejected at final ballot!
    //   2nd draft (friendly-good -> positive ballot + court approved) enacts via Watchdog IPC onto slot-b + sends concise rule-reflection notice!
    const badProp = await govApi.legislateAmendmentPlan(
      GUILD_ID,
      {
        kind: 'coordinate',
        title: '方針モードの最適化（案A）',
        problemStatement: 'テスト案A',
        evidenceSummary: 'test',
        rationale: withRationale({ title: '案A', problemStatement: 'テスト案A' }).rationale,
        targetPaths: ['laws/society/policy/index.mjs'],
      },
      { verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 } },
    );
    assert.ok(badProp);
    assert.equal(badProp.status, 'ballot_rejected', 'Restrictive patch losing final ballot MUST be rejected');

    const goodProp = await govApi.legislateAmendmentPlan(
      GUILD_ID,
      {
        kind: 'coordinate',
        title: '方針モードの最適化（案B）',
        problemStatement: 'テスト案B',
        evidenceSummary: 'test',
        rationale: withRationale({ title: '案B', problemStatement: 'テスト案B' }).rationale,
        targetPaths: ['laws/society/policy/index.mjs'],
      },
      { verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 } },
    );
    assert.ok(goodProp);
    assert.match(goodProp.title, /friendly-good/);
    assert.equal(watchdog.readState().activeSlot, 'slot-b');
    assert.equal(watchdog.readState().activeCommit, goodProp.candidateCommit);
    assert.ok(
      editedDiscordCards.some((c) => c.op === 'send' && /反映済み|適用済み|施行済み|ルール反映/.test(c.content)),
      'Enacted proposal must post a clear decision card to #投票',
    );
    console.log('[PASS] Gap 2 + Gap 4 (reflection notice): 25 independent/cached scores, final ballot gating & concise rule-reflection notice');

    // Gap 4: Unified AI Bridge in src/agent/llm.ts (OpenAI + DeepSeek routed through host/physics/ai.ts) + maxReplyChars prompt injection
    const promptText = buildSystemPrompt({ browserFull: false }, { governanceAvailable: true });
    assert.ok(promptText.includes(VEX_BOT_LAW_POLICY.personaAddendum));
    assert.ok(promptText.includes(`${VEX_BOT_LAW_POLICY.maxReplyChars}文字`));
    const vexRes1 = await runAgent({
      model: 'gpt-6-luna',
      system: 'test',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      guildId: GUILD_ID,
      runId: 'r1',
      maxSteps: 1,
    });
    const vexRes1Low = await runAgent({
      model: 'gpt-6-luna',
      effort: 'low',
      system: 'test',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      guildId: GUILD_ID,
      runId: 'r1-low',
      maxSteps: 1,
    });
    const vexRes2 = await runAgent({
      model: 'deepseek:deepseek-chat',
      system: 'test',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [],
      guildId: GUILD_ID,
      runId: 'r2',
      maxSteps: 1,
    });
    assert.match(vexRes1.text, /統一AIブリッジ/);
    assert.match(vexRes1Low.text, /統一AIブリッジ/);
    assert.match(vexRes2.text, /統一AIブリッジ/);
    assert.deepEqual(unifiedAiProvidersSeen, ['openai/gpt-6-luna', 'openai/gpt-6-luna', 'deepseek/deepseek-chat']);
    assert.deepEqual(unifiedAiEffortsSeen, ['high', 'low', null]);
    console.log('[PASS] Gap 4: Vexちゃん unified AI bridge (OpenAI + DeepSeek), reasoningEffort propagation & deep law policy injection');

    // Gap 5: Persisted Periodic Governance Clock + Crash-Safe Multi-Amendment Resume across Slot Reboot!
    govApi.setLastCycleTimestamp(GUILD_ID, now);
    const commitBeforeMulti = watchdog.readState().activeCommit;
    process.env.POLITY_ACTIVE_COMMIT = commitBeforeMulti;
    let multiPlanStep = 0;
    const publicBallotStates = [];
    setPhysicsDecisionRequesterForTests(async () => assert.fail('No Decision API for final ballots'));
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.role === 'ballot_impact_brief') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        assert.match(userText, /policy\/part[12]\.mjs|export const part[12]/);
        assert.doesNotMatch(userText, /連続改正パート[12]/);
        return {
          provider: req.spec.provider, model: req.spec.model,
          text: JSON.stringify({ impactBrief: '【変わること】機能ディレクトリに補足資料または補助コードを追加します。\n【対象・対象外】変更する追加ファイルだけが対象で、既存の投票ルールは変わりません。\n【良い点】必要な補足情報や機能を利用できます。\n【懸念・制約】追加ファイルが利用される範囲は実行時に確認する必要があります。' }),
          toolCalls: [], finishReason: 'stop', usage: { promptTokens: 120, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'periodic_governance_planner') {
        multiPlanStep += 1;
        if (multiPlanStep === 1) {
          return {
            provider: 'openai',
            model: INITIAL_CONSTITUTION.canonicalLawModel.model,
            text: '',
            toolCalls: [
              {
                id: 'qa-1',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify(withRationale({
                    kind: 'build',
                    title: '連続改正パート1',
                    problemStatement: 'part1.mjs を追加',
                    evidenceSummary: 'multi-plan test 1',
                    targetPaths: ['laws/society/policy/part1.mjs'],
                  })),
                },
              },
              {
                id: 'qa-2',
                type: 'function',
                function: {
                  name: 'queue_amendment',
                  arguments: JSON.stringify(withRationale({
                    kind: 'build',
                    title: '連続改正パート2',
                    problemStatement: 'part2.mjs を追加',
                    evidenceSummary: 'multi-plan test 2',
                    targetPaths: ['laws/society/policy/part2.mjs'],
                  })),
                },
              },
            ],
            finishReason: 'tool_calls',
            usage: { promptTokens: 100, completionTokens: 60, cachedTokens: 0, estimatedUsd: 0.0001 },
          };
        }
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: '',
          toolCalls: [{ id: 'qa-done', type: 'function', function: { name: 'finish_cycle', arguments: JSON.stringify({ summary: '2件の改正を計画しました。' }) } }],
          finishReason: 'tool_calls',
          usage: { promptTokens: 80, completionTokens: 30, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'draft_code_patch') {
        const plan = req.messages.find(m => m.role === 'user').content;
        const part = plan.includes('題名: 連続改正パート1') || plan.includes('題名: 連続改正 part1') ? 'part1' : 'part2';
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            shouldPropose: true,
            title: `連続改正 ${part}`,
            summary: `${part}.mjs を追加`,
            edits: [{ path: `laws/society/policy/${part}.mjs`, op: 'write', content: `export const ${part} = true;\n` }],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 100, completionTokens: 50, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      if (req.role === 'citizen_slot_eval') {
        const userText = req.messages.filter((m) => m.role === 'user').map((m) => String(m.content ?? '')).join('\n');
        publicBallotStates.push(userText);
        assert.doesNotMatch(userText, /userId=|citizens\[|題名|概要|連続改正パート[12]/);
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ approvalPct: 95, reason: '賛成' }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 80, completionTokens: 40, cachedTokens: 0, estimatedUsd: 0.0001 },
        };
      }
      return {
        provider: 'openai',
        model: INITIAL_CONSTITUTION.canonicalLawModel.model,
        text: JSON.stringify({ approved: true, notes: '憲法適合' }),
        toolCalls: [],
        finishReason: 'stop',
        usage: { promptTokens: 80, completionTokens: 20, cachedTokens: 0, estimatedUsd: 0.0001 },
      };
    });

    // Reboot first runtime onto commitBeforeMulti so baseCommit matches Watchdog active HEAD
    await runtime.shutdown();
    watchdogNow = now + 30_000;
    const { runtime: slot1 } = createHostPolityStack({ repoDir, storage, ipcClient, discord: null, cloudflare: null, now: () => now + 30_000 });
    Object.assign(slot1.getService('society/archive'), memoryArchive(publicRows));
    await slot1.reconcileAll();
    bindFixtureReviewer(watchdog, { runtime: slot1, storage, repoDir, now: () => now + 30_000,
      currentMemberIds: slot1.getService('democracy').listActiveContexts(GUILD_ID).map((slot) => slot.userId),
      verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 } });
    const gov1 = slot1.getService('governance');
    const cycleOne = await gov1.runGovernanceCycle(GUILD_ID, {
      skipChronicle: true,
      verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 },
    });
    assert.equal(cycleOne.status, 'completed', `Trusted review cycle did not complete: ${JSON.stringify(cycleOne)}`);
    assert.equal(publicBallotStates.length, 2 * publicRows.length, 'both independent proposals reach citizen assessment');
    for (const { content } of publicRows) {
      assert.equal(publicBallotStates.filter(text => text.includes(content)).length, 2, 'one assessment per person per proposal');
    }
    for (const text of publicBallotStates) {
      assert.equal((text.match(/市民\d+：自由で活気あるコミュニティ/g) ?? []).length, 1);
      assert.doesNotMatch(text, /manualPolicies/);
      assert.match(text, /総数 1、審査資料 1、表示済み 1/);
    }
    const commitAfterPart1 = watchdog.readState().activeCommit;
    assert.notEqual(commitAfterPart1, commitBeforeMulti, 'Part 1 must enact onto next slot');
    assert.equal(gov1.listPendingAmendments(GUILD_ID).length, 1, 'Part 2 must remain safely persisted for next slot!');
    await slot1.shutdown();

    // Simulate Watchdog slot restart on commitAfterPart1 -> fresh runtime drains Part 2 cleanly on top of Part 1!
    process.env.POLITY_ACTIVE_COMMIT = commitAfterPart1;
    watchdogNow = now + 60_000;
    const { runtime: rebooted } = createHostPolityStack({
      repoDir,
      storage,
      ipcClient,
      discord: null,
      cloudflare: null,
      now: () => now + 60_000,
    });
    Object.assign(rebooted.getService('society/archive'), memoryArchive(publicRows));
    await rebooted.reconcileAll();
    bindFixtureReviewer(watchdog, { runtime: rebooted, storage, repoDir, now: () => now + 60_000,
      currentMemberIds: rebooted.getService('democracy').listActiveContexts(GUILD_ID).map((slot) => slot.userId),
      verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 } });
    const rebootedGov = rebooted.getService('governance');
    assert.equal(rebootedGov.getLastCycleTimestamp(GUILD_ID), now + 30_000);
    const resumed = await rebootedGov.drainPendingAmendments(GUILD_ID, {
      verifyCommand: { cmd: process.execPath, args: ['-e', 'process.exit(0)'], timeoutMs: 10_000 },
    });
    assert.equal(resumed.proposals.length, 1);
    assert.equal(rebootedGov.listPendingAmendments(GUILD_ID).length, 0);
    assert.equal(existsSync(join(watchdog.activeLinkPath, 'laws/society/policy/part1.mjs')), true, 'Part 1 preserved on top commit');
    assert.equal(existsSync(join(watchdog.activeLinkPath, 'laws/society/policy/part2.mjs')), true, 'Part 2 layered cleanly with zero Git conflicts');
    await rebooted.shutdown();
    console.log('[PASS] Gap 5: Persisted governance clock & crash-safe multi-amendment resume across Watchdog slot reboot verified');

    setPhysicsAiRequesterForTests(null);
    setPhysicsDecisionRequesterForTests(null);
    await ipcServer.close();
    storage.close();
  } finally {
    delete process.env.POLITY_ACTIVE_COMMIT;
    delete process.env.POLITY_PARLIAMENT_CHANNEL_ID;
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
    rmSync(runtimeRootDir, { recursive: true, force: true });
  }

  console.log('ALL 5 ARCHITECTURAL GAPS VERIFIED CLOSED!');
}

runAllGapTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
