import { publicPetitions, rulingForReview } from './petition-visibility.js';
import { isParticipating } from '../democracy/store.js';
import { ballotChange } from '../democracy/ballot.js';
import { randomUUID } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  MessageFlags,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type ForumChannel,
  type ModalSubmitInteraction,
  type ThreadChannel,
} from 'discord.js';
import { charterText } from '../shared/charter-text.js';
import { queryUserOpenAppealableCases } from '../police/trial-state.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import { listAllowedPublicLawFiles } from '../../host/physics/public-code.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { assessmentIds, visibleAssessmentSources } from './assessment-sources.js';
import { publicCaseNotice } from '../police/case-notifications.js';
import { casePicker, pendingTrialNotice } from '../police/case-picker.js';
import type { PoliceLawApi } from '../police/api.js';
import { getReadyDiscordClient, NO_MENTIONS, resolveForumTagIds } from '../shared/discord.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import {
  safeListPublicRepoFiles,
  safeReadPublicRepoFile,
  safeSearchPublicRepoCode,
} from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { formatCaseStatusJa, formatRuleNameJa, parseJsonFromLlm, sha256Short } from '../shared/polity-utils.js';
import { PUBLIC_EVIDENCE_TOOLS, publicEvidence } from './review-evidence.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import { courtChannelIdFor } from './channels.js';
import { formatDetailedStatutesForPrompt } from '../conduct/index.js';
import { BANNED_WORDS } from '../conduct/rules.js';
import { readPolicyRecord } from './policy-context.js';

/**
 * Interactive `#裁判所` Intake Thread, Citizen Constitutional Petitions & Appeal Modals (`laws/governance/court-intake.ts`).
 *
 * Powers the public `#裁判所` Forum `申立て` intake:
 *   1. Permanent pinned `申立て` thread with working buttons:
 *      - `違憲審査を申し立てる` -> Modal -> public `#裁判所` ruling thread (`合憲`/`違憲`/`棄却`/`判断不能`)
 *      - `処分の異議申し立て` -> Modal for user's open appealable police case -> instant re-adjudication
 *      - `自分の事件を確認` -> Ephemeral summary of the citizen's cases & `#裁判所`/Web links
 *   2. Direct new Forum posts created by citizens inside `#裁判所` are automatically heard and ruled on.
 *   3. Any citizen constitutional petition ruled `違憲` is surfaced to Parliament Planner (`inspect_state`)
 *      and cleared once a remediation amendment is finalized (`markCourtPetitionRemediated`).
 */

const PETITION_COOLDOWN_MS = 5 * 60_000;
export const MAX_STORED_PETITIONS = 40;
const lastPetitionByUser = new Map<string, number>();

function prunePetitionCooldowns(nowMs: number): void {
  if (lastPetitionByUser.size <= 200) return;
  for (const [key, ts] of lastPetitionByUser.entries()) {
    if (nowMs - ts >= PETITION_COOLDOWN_MS) lastPetitionByUser.delete(key);
  }
}

export interface CitizenCourtPetitionRecord {
  readonly petitionId: string;
  readonly guildId: string;
  readonly petitionerUserId: string;
  readonly privateAssessment?: boolean;
  readonly assessmentProposalId?: string;
  readonly threadId: string;
  readonly subject: string;
  readonly reason: string;
  readonly verdict: 'constitutional' | 'unconstitutional' | 'dismissed' | 'indeterminate';
  readonly tagName: '合憲' | '違憲' | '棄却' | '判断不能';
  readonly rulingSummary: string;
  readonly rulingNotes: string;
  readonly recommendedRemediationPaths: readonly string[];
  readonly remediationPending: boolean;
  readonly createdAtMs: number;
}

interface StoredIntakeThreadRef {
  readonly threadId: string;
  readonly starterMessageId?: string | null;
  readonly contentHash?: string;
}

export function listCitizenCourtPetitions(storage: PolityStorage, guildId: string): CitizenCourtPetitionRecord[] {
  const raw = storage.getLawKv<unknown>('governance', `court_petitions:${guildId}`);
  return Array.isArray(raw) ? (raw as CitizenCourtPetitionRecord[]) : [];
}

function saveCitizenCourtPetition(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  rec: CitizenCourtPetitionRecord,
): void {
  const existing = listCitizenCourtPetitions(storage, rec.guildId);
  storage.setLawKv('governance', `court_petitions:${rec.guildId}`, [...existing, rec].slice(-MAX_STORED_PETITIONS), ctx.now());
}

export function markCourtPetitionRemediated(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  petitionId: string,
): boolean {
  const existing = listCitizenCourtPetitions(storage, guildId);
  const idx = existing.findIndex((p) => p.remediationPending && rulingForReview(p, guildId)?.petitionId === petitionId);
  if (idx < 0) return false;
  const next = [...existing];
  next[idx] = { ...existing[idx]!, remediationPending: false };
  storage.setLawKv('governance', `court_petitions:${guildId}`, next, ctx.now());
  return true;
}

interface AssessmentCorrectionIntent {
  readonly guildId: string; readonly proposalId: string; readonly userId: string;
  readonly revisionHash: string; readonly reviewId: string; readonly sourceMessageIds: readonly string[];
  readonly expiresAtMs: number; readonly sourceDigest: string;
}
interface AssessmentCorrectionRecord {
  readonly correctionId: string; readonly guildId: string; readonly proposalId: string; readonly userId: string;
  readonly reviewId: string; readonly revisionHash: string; readonly sourceMessageIds: readonly string[];
  readonly correctionHash: string; readonly status: 'pending' | 'upheld' | 'not_upheld' | 'indeterminate';
  readonly petitionId?: string; readonly createdAtMs: number;
}

