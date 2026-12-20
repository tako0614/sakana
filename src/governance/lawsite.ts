import { governanceConfig } from './config.js';
import { canonicalJson, sha256 } from './policy.js';
import { AttachmentBuilder, ChannelType, PermissionFlagsBits, type Guild, type Message } from 'discord.js';
import {
  enqueueAction,
  getConstitution,
  getGovernanceGuild,
  getLaw,
  getLawPublication,
  getStatutePublication,
  listConstitutions,
  listLaws,
  upsertLawPublication,
  writeAudit
} from './db.js';
import type { Constitution, Law } from './types.js';

const LAW_PUBLICATION_STATES: Readonly<Record<string, string>> = {
  active: '現行法',
  superseded: '旧法',
  suspended: '停止',
  unconstitutional: '違憲',
  repealed: '廃止'
};

// 公開状態はWeb側の一覧タグと同じ語彙にそろえる。
export function publicationState(instrumentType: string, status: string): string {
  if (instrumentType === 'constitution') return status === 'active' ? '現行憲法' : '旧憲法';
  return LAW_PUBLICATION_STATES[status] ?? status;
}

export function lawSiteConfigured(): boolean {
  return Boolean(governanceConfig.lawSiteUrl && governanceConfig.lawSiteToken);
}

export function lawSiteLink(guildId: unknown, lawId?: number): string | null {
  if (!governanceConfig.lawSitePublicUrl) return null;
  const path = lawId === undefined ? '/' : `/law/${lawId}`;
  return `${governanceConfig.lawSitePublicUrl}${path}?guild=${encodeURIComponent(String(guildId))}`;
}

type Instrument =
  | { instrumentType: 'constitution'; instrument: Constitution }
  | { instrumentType: 'law'; instrument: Law };

/** 法令サイト (Worker + D1) へ送る1件。 */
export interface InstrumentPayload {
  guildId: string;
  type: 'constitution' | 'law';
  instrumentId: string;
  rootId: string;
  code: string;
  title: string;
  version: number;
  status: string;
  publicationStatus: string;
  text: string;
  provisions: unknown;
  contentHash: string;
  effectiveAt: number;
  endedAt: number | null;
}

function instrumentPayload(guildId: unknown, entry: Instrument): InstrumentPayload {
  if (entry.instrumentType === 'constitution') {
    const instrument = entry.instrument;
    return {
      guildId: String(guildId),
      type: 'constitution',
      instrumentId: String(instrument.id),
      rootId: 'constitution',
      code: `CONSTITUTION-V${instrument.version}`,
      title: `憲法 v${instrument.version}`,
      version: Number(instrument.version),
      status: instrument.status,
      publicationStatus: publicationState('constitution', instrument.status),
      text: instrument.content,
      provisions: instrument.rules ?? null,
      contentHash: instrument.content_hash,
      effectiveAt: Number(instrument.enacted_at),
      endedAt: null
    };
  }
  const instrument = entry.instrument;
  return {
    guildId: String(guildId),
    type: 'law',
    // 改正で版が変わっても同じ法令として沿革を並べる。
    instrumentId: String(instrument.id),
    rootId: String(instrument.root_law_id ?? instrument.id),
    code: instrument.code,
    title: instrument.title,
    version: Number(instrument.version ?? 1),
    status: instrument.status,
    publicationStatus: publicationState('law', instrument.status),
    text: instrument.text,
    provisions: instrument.provisions,
    contentHash: instrument.content_hash,
    effectiveAt: Number(instrument.effective_at),
    endedAt: instrument.ended_at === null || instrument.ended_at === undefined
      ? null
      : Number(instrument.ended_at)
  };
}

function instrumentsFor(guildId: string): Instrument[] {
  return [
    ...listConstitutions(guildId, { limit: 100 })
      .map((entry): Instrument => ({ instrumentType: 'constitution', instrument: entry })),
    ...listLaws(guildId, { activeOnly: false, limit: 500 })
      .map((entry): Instrument => ({ instrumentType: 'law', instrument: entry }))
  ];
}

/**
 * 公開正本はWorker + D1側にある。ここでは差分だけをoutboxへ積み、
 * 実際のHTTPは既存のoutbox処理 (冪等・再試行つき) が行う。
 */
