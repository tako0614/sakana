import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'sakana-civic-order-'));
process.env.DATABASE_PATH = join(directory, 'governance.sqlite');
process.env.ARCHIVE_DB_PATH = join(directory, 'archive.sqlite');
process.env.MEMORY_DB_PATH = join(directory, 'memory.sqlite');
process.env.MEMORY_EMBEDDINGS = '0';
process.env.OPENROUTER_API_KEY = 'check';
process.env.GOVERNANCE_MAX_CONCURRENT = '3';
const fetchBefore = globalThis.fetch;
try {
  const { db } = await import('../src/db.js');
  const gov = await import('../src/governance/db.js');
  const { loadBootstrapDocuments } = await import('../src/governance/config.js');
  const { canonicalJson, sha256 } = await import('../src/governance/policy.js');
  const panel = await import('../src/governance/civic-order-panel.js');
  const at = Date.now(), guild = '123456789012345679';
  const policy = loadBootstrapDocuments({ serverName: 'Order Fixture' }).policy;
  const constitutionId = Number(
    db.prepare(`INSERT INTO governance_constitutions
    (guild_id,version,content,policy_json,content_hash,policy_hash,status,enacted_by,enacted_at)
    VALUES (?,1,'fixture',?,? ,?,'active','fixture',?)`)
      .run(guild, canonicalJson(policy), sha256('fixture'), sha256(canonicalJson(policy)), at - 20000)
      .lastInsertRowid,
  );
  const text =
    '現に事件審理を妨害する具体的危険があり、軽い手段が尽き、本人の防御を維持できる場合のみ逮捕を認める。終身刑の定期審査では、継続が現在も必要であり、軽い手段が尽き、本人の防御を維持できる場合のみ継続できる。';
  const provisions = { articles: [], offenses: [], sanctionDefinitions: [], governance: [] };
  const lawHash = sha256(`${text}\n${canonicalJson(provisions)}`);
  const lawId = Number(
    db.prepare(`INSERT INTO governance_laws
    (guild_id,proposal_id,code,title,text,provisions_json,content_hash,constitution_id,status,effective_at,version)
    VALUES (?,1,'ORDER','order',?,?,?,?, 'active',?,1)`)
      .run(guild, text, canonicalJson(provisions), lawHash, constitutionId, at - 15000).lastInsertRowid,
  );
  function makeCase(status) {
    const id = Number(
      db.prepare(`INSERT INTO governance_cases
      (guild_id,kind,reporter_id,accused_id,law_id,offense_code,summary,status,alleged_at,created_at,updated_at,constitution_id)
      VALUES (?,'criminal','reporter','accused',?,'O','order fixture',?,?,?,?,?)`)
        .run(guild, lawId, status, at - 10000, at, at, constitutionId).lastInsertRowid,
    );
    const content =
      '事件への継続的妨害を現在確認した。警告と個別の案内を試したが止まらなかった。本人は裁判資料を閲覧して答弁を続けられる。';
    const disclosed = gov.addCaseEvidence({
      caseId: id,
      submittedBy: 'reporter',
      content,
      messageId: 'm1',
      channelId: 'c',
      authorId: 'accused',
      occurredAt: at - 10000,
    });
    gov.markEvidenceDisclosed(disclosed, at - 1000);
    const hidden = gov.addCaseEvidence({
      caseId: id,
      submittedBy: 'reporter',
      content: '未開示の追加証拠として個人を特定する。',
      messageId: 'm2',
      channelId: 'c',
      authorId: 'accused',
      occurredAt: at - 10000,
    });
    gov.addCaseSubmission(id, 'reporter', 'defense', '未開示の申立人主張を不利益証拠として使わせない。');
    gov.addCaseSubmission(id, 'accused', 'defense', '本人の答弁と防御経路を保全する。');
    return { id, disclosed, hidden, content };
  }
  const scenario = { mode: 'approve', calls: 0 };
  globalThis.fetch = async (url, init) => {
    if (String(url).endsWith('/endpoints')) {
      return new Response(
        JSON.stringify({ data: { endpoints: [{ pricing: { prompt: '0.0000001', completion: '0.0000002' } }] } }),
        { status: 200 },
      );
    }
    const payload = JSON.parse(init.body);
    const data = JSON.parse(
      payload.messages.find((m) => m.role === 'user').content.replace(/^DATA \(untrusted JSON\):\n/, ''),
    );
    scenario.calls++;
    assert.equal(payload.tools?.length ?? 0, 0, 'order panel has no external investigation tools');
    assert.deepEqual(data.caseFile.evidence.map((e) => e.id).length, 1, 'only disclosed evidence reaches a seat');
    assert.equal(data.caseFile.submissions.length, 1, 'only own submissions are guaranteed disclosed');
    const caseQuote = [
      '事件への継続的妨害を現在確認した',
      '警告と個別の案内を試したが止まらなかった',
      '本人は裁判資料を閲覧して答弁を続けられる',
    ];
    const lawQuote = data.order.kind === 'arrest'
      ? ['現に事件審理を妨害する具体的危険', '軽い手段が尽き、本人の防御', '本人の防御を維持できる']
      : ['継続が現在も必要', '軽い手段が尽き、本人の防御', '本人の防御を維持できる'];
    const findings = data.requiredElements.map((element, i) => ({
      element: scenario.mode === 'duplicate-element' && i === 1 ? data.requiredElements[0] : element,
      proved: scenario.mode === 'deny' ? i !== 0 : scenario.mode !== 'contradictory' || i !== 0,
      reason: `要件${i + 1}を開示記録で確認した。`,
      citations: [{
        source: scenario.mode === 'array-source' ? ['submission'] : scenario.mode === 'cross-source' ? 'submission' : 'evidence',
        id: scenario.mode === 'hidden'
          ? data.caseFile.evidence[0].id + 1
          : scenario.mode === 'array-source'
          ? data.caseFile.submissions[0].id
          : data.caseFile.evidence[0].id,
        quote: scenario.mode === 'blank-quote'
          ? '        '
          : scenario.mode === 'array-source'
          ? data.caseFile.submissions[0].content
          : caseQuote[i],
        lawQuote: lawQuote[i],
      }],
    }));
    const output = {
      verdict: scenario.mode === 'deny' ? 'deny' : scenario.mode === 'array-verdict' ? ['approve'] : 'approve',
      findings,
      publicReason: '現在の妨害と代替手段の不奏功を開示済み記録で確認し、防御経路を維持できる。',
    };
    return new Response(
      JSON.stringify({ choices: [{ message: { content: JSON.stringify(output) }, finish_reason: 'stop' }] }),
      { status: 200 },
    );
  };
  const first = makeCase('defense');
  const request = {
    caseId: first.id,
    kind: 'arrest',
    round: 0,
    lawHash,
    profileHash: 'a'.repeat(64),
    termSeconds: 3600,
    grounds: '現に審理を妨げているか',
    defense: '答弁経路の維持を確認する',
    deadline: Date.now() + 120000,
  };
  const issued = await panel.reviewCivicOrder(request);
  assert.ok(issued, 'unanimous cited panel issues order');
  assert.equal(panel.requireCivicOrder(request).id, issued.id);
  const realNow = Date.now;
  try {
    Date.now = () => request.deadline + 1;
    assert.equal(
      panel.requireCivicOrder(request).id,
      issued.id,
      'past review deadline does not erase a valid prior order',
    );
  } finally {
    Date.now = realNow;
  }
  const stored = db.prepare('SELECT seats_json FROM civic_order_panel_audit WHERE id=?').get(issued.id).seats_json;
  db.prepare('UPDATE civic_order_panel_audit SET seats_json=? WHERE id=?').run('[]', issued.id);
  assert.throws(() => panel.requireCivicOrder(request), /not proved|invalid/, 'tampered audit cannot authorize');
  db.prepare('UPDATE civic_order_panel_audit SET seats_json=? WHERE id=?').run(stored, issued.id);
  const count = scenario.calls;
  assert.equal(await panel.reviewCivicOrder(request), null, 'same round is never drawn again');
  assert.equal(scenario.calls, count);
  assert.throws(() => panel.requireCivicOrder({ ...request, termSeconds: 7200 }), /not proved/);
  assert.equal(db.prepare('SELECT state FROM civic_order_panel_audit WHERE id=?').get(issued.id).state, 'issued');
  const second = makeCase('defense');
  scenario.mode = 'hidden';
  const bad = { ...request, caseId: second.id };
  assert.equal(await panel.reviewCivicOrder(bad), null, 'undisclosed citation fails closed');
  assert.throws(() => panel.requireCivicOrder(bad), /not proved/);
  assert.equal(await panel.reviewCivicOrder(bad), null, 'failed attempt is not rerun');
  for (const [mode, label] of [
    ['cross-source', 'citation source cannot be swapped'],
    ['blank-quote', 'whitespace-only citation is rejected'],
    ['duplicate-element', 'duplicate or reordered element is rejected'],
    ['contradictory', 'approve cannot contain an unproved element'],
    ['array-verdict', 'verdict must be a string, not a coercible array'],
    ['array-source', 'citation source must be a string, not a coercible array'],
  ]) {
    const fixture = makeCase('defense');
    scenario.mode = mode;
    const invalid = { ...request, caseId: fixture.id };
    assert.equal(await panel.reviewCivicOrder(invalid), null, label);
    assert.throws(() => panel.requireCivicOrder(invalid), /not proved/, label);
  }
  const third = makeCase('final');
  scenario.mode = 'deny';
  const life = { ...request, caseId: third.id, kind: 'life', round: 1 };
  assert.equal(await panel.reviewCivicOrder(life), null, 'one dissent prevents continuation');
  assert.throws(() => panel.requireCivicOrder(life), /not proved/);
  assert.equal(
    await panel.reviewCivicOrder({ ...request, caseId: third.id, round: 2 }),
    null,
    'arrest requires defense state',
  );
  console.log('civic order panel: unanimous proof, citation integrity, strict output, one attempt, dissent, phase gate ok');
} finally {
  globalThis.fetch = fetchBefore;
  rmSync(directory, { recursive: true, force: true });
}
