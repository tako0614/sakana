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
  db.bootstrapGovernanceGuild({guildId,enactedBy:'test',enforcementMode:'shadow',trustedRoleId:'',appealRoleId:'',
    parliamentForumId:'forum',courtForumId:'court',courtChatChannelId:'2',...akagumiDocuments()});
  const {syncRuleGuide,ruleGuide}=await import('../src/governance/civic-rule-guide.ts');
  const t=Date.now()+1000;
  db.governanceDatabase.prepare('UPDATE governance_laws SET published_at=?,enacted_at=? WHERE guild_id=?').run(t,t,guildId);
  let sent=0, edits=0;
  let card;
  const channel={type:0,guildId,permissionsFor:()=>({has:()=>true}),
    messages:{fetch:async opts=>opts.message?card:[{author:{id:'another'},content:'## Akagumi Studio｜かんたんルール\n'}]},
    send:async payload=>{
      sent++;
      assert.deepEqual(payload.allowedMentions.parse,[]);
      card={id:'card',author:{id:'bot'},content:payload.content,edit:async p=>{edits++;card.content=p.content;}};
      return card;
    }};
  const guild={id:guildId,members:{me:{id:'bot'}},channels:{fetch:async()=>channel}};
  await syncRuleGuide({...guild,id:'other'},t);
  assert.equal(sent,0);
  await Promise.all([syncRuleGuide(guild,t),syncRuleGuide(guild,t)]);
  assert.equal(sent,1);
  assert.match(card.content,/自作の記事/);
  assert.match(card.content,/\n\n\*\*\[共有と招待\]\(<https:\/\/sakana.takos.jp\/law\/\d+\?guild=\d+>\)\*\*\n/);
  assert.doesNotMatch(card.content,/<@&|\[第\d+号\]/);
  assert.match(card.content,/### 困ったとき\n.*@通報.*\n.*<#forum>\n.*<#court>/);
  const visible = card.content.replace(/\]\(<https:[^)]+\)/g,']').replace(/<#\d+>/g,'#リンク共有');
  assert.ok(visible.split('\n').every(line=>line.length<=46),visible);
  await syncRuleGuide(guild,t+301000);
  assert.equal(edits,0);
  db.governanceDatabase.prepare("UPDATE governance_laws SET status='suspended' WHERE code='AK-PUBLICATION'").run();
  await syncRuleGuide(guild,t+602000);
  assert.doesNotMatch(card.content,/自作の記事/);
  assert.equal(edits,1);
  assert.equal(sent,1);
  const safety={id:31,code:'AK-SAFETY',content_hash:'fb937f18874d3d8be7b87f2833d6e58c4403f281e15861edcc8748c38a954333'};
  assert.match(ruleGuide([safety],'1','2'),/OD・薬物乱用/);
  const changed={id:31,title:'改正法',content_hash:'new',provisions:{offenses:[{civic:{guidance:'広告は専用の場所へ。'}}]}};
  assert.match(ruleGuide([changed],'1','2'),/広告は専用の場所へ。/);
  changed.provisions.offenses[0].civic.guidance='@everyone';
  const long=ruleGuide(Array(200).fill(changed),'1','2');
  assert.ok(long.length<2000);
  assert.doesNotMatch(long,/@everyone/);
  console.log('Rules channel sync passed');
} finally { rmSync(scratch,{recursive:true,force:true}); }
