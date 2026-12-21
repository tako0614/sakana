import {
  ActionRowBuilder,
  MessageFlags,
  ModalBuilder,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ChatInputCommandInteraction,
  type ModalSubmitInteraction,
} from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { SignedHumanAction } from '../../../host/physics/types.js';
import type { ArchiveLawApi } from '../../society/archive/api.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type {
  CitizenContextSlot,
  CitizenEvaluationEntry,
  ContextDemocracyLawApi,
  DeterministicSocialScore,
} from './api.js';

function clampScore(value: number): -2 | -1 | 0 | 1 | 2 {
  const rounded = Math.round(value);
  if (rounded <= -2) return -2;
  if (rounded === -1) return -1;
  if (rounded === 0) return 0;
  if (rounded === 1) return 1;
  return 2;
}

/**
 * Pure deterministic social-choice aggregation over equal-bandwidth citizen scores.
 * - Every citizen has strictly equal weight (1 slot = 1 vote-vector).
 * - Unobserved / unknown citizens are NOT counted as silent consent.
 * - Any severe harm (-2 landmine) blocks automatic recommendation so Parliament must redesign.
 */
export function aggregateSocialScores(entries: readonly CitizenEvaluationEntry[]): DeterministicSocialScore {
  const totalActiveCitizens = entries.length;
  if (totalActiveCitizens === 0) {
    return {
      totalActiveCitizens: 0,
      meanScore: 0,
      supportCount: 0,
      opposeCount: 0,
      neutralCount: 0,
      severeHarmCount: 0,
      recommended: true,
      entries: [],
    };
  }
  let sum = 0;
  let supportCount = 0;
  let opposeCount = 0;
  let neutralCount = 0;
  let severeHarmCount = 0;
  for (const e of entries) {
    sum += e.score;
    if (e.score > 0) supportCount += 1;
    else if (e.score < 0) opposeCount += 1;
    else neutralCount += 1;
    if (e.score <= -2) severeHarmCount += 1;
  }
  const meanScore = Number((sum / totalActiveCitizens).toFixed(4));
  const recommended = severeHarmCount === 0 && meanScore >= 0;
  return {
    totalActiveCitizens,
    meanScore,
    supportCount,
    opposeCount,
    neutralCount,
    severeHarmCount,
    recommended,
    entries,
  };
}

function rowToSlot(guildId: string, userId: string, row: Record<string, unknown> | undefined): CitizenContextSlot {
  const maxChars = INITIAL_CONSTITUTION.maxCitizenContextChars;
  if (!row) {
    return { guildId, userId, humanText: '', autoDraft: '', effectiveText: '', source: 'unknown', maxChars, updatedAtMs: null };
  }
  const humanText = String(row.human_text ?? '').slice(0, maxChars);
  const autoDraft = String(row.auto_draft ?? '').slice(0, maxChars);
  const deletedAt = row.deleted_at_ms != null ? Number(row.deleted_at_ms) : null;
  const humanUpdated = row.human_updated_at_ms != null ? Number(row.human_updated_at_ms) : null;
  const autoUpdated = row.auto_updated_at_ms != null ? Number(row.auto_updated_at_ms) : null;

  if (humanText.trim().length > 0) {
    return { guildId, userId, humanText, autoDraft, effectiveText: humanText, source: 'human', maxChars, updatedAtMs: humanUpdated };
  }
  if (deletedAt !== null) {
    return { guildId, userId, humanText: '', autoDraft: '', effectiveText: '', source: 'unknown', maxChars, updatedAtMs: deletedAt };
  }
  if (autoDraft.trim().length > 0) {
    return { guildId, userId, humanText: '', autoDraft, effectiveText: autoDraft, source: 'auto_draft', maxChars, updatedAtMs: autoUpdated };
  }
  return { guildId, userId, humanText: '', autoDraft: '', effectiveText: '', source: 'unknown', maxChars, updatedAtMs: humanUpdated ?? autoUpdated };
}

const contextCommandBuilder = new SlashCommandBuilder()
  .setName('mycontext')
  .setDescription('コンテキスト民主主義：あなたの1人1枠コンテキスト C(u) を確認・編集・削除します。')
  .addSubcommand((sc) => sc.setName('view').setDescription('現在の自分のコンテキスト枠を確認します'))
  .addSubcommand((sc) => sc.setName('edit').setDescription('自分のコンテキスト枠を編集します'))
  .addSubcommand((sc) => sc.setName('delete').setDescription('自分のコンテキスト枠を空（削除）にします'));

