import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  InteractionContextType,
  MessageFlags,
  SlashCommandBuilder,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type MessageCreateOptions,
} from 'discord.js';
import { getGovernanceGuild } from './db.js';
import {
  approveCivicExtraSessionRequest,
  createCivicExtraSessionRequest,
} from './civic-extra-session.js';

const EPHEMERAL = MessageFlags.Ephemeral;
const APPROVE_PREFIX = 'gov:civic-extra:approve:';

interface CivicExtraDiscordDependencies {
  getGovernance(guildId: string): { procedure_channel_id: string | null } | null;
  createRequest: typeof createCivicExtraSessionRequest;
  approve: typeof approveCivicExtraSessionRequest;
}

const defaultDependencies: CivicExtraDiscordDependencies = {
  getGovernance: getGovernanceGuild,
  createRequest: createCivicExtraSessionRequest,
  approve: approveCivicExtraSessionRequest,
};

export const civicExtraCommandData = new SlashCommandBuilder()
  .setName('governance-extra')
  .setDescription('臨時国会の開催をobserver二人で提案・承認します')
  .setContexts(InteractionContextType.Guild);

export interface ExtraDiscordGuild {
  id: string;
  channels: { fetch(id: string): Promise<unknown> };
}

export interface ExtraDiscordMessage {
  id: string;
  url?: string;
  createdTimestamp?: number;
  components?: { components?: { customId?: string | null }[] }[];
}

export interface ExtraDiscordTextChannel {
  id: string;
  isSendable?(): boolean;
  send(payload: MessageCreateOptions): Promise<ExtraDiscordMessage>;
  messages?: { fetch(options: { limit: number; before?: string }): Promise<{ values(): IterableIterator<ExtraDiscordMessage> }> };
}

function approvalButton(requestId: string, disabled = false): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(`${APPROVE_PREFIX}${requestId}`)
      .setLabel('同意する')
      .setStyle(ButtonStyle.Primary)
      .setDisabled(disabled),
  );
}

function commandGuild(interaction: ChatInputCommandInteraction): ExtraDiscordGuild {
  const guild = interaction.guild as unknown as ExtraDiscordGuild | null;
  if (!guild) throw new Error('サーバー内でのみ使えます。');
  return guild;
}

function sendableChannel(value: unknown): value is ExtraDiscordTextChannel {
  if (!value || typeof value !== 'object') return false;
  const channel = value as ExtraDiscordTextChannel;
  return typeof channel.id === 'string' && typeof channel.send === 'function'
    && (typeof channel.isSendable !== 'function' || channel.isSendable());
}

/** An observer starts privately; one shared card asks a different current observer to sign. */
export async function handleCivicExtraCommand(
  interaction: ChatInputCommandInteraction,
  dependencies: CivicExtraDiscordDependencies = defaultDependencies,
): Promise<void> {
  const guild = commandGuild(interaction);
  const governance = dependencies.getGovernance(guild.id);
  if (!governance?.procedure_channel_id) throw new Error('投票チャンネルが設定されていません。');
  await interaction.deferReply({ flags: EPHEMERAL });

  const request = await dependencies.createRequest(interaction.guild!, interaction.user.id);
  if (request.status !== 'pending' || !request.expiresAt) {
    const description = request.status === 'convened' ? 'このサーバーでは臨時国会の処理が進行中です。'
      : request.status === 'completed' ? '直近24時間に臨時国会が開かれています。'
        : '現在のobserver条件では依頼を作成できません。';
    await interaction.editReply({ content: description });
    return;
  }

  const channel = await guild.channels.fetch(governance.procedure_channel_id);
  if (!sendableChannel(channel) || channel.id !== governance.procedure_channel_id) {
    throw new Error('共有投票チャンネルを確認できません。依頼は作成済みです。再実行すると同じ依頼を再表示します。');
  }
  if (!channel.messages?.fetch) throw new Error('共有投票チャンネルの依頼カードを確認できません。');

  // A retry reuses the same request. Find its existing card before sending another one.
  const customId = `${APPROVE_PREFIX}${request.id}`;
  const expiresAt = request.expiresAt;
  const createdAfter = expiresAt - 60 * 60_000;
  let before: string | undefined;
  let existing: ExtraDiscordMessage | undefined;
  for (let pageIndex = 0; pageIndex < 10; pageIndex += 1) {
    const page = await channel.messages.fetch({ limit: 100, ...(before ? { before } : {}) });
    const messages = [...page.values()];
    existing = messages.find((message) =>
      message.components?.some((row) => row.components?.some((component) => component.customId === customId)));
    if (existing || messages.length < 100) break;
    const oldest = messages[messages.length - 1]!;
    if (oldest.createdTimestamp !== undefined && oldest.createdTimestamp < createdAfter) break;
    before = oldest.id;
    if (pageIndex === 9) throw new Error('依頼カードの重複を防ぐため、投票チャンネル履歴の確認が必要です。');
  }

  const message = existing ?? await channel.send({
    content: [
      '## 臨時国会を開きますか？',
      'あと1人のobserverの同意で開会します。',
      `期限: <t:${Math.floor(expiresAt / 1000)}:R>`,
    ].join('\n'),
    components: [approvalButton(request.id)],
    allowedMentions: { parse: [] },
    nonce: request.id.replaceAll('-', '').slice(0, 24),
    enforceNonce: true,
  });
  await interaction.editReply({
    content: `共有投票チャンネルに依頼を出しました。${message.url ? `\n${message.url}` : ''}\n期限は<t:${Math.floor(expiresAt / 1000)}:R>です。`,
  });
}