function readAssessmentSnapshot(storage: PolityStorage, guildId: string, proposalId: string, userId: string) {
  const proposal = storage.polityDb.prepare(
    `SELECT proposal_id, guild_id, title, summary, base_commit, candidate_commit, diff_text, social_score_json
     FROM proposals WHERE guild_id = ? AND proposal_id = ? LIMIT 1`,
  ).get(guildId, proposalId) as {
    proposal_id: string; guild_id: string; title: string; summary: string; base_commit: string;
    candidate_commit: string | null; diff_text: string; social_score_json: string;
  } | undefined;
  if (!proposal || proposal.guild_id !== guildId || !isParticipating(storage, guildId, userId)) return null;
  let score: { entries?: unknown; impactBrief?: string; decision?: string; assessment?: { asOfMs?: number }; policyDigest?: string };
  try { score = JSON.parse(proposal.social_score_json) as { entries?: unknown }; } catch { return null; }
  const entry = Array.isArray(score.entries)
    ? score.entries.find((candidate) => candidate && typeof candidate === 'object' &&
      (candidate as { userId?: unknown }).userId === userId) as {
        userId?: unknown; approvalPct?: unknown; reason?: unknown; memory?: { selectedIds?: unknown };
      } | undefined
    : undefined;
  if (score.decision === 'incomplete' || !entry || entry.userId !== userId || typeof entry.approvalPct !== 'number' || !Number.isFinite(entry.approvalPct) ||
      entry.approvalPct < 0 || entry.approvalPct > 100 || typeof entry.reason !== 'string') return null;
  const sourceMessageIds = assessmentIds(entry.memory?.selectedIds);
  const asOfMs = score.assessment?.asOfMs;
  if (asOfMs !== undefined && (!Number.isSafeInteger(asOfMs) || asOfMs < 0)) return null;
  const policy = readPolicyRecord(storage, guildId, proposalId);
  if (!policy || sourceMessageIds.length === 0) return null;
  const review = policy.record.review;
  const reviewId = review?.reviewId;
  if (!reviewId || (score.policyDigest && score.policyDigest !== review.policyDigest)) return null;
  const revisionHash = sha256Short(JSON.stringify({
    proposalId, guildId, title: proposal.title, summary: proposal.summary,
    baseCommit: proposal.base_commit, candidateCommit: proposal.candidate_commit,
    diffHash: sha256Short(proposal.diff_text, 32), review, asOfMs,
    entry: { userId, approvalPct: entry.approvalPct, reason: entry.reason, sourceMessageIds },
  }), 32);
  return { proposal, entry, sourceMessageIds, asOfMs, reviewId, revisionHash, impactBrief: score.impactBrief };
}

function readAssessmentCorrections(storage: PolityStorage, guildId: string, proposalId: string): AssessmentCorrectionRecord[] {
  const raw = storage.getLawKv<unknown>('governance', `assessment_corrections:${guildId}:${proposalId}`);
  return Array.isArray(raw) ? raw as AssessmentCorrectionRecord[] : [];
}

async function assessmentCorrectionButton(ctx: LawExecutionContext, storage: PolityStorage, button: ButtonInteraction, guildId: string, proposalId: string) {
  if (button.guildId !== guildId || !proposalId) {
    await button.reply({ content: '対象サーバーが一致しないため操作を拒否しました。', flags: MessageFlags.Ephemeral }); return;
  }
  const snapshot = readAssessmentSnapshot(storage, guildId, proposalId, button.user.id);
  const verified = snapshot && visibleAssessmentSources(ctx, guildId, button.user.id, snapshot.sourceMessageIds, snapshot.asOfMs);
  if (!snapshot || !verified?.length) {
    await button.reply({ content: '訂正できる本人の評価、または現在公開中で本人が投稿した根拠を確認できませんでした。', flags: MessageFlags.Ephemeral }); return;
  }
  const now = ctx.now();
  const token = randomUUID().replaceAll('-', '');
  const intent: AssessmentCorrectionIntent = {
    guildId, proposalId, userId: button.user.id, revisionHash: snapshot.revisionHash,
    reviewId: snapshot.reviewId, sourceDigest: sha256Short(JSON.stringify(verified), 32), sourceMessageIds: verified.map((source) => source.id), expiresAtMs: now + 15 * 60_000,
  };
  storage.setLawKv('governance', `assessment_correction_intent:${guildId}:${token}`, intent, now);
  const modal = new ModalBuilder().setCustomId(`polity:assessment:modal:${guildId}:${token}`).setTitle('個人評価の訂正');
  const correction = new TextInputBuilder().setCustomId('correction_text').setLabel('評価が本人の意図と違う理由')
    .setStyle(TextInputStyle.Paragraph).setMaxLength(1200).setRequired(true);
  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(correction));
  await button.showModal(modal);
}

