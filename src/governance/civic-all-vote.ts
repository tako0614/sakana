import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Guild,
  type GuildMember,
  type Message,
  PermissionFlagsBits,
} from 'discord.js';
import {
  civicAllRosterHash,
  civicProposalPolicy,
  constitutionForSubject,
  getActiveConstitution,
  getGovernanceGuild,
  getProposal,
  getWorkflowInstance,
  proposalElectorate,
} from './db.js';
import { canonicalJson, sha256 } from './policy.js';
import { civicPublicText } from './civic-display.js';
import { governanceActionAllowed } from './restrictions.js';
import type { Proposal, PublicVoteRecord } from './types.js';

const MARGIN_MS = 5 * 60_000;
const inFlight = new Map<string, Promise<PublicVoteRecord>>();
type Card = NonNullable<PublicVoteRecord['card']>;
type Channel = {
  id: string;
  send: (payload: unknown) => Promise<Message>;
  messages: { fetch: (input: unknown) => Promise<unknown> };
  permissionsFor: (
    subject: GuildMember | object,
  ) => { has: (bit: bigint) => boolean } | null;
};
const suspended = (vote: PublicVoteRecord): PublicVoteRecord => ({
  ...vote,
  announced: false,
  deadline: 0,
});
function asChannel(value: unknown): Channel | null {
  if (!value || typeof value !== 'object') return null;
  const c = value as Partial<Channel>;
  return typeof c.id === 'string' && typeof c.send === 'function' &&
      typeof c.messages?.fetch === 'function' &&
      typeof c.permissionsFor === 'function'
    ? c as Channel
    : null;
}
function readable(channel: Channel, member: GuildMember | object): boolean {
  const p = channel.permissionsFor(member);
  return p?.has(PermissionFlagsBits.ViewChannel) === true &&
    p.has(PermissionFlagsBits.ReadMessageHistory) === true;
}
function marker(
  proposal: Proposal,
  vote: PublicVoteRecord,
  card: Card,
): string {
  const signature = sha256(
    canonicalJson({
      proposalId: proposal.id,
      revision: proposal.revision,
      targetHash: vote.targetHash,
      rosterHash: card.rosterHash,
      epoch: card.epoch,
      threadId: proposal.forum_thread_id,
      veto: vote.veto,
    }),
  ).slice(0, 32);
  return `[civic-all:${proposal.id}:${card.epoch}:${signature}]`;
}
function body(proposal: Proposal, vote: PublicVoteRecord): Buffer {
  return Buffer.from(
    JSON.stringify(
      {
        proposalId: proposal.id,
        revision: proposal.revision,
        targetHash: vote.targetHash,
        body: proposal.body,
      },
      null,
      2,
    ),
  );
}
const fileName = (proposal: Proposal, vote: PublicVoteRecord) =>
  `civic-all-${proposal.id}-${vote.targetHash}.json`;
const link = (proposal: Proposal) =>
  `https://discord.com/channels/${proposal.guild_id}/${proposal.forum_thread_id}`;
function buttons(
  proposal: Proposal,
  vote: PublicVoteRecord,
  disabled: boolean,
) {
  const choice = (id: string, label: string, style: ButtonStyle) =>
    new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style)
      .setDisabled(disabled);
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    choice(`gov:vote:${proposal.id}:yes`, '賛成', ButtonStyle.Success),
    choice(`gov:vote:${proposal.id}:no`, '反対', ButtonStyle.Danger),
    choice(`gov:vote:${proposal.id}:abstain`, '棄権', ButtonStyle.Secondary),
  );
  if (vote.veto) {
    row.addComponents(
      choice(
        `gov:veto:${proposal.id}:proposal`,
        '拒否権を行使',
        ButtonStyle.Danger,
      ),
    );
  }
  row.addComponents(
    new ButtonBuilder().setLabel('本文・議論').setStyle(ButtonStyle.Link)
      .setURL(link(proposal)),
  );
  return [row];
}
function threshold(value: number): string {
  if (value === 2 / 3) return '3分の2';
  if (value === 1 / 3) return '3分の1';
  for (let precision = 0; precision <= 8; precision++) {
    const percent = (value * 100).toFixed(precision);
    if (Number(percent) / 100 === value) return percent + '%';
  }
  return String(value) + '（割合）';
}

