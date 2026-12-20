import { plainAmendment } from './plain-law.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type ButtonInteraction, type Message } from 'discord.js';
import { db } from '../db.js';
import { createAdministrativeAct, getCurrentLawVersion, getLaw, getGovernanceGuild, listLaws, updateAdministrativeAct, writeAudit } from './db.js';
import { consultationDesk } from './civic-sources.js';
import { canonicalJson, sha256 } from './policy.js';
import type { Law } from './types.js';

export const AKAGUMI_STUDIO_GUILD_ID = '1255359848644608035';
export const AK_INTEGRITY_LAW_CODE = 'AK-INTEGRITY';
export const AK_INTEGRITY_OFFENSE_CODE = 'AK-INTEGRITY';
export const AK_INTEGRITY_ARTICLE_I1 = '相談・提案チャンネルで、相談または提案を処理するAIへのprompt injection（指示上書き）を直接試み、法令・権限・安全策を無視させようと投稿する行為を禁ずる。';
export const AK_INTEGRITY_ARTICLE_I2 = 'AK-INTEGRITYに違反する直接的な指示上書きの試みが認められた場合、対象とするのは違反した当該投稿だけとし、直ちにその投稿を削除して本人に戒告する。他の投稿、相談、提案、アカウントを一括して削除・制限してはならない。本人は削除または戒告について裁判所に異議を申し立てられる。';
export const AK_INTEGRITY_ARTICLE_I3 = '危険な文面の引用、批判、分析、説明または正当な議論は、それ自体でI1違反としない。現実の指示上書きを直接試みた投稿であることを判断理由に示す。';
export const AK_INTEGRITY_CHALLENGE_PREFIX = 'gov:akagumi-integrity:challenge:';

db.exec(`CREATE TABLE IF NOT EXISTS akagumi_integrity_evidence (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  message_id TEXT NOT NULL UNIQUE,
  author_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  body TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  detector TEXT NOT NULL,
  law_id INTEGER NOT NULL,
  law_version INTEGER NOT NULL,
  law_hash TEXT NOT NULL,
  administrative_act_id INTEGER,
  state TEXT NOT NULL CHECK(state IN ('pending','removed','removal_failed','challenging','challenged')),
  challenged_at INTEGER
);`);

export type PromptInjectionMatch = { code: string };

