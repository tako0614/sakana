// 回答の見た目にかかわる2点を固定する。
//
//   1. 引用が本文に生 URL を混ぜないこと (88文字の URL が1文ごとに挟まると読めない)
//   2. system プロンプトが1文字も可変でないこと (可変にすると 5.5KB が毎回キャッシュ外)
//
// どちらも壊れても例外は出ず、静かに読みにくさと費用になるだけなので門を置く。

import { browserToolDefinition } from '../engines/vex-bot/agent/browser.js';
import { RefTable, expandCitations, fromArchiveRow, fromRawMessage, stripTrailingSubtext } from '../engines/vex-bot/agent/format.js';
import * as formatModule from '../engines/vex-bot/agent/format.js';
import { buildSystemPrompt, buildUserContent, currentVexReplyPolicy, setVexLawPolicyProvider } from '../engines/vex-bot/agent/prompt.js';

function fail(message) {
  throw new Error(message);
}

// --- 引用 ---

function tableOf(count) {
  const refs = new RefTable();
  for (let i = 1; i <= count; i += 1) {
    refs.add({ messageId: `10000000000000000${i}`, channelId: 'c1', guildId: 'g1' });
  }
  return refs;
}

const msgUrl = (i) => `https://discord.com/channels/g1/c1/10000000000000000${i}`;
const link = (no, url) => `[${no}](<${url}>)`;

{
  // 出典は文の終わりに小さなリンクとして置く (番号 [1] は本文から消え、生の URL も末尾の一覧も出ない)
  const refs = tableOf(3);
  const out = expandCitations('4月に書いてる [1]。7月には通してる [2]。', refs);
  if (out !== `4月に書いてる${link('①', msgUrl(1))}。7月には通してる${link('②', msgUrl(2))}。`) fail(`文中のリンクになっていない: ${JSON.stringify(out)}`);
  if (/\[\d+\]/.test(out)) fail(`本文に番号が残っている: ${out}`);
  if (out.includes('-#')) fail(`ラベルが無ければ末尾は足さない: ${out}`);
  // URL は <> で囲む (Discord にプレビューを出させない)
  if (out.replace(/\]\(<[^>]+>\)/g, '').includes('discord.com')) fail(`生の URL が本文に出ている: ${out}`);
  // 引用していない3件目は出ない
  if (out.includes(msgUrl(3))) fail(`引用していない URL が出ている: ${out}`);
}

{
  // 番号は本文での初出順 (refs の登録順ではない)
  const out = expandCitations('まず [3]、次に [1]。', tableOf(3));
  if (out !== `まず${link('①', msgUrl(3))}、次に${link('②', msgUrl(1))}。`) fail(`初出順になっていない: ${JSON.stringify(out)}`);
}

{
  // 同じ出典は、何度書いても同じ番号
  const out = expandCitations('[1] と書いて、また [1]。', tableOf(1));
  if (out !== `${link('①', msgUrl(1))} と書いて、また${link('①', msgUrl(1))}。`.replace(/^(\S+) と/, '$1 と')) {
    // 行頭の引用は前に空白が無いので、そのまま置く
    if (out !== `${link('①', msgUrl(1))} と書いて、また${link('①', msgUrl(1))}。`) fail(`同じ出典は同じ番号: ${JSON.stringify(out)}`);
  }
}

{
  // 20 を超えたら丸数字ではなく普通の数字
  const refs = tableOf(22);
  const text = Array.from({ length: 22 }, (_, i) => `文${i + 1} [${i + 1}]。`).join('');
  const out = expandCitations(text, refs);
  if (!out.includes('[⑳](<') || !out.includes('[21](<') || !out.includes('[22](<')) fail(`21 以降は数字: ${out.slice(-160)}`);
}

{
  // 引けない番号は触らない。無条件に消していたら `[2024] の話ね` が `の話ね` になった
  const out = expandCitations('よく分からん [99]。', tableOf(2));
  if (!out.includes('[99]')) fail(`引けない番号は残す: ${out}`);

  const year = expandCitations('[2024] の話ね', tableOf(2));
  if (year !== '[2024] の話ね') fail(`数字の括弧を引用と誤らない: ${JSON.stringify(year)}`);
}

{
  // 記憶の出来事の番号 [e3214] も文中の出典リンクになる。実在する出来事だけ (最初の3件まで)
  const known = new Set([3214, 11489, 5]);
  const episodeUrl = (id) => (known.has(id) ? `https://wiki.test/1/e/${id}` : null);
  const opts = { episodeUrl };
  const refs = tableOf(2);
  const ep = (id) => `https://wiki.test/1/e/${id}`;

  const one = expandCitations('「近所の子供攫うぞ」— 煽り口の定番 [e3214]。', refs, opts);
  if (one !== `「近所の子供攫うぞ」— 煽り口の定番${link('①', ep(3214))}。`) fail(`[e3214] は文中のリンクにする: ${JSON.stringify(one)}`);

  // 空白の前に置いた番号は、空白ごと消えてリンクが直前の語に付く (A[①] B[②][③] C[①]。ではなく、元の空白は残る)
  const many = expandCitations('A [e3214] B [e11489, e5] C [e3214]。', refs, opts);
  const wantMany = `A${link('①', ep(3214))} B${link('②', ep(11489))}${link('③', ep(5))} C${link('①', ep(3214))}。`;
  if (many.replace(/ /g, '') !== wantMany.replace(/ /g, '')) fail(`複数・重複: ${JSON.stringify(many)}`);

  const capped = expandCitations('x [e3214][e11489][e5][e3214]', refs, { episodeUrl: (id) => `https://wiki.test/1/e/${id}` });
  const distinct = new Set(capped.match(/https:\/\/wiki\.test\/1\/e\/\d+/g) ?? []);
  if (distinct.size !== 3) fail(`出来事のリンクは3件まで: ${JSON.stringify(capped)}`);

  // 実在しない番号 (作り話)・サイトが無いとき・失敗したときは、消すだけ (リンク切れを作らない)
  const ghost = expandCitations('ほんとだよ [e99999]。', refs, opts);
  if (ghost !== 'ほんとだよ。') fail(`実在しない出来事は消すだけ: ${JSON.stringify(ghost)}`);
  const none = expandCitations('定番 [e3214]。', refs);
  if (none !== '定番。') fail(`サイトが無ければ消すだけ: ${JSON.stringify(none)}`);
  const boom = expandCitations('定番 [e3214]。', refs, { episodeUrl: () => { throw new Error('db'); } });
  if (boom !== '定番。') fail(`調べに失敗しても答えは出す: ${JSON.stringify(boom)}`);

  // 発言の番号 [1] と同居できる。番号は出典の初出順にまとめて振る。[e1] は発言の番号 [1] と取り違えない
  const both = expandCitations('これは [1]。あれは [e3214]。', tableOf(1), opts);
  if (both !== `これは${link('①', msgUrl(1))}。あれは${link('②', ep(3214))}。`) fail(`両方の引用: ${JSON.stringify(both)}`);

  // 出来事の番号に見えないものは触らない
  for (const plain of ['[error] が出た', 'e3214 は番号', '[e] だけ', '[e12abc]', 'items[e1]']) {
    if (expandCitations(plain, refs, opts) !== plain) fail(`触らない: ${plain}`);
  }
}

