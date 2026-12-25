import { randomUUID } from 'node:crypto';
import {
  Client,
  Events,
  GatewayIntentBits,
  MessageType,
  Partials,
  REST,
  Routes,
  type GuildMember,
  type Interaction,
  type Message,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js';
import type { WatchdogIpcTransport } from '../watchdog/ipc.js';
import type { PolityStorage } from './storage.js';
import type { HumanActionPayload, PhysicalEvent, PhysicalMessageSnapshot, SignedHumanAction } from './types.js';

const FORBIDDEN_DESTRUCTIVE_DISCORD_ROUTES: ReadonlyArray<{
  readonly method: string;
  readonly pattern: RegExp;
  readonly label: string;
}> = [
  { method: 'PUT', pattern: /^\/guilds\/[^/]+\/bans\/[^/]+$/, label: 'Guild member BAN' },
  { method: 'POST', pattern: /^\/guilds\/[^/]+\/bulk-ban$/, label: 'Guild member BULK BAN' },
  { method: 'DELETE', pattern: /^\/guilds\/[^/]+\/members\/[^/]+$/, label: 'Guild member KICK' },
  { method: 'POST', pattern: /^\/guilds\/[^/]+\/prune$/, label: 'Guild member PRUNE' },
  { method: 'DELETE', pattern: /^\/guilds\/[^/]+$/, label: 'Guild DELETE' },
];

const GUILD_MEMBER_PATCH_ROUTE_RE = /^\/guilds\/[^/]+\/members\/[^/]+$/;

/**
 * Physical Host Layer Guard (AIパッチによる改変永久禁止):
 * Blocks Discord-native member expulsion (BAN / BULK BAN / KICK / PRUNE),
 * guild deletion, AND Discord-native member timeout (`communication_disabled_until`)
 * directly at the REST transport boundary.
 * Only reversible role sanctions (`PUT|DELETE /guilds/:id/members/:user/roles/:role`),
 * message deletion, and VC disconnect are permitted.
 */
export function assertAllowedPhysicalDiscordRequest(method: string, fullRoute: string, body?: unknown): void {
  const normMethod = String(method ?? '').trim().toUpperCase();
  const cleanRoute = String(fullRoute ?? '').split('?')[0]!.replace(/\/+$/, '');
  for (const rule of FORBIDDEN_DESTRUCTIVE_DISCORD_ROUTES) {
    if (normMethod === rule.method && rule.pattern.test(cleanRoute)) {
      throw new Error(
        `Physical host guard blocked destructive Discord API call (${rule.label}: ${normMethod} ${cleanRoute}). Only reversible sanction roles are permitted.`,
      );
    }
  }
  if (normMethod === 'PATCH' && GUILD_MEMBER_PATCH_ROUTE_RE.test(cleanRoute) && body && typeof body === 'object') {
    const until = (body as Record<string, unknown>).communication_disabled_until;
    if (until !== undefined && until !== null && String(until).trim() !== '') {
      throw new Error(
        `Physical host guard blocked Discord native timeout (${normMethod} ${cleanRoute}). Use reversible sanction roles (刑務所/終身刑) instead.`,
      );
    }
  }
}

export type PhysicalEventListener = (event: PhysicalEvent) => Promise<void> | void;

export interface DiscordPhysicsOptions {
  readonly token: string;
  readonly clientId?: string;
  readonly allowedGuildIds: readonly string[];
  readonly ipcClient?: WatchdogIpcTransport | null;
  readonly storage: PolityStorage;
}

function toSnapshot(message: Message): PhysicalMessageSnapshot | null {
  if (!message.inGuild()) return null;
  return {
    id: message.id,
    guildId: message.guildId,
    channelId: message.channelId,
    authorId: message.author.id,
    authorUsername: message.author.username,
    authorIsBot: message.author.bot,
    content: message.content,
    createdAtMs: message.createdTimestamp,
    referenceMessageId: message.reference?.messageId ?? null,
    isThreadStarter: message.type === MessageType.ThreadStarterMessage,
    raw: message,
  };
}

function extractRoleIds(interaction: Interaction): string[] {
  const member = interaction.member;
  if (!member) return [];
  if ('roles' in member) {
    const roles = (member as GuildMember | { roles: readonly string[] }).roles;
    if (Array.isArray(roles)) return roles.map(String);
    if (roles && typeof roles === 'object' && 'cache' in roles) {
      return [...roles.cache.keys()];
    }
  }
  return [];
}

function extractActionPayload(
  interaction: Interaction,
  roleIds: readonly string[],
): HumanActionPayload | null {
  if (!interaction.isModalSubmit()) return null;
  const id = interaction.customId;
  const guildId = interaction.guildId;
  if (!guildId) return null;

  if (!id.startsWith('polity:context:modal:')) return null;
  const targetGuildFromId = id.slice('polity:context:modal:'.length);
  if (targetGuildFromId !== guildId) return null;

  let text = '';
  try {
    text = interaction.fields.getTextInputValue('context_text');
  } catch {
    return null;
  }
  const isDelete = text.trim().length === 0;
  return {
    actionId: `discord:${interaction.id}:${randomUUID().slice(0, 8)}`,
    kind: isDelete ? 'citizen_context_delete' : 'citizen_context_edit',
    guildId,
    actorUserId: interaction.user.id,
    actorRoleIds: roleIds,
    targetId: interaction.user.id,
    source: 'discord',
    timestampMs: Date.now(),
    data: isDelete ? {} : { text },
  };
}

export class DiscordPhysicsGateway {
  readonly client: Client;
  private readonly allowedGuilds: ReadonlySet<string>;
  private readonly ipcClient: WatchdogIpcTransport | null;
  private readonly storage: PolityStorage;
  private readonly token: string;
  private readonly clientId: string | undefined;
  private listener: PhysicalEventListener | null = null;

  constructor(options: DiscordPhysicsOptions) {
    this.token = options.token;
    this.clientId = options.clientId;
    this.storage = options.storage;
    this.allowedGuilds = new Set(options.allowedGuildIds.map((id) => id.trim()).filter(Boolean));
    this.ipcClient = options.ipcClient ?? null;

    this.client = new Client({
      intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.DirectMessages,
        GatewayIntentBits.MessageContent,
        GatewayIntentBits.GuildVoiceStates,
        GatewayIntentBits.GuildMembers,
        GatewayIntentBits.GuildMessageReactions,
      ],
      partials: [Partials.Message, Partials.Channel, Partials.Reaction],
      allowedMentions: { parse: [], repliedUser: false },
    });

    this.installPhysicalRestGuards();
    this.bindRawEvents();
  }

  private installPhysicalRestGuards(): void {
    const rest = this.client.rest as unknown as {
      queueRequest: (req: { method?: string; fullRoute?: string; body?: unknown }) => Promise<unknown>;
    };
    const originalQueueRequest = rest.queueRequest.bind(rest);
    Object.defineProperty(rest, 'queueRequest', {
      value: async (req: { method?: string; fullRoute?: string; body?: unknown }) => {
        assertAllowedPhysicalDiscordRequest(String(req?.method ?? ''), String(req?.fullRoute ?? ''), req?.body);
        return originalQueueRequest(req);
      },
      writable: false,
      configurable: false,
      enumerable: false,
    });
  }

  isAllowedGuild(guildId: string | null | undefined): boolean {
    if (!guildId) return false;
    if (this.allowedGuilds.size === 0) return true;
    return this.allowedGuilds.has(guildId);
  }

  onEvent(listener: PhysicalEventListener): void {
    this.listener = listener;
  }

  private emit(event: PhysicalEvent): void {
    if (!this.listener) return;
    Promise.resolve(this.listener(event)).catch((error) => {
      console.error(`[physics:discord] listener failed on ${event.type}:`, error);
    });
  }

  private async sealHumanInteraction(interaction: Interaction, roleIds: readonly string[]): Promise<SignedHumanAction | undefined> {
    const payload = extractActionPayload(interaction, roleIds);
    if (!payload || !this.ipcClient) return undefined;
    try {
      return await this.ipcClient.call<SignedHumanAction>('seal_discord_action', payload as unknown as Record<string, unknown>);
    } catch (error) {
      console.error('[physics:discord] Watchdog IPC seal_discord_action failed:', error);
      return undefined;
    }
  }

  private bindRawEvents(): void {
    this.client.on('error', (error) => console.error('[physics:discord] client error:', error));
    this.client.on('shardError', (error) => console.error('[physics:discord] shard error:', error));

    this.client.once(Events.ClientReady, (readyClient) => {
      const guildIds = [...readyClient.guilds.cache.keys()].filter((id) => this.isAllowedGuild(id));
      for (const guild of readyClient.guilds.cache.values()) {
        if (!this.isAllowedGuild(guild.id)) {
          void guild.leave().catch(() => {});
        }
      }
      this.emit({
        type: 'ready',
        botUserId: readyClient.user.id,
        botTag: readyClient.user.tag,
        guildIds,
        rawClient: readyClient,
      });
    });

    this.client.on(Events.GuildCreate, (guild) => {
      if (!this.isAllowedGuild(guild.id)) {
        void guild.leave().catch(() => {});
      }
    });

    this.client.on(Events.ShardDisconnect, (_event, shardId) => {
      const guildIds = [...this.client.guilds.cache.values()]
        .filter((g) => g.shardId === shardId && this.isAllowedGuild(g.id))
        .map((g) => g.id);
      this.emit({ type: 'disconnect', guildIds });
    });

    this.client.on(Events.MessageCreate, (message) => {
      if (!message.inGuild()) {
        if (message.author.bot) return;
        this.emit({
          type: 'directMessage',
          messageId: message.id,
          userId: message.author.id,
          username: message.author.username,
          content: message.content,
          createdAtMs: message.createdTimestamp,
          raw: message,
        });
        return;
      }
      if (!this.isAllowedGuild(message.guildId)) return;
      const snap = toSnapshot(message);
      if (snap) this.emit({ type: 'messageCreate', message: snap });
    });

    this.client.on(Events.MessageUpdate, async (_oldMsg, newMsg) => {
      if (!this.isAllowedGuild(newMsg.guildId)) return;
      try {
        const fetched = newMsg.partial ? await newMsg.fetch() : newMsg;
        const snap = toSnapshot(fetched);
        if (snap) this.emit({ type: 'messageUpdate', message: snap });
      } catch (error) {
        console.error('[physics:discord] messageUpdate fetch failed:', error);
      }
    });

    this.client.on(Events.MessageDelete, (message) => {
      if (!message.guildId || !this.isAllowedGuild(message.guildId)) return;
      this.emit({
        type: 'messageDelete',
        guildId: message.guildId,
        channelId: message.channelId,
        messageId: message.id,
        raw: message,
      });
    });

    this.client.on(Events.MessageBulkDelete, (messages, channel) => {
      if (!('guildId' in channel) || !this.isAllowedGuild(channel.guildId)) return;
      this.emit({
        type: 'messageBulkDelete',
        guildId: channel.guildId,
        channelId: channel.id,
        messageIds: [...messages.keys()],
        raw: messages,
      });
    });

    const emitReaction = (guildId: string | null | undefined, channelId: string, messageId: string, raw: unknown) => {
      if (!guildId || !this.isAllowedGuild(guildId)) return;
      this.emit({ type: 'reactionChange', guildId, channelId, messageId, raw });
    };
    this.client.on(Events.MessageReactionAdd, (r) => emitReaction(r.message.guildId, r.message.channelId, r.message.id, r));
    this.client.on(Events.MessageReactionRemove, (r) => emitReaction(r.message.guildId, r.message.channelId, r.message.id, r));
    this.client.on(Events.MessageReactionRemoveEmoji, (r) => emitReaction(r.message.guildId, r.message.channelId, r.message.id, r));
    this.client.on(Events.MessageReactionRemoveAll, (m) => emitReaction(m.guildId, m.channelId, m.id, m));

    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      const guildId = newState.guild?.id ?? oldState.guild?.id;
      const userId = newState.member?.id ?? oldState.member?.id;
      if (!guildId || !userId || !this.isAllowedGuild(guildId)) return;
      this.emit({
        type: 'voiceStateUpdate',
        guildId,
        userId,
        isBot: Boolean(newState.member?.user.bot ?? oldState.member?.user.bot),
        oldChannelId: oldState.channelId ?? null,
        newChannelId: newState.channelId ?? null,
        raw: { oldState, newState },
      });
    });

    this.client.on(Events.GuildMemberAdd, (member) => {
      if (!this.isAllowedGuild(member.guild.id)) return;
      this.emit({
        type: 'guildMemberAdd',
        guildId: member.guild.id,
        userId: member.id,
        isBot: member.user.bot,
        raw: member,
      });
    });

    this.client.on(Events.GuildMemberRemove, (member) => {
      if (!this.isAllowedGuild(member.guild.id)) return;
      this.emit({
        type: 'guildMemberRemove',
        guildId: member.guild.id,
        userId: member.id,
        isBot: Boolean(member.user?.bot),
        raw: member,
      });
    });

    this.client.on(Events.ChannelCreate, (ch) => {
      if (!('guildId' in ch) || !ch.guildId || !this.isAllowedGuild(ch.guildId)) return;
      this.emit({
        type: 'channelCreate',
        guildId: ch.guildId,
        channelId: ch.id,
        raw: ch,
      });
    });

    this.client.on(Events.ChannelUpdate, (_oldCh, newCh) => {
      if (!('guildId' in newCh) || !newCh.guildId || !this.isAllowedGuild(newCh.guildId)) return;
      this.emit({
        type: 'channelUpdate',
        guildId: newCh.guildId,
        channelId: newCh.id,
        raw: newCh,
      });
    });

    this.client.on(Events.ChannelDelete, (ch) => {
      if (!('guildId' in ch) || !ch.guildId || !this.isAllowedGuild(ch.guildId)) return;
      this.emit({
        type: 'channelDelete',
        guildId: ch.guildId,
        channelId: ch.id,
        raw: ch,
      });
    });

    this.client.on(Events.InteractionCreate, async (interaction) => {
      if (interaction.guildId && !this.isAllowedGuild(interaction.guildId)) return;
      const roleIds = extractRoleIds(interaction);
      const kind = interaction.isChatInputCommand()
        ? 'command'
        : interaction.isAutocomplete()
          ? 'autocomplete'
          : interaction.isButton()
            ? 'button'
            : interaction.isAnySelectMenu()
              ? 'select'
              : interaction.isModalSubmit()
                ? 'modal'
                : 'command';
      const nameOrId = interaction.isChatInputCommand() || interaction.isAutocomplete()
        ? interaction.commandName
        : 'customId' in interaction
          ? interaction.customId
          : '';

      // Direct Discord Observer `/ban` command & `#internal` approve/reject buttons are
      // cryptographically verified & executed strictly by the privileged Watchdog parent!
      if (interaction.isChatInputCommand() && interaction.commandName === 'ban' && interaction.guildId) {
        if (!this.ipcClient) {
          await interaction
            .reply({ content: '現在 `/ban` は利用できません。少し時間を置いてお試しください。', flags: 64 })
            .catch(() => {});
          return;
        }
        const targetUser = interaction.options.getUser('user');
        const reason = interaction.options.getString('reason')?.trim() ?? '';
        const deleteHours = interaction.options.getInteger('delete_hours') ?? 24;
        if (!targetUser || !reason) {
          await interaction.reply({ content: '対象ユーザーと理由を指定してください。', flags: 64 }).catch(() => {});
          return;
        }
        if (targetUser.bot) {
          await interaction.reply({ content: 'Bot アカウントは `/ban` の対象にできません。', flags: 64 }).catch(() => {});
          return;
        }
        try {
          const registered = await this.ipcClient.call<{
            requestId: string;
            guildId: string;
            targetUserId: string;
            targetTag: string;
            requesterUserId: string;
            reason: string;
            deleteHours: number;
            expiresAtMs: number;
          }>('register_dual_observer_ban', {
            interactionId: interaction.id,
            interactionToken: interaction.token,
            guildId: interaction.guildId,
            targetUserId: targetUser.id,
            targetTag: targetUser.username || targetUser.id,
            reason,
            deleteHours,
          });
          this.emit({
            type: 'dualObserverBanRegistered',
            requestId: registered.requestId,
            guildId: registered.guildId,
            originChannelId: interaction.channelId ?? null,
            requesterUserId: registered.requesterUserId,
            targetUserId: registered.targetUserId,
            targetTag: registered.targetTag,
            reason: registered.reason,
            deleteHours: registered.deleteHours,
            expiresAtMs: registered.expiresAtMs,
            replyEdit: async (content: string, components?: unknown[]) => {
              await interaction.webhook
                .editMessage('@original', {
                  content: content.slice(0, 1950),
                  ...(components && components.length > 0 ? { components: components as never } : {}),
                  allowedMentions: { parse: [] },
                })
                .catch(() => {});
            },
          });
        } catch (err) {
          console.warn('[physics:discord] Dual-Observer /ban registration rejected or failed:', String(err));
          if (!interaction.replied && !interaction.deferred) {
            await interaction
              .reply({ content: '`/ban` 申請の処理に失敗しました。権限または重複申請を確認してください。', flags: 64 })
              .catch(() => {});
          }
        }
        return;
      }

      if (interaction.isButton() && interaction.customId.startsWith('polity:obsban:') && interaction.guildId) {
        const parts = interaction.customId.slice('polity:obsban:'.length).split(':');
        const action = parts[0] ?? '';
        const targetGuild = parts[1] ?? '';
        const requestId = parts.slice(2).join(':').trim();
        if ((action === 'approve' || action === 'reject') && targetGuild === interaction.guildId && requestId) {
          if (!this.ipcClient) {
            await interaction
              .reply({ content: '現在この操作は利用できません。少し時間を置いてお試しください。', flags: 64 })
              .catch(() => {});
            return;
          }
          try {
            if (action === 'approve') {
              const res = await this.ipcClient.call<{
                requestId: string;
                guildId: string;
                targetUserId: string;
                requesterUserId: string;
                decidedByUserId?: string;
                reason: string;
                deleteHours: number;
                expiredNow?: boolean;
                sealedAction?: SignedHumanAction;
              }>('execute_dual_observer_ban', {
                interactionId: interaction.id,
                interactionToken: interaction.token,
                guildId: interaction.guildId,
                channelId: interaction.channelId,
                requestId,
              });
              if (res.expiredNow) {
                this.emit({
                  type: 'dualObserverBanRejected',
                  requestId: res.requestId,
                  guildId: res.guildId,
                  targetUserId: res.targetUserId,
                  requesterUserId: res.requesterUserId,
                  decidedByUserId: interaction.user.id,
                  expired: true,
                  message: interaction.message,
                });
              } else {
                if (res.sealedAction) {
                  try {
                    this.storage.appendSignedHumanAction(res.sealedAction);
                  } catch {
                    // Best-effort child DB mirror.
                  }
                }
                this.emit({
                  type: 'dualObserverBanExecuted',
                  requestId: res.requestId,
                  guildId: res.guildId,
                  targetUserId: res.targetUserId,
                  requesterUserId: res.requesterUserId,
                  approverUserId: res.decidedByUserId ?? interaction.user.id,
                  reason: res.reason,
                  deleteHours: res.deleteHours,
                  message: interaction.message,
                });
              }
            } else {
              const res = await this.ipcClient.call<{
                requestId: string;
                guildId: string;
                targetUserId: string;
                requesterUserId: string;
                decidedByUserId?: string;
              }>('cancel_dual_observer_ban', {
                interactionId: interaction.id,
                interactionToken: interaction.token,
                guildId: interaction.guildId,
                channelId: interaction.channelId,
                requestId,
              });
              this.emit({
                type: 'dualObserverBanRejected',
                requestId: res.requestId,
                guildId: res.guildId,
                targetUserId: res.targetUserId,
                requesterUserId: res.requesterUserId,
                decidedByUserId: res.decidedByUserId ?? interaction.user.id,
                expired: false,
                message: interaction.message,
              });
            }
          } catch (err) {
            console.warn('[physics:discord] Dual-Observer ban button rejected or failed:', String(err));
            if (!interaction.replied && !interaction.deferred) {
              await interaction
                .reply({ content: '承認操作の処理に失敗しました。権限・チャンネル・申請状態を確認してください。', flags: 64 })
                .catch(() => {});
            }
          }
          return;
        }
      }

      // Direct Discord Observer voting buttons (`polity:vote:<approve|reject|rollback>:<proposalId>`)
      // are cryptographically verified & acknowledged directly by the privileged Watchdog parent!
      if (interaction.isButton() && interaction.customId.startsWith('polity:vote:') && interaction.guildId) {
        const parts = interaction.customId.split(':');
        const choice = parts[2] ?? '';
        const proposalId = parts.slice(3).join(':').trim();
        const voteKind =
          choice === 'approve'
            ? 'observer_vote_approve'
            : choice === 'reject'
              ? 'observer_vote_reject'
              : choice === 'rollback'
                ? 'observer_rollback'
                : null;
        if (voteKind && proposalId) {
          if (!this.ipcClient) {
            await interaction.reply({ content: '現在ボタン投票は利用できません。Web 画面から投票してください。', flags: 64 }).catch(() => {});
            return;
          }
          try {
            const rawBtnLabel =
              'component' in interaction && interaction.component && 'label' in interaction.component && typeof interaction.component.label === 'string'
                ? interaction.component.label.replace(/\s*\(\d+\)\s*$/, '').trim()
                : '';
            const sealed = await this.ipcClient.call<SignedHumanAction>('verify_discord_observer_vote', {
              interactionId: interaction.id,
              interactionToken: interaction.token,
              guildId: interaction.guildId,
              proposalId,
              kind: voteKind,
              ...(rawBtnLabel ? { buttonLabel: rawBtnLabel } : {}),
            });
            try {
              this.storage.appendSignedHumanAction(sealed);
            } catch {
              // Best-effort child DB mirror; Watchdog's 0600 verified-actions.jsonl is authoritative.
            }
            this.emit({ type: 'webAction', action: sealed });
          } catch (err) {
            console.warn('[physics:discord] Observer button vote rejected or failed:', String(err));
            if (!interaction.replied && !interaction.deferred) {
              await interaction.reply({ content: 'Observer 投票の処理に失敗しました。権限を確認するか Web 画面から投票してください。', flags: 64 }).catch(() => {});
            }
          }
          return;
        }
      }

      // Seal citizen context modal asynchronously so Discord's 3-second ack deadline is never blocked on IPC.
      if (kind === 'modal') {
        void this.sealHumanInteraction(interaction, roleIds).catch(() => {});
      }

      this.emit({
        type: 'interaction',
        guildId: interaction.guildId,
        userId: interaction.user.id,
        roleIds,
        kind,
        nameOrId,
        raw: interaction,
      });
    });
  }

  async syncSlashCommands(commands: readonly RESTPostAPIChatInputApplicationCommandsJSONBody[], guildId?: string): Promise<void> {
    const appId = this.clientId ?? this.client.user?.id;
    if (!appId) throw new Error('Discord clientId is not available for slash command sync');
    const rest = new REST({ version: '10' }).setToken(this.token);
    if (guildId) {
      await rest.put(Routes.applicationGuildCommands(appId, guildId), { body: commands });
    } else {
      await rest.put(Routes.applicationCommands(appId), { body: commands });
    }
  }

  async connect(): Promise<void> {
    await this.client.login(this.token);
  }

  async disconnect(): Promise<void> {
    await this.client.destroy();
  }
}
