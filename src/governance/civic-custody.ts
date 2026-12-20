import { ActionRowBuilder, ButtonBuilder, ButtonStyle, type Guild, type Message } from 'discord.js';
import { db } from '../db.js';
import {
  constitutionForSubject,
  enqueueAction,
  getActiveConstitution,
  getCase,
  getGovernanceGuild,
  lawForCase,
  writeAudit,
} from './db.js';
import { getCivicPolicy } from './civic-policy.js';
import { civicRolePaused } from './db.js';
import { civicRoleReceipt } from './civic-role-adapter.js';
import { civicCustodyBindings } from './civic-role-manifest.js';
import { acceptsCivicAnswer, civicCourtMessage, civicCourtThread, ensureCivicHearing } from './civic-hearing.js';
import { courtActionButtons, postCourtUpdate } from './discord.js';
import { canonicalJson } from './policy.js';
import { readCivicStatute, seriousSentence } from './civic-sentencing.js';
import { type OrderRequest, requireCivicOrder, reviewCivicOrder } from './civic-order-panel.js';
import type { PanelProof } from './civic-verdict.js';
import type { CivicRoleGround } from './civic-roles.js';
import type { CaseRecord } from './types.js';

type State = 'requested' | 'applying' | 'active' | 'releasing' | 'released' | 'declined';
interface Hold {
  case_id: number;
  guild_id: string;
  user_id: string;
  role_id: string;
  state: State;
  request_json: string;
  notice_id: string;
  order_id: number | null;
  message_id: string | null;
  message_text: string | null;
  started_at: number | null;
  ends_at: number | null;
  confirmed_at: number | null;
  stop_requested_at: number | null;
  released_at: number | null;
}
interface Hearing {
  message_id: string;
  announced_at: number;
  deadline: number;
}
export interface CustodyPort {
  referral: (caseId: number) => PanelProof;
  reconcile: (guild: Guild, userId: string) => Promise<void>;
}
function check(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message);
}
const hold = db.prepare<[number], Hold>('SELECT * FROM civic_preservations WHERE case_id=?');
const open = db.prepare<[string], Hold>(`SELECT * FROM civic_preservations WHERE guild_id=?
  AND state IN ('requested','applying','active','releasing')`);

