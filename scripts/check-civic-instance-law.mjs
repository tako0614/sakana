import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hasCivicPardonAuthority } from '../src/governance/civic-sentencing.js';
import { compileConstitution } from '../src/governance/rules.js';

const constitution = readFileSync(new URL('../governance/constitution.md', import.meta.url), 'utf8');
const founding = JSON.parse(
  readFileSync(new URL('../governance/founding-laws/organization.json', import.meta.url), 'utf8'),
);
const a3 = founding.provisions.articles.find((article) => article.code === 'A3');
assert.ok(a3);
assert.ok(founding.text.includes(`A3 ${a3.text}`));
assert.match(a3.text, /承認数を正数で定める場合、その公開承認を従来どおり要する/);
assert.match(a3.text, /承認数を0と明記した場合は、人間の承認、拒否または拒否権を設けず/);
assert.match(a3.text, /一審、上訴審、最終審の独立した三段階/);
assert.match(a3.text, /全員一致/);
assert.match(a3.text, /理由と根拠を提出する機会/);
assert.match(a3.text, /上訴・追加上訴がなければその受付期間の満了後に最終審を自動で開始/);
assert.match(a3.text, /第二・第三の上訴を申し立てられる/);

assert.match(a3.text, /承認数0、終期なし、定期審査なし/);
assert.match(a3.text, /observer、DiscordのAdministrator権限を持つ者またはサーバー所有者.*\/pardon/);
assert.match(a3.text, /異なるobserver2人.*24時間.*直ちに/);
assert.match(a3.text, /提案者がobserver.*1人分.*失効/);
assert.match(a3.text, /裁判所による無効判断は別/);
assert.equal(hasCivicPardonAuthority(founding), true);
assert.equal(hasCivicPardonAuthority(null), false);
assert.equal(hasCivicPardonAuthority({ ...founding, code: 'OTHER' }), false);
assert.equal(hasCivicPardonAuthority({ ...founding, text: founding.text.replace('24時間', '12時間') }), false);
const changed = structuredClone(founding);
changed.provisions.articles.find((a) => a.code === 'A3').text = a3.text.replace('observer2人', 'observer1人');
changed.text = changed.text.replace('observer2人', 'observer1人');
assert.equal(hasCivicPardonAuthority(changed), false);
const duplicate = structuredClone(founding);
duplicate.provisions.articles.push(a3);
assert.equal(hasCivicPardonAuthority(duplicate), false);

const compiled = compileConstitution({ content: constitution, laws: [founding] });
const law = compiled.rules.workflows.criminalCase;
const states = law.states;
assert.equal(states.appeal.on.appeal_window, 'final_window');
assert.equal(states.appeal_window.config.phase, 'appeal_window');
assert.equal(states.appeal_window.on.appeal, 'appeal');
assert.equal(states.final_window.handler, states.appeal_window.handler);
assert.equal(states.final_window.config.phase, 'appeal_window');
assert.equal(states.final_window.on.appeal, 'final_review');
assert.equal(states.final_window.on.execution, 'execution');
assert.equal(states.final_review.handler, states.appeal.handler);
assert.equal(states.final_review.config.phase, 'appeal');
assert.equal(states.final_review.on.appeal_window, undefined);
assert.equal(states.approval.handler, 'human_approval');
assert.equal(states.approval.config.scope, 'trusted');
console.log('civic instance law compiled and appeal chain checks passed');
