import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const page = readFileSync(resolve(root, 'docs/governance-vote-examples.html'), 'utf8');
const design = readFileSync(resolve(root, 'docs/governance-next-design.md'), 'utf8');
const organization = JSON.parse(readFileSync(resolve(root, 'governance/founding-laws/organization.json'), 'utf8'));
const rulesSource = readFileSync(resolve(root, 'src/governance/rules.ts'), 'utf8');
function findKey(value, key) {
  if (!value || typeof value !== 'object') return undefined;
  if (Object.hasOwn(value, key)) return value[key];
  for (const child of Object.values(value)) {
    const result = findKey(child, key);
    if (result !== undefined) return result;
  }
  return undefined;
}
const voteLaw = findKey(organization, 'key') === 'votes' ? organization : findVoteLaw(organization);
function findVoteLaw(value) {
  if (!value || typeof value !== 'object') return undefined;
  if (value.key === 'votes') return value.value;
  for (const child of Object.values(value)) {
    const result = findVoteLaw(child);
    if (result !== undefined) return result;
  }
  return undefined;
}
const foundingVotes = voteLaw;
assert.equal(foundingVotes.law.duration, '12h');
assert.equal(foundingVotes.law.earlyClose, 'all_ballots_cast');
assert.match(rulesSource, /VOTE_EARLY_CLOSE = new Set\(\['never', 'all_ballots_cast'\]\)/);
assert.match(page, /全員の投票が終われば既存法に従って早期開票できます/);
assert.match(page, /最低12時間投票できます/);
assert.match(page, /猶予は最大5分/);
assert.match(page, /全体投票のtrusted特別有権者は、専用observerロールとは別/);
assert.equal(foundingVotes.law.yesRatio, 0.5);
assert.equal(foundingVotes.law.comparison, 'gt');
assert.equal(foundingVotes.law.quorumRatio, 0.25);
assert.equal(foundingVotes.law.minimumBallots, 2);
assert.equal(foundingVotes.law.trustedVeto.noRatio, 2 / 3);
assert.equal(foundingVotes.law.trustedVeto.denominator, 'decisive_cast_ballots');
assert.match(rulesSource, /vote\.comparison === 'gte' \? yesRatio >= vote\.yesRatio : yesRatio > vote\.yesRatio/);
assert.match(
  rulesSource,
  /Math\.max\(vote\.minimumBallots, Math\.ceil\(Math\.max\(0, Number\(electorate\)\) \* vote\.quorumRatio\)\)/,
);
assert.match(rulesSource, /const vetoApplies = scope === vote\.trustedVeto\.enabledForScope/);
assert.match(rulesSource, /Math\.ceil\(Number\(trustedTotal\) \* vote\.trustedVeto\.noRatio\)/);
const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'mock must include its local interaction script');

for (
  const phrase of [
    '直近7日の出来事',
    '現状維持',
    '既存法の案内を改善',
    '既存法を改正',
    '新しい法を設ける',
    '対象となる事案なし',
    '何度でも返信',
    '締切後も会話は続き',
    '専用observerロール',
    'サーバーの全メンバー',
    '有権者の25%以上かつ2票以上',
    'trusted法定特別有権者の反対票が、その有効賛否票の3分の2以上',
    '全員の投票が終われば既存法に従って早期開票できます',
    '最低12時間投票できます',
    '公示反映の猶予は最大5分',
    '無投票・同数・定足数不足では成立しません',
    '投票中',
    '改憲',
    '制度修復',
    'ローカル統合中・未配備',
  ]
) assert.ok(page.includes(phrase), `mock missing: ${phrase}`);
assert.match(page, /会話や反応を票に数えません|返信や賛同数は票に加わりません/);
assert.match(page, /反対多数だけが拒否条件/);
assert.match(page, /全体投票では既存の賛成率・定足数/);
assert.match(design, /改憲|制度修復/);
assert.doesNotMatch(page, /意見を差し替える|1人1件|意見は各自1件/);