const running = new Set<number>();
function audit(row: Hold, event: string, detail: Record<string, unknown> = {}) {
  writeAudit({
    guildId: row.guild_id,
    actorType: 'system',
    action: 'civic.preservation.' + event,
    targetType: 'case',
    targetId: row.case_id,
    detail,
  });
}
function publish(row: Hold, event: 'started' | 'released' | 'uncertain', text: string) {
  enqueueAction({
    guildId: row.guild_id,
    actionType: 'civic_court_notice',
    targetId: row.case_id,
    idempotencyKey: `civic-preservation:${row.case_id}:${event}`,
    payload: { text, history: true, event },
  });
}
function eligible(c: CaseRecord, port: CustodyPort) {
  check(
    c.status === 'defense' && c.workflow_handler === 'defense_window' && c.accused_id && c.public_thread_id &&
      !c.finalized_at && !c.redefense_count && acceptsCivicAnswer(c),
    '初回の答弁受付中ではありません。',
  );
  const g = getGovernanceGuild(c.guild_id),
    current = getActiveConstitution(c.guild_id),
    civic = getCivicPolicy(current);
  const prior = constitutionForSubject('case', c);
  const policy = prior?.policy.judiciary.policeProcedure, nowPolicy = current?.policy.judiciary.policeProcedure;
  check(
    g?.status === 'active' && g.enforcement_mode === 'live' && current?.rules && !current.rules.recovery &&
      civic &&
      policy && nowPolicy && current.policy.judiciary.allowedSanctions.includes('restriction'),
    '保全の権限がありません。',
  );
  const law = lawForCase(c);
  const offense = law.provisions.offenses?.find((o) => o.code === c.offense_code);
  const p = offense && readCivicStatute(offense).preservation;
  check(
    p && p.scopeChannelIds?.length === 1 &&
      p.durationSeconds <= Math.min(policy.detentionMaximumSeconds, nowPolicy.detentionMaximumSeconds),
    '法定の保全要件がありません。',
  );
  const proof = port.referral(c.id);
  check(proof.phase === 'police' && seriousSentence(proof.sentence), '重大事件の送致記録がありません。');
  const role = civicCustodyBindings(g, civic.observerRoleId).find((b) =>
    b.kind === 'arrest' && b.profileHash === p.profileHash
  );
  check(
    role && canonicalJson(role.scopeChannelIds) === canonicalJson(p.scopeChannelIds) &&
      db.prepare(`SELECT 1 FROM civic_charged_acts WHERE guild_id=? AND case_id=? AND user_id=? AND law_id=?
      AND law_hash=? AND offense_code=? AND channel_id=?`).get(
        g.guild_id,
        c.id,
        c.accused_id,
        law.id,
        law.content_hash,
        offense!.code,
        p.scopeChannelIds[0],
      ),
    '保全対象は本人の行為のあった登録済みチャンネルに限ります。',
  );
  const hearing = db.prepare<[number, string], Hearing>(
    `SELECT * FROM civic_defense_notices WHERE case_id=? AND phase='defense'
    AND round=0 AND thread_id=? AND closed_at IS NULL`,
  ).get(c.id, c.public_thread_id);
  check(
    hearing && hearing.deadline === c.defense_until && hearing.announced_at <= Date.now(),
    '答弁の通知がありません。',
  );
  check(
    db.prepare(
      'SELECT 1 FROM civic_initial_hearings WHERE case_id=? AND thread_id=? AND message_id=? AND announced_at=?',
    )
      .get(c.id, c.public_thread_id, hearing.message_id, hearing.announced_at),
    '答弁機会の再開による保全期限の延長はできません。',
  );
  const limit = Math.min(
    hearing.deadline,
    hearing.announced_at + Math.min(policy.contestMilliseconds, nowPolicy.contestMilliseconds),
  );
  const request: OrderRequest = {
    caseId: c.id,
    kind: 'arrest',
    round: 0,
    lawHash: law.content_hash,
    profileHash: p.profileHash,
    termSeconds: p.durationSeconds,
    grounds: p.grounds,
    defense: '公開した証拠を確認し、答弁・証拠の提出と異議申立てを続けられるか。',
    deadline: Math.min(hearing.announced_at + p.reviewSeconds * 1000, limit),
  };
  return { role, request, limit, hearing, lawId: law.id, offenseCode: offense!.code };
}

function currentBasis(row: Hold, port: CustodyPort) {
  const c = getCase(row.case_id);
  check(
    c && c.guild_id === row.guild_id && c.accused_id === row.user_id && !row.stop_requested_at,
    '保全の対象または状態が変わりました。',
  );
  const basis = eligible(c, port);
  check(
    row.notice_id === basis.hearing.message_id && row.role_id === basis.role.profile.roleId &&
      row.request_json === canonicalJson(basis.request),
    '保全根拠が変更されました。',
  );
  return { ...basis, c };
}
function prove(row: Hold, port: CustodyPort) {
  const b = currentBasis(row, port), order = requireCivicOrder(b.request);
  check(
    ['applying', 'active'].includes(row.state) && row.order_id === order.id && row.message_id &&
      row.message_text &&
      row.started_at && row.ends_at && row.started_at >= order.decidedAt && row.started_at < b.request.deadline &&
      order.decidedAt >= b.hearing.announced_at && order.decidedAt < b.request.deadline &&
      row.started_at <= Date.now() && row.ends_at > Date.now() &&
      row.ends_at === Math.min(b.limit, row.started_at + b.request.termSeconds * 1000),
    '保全命令が失効しています。',
  );
  const ground: CivicRoleGround = {
    id: row.case_id,
    caseId: row.case_id,
    guildId: row.guild_id,
    userId: row.user_id,
    kind: 'arrest',
    status: 'active',
    lawId: b.lawId,
    provisionCode: b.offenseCode,
    decisionId: order.id,
    decisionVersion: 1,
    profileHash: b.role.profileHash,
    startedAt: row.started_at,
    endsAt: row.ends_at,
    durationKind: 'finite',
  };
  return { role: b.role, ground };
}
export function preservationGround(guildId: string, userId: string, port: CustodyPort) {
  const row = db.prepare<[string, string], Hold>(`SELECT * FROM civic_preservations WHERE guild_id=? AND user_id=?
    AND state IN ('applying','active')`).get(guildId, userId);
  return row ? prove(row, port) : null;
}

