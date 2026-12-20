import assert from 'node:assert/strict';
Object.assign(process.env, { DATABASE_PATH:':memory:', ARCHIVE_DB_PATH:':memory:', MEMORY_DB_PATH:':memory:',
  AGENT_RUNTIME_PATH:':memory:', MEMORY_EMBEDDINGS:'0', OPENROUTER_API_KEY:'fixture', GOVERNANCE_MAX_CONCURRENT:'3' });
const db = await import('../src/governance/db.js');
const { loadBootstrapDocuments } = await import('../src/governance/config.js');
const { screenJudicialMention } = await import('../src/governance/llm.js');
const guildId='concurrency';
db.bootstrapGovernanceGuild({guildId,enactedBy:'fixture',trustedRoleId:'trusted',appealRoleId:'appeal',
  parliamentForumId:'parliament', courtForumId:'court',courtChatChannelId:'court',enforcementMode:'shadow',
  ...loadBootstrapDocuments({serverName:'Concurrency'})});
const constitution=db.getActiveConstitution(guildId);
const screen=messageId=>screenJudicialMention({guildId,constitution,request:{messageId},
  activeLaws:db.listLaws(guildId),recentCases:[],panel:{seats:3,required:{decision:2}}});
let current=0,peak=0;
globalThis.fetch=async url=>{
  if (url.endsWith('/endpoints')) return Response.json({data:{endpoints:[{pricing:{prompt:'0.000001',completion:'0.000001'}}]}});
  peak=Math.max(peak,++current);
  await new Promise(resolve=>setTimeout(resolve,15));
  current--;
  return Response.json({choices:[{message:{content:JSON.stringify({candidates:[],decline:{kind:'no_rule'}})},finish_reason:'stop'}]});
};
const results=await Promise.all([screen('first'),screen('second')]);
const counts=results.map(r=>r.outputs.length);
console.log('screening results',counts,'peak requests',peak);
assert.deepEqual(counts,[3,3]);
assert.ok(peak>0 && peak<=3);
assert.ok(results.every(r=>!r.failedSeats && !r.candidates.length));
const { CallSlots, GovernanceBusy } = await import('../src/governance/call-slots.ts');
const slots=new CallSlots(1,30);
await slots.acquire();
await assert.rejects(slots.acquire(),GovernanceBusy);
slots.release();
await slots.acquire();
const order=[];
const jobs=[1,2,3,4].map(async n=>{await slots.acquire();order.push(n);slots.release();});
await assert.rejects(slots.acquire(),GovernanceBusy);
slots.release();
await Promise.all(jobs);
assert.deepEqual(order,[1,2,3,4]);
console.log('FIFO, timeout, overload and capacity recovery passed');

// Police can close a case before any court thread is created, including on retry.
const {updateRetriedMentionInvestigationMessage}=await import('../src/governance/intake.js');
const record=db.createCase({guildId,reporterId:'reporter',accusedId:'person',constitutionId:constitution.id,
  status:'police_review',summary:'test',procedureVersion:2});
const report=db.createMentionInvestigation({guildId,branch:'judiciary',requesterId:'reporter',channelId:'chat',
  sourceMessageId:'report',requestText:'test'});
db.updateMentionInvestigation(report.id,{status:'accepted',result_type:'case',result_id:String(record.id),
  response_message_id:'progress',result:{caseIds:[record.id]}});
const edits=[];
const response={channel:{isThread:()=>true},edit:async payload=>edits.push(payload.content)};
const guild={id:guildId,channels:{fetch:async()=>({isTextBased:()=>true,messages:{fetch:async()=>response}})}};
assert.equal(await updateRetriedMentionInvestigationMessage(guild,'case',record),false);
db.updateCase(record.id,{status:'acquitted',finalized_at:Date.now(),verdict:{phase:'police',verdict:'not_responsible'}});
assert.equal(await updateRetriedMentionInvestigationMessage(guild,'case',record),true);
assert.equal(db.getMentionInvestigation(report.id).outcome,'not_referred');
assert.equal(await updateRetriedMentionInvestigationMessage(guild,'case',record),false);
assert.equal(edits.length,1);
assert.match(edits[0],/処分はありません/);
console.log('Police non-referral closes a pending report exactly once without a court thread');

