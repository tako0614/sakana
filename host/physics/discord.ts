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
import { signHumanAction } from './signing.js';
import type { PolityStorage } from './storage.js';
import type { HumanActionKind, PhysicalEvent, PhysicalMessageSnapshot, SignedHumanAction } from './types.js';

export type PhysicalEventListener = (event: PhysicalEvent) => Promise<void> | void;

export interface DiscordPhysicsOptions {
  readonly token: string;
  readonly clientId?: string;
  readonly allowedGuildIds: readonly string[];
  readonly signingKey: string;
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

/**
 * Recognizes official Polity human-action Discord customIds and cryptographically
 * signs them at the physical gateway layer using the host-only key BEFORE any
 * law module can touch or forge them.
 *
 * Format:
 *   polity:vote:approve:<proposalId>
 *   polity:vote:reject:<proposalId>
 *   polity:vote:rollback:<proposalId>
 *   polity:context:modal:<guildId>
 */
function parseSignedInteraction(
  interaction: Interaction,
  roleIds: readonly string[],
  signingKey: string,
): SignedHumanAction | undefined {
  if (!interaction.isButton() && !interaction.isModalSubmit()) return undefined;
  const id = interaction.customId;
  const guildId = interaction.guildId;
  if (!guildId) return undefined;

  let kind: HumanActionKind | null = null;
  let targetId = '';
  const data: Record<string, unknown> = {};

  if (id.startsWith('polity:vote:approve:')) {
    kind = 'observer_vote_approve';
    targetId = id.slice('polity:vote:approve:'.length);
  } else if (id.startsWith('polity:vote:reject:')) {
    kind = 'observer_vote_reject';
    targetId = id.slice('polity:vote:reject:'.length);
  } else if (id.startsWith('polity:vote:rollback:')) {
    kind = 'observer_rollback';
    targetId = id.slice('polity:vote:rollback:'.length);
  } else if (id.startsWith('polity:context:modal:') && interaction.isModalSubmit()) {
    kind = 'citizen_context_edit';
    targetId = interaction.user.id;
    data.text = interaction.fields.getTextInputValue('context_text');
  }

  if (!kind || !targetId) return undefined;
  return signHumanAction(
    {
      actionId: `discord:${interaction.id}:${randomUUID().slice(0, 8)}`,
      kind,
      guildId,
      actorUserId: interaction.user.id,
      actorRoleIds: roleIds,
      targetId,
      source: 'discord',
      timestampMs: Date.now(),
      data,
    },
    signingKey,
  );
}

export class DiscordPhysicsGateway {
  readonly client: Client;
  private readonly allowedGuilds: ReadonlySet<string>;
  private readonly signingKey: string;
  private readonly storage: PolityStorage;
  private readonly token: string;
  private readonly clientId: string | undefined;
  private listener: PhysicalEventListener | null = null;

  constructor(options: DiscordPhysicsOptions) {
    this.token = options.token;
    this.clientId = options.clientId;
    this.allowedGuilds = new Set(options.allowedGuildIds.map((id) => id.trim()).filter(Boolean));
    this.signingKey = options.signingKey;
    this.storage = options.storage;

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

    this.bindRawEvents();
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

    this.client.on(Events.InteractionCreate, (interaction) => {
      if (interaction.guildId && !this.isAllowedGuild(interaction.guildId)) return;
      const roleIds = extractRoleIds(interaction);
      const signedAction = parseSignedInteraction(interaction, roleIds, this.signingKey);
      if (signedAction) {
        this.storage.appendSignedHumanAction(signedAction);
      }
      const kind = interaction.isChatInputCommand()
        ? 'command'
        : interaction.isAutocomplete()
          ? 'autocomplete'
          : interaction.isButton()
            ? 'button'
            : interaction.isStringSelectMenu()
              ? 'select'
              : 'modal';
      const nameOrId = interaction.isChatInputCommand() || interaction.isAutocomplete()
        ? interaction.commandName
        : 'customId' in interaction
          ? interaction.customId
          : '';

      this.emit({
        type: 'interaction',
        guildId: interaction.guildId,
        userId: interaction.user.id,
        roleIds,
        kind,
        nameOrId,
        signedAction,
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