export function syncLawSite(guild: { id: string }, { verifyExisting = false }: { verifyExisting?: boolean } = {}): { queued: number; skipped: boolean } {
  if (!lawSiteConfigured()) return { queued: 0, skipped: true };
  let queued = 0;
  for (const { instrumentType, instrument } of instrumentsFor(guild.id)) {
    const state = publicationState(instrumentType, instrument.status);
    const published = getLawPublication(guild.id, instrumentType, instrument.id);
    if (!verifyExisting
      && published
      && published.content_hash === instrument.content_hash
      && published.publication_status === state) {
      continue;
    }
    enqueueAction({
      guildId: guild.id,
      actionType: 'law_publish',
      targetId: `${instrumentType}:${instrument.id}`,
      payload: { instrumentType, instrumentId: String(instrument.id) },
      idempotencyKey: `law-publish:${guild.id}:${instrumentType}:${instrument.id}:${instrument.content_hash}:${state}`
    });
    queued += 1;
  }
  return { queued, skipped: false };
}

async function postInstrument(payload: InstrumentPayload): Promise<unknown> {
  const response = await fetch(`${governanceConfig.lawSiteUrl}/v1/instruments`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${governanceConfig.lawSiteToken}`,
      'content-type': 'application/json'
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(governanceConfig.httpTimeoutMs)
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Law site HTTP ${response.status}: ${body.slice(0, 300)}`);
  }
  return response.json().catch(() => ({}));
}

function loadInstrument(instrumentType: unknown, instrumentId: number | string): Instrument | null {
  if (instrumentType === 'constitution') {
    const instrument = getConstitution(instrumentId);
    return instrument ? { instrumentType: 'constitution', instrument } : null;
  }
  const instrument = getLaw(instrumentId);
  return instrument ? { instrumentType: 'law', instrument } : null;
}

export async function publishInstrument(guildId: string, { instrumentType, instrumentId }: { instrumentType: string; instrumentId: number | string }): Promise<InstrumentPayload> {
  if (!lawSiteConfigured()) throw new Error('法令サイトの接続先が設定されていません。');
  const entry = loadInstrument(instrumentType, instrumentId);
  if (!entry || String(entry.instrument.guild_id) !== String(guildId)) {
    throw new Error('公開対象の法令が見つかりません。');
  }
  const payload = instrumentPayload(guildId, entry);
  await postInstrument(payload);
  upsertLawPublication({
    guildId,
    instrumentType,
    instrumentId: String(entry.instrument.id),
    contentHash: payload.contentHash,
    publicationStatus: payload.publicationStatus
  });
  writeAudit({
    guildId,
    actorType: 'system',
    action: 'lawsite.published',
    targetType: instrumentType,
    targetId: entry.instrument.id,
    detail: { status: payload.status, publicationStatus: payload.publicationStatus, contentHash: payload.contentHash }
  });
  return payload;
}

export interface FormalLawNotice {
  guildId: string;
  lawId: number;
  contentHash: string;
  forumThreadId: string;
  forumMessageId: string;
  publishedAt: number;
}

function formalLawMarker(law: Law): string {
  return `[sakana-law:${law.guild_id}:${law.id}:${law.content_hash}]`;
}

function formalLawTitle(law: Law): string {
  return `法令公示 #${law.id} ${law.title}`.slice(0, 100);
}

function formalLawText(law: Law): string {
  // Older receipts retain their exact wire format. New numbered laws can be read in Discord.
  if (law.text.startsWith('第一条（') && law.text.length <= 1550 && law.title.length <= 100) {
    return [`## 法律第${law.id}号　${law.title}`, law.text,
      `施行時刻 <t:${Math.floor(law.effective_at / 1000)}:F>　公示前の行為には適用しません。`,
      '本文と実行定義は添付ファイルに収録しています。', formalLawMarker(law)].join('\n');
  }
  return [formalLawMarker(law), `## 正式法令公示 #${law.id}`, law.title,
    `法令版 SHA-256: ${law.content_hash}`,
    `施行時刻: <t:${Math.floor(law.effective_at / 1000)}:F>`,
    '全文と実行定義は添付の JSON に収録しています。'].join('\n');
}

function formalLawFile(law: Law): { name: string; content: Buffer } {
  return { name: `law-${law.id}.json`, content: Buffer.from(JSON.stringify({
    guildId: law.guild_id, lawId: law.id, contentHash: law.content_hash,
    title: law.title, text: law.text, provisions: law.provisions
  })) };
}

