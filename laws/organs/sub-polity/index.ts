import { MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { MountedSubPolity } from '../../../constitution/runtime.js';
import { createRecursiveSubPolity } from '../../../constitution/subpolity.js';
import type { CapabilityPermission, LawExecutionContext, LawModule } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { PersistedSubPolity, SubPolityOrganApi } from './api.js';

const DEFAULT_SUB_POLITY_CAPS: readonly CapabilityPermission[] = ['discord.read', 'discord.send', 'db.polity.read'];
const PARENT_DELEGABLE_CAPS = new Set<CapabilityPermission>([
  'discord.read',
  'discord.send',
  'db.polity.read',
  'db.polity.write',
  'ai.society',
]);

function rowToSubPolity(row: Record<string, unknown>): PersistedSubPolity {
  return {
    subPolityId: String(row.sub_polity_id),
    guildId: String(row.guild_id),
    title: String(row.title),
    scopeChannelIds: JSON.parse(String(row.scope_channel_ids_json || '[]')) as string[],
    grantedCapabilities: JSON.parse(String(row.granted_capabilities_json || '[]')) as CapabilityPermission[],
    charterNotes: String(row.charter_notes ?? ''),
    status: row.status === 'revoked' ? 'revoked' : 'active',
    createdAtMs: Number(row.created_at_ms ?? 0),
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

const subPolityCommandBuilder = new SlashCommandBuilder()
  .setName('subpolity')
  .setDescription('地方分権：特定チャンネル群を自治するサブ政府を管理します（Observer向け）。')
  .addSubcommand((sc) =>
    sc
      .setName('create')
      .setDescription('新しいサブ政府を設立します')
      .addStringOption((o) => o.setName('id').setDescription('サブ政府ID (英小文字・数字・ハイフン)').setRequired(true))
      .addStringOption((o) => o.setName('title').setDescription('サブ政府名').setRequired(true))
      .addChannelOption((o) => o.setName('channel').setDescription('委譲対象チャンネル').setRequired(true))
      .addStringOption((o) => o.setName('notes').setDescription('自治方針メモ').setRequired(false)),
  )
  .addSubcommand((sc) => sc.setName('list').setDescription('設立済みサブ政府の一覧を表示します'))
  .addSubcommand((sc) =>
    sc
      .setName('revoke')
      .setDescription('サブ政府の権限委譲を解除します')
      .addStringOption((o) => o.setName('id').setDescription('廃止するサブ政府ID').setRequired(true)),
  );

export interface SubPolityMountBridge {
  mount(sub: MountedSubPolity): void;
  hasMounted(subPolityId: string): boolean;
}

export function createSubPolityOrgan(mountBridge?: SubPolityMountBridge): LawModule<SubPolityOrganApi> {
  let ctxRef: LawExecutionContext | null = null;
  let bridgeRef: SubPolityMountBridge | null = mountBridge ?? null;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to organs/sub-polity');
    return s;
  };

  const buildAndMount = async (rec: PersistedSubPolity): Promise<boolean> => {
    if (!ctxRef || !bridgeRef || rec.status !== 'active') return false;
    if (bridgeRef.hasMounted(rec.subPolityId)) return false;

    const childMod: LawModule = {
      manifest: {
        domain: 'society/archive',
        category: 'society',
        title: `${rec.title} ローカル観測法`,
        version: '1.0.0',
        statuteSummary: rec.charterNotes || `${rec.title} の委譲チャンネル内ローカル観測・自治法`,
        capabilities: rec.grantedCapabilities.includes('discord.read') ? ['discord.read'] : [],
      },
      onEvent(ev, childCtx) {
        if (ev.type === 'messageCreate') {
          const storage = childCtx.host.storage as PolityStorage | null;
          if (!storage) return;
          const key = `activity_count:${rec.subPolityId}`;
          const prev = storage.polityDb
            .prepare(`SELECT value_json FROM law_kv WHERE domain = 'organs/sub-polity' AND key = ?`)
            .get(key) as { value_json?: string } | undefined;
          const nextCount = (prev ? Number(JSON.parse(prev.value_json ?? '0')) : 0) + 1;
          storage.polityDb
            .prepare(
              `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES ('organs/sub-polity', ?, ?, ?)
               ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
            )
            .run(key, JSON.stringify(nextCount), childCtx.now());
        }
      },
    };

    const instance = createRecursiveSubPolity({
      grant: {
        subPolityId: rec.subPolityId,
        title: rec.title,
        scopeGuildId: rec.guildId,
        scopeChannelIds: rec.scopeChannelIds,
        grantedCapabilities: rec.grantedCapabilities,
        parentCharterVersion: INITIAL_CONSTITUTION.version,
      },
      parentCapabilities: PARENT_DELEGABLE_CAPS,
      childModules: [childMod],
      host: ctxRef.host,
      now: ctxRef.now,
    });
    bridgeRef.mount(instance);
    await instance.runtime.reconcileAll();
    return true;
  };

  const api: SubPolityOrganApi = {
    createSubPolity(input) {
      if (!ctxRef) throw new Error('Sub-polity organ not initialized');
      const now = ctxRef.now();
      const caps = input.grantedCapabilities?.length ? input.grantedCapabilities : DEFAULT_SUB_POLITY_CAPS;
      // Validate strictly against parent delegable ceiling before persisting!
      createRecursiveSubPolity({
        grant: {
          subPolityId: input.subPolityId,
          title: input.title,
          scopeGuildId: input.guildId,
          scopeChannelIds: input.scopeChannelIds,
          grantedCapabilities: caps,
          parentCharterVersion: INITIAL_CONSTITUTION.version,
        },
        parentCapabilities: PARENT_DELEGABLE_CAPS,
        childModules: [],
        host: ctxRef.host,
      });

      const storage = getStorage();
      storage.polityDb
        .prepare(
          `INSERT INTO sub_polities (
            sub_polity_id, guild_id, title, scope_channel_ids_json, granted_capabilities_json, charter_notes, status, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)
          ON CONFLICT(sub_polity_id) DO UPDATE SET
            title = excluded.title,
            scope_channel_ids_json = excluded.scope_channel_ids_json,
            granted_capabilities_json = excluded.granted_capabilities_json,
            charter_notes = excluded.charter_notes,
            status = 'active',
            updated_at_ms = excluded.updated_at_ms`,
        )
        .run(
          input.subPolityId,
          input.guildId,
          input.title.slice(0, 80),
          JSON.stringify(input.scopeChannelIds),
          JSON.stringify(caps),
          (input.charterNotes ?? '').slice(0, 500),
          now,
          now,
        );

      const saved = rowToSubPolity(
        storage.polityDb.prepare(`SELECT * FROM sub_polities WHERE sub_polity_id = ?`).get(input.subPolityId) as Record<string, unknown>,
      );
      void buildAndMount(saved);
      ctxRef.host.auditAppend?.({
        eventType: 'sub_polity_created',
        guildId: saved.guildId,
        payload: { subPolityId: saved.subPolityId, scopeChannelIds: saved.scopeChannelIds, grantedCapabilities: saved.grantedCapabilities },
      });
      return saved;
    },

    revokeSubPolity(guildId, subPolityId) {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      const info = storage.polityDb
        .prepare(`UPDATE sub_polities SET status = 'revoked', updated_at_ms = ? WHERE guild_id = ? AND sub_polity_id = ? AND status = 'active'`)
        .run(now, guildId, subPolityId);
      if (info.changes > 0) {
        ctxRef?.host.auditAppend?.({
          eventType: 'sub_polity_revoked',
          guildId,
          payload: { subPolityId },
        });
        return true;
      }
      return false;
    },

    listSubPolities(guildId) {
      const rows = getStorage()
        .polityDb.prepare(`SELECT * FROM sub_polities WHERE guild_id = ? ORDER BY created_at_ms DESC`)
        .all(guildId) as Array<Record<string, unknown>>;
      return rows.map(rowToSubPolity);
    },

    async mountAllActive() {
      const rows = getStorage()
        .polityDb.prepare(`SELECT * FROM sub_polities WHERE status = 'active' ORDER BY created_at_ms ASC`)
        .all() as Array<Record<string, unknown>>;
      let count = 0;
      for (const row of rows) {
        if (await buildAndMount(rowToSubPolity(row))) count += 1;
      }
      return count;
    },
  };

  return {
    manifest: {
      domain: 'organs/sub-polity',
      category: 'organ',
      title: '地方分権・サブ政府管理機関',
      version: '1.0.0',
      statuteSummary: '特定チャンネル群に権限委譲された再帰的サブ政府の設立・永続化・起動時自動マウント・廃止を担う。',
      capabilities: ['db.polity.read', 'db.polity.write', 'discord.commands', 'discord.send', 'audit.append'],
      eventTimeoutMs: 10_000,
    },
    api,
    commands: [
      {
        name: 'subpolity',
        dataJson: subPolityCommandBuilder.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) {
            await interaction.reply({ content: 'サーバー内で実行してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const sub = interaction.options.getSubcommand();
          if (sub === 'list') {
            const list = api.listSubPolities(interaction.guildId);
            const txt = list.length
              ? list.map((s) => `- \`${s.subPolityId}\` [${s.status}] **${s.title}** (ch: ${s.scopeChannelIds.map((c) => `<#${c}>`).join(', ') || '全ch'})`).join('\n')
              : 'まだサブ政府は設立されていません。';
            await interaction.reply({ content: txt, flags: MessageFlags.Ephemeral });
            return;
          }

          const obsRole = (process.env.POLITY_OBSERVER_ROLE_ID ?? '').trim();
          const memberRoles =
            interaction.member && 'roles' in interaction.member
              ? Array.isArray(interaction.member.roles)
                ? interaction.member.roles
                : [...interaction.member.roles.cache.keys()]
              : [];
          if (obsRole && !memberRoles.includes(obsRole)) {
            await interaction.reply({ content: 'サブ政府の設立・廃止は Observer のみ実行できます。', flags: MessageFlags.Ephemeral });
            return;
          }

          if (sub === 'create') {
            const id = interaction.options.getString('id', true).trim();
            const title = interaction.options.getString('title', true).trim();
            const channel = interaction.options.getChannel('channel', true);
            const notes = interaction.options.getString('notes') ?? '';
            const created = api.createSubPolity({
              subPolityId: id,
              guildId: interaction.guildId,
              title,
              scopeChannelIds: [channel.id],
              charterNotes: notes,
            });
            await interaction.reply({
              content: `サブ政府 \`${created.subPolityId}\`（${created.title} / 対象 <#${channel.id}>）を設立・マウントしました。`,
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          if (sub === 'revoke') {
            const id = interaction.options.getString('id', true).trim();
            const ok = api.revokeSubPolity(interaction.guildId, id);
            await interaction.reply({
              content: ok ? `サブ政府 \`${id}\` の権限委譲を廃止しました。` : `有効なサブ政府 \`${id}\` が見つかりません。`,
              flags: MessageFlags.Ephemeral,
            });
          }
        },
      },
    ],
    async onReconcile(ctx) {
      ctxRef = ctx;
      if (!bridgeRef && ctx.host && typeof (ctx.host as unknown as { subPolityBridge?: SubPolityMountBridge }).subPolityBridge === 'object') {
        bridgeRef = (ctx.host as unknown as { subPolityBridge?: SubPolityMountBridge }).subPolityBridge ?? null;
      }
      await api.mountAllActive();
    },
  };
}