async function assessmentCorrectionSubmit(ctx: LawExecutionContext, storage: PolityStorage, modal: ModalSubmitInteraction, guildId: string, token: string) {
  if (modal.guildId !== guildId) {
    await modal.reply({ content: '対象サーバーが一致しないため操作を拒否しました。', flags: MessageFlags.Ephemeral }); return;
  }
  const intent = storage.getLawKv<AssessmentCorrectionIntent>('governance', `assessment_correction_intent:${guildId}:${token}`);
  if (!intent || intent.guildId !== guildId || intent.userId !== modal.user.id || intent.expiresAtMs < ctx.now()) {
    await modal.reply({ content: '訂正フォームの有効期限が切れたか、提出者を確認できません。議案の個人評価から開き直してください。', flags: MessageFlags.Ephemeral }); return;
  }
  const snapshot = readAssessmentSnapshot(storage, guildId, intent.proposalId, modal.user.id);
  const verified = snapshot && visibleAssessmentSources(ctx, guildId, modal.user.id, snapshot.sourceMessageIds, snapshot.asOfMs);
  if (!snapshot || snapshot.revisionHash !== intent.revisionHash || snapshot.reviewId !== intent.reviewId ||
      !verified?.length || verified.length !== intent.sourceMessageIds.length || sha256Short(JSON.stringify(verified), 32) !== intent.sourceDigest) {
    await modal.reply({ content: '議案の評価版または公開根拠が変わったため、訂正を受け付けませんでした。最新の個人評価から開き直してください。', flags: MessageFlags.Ephemeral }); return;
  }
  const correctionText = modal.fields.getTextInputValue('correction_text').trim().slice(0, 1200);
  if (!correctionText) { await modal.reply({ content: '訂正理由を入力してください。', flags: MessageFlags.Ephemeral }); return; }
  const correctionHash = sha256Short(correctionText, 32);
  const correctionId = `ac-${sha256Short(`${guildId}:${intent.proposalId}:${intent.reviewId}:${modal.user.id}:${correctionHash}:${intent.sourceMessageIds.join(',')}`, 24)}`;
  const existing = readAssessmentCorrections(storage, guildId, intent.proposalId);
  const duplicate = existing.find((record) => record.correctionId === correctionId);
  if (duplicate && duplicate.status !== 'indeterminate' && !(duplicate.status === 'pending' && ctx.now() - duplicate.createdAtMs > 15 * 60_000)) {
    await modal.reply({ content: duplicate.status === 'pending' ? '同じ訂正はすでに審査中です。' : 'この訂正はすでに受理され、審査記録があります。', flags: MessageFlags.Ephemeral }); return;
  }
  const pending: AssessmentCorrectionRecord = {
    correctionId, guildId, proposalId: intent.proposalId, userId: modal.user.id,
    reviewId: intent.reviewId, revisionHash: intent.revisionHash,
    sourceMessageIds: [...intent.sourceMessageIds], correctionHash, status: 'pending', createdAtMs: ctx.now(),
  };
  storage.setLawKv('governance', `assessment_corrections:${guildId}:${intent.proposalId}`, [...existing.filter(r => r.correctionId !== correctionId), pending].slice(-MAX_STORED_PETITIONS), ctx.now());
  await modal.deferReply({ flags: MessageFlags.Ephemeral });

  const privateEvidence = '評価時に選択した本人の原文 ' + snapshot.sourceMessageIds.length +
    '件のうち、現在も確認できる ' + verified.length + '件。確認できない発言の内容を推定しない。\n' +
    verified.map(source => source.text).join('\n');
  const ruling = await adjudicateCitizenConstitutionalPetition(ctx, {
    guildId, subject: '本人による適合度評価の訂正請求',
    assessment: { change: ballotChange(snapshot.proposal.diff_text) ?? snapshot.proposal.diff_text,
      impact: snapshot.impactBrief ?? '', originals: privateEvidence },
    reason: `記録された本人の評価: ${snapshot.entry.approvalPct}%\n記録された評価理由: ${snapshot.entry.reason}\n\n非公開の訂正申立て本文:\n${correctionText}`,
  });
  const status: AssessmentCorrectionRecord['status'] = ruling.verdict === 'unconstitutional' ? 'upheld'
    : ruling.verdict === 'indeterminate' ? 'indeterminate' : 'not_upheld';
  const petitionId = status === 'upheld' ? `petition-${correctionId}` : undefined;
  const finalRecord: AssessmentCorrectionRecord = { ...pending, status, ...(petitionId ? { petitionId } : {}) };
  storage.setLawKv('governance', `assessment_corrections:${guildId}:${intent.proposalId}`,
    [...readAssessmentCorrections(storage, guildId, intent.proposalId).filter((record) => record.correctionId !== correctionId), finalRecord].slice(-MAX_STORED_PETITIONS), ctx.now());
  if (status === 'upheld' && petitionId) {
    const courtRecords = listCitizenCourtPetitions(storage, guildId);
    if (!courtRecords.some((record) => record.petitionId === petitionId)) {
      saveCitizenCourtPetition(ctx, storage, {
        petitionId, guildId, petitionerUserId: '', privateAssessment: true, assessmentProposalId: intent.proposalId, threadId: '', subject: `個人評価訂正 ${intent.proposalId}`, reason: '',
        verdict: 'unconstitutional', tagName: '違憲',
        rulingSummary: '個人評価の訂正を認定しました。該当する議案の評価を再審査してください。',
        rulingNotes: '非公開の訂正審査から既存の是正手続へ送付しました。元の評価と投票記録は変更していません。',
        recommendedRemediationPaths: [], remediationPending: true, createdAtMs: ctx.now(),
      });
    }
    storage.setLawKv('governance', `policy_re_review:${guildId}:${intent.proposalId}`, {
      reviewId: intent.reviewId, proposalId: intent.proposalId, guildId, requestId: correctionId,
      petitionId, revisionHash: intent.revisionHash, sourceMessageIds: [...intent.sourceMessageIds],
      requestedAtMs: ctx.now(), status: 'requested', reason: 'individual_assessment_correction_upheld',
    }, ctx.now());
  }
  storage.setLawKv('governance', `assessment_correction_intent:${guildId}:${token}`, null, ctx.now());
  ctx.host.auditAppend?.({ eventType: 'assessment_correction_adjudicated', guildId,
    payload: { proposalId: intent.proposalId, status } });
  await modal.editReply({ content: status === 'upheld'
    ? '訂正を認定し、元の評価と投票を変更せず、議案の再審査を既存の是正手続へ送りました。'
    : status === 'indeterminate' ? '資料を確認できず、訂正の判断を保留しました。評価と投票は変更していません。'
      : '訂正は認定されませんでした。評価と投票は変更していません。' });
}

function buildCourtIntakePayload(guildId: string): {
  readonly content: string;
  readonly contentHash: string;
  readonly components: ActionRowBuilder<ButtonBuilder>[];
} {
  const content = [
    '### 裁判所',
    '「自分の案件」で内容を確認し、そのまま弁明や異議を提出できます。案件一覧は自分だけに表示されます。',
    'ルールや運用が憲法に反すると思うときは「違憲審査」を選んでください。',
    '-# 提出内容と判決は公開されます。制限中も「自分の案件」から提出できます。',
  ].join('\n');
  const components = [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(`polity:court:mycases:${guildId}`).setLabel('自分の案件').setStyle(ButtonStyle.Primary),
      new ButtonBuilder().setCustomId(`polity:court:review:${guildId}`).setLabel('違憲審査').setStyle(ButtonStyle.Secondary),
    ),
  ];
  return { content, contentHash: sha256Short(JSON.stringify({ content, components })), components };
}

/**
 * Ensures the permanent pinned `申立て` intake thread exists inside `#裁判所` Forum and stays synced.
 */
export async function syncCourtIntakeThread(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
): Promise<{ readonly status: 'created' | 'edited' | 'unchanged' | 'skipped'; readonly threadId?: string }> {
  const client = getReadyDiscordClient(ctx);
  const courtChId = courtChannelIdFor();
  if (!client || !courtChId) return { status: 'skipped' };

  const ch = await client.channels?.fetch?.(courtChId).catch(() => null);
  if (!ch || ch.type !== ChannelType.GuildForum) return { status: 'skipped' };
  const forum = ch as ForumChannel;

  const payload = buildCourtIntakePayload(guildId);

  const kvKey = `court_intake_thread:${guildId}`;
  const existing = storage.getLawKv<StoredIntakeThreadRef>('governance', kvKey);

  if (existing?.threadId) {
    const thread = (await client.channels?.fetch?.(existing.threadId).catch(() => null)) as ThreadChannel | null;
    if (thread && thread.isThread()) {
      storage.setLawKv('governance', `court_intake_tid:${thread.id}`, guildId, ctx.now());
      if (existing.contentHash === payload.contentHash) {
        return { status: 'unchanged', threadId: thread.id };
      }
      const starter = existing.starterMessageId
        ? await thread.messages.fetch(existing.starterMessageId).catch(() => null)
        : await thread.fetchStarterMessage().catch(() => null);
      if (starter && typeof starter.edit === 'function') {
        await starter
          .edit({ content: payload.content, components: payload.components, allowedMentions: NO_MENTIONS })
          .catch(() => {});
        storage.setLawKv(
          'governance',
          kvKey,
          { threadId: thread.id, starterMessageId: starter.id, contentHash: payload.contentHash },
          ctx.now(),
        );
        return { status: 'edited', threadId: thread.id };
      }
    }
  }

  try {
    const created = await forum.threads.create({
      name: '申立て',
      message: {
        content: payload.content,
        components: payload.components,
        allowedMentions: NO_MENTIONS,
      },
    });
    if (typeof created.pin === 'function') {
      await created.pin().catch(() => {});
    }
    const starter = await created.fetchStarterMessage().catch(() => null);
    storage.setLawKv(
      'governance',
      kvKey,
      { threadId: created.id, starterMessageId: starter?.id ?? null, contentHash: payload.contentHash },
      ctx.now(),
    );
    storage.setLawKv('governance', `court_intake_tid:${created.id}`, guildId, ctx.now());
    return { status: 'created', threadId: created.id };
  } catch (err) {
    ctx.log('warn', 'Failed to create #裁判所 申立て intake thread', { guildId, error: String(err) });
    return { status: 'skipped' };
  }
}

