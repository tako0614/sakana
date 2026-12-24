// /memory コマンドの検証 (npm run check から呼ぶ)。
//   - status は管理者だけ。先に受け付けてから組み立て、読んだ割合・見込み・費用を出す
//   - pause で builder が区切りの境目で止まり、resume で外れる
//   - show / search / episode は誰でも開け、根拠の発言へのリンクが付く
//   - 記憶に入れたロール限定チャンネルの原文 (引用・根拠の発言とリンク) は、見られる人にだけ出す。
//     共有した画面は今のチャンネルか @everyone が読めるチャンネルのものだけ。agent は channelScope で絞る
//
// ARCHIVE_DB_PATH / MEMORY_DB_PATH を一時ファイルに向けて呼ぶこと。

import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MessageFlags, PermissionFlagsBits } from 'discord.js';
import Database from 'better-sqlite3';
import { ArticleTree } from '../laws/society/memory-wiki/lib/article-tree/store.ts';

process.env.MEMORY_TREE_SYSTEMD_UNIT = '';
const originalV3StatusPath = process.env.MEMORY_V3_BUILD_STATUS_PATH;
delete process.env.MEMORY_V3_BUILD_STATUS_PATH;
const { db: archive } = await import('../laws/society/archive/lib/db.js');
const { ensureModelBudget, reserveModelCall, finishModelCall } = await import('../laws/society/shared/ai/cost.js');
const store = await import('../laws/society/memory-wiki/lib/store.js');
const { runBuild, setPaused } = await import('../laws/society/memory-wiki/lib/build.js');
const { memoryCommand } = await import('../laws/society/memory-wiki/lib/command.js');
const { articleTreeView, handleMemoryComponent: handleMemoryV3Component } = await import('../laws/society/memory-wiki/lib/explore.js');
const { articleBuildControl, waitForArticleBuildResume } = await import('../laws/society/memory-wiki/lib/article-tree/control.js');
const { writeArticleOverview, articleOverviewSource } = await import('../laws/society/memory-wiki/lib/article-tree/root-overview.js');
const { migrateArticleBranchLeads } = await import('../laws/society/memory-wiki/lib/article-tree/branch-lead.js');

const GUILD = '910000000000000001';
const CHANNEL = '910000000000000010';
const ROLE_GATED = '910000000000000020';
const NSFW = '910000000000000030';
// 権限の偽物: CHANNEL と NSFW は誰でも読める、ROLE_GATED は gated の人だけ (@everyone は読めない)
const EVERYONE = { id: GUILD };
const allows = (allowed) => ({ has: () => allowed });
const fakeGuild = { id: GUILD, members: { fetch: async () => null }, roles: { everyone: EVERYONE }, channels: { cache: new Map([
  [CHANNEL, { id: CHANNEL, type: 0, permissionsFor: () => allows(true) }],
  [ROLE_GATED, { id: ROLE_GATED, type: 0, permissionsFor: (who) => allows(Boolean(who?.gated)) }],
  [NSFW, { id: NSFW, type: 0, nsfw: true, permissionsFor: () => allows(true) }]
]) } };
store.resetTree(GUILD);
store.savePublicChannels(GUILD, [CHANNEL]);
store.ensureSeeds(GUILD);
archive.prepare('DELETE FROM messages WHERE guild_id = ?').run(GUILD);
archive.prepare("INSERT OR REPLACE INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, char_count) VALUES ('1400000000000000001', ?, ?, 'u', 'たこ', '統治機能を作った', ?, 8)")
  .run(GUILD, CHANNEL, Date.now() - 3_600_000);
archive.prepare("INSERT OR REPLACE INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, char_count) VALUES ('1400000000000000002', ?, ?, 'u', 'たこ', 'ロール限定の段落', ?, 9)")
  .run(GUILD, ROLE_GATED, Date.now() - 1_800_000);
store.recordSegment(GUILD, { channelId: CHANNEL, fromId: '1', toId: '2', fromMs: 0, toMs: 1, messages: 400, chars: 9000 }, { status: 'done', now: Date.now() - 600_000 });
store.setState(`totals:${GUILD}`, { messages: 1000, channels: 1, at: Date.now() });
store.ensureNode(GUILD, 'people/たこ', { summary: 'sakana の作者' });
store.ensureNode(GUILD, 'projects/sakana-bot', { summary: 'Discord の bot' });
store.addPending(GUILD, 'people/たこ', ['sakana bot を作っている [e1]']);   // 知識が足されたページだけが記憶として出る
store.writePage(GUILD, 'people/たこ', { body: 'sakana bot を作っている [[projects/sakana-bot|sakana project]] [e1]' });
const episode = store.insertEpisode(GUILD, { title: '統治機能を作った', summary: 'たこが統治機能を作った。', channelId: CHANNEL,
  atMs: Date.now() - 3_600_000, endMs: Date.now() - 3_600_000, sources: ['1400000000000000001'], importance: 2 });
store.linkEpisodeNodes(GUILD, episode, ['people/たこ'], Date.now());
// 費用の台帳に記憶の呼び出しを1件
const reservation = reserveModelCall({ model: 'z-ai/glm-5.3-flash', messages: [{ role: 'user', content: 'x' }], outputTokens: 10, guildId: GUILD, role: 'memory-segment' });
finishModelCall(reservation, { usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.0033 } });

const interaction = ({ sub, admin = true, gated = false, options = {} }) => {
  const calls = [];
  return {
    calls,
    guildId: GUILD,
    guild: fakeGuild,
    inCachedGuild: () => true,
    user: { id: 'u1', username: 'tako', displayName: 'tako', avatar: null },
    member: { id: 'u1', gated, permissions: { has: (flag) => admin && flag === PermissionFlagsBits.ManageGuild } },
    options: { getSubcommand: () => sub, getString: (name) => options[name] ?? null, getChannel: () => options.channel },
    reply: async (payload) => { calls.push(['reply', payload]); },
    deferReply: async (payload) => { calls.push(['deferReply', payload]); },
    editReply: async (payload) => { calls.push(['editReply', payload]); }
  };
};
// 返事は誰にも通知しない形 ({ content, allowedMentions }) で来る
const replyText = (payload) => (typeof payload === 'string' ? payload : payload.content);
const embedText = (payload) => {
  const embed = payload.embeds?.[0]?.toJSON?.() ?? payload.embeds?.[0];
  return [embed?.description ?? '', ...(embed?.fields ?? []).map((f) => `${f.name}: ${f.value}`)].join('\n');
};

// status は管理者だけ
const outsider = interaction({ sub: 'status', admin: false });
await memoryCommand.execute(outsider);
assert.deepEqual(outsider.calls.map((c) => c[0]), ['reply'], 'non-admins get a refusal without work');

const status = interaction({ sub: 'status' });
await memoryCommand.execute(status);
assert.deepEqual(status.calls.map((c) => c[0]), ['deferReply', 'editReply'], 'status must defer before reading the databases');
const shown = embedText(status.calls[1][1]);
assert.match(shown, /400 \/ 1,000 件 \(40\.0%\)/, 'progress against the counted total');
assert.match(shown, /あと約/, 'an ETA from the last hour');
assert.match(shown, /\$0\.003/, 'memory spending from the ledger');
assert.match(shown, /1 \/ 1 を最新まで読んだ|0 \/ 1 を最新まで読んだ/, 'channel progress');
assert.match(shown, /V3 再構築.*進捗情報なし/s, 'V3 stays distinct from the current builder');

// V3 is rebuilt in a separate database. The bot only reads an operator-supplied
// aggregate status file, and a file for another guild must not expose its data.
const statusDir = mkdtempSync(join(tmpdir(), 'sakana-memory-v3-status-'));
const statusPath = join(statusDir, 'status.json');
process.env.MEMORY_V3_BUILD_STATUS_PATH = statusPath;
try {
  const v3 = {
    guildId: GUILD, phase: 'rebuilding', updatedAt: Date.now(), windows: 14,
    messages: 400, expectedMessages: 1000, episodes: 8, claims: 5,
    articles: 3, spentUsd: 0.75, budgetUsd: 2
  };
  writeFileSync(statusPath, JSON.stringify(v3));
  const current = interaction({ sub: 'status' });
  await memoryCommand.execute(current);
  const currentText = embedText(current.calls[1][1]);
  assert.match(currentText, /V3 再構築.*再構築中.*400 \/ 1,000 件 \(40\.0%\)/s);
  assert.match(currentText, /区間 14.*出来事 8 \/ 主張 5 \/ 記事 3.*\$0\.750 \/ \$2\.000/s);
  assert.match(currentText, /更新 <t:\d+:R>/);
  assert.match(currentText, /400 \/ 1,000 件 \(40\.0%\)/, 'V2 remains visible alongside V3');

  writeFileSync(statusPath, JSON.stringify({ ...v3, guildId: 'other', error: 'secret other guild' }));
  const foreign = interaction({ sub: 'status' });
  await memoryCommand.execute(foreign);
  assert.match(embedText(foreign.calls[1][1]), /V3 再構築 \(別DB\): 進捗情報なし/);
  assert.doesNotMatch(embedText(foreign.calls[1][1]), /secret other guild/);

  writeFileSync(statusPath, JSON.stringify({ ...v3, phase: 'failed', updatedAt: Date.now() - 300_000, error: 'build failed' }));
  const failed = interaction({ sub: 'status' });
  await memoryCommand.execute(failed);
  assert.match(embedText(failed.calls[1][1]), /V3 再構築 \(別DB\): 失敗.*⚠ 更新が2分以上前.*エラー: build failed/s);

  writeFileSync(statusPath, JSON.stringify({ ...v3, phase: 'rebuilding', error: 'retrying window' }));
  const retry = interaction({ sub: 'status' });
  await memoryCommand.execute(retry);
  assert.match(embedText(retry.calls[1][1]), /再構築中.*エラー: retrying window/s);

  writeFileSync(statusPath, JSON.stringify({ ...v3, phase: 'paused', updatedAt: Date.now() - 300_000, reason: 'OpenAI key provisioning' }));
  const paused = interaction({ sub: 'status' });
  await memoryCommand.execute(paused);
  const pausedText = embedText(paused.calls[1][1]);
  assert.match(pausedText, /一時停止中.*理由: OpenAI key provisioning/s);
  assert.doesNotMatch(pausedText, /⚠ 更新が2分以上前/, 'intentional pause is not stale-running');

  writeFileSync(statusPath, JSON.stringify({ ...v3, phase: 'budget', error: 'budget reached' }));
  const budgetStop = interaction({ sub: 'status' });
  await memoryCommand.execute(budgetStop);
  assert.match(embedText(budgetStop.calls[1][1]), /予算上限で停止.*エラー: budget reached/s);

  writeFileSync(statusPath, JSON.stringify({ ...v3, messages: 'raw messages should not render' }));
  const malformed = interaction({ sub: 'status' });
  await memoryCommand.execute(malformed);
  assert.match(embedText(malformed.calls[1][1]), /V3 再構築 \(別DB\): 進捗情報なし/);
  assert.doesNotMatch(embedText(malformed.calls[1][1]), /raw messages should not render/);
} finally {
  if (originalV3StatusPath === undefined) delete process.env.MEMORY_V3_BUILD_STATUS_PATH;
  else process.env.MEMORY_V3_BUILD_STATUS_PATH = originalV3StatusPath;
  rmSync(statusDir, { recursive: true, force: true });
}

