import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const scratch = mkdtempSync(join(process.env.TMPDIR ?? '/root/dev/tmp', 'sakana-akagumi-laws-'));
process.env.DATABASE_PATH = join(scratch, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';

try {
  const { akagumiDocuments } = await import('../src/governance/akagumi-laws.ts');
  const { compileConstitution } = await import('../src/governance/rules.ts');
  const { draftCivicArticle, hasCivicPardonAuthority, validateCivicPenalLaw } = await import('../src/governance/civic-sentencing.ts');
  const db = await import('../src/governance/db.ts');
  const docs = akagumiDocuments();

  assert.match(docs.constitution, /^# Akagumi Studio 憲法/m);
  assert.match(docs.constitution, /主権は、サーバー所有者に属する/);
  assert.match(docs.constitution, /現実かつ具体的な危害が証拠で示された場合に限る/);
  assert.match(docs.constitution, /単なる不快感や運営者への批判では制限できない/);
  assert.match(docs.constitution, /直接的なprompt injection投稿の削除は、違反した当該投稿一つだけ/);
  const compiledBootstrap = compileConstitution({ content: docs.constitution, laws: docs.laws });
  assert.equal(compiledBootstrap.rules.parliament.civic.voteMode, 'observer');
  assert.equal(compiledBootstrap.rules.parliament.civic.observerRoleId, '1255803402898898964');
  assert.equal(docs.laws.length, 6);

  const lawByCode = new Map(docs.laws.map((law) => [law.code, law]));
  for (const code of ['AK-SHARING', 'AK-PROMOTION', 'AK-PUBLICATION', 'AK-SAFETY', 'AK-INTEGRITY']) {
    assert.ok(lawByCode.has(code), `${code} must be a separate law`);
  }
  const organization = lawByCode.get('GOVERNANCE-ORGANIZATION');
  assert.match(organization.provisions.articles.find((article) => article.code === 'A6').text,
    /Botのみが立法相談スレッドを開始し.*誰もスレッド内で自由に意見を投稿/);

  const sharing = lawByCode.get('AK-SHARING');
  const promotion = lawByCode.get('AK-PROMOTION');
  const publication = lawByCode.get('AK-PUBLICATION');
  const safety = lawByCode.get('AK-SAFETY');
  const integrity = lawByCode.get('AK-INTEGRITY');
  for (const law of [sharing, promotion, safety]) {
    assert.equal(law.provisions.offenses.length, 1);
    assert.equal(law.provisions.offenses[0].sanctions.length, 0);
    assert.deepEqual(law.provisions.offenses[0].civic.options, [{ kind: 'reprimand' }]);
    assert.equal(law.provisions.articles[0].text, draftCivicArticle(law.provisions.offenses[0]).text);
    assert.equal(law.text, law.provisions.articles[0].text);
    assert.doesNotThrow(() => validateCivicPenalLaw(law, {
      judiciary: { allowedSanctions: docs.policy.judiciary.allowedSanctions },
      bindings: [],
    }));
    assert.match(law.text, /裁判所は本人に弁明の機会を与え/);
  }
  assert.match(sharing.text, /このサーバーを拠点に、具体的な攻撃を呼びかけたり、手配・指揮したりしてはならない/);
  assert.match(sharing.text, /弁明の機会/);
  assert.match(sharing.provisions.offenses[0].civic.guidance, /技術解説、正当な研究、被害相談/);
  assert.match(promotion.text, /広告は「リンク共有」だけに掲載できる。自作の記事やプログラムを紹介するだけなら広告には当たらない/);
  assert.match(publication.text, /第一条（コード被害の相談）/);
  assert.match(publication.text, /サーバー内外を問わず/);
  assert.match(publication.text, /自作の記事・プログラムの共有/);
  assert.match(publication.text, /通常のメンション及び友人の招待は自由/);
  assert.match(publication.text, /自作物の共有だけを宣伝として扱わない/);
  assert.match(publication.text, /<#1269637837041565769>/);
  assert.match(safety.title, /薬物乱用防止法/);
  assert.match(safety.text, /本法の公示及び施行後/);
  assert.match(safety.text, /本人自身の公開投稿により具体的に示されている/);
  assert.match(safety.text, /冗談、風聞、過去の体験談、適正な服薬、救助要請又は相談だけ/);
  assert.doesNotMatch(safety.text, /終身刑/);
  assert.doesNotMatch(safety.text, /BAN/i);
  assert.doesNotMatch(safety.text, /<@[!&]?\d{17,20}>/);
  assert.equal(integrity.provisions.offenses[0].code, 'AK-INTEGRITY');
  assert.equal(createHash('sha256').update(integrity.text).digest('hex'),
    'd5357d452eed0c941d649ab0ea5f166145ddde5e85ba2b3923c87a4ec82d4d3d');
  assert.ok(hasCivicPardonAuthority(lawByCode.get('GOVERNANCE-ORGANIZATION')));
  assert.match(integrity.text, /相談・提案チャンネル.*prompt injection/);
  assert.match(integrity.text, /違反した当該投稿だけ/);
  assert.match(integrity.text, /直ちにその投稿を削除して本人に戒告/);
  assert.match(integrity.text, /本人は削除または戒告について裁判所に異議/);
  assert.match(integrity.text, /引用、批判、分析、説明または正当な議論は、それ自体でI1違反としない/);
  assert.match(integrity.text, /有期の長期拘禁または終身刑は事前の裁判/);
  assert.match(integrity.text, /法律で定める短い上限内の逮捕・拘留/);

  const liveLifeBinding = { kind: 'life', profileHash: 'a'.repeat(64), scopeChannelIds: ['1255360716991369286'] };
  const boundSafety = akagumiDocuments(liveLifeBinding).laws.find((law) => law.code === 'AK-SAFETY');
  const {validateDraft} = await import('../src/governance/llm.ts');
  const {code: _, ...raw} = boundSafety;
  const copy = {title:raw.title,summary:raw.summary,text:'第一条（適用範囲）',provisions:structuredClone(raw.provisions)};
  copy.provisions.articles[0].text=copy.text;
  const validate = draft => validateDraft(draft,compiledBootstrap.policy,new Set(),boundSafety);
  assert.doesNotThrow(()=>validate(copy));
  const different=structuredClone(copy);
  different.provisions.offenses[0].civic.scopeChannelIds=['33333333333333333'];
  assert.throws(()=>validate(different),/snowflake/);
  assert.throws(()=>validate({...copy,summary:'指定 1255360716991369286'}),/snowflake/);
  assert.throws(()=>validate({...copy,text:boundSafety.text}),/snowflake/);
  assert.match(boundSafety.text, /終身刑/);
  assert.match(boundSafety.text, /<#1255360716991369286>/); // scope comes from the supplied binding.
  assert.match(boundSafety.text, /全員一致/);
  assert.match(boundSafety.text, /終身刑に期限と定期審査はない/);

  for (const law of docs.laws) {
    for (const article of law.provisions.articles ?? []) {
      if (law.provisions.offenses?.some((offense) => offense.civic)) {
        assert.equal(law.text, article.text, `${law.code}.${article.code}`);
      } else if (law.code === 'AK-PUBLICATION') {
        assert.ok(law.text.split('\n').includes(article.text), `${law.code}.${article.code}`);
      } else {
        assert.ok(law.text.split('\n').includes(`${article.code} ${article.text}`), `${law.code}.${article.code}`);
      }
    }
  }
  const {plainAmendment}=await import('../src/governance/plain-law.ts');
  const {assertCivicPenaltyCompatibility}=await import('../src/governance/civic-penalties.ts');
  const rewrite=plainAmendment(integrity);
  assert.ok(rewrite && rewrite.text.length<integrity.text.length);
  assert.deepEqual(rewrite.provisions.offenses,integrity.provisions.offenses);
  assert.equal(plainAmendment({...integrity,text:integrity.text+'追記'}),null);
  const ctx={guildId:'1255359848644608035',bindings:[],judiciary:docs.policy.judiciary};
  assert.doesNotThrow(()=>assertCivicPenaltyCompatibility(rewrite,integrity,ctx));
  assert.throws(()=>assertCivicPenaltyCompatibility({...rewrite,text:rewrite.text+'追記'},integrity,ctx));
  assert.ok(compiledBootstrap.policy);

  const guildId = '1255359848644608035';
  const bootstrapped = db.bootstrapGovernanceGuild({
    guildId,
    enactedBy: '1255359848644608036',
    trustedRoleId: '',
    appealRoleId: '1255359848644608037',
    legislatureRoleId: '1255359848644608038',
    judiciaryRoleId: '1255359848644608039',
    enforcementMode: 'shadow',
    parliamentForumId: '1255359848644608040',
    courtForumId: '1255359848644608041',
    courtChatChannelId: '1255359848644608042',
    statuteForumId: '1255359848644608043',
    constitution: docs.constitution,
    policy: docs.policy,
    laws: docs.laws,
  });
  const activeGuild = db.getGovernanceGuild(guildId);
  assert.equal(activeGuild.status, 'active');
  const activeConstitution = db.getConstitution(activeGuild.active_constitution_id);
  assert.equal(activeConstitution.status, 'active');
  assert.equal(activeConstitution.rules.parliament.civic.voteMode, 'observer');
  assert.equal(activeConstitution.rules.parliament.civic.observerRoleId, '1255803402898898964');
  assert.equal(bootstrapped.constitution.id, activeConstitution.id);
  const storedLaws = db.listLaws(guildId, { activeOnly: true, limit: 20 });
  assert.equal(storedLaws.length, 6);
  const storedIntegrity = storedLaws.find((law) => law.code === 'AK-INTEGRITY');
  assert.equal(storedIntegrity.status, 'active');
  assert.equal(storedIntegrity.provisions.offenses[0].code, 'AK-INTEGRITY');
  for (const law of storedLaws) {
    const publishedAt = Date.now() + 1;
    const published = db.recordLawPromulgation({
      guildId,
      lawId: law.id,
      contentHash: law.content_hash,
      forumThreadId: `thread-${law.id}`,
      forumMessageId: `message-${law.id}`,
      publishedAt,
    });
    assert.equal(published.status, 'active');
    assert.equal(db.civicLawAtTime(guildId, law.id, publishedAt)?.content_hash, law.content_hash);
  }
  console.log('Akagumi statutes compile, bootstrap active, and publication readback passes');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
