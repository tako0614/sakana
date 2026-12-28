import assert from 'node:assert/strict';
import { migrateComponents, proposalIdFromLegacyUrl } from '../scripts/migrate-native-cards.ts';

const base = 'https://laws.example.test';
const gid = '123456789012345678';
assert.equal(proposalIdFromLegacyUrl(`${base}/${gid}/parliament/p-123-abc`, gid, base), 'p-123-abc');
assert.equal(proposalIdFromLegacyUrl(`${base}/${gid}/proposal/p-123-abc`, gid, base), 'p-123-abc');
for (const url of [
  `${base}/${gid}/court`, `${base}/999/parliament/p-123`, `${base}/${gid}/parliament/p-123?x=1`,
  'https://evil.example.test/123456789012345678/parliament/p-123', `${base}/${gid}/parliament/a%2Fb`,
]) assert.equal(proposalIdFromLegacyUrl(url, gid, base), null, url);

const input = [
  { type: 1, components: [
    { type: 2, style: 5, label: 'Webで見る', url: `${base}/${gid}/parliament/p-123-abc`, emoji: { name: '📄' } },
    { type: 2, style: 5, label: '外部リンク', url: 'https://example.org/' },
    { type: 2, style: 2, label: '既存の議案詳細', custom_id: 'polity:bills:open:p-other' },
  ] },
  { type: 1, components: [{ type: 3, custom_id: 'keep-select', options: [] }] },
];
const { components, changed } = migrateComponents(input, gid, base);
assert.equal(changed, 1);
assert.deepEqual(components[0].components[0], {
  type: 2, style: 2, label: '議案の詳細', emoji: { name: '📄' }, custom_id: 'polity:bills:open:p-123-abc',
});
assert.deepEqual(components[0].components[1], input[0].components[1]);
assert.deepEqual(components[0].components[2], input[0].components[2]);
assert.deepEqual(components[1], input[1]);
assert.equal(migrateComponents(components, gid, base).changed, 0, 'second pass is idempotent');
assert.deepEqual(input[0].components[0], {
  type: 2, style: 5, label: 'Webで見る', url: `${base}/${gid}/parliament/p-123-abc`, emoji: { name: '📄' },
}, 'input is not mutated');
console.log('native migration checks passed');
const current = {type:2,style:2,custom_id:'polity:vote:reject:p-12',label:'反対'};
const more = migrateComponents([{ type:1,components:[
  {type:2,style:5,url:base+'/'+gid+'/court#case-case-123'},
  {type:2,style:5,url:base+'/'+gid+'/context'},
  {type:2,style:5,url:base+'/'+gid+'/parliament'},
  {type:2,style:2,custom_id:'gov3:ballot:1:veto'},current,
]}],gid,base);
assert.deepEqual(more.components[0].components.slice(0,3).map(b=>b.custom_id),
  ['polity:court:mycases:'+gid,'polity:participation:'+gid,'polity:bills:browse:0']);
assert.equal(more.components[0].components[3].disabled,true);
assert.deepEqual(more.components[0].components[4],current);
assert.equal(migrateComponents(more.components,gid,base).changed,0);
