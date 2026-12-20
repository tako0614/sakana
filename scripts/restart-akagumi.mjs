// One-time, operator-authorized transition. The rehearsal never contacts Discord or the law site.
import 'dotenv/config';
import assert from 'node:assert/strict';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { Client, GatewayIntentBits } from 'discord.js';

const mode = process.argv[2];
const prod = '/root/sakana/data/database.sqlite';
assert.ok(['--rehearse','--apply','--publish','--verify'].includes(mode) && process.argv.length === 3);
const path = realpathSync(process.env.DATABASE_PATH);
if (mode === '--rehearse') {
  assert.equal(basename(path),'rehearsal.sqlite');
  assert.ok(dirname(path).startsWith('/root/sakana/backups/'));
  assert.equal(statSync(path).nlink,1);
  assert.notEqual(statSync(path).ino,statSync(prod).ino);
  process.env.ARCHIVE_DB_PATH = dirname(path)+'/rehearsal-archive.sqlite';
} else assert.equal(path,prod);

const db = await import('../src/governance/db.ts');
const sql = db.governanceDatabase;
const { AKAGUMI_GUILD_ID:G, AKAGUMI_OBSERVER_ROLE_ID:observer, akagumiRestartDocuments } = await import('../src/governance/akagumi-laws.ts');
const { civicCustodyBindings } = await import('../src/governance/civic-role-manifest.ts');
const { restartAkagumi } = await import('../src/governance/akagumi-restart.ts');
const { ruleGuide, syncRuleGuide } = await import('../src/governance/civic-rule-guide.ts');
const { publishFormalLawNotice, publishInstrument } = await import('../src/governance/lawsite.ts');
const { canonicalJson, sha256 } = await import('../src/governance/policy.ts');
const { civicDiscussionContent, civicDiscussionName } = await import('../src/governance/civic-display.ts');
const { getCivicIssue } = await import('../src/governance/civic-store.ts');
const { getCivicRestartAt } = await import('../src/governance/civic-sources.ts');
const actorId = 'operator:akagumi-restart';
const ids = [17,22,23,24,25,26], pending = [102,103,104,105,106,107,108];
const guideChannel = '1255365538130034750', oldThread = '1582041283076165693';
const config = db.getGovernanceGuild(G);
assert.equal(config.status,'active');
assert.equal(config.parliament_forum_id,'1582004637253242991');
assert.equal(config.records_channel_id,'1582004640839376977');
assert.equal(config.court_forum_id,'1582004639170166886');
assert.equal(db.getProposal(102).forum_thread_id,oldThread);
assert.equal(db.getConstitution(4).content_hash,'201e8efc51259ad353b84ae93179567fb792edee1aec9f0c401fa20a931581ef');
const life = civicCustodyBindings(config,observer).find(x=>x.kind==='life');
assert.ok(life);
const documents = akagumiRestartDocuments(life);
const old = ids.map(id=>db.getLaw(id));
for (const law of documents.laws) {
  const prior = old.find(x=>x.code===law.code);
  assert.equal(prior.guild_id,G);
  // The old law's executable scope, defenses and selectable restrictions are a hard boundary.
  assert.equal(sha256(canonicalJson(prior.provisions.offenses ?? [])),
    sha256(canonicalJson(law.provisions.offenses ?? [])),law.code+' offense definitions changed');
}
const others = () => sha256(canonicalJson(['governance_guilds','governance_constitutions','governance_laws',
  'governance_proposals','governance_cases','governance_sanctions','governance_civic_issues']
  .map(name=>sql.prepare('SELECT * FROM '+name+' WHERE guild_id<>? ORDER BY rowid').all(G))));
