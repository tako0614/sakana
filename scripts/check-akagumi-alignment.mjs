import assert from 'node:assert/strict';
process.env.DATABASE_PATH = ':memory:';
process.env.GOVERNANCE_LAW_SITE_URL = 'https://sakana.takos.jp';
process.env.OPENROUTER_API_KEY = 'check';
const db = await import('../src/governance/db.ts');
const {akagumiDocuments,AKAGUMI_GUILD_ID:g} = await import('../src/governance/akagumi-laws.ts');
const {alignmentRequests,submitAlignmentRequest:submit} = await import('../src/governance/akagumi-alignment.ts');
db.bootstrapGovernanceGuild({guildId:g,enactedBy:'test',enforcementMode:'shadow',trustedRoleId:'',appealRoleId:'',
  parliamentForumId:'1',courtForumId:'2',courtChatChannelId:'2',...akagumiDocuments()});
assert.throws(()=>submit(g,'test',alignmentRequests[0]),/未公示/);
for(const l of db.listLaws(g)) db.recordLawPromulgation({guildId:g,lawId:l.id,contentHash:l.content_hash,
  forumThreadId:'thread'+l.id,forumMessageId:'message'+l.id,publishedAt:Date.now()});
assert.match(alignmentRequests[0].summary,/三審.*恩赦/);
assert.match(alignmentRequests[0].summary,/BANを用いず/);
const before=db.listLaws(g).map(x=>x.content_hash);
assert.throws(()=>submit('wrong','test',alignmentRequests[0]));
for(const r of alignmentRequests){
  const id=submit(g,'test',r);
  assert.equal(submit(g,'test',r),id);
  const p=db.getProposal(id);
  assert.equal(p.workflow_handler,'parliament_agenda');
  assert.equal(db.civicProposalPolicy(p).voteMode,'observer');
  assert.equal(db.getLaw(p.target_id).code,r.code);
}
assert.deepEqual(db.listLaws(g).map(x=>x.content_hash),before);
assert.equal(db.listPendingProposals(g).length,alignmentRequests.length);
console.log('Akagumi requests remain pending and original laws unchanged');

const { renderGovernanceProcedureHub } = await import('../src/governance/ux.ts');
const panel = await renderGovernanceProcedureHub({id:g}, {...db.getGovernanceGuild(g),records_channel_id:'3'});
assert.match(panel.content,/### 現行法/);
assert.match(panel.content,/薬物乱用防止法/);
assert.match(panel.content,/上訴・違憲審査　<#2>/);
assert.doesNotMatch(panel.content,/<@&>/);
assert.equal((panel.content.match(/discord.com\/channels/g) ?? []).length,6);
assert.ok(panel.content.length < 850);
assert.doesNotMatch(panel.content,/第[0-9]+期|再設立|制度の切り替え|第[0-9]+号/);
assert.equal(panel.content.split('\n').filter(line=>line.startsWith('・[')).length, 6);
assert.deepEqual(panel.allowedMentions,{parse:[]});

const recordsPanel = () => renderGovernanceProcedureHub({id:g}, {...db.getGovernanceGuild(g),records_channel_id:'3'});
const [firstLaw] = db.listLaws(g);
const publish = (law, hash = law.content_hash, status = '現行法') =>
  db.upsertLawPublication({guildId:g,instrumentType:'law',instrumentId:law.id,contentHash:hash,publicationStatus:status});
for (const law of db.listLaws(g)) publish(law);
const fresh = await recordsPanel();
assert.doesNotMatch(fresh.content, /discord\.com\/channels/);
for (const law of db.listLaws(g)) assert.ok(fresh.content.includes('https://sakana.takos.jp/law/'+law.id+'?guild='+g));
assert.ok(!JSON.stringify(fresh.components).match(/国会記録|執行記録|運営変更/));
for (const [hash, status] of [['old','現行法'],[firstLaw.content_hash,'旧法']]) {
  publish(firstLaw, hash, status);
  const stale = await recordsPanel();
  assert.ok(stale.content.includes(firstLaw.title));
  assert.ok(!stale.content.includes('/law/'+firstLaw.id+'?') && !stale.content.includes('discord.com/channels'));
}
publish(firstLaw);

const {recordCivicForumThread} = await import('../src/governance/civic-sources.ts');
const now = Date.now();
const input = {guildId:g,threadId:'after-alignment',authorId:'test',createdAt:now,now,limit:3};
assert.equal(recordCivicForumThread(input).accepted,false);
assert.equal(recordCivicForumThread({...input,threadId:'another',authorId:'other'}).accepted,true);
assert.equal(recordCivicForumThread({...input,threadId:'next-day',createdAt:now+86400000,now:now+86400000}).accepted,true);

const {handleGovernanceComponent,parseCourtTarget}=await import('../src/governance/commands.ts');
assert.deepEqual(parseCourtTarget('法律 第２６号'),{targetType:'law',targetId:26});
assert.deepEqual(parseCourtTarget('行政行為 #3'),{targetType:'administrative_act',targetId:3});
for(const invalid of ['法律 0','法律 2 事件 4','誰か 5','法律を廃止して','法律 999999999999999999999']) assert.equal(parseCourtTarget(invalid),null);
db.governanceDatabase.prepare('INSERT INTO civic_court_desks VALUES(?,?,?)').run(g,'2','court-desk');
let modal;
const button={guildId:g,guild:{id:g},channelId:'court-desk',message:{id:'court-desk',author:{id:'bot'}},
  client:{user:{id:'bot'}},user:{id:'member',bot:false},customId:'gov:challenge',isButton:()=>true,
  showModal:async value=>{modal=value.toJSON()}};
assert.equal(await handleGovernanceComponent(button),true);
assert.equal(modal.custom_id,'gov:challenge-submit');
assert.equal(modal.components.length,2);
assert.match(modal.components[1].components[0].label,/公開/);
assert.equal(db.governanceDatabase.prepare('select count(*) n from governance_cases').get().n,0);
