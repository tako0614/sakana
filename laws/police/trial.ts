import { applicableStatutes, effectNotice, effectRule, timingForCase } from '../conduct/effect.js';
import { caseCharge, complaintRule, judgmentBasis } from '../conduct/complaints.js';
import { claimTrial, dueTrials } from './trial-state.js';
import { readRuleFile, reviewPrompt } from '../conduct/procedure.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import { caseContext, runPoliceReview } from './evidence.js';
import { getReadyDiscordClient, isPublicTextChannel } from '../shared/discord.js';
import { resolveCourtChannelId, resolveInternalChannelId } from '../../config.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import { describeReportMedia, readReportMedia, REPORT_MEDIA_MARKER } from '../../host/physics/report-media.js';
import { readUserCaseHistory } from '../shared/investigate-tools.js';
import { executeJapanLawTool, isJapanLawToolName, verifiedArticleCitations } from '../shared/japan-law-tools.js';
import { formatRuleNameJa, safeJsonParse } from '../shared/polity-utils.js';
import type { PoliceCase } from './api.js';
import { syncPoliceCaseCourtThread } from './court-channel.js';
import { resolveConfiguredSanctionRoleId } from './roles-sync.js';
import { decideSentence, REPEAT_DAYS, REPEAT_WINDOW_MS } from '../conduct/penalties.js';
import { computeEscalatedSanction, INITIAL_SERVER_STATUTES, resolveStatuteForRuleId } from '../conduct/index.js';
import { TRIAL_ADJUDICATION_TOOLS } from './investigation.js';
import { syncPoliceCaseToWeb, notifyExceptionalDecision } from './case-notifications.js';
import { applyPoliceSanction, endPoliceSanction, flushRelease, revokePoliceSanction } from './sanctions.js';


// Recheck visibility and ownership at trial. The report is not a permanent
// grant to retrieve content from a channel that has since become private.
async function readTrialMedia(ctx: LawExecutionContext, guildId: string, channelId: string, messageId: string, userId: string, filedAtMs: number) {
  const client = getReadyDiscordClient(ctx);
  if (!client) return null;
  const channel = await client.channels.fetch(channelId).catch(() => null);
  if (!channel || channel.isDMBased() || channel.id !== channelId || channel.guildId !== guildId ||
      !channel.isTextBased() || !isPublicTextChannel(channel, channel.guild)) return null;
  const excluded = [resolveCourtChannelId(), resolveInternalChannelId()].filter(Boolean);
  if (excluded.includes(channel.id) || (channel.parentId && excluded.includes(channel.parentId))) return null;
  const message = await channel.messages.fetch({ message: messageId, force: true }).catch(() => null);
  if (!message || message.id !== messageId || message.channelId !== channelId || message.guildId !== guildId ||
      message.author.bot || message.author.id !== userId || (message.editedTimestamp ?? 0) > filedAtMs) return null;
  const media = await readReportMedia(message, INITIAL_CONSTITUTION.canonicalLawModel.provider === 'openai');
  if (media.incomplete) ctx.log('warn', 'Report media incomplete', {
    stage: 'trial', images: media.images.length, failures: media.failureCodes,
  });
  return media;
}

export async function runDueDefaultTrials(ctx: LawExecutionContext | null, storage: PolityStorage): Promise<number> {
  if (!ctx || typeof ctx.host.canonicalAi !== 'function') return 0;
  let completed = 0;
  for (const r of dueTrials(storage, ctx.now())) {
    if (await runCaseTrialAdjudication(ctx, storage, r.case_id, r.target_user_id, null)) completed++;
  }
  return completed;
}