const {reportCaseResult}=await import('../src/governance/intake.js');
const closed=db.getCase(record.id);
const open={...record,id:record.id+1,status:'defense',public_thread_id:'hearing'};
assert.equal(reportCaseResult(guildId,[closed]).outcome,'not_referred');
assert.equal(reportCaseResult(guildId,[closed,record]).outcome,'accepted_pending');
assert.equal(reportCaseResult(guildId,[open,closed]).outcome,'filed');
assert.match(reportCaseResult(guildId,[open,closed]).text,/hearing/);
assert.throws(()=>reportCaseResult('another',[open]));
// The target need not meet the voting-activity minimum length. Each seat still has to read it.
const anchor={messageId:'target',authorId:'actor',channelId:'chat',content:'短い',authorIsBot:false,
  occurredAt:Date.now()-3000,conversation:null};
for (const n of [-1,1]) db.recordActivity({guildId,messageId:'context'+n,channelId:'chat',userId:'other',
  content:'引用の説明'+n,contentHash:'hash',parentId:null,activityDate:'2026-12-14',createdAt:anchor.occurredAt+n});
const investigate=messageId=>screenJudicialMention({guildId,anchor,constitution,request:{messageId,repliedTo:{
  messageId:anchor.messageId,channelId:anchor.channelId,authorId:anchor.authorId}},activeLaws:db.listLaws(guildId),
  recentCases:[],panel:{seats:3,required:{decision:2},tools:['read_context','read_law','read_precedent']},
  investigation:constitution.policy.investigation});
await assert.rejects(investigate('unread'),/審査席が不足/);
let observations=0;
const basicFetch=globalThis.fetch;
globalThis.fetch=async (url,init)=>{
  if(url.endsWith('/endpoints'))return basicFetch(url);
  const body=JSON.parse(init.body);
  const shown=body.messages.find(m=>m.role==='tool');
  if(body.tools?.length && !shown) return Response.json({choices:[{message:{content:'',tool_calls:[
    {id:'read',type:'function',function:{name:'read_context',arguments:JSON.stringify({messageId:'target',before:2,after:2})}}
  ]}}]});
  if(shown && body.tools?.length){
    const rows=JSON.parse(shown.content);
    assert.deepEqual(rows.map(r=>r.content),['引用の説明-1','短い','引用の説明1']);
    observations++;
  }
  return basicFetch(url);
};
const read=await investigate('read');
assert.equal(read.outputs.length,3);
assert.equal(read.retrieved.get('target').content,'短い');
assert.ok(read.traces.every(s=>s.trace.some(t=>t.tool==='read_context' && t.count===3)));
assert.equal(db.getActivityMessage(guildId,anchor.messageId),null);
console.log('Verified independent context reads, no decision without evidence, no activity credit',observations);

const {nearbyReportRows}=await import('../src/governance/intake.ts');
const src={guildId,channelId:'chat',id:'target',author:{id:'actor'},content:'短い',createdTimestamp:anchor.occurredAt};
const adjacent=[{...src,id:'a',content:'今',createdTimestamp:src.createdTimestamp-10},
  {...src,id:'b',content:'冗談',createdTimestamp:src.createdTimestamp+10}];
anchor.nearby=nearbyReportRows(src,[...adjacent,src,{...src,id:'x',channelId:'elsewhere'},
  {...src,id:'bad',author:{bot:true}},{...src,id:'old',createdTimestamp:1}]);
assert.deepEqual(anchor.nearby.map(r=>r.content),['今','冗談']);
let checked=0;
const previousFetch=globalThis.fetch;
globalThis.fetch=async(url,init)=>{
  if(url.endsWith('/endpoints'))return basicFetch(url);
  const body=JSON.parse(init.body);
  const shown=body.messages.find(m=>m.role==='tool');
  if(!shown)return previousFetch(url,init);
  assert.match(body.messages[0].content,/AK_OD_OR_DRUG_ABUSE/);
  assert.match(body.messages[1].content,/targetPostedAt/);
  assert.deepEqual(JSON.parse(shown.content).map(r=>r.content),['今','短い','冗談']);
  checked++;
  return basicFetch(url);
};
assert.equal((await investigate('short-context')).outputs.length,3);
assert.ok(checked>=3);
assert.equal(db.getActivityMessage(guildId,'a'),null);
