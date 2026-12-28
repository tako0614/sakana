import { applicableStatutes, effectNotice, effectRule, lawAtEvent, statuteField } from '../conduct/effect.js';
import { resolveStatuteForRuleId } from '../conduct/index.js';
import { assessCharge, complaintRule, offenseField, type Offense, type PersonalReport } from '../conduct/complaints.js';
import { detentionReason, detentionFields, readRuleFile, reviewPrompt, ruleFileParameters } from '../conduct/procedure.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { caseContext, EVIDENCE_TOOLS, runPoliceReview } from './evidence.js';
import { readUserCaseHistory } from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, JAPAN_LAW_TOOLS } from '../shared/japan-law-tools.js';
import { parseJsonFromLlm } from '../shared/polity-utils.js';
import type { PoliceCase } from './api.js';

interface ReportAssessment {
  readonly statuteId?: string;
  readonly arrestNeeded: boolean;
  readonly arrestReason: string;
  readonly arrestRuleId?: string;
  readonly arrestCriterionIndex?: number;
  readonly arrestEvidence?: string;
  readonly severity: PoliceCase['severity'];
  readonly reason: string;
}

export interface InitialReportVerdict extends ReportAssessment {
  readonly offense?: Offense;
  readonly needsComplaint?: boolean;
  /** Legacy wire name: true means referral to trial, never a conviction. */
  readonly guilty: boolean | null;
}

function assessReport(args: Record<string, unknown>, refer: boolean, observedText = ''): ReportAssessment {
  const arrestCriterionIndex = Number.isSafeInteger(args.arrestCriterionIndex) ? Number(args.arrestCriterionIndex) : undefined;
  const arrestEvidence = typeof args.arrestEvidence === 'string' ? args.arrestEvidence.trim().slice(0, 300) : undefined;
  // A detention basis must belong to the same article as the proposed charge.
  const arrestRuleId = typeof args.arrestRuleId === 'string' ? args.arrestRuleId : undefined;
  const statuteId = typeof args.statuteId === 'string' ? resolveStatuteForRuleId(args.statuteId)?.id : undefined;
  const sameStatute = statuteId && arrestRuleId && resolveStatuteForRuleId(arrestRuleId)?.id === statuteId;
  const arrestReason = detentionReason(refer && sameStatute && args.arrestNeeded, arrestRuleId, arrestCriterionIndex, arrestEvidence, observedText);
  return {
    ...(statuteId ? { statuteId } : {}),
    severity: args.severity === 'low' || args.severity === 'high' ? args.severity : 'medium',
    arrestNeeded: Boolean(arrestReason),
    arrestReason,
    ...(arrestReason ? { arrestRuleId, arrestCriterionIndex, arrestEvidence } : {}),
    reason: typeof args.reason === 'string' ? args.reason.trim().slice(0, 400) : '',
  };
}

const SHARED_CASE_INVESTIGATION_TOOLS: readonly AiToolDefinition[] = [
  ...EVIDENCE_TOOLS,
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '対象ユーザーの過去案件・処分履歴を確認する。',
      parameters: { type: 'object', properties: { limit: { type: 'integer' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_rule_code',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  ...JAPAN_LAW_TOOLS,
];

/** Prosecution stage ONLY decides whether to indict and whether pre-trial arrest is strictly necessary (never sentences!). */
const PROSECUTION_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  ...SHARED_CASE_INVESTIGATION_TOOLS,
  {
    type: 'function',
    function: {
      name: 'indict_or_dismiss',
      description: '通報の審査結果を記録する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean', description: '裁判に送る場合は true、不問なら false。' },
          severity: { type: 'string', enum: ['low', 'medium', 'high'] },
          ...offenseField,
          statuteId: statuteField,
          ...detentionFields,
          reason: { type: 'string', description: '公開用の理由（該当条文と事実、120文字以内）' },
        },
        required: ['guilty', 'reason', 'offense', 'statuteId'],
      },
    },
  },
];