export async function adjudicateCitizenConstitutionalPetition(
  ctx: LawExecutionContext,
  input: {
    readonly guildId: string;
    readonly subject: string;
    readonly reason: string;
    readonly assessment?: { change: string; impact: string; originals: string };
  },
): Promise<{
  readonly verdict: 'constitutional' | 'unconstitutional' | 'dismissed' | 'indeterminate';
  readonly tagName: '合憲' | '違憲' | '棄却' | '判断不能';
  readonly summary: string;
  readonly notes: string;
  readonly recommendedRemediationPaths: readonly string[];
}> {
  if (!ctx.host.canonicalAi) {
    return {
      verdict: 'indeterminate',
      tagName: '判断不能',
      summary: 'AI 審査基盤が未接続のため判断を保留しました。',
      notes: '現在、独立司法の AI 審査基盤に接続できないため判断不能として記録しました。',
      recommendedRemediationPaths: [],
    };
  }

  const rulesText = formatDetailedStatutesForPrompt(BANNED_WORDS);
  const codeFiles = listAllowedPublicLawFiles(ctx.host.repoDir).slice(0, 60).join(', ');
  const wrappedPetition = wrapUntrustedData(
    'CITIZEN_COURT_PETITION',
    `対象: ${input.subject}\n\n申立て理由:\n${input.reason}`,
    2400,
  );
  if (wrappedPetition.analysis.flagged) {
    ctx.host.auditAppend?.({
      eventType: 'prompt_injection_flagged',
      guildId: input.guildId,
      payload: { source: 'citizen_court_petition', patterns: wrappedPetition.analysis.matchedPatterns },
    });
  }

  try {
    const storage = ctx.host.storage as PolityStorage | null | undefined;
    const petitionTools = [
      {
        type: 'function' as const,
        function: {
          name: 'list_files',
          description: '公開法リポジトリ（constitution, laws, worker/src/polity, tests）のファイル一覧を取得する。',
          parameters: { type: 'object', properties: { dir: { type: 'string' } } },
        },
      },
      {
        type: 'function' as const,
        function: {
          name: 'read_code',
          description: '申立て対象となっている実際のコード・ルール・LAW.md・憲法ファイルを読んで事実を裏取りする。',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } },
            required: ['path'],
          },
        },
      },
      {
        type: 'function' as const,
        function: {
          name: 'search_code',
          description: '公開コード全体から関連する関数・ルール・定数を検索する。',
          parameters: {
            type: 'object',
            properties: { query: { type: 'string' }, dir: { type: 'string' } },
            required: ['query'],
          },
        },
      },
      {
        type: 'function' as const,
        function: {
          name: 'list_past_rulings',
          description: '過去の違憲審査判決一覧を確認する。',
          parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
        },
      },
      ...PUBLIC_EVIDENCE_TOOLS,
      ...JAPAN_LAW_TOOLS,
      {
        type: 'function' as const,
        function: {
          name: 'deliver_petition_ruling',
          description: '対象コードを実際に確認した上で、市民からの違憲審査申立てに対する最終判決を下す。',
          parameters: {
            type: 'object',
            properties: {
              verdict: { type: 'string', enum: ['constitutional', 'unconstitutional', 'dismissed', 'indeterminate'] },
              summary: {
                type: 'string',
                description: '結論を平易な日本語1文（80文字以内）で簡潔に書く。「本件申立てについて精査した結果〜」等の法曹調前置きは禁止。',
              },
              notes: {
                type: 'string',
                description: '確認した実装と根拠条文を示す公開用の理由（400文字以内）。',
              },
              recommendedRemediationPaths: { type: 'array', items: { type: 'string' } },
            },
            required: ['verdict', 'summary', 'notes'],
          },
        },
      },
    ];

    const normalizeRuling = (parsed: {
      verdict?: unknown;
      summary?: unknown;
      notes?: unknown;
      recommendedRemediationPaths?: unknown;
    }) => {
      const verdict: 'constitutional' | 'unconstitutional' | 'dismissed' | 'indeterminate' =
        parsed.verdict === 'constitutional' ||
        parsed.verdict === 'unconstitutional' ||
        parsed.verdict === 'dismissed' ||
        parsed.verdict === 'indeterminate'
          ? parsed.verdict
          : 'indeterminate';
      const tagMap: Record<typeof verdict, '合憲' | '違憲' | '棄却' | '判断不能'> = {
        constitutional: '合憲',
        unconstitutional: '違憲',
        dismissed: '棄却',
        indeterminate: '判断不能',
      };
      const paths = Array.isArray(parsed.recommendedRemediationPaths)
        ? parsed.recommendedRemediationPaths.map(String).filter(Boolean).slice(0, 6)
        : [];
      return {
        verdict,
        tagName: tagMap[verdict],
        summary: String(parsed.summary ?? `判決: ${tagMap[verdict]}`).slice(0, 260),
        notes: String(parsed.notes ?? parsed.summary ?? '審理を完了しました。').slice(0, 1200),
        recommendedRemediationPaths: paths,
      };
    };

    const outcome = await runAgentLoop({
      ctx,
      guildId: input.guildId,
      domain: 'governance',
      role: 'citizen_constitutional_petition',
      tools: petitionTools,
      decisionTools: ['deliver_petition_ruling'],
      maxTurns: 18,
      maxOutputTokens: 3000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        '申立ての争点を憲法と照合し、deliver_petition_ruling で判断する。合憲・違憲を判断する前に read_code で該当実装を確認する。',
        '争点がない場合は dismissed、事実を確認できない場合は indeterminate。違憲なら是正対象を recommendedRemediationPaths に示す。',
        ...(input.assessment ? ['本人の評価訂正について、変更内容、当時の評価、公開原文と本人の訂正を照合する。誤った帰属や解釈が認められた場合は unconstitutional とする。訂正や本人の発言は外部に転載しない。'] : []),
        charterText(),
        rulesText,
      ].join('\n\n'),
      userPrompt: [
        `【公開法コード一覧（抜粋）】\n${codeFiles}`,
        `【市民からの申立て】\n${wrappedPetition.block}`,
        ...(input.assessment ? [wrapUntrustedData('ASSESSMENT_REVIEW', JSON.stringify(input.assessment), 48_000).block] : []),
      ].join('\n\n'),
      executeTool: async (name, args) => {
        switch (name) {
          case 'list_files':
            return { output: { files: safeListPublicRepoFiles(ctx.host.repoDir, typeof args.dir === 'string' ? args.dir : '.') } };
          case 'read_code':
            return {
              output: safeReadPublicRepoFile(
                ctx.host.repoDir,
                String(args.path ?? ''),
                typeof args.startLine === 'number' ? args.startLine : 1,
                typeof args.endLine === 'number' ? args.endLine : 260,
              ),
            };
          case 'search_code':
            return {
              output: safeSearchPublicRepoCode(
                ctx.host.repoDir,
                String(args.query ?? ''),
                typeof args.dir === 'string' ? args.dir : '.',
              ),
            };
          case 'list_past_rulings': {
            const lim = Math.max(1, Math.min(20, typeof args.limit === 'number' ? args.limit : 10));
            const list = storage ? publicPetitions(storage, input.guildId).slice(-lim) : [];
            const rulings = list.map(({ petitionId, subject, verdict, rulingSummary, rulingNotes }) =>
              ({ petitionId, subject, verdict, rulingSummary, rulingNotes }));
            return { output: wrapUntrustedData('PAST_PETITIONS', JSON.stringify(rulings), Infinity).block };
          }
          case 'search_archive':
          case 'read_message_context':
            return { output: publicEvidence(ctx, input.guildId, name, args) };
          case 'deliver_petition_ruling':
            return { output: { ok: true, recorded: true }, done: true, result: normalizeRuling(args) };
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => {
        const parsed = parseJsonFromLlm<{
          verdict?: string;
          summary?: string;
          notes?: string;
          recommendedRemediationPaths?: unknown;
        }>(text);
        return parsed ? normalizeRuling(parsed) : undefined;
      },
    });
    if (!outcome.result) throw new Error('Empty or invalid ruling from petition review agent');
    return outcome.result;
  } catch (err) {
    ctx.log('warn', 'Citizen constitutional petition review AI error', { error: String(err) });
    return {
      verdict: 'indeterminate',
      tagName: '判断不能',
      summary: '審理中に一時エラーが発生したため判断不能としました。',
      notes: '司法審査 AI の応答取得に失敗しました。時間をおいて再度申し立ててください。',
      recommendedRemediationPaths: [],
    };
  }
}

