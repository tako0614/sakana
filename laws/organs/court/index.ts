import { randomUUID } from 'node:crypto';
import type { Client, Message } from 'discord.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { ContextDemocracyLawApi, DeterministicSocialScore } from '../context-democracy/api.js';
import type { CourtLawApi, ProposalReviewVerdict, RuleViolationCase } from './api.js';

const NEUTRAL_SOCIAL_SCORE: DeterministicSocialScore = {
  totalActiveCitizens: 0,
  meanScore: 0,
  supportCount: 0,
  opposeCount: 0,
  neutralCount: 0,
  severeHarmCount: 0,
  recommended: true,
  entries: [],
};

export function createCourtLaw(): LawModule<CourtLawApi> {
  let ctxRef: LawExecutionContext | null = null;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to court');
    return s;
  };

  const api: CourtLawApi = {
    async reviewProposal(input): Promise<ProposalReviewVerdict> {
      if (!ctxRef) throw new Error('Court not initialized');
      if (!input.testPassed) {
        return { approved: false, notes: '自動テスト未通過のため却下。', socialScore: NEUTRAL_SOCIAL_SCORE };
      }

      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');
      const socialScore = contextDem
        ? await contextDem.evaluateProposal(input.guildId, {
            proposalId: input.proposalId,
            title: input.title,
            summary: input.summary,
            diffText: input.diffText,
          })
        : NEUTRAL_SOCIAL_SCORE;

      // Hard deterministic Context Democracy safety rule: severe landmine (-2) blocks enactment!
      if (!socialScore.recommended) {
        return {
          approved: false,
          notes: `コンテキスト民主主義評価により差戻し（平均=${socialScore.meanScore}, 深刻不利益=${socialScore.severeHarmCount}件）。`,
          socialScore,
        };
      }

      let approved = true;
      let notes = `憲法整合・最小制約審査を通過（市民評価平均=${socialScore.meanScore}, 深刻不利益=0）。`;

      if (ctxRef.host.canonicalAi) {
        try {
          const res = await ctxRef.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId: input.guildId,
            domain: 'organs/court',
            role: 'constitutional_patch_review',
            maxOutputTokens: 600,
            messages: [
              {
                role: 'system',
                content:
                  'あなたは独立司法審査機関です。改正パッチの実際のGit diffが憲法（人類の意思・最小制約・権限分離・プライバシー保護）に適合するかを審査し、JSON {"approved": boolean, "notes": string} のみを返してください。',
              },
              {
                role: 'user',
                content: [
                  `区分: ${input.tier}`,
                  `題名: ${input.title}`,
                  `要約: ${input.summary}`,
                  `変更ファイル: ${input.changedFiles.join(', ')}`,
                  `市民コンテキスト評価: ${JSON.stringify({ mean: socialScore.meanScore, support: socialScore.supportCount, oppose: socialScore.opposeCount, severeHarm: socialScore.severeHarmCount })}`,
                  `Git diff:\n${input.diffText.slice(0, 4000)}`,
                ].join('\n'),
              },
            ],
          });
          const parsed = JSON.parse(String(res.text ?? '{}')) as { approved?: unknown; notes?: unknown };
          if (typeof parsed.approved === 'boolean') approved = parsed.approved;
          if (typeof parsed.notes === 'string' && parsed.notes.trim()) notes = parsed.notes.trim().slice(0, 500);
        } catch (error) {
          ctxRef.log('warn', 'Court AI review error; rejecting fail-closed', { error: String(error) });
          approved = false;
          notes = `独立審査AIエラー（安全側で却下）: ${error instanceof Error ? error.message : String(error)}`;
        }
      }

      ctxRef.host.auditAppend?.({
        eventType: 'court_patch_review',
        guildId: input.guildId,
        payload: { proposalId: input.proposalId, approved, notes, socialMean: socialScore.meanScore, severeHarm: socialScore.severeHarmCount },
      });

      return { approved, notes, socialScore };
    },

    async fileViolationCase(input): Promise<RuleViolationCase> {
      if (!ctxRef) throw new Error('Court not initialized');
      const storage = getStorage();
      const now = ctxRef.now();
      const caseId = `case-${now}-${randomUUID().slice(0, 6)}`;
      const record: RuleViolationCase = {
        caseId,
        guildId: input.guildId,
        ruleId: input.ruleId,
        targetUserId: input.targetUserId,
        channelId: input.channelId ?? null,
        messageId: input.messageId ?? null,
        status: 'awaiting_defense',
        severity: input.severity,
        evidenceSummary: input.evidenceSummary.slice(0, 1000),
        defenseText: null,
      };
      storage.polityDb
        .prepare(
          `INSERT INTO law_cases (
            case_id, guild_id, rule_id, target_user_id, channel_id, message_id,
            status, severity, evidence_summary, defense_text, created_at_ms, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
        )
        .run(
          record.caseId,
          record.guildId,
          record.ruleId,
          record.targetUserId,
          record.channelId,
          record.messageId,
          record.status,
          record.severity,
          record.evidenceSummary,
          now,
          now,
        );

      // Private DM notice only — NEVER publicly shame a user for a pending rule case.
      const client = (ctxRef.host.discord as { client?: Client } | null)?.client;
      if (client?.isReady()) {
        const user = await client.users.fetch(record.targetUserId).catch(() => null);
        if (user) {
          await user
            .send(
              `【非公開通知】ルール法 \`${record.ruleId}\` に関する確認案件（ID: \`${record.caseId}\`）が受理されました。\n理由概要: ${record.evidenceSummary}\n誤検知や事情がある場合はこのDMへそのまま弁明を返信してください（非公開で審査されます）。`,
            )
            .catch(() => {});
        }
      }

      ctxRef.host.auditAppend?.({
        eventType: 'rule_case_filed',
        guildId: record.guildId,
        payload: { caseId: record.caseId, ruleId: record.ruleId, severity: record.severity },
      });
      return record;
    },

    async submitPrivateDefense(caseId, userId, defenseText): Promise<RuleViolationCase | null> {
      const storage = getStorage();
      const row = storage.polityDb
        .prepare(`SELECT * FROM law_cases WHERE case_id = ? AND target_user_id = ?`)
        .get(caseId, userId) as Record<string, unknown> | undefined;
      if (!row) return null;

      let status: RuleViolationCase['status'] = 'acquitted';
      let reason = '弁明を受理し最小制約原則により再審査完了。';
      if (ctxRef?.host.canonicalAi) {
        try {
          const res = await ctxRef.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId: String(row.guild_id),
            domain: 'organs/court',
            role: 'case_adjudication',
            maxOutputTokens: 400,
            messages: [
              {
                role: 'system',
                content:
                  'あなたは独立司法審査機関です。ルール違反容疑と対象者の非公開弁明を公平に審査し、疑わしきは罰せずの原則で JSON {"guilty": boolean, "reason": string} を返してください。',
              },
              {
                role: 'user',
                content: `ルール: ${String(row.rule_id)}\n容疑概要: ${String(row.evidence_summary)}\n対象者弁明: ${defenseText.slice(0, 1500)}`,
              },
            ],
          });
          const parsed = JSON.parse(String(res.text ?? '{}')) as { guilty?: boolean; reason?: string };
          status = parsed.guilty === true ? 'sanctioned' : 'acquitted';
          if (parsed.reason) reason = parsed.reason.slice(0, 400);
        } catch {
          status = 'acquitted';
        }
      }

      const now = ctxRef?.now() ?? Date.now();
      storage.polityDb
        .prepare(`UPDATE law_cases SET status = ?, defense_text = ?, verdict_json = ?, updated_at_ms = ? WHERE case_id = ?`)
        .run(status, defenseText.slice(0, 2000), JSON.stringify({ status, reason }), now, caseId);

      return {
        caseId,
        guildId: String(row.guild_id),
        ruleId: String(row.rule_id),
        targetUserId: userId,
        channelId: row.channel_id ? String(row.channel_id) : null,
        messageId: row.message_id ? String(row.message_id) : null,
        status,
        severity: String(row.severity) as RuleViolationCase['severity'],
        evidenceSummary: String(row.evidence_summary),
        defenseText: defenseText.slice(0, 2000),
      };
    },
  };

  return {
    manifest: {
      domain: 'organs/court',
      category: 'organ',
      title: '独立司法・審査機関',
      version: '1.0.0',
      statuteSummary: '改正パッチの憲法・C(u)独立審査、およびルール違反の非公開DM通知・弁明審理を担う。',
      capabilities: ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'discord.send', 'discord.moderate', 'discord.roles', 'audit.append'],
      dependsOn: ['organs/context-democracy'],
      eventTimeoutMs: 15_000,
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      ctxRef = ctx;
      if (event.type === 'messageCreate') {
        const snap = event.message as {
          guildId: string;
          channelId: string;
          id: string;
          authorId: string;
          authorIsBot: boolean;
          content: string;
          referenceMessageId: string | null;
          raw: unknown;
        };
        if (!snap || snap.authorIsBot) return;
        const trimmed = snap.content.trim();
        if (!trimmed.startsWith('@通報') && !trimmed.startsWith('通報:')) return;

        const rawMsg = snap.raw as Message | undefined;
        let targetUserId = snap.authorId;
        if (rawMsg?.reference?.messageId && 'messages' in rawMsg.channel) {
          const ref = await rawMsg.channel.messages.fetch(rawMsg.reference.messageId).catch(() => null);
          if (ref && !ref.author.bot) targetUserId = ref.author.id;
        }
        await api.fileViolationCase({
          guildId: snap.guildId,
          ruleId: 'rules/core-civility',
          targetUserId,
          channelId: snap.channelId,
          messageId: snap.referenceMessageId ?? snap.id,
          severity: 'medium',
          evidenceSummary: `市民通報を受理: ${trimmed.slice(0, 300)}`,
        });
        if (rawMsg) {
          await rawMsg.react('⚖️').catch(() => {});
        }
      }
    },
  };
}