export function createContextDemocracyLaw(): LawModule<ContextDemocracyLawApi> {
  let ctxRef: LawExecutionContext | null = null;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to context-democracy');
    return s;
  };

  const syncToWeb = (slot: CitizenContextSlot): void => {
    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    if (!portal?.isConfigured()) return;
    void portal
      .syncCitizenContext({
        guildId: slot.guildId,
        userId: slot.userId,
        humanText: slot.humanText,
        autoDraft: slot.autoDraft,
        maxChars: slot.maxChars,
        updatedAtMs: slot.updatedAtMs ?? Date.now(),
      })
      .catch(() => {});
  };

  const api: ContextDemocracyLawApi = {
    getCitizenContext(guildId, userId) {
      const storage = getStorage();
      const row = storage.polityDb
        .prepare(`SELECT * FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
        .get(guildId, userId) as Record<string, unknown> | undefined;
      return rowToSlot(guildId, userId, row);
    },

    setHumanContext(guildId, userId, text) {
      const storage = getStorage();
      const bounded = text.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `INSERT INTO citizen_contexts (guild_id, user_id, human_text, human_updated_at_ms, deleted_at_ms)
           VALUES (?, ?, ?, ?, NULL)
           ON CONFLICT(guild_id, user_id) DO UPDATE SET
             human_text = excluded.human_text,
             human_updated_at_ms = excluded.human_updated_at_ms,
             deleted_at_ms = NULL`,
        )
        .run(guildId, userId, bounded, now);
      const slot = api.getCitizenContext(guildId, userId);
      syncToWeb(slot);
      return slot;
    },

    deleteHumanContext(guildId, userId) {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `INSERT INTO citizen_contexts (guild_id, user_id, human_text, auto_draft, human_updated_at_ms, deleted_at_ms)
           VALUES (?, ?, '', '', ?, ?)
           ON CONFLICT(guild_id, user_id) DO UPDATE SET
             human_text = '',
             auto_draft = '',
             human_updated_at_ms = excluded.human_updated_at_ms,
             deleted_at_ms = excluded.deleted_at_ms`,
        )
        .run(guildId, userId, now, now);
      const slot = api.getCitizenContext(guildId, userId);
      syncToWeb(slot);
      return slot;
    },

    updateAutoDraftHelper(guildId, userId, draft) {
      const storage = getStorage();
      const existing = api.getCitizenContext(guildId, userId);
      // Human edit or explicit deletion ALWAYS takes absolute precedence over optional auto-extraction.
      if (existing.source === 'human') return;
      const row = storage.polityDb
        .prepare(`SELECT deleted_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
        .get(guildId, userId) as { deleted_at_ms?: number | null } | undefined;
      if (row?.deleted_at_ms != null) return;

      const bounded = draft.trim().slice(0, INITIAL_CONSTITUTION.maxCitizenContextChars);
      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `INSERT INTO citizen_contexts (guild_id, user_id, auto_draft, auto_updated_at_ms)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(guild_id, user_id) DO UPDATE SET
             auto_draft = excluded.auto_draft,
             auto_updated_at_ms = excluded.auto_updated_at_ms`,
        )
        .run(guildId, userId, bounded, now);
    },

    async runAutoDraftBatch(guildId, maxUsers = 10) {
      if (!ctxRef?.host.canonicalAi) return 0;
      const archive = ctxRef.services.get<ArchiveLawApi>('society/archive');
      if (!archive) return 0;
      const now = ctxRef.now();
      const recent = archive.getRecentPublicMessages(guildId, {
        sinceMs: Math.max(0, now - 7 * 24 * 60 * 60 * 1000),
        limit: 300,
        excludeBots: true,
      });
      const byAuthor = new Map<string, string[]>();
      for (const msg of recent) {
        if (!msg.content.trim()) continue;
        const list = byAuthor.get(msg.authorId) ?? [];
        list.push(msg.content.trim().slice(0, 180));
        byAuthor.set(msg.authorId, list);
      }

      const storage = getStorage();
      let updated = 0;
      for (const [userId, snippets] of byAuthor.entries()) {
        if (updated >= maxUsers) break;
        if (snippets.length < 3) continue;
        const row = storage.polityDb
          .prepare(`SELECT human_text, deleted_at_ms FROM citizen_contexts WHERE guild_id = ? AND user_id = ?`)
          .get(guildId, userId) as { human_text?: string; deleted_at_ms?: number | null } | undefined;
        // Never touch citizens who edited manually OR explicitly deleted their slot.
        if ((row?.human_text && row.human_text.trim().length > 0) || row?.deleted_at_ms != null) continue;

        try {
          const res = await ctxRef.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            strictCanonical: true,
            guildId,
            domain: 'organs/context-democracy',
            role: 'optional_auto_draft',
            maxOutputTokens: 250,
            messages: [
              {
                role: 'system',
                content:
                  'これは本人が未記入の市民に対する任意の下書き補助（おまけ機能）です。発言サンプルから「この市民がコミュニティに望みそうな価値観・好み」を中立かつ控えめに200文字以内で要約してください。推測できないことは書かないでください。',
              },
              {
                role: 'user',
                content: snippets.slice(-15).map((s, i) => `${i + 1}. ${s}`).join('\n'),
              },
            ],
          });
          const draft = String(res.text ?? '').trim();
          if (draft) {
            api.updateAutoDraftHelper(guildId, userId, draft);
            updated += 1;
          }
        } catch (error) {
          ctxRef.log('warn', 'Optional auto-draft helper skipped user', { userId, error: String(error) });
        }
      }
      return updated;
    },

    listActiveContexts(guildId, limit = 200) {
      const storage = getStorage();
      const rows = storage.polityDb
        .prepare(
          `SELECT * FROM citizen_contexts
           WHERE guild_id = ? AND (LENGTH(TRIM(human_text)) > 0 OR (deleted_at_ms IS NULL AND LENGTH(TRIM(auto_draft)) > 0))
           ORDER BY COALESCE(human_updated_at_ms, auto_updated_at_ms, 0) DESC
           LIMIT ?`,
        )
        .all(guildId, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => rowToSlot(guildId, String(r.user_id), r)).filter((s) => s.effectiveText.length > 0);
    },

    setHumanProposalOverride(guildId, proposalId, userId, score, reason = '') {
      const storage = getStorage();
      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(
          `INSERT INTO citizen_overrides (guild_id, proposal_id, user_id, score, reason, updated_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(guild_id, proposal_id, user_id) DO UPDATE SET
             score = excluded.score,
             reason = excluded.reason,
             updated_at_ms = excluded.updated_at_ms`,
        )
        .run(guildId, proposalId, userId, clampScore(score), reason.slice(0, 300), now);
    },

    async evaluateProposal(guildId, proposal) {
      const storage = getStorage();
      const active = api.listActiveContexts(guildId, 100);
      const overrideRows = storage.polityDb
        .prepare(`SELECT user_id, score, reason FROM citizen_overrides WHERE guild_id = ? AND proposal_id = ?`)
        .all(guildId, proposal.proposalId) as Array<{ user_id: string; score: number; reason: string }>;
      const overrides = new Map(overrideRows.map((r) => [r.user_id, r]));

      const allUserIds = new Set<string>([...active.map((c) => c.userId), ...overrides.keys()]);
      const contextByUser = new Map(active.map((c) => [c.userId, c]));
      const entries: CitizenEvaluationEntry[] = [];

      for (const userId of [...allUserIds].sort()) {
        const direct = overrides.get(userId);
        if (direct) {
          entries.push({
            userId,
            score: clampScore(direct.score),
            reason: direct.reason || '本人による直接評価上書き',
            overriddenByHuman: true,
          });
          continue;
        }
        const slot = contextByUser.get(userId);
        if (!slot || !slot.effectiveText) continue;

        let score: -2 | -1 | 0 | 1 | 2 = 0;
        let reason = '判定保留（中立）';
        if (ctxRef?.host.canonicalAi) {
          try {
            const res = await ctxRef.host.canonicalAi({
              spec: INITIAL_CONSTITUTION.canonicalLawModel,
              jsonOnly: true,
              strictCanonical: true,
              guildId,
              domain: 'organs/context-democracy',
              role: 'citizen_slot_eval',
              maxOutputTokens: 300,
              messages: [
                {
                  role: 'system',
                  content:
                    'あなたはコンテキスト民主主義の厳正な個別評価関数です。与えられた1人の市民のコンテキスト枠 C(u) の観点のみから、改正パッチ P を -2（深刻な不利益・地雷）〜 +2（望む方向性に強く合致）の整数で独立評価し、JSON {"score": int, "reason": string} のみを返してください。未記載の事項は勝手に賛成とみなさず 0 にしてください。',
                },
                {
                  role: 'user',
                  content: [
                    `【市民コンテキスト C(u)】\n${slot.effectiveText}`,
                    `【改正パッチ P】\nタイトル: ${proposal.title}\n要約: ${proposal.summary}\n差分抜粋:\n${proposal.diffText.slice(0, 2500)}`,
                  ].join('\n\n'),
                },
              ],
            });
            const parsed = JSON.parse(String(res.text ?? '{}')) as { score?: unknown; reason?: unknown };
            if (typeof parsed.score === 'number' && Number.isFinite(parsed.score)) {
              score = clampScore(parsed.score);
            }
            if (typeof parsed.reason === 'string' && parsed.reason.trim()) {
              reason = parsed.reason.trim().slice(0, 200);
            }
          } catch (error) {
            ctxRef.log('warn', 'Per-citizen AI eval fallback to neutral', { userId, error: String(error) });
          }
        }
        entries.push({ userId, score, reason, overriddenByHuman: false });
      }

      return aggregateSocialScores(entries);
    },
  };

  return {
    manifest: {
      domain: 'organs/context-democracy',
      category: 'organ',
      title: 'コンテキスト民主主義機関',
      version: '1.0.0',
      statuteSummary: '統一1人1枠コンテキスト C(u) の本人編集・削除および決定論的社会選択関数を提供。',
      capabilities: ['db.polity.read', 'db.polity.write', 'db.archive.read', 'discord.commands', 'discord.send', 'ai.canonical', 'web.sync'],
      dependsOn: ['society/archive'],
      schedules: [{ id: 'auto-draft-citizen-contexts', intervalMs: 6 * 60 * 60_000, timeoutMs: 120_000 }],
      eventTimeoutMs: 15_000,
    },
    api,
    commands: [
      {
        name: 'mycontext',
        dataJson: contextCommandBuilder.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          ctxRef = ctx;
          const interaction = rawInteraction as ChatInputCommandInteraction;
          if (!interaction.guildId) {
            await interaction.reply({ content: 'サーバー内で実行してください。', flags: MessageFlags.Ephemeral });
            return;
          }
          const sub = interaction.options.getSubcommand();
          const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
          const webUrl = portal?.contextUrl(interaction.guildId);

          if (sub === 'view') {
            const slot = api.getCitizenContext(interaction.guildId, interaction.user.id);
            const body = slot.effectiveText
              ? `あなたのコンテキスト枠（${slot.source === 'human' ? '本人編集' : '自動抽出おまけ'} / ${slot.effectiveText.length}/${slot.maxChars}文字）：\n\`\`\`\n${slot.effectiveText.slice(0, 1700)}\n\`\`\``
              : `あなたのコンテキスト枠は現在空（未知）です（上限 ${slot.maxChars} 文字）。\`/mycontext edit\` で登録できます。`;
            await interaction.reply({
              content: webUrl ? `${body}\nWeb編集: ${webUrl}` : body,
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          if (sub === 'delete') {
            api.deleteHumanContext(interaction.guildId, interaction.user.id);
            await interaction.reply({
              content: 'あなたのコンテキスト枠を削除（未知状態）にしました。自動抽出も無効化されます。',
              flags: MessageFlags.Ephemeral,
            });
            return;
          }

          if (sub === 'edit') {
            const current = api.getCitizenContext(interaction.guildId, interaction.user.id);
            const modal = new ModalBuilder()
              .setCustomId(`polity:context:modal:${interaction.guildId}`)
              .setTitle('自分のコンテキスト枠 C(u) を編集');
            const input = new TextInputBuilder()
              .setCustomId('context_text')
              .setLabel(`望む社会の方向性・価値観（上限 ${current.maxChars} 文字）`)
              .setStyle(TextInputStyle.Paragraph)
              .setMaxLength(Math.min(4000, current.maxChars))
              .setRequired(false)
              .setValue(current.humanText.slice(0, current.maxChars));
            modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
            await interaction.showModal(modal);
          }
        },
      },
    ],
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      if (event.type === 'interaction' && event.kind === 'modal') {
        const modal = event.raw as ModalSubmitInteraction | undefined;
        if (!modal || !modal.guildId || !modal.customId.startsWith('polity:context:modal:')) return;
        const text = modal.fields.getTextInputValue('context_text');
        const slot = text.trim()
          ? api.setHumanContext(modal.guildId, modal.user.id, text)
          : api.deleteHumanContext(modal.guildId, modal.user.id);
        await modal.reply({
          content: slot.effectiveText
            ? `コンテキスト枠を更新しました（${slot.effectiveText.length}/${slot.maxChars}文字）。`
            : 'コンテキスト枠を空（未知）にしました。',
          flags: MessageFlags.Ephemeral,
        });
        return;
      }

      if (event.type === 'webAction') {
        const action = event.action as SignedHumanAction | undefined;
        if (!action) return;
        if (action.kind === 'citizen_context_edit') {
          api.setHumanContext(action.guildId, action.actorUserId, String(action.data.text ?? ''));
        } else if (action.kind === 'citizen_context_delete') {
          api.deleteHumanContext(action.guildId, action.actorUserId);
        } else if (action.kind === 'citizen_proposal_override') {
          const score = clampScore(Number(action.data.score ?? 0));
          api.setHumanProposalOverride(
            action.guildId,
            action.targetId,
            action.actorUserId,
            score,
            String(action.data.reason ?? ''),
          );
        }
      }
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'auto-draft-citizen-contexts') return;
      const guildId = process.env.POLITY_PRIMARY_GUILD_ID ?? process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim();
      if (!guildId) return;
      await api.runAutoDraftBatch(guildId, 10);
    },
  };
}