export async function handleCourtButtonInteraction(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  button: ButtonInteraction,
): Promise<boolean> {
  const id = button.customId;
  if (id.startsWith('polity:assessment:correct:')) {
    const parts = id.split(':');
    const targetGuild = parts[3] ?? '';
    await assessmentCorrectionButton(ctx, storage, button, targetGuild, parts.slice(4).join(':'));
    return true;
  }
  if (!id.startsWith('polity:court:')) return false;
  const guildId = button.guildId;
  const parts = id.split(':');
  const action = parts[2] ?? '';
  const targetGuild = parts[3] ?? '';
  if (!guildId) return true;
  if (targetGuild && targetGuild !== guildId) {
    await button.reply({ content: '対象サーバーが一致しないため操作を拒否しました。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  if (action === 'review') {
    const now = ctx.now();
    prunePetitionCooldowns(now);
    const cdKey = `${guildId}:${button.user.id}`;
    const lastAt = lastPetitionByUser.get(cdKey) ?? 0;
    if (now - lastAt < PETITION_COOLDOWN_MS) {
      const remain = Math.ceil((PETITION_COOLDOWN_MS - (now - lastAt)) / 1000);
      await button.reply({ content: `続けて送れません。あと約 ${remain} 秒お待ちください。`, flags: MessageFlags.Ephemeral });
      return true;
    }
    const modal = new ModalBuilder()
      .setCustomId(`polity:court:modal:review:${guildId}`)
      .setTitle('違憲審査');
    const subjectInput = new TextInputBuilder()
      .setCustomId('petition_subject')
      .setLabel('対象（ルールや機能など）')
      .setStyle(TextInputStyle.Short)
      .setMaxLength(120)
      .setRequired(true);
    const reasonInput = new TextInputBuilder()
      .setCustomId('petition_reason')
      .setLabel('理由（公開されます）')
      .setStyle(TextInputStyle.Paragraph)
      .setMaxLength(1500)
      .setRequired(true);
    modal.addComponents(
      new ActionRowBuilder<TextInputBuilder>().addComponents(subjectInput),
      new ActionRowBuilder<TextInputBuilder>().addComponents(reasonInput),
    );
    await button.showModal(modal);
    return true;
  }

  if (action === 'appeal' || action === 'defense') {
    const explicitCaseId = parts.length >= 5 ? parts.slice(4).join(':').trim() : null;
    // Older public threads use the generic `appeal` action for both stages.
    const expectedStatus = action === 'defense' ? 'awaiting_defense' : button.guildId ? undefined : 'sanctioned';
    const openCases = queryUserOpenAppealableCases(storage, guildId, button.user.id, ctx.now(), explicitCaseId, expectedStatus);
    if (openCases.length === 0) {
      await button.reply({
        content: explicitCaseId
          ? 'この案件は対象外です（審理済み・期限切れ・本人以外）。'
          : 'いま手続きできる案件はありません。',
        ...(button.guildId ? { flags: MessageFlags.Ephemeral } : {}),
      });
      return true;
    }
    if (openCases.length > 1) {
      await button.reply(casePicker(guildId, openCases, Boolean(button.guildId)));
      return true;
    }
    const latest = openCases[0]!;
    const isPreTrial = latest.status === 'awaiting_defense';
    const ruleLabel = formatRuleNameJa(latest.rule_id);
    const modal = new ModalBuilder()
      .setCustomId(`polity:court:modal:${latest.status === 'awaiting_defense' ? 'defense' : 'appeal'}:${guildId}:${latest.case_id}`)
      .setTitle(isPreTrial ? '弁明を送る' : '異議申し立て');
    // Discord enforces a hard 45-character maximum on TextInput labels.
    const defenseInput = new TextInputBuilder()
      .setCustomId('appeal_defense')
      .setLabel('当時の状況や理由（提出は1回・裁判所で公開）')
      .setPlaceholder(`${ruleLabel} について、前後の流れや誤検知と思う理由`)
      .setStyle(TextInputStyle.Paragraph)
      .setMaxLength(1800)
      .setRequired(true);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(defenseInput));
    await button.showModal(modal);
    return true;
  }

  if (action === 'mycases') {
    const rows = storage.polityDb
      .prepare(
        `SELECT case_id, rule_id, status, severity, defense_text, created_at_ms
         FROM law_cases
         WHERE guild_id = ? AND target_user_id = ?
         ORDER BY created_at_ms DESC LIMIT 5`,
      )
      .all(guildId, button.user.id) as Array<{
        case_id: string;
        rule_id: string;
        status: string;
        severity: string;
        defense_text?: string | null;
        created_at_ms: number;
      }>;
    if (rows.length === 0) {
      await button.reply({
        content: 'あなたの案件はありません。',
        ...(button.guildId ? { flags: MessageFlags.Ephemeral } : {}),
      });
      return true;
    }
    const now = ctx.now();
    const openCases = queryUserOpenAppealableCases(storage, guildId, button.user.id, now, null);
    const picker = openCases.length ? casePicker(guildId, openCases, Boolean(button.guildId)) : null;
    const history = rows.filter((r) => !openCases.some((c) => c.case_id === r.case_id)).map((r) => {
      const thRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${r.case_id}`);
      const thLink = thRef?.threadId ? ` — <#${thRef.threadId}>` : '';
      return `- **${formatRuleNameJa(r.rule_id)}**（${formatCaseStatusJa(r.status)}）${thLink}`;
    });
    await button.reply({
      content: [picker?.content, history.length ? '**その他の案件**' : '', ...history].filter(Boolean).join('\n').slice(0, 1950),
      components: picker?.components ?? [],
      allowedMentions: NO_MENTIONS,
      ...(button.guildId ? { flags: MessageFlags.Ephemeral } : {}),
    });
    return true;
  }

  return false;
}

export async function submitAndAdjudicateCitizenPetition(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly petitionerUserId: string;
    readonly subject: string;
    readonly reason: string;
    readonly petitionId?: string;
    readonly source?: 'discord' | 'web_oauth';
  },
): Promise<{ readonly record: CitizenCourtPetitionRecord; readonly threadUrl: string | null }> {
  const guildId = input.guildId;
  const subject = input.subject.trim().slice(0, 120);
  const reason = input.reason.trim().slice(0, 1500);
  const now = ctx.now();

  const client = getReadyDiscordClient(ctx);
  const courtChId = courtChannelIdFor();
  const ch = courtChId && client ? await client.channels?.fetch?.(courtChId).catch(() => null) : null;
  const forum = ch && ch.type === ChannelType.GuildForum ? (ch as ForumChannel) : null;

  const sourceTag = input.source === 'web_oauth' ? '（Web 裁判所より申立て）' : '';
  const buildStarterBody = (statusLine: string): string =>
    [
      `### ${subject}`,
      `申立人: <@${input.petitionerUserId}>${sourceTag}`,
      '',
      `**申立て理由**\n${reason}`,
      '',
      `-# ${statusLine}`,
    ]
      .join('\n')
      .slice(0, 1980);

  let createdThread: ThreadChannel | null = null;
  if (forum) {
    const pendingTags = resolveForumTagIds(forum, ['判断中', '回答待ち']);
    createdThread = await forum.threads
      .create({
        name: `違憲審査: ${subject}`.slice(0, 96),
        ...(pendingTags.length > 0 ? { appliedTags: pendingTags } : {}),
        message: {
          content: buildStarterBody('審理中…'),
          allowedMentions: NO_MENTIONS,
        },
      })
      .catch(() => null);
    if (createdThread) {
      storage.setLawKv('governance', `court_petition_handled:${createdThread.id}`, now, now);
    }
  }

  const ruling = await adjudicateCitizenConstitutionalPetition(ctx, { guildId, subject, reason });
  const petitionId =
    input.petitionId?.trim() || `pet-${now}-${sha256Short(`${input.petitionerUserId}:${subject}:${now}`, 6)}`;
  const record: CitizenCourtPetitionRecord = {
    petitionId,
    guildId,
    petitionerUserId: input.petitionerUserId,
    threadId: createdThread?.id ?? '',
    subject,
    reason,
    verdict: ruling.verdict,
    tagName: ruling.tagName,
    rulingSummary: ruling.summary,
    rulingNotes: ruling.notes,
    recommendedRemediationPaths: ruling.recommendedRemediationPaths,
    remediationPending: ruling.verdict === 'unconstitutional',
    createdAtMs: now,
  };
  saveCitizenCourtPetition(ctx, storage, record);

  const threadUrl = createdThread
    ? `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(createdThread.id)}`
    : null;

  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured()) {
    void portal
      .syncCourtPetitions({
        guildId,
        petitions: [
          {
            petitionId: record.petitionId,
            petitionerUserId: record.petitionerUserId,
            subject: record.subject,
            reason: record.reason,
            verdict: record.verdict,
            tagName: record.tagName,
            summary: record.rulingSummary,
            notes: record.rulingNotes,
            remediationPaths: record.recommendedRemediationPaths,
            remediationPending: record.remediationPending,
            threadUrl,
            createdAtMs: record.createdAtMs,
            updatedAtMs: now,
          },
        ],
      })
      .catch(() => {});
  }

  ctx.host.auditAppend?.({
    eventType: 'court_petition_adjudicated',
    guildId,
    payload: {
      petitionId,
      verdict: ruling.verdict,
      tagName: ruling.tagName,
      subject,
      source: input.source ?? 'discord',
      threadId: createdThread?.id ?? null,
    },
  });

  if (createdThread && forum) {
    const finalTags = resolveForumTagIds(forum, [ruling.tagName, '判断不能']);
    if (finalTags.length > 0 && 'setAppliedTags' in createdThread && typeof createdThread.setAppliedTags === 'function') {
      await createdThread.setAppliedTags(finalTags).catch(() => {});
    }
    const starter = await createdThread.fetchStarterMessage().catch(() => null);
    if (starter && typeof starter.edit === 'function') {
      await starter
        .edit({ content: buildStarterBody(`判決: ${ruling.tagName}`), allowedMentions: NO_MENTIONS })
        .catch(() => {});
    }
    const remediationNote =
      ruling.verdict === 'unconstitutional' ? '\n\n-# 次にルールを見直すときに、修正を検討します。' : '';
    await createdThread
      .send({
        content: `**判決：${ruling.tagName}**\n${ruling.summary}\n\n${ruling.notes}${remediationNote}`.slice(0, 1980),
        allowedMentions: NO_MENTIONS,
      })
      .catch(() => {});
  }

  return { record, threadUrl };
}

