import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const scratch = mkdtempSync(join(process.env.TMPDIR ?? '/root/dev/tmp', 'sakana-akagumi-restart-'));
process.env.DATABASE_PATH = join(scratch, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';

try {
  const db = await import('../src/governance/db.ts');
  const { db: database } = await import('../src/db.ts');
  const { akagumiDocuments, akagumiRestartDocuments, AKAGUMI_GUILD_ID: guildId } =
    await import('../src/governance/akagumi-laws.ts');
  const { restartAkagumi } = await import('../src/governance/akagumi-restart.ts');
  const { getCivicRestartAt } = await import('../src/governance/civic-sources.ts');
  const { compileConstitution } = await import('../src/governance/rules.ts');
  const lifeBinding = { kind: 'life', profileHash: 'a'.repeat(64), scopeChannelIds: ['1255360716991369286'] };
  const initialDocuments = akagumiDocuments(lifeBinding);
  const documents = akagumiRestartDocuments(lifeBinding);
  const config = {
    guildId,
    enactedBy: 'owner-1',
    enforcementMode: 'live',
    trustedRoleId: 'trusted-role',
    appealRoleId: 'appeal-role',
    legislatureRoleId: 'legislature-role',
    judiciaryRoleId: 'judiciary-role',
    categoryId: 'category-1',
    parliamentForumId: 'forum-1',
    courtForumId: 'forum-2',
    courtChatChannelId: 'channel-3',
    statuteForumId: 'forum-4',
    recordsChannelId: 'channel-5',
    procedureChannelId: 'channel-6',
    procedureMessageId: 'message-7',
    operationsThreadId: 'thread-8',
    ...initialDocuments,
  };
  const initial = db.bootstrapGovernanceGuild(config);
  const originalGuild = db.getGovernanceGuild(guildId);
  const oldLaws = db.listLaws(guildId, { activeOnly: true, limit: 10000 });
  const oldLawIds = oldLaws.map((law) => law.id);

  const compiled = compileConstitution({ content: documents.constitution, laws: documents.laws });
  const lawInitial = compiled.rules.workflows.law.initial;
  const draft = db.createProposal({
    guildId,
    constitutionId: initial.constitution.id,
    kind: 'law',
    source: 'test',
    title: '未終了の議案',
    summary: '再設立時に個別終了する。',
    status: lawInitial,
  });

  const voteState = Object.entries(compiled.rules.workflows.law.states)
    .find(([, state]) => state.handler === 'public_vote')?.[0];
  assert.ok(voteState, 'fixture must define a public vote state');
  const voting = db.createProposal({
    guildId,
    constitutionId: initial.constitution.id,
    kind: 'law',
    source: 'test',
    title: '投票中の議案',
    summary: '再設立を拒否させる。',
    status: voteState,
  });

  const preflight = {
    documents,
    expectedConstitutionId: initial.constitution.id,
    expectedLawIds: oldLawIds,
    expectedPendingIds: [draft.id, voting.id],
    now: 1_800_000_000_000,
    actorId: 'owner-1',
  };
  assert.throws(() => restartAkagumi(preflight), /公開投票中/);
  assert.equal(db.getGovernanceGuild(guildId).active_constitution_id, initial.constitution.id,
    'a blocked restart must not switch the active constitution');
  assert.equal(db.listLaws(guildId, { activeOnly: true, limit: 10000 }).length, oldLawIds.length,
    'a blocked restart must not change laws');
  database.prepare('DELETE FROM governance_workflow_instances WHERE subject_type=\'proposal\' AND subject_id=?').run(String(voting.id));
  database.prepare('DELETE FROM governance_proposals WHERE id=?').run(voting.id);

  const ready = { ...preflight, expectedPendingIds: [draft.id] };
  const assertBlocked = (pattern) => {
    assert.throws(() => restartAkagumi(ready), pattern);
    assert.equal(db.getGovernanceGuild(guildId).active_constitution_id, initial.constitution.id);
  };
  database.prepare(`INSERT INTO governance_cases
    (id,guild_id,kind,reporter_id,summary,status,created_at,updated_at)
    VALUES (90001,?,'criminal','reporter','係争中','trial',?,?)`).run(guildId, ready.now, ready.now);
  assertBlocked(/係争中の事件/);
  database.prepare('DELETE FROM governance_cases WHERE id=90001').run();

  database.prepare(`INSERT INTO governance_civic_judgments
    (case_id,guild_id,user_id,law_id,law_hash,offense_code,panels_json,state,live)
    VALUES (90002,?,'member',?,'hash','AK-SAFETY','[]','active',1)`)
    .run(guildId, oldLawIds[0]);
  assertBlocked(/裁判処分/);
  database.prepare('DELETE FROM governance_civic_judgments WHERE case_id=90002').run();

  database.prepare(`INSERT INTO governance_detentions
    (case_id,guild_id,user_id,reason,duration_seconds,started_at,ends_at,status,created_at)
    VALUES (90003,?,'member','執行中',3600,?,?,'active',?)`)
    .run(guildId, ready.now, ready.now + 3_600_000, ready.now);
  assertBlocked(/期間中の処分/);
  database.prepare('DELETE FROM governance_detentions WHERE case_id=90003').run();

  database.prepare(`INSERT INTO governance_outbox
    (guild_id,action_type,target_id,payload_json,idempotency_key,status,created_at)
    VALUES (?,'sanction_execute','90004','{}','restart-test-execute','pending',?)`)
    .run(guildId, ready.now);
  assertBlocked(/実行待ちの処分/);
  database.prepare('DELETE FROM governance_outbox WHERE idempotency_key=\'restart-test-execute\'').run();

  database.prepare(`INSERT INTO governance_civic_issues
    (id,guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,created_at)
    VALUES (90005,?,'2026-01-01','restart-test','{}','hash','[]','hash',?)`)
    .run(guildId, ready.now);
  database.prepare(`INSERT INTO governance_cases
    (id,guild_id,kind,reporter_id,summary,status,created_at,updated_at,finalized_at)
    VALUES (90006,?,'criminal','reporter','既存の確定事件','final',?,?,?)`)
    .run(guildId, ready.now - 10, ready.now - 10, ready.now - 10);
  database.prepare(`INSERT INTO governance_sanctions
    (id,case_id,guild_id,user_id,type,status,required_approvals,appealable,execution_key,executed_at)
    VALUES (90007,90006,?,'member','warning','executed',0,1,'restart-test-existing-act',?)`)
    .run(guildId, ready.now - 10);
  database.prepare(`INSERT INTO governance_appeals
    (case_id,appellant_id,grounds,status,created_at) VALUES (90006,'member','既存の救済請求','pending',?)`)
    .run(ready.now - 5);

  const result = restartAkagumi(ready);
  assert.ok(result.constitutionId > initial.constitution.id);
  assert.equal(result.endedProposalIds[0], draft.id);
  assert.equal(getCivicRestartAt(guildId), preflight.now);

  const restartedGuild = db.getGovernanceGuild(guildId);
  assert.equal(restartedGuild.active_constitution_id, result.constitutionId);
  assert.equal(restartedGuild.enforcement_mode, 'shadow');
  assert.equal(restartedGuild.status, 'active');
  for (const key of [
    'trusted_role_id', 'appeal_role_id', 'legislature_role_id', 'judiciary_role_id', 'category_id',
    'parliament_forum_id', 'court_forum_id', 'court_chat_channel_id', 'statute_forum_id',
    'records_channel_id', 'procedure_channel_id', 'procedure_message_id', 'operations_thread_id',
  ]) assert.equal(restartedGuild[key], originalGuild[key], `${key} must be retained`);

  assert.equal(db.getConstitution(initial.constitution.id).status, 'superseded');
  assert.ok(oldLawIds.every((id) => db.getLaw(id).status === 'superseded' && db.getLaw(id).ended_at === preflight.now));
  assert.deepEqual(
    db.listLaws(guildId, { activeOnly: true, limit: 10000 }).map((law) => law.id).sort((a, b) => a - b),
    result.lawIds.sort((a, b) => a - b),
  );

  for (const id of result.lawIds) {
    const law=db.getLaw(id), prior=db.getLaw(law.supersedes_law_id);
    assert.equal(prior.code,law.code);
    assert.equal(law.root_law_id,prior.root_law_id ?? prior.id);
    assert.equal(law.version,prior.version+1);
  }
  const ended = db.getProposal(draft.id);
  assert.equal(ended.status, 'rejected');
  assert.equal(ended.workflow_status, 'completed');
  const endingEvent = db.listWorkflowEvents(db.getWorkflowInstance('proposal', draft.id).id).at(-1);
  assert.equal(endingEvent.event_type, 'akagumi.owner_restart.proposal_ended');
  assert.equal(endingEvent.payload.aiReviewOutcome, null);
  assert.equal(endingEvent.payload.publicVoteOutcome, null);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM governance_votes WHERE proposal_id=?').get(draft.id).count, 0);

  const restartRecord = db.listProposals(guildId, { limit: 10000 }).find((proposal) => proposal.source === 'owner_restart');
  assert.equal(restartRecord.status, 'enacted');
  assert.equal(restartRecord.title,'憲法と初期法令の整備');
  assert.match(restartRecord.summary, /採決・AI採択の記録ではない/);
  const founders=result.lawIds.map(id=>db.getProposal(db.getLaw(id).proposal_id));
  assert.equal(new Set(founders.map(p=>p.id)).size,6);
  assert.ok(founders.every(p=>p.kind==='law' && p.source==='founding' && p.constitution_id===result.constitutionId));
  assert.equal(db.listPendingProposals(guildId).length, 0);
  const closedIssue = database.prepare('SELECT conclusion,ended_at FROM governance_civic_issues WHERE id=90005').get();
  assert.equal(closedIssue.conclusion, 'owner_restart');
  assert.equal(closedIssue.ended_at, ready.now);
  assert.equal(database.prepare(`SELECT COUNT(*) AS count FROM governance_civic_decisions
    WHERE issue_id=90005 AND event='closed'`).get().count, 1);
  assert.equal(database.prepare('SELECT status FROM governance_sanctions WHERE id=90007').get().status, 'executed');
  assert.equal(database.prepare('SELECT status FROM governance_appeals WHERE case_id=90006').get().status, 'pending');
  console.log('Akagumi restart checks passed');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
