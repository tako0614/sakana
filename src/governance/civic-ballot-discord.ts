import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type Guild,
  type GuildMember,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { canonicalJson, sha256 } from './policy.js';
import { getActiveConstitution, getGovernanceGuild, getProposal, getWorkflowInstance } from './db.js';
import { governanceActionAllowed } from './restrictions.js';
import {
  assertCivicBallotContext,
  blockCivicBallot,
  castCivicVote,
  type CivicBallotRow,
  type CivicChoice,
  civicElectorIds,
  civicResultMessage,
  type CivicTally,
  civicTally,
  claimCivicNotice,
  closeCivicBallot,
  confirmCivicBallot,
  getCivicBallot,
  getCivicBallotForProposal,
  markCivicResultPublished,
  openCivicBallot,
  reserveCivicBallot,
} from './civic-ballots.js';
import { validateCivicPolicy } from './civic-policy.js';
import { validObserverRole } from './civic-observer.js';
import { civicPublicText } from './civic-display.js';
import {
  akagumiPrivateObserverScope,
  AKAGUMI_OBSERVER_ROLE_ID,
  AKAGUMI_STUDIO_GUILD_ID,
} from './civic-role-manifest.js';
import type { CivicPolicy, Proposal } from './types.js';

export interface CivicAdvanceResult {
  status: 'waiting' | 'passed' | 'rejected';
  ballotId?: number;
  openedAt?: number;
  deadline?: number;
  summary?: CivicTally;
  reason?: string;
}
const running = new Map<string, Promise<CivicAdvanceResult>>();
const POSTING_MARGIN_MS = 5 * 60_000;
const marker = (id: number, epoch: number) => `[civic-ballot:${id}:${epoch}]`;
const attachmentName = (proposalId: number, targetHash: string) => `civic-${proposalId}-${targetHash}.json`;
function attachmentBody(proposal: Proposal, row: CivicBallotRow): Buffer {
  return Buffer.from(JSON.stringify(
    {
      proposalId: proposal.id,
      revision: proposal.revision,
      targetHash: row.target_hash,
      legalHash: row.legal_hash,
      body: proposal.body,
    },
    null,
    2,
  ));
}
function buttons(row: CivicBallotRow, disabled: boolean) {
  const choice = (value: CivicChoice, label: string, style: ButtonStyle) =>
    new ButtonBuilder().setCustomId(
      `gov:civic-vote:${row.id}:${row.epoch}:${value}`,
    )
      .setLabel(label).setStyle(style).setDisabled(disabled);
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    choice('yes', '賛成', ButtonStyle.Success),
    choice('no', '反対', ButtonStyle.Danger),
    choice('abstain', '棄権', ButtonStyle.Secondary),
  )];
}
type BallotChannel = {
  id: string;
  guildId?: string;
  parentId?: string | null;
  send: (payload: unknown) => Promise<Message>;
  messages: { fetch: (input: unknown) => Promise<unknown> };
  permissionsFor: (
    member: GuildMember | object,
  ) => { has: (permission: bigint) => boolean } | null;
};
export function textChannel(value: unknown): value is BallotChannel {
  return !!value && typeof value === 'object' && 'send' in value &&
    typeof value.send === 'function' &&
    'messages' in value && !!value.messages &&
    typeof value.messages === 'object' &&
    'fetch' in value.messages && typeof value.messages.fetch === 'function' &&
    'permissionsFor' in value && typeof value.permissionsFor === 'function' &&
    'id' in value && typeof value.id === 'string';
}
function discordMissing(error: unknown, code: number): boolean {
  if (!error || typeof error !== 'object') return false;
  const failure = error as { code?: unknown; status?: unknown };
  return failure.code === code && failure.status === 404;
}
async function freshMessage(
  channel: BallotChannel,
  messageId: string,
): Promise<Message | null> {
  try {
    return await channel.messages.fetch({
      message: messageId,
      force: true,
      cache: false,
    }) as Message | null;
  } catch (error) {
    if (discordMissing(error, 10008)) return null; // Discord Unknown Message
    throw error;
  }
}
async function freshMember(
  guild: Guild,
  userId: string,
): Promise<GuildMember | null> {
  try {
    return await guild.members.fetch({
      user: userId,
      force: true,
      cache: false,
    });
  } catch (error) {
    if (discordMissing(error, 10007)) return null; // Discord Unknown Member
    throw error;
  }
}
function canRead(
  channel: BallotChannel,
  subject: GuildMember | object,
): boolean {
  const permissions = channel.permissionsFor(subject);
  return permissions?.has(PermissionFlagsBits.ViewChannel) === true &&
    permissions.has(PermissionFlagsBits.ReadMessageHistory) === true;
}
function publicAndBotAccess(guild: Guild, channel: BallotChannel): boolean {
  if (!guild.roles.everyone || !canRead(channel, guild.roles.everyone)) {
    return false;
  }
  const bot = guild.members.me;
  if (!bot || !canRead(channel, bot)) return false;
  const permissions = channel.permissionsFor(bot);
  return permissions?.has(PermissionFlagsBits.SendMessages) === true &&
    permissions.has(PermissionFlagsBits.AttachFiles) === true;
}
function safePublicAndBotAccess(guild: Guild, channel: BallotChannel): boolean {
  try {
    return publicAndBotAccess(guild, channel);
  } catch {
    return false;
  }
}
export function civicObserverBallotAccess(
  guild: Guild,
  channel: BallotChannel,
  observerRoleId: string | null | undefined,
): boolean {
  if (guild.id === AKAGUMI_STUDIO_GUILD_ID) {
    if (!akagumiPrivateObserverScope(guild.id, observerRoleId, channel.parentId) ||
      channel.guildId !== guild.id || !guild.roles.everyone) return false;
    try {
      const everyone = channel.permissionsFor(guild.roles.everyone);
      const bot = guild.members.me;
      const role = guild.roles.cache.get(AKAGUMI_OBSERVER_ROLE_ID);
      const botPermissions = bot && channel.permissionsFor(bot);
      return everyone?.has(PermissionFlagsBits.ViewChannel) === false &&
        everyone.has(PermissionFlagsBits.ReadMessageHistory) === false &&
        !!role && canRead(channel, role) && !!bot && canRead(channel, bot) &&
        botPermissions?.has(PermissionFlagsBits.SendMessages) === true &&
        botPermissions.has(PermissionFlagsBits.AttachFiles) === true;
    } catch {
      return false;
    }
  }
  if (safePublicAndBotAccess(guild, channel)) return true;
  return false;
}
export function civicObserverCanRead(
  guild: Guild,
  channel: BallotChannel,
  observerRoleId: string | null | undefined,
): boolean {
  return civicObserverBallotAccess(guild, channel, observerRoleId);
}
export async function roster(
  guild: Guild,
  policy: CivicPolicy,
  channel: BallotChannel,
): Promise<string[]> {
  if (
    policy.voteMode !== 'observer' || !policy.observerRoleId ||
    !await validObserverRole(guild, policy.observerRoleId)
  ) {
    throw new Error('指定observerロールを確認できません。');
  }
  if (!civicObserverBallotAccess(guild, channel, policy.observerRoleId)) {
    throw new Error('採決の公開・投稿権限を確認できません。');
  }
  const fetched = await guild.members.fetch();
  if (
    !Number.isSafeInteger(guild.memberCount) || fetched.size !== guild.memberCount
  ) {
    throw new Error('サーバーの全メンバーを取得できません。');
  }
  const eligible = [...fetched.values()].filter((member) =>
    !member.user.bot && !member.user.system && !member.pending &&
    member.roles.cache.has(policy.observerRoleId!)
  );
  if (eligible.length === 0) throw new Error('投票できる人間の名簿が0人です。');
  if (
    eligible.some((member) =>
      !canRead(channel, member) ||
      !governanceActionAllowed(guild.id, member.id, 'vote')
    )
  ) {
    throw new Error('確定名簿の投票機会または法定投票権を確認できません。');
  }
  return eligible.map((member) => member.id).sort();
}
async function verifyCurrentOpportunity(
  guild: Guild,
  row: CivicBallotRow,
  channel: BallotChannel,
  proposal: Proposal,
): Promise<boolean> {
  if (!row.message_id || row.opened_at === null) return false;
  if (!await presentElectorsCanVote(guild, row, channel)) return false;
  const message = await freshMessage(channel, row.message_id);
  return validNotice(message, guild, row, proposal, true);
}
function noticeText(
  proposal: Proposal,
  row: CivicBallotRow,
  deadline: number,
): string {
  return [
    marker(row.id, row.epoch),
    `## ${civicPublicText(proposal.title, 120)}`,
    civicPublicText(proposal.summary, 500),
    '投票できる人は、この案の公示時に確定した専用observerです。',
    `締切: <t:${Math.floor(deadline / 1000)}:F>`,
    '反対が賛成を上回る場合だけ拒否します。同数・無投票は拒否なしで進みます。',
    '全文と実行定義は添付を確認してください。投票は任意で、締切まで変更できます。',
    proposal.forum_thread_id
      ? `議会の記録: https://discord.com/channels/${proposal.guild_id}/${proposal.forum_thread_id}`
      : '',
  ].filter(Boolean).join('\n').slice(0, 2000);
}
function noticeDeadline(message: Message): number | null {
  const seconds = /^締切: <t:(\d+):F>$/m.exec(message.content)?.[1];
  const deadline = seconds ? Number(seconds) * 1000 : NaN;
  return Number.isSafeInteger(deadline) ? deadline : null;
}
function buttonState(
  message: Message,
  row: CivicBallotRow,
  disabled: boolean,
): boolean {
  const components: unknown[] = [];
  for (const actionRow of message.components ?? []) {
    if ('components' in actionRow) components.push(...actionRow.components);
  }
  const found = components.map((component) => {
    const raw = component as unknown as {
      customId?: string;
      disabled?: boolean;
      data?: { custom_id?: string; disabled?: boolean };
    };
    return {
      id: raw.customId ?? raw.data?.custom_id,
      disabled: raw.disabled ?? raw.data?.disabled,
    };
  });
  const expected = (['yes', 'no', 'abstain'] as const).map((choice) =>
    `gov:civic-vote:${row.id}:${row.epoch}:${choice}`
  );
  return found.length === 3 &&
    found.every((button, index) =>
      button.id === expected[index] &&
      Boolean(button.disabled) === disabled
    );
}
function validNotice(
  message: Message | null,
  guild: Guild,
  row: CivicBallotRow,
  proposal: Proposal,
  enabled: boolean,
): boolean {
  if (
    !message || message.author?.id !== guild.client.user?.id ||
    !message.content.includes(marker(row.id, row.epoch))
  ) return false;
  const deadline = noticeDeadline(message);
  if (!deadline || (row.deadline !== null && deadline !== row.deadline)) {
    return false;
  }
  if (message.content !== noticeText(proposal, row, deadline)) return false;
  const attachments = [...(message.attachments?.values() ?? [])];
  const file = attachments[0];
  const expectedSize = attachmentBody(proposal, row).byteLength;
  if (
    attachments.length !== 1 || !file ||
    file.name !== attachmentName(row.proposal_id, row.target_hash) ||
    file.size !== expectedSize ||
    file.description !== sha256(attachmentBody(proposal, row))
  ) return false;
  return buttonState(message, row, !enabled);
}
async function findNotice(
  channel: BallotChannel,
  row: CivicBallotRow,
  appId: string,
): Promise<Message | null> {
  let before: string | undefined;
  for (let page = 0; page < 10; page++) {
    const fetched = await channel.messages.fetch(
      before ? { limit: 100, before, cache: false } : { limit: 100, cache: false },
    ) as { values?: () => IterableIterator<Message> };
    if (!fetched || typeof fetched.values !== 'function') {
      throw new Error('公示済みカードを確認できません。');
    }
    const messages = [...fetched.values()];
    for (const message of messages) {
      if (
        message.author?.id === appId &&
        message.content?.includes(marker(row.id, row.epoch))
      ) return await freshMessage(channel, message.id);
    }
    if (messages.length < 100) return null;
    const last = messages.at(-1)?.id;
    if (!last || last === before) {
      throw new Error('公示履歴のページングを確認できません。');
    }
    before = last;
  }
  throw new Error('公示履歴が多く、既存カードの有無を確認できません。');
}
async function presentElectorsCanVote(
  guild: Guild,
  row: CivicBallotRow,
  channel: BallotChannel,
): Promise<boolean> {
  const policy = JSON.parse(row.policy_json) as CivicPolicy;
  if (!civicObserverBallotAccess(guild, channel, policy.observerRoleId)) return false;
  if (
    !policy.observerRoleId ||
    !await validObserverRole(guild, policy.observerRoleId)
  ) return false;
  const fetched = await guild.members.fetch();
  if (
    !Number.isSafeInteger(guild.memberCount) || fetched.size !== guild.memberCount
  ) throw new Error('サーバーの全メンバーを取得できません。');
  let present = 0;
  for (const id of civicElectorIds(row.id)) {
    const member = fetched.get(id);
    if (!member) continue;
    present++;
    if (
      member.user.bot || member.user.system || member.pending || !canRead(channel, member) ||
      !governanceActionAllowed(guild.id, id, 'vote')
    ) return false;
  }
  return present > 0;
}
async function activateNotice(
  guild: Guild,
  proposal: Proposal,
  row: CivicBallotRow,
  channel: BallotChannel,
  now: number,
): Promise<CivicBallotRow> {
  if (!row.message_id || row.deadline === null || row.opened_at !== null) {
    throw new Error('受付準備中のカードがありません。');
  }
  if (!await presentElectorsCanVote(guild, row, channel)) {
    throw new Error('確定名簿の受付機会を確認できません。');
  }
  const message = await freshMessage(channel, row.message_id);
  if (!validNotice(message, guild, row, proposal, false)) {
    throw new Error('受付前のカード全文・添付・ボタンが一致しません。');
  }
  const { ballotHours } = validateCivicPolicy(JSON.parse(row.policy_json));
  if (row.deadline - Math.max(now, Date.now()) < ballotHours * 3_600_000) {
    throw new Error(`${ballotHours}時間の受付を確保できません。`);
  }
  await message!.edit({
    components: buttons(row, false),
    allowedMentions: { parse: [] },
  });
  const enabled = await freshMessage(channel, row.message_id);
  if (!validNotice(enabled, guild, row, proposal, true)) {
    throw new Error('受付可能なカードを確認できません。');
  }
  return confirmCivicBallot(row.id, row.epoch, Math.max(now, Date.now()));
}
async function publishResult(
  guild: Guild,
  proposal: Proposal,
  row: CivicBallotRow,
  channel: BallotChannel,
  now: number,
): Promise<boolean> {
  if (!row.message_id || !row.deadline || channel.id !== row.channel_id || !guild.client.user?.id) return false;
  const tally = civicTally(row.id);
  if (tally.result !== row.result) return false;
  const outcome = tally.result === 'vetoed'
    ? '拒否'
    : tally.result === 'approved'
    ? '拒否なし（賛成多数）'
    : '拒否なし';
  const summary = `**締切結果: ${outcome}** 賛成 ${tally.yes}・反対 ${tally.no}・棄権 ${tally.abstain}`;
  const text = `${noticeText(proposal, row, row.deadline).slice(0, 1600)}\n\n${summary}`;
  const body = attachmentBody(proposal, row);
  const file = { name: attachmentName(proposal.id, row.target_hash), attachment: body, description: sha256(body) };
  // The original ballot ID and message stay immutable. Result-only replacements are
  // stored in the event log and are never accepted as voting cards.
  const resultId = civicResultMessage(row.id) ?? row.message_id;
  let message = await freshMessage(channel, resultId);
  if (!message) {
    // A send can succeed before the process records the receipt.
    message = await findNotice(channel, row, guild.client.user.id);
    if (!message) {
      message = await channel.send({
        content: text,
        files: [file],
        components: [],
        allowedMentions: { parse: [] },
      });
    }
  }
  if (message.content !== text) {
    if (message.id !== row.message_id || !validNotice(message, guild, row, proposal, true)) return false;
    await message.edit({ content: text, components: [], allowedMentions: { parse: [] } });
  }
  const updated = await freshMessage(channel, message.id);
  if (
    !updated || updated.author?.id !== guild.client.user.id || updated.content !== text ||
    (updated.components?.length ?? 0) !== 0
  ) return false;
  const attachments = [...(updated.attachments?.values() ?? [])];
  const attached = attachments[0];
  if (
    attachments.length !== 1 || attached?.name !== file.name || attached.size !== body.byteLength ||
    attached.description !== file.description
  ) return false;
  markCivicResultPublished(row.id, row.message_id, now, updated.id);
  return true;
}
function waiting(reason: string, row?: CivicBallotRow): CivicAdvanceResult {
  const current = row ? getCivicBallot(row.id) : null;
  const open = current?.status === 'open' && current.opened_at !== null;
  return {
    status: 'waiting',
    ballotId: current?.id,
    openedAt: open ? current.opened_at! : undefined,
    deadline: open ? current.deadline ?? undefined : undefined,
    reason,
  };
}
async function advance(input: {
  guild: Guild;
  proposal: Proposal;
  policy: CivicPolicy;
  legalHash: string;
  targetHash: string;
  now: number;
}): Promise<CivicAdvanceResult> {
  const { guild, proposal, policy, legalHash, targetHash, now } = input;
  if (
    guild.id !== proposal.guild_id || proposal.kind !== 'law' ||
    !proposal.body ||
    sha256(canonicalJson(proposal.body)) !== targetHash ||
    getWorkflowInstance('proposal', proposal.id)?.legal_snapshot_hash !==
      legalHash
  ) {
    throw new Error('通常法の同一案と適用法令を確認できません。');
  }
  let row = getCivicBallotForProposal(
    guild.id,
    proposal.id,
    targetHash,
    legalHash,
  );
  const governance = getGovernanceGuild(guild.id);
  const active = getActiveConstitution(guild.id);
  if (
    !governance || governance.status !== 'active' || !active?.rules ||
    active.rules.recovery
  ) {
    if (row?.status === 'open') {
      blockCivicBallot(
        row.id,
        'サーバーの手続または法制度が一時停止しています。',
        now,
      );
    }
    return waiting(
      'サーバーの手続または法制度が一時停止しています。',
      row ?? undefined,
    );
  }
  assertCivicBallotContext({
    guildId: guild.id,
    proposalId: proposal.id,
    targetHash,
    legalHash,
    policy,
    phase: 'public_vote',
    ballot: row ?? undefined,
  });
  if (
    [
      governance.trusted_role_id,
      governance.appeal_role_id,
      governance.legislature_role_id,
      governance.judiciary_role_id,
    ].includes(policy.observerRoleId ?? '')
  ) {
    if (row && ['open', 'posting'].includes(row.status)) {
      blockCivicBallot(row.id, 'observerと統治ロールが重複しました。', now);
    }
    return waiting(
      'observerには統治用の既存ロールと異なる専用ロールが必要です。',
      row ?? undefined,
    );
  }
  const channelId = governance.procedure_channel_id;
  const channel = channelId
    ? await guild.channels.fetch(channelId, { force: true, cache: false }).catch(() => null)
    : null;
  if (!textChannel(channel)) {
    if (row?.status === 'open') {
      blockCivicBallot(row.id, '投票・案内チャンネルを確認できません。', now);
    }
    return waiting('投票・案内チャンネルを確認できません。', row ?? undefined);
  }
  if (!civicObserverBallotAccess(guild, channel, policy.observerRoleId)) {
    if (row?.status === 'open') {
      blockCivicBallot(row.id, '採決の公開・投稿権限を確認できません。', now);
    }
    return waiting('採決の公開・投稿権限を確認できません。', row ?? undefined);
  }
  if (!row) {
    let electorate: string[];
    try {
      electorate = await roster(guild, policy, channel);
    } catch (error) {
      return waiting(String(error));
    }
    row = reserveCivicBallot({
      guildId: guild.id,
      proposalId: proposal.id,
      targetHash,
      legalHash,
      policy,
      channelId: channel.id,
      electorate,
      now,
    });
    if (!row) return waiting('同時採決の枠が埋まっています。');
  }
  if (row.status === 'retired') return waiting('この採決は失効しました。', row);
  if (row.status === 'closed') {
    const published = await publishResult(guild, proposal, row, channel, now)
      .catch(() => false);
    if (!published) return waiting('開票結果の公示を復旧します。', row);
    const tally = civicTally(row.id);
    if (tally.result !== row.result) {
      throw new Error('保存済みの開票結果が一致しません。');
    }
    return {
      status: tally.result === 'vetoed' ? 'rejected' : 'passed',
      ballotId: row.id,
      openedAt: row.opened_at ?? undefined,
      deadline: row.deadline ?? undefined,
      summary: tally,
    };
  }
  if (row.status === 'open') {
    if (row.opened_at === null) {
      try {
        const opened = await activateNotice(guild, proposal, row, channel, now);
        return waiting('受付を開始しました。', opened);
      } catch (error) {
        blockCivicBallot(row.id, `受付開始障害: ${String(error)}`, now);
        return waiting('受付開始を復旧します。', row);
      }
    }
    const healthy = row.channel_id === channel.id &&
      await verifyCurrentOpportunity(guild, row, channel, proposal).catch(() => false) &&
      getGovernanceGuild(guild.id)?.procedure_channel_id === row.channel_id;
    if (!healthy) {
      blockCivicBallot(
        row.id,
        '公示カードまたは投票機会を確認できません。',
        now,
      );
      return waiting('投票機会を復旧します。', row);
    }
    const tally = closeCivicBallot(row.id, now);
    if (!tally) return waiting('受付中です。', row);
    const closed = getCivicBallotForProposal(
      guild.id,
      proposal.id,
      targetHash,
      legalHash,
    )!;
    const published = await publishResult(guild, proposal, closed, channel, now)
      .catch(() => false);
    if (!published) return waiting('開票結果の公示を復旧します。', closed);
    return {
      status: tally.result === 'vetoed' ? 'rejected' : 'passed',
      ballotId: row.id,
      openedAt: row.opened_at ?? undefined,
      deadline: row.deadline ?? undefined,
      summary: tally,
    };
  }
  if (!await presentElectorsCanVote(guild, row, channel).catch(() => false)) {
    return waiting('確定名簿の受付機会を確認できません。', row);
  }
  const claimed = claimCivicNotice(row.id, now);
  if (!claimed) return waiting('公示処理中です。', row);
  row = claimed;
  try {
    const appId = guild.client.user?.id;
    if (!appId) throw new Error('投票アプリの本人IDを確認できません。');
    let notice = await findNotice(channel, row, appId);
    if (!notice) {
      if (!await presentElectorsCanVote(guild, row, channel)) {
        throw new Error('確定名簿の受付機会を確認できません。');
      }
      const postedAt = Math.max(now, Date.now());
      const deadline = Math.ceil((postedAt + policy.ballotHours * 3_600_000 + POSTING_MARGIN_MS) / 1000) *
        1000;
      notice = await channel.send({
        content: noticeText(proposal, row, deadline),
        components: buttons(row, true),
        files: [{
          name: attachmentName(proposal.id, row.target_hash),
          attachment: attachmentBody(proposal, row),
          description: sha256(attachmentBody(proposal, row)),
        }],
        allowedMentions: { parse: [] },
      });
    }
    const published = await freshMessage(channel, notice.id);
    if (!validNotice(published, guild, row, proposal, false)) {
      throw new Error('公示したカードと対象本文を確認できません。');
    }
    const deadline = noticeDeadline(published!);
    if (!deadline) throw new Error('公示した締切を確認できません。');
    const staged = openCivicBallot(
      row.id,
      row.epoch,
      channel.id,
      notice.id,
      deadline,
      Math.max(now, Date.now()),
    );
    const opened = await activateNotice(guild, proposal, staged, channel, now);
    return waiting('受付を開始しました。', opened);
  } catch (error) {
    blockCivicBallot(row.id, `公示・受付障害: ${String(error)}`, now);
    return waiting('公示・受付障害のため保留しています。', row);
  }
}
export function advanceCivicBallot(
  input: {
    guild: Guild;
    proposal: Proposal;
    policy: CivicPolicy;
    legalHash: string;
    targetHash: string;
    now: number;
  },
): Promise<CivicAdvanceResult> {
  const key = `${input.guild.id}:${input.proposal.id}`;
  const current = running.get(key);
  if (current) return current;
  const task = advance(input).finally(() => running.delete(key));
  running.set(key, task);
  return task;
}
export async function handleCivicBallotInteraction(
  interaction: ButtonInteraction,
): Promise<boolean> {
  if (!interaction.customId.startsWith('gov:civic-vote:')) return false;
  const match = /^gov:civic-vote:(\d+):(\d+):(yes|no|abstain)$/.exec(
    interaction.customId,
  );
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    if (
      !match || !interaction.guild || !interaction.guildId ||
      !interaction.channelId ||
      interaction.guild.id !== interaction.guildId || interaction.user.bot ||
      interaction.user.system ||
      !interaction.client.user?.id ||
      interaction.message.author?.id !== interaction.client.user.id
    ) {
      throw new Error('投票操作の本人とサーバーを確認できません。');
    }
    const guild = interaction.guild;
    const row = getCivicBallot(Number(match[1]));
    if (
      !row || row.guild_id !== guild.id ||
      row.channel_id !== interaction.channelId ||
      row.message_id !== interaction.message.id ||
      row.epoch !== Number(match[2]) ||
      row.status !== 'open' || row.opened_at === null
    ) throw new Error('このカードは受付中ではありません。');
    if (!civicElectorIds(row.id).includes(interaction.user.id)) {
      throw new Error('確定名簿に投票資格がありません。');
    }
    const governance = getGovernanceGuild(guild.id);
    if (governance && governance.procedure_channel_id !== row.channel_id) {
      blockCivicBallot(
        row.id,
        '投票先チャンネルが変更されたため、現在のカードを失効しました。',
        Date.now(),
      );
      throw new Error('投票先チャンネルが変更されました。');
    }
    let active;
    try {
      active = getActiveConstitution(guild.id);
    } catch {
      active = null;
    }
    if (
      !governance || governance.status !== 'active' || !active?.rules ||
      active.rules.recovery
    ) {
      blockCivicBallot(
        row.id,
        'サーバーの手続または法制度が一時停止しています。',
        Date.now(),
      );
      throw new Error('法定手続が一時停止しています。');
    }
    const policy = JSON.parse(row.policy_json) as CivicPolicy;
    try {
      if (
        !policy.observerRoleId ||
        !await validObserverRole(guild, policy.observerRoleId)
      ) {
        throw new Error('専用observerロールがありません。');
      }
    } catch {
      blockCivicBallot(
        row.id,
        '専用observerロールを確認できません。',
        Date.now(),
      );
      throw new Error('専用observerロールを確認できません。');
    }
    let member: GuildMember | null;
    try {
      member = await freshMember(guild, interaction.user.id);
    } catch {
      blockCivicBallot(row.id, '投票者の在籍確認に失敗しました。', Date.now());
      throw new Error('現在のサーバー在籍を確認できません。');
    }
    if (
      !member || member.id !== interaction.user.id || member.user.bot ||
      member.user.system || member.pending
    ) {
      throw new Error('現在のサーバー在籍を確認できません。');
    }
    const channel = await guild.channels.fetch(interaction.channelId, { force: true, cache: false }).catch(
      () => null,
    );
    let accessible = false;
    if (textChannel(channel)) {
      try {
        accessible = civicObserverBallotAccess(guild, channel, policy.observerRoleId) &&
          canRead(channel, member);
      } catch {
        accessible = false;
      }
    }
    if (!textChannel(channel) || !accessible) {
      blockCivicBallot(
        row.id,
        '採決カードの閲覧・受付権限を確認できません。',
        Date.now(),
      );
      throw new Error('採決カードの閲覧・受付権限を確認できません。');
    }
    if (!governanceActionAllowed(guild.id, member.id, 'vote')) {
      blockCivicBallot(row.id, '法定投票権が停止されています。', Date.now());
      throw new Error('法定投票権を確認できません。');
    }
    const proposal = getProposal(row.proposal_id);
    const card = await freshMessage(channel, row.message_id).catch(() => null) as Message | null;
    if (!proposal || !validNotice(card, guild, row, proposal, true)) {
      blockCivicBallot(
        row.id,
        '採決カードの同一性を確認できません。',
        Date.now(),
      );
      throw new Error('採決カードの同一性を確認できません。');
    }
    const currentGovernance = getGovernanceGuild(guild.id);
    if (
      !currentGovernance ||
      currentGovernance.procedure_channel_id !== row.channel_id
    ) {
      blockCivicBallot(
        row.id,
        '投票確定前に投票先チャンネルが変更されました。',
        Date.now(),
      );
      throw new Error('投票先チャンネルが変更されました。');
    }
    const outcome = castCivicVote({
      ballotId: row.id,
      epoch: row.epoch,
      guildId: guild.id,
      messageId: row.message_id!,
      channelId: channel.id,
      userId: interaction.user.id,
      choice: match[3] as CivicChoice,
      operationId: interaction.id,
      now: Date.now(),
    });
    const label = match[3] === 'yes' ? '賛成' : match[3] === 'no' ? '反対' : '棄権';
    await interaction.editReply(
      outcome === 'accepted'
        ? `投票を受け付けました: ${label}`
        : outcome === 'duplicate'
        ? 'この操作はすでに処理済みです。'
        : '古い操作のため、現在の選択は変わりません。',
    );
  } catch (error) {
    await interaction.editReply(
      `投票を受け付けられませんでした。${error instanceof Error ? error.message : '確認できませんでした。'}`,
    );
  }
  return true;
}