function attributes(tag) {
  return Object.fromEntries([...tag.matchAll(/([\w-]+)(?:="([^"]*)")?/g)].map((m) => [m[1], m[2] ?? '']));
}
function buildApp() {
  const nodes = new Map();
  for (const [tag] of page.matchAll(/<([a-z][\w-]*)\b[^>]*\sid="[^"]+"[^>]*>/gi)) {
    const a = attributes(tag);
    const node = {
      id: a.id,
      tagName: tag.match(/^<([a-z][\w-]*)/i)[1].toUpperCase(),
      dataset: { ...(a['data-example'] ? { example: a['data-example'] } : {}) },
      style: {},
      hidden: /\shidden(?:\s|>|$)/.test(tag),
      disabled: /\sdisabled(?:\s|>|$)/.test(tag),
      value: a.value || '',
      textContent: '',
      listeners: {},
      attributes: {},
      get valueAsNumber() {
        return this.value === '' ? NaN : Number(this.value);
      },
      get validity() {
        const n = this.valueAsNumber;
        const min = Number(a.min ?? 0);
        return { valid: Number.isSafeInteger(n) && n >= min };
      },
      addEventListener(type, cb) {
        this.listeners[type] = cb;
      },
      setAttribute(name, value) {
        this.attributes[name] = value;
      },
      focus() {
        this.focused = true;
      },
      click() {
        this.listeners.click?.({ target: this });
      },
      input() {
        this.listeners.input?.({ target: this });
      },
      change() {
        this.listeners.change?.({ target: this });
      },
      classList: {
        toggle(name, value) {
          this[name] = value;
        },
      },
    };
    nodes.set(node.id, node);
  }
  for (const [tag] of page.matchAll(/<select\b[^>]*\sid="[^"]+"[^>]*>([\s\S]*?)<\/select>/gi)) {
    const a = attributes(tag);
    const first = tag.match(/<option\b[^>]*value="([^"]*)"[^>]*>/i);
    const selected = tag.match(/<option\b[^>]*value="([^"]*)"[^>]*selected/i);
    nodes.get(a.id).value = selected?.[1] ?? first?.[1] ?? '';
  }
  const examples = [...page.matchAll(/<button\b[^>]*data-example="([^"]*)"[^>]*>/g)].map((m) => {
    const a = attributes(m[0]);
    return {
      id: a.id,
      dataset: { example: a['data-example'] },
      listeners: {},
      addEventListener(type, cb) {
        this.listeners[type] = cb;
      },
      click() {
        this.listeners.click?.({ target: this });
      },
    };
  });
  const document = {
    getElementById(id) {
      assert.ok(nodes.has(id), `missing element #${id}`);
      return nodes.get(id);
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-example]');
      return examples;
    },
  };
  const context = vm.createContext({ document });
  vm.runInContext(script, context, { filename: 'governance-vote-examples.html' });
  const el = (id) => document.getElementById(id);
  return { context, el, examples };
}

const { context, el, examples } = buildApp();
const click = (id) => el(id).click();
const change = (id, value) => {
  if (el(id).disabled) return;
  el(id).value = value;
  el(id).change();
};
const setHour = (hour) => {
  el('elapsed').value = String(hour);
  el('elapsed').input();
};
const pane = (id) => click(`show${id[0].toUpperCase()}${id.slice(1)}`);
const counts = () => ['yesCount', 'noCount', 'abstainCount'].map((id) => Number(el(id).textContent));

assert.equal(examples.length, 6);
for (const id of ['overview', 'draft', 'idea', 'history', 'review', 'vote', 'court']) {
  pane(id);
  for (const other of ['overview', 'draft', 'idea', 'history', 'review', 'vote', 'court']) {
    assert.equal(el(`${other}Pane`).hidden, other !== id, `only ${id} pane should show`);
  }
}
pane('draft');
for (
  const [option, phrase] of [
    ['maintain', '現状維持を比較中'],
    ['guide', '案内を比較中'],
    ['amend', '改正を比較中'],
    ['new', '新しい法を設ける案を比較中'],
    ['none', '対象となる事案が見つからない'],
  ]
) {
  change('dailyOption', option);
  assert.ok(el('dailyResult').textContent.includes(phrase));
}

