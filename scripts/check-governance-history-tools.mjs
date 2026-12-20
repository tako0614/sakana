// Exercise both tool entry points against isolated records without Discord, AI or production DBs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChannelType, PermissionFlagsBits } from 'discord.js';

const root = mkdtempSync(join(tmpdir(), 'sakana-history-tools-'));
Object.assign(process.env, {
  DATABASE_PATH: join(root, 'main.sqlite'), ARCHIVE_DB_PATH: join(root, 'archive.sqlite'),
  MEMORY_DB_PATH: join(root, 'memory.sqlite'), MEMORY_ARTICLE_TREE_DB_PATH: join(root, 'articles.sqlite'),
  AGENT_RUNTIME_PATH: join(root, 'runtime.sqlite'), AGENT_RAG_ENABLED: '0', AGENT_BROWSER: '0',
  SEMANTIC_SEARCH: '0', MEMORY_EMBEDDINGS: '0', GOVERNANCE_LAW_SITE_URL: 'https://laws.invalid'
});
globalThis.fetch = async () => assert.fail('history lookup attempted network access');
try {
  const gov = await import('../src/governance/db.js');
  const { db: archive } = await import('../src/archive/db.js');
  const { setVisibilityClient } = await import('../src/archive/visibility.js');
  const { loadBootstrapDocuments } = await import('./fixtures/legacy-governance.js');
  const { buildToolset: seatTools, IMPLEMENTED_TOOLS } = await import('../src/governance/tools.js');
  const { buildToolset: chatTools } = await import('../src/agent/tools.js');
  const { runGovernanceInfo } = await import('../src/agent/governance.js');
  const { RefTable } = await import('../src/agent/format.js');
  const { isGovernanceAgentTopic } = await import('../src/agent/index.js');
  const name = 'read_governance_history';
  const { loadBootstrapDocuments: currentDocuments } = await import('../src/governance/config.js');
  const { compileConstitution } = await import('../src/governance/rules.js');
  const founding = currentDocuments({ serverName: 'history fixture' });
  assert.equal(Object.values(founding.policy.investigation.tools).some(t => t.includes(name)), false);
  const authorized = structuredClone(founding.laws);
  authorized[0].provisions.governance.find(entry => entry.key === 'parliamentInstitution').value.tools.push(name);
  const projected = compileConstitution({ content: founding.constitution, laws: authorized }).policy;
  assert.deepEqual(Object.entries(projected.investigation.tools).filter(([, t]) => t.includes(name))
    .map(([seat]) => seat), ['parliament']);
  for (const request of ['過去の法審議', '判例を調べて', '旧法の変遷', '控訴はどうなった？']) {
    assert.equal(isGovernanceAgentTopic(request), true);
  }
  const guildId = '100000000000000001';
  const member = { id: 'member' };
  const guild = { id: guildId, roles: { everyone: { id: 'everyone' } },
    members: { me: { id: 'bot' }, cache: new Map([[member.id, member]]) }, channels: { cache: new Map() } };
  const denied = new Set();
  function channel(id, type, parentId = null) {
    const c = { id, type, parentId, nsfw: false, isTextBased: () => type !== ChannelType.GuildForum,
      permissionsFor: principal => ({ has: flag => flag !== PermissionFlagsBits.ReadMessageHistory
        || !denied.has(id + '-' + principal.id) }) };
    guild.channels.cache.set(id, c);
    return c;
  }
  const floor = channel('floor', ChannelType.GuildText);
  const parliament = channel('parliament', ChannelType.GuildForum);
  const court = channel('court', ChannelType.GuildForum);
  const statutes = channel('statutes', ChannelType.GuildForum);
  const debate = channel('100000000000000002', ChannelType.PublicThread, parliament.id);
  const trial = channel('100000000000000003', ChannelType.PublicThread, court.id);
  const statute = channel('100000000000000004', ChannelType.PublicThread, statutes.id);
  const ctx = { guild, member, channel: floor, viewer: member, me: guild.members.me, refs: new RefTable(),
    channelScope: { mode: 'all', ids: [] }, browserFull: false, canAttach: false };
  const { constitution, policy } = loadBootstrapDocuments({ serverName: 'history fixture' });
  gov.bootstrapGovernanceGuild({ guildId, enactedBy: 'owner', trustedRoleId: 'trusted', appealRoleId: 'appeal',
    parliamentForumId: parliament.id, courtForumId: court.id, courtChatChannelId: 'court-chat',
    statuteForumId: statutes.id, enforcementMode: 'shadow', constitution, policy });
  const constitutionId = gov.getActiveConstitution(guildId).id;
  const proposal = gov.createProposal({ guildId, constitutionId, kind: 'law', source: 'fixture',
    title: '告知の方法', summary: '改正日を表示する', status: 'agenda' });
  gov.updateProposal(proposal.id, { forum_thread_id: debate.id });
  const workflow = gov.getWorkflowInstance('proposal', proposal.id);
  const event = gov.governanceDatabase.prepare(`INSERT INTO governance_workflow_events
    (workflow_instance_id, event_type, actor_type, actor_id, to_state, payload_json, created_at)
    VALUES (?, ?, 'ai', 'HIDDEN_ACTOR', 'draft', '{"other":"HIDDEN_PAYLOAD"}', 50)`);
  for (const type of ['legal.adopted', 'legal.operation_started', 'legal.drafted', 'legal.revision', 'legal.approved',
    'legal.constitutional', 'legal.enacted']) event.run(workflow.id, type);
  gov.recordProposalDeliberation({ proposalId: proposal.id, revision: 1, outcome: 'review',
    discussion: ['HIDDEN_CHAT'], decision: { reasoning: 'HIDDEN_AI' } });
  const vote = { announced: true, closed: true, summary: { yes: 3, no: 1, abstain: 2, members: ['HIDDEN_VOTER'] },
    result: { passed: true, vetoed: false }, veto: { members: ['HIDDEN_OBSERVER'] } };
  gov.recordProposalDeliberation({ proposalId: proposal.id, revision: 2, outcome: 'legislate',
    decision: { publicVote: vote } });
  const text = '施行日の案内📅'.repeat(1500) + '末尾の例外';
  const law = gov.enactLaw({ guildId, proposalId: proposal.id, constitutionId, code: 'NOTICE-1', title: '告知法',
    text, provisions: { articles: [{ heading: '変更日', text: '施行日を付ける' }],
      offenses: [], sanctionDefinitions: [] }, effectiveAt: 100 });
  gov.upsertStatutePublication({ guildId, instrumentType: 'law', instrumentId: law.id, forumThreadId: statute.id,
    forumMessageId: 'message', publicationStatus: '現行法', contentHash: law.content_hash });
  const courtCase = gov.createCase({ guildId, reporterId: 'HIDDEN_REPORTER', accusedId: 'HIDDEN_ACCUSED',
    lawId: law.id, offenseCode: 'O1', summary: 'HIDDEN_SUMMARY', constitutionId, allegedAt: 150 });
  gov.governanceDatabase.prepare(`UPDATE governance_cases SET public_thread_id=?, private_thread_id='HIDDEN_PRIVATE',
    status='final', finalized_at=200, verdict_json='{"verdict":"responsible","phase":"trial","reason":"HIDDEN_REASON"}' WHERE id=?`)
    .run(trial.id, courtCase.id);
  const caseWorkflow = gov.getWorkflowInstance('case', courtCase.id);
  const recordStage = gov.governanceDatabase.prepare(`INSERT INTO governance_workflow_events
    (workflow_instance_id, event_type, actor_type, actor_id, from_state, to_state, payload_json, created_at)
    VALUES (?, 'case.state_changed', 'ai', 'HIDDEN_ACTOR', ?, ?, '{"s":"HIDDEN_PAYLOAD"}', 100)`);
  for (const [from, to] of [['filing', 'defense'], ['defense', 'defense'], ['defense', 'HIDDEN_INTERNAL'],
    ['deliberation', 'appeal_window'], ['appeal_window', 'appeal'], ['appeal', 'final']]) {
    recordStage.run(caseWorkflow.id, from, to);
  }
  const info = (args, context = ctx) => JSON.parse(runGovernanceInfo(context, { action: 'history', ...args }));
  const debates = { kind: 'deliberations', query: '告知' };
  const cases = { kind: 'precedents', lawId: law.id };
  const laws = { kind: 'laws', id: law.id };
  const first = info(debates).items[0];
  assert.equal(first.source, `https://discord.com/channels/${guildId}/${debate.id}`);
  assert.equal(first.enactedLawId, law.id);
  const detail = info({ kind: 'deliberations', id: first.id }).items[0];
  assert.deepEqual(detail.timeline.map(item => item.event), ['created', 'legal.adopted', 'legal.drafted', 'legal.revision',
    'legal.approved', 'legal.constitutional', 'legal.enacted']);
  assert.doesNotMatch(JSON.stringify(detail), /HIDDEN/);
  assert.equal(first.deliberations[0].outcome, 'review');
  assert.equal(first.deliberations[1].vote, undefined);
  assert.equal(detail.deliberations[0].vote, null);
  assert.deepEqual(detail.deliberations[1].vote, { yes: 3, no: 1, abstain: 2, passed: true, vetoed: false });
  assert.equal(info(cases).items[0].outcome, 'responsible');
  const caseHistory = info({ kind: 'precedents', id: courtCase.id }).items[0];
  assert.deepEqual(caseHistory.timeline.map(e => e.state).slice(-4), ['defense', 'appeal_window', 'appeal', 'final']);
  assert.doesNotMatch(JSON.stringify(caseHistory), /HIDDEN/);
  assert.doesNotMatch(JSON.stringify([first, info(cases)]), /HIDDEN/);
  for (const channelScope of [{ mode: 'none', ids: [] }, { mode: 'include', ids: [] },
    { mode: 'exclude', ids: [debate.id] }, { mode: 'include', ids: [trial.id] }]) {
    assert.deepEqual(info(debates, { ...ctx, channelScope }).items, []);
  }
  assert.equal(info(debates, { ...ctx, channelScope: { mode: 'include', ids: [debate.id] } }).items.length, 1);
  assert.deepEqual(info(debates, { ...ctx, member: undefined, viewer: undefined }).items, []);
  assert.deepEqual(info(debates, { ...ctx, viewer: { id: 'gone' } }).items, []);
  for (const id of ['everyone', 'bot', 'member']) {
    for (const source of [debate.id, parliament.id]) {
      denied.add(source + '-' + id);
      assert.deepEqual(info(debates).items, []);
      denied.clear();
    }
  }
  for (const type of [ChannelType.GuildText, ChannelType.PrivateThread]) {
    debate.type = type;
    assert.deepEqual(info(debates).items, []);
  }
  debate.type = ChannelType.PublicThread;
  debate.parentId = court.id;
  assert.deepEqual(info(debates).items, []);
  debate.parentId = parliament.id;
  parliament.nsfw = true;
  assert.deepEqual(info(debates).items, []);
  parliament.nsfw = false;
  const archiveThread = archive.prepare('INSERT INTO channels (channel_id,guild_id,parent_id,is_thread,is_private) VALUES (?,?,?,1,0)');
  archiveThread.run(debate.id, guildId, parliament.id);
  guild.channels.cache.delete(debate.id);
  assert.equal(info(debates).items.length, 1, 'archived public forum thread');
  denied.add('parliament-member');
  assert.deepEqual(info(debates).items, []);
  denied.clear();
  guild.channels.cache.set(debate.id, debate);
  debate.type = ChannelType.PrivateThread;
  assert.deepEqual(info(debates).items, [], 'current private thread wins over cached archive record');
  debate.type = ChannelType.PublicThread;

  // Long statutes remain complete in both interfaces.
  let json = '', offset = 0;
  do {
    const { page } = info({ ...laws, includeProvisions: true, offset });
    assert.equal(offset, page.offset);
    json += page.content;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(JSON.parse(json).items[0].text, text);
  assert.equal(JSON.parse(json).items[0].provisions.articles[0].text, '施行日を付ける');
  assert.throws(() => info({ ...laws, offset: -1 }), /offset/);
  assert.throws(() => info({ ...cases, at: 3 }), /at/);
  assert.ok(IMPLEMENTED_TOOLS.includes(name));
  const existing = seatTools({ guildId, allowed: policy.investigation.tools.parliament });
  assert(!existing.definitions.some(d => d.function.name === name), 'no implicit new grant');
  assert.match((await existing.run(name, debates)).error, /not permitted/);
  const seat = (options = {}) => seatTools({ guildId, allowed: [name], maximumOutputBytes: 128 * 1024, ...options });
  assert.deepEqual((await seat().run(name, debates)).items, [], 'no Discord visibility client');
  setVisibilityClient({ guilds: { cache: new Map([[guildId, guild]]) } });
  const parliamentSeat = seatTools({ guildId, allowed: projected.investigation.tools.parliament });
  assert.equal((await parliamentSeat.run(name, debates)).items[0].id, proposal.id);
  const system = seat();
  assert.equal(system.readOnly, true);
  assert.match((await system.run(name, { kind: 'unknown' })).error, /kind/);
  assert.equal((await system.run(name, debates)).items[0].id, proposal.id);
  assert.equal((await system.run(name, cases)).items[0].lawVersion, 1);
  assert.equal(system.retrieved.size, 0, 'historical records cannot become evidence of a new message');
  assert.deepEqual((await seat({ caseId: courtCase.id }).run(name, cases)).items, []);
  const checkpoint = structuredClone(system.checkpoint());
  seat().restore(checkpoint);
  for (const history of [undefined, [], checkpoint.history.slice(1),
    [{ ...checkpoint.history[0], hash: 'bad' }]]) {
    assert.throws(() => seat().restore({ ...checkpoint, history }), { code: 'AGENT_CONTEXT_INVALIDATED' });
  }
  const legacy = existing.checkpoint();
  delete legacy.history;
  existing.restore(legacy);
  assert.throws(() => existing.restore(checkpoint), { code: 'AGENT_CONTEXT_INVALIDATED' });
  const reader = seat();
  json = ''; offset = 0;
  do {
    const { page } = await reader.run(name, { ...laws, includeProvisions: true, offset });
    assert.equal(offset, page.offset);
    json += page.content;
    offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(JSON.parse(json).items[0].text, text);
  assert.equal(JSON.parse(json).items[0].provisions.articles[0].text, '施行日を付ける');
  assert.equal(reader.retrieved.size, 0);
  seat().restore(reader.checkpoint());
  gov.upsertLawPublication({ guildId, instrumentType: 'law', instrumentId: law.id, contentHash: law.content_hash,
    publicationStatus: '現行法' });
  denied.add('statutes-member');
  assert.equal(info({ kind: 'laws', lawId: law.id }).items[0].source, `https://laws.invalid/law/${law.id}?guild=${guildId}`);
  denied.clear();
  const chat = await chatTools(ctx);
  const definition = chat.definitions.find(d => d.function.name === 'governance');
  assert(definition.function.parameters.properties.action.enum.includes('history'));
  assert.equal(JSON.parse(await chat.call('governance', { action: 'history', ...cases })).items[0].outcome, 'responsible');
  const saved = structuredClone(chat.checkpoint());
  (await chatTools(ctx)).restore(saved);
  for (const governanceHistory of [undefined, null, [{ ...saved.governanceHistory[0], hash: 'bad' }]]) {
    const resumed = await chatTools(ctx);
    assert.throws(() => resumed.restore({ ...saved, governanceHistory }), { code: 'AGENT_CONTEXT_INVALIDATED' });
  }
  denied.add('court-everyone');
  assert.throws(() => system.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });
  assert.throws(() => chat.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });
  const afterAcl = await chatTools(ctx);
  assert.throws(() => afterAcl.restore(saved), { code: 'AGENT_CONTEXT_INVALIDATED' });
  assert.throws(() => seat().restore(checkpoint), { code: 'AGENT_CONTEXT_INVALIDATED' });
  denied.clear();
  gov.governanceDatabase.prepare("UPDATE governance_cases SET status='overturned' WHERE id=?").run(courtCase.id);
  assert.throws(() => system.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });
  assert.throws(() => chat.assertCurrent(), { code: 'AGENT_CONTEXT_INVALIDATED' });
  assert.equal(info(cases).items[0].outcome, 'overturned');
  const procedure = channel('procedure',ChannelType.GuildText);
  gov.updateGovernanceGuild(guildId,{procedure_channel_id:procedure.id});
  const db=gov.governanceDatabase;
  db.prepare(`INSERT INTO governance_civic_issues(guild_id,day,issue_key,issue_json,issue_hash,sources_json,evidence_hash,proposal_id,legal_hash,created_at,opened_at,opinion_until,review_until,thread_id)
    VALUES(?,'2026-12-10','history','{}','hash','[]','hash',?,'legal',25,30,40,50,?)`).run(guildId,proposal.id,debate.id);
  const ballotId=Number(db.prepare(`INSERT INTO governance_civic_ballots(guild_id,proposal_id,target_hash,legal_hash,policy_json,status,channel_id,opened_at,deadline,result,result_notice_at)
    VALUES(?,?,'target','legal','{"voteMode":"observer"}','closed',?,30,40,'approved',70)`).run(guildId,proposal.id,procedure.id).lastInsertRowid);
  db.prepare(`INSERT INTO governance_civic_events(ballot_id,event,detail,created_at)
    VALUES(?, 'closed', ?, 60), (?, 'result.published', 'result-message', 70)`)
    .run(ballotId,JSON.stringify({yes:3,no:1,abstain:0,electorate:4,result:'approved'}),ballotId);
  const tally = context=>info(debates,context).items[0].civicDeliberation.ballot;
  assert.equal(tally(ctx).yes,3);
  assert(!tally({...ctx,channelScope:{mode:'include',ids:[debate.id]}}));
  for(const principal of ['everyone','bot','member']){
    denied.add('procedure-'+principal);
    assert(!tally(ctx),'procedure tally hidden for '+principal);
    denied.clear();
  }
  const fresh=seat();
  assert.equal((await fresh.run(name,debates)).items[0].civicDeliberation.ballot.yes,3);
  denied.add('procedure-everyone');
  assert.throws(()=>fresh.assertCurrent(),{code:'AGENT_CONTEXT_INVALIDATED'});
  denied.clear();
  setVisibilityClient(null);
  archive.close();
  gov.governanceDatabase.close();
  console.log('governance history tools: public ACL, archived sources, scoped grants, paging and stale results passed');
} finally {
  rmSync(root, { recursive: true, force: true });
}