/** Discord's actual starter timestamp is the publication fact; callers persist it by CAS. */
export async function publishFormalLawNotice(guild: Guild, law: Law): Promise<FormalLawNotice> {
  if (guild.id !== law.guild_id || law.status !== 'active') throw new Error('正式公示の対象法令を確認できません。');
  if (sha256(`${law.text}\n${canonicalJson(law.provisions)}`) !== law.content_hash) {
    throw new Error('正式公示の法令本文と版ハッシュが一致しません。');
  }
  if (!Number.isSafeInteger(law.enacted_at) || law.enacted_at! < 0) {
    throw new Error('正式公示の成立時刻を確認できません。');
  }
  const botId = guild.client.user?.id;
  if (!botId) throw new Error('正式公示のbot本人を確認できません。');
  const governance = getGovernanceGuild(guild.id);
  // Older installations have no separate statute forum. Parliament is already the public legal forum.
  const forumId = governance?.statute_forum_id || governance?.parliament_forum_id;
  if (!forumId) throw new Error('正式公示先のForumがありません。');
  const channel = await guild.channels.fetch(forumId, {force:true,cache:false});
  if (!channel || channel.type !== ChannelType.GuildForum || channel.guildId !== guild.id
    || channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== true
    || channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ReadMessageHistory) !== true) {
    throw new Error('正式公示先を全構成員が閲覧できません。');
  }
  const expectedText = formalLawText(law);
  const expectedFile = formalLawFile(law);
  const digest = sha256(expectedFile.content);
  const receipt = async (thread: { id: string; guildId: string; parentId: string | null; ownerId: string | null; fetchStarterMessage: (options: { force: boolean; cache: boolean }) => Promise<Message | null> }): Promise<FormalLawNotice | null> => {
    if (thread.guildId !== guild.id || thread.parentId !== forumId || thread.ownerId !== botId) return null;
    const starter = await thread.fetchStarterMessage({ force:true, cache:false });
    if (!starter || starter.guildId !== guild.id || starter.channelId !== thread.id
      || starter.author.id !== botId || starter.content !== expectedText
      || !Number.isSafeInteger(starter.createdTimestamp) || starter.createdTimestamp < law.enacted_at!) return null;
    const attachments = [...starter.attachments.values()];
    if (attachments.length !== 1 || attachments[0]?.name !== expectedFile.name
      || attachments[0].size !== expectedFile.content.length || attachments[0].description !== digest) return null;
    return { guildId: guild.id, lawId: law.id, contentHash: law.content_hash,
      forumThreadId: thread.id, forumMessageId: starter.id, publishedAt: starter.createdTimestamp };
  };
  const saved = getStatutePublication(guild.id, 'law', law.id);
  if (saved) {
    if (saved.content_hash !== law.content_hash) throw new Error('正式公示記録の法令版が異なります。');
    const thread = await guild.channels.fetch(saved.forum_thread_id, {force:true,cache:false});
    if (!thread?.isThread()) throw new Error('正式公示の投稿を確認できません。');
    const existing = await receipt(thread);
    if (!existing || existing.forumMessageId !== saved.forum_message_id) throw new Error('正式公示の内容を確認できません。');
    return existing;
  }
  // After a successful Discord send and a failed DB write, recover the posted fact first.
  const active = await channel.threads.fetchActive();
  const candidate = (thread: { guildId: string; parentId: string | null; ownerId: string | null; name: string }) =>
    thread.guildId === guild.id && thread.parentId === forumId && thread.ownerId === botId
    && thread.name === formalLawTitle(law);
  for (const thread of active.threads.values()) {
    if (!candidate(thread)) continue;
    const existing = await receipt(thread);
    if (existing) return existing;
  }
  let before: Date | undefined;
  for (let page = 0; page < 50; page += 1) {
    const archived = await channel.threads.fetchArchived({ limit: 100, ...(before ? { before } : {}) });
    for (const thread of archived.threads.values()) {
      if (!candidate(thread)) continue;
      const existing = await receipt(thread);
      if (existing) return existing;
    }
    if (!archived.hasMore) break;
    const oldest = archived.threads.last();
    if (!oldest?.archiveTimestamp || archived.threads.size === 0 || page === 49) {
      throw new Error('正式公示の既存投稿を全て確認できません。');
    }
    before = new Date(oldest.archiveTimestamp);
  }
  const attachment = new AttachmentBuilder(expectedFile.content, { name: expectedFile.name, description: digest });
  const thread = await channel.threads.create({
    name: formalLawTitle(law),
    message: { content: expectedText, files: [attachment], allowedMentions: { parse: [] } },
    reason: `Formal publication of law ${law.id}`
  });
  const posted = await receipt(thread);
  if (!posted) throw new Error('Discordの正式法令公示を読戻せません。');
  return posted;
}