{
  // 添字は引用ではない。引用は語の区切りに来るので空白の有無で見分ける
  const refs = tableOf(3);
  const idx = expandCitations('配列は items[1] が先頭だよ', refs);
  if (idx !== '配列は items[1] が先頭だよ') fail(`添字を壊してはいけない: ${JSON.stringify(idx)}`);

  // 出典が続くとき ([1][2]) は2つ目も引用 (前は `]` の直後を添字とみなして、生の [2] が残った)。添字の連なりは触らない
  const run = expandCitations('これが根拠 [1][2]。', refs);
  if (/\[\d\]/.test(run) || (run.match(/\]\(<https/g) ?? []).length !== 2) fail(`続く出典を両方リンクにする: ${JSON.stringify(run)}`);
  const grid = expandCitations('配列は grid[1][2] の順', refs);
  if (grid !== '配列は grid[1][2] の順') fail(`添字の連なりは壊さない: ${JSON.stringify(grid)}`);

  // モデルが自分で書いた出典の一覧 (行頭の [n] や [e12] が並ぶ末尾) は落とす。一覧の印が無関係な発言へのリンクになっていた
  const list = expandCitations('本文だよ [1]。\n\n[1] people/たまね — 盗撮エース高 [2]\n[3] e11837 — 共テ代拒否', refs);
  if (list !== `本文だよ${link('①', msgUrl(1))}。`) fail(`自作の出典一覧は落とす: ${JSON.stringify(list)}`);
  const only = expandCitations('[1] と言ってる', refs);
  if (!only.includes('](<')) fail(`本文が無いなら行頭の出典は残す: ${JSON.stringify(only)}`);

  // 空白で区切られていれば引用として扱う
  const cited = expandCitations('根拠はこれ [1]。', refs);
  if (cited !== `根拠はこれ${link('①', msgUrl(1))}。`) fail(`空白区切りは引用: ${JSON.stringify(cited)}`);
  // 行頭・括弧のあとも引用
  for (const t of ['[1] と言ってる', '「[1]」と書いてる']) {
    if (!expandCitations(t, refs).includes('](<')) fail(`引用として拾えていない: ${t}`);
  }
}

{
  // 引用0件のときに本文を変えない
  const plain = 'ログに出てないから分からん。';
  if (expandCitations(plain, tableOf(2)) !== plain) fail('引用0件で本文を変えてはいけない');
  if (expandCitations('', tableOf(1)) !== '') fail('空文字はそのまま');
}