const current = () => db.listLaws(G,{activeOnly:true,limit:10000});
function inspect() {
  const c=db.getActiveConstitution(G), laws=current();
  assert.equal(c.version,2);
  assert.equal(c.content,documents.constitution);
  assert.ok(!c.rules.recovery && c.rules.parliament.standingReview);
  assert.equal(c.rules.parliament.civic.observerRoleId,observer);
  assert.equal(c.rules.parliament.civic.voteMode,'observer');
  assert.equal(db.getConstitution(4).status,'superseded');
  assert.equal(getCivicRestartAt(G),c.enacted_at);
  assert.equal(laws.length,6);
  const remaining=db.listPendingProposals(G);
  if (mode==='--verify') {
    for (const p of remaining) {
      assert.ok(!pending.includes(p.id) && p.constitution_id===c.id && p.created_at>=c.enacted_at);
      console.log('new-period proposal',p.id,p.status);
    }
  } else assert.equal(remaining.length,0);
  for (const id of pending) {
    const p=db.getProposal(id);
    assert.equal(p.guild_id,G);
    assert.equal(p.workflow_status,'completed');
    assert.equal(db.listWorkflowEvents(db.getWorkflowInstance('proposal',id).id).at(-1).event_type,
      'akagumi.owner_restart.proposal_ended');
  }
  for (const law of laws) {
    const expected=documents.laws.find(x=>x.code===law.code);
    const prior=db.getLaw(law.supersedes_law_id);
    assert.equal(law.constitution_id,c.id);
    assert.ok(ids.includes(prior.id) && prior.code===law.code && prior.status==='superseded');
    assert.equal(prior.ended_at,c.enacted_at);
    assert.equal(prior.root_law_id,law.root_law_id);
    assert.equal(law.version,prior.version+1);
    assert.equal(sha256(expected.text+'\n'+canonicalJson(expected.provisions)),law.content_hash);
    assert.equal(db.civicLawAtTime(G,law.id,c.enacted_at-1),null);
  }
  const guide = ruleGuide(laws,config.parliament_forum_id,config.court_forum_id);
  console.log('constitution',c.id,'effective',new Date(c.enacted_at).toISOString(),'ended',pending.length,
    'mode',db.getGovernanceGuild(G).enforcement_mode);
  for (const law of laws) console.log(law.id,law.code,law.version,law.content_hash);
  for (const label of ['共有と招待','広告','技術交流','OD・薬物乱用','AIへの相談・提案'])
    assert.ok(guide.includes('['+label+']'),label+' guide missing');
  return {c,laws,guide};
}
if (mode==='--rehearse' || mode==='--apply') {
  sql.transaction(()=>{
    const before=others();
    assert.equal(db.getGovernanceGuild(G).enforcement_mode,'live');
    assert.equal(db.getGovernanceGuild(G).active_constitution_id,4);
    for (const id of pending) {
      const p=db.getProposal(id);
      assert.equal(p.guild_id,G);
      assert.equal(p.status,id===102?'adoption':'agenda');
    }
    const result=restartAkagumi({documents,expectedConstitutionId:4,expectedLawIds:ids,expectedPendingIds:pending,
      now:Date.now(),actorId});
    assert.equal(result.constitutionId,inspect().c.id);
    assert.equal(db.getGovernanceGuild(G).enforcement_mode,'shadow');
    assert.equal(others(),before);
    assert.equal(sql.pragma('quick_check',{simple:true}),'ok');
    console.log('other guilds unchanged, integrity ok');
  }).immediate();
} else {
  const {c,laws,guide}=inspect();
  const publish=mode==='--publish';
  assert.equal(config.enforcement_mode,publish?'shadow':'live');
  const client=new Client({intents:[GatewayIntentBits.Guilds]});
  try {
    await new Promise((resolve,reject)=>{
      client.once('clientReady',resolve);
      client.login(process.env.DISCORD_TOKEN).catch(reject);
    });
    const guild=await client.guilds.fetch(G);
    assert.equal(guild.id,G);
    assert.ok(await guild.roles.fetch(observer));
    await guild.members.fetchMe();
    const fetchChannel=id=>guild.channels.fetch(id,{force:true,cache:false});
    const thread=await fetchChannel(oldThread);
    assert.equal(thread.parentId,config.parliament_forum_id);
    assert.equal(thread.ownerId,client.user.id);
    const records=await fetchChannel(config.records_channel_id);
    assert.equal(records.guildId,G);
    const instruments=[['constitution',c],...laws.map(l=>['law',l]),
      ['constitution',db.getConstitution(4)],...old.map(l=>['law',l])];
    if (publish) {
      for (const law of laws) {
        db.recordLawPromulgation(await publishFormalLawNotice(guild,law));
        console.log('notice',law.id);
      }
      for (const [instrumentType,l] of instruments) {
        await publishInstrument(G,{instrumentType,instrumentId:l.id});
        console.log('site',instrumentType,l.id);
      }
    }
    for (const law of laws) {
      assert.ok(db.getStatutePublication(G,'law',law.id));
      const receipt=await publishFormalLawNotice(guild,db.getLaw(law.id));
      assert.equal(db.getStatutePublication(G,'law',law.id).forum_message_id,receipt.forumMessageId);
      assert.ok(db.civicLawAtTime(G,law.id,Date.now()));
      assert.equal(db.civicLawAtTime(G,law.id,receipt.publishedAt-1),null);
    }
    const site='https://sakana.takos.jp';
    for (const history of [false,true]) {
      const res=await fetch(site+'/v1/laws?guild='+G+(history?'&history=1':''),{signal:AbortSignal.timeout(15000)});
      assert.ok(res.ok);
      const list=(await res.json()).instruments;
      if (!history) assert.equal(list.length,7);
      for (const [type,l] of instruments) {
        const row=list.find(r=>r.type===type && r.id===String(l.id));
        if (!history && l.status!=='active') { assert.ok(!row); continue; }
        assert.equal(row?.status,l.status,type+' '+l.id+' status');
        assert.equal(row.contentHash,l.content_hash,type+' '+l.id+' content');
      }
    }
    if (publish) await syncRuleGuide(guild);
    const guideId=sql.prepare('SELECT message_id FROM civic_rule_guide WHERE channel_id=?').get(guideChannel).message_id;
    const guideMessage=await (await fetchChannel(guideChannel)).messages.fetch({message:guideId,force:true,cache:false});
    assert.equal(guideMessage.author.id,client.user.id);
    assert.equal(guideMessage.content,guide);
    const issue=getCivicIssue(102);
    assert.equal(issue.conclusion,'owner_restart');
    assert.equal(issue.guild_id,G);
    assert.equal(issue.thread_id,oldThread);
    const content=civicDiscussionContent(issue,24,issue.opinion_until);
    const name=civicDiscussionName(issue);
    const starter=await thread.fetchStarterMessage({force:true,cache:false});
    assert.equal(starter.author.id,client.user.id);
    const allowedMentions={parse:[]};
    if (publish && (starter.content!==content || thread.name!==name)) {
      if (thread.archived) await thread.setArchived(false);
      if (thread.name!==name) await thread.setName(name);
      if (starter.content!==content) await starter.edit({content,allowedMentions,components:[]});
    }
    if (publish && !thread.locked) await thread.setLocked(true);
    if (publish && !thread.archived) await thread.setArchived(true);
    const saved=await fetchChannel(oldThread);
    assert.ok(saved.archived && saved.locked && saved.name===name);
    assert.equal((await saved.fetchStarterMessage({force:true,cache:false})).content,content);
    const notice=`<#${guideChannel}>　[憲法](<${site}/constitution/${c.id}?guild=${G}>)　[法令集](<${site}/?guild=${G}>)`;
    let announcement=(await records.messages.fetch({limit:100,cache:false})).find(m=>m.author.id===client.user.id && m.content===notice);
    if (!announcement && publish) announcement=await records.send({content:notice,allowedMentions,nonce:'akagumi-law-links',enforceNonce:true});
    assert.ok(announcement);
    assert.equal((await records.messages.fetch({message:announcement.id,force:true,cache:false})).content,notice);
    console.log('Discord readback',guideId,announcement.id,'historical thread closed',oldThread);
    if (publish) sql.transaction(()=>{
      inspect();
      assert.equal(db.getGovernanceGuild(G).enforcement_mode,'shadow');
      for (const law of laws) assert.ok(db.civicLawAtTime(G,law.id,Date.now()));
      db.updateGovernanceGuild(G,{enforcement_mode:'live'});
      db.writeAudit({guildId:G,actorType:'operator',actorId,action:'governance.restart_verified',
        targetType:'constitution',targetId:c.id,detail:{lawIds:laws.map(l=>l.id),announcementId:announcement.id,guideId}});
    }).immediate();
    assert.equal(db.getGovernanceGuild(G).enforcement_mode,'live');
    console.log('verified live');
  } finally { client.destroy(); }
}
