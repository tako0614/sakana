import assert from 'node:assert/strict';

const {
  escapeHtml, formatDate, instrumentPath, matchesQuery, outlineBlocks,
  renderConstitution, renderLaw, renderList, renderMessage, sortInstruments, splitConstitution
} = await import('../worker/src/render.js');
const { validateInstrument } = await import('../worker/src/index.js');

const provisions = {
  articles: [
    { code: 'A1', text: '公開チャンネルで同じ文面を連続して投稿してはならない。' },
    { code: 'A2', text: '前条の適用は投稿の間隔が60秒未満の場合に限る。' }
  ],
  offenses: [{
    code: 'O1',
    title: '連続投稿',
    elements: ['短時間に同じ文面を投稿したこと'],
    sanctions: [{ type: 'timeout', maximumSeconds: 600 }],
    interimProtection: null,
    automaticTrigger: null
  }],
  sanctionDefinitions: [{
    code: 'R1', title: '発言速度制限', maximumDurationSeconds: 600,
    rules: [{ primitive: 'messages_per_window', maximum: 3, windowSeconds: 60 }]
  }]
};
const lawV2 = {
  type: 'law', instrument_id: '12', root_id: '11', code: 'LAW-2-R1', title: '連続投稿規制法',
  version: 2, status: 'active', publication_status: '現行法',
  text: '連続投稿を制限する。\n適用範囲を狭くした。',
  provisions_json: JSON.stringify(provisions), content_hash: 'hash-v2',
  effective_at: 1_700_100_000_000, ended_at: null, updated_at: 1_700_100_000_000
};
const lawV1 = {
  ...lawV2, instrument_id: '11', code: 'LAW-1-R1', version: 1, status: 'superseded',
  publication_status: '旧法', text: '連続投稿を制限する。', content_hash: 'hash-v1',
  effective_at: 1_700_000_000_000, ended_at: 1_700_100_000_000
};
const constitution = {
  type: 'constitution', instrument_id: '3', root_id: 'constitution', code: 'CONSTITUTION-V2',
  title: '憲法 v2', version: 2, status: 'active', publication_status: '現行憲法',
  text: '# Test憲法\n\n## 第一条（主権）\n\n1. 主権は構成員に属する。\n\n```governance-rules\n{"$schema":"sakana.governance-rules/v1"}\n```\n',
  provisions_json: null, content_hash: 'hash-c2',
  effective_at: 1_700_200_000_000, ended_at: null, updated_at: 1_700_200_000_000
};

// --- 表示の素材 -------------------------------------------------------------
assert.equal(escapeHtml('<script>alert(1)</script>'), '&lt;script&gt;alert(1)&lt;/script&gt;');
assert.equal(formatDate(1_700_000_000_000), '2023年11月15日', 'JSTの和暦風の日付で表示する');
assert.equal(formatDate(null), '-');
assert.equal(instrumentPath(lawV2), '/law/12');
assert.equal(instrumentPath(constitution), '/constitution/3');
assert.equal(instrumentPath({ ...lawV2, instrument_id: 'a/b' }), '/law/a%2Fb', '経路に使うIDはescapeする');

assert.deepEqual(
  sortInstruments([lawV1, constitution, lawV2]).map((row) => row.instrument_id),
  ['3', '12', '11'],
  '現行を先に、同じ状態なら新しい順に並べる'
);

assert.equal(matchesQuery(lawV2, ''), true);
assert.equal(matchesQuery(lawV2, '適用範囲'), true, '本文で探せる');
assert.equal(matchesQuery(lawV2, '連続投稿規制'), true, '題名で探せる');
assert.equal(matchesQuery(lawV2, '60秒未満'), true, '条文で探せる');
assert.equal(matchesQuery(lawV2, 'リンク'), false);

