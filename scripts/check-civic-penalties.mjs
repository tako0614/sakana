import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { assertCivicPenaltyCompatibility as check } from '../src/governance/civic-penalties.js';
import { CIVIC_LIMITS, createCivicAdoptionDraft } from '../src/governance/civic-policy.js';

const founding = JSON.parse(
  readFileSync(new URL('../governance/founding-laws/organization.json', import.meta.url), 'utf8'),
);
const civic = { version: 1, voteMode: 'all', observerRoleId: null, ...CIVIC_LIMITS };
assert.doesNotThrow(() => check(createCivicAdoptionDraft(founding, civic), founding));

const plain = {
  code: 'NOTICE',
  title: '周知法',
  text: 'A1 変更日を全員に知らせる。',
  provisions: {
    articles: [{ code: 'A1', text: '変更日を全員に知らせる。' }],
    offenses: [],
    sanctionDefinitions: [],
  },
};
assert.doesNotThrow(() => check(plain));
assert.doesNotThrow(() => check({ ...plain, text: 'A1 新しい罰則はありません。' }));

const adviser = structuredClone(plain);
adviser.provisions.governance = [{
  kind: 'institution',
  key: 'guide',
  article: 'A1',
  value: {
    name: '案内担当',
    mandate: '案内方法を比較する。',
    required: { record: 1 },
    seats: 1,
    tools: ['read_law'],
  },
}];
check(adviser);
adviser.provisions.governance[0].value.required = { responsible: 1 };
assert.throws(() => check(adviser), /実行権限/);
const old = {
  code: 'POSTS',
  title: '投稿法',
  text: 'A1 連続投稿をしてはならない。\nA2 審議の記録を残す。',
  provisions: {
    articles: [{ code: 'A1', text: '連続投稿をしてはならない。' }, { code: 'A2', text: '審議の記録を残す。' }],
    offenses: [{
      code: 'O1',
      title: '連続投稿',
      elements: ['1分内の連続投稿'],
      sanctions: [{ type: 'warning' }, { type: 'timeout', maximumSeconds: 60 }],
      automaticTrigger: { type: 'message_burst', minimumMessages: 5, windowSeconds: 60 },
    }],
    sanctionDefinitions: [],
  },
};
const copy = () => structuredClone(old);
const allowed = copy();
allowed.text = 'A1 連続投稿をしてはならない。\nA2 審議の結果を残す。';
allowed.provisions.articles[1].text = '審議の結果を残す。';
check(allowed, old);
const narrower = copy();
narrower.provisions.offenses[0].sanctions.pop();
check(narrower, old);
const repeal = copy();
repeal.provisions.offenses = [];
repeal.provisions.articles = [{ code: 'A2', text: '審議の記録を残す。' }];
repeal.text = 'A2 審議の記録を残す。';
repeal.summary = '罰則を削除する。';
check(repeal, old);

const rejects = [
  (d) => d.provisions.offenses.push({ code: 'O2', elements: ['投稿'], sanctions: [{ type: 'warning' }] }),
  (d) => {
    d.provisions.offenses[0].elements = ['投稿したこと'];
  },
  (d) => {
    d.provisions.offenses[0].automaticTrigger.minimumMessages = 4;
  },
  (d) => d.provisions.offenses[0].sanctions.push({ type: 'ban' }),
  (d) => {
    d.provisions.offenses[0].sanctions[1].maximumSeconds = 120;
  },
  (d) => d.provisions.sanctionDefinitions.push({ code: 'R1', rules: [], maximumDurationSeconds: 600 }),
  (d) => {
    d.provisions.articles[0].text = '投稿をしてはならない。';
  },
  (d) => {
    d.text = 'A1 投稿をしてはならない。\nA2 審議の記録を残す。';
  },
  (d) => {
    d.provisions.articles.push({ code: 'A3', text: '違反者を追放する。' });
  },
  (d) => {
    d.text += '\nA3 違反者をbanする。';
  },
  (d) => {
    d.provisions.governance = [{
      kind: 'regulation',
      key: 'sanctions',
      article: 'A1',
      value: { allowed: ['ban'] },
    }];
  },
];
for (const [index, mutate] of rejects.entries()) {
  const draft = copy();
  mutate(draft);
  assert.throws(() => check(draft, old), /civic: 登録された機能別処分/, `reject ${index}`);
}
assert.throws(
  () =>
    check({
      ...plain,
      provisions: {
        ...plain.provisions,
        offenses: [{ code: 'O1', elements: ['投稿'], sanctions: [{ type: 'warning' }] }],
      },
    }),
  /新しい処罰構成要件/,
);
assert.throws(() => check({ ...plain, text: 'A1 違反者をtimeoutする。' }), /処罰本文/);
const switchedAuthority = structuredClone(founding);
switchedAuthority.provisions.governance.find((entry) => entry.key === 'sanctions').value.detention.maximum = '48h';
assert.throws(() => check(switchedAuthority, founding), /実行権限/);
const forgedCivic = createCivicAdoptionDraft(founding, civic);
forgedCivic.provisions.governance.find((entry) => entry.kind === 'regulation' && entry.key === 'parliament')
  .value.civic.extraAuthority = 'ban';
assert.throws(() => check(forgedCivic, founding), /実行権限/);
assert.throws(
  () => check({ ...plain, provisions: { ...plain.provisions, penaltyExecutor: 'ban' } }),
  /未知の実行定義/,
);
console.log('check-civic-penalties: ok (nonpunitive, unchanged, repeal, civic adoption, expansions denied)');