function objectionId(id: number) {
  return `gov:court:${id}:object`;
}
function noticeValid(guild: Guild, c: CaseRecord, message: Message | null, text: string) {
  return !!(message && message.author.id === guild.client.user.id && message.channelId === c.public_thread_id &&
    message.content === text &&
    message.components.some((r) =>
      'components' in r &&
      r.components.some((b) => 'customId' in b && b.customId === objectionId(c.id) && !b.disabled)
    ));
}
const claim = db.transaction((c: CaseRecord, port: CustodyPort) => {
  if (hold.get(c.id) || !c.accused_id) return null;
  const { request, role, hearing } = eligible(c, port);
  const overlaps = db.prepare(`SELECT 1 FROM civic_preservations WHERE guild_id=? AND user_id=?
    AND (state IN ('requested','applying','active','releasing') OR ends_at>?)`).get(
    c.guild_id,
    c.accused_id,
    Date.now(),
  );
  const denied = !!overlaps || Date.now() >= request.deadline ||
    civicRolePaused(c.guild_id, role.profile.roleId) ||
    !!civicRoleReceipt(c.guild_id, c.accused_id, role.profile.roleId);
  db.prepare(`INSERT INTO civic_preservations(case_id,guild_id,user_id,role_id,state,request_json,notice_id)
    VALUES(?,?,?,?,?,?,?)`).run(
    c.id,
    c.guild_id,
    c.accused_id,
    role.profile.roleId,
    denied ? 'declined' : 'requested',
    canonicalJson(request),
    hearing.message_id,
  );
  audit(hold.get(c.id)!, denied ? 'skipped' : 'requested', { deadline: request.deadline });
  return denied ? null : request;
});

