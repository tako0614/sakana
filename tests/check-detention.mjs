import './native-storage.mjs';
import assert from 'node:assert/strict';
import { detentionReason } from '../laws/police/procedure.ts';
import { filePoliceCase, adjudicatePrivateDefense } from '../laws/police/cases.ts';
import { PolityStorage } from '../host/physics/storage.ts';
import { activateConduct } from '../laws/conduct/effect.ts';
const target='対象の継続投稿';
const check=(rule,idx,quote=target)=>detentionReason(true,rule,idx,quote,target);
for(const args of [['unknown',1],['police/sharing-and-promotion',1],['police/phishing-scam-link',1],
  ['police/short-burst-flood',0],['police/short-burst-flood',2],['police/short-burst-flood',1,'偽の引用'],
  ['police/short-burst-flood',1,' '],['police/short-burst-flood',undefined]]) assert.equal(check(...args),'');
assert.match(check('police/phishing-scam-link',2),/フィッシング/);
assert.doesNotMatch(check('police/short-burst-flood',1),/対象の継続投稿/);
const storage=new PolityStorage({polityDbPath:':memory:',archiveDbPath:':memory:',databaseDbPath:':memory:'});
activateConduct(storage, 1, 'fixture-genesis');
process.env.POLITY_POLICE_DRY_RUN='1';
try {
  for(const [statuteId,status] of [['unknown','acquitted'],['japan-law-compliance','acquitted'],['anti-spam-harassment','sanctioned']]){
    const ctx={now:()=>1800000000000,services:{get:()=>null},log(){},host:{discord:null,canonicalAi:async()=>({
      provider:'openai',model:'fixture',text:JSON.stringify({statuteId,guilty:true,reason:'継続した妨害',durationMinutes:60}),
      toolCalls:[],finishReason:'stop',usage:{promptTokens:1,completionTokens:1,estimatedUsd:0}})}};
    const c=await filePoliceCase(ctx,storage,{guildId:'g',ruleId:'police/member-report',targetUserId:'u',severity:'medium',occurredAtMs:ctx.now(),evidenceSummary:target});
    const verdict=await adjudicatePrivateDefense(ctx,storage,c.caseId,'u','事情説明');
    assert.equal(verdict.status,status,statuteId);
  }
} finally {storage.close()}
console.log('[PASS] Detention evidence, statutory exceptions and report verdict binding');
