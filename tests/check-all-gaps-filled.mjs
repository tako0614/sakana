import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { createHostPolityStack } from '../host/boot.ts';
import { setPhysicsAiRequesterForTests } from '../host/physics/ai.ts';
import { signHumanAction } from '../host/physics/signing.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { PolityWatchdog } from '../host/watchdog/index.ts';
import { WatchdogIpcClient, WatchdogIpcServer } from '../host/watchdog/ipc.ts';
import { createAndVerifyProposalPatch } from '../host/watchdog/sandbox.ts';
import { EVAL_BATCH_SIZE } from '../laws/organs/context-democracy/index.ts';
import { VEX_BOT_LAW_POLICY } from '../laws/society/vex-bot/index.ts';
import { runAgent } from '../src/agent/llm.ts';
import { buildSystemPrompt } from '../src/agent/prompt.ts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const SIGNING_KEY = 'gaps-filled-exclusive-watchdog-key-0123456789abcdef';
const GUILD_ID = '1255359848644608035';
const OBSERVER_ROLE = 'role-obs-gaps';

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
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
      memoryDbPath: join(tmpDir, 'memory.sqlite'),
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
    const ipcServer = new WatchdogIpcServer({
      socketPath: sockPath,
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

    // Also test IPC role spoofing defense: child claims fake Observer role for non-observer -> Watchdog ignores claim & checks roleFetcher!
    const spoofSealed = await ipcClient.call('seal_discord_action', {
      actionId: 'act-spoof',
      kind: 'observer_rollback',
      guildId: GUILD_ID,
      actorUserId: 'fake-observer',
      actorRoleIds: [OBSERVER_ROLE], // forged claim from compromised child!
      targetId: 'prop-ipc-1',
      timestampMs: now,
      data: {},
    });
    assert.deepEqual(spoofSealed.actorRoleIds, ['role-regular']);
    await assert.rejects(
      () =>
        ipcClient.call('verify_web_action', {
          action: { ...spoofSealed, signature: 'f'.repeat(64) },
        }),
      /Invalid HMAC/,
    );
    console.log('[PASS] Gap 3: True OS secret-stripping, Unix-socket IPC signer, and spoofed role/HMAC rejection');

    // Boot unprivileged stack wired ONLY to ipcClient (zero signingKey in child!)
    const editedDiscordCards = [];
    const mockDiscord = {
      client: {
        isReady: () => true,
        channels: {
          fetch: async () => ({
            id: 'ch-ballot',
            isTextBased: () => true,
            isDMBased: () => false,
            send: async (payload) => {
              editedDiscordCards.push({ op: 'send', content: payload.content });
              return { id: 'msg-card-1' };
            },
            messages: {
              fetch: async () => ({
                edit: async (payload) => {
                  editedDiscordCards.push({ op: 'edit', content: payload.content });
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
    assert.equal(runtime.getStatus().loadedDomains.length, 11);

    // Gap 1: Stratified full-log Chronicle + Topic Dossiers + Post-Enactment Sunset Review
    let evalBatchCalls = 0;
    let draftCount = 0;
    const unifiedAiProvidersSeen = [];
    setPhysicsAiRequesterForTests(async (req) => {
      if (req.domain === 'society/vex-bot') {
        unifiedAiProvidersSeen.push(`${req.spec.provider}/${req.spec.model}`);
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
      if (req.role === 'compile_chronicle_and_gaps') {
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({
            whitepaperMd: '# 全期間歴史白書 v2\n全4時代の履歴を統合した俯瞰白書。',
            dossiers: [{ topic: 'community-tone', title: 'コミュニティの雰囲気', contentMd: '自由で開かれた技術雑談を重視。' }],
            gaps: [
              {
                gapId: 'gap-policy',
                kind: 'coordinate',
                title: '方針モードの最適化',
                problemStatement: '方針モードを市民の望む形へ調整する。',
                evidenceSummary: '全期間歴史および市民枠より。',
                targetDomains: ['society/policy'],
              },
            ],
          }),
          toolCalls: [],
          finishReason: 'stop',
          usage: { promptTokens: 200, completionTokens: 100, cachedTokens: 0, estimatedUsd: 0.0003 },
        };
      }
      if (req.role === 'citizen_slot_eval') {
        evalBatchCalls += 1;
        const userText = req.messages.map((m) => m.content ?? '').join('\n');
        const ids = [...userText.matchAll(/userId="([^"]+)"/g)].map((m) => m[1]);
        const isBadApproach = userText.includes('restrictive-bad');
        const scores = ids.map((id, idx) => ({
          userId: id,
          score: isBadApproach && idx === 0 ? -2 : isBadApproach ? 0 : 2,
          reason: isBadApproach ? '厳格すぎる制約' : '市民の方向性に合致',
        }));
        return {
          provider: 'openai',
          model: INITIAL_CONSTITUTION.canonicalLawModel.model,
          text: JSON.stringify({ scores }),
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

    const chronicleApi = runtime.getService('organs/chronicle');
    const compiled = await chronicleApi.compileChronicleAndGaps(GUILD_ID);
    assert.equal(compiled.dossiers.length, 1);
    assert.ok(chronicleApi.listDocuments(GUILD_ID, 'epoch').length >= 1);
    assert.ok(chronicleApi.listDocuments(GUILD_ID, 'sunset_review').length >= 1);
    assert.ok(compiled.gaps.some((g) => g.kind === 'sunset'));
    console.log('[PASS] Gap 1: Stratified full-log epochs, topic dossiers & post-enactment sunset review');

    // Gap 2: Scalable Batched Equal-Bandwidth Context Democracy (25 citizens -> 3 batches, NOT 25 calls! + cache hit = 0 calls)
    const contextApi = runtime.getService('organs/context-democracy');
    for (let i = 0; i < 25; i++) {
      contextApi.setHumanContext(GUILD_ID, `cit-${String(i).padStart(2, '0')}`, `市民${i}：自由で活気あるコミュニティを望む。過剰な規制は反対。`);
    }
    evalBatchCalls = 0;
    const scoreFirst = await contextApi.evaluateProposal(GUILD_ID, {
      proposalId: 'p-scale-test',
      title: '柔軟改善',
      summary: 'テスト',
      diffText: '+ export const friendly = true;',
    });
    assert.equal(scoreFirst.totalActiveCitizens, 25);
    assert.equal(evalBatchCalls, Math.ceil(25 / EVAL_BATCH_SIZE)); // 3 batched calls instead of 25!
    const scoreCached = await contextApi.evaluateProposal(GUILD_ID, {
      proposalId: 'p-scale-test',
      title: '柔軟改善',
      summary: 'テスト',
      diffText: '+ export const friendly = true;',
    });
    assert.equal(evalBatchCalls, Math.ceil(25 / EVAL_BATCH_SIZE)); // 0 new LLM calls (100% SQLite cache hit!)
    assert.equal(scoreCached.meanScore, scoreFirst.meanScore);

    // Multi-Option Candidate Comparison in Parliament (Approach A triggers -2 landmine -> Approach B wins & enacts via IPC!)
    const parliamentApi = runtime.getService('organs/parliament');
    const multiRes = await parliamentApi.draftAndCompareCandidatesForGap(GUILD_ID, {
      gapId: 'gap-policy',
      kind: 'coordinate',
      title: '方針モードの最適化',
      problemStatement: '複数アプローチを比較して最良案を選ぶ',
      evidenceSummary: 'test',
      targetDomains: ['society/policy'],
    });
    assert.equal(multiRes.candidatesConsidered, 2);
    assert.ok(multiRes.winner);
    assert.match(multiRes.winner.title, /friendly-good/);
    assert.match(multiRes.comparisonRationale, /\[採択\]/);
    // Watchdog enacted via IPC onto slot-b!
    assert.equal(watchdog.readState().activeSlot, 'slot-b');
    assert.equal(watchdog.readState().activeCommit, multiRes.winner.candidateCommit);
    // Live Discord proposal card was sent AND edited with live tally/status!
    assert.ok(editedDiscordCards.some((c) => c.op === 'send'));
    assert.ok(editedDiscordCards.some((c) => c.op === 'edit' && c.content.includes('enacted_post_veto')));
    console.log('[PASS] Gap 2 + Gap 4 (cards): 25-citizen batched/cached eval, multi-candidate P1 vs P2 winner & live Discord card updates');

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
    assert.match(vexRes2.text, /統一AIブリッジ/);
    assert.deepEqual(unifiedAiProvidersSeen, ['openai/gpt-6-luna', 'deepseek/deepseek-chat']);
    console.log('[PASS] Gap 4: Vexちゃん unified AI bridge (OpenAI + DeepSeek) & deep law policy injection');

    // Gap 5: Persistent Recursive Sub-Polity Organ (persist -> reboot fresh runtime -> auto-mount -> channel-scoped isolation -> revoke)
    const subOrgan = runtime.getService('organs/sub-polity');
    subOrgan.createSubPolity({
      subPolityId: 'sub-dev-room',
      guildId: GUILD_ID,
      title: '開発部自治政府',
      scopeChannelIds: ['ch-dev'],
      charterNotes: '開発チャンネルの自治',
    });
    await runtime.shutdown();

    // Reboot fresh runtime against same polity.sqlite -> must auto-mount `sub-dev-room`!
    const { runtime: rebooted } = createHostPolityStack({
      repoDir,
      storage,
      ipcClient,
      discord: null,
      cloudflare: null,
      now: () => now,
    });
    await rebooted.reconcileAll();
    assert.equal(rebooted.listSubPolities().length, 1);
    assert.equal(rebooted.listSubPolities()[0].grant.subPolityId, 'sub-dev-room');
    await rebooted.dispatchEvent({
      type: 'messageCreate',
      message: { id: 'm-out', guildId: GUILD_ID, channelId: 'ch-general', authorId: 'u1', authorUsername: 'a', authorIsBot: false, content: 'out', createdAtMs: now, referenceMessageId: null, isThreadStarter: false, raw: null },
    });
    await rebooted.dispatchEvent({
      type: 'messageCreate',
      message: { id: 'm-in', guildId: GUILD_ID, channelId: 'ch-dev', authorId: 'u1', authorUsername: 'a', authorIsBot: false, content: 'in', createdAtMs: now, referenceMessageId: null, isThreadStarter: false, raw: null },
    });
    const kvRow = storage.polityDb.prepare(`SELECT value_json FROM law_kv WHERE domain = 'organs/sub-polity' AND key = 'activity_count:sub-dev-room'`).get();
    assert.equal(JSON.parse(kvRow.value_json), 1); // ONLY ch-dev counted, ch-general ignored!
    assert.equal(rebooted.getService('organs/sub-polity').revokeSubPolity(GUILD_ID, 'sub-dev-room'), true);
    await rebooted.shutdown();
    console.log('[PASS] Gap 5: Persistent recursive Sub-Polity auto-mount on reboot, channel scope & revoke');

    setPhysicsAiRequesterForTests(null);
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