el('reply').value = '案内を改善するだけでよさそう';
click('tryReply');
assert.ok(el('threadLog').textContent.includes('締切前・参考意見'));
assert.equal(el('reply').value, '');
setHour(24);
assert.equal(el('tryReply').disabled, false, 'discussion remains open after the reference deadline');
assert.ok(el('replyStatus').textContent.includes('話し合いは続けられます'));
el('reply').value = 'その後の変更も共有します';
click('tryReply');
assert.ok(el('threadLog').textContent.includes('締切後・会話のみ'));
assert.equal(el('elapsed').value, '24', 'reply does not move the deadline');
assert.equal(el('draftResult').dataset.phase, 'considering');
setHour(48);
assert.equal(el('tryReply').disabled, false, 'archived thread still permits ordinary conversation');

pane('idea');
const quota = (n) => assert.equal(el('ideaQuota').textContent, `${n} / 3件使用中`);
click('quotaReset');
quota(0);
for (let i = 1; i <= 3; i++) {
  el('idea').value = `相談 ${i}`;
  click('tryIdea');
  quota(i);
}
el('idea').value = '相談 4';
click('tryIdea');
quota(3);
assert.ok(el('ideaResult').textContent.includes('上限3件'));
el('ideaAge').value = '24';
el('ideaAge').input();
quota(0);

pane('vote');
assert.equal(el('voterScope').value, 'observer');
assert.ok(!el('against').disabled);
click('against');
assert.deepEqual(counts(), [0, 1, 0]);
click('generalView');
assert.ok(el('against').disabled, 'general member cannot vote in observer-only mode');
assert.deepEqual(counts(), [0, 1, 0]);
const delayedObserver = buildApp();
delayedObserver.el('availability').value = 'publication-delayed';
delayedObserver.el('availability').change();
assert.ok(
  delayedObserver.el('startVoting').disabled,
  'a posting delay beyond five minutes cannot leave a twelve-hour window',
);
assert.ok(delayedObserver.el('headline').textContent.includes('公示遅延'));
assert.equal(vm.runInContext('observerPostingSchedule(0, 5*60*1000).canStart', delayedObserver.context), true);
assert.equal(vm.runInContext('observerPostingSchedule(0, 5*60*1000+1).canStart', delayedObserver.context), false);
assert.equal(vm.runInContext('hasObserverMinimumWindow(12*60*60*1000-1, 0, 0)', delayedObserver.context), false);
const missingObserver = buildApp();
missingObserver.el('availability').value = 'missing';
missingObserver.el('availability').change();
assert.ok(missingObserver.el('startVoting').disabled, 'an unconfirmed observer roster remains on hold');
assert.ok(missingObserver.el('headline').textContent.includes('名簿未確定'));
assert.ok(missingObserver.el('note').textContent.includes('専用observerロール'));
assert.ok(!missingObserver.el('note').textContent.includes('trusted特別有権者'));
const missingAll = buildApp();
missingAll.el('voterScope').value = 'all';
missingAll.el('availability').value = 'missing';
missingAll.el('availability').change();
assert.ok(
  missingAll.el('startVoting').disabled,
  'an incomplete full electorate or trusted roster blocks the all-vote path',
);
assert.ok(missingAll.el('headline').textContent.includes('名簿未確定'));
assert.ok(missingAll.el('note').textContent.includes('全メンバー'));
assert.ok(missingAll.el('note').textContent.includes('trusted特別有権者'));
const observerYes = buildApp();
observerYes.el('support').click();
assert.ok(observerYes.el('headline').textContent.includes('拒否条件なし'));
assert.ok(!observerYes.el('headline').textContent.includes('成立へ'));
assert.ok(observerYes.el('note').textContent.includes('賛成多数として記録します'));
const allTie = buildApp();
allTie.el('voterScope').value = 'all';
allTie.el('oy').value = '4';
allTie.el('on').value = '4';
allTie.el('oa').value = '0';
allTie.el('trustedSize').value = '1';
allTie.el('trustedAgainst').value = '0';
allTie.el('oy').input();
assert.ok(
  allTie.el('headline').textContent.includes('賛成率不足'),
  'a tied all-member vote fails the legacy strict-majority rule even when quorum is met',
);
assert.equal(allTie.el('result').dataset.state, 'veto');
const noObservers = buildApp();
noObservers.el('voterScope').value = 'all';
noObservers.el('availability').value = 'empty';
noObservers.el('availability').change();
assert.ok(!noObservers.el('startVoting').disabled, 'all-member mode does not require observer presence');
assert.ok(noObservers.el('headline').textContent.includes('定足数不足'));
assert.ok(noObservers.el('note').textContent.includes('投票は0票'));
assert.ok(noObservers.el('note').textContent.includes('必要な2票'));
const special = buildApp();
special.el('oy').value = '1';
special.el('oy').input();
special.el('against').click();
assert.deepEqual(['yesCount', 'noCount', 'abstainCount'].map((id) => Number(special.el(id).textContent)), [
  1,
  1,
  0,
]);
assert.ok(
  special.el('headline').textContent.includes('拒否条件なし') &&
    special.el('headline').textContent.includes('同数'),
  'observer-only tie has no rejection',
);
assert.ok(
  !special.el('headline').textContent.includes('成立へ'),
  'observer-only tally does not claim human assent',
);
special.examples[0].click();
assert.ok(
  special.el('headline').textContent.includes('拒否条件なし') &&
    special.el('headline').textContent.includes('無投票'),
);
assert.ok(
  !special.el('headline').textContent.includes('成立へ'),
  'observer-only no vote does not claim human assent',
);
assert.ok(special.el('note').textContent.includes('人間の賛成とも記録しません'));
change('voterScope', 'all');
assert.ok(!el('allRules').hidden && !el('allCounts').hidden);
assert.ok(page.includes('賛成率は賛否票の50%を超えること'));
assert.ok(!el('against').disabled, 'all-member mode permits an ordinary member ballot');
click('generalView');
click('against');
assert.deepEqual(counts(), [0, 1, 0]);
assert.ok(el('headline').textContent.includes('定足数不足'));