function disabledComponents(requestId: string): ActionRowBuilder<ButtonBuilder>[] {
  return [approvalButton(requestId, true)];
}

export async function handleCivicExtraApproval(
  interaction: ButtonInteraction,
  dependencies: CivicExtraDiscordDependencies = defaultDependencies,
): Promise<boolean> {
  const match = /^gov:civic-extra:approve:([A-Za-z0-9_-]{1,80})$/.exec(interaction.customId);
  if (!match || !interaction.inGuild() || !interaction.guild) throw new Error('臨時国会の依頼を確認できません。');
  const requestId = match[1]!;
  // Acknowledge before DB reads. A delayed Discord ACK must not lose a fresh
  // gateway event. Guild, card, current roles, expiry and uniqueness still apply.
  let acknowledged = true;
  try {
    await interaction.deferReply({ flags: EPHEMERAL });
  } catch (error) {
    if ((error as {code?:number})?.code !== 10062 ||
        !(Math.abs(Date.now() - interaction.createdTimestamp) < 30_000)) throw error;
    acknowledged = false;
  }
  const reply = async (content: string) => {
    if (acknowledged) await interaction.editReply({content}).catch(() =>
      console.warn('臨時国会の個別応答を更新できませんでした。'));
  };
  const governance = dependencies.getGovernance(interaction.guild.id);
  if (!governance?.procedure_channel_id || interaction.channelId !== governance.procedure_channel_id
      || interaction.message.author.id !== interaction.client.user?.id) {
    throw new Error('現在の投票チャンネルにある依頼カードから操作してください。');
  }
  const result = await dependencies.approve(
    interaction.guild,
    requestId,
    interaction.user.id,
    Date.now(),
    async () => {
      await Promise.all([
        reply('2人の同意がそろいました。議事録は審議後に公開します。'),
        interaction.message.edit({
          content: '## 臨時国会を審議中です\nObserver 2人が同意しました。再投票は不要です。',
          components: disabledComponents(requestId),
          allowedMentions: { parse: [] },
        }),
      ]);
    },
  );

  if (result.status === 'completed') {
    await reply('二人のobserverが同意し、臨時国会を開会しました。');
    await interaction.message.edit({
      content: `## 臨時国会を開会しました\n議事録は国会で確認できます。${result.sessionId ? `\n会期: ${result.sessionId}` : ''}`,
      components: disabledComponents(requestId),
      allowedMentions: { parse: [] },
    });
    return true;
  }

  const content = result.status === 'pending'
    ? result.claimed === false ? '開会できませんでした。時間をおいて再度同意してください。' : 'あと1人、別のobserverの同意が必要です。'
    : result.status === 'convened'
      ? '二人のobserverが同意しました。臨時国会を開会中です。'
    : result.status === 'expired'
      ? 'この依頼は失効しました。'
      : 'この依頼はすでに処理済みか、現在のobserver条件を満たしていません。';
  await reply(content);
  if (result.status === 'pending' && result.claimed === false) {
    await interaction.message.edit({
      content: '## 臨時国会を開けませんでした\n期限内にもう一度、別のObserverが同意してください。',
      components: [approvalButton(requestId, false)], allowedMentions: { parse: [] },
    });
  }
  if (result.status === 'expired') {
    await interaction.message.edit({
      content: '## 臨時国会の開催依頼は失効しました',
      components: disabledComponents(requestId),
      allowedMentions: { parse: [] },
    });
  }
  return true;
}

export function isCivicExtraApproval(customId: string): boolean {
  return customId.startsWith(APPROVE_PREFIX);
}