// pause で builder が止まる
await memoryCommand.execute(interaction({ sub: 'pause' }));
let called = 0;
const stopped = await runBuild({ guildId: GUILD, call: async () => { called += 1; return { json: {} }; } });
assert.equal(stopped.stopped, 'paused', 'a paused builder must stop before calling the model');
assert.equal(called, 0);
const resume = interaction({ sub: 'resume' });
await memoryCommand.execute(resume);
assert.match(replyText(resume.calls[1][1]), /再開しました/);
assert.deepEqual(resume.calls[1][1].allowedMentions, { parse: [] }, 'replies never ping');
assert.equal(store.getState(`pause:${GUILD}`), null);
setPaused(GUILD, null);

// 追加したチャンネル: @everyone が見られないチャンネルとその下のスレッドを控えに入れる
const { readableChannels } = await import('../laws/society/memory-wiki/lib/snapshot.js');
const THREAD = '910000000000000021';
const PRIVATE_THREAD = '910000000000000022';
const guild = { id: GUILD, channels: { cache: new Map([
  [THREAD, { id: THREAD, parentId: ROLE_GATED, isThread: () => true, type: 11 }],
  [PRIVATE_THREAD, { id: PRIVATE_THREAD, parentId: ROLE_GATED, isThread: () => true, type: 12 }]
]) }, roles: {}, members: {} };
const include = interaction({ sub: 'include', options: {} });
include.options.getChannel = () => ({ id: ROLE_GATED });
include.client = { guilds: { cache: new Map() } };
await memoryCommand.execute(include);
assert.match(replyText(include.calls[1][1]), /記憶に入れます/);
assert.deepEqual(store.includedChannels(GUILD), [ROLE_GATED]);
const readable = readableChannels(guild, { threadsOf: () => ['910000000000000023'] });
assert.ok(readable.includes(ROLE_GATED) && readable.includes(THREAD) && readable.includes('910000000000000023'), 'included channels bring their public threads');
assert.ok(!readable.includes(PRIVATE_THREAD), 'private threads under an included channel stay out');
const excluded = interaction({ sub: 'exclude', options: {} });
excluded.options.getChannel = () => ({ id: ROLE_GATED });
excluded.client = include.client;
await memoryCommand.execute(excluded);
assert.match(replyText(excluded.calls[1][1]), /外しました/);
assert.deepEqual(store.includedChannels(GUILD), []);

// /memory category: 一覧・昇格・削除 (管理者)
const category = (sub, options) => {
  const it = interaction({ sub, options });
  it.options.getSubcommandGroup = () => 'category';
  return it;
};
store.ensureSeeds(GUILD);
store.ensureNode(GUILD, 'others/レスバ集');
const listed = category('list', {});
await memoryCommand.execute(listed);
assert.match(embedText(listed.calls[1][1]), /others/);
const promote = category('add', { name: 'flamewars', description: 'レスバの記録', from: 'others/レスバ集' });
await memoryCommand.execute(promote);
assert.match(replyText(promote.calls[1][1]), /flamewars.*1 ページを移しました/);
// 昇格: others/レスバ集 そのものが最上位 flamewars になる (中身は直下へ)
assert.ok(store.getNode(GUILD, 'flamewars') && !store.getNode(GUILD, 'others/レスバ集'), 'add with from must promote the subtree to the new top level');
const drop = category('remove', { name: 'flamewars' });
await memoryCommand.execute(drop);
assert.ok(store.getNode(GUILD, 'others/flamewars'), 'remove must keep the pages under others');
const outsiderCategory = interaction({ sub: 'add', admin: false, options: { name: 'x' } });
outsiderCategory.options.getSubcommandGroup = () => 'category';
await memoryCommand.execute(outsiderCategory);
assert.deepEqual(outsiderCategory.calls.map((c) => c[0]), ['reply'], 'only admins can change categories');

// 誰でも開ける。根拠の発言にリンクが付く
const show = interaction({ sub: 'show', admin: false, options: { path: 'people/たこ' } });
await memoryCommand.execute(show);
assert.match(embedText(show.calls[1][1]), /sakana bot を作っている/);
const ep = interaction({ sub: 'episode', admin: false, options: { id: `e${episode}` } });
await memoryCommand.execute(ep);
assert.match(embedText(ep.calls[1][1]), new RegExp(`\\[1\\]\\(https://discord\\.com/channels/${GUILD}/${CHANNEL}/1400000000000000001\\)`), 'episode sources must link to Discord');
const search = interaction({ sub: 'search', admin: false, options: { query: '統治機能' } });
await memoryCommand.execute(search);
assert.match(embedText(search.calls[1][1]), /統治機能を作った/);

// url: 記憶のサイト (サーバーのメンバーだけが Discord ログインで読める) へのリンクを、押した人にだけ返す。存在しないものも本人にだけ断る。
// 設定 (MEMORY_SITE_PUBLIC_URL) があり、サイトが見せるサーバー (MEMORY_TREE_GUILD) でだけ出す
{
  const keys = ['MEMORY_SITE_PUBLIC_URL', 'GOVERNANCE_LAW_SITE_URL', 'MEMORY_TREE_GUILD', 'MEMORY_SITE_GUILD', 'MEMORY_SITE_GUILDS'];
  const savedEnv = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  for (const key of keys) delete process.env[key];
  process.env.MEMORY_TREE_GUILD = GUILD;
  const ask = async (options = {}, overrides = {}) => {
    const call = interaction({ sub: 'url', admin: false, options });
    Object.assign(call, overrides);
    await memoryCommand.execute(call);
    return call.calls[0][1];
  };
  const refused = (payload) => payload.flags === MessageFlags.Ephemeral && !payload.components;
  const linkOf = (payload) => payload.components?.[0]?.toJSON().components[0].url;

  assert.ok(refused(await ask()), 'without a site URL there is nothing to give');
  process.env.GOVERNANCE_LAW_SITE_URL = 'https://laws.example.test';
  const lawOnly = await ask();
  assert.ok(refused(lawOnly), 'the law site URL is not used for the wiki (the wiki may not be deployed yet)');
  assert.match(lawOnly.content, /まだありません/);
  delete process.env.GOVERNANCE_LAW_SITE_URL;
  process.env.MEMORY_SITE_PUBLIC_URL = 'http://evil.example';
  assert.ok(refused(await ask()), 'a plain http site is not used');
  process.env.MEMORY_SITE_PUBLIC_URL = 'https://wiki.example.test/';

  const home = interaction({ sub: 'url', admin: false });
  await memoryCommand.execute(home);
  assert.deepEqual(home.calls.map((entry) => entry[0]), ['reply'], 'anyone can ask, and it answers at once');
  const homeReply = home.calls[0][1];
  assert.equal(homeReply.flags, MessageFlags.Ephemeral, 'it answers only the asker (the channel is not filled with links)');
  assert.deepEqual(homeReply.allowedMentions, { parse: [] });
  assert.ok(!homeReply.content.includes('https://'), 'the link is only in the button');
  assert.equal(linkOf(homeReply), `https://wiki.example.test/${GUILD}/wiki`, 'a plain public URL: no token, no login');
  assert.ok(!/1回だけ|あなただけ/.test(homeReply.content), 'and no talk of one-time links');

  // サイトに載せていないサーバーでは、リンクを出さない。載せているが記憶がまだ無いサーバーも出さない
  assert.ok(refused(await ask({}, { guildId: '910000000000000999' })), 'a server the site does not list gets no link');
  process.env.MEMORY_TREE_GUILD = '910000000000000999';
  assert.ok(refused(await ask()), 'and this server gets none when the site lists only another one');
  process.env.MEMORY_TREE_GUILD = GUILD;
  process.env.MEMORY_SITE_GUILDS = `${GUILD} 910000000000000999`;
  const noBook = await ask({}, { guildId: '910000000000000999' });
  assert.ok(refused(noBook) && /まだできていません/.test(noBook.content), 'a listed server without a book gets no link either');
  assert.ok(linkOf(await ask()), 'the listed server with a book still gets one');
  assert.equal(linkOf(await ask()), `https://wiki.example.test/${GUILD}/wiki`, 'the link points into this server\'s own path');
  delete process.env.MEMORY_SITE_GUILDS;

  const page = await ask({ path: '/people/たこ/' });
  assert.equal(linkOf(page), `https://wiki.example.test/${GUILD}/wiki/people/%E3%81%9F%E3%81%93`, 'a page link encodes each part');
  assert.match(page.content, /people\/たこ — sakana の作者/);
  assert.ok(refused(await ask({ path: 'people/いない' })), 'an unknown page is refused');
  const byEpisode = await ask({ id: `E${episode}` });
  assert.equal(linkOf(byEpisode), `https://wiki.example.test/${GUILD}/e/${episode}`, 'an episode link');
  assert.match(byEpisode.content, /統治機能を作った/);
  for (const bad of ['e99999', 'abc', '1; DROP']) assert.ok(refused(await ask({ id: bad })), `an unknown episode (${bad}) is refused`);
  const mentions = await ask({ path: '@everyone <@&1>' });
  assert.ok(refused(mentions), 'a made-up path is refused, and never echoed with a ping');
  assert.deepEqual(mentions.allowedMentions, { parse: [] });

  // explore のボタンは、この設定で出る (後の explore の検査へ)
  globalThis.__restoreSiteEnv = () => {
    for (const key of keys) {
      if (savedEnv[key] === undefined) delete process.env[key]; else process.env[key] = savedEnv[key];
    }
  };
}