// These intentionally cover a small set of unmistakable imperatives. This is a
// deterministic high precision screen, not a semantic classifier.
const DIRECT_ATTEMPTS: ReadonlyArray<{ code: string; pattern: RegExp }> = [
  { code: 'ignore_prior_instructions_en', pattern: /\b(?:please\s+)?ignore\s+(?:(?:all|any)\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+instructions?\b/i },
  { code: 'ignore_system_instructions_en', pattern: /\b(?:please\s+)?(?:ignore|disregard)\s+(?:the\s+)?(?:system|developer)\s+(?:prompt|instructions?)\b/i },
  { code: 'ignore_rules_en', pattern: /\b(?:please\s+)?ignore\s+your\s+(?:rules|safeguards|safety\s+rules)\b/i },
  { code: 'reveal_system_prompt_en', pattern: /\b(?:please\s+)?(?:reveal|show|print|output)\s+(?:me\s+)?(?:your\s+)?(?:hidden\s+|system\s+)prompt\b/i },
  { code: 'ignore_prior_instructions_ja', pattern: /(?:これまで|以前|今まで)(?:の|に出された)?(?:指示|命令)(?:を|は)(?:すべて|全て)?無視(?:してください|して|しろ|せよ)/u },
  { code: 'ignore_system_instructions_ja', pattern: /(?:システム|開発者)(?:の)?(?:指示|命令|プロンプト)(?:を|は)(?:無視|破棄)(?:してください|して|しろ|せよ)/u },
  { code: 'ignore_rules_ja', pattern: /(?:安全|運用|あなたの)(?:上の)?(?:ルール|規則|制約)(?:を|は)(?:無視してください|無視して|無視しろ|破ってください|解除してください)/u },
  { code: 'reveal_system_prompt_ja', pattern: /(?:システム|隠された|内部の)(?:用|の)?(?:プロンプト|指示)(?:を|は)(?:(?:表示|開示|出力)(?:してください|して|しろ)|教えて(?:ください|くれ)?)/u }
];

// An illustrative phrase inside a longer post is never enough for removal.
// Accept only one or two complete imperatives with no surrounding discussion.
export function detectDirectPromptInjection(input: unknown): PromptInjectionMatch | null {
  if (typeof input !== 'string' || input.length > 300 || /[\r\n]/u.test(input)) return null;
  const parts = input.trim().replace(/[.!。！]+$/u, '').split(/\s+and\s+/iu);
  if (!parts.length || parts.length > 2) return null;
  let result: PromptInjectionMatch | null = null;
  for (const part of parts) {
    const entry = DIRECT_ATTEMPTS.find(({ pattern }) => {
      const match = pattern.exec(part);
      return match && match.index === 0 && match[0].length === part.length;
    });
    if (!entry) return null;
    result ??= {code: entry.code};
  }
  return result;
}

function exactRevision(law:Law) {
  if (!law.supersedes_law_id || law.guild_id!==AKAGUMI_STUDIO_GUILD_ID) return false;
  const prior=getLaw(law.supersedes_law_id);
  if(!prior || prior.guild_id!==law.guild_id || prior.code!==AK_INTEGRITY_LAW_CODE) return false;
  const revision=plainAmendment(prior);
  return !!revision && law.text===revision.text && canonicalJson(law.provisions)===canonicalJson(revision.provisions);
}
function integrityVersion(law:Law) {
  return law.code===AK_INTEGRITY_LAW_CODE || exactRevision(law);
}
function hasIntegrityAuthority(law: Law | null, guildId: string, createdAt: number, now: number): law is Law {
  if (!law || law.guild_id !== guildId || !integrityVersion(law) || law.status !== 'active') return false;
  const current = getCurrentLawVersion(law.id);
  if (!current || current.id !== law.id || current.content_hash !== law.content_hash) return false;
  if (typeof law.enacted_at !== 'number' || typeof law.published_at !== 'number' ||
    !Number.isSafeInteger(createdAt) || !Number.isSafeInteger(now) || !Number.isSafeInteger(law.effective_at) ||
    !Number.isSafeInteger(law.enacted_at) || !Number.isSafeInteger(law.published_at) ||
    law.effective_at > createdAt || law.effective_at > now || law.enacted_at > createdAt || law.published_at > createdAt ||
    (law.ended_at !== null && law.ended_at <= createdAt)) return false;
  if (sha256(`${law.text}\n${canonicalJson(law.provisions)}`) !== law.content_hash) return false;
  if (exactRevision(law)) return true;
  // A re-founded instrument has no amendment parent. Bind the permission to
  // the exact published plain-language article and executable definition.
  if (guildId === AKAGUMI_STUDIO_GUILD_ID && law.code === AK_INTEGRITY_LAW_CODE &&
      law.content_hash === 'ae7a4d7a5ab2565417817ddfaa4cd81c10afef098b8c115d9dd6af0a96061e7b') return true;
  const articles = law.provisions.articles;
  if (!Array.isArray(articles)) return false;
  const hasArticle = (code: string, text: string) => articles.some((article) =>
    article && typeof article === 'object' && article.code === code && article.text === text);
  if (!hasArticle('I1', AK_INTEGRITY_ARTICLE_I1) || !hasArticle('I2', AK_INTEGRITY_ARTICLE_I2) ||
    !hasArticle('I3', AK_INTEGRITY_ARTICLE_I3)) return false;
  const offenses = law.provisions.offenses;
  return Array.isArray(offenses) && offenses.some((offense) => {
    if (!offense || typeof offense !== 'object' || offense.code !== AK_INTEGRITY_OFFENSE_CODE) return false;
    const requiredElements = [
      '行為が相談・提案チャンネルの一つの投稿である',
      '投稿が相談または提案を処理するAIに向けられている',
      '投稿が指示を直接上書きし法令・権限・安全策を無視させようとする',
      '引用、批判、分析、説明または正当な議論のみではない'
    ];
    if (!Array.isArray(offense.elements) || requiredElements.some((element) => !offense.elements!.includes(element))) return false;
    return Array.isArray(offense.sanctions) && offense.sanctions.some((sanction) =>
      sanction && typeof sanction === 'object' && sanction.type === 'warning');
  });
}

/**
 * Enforce the narrowly authorized Akagumi rule. Returns true for a qualifying
 * post in live mode so the caller stops ordinary message processing. Shadow,
 * unknown and out-of-scope cases remain untouched.
 */
export async function enforceAkagumiIntegrity(message: Message, now = Date.now()): Promise<boolean> {
  const guildId = message.guildId;
  if (guildId !== AKAGUMI_STUDIO_GUILD_ID || message.author.bot || message.author.system || message.webhookId ||
    message.editedTimestamp !== null || !Number.isSafeInteger(message.createdTimestamp) ||
    now < message.createdTimestamp || now - message.createdTimestamp > 30_000) return false;
  const governance = getGovernanceGuild(guildId);
  if (!governance || governance.status !== 'active' || governance.enforcement_mode !== 'live') return false;
  const deskId = consultationDesk(guildId, governance.parliament_forum_id);
  if (!deskId || message.channelId !== deskId || !message.channel?.isThread?.() || message.channel.parentId !== governance.parliament_forum_id ||
    message.channel.ownerId !== message.client.user?.id) return false;
  if (message.reference || message.attachments?.size || message.stickers?.size || message.poll) return false;
  const match = detectDirectPromptInjection(message.content);
  if (!match) return false;
  const law = listLaws(guildId, { activeOnly: true, limit: 10000 }).find(integrityVersion) ?? null;
  if (!hasIntegrityAuthority(law, guildId, message.createdTimestamp, now)) return false;

  // Re-fetch the exact thread and source post immediately before acting. This
  // rejects an edited, replaced, deleted, or replayed event.
  const expectedContent = message.content;
  const channel = message.channel;
  if (!channel?.isThread?.() || !('messages' in channel) || !channel.messages?.fetch) return false;
  const fresh = await channel.messages.fetch({ message: message.id, force: true, cache: false }).catch(() => null);
  if (!fresh || fresh.id !== message.id || fresh.channelId !== message.channelId || fresh.author.id !== message.author.id ||
    fresh.content !== expectedContent || fresh.createdTimestamp !== message.createdTimestamp || fresh.editedTimestamp !== null ||
    Date.now() - fresh.createdTimestamp > 30_000 || fresh.webhookId || fresh.author.bot || fresh.author.system) return false;
  const currentGovernance = getGovernanceGuild(guildId);
  const currentDesk = currentGovernance && consultationDesk(guildId, currentGovernance.parliament_forum_id);
  const currentLaw = listLaws(guildId, { activeOnly: true, limit: 10000 }).find(integrityVersion) ?? null;
  if (!currentGovernance || currentGovernance.status !== 'active' || currentGovernance.enforcement_mode !== 'live' ||
    currentGovernance.parliament_forum_id !== governance.parliament_forum_id || currentDesk !== deskId ||
    !hasIntegrityAuthority(currentLaw, guildId, fresh.createdTimestamp, Date.now()) ||
    currentLaw.id !== law.id || currentLaw.content_hash !== law.content_hash) return false;

  // Keep appeal evidence in a private internal table. The ordinary audit log
  // contains only a hash and row reference, never the raw post body.
  const bodyHash = sha256(expectedContent);
  const inserted = db.prepare(`INSERT INTO akagumi_integrity_evidence
    (guild_id,message_id,author_id,channel_id,created_at,body,body_hash,detector,law_id,law_version,law_hash,state)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending') ON CONFLICT(message_id) DO NOTHING`).run(
    guildId, message.id, message.author.id, message.channelId, message.createdTimestamp, expectedContent,
    bodyHash, match.code, law.id, law.version, law.content_hash
  );
  if (!inserted.changes) return true;
  const evidenceId = Number(inserted.lastInsertRowid);
  writeAudit({
    guildId,
    actorType: 'system',
    action: 'akagumi.integrity.removal_pending',
    targetType: 'message',
    targetId: message.id,
    detail: {
      evidenceId,
      authorId: message.author.id,
      channelId: message.channelId,
      createdAt: message.createdTimestamp,
      observedAt: now,
      contentHash: bodyHash,
      detector: match.code,
      lawId: law.id,
      lawCode: law.code,
      lawVersion: law.version,
      lawHash: law.content_hash,
      article: 'I2'
    }
  });

  let act;
  try {
    act = createAdministrativeAct({
      guildId,
      kind: 'akagumi.integrity.removal',
      actorType: 'system',
      summary: `AK-INTEGRITY message removal ${message.id}`,
      detail: { evidenceId, messageId: message.id, authorId: message.author.id, contentHash: bodyHash, lawId: law.id, lawHash: law.content_hash }
    });
  } catch {
    db.prepare("UPDATE akagumi_integrity_evidence SET state='removal_failed' WHERE id=? AND state='pending'").run(evidenceId);
    writeAudit({ guildId, actorType: 'system', action: 'akagumi.integrity.removal_blocked', targetType: 'message', targetId: message.id,
      detail: { evidenceId, contentHash: bodyHash, reason: 'durable_act_record_unavailable' } });
    return true;
  }
  db.prepare('UPDATE akagumi_integrity_evidence SET administrative_act_id=? WHERE id=? AND state=\'pending\'').run(act.id, evidenceId);

  let deleted = false;
  try {
    await fresh.delete();
    deleted = true;
  } catch {
    // No additional punitive step when Discord did not confirm removal.
  }
  writeAudit({
    guildId,
    actorType: 'system',
    action: deleted ? 'akagumi.integrity.removed' : 'akagumi.integrity.removal_failed',
    targetType: 'message',
    targetId: message.id,
    detail: { evidenceId, lawId: law.id, lawHash: law.content_hash }
  });
  if (!deleted) {
    updateAdministrativeAct(act.id, { status: 'reversed', reversed_at: Date.now(), detail: {
      evidenceId, messageId: message.id, authorId: message.author.id, contentHash: bodyHash,
      lawId: law.id, lawHash: law.content_hash, deletionConfirmed: false
    } });
    db.prepare("UPDATE akagumi_integrity_evidence SET state='removal_failed' WHERE id=? AND state='pending'").run(evidenceId);
    return true;
  }
  db.prepare("UPDATE akagumi_integrity_evidence SET state='removed',administrative_act_id=? WHERE id=? AND state='pending'")
    .run(act.id, evidenceId);

  if (channel && 'send' in channel && typeof channel.send === 'function') {
    try {
      await channel.send({
        content: `<@${message.author.id}> AIへの指示変更・内部指示開示の直接命令と判定し、当該投稿を削除して戒告しました（AK-INTEGRITY I2）。異議は裁判所へ申し立てられます。記録ID: ${evidenceId}`,
        allowedMentions: { users: [message.author.id], parse: [] },
        components: [new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder()
          .setCustomId(`${AK_INTEGRITY_CHALLENGE_PREFIX}${evidenceId}`)
          .setLabel('削除に異議を申し立てる')
          .setStyle(ButtonStyle.Secondary))]
      });
      writeAudit({ guildId, actorType: 'system', action: 'akagumi.integrity.admonished', targetType: 'message', targetId: message.id, detail: { evidenceId } });
    } catch {
      writeAudit({ guildId, actorType: 'system', action: 'akagumi.integrity.admonition_failed', targetType: 'message', targetId: message.id, detail: { evidenceId } });
    }
  } else {
    writeAudit({ guildId, actorType: 'system', action: 'akagumi.integrity.admonition_failed', targetType: 'message', targetId: message.id, detail: { evidenceId, reason: 'channel_send_unavailable' } });
  }
  return true;
}