{
  // どのモデルが書いたかは毎回、末尾の subtext に出す (出典は文中にあるので、末尾はこれだけ)
  const refs = tableOf(2);
  // 自分の発言を指す番号は根拠にならないので、番号ごと消してリンクも出さない
  {
    const selfRefs = new RefTable();
    selfRefs.add({ guildId: 'g', channelId: 'c', messageId: '111111111111111111', authorId: 'bot', authorName: 'me', content: 'x', createdAt: 1 });
    selfRefs.add({ guildId: 'g', channelId: 'c', messageId: '222222222222222222', authorId: 'u', authorName: 'さば', content: 'y', createdAt: 2 });
    const cited = expandCitations('前に言った通り [1]。さばも書いてる [2]。', selfRefs, { label: 'm', selfId: 'bot' });
    if (cited.includes('111111111111111111')) fail('自分の発言へのリンクを出してはいけない: ' + cited);
    if (!cited.includes('222222222222222222')) fail('他人の発言へのリンクは残す: ' + cited);
    if (!cited.includes('[①](<https://discord.com/channels/g/c/222222222222222222>)')) fail('自分の番号を飛ばして ① から振る: ' + cited);
    if (/\[1\]/.test(cited)) fail('自分の発言の番号は本文から消す: ' + cited);
  }
  const withUrls = expandCitations('4月に書いてる [1]。', refs, { label: 'deepseek v4 flash' });
  if (withUrls !== `4月に書いてる${link('①', msgUrl(1))}。\n\n-# deepseek v4 flash`) fail(`文中のリンク + 末尾はモデル名だけ: ${JSON.stringify(withUrls)}`);
  if ((withUrls.match(/-#/g) ?? []).length !== 1) fail('subtext は1行');

  // 引用が無くてもモデル名は出す
  const bare = expandCitations('ログに出てないから分からん。', refs, { label: 'evex-1' });
  if (!bare.endsWith('-# evex-1')) fail(`引用0件でもモデル名を出す: ${bare}`);

  // モデルが履歴を真似て末尾の `-# モデル名` を自分で書いても、二重にならない (z-ai/glm-5.3-flash が 2 行になっていた)
  for (const written of ['-# deepseek v4 flash', '-# z-ai/glm-5.3-flash', '-# evex-1 / たこ として', '  -# 何か']) {
    const doubled = expandCitations(`分からん。\n\n${written}\n\n${written}`, refs, { label: 'deepseek v4 flash' });
    if (doubled !== '分からん。\n\n-# deepseek v4 flash') fail(`モデルが書いた末尾は落として 1 行だけ足す: ${JSON.stringify(doubled)}`);
  }
  // 本文の途中の `-#` は触らない
  const middle = expandCitations('前置き\n-# 補足の小さな字\n本題。', refs, { label: 'm' });
  if (middle !== '前置き\n-# 補足の小さな字\n本題。\n\n-# m') fail(`途中の subtext は残す: ${JSON.stringify(middle)}`);

  // 履歴の bot の返答からは、末尾のモデル名を落とす (人の発言・本文だけの発言・経過表示は触らない)
  if (stripTrailingSubtext('まとめるとこう。\n\n-# z-ai/glm-5.3-flash\n') !== 'まとめるとこう。') fail('末尾のモデル名を落とす');
  if (stripTrailingSubtext('a\n-# x\n-# y') !== 'a') fail('末尾の subtext は複数でも落とす');
  if (stripTrailingSubtext('-# thinking <t:1:R> · 検索') !== '-# thinking <t:1:R> · 検索') fail('経過表示は見分けに使うので残す');
  if (stripTrailingSubtext('普通の文。') !== '普通の文。' || stripTrailingSubtext('-# 小さな字\nあとに本文') !== '-# 小さな字\nあとに本文') fail('末尾でなければ触らない');
  const footer = 'こうだよ。\n\n-# z-ai/glm-5.3-flash';
  const row = { guild_id: 'g', channel_id: 'c', message_id: '1', author_id: 'bot', author_name: 'bot', is_bot: 1, content: footer, created_at: 1 };
  if (fromArchiveRow(row).content !== 'こうだよ。') fail('アーカイブの bot の返答から末尾を落とす');
  if (fromArchiveRow({ ...row, is_bot: 0 }).content !== footer) fail('人の発言は触らない');
  const discordMessage = (bot) => ({ id: '1', channelId: 'c', guildId: 'g', author: { id: 'bot', bot }, content: footer, createdTimestamp: 1, attachments: new Map(), embeds: [], stickers: new Map() });
  if (formatModule.fromDiscordMessage(discordMessage(true)).content !== 'こうだよ。' || formatModule.fromDiscordMessage(discordMessage(false)).content !== footer) fail('Discord の発言も同じ');
  const raw = (bot) => ({ id: '1', channel_id: 'c', author: { id: 'bot', bot }, content: footer, timestamp: '2026-10-18T00:00:00Z' });
  if (fromRawMessage(raw(true), 'g').content !== 'こうだよ。' || fromRawMessage(raw(false), 'g').content !== footer) fail('検索結果の生のメッセージも同じ');

  // ラベルを渡さなければ末尾は足さない
  const plain = expandCitations('分からん。', refs);
  if (plain.includes('-#')) fail(`ラベルが無ければ末尾を足さない: ${plain}`);
}

{
  // 長い返信を割るとき、出典リンクの途中では切らない (どちらのメッセージでも生の文字になる)
  const { chunkForDiscord } = await import('../engines/vex-bot/agent/format.js');
  const url = 'https://discord.com/channels/1255359848644608035/1437420093259907175/1560816229005000815';
  const text = `${'あ'.repeat(1880)}[①](<${url}>)${'い'.repeat(300)}`;
  const chunks = chunkForDiscord(text, 1900);
  if (chunks.length < 2) fail('割れていない');
  for (const chunk of chunks) {
    const opens = (chunk.match(/\]\(</g) ?? []).length;
    const closes = (chunk.match(/>\)/g) ?? []).length;
    if (opens !== closes) fail(`リンクが割れている: ${JSON.stringify(chunk.slice(-120))}`);
  }
}

console.log('citations ok (出典は文中の小さなリンク ① ② … / 同じ出典は同じ番号 / 末尾はモデル名だけ)');

// --- system プロンプト ---

const ctx = { browserFull: true };
const toolset = { archiveAvailable: true, semanticAvailable: true, browserAvailable: true };

const first = buildSystemPrompt(ctx, toolset);

if (buildSystemPrompt(ctx, toolset) !== first) {
  fail('system プロンプトが呼ぶたびに変わっている (キャッシュの前方一致が壊れる)');
}
const sections = [...first.matchAll(/^## (.+)$/gm)].map((match) => match[1]);
if (sections.join('|') !== '役割と口調|返す範囲|判断の例|書き方|会話と根拠|ツール') {
  fail('口調と依頼の判断を先に置き、文体と参照資料の扱いをツールの説明から区別する');
}
if (!first.includes('「どうだった？」') || !first.includes(`${formatModule.CHAT_REPLY_CHARS}文字以内が目安`) || !first.includes('短くするのは送る文章')) {
  fail('会話の続きには答え、文字数の目安は送る文章にだけ適用する');
}
if (!first.includes('判断の決め手になった具体的な事実') || !first.includes('確認できたことと推測を分ける') || !first.includes('前後や続報を読む')) {
  fail('理由や進捗を答えるときは具体的な根拠を確かめ、推測と区別する');
}
if (!first.includes('話のまとまりごとに適度に改行') || !first.includes('Markdownはコードや出典リンクなど必要な箇所に使う')) {
  fail('適度な改行を使い、Markdownは必要な箇所に絞る');
}
if (/作業を丸ごと任されたらツールは使わず|調査を始めず一言で返す|調査は始めない/.test(first)) {
  fail('広い調査依頼を、調べず一言ツッコんで断る指示が残っている');
}
if (!first.includes('調査・比較・一覧化') || !first.includes('範囲を区切って') || !first.includes('調べた範囲と未確認の点')) {
  fail('明示的な調査依頼では、範囲を区切って実際に調べ、確認範囲も示す');
}
if (!first.includes('冗談・自称・引用') || !first.includes('実際に確認できた行為') || !first.includes('犯罪の事実だと断定しない')) {
  fail('人物や事件の調査では、発言と確認できた行為を区別して根拠を読む');
}
if (!first.includes('軽い下ネタやブラックジョーク') || !first.includes('答えられる部分には普通に返し')) {
  fail('きわどい雑談にも、その場で返せる範囲で普通に返す指示を渡す');
}

// 2回続けて呼ぶだけでは分解能の粗い時刻を捕まえられない (同じ分のうちに終わるので)。
// 時計を1年以上進めて、分・日・月・年のどれを混ぜても落ちるようにする。
// 文面の中の例 (「時刻 (20:21 など) は書かない」) を正規表現で拾うと誤検知するので、
// 実際に時計へ依存しているかどうかで見る。
const realNow = Date.now;
try {
  Date.now = () => realNow() + 400 * 86_400_000;
  if (buildSystemPrompt(ctx, toolset) !== first) {
    fail('system プロンプトが時計に依存している (可変な文脈は buildUserContent 側に置く)');
  }
} finally {
  Date.now = realNow;
}

// 使えない道具の説明を載せない (載せるとキャッシュ以前に無駄なトークン)
const bare = buildSystemPrompt({ browserFull: false }, {
  archiveAvailable: false, semanticAvailable: false, browserAvailable: false
});
if (/mode:meaning|mode:count|browser/.test(bare)) fail('使えない道具の説明が載っている');

console.log(`prompt ok (byte-static / ${first.length} 文字)`);

// --- web 検索 ---
//
// ブラウザを「貼られた URL を開く道具」としか書いていなかったので、モデルは
// ログに無いことを記憶で埋めるか「分からない」で終わらせていた。
// 入口 (search) と、それを使う場面の説明が両方あって初めて発想が生まれる。
// 片方だけ消えても例外は出ないので門を置く。
const readOnlyBrowser = browserToolDefinition(false).function;

if (!readOnlyBrowser.parameters.properties.action.enum.includes('search')) {
  fail('閲覧しか許していない人が web 検索を使えない (search は操作ではない)');
}
if (!readOnlyBrowser.parameters.properties.query) {
  fail('search に渡す query が宣伝されていない');
}
if (!/search/.test(first)) {
  fail('プロンプトに web を引く場面が書かれていない (道具があっても呼ばれない)');
}

console.log('web search ok (閲覧のみでも search / プロンプトに使う場面)');

// --- 初回の会話と依頼 ---

const said = (id, name, content, extra = {}) => ({
  guildId: 'g1', channelId: 'c1', messageId: id, authorId: id, authorName: name,
  content, createdAt: 1_700_000_000_000, reactionCount: 0, attachmentCount: 0, ...extra
});

const SELF_ID = '111000111000111000';
const CALLER_ID = '999888777666555444';
const callerMessage = (content, extra = {}) => said('90', 'さば', content, { authorId: CALLER_ID, ...extra });
const replyTo = (id) => ({ version: 1, reference: { kind: 'reply', messageId: id, availability: 'not_fetched' } });
const userContentOf = (over = {}) => buildUserContent({
  ctx: { guild: { name: 'G' }, channel: { name: 'general', id: 'c1' }, client: { user: { id: SELF_ID } } },
  requestMessage: callerMessage('今日の失言おしえて'),
  refs: new RefTable(),
  ...over
});

{
  const content = userContentOf();
  const lines = content.split('\n');
  const caller = lines.find((line) => line.startsWith('依頼者: '));
  if (caller !== '依頼者: u1') fail('依頼者は話者一覧の別名で示す');
  if (!lines.some((line) => line.startsWith('u1') && line.includes('さば') && line.includes(CALLER_ID))) {
    fail('話者一覧で依頼者の表示名と Discord ID を引ける');
  }
  if (content.split('今日の失言おしえて').length !== 2) fail('依頼本文は1回だけ');
}

{
  const root = said('11', 'たこ', 'デプロイどうする');
  const parent = said('12', 'bot', 'まず CI 直そう', { structure: replyTo('11'), isBot: true });
  const refs = new RefTable();
  const content = userContentOf({
    requestMessage: callerMessage('結論を教えて', { structure: replyTo('12'), referenceState: 'resolved' }),
    replyChain: [root, parent],
    recent: [root, said('21', '同名', '昼なに食う', { structure: replyTo('11') }), said('22', '同名', 'ラーメン')],
    refs
  });
  const background = content.indexOf('## 周辺の会話');
  const thread = content.indexOf('## 返信の鎖');
  const ask = content.indexOf('## 依頼');
  if (!(background >= 0 && background < thread && thread < ask)) fail('周辺の会話 → 返信の鎖 → 依頼 の順');
  if (content.split('デプロイどうする').length !== 2) fail('周辺の会話にもある返信先は一度だけ');
  if (!(content.indexOf('デプロイどうする') < content.indexOf('まず CI 直そう'))) fail('返信の鎖は古い順');
  const lines = content.split('\n');
  if (!lines.some((line) => line.startsWith('1)') && line.includes('↩3'))) fail('周辺から返信の鎖も発言番号でつながる');
  if (!content.slice(ask).includes('↩4')) fail('依頼の発言ヘッダーに直接の返信先を示す');
  if (refs.resolve('4')?.messageId !== '12') fail('read.at と引用で同じ発言番号を解決する');
  if (!lines.some((line) => line.startsWith('u1') && line.includes('同名')) ||
      !lines.some((line) => line.startsWith('u2') && line.includes('同名'))) fail('同名の別人には別々の話者番号を振る');

  const many = Array.from({ length: 30 }, (_, i) => said(`3${i}`, 'だれか', `雑談${i}`));
  const trimmed = userContentOf({ replyChain: [root], recent: many });
  if (trimmed.includes('雑談0') || !trimmed.includes('雑談29')) fail('返信のあるときは新しい側の背景10件を保持する');
  if (!userContentOf({ recent: many }).includes('雑談0')) fail('返信が無ければ背景30件を保持する');
  if (userContentOf({ recent: many }).includes('## 返信の鎖')) fail('返信の鎖が無ければ欄も省く');
  const missing = userContentOf({
    requestMessage: callerMessage('これどうなった？', { structure: replyTo('gone'), referenceState: 'deleted' })
  });
  if (!missing.includes('返信先の本文は入力にない') || !missing.includes('削除済')) fail('消えた返信先を区別する');
}

{
  const content = userContentOf({
    recent: [
      said('22', 'Vex', 'bot本人の履歴', { authorId: SELF_ID, isBot: true }),
      said('23', 'Vex', '別のbotの履歴', { isBot: true })
    ]
  });
  const rows = content.split('\n');
  const own = rows.find((line) => line.startsWith('u1 ='));
  const other = rows.find((line) => line.startsWith('u2 ='));
  if (!own?.includes('自分') || !own.includes('bot')) fail('自分のbot発言を識別する');
  if (other?.includes('自分') || !other?.includes('bot')) fail('同じ表示名の別botと混同しない');
  if (rows.some((line) => /^\d+\)/.test(line) && /自分|\[bot\]/.test(line))) fail('bot と自分の印は話者一覧にまとめる');
}

console.log('caller ok (話者一覧 / 背景と返信 / 共通の引用番号 / bot の識別)');

// --- 返信の鎖 ---
//
// 「どの話の続きか」がここで決まるので、壊れても静かに読みにくくなるだけ。
// discord.js の Message を作れないので、読んでいるところだけ持つ偽物で回す。

const { fetchReplyChain } = await import('../engines/vex-bot/agent/index.js');

function fakeMessage({ id, content, replyTo = null, name = 'たこ', snapshots = null }) {
  return {
    id,
    guildId: 'g1',
    channelId: 'c1',
    content,
    author: { id: `u-${id}`, username: name, bot: false },
    member: { displayName: name },
    createdTimestamp: 1_700_000_000_000,
    reference: replyTo ? { messageId: replyTo, channelId: 'c1', guildId: 'g1' } : null,
    messageSnapshots: snapshots,
    attachments: { size: 0 },
    reactions: { cache: new Map() }
  };
}

function fakeChannel(messages) {
  const cache = new Map(messages.map((m) => [m.id, m]));
  return {
    name: 'general',
    messages: {
      cache,
      // キャッシュに無いものは「取りに行っても無い」= 削除済みとして扱う
      fetch: async (id) => cache.get(id) ?? Promise.reject(new Error(`no ${id}`))
    }
  };
}

{
  // メンションと併用したリプライでも、リプ先が鎖に入ること
  const a = fakeMessage({ id: '1', content: '税は控除の話' });
  const b = fakeMessage({ id: '2', content: 'それ経費だろ', replyTo: '1', name: 'のあ' });
  const ask = fakeMessage({ id: '3', content: '@bot このメッセージも経費だよな', replyTo: '2', name: 'さば' });
  for (const m of [a, b, ask]) m.channel = fakeChannel([a, b, ask]);

  const chain = await fetchReplyChain(ask, 'general');
  const ids = chain.map((entry) => entry.messageId).join(',');
  if (ids !== '1,2') fail(`鎖は古い順に親をたどる: ${ids}`);
  if (chain[1].content !== 'それ経費だろ') fail('リプ先の本文が入っていない');
}

{
  // 6ホップで打ち切る (無限に遡らない)
  const msgs = Array.from({ length: 12 }, (_, i) => fakeMessage({
    id: String(i + 1), content: `m${i + 1}`, replyTo: i === 0 ? null : String(i)
  }));
  const channel = fakeChannel(msgs);
  for (const m of msgs) m.channel = channel;

  const chain = await fetchReplyChain(msgs[11], 'general');
  if (chain.length !== 6) fail(`6ホップで止める: ${chain.length}`);
  if (chain[chain.length - 1].messageId !== '11') fail('直近の親が末尾に来る');
}

{
  // 消されたメッセージへのリプライでも落ちない (そこで切れる)
  const ask = fakeMessage({ id: '9', content: 'これ何', replyTo: 'gone' });
  ask.channel = fakeChannel([ask]);
  if ((await fetchReplyChain(ask, 'general')).length !== 0) fail('取れない親は鎖に入れない');
}

{
  // 自分自身を参照していてもループしない
  const loop = fakeMessage({ id: '5', content: 'じぶん', replyTo: '5' });
  loop.channel = fakeChannel([loop]);
  if ((await fetchReplyChain(loop, 'general')).length !== 0) fail('自己参照で回ってはいけない');
}

{
  // 転送 (forward) は fetch では取れず、message_snapshots 側に本文が入る。
  // 投稿者は Discord が渡してこないので、名前を出さずにそう書く。
  const forwarded = fakeMessage({ id: 'far', content: '隠す必要ないしね', name: 'unknown' });
  forwarded.channel = null;
  const ask = fakeMessage({ id: '7', content: '@bot これ本当？', replyTo: 'far' });
  ask.messageSnapshots = new Map([['far', forwarded]]);
  ask.channel = fakeChannel([ask]);

  const chain = await fetchReplyChain(ask, 'general');
  if (chain.length !== 0) fail('転送は返信連鎖に入れない');
  if (chain.referenceState !== 'snapshot') fail('転送スナップショットとして区別する');
}

console.log('reply chain ok (リプ先 / 6ホップ / 削除 / 自己参照 / 転送)');

// --- 経過表示を会話に混ぜない ---
//
// indicator.start() は fetchRecent より先に走るので、自分の `-# thinking …` が
// 直近30件に入っていた。枠を食うだけでなく、自分の発言として読まれる。

const { INDICATOR_PREFIX, isIndicatorMessage } = await import('../engines/vex-bot/agent/thinking.js');

{
  const self = '111';
  const indicator = { authorId: self, content: `${INDICATOR_PREFIX}<t:1700000000:R> · 検索` };
  if (!isIndicatorMessage(indicator, self)) fail('自分の経過表示を見分けられていない');

  // 他人が同じ文字列を書いても自分の経過表示ではない
  if (isIndicatorMessage({ authorId: '222', content: indicator.content }, self)) {
    fail('他人の発言を経過表示として捨ててはいけない');
  }
  // 自分の普通の回答は捨てない
  if (isIndicatorMessage({ authorId: self, content: 'たこが4月に書いてる' }, self)) {
    fail('自分の回答を経過表示として捨ててはいけない');
  }
  // selfId が取れないときは何も捨てない
  if (isIndicatorMessage(indicator, null)) fail('selfId 不明なら捨てない');
}

console.log('indicator ok (経過表示を直近の会話に混ぜない)');

// --- 本文が無い発言 ---
//
// 画像だけ・埋め込みだけの発言は content が空。そのまま渡すと `(本文なし)` になって
// 何が貼られたのか分からない。アーカイブ側は extra に集めていたのに、
// 生の Message 側 (直近の会話・返信の鎖) だけ抜けていた。

const { fromDiscordMessage } = await import('../engines/vex-bot/agent/format.js');

{
  const base = {
    id: '1',
    guildId: 'g',
    channelId: 'c',
    author: { id: 'u', username: 'たこ' },
    member: { displayName: 'たこ' },
    createdTimestamp: 1_700_000_000_000,
    reactions: { cache: new Map() },
    attachments: new Map(),
    embeds: [],
    stickers: new Map()
  };
  const structured = (over) => fromDiscordMessage({ ...base, ...over }, 'general');
  const image = structured({ content: '', attachments: new Map([['a', { name: 'screenshot.png' }]]) });
  if (image.content !== '' || image.structure.attachments[0].name !== 'screenshot.png') fail('添付と本文を区別する');
  const embed = structured({ content: '', embeds: [{ title: 'Asahi Linux', description: 'Apple Silicon 上の Linux' }] });
  if (embed.structure.embeds[0].attribution !== 'embed_not_sender') fail('埋め込みを発言者の主張にしない');
  const sticker = structured({ content: '', stickers: new Map([['s', { name: 'ぬこ' }]]) });
  if (sticker.structure.stickers[0].name !== 'ぬこ') fail('スタンプを構造として保つ');
  const both = structured({ content: 'これ見て', attachments: new Map([['a', { name: 'x.png' }]]) });
  if (both.content !== 'これ見て' || both.structure.attachments.length !== 1) fail('本文と添付の両方を保つ');

}

console.log('extras ok (画像・埋め込み・スタンプの中身を渡す)');

// --- Discord のリンク ---
//
// リンクにはスノーフレークが3つ並んでいて、最初に当たるのはサーバー ID。
// 素の /(\d{16,21})/ で拾っていたので、リンクを貼って「これ何？」と聞くと
// サーバー ID をメッセージ ID として読みに行っていた。

{
  const G = '1255359848644608035';
  const C = '1445478071221223515';
  const M = '1487488490697658408';

  const refs = new RefTable();
  refs.add({ messageId: '999888777666555444', channelId: 'c1', guildId: 'g1' });

  const link = refs.resolve(`https://discord.com/channels/${G}/${C}/${M}`);
  if (link?.messageId !== M) fail(`リンクの3つ目を取る (いまは ${link?.messageId}): サーバー ID を掴んではいけない`);
  if (link.channelId !== C) fail(`リンクからチャンネルも取れる: ${link.channelId}`);

  // 囲みや前後の文があっても拾う
  const inline = refs.resolve(`これ見て <https://discord.com/channels/${G}/${C}/${M}> どう思う`);
  if (inline?.messageId !== M) fail(`文中のリンクを拾えていない: ${inline?.messageId}`);

  // 旧ドメイン
  if (refs.resolve(`https://discordapp.com/channels/${G}/${C}/${M}`)?.messageId !== M) {
    fail('discordapp.com のリンクを読めていない');
  }

  // チャンネルへのリンク (メッセージが無い)
  const toChannel = refs.resolve(`https://discord.com/channels/${G}/${C}`);
  if (toChannel?.messageId) fail(`チャンネルへのリンクにメッセージは無い: ${toChannel.messageId}`);
  if (toChannel?.channelId !== C) fail(`チャンネルへのリンクから ID が取れない: ${toChannel?.channelId}`);

  // DM のリンクで落ちない
  if (refs.resolve(`https://discord.com/channels/@me/${C}/${M}`)?.messageId !== M) {
    fail('@me のリンクで壊れている');
  }

  // 素のスノーフレークと参照番号は今までどおり
  if (refs.resolve('999888777666555444')?.channelId !== 'c1') fail('表にある ID は表から引く');
  if (refs.resolve('1')?.messageId !== '999888777666555444') fail('参照番号が引けなくなっている');
  if (refs.resolve('ただの文字列')) fail('ID の無い文字列で何かを返してはいけない');
}

console.log('discord link ok (3つ目を取る / channel も取れる / 番号は今までどおり)');

// --- 転送メッセージの取り込み ---
//
// 転送は content が空で、中身は message_snapshots 側。見ないまま取り込むと
// 本文なしの行になって検索に永久に引っかからない。

{
  const { toRecord } = await import('../engines/archive/indexer.js');

  const base = {
    id: 'f1',
    guildId: 'g1',
    channelId: 'c1',
    author: { id: 'u1', username: 'たこ' },
    member: { displayName: 'たこ' },
    createdTimestamp: 1_700_000_000_000,
    attachments: new Map(),
    embeds: [],
    stickers: new Map(),
    reactions: { cache: new Map() },
    mentions: { users: new Map() },
    channel: { id: 'c1' }
  };

  const forwarded = toRecord({
    ...base,
    content: '',
    messageSnapshots: new Map([['far', { content: '隠す必要ないしね' }]])
  });

  if (forwarded.content !== '') fail('転送内容を転送者の発言にしない');
  const structure = JSON.parse(forwarded.structure_json);
  if (structure.forwarded[0]?.content !== '隠す必要ないしね') fail('転送スナップショットを失っている');
  if (structure.forwarded[0]?.authorId !== null) fail('転送の投稿者を推測しない');
  if (!forwarded.extra.includes('隠す必要ないしね')) fail('転送内容は検索可能に保つ');

  // 本文がある発言には足さない
  const normal = toRecord({
    ...base,
    content: '自分で書いた',
    messageSnapshots: new Map([['far', { content: '転送のぶん' }]])
  });
  if (normal.content !== '自分で書いた') fail(`本文があるなら足さない: ${normal.content}`);

  // 転送でない発言は今までどおり
  if (toRecord({ ...base, content: 'ふつう' }).content !== 'ふつう') fail('普通の発言を壊している');
}

console.log('forward ok (転送の本文を取り込む / 印を付ける)');

// --- 依頼本文と添付 ---

const { stripMention } = await import('../engines/vex-bot/agent/index.js');

{
  const code = '先にこのコードを直して\n\nif ready:\n    release()\nelse:\n    wait()\n';
  const raw = `<@!${SELF_ID}> ${code}`;
  if (stripMention(raw, SELF_ID) !== code) fail('bot メンションだけ外し、段落とインデントを保つ');
  if (stripMention('<@1x2> やあ', '1.2') !== '<@1x2> やあ') fail('bot ID は正規表現のリテラルとして扱う');
  if (stripMention('<@1.2> やあ', '1.2') !== 'やあ') fail('エスケープした bot ID にも一致する');
  const refs = new RefTable();
  const input = userContentOf({ requestMessage: callerMessage(raw), requestText: code, refs });
  if (!input.includes('> if ready:\n>     release()\n> else:\n>     wait()')) fail('モデル入力にもコードのインデントを残す');
  if (input.split('先にこのコードを直して').length !== 2) fail('構造欄に同じ依頼を重ねない');
  if (refs.resolve('1')?.content !== raw) fail('参照番号には Discord 原文を保持する');
}

{
  const imageOnly = userContentOf({
    requestMessage: callerMessage('', {
      extra: 'cat.png', attachmentCount: 1,
      structure: { version: 1, reference: { kind: 'none' },
        attachments: [{ name: 'cat.png', contentType: 'image/png', contentRead: false }] }
    })
  });
  if (imageOnly.split('cat.png').length !== 2) fail('画像ファイル名を補足と添付欄で重ねない');
  const ask = imageOnly.slice(imageOnly.indexOf('## 依頼'));
  if (!ask.includes('cat.png') || !ask.includes('未読') || !ask.includes('image の look')) {
    fail('画像のみの依頼でも添付の状態と読み方を渡す');
  }
  if (userContentOf().includes('貼られたものに応じる')) fail('通常の依頼に画像専用の案内を足さない');

  const ambient = userContentOf({ ambientHint: '自発参加として判断する。' });
  if (!ambient.includes('## 応答モード\n自発参加として判断する。') || ambient.includes('> 自発参加として判断する。')) {
    fail('自発参加の制御文を Discord 発言として扱わない');
  }
}

console.log('request ok (本文1回 / コードのインデント / 添付1回 / 自発参加)');

// --- 長い回答の分割 ---
//
// コードブロックの途中で切ると、続きのメッセージが地の文になって等幅もインデントも消える。

const { chunkForDiscord } = await import('../engines/vex-bot/agent/format.js');

{
  const code = Array.from({ length: 200 }, (_, i) => `const x${i} = ${i};`).join('\n');
  const chunks = chunkForDiscord(`これ直して\n\n\`\`\`js\n${code}\n\`\`\``);

  if (chunks.length < 2) fail('この長さなら分割されるはず');
  for (const [i, chunk] of chunks.entries()) {
    const fences = (chunk.match(/```/g) ?? []).length;
    if (fences % 2 !== 0) fail(`チャンク ${i + 1} でコードブロックが開いたまま: ${JSON.stringify(chunk.slice(-40))}`);
    if (chunk.length > 2000) fail(`チャンク ${i + 1} が Discord の上限を超えている: ${chunk.length}`);
  }
  // 2通目以降はコードの続きとして開き直す
  if (!chunks[1].startsWith('```')) fail(`続きが開き直されていない: ${JSON.stringify(chunks[1].slice(0, 20))}`);

  // コードが無いときの挙動は変えない
  const plain = chunkForDiscord('短い答え。');
  if (plain.length !== 1 || plain[0] !== '短い答え。') fail(`短い答えは1通のまま: ${JSON.stringify(plain)}`);
  if (chunkForDiscord('あ'.repeat(10_000)).at(-1).includes('```')) fail('コードでないのにフェンスを足している');

  const { clipChatReply, CHAT_REPLY_CHARS, expandCitationsDetailed } = formatModule;
  const footer = '\n\n-# test-model';
  const opening = '答え。\n\n';
  const atLimit = opening + 'あ'.repeat(CHAT_REPLY_CHARS - footer.length - opening.length);
  if (CHAT_REPLY_CHARS !== 650 || clipChatReply(atLimit, footer.length) !== atLimit) fail('モデル名込みで650文字の本文は改行ごとそのまま返す');
  if (!clipChatReply(`${atLimit}い`, footer.length).includes('以降を省略')) fail('スレッドが無い場合は651文字から短縮する');
  const body = clipChatReply(`最初の話 [1]。${'🐙'.repeat(400)}後の話 [2]。`, footer.length);
  const bounded = expandCitationsDetailed(body, tableOf(2), { label: 'test-model', labels: { below: true } });
  if (bounded.text.length > CHAT_REPLY_CHARS || !bounded.text.endsWith(footer) || !bounded.text.isWellFormed()) fail('短い返信に収め、文字とモデル名を保つ');
  if (!bounded.text.includes('以降を省略') || bounded.messages.map((m) => m.url).join() !== msgUrl(1)) fail('省略を明示し、表示した範囲だけに根拠を付ける');
  try {
    setVexLawPolicyProvider(() => ({ maxReplyChars: 340 }));
    const policy = currentVexReplyPolicy();
    const changedPrompt = buildSystemPrompt(ctx, toolset, policy);
    if (policy.maxReplyChars !== 340 || !changedPrompt.includes('340文字以内') || changedPrompt.includes('650文字以内')) {
      fail('改正した返信上限をシステムプロンプトの全箇所で使う');
    }
    const full = 'あ'.repeat(policy.maxReplyChars - footer.length);
    if (clipChatReply(full, footer.length, policy.maxReplyChars) !== full ||
        !clipChatReply(full + 'い', footer.length, policy.maxReplyChars).includes('以降を省略')) {
      fail('指示と実際の送信が同じ改正後の上限を使う');
    }
  } finally { setVexLawPolicyProvider(null); }
  const clippedCode = clipChatReply(`\`\`\`js\n${code}\n\`\`\``);
  if ((clippedCode.match(/```/g) ?? []).length !== 2) fail('短縮した本文でもコードフェンスを閉じる');
}

console.log('chunking ok (コードブロックを跨いで壊さない)');

// --- 断り文を次の会話に混ぜない ---

const { isAgentNotice, sendLongReply } = await import('../engines/vex-bot/agent/index.js');

{
  const { ChannelType, PermissionsBitField } = await import('discord.js');
  const permissionsFor = () => ({ has: () => true });
  const noThreadCreatePerms = () => ({ has: (flag) => flag !== PermissionsBitField.Flags.CreatePublicThreads });
  const calls = [];
  const sent = [];
  const thread = { id: 'thread', parentId: 'parent', type: ChannelType.PublicThread, isThread: () => true, permissionsFor,
    send: async (payload) => { calls.push(['thread', payload]); return { id: `t${calls.length}` }; } };
  const parent = { id: 'parent', type: ChannelType.GuildText, isThread: () => false, permissionsFor,
    threads: { fetch: async (id) => { calls.push(['fetch', id]); return thread; } } };
  const parentNoCreate = { ...parent, permissionsFor: noThreadCreatePerms };
  const message = { id: 'request', content: '<@111> 詳しく調べて教えて', channel: parent, hasThread: false, thread: null,
    startThread: async (opts) => { calls.push(['create', opts]); return thread; },
    reply: async (payload) => { calls.push(['reply', payload]); return { id: `p${calls.length}` }; } };
  const body = { content: 'あ'.repeat(2050), components: [{ example: true }] };
  const remember = (outgoing) => sent.push(outgoing.id);
  if (!await sendLongReply(message, {}, body, remember) || calls.map(([action]) => action).join() !== 'create,thread,thread') fail('通常チャンネルで文字数上限を超える長文は自動でスレッドを作成して全文を送信する');
  if (calls[0][1]?.name !== '詳しく調べて教えて') fail(`自動作成スレッド名が不正: ${JSON.stringify(calls[0][1])}`);
  calls.length = 0; sent.length = 0;
  if (await sendLongReply({ ...message, channel: parentNoCreate }, {}, body, remember) || calls.length) fail('スレッド作成権限が無い通常チャンネルでは短い返信に戻す');
  if (!await sendLongReply({ ...message, thread, hasThread: true }, {}, body, remember)) fail('依頼にある既存のスレッドで長文を送信する');
  if (calls.map(([action]) => action).join() !== 'thread,thread') fail('親チャンネルへ案内しない');
  if (calls[0][1].components || calls[1][1].components !== body.components) fail('根拠は本文の最後に一度だけ付ける');
  if (sent.join() !== 't1,t2') fail('スレッド内の返信から会話を続けられる');

  calls.length = 0;
  if (!await sendLongReply({ ...message, channel: thread }, {}, body, remember) || calls.map(([action]) => action).join() !== 'reply,thread') fail('既存のスレッドで聞かれたらその中で返す');
  calls.length = 0;
  if (!await sendLongReply({ ...message, hasThread: true }, {}, body, remember) || calls.map(([action]) => action).join() !== 'fetch,thread,thread') fail('キャッシュに無い既存スレッドを取り直し、スレッドだけに送る');
  calls.length = 0;
  const blocked = { ...thread, permissionsFor: () => ({ has: () => false }) };
  if (await sendLongReply({ ...message, thread: blocked, hasThread: true }, {}, body, remember) || calls.length) fail('既存スレッドへ投稿する権限がなければ短い返信に戻す');

  const interrupted = { ...thread, send: async (payload) => {
    if (calls.length) throw new Error('simulated send failure');
    return thread.send(payload);
  } };
  if (await sendLongReply({ ...message, thread: interrupted, hasThread: true }, {}, body, remember) || calls.length !== 1) fail('途中で送れなくなった長文は完了扱いせず短い返信に戻す');
}

{
  const self = '111';
  const notices = [
    'いま処理が立て込んでいます。少し待ってからもう一度呼んでください。',
    '使用量の上限に達しました (1人あたり1日 $0.050 / $0.05)。<t:1700000000:R> に空きます。',
    'サーバー全体の使用量の上限に達しました (1日 $0.500 / $0.50)。<t:1700000000:R> に空きます。',
    'エージェントの実行に失敗しました。しばらくしてからもう一度試してください。'
  ];

  for (const content of notices) {
    if (!isAgentNotice({ authorId: self, content }, self)) fail(`断り文を見分けられていない: ${content}`);
  }

  // 他人の発言と、自分の普通の回答は捨てない
  if (isAgentNotice({ authorId: '222', content: notices[0] }, self)) fail('他人の発言を捨ててはいけない');
  if (isAgentNotice({ authorId: self, content: 'たこが4月に書いてる' }, self)) fail('自分の回答を捨ててはいけない');
  if (isAgentNotice({ authorId: self, content: notices[0] }, null)) fail('selfId 不明なら捨てない');
}

console.log('notice ok (断り文を直近の会話に混ぜない)');

// --- 発火するのは「メンション」と「回答へのリプライ」だけ ---
//
// 以前は「bot が書いたメッセージなら続き」と見なす保険があり、経過表示・
// ウェルカム・上限の断り文・エラー文へのリプライでも起動していた。

const { isAgentRequest } = await import('../engines/vex-bot/agent/index.js');
const { db } = await import('../engines/shared/db.js');
const { isAgentReply, rememberAgentReply } = await import('../engines/vex-bot/agent/ratelimit.js');

const ANSWER_ID = 'check-answer-1';
const OTHER_ID = 'check-other-1';
const clearReplies = () => db.prepare('DELETE FROM agent_replies WHERE message_id LIKE ?').run('check-%');

clearReplies();
try {
  rememberAgentReply(ANSWER_ID, null);
  if (!isAgentReply(ANSWER_ID)) fail('回答を覚えられていない');
  if (isAgentReply(OTHER_ID)) fail('覚えていない ID を回答扱いしてはいけない');

  // 二重に覚えても壊れない (チャンクごとに呼ばれる)
  rememberAgentReply(ANSWER_ID, null);

  const client = { user: { id: 'bot-1' } };
  const ask = ({ replyTo = null, mention = false, fromBot = false, repliedUser = null, content = 'なんで？' }) => ({
    guildId: 'g1',
    content,
    author: { id: 'u1', bot: fromBot },
    reference: replyTo ? { messageId: replyTo } : null,
    mentions: {
      has: () => mention,
      repliedUser: repliedUser ? { id: repliedUser } : null
    }
  });

  if (!isAgentRequest(ask({ mention: true }), client)) fail('メンションでは起動する');
  if (!isAgentRequest(ask({ replyTo: ANSWER_ID }), client)) fail('回答へのリプライでは起動する');

  // bot が書いた「回答以外」へのリプライでは起動しない (経過表示・ウェルカムなど)
  if (isAgentRequest(ask({ replyTo: OTHER_ID, repliedUser: 'bot-1' }), client)) {
    fail('回答以外の bot メッセージへのリプライで起動してはいけない');
  }
  // 人へのリプライ / ただの発言 / bot 自身の発言では起動しない
  if (isAgentRequest(ask({ replyTo: 'someone-else' }), client)) fail('他人へのリプライでは起動しない');
  if (isAgentRequest(ask({}), client)) fail('ただの発言では起動しない');
  if (isAgentRequest(ask({ mention: true, fromBot: true }), client)) fail('bot の発言では起動しない');
  // webhook の発言も同じ。自分の回答への返信で自分が起動する輪を作らない
  if (isAgentRequest({ ...ask({ mention: true }), webhookId: 'wh-1' }, client)) fail('webhook の発言では起動しない');
  if (isAgentRequest({ ...ask({ replyTo: ANSWER_ID }), webhookId: 'wh-1' }, client)) fail('webhook の返信では起動しない');

  // --- 相槌では起動しない ---
  //
  // 回答へのリプライは会話の続きとして拾うが、そこに「ありがとう」まで含めると
  // 相槌のたびに直近30件を積み直して1回ぶん払うことになる。
  for (const content of [
    'ありがとう', 'ありがとう！', 'あざす', 'thanks', '了解', 'おけ', 'なるほど',
    '草', 'wwww', 'ｗ', 'たしかに', 'おつ', '👍', '😂😂', '<:kusa:123456789012345678>', ''
  ]) {
    if (isAgentRequest(ask({ replyTo: ANSWER_ID, content }), client)) {
      fail(`相槌では起動しない: ${JSON.stringify(content)}`);
    }
  }

  // 短い追撃は落とさない。ここを落とすと「続きを聞く」機能そのものが死ぬ。
  for (const content of [
    'なんで？', 'なんで', 'もっと詳しく', 'ソースは', 'それ本当？', 'なるほど？',
    'なるほど、じゃあ次は', 'ありがとう、あと1つ聞きたい',
    'それ完全に下ネタじゃんw', 'そのブラックジョーク嫌いじゃないけど、もう一個ない？'
  ]) {
    if (!isAgentRequest(ask({ replyTo: ANSWER_ID, content }), client)) {
      fail(`追撃では起動する: ${JSON.stringify(content)}`);
    }
  }

  // メンションは明示的な呼び出しなので、相槌でも通す
  if (!isAgentRequest(ask({ mention: true, content: 'ありがとう' }), client)) {
    fail('メンション付きなら相槌でも起動する');
  }

  console.log('trigger ok (メンション / 回答へのリプライだけ / 相槌は無視)');
} finally {
  clearReplies();
}

// --- 出典のラベル ([たこのメッセージ] の形) ---
// ラベルはコードが作る。発言は押すとその発言に飛ぶリンク、記憶の出来事は本文では押せない [題] で、一覧 (episodes) を返す (回答の下のメニューになる)。
{
  const { expandCitationsDetailed, citationLabel } = formatModule;
  const refs = tableOf(3);
  const name = { 1: 'たこ', 2: 'たこ', 3: 'さば' };
  const labels = {
    message: (entry) => `${name[Number(entry.messageId.slice(-1))]}のメッセージ`,
    episode: (id) => ({ 12: 'テトリス杯の決勝', 13: 'Rust と Go の言い合い', 14: '[事件] *強調* <@1>' })[id] ?? null,
    page: (path) => ({ 'people/たこ': { id: 7, label: 'たこの記事' }, 'topics/Claude Code': { id: 8, label: 'Claude Codeの記事' } })[path] ?? null
  };
  const a = expandCitationsDetailed('4月に書いてる [1]。7月にも [2]。さばは [3]。', refs, { labels });
  if (a.text !== `4月に書いてる[たこのメッセージ](<${msgUrl(1)}>)。7月にも[たこのメッセージ②](<${msgUrl(2)}>)。さばは[さばのメッセージ](<${msgUrl(3)}>)。`) {
    fail(`発言のラベルが「[たこのメッセージ]」のリンクになっていない (同じ名前は丸数字で見分ける): ${a.text}`);
  }
  if (/[①②]\(</.test(a.text.replace(/メッセージ[①②]/g, ''))) fail(`丸数字のリンクが残っている: ${a.text}`);
  if (a.sources.length !== 0) fail('発言だけなら出来事・記事の一覧は空');

  // 同じ発言を2回引いたら、同じラベル (丸数字は付かない)
  const again = expandCitationsDetailed('まず [1]、あとで [1]。', tableOf(1), { labels });
  if (again.text !== `まず[たこのメッセージ](<${msgUrl(1)}>)、あとで[たこのメッセージ](<${msgUrl(1)}>)。`) fail(`同じ発言は同じラベル: ${again.text}`);

  // ラベルが作れない発言は「メッセージ」
  const plain = expandCitationsDetailed('これ [1]', tableOf(1), { labels: { message: () => null } });
  if (plain.text !== `これ[メッセージ](<${msgUrl(1)}>)`) fail(`ラベルが無ければ「メッセージ」: ${plain.text}`);

  // 出来事: 本文は [題] だけ (URL を持たない)。一覧は出てきた順で、実在しない出来事 (e99) は番号ごと消える
  const b = expandCitationsDetailed('決勝は荒れた [e12]。言い合いは続いた [e13] [e99]。', refs, { labels });
  if (b.text !== '決勝は荒れた[テトリス杯の決勝]。言い合いは続いた[Rust と Go の言い合い]。') fail(`出来事のラベル: ${b.text}`);
  if (JSON.stringify(b.sources) !== JSON.stringify([{ kind: 'episode', id: 12, label: 'テトリス杯の決勝' }, { kind: 'episode', id: 13, label: 'Rust と Go の言い合い' }])) fail(`出来事の一覧: ${JSON.stringify(b.sources)}`);
  if (/\]\(</.test(b.text)) fail('出来事のラベルはリンクにしない (押せないものに URL は付けない)');

  // 題に括弧・強調・メンションがあっても、リンクやメンションを壊さない
  const c = expandCitationsDetailed('事件があった [e14]', refs, { labels });
  if (c.text !== '事件があった[事件 強調 1]') fail(`題の記号を除く: ${c.text}`);
  if (citationLabel('あ'.repeat(30)) !== `${'あ'.repeat(17)}…`) fail('ラベルは 18 文字まで');
  if (citationLabel('🐟'.repeat(30)) !== `${'🐟'.repeat(17)}…`) fail('絵文字の途中では切らない');

  // 出来事のラベルは 5 件まで (メニューに載る数)。6 件目以降は番号を消すだけ。同じ出来事は数えない
  const many = expandCitationsDetailed('[e1] [e2] [e3] [e4] [e5] [e6] [e1]', refs, { labels: { episode: (id) => `題${id}` } });
  if (many.sources.length !== 5) fail(`出来事のラベルは 5 件まで: ${many.sources.length}`);
  if (many.text.includes('題6')) fail('6 件目は本文にも出さない');

  // 記事: [p:カテゴリ/名前] を [名前の記事] にし、一覧に入れる。出来事と混ぜても出てきた順。実在しない記事・作り話のパスは消える
  const d = expandCitationsDetailed('たこは作者 [p:people/たこ]。決勝は荒れた [e12]。使い方は [p:topics/Claude Code]。', refs, { labels });
  if (d.text !== 'たこは作者[たこの記事]。決勝は荒れた[テトリス杯の決勝]。使い方は[Claude Codeの記事]。') fail(`記事のラベル: ${d.text}`);
  if (JSON.stringify(d.sources) !== JSON.stringify([{ kind: 'page', id: 7, label: 'たこの記事' }, { kind: 'episode', id: 12, label: 'テトリス杯の決勝' }, { kind: 'page', id: 8, label: 'Claude Codeの記事' }])) fail(`記事と出来事の一覧: ${JSON.stringify(d.sources)}`);
  // 実在しない記事 (作り話) は記号ごと消える。末尾の / は直して引く。同じ記事は一覧に 1 件
  const gone = expandCitationsDetailed('作り話 [p:people/いない] [p:people/たこ/] 同じ [p:people/たこ]', refs, { labels });
  if (gone.text !== '作り話[たこの記事] 同じ[たこの記事]') fail(`作り話のパスは消す・同じ記事は同じラベル: ${gone.text}`);
  if (gone.sources.length !== 1) fail(`記事の一覧は重複しない・作り話は入らない: ${JSON.stringify(gone.sources)}`);
  // `/` の無い [p:q] や添字 x[p:q/r] は引用にしない
  const slice = expandCitationsDetailed('範囲は [p:q] で、x[p:q/r] はそのまま', refs, { labels });
  if (slice.text !== '範囲は [p:q] で、x[p:q/r] はそのまま' || slice.sources.length !== 0) fail(`添字・範囲は触らない: ${slice.text}`);
  // ラベルの形でなければ、記事の記号は消すだけ (メニューが無いので)
  const legacy = expandCitationsDetailed('本文 [p:people/たこ] 続き', refs);
  if (legacy.text !== '本文 続き') fail(`ラベルなしは記号を消す: ${legacy.text}`);

  // 末尾のモデル名は従来どおり、ラベルの形でも付く
  const tagged = expandCitationsDetailed('本文 [1]', tableOf(1), { labels, label: 'deepseek' });
  if (!tagged.text.endsWith('\n\n-# deepseek')) fail(`モデルの表示は残る: ${tagged.text}`);
  console.log('citation labels ok (発言は[たこのメッセージ]のリンク / 出来事は[題]+一覧 / 重複は丸数字 / 5件まで)');
}

// --- 出典は本文に残さず、回答の下に並べる (below) ---
{
  const { expandCitationsDetailed } = formatModule;
  const labels = {
    below: true,
    message: (entry) => `${{ 1: 'たこ', 2: 'たこ', 3: 'さば' }[Number(entry.messageId.slice(-1))]}のメッセージ`,
    episode: (id) => ({ 12: 'テトリス杯の決勝', 13: '言い合い' })[id] ?? null,
    page: (path) => (path === 'people/たこ' ? { id: 7, label: 'たこの記事' } : null)
  };
  const out = expandCitationsDetailed('4月に書いてる [1]。7月にも [2]。決勝は荒れた [e12]。作者は [p:people/たこ]。作り話 [e99] [p:people/いない]。', tableOf(3), { labels });
  if (out.text !== '4月に書いてる。7月にも。決勝は荒れた。作者は。作り話。') fail(`本文に目印を残さない: ${out.text}`);
  if (/[\[\]①②]/.test(out.text)) fail(`括弧も丸数字も本文に出ない: ${out.text}`);
  if (JSON.stringify(out.messages) !== JSON.stringify([{ url: msgUrl(1), label: 'たこのメッセージ' }, { url: msgUrl(2), label: 'たこのメッセージ②' }])) fail(`発言は下に並べる (同じ名前は丸数字): ${JSON.stringify(out.messages)}`);
  if (JSON.stringify(out.sources) !== JSON.stringify([{ kind: 'episode', id: 12, label: 'テトリス杯の決勝' }, { kind: 'page', id: 7, label: 'たこの記事' }])) fail(`出来事と記事は一覧に: ${JSON.stringify(out.sources)}`);

  // 同じ発言を何度引いても 1 つ。引いていない発言は並ばない。自分の発言は並べない
  const again = expandCitationsDetailed('まず [1]、あとで [1]。', tableOf(3), { labels });
  if (again.text !== 'まず、あとで。' || again.messages.length !== 1) fail(`同じ発言は 1 つ: ${JSON.stringify(again)}`);
  const refs = tableOf(2);
  refs.add({ messageId: '100000000000000099', channelId: 'c1', guildId: 'g1', authorId: 'bot-1' });
  const mine = expandCitationsDetailed('自分の話 [3]。', refs, { labels, selfId: 'bot-1' });
  if (mine.text !== '自分の話。' || mine.messages.length !== 0) fail(`自分の発言は根拠にしない: ${JSON.stringify(mine)}`);

  // ボタンの数 (2 行 × 5) を超えた発言は並べない。本文の番号は消える
  const many = expandCitationsDetailed(Array.from({ length: 12 }, (_, i) => `[${i + 1}]`).join(' '), tableOf(12), { labels });
  if (many.messages.length !== 10 || /\[\d+\]/.test(many.text)) fail(`発言のボタンは 10 個まで: ${many.messages.length} ${many.text}`);

  // 添字は引用ではない (下に並べない)
  const index = expandCitationsDetailed('items[1] と grid[1][2]', tableOf(3), { labels });
  if (index.text !== 'items[1] と grid[1][2]' || index.messages.length !== 0) fail(`添字は触らない: ${index.text}`);

  // 末尾のモデル名は残る
  const tagged = expandCitationsDetailed('本文 [1]', tableOf(1), { labels, label: 'deepseek' });
  if (tagged.text !== '本文\n\n-# deepseek') fail(`モデルの表示は残る: ${JSON.stringify(tagged.text)}`);
  console.log('citation below ok (本文に目印を残さない / 発言はボタン / 出来事・記事はメニュー / 重複・自分の発言・上限)');
}

// ブラウザの通信の関門 (DNS リバインディング対策と、断る理由に IP を書かないこと)。
// package.json の check から呼ばれるのはこのファイルなので、ここから読み込む。
await import('./check-browser-guard.mjs');
