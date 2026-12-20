import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const scratch = mkdtempSync(join(tmpdir(), 'studio-check-'));
process.env.DATABASE_PATH = join(scratch, 'db.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';
try {
  const db = await import('../src/governance/db.ts');
  const { akagumiDocuments, AKAGUMI_GUILD_ID:guildId } = await import('../src/governance/akagumi-laws.ts');
  const { enforceCivicCleanup, cleanupReview } = await import('../src/governance/civic-cleanup.ts');
  const { CLEANUP_CODE:code, CLEANUP_TEXT:text } = await import('../src/governance/civic-cleanup-law.ts');
  const { assertCivicPenaltyCompatibility } = await import('../src/governance/civic-penalties.ts');
  db.bootstrapGovernanceGuild({guildId,enactedBy:'test',enforcementMode:'shadow',trustedRoleId:'',appealRoleId:'',
    parliamentForumId:'forum',courtForumId:'court',courtChatChannelId:'2',...akagumiDocuments()});
  const proposal = {guildId,proposalId:99,constitutionId:db.getActiveConstitution(guildId).id,
    code:'L99',title:'重複投稿整理法',summary:'会話を妨げる同文連投の整理',text,
    provisions:{articles:[{code,text}],offenses:[],sanctionDefinitions:[],governance:[]}};
  assert.throws(()=>assertCivicPenaltyCompatibility(proposal,null,{guildId:'other'}));
  assert.throws(()=>db.enactLaw({...proposal,text:text+'追加'}));
  assert.throws(()=>db.enactLaw({...proposal,provisions:{...proposal.provisions,articles:[{code,text:'変更'}]}}));
  const law=db.enactLaw(proposal);
  const now=Date.now();
  let clock=now;
  const originalNow=Date.now;
  Date.now=()=>clock;
  const posts=new Map(),deleted=[],notices=[];
  let visible=true,fail=false;
  const channel={id:'chat',type:0,guild:{id:guildId,members:{me:{}},roles:{everyone:{}}},
    permissionsFor:()=>({has:()=>visible}),messages:{fetch:async opts=>opts.message?posts.get(opts.message):posts}};
  function post(n,time=clock) {
    const id=String(n),content='同じ文章を繰り返します',author={id:'author',send:async x=>notices.push(x)};
    const m={guildId,channel,channelId:channel.id,id,content,type:0,author,createdTimestamp:time,editedTimestamp:null,
      attachments:new Map(),stickers:new Map(),reference:null,pinned:false,mentions:{users:new Map(),roles:new Map(),channels:new Map()},
      delete:async()=>{if(fail)throw Error('Discord failed');deleted.push(id);}};
    posts.set(id,m);return m;
  }
  function index(m) {
    db.recordActivity({messageId:m.id,guildId,channelId:channel.id,parentId:null,userId:m.author.id,
      activityDate:'2026-12-14',contentHash:'fixture',content:m.content,createdAt:m.createdTimestamp});
  }
  for(let n=1;n<=5;n++)index(post(n));
  const {observePublicBurst,patrolSignals,repeatedPublicSignal} = await import('../src/governance/civic-patrol.ts');
  assert.equal(repeatedPublicSignal(Array(4).fill('a long message')),null);
  assert.equal(repeatedPublicSignal(Array.from({length:5},(_,i)=>i+' https://example.org/a')),'link');
  const fifth = {...posts.get('5'),guild:channel.guild};
  visible=false;
  await observePublicBurst(fifth);
  assert.equal(patrolSignals(guildId,0,clock).length,0);
  visible=true;
  posts.get('3').editedTimestamp=clock;
  await observePublicBurst(fifth);
  assert.equal(patrolSignals(guildId,0,clock).length,0);
  posts.get('3').editedTimestamp=null;
  await observePublicBurst(fifth);
  await observePublicBurst(fifth);
  const signals=patrolSignals(guildId,0,clock);
  assert.equal(signals.length,1);
  assert.deepEqual(Object.keys(signals[0]).sort(),['day','kind','last_seen']);
  assert.equal(signals[0].kind,'duplicate');
  assert.deepEqual(deleted,[]);
  assert.deepEqual(notices,[]);
  const sixth=post(6);
  db.updateGovernanceGuild(guildId,{enforcement_mode:'live'});
  assert.equal(await enforceCivicCleanup(sixth),false);
  clock+=1;
  db.recordLawPromulgation({guildId,lawId:law.id,contentHash:law.content_hash,forumThreadId:'3',forumMessageId:'4',publishedAt:clock});
  assert.equal(await enforceCivicCleanup(post(7)),false);
  clock+=16000;
  for(let n=8;n<=12;n++){const m=post(n); assert.equal(await enforceCivicCleanup(m),false);index(m);}
  const target=post(13);
  db.updateGovernanceGuild(guildId,{enforcement_mode:'shadow'});
  assert.equal(await enforceCivicCleanup(target),false);
  db.updateGovernanceGuild(guildId,{enforcement_mode:'live'});
  visible=false;assert.equal(await enforceCivicCleanup(target),false);visible=true;
  for(const patch of [{pinned:true},{author:{bot:true}},{reference:{}},{editedTimestamp:clock},{content:'通報を含む八文字以上の投稿'}])
    assert.equal(await enforceCivicCleanup({...target,...patch}),false);
  posts.get('9').editedTimestamp=clock;
  assert.equal(await enforceCivicCleanup(target),false);
  posts.get('9').editedTimestamp=null;
  assert.equal(deleted.length,0);
  assert.equal(await enforceCivicCleanup(target),true);
  assert.equal(await enforceCivicCleanup(target),false);
  assert.deepEqual(deleted,['13']);
  const act=db.listAdministrativeActs(guildId)[0];
  assert.equal(cleanupReview(act).untrustedOriginalPost,target.content);
  assert.equal(act.detail.prior.length,5);
  assert.ok(notices[0].content.includes('行政行為 '+act.id));
  fail=true;
  assert.equal(await enforceCivicCleanup(post(14)),false);
  assert.equal(db.listAdministrativeActs(guildId)[0].status,'reversed');
  fail=false;
  db.updateLaw(law.id,{status:'repealed',ended_at:clock});
  assert.equal(await enforceCivicCleanup(post(15)),false);
  assert.deepEqual(deleted,['13']);
  assert.equal(notices.length,1);
  Date.now=originalNow;
  console.log('Civic cleanup passed: scope, publication, evidence, appeal, replay, failure and repeal.');
} finally {rmSync(scratch,{recursive:true,force:true});}
