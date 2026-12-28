import assert from 'node:assert/strict';
import { ChannelType } from 'discord.js';
import { PolityStorage } from '../host/physics/storage.ts';
import { callOpenAIResponses } from '../host/physics/ai-providers.ts';
import { readReportMedia } from '../host/physics/report-media.ts';
import { createPoliceLaw } from '../laws/police/index.ts';
import { scanRealtimeRiskSignals } from '../laws/conduct/signals.ts';
import { reviewPrompt } from '../laws/conduct/procedure.ts';

const storage = new PolityStorage({ polityDbPath: ':memory:', databaseDbPath: ':memory:', archiveDbPath: ':memory:' });
const police = createPoliceLaw();
const guildId = 'fixture';
const channelId = '111111111111111111';
const guild = { id: guildId, roles: { everyone: {} } };
let now = 1_800_000_000_000;
let current, response, mode = 'ok', visible = true, wire;
const requests = [], downloads = [], replies = [];
const channel = { guildId, guild, id: channelId, type: ChannelType.GuildText, isDMBased: () => false, isTextBased: () => true,
  permissionsFor: () => ({ has: () => visible }),
  messages: { fetch: async key => typeof key === 'string' || key.message ? current : new Map([[current.id, current]]) } };
const discord = { client: { channels: { fetch: async id => id === channelId ? channel : null } } };
const ctx = {
  domain: 'police', now: () => now, log() {}, services: { get: () => undefined },
  host: { storage, discord: null, repoDir: process.cwd(), canonicalAi: async req => {
    requests.push(req);
    return { text: JSON.stringify(response), finishReason: 'stop', toolCalls: [] };
  } },
};
const cdn = 'https://cdn.discordapp.com/attachments/' + channelId + '/222222222222222222/media.';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const mockFetch = globalThis.fetch;
const saved = { ...process.env };
function target(id, content, files = []) {
  return { guildId, channelId, channel, guild, id, content, author: { id: 'poster', bot: false },
    createdTimestamp: now - 100, attachments: new Map(files.map((url, i) => [i, { url, contentType: 'image/png' }])) };
}
async function report(post, text = '@通報', reply = true) {
  current = post;
  now += 6000;
  const raw = { channel, guild, id: 'r-' + now, reply: async p => replies.push(p.content) };
  await police.onEvent({ type: 'messageCreate', message: { guildId, channelId, id: raw.id, raw,
    authorId: 'reporter', content: text, createdAtMs: now, referenceMessageId: reply ? post.id : undefined } }, ctx);
  return replies.at(-1);
}
const row = id => storage.polityDb.prepare('SELECT * FROM law_cases WHERE guild_id=? AND message_id=?').get(guildId,id);
try {
  process.env.POLITY_REPORT_ROLE_ID = '123456789012345678';
  process.env.OPENAI_API_KEY = 'offline-test';
  delete process.env.CREDENTIALS_DIRECTORY;
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith('https://api.openai.com/')) {
      wire = JSON.parse(options.body);
      return Response.json({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] });
    }
    downloads.push([String(url), options.redirect]);
    if (mode === 'error') return new Response(null, { status: 403 });
    if (mode === 'oversized') return new Response(png, { headers: { 'content-length': '9999999', 'content-type': 'image/png' } });
    return new Response(png, { headers: { 'content-type': 'image/png' } });
  };
  await police.onReconcile(ctx);
  now += 1_000; // The post predates its report and follows adoption of the conduct rules.
  for (const task of ['report', 'channel', 'trial']) {
    assert.match(reviewPrompt(task), /自慢.*面白がって見せる/);
    assert.match(reviewPrompt(task), /相談|SOS/);
    assert.match(reviewPrompt(task), /使用や体調の申告だけ/);
  }
  response = { guilty: true, statuteId: 'no-od-drugs', reason: '第2条の自慢に当たる具体的な言動を確認', severity: 'medium' };
  const content = '薬物乱用を自慢する投稿';
  assert.equal(scanRealtimeRiskSignals({ channelId, content })?.signalKind, 'od-or-drugs');
  assert.match(await report(target('a', content, [cdn + 'png']), '<@&123456789012345678>'), /裁判へ/);
  assert.equal(row('a').status, 'awaiting_defense');
  assert.doesNotMatch(JSON.stringify(row('a')), /data:image/);
  assert.equal(requests[0].role, 'report_initial_adjudication');
  assert.match(requests[0].messages[1].reportImages[0], /^data:image\/png;base64,/);
  assert.equal(downloads[0][1], 'error');
  await callOpenAIResponses(requests[0], { provider: 'openai', model: 'fixture' }, AbortSignal.timeout(1000));
  assert.equal(wire.input.find(m => m.role === 'user').content[1].type, 'input_image');
  assert.equal(wire.store, false);
  response = { guilty: false, reason: '相談のため対象外' };
  ctx.host.discord = discord;
  await police.api.submitPrivateDefense(row('a').case_id, 'poster', '事情を説明します');
  assert.equal(requests.at(-1).role, 'case_adjudication');
  assert.equal(requests.at(-1).messages[1].reportImages?.length, 1);
  assert.equal(row('a').status, 'acquitted');
  ctx.host.discord = null;
  assert.match(await report(target('b','ODした、助けて'), '＠通報'), /明確なルール違反/);
  assert.equal(row('b').status, 'acquitted');
  assert.match(await report(target('c',cdn + 'gif')), /静止画のみ/);
  assert.equal(row('c'), undefined);
  assert.match(downloads.at(-1)[0], /media\.discordapp\.net.*format=webp/);
  mode = 'error';
  assert.match(await report(target('d','',[cdn + 'png'])), /画像をすべて確認できません/);
  assert.equal(row('d'), undefined);
  mode = 'ok';
  await report(target('d','',[cdn + 'png']));
  assert.equal(row('d').status, 'acquitted');
  const previous = downloads.length;
  await report(target('e','',['https://cdn.discordapp.com.example.org/attachments/1/2/file.png']));
  visible = false;
  await report(target('f','',[cdn + 'png']));
  assert.equal(downloads.length, previous);
  visible = true;
  mode = 'oversized';
  assert.equal((await readReportMedia(target('g','',[cdn + 'png']),true)).incomplete,true);
  response = {};
  assert.match(await report(target('h','短文'), '@通報', false), /確認できません/);
  assert.equal(row('h'), undefined);
  assert.equal(storage.polityDb.prepare('SELECT COUNT(*) AS n FROM law_sanctions').get().n, 0);
  assert.doesNotMatch(replies.join(' '), /薬物乱用を自慢する投稿|data:image|cdn\.discordapp/);
  console.log('[PASS] report routing, article 2, visual evidence at review and trial, restricted access, retry and incomplete review');
} finally {
  storage.close();
  globalThis.fetch = mockFetch;
  for (const key of ['POLITY_REPORT_ROLE_ID', 'OPENAI_API_KEY', 'CREDENTIALS_DIRECTORY']) {
    if (saved[key] == null) delete process.env[key]; else process.env[key] = saved[key];
  }
}