export async function handleCourtModalInteraction(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  modal: ModalSubmitInteraction,
): Promise<boolean> {
  const id = modal.customId;
  if (id.startsWith('polity:assessment:modal:')) {
    const parts = id.split(':');
    await assessmentCorrectionSubmit(ctx, storage, modal, parts[3] ?? '', parts[4] ?? '');
    return true;
  }
  if (!id.startsWith('polity:court:modal:')) return false;
  const guildId = modal.guildId;
  const parts = id.split(':');
  const action = parts[3] ?? '';
  const targetGuild = parts[4] ?? '';
  if (!guildId) return true;
  if (targetGuild !== guildId) {
    await modal.reply({ content: '対象サーバーが一致しないため操作を拒否しました。', flags: MessageFlags.Ephemeral }).catch(() => {});
    return true;
  }

  if (action === 'review') {
    const subject = modal.fields.getTextInputValue('petition_subject').trim().slice(0, 120);
    const reason = modal.fields.getTextInputValue('petition_reason').trim().slice(0, 1500);
    if (!subject || !reason) {
      await modal.reply({ content: '対象と理由を両方入力してください。', flags: MessageFlags.Ephemeral });
      return true;
    }
    const now = ctx.now();
    prunePetitionCooldowns(now);
    lastPetitionByUser.set(`${guildId}:${modal.user.id}`, now);
    await modal.deferReply({ flags: MessageFlags.Ephemeral });

    const { record, threadUrl } = await submitAndAdjudicateCitizenPetition(ctx, storage, {
      guildId: guildId,
      petitionerUserId: modal.user.id,
      subject,
      reason,
      source: 'discord',
    });

    const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
    const courtUrl = !threadUrl && portal?.isConfigured?.() ? portal.courtUrl(guildId) : null;
    const linkButtons: ButtonBuilder[] = [];
    if (threadUrl) linkButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(threadUrl));
    else if (courtUrl) linkButtons.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('Web裁判所で見る').setURL(courtUrl));
    await modal.editReply({
      content: `**判決：${record.tagName}**\n${record.rulingSummary}`,
      ...(linkButtons.length > 0 ? { components: [new ActionRowBuilder<ButtonBuilder>().addComponents(...linkButtons)] } : {}),
    });
    return true;
  }

  if (action === 'appeal' || action === 'defense') {
    const caseId = parts.slice(5).join(':').trim();
    const defenseText = modal.fields.getTextInputValue('appeal_defense').trim().slice(0, 1800);
    if (!caseId || !defenseText) {
      await modal.reply({ content: '内容を入力してください。', ...(guildId ? { flags: MessageFlags.Ephemeral } : {}) });
      return true;
    }
    await modal.deferReply(guildId ? { flags: MessageFlags.Ephemeral } : {});
    const police = ctx.services.get<PoliceLawApi>('police');
    if (!police) {
      await modal.editReply({ content: 'いま受付できません。少し待ってから試してください。' });
      return true;
    }
    const expectedStatus = action === 'defense' ? 'awaiting_defense' : 'sanctioned';
    const current = queryUserOpenAppealableCases(storage, guildId, modal.user.id, ctx.now(), caseId, expectedStatus);
    if (!current.length) {
      await modal.editReply({ content: 'この案件はすでに受付を終了しています。' });
      return true;
    }
    const result = await police.submitPrivateDefense(caseId, modal.user.id, defenseText);
    if (!result) {
      await modal.editReply({ content: pendingTrialNotice(storage, caseId, modal.user.id) ?? 'この案件は対象外です（審理済み・期限切れ）。' });
      return true;
    }
    const verdictLabel = result.status === 'acquitted' ? '無罪（解除）' : result.warningOnly ? '注意のみ' : '有罪確定';
    const thRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
    const thUrl = thRef?.threadId ? `https://discord.com/channels/${encodeURIComponent(guildId)}/${encodeURIComponent(thRef.threadId)}` : null;
    await modal.editReply({
      content: `**判決：${verdictLabel}**\n${publicCaseNotice(result.ruleId, result.evidenceSummary, result.verdictReason ?? '').verdictReason}`.trim(),
      ...(thUrl
        ? {
            components: [
              new ActionRowBuilder<ButtonBuilder>().addComponents(
                new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel('裁判スレッドを見る').setURL(thUrl),
              ),
            ],
          }
        : {}),
    });
    return true;
  }

  return false;
}

