import assert from 'node:assert/strict';
import { readDecline, screeningDeclineReason } from '../src/governance/screening-reasons.ts';
const laws=[{id:23,status:'active',title:'共有法',provisions:{offenses:[{code:'O1',elements:['公開したこと','出典を偽ったこと']}]}}];
const reason={kind:'missing_element',lawId:23,offenseCode:'O1',elementNumber:2};
const explain=(...reasons)=>screeningDeclineReason({outputs:reasons.map(decline=>({candidates:[],decline})),required:2,candidates:[]},laws);
const missing = explain(reason,reason);
assert.match(missing,/「出典を偽ったこと」が違反の成立に必要/);
assert.match(missing,/公開記録が見つかりませんでした/);
assert.match(missing,/対象投稿への返信で @通報 を再度実行/);
assert.match(explain(reason,{kind:'context'}),/審査席の見解が分かれ/);
assert.match(explain(reason),/必要数の一致した理由を得られず/);
assert.equal(readDecline({...reason,elementNumber:3},laws),null);
assert.equal(readDecline({...reason,body:'@everyone'},laws),null);
assert.equal(readDecline({...reason,lawId:22},laws),null);
assert.match(explain({kind:'no_rule'},{kind:'no_rule'}),/現行法に、報告された行為へ適用できる違反規定/);
assert.match(explain({kind:'context'},{kind:'context'}),/前後の公開投稿を確認しても/);
assert.match(explain({kind:'unavailable'},{kind:'unavailable'}),/対象投稿を公開記録から取得できず/);
assert.match(explain({kind:'outside_period'},{kind:'outside_period'}),/法律の施行後に作成されたものと確認できず/);
laws[0].title='@everyone';
assert.doesNotMatch(explain(reason,reason),/@everyone/);
laws[0].status='suspended';
assert.match(explain(reason,reason),/必要数の一致した理由を得られず/);
const candidate={accusedId:'1',lawId:23,offenseCode:'O1',summary:'x',elementEvidence:[],reasons:[]};
assert.match(screeningDeclineReason({
  outputs:[{candidates:[candidate]},{candidates:[]}],required:2,candidates:[]
},laws),/審査席の支持が一致せず/);
console.log('Screening reasons passed: quorum, enacted law, element, no free text.');

const od={...reason,offenseCode:'AK_OD_OR_DRUG_ABUSE',elementNumber:1};
const odLaws=[{id:23,title:'安全法',status:'active',provisions:{offenses:[{code:od.offenseCode,elements:['本法の公示及び施行後に本人が自ら行った行為である']}]}}];
const odReason=()=>screeningDeclineReason({outputs:[od,od].map(decline=>({candidates:[],decline})),required:2,candidates:[]},odLaws);
assert.match(odReason(),/投稿が施行後でも/);
odLaws[0].provisions.offenses[0].elements[0]='改正された要件';
assert.doesNotMatch(odReason(),/投稿が施行後でも/);
