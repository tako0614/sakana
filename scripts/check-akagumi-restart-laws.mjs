import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const scratch = mkdtempSync(join(process.env.TMPDIR ?? '/root/dev/tmp', 'sakana-akagumi-restart-'));
process.env.DATABASE_PATH = join(scratch, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(scratch, 'archive.sqlite');
process.env.OPENROUTER_API_KEY = 'check';
process.env.MEMORY_EMBEDDINGS = '0';

try {
  const { akagumiDocuments, akagumiRestartDocuments } = await import('../src/governance/akagumi-laws.ts');
  const { compileConstitution } = await import('../src/governance/rules.ts');
  const { draftCivicArticle, validateCivicPenalLaw } = await import('../src/governance/civic-sentencing.ts');
  const { plainAmendment } = await import('../src/governance/plain-law.ts');
  const binding = { kind: 'life', profileHash: 'a'.repeat(64), scopeChannelIds: ['1255360716991369286'] };
  const original = akagumiDocuments(binding);
  const docs = akagumiRestartDocuments(binding);
  assert.equal(docs.laws.length, 6);
  assert.equal(docs.constitution, original.constitution, 'the existing constitutional principles remain intact');
  const compiled = compileConstitution({ content: docs.constitution, laws: docs.laws });
  assert.ok(compiled.policy);
  assert.equal(compiled.rules.parliament.civic.voteMode, 'observer');
  assert.equal(compiled.rules.parliament.civic.observerRoleId, '1255803402898898964');

  const byCode = new Map(docs.laws.map((law) => [law.code, law]));
  for (const code of ['GOVERNANCE-ORGANIZATION', 'AK-SHARING', 'AK-PROMOTION', 'AK-PUBLICATION', 'AK-SAFETY', 'AK-INTEGRITY']) {
    assert.ok(byCode.has(code), `${code} remains a separate law`);
    assert.ok(byCode.get(code).summary.length <= 100, `${code} has a concise member-facing summary`);
  }
  const originalByCode = new Map(original.laws.map((law) => [law.code, law]));
  for (const law of docs.laws) {
    const prior = originalByCode.get(law.code);
    assert.deepEqual(law.provisions.offenses ?? [], prior.provisions.offenses ?? [],
      `${law.code} keeps the existing offense definitions and penalty options`);
  }
  const appliedAmendments = [];
  for (const code of ['AK-SHARING', 'AK-PROMOTION', 'AK-PUBLICATION', 'AK-INTEGRITY']) {
    const expected = plainAmendment(originalByCode.get(code));
    if (!expected) continue;
    appliedAmendments.push(code);
    assert.deepEqual(byCode.get(code).provisions, expected.provisions, `${code} applies its exact amendment`);
    assert.equal(byCode.get(code).text, expected.text, `${code} text matches its definition`);
  }
  assert.deepEqual(appliedAmendments.sort(), ['AK-INTEGRITY', 'AK-PUBLICATION']);

  const organization = byCode.get('GOVERNANCE-ORGANIZATION');
  const articleA5 = organization.provisions.articles.find((article) => article.code === 'A5');
  assert.match(articleA5.text, /問題の調査と法案の検討は分ける/);
  assert.match(articleA5.text, /現行法、公開記録、相談、確定した裁判/);
  assert.match(articleA5.text, /現状維持、案内、改正、新設/);
  assert.match(articleA5.text, /提案も見送りも、最初の結論を伏せて別に検証/);
  assert.match(articleA5.text, /経過観察/);
  assert.match(articleA5.text, /案を退けても問題は再点検/);
  assert.match(articleA5.text, /施行後は効果と副作用/);
  const a6=organization.provisions.articles.find(x=>x.code==='A6').text;
  assert.match(a6,/毎朝9時.*直近7日.*1時間ごと.*1件.*2件.*3件/);
  assert.match(a6,/返信数と議題数は制限せず.*24時間.*48時間.*同時に5案.*observer.*最低12時間/);
  assert.match(a6,/反対が賛成を上回ったときだけ拒否.*同数・棄権のみ・無投票なら進める/);
  assert.equal(organization.text.split('\n').filter((line) => line === `A5 ${articleA5.text}`).length, 1);
  const parliament = organization.provisions.governance.find((entry) => entry.kind === 'regulation' && entry.key === 'parliament');
  assert.equal(parliament.value.standingReview, true);

  const safety = byCode.get('AK-SAFETY');
  const offense = safety.provisions.offenses[0];
  assert.deepEqual(offense.civic.options.map((option) => option.kind), ['reprimand', 'life']);
  assert.match(safety.text, /戒告/);
  assert.match(safety.text, /終身刑/);
  assert.match(safety.text, /全員一致/);
  assert.match(safety.text, /恩赦/);
  assert.doesNotThrow(() => validateCivicPenalLaw(safety, {
    judiciary: { allowedSanctions: docs.policy.judiciary.allowedSanctions,
      maximumRestrictionSeconds: docs.policy.judiciary.maximumRestrictionSeconds },
    bindings: [binding], threeLevels: true, permanentLife: true,
  }));
  for (const law of docs.laws) {
    for (const article of law.provisions.articles ?? []) {
      const included = law.provisions.offenses?.some((entry) => entry.civic)
        ? law.text === article.text
        : law.code === 'AK-PUBLICATION' || law.code === 'AK-INTEGRITY'
          ? law.text === law.provisions.articles.map((item) => item.text).join('\n')
          : law.text.split('\n').includes(`${article.code} ${article.text}`);
      assert.ok(included, `${law.code}.${article.code} matches law text`);
    }
  }
  console.log('check-akagumi-restart-laws: ok');
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