// Read the same pinned rule and roster used at close, even when the guild has since changed modes.
function conditions(proposal: Proposal): string {
  const rule = constitutionForSubject('proposal', proposal)?.rules?.votes?.law;
  if (!rule || proposal.vote_scope !== 'all') throw new Error('この全体投票の成立条件を確認できません。');
  const voters = proposalElectorate(proposal.id).filter((entry) => entry.eligible_general);
  const required = Math.max(rule.minimumBallots, Math.ceil(voters.length * rule.quorumRatio));
  return [
    `**成立条件**　定足数は${required}票（棄権を含む）。賛否のうち賛成が${threshold(rule.yesRatio)}${
      rule.comparison === 'gte' ? '以上' : '超'
    }必要です。`,
    `特別有権者（trusted）の賛否のうち反対が${threshold(rule.trustedVeto.noRatio)}以上なら拒否します。`,
    rule.humanVeto ? `法定の拒否権が${rule.humanVeto.required}件に達した場合も拒否します。` : null,
    !rule.humanVeto && rule.earlyClose === 'all_ballots_cast' ? '全員が投票した時点で早期開票します。' : null,
  ].filter(Boolean).join('\n');
}
function content(
  proposal: Proposal,
  vote: PublicVoteRecord,
  card: Card,
): string {
  return [
    marker(proposal, vote, card),
    `## ${civicPublicText(proposal.title, 120)}`,
    civicPublicText(proposal.summary, 450),
    'サーバー全体の確定名簿による記名投票です。投票は任意で、受付中は変更できます。',
    conditions(proposal),
    `締切: <t:${Math.floor(vote.deadline / 1000)}:F>`,
    '全文と実行定義は添付を確認してください。',
    `議会の記録: ${link(proposal)}`,
  ].join('\n').slice(0, 2000);
}
function buttonState(
  message: Message,
  proposal: Proposal,
  vote: PublicVoteRecord,
  disabled: boolean,
): boolean {
  const parts: Array<{ id?: string; disabled?: boolean; url?: string }> = [];
  for (const row of message.components ?? []) {
    if (!('components' in row)) continue;
    for (const part of row.components) {
      const raw = part as unknown as {
        customId?: string;
        disabled?: boolean;
        url?: string;
        data?: { custom_id?: string; disabled?: boolean; url?: string };
      };
      parts.push({
        id: raw.customId ?? raw.data?.custom_id,
        disabled: raw.disabled ?? raw.data?.disabled,
        url: raw.url ?? raw.data?.url,
      });
    }
  }
  const expected = ['yes', 'no', 'abstain'].map((choice) => `gov:vote:${proposal.id}:${choice}`);
  if (vote.veto) expected.push(`gov:veto:${proposal.id}:proposal`);
  return parts.length === expected.length + 1 &&
    expected.every((id, i) => parts[i]?.id === id && Boolean(parts[i]?.disabled) === disabled) &&
    parts.at(-1)?.url === link(proposal);
}
function validCard(
  message: Message | null,
  guild: Guild,
  proposal: Proposal,
  vote: PublicVoteRecord,
  card: Card,
  enabled: boolean,
): boolean {
  if (
    !message || message.author?.id !== guild.client.user?.id ||
    message.content !== content(proposal, vote, card)
  ) return false;
  return validAttachment(message, proposal, vote) &&
    buttonState(message, proposal, vote, !enabled);
}
function validAttachment(
  message: Message,
  proposal: Proposal,
  vote: PublicVoteRecord,
): boolean {
  const files = [...(message.attachments?.values() ?? [])];
  const bytes = body(proposal, vote);
  return files.length === 1 && files[0]?.name === fileName(proposal, vote) &&
    files[0]?.size === bytes.byteLength &&
    files[0]?.description === sha256(bytes);
}
async function freshMessage(
  channel: Channel,
  id: string,
): Promise<Message | null> {
  try {
    return await channel.messages.fetch({
      message: id,
      force: true,
      cache: false,
    }) as Message | null;
  } catch (error) {
    if (
      error && typeof error === 'object' &&
      (error as { code?: unknown }).code === 10008 &&
      (error as { status?: unknown }).status === 404
    ) return null;
    throw error;
  }
}
async function opportunity(
  guild: Guild,
  proposal: Proposal,
  vote: PublicVoteRecord,
  checkVoters = true,
): Promise<Channel> {
  const stored = getProposal(proposal.id);
  const instance = getWorkflowInstance('proposal', proposal.id);
  if (
    guild.id !== proposal.guild_id || proposal.vote_scope !== 'all' ||
    civicProposalPolicy(proposal)?.voteMode !== 'all' ||
    sha256(canonicalJson(proposal.body)) !== vote.targetHash ||
    !stored || stored.guild_id !== proposal.guild_id ||
    stored.kind !== proposal.kind || stored.source !== proposal.source ||
    stored.vote_scope !== proposal.vote_scope ||
    stored.title !== proposal.title || stored.summary !== proposal.summary ||
    stored.revision !== proposal.revision ||
    stored.forum_thread_id !== proposal.forum_thread_id ||
    civicProposalPolicy(stored)?.voteMode !== 'all' ||
    sha256(canonicalJson(stored.body)) !== vote.targetHash ||
    !instance?.legal_snapshot_hash || instance.current_state !== vote.state
  ) {
    throw new Error('全体投票の適用法令または本文を確認できません。');
  }
  const governance = getGovernanceGuild(guild.id);
  const active = getActiveConstitution(guild.id);
  if (
    !governance || governance.status !== 'active' || !active?.rules ||
    active.rules.recovery
  ) {
    throw new Error('サーバーの手続または法制度が一時停止しています。');
  }
  const channel = asChannel(
    await guild.channels.fetch(governance.procedure_channel_id, { force: true, cache: false }),
  );
  if (
    !channel || !guild.roles.everyone ||
    !readable(channel, guild.roles.everyone)
  ) {
    throw new Error('全員が閲覧できる投票チャンネルを確認できません。');
  }
  const bot = guild.members.me;
  if (
    !bot || !readable(channel, bot) ||
    !channel.permissionsFor(bot)?.has(PermissionFlagsBits.SendMessages) ||
    !channel.permissionsFor(bot)?.has(PermissionFlagsBits.AttachFiles)
  ) throw new Error('bot の公示権限を確認できません。');
  if (!checkVoters) return channel;
  const eligible = proposalElectorate(proposal.id).filter((row) => row.eligible_general);
  if (!eligible.length) throw new Error('全体投票の確定名簿が空です。');
  const fetched = await guild.members.fetch();
  if (
    !Number.isSafeInteger(guild.memberCount) || fetched.size !== guild.memberCount
  ) {
    throw new Error('サーバーの全メンバーを取得できません。');
  }
  let present = 0;
  for (const row of eligible) {
    const member = fetched.get(row.user_id);
    if (!member) continue;
    present++;
    if (
      member.user.bot || member.user.system || member.pending || !readable(channel, member) ||
      !governanceActionAllowed(guild.id, row.user_id, 'vote')
    ) {
      throw new Error('確定名簿の投票機会または法定投票権を確認できません。');
    }
  }
  if (!present) throw new Error('現存する有権者が0人です。');
  for (const id of vote.veto?.members ?? []) {
    const member = fetched.get(id);
    if (
      member &&
      (member.user.bot || member.user.system || member.pending || !readable(channel, member) ||
        !governanceActionAllowed(guild.id, id, 'vote'))
    ) throw new Error('拒否権者の受付機会を確認できません。');
  }
  return channel;
}
/** Verify the actual Discord card and actor. Recheck its identity inside the SQL transaction, too. */
export async function verifyCivicAllInteraction(guild: Guild, proposal: Proposal, userId: string): Promise<void> {
  const vote = proposal.workflow_context.publicVote;
  if (!vote?.announced || !vote.card || vote.closed || vote.deadline <= Date.now()) {
    throw new Error('全体投票の受付期間外です。');
  }
  const channel = await opportunity(guild, proposal, vote, false);
  const member = await guild.members.fetch({ user: userId, force: true, cache: false });
  if (
    !member || member.id !== userId || member.user.bot || member.user.system || member.pending ||
    !readable(channel, member) ||
    channel.id !== vote.card.channelId ||
    !validCard(await freshMessage(channel, vote.card.messageId), guild, proposal, vote, vote.card, true)
  ) {
    throw new Error('このカードで本人の投票機会を確認できません。');
  }
}

