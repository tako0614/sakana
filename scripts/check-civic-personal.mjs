import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-personal-'));
process.env.DATABASE_PATH = join(directory, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(directory, 'memory.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
try {
  const database = await import('../src/governance/db.js');
  const personal = await import('../src/governance/civic-personal.js');
  const { reviewListPayload } = await import('../src/governance/commands.js');
  const guild = '11111111111111111';
  const user = '22222222222222222';
  const otherGuild = '33333333333333333';
  const otherUser = '44444444444444444';
  const db = database.governanceDatabase;

  function caseRow(guildId, accusedId, threadId, createdAt, procedureVersion = 2) {
    const result = db.prepare(`INSERT INTO governance_cases
      (guild_id,kind,reporter_id,accused_id,summary,status,public_thread_id,created_at,updated_at,procedure_version)
      VALUES(?, 'complaint', ?, ?, 'PRIVATE_REASON_DO_NOT_RENDER', 'execution', ?, ?, ?, ?)`)
      .run(guildId, otherUser, accusedId, threadId, createdAt, createdAt, procedureVersion);
    return Number(result.lastInsertRowid);
  }
  function judgment(caseId, guildId, userId, state, patch = {}) {
    db.prepare(`INSERT INTO governance_civic_judgments
      (case_id,guild_id,user_id,law_id,law_hash,offense_code,panels_json,state,appeal_until,started_at,ends_at,live,reason)
      VALUES(?,?,?,1,'hash','OFFENSE',?,?,?,?,?,?,?)`)
      .run(
        caseId,
        guildId,
        userId,
        JSON.stringify(
          patch.panels ?? [{ sentence: { kind: 'reprimand' }, reasons: ['PRIVATE_PANEL_REASON_DO_NOT_RENDER'] }],
        ),
        state,
        patch.appealUntil ?? null,
        patch.startedAt ?? null,
        patch.endsAt ?? null,
        patch.live ?? 1,
        'PRIVATE_REASON_DO_NOT_RENDER',
      );
  }

  const first = caseRow(guild, user, '55555555555555555', 1_000);
  judgment(first, guild, user, 'pending', { appealUntil: 10_001 });
  const second = caseRow(guild, user, '55555555555555556', 2_000);
  judgment(second, guild, user, 'ready', { live: 0 });
  const third = caseRow(guild, user, '55555555555555557', 3_000);
  judgment(third, guild, user, 'active', { startedAt: 1, endsAt: 10_000 });
  const fourth = caseRow(guild, user, '55555555555555558', 4_000);
  judgment(fourth, guild, user, 'referred');
  const wrongUserCase = caseRow(guild, otherUser, '55555555555555559', 5_000);
  judgment(wrongUserCase, guild, otherUser, 'pending');
  const wrongGuildCase = caseRow(otherGuild, user, '55555555555555560', 6_000);
  judgment(wrongGuildCase, otherGuild, user, 'pending');
  const mismatchedCase = caseRow(guild, otherUser, '55555555555555561', 7_000);
  judgment(mismatchedCase, guild, user, 'pending');

  const own = personal.listCivicPersonalRecords(guild, user);
  assert.deepEqual(own.map((row) => row.case_id).sort((a, b) => a - b), [first, second, third, fourth]);
  assert.equal(
    personal.civicPersonalStatus(own.find((row) => row.case_id === first), 10_000),
    '上訴受付中 · 期限 <t:10:R>',
  );
  assert.equal(
    personal.civicPersonalStatus(own.find((row) => row.case_id === first), 10_001),
    '上訴期限終了 · 確定処理待ち',
  );
  assert.match(
    personal.civicPersonalStatus({ state: 'pending', appeal_until: null, decision_due_at: null }, 10_000),
    /未開始/,
  );
  assert.equal(
    personal.civicPersonalStatus(own.find((row) => row.case_id === second), 10_000),
    '記録のみ · 処分なし',
  );
  assert.equal(
    personal.civicPersonalStatus(own.find((row) => row.case_id === third), 10_000),
    '制限期間終了 · 更新待ち',
  );
  const life = {
    ...own.find((row) => row.case_id === third),
    state: 'active',
    ends_at: 20_000,
    panels_json: JSON.stringify([{
      sentence: {
        kind: 'life',
        durationSeconds: null,
        reviewSeconds: 60,
        profileHash: 'PRIVATE_ROLE_HASH',
        approvals: 2,
      },
    }]),
  };
  assert.equal(personal.civicPersonalStatus(life, 10_000), '終身刑の執行中 · 次回審査 <t:20:R>');
  assert.equal(personal.civicPersonalStatus(life, 20_000), '司法審査待ち · 解除状況を確認中');
  assert.equal(personal.civicPersonalDecision(life), '終身刑 · 司法審査 60秒ごと');
  const prison = {
    ...life,
    ends_at: 20_000,
    panels_json: JSON.stringify([{
      sentence: { kind: 'prison', durationSeconds: 60, profileHash: 'PRIVATE_ROLE_HASH', approvals: 2 },
    }]),
  };
  assert.equal(personal.civicPersonalStatus(prison, 10_000), '有期刑の執行中 · 期限 <t:20:R>');
  assert.equal(personal.civicPersonalDecision(prison), '有期刑 60秒');
  assert.doesNotMatch(
    JSON.stringify([personal.civicPersonalStatus(life), personal.civicPersonalDecision(life)]),
    /PRIVATE_ROLE_HASH|approvals/,
  );
  assert.equal(
    personal.civicPersonalDecision({
      panels_json: JSON.stringify([{
        sentence: {
          kind: 'suspended',
          effect: 'attachments',
          durationSeconds: 60,
          probationSeconds: 600,
        },
      }]),
      state: 'pending',
    }),
    '添付ファイルの制限 60秒 · 猶予 600秒',
  );

  db.prepare(`INSERT INTO governance_sanctions
    (case_id,guild_id,user_id,type,duration_seconds,status,required_approvals,appealable,execution_key)
    VALUES(?,?,?,'warning',NULL,'executed',0,1,'legacy-personal-fixture')`)
    .run(caseRow(guild, user, '55555555555555562', 8_000), guild, user);
  db.prepare(`INSERT INTO governance_sanctions
    (case_id,guild_id,user_id,type,duration_seconds,status,required_approvals,appealable,execution_key)
    VALUES(?,?,?,'warning',NULL,'executed',0,1,'legacy-mismatch-fixture')`)
    .run(caseRow(guild, otherUser, '55555555555555563', 9_000), guild, user);

  const actualNow = Date.now;
  Date.now = () => 10_000;
  const firstPage = reviewListPayload(guild, user);
  assert.equal(firstPage.flags, 64);
  assert.match(firstPage.content, /上訴受付中/);
  assert.match(firstPage.content, /裁判待ち/);
  const serialized = JSON.stringify(firstPage);
  assert.doesNotMatch(serialized, /PRIVATE_(?:PANEL_)?REASON_DO_NOT_RENDER/);
  assert.doesNotMatch(serialized, /PRIVATE_REASON_DO_NOT_RENDER/);
  assert.match(serialized, /https:\/\/discord\.com\/channels\/11111111111111111\/55555555555555555/);
  assert.doesNotMatch(serialized, /33333333333333333|44444444444444444|55555555555555559|55555555555555560/);
  const next = firstPage.components.at(-1).toJSON().components.find((button) =>
    button.custom_id === 'gov:contest_list:4'
  );
  assert.ok(next, 'paging remains available across civic and legacy entries');
  const legacyPage = reviewListPayload(guild, user, 4);
  assert.match(legacyPage.content, /旧制度 警告 · 実施済み/);
  assert.ok(
    JSON.stringify(legacyPage).includes(`gov:contest:${guild}:1`),
    'legacy contest button remains available',
  );
  const isolated = reviewListPayload(guild, '99999999999999999');
  assert.equal(isolated.content, '自分の裁判・処分記録はありません。');

  await import('../src/governance/civic-custody.js');
  db.prepare(`INSERT INTO civic_preservations
    (case_id,guild_id,user_id,state,role_id,stop_requested_at,request_json,notice_id) VALUES(?,?,?,'active','PRIVATE_ROLE_ID',?,'{}','notice')`)
    .run(third, guild, user, 9_999);
  const releaseRecord = personal.listCivicPersonalRecords(guild, user).find((row) => row.case_id === third);
  assert.equal(releaseRecord.preservation_release_pending, true);
  assert.equal(personal.civicPersonalStatus(releaseRecord), '解除の確認中');
  assert.doesNotMatch(JSON.stringify(releaseRecord), /PRIVATE_ROLE_ID/);
  db.prepare("UPDATE civic_preservations SET state='released', released_at=? WHERE case_id=?").run(10_000, third);
  assert.equal(
    personal.civicPersonalStatus(
      personal.listCivicPersonalRecords(guild, user)
        .find((row) => row.case_id === third),
    ),
    '制限期間終了 · 更新待ち',
  );
  Date.now = actualNow;
  console.log('civic personal list isolation, status cutoff, privacy, paging, and legacy contest checks passed');
} finally {
  rmSync(directory, { recursive: true, force: true });
}