const split = splitConstitution(constitution.text);
assert.equal(split.prose.includes('```governance-rules'), false, '条文と実行規則を分ける');
assert.match(split.prose, /^# Test憲法/);
assert.match(split.rules, /sakana\.governance-rules\/v1/);
assert.deepEqual(splitConstitution('本文だけ'), { prose: '本文だけ', rules: null });
assert.deepEqual(outlineBlocks('# 見出し\n\n本文1\n本文2\n\n## 小見出し'), [
  { kind: 'heading', level: 1, text: '見出し' },
  { kind: 'paragraph', text: '本文1\n本文2' },
  { kind: 'heading', level: 2, text: '小見出し' }
]);

// --- 一覧 -------------------------------------------------------------------
const list = renderList({ guildId: '123', rows: [lawV2, constitution], query: '', history: false });
assert.match(list, /<title>法令集<\/title>/);
assert.match(list, /<a href="\/law\/12\?guild=123">連続投稿規制法<\/a>/, '一覧から詳細へ行ける');
assert.match(list, /<table class="laws">/, '一覧は表で並べる');
assert.match(list, /name="q"/, '検索はJS無しのGETフォームで動く');
assert.match(list, /法令名・本文・条文を検索/);
assert.match(list, /<a href="\/constitution\/3\?guild=123">/);
assert.match(list, /badge-ok">現行法/);
assert.match(list, /2件/);
assert.doesNotMatch(list, /連続投稿を制限する。\n適用範囲/, '一覧に全文は出さない');

const empty = renderList({ guildId: '123', rows: [], query: 'リンク', history: false });
assert.match(empty, /「リンク」に一致する法令はありません/);
assert.match(renderList({ guildId: '123', rows: [], query: '', history: false }), /まだ公開された法令はありません/);
assert.match(
  renderList({ guildId: '123', rows: [lawV2], query: '<img src=x onerror=alert(1)>', history: true }),
  /&lt;img src=x onerror=alert\(1\)&gt;/,
  '検索語もそのまま埋め込まない'
);

// --- 法令の詳細 -------------------------------------------------------------
const detail = renderLaw({ guildId: '123', row: lawV2, versions: [lawV1, lawV2] });
assert.match(detail, /<h1>連続投稿規制法/, '開いている法令をヘッダにも出す');
assert.match(detail, /class="law-title">連続投稿規制法<\/h2>/);
assert.match(detail, /<h2 class="section" id="articles">条文<\/h2>/);
assert.match(detail, /id="a-A1"/, '条文にアンカーを振る');
assert.match(detail, /href="#a-A2"/, '目次から条文へ飛べる');
assert.match(detail, /違反と処分<\/h2>/);
assert.match(detail, /発言停止　上限 10分/, '処分の上限を人が読める形にする');
assert.match(detail, /機能制限の定義<\/h2>/);
assert.match(detail, /<h2>沿革<\/h2>/, '沿革のパネルを出す');
assert.match(detail, /href="\/law\/11\?guild=123">第1版/, '沿革から旧版へ行ける');
assert.match(detail, /本文hash: hash-v2/);
assert.doesNotMatch(detail, /現行版を見る/, '現行版に旧版の案内は出さない');

const oldDetail = renderLaw({ guildId: '123', row: lawV1, versions: [lawV1, lawV2] });
assert.match(oldDetail, /これは過去の版です。<a href="\/law\/12\?guild=123">現行版（第2版）を見る/);

const bare = renderLaw({ guildId: '123', row: { ...lawV2, provisions_json: null }, versions: [] });
assert.doesNotMatch(bare, /id="articles">条文/, '執行定義が無い法令でも本文だけで表示する');
assert.doesNotMatch(bare, /<h2>沿革<\/h2>/, '版が1つも無ければ沿革のパネルを出さない');
assert.match(
  renderLaw({ guildId: '123', row: { ...lawV2, text: '<script>x</script>' }, versions: [] }),
  /&lt;script&gt;x&lt;\/script&gt;/,
  '法令本文をHTMLとして解釈しない'
);
assert.doesNotMatch(
  renderLaw({ guildId: '123', row: { ...lawV2, provisions_json: '{壊れたJSON' }, versions: [] }),
  /id="articles">条文/,
  '壊れた執行定義でも画面を落とさない'
);
assert.match(
  renderLaw({ guildId: '123', row: lawV1, versions: [lawV1] }),
  /この法令は旧法です。執行されません/,
  '現行でない法令はその旨を出す'
);

// --- 憲法 -------------------------------------------------------------------
const constitutionPage = renderConstitution({ guildId: '123', row: constitution, versions: [constitution] });
assert.match(constitutionPage, /第一条（主権）/);
assert.match(constitutionPage, /実行規則<\/h2>/);
assert.match(constitutionPage, /<details class="rules">/, '実行規則は畳んで置く');
assert.doesNotMatch(constitutionPage, /```governance-rules/, '条文側にfenceを残さない');

assert.match(renderMessage({ guildId: '123', title: 'x', message: '公開されていません。' }), /公開されていません。/);

// --- 押し込みの受け口 -------------------------------------------------------
const payload = {
  guildId: '123', type: 'law', instrumentId: '12', rootId: '11', code: 'LAW-2-R1',
  title: '連続投稿規制法', version: 2, status: 'active', publicationStatus: '現行法',
  text: '本文', provisions, contentHash: 'hash-v2', effectiveAt: 1, endedAt: null
};
assert.equal(validateInstrument(payload).rootId, '11');
const { rootId: _dropped, ...withoutRoot } = payload;
assert.equal(validateInstrument(withoutRoot).rootId, '12',
  'rootIdを送らない旧botの押し込みは、その版を系列の起点として扱う');
assert.throws(() => validateInstrument({ ...payload, extra: 1 }), /未対応の項目があります/);
assert.throws(() => validateInstrument({ ...payload, type: 'memo' }), /type が不正です/);

console.log('check-lawsite: ok');

// The law owns the operative institutions and procedures; readers must see them.
const { readFileSync } = await import('node:fs');
const organization = JSON.parse(readFileSync(new URL('../governance/founding-laws/organization.json', import.meta.url), 'utf8'));
const organizationHtml = renderLaw({ guildId: '123', row: { ...lawV2, title: organization.title, text: organization.text, provisions_json: JSON.stringify(organization.provisions) } });
assert.match(organizationHtml, /統治機関・手続・投票と承認/);
assert.match(organizationHtml, /人間の公開投票/);
assert.match(organizationHtml, /人間の執行承認/);
assert.match(organizationHtml, /12時間/);
assert.match(organizationHtml, /執行を取りやめる拒否票数/);
const hostileDefinitions = structuredClone(organization.provisions);
hostileDefinitions.governance[0].value.name = '<script>alert(1)</script>';
const escapedGovernance = renderLaw({ guildId:'123', row:{...lawV2,provisions_json:JSON.stringify(hostileDefinitions)} });
assert.doesNotMatch(escapedGovernance, /<script>alert/);
assert.match(escapedGovernance, /&lt;script&gt;/);

const { validatedNames, default: worker } = await import('../worker/src/index.js');
const { displayText } = await import('../worker/src/render.js');
const roleId = '1255803402898898964', channelId = '1437420093259907175', server = '1255359848644608035';
const names = { [roleId]: {kind:'role',name:'Observer'}, [channelId]: {kind:'channel',name:'雑談<&>'} };
assert.deepEqual(validatedNames({guildId:server,names}),names);
assert.equal(validatedNames({guildId:server,names:{bad:{kind:'role',name:'x'}}}),null);
assert.equal(displayText('<@&'+roleId+'> / '+roleId+' / <#'+channelId+'>',names),'@Observer / @Observer / #雑談<&>');
assert.equal(displayText('<@&'+channelId+'>',names),'［参照できないロール］');
assert.equal(displayText('<#'+channelId+'>',{}),'［参照できないチャンネル］');
const sample = {...lawV2,text:'対象 <#'+channelId+'>',provisions_json:JSON.stringify({articles:[{code:'A1',text:'ロール '+roleId}]})};
const readable=renderLaw({guildId:server,row:sample,names});
assert.match(readable,/対象 #雑談&lt;&amp;&gt;/);
assert.match(readable,/ロール @Observer/);
assert.ok(sample.text.includes(channelId));
assert.match(renderConstitution({guildId:server,row:{...constitution,text:'対象 <@&'+roleId+'>'},names}),/対象 @Observer/);
const unauthorized = await worker.fetch(new Request('https://example.com/v1/law-names',{method:'POST'}),{});
assert.equal(unauthorized.status,401);
console.log('law name rendering, escaping, unknown references and authorization passed');
const {createD1}=await import('../worker/test/d1-shim.ts');
const env={LAWS:createD1(),GOVERNANCE_LAW_API_TOKEN:'fixture'};
const post=(path,body)=>worker.fetch(new Request('https://example.com/v1/'+path,{method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify(body)}),env);
const get=path=>worker.fetch(new Request('https://example.com/'+path),env);
try {
  assert.equal((await post('instruments',{...payload,guildId:server,text:sample.text})).status,200);
  assert.equal((await post('law-names',{guildId:server,names})).status,200);
  assert.match(await (await get('law/12?guild='+server)).text(),/対象 #雑談&lt;&amp;&gt;/);
  assert.match(await (await get('?q=雑談&guild='+server)).text(),/連続投稿規制法/);
  assert.equal((await (await get('v1/laws/LAW-2-R1?guild='+server)).json()).text,sample.text);
  assert.equal((await post('law-names',{guildId:server,names:{}})).status,200);
  assert.doesNotMatch(await (await get('law/12?guild='+server)).text(),/雑談/);

  // Test unified Web governance portal endpoints (/v1/bills, /bills, /bill/:id, /v1/cases, /cases, /case/:id)
  const billPost = await post('bills', {
    guildId: server, billId: 7, kind: 'enact', targetStatuteId: null,
    title: 'テスト<script>法案', summary: '要約テキスト', rationale: '理由テキスト',
    status: 'ballot', revision: 1,
    spec: { version: 3, code: 'TEST-LAW', title: 'テスト法案', summary: '要約', articles: [], offense: { code: 'T1', title: '行為', elements: ['要件1'], exceptions: ['例外1'], guidance: '案内', deleteOnViolation: true, emergencyDelete: true, sanctions: [{ kind: 'timeout', durationSeconds: 3600, deleteMessage: true }] } },
    renderedText: '第一条　テスト条文',
    reviews: [{ seat: 1, lens: 'textual: 文言', verdict: 'approve', reasons: ['合憲です'], boundaryCheck: { positiveCases: ['違反例'], innocentCases: ['無害例'] } }],
    threadId: '111111111111111111', ballotMessageId: '222222222222222222',
    deliberationEndsAt: null, ballotEndsAt: 1_800_000_000_000,
    rosterCount: 30, approvals: 2, vetoes: 0, enactedStatuteId: null,
    contentHash: 'bill-hash-7', createdAt: 1_799_900_000_000, updatedAt: 1_799_950_000_000
  });
  assert.equal(billPost.status, 200);
  const billsHtml = await (await get('bills?guild=' + server)).text();
  assert.match(billsHtml, /テスト&lt;script&gt;法案/);
  assert.match(billsHtml, /賛成 2 \/ 拒否 0/);
  const billDetailHtml = await (await get('bill/7?guild=' + server)).text();
  assert.match(billDetailHtml, /対象となる行為/);
  assert.match(billDetailHtml, /タイムアウト（発言・リアクション停止）（上限 1時間）＋該当投稿の削除/);
  assert.match(billDetailHtml, /違反確定時は該当投稿を自動削除/);
  assert.match(billDetailHtml, /過半数合意確信度 87\.5%/);
  assert.match(billDetailHtml, /独立3席 適合性・境界審査の記録/);
  assert.match(billDetailHtml, /合憲です/);
  assert.match(billDetailHtml, /法的助言・公的判断ではありません/);

  const casePost = await post('cases', {
    guildId: server, caseId: 3, kind: 'criminal', status: 'finalized',
    statuteId: 12, statuteTitle: '連続投稿規制法', summary: '連投事案の審査',
    chosenSanction: { kind: 'reprimand', durationSeconds: null },
    verdicts: [{ seat: 1, stage: 'trial', verdict: 'responsible', sanction: { kind: 'reprimand', durationSeconds: null }, reasons: ['客観記録を確認'] }],
    threadId: '333333333333333333', stageEndsAt: null, finalizedAt: 1_799_960_000_000,
    contentHash: 'case-hash-3', createdAt: 1_799_900_000_000, updatedAt: 1_799_960_000_000
  });
  assert.equal(casePost.status, 200);
  const casesHtml = await (await get('cases?guild=' + server)).text();
  assert.match(casesHtml, /審査案件 #3/);
  const caseDetailHtml = await (await get('case/3?guild=' + server)).text();
  assert.match(caseDetailHtml, /客観記録を確認/);
  assert.match(caseDetailHtml, /規約違反あり（注意（記録のみ））/);
  assert.doesNotMatch(caseDetailHtml, /333333333333333333/, 'Private violation review must NEVER expose thread links on public Web');

  // Test living governance documents (/v1/charter, /v1/dossiers, /v1/precedents, /whitepaper, /dossiers, /precedents, DELETE redaction)
  assert.equal((await post('charter', {
    guildId: server, version: 1, title: 'コミュニティ運用方針・白書',
    body: '## 1. 原則\n現実の日本法が最優先です。<script>x</script>',
    contentHash: 'charter-hash-1', updatedAt: 1_799_970_000_000
  })).status, 200);
  assert.equal((await post('dossiers', {
    guildId: server, topicKey: 'legal-vs-speech', title: '現実法と表現の自由<img src=x>', status: 'open',
    background: '運営責任と自由のバランス', proPoints: ['違法行為の即時対処'], conPoints: ['過度な萎縮の回避'],
    history: [{ at: 1_799_970_000_000, note: '論点整理を開始' }], assessment: '継続検討中', observationCount: 3,
    contentHash: 'dos-hash-1', createdAt: 1_799_900_000_000, updatedAt: 1_799_970_000_000
  })).status, 200);
  assert.equal((await post('precedents', {
    guildId: server, precedentId: 1, statuteId: 12, caseId: 3,
    title: '連続投稿規制法 — 規約違反あり', outcome: '規約違反あり（措置確定）',
    violationPattern: '短時間の機械的連投', protectedBoundary: '通常の分割投稿は対象外',
    takeaway: '客観記録と例外を照合する', contentHash: 'prec-hash-1', createdAt: 1_799_970_000_000
  })).status, 200);

  const wpHtml = await (await get('whitepaper?guild=' + server)).text();
  assert.match(wpHtml, /コミュニティ運用方針・白書/);
  assert.match(wpHtml, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.match(wpHtml, /現実の日本法・Discord利用規約/);
  const dosHtml = await (await get('dossiers?guild=' + server)).text();
  assert.match(dosHtml, /現実法と表現の自由&lt;img src=x&gt;/);
  assert.match(dosHtml, /違法行為の即時対処/);
  const precHtml = await (await get('precedents?guild=' + server)).text();
  assert.match(precHtml, /通常の分割投稿は対象外/);

  const delRes = await worker.fetch(new Request('https://example.com/v1/dossiers/legal-vs-speech?guild=' + server, {
    method: 'DELETE', headers: { authorization: 'Bearer fixture' }
  }), env);
  assert.equal(delRes.status, 200);
  assert.doesNotMatch(await (await get('dossiers?guild=' + server)).text(), /運営責任と自由のバランス/);
} finally {env.LAWS.raw.close();}

const articleText='第一条（広告）　テスト本文。';
const versioned={...lawV2,content_hash:'f2584c2febce90cc2990c727d24d95185c7988e7290a9c64b8a1569565e02769',code:'AK-PROMOTION',text:articleText,
  provisions_json:JSON.stringify({articles:[{code:'A1',text:articleText}],offenses:[{civic:{},sanctions:[]}]})};
const page=renderLaw({guildId:server,row:versioned});
assert.match(page,/この法律の要点/);
assert.match(page,/広告を出す場所/);
assert.doesNotMatch(page,/class="lede"|id="offenses"/);
assert.match(page,/原文と照合用データ/);
for(const patch of [{status:'superseded'},{content_hash:'amended'},{text:'別の規定'}])
  assert.doesNotMatch(renderLaw({guildId:server,row:{...versioned,...patch}}),/この法律の要点/);