/** Independent Trial / Appeal Court ONLY decides guilt and proportional sanction (never arrests!). */
export const TRIAL_ADJUDICATION_TOOLS: readonly AiToolDefinition[] = [
  ...SHARED_CASE_INVESTIGATION_TOOLS,
  {
    type: 'function',
    function: {
      name: 'deliver_trial_verdict',
      description: '判決と、有罪の場合の処分を記録する。',
      parameters: {
        type: 'object',
        properties: {
          guilty: { type: 'boolean', description: '有罪なら true、無罪・処分取消なら false' },
          ...offenseField,
          statuteId: { type: 'string', description: '通報案件を有罪とする場合に適用する現行条文のID。' },
          exceptionalEvidence: { type: 'string', description: '通常上限を超える場合、対象者本人の対象投稿から根拠となる箇所を正確に引用。非公開。' },
          exceptionalReason: { type: 'string', description: '重大な危険が今後も続く根拠と、通常の制限では防げない理由。終身なら期限付きの隔離でも不十分な理由。個人情報を含めず公開用に記載。' },
          indefiniteBanRole: { type: 'boolean', description: '条文が認め、期限付きの隔離で重大な被害を防げない場合に限りtrue。DiscordのBANは行わない。' },
          durationMinutes: { type: 'integer', minimum: 0, description: '注意のみなら0。制限が必要なら、既に制限された時間を含む合計分数。' },
          reason: { type: 'string', description: '#裁判所 に公開される平易な日本語1〜2文（200文字以内）。「精査した結果」「〜相当と判断した」等の法曹調前置き禁止。該当ルール名（法令適用時は法令名・条番号）と事実、制限が必要な理由を書く。時間は別に表示される。' },
        },
        required: ['guilty', 'reason', 'offense'],
      },
    },
  },
];

/**
 * Review a report for referral and urgent detention. Only the trial determines a sentence.
 */