// Founding law: yes ratio is strictly greater than 50%; quorum is max(2, ceil(25% electorate));
// observer veto is two thirds of decisive observer ballots, excluding abstentions.
change('voterScope', 'observer');
change('voterScope', 'all'); // clear the example member's own ballot
el('oy').value = '2';
el('on').value = '0';
el('oa').value = '0';
el('trustedSize').value = '2';
el('trustedAgainst').value = '0';
el('oy').input();
assert.equal(el('result').dataset.state, 'advance', '2 of 8 meets minimum two and passes strict majority');
el('electorateSize').value = '10';
el('electorateSize').input();
assert.equal(el('result').dataset.state, 'veto', '2 ballots do not meet the 25% quorum of 10');
el('electorateSize').value = '8';
el('oy').value = '3';
el('on').value = '2';
el('oa').value = '1';
el('trustedSize').value = '3';
el('trustedAgainst').value = '0';
el('trustedAgainst').input();
assert.equal(el('result').dataset.state, 'advance', '3/5 yes, six ballots, no trusted veto passes');
el('trustedAgainst').value = '2';
el('trustedAgainst').input();
assert.ok(
  el('headline').textContent.includes('trusted特別有権者の反対が基準以上'),
  'two of three trusted decisive votes veto in all-member mode',
);
el('trustedAgainst').value = '0';
el('trustedAgainst').input();
click('startVoting');
assert.equal(el('voterScope').disabled, true, 'voter scope locks when voting starts');
assert.ok(el('scopeNote').textContent.includes('投票中'));
change('voterScope', 'observer');
assert.equal(el('voterScope').value, 'all', 'the mock UI control is disabled after vote start');
for (const [i, button] of examples.entries()) {
  button.click();
  const expected = [[0, 0, 0], [0, 0, 3], [1, 1, 0], [3, 2, 1], [2, 3, 0], [0, 1, 0]][i];
  assert.deepEqual(counts(), expected);
  const allExpected = ['定足数不足', '賛成率不足', '賛成率不足', 'advance', '賛成率不足', '定足数不足'][i];
  if (allExpected === 'advance') assert.equal(el('result').dataset.state, 'advance');
  else {assert.ok(
      el('headline').textContent.includes(allExpected),
      `case ${i} must use full-electorate conditions`,
    );}
}
click('showOverview');
click('walkLaw');
assert.equal(el('draftResult').dataset.phase, 'considering');
click('showOverview');
click('walkHistory');
assert.equal(el('historyRecord').value, 'old');
click('showOverview');
click('walkReview');
assert.equal(el('reviewPane').hidden, false);
click('showOverview');
click('walkCourt');
assert.equal(el('courtPane').hidden, false);
console.log(
  'governance v1 mock: forum, daily review, observer timing/roster, trusted all-vote veto distinction, conditions and navigation OK',
);
