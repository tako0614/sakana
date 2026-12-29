import { resolveInternalChannelId } from '../../config.js';
import { getReadyDiscordClient, NO_MENTIONS } from '../shared/discord.js';
import type { PoliceCase } from './api.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { WebPortalSyncApi } from '../society/web-portal/api.js';
import { resolveStatuteForRuleId } from '../conduct/index.js';
import { inferSanctionTier } from './roles-sync.js';

export function verdictMetadata(raw: unknown): Record<string, unknown> {
  try {
    const data = JSON.parse(String(raw ?? '{}'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

// Generated explanations can quote a report or a removed post. Withhold the
// whole explanation on a match, since masking one substring can leave context.
function safeExplanation(reason: string, sources: string[]): boolean {
  const normalize = (text: string) => text.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '').toLowerCase();
  const text = normalize(reason.slice(0, 500));
  if (/[「」『』“”"@<>`]|https?:|www\.|discord\.gg|通報(?:者|メモ|内容)|対象(?:発言|投稿):/u.test(text)
    || /本名|住所|勤務先|〒|(?:\d[-‐ー.()]*){7}|[a-z0-9_-]{20,}/u.test(text)
    || /(?:東京都|北海道|大阪府|京都府|.{2,3}県).{1,12}[市区町村].{1,16}\d/u.test(text)) return false;
  for (const source of sources) {
    const value = normalize(source);
    if (!value) continue;
    if (text.includes(value) || value.includes(text)) return false;
    for (let i = 0; i + 6 <= text.length; i++) {
      if (value.includes(text.slice(i, i + 6))) return false;
    }
  }
  return true;
}

export function publicCaseNotice(ruleId: string, evidence = '', reason: string, meta: Record<string, unknown> = {}) {
  const statute = resolveStatuteForRuleId(ruleId)
    ?? (typeof meta.statuteId === 'string' ? resolveStatuteForRuleId(meta.statuteId) : null)
    ?? (typeof meta.arrestRuleId === 'string' ? resolveStatuteForRuleId(meta.arrestRuleId) : null);
  const label = statute ? `第${statute.articleNo}条　${statute.title}` : 'サーバールールに関する案件';
  const evidenceSummary = `${label}。投稿の原文と通報内容は公開しません。`;
  const exceptional = meta.exceptional as { evidence?: unknown } | undefined;
  // Patrol stores the generated grounds before the post. Compare with the
  // post and reporter text, avoiding a match against the grounds themselves.
  const original = reason && evidence.startsWith(reason + '\n') && !reason.startsWith('対象発言:')
    && /^(?:検知シグナル: [^\n]*\n)?対象発言: /u.test(evidence.slice(reason.length + 1))
    ? evidence.slice(reason.length + 1) : evidence;
  const sources = [
    ...original.split(/\n|対象発言[:：]|通報メモ(?:（チャンネル全体捜査）)?[:：]/u),
    meta.observedPost, meta.arrestEvidence, exceptional?.evidence,
  ].filter((item): item is string => typeof item === 'string' && !!item.trim());
  const policy = statute?.sanctionGuideline;
  const extra = meta.indefiniteBanRole === true ? policy?.exceptional?.indefiniteWhen
    : exceptional ? policy?.exceptional?.when : undefined;
  const fallback = [
    '証拠に関わる詳細は非公開です。', policy?.guidance,
    extra ? `特別な制限の基準　${extra}。` : '',
  ].filter(Boolean).join('\n');
  const verdictReason = !reason ? '' : evidence.trim() && safeExplanation(reason, sources) ? reason.slice(0, 500) : fallback;
  return { label, evidenceSummary, verdictReason };
}

// Only a Discord source reference is sent to the authenticated owner's Web view.
export function webCaseSource(row: Record<string, unknown>, notice: string) {
  const ids = [row.guild_id, row.channel_id, row.message_id];
  return ids.every(id => typeof id === 'string' && /^\d{16,20}$/.test(id))
    ? notice + '\nhttps://discord.com/channels/' + ids.join('/') : notice;
}

export function syncPoliceCaseToWeb(ctx: LawExecutionContext | null, storage: PolityStorage, caseId: string): void {
  const portal = ctx?.services.get<WebPortalSyncApi>('society/web-portal');
  if (!portal?.isConfigured() || typeof portal.syncPoliceCase !== 'function') return;
  const row = storage.polityDb
    .prepare(
      `SELECT case_id, guild_id, channel_id, message_id, rule_id, target_user_id, status, severity,
              evidence_summary, defense_text, verdict_json, created_at_ms, updated_at_ms
       FROM law_cases WHERE case_id = ?`,
    )
    .get(caseId) as Record<string, unknown> | undefined;
  if (!row) return;
  const now = ctx?.now() ?? Date.now();
  const parsed = verdictMetadata(row.verdict_json);
  let defenseDeadlineMs: number | null = null;
  if (typeof parsed.defenseDeadlineMs === 'number' && Number.isFinite(parsed.defenseDeadlineMs)) {
    defenseDeadlineMs = parsed.defenseDeadlineMs;
  }
  const { evidenceSummary, verdictReason } = publicCaseNotice(
    String(row.rule_id), String(row.evidence_summary ?? ''),
    typeof parsed.reason === 'string' ? parsed.reason : '', parsed,
  );
  const activeSanction = storage.polityDb
    .prepare(
      `SELECT role_id, expires_at_ms FROM law_sanctions
       WHERE guild_id = ? AND case_id = ? AND status = 'active'
         AND (expires_at_ms = 0 OR expires_at_ms > ?)
       ORDER BY CASE WHEN expires_at_ms = 0 THEN 1 ELSE 0 END DESC, expires_at_ms DESC
       LIMIT 1`,
    )
    .get(String(row.guild_id), caseId, now) as
    | { role_id?: string | null; expires_at_ms?: number }
    | undefined;
  const activeTier = activeSanction
    ? inferSanctionTier(activeSanction.role_id ?? null, Number(activeSanction.expires_at_ms ?? 0))
    : null;
  const activeSanctionSummary = !activeTier ? ''
    : activeTier === 'ban' ? '終身刑（無期限）'
    : activeTier === 'arrest' ? '一時制限' : '参加制限';
  const activeSanctionExpiresAtMs =
    activeSanction !== undefined ? Number(activeSanction.expires_at_ms ?? 0) : null;
  const courtThreadRef = storage.getLawKv<{ threadId?: string }>('police', `police_court_thread:${caseId}`);
  const courtThreadUrl = courtThreadRef?.threadId
    ? `https://discord.com/channels/${encodeURIComponent(String(row.guild_id))}/${encodeURIComponent(courtThreadRef.threadId)}`
    : null;
  void portal
    .syncPoliceCase({
      guildId: String(row.guild_id),
      caseId: String(row.case_id),
      ruleId: String(row.rule_id),
      targetUserId: String(row.target_user_id),
      status: String(row.status),
      severity: String(row.severity),
      evidenceSummary: webCaseSource(row, evidenceSummary),
      defenseText: row.defense_text != null ? String(row.defense_text) : null,
      verdictReason,
      defenseDeadlineMs,
      activeSanctionSummary,
      activeSanctionExpiresAtMs,
      courtThreadUrl,
      createdAtMs: Number(row.created_at_ms ?? now),
      updatedAtMs: Math.max(Number(row.updated_at_ms ?? 0), now),
    })
    .catch(() => {});
}

export async function notifyExceptionalDecision(
  ctx: LawExecutionContext, record: PoliceCase, threadUrl: string | null, applied: boolean,
): Promise<void> {
  const id = resolveInternalChannelId();
  const client = getReadyDiscordClient(ctx);
  if (!client || !id) return;
  const channel = await client.channels?.fetch?.(id).catch(() => null);
  if (!channel?.isTextBased() || channel.isDMBased() || channel.guildId !== record.guildId) return;
  await channel.send({
    content: [
      applied ? '**長期制限・終身隔離の確認**' : '**制限を適用できませんでした。権限を確認してください。**',
      `<@${record.targetUserId}>　${record.caseId}`,
      publicCaseNotice(record.ruleId, record.evidenceSummary, record.verdictReason ?? '').verdictReason, threadUrl,
      `解除する場合は \`/appeal lift case_id:${record.caseId}\` を使えます。`,
    ].filter(Boolean).join('\n'),
    allowedMentions: NO_MENTIONS,
  }).catch(error => ctx.log('warn', 'Court notification failed', { caseId: record.caseId, error: String(error) }));
}