export async function adjudicateInitialReport(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly targetUserId: string;
    readonly evidenceSummary: string;
    readonly channelId?: string | null;
    readonly messageId?: string | null;
    readonly observedText?: string;
    readonly reportImages?: readonly string[];
    readonly mediaStatus?: string;
    readonly reportedAtMs?: number;
    readonly reportMessageId?: string;
    readonly reportNote?: string;
    readonly claim?: PersonalReport;
    readonly eligible?: boolean;
    readonly occurredAtMs?: number;
  },
): Promise<InitialReportVerdict> {
  if (!ctx.host.canonicalAi) {
    return {
      guilty: null,
      arrestNeeded: false,
      arrestReason: '',
      severity: 'medium',
      reason: '一次審査AIが未接続のため判断を保留しました。',
    };
  }
  try {
    const wrappedEvidence = wrapUntrustedData('REPORT_EVIDENCE', input.evidenceSummary, 1200);
    const wrappedContext = wrapUntrustedData(
      'PUBLIC_MESSAGE_CONTEXT',
      JSON.stringify(caseContext(ctx, input)),
      Infinity,
    );
    if (wrappedEvidence.analysis.flagged) {
      ctx.host.auditAppend?.({
        eventType: 'prompt_injection_flagged',
        guildId: input.guildId,
        payload: { source: 'police_initial_report', patterns: wrappedEvidence.analysis.matchedPatterns },
      });
    }

    const toInitialVerdict = (parsed: Record<string, unknown>): InitialReportVerdict | undefined => {
      if (typeof parsed.guilty !== 'boolean') return undefined;
      const charge = assessCharge(parsed, input.claim);
      if (charge.needsComplaint) {
        return { guilty: false, severity: 'low', arrestNeeded: false, arrestReason: '',
          needsComplaint: true, statuteId: charge.statuteId, reason: complaintRule.missing };
      }
      const assessment = assessReport(parsed, parsed.guilty && charge.mayDetain, input.observedText ?? '');
      if (!assessment.reason || (parsed.guilty && !charge.statuteId && !assessment.statuteId)) return undefined;
      return { ...assessment, ...(charge.statuteId ? { statuteId: charge.statuteId } : {}), guilty: parsed.guilty, ...(parsed.offense || charge.statuteId ? { offense: charge.offense } : {}) };
    };

    const outcome = await runPoliceReview<InitialReportVerdict>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'report_initial_adjudication',
      anchor: input.messageId,
      tools: PROSECUTION_ADJUDICATION_TOOLS,
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: [
        reviewPrompt('report', undefined, !!input.claim),
        input.eligible === false ? complaintRule.independentOnly : '',
        input.occurredAtMs ? '対象投稿の作成時刻　' + new Date(input.occurredAtMs).toISOString() + '\n' + effectNotice(storage) : '',
      ].filter(Boolean).join('\n'),
      reportImages: input.reportImages,
      userPrompt: `通報の一次確認\n${input.reportNote && input.reportNote.length > 300 ? wrapUntrustedData('REPORT_NOTE', input.reportNote, Infinity).block : ''}\n${input.mediaStatus ?? ''}\n${input.observedText ? wrapUntrustedData('REPORTED_POST', input.observedText, Infinity).block : ''}\n${input.channelId ? `\nチャンネルID: ${input.channelId}` : ''}${input.messageId ? `\n対象メッセージID: ${input.messageId}` : ''}\n通報内容:\n${wrappedEvidence.block}\n\n対象投稿IDに固定した公開前後文脈（返信元を含む。取得不能・対象なしの場合は明示。別投稿で代用しない）:\n${wrappedContext.block}`,
      decisionTools: ['indict_or_dismiss', 'issue_case_verdict'],
      executeTool: async (name, args) => {
        switch (name) {
          case 'get_user_case_history':
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, input.targetUserId, typeof args.limit === 'number' ? args.limit : 10, input.occurredAtMs)),
                4000,
              ).block,
            };
          case 'read_rule_code':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'indict_or_dismiss':
          case 'issue_case_verdict': {
            const v = toInitialVerdict(args);
            if (!v) return { output: { ok: false, error: 'guilty と reason が必要です。起訴する場合は該当する statuteId も指定してください。' } };
            return { output: { ok: true, recorded: true }, done: true, result: v };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
      onNoToolCalls: (text) => {
        const parsed = parseJsonFromLlm<Record<string, unknown>>(text);
        return parsed ? toInitialVerdict(parsed) : undefined;
      },
    });
    return (
      outcome.result ?? {
        guilty: null,
        arrestNeeded: false,
        arrestReason: '',
        severity: 'medium',
        reason: '一次審査の判定を取得できませんでした。',
      }
    );
  } catch (error) {
    ctx.log('warn', 'Initial report adjudication AI error', { error: String(error) });
    return {
      guilty: null,
      arrestNeeded: false,
      arrestReason: '',
      severity: 'medium',
      reason: '一次審査の通信エラーにより判断を保留しました。',
    };
  }
}

export interface ChannelReportCandidateMessage {
  readonly messageId: string;
  readonly authorId: string;
  readonly authorName: string;
  readonly content: string;
  readonly createdAtMs: number;
  readonly isReporter: boolean;
}

export interface ChannelReportFinding extends ReportAssessment {
  readonly offense: Offense;
  readonly messageId: string;
  readonly targetUserId: string;
}

export interface ChannelReportInvestigationResult {
  readonly needsComplaint?: boolean;
  readonly inapplicable?: boolean;
  readonly ok: boolean;
  readonly findings: readonly ChannelReportFinding[];
  readonly summary: string;
}

const MAX_CHANNEL_REPORT_FINDINGS = 3;