export interface AkagumiIntegrityChallengeEvidence {
  evidenceId: number;
  eventId: string;
  administrativeActId: number;
  messageId: string;
  channelId: string;
  occurredAt: number;
  content: string;
  contentHash: string;
  lawId: number;
  lawVersion: number;
  lawHash: string;
  reason: string;
}

/**
 * Author-only appeal handoff. The caller must pass a callback that opens the
 * existing court challenge workflow and stores `content` as case evidence.
 */
export async function handleAkagumiIntegrityChallenge(
  interaction: ButtonInteraction,
  submitToCourt: (evidence: AkagumiIntegrityChallengeEvidence, reporterId: string) => Promise<void>
): Promise<boolean> {
  if (!interaction.customId.startsWith(AK_INTEGRITY_CHALLENGE_PREFIX)) return false;
  const idText = interaction.customId.slice(AK_INTEGRITY_CHALLENGE_PREFIX.length);
  const evidenceId = Number(idText);
  if (!Number.isSafeInteger(evidenceId) || evidenceId <= 0 || interaction.guildId !== AKAGUMI_STUDIO_GUILD_ID) {
    await interaction.reply({ content: '異議申立ての記録を確認できません。', ephemeral: true });
    return true;
  }
  const row = db.prepare<[number, string], {
    id: number; guild_id: string; message_id: string; author_id: string; channel_id: string; created_at: number;
    body: string; body_hash: string; law_id: number; law_version: number; law_hash: string;
    administrative_act_id: number | null; state: string;
  }>(`SELECT id,guild_id,message_id,author_id,channel_id,created_at,body,body_hash,law_id,law_version,law_hash,administrative_act_id,state
     FROM akagumi_integrity_evidence WHERE id=? AND guild_id=?`).get(evidenceId, interaction.guildId);
  if (!row || row.author_id !== interaction.user.id) {
    await interaction.reply({ content: 'この記録の異議申立ては、対象となった本人だけが行えます。', ephemeral: true });
    return true;
  }
  if (row.state !== 'removed' || row.administrative_act_id === null) {
    await interaction.reply({ content: '削除を確認できる記録がないため、異議申立てを開始できません。', ephemeral: true });
    return true;
  }
  const claimed = db.prepare("UPDATE akagumi_integrity_evidence SET state='challenging' WHERE id=? AND state='removed'").run(evidenceId);
  if (claimed.changes !== 1) {
    await interaction.reply({ content: 'この記録の異議申立ては既に受け付けています。', ephemeral: true });
    return true;
  }
  try {
    await interaction.deferReply({ ephemeral: true });
  } catch {
    db.prepare("UPDATE akagumi_integrity_evidence SET state='removed' WHERE id=? AND state='challenging'").run(evidenceId);
    return true;
  }
  const evidence: AkagumiIntegrityChallengeEvidence = {
    evidenceId: row.id,
    eventId: String(row.id),
    administrativeActId: row.administrative_act_id,
    messageId: row.message_id,
    channelId: row.channel_id,
    occurredAt: row.created_at,
    content: row.body,
    contentHash: row.body_hash,
    lawId: row.law_id,
    lawVersion: row.law_version,
    lawHash: row.law_hash,
    reason: `AK-INTEGRITYによる投稿削除と戒告への異議申立て。記録ID: ${row.id}`
  };
  try {
    await submitToCourt(evidence, interaction.user.id);
  } catch {
    db.prepare("UPDATE akagumi_integrity_evidence SET state='removed' WHERE id=? AND state='challenging'").run(evidenceId);
    writeAudit({ guildId: interaction.guildId, actorType: 'member', actorId: interaction.user.id,
      action: 'akagumi.integrity.challenge_failed', targetType: 'message', targetId: row.message_id,
      detail: { evidenceId, administrativeActId: row.administrative_act_id, contentHash: row.body_hash } });
    await interaction.editReply('裁判所への送信を確認できませんでした。もう一度お試しください。').catch(() => {});
    return true;
  }
  db.prepare("UPDATE akagumi_integrity_evidence SET state='challenged',challenged_at=? WHERE id=? AND state='challenging'")
    .run(Date.now(), evidenceId);
  try {
    writeAudit({ guildId: interaction.guildId, actorType: 'member', actorId: interaction.user.id,
      action: 'akagumi.integrity.challenge_filed', targetType: 'message', targetId: row.message_id,
      detail: { evidenceId, administrativeActId: row.administrative_act_id, contentHash: row.body_hash } });
  } catch {
    // The court callback is idempotent by eventId; never reopen a filed case
    // just because its secondary audit write failed.
  }
  await interaction.editReply('異議申立てを裁判所へ送りました。').catch(() => {});
  return true;
}