async function runCaseTrialAdjudication(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  submission: string | null,
): Promise<PoliceCase | null> {
  const options = claimTrial(storage, caseId, userId, submission, ctx.now());
  if (!options) return null;
  const { row, wasPreTrial } = options;
  // Publish diagnostics only with the winning trial's existing audit event.
  let reviewMetrics: Record<string, number | string> | undefined;
  const returnPendingForRetry = (): null => {
    if (options.defer(ctx.now())) syncPoliceCaseToWeb(ctx, storage, caseId);
    return null;
  };

  const previous = safeJsonParse<Record<string, unknown>>(row.verdict_json ?? '{}', {}) ?? {};
  const charge = caseCharge(row, previous);
  const { complaint } = charge;
  let offense = charge.offense;
  let caseStatute = resolveStatuteForRuleId(charge.ruleId);
  let timing = timingForCase(storage, row, previous, charge.ruleId);
  const incidentAt = timing?.occurredAtMs ?? 0;
  const context = caseContext(ctx, {
    guildId: String(row.guild_id), channelId: row.channel_id ? String(row.channel_id) : null,
    messageId: row.message_id ? String(row.message_id) : null,
    targetUserId: userId, reportedAtMs: row.created_at_ms,
  });
  const guildIdStr = String(row.guild_id);
  const caseChannelId = row.channel_id ? String(row.channel_id) : null;
  const caseMessageId = row.message_id ? String(row.message_id) : null;
  const hadMedia = row.rule_id === 'police/member-report' && row.evidence_summary.startsWith(REPORT_MEDIA_MARKER);
  const media = timing && !charge.needsComplaint && hadMedia && caseChannelId && caseMessageId
    ? await readTrialMedia(ctx, guildIdStr, caseChannelId, caseMessageId, userId, row.created_at_ms).catch(() => null) : null;
  const verifiedAnchor = context.messages.find(m => m.isAnchor && m.authorId === userId &&
    (!row.channel_id || m.channelId === row.channel_id) && typeof m.content === 'string' && m.content.trim());
  let status: PoliceCase['status'] = 'acquitted';
  let reason = wasPreTrial
    ? '違反は認められず、無罪としました。'
    : '異議申し立てを認め、処分を取り消しました。';
  let recommendedDurationMinutes = 0;
  let indefiniteBanRole = false;
  let exceptional: { evidence: string; reason: string; messageId: string } | undefined;
  // A previous ruling must predate this incident. Unrelated rules, pending cases
  // and judgments that came later cannot turn the incident into a repeat.
  const history = storage.polityDb.prepare(
    `SELECT rule_id, message_id, created_at_ms,
       CASE WHEN json_valid(verdict_json) THEN json_extract(verdict_json, '$.occurredAtMs') END AS occurredAtMs,
       CASE WHEN json_valid(verdict_json) THEN json_extract(verdict_json, '$.statuteId') END AS statute_id
     FROM law_cases WHERE guild_id = ? AND target_user_id = ? AND status = 'sanctioned'
       AND COALESCE(CASE WHEN json_valid(verdict_json) THEN json_extract(verdict_json, '$.trialPending') END, 0) = 0
       AND updated_at_ms >= ? AND updated_at_ms < ? AND case_id != ?`,
  ).all(row.guild_id, userId, incidentAt - REPEAT_WINDOW_MS, incidentAt, caseId) as
    Array<{ rule_id: string; statute_id: string | null; message_id: string | null; created_at_ms: number; occurredAtMs: number | null }>;
  const eligible = applicableStatutes(storage, { occurredAtMs: incidentAt }, row.created_at_ms);
  const candidates = caseStatute ? [caseStatute] : INITIAL_SERVER_STATUTES.filter(law => eligible.some(e => e.statuteId === law.id));
  const plans = new Map(candidates.map(law => {
    const prior = history.filter(h => resolveStatuteForRuleId(h.statute_id ?? h.rule_id)?.id === law.id &&
      timingForCase(storage, h, h, law.id)).length;
    return [law.id, computeEscalatedSanction(row.severity, prior, law.id)] as const;
  }));

  const arrestRoleId = resolveConfiguredSanctionRoleId('arrest');
  const existingCaseSanctions = storage.polityDb
    .prepare(
      `SELECT sanction_id, role_id, expires_at_ms, created_at_ms, status
       FROM law_sanctions
       WHERE case_id = ? AND status IN ('active', 'expired')
       ORDER BY CASE WHEN status = 'active' THEN 0 ELSE 1 END ASC, created_at_ms DESC`,
    )
    .all(caseId) as Array<{
    sanction_id: string;
    role_id: string | null;
    expires_at_ms: number;
    created_at_ms: number;
    status: string;
  }>;

  // Separate pre-trial `逮捕` detention rows from post-trial sentence rows (`刑務所` / `終身刑`).
  const arrestDetentionRow =
    existingCaseSanctions.find((s) => Boolean(arrestRoleId && s.role_id === arrestRoleId)) ?? null;
  const postTrialSentenceSanction =
    !wasPreTrial
      ? existingCaseSanctions.find((s) => !(arrestRoleId && s.role_id === arrestRoleId)) ?? null
      : null;

  // Prohibition of reformatio in peius (不利益変更の禁止) applies strictly to post-conviction appeals!
  const origWasIndefinite = postTrialSentenceSanction ? Number(postTrialSentenceSanction.expires_at_ms) === 0 : false;
  const origExpiresAtMs = postTrialSentenceSanction && !origWasIndefinite
    ? postTrialSentenceSanction.expires_at_ms : null;
  // The sentence row only records the balance after the initial detention credit.
  // Compare total minutes with total minutes, then deduct the actual time served once.
  const detentionCredit = (at: number) => arrestDetentionRow
    ? Math.max(0, Math.min(at, arrestDetentionRow.expires_at_ms || at) - arrestDetentionRow.created_at_ms) : 0;
  const origDurationMinutes = postTrialSentenceSanction && origExpiresAtMs !== null
    ? Math.ceil((origExpiresAtMs - postTrialSentenceSanction.created_at_ms +
        detentionCredit(postTrialSentenceSanction.created_at_ms)) / 60_000)
    : null;

  if (!timing) {
    reason = effectRule.dismissal;
  } else if (charge.needsComplaint) {
    reason = complaintRule.dismissal;
  } else if (row.message_id && (context.status !== 'unavailable' || hadMedia) &&
      !verifiedAnchor && !media?.images.length &&
      !(row.severity === 'high' && typeof previous.observedPost === 'string' && previous.observedPost.trim())) {
    // Neither the anchored text nor attached evidence is currently verifiable.
    // A stored summary or either party's account cannot substitute for evidence.
    reason = '対象投稿を確認できなかったため、証拠未確認として無罪としました。';
  } else if (typeof ctx.host.canonicalAi === 'function') {
    try {
      const wrappedEvidence = wrapUntrustedData('REPORT_EVIDENCE', String(row.evidence_summary ?? ''), 1000);
      if (wrappedEvidence.analysis.flagged) {
        ctx.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId: String(row.guild_id),
          payload: { source: 'police_report_evidence', caseId, patterns: wrappedEvidence.analysis.matchedPatterns },
        });
      }
      const wrappedDefense =
        options.defenseText !== null ? wrapUntrustedData('APPEAL_STATEMENT', options.defenseText, 2000) : null;
      if (wrappedDefense?.analysis.flagged) {
        ctx.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId: String(row.guild_id),
          payload: { source: 'police_appeal_statement', caseId, patterns: wrappedDefense.analysis.matchedPatterns },
        });
      }

      const citations = new Set<string>();
      const anchor = verifiedAnchor;
      let observed = '';
      if (caseMessageId && row.severity === 'high') {
        if (anchor && anchor.authorId === userId && anchor.channelId === row.channel_id && typeof anchor.content === 'string') {
          observed = anchor.content;
        } else if (!anchor) {
          try {
            const meta = JSON.parse(row.verdict_json ?? '{}');
            const saved = meta.observedPost ?? meta.exceptional?.evidence;
            if (typeof saved === 'string') observed = saved;
          } catch { /* No verified source for an exceptional sanction. */ }
        }
      }
      const wrappedContext = wrapUntrustedData(
        'PUBLIC_MESSAGE_CONTEXT',
        JSON.stringify(context),
        Infinity,
      );

      let verdictCount = 0;
      const outcome = await runPoliceReview<Record<string, unknown>>({
        ctx,
        guildId: guildIdStr,
        domain: 'police',
        role: 'case_adjudication',
        anchor: caseMessageId,
        recordMetrics: metrics => { reviewMetrics = metrics; },
        reportImages: media?.images,
        tools: TRIAL_ADJUDICATION_TOOLS,
        decisionTools: ['deliver_trial_verdict', 'issue_case_verdict'],
        maxTurns: 12,
        maxOutputTokens: 2400,
        maxToolOutputChars: 16_000,
        systemPrompt: reviewPrompt(wasPreTrial ? 'trial' : 'appeal', caseStatute ?? undefined, !!complaint),
        userPrompt: [
          '対象行為の時刻　' + new Date(incidentAt).toISOString(),
          effectNotice(storage),
          `手続種別: ${wasPreTrial ? (options.isDefaultTrial ? '一審（欠席裁判）' : '一審裁判') : '控訴・再審'}`,
          `ルール: ${formatRuleNameJa(String(row.rule_id))}`,
          `重大度: ${String(row.severity)}`,
          ...Array.from(plans, ([id, plan]) =>
            `${id}　直近${REPEAT_DAYS}日に同じ条文で確定した違反${plan.strike - 1}件。目安${plan.durationMs / 60_000}分、通常上限${plan.maxMinutes}分。注意のみも可。`),
          observed && (wasPreTrial || origWasIndefinite || (origDurationMinutes ?? 0) > 0)
            ? '条文の例外に該当する場合だけ長期制限を検討。対象投稿の引用と継続する危険の理由が必要。終身は有期で防げない場合に限る。'
            : 'この案件では通常の上限を超える制限は選べません。',
          !anchor && observed ? wrapUntrustedData('SAVED_TARGET_POST', observed, 4000).block : '',
          wasPreTrial
            ? `裁判前の仮拘束（逮捕）: ${arrestDetentionRow ? (arrestDetentionRow.status === 'active' && arrestDetentionRow.expires_at_ms > ctx.now() ? 'あり（逮捕ロール適用中）' : 'あり（解除済み）') : 'なし（在宅起訴）'}`
            : postTrialSentenceSanction
              ? `原判決: ${origWasIndefinite ? '終身刑（無期限）' : `参加制限 合計${origDurationMinutes}分`}`
              : '',
          caseChannelId ? `チャンネルID: ${caseChannelId}` : '',
          caseMessageId ? `対象メッセージID: ${caseMessageId}` : '',
          hadMedia ? (media?.images.length ? describeReportMedia(media) : '現在は対象画像を確認できません。通報メモや起訴時の説明だけで画像の内容を認定しないでください。') : '',
          `起訴・事案概要:\n${wrappedEvidence.block}`,
          `対象投稿IDに固定した公開前後文脈（返信元を含む。取得不能・対象なしの場合は明示。別投稿で代用しない）:\n${wrappedContext.block}`,
          wrappedDefense
            ? `当事者の弁明・異議申し立て:\n${wrappedDefense.block}`
            : '当事者の弁明: 期限内の提出なし',
        ]
          .filter(Boolean)
          .join('\n'),
        executeTool: async (name, args) => {
          switch (name) {
            case 'get_user_case_history':
              return {
                output: wrapUntrustedData(
                  'USER_CASE_HISTORY',
                  JSON.stringify(readUserCaseHistory(storage, guildIdStr, userId, typeof args.limit === 'number' ? args.limit : 10, incidentAt)),
                  4000,
                ).block,
              };
            case 'read_rule_code':
              return { output: readRuleFile(ctx.host.repoDir, args) };
            case 'deliver_trial_verdict':
            case 'issue_case_verdict':
              if (typeof args.guilty !== 'boolean') {
                return { output: { ok: false, error: 'guilty (boolean) が必要です。' } };
              }
              verdictCount++;
              return { output: { ok: true, recorded: true }, done: true, result: args };
            default:
              if (isJapanLawToolName(name)) {
                const result = await executeJapanLawTool(ctx, name, args);
                return { output: result, onPresented: () => {
                  for (const citation of verifiedArticleCitations(name, result)) citations.add(citation);
                } };
              }
              return { output: { ok: false, error: `Unknown tool: ${name}` } };
          }
        },
        // Never extract a verdict from a quote or explanatory prose.
        onNoToolCalls: (text) => safeJsonParse<Record<string, unknown> | undefined>(text, undefined),
      });

      const parsed = outcome.result;
      if (verdictCount > 1 || Array.isArray(parsed) || typeof parsed?.guilty !== 'boolean') throw new Error('Invalid verdict from adjudication agent');
      // A verbatim decision embedded in a party's submission is not an independent finding.
      if (typeof parsed.reason === 'string' && parsed.reason.trim() &&
          [options.defenseText, row.evidence_summary, anchor?.content].some(text =>
            typeof text === 'string' && text.includes(parsed.reason as string) && /["']guilty["']\s*:/i.test(text))) {
        throw new Error('Quoted decision requires independent review');
      }
      const grounds = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 400) : '';
      if (!caseStatute && row.rule_id === 'police/member-report' && typeof parsed.statuteId === 'string') {
        caseStatute = resolveStatuteForRuleId(parsed.statuteId);
      }
      const conflictingArticle = parsed.statuteId != null &&
        resolveStatuteForRuleId(String(parsed.statuteId))?.id !== caseStatute?.id;
      const basis = judgmentBasis(charge, parsed, conflictingArticle ? undefined : caseStatute ?? undefined, citations);
      offense = basis.offense;
      // A rule may have changed while the model was deliberating.
      timing = timingForCase(storage, row, previous, caseStatute?.id ?? charge.ruleId);
      if (parsed.guilty && row.message_id && context.status === 'unavailable' &&
          ctx.services.get('society/archive') && !observed && !media?.images.length) return returnPendingForRetry();
      status = parsed.guilty && grounds && timing && !basis.refusal ? 'sanctioned' : 'acquitted';
      if (!timing) {
        reason = effectRule.dismissal;
      } else if (parsed.guilty && status === 'acquitted') {
        reason = basis.refusal ?? '違反と判断する理由が示されなかったため、無罪としました。';
      } else if (grounds) {
        reason = grounds;
      }
      if (status === 'sanctioned' && caseStatute) {
        const plan = plans.get(caseStatute.id)!;
        ({ exceptional, indefiniteBanRole, recommendedDurationMinutes } = decideSentence(plan, parsed, {
          observed, caseMessageId, wasPreTrial, origWasIndefinite, origDurationMinutes,
        }));
        const sources = basis.articles.slice(0, 3).join('、').slice(0, 120);
        const reference = sources ? `（参照条文　${sources}）` : '';
        const explanation = exceptional ? `\n${indefiniteBanRole ? '終身隔離' : '長期制限'}の理由　${exceptional.reason}` : '';
        reason = grounds.slice(0, 400 - reference.length - explanation.length) + reference + explanation;
      }
    } catch (error) {
      ctx.log('warn', 'Trial adjudication incomplete; preserving case for retry', {
        caseId,
        isDefaultTrial: options.isDefaultTrial,
        error: String(error),
      });
      return returnPendingForRetry();
    }
  } else {
    return returnPendingForRetry();
  }

  const now = ctx.now();
  const warningOnly = status === 'sanctioned' && !indefiniteBanRole && recommendedDurationMinutes === 0;
  if (warningOnly) reason = `注意のみ（追加の制限なし）。${reason}`;
  const servedAfterVerdict = postTrialSentenceSanction
    ? Math.max(0, Math.min(now, origExpiresAtMs ?? now) - postTrialSentenceSanction.created_at_ms) : 0;
  const credit = detentionCredit(postTrialSentenceSanction?.created_at_ms ?? now) + servedAfterVerdict;
  const effectiveFiniteDurationMs = Math.max(0, Math.min(
    recommendedDurationMinutes * 60_000 - credit,
    origExpiresAtMs === null ? Infinity : origExpiresAtMs - now,
  ));
  const timeServedRelease = recommendedDurationMinutes > 0 && effectiveFiniteDurationMs === 0;

  const persistedDefense = options.defenseText;
  if (!options.finish(status, {
    status, appealed: !wasPreTrial, trialCompleted: true, statuteId: caseStatute?.id,
    ...(timing ?? { occurredAtMs: previous.occurredAtMs, appliedLaw: previous.appliedLaw, enactment: previous.enactment }),
    offense, ...(complaint ? { complaint } : {}),
    defaultTrial: options.isDefaultTrial, arrested: Boolean(arrestDetentionRow),
    timeServedRelease, reason, recommendedDurationMinutes, warningOnly, indefiniteBanRole, exceptional,
  }, now)) return null;

  let enforcement: string | undefined;
  if (status === 'acquitted') {
    const activeSanctions = storage.polityDb
      .prepare(`SELECT sanction_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string }>;
    for (const s of activeSanctions) {
      await revokePoliceSanction(
        ctx,
        storage,
        s.sanction_id,
        wasPreTrial ? `Case ${caseId} acquitted at trial` : `Case ${caseId} acquitted on appeal`,
      );
    }
  } else if (status === 'sanctioned') {
    // End any pre-trial `逮捕` or superseded sanction rows for this case before executing the final sentence.
    const priorForCase = storage.polityDb
      .prepare(`SELECT sanction_id FROM law_sanctions WHERE case_id = ? AND status = 'active'`)
      .all(caseId) as Array<{ sanction_id: string }>;
    const ended = priorForCase.map(old => endPoliceSanction(storage, old.sanction_id, 'expired', now));

    const replacement = indefiniteBanRole || effectiveFiniteDurationMs > 0
      ? await applyPoliceSanction(ctx, storage, {
          guildId: row.guild_id, caseId, targetUserId: userId, kind: 'role',
          sanctionTier: indefiniteBanRole ? 'ban' : 'mute', indefinite: indefiniteBanRole,
          durationMs: effectiveFiniteDurationMs, reason,
        }, indefiniteBanRole ? undefined : now + effectiveFiniteDurationMs)
      : null;
    enforcement = replacement?.status;
    for (const old of ended) {
      if (old) await flushRelease(ctx, storage, old.key, '判決に合わせて制限を更新');
    }
  }

  if (!options.isFinal()) return null;
  ctx.host.auditAppend?.({
    eventType: 'rule_case_adjudicated',
    guildId: String(row.guild_id),
    payload: {
      caseId,
      status,
      wasPreTrial,
      ...(reviewMetrics ? { investigation: reviewMetrics } : {}),
      isDefaultTrial: options.isDefaultTrial,
      recommendedDurationMinutes,
      warningOnly, indefiniteBanRole, enforcement: enforcement ?? null,
      timeServedRelease,
    },
  });
  syncPoliceCaseToWeb(ctx, storage, caseId);

  const adjudicatedCase: PoliceCase = {
    caseId,
    guildId: String(row.guild_id),
    ruleId: String(row.rule_id),
    targetUserId: userId,
    channelId: row.channel_id ? String(row.channel_id) : null,
    messageId: row.message_id ? String(row.message_id) : null,
    status,
    severity: String(row.severity) as PoliceCase['severity'],
    evidenceSummary: String(row.evidence_summary),
    defenseText: persistedDefense ?? (row.defense_text ? String(row.defense_text) : null),
    verdictReason: reason,
    warningOnly,
  };
  const threadUrl = await syncPoliceCaseCourtThread(ctx, storage, adjudicatedCase, {
    appealed: !wasPreTrial,
    trialCompleted: true,
    defaultTrial: options.isDefaultTrial,
    arrested: Boolean(arrestDetentionRow),
    timeServedRelease,
    recommendedIndefinite: indefiniteBanRole,
    recommendedDurationMinutes:
      effectiveFiniteDurationMs > 0
        ? Math.max(1, Math.round(effectiveFiniteDurationMs / 60_000))
        : recommendedDurationMinutes,
  });

  if (exceptional && enforcement && enforcement !== 'expired' && options.isFinal()) {
    await notifyExceptionalDecision(ctx, adjudicatedCase, threadUrl, enforcement === 'active');
  }
  return adjudicatedCase;
}

export async function adjudicatePrivateDefense(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  caseId: string,
  userId: string,
  defenseText: string,
): Promise<PoliceCase | null> {
  return runCaseTrialAdjudication(ctx, storage, caseId, userId, defenseText);
}