const CHANNEL_REPORT_TOOLS: readonly AiToolDefinition[] = [
  ...EVIDENCE_TOOLS,
  {
    type: 'function',
    function: {
      name: 'get_user_case_history',
      description: '候補ユーザーの直近の違反・処分履歴を確認する。',
      parameters: {
        type: 'object',
        properties: {
          userId: { type: 'string', description: '確認したい候補ユーザーの userId' },
          limit: { type: 'integer' },
        },
        required: ['userId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_rule_code',
      description: '現行の条文・手続・検知コード・解説を読む。',
      parameters: ruleFileParameters,
    },
  },
  ...JAPAN_LAW_TOOLS,
  {
    type: 'function',
    function: {
      name: 'report_violation',
      description: '対象の投稿を1件、裁判へ送る。',
      parameters: {
        type: 'object',
        properties: {
          messageId: { type: 'string', description: '直近ログに実在する違反メッセージの messageId（通報者自身のメッセージは指定不可）' },
          ...offenseField,
          statuteId: statuteField,
          ...detentionFields,
          severity: {
            type: 'string',
            enum: ['low', 'medium', 'high'],
            description: '事案の重大度目安（low / medium / high）',
          },
          reason: { type: 'string', description: '公開用の理由（該当条文と事実、120文字以内）' },
        },
        required: ['messageId', 'reason', 'offense', 'statuteId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'finish_investigation',
      description: 'チャンネル全体の審査を完了する。明白な違反が見当たらない場合は report_violation を呼ばずそのまま完了する。',
      parameters: {
        type: 'object',
        properties: {
          summary: { type: 'string', description: '一般メンバー向けの簡潔な結果要約（平易な日本語1文・80文字以内）' },
        },
        required: ['summary'],
      },
    },
  },
];

/**
 * Channel-wide primary adjudication agent for `@通報` reports posted WITHOUT a reply or user mention.
 * Reviews the channel's recent conversation holistically to identify real violators (or cleanly dismiss false alarms)
 * while deterministically blocking hallucinated messageIds or accidental self-incrimination of the reporter.
 */
export async function investigateChannelReport(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  input: {
    readonly guildId: string;
    readonly channelId: string;
    readonly reporterUserId: string;
    readonly reportMessageText: string;
    readonly candidates: readonly ChannelReportCandidateMessage[];
  },
): Promise<ChannelReportInvestigationResult> {
  if (!ctx.host.canonicalAi) {
    return { ok: false, findings: [], summary: '一次審査AIが未接続のため判断を保留しました。' };
  }

  const candidates = input.candidates.filter(c => applicableStatutes(storage,
    { messageId: c.messageId, occurredAtMs: c.createdAtMs }, ctx.now()).length);
  if (!candidates.some(c => !c.isReporter)) {
    return { ok: true, findings: [], summary: effectRule.declined, inapplicable: true };
  }
  const candidateById = new Map(candidates.map(c => [c.messageId, c]));
  const transcriptLines = candidates.map((c) => {
    const iso = new Date(c.createdAtMs).toISOString().slice(0, 19);
    const text = c.content.replace(/\s+/g, ' ').trim();
    const body = (text.slice(0, 500) || '（本文なし）') + (text.length > 500 ? '（抜粋。全文は read_message_context で取得）' : '');
    const roleTag = c.isReporter ? ' (通報者)' : '';
    return `[msgId=${c.messageId}] [userId=${c.authorId}${roleTag}] [${iso}] ${c.authorName}: ${body}`;
  });

  const wrappedMemo = wrapUntrustedData('REPORT_MEMO', input.reportMessageText, Infinity);
  const wrappedLog = wrapUntrustedData('CHANNEL_RECENT_LOG', transcriptLines.join('\n'), Infinity);
  if (wrappedMemo.analysis.flagged || wrappedLog.analysis.flagged) {
    ctx.host.auditAppend?.({
      eventType: 'prompt_injection_flagged',
      guildId: input.guildId,
      payload: {
        source: 'police_channel_report',
        patterns: [...new Set([...wrappedMemo.analysis.matchedPatterns, ...wrappedLog.analysis.matchedPatterns])],
      },
    });
  }

  const findings: ChannelReportFinding[] = [];
  let needsComplaint = false;
  let inapplicable = false;
  const seenTargets = new Set<string>();

  try {
    const outcome = await runPoliceReview<string>({
      ctx,
      guildId: input.guildId,
      domain: 'police',
      role: 'report_channel_adjudication',
      tools: CHANNEL_REPORT_TOOLS,
      decisionTools: ['report_violation', 'finish_investigation'],
      maxTurns: 12,
      maxOutputTokens: 2400,
      maxToolOutputChars: 6000,
      systemPrompt: [reviewPrompt('channel'), complaintRule.independentOnly, effectNotice(storage)].join('\n'),
      userPrompt: `チャンネルID: ${input.channelId}\n通報者メッセージ:\n${wrappedMemo.block}\n\n直近のチャンネル会話（古い順・${candidates.length}件）:\n${wrappedLog.block}`,
      executeTool: async (name, args) => {
        switch (name) {
          case 'get_user_case_history': {
            const uid = typeof args.userId === 'string' ? args.userId.trim() : '';
            if (!uid) return { output: { ok: false, error: 'userId が必要です。' } };
            return {
              output: wrapUntrustedData(
                'USER_CASE_HISTORY',
                JSON.stringify(readUserCaseHistory(storage, input.guildId, uid, typeof args.limit === 'number' ? args.limit : 10, Math.min(...candidates.map(c => c.createdAtMs)))),
                4000,
              ).block,
            };
          }
          case 'read_rule_code':
            return { output: readRuleFile(ctx.host.repoDir, args) };
          case 'report_violation': {
            if (findings.length >= MAX_CHANNEL_REPORT_FINDINGS) {
              return { output: { ok: false, error: `1回の通報で認定できる上限（${MAX_CHANNEL_REPORT_FINDINGS}名）に達しました。finish_investigation を呼んでください。` } };
            }
            const msgId = typeof args.messageId === 'string' ? args.messageId.trim() : '';
            const candidate = candidateById.get(msgId);
            if (!candidate) {
              return { output: { ok: false, error: '直近ログに実在する messageId のみ指定できます。' } };
            }
            if (candidate.isReporter || candidate.authorId === input.reporterUserId) {
              return { output: { ok: false, error: '通報者本人を対象として認定することはできません。' } };
            }
            if (seenTargets.has(candidate.authorId)) {
              return { output: { ok: false, error: '同一ユーザーはすでに認定済みです。' } };
            }
            const charge = assessCharge(args);
            const assessment = assessReport(args, charge.mayDetain, candidate.content);
            const rule = charge.statuteId ?? assessment.statuteId;
            if (!rule) return { output: { ok: false, error: '対象行為に該当する statuteId を指定してください。' } };
            if (!lawAtEvent(storage, { messageId: msgId, occurredAtMs: candidate.createdAtMs }, rule, ctx.now())) {
              inapplicable = true;
              return { output: { ok: false, error: effectRule.declined } };
            }
            if (charge.needsComplaint) {
              needsComplaint = true;
              return { output: { ok: false, error: complaintRule.separate } };
            }
            if (!assessment.reason) return { output: { ok: false, error: '根拠を記載してください。' } };
            seenTargets.add(candidate.authorId);
            findings.push({ messageId: candidate.messageId, targetUserId: candidate.authorId, offense: charge.offense, ...assessment });
            return { output: { ok: true, recorded: true, targetUserId: candidate.authorId, arrestNeeded: assessment.arrestNeeded } };
          }
          case 'finish_investigation': {
            const summary = typeof args.summary === 'string' && args.summary.trim() ? args.summary.trim().slice(0, 300) : '審査を完了しました。';
            return { output: { ok: true }, done: true, result: summary };
          }
          default:
            if (isJapanLawToolName(name)) {
              return { output: await executeJapanLawTool(ctx, name, args) };
            }
            return { output: { ok: false, error: `Unknown tool: ${name}` } };
        }
      },
    });
    if (!outcome.finishedByTool && findings.length === 0) {
      return { ok: false, findings: [], summary: '一次審査の判定を取得できませんでした。' };
    }
    return {
      ok: true,
      findings,
      ...(needsComplaint ? { needsComplaint: true } : {}),
      ...(inapplicable ? { inapplicable: true } : {}),
      summary: outcome.result ?? `違反 ${findings.length}件を認定しました。`,
    };
  } catch (error) {
    ctx.log('warn', 'Channel report investigation AI error', { error: String(error) });
    return { ok: false, findings: [], summary: '一次審査の通信エラーにより判断を保留しました。' };
  }
}
