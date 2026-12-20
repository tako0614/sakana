import { type Guild, type Message, PermissionFlagsBits, type ThreadChannel } from 'discord.js';
import { db } from '../db.js';
import {
  constitutionForSubject,
  getAppeal,
  getCase,
  getGovernanceGuild,
  listCaseEvidence,
  markEvidenceDisclosed,
  updateCase,
  writeAudit,
} from './db.js';
import { courtActionButtons, postCourtRecord, postCourtUpdate, publicMemberLabel } from './discord.js';
import { durationMilliseconds } from './rules.js';
import { sha256 } from './policy.js';
import { type CaseEvidenceRow, type CaseRecord, isRecord } from './types.js';

type Phase = 'defense' | 'appeal';
interface Receipt {
  case_id: number;
  phase: Phase;
  round: number;
  thread_id: string;
  message_id: string;
  announced_at: number;
  deadline: number;
  closed_at: number | null;
  completed_at: number | null;
}
interface Exhibit {
  case_id: number;
  evidence_id: number;
  thread_id: string;
  message_id: string;
  content_hash: string;
}

const byRound = db.prepare<[number, Phase, number], Receipt>(
  'SELECT * FROM civic_defense_notices WHERE case_id=? AND phase=? AND round=?',
);
const byExhibit = db.prepare<[number, number], Exhibit>(
  'SELECT * FROM civic_evidence_notices WHERE case_id=? AND evidence_id=?',
);

