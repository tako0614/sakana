import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(),'inquiry-'));
process.env.DATABASE_PATH = join(dir,'db.sqlite');
process.env.ARCHIVE_DB_PATH = join(dir,'archive.sqlite');
try {
  const { investigateCivicIssue, validateInquiry, inquiryPacket } = await import('../src/governance/civic-inquiry.js');
  const { recoverIncompleteInquiries, dueRetries, retryItem, deferMissingSources, saveProblem, repeatsProposedEvidence, problemFor, dueProblems, rescheduleUnanswered, problemNeedsReview } = await import('../src/governance/civic-problems.js');
  const { storeCivicIssue, finishCivicIssue } = await import('../src/governance/civic-store.js');
  const { db } = await import('../src/db.js');
  const day = 86400000, now = 1800000000000;
  const item = {title:'公開情報の保護', summary:'採用案を見せない', reason:'当初の回答', alternatives:'案内',decision:'maintain',
    criteria:{},evidenceIds:['p1'],targetLawId:null};
  const batch={sources:[{id:'p1',kind:'forum_issue',text:'相談'},{id:'p2',kind:'current_law',text:'例外規定あり'}]};
  const answer=(decision,ids=['p1'])=>({decision,targetLawId:null,evidenceIds:ids,risk:'被害',counterexample:'反例',alternative:'案内',reason:'理由',revisitWhen:'例外が変わった場合'});
  const phases=[];
  const mixed=await investigateCivicIssue(item,batch,async request=>{
    phases.push(request.phase);
    const packet=inquiryPacket(request);
    assert.deepEqual(packet.data.leads,['S1']);
    assert.deepEqual(packet.data.sources.map(s=>s.id),['S1','S2']);
    assert.deepEqual(packet.decode(answer('maintain',['S1','S2']),new Set()).evidenceIds,['p1','p2']);
    for (const ids of [['p1'],['S1','S1'],['S2'],['S1','S3'],[1],['S01'],['S1','1']])
      assert.throws(()=>packet.decode(answer('maintain',ids),new Set()),e=>e.governanceRetryHint.includes('S1'));
    if (request.phase==='investigate') {
      assert.deepEqual(packet.data.conflict.initial.evidenceIds,['S1']);
      assert.deepEqual(packet.data.conflict.independent.evidenceIds,['S1']);
      assert.deepEqual(request.conflict.initial.evidenceIds,['p1']);
    }
    if(request.phase==='independent') {
      assert.equal(JSON.stringify(request).includes(item.reason),false);
      assert.equal('conflict' in request,false);
      assert.throws(()=>validateInquiry(answer('maintain',['x']),request,new Set()));
      assert.throws(()=>validateInquiry(answer('maintain',['p2']),request,new Set()));
      assert.throws(()=>validateInquiry({...answer('amend'),targetLawId:0},request,new Set([1])));
      return validateInquiry(answer('enact'),request,new Set());
    }
    return answer('maintain');
  });
  assert.deepEqual(phases,['independent','investigate']);
  assert.ok(mixed.watch,'without corroborating evidence a repeated conclusion cannot close the problem');
  const id=saveProblem('a',mixed,now);
  assert.equal(problemFor('b',item),undefined);
  assert.equal(repeatsProposedEvidence(problemFor('a',item),item),false);
  assert.equal(problemNeedsReview(problemFor('a',item),item,now+1),false);
  assert.equal(dueProblems('a',now+day)[0].id,id);
  rescheduleUnanswered('a',dueProblems('a',now+day),now+day);
  assert.equal(dueProblems('a',now+day).length,0);
  const confirmed=await investigateCivicIssue(item,batch, async request=>request.phase==='independent'?answer('enact'):answer('maintain',['p1','p2']));
  assert.equal(confirmed.watch,null);
  const lawItem={...item, decision:'enact',evidenceIds:['p1','p2']};
  const result=await investigateCivicIssue(lawItem,batch,async()=>answer('enact'));
  const row=storeCivicIssue({guildId:'a',day:'2027-01-15',item:lawItem,sources:batch.sources,proposalId:77,legalHash:'legal',now:now+2*day});
  assert.equal(saveProblem('a',result,now+2*day,row),id);
  assert.equal(problemFor('a',lawItem).state,'legislating');
  finishCivicIssue(77,'rejected',now+3*day);
  assert.equal(problemFor('a',lawItem).state,'observing');
  assert.equal(repeatsProposedEvidence(problemFor('a',lawItem),lawItem),true);
  assert.equal(repeatsProposedEvidence(problemFor('a',lawItem),{...lawItem,evidenceIds:['p1','p3']}),false);
  assert.equal(dueProblems('a',now+4*day).length,1);
  assert.equal(problemFor('a',lawItem).id,id);
  assert.equal(db.prepare("select count(*) n from governance_civic_findings where step='proposal_ended'").get().n,1);
  const other={...lawItem,title:'別件'};
  const newRow=storeCivicIssue({guildId:'a',day:'2027-01-15',item:other,sources:batch.sources,proposalId:78,legalHash:'legal',now});
  saveProblem('a',{...result,item:other},now,newRow);
  finishCivicIssue(78,'enacted',now+day);
  assert.equal(problemFor('a',other).state,'followup');
  assert.equal(problemFor('a',other).next_at,now+31*day);
  assert.ok((await investigateCivicIssue(item,batch,async()=>answer('observe'))).watch);
  const h = day/24;
  const complete = {...item,title:'再試行の対象',decision:'amend',targetLawId:31,
    criteria:{harm:'害',urgency:'時期',rights:'権利',legalGap:'不足',feasibility:'可能',waiting:'待機'}};
  const failed = {item:complete,independent:null,followup:null,watch:'再試行',reason:'照合失敗'};
  const retryId=saveProblem('retry',failed,now);
  assert.equal(dueRetries('retry',now+h-1,0).length,0);
  const [retry]=dueRetries('retry',now+h,0);
  assert.equal(retry.id,retryId);
  assert.equal(dueProblems('retry',now+day).length,0);
  assert.equal(dueRetries('retry',now+h,now+1).length,0);
  assert.equal(dueRetries('different',now+h,0).length,0);
  assert.deepEqual(retryItem(retry,batch.sources,new Set([31])),complete);
  assert.equal(retryItem(retry,batch.sources,new Set([32])),null);
  assert.equal(retryItem(retry,[batch.sources[1]],new Set([31])),null);
  let at=now+h;
  for(const delay of [3,6,24,24]) {
    assert.equal(saveProblem('retry',failed,at),retryId);
    at+=delay*h;
    assert.equal(dueRetries('retry',at-1,0).length,0);
    assert.equal(dueRetries('retry',at,0).length,1);
  }
  deferMissingSources(dueRetries('retry',at,0)[0],at);
  assert.equal(dueRetries('retry',at+2*day,0).length,0);
  assert.equal(problemFor('retry',complete).state,'observing');
  const legacyId=saveProblem('legacy',failed,now);
  const legacyUpdate=db.prepare(`UPDATE governance_civic_problems SET state='observing',next_at=updated_at+?,
    reason='独立調査が完了していません。',reopen_when='次の点検で調査を再試行します。' WHERE id=?`);
  legacyUpdate.run(day,legacyId);
  const genuine=saveProblem('legacy',{...mixed,item:{...item,title:'本当の経過観察'}},now);
  legacyUpdate.run(day,genuine);
  recoverIncompleteInquiries('legacy',now+1);
  assert.equal(dueRetries('legacy',now+h,0).length,0);
  recoverIncompleteInquiries('legacy',now);
  recoverIncompleteInquiries('legacy',now);
  assert.deepEqual(dueRetries('legacy',now+h,0).map(p=>p.id),[legacyId]);
  assert.deepEqual(dueProblems('legacy',now+day).map(p=>p.id),[genuine]);
  console.log('Civic inquiry passed');
} finally { rmSync(dir,{recursive:true,force:true}); }
