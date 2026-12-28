import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Exercise the default, server-neutral rules without inheriting deployment config.
const savedPromoChannel = process.env.POLITY_PROMO_CHANNEL_ID;
process.env.POLITY_PROMO_CHANNEL_ID = '';
const { INITIAL_SERVER_STATUTES, PROMO_CHANNEL_ID } = await import('../laws/conduct/index.ts?neutral-check');
const { isPromoChannel, PROMO_CHANNEL_IDS } = await import('../laws/conduct/rules.ts?neutral-check');
const { scanRealtimeRiskSignals } = await import('../laws/conduct/signals.ts?neutral-check');

try {
  assert.equal(PROMO_CHANNEL_ID, '');
  assert.deepEqual(PROMO_CHANNEL_IDS, []);
  assert.equal(isPromoChannel('any-channel'), false);
  assert.equal(scanRealtimeRiskSignals({ channelId: 'other-channel', content: 'サーバー宣伝参加してください https://discord.gg/example' }), null);
  assert.equal(scanRealtimeRiskSignals({ channelId: 'other-channel', content: 'ODを自慢するのはやめよう、危険です' }), null);
  assert.equal(scanRealtimeRiskSignals({ channelId: 'other-channel', content: 'ODを自慢したことを後悔、助けて' }), null);

  const article2 = INITIAL_SERVER_STATUTES.find(rule => rule.articleNo === 2);
  const article5 = INITIAL_SERVER_STATUTES.find(rule => rule.articleNo === 5);
  assert.ok(article2 && article5);
  assert.match(article2.publicLines.join(' '), /相談やSOS/);
  assert.ok(article2.explicitExemptions.some(line => /相談|SOS/.test(line)));
  assert.equal(article2.sanctionGuideline.japanLawVerifyRequired, false);
  assert.match(article5.publicLines.join(' '), /会話を妨げない/);
  assert.ok(!article5.publicLines.join(' ').includes('<#'));
  assert.ok(!article5.elements.join(' ').includes('専用チャンネル'));

  const article3 = INITIAL_SERVER_STATUTES.find(rule => rule.articleNo === 3);
  assert.match(article3.elements.join(' '), /性的なやり取りを強要/);
  assert.match(article3.explicitExemptions.join(' '), /親告条件/);
  assert.match(INITIAL_SERVER_STATUTES[0].elements.join(' '), /私的な画像/);
  assert.equal(scanRealtimeRiskSignals({ channelId: 'general', content: 'OD自慢' })?.signalKind, 'od-or-drugs');
  assert.equal(scanRealtimeRiskSignals({ channelId: 'general', content: 'ODした' }), null);
  const boast = scanRealtimeRiskSignals({ channelId: 'any-channel', content: 'ODを自慢。昨日ブロンを大量に飲んで飛べた、見て見て。' });
  assert.equal(boast?.signalKind, 'od-or-drugs');
  assert.ok(boast?.matchedCues.includes('boast_or_showoff'));
  assert.match(boast.summary, /違反を確定せず/);

  assert.equal(scanRealtimeRiskSignals({ channelId: 'any-channel', content: '昨日ODしてしまいました。今どうしたらいい？助けてください。' }), null);
  assert.equal(scanRealtimeRiskSignals({ channelId: 'any-channel', content: 'ODの危険を伝える注意喚起です。乱用は危険なのでやめましょう。' }), null);

  // Configured promotion and the flood exemption are covered by check-resilience-and-hardening.
  for (const file of [
    '../laws/conduct/index.ts', '../laws/conduct/rules.ts', '../laws/conduct/signals.ts',
    '../laws/conduct/thresholds.ts', '../laws/conduct/LAW.md',
  ]) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.ok(!text.includes('1269637837041565769'), `${file} must not embed a server-specific channel id`);
  }

  console.log('Neutral conduct defaults and configured promotion channel checks passed.');
} finally {
  if (savedPromoChannel === undefined) delete process.env.POLITY_PROMO_CHANNEL_ID;
  else process.env.POLITY_PROMO_CHANNEL_ID = savedPromoChannel;
}