async function findExisting(
  channel: Channel,
  guild: Guild,
  proposal: Proposal,
  vote: PublicVoteRecord,
  card: Card,
  durationMs: number,
  now: number,
): Promise<{ message: Message; deadline: number } | null> {
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const fetched = await channel.messages.fetch(
      before ? { limit: 100, before, cache: false } : { limit: 100, cache: false },
    ) as { values?: () => IterableIterator<Message> };
    if (!fetched || typeof fetched.values !== 'function') {
      throw new Error('公示履歴を確認できません。');
    }
    const messages = [...fetched.values()];
    for (const listed of messages) {
      if (
        listed.author?.id !== guild.client.user?.id ||
        !listed.content?.startsWith(marker(proposal, vote, card)) ||
        listed.id === vote.card?.messageId
      ) continue;
      const message = await freshMessage(channel, listed.id);
      const deadline = Number(/^締切: <t:(\d+):F>$/m.exec(message?.content ?? '')?.[1]) * 1000;
      if (
        !message || !Number.isSafeInteger(deadline) || deadline <= 0 ||
        deadline - Math.max(now, Date.now()) < durationMs ||
        !validCard(message, guild, proposal, { ...vote, deadline }, card, false)
      ) continue;
      return { message, deadline };
    }
    if (messages.length < 100) return null;
    const last = messages.at(-1)?.id;
    if (!last || last === before) {
      throw new Error('公示履歴のページングを確認できません。');
    }
    before = last;
  }
  throw new Error('公示履歴が多く、重複投稿の有無を確認できません。');
}
async function ensureOnce(
  guild: Guild,
  proposal: Proposal,
  vote: PublicVoteRecord,
  durationMs: number,
  now: number,
): Promise<PublicVoteRecord> {
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) {
    throw new Error('投票期間が不正です。');
  }
  const rosterHash = civicAllRosterHash(proposal.id);
  if (
    vote.card &&
    (vote.card.rosterHash !== rosterHash || !Number.isSafeInteger(vote.card.epoch) || vote.card.epoch < 1)
  ) {
    throw new Error('全体投票の確定名簿または開設世代が変わりました。');
  }
  try {
    const channel = await opportunity(guild, proposal, vote);
    const base: Card = vote.card ??
      { channelId: channel.id, messageId: '', epoch: 1, rosterHash };
    if (base.channelId !== channel.id) {
      throw new Error('投票チャンネルが変わりました。');
    }
    if (vote.announced && vote.card) {
      const message = await freshMessage(channel, vote.card.messageId);
      if (
        vote.deadline > vote.openedAt &&
        validCard(message, guild, proposal, vote, vote.card, true)
      ) return vote;
      if (message?.author?.id === guild.client.user?.id) {
        await message.edit({
          components: buttons(proposal, vote, true),
          allowedMentions: { parse: [] },
        });
      }
      return suspended(vote);
    }
    if (vote.card?.messageId && vote.deadline > 0 && vote.openedAt === 0) {
      const staged = await freshMessage(channel, vote.card.messageId);
      if (
        validCard(staged, guild, proposal, vote, vote.card, false) &&
        vote.deadline - Math.max(now, Date.now()) >= durationMs
      ) {
        await staged!.edit({
          components: buttons(proposal, vote, false),
          allowedMentions: { parse: [] },
        });
        const enabled = await freshMessage(channel, vote.card.messageId);
        if (!validCard(enabled, guild, proposal, vote, vote.card, true)) {
          throw new Error('有効な受付カードを確認できません。');
        }
        const openedAt = Math.max(now, Date.now());
        if (vote.deadline - openedAt < durationMs) {
          throw new Error('投票期間を確保できません。');
        }
        return { ...vote, openedAt, announced: true };
      }
    }
    const deadline = Math.ceil((Math.max(now, Date.now()) + durationMs + MARGIN_MS) / 1000) *
      1000;
    const draft = { ...vote, openedAt: 0, deadline, announced: false };
    const candidate = await findExisting(
      channel,
      guild,
      proposal,
      draft,
      base,
      durationMs,
      now,
    );
    if (candidate) {
      return {
        ...draft,
        deadline: candidate.deadline,
        card: { ...base, messageId: candidate.message.id },
      };
    }
    const bytes = body(proposal, draft);
    const sent = await channel.send({
      content: content(proposal, draft, base),
      components: buttons(proposal, draft, true),
      files: [{
        name: fileName(proposal, draft),
        attachment: bytes,
        description: sha256(bytes),
      }],
      allowedMentions: { parse: [] },
    });
    const card = { ...base, messageId: sent.id };
    const observed = await freshMessage(channel, sent.id);
    if (!validCard(observed, guild, proposal, draft, card, false)) {
      throw new Error('準備中の公示カードを確認できません。');
    }
    return { ...draft, card };
  } catch {
    return suspended(vote);
  }
}
export async function ensureCivicAllVote(
  guild: Guild,
  proposal: Proposal,
  vote: PublicVoteRecord,
  durationMs: number,
  now: number,
): Promise<PublicVoteRecord> {
  const key = `${guild.id}:${proposal.id}`;
  const prior = inFlight.get(key);
  if (prior) await prior.catch(() => undefined);
  const task = ensureOnce(guild, proposal, vote, durationMs, now);
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}
export async function publishCivicAllResult(
  guild: Guild,
  proposal: Proposal,
  vote: PublicVoteRecord,
): Promise<string> {
  if (
    !vote.closed || !vote.announced || !vote.card ||
    vote.result === undefined || vote.summary === undefined
  ) {
    throw new Error('凍結した全体投票の結果がありません。');
  }
  const channel = await opportunity(guild, proposal, vote, false);
  if (
    channel.id !== vote.card.channelId ||
    vote.card.rosterHash !== civicAllRosterHash(proposal.id)
  ) {
    throw new Error('結果公示の名簿またはチャンネルが一致しません。');
  }
  const message = await freshMessage(channel, vote.card.messageId);
  const result = vote.result as { passed?: boolean; humanVetoed?: boolean };
  const summary = vote.summary as {
    yes?: number;
    no?: number;
    abstain?: number;
  };
  const text = `**採決結果: ${result.passed ? '可決' : '否決'}** 賛成 ${summary.yes ?? 0}・反対 ${
    summary.no ?? 0
  }・棄権 ${summary.abstain ?? 0}${result.humanVetoed ? '（人間拒否権）' : ''}`;
  const finalContent = `${content(proposal, vote, vote.card)}\n\n${text}`;
  const validResult = (candidate: Message | null) =>
    !!candidate &&
    candidate.author?.id === guild.client.user?.id &&
    candidate.content === finalContent &&
    !candidate.components?.length && validAttachment(candidate, proposal, vote);
  if (validResult(message)) return vote.card.messageId;
  if (validCard(message, guild, proposal, vote, vote.card, true)) {
    await message!.edit({
      content: finalContent,
      components: [],
      allowedMentions: { parse: [] },
    });
    if (validResult(await freshMessage(channel, vote.card.messageId))) return vote.card.messageId;
    throw new Error('投票結果の公示を確認できません。');
  }
  // The original vote card may have been deleted after the result was frozen.
  // Search first so a lost response cannot create a second result notice.
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const fetched = await channel.messages.fetch(
      before ? { limit: 100, before, cache: false } : { limit: 100, cache: false },
    ) as { values?: () => IterableIterator<Message> };
    if (!fetched || typeof fetched.values !== 'function') {
      throw new Error('結果公示履歴を確認できません。');
    }
    const messages = [...fetched.values()];
    for (const listed of messages) {
      if (listed.content !== finalContent) continue;
      if (validResult(await freshMessage(channel, listed.id))) return listed.id;
    }
    if (messages.length < 100) break;
    const last = messages.at(-1)?.id;
    if (!last || last === before) {
      throw new Error('結果公示履歴のページングを確認できません。');
    }
    before = last;
    if (page === 9) {
      throw new Error('結果公示履歴が多く、重複投稿の有無を確認できません。');
    }
  }
  const bytes = body(proposal, vote);
  const sent = await channel.send({
    content: finalContent,
    components: [],
    files: [{
      name: fileName(proposal, vote),
      attachment: bytes,
      description: sha256(bytes),
    }],
    allowedMentions: { parse: [] },
  });
  if (!validResult(await freshMessage(channel, sent.id))) {
    throw new Error('再公示した投票結果を確認できません。');
  }
  return sent.id;
}