/** Stop authority synchronously, before the first Discord call. The receipt is kept until removal is confirmed. */
export const requestPreservationStop = db.transaction((id: number, reason: string) => {
  const row = hold.get(id);
  if (!row || ['declined', 'released', 'releasing'].includes(row.state)) return;
  const next = row.state === 'requested' ? 'declined' : 'releasing';
  db.prepare('UPDATE civic_preservations SET state=?,stop_requested_at=? WHERE case_id=? AND state=?')
    .run(next, Date.now(), row.case_id, row.state);
  audit(row, next, { reason });
});
export async function stopPreservation(
  guild: Guild,
  id: number,
  reason: string,
  port: CustodyPort,
): Promise<boolean> {
  const row = hold.get(id);
  if (!row) return true;
  check(row.guild_id === guild.id, '別のサーバーの保全です。');
  requestPreservationStop(id, reason);
  if (hold.get(id)?.state !== 'releasing') return true;
  try {
    await port.reconcile(guild, row.user_id);
    if (civicRoleReceipt(row.guild_id, row.user_id, row.role_id)) {
      throw new Error('保全ロールの解除を確認できません。');
    }
  } catch (error) {
    audit(row, 'release_pending', { reason: String(error) });
    publish(row, 'uncertain', '保全命令の効力は終了しました。Discordでの解除を確認中です。');
    return false;
  }
  return db.transaction(() => {
    const at = Date.now();
    if (
      db.prepare(
        `UPDATE civic_preservations SET state='released',released_at=? WHERE case_id=? AND state='releasing'`,
      )
        .run(at, id).changes
    ) {
      audit(row, 'released', { releasedAt: at, confirmedAt: row.confirmed_at });
      const note = row.confirmed_at
        ? '保全の解除を確認しました。'
        : '保全の執行を見送り、制限の残存がないことを確認しました。';
      publish(row, 'released', `<@${row.user_id}> ${note} 確認時刻 <t:${Math.floor(at / 1000)}:F>`);
    }
    return true;
  })();
}
export async function objectToPreservation(guild: Guild, id: number, userId: string, port: CustodyPort) {
  const row = hold.get(id);
  check(
    row && row.guild_id === guild.id && row.user_id === userId && getCase(id)?.accused_id === userId &&
      ['requested', 'applying', 'active', 'releasing'].includes(row.state),
    '保全中の本人だけが異議を申し立てられます。',
  );
  if (!row.stop_requested_at) {
    writeAudit({
      guildId: guild.id,
      actorType: 'member',
      actorId: userId,
      action: 'civic.preservation.objection',
      targetType: 'case',
      targetId: id,
    });
  }
  return stopPreservation(guild, id, 'objection', port);
}