function check(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
function sameHearing(record: CaseRecord) {
  const latest = getCase(record.id);
  check(
    latest && latest.guild_id === record.guild_id && latest.accused_id === record.accused_id &&
      latest.status === record.status && latest.public_thread_id === record.public_thread_id &&
      latest.workflow_state === record.workflow_state && latest.redefense_count === record.redefense_count &&
      !latest.finalized_at &&
      (latest.status === 'defense' || (latest.status === 'appeal' && getAppeal(latest.id)?.status === 'pending')),
    '答弁の受付状況が変わりました。',
  );
  return latest;
}

function period(record: CaseRecord, phase: Phase) {
  const constitution = constitutionForSubject('case', record);
  check(constitution?.rules, '事件の手続法がありません。');
  const procedure = constitution.rules.workflows.criminalCase;
  const defense = procedure.states[record.workflow_state]?.handler === 'defense_window'
    ? procedure.states[record.workflow_state]
    : Object.values(procedure.states).find((s) => s.handler === 'defense_window');
  const ms = phase === 'appeal'
    ? constitution.policy.judiciary.defenseMilliseconds
    : defense?.duration
    ? durationMilliseconds(defense.duration)
    : 0;
  check(Number.isSafeInteger(ms) && ms > 0, '法定の答弁期間がありません。');
  return ms;
}
const round = (c: CaseRecord) => c.workflow_state === 'final_review' ? -1 : Number(c.redefense_count ?? 0);
const notice = (c: CaseRecord, phase: Phase) => byRound.get(c.id, phase, round(c));
export function civicAnswerNotice(c: CaseRecord) {
  if (c.status !== 'defense' && c.status !== 'appeal') return null;
  return notice(c, c.status);
}
function announce(c: CaseRecord, action: string, detail: Record<string, unknown>) {
  writeAudit({
    guildId: c.guild_id,
    actorType: 'system',
    targetType: 'case',
    targetId: c.id,
    action: 'civic.hearing.' + action,
    detail: { round: round(c), phase: c.status, ...detail },
  });
}

export async function civicCourtThread(guild: Guild, c: CaseRecord) {
  const parent = getGovernanceGuild(guild.id)?.court_forum_id;
  check(c.public_thread_id && c.guild_id === guild.id && c.accused_id && parent, '事件の公開先がありません。');
  const thread = await guild.channels.fetch(c.public_thread_id, { force: true });
  const target = await guild.members.fetch({ user: c.accused_id, force: true });
  check(
    thread?.isThread() && thread.id === c.public_thread_id && thread.parentId === parent &&
      thread.guildId === guild.id && !thread.locked && !thread.archived &&
      target?.id === c.accused_id && !target.user.bot && !target.user.system &&
      thread.permissionsFor(target)?.has(PermissionFlagsBits.ViewChannel) &&
      // A public court is read-only. Defense, evidence, objection and appeal
      // are interactions on verified messages, not free-form thread replies.
      thread.permissionsFor(target)?.has(PermissionFlagsBits.ReadMessageHistory),
    '当事者が裁判記録の閲覧・答弁を続けられる状態か確認できません。',
  );
  return thread;
}

export async function civicCourtMessage(thread: ThreadChannel, id: string): Promise<Message | null> {
  const message = await thread.messages.fetch({ message: id, force: true, cache: false }).catch(
    (error: unknown) => {
      if (isRecord(error) && Number(error.code) === 10008) return null;
      throw error;
    },
  );
  return message && message.id === id ? message : null;
}

function exhibitText(guild: Guild, entry: CaseEvidenceRow, index: number) {
  check(sha256(entry.content) === entry.content_hash, '証拠の内容が一致しません。');
  const source = entry.message_id && entry.channel_id
    ? `[元の投稿を開く](https://discord.com/channels/${guild.id}/${entry.channel_id}/${entry.message_id})`
    : '提出された資料';
  const header = [
    `## 証拠 ${index + 1}`,
    `提出者　${publicMemberLabel(entry.submitted_by)}　原投稿者　${
      entry.author_id ? publicMemberLabel(entry.author_id) : '不明'
    }`,
    entry.occurred_at ? `行為時刻　<t:${Math.floor(entry.occurred_at / 1000)}:F>` : null,
    `出典　${source}`,
    '以下は証拠資料の引用です。',
  ].filter(Boolean).join('\n');
  const quote = `${header}\n>>> ${entry.content}`;
  const name = `evidence-${index + 1}-${entry.content_hash.slice(0, 16)}.txt`;
  return quote.length <= 1900 && !/[\r\u0000]/.test(entry.content) ? { text: quote, file: null } : {
    text: header + '\n全文は添付ファイルにあります。',
    file: { name, attachment: Buffer.from(entry.content, 'utf8') },
  };
}

const interrupt = db.transaction((c: CaseRecord, phase: Phase, id: string) => {
  const current = sameHearing(c);
  const prior = notice(current, phase);
  if (prior?.message_id !== id || prior.closed_at) return;
  db.prepare('DELETE FROM civic_defense_notices WHERE case_id=? AND phase=? AND round=?').run(
    c.id,
    phase,
    round(c),
  );
  updateCase(c.id, { defense_until: null, decision_due_at: null, response_completed_at: null, retry_after: null });
  announce(c, 'interrupted', { messageId: id });
});

async function disclose(guild: Guild, thread: ThreadChannel, c: CaseRecord, phase: Phase) {
  const records = listCaseEvidence(c.id);
  check(records.length, '開示する証拠がありません。');
  for (const [index, entry] of records.entries()) {
    const exhibit = exhibitText(guild, entry, index);
    const old = byExhibit.get(c.id, entry.id);
    if (old && old.thread_id === thread.id && old.content_hash === entry.content_hash && entry.disclosed_at) {
      const sent = await civicCourtMessage(thread, old.message_id);
      if (
        sent && sent.author.id === guild.client.user.id && sent.content === exhibit.text &&
        (!exhibit.file ||
          sent.attachments?.some((a) =>
            a.name === exhibit.file!.name && a.size === exhibit.file!.attachment.length
          ))
      ) continue;
    }
    const receipt = notice(c, phase);
    // The accused's new exhibit cannot indefinitely reset the clock. Any missing
    // previously disclosed exhibit, or a fresh adverse record, restarts the full window.
    if (receipt && (old || entry.submitted_by !== c.accused_id)) interrupt(c, phase, receipt.message_id);
    const sent = await postCourtRecord(guild, c, exhibit.text, { files: exhibit.file ? [exhibit.file] : [] });
    check(
      sent?.id && sent.author.id === guild.client.user.id && sent.content === exhibit.text &&
        (!exhibit.file ||
          sent.attachments?.some((a) =>
            a.name === exhibit.file!.name && a.size === exhibit.file!.attachment.length
          )),
      '証拠の開示を確認できません。',
    );
    db.transaction(() => {
      sameHearing(c);
      db.prepare('INSERT OR REPLACE INTO civic_evidence_notices VALUES(?,?,?,?,?)')
        .run(c.id, entry.id, thread.id, sent.id, entry.content_hash);
      // Keep the original timestamp used by the trial proof when a copy is restored on appeal.
      if (!entry.disclosed_at) markEvidenceDisclosed(entry.id);
    })();
  }
}

function hearingText(c: CaseRecord, phase: Phase) {
  const label = phase === 'appeal'
    ? (c.workflow_state === 'final_review' ? '第三審（上告審）　' : '第二審（控訴審）　') +
      (getAppeal(c.id)?.appellant_id ? '上訴を受理しました。' : '法律により自動で審査します。') +
      '追加の主張と証拠を提出できます。'
    : round(c) > 0
    ? '追加証拠を開示しました。答弁の機会を改めて設けます。'
    : '証拠を開示しました。主張と証拠を提出できます。';
  return `<@${c.accused_id}> ${label}\nこの通知の掲載後、${
    period(c, phase) / 60000
  }分間受け付けます。本人が「回答完了」を押すと、その時点で審理に進みます。`;
}

/** Persist only an actually delivered, actionable notice, after publication of all exhibits. */
export const confirmCivicHearing = db.transaction((c: CaseRecord, phase: Phase, messageId: string) => {
  const current = sameHearing(c);
  check(current.public_thread_id && current.status === phase && messageId, '事件の通知先が変わりました。');
  if (notice(current, phase)) return current;
  const exhibits = listCaseEvidence(c.id);
  check(
    exhibits.length && exhibits.every((entry) => {
      const copy = byExhibit.get(c.id, entry.id);
      return !!entry.disclosed_at && copy && copy.thread_id === current.public_thread_id &&
        copy.content_hash === entry.content_hash;
    }),
    '開示されていない証拠があります。',
  );
  const now = Date.now(), deadline = now + period(current, phase);
  db.prepare(`INSERT INTO civic_defense_notices(case_id,phase,round,thread_id,message_id,announced_at,deadline)
    VALUES(?,?,?,?,?,?,?)`).run(
    current.id,
    phase,
    round(current),
    current.public_thread_id,
    messageId,
    now,
    deadline,
  );
  if (phase === 'defense' && round(current) === 0) {
    db.prepare(
      'INSERT OR IGNORE INTO civic_initial_hearings (case_id,thread_id,message_id,announced_at) VALUES(?,?,?,?)',
    )
      .run(current.id, current.public_thread_id, messageId, now);
  }
  announce(current, 'opened', { messageId, deadline });
  return updateCase(current.id, {
    defense_until: deadline,
    decision_due_at: deadline,
    response_completed_at: null,
    retry_after: null,
    last_error: null,
    failure_count: 0,
  })!;
});

const publishing = new Map<number, Promise<CaseRecord>>();
export function ensureCivicHearing(guild: Guild, c: CaseRecord) {
  check(c.guild_id === guild.id, 'このサーバーの事件ではありません。');
  const pending = publishing.get(c.id);
  if (pending) return pending;
  const task = publish(guild, c).finally(() => publishing.delete(c.id));
  publishing.set(c.id, task);
  return task;
}

async function publish(guild: Guild, c: CaseRecord): Promise<CaseRecord> {
  c = sameHearing(c);
  const phase = c.status as Phase;
  const old = notice(c, phase);
  if (old?.closed_at) return c;
  try {
    const thread = await civicCourtThread(guild, c);
    await disclose(guild, thread, c, phase);
    c = sameHearing(c);
    const prior = notice(c, phase);
    const text = hearingText(c, phase);
    const valid = (message: Awaited<ReturnType<typeof civicCourtMessage>>) =>
      message && message.author.id === guild.client.user.id && message.content === text &&
      ['answer', 'evidence', 'complete'].every((action) =>
        message.components.some((r) =>
          'components' in r &&
          r.components.some((button) =>
            'customId' in button && button.customId === `gov:court:${c.id}:${action}` && !button.disabled
          )
        )
      );
    if (prior) {
      const existing = await civicCourtMessage(thread, prior.message_id);
      if (
        prior.thread_id === thread.id && prior.deadline - prior.announced_at === period(c, phase) &&
        (c.response_completed_at || c.defense_until === prior.deadline) && valid(existing)
      ) return c;
      interrupt(c, phase, prior.message_id);
      c = sameHearing(c);
    }
    const sent = await postCourtUpdate(guild, c, text, {
      state: phase === 'appeal' ? '上訴' : '答弁',
      notifyAccused: true,
      components: courtActionButtons(c),
    });
    check(sent?.id && valid(sent), '答弁の通知と操作ボタンを確認できません。');
    return confirmCivicHearing(c, phase, sent.id);
  } catch (error) {
    if (old) interrupt(c, phase, old.message_id);
    throw error;
  }
}

export function acceptsCivicAnswer(c: CaseRecord) {
  const receipt = notice(c, c.status === 'appeal' ? 'appeal' : 'defense');
  return !!(receipt && !receipt.closed_at && receipt.thread_id === c.public_thread_id &&
    !c.response_completed_at && c.defense_until === receipt.deadline && Date.now() < receipt.deadline);
}

/** The only completion choices are expiry after full service or a response by the accused. */
export const closeCivicHearing = db.transaction((c: CaseRecord) => {
  const current = sameHearing(c);
  const phase = current.status as Phase;
  const receipt = notice(current, phase);
  check(receipt && receipt.thread_id === current.public_thread_id, '答弁の通知が未完了です。');
  if (receipt.closed_at) return current;
  const at = Date.now();
  check(
    receipt.deadline - receipt.announced_at === period(current, phase) &&
      (at >= receipt.deadline ||
        (current.response_completed_at && current.response_completed_at >= receipt.announced_at &&
          current.response_completed_at <= at)),
    '答弁期間は終了していません。',
  );
  check(
    listCaseEvidence(c.id).every((e) =>
      e.disclosed_at && byExhibit.get(c.id, e.id)?.content_hash === e.content_hash
    ),
    '未開示の証拠が残っています。',
  );
  db.prepare('UPDATE civic_defense_notices SET closed_at=?,completed_at=? WHERE case_id=? AND phase=? AND round=?')
    .run(at, current.response_completed_at ?? null, c.id, phase, round(current));
  announce(current, 'closed', { completed: !!current.response_completed_at });
  return updateCase(c.id, {
    ...(phase === 'defense' ? { status: 'deliberation' } : {}),
    retry_after: null,
    last_error: null,
    decision_due_at: null,
    defense_until: null,
  })!;
});

export function requireCivicHearing(record: CaseRecord, phase: 'trial' | 'appeal', stage = record.workflow_state) {
  const prior = byRound.get(
    record.id,
    phase === 'trial' ? 'defense' : 'appeal',
    phase === 'appeal' && stage === 'final_review' ? -1 : Number(record.redefense_count ?? 0),
  );
  check(
    prior?.closed_at && prior.thread_id === record.public_thread_id && prior.closed_at <= Date.now() &&
      prior.deadline - prior.announced_at === period(record, phase === 'trial' ? 'defense' : 'appeal') &&
      (prior.closed_at >= prior.deadline || (prior.completed_at && prior.completed_at >= prior.announced_at &&
        prior.completed_at <= prior.closed_at)),
    '答弁の機会を確認できません。',
  );
  return prior.closed_at;
}