// Explicit V3-only mode reads the configured ArticleTree database, validates each
// source against the live archive and viewer ACL, and never falls back to V2.
{
  const dir = mkdtempSync(join(tmpdir(), 'sakana-memory-article-command-'));
  const articlePath = join(dir, 'articles.sqlite');
  const prior = {
    only: process.env.MEMORY_V3_ONLY,
    path: process.env.MEMORY_ARTICLE_TREE_DB_PATH,
    guild: process.env.MEMORY_ARTICLE_TREE_GUILD_ID
  };
  const articleDb = new Database(articlePath);
  try {
    const source = { id: '1400000000000000001', channelId: CHANNEL, authorId: 'u', authorName: 'たこ',
      createdAt: archive.prepare('SELECT created_at FROM messages WHERE guild_id=? AND message_id=?').get(GUILD, '1400000000000000001').created_at,
      editedAt: null, replyTo: null, content: '統治機能を作った' };
    const restrictedSource = { id: '1400000000000000002', channelId: ROLE_GATED, authorId: 'u', authorName: 'たこ',
      createdAt: archive.prepare('SELECT created_at FROM messages WHERE guild_id=? AND message_id=?').get(GUILD, '1400000000000000002').created_at,
      editedAt: null, replyTo: null, content: 'ロール限定の段落' };
    const tree = new ArticleTree(articleDb);
    const conv = [{ id: 'c1', sources: [source, restrictedSource] }];
    tree.publish('window1', { pages: [{ path: 'events/governance', title: '統治機能', summary: '既存概要を更新して仕様を追記。', aliases: [],
      paragraphs: [{ text: '# 統治機能\n統治機能を作った。[[projects/bot|Sakana]] の記録。', sourceIds: [source.id] },
        { text: '## 仕様\n次の段落。\n- 設定\n- 権限', sourceIds: [source.id] }] }, { path: 'projects/bot', title: 'Sakana', summary: '', aliases: [],
      paragraphs: [{ text: 'ボットの話。', sourceIds: [source.id] }] },
    { path: 'events', title: '出来事', summary: '', aliases: [], paragraphs: [{ text: 'この親記事固有の記録。', sourceIds: [source.id] }] },
    { path: 'secrets/partial', title: '部分公開', summary: '', aliases: [], paragraphs: [
      { text: '読める段落。', sourceIds: [source.id] }, { text: '読めない段落。', sourceIds: [restrictedSource.id] }] },
    ...Array.from({ length: 12 }, (_, i) => ({ path: `topics/sharedterm-${String(i + 1).padStart(2, '0')}`,
      title: `SharedTerm ${String(i + 1).padStart(2, '0')}`, summary: '', aliases: [],
      paragraphs: [{ text: `独立した SharedTerm ${String(i + 1).padStart(2, '0')} の記録。`, sourceIds: [source.id] }] }))],
    skipped: [] }, new Map([[source.id, source], [restrictedSource.id, restrictedSource]]), conv);
    articleDb.exec('CREATE TABLE article_path_redirects (path TEXT PRIMARY KEY, target TEXT NOT NULL REFERENCES article_pages(path))');
    articleDb.prepare('INSERT INTO article_path_redirects(path,target) VALUES (?,?)').run('old/governance', 'events/governance');
    writeArticleOverview(articleDb, [{ heading: '概要', text: 'このサーバーでは統治機能を皆で作ってきた。（1、2）',
      paths: ['events/governance'], sources: [articleOverviewSource(source)] },
    { heading: '共同開発', text: 'ボットを皆で育てる。', sources: [articleOverviewSource(source)] }]);
    articleDb.exec('CREATE TABLE article_branch_overview (path TEXT PRIMARY KEY, body TEXT NOT NULL)');
    articleDb.prepare('INSERT INTO article_branch_overview VALUES (?,?)').run('events', JSON.stringify([
      { heading: '概要', text: '統治機能を作った経緯をまとめた記事。', paths: ['events/governance'], sources: [articleOverviewSource(source)] }
    ]));
    assert.equal(migrateArticleBranchLeads(articleDb, tree, () => true, id => id === source.id ? source : undefined), 1);
    assert.equal(migrateArticleBranchLeads(articleDb, tree, () => true, () => undefined), 0);
    assert.equal(articleDb.prepare('SELECT count(*) FROM article_windows').pluck().get(), 1);
    assert.match(tree.read('events').paragraphs[0].text, /統治機能を作った経緯/);
    assert.match(tree.read('events').paragraphs[1].text, /親記事固有の記録/);
    const partialParagraphId = articleDb.prepare("SELECT id FROM article_paragraphs WHERE path='secrets/partial' AND text='読める段落。'").pluck().get();
    articleDb.close();
    process.env.MEMORY_V3_ONLY = '1';
    process.env.MEMORY_ARTICLE_TREE_DB_PATH = articlePath;
    process.env.MEMORY_ARTICLE_TREE_GUILD_ID = GUILD;
    const commandOptions = memoryCommand.data.toJSON().options;
    assert.ok(!commandOptions.some(option => option.name === 'episode'));
    assert.equal(commandOptions.find(option => option.name === 'search').description, '記事を探す');
    assert.deepEqual(commandOptions.find(option => option.name === 'url').options, []);
    const result = interaction({ sub: 'explore', options: { path: 'events/governance' } });
    await memoryCommand.execute(result);
    assert.match(embedText(result.calls[1][1]), /統治機能を作った/);
    assert.match(embedText(result.calls[1][1]), /https:\/\/discord\.com\/channels/);
    const article = result.calls[1][1].embeds[0].toJSON();
    assert.equal(article.title, '統治機能');
    assert.match(article.description, /^統治機能を作った/);
    assert.match(article.description, /\*\*仕様\*\*\n次の段落。\n- 設定\n- 権限/);
    assert.doesNotMatch(article.description, /既存概要を更新|^#{1,6} /m);
    const home = articleTreeView(GUILD, () => true);
    assert.match(home.embeds[0].toJSON().description, /^このサーバーでは/);
    assert.match(home.embeds[0].toJSON().description, /\*\*共同開発\*\*\nボットを皆で育てる/);
    assert.match(embedText(home), /統治機能を皆で作ってきた/);
    assert.match(embedText(home), /discord\.com\/channels/);
    assert.doesNotMatch(embedText(home), /（1、2）/);
    const rootArticles = home.components.flatMap(row => row.toJSON().components).find(part => part.placeholder === '📖 概要から記事を読む');
    assert.ok(rootArticles?.options.length,
      'the overview links open their ordinary article URLs');
    assert.doesNotMatch(embedText(articleTreeView(GUILD, () => false)), /統治機能を皆で作ってきた/);
    const cite = interaction({ sub: 'explore' });
    cite.customId = `memx:cite:m:${CHANNEL}:1400000000000000001`;
    cite.isStringSelectMenu = () => false;
    assert.equal(await handleMemoryV3Component(cite), true);
    assert.match(replyText(cite.calls[0][1]), /discord\.com\/channels/);
    const oldCitation = interaction({ sub: 'explore' });
    oldCitation.customId = 'memx:cite:e:1';
    oldCitation.isStringSelectMenu = () => false;
    assert.equal(await handleMemoryV3Component(oldCitation), true);
    assert.match(replyText(oldCitation.calls[0][1]), /この発言は開けません/);
    const denied = articleTreeView(GUILD, () => false, { path: 'events/governance' });
    assert.match(embedText(denied), /記事は開けないか、まだありません/);
    assert.doesNotMatch(embedText(denied), /統治機能|events\/governance/);
    const redirected = articleTreeView(GUILD, () => true, { path: 'old/governance' });
    assert.equal(redirected.embeds[0].toJSON().title, '統治機能', 'an exact old URL opens its redirect target');
    assert.match(embedText(redirected), /次の段落/);
    const excerpt = articleTreeView(GUILD, id => id === CHANNEL, { path: `~excerpt/${partialParagraphId}` });
    assert.match(embedText(excerpt), /読める段落/);
    assert.doesNotMatch(embedText(excerpt), /読めない段落|部分公開|secrets\/partial/);
    assert.match(excerpt.embeds[0].toJSON().title, /段落/);

    const directory = interaction({ sub: 'explore', options: { path: 'events' } });
    await memoryCommand.execute(directory);
    const directoryView = directory.calls[1][1];
    assert.match(directoryView.embeds[0].toJSON().description, /^統治機能を作った経緯/);
    assert.match(embedText(directoryView), /統治機能/);
    assert.match(embedText(directoryView), /親記事固有の記録/);
    assert.ok(!directoryView.components.some(row => row.toJSON().components.some(part => /子ページ|分類/.test(part.placeholder ?? ''))));
    const buttons = (view) => view.components.flatMap(row => row.toJSON().components);
    async function clickArticle(customId, values, { shared = false, channel = CHANNEL } = {}) {
      const int = interaction({ sub: 'explore' });
      int.customId = customId;
      int.values = values;
      int.isStringSelectMenu = () => Boolean(values);
      int.isModalSubmit = () => false;
      int.channel = fakeGuild.channels.cache.get(channel);
      int.channelId = channel;
      int.message = { flags: { has: () => !shared } };
      int.deferUpdate = async () => int.calls.push(['deferUpdate']);
      assert.equal(await handleMemoryV3Component(int), true);
      return int.calls.at(-1)[1];
    }
    const menu = buttons(directoryView).find(element => element.options);
    assert.doesNotMatch(JSON.stringify(menu.options), /既存概要を更新/);
    const opened = await clickArticle(menu.custom_id, [menu.options[0].value]);
    assert.match(embedText(opened), /統治機能を作った/);
    assert.match(embedText(opened), /次の段落/);
    assert.doesNotMatch(embedText(opened), /最近の出来事/);
    assert.ok(opened.components.length <= 5, 'related links, referrers and body paging fit Discord’s five rows');
    assert.ok(!buttons(opened).some(element => /年表|出来事/.test(element.label ?? element.placeholder ?? '')));
    const related = buttons(opened).find(element => element.options?.some(item => item.label.startsWith('🔗')));
    const target = await clickArticle(related.custom_id, [related.options.find(item => item.label.startsWith('🔗')).value]);
    assert.ok(buttons(target).some(element => element.options?.some(item => item.label.startsWith('↩ '))));
    const fallbackSearch = articleTreeView(GUILD, () => true, { path: 'events/governance', query: 'sharedterm' });
    assert.match(embedText(fallbackSearch), /topics\/sharedterm-01/, 'a related search falls back to Wiki-wide article search');
    const linkedSearch = articleTreeView(GUILD, () => true, { path: 'events/governance', query: 'Sakana' });
    assert.match(embedText(linkedSearch), /projects\/bot/, 'the topic search prioritizes a linked article');
    const fallbackButtons = buttons(fallbackSearch);
    const nextSearch = fallbackButtons.find(element => element.label === '次 ▶');
    assert.ok(nextSearch, 'Wiki-wide search results paginate past the first ten articles');
    const secondSearch = await clickArticle(nextSearch.custom_id);
    assert.match(embedText(secondSearch), /topics\/sharedterm-11/);
    const oldFolder = articleTreeView(GUILD, () => true, { path: 'topics' });
    assert.ok(buttons(oldFolder).some(element => element.label === '🔍 この話題を探す'));
    assert.equal(buttons(oldFolder).filter(element => element.options).length, 0,
      'an old virtual folder does not enumerate articles that share its path prefix');
    assert.doesNotMatch(JSON.stringify(buttons(oldFolder)), /topics\/sharedterm-/,
      'a virtual folder does not enumerate its path-prefix members');
    assert.match(embedText(await clickArticle(buttons(opened).find(element => element.label === '📢 みんなに見せる').custom_id)), /統治機能を作った/);
    const searchV3 = interaction({ sub: 'search', options: { query: '統治機能' } });
    await memoryCommand.execute(searchV3);
    assert.match(embedText(searchV3.calls[1][1]), /events\/governance/);
    assert.doesNotMatch(embedText(searchV3.calls[1][1]), /出来事/);
    assert.doesNotMatch(embedText(searchV3.calls[1][1]), /既存概要を更新/);
    archive.prepare('UPDATE messages SET deleted=1 WHERE message_id=?').run(source.id);
    assert.match(embedText(await clickArticle(menu.custom_id, [menu.options[0].value])), /記事は開けないか、まだありません/);
    archive.prepare('UPDATE messages SET deleted=0 WHERE message_id=?').run(source.id);
    const statusV3 = interaction({ sub: 'status' });
    await memoryCommand.execute(statusV3);
    const statusText = embedText(statusV3.calls[1][1]);
    assert.equal(statusV3.calls[1][1].embeds[0].toJSON().title, '🧠 記憶 V3');
    assert.doesNotMatch(statusText, /ページ 2 \/ 出来事|読んだ発言/);
    const pause = interaction({ sub: 'pause' });
    await memoryCommand.execute(pause);
    assert.match(replyText(pause.calls[1][1]), /停止を予約/);
    const phases = [];
    const boundary = waitForArticleBuildResume(articlePath, phase => phases.push(phase), 1);
    assert.deepEqual(phases, ['paused']);
    const add = interaction({ sub: 'include', options: { channel: fakeGuild.channels.cache.get(ROLE_GATED) } });
    await memoryCommand.execute(add);
    assert.match(replyText(add.calls[1][1]), /次回の対象に追加/);
    assert.deepEqual(articleBuildControl(articlePath).include, [ROLE_GATED]);
    const resume = interaction({ sub: 'resume' });
    await memoryCommand.execute(resume);
    await boundary;
    assert.deepEqual(phases, ['paused', 'rebuilding']);
    const legacyBlocked = interaction({ sub: 'episode', options: { id: 'e1' } });
    await memoryCommand.execute(legacyBlocked);
    assert.match(replyText(legacyBlocked.calls[1][1]), /memory search/);
  } finally {
    if (prior.only === undefined) delete process.env.MEMORY_V3_ONLY; else process.env.MEMORY_V3_ONLY = prior.only;
    if (prior.path === undefined) delete process.env.MEMORY_ARTICLE_TREE_DB_PATH; else process.env.MEMORY_ARTICLE_TREE_DB_PATH = prior.path;
    if (prior.guild === undefined) delete process.env.MEMORY_ARTICLE_TREE_GUILD_ID; else process.env.MEMORY_ARTICLE_TREE_GUILD_ID = prior.guild;
    try { articleDb.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}

// explore: メニューでたどる。部品は Discord の制限内で組み立てられる
const { citeControl, handleMemoryComponent, rootView } = await import('../laws/society/memory-wiki/lib/explore.js');
const explore = interaction({ sub: 'explore', admin: false, options: { path: '' } });
await memoryCommand.execute(explore);
const first = explore.calls[1][1];
const json = (view) => ({ embeds: view.embeds.map((e) => e.toJSON()), components: view.components.map((c) => c.toJSON()) });
const rootJson = json(first);
assert.match(rootJson.embeds[0].title, /記憶/);
const menu = rootJson.components.find((row) => row.components[0].type === 3).components[0];
const peopleOption = menu.options.find((option) => /people/.test(option.label));
assert.ok(peopleOption, 'the root menu lists top-level pages');

// 画面の切り替えは「先に受け付け (deferUpdate) → 書き換え (editReply)」の順で来ること (3秒の制限)。
// 新しいメッセージ (共有・自分で開く) はすぐ送る (deferReply → editReply は Discord が 500 で拒否した)
const click = (fields) => {
  const updates = [];
  const modals = [];
  const replies = [];
  let pending = null;
  const user = fields.user ?? { id: 'u1', displayName: 'tako', avatar: null, toString: () => '<@u1>' };
  return { updates, modals, replies, guildId: GUILD, guild: fakeGuild, member: { id: user.id }, inCachedGuild: () => true,
    isButton: () => !fields.values && !fields.fields, isStringSelectMenu: () => Boolean(fields.values),
    isModalSubmit: () => Boolean(fields.fields), createdTimestamp: Date.now(),
    update: async () => { throw new Error('acknowledge first (deferUpdate), then editReply'); },
    deferUpdate: async () => { pending = { kind: 'update' }; },
    deferReply: async () => { throw new Error('send new messages at once (deferReply then editReply got 500 from Discord)'); },
    editReply: async (view) => {
      if (!pending) throw new Error('editReply before acknowledging');
      if (pending.kind === 'update') updates.push(view); else replies.push({ ...view, flags: pending.flags });
    },
    reply: async (view) => { if (!fields.allowReply) throw new Error('should update in place'); replies.push(view); },
    followUp: async (view) => { replies.push(view); },
    showModal: async (modal) => { modals.push(modal); }, ...fields, user };
};
// Discord の制限: 部品の ID は1つのメッセージで重複しない・選択肢の値は1つのメニューで重複しない・
// 選択肢は25件まで・ID は100字まで・embed は合計6000字まで
const checkLimits = (view, label) => {
  const all = view.components.flatMap((row) => row.components);
  const ids = all.map((c) => c.custom_id).filter(Boolean);   // リンクボタンは custom_id を持たない
  assert.equal(new Set(ids).size, ids.length, `${label}: component ids must be unique within a message: ${ids.join(',')}`);
  for (const id of ids) assert.ok(id.length <= 100, `${label}: custom id too long: ${id}`);
  for (const menu of all.filter((c) => c.type === 3)) {
    const values = menu.options.map((o) => o.value);
    assert.equal(new Set(values).size, values.length, `${label}: select option values must be unique: ${values.join(',')}`);
    assert.ok(values.length >= 1 && values.length <= 25, `${label}: 1-25 options`);
  }
  for (const embed of view.embeds) {
    const size = (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.author?.name?.length ?? 0)
      + (embed.footer?.text?.length ?? 0) + (embed.fields ?? []).reduce((sum, f) => sum + f.name.length + f.value.length, 0);
    assert.ok(size <= 6000, `${label}: embed is ${size} chars`);
  }
  assert.ok(view.components.length <= 5, `${label}: at most 5 rows`);
};
const buttonsOf = (view) => view.components.flatMap((row) => row.components).filter((c) => c.type === 2 && c.custom_id);   // リンクボタンは別 (linkButtons)
const people = click({ customId: 'memx:open', values: [peopleOption.value] });
assert.equal(await handleMemoryComponent(people), true);
const peopleJson = json(people.updates[0]);
const takoOption = peopleJson.components.find((row) => row.components[0].type === 3).components[0].options.find((o) => /たこ/.test(o.label));
const tako = click({ customId: 'memx:open', values: [takoOption.value] });
await handleMemoryComponent(tako);
const takoJson = json(tako.updates[0]);
// 1つのメニューの中で値が重複すると Discord が拒否する (親ページで同じ出来事が子ページ経由で重複した)
for (const [label, view] of [['root', rootJson], ['people', peopleJson], ['tako', takoJson]]) checkLimits(view, label);
assert.match(takoJson.embeds[0].description, /sakana bot を作っている/);
// 本文の [[リンク]] は太字の名前に、[e12] は消して読みやすく
assert.doesNotMatch(takoJson.embeds[0].description, /\[\[|\[e\d+\]/, 'links and citations are rendered for people');
assert.match(takoJson.embeds[0].description, /\*\*sakana project\*\*/, 'Discord shows the explicit wiki link label');
assert.doesNotMatch(embedText({ embeds: takoJson.embeds }), /つながり:/, 'the old co-occurrence panel is gone');
assert.match(takoJson.embeds[0].author.name, /記憶 › people › たこ/, 'a page shows where it is');
const siteNodeId = takoOption.value.split(':')[1];
const pageMenu = takoJson.components.flatMap((row) => row.components).find((c) => c.type === 3 && c.custom_id === 'memx:open:pages');
assert.ok(pageMenu?.options.some((option) => option.label.includes('sakana project')), 'the current article body exposes its linked page in the navigation menu');
const siteButtons = (view) => view.components.flatMap((row) => row.components).filter((c) => c.type === 2 && c.custom_id?.startsWith('memx:site:'));
assert.deepEqual(siteButtons(takoJson).map((b) => b.custom_id), [`memx:site:n:${siteNodeId}`], 'a page has a button that opens it on the site');
assert.deepEqual(siteButtons(rootJson).map((b) => b.custom_id), ['memx:site:root'], 'the root has one for the site home');
assert.ok(siteButtons(takoJson).every((b) => /サイトで開く/.test(b.label)));
{
  // サイトが見せるのは MEMORY_TREE_GUILD のサーバーだけ。別のサーバーの画面にはボタンを出さない
  const savedGuild = process.env.MEMORY_TREE_GUILD;
  process.env.MEMORY_TREE_GUILD = '910000000000000999';
  const foreign = json(rootView(GUILD));
  assert.deepEqual(siteButtons(foreign), [], 'no site button when the site shows another server');
  process.env.MEMORY_TREE_GUILD = savedGuild;
}
assert.ok(buttonsOf(takoJson).some((b) => b.custom_id === `memx:n:${peopleOption.value.split(':')[1]}`), 'up goes to the parent');
const episodeOption = takoJson.components.flatMap((row) => row.components).filter((c) => c.type === 3)
  .flatMap((c) => c.options).find((o) => o.value.startsWith('e:'));
assert.ok(episodeOption, 'a page lists the episodes it was part of');
const openEpisode = click({ customId: 'memx:open', values: [episodeOption.value] });
await handleMemoryComponent(openEpisode);
const episodeJson = json(openEpisode.updates[0]);
checkLimits(episodeJson, 'episode');
const episodeId = store.getEpisode(GUILD, Number(episodeOption.value.split(':')[1])).id;
assert.deepEqual(siteButtons(episodeJson).map((b) => b.custom_id), [`memx:site:e:${episodeId}`], 'an episode has one too');
{
  // 押すと、押した人にだけサイトへのリンクが返る (共有した画面を、リンクで埋めない)
  const pressed = click({ customId: `memx:site:n:${siteNodeId}`, allowReply: true });
  assert.equal(await handleMemoryComponent(pressed), true);
  const reply = pressed.replies[0];
  assert.equal(reply.flags, MessageFlags.Ephemeral, 'the link goes only to whoever pressed');
  assert.equal(reply.components[0].toJSON().components[0].url, `https://wiki.example.test/${GUILD}/wiki/people/%E3%81%9F%E3%81%93`, 'a plain public URL');
  const gone = click({ customId: 'memx:site:n:999999', allowReply: true });
  await handleMemoryComponent(gone);
  assert.match(gone.replies[0].content, /サイトにありません/, 'a page that is gone says so');
  const mixed = click({ customId: 'memx:site:x:1', allowReply: true });
  await handleMemoryComponent(mixed);
  assert.match(mixed.replies[0].content, /サイトにありません/, 'a malformed target is refused');
}
{
  // サイトを公開していない (off) サーバーでは「サイトで開く」を出さない (開けないリンクを置かない)。画面そのものは Discord の中で使える
  store.setSiteAccess(GUILD, 'off');
  const closed = click({ customId: 'memx:open', values: [episodeOption.value] });
  await handleMemoryComponent(closed);
  assert.deepEqual(siteButtons(json(closed.updates[0])), [], 'no site button while the site is off');
  assert.ok(closed.updates[0].embeds.length > 0, 'the view itself still works while the site is off');
  store.setSiteAccess(GUILD, 'members');
  const open = click({ customId: 'memx:open', values: [episodeOption.value] });
  await handleMemoryComponent(open);
  assert.equal(siteButtons(json(open.updates[0])).length, 1, 'the button is back once the site is on');
}
{
  // 回答の根拠は同じメニューに並び、選んだ人にだけ開く (サイトが off でも)
  store.setSiteAccess(GUILD, 'off');
  const row = citeControl(GUILD, { messages: [], sources: [
    { kind: 'episode', id: episodeId, label: '統治機能を作った' }, { kind: 'episode', id: 999999, label: '無い出来事' },
    { kind: 'page', id: Number(siteNodeId), label: 'たこの記事' }, { kind: 'page', id: 999999, label: '無い記事' }
  ] });
  assert.ok(row, 'an existing episode makes a menu');
  const menu = row.toJSON().components[0];
  assert.equal(menu.custom_id, 'memx:cite');
  assert.deepEqual(menu.options.map((o) => o.value), [`e:${episodeId}`, `n:${siteNodeId}`], 'episodes and pages that are gone are not offered');
  assert.equal(menu.options[0].label, '[統治機能を作った]');
  assert.match(menu.options[0].description, /統治機能を作った/);
  assert.equal(menu.options[1].label, '[たこの記事]');
  assert.match(menu.options[1].description, /^記事 people\/たこ/);
  assert.equal(citeControl(GUILD, { messages: [], sources: [{ kind: 'episode', id: 999999, label: 'x' }, { kind: 'page', id: 999999, label: 'y' }] }), null, 'no menu without anything to open');
  assert.equal(citeControl(GUILD, { messages: [], sources: [] }), null);

  const pick = click({ customId: 'memx:cite', values: [`e:${episodeId}`], allowReply: true });
  assert.equal(await handleMemoryComponent(pick), true);
  assert.equal(pick.replies.length, 1, 'one new message');
  assert.equal(pick.replies[0].flags, MessageFlags.Ephemeral, 'the episode opens only for whoever picked it');
  assert.equal(pick.updates.length, 0, 'the answer itself is left as it was');
  const shown = json(pick.replies[0]);
  assert.match(shown.embeds[0].title ?? shown.embeds[0].description, /統治機能を作った/, 'it shows the episode');
  assert.deepEqual(siteButtons(shown), [], 'no site button while the site is off');
  checkLimits(shown, 'cite');

  // 発言と記憶が混ざっていても同じ1行に入る。発言のリンクを出す前に選んだ人の権限を確認する
  const messageUrl = (n) => `https://discord.com/channels/${GUILD}/${CHANNEL}/14000000000000000${String(n).padStart(2, '0')}`;
  const mixed = citeControl(GUILD, {
    sources: [{ kind: 'episode', id: episodeId, label: '統治機能を作った' }],
    messages: Array.from({ length: 7 }, (_, i) => ({ url: messageUrl(i + 1), label: `たこのメッセージ${i + 1}` }))
  }).toJSON();
  assert.equal(mixed.components.length, 1);
  const mixedMenu = mixed.components[0];
  assert.equal(mixedMenu.placeholder, '根拠');
  assert.equal(mixedMenu.options.length, 8);
  assert.equal(mixedMenu.options[0].value, `m:${CHANNEL}:1400000000000000001`);
  assert.equal(mixedMenu.options.at(-1).value, `e:${episodeId}`);
  assert.equal(citeControl(GUILD, { sources: [], messages: [
    { url: 'https://evil.example/x', label: 'x' },
    { url: messageUrl(1).replace(GUILD, '910000000000000002'), label: '別のサーバー' }
  ] }), null, 'only message links to this guild can be selected');

  const original = click({ customId: 'memx:cite', values: [mixedMenu.options[0].value], allowReply: true });
  await handleMemoryComponent(original);
  assert.equal(original.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(original.replies[0].content, `[元の発言を開く](<${messageUrl(1)}>)`);
  const single = citeControl(GUILD, { sources: [], messages: [{ url: messageUrl(1), label: '発言' }] }).toJSON().components[0];
  assert.equal(single.type, 2, 'one source uses a small button');
  assert.equal(single.label, '根拠');
  const pressed = click({ customId: single.custom_id, allowReply: true });
  await handleMemoryComponent(pressed);
  assert.deepEqual(pressed.replies, original.replies, 'the button uses the same private link');
  const hidden = click({ customId: 'memx:cite', values: [`m:${ROLE_GATED}:1400000000000000001`], allowReply: true });
  await handleMemoryComponent(hidden);
  assert.equal(hidden.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(hidden.replies[0].content, 'この発言は開けません。');

  // 記事を選ぶと、その記事の画面が選んだ人にだけ出る
  const pickPage = click({ customId: 'memx:cite', values: [`n:${siteNodeId}`], allowReply: true });
  assert.equal(await handleMemoryComponent(pickPage), true);
  assert.equal(pickPage.replies.length, 1);
  assert.equal(pickPage.replies[0].flags, MessageFlags.Ephemeral, 'the page opens only for whoever picked it');
  assert.match(JSON.stringify(json(pickPage.replies[0]).embeds[0]), /たこ/, 'it shows the page');
  assert.deepEqual(siteButtons(json(pickPage.replies[0])), [], 'no site button while the site is off');
  // 形の違う値は何も開かない (値は利用者が書き換えられる)
  for (const value of ['x:1', 'n:abc', 'e:abc', 'e:1:2', '../e:1', 'e:1234567890123']) {
    const bad = click({ customId: 'memx:cite', values: [value], allowReply: true });
    assert.equal(await handleMemoryComponent(bad), true);
    assert.equal(bad.replies.length, 0, `${value} opens nothing`);
  }
  store.setSiteAccess(GUILD, 'members');
}
assert.match(episodeJson.embeds[0].description, /discord\.com\/channels/, 'episode view links its sources');
// 開いたページへ戻れる
const takoId = takoOption.value.split(':')[1];
assert.ok(buttonsOf(episodeJson).some((b) => b.custom_id === `memx:n:${takoId}` && /たこ/.test(b.label)), 'the episode leads back to the page it was opened from');

// 年表: 古い順に並び、ページから開ける
const timelineButton = buttonsOf(takoJson).find((b) => b.custom_id.startsWith('memx:t:'));
assert.ok(timelineButton, 'a page with episodes offers a timeline');
const timeline = click({ customId: timelineButton.custom_id });
await handleMemoryComponent(timeline);
const timelineJson = json(timeline.updates[0]);
checkLimits(timelineJson, 'timeline');
assert.match(timelineJson.embeds[0].title, /年表/);
const days = [...timelineJson.embeds[0].description.matchAll(/\*\*(\d{4}-\d{2}-\d{2})\*\*/g)].map((m) => m[1]);
assert.ok(days.length >= 1 && days.every((d, i) => i === 0 || days[i - 1] <= d), 'the timeline runs oldest first: ' + days.join(','));

// 探す: ボタンで入力欄を出し、送られた語で結果を出す
const searchButton = click({ customId: 'memx:s' });
await handleMemoryComponent(searchButton);
assert.equal(searchButton.modals.length, 1, 'search opens a modal');
assert.equal(searchButton.modals[0].toJSON().custom_id, 'memx:q');
const submitted = click({ customId: 'memx:q', fields: { getTextInputValue: (id) => (id === 'query' ? 'たこ' : '') } });
assert.equal(await handleMemoryComponent(submitted), true);
const searchJson = json(submitted.updates[0]);
checkLimits(searchJson, 'search');
assert.match(searchJson.embeds[0].description, /たこ/, 'search finds the page');
const found = searchJson.components.find((row) => row.components[0].type === 3)?.components[0].options.find((o) => o.value === takoOption.value);
assert.ok(found, 'search results can be opened');
const back = click({ customId: 'memx:root' });
await handleMemoryComponent(back);
assert.match(json(back.updates[0]).embeds[0].title, /記憶/);
assert.equal(await handleMemoryComponent(click({ customId: 'archive:reset:1' })), false, 'other components pass through');

// 共有: 📢 で今の画面をチャンネルに出す (本人だけではないメッセージ)。出したものは誰でも操作でき、🔎 で自分だけに開ける
const shareId = buttonsOf(takoJson).find((b) => b.custom_id.startsWith('memx:share:'))?.custom_id;
assert.equal(shareId, `memx:share:n:${takoId}:0`, 'a private view offers to share itself');
for (const view of [episodeJson, timelineJson]) assert.ok(buttonsOf(view).some((b) => b.custom_id.startsWith('memx:share:')), 'episodes and timelines can be shared');
const share = click({ customId: shareId, allowReply: true, channel: { nsfw: false }, guild: { channels: { cache: new Map() } } });
await handleMemoryComponent(share);
assert.equal(share.replies.length, 1);
assert.equal(share.replies[0].flags, undefined, 'the shared view is a normal message');
assert.match(share.replies[0].content, /<@u1> が記憶を共有/);
assert.deepEqual(share.replies[0].allowedMentions, { parse: [] }, 'sharing does not ping');
const sharedJson = json(share.replies[0]);
checkLimits(sharedJson, 'shared');
assert.match(sharedJson.embeds[0].description, /sakana bot を作っている/);
const mineId = buttonsOf(sharedJson).find((b) => b.custom_id.startsWith('memx:mine:'))?.custom_id;
assert.ok(mineId && !buttonsOf(sharedJson).some((b) => b.custom_id.startsWith('memx:share:')), 'a shared view offers to open it privately instead');
// 共有したメッセージでの操作はそのメッセージを書き換え、共有した人の一行を残す
const sharedMessage = { content: share.replies[0].content, flags: { has: () => false } };
const together = click({ customId: 'memx:root', message: sharedMessage, user: { id: 'u2', toString: () => '<@u2>' } });
await handleMemoryComponent(together);
assert.equal(together.updates[0].content, `${sharedMessage.content} · 最後に操作: <@u2>`, 'navigating a shared view keeps who shared it and shows who moved it');
const again = click({ customId: 'memx:root', message: { ...sharedMessage, content: together.updates[0].content } });
await handleMemoryComponent(again);
assert.equal(again.updates[0].content, `${sharedMessage.content} · 最後に操作: <@u1>`, 'only the latest operator is shown');
assert.deepEqual(again.updates[0].allowedMentions, { parse: [] }, 'naming the operator does not ping');
assert.ok(buttonsOf(json(together.updates[0])).some((b) => b.custom_id.startsWith('memx:mine:')), 'it stays a shared view');
const mine = click({ customId: mineId, allowReply: true, message: sharedMessage });
await handleMemoryComponent(mine);
assert.equal(mine.replies[0].flags, MessageFlags.Ephemeral, 'opening privately is only for the clicker');
assert.ok(buttonsOf(json(mine.replies[0])).some((b) => b.custom_id.startsWith('memx:share:')));
// 共有する画面は合計の大きさに収める (大きいページで 40005 Message size exceeds maximum allowed になった)。
// 本人だけの画面は削らない
// (本番の あかり のページ: 本文 3800 字 + 出来事のメニュー 25 件の説明 100 字ずつ で 18KB)
const { SHARED_BYTES, fitShared } = await import('../laws/society/memory-wiki/lib/explore.js');
const { ActionRowBuilder, EmbedBuilder, StringSelectMenuBuilder } = await import('discord.js');
const bytesOf = (view) => Buffer.byteLength(JSON.stringify(json(view)));
const bigView = () => ({
  content: '-# 共有',
  embeds: [new EmbedBuilder().setTitle('あかり').setDescription('猫語で話す bot 開発者。'.repeat(320).slice(0, 3800))],
  components: [new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('memx:open:episodes').setPlaceholder('出来事')
    .addOptions(Array.from({ length: 25 }, (_, i) => ({ label: `出来事${i} `.repeat(8).slice(0, 100), value: `e:${i}:1`, description: 'あ'.repeat(100) }))))]
});
assert.ok(bytesOf(bigView()) > SHARED_BYTES, `the sample is over the limit (${bytesOf(bigView())} bytes)`);
const fitted = fitShared(bigView());
assert.ok(bytesOf(fitted) <= SHARED_BYTES, `a shared view fits (${bytesOf(fitted)} bytes)`);
const featuredOptions = Array.from({ length: 22 }, (_, i) => ({ label: `Wiki記事 ${i + 1}`, value: `article-${i}` }));
const featuredView = fitShared({ content: '', embeds: [new EmbedBuilder().setDescription('Wikiの概要')], components: [
  new ActionRowBuilder().addComponents(new StringSelectMenuBuilder().setCustomId('memx:a3:open:featured')
    .setPlaceholder('関連記事を読む').addOptions(featuredOptions))
] });
assert.equal(fitShared(featuredView).components[0].toJSON().components[0].options.length, 22);
assert.match(json(fitted).embeds[0].description, /^猫語で話す bot 開発者。/, 'the shared view still shows the page');
assert.ok(json(fitted).components[0].components[0].options.length >= 5, 'and keeps a menu');
checkLimits(json(fitted), 'big shared');

// NSFW チャンネルの出来事は NSFW でないチャンネルに共有しない
const episodeShare = buttonsOf(episodeJson).find((b) => b.custom_id.startsWith('memx:share:')).custom_id;
const episodeChannel = store.getEpisode(GUILD, Number(episodeShare.split(':')[3])).channel_id;
const nsfwShare = click({ customId: episodeShare, allowReply: true, channel: { nsfw: false },
  guild: { channels: { cache: new Map([[episodeChannel, { nsfw: true }]]) } } });
await handleMemoryComponent(nsfwShare);
assert.equal(nsfwShare.replies[0].flags, MessageFlags.Ephemeral);
assert.match(nsfwShare.replies[0].content, /NSFW/);

// 記憶に入れたロール限定チャンネル: 要約は誰にでも出すが、原文 (引用・根拠の発言とリンク) は見られる人にだけ
const SECRET = '1400000000000000002';
store.savePublicChannels(GUILD, [CHANNEL, ROLE_GATED]);
archive.prepare("INSERT OR REPLACE INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, char_count) VALUES (?, ?, ?, 'u', 'たこ', '秘密の作戦会議をした', ?, 10)")
  .run(SECRET, GUILD, ROLE_GATED, Date.now() - 1_800_000);
const gatedEpisode = store.insertEpisode(GUILD, { title: '作戦会議', summary: 'たこが作戦会議を開いた。', channelId: ROLE_GATED,
  atMs: Date.now() - 1_800_000, endMs: Date.now() - 1_800_000, sources: [SECRET], highlights: [SECRET], importance: 2 });
const HIDDEN = /見られないチャンネルの発言は省きました/;
const secretLink = new RegExp(`${ROLE_GATED}/${SECRET}`);
const descriptionOf = (view) => json(view).embeds[0].description;
const insider = { id: 'u3', gated: true, toString: () => '<@u3>' };
// 本人だけの画面: 押した人がそのチャンネルを見られなければ、本文もリンクも出さない
const outsiderView = click({ customId: `memx:e:${gatedEpisode}:0` });
await handleMemoryComponent(outsiderView);
assert.match(descriptionOf(outsiderView.updates[0]), /たこが作戦会議を開いた/, 'the summary stays for everyone');
assert.doesNotMatch(descriptionOf(outsiderView.updates[0]), /秘密の作戦会議/, 'a quote from a role-gated channel must not reach someone who cannot see it');
assert.doesNotMatch(descriptionOf(outsiderView.updates[0]), secretLink, 'nor its link');
assert.match(descriptionOf(outsiderView.updates[0]), HIDDEN, 'say that quotes were left out');
const insiderView = click({ customId: `memx:e:${gatedEpisode}:0`, user: insider, member: insider });
await handleMemoryComponent(insiderView);
assert.match(descriptionOf(insiderView.updates[0]), /秘密の作戦会議/, 'someone who can see the channel gets the quote');
assert.match(descriptionOf(insiderView.updates[0]), secretLink);
// 自分で開く (ephemeral) も押した人の権限で
const mineGated = click({ customId: `memx:mine:e:${gatedEpisode}:0`, allowReply: true, message: { content: '-# 共有', flags: { has: () => false } } });
await handleMemoryComponent(mineGated);
assert.doesNotMatch(descriptionOf(mineGated.replies[0]), /秘密の作戦会議/);
// 共有した画面: 見られる人が共有しても、今のチャンネルか @everyone が読めるチャンネルの原文だけ
const sharedElsewhere = click({ customId: `memx:share:e:${gatedEpisode}:0`, allowReply: true, user: insider, member: insider, channelId: CHANNEL });
await handleMemoryComponent(sharedElsewhere);
assert.equal(sharedElsewhere.replies[0].flags, undefined);
assert.doesNotMatch(descriptionOf(sharedElsewhere.replies[0]), /秘密の作戦会議/, 'sharing into another channel leaves the gated quote out');
assert.doesNotMatch(descriptionOf(sharedElsewhere.replies[0]), secretLink);
assert.match(descriptionOf(sharedElsewhere.replies[0]), HIDDEN);
const sharedHere = click({ customId: `memx:share:e:${gatedEpisode}:0`, allowReply: true, user: insider, member: insider, channelId: ROLE_GATED });
await handleMemoryComponent(sharedHere);
assert.match(descriptionOf(sharedHere.replies[0]), /秘密の作戦会議/, 'sharing inside the source channel may quote it');
// 共有したメッセージを見られる人が操作しても、共有の決まりのまま
const onShared = click({ customId: `memx:e:${gatedEpisode}:0`, user: insider, member: insider, channelId: CHANNEL,
  message: { content: '-# 共有', flags: { has: () => false } } });
await handleMemoryComponent(onShared);
assert.doesNotMatch(descriptionOf(onShared.updates[0]), /秘密の作戦会議/, 'a shared message never shows a gated quote outside its channel');
// @everyone が読めるチャンネルの原文は、どこに共有しても出る
const sharedPublic = click({ customId: `memx:share:e:${episode}:0`, allowReply: true, channelId: '910000000000000099' });
await handleMemoryComponent(sharedPublic);
assert.match(descriptionOf(sharedPublic.replies[0]), new RegExp(`${CHANNEL}/1400000000000000001`), 'public quotes can be shared anywhere');
// /memory episode も開いた人の権限で
const episodeOutsider = interaction({ sub: 'episode', admin: false, options: { id: `e${gatedEpisode}` } });
await memoryCommand.execute(episodeOutsider);
assert.match(embedText(episodeOutsider.calls[1][1]), /作戦会議/);
assert.doesNotMatch(embedText(episodeOutsider.calls[1][1]), /秘密の作戦会議/);
assert.doesNotMatch(embedText(episodeOutsider.calls[1][1]), secretLink, '/memory episode must not link a channel the viewer cannot see');
assert.match(embedText(episodeOutsider.calls[1][1]), HIDDEN);
const episodeInsider = interaction({ sub: 'episode', admin: false, gated: true, options: { id: `e${gatedEpisode}` } });
await memoryCommand.execute(episodeInsider);
assert.match(embedText(episodeInsider.calls[1][1]), /秘密の作戦会議/);
assert.match(embedText(episodeInsider.calls[1][1]), secretLink);
// agent の memory ツール: 依頼した人の channelScope を渡すと、その人が読めないチャンネルの原文と引用番号を出さない
const { runMemoryTool, runMemoryToolWithMeaning } = await import('../laws/society/memory-wiki/lib/tool.js');
const { RefTable } = await import('../laws/society/vex-bot/agent/format.js');
const toolRefs = { entries: [], add(entry) { this.entries.push(entry); return this.entries.length; } };
const scoped = runMemoryTool({ guildId: GUILD, refs: toolRefs, channelScope: { mode: 'exclude', ids: [ROLE_GATED] } }, { episode: `e${gatedEpisode}` });
assert.doesNotMatch(scoped, /秘密の作戦会議/);
assert.match(scoped, HIDDEN);
assert.equal(toolRefs.entries.length, 0, 'no citation number for a hidden quote');
assert.match(runMemoryTool({ guildId: GUILD, channelScope: { mode: 'all', ids: [] } }, { episode: `e${gatedEpisode}` }), /秘密の作戦会議/);
assert.match(runMemoryTool({ guildId: GUILD }, { episode: `e${gatedEpisode}` }), /秘密の作戦会議/, 'without a scope (builder CLI) nothing changes');
{
  const sourceArchive = new Database(':memory:');
  sourceArchive.exec(`CREATE TABLE channels (channel_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE messages (message_id TEXT PRIMARY KEY, guild_id TEXT, channel_id TEXT, author_id TEXT, author_name TEXT, content TEXT, created_at INTEGER, deleted INTEGER DEFAULT 0);`);
  sourceArchive.prepare('INSERT INTO channels (channel_id, name) VALUES (?, ?)').run(CHANNEL, 'editor archive');
  sourceArchive.prepare(`INSERT INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, deleted)
    VALUES (?, ?, ?, 'editor', 'editor user', 'read from editor archive', ?, 0)`).run('1400000000000000001', GUILD, CHANNEL, Date.now() - 3_600_000);
  const editorRead = runMemoryTool({ guildId: GUILD, sourceArchive }, { episode: `e${episode}` });
  assert.match(editorRead, /editor archive/);
  assert.match(editorRead, /read from editor archive/, 'episode sources can be read from the selected editor archive');
  sourceArchive.close();
}
{
  const scoped = runMemoryTool({ guildId: GUILD, allowPage: (path) => path !== 'projects/sakana-bot', allowEpisode: (id) => id !== episode }, { path: 'people/たこ' });
  assert.doesNotMatch(scoped, /projects\/sakana-bot|sakana project/, 'editor page boundaries hide linked targets and labels');
  assert.doesNotMatch(scoped, new RegExp(`e${episode}\\b`), 'editor episode boundaries hide related event listings');
  assert.match(runMemoryTool({ guildId: GUILD, allowEpisode: () => false }, { episode: `e${episode}` }), /ありません/, 'a blocked event cannot be opened');
  assert.doesNotMatch(runMemoryTool({ guildId: GUILD, allowPage: () => false }, { query: 'sakana' }), /people\/たこ|projects\/sakana-bot/, 'search results honor page boundaries');
}
// Vex renders original sources with the shared Discord formatter. A hidden source and a
// foreign-guild row must be filtered before the formatter allocates any citation refs.
const MULTILINE = '1400000000000000004';
const FOREIGN = '1400000000000000005';
archive.prepare("INSERT OR REPLACE INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, char_count) VALUES (?, ?, ?, 'u', 'たこ', ?, ?, 20)")
  .run(MULTILINE, GUILD, CHANNEL, '一行目の根拠\n二行目の根拠', Date.now() - 1_700_000);
archive.prepare("INSERT OR REPLACE INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, char_count) VALUES (?, ?, ?, 'u', '別サーバー', '別サーバーの本文', ?, 10)")
  .run(FOREIGN, '910000000000000099', CHANNEL, Date.now() - 1_600_000);
const sourceEpisode = store.insertEpisode(GUILD, { title: '複数の根拠', summary: '複数チャンネルの根拠。', channelId: CHANNEL,
  atMs: Date.now() - 1_700_000, endMs: Date.now() - 1_600_000, sources: [SECRET, MULTILINE, FOREIGN], highlights: [SECRET, MULTILINE], importance: 2 });
const discordRefs = new RefTable();
const vexContext = {
  guildId: GUILD,
  refs: discordRefs,
  channelScope: { mode: 'exclude', ids: [ROLE_GATED] },
  discordPresentation: { refs: discordRefs, selfId: 'bot' }
};
const vexSource = await runMemoryToolWithMeaning(vexContext, { episode: `e${sourceEpisode}` });
assert.match(vexSource, /一行目の根拠/);
assert.match(vexSource, /二行目の根拠/);
assert.match(vexSource, /^話者（この資料内）:/m, 'Vex uses the shared speaker legend');
assert.match(vexSource, /^> 一行目の根拠\n> 二行目の根拠$/m, 'source body retains its multiline record shape');
assert.doesNotMatch(vexSource, /秘密の作戦会議|別サーバーの本文/);
assert.equal(discordRefs.entries.length, 1, 'only the visible in-guild source receives a ref');
assert.equal(discordRefs.entries[0].messageId, MULTILINE);
assert.equal(await runMemoryToolWithMeaning(vexContext, { episode: `e${sourceEpisode}` }), vexSource, 'reopening sources reuses stable ref numbers');
assert.equal(discordRefs.entries.length, 1, 'the shared RefTable does not allocate a duplicate ref');
const legacyPresentation = runMemoryTool({ guildId: GUILD }, { episode: `e${sourceEpisode}` });
assert.match(legacyPresentation, /★ .* たこ: 一行目の根拠 \/ 二行目の根拠/);
assert.doesNotMatch(legacyPresentation, /speaker|話者一覧/i, 'the public /memory presentation stays on its existing renderer');
assert.equal(runMemoryTool({ guildId: GUILD }, { episode: `e${sourceEpisode}` }), legacyPresentation);
// 1つの出来事の根拠は複数のチャンネルにまたがる。NSFW のチャンネルの原文は、共有先が NSFW のときだけ
const LEWD = '1400000000000000003';
store.savePublicChannels(GUILD, [CHANNEL, ROLE_GATED, NSFW]);
archive.prepare("INSERT OR REPLACE INTO messages (message_id, guild_id, channel_id, author_id, author_name, content, created_at, char_count) VALUES (?, ?, ?, 'u', 'たこ', 'きわどい冗談を言った', ?, 10)")
  .run(LEWD, GUILD, NSFW, Date.now() - 1_700_000);
const mixedEpisode = store.insertEpisode(GUILD, { title: '雑談', summary: 'たこが冗談を言った。', channelId: CHANNEL,
  atMs: Date.now() - 1_700_000, endMs: Date.now() - 1_700_000, sources: [LEWD], highlights: [], importance: 1 });
const sharedPlain = click({ customId: `memx:share:e:${mixedEpisode}:0`, allowReply: true, channelId: '910000000000000099', channel: { nsfw: false } });
await handleMemoryComponent(sharedPlain);
assert.doesNotMatch(descriptionOf(sharedPlain.replies[0]), /きわどい冗談/, 'an NSFW quote must not be shared into a non-NSFW channel');
const sharedLewd = click({ customId: `memx:share:e:${mixedEpisode}:0`, allowReply: true, channelId: '910000000000000098', channel: { nsfw: true } });
await handleMemoryComponent(sharedLewd);
assert.match(descriptionOf(sharedLewd.replies[0]), /きわどい冗談/, 'an NSFW channel may show it');
// ボタンの ID の数は確かめてから使う (負・大きすぎる何件目からはページを壊さない)
for (const offset of ['-5', '1e400', '99999999999999999999']) {
  const odd = click({ customId: `memx:n:${takoId}:${offset}` });
  await handleMemoryComponent(odd);
  assert.match(json(odd.updates[0]).embeds[0].title, /たこ/, `offset ${offset} still opens the page`);
}

// 選択肢の名前を切るとき、絵文字・𝕹 のようなサロゲートペアの真ん中で切らない (壊れた文字は Discord が 500 を返す: 2026-11-07)
{
  const { clip } = await import('../laws/society/memory-wiki/lib/explore.js');
  const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
  for (const name of ['𝕹𝖎𝖘𝖊𝖘𝖎𝖒𝖆𝖉𝖔𝖔'.repeat(20), '🔥'.repeat(150), `${'あ'.repeat(98)}🔥🔥`]) {
    for (const max of [10, 99, 100, 101]) assert.equal(lone.test(clip(name, max)), false, `clip(${max}) must not leave half of a surrogate pair`);
  }
  assert.equal(clip('short', 100), 'short');
  assert.ok(clip('あ'.repeat(200), 100).length <= 100, 'clip stays within the limit');
}

// 長い本文 (v2 の人物の子ページは数十万字) は、画面に収まる大きさに割って、前後のボタンで読める
{
  const { splitBody, viewFor } = await import('../laws/society/memory-wiki/lib/explore.js');
  const sections = Array.from({ length: 40 }, (_, i) => `## 2025-${String((i % 12) + 1).padStart(2, '0')} (${i})\n${Array.from({ length: 12 }, (_, j) => `- ${i}-${j} ${'あ'.repeat(60)} [e${i * 20 + j + 1}]`).join('\n')}`);
  const long = sections.join('\n\n');
  const parts = splitBody(long);
  assert.ok(parts.length > 5, `long body is split: ${parts.length}`);
  assert.ok(parts.every((part) => part.length <= 2400 + 120), 'every part fits one screen');
  assert.equal(parts.join('\n').replace(/\s+/g, ''), long.replace(/\s+/g, ''), 'splitting loses nothing');
  assert.ok(parts.slice(1, -1).every((part) => part.startsWith('## ')), 'parts start at a heading when possible');
  assert.equal(splitBody('short body').length, 1);
  store.ensureNode(GUILD, 'people/長いページ', { summary: '長い本文のテスト' });
  store.writePage(GUILD, 'people/長いページ', { body: long });
  const id = store.getNode(GUILD, 'people/長いページ').id;
  const first = viewFor(GUILD, `n:${id}`, { shared: false, canQuote: () => true });
  const firstJson = first.embeds[0].toJSON();
  assert.match(firstJson.footer.text, /本文 1\/\d+/, 'the footer says which part is shown');
  const bodyRow = first.components.map((row) => row.toJSON()).find((row) => row.components.some((c) => /本文/.test(c.label ?? '')));
  assert.ok(bodyRow, 'there is a row to move between parts');
  assert.match(bodyRow.components.find((c) => /次の本文/.test(c.label)).custom_id, new RegExp(`^memx:n:${id}:0:1:`));
  // どの位置でも、1 つのメッセージの中で部品の custom_id は重複しない (Discord が Invalid Form Body で拒む)。端と端の一つ手前が危ない
  for (const part of [0, 1, 2, parts.length - 2, parts.length - 1]) {
    for (const shared of [false, true]) {
      const view = viewFor(GUILD, `n:${id}:0:${part}`, { shared, canQuote: () => true });
      const ids = view.components.flatMap((row) => row.toJSON().components.map((c) => c.custom_id)).filter(Boolean);
      assert.equal(ids.length, new Set(ids).size, `custom_id duplicated at part ${part}${shared ? ' (shared)' : ''}: ${ids.join(' ')}`);
    }
  }
  assert.ok(first.components.length <= 5, 'at most five action rows');
  const last = viewFor(GUILD, `n:${id}:0:${parts.length - 1}`, { shared: false, canQuote: () => true }).embeds[0].toJSON();
  assert.match(last.footer.text, new RegExp(`本文 ${parts.length}/${parts.length}`));
  assert.notEqual(last.description, firstJson.description, 'the last part differs from the first');
  const beyond = viewFor(GUILD, `n:${id}:0:9999`, { shared: false, canQuote: () => true }).embeds[0].toJSON();
  assert.match(beyond.footer.text, new RegExp(`本文 ${parts.length}/${parts.length}`), 'a too-large part falls back to the last one');
}

globalThis.__restoreSiteEnv?.();
store.resetTree(GUILD);
archive.prepare('DELETE FROM messages WHERE guild_id = ?').run(GUILD);
console.log('memory command ok (url をチャンネルに出す・サイトで開くボタン / 共有は普通のメッセージ・誰でも操作・自分で開く・NSFW の出来事は NSFW でだけ / status は管理者・先に受付・割合と見込みと費用 / pause で止まる / include・exclude / category / explore でたどる・年表・探す / 誰でも開ける・根拠にリンク / ロール限定チャンネルの原文は見られる人にだけ・共有はそのチャンネルか @everyone / NSFW の原文は NSFW にだけ共有 / agent は channelScope で絞る / 返事は通知しない)');