/** A failed or interrupted attempt is not retried as another arrest. The trial proceeds independently. */
export async function considerPreservation(guild: Guild, c: CaseRecord, port: CustodyPort): Promise<void> {
  if (
    c.guild_id !== guild.id || c.status !== 'defense' || c.redefense_count || running.has(c.id) || hold.get(c.id)
  ) return;
  const record = getCase(c.id);
  if (!record || record.status !== 'defense' || !acceptsCivicAnswer(record)) return;
  running.add(c.id);
  try {
    const offense = lawForCase(record).provisions.offenses?.find((o) => o.code === record.offense_code);
    if (!offense || !readCivicStatute(offense).preservation) return;
    const request = claim(record, port);
    if (!request) return;
    const issued = await reviewCivicOrder(request);
    check(issued && Date.now() < request.deadline, '保全を必要とする全席の認定がありません。');
    const prior = hold.get(record.id)!;
    const basis = currentBasis(prior, port);
    const thread = await civicCourtThread(guild, basis.c);
    const start = Date.now(), end = Math.min(start + request.termSeconds * 1000, basis.limit);
    check(start < request.deadline && end > start, '保全の期限を過ぎました。');
    const text = `<@${prior.user_id}> 審理の保全命令（逮捕）\n${issued.reason}\n` +
      `開始予定 <t:${Math.floor(start / 1000)}:F>　最長 <t:${Math.floor(end / 1000)}:F>\n` +
      `<#${
        basis.role.scopeChannelIds[0]
      }> の投稿だけを一時的に制限します。異議を申し立てると直ちに終了します。答弁と証拠提出は続けられます。`;
    const buttons = [
      ...courtActionButtons(basis.c),
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(objectionId(c.id)).setLabel('保全に異議を申し立てる').setStyle(
          ButtonStyle.Primary,
        ),
      ),
    ];
    const sent = await postCourtUpdate(guild, basis.c, text, {
      state: '答弁',
      components: buttons,
      notifyAccused: true,
    });
    check(
      sent && noticeValid(guild, basis.c, sent, text) &&
        noticeValid(guild, basis.c, await civicCourtMessage(thread, sent.id), text),
      '保全命令の公示と異議申立て経路を確認できません。',
    );
    db.transaction(() => {
      const current = hold.get(c.id)!;
      currentBasis(current, port);
      check(
        current.state === 'requested' && !civicRolePaused(current.guild_id, current.role_id) && Date.now() < end &&
          Date.now() < request.deadline &&
          requireCivicOrder(request).id === issued.id,
        '命令の権限が変わりました。',
      );
      db.prepare(
        `UPDATE civic_preservations SET state='applying',order_id=?,message_id=?,message_text=?,started_at=?,ends_at=?
        WHERE case_id=? AND state='requested'`,
      ).run(issued.id, sent.id, text, start, end, c.id);
      prove(hold.get(c.id)!, port);
    })();
    await port.reconcile(guild, prior.user_id);
    db.transaction(() => {
      const row = hold.get(c.id)!;
      prove(row, port);
      check(
        !civicRolePaused(row.guild_id, row.role_id) &&
          civicRoleReceipt(guild.id, row.user_id, row.role_id) === 'owned' && row.state === 'applying',
        '保全の適用を確認できません。',
      );
      const at = Date.now();
      db.prepare(
        `UPDATE civic_preservations SET state='active',confirmed_at=? WHERE case_id=? AND state='applying'`,
      ).run(at, c.id);
      audit(row, 'active', { orderId: issued.id, confirmedAt: at, endsAt: end });
      publish(
        row,
        'started',
        `<@${row.user_id}> 審理保全の適用を <t:${Math.floor(at / 1000)}:F> に確認しました。最長 <t:${
          Math.floor(end / 1000)
        }:F> まで。理由　${issued.reason}`,
      );
    })();
  } catch (error) {
    if (hold.get(c.id)) await stopPreservation(guild, c.id, 'not_verified', port);
    writeAudit({
      guildId: guild.id,
      actorType: 'system',
      targetType: 'case',
      targetId: c.id,
      action: 'civic.preservation.not_issued',
      detail: { reason: String(error) },
    });
  } finally {
    running.delete(c.id);
  }
}
export function preservationCredit(c: CaseRecord): number {
  const row = hold.get(c.id);
  if (!row) return 0;
  check(
    row.guild_id === c.guild_id && row.user_id === c.accused_id &&
      ['released', 'declined'].includes(row.state),
    '先の保全の解除を確認できません。',
  );
  if (row.state === 'declined' || !row.started_at) return 0;
  const request = JSON.parse(row.request_json) as OrderRequest;
  const order = requireCivicOrder(request);
  check(
    order.id === row.order_id && request.caseId === c.id && request.kind === 'arrest' &&
      request.lawHash === lawForCase(c).content_hash &&
      row.started_at >= order.decidedAt && row.released_at && row.released_at >= row.started_at &&
      (!row.confirmed_at || (row.confirmed_at >= row.started_at && row.released_at >= row.confirmed_at)) &&
      row.released_at <= Date.now(),
    '実際の保全期間を確認できません。',
  );
  // Credit the entire possible interval, including an uncertain add and delayed release checks.
  return row.released_at - row.started_at;
}
export async function maintainPreservations(guild: Guild, port: CustodyPort, deadlinesOnly = false) {
  for (const row of open.all(guild.id)) {
    try {
      const { c, request } = currentBasis(row, port);
      if (row.state === 'requested' || row.state === 'applying') {
        if (
          !running.has(row.case_id) || Date.now() >= request.deadline || (row.ends_at && row.ends_at <= Date.now())
        ) {
          throw new Error('未完了の保全命令は再開しません。');
        }
        continue;
      }
      prove(row, port);
      if (deadlinesOnly) continue;
      // A disappearing notice or loss of the right to answer invalidates the order.
      await ensureCivicHearing(guild, c);
      const thread = await civicCourtThread(guild, c);
      check(
        row.message_id && row.message_text &&
          noticeValid(guild, c, await civicCourtMessage(thread, row.message_id), row.message_text),
        '異議申立て経路が失われました。',
      );
      prove(hold.get(row.case_id)!, port);
    } catch {
      await stopPreservation(guild, row.case_id, 'expired_or_unverified', port);
    }
  }
}