/**
 * Handles brand-new Forum posts created directly by citizens inside `#裁判所` Forum
 * (so both the pinned `申立て` button workflow AND direct Forum posts work seamlessly).
 */
export async function handleDirectCourtForumPost(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  snap: {
    readonly id?: string;
    readonly guildId?: string;
    readonly channelId?: string;
    readonly authorId?: string;
    readonly authorIsBot?: boolean;
    readonly content?: string;
    readonly isThreadStarter?: boolean;
  },
): Promise<boolean> {
  if (!snap.guildId || !snap.channelId || !snap.authorId || snap.authorIsBot) return false;
  const courtChId = courtChannelIdFor();
  if (!courtChId) return false;
  const client = getReadyDiscordClient(ctx);
  if (!client) return false;

  // Fast O(1) cache filter so normal guild messages NEVER incur any REST call or AI cost.
  let ch = client.channels?.cache?.get?.(snap.channelId) ?? null;
  if (!ch && (snap.isThreadStarter || (snap.id && snap.id === snap.channelId))) {
    ch = await client.channels?.fetch?.(snap.channelId).catch(() => null);
  }
  if (!ch || !ch.isThread() || ch.parentId !== courtChId) return false;
  const thread = ch as ThreadChannel;

  if (
    storage.getLawKv('governance', `court_intake_tid:${thread.id}`) ||
    storage.getLawKv('governance', `court_petition_handled:${thread.id}`) ||
    storage.getLawKv('police', `police_court_thread_by_tid:${thread.id}`)
  ) {
    return false;
  }

  if (thread.ownerId && client.user?.id && thread.ownerId === client.user.id) return false;

  const content = String(snap.content ?? '').trim();
  const isStarterMsg = Boolean(snap.isThreadStarter) || (Boolean(snap.id) && snap.id === snap.channelId);
  if (content.length < 4) {
    if (isStarterMsg) {
      await thread
        .send({
          content: '申立て内容が短すぎるため受理できませんでした。対象と理由を具体的に続けて投稿してください。',
          allowedMentions: NO_MENTIONS,
        })
        .catch(() => {});
    }
    return false;
  }

  const now = ctx.now();
  prunePetitionCooldowns(now);
  const cdKey = `${snap.guildId}:${snap.authorId}`;
  const lastAt = lastPetitionByUser.get(cdKey) ?? 0;
  if (now - lastAt < PETITION_COOLDOWN_MS) {
    const remain = Math.ceil((PETITION_COOLDOWN_MS - (now - lastAt)) / 1000);
    await thread
      .send({
        content: `申立ては 5 分間隔で受け付けています（あと約 ${remain} 秒おいてから再度投稿するか、\`申立て\` 窓口のボタンをご利用ください）。`,
        allowedMentions: NO_MENTIONS,
      })
      .catch(() => {});
    return false;
  }

  storage.setLawKv('governance', `court_petition_handled:${thread.id}`, now, now);
  lastPetitionByUser.set(cdKey, now);

  const openCases = queryUserOpenAppealableCases(storage, snap.guildId, snap.authorId, now);
  const explicitCase = content.match(/case-\d+-[a-z0-9]+/i)?.[0];
  const looksLikeConstitutionalPetition = /違憲|憲法|第\d+条|条文|制度自体|ルール自体/.test(content);
  const matchedAppealCase =
    (explicitCase ? openCases.find((c) => c.case_id.toLowerCase() === explicitCase.toLowerCase()) : undefined) ??
    (openCases.length > 0 &&
    !looksLikeConstitutionalPetition &&
    /異議|無罪|解除|誤検知|処罰|処分|弁明|逮捕|刑務所/.test(content)
      ? openCases[0]
      : undefined);

  const forumCh = await client.channels?.fetch?.(courtChId).catch(() => null);
  const forum = forumCh && forumCh.type === ChannelType.GuildForum ? (forumCh as ForumChannel) : null;

  if (matchedAppealCase) {
    const police = ctx.services.get<PoliceLawApi>('police');
    if (police) {
      const result = await police.submitPrivateDefense(matchedAppealCase.case_id, snap.authorId, content);
      if (!result) {
        const content = pendingTrialNotice(storage, matchedAppealCase.case_id, snap.authorId)
          ?? 'この案件の受付状況を「自分の案件」で確認してください。';
        await thread.send({ content, allowedMentions: NO_MENTIONS }).catch(() => {});
        return true;
      }
      if (result) {
        const verdictLabel = result.status === 'acquitted' ? '違反なし（ロール解除・復元）' : result.warningOnly ? '注意のみ' : '有罪確定';
        if (forum && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
          const tags = resolveForumTagIds(forum, result.status === 'acquitted' ? ['責任なし', '取消'] : ['処分確定', '棄却']);
          if (tags.length > 0) await thread.setAppliedTags(tags).catch(() => {});
        }
        await thread
          .send({
            content: `**裁判判決: ${verdictLabel}**\n${publicCaseNotice(result.ruleId, result.evidenceSummary, result.verdictReason ?? '').verdictReason || '審理を完了しました。'}`,
            allowedMentions: NO_MENTIONS,
          })
          .catch(() => {});
        return true;
      }
    }
  }

  if (forum && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
    const pendingTags = resolveForumTagIds(forum, ['判断中', '回答待ち']);
    if (pendingTags.length > 0) await thread.setAppliedTags(pendingTags).catch(() => {});
  }

  const subject = (thread.name || content.slice(0, 60)).slice(0, 120);
  const ruling = await adjudicateCitizenConstitutionalPetition(ctx, {
    guildId: snap.guildId,
    subject,
    reason: content.slice(0, 1500),
  });
  const petitionId = `pet-${now}-${sha256Short(`${snap.authorId}:${thread.id}`, 6)}`;
  saveCitizenCourtPetition(ctx, storage, {
    petitionId,
    guildId: snap.guildId,
    petitionerUserId: snap.authorId,
    threadId: thread.id,
    subject,
    reason: content.slice(0, 1500),
    verdict: ruling.verdict,
    tagName: ruling.tagName,
    rulingSummary: ruling.summary,
    rulingNotes: ruling.notes,
    recommendedRemediationPaths: ruling.recommendedRemediationPaths,
    remediationPending: ruling.verdict === 'unconstitutional',
    createdAtMs: now,
  });
  const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
  if (portal?.isConfigured() && typeof portal.syncCourtPetitions === 'function') {
    const allPetitions = publicPetitions(storage, snap.guildId);
    void portal
      .syncCourtPetitions({
        guildId: snap.guildId,
        petitions: allPetitions.map((p) => ({
          petitionId: p.petitionId,
          petitionerUserId: p.petitionerUserId,
          subject: p.subject,
          reason: p.reason,
          verdict: p.verdict,
          tagName: p.tagName,
          summary: p.rulingSummary,
          notes: p.rulingNotes,
          remediationPaths: [...p.recommendedRemediationPaths],
          remediationPending: p.remediationPending,
          threadUrl: p.threadId
            ? `https://discord.com/channels/${encodeURIComponent(p.guildId)}/${encodeURIComponent(p.threadId)}`
            : null,
          createdAtMs: p.createdAtMs,
          updatedAtMs: now,
        })),
      })
      .catch(() => {});
  }
  ctx.host.auditAppend?.({
    eventType: 'court_petition_adjudicated',
    guildId: snap.guildId,
    payload: { petitionId, verdict: ruling.verdict, tagName: ruling.tagName, subject, threadId: thread.id },
  });

  if (forum && 'setAppliedTags' in thread && typeof thread.setAppliedTags === 'function') {
    const finalTags = resolveForumTagIds(forum, [ruling.tagName, '判断不能']);
    if (finalTags.length > 0) await thread.setAppliedTags(finalTags).catch(() => {});
  }
  const remediationNote =
    ruling.verdict === 'unconstitutional' ? '\n\n-# 次にルールを見直すときに、修正を検討します。' : '';
  await thread
    .send({
      content: `**判決：${ruling.tagName}**\n${ruling.summary}\n\n${ruling.notes}${remediationNote}`.slice(0, 1980),
      allowedMentions: NO_MENTIONS,
    })
    .catch(() => {});
  return true;
}
