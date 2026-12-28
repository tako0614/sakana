import './native-storage.mjs';
import assert from 'node:assert/strict';
import { reviewPatchConstitutionality } from '../laws/governance/court.ts';
import { runAgentLoop } from '../laws/shared/agent-loop.ts';

const call = (name,args) => ({id:name,type:'function',function:{name,arguments:JSON.stringify(args)}});
const tools = (...toolCalls) => ({text:'',finishReason:'tool_calls',toolCalls});
const done = (args) => ({text:JSON.stringify(args),finishReason:'stop',toolCalls:[]});
const input = {
  guildId:'g',proposalId:'p',title:'fixture',summary:'summary',tier:'restricted',
  changedFiles:['laws/example.ts'],testPassed:true,testSummary:'test proof',evidenceSummary:'policy proof',
  discussion:{id:'d',threadId:'t',title:'discussion',topic:'requested change'},
  ruling:{id:'r',subject:'ruling',verdict:'unconstitutional',summary:'petition proof',paths:[]},
  diffText:'A'.repeat(27700)+'END_OF_TEST',
};
const ctx = canonicalAi => ({host:{canonicalAi},log(){},services:{get:()=>undefined}});
const vote = call('deliver_patch_verdict',{approved:true,notes:'ok'});
const read = call('read_diff_chunk',{index:1});
let calls=0, captured;
const pass = await reviewPatchConstitutionality(ctx(async req=>{
  calls++;
  if(calls===1) return tools(vote,read);
  captured=req.messages.map(m=>m.content).join('\n');
  return tools(vote);
}),input);
assert.equal(calls,2);
assert.equal(pass.approved,true);
for(const t of ['END_OF_TEST','deferred','test proof','policy proof','requested change','petition proof'])assert.ok(captured.includes(t),t);
const premature=await reviewPatchConstitutionality(ctx(async()=>tools(read,vote)),input);
assert.equal(premature.approved,false);
assert.equal((await reviewPatchConstitutionality(ctx(undefined),input)).approved,false);
for(const result of [{approved:true,technicalRisk:'severe',notes:'severe'}, {approved:true,constitutionalRisk:'severe',notes:'severe'}, {approved:true,notes:''}]) {
  assert.equal((await reviewPatchConstitutionality(ctx(async()=>done(result)),{...input,diffText:'small'})).approved,false);
}
const original='🙂"\\'.repeat(470)+'last';
let restored='',reads=0,turns=0;
const outcome=await runAgentLoop({
  ctx:ctx(async req=>{
    if(!turns++) return tools(call('source',{}));
    const page=JSON.parse(req.messages.at(-1).content);
    assert.ok(req.messages.at(-1).content.length<=1000);
    assert.equal(page.offset,restored.length);
    restored+=page.untrustedExcerpt;
    return page.nextOffset===null ? tools(call('decide',{})) :
      tools(call('read_tool_result',{ref:page.ref,offset:page.nextOffset}));
  }),role:'fixture',domain:'governance',guildId:'g',systemPrompt:'test',userPrompt:'test',
  tools:[],decisionTools:['decide'],maxTurns:16,maxToolOutputChars:1000,
  executeTool:async name=>{
    if(name==='decide')return {done:true,result:true,output:'ok'};
    reads++;return {output:original};
  },
});
assert.equal(outcome.result,true);
assert.equal(restored,original);
assert.equal(reads,1);
console.log('[PASS] Agent evidence delivery, bounded result paging, amendment review and missing-model handling');
