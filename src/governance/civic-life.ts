import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  type Guild,
  type GuildMember,
  type Message,
  PermissionFlagsBits,
} from 'discord.js';
import { db } from '../db.js';
import { addCaseSubmission, getCase, getGovernanceGuild, listCurrentCaseSubmissions, writeAudit } from './db.js';
import { canonicalJson } from './policy.js';
import { type OrderRequest, requireCivicOrder, reviewCivicOrder } from './civic-order-panel.js';
import { civicPublicNoticeChannel } from './civic-role-manifest.js';
import type { SeriousSentence } from './civic-sentencing.js';

type Life = Extract<SeriousSentence, { kind: 'life' }> & { reviewSeconds: number };
interface Term {
  case_id: number;
  guild_id: string;
  user_id: string;
  law_hash: string;
  started_at: number | null;
  ends_at: number | null;
}
interface Entry {
  case_id: number;
  round: number;
  deadline: number;
  order_id: number | null;
  message_id: string;
  channel_id: string;
  notice_text: string;
  published_at: number;
}
function check(test: unknown, message: string): asserts test {
  if (!test) throw new Error(message);
}
db.exec(`CREATE TABLE IF NOT EXISTS civic_life_terms (
  case_id INTEGER NOT NULL,round INTEGER NOT NULL,deadline INTEGER NOT NULL,order_id INTEGER,
  message_id TEXT NOT NULL, channel_id TEXT NOT NULL,notice_text TEXT NOT NULL,published_at INTEGER NOT NULL,
  PRIMARY KEY(case_id,round),UNIQUE(case_id,deadline));
  CREATE TABLE IF NOT EXISTS civic_life_opinions (
  case_id INTEGER NOT NULL,round INTEGER NOT NULL,submission_id INTEGER NOT NULL,PRIMARY KEY(case_id,round));`);
const atRound = db.prepare<[number, number], Entry>('SELECT * FROM civic_life_terms WHERE case_id=? AND round=?');
const current = db.prepare<[number], Term & { state: string }>(
  `SELECT * FROM governance_civic_judgments WHERE case_id=?
  AND live=1 AND state IN ('applying','active')`,
);
const toOpinion = (id: number, round: number) => `gov:civic-review:${id}:${round}`;
const cutoff = (deadline: number, s: Life) => deadline - s.reviewSeconds * 250;
const question = '現在なお同じ範囲の投稿制限が必要か。代替手段で足りる場合は継続を認めない。';
function request(t: Term, s: Life, round: number): OrderRequest {
  return {
    caseId: t.case_id,
    round,
    kind: 'life',
    lawHash: t.law_hash,
    profileHash: s.profileHash,
    termSeconds: s.reviewSeconds,
    deadline: t.started_at! + s.reviewSeconds * 1000 * round,
    grounds: question,
    defense: '本人の意見と反証を検討し、参加・防御の手段が維持されるか確認する。',
  };
}
function termNo(t: Term, s: Life): number {
  check(t.started_at && t.ends_at, '司法審査期間がありません。');
  const n = (t.ends_at - t.started_at) / (s.reviewSeconds * 1000);
  check(Number.isSafeInteger(n) && n >= 1 && t.started_at <= Date.now(), '審査期間が法定の間隔と違います。');
  return n;
}
function checkState(t: Term) {
  const latest = current.get(t.case_id);
  check(
    latest && latest.guild_id === t.guild_id && latest.user_id === t.user_id && latest.law_hash === t.law_hash &&
      latest.started_at === t.started_at && latest.ends_at === t.ends_at && t.ends_at && Date.now() < t.ends_at,
    '判決または審査期間が変わりました。',
  );
  return latest;
}
function entryValid(t: Term, s: Life, entry: Entry, n: number) {
  const governance = getGovernanceGuild(t.guild_id);
  check(
    entry.case_id === t.case_id && entry.round === n &&
      entry.deadline === t.started_at! + n * s.reviewSeconds * 1000 &&
      !!governance && entry.channel_id === civicPublicNoticeChannel(governance) && entry.message_id &&
      entry.notice_text &&
      entry.published_at >= t.started_at! && entry.published_at < cutoff(entry.deadline, s),
    '本人に意見提出の機会がありません。',
  );
  if (n === 1) {
    check(entry.order_id === null, '初回の許可が不正です。');
    return;
  }
  const r = request(t, s, n - 1), order = requireCivicOrder(r);
  check(
    order.id === entry.order_id && order.decidedAt >= cutoff(r.deadline, s) && order.decidedAt < r.deadline &&
      entry.published_at >= order.decidedAt && entry.published_at < r.deadline,
    '継続の根拠が失効しています。',
  );
}
/** An indefinite judgment never authorizes an unreviewed period. Each link must be proved. */
export function requireLifeTerm(t: Term, s: Life): Entry {
  checkState(t);
  const n = termNo(t, s);
  const terms = db.prepare<[number], Entry>('SELECT * FROM civic_life_terms WHERE case_id=? ORDER BY round').all(
    t.case_id,
  );
  check(terms.length === n, '継続審査の記録が不足しています。');
  for (const [i, item] of terms.entries()) entryValid(t, s, item, i + 1);
  return terms[n - 1]!;
}
async function destination(guild: Guild, t: Term) {
  check(guild.id === t.guild_id, '別サーバーの判決です。');
  const governance = getGovernanceGuild(t.guild_id);
  const id = governance && civicPublicNoticeChannel(governance);
  check(id, '投票チャンネルがありません。');
  const ch = await guild.channels.fetch(id, { force: true, cache: false });
  const who = await guild.members.fetch({ user: t.user_id, force: true, cache: false });
  check(
    ch && ch.id === id && ch.guildId === guild.id && ch.isTextBased() && 'send' in ch && ch.isSendable() &&
      who.id === t.user_id && !who.user.bot && !who.user.system,
    '本人の意見提出先がありません。',
  );
  const canRead = (actor: GuildMember | typeof guild.roles.everyone) => {
    const perms = ch.permissionsFor(actor);
    return perms?.has(PermissionFlagsBits.ViewChannel) && perms.has(PermissionFlagsBits.ReadMessageHistory);
  };
  check(canRead(who) && canRead(guild.roles.everyone), '本人が審査通知を閲覧できません。');
  return ch;
}
function validateMessage(guild: Guild, entry: Entry, m: Message) {
  check(
    m.id === entry.message_id && m.channelId === entry.channel_id && m.author.id === guild.client.user.id &&
      m.content === entry.notice_text &&
      m.components.some((r) =>
        'components' in r &&
        r.components.some((b) =>
          'customId' in b && b.customId === toOpinion(entry.case_id, entry.round) && !b.disabled
        )
      ),
    '継続審査通知の正本または意見提出ボタンがありません。',
  );
}
async function postTerm(guild: Guild, t: Term, s: Life, n: number, orderId: number | null) {
  const ch = await destination(guild, t);
  const c = getCase(t.case_id);
  check(
    c?.public_thread_id && c.guild_id === t.guild_id && c.accused_id === t.user_id,
    '裁判記録の通知先がありません。',
  );
  const deadline = t.started_at! + s.reviewSeconds * n * 1000;
  const button = toOpinion(t.case_id, n);
  const text =
    `[事件 #${t.case_id}](https://discord.com/channels/${t.guild_id}/${c.public_thread_id})　継続審査 第${n}期\n` +
    `本人は <t:${Math.floor(deadline / 1000) - s.reviewSeconds}:F> から <t:${
      Math.floor(cutoff(deadline, s) / 1000)
    }:F> までに一度、意見を提出できます。提出は任意です。\n` +
    `執行の許可は最長 <t:${Math.floor(deadline / 1000)}:F> までです。全席による新たな認定がなければ解除します。`;
  checkState(t);
  const m = await ch.send({
    content: text,
    allowedMentions: { parse: [] },
    components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder().setCustomId(button).setLabel('本人の意見を提出').setStyle(ButtonStyle.Primary),
    )],
  });
  const entry: Entry = {
    case_id: t.case_id,
    round: n,
    deadline,
    order_id: orderId,
    channel_id: ch.id,
    message_id: m.id,
    notice_text: text,
    published_at: Date.now(),
  };
  validateMessage(guild, entry, await ch.messages.fetch({ message: m.id, force: true, cache: false }));
  entry.published_at = Date.now();
  entryValid(t, s, entry, n);
  checkState(t);
  return entry;
}
function save(e: Entry) {
  db.prepare(
    `INSERT INTO civic_life_terms(case_id,round,deadline,order_id,message_id,channel_id,notice_text,published_at)
    VALUES(@case_id,@round,@deadline,@order_id,@message_id,@channel_id,@notice_text,@published_at)`,
  ).run(e);
}
export async function openLifeTerm(guild: Guild, t: Term, s: Life) {
  check(checkState(t).state === 'applying' && termNo(t, s) === 1, '初回の審査通知を開始できません。');
  if (atRound.get(t.case_id, 1)) {
    requireLifeTerm(t, s);
    return;
  }
  const e = await postTerm(guild, t, s, 1, null);
  checkState(t);
  save(e);
}
export function lifeOpinionWindow(guildId: string, userId: string, id: number) {
  const t = current.get(id);
  if (
    !t || t.state !== 'active' || t.guild_id !== guildId || t.user_id !== userId || !t.started_at || !t.ends_at
  ) return null;
  const entry = db.prepare<[number, number], Entry>(
    'SELECT * FROM civic_life_terms WHERE case_id=? AND deadline=?',
  ).get(id, t.ends_at);
  if (!entry || entry.round < 1 || !entry.message_id || !entry.channel_id) return null;
  const interval = (t.ends_at - t.started_at) / entry.round;
  const closes = t.ends_at - interval / 4;
  if (
    !Number.isSafeInteger(interval) || interval <= 0 || Date.now() < t.ends_at - interval ||
    Date.now() >= closes ||
    db.prepare('SELECT 1 FROM civic_life_opinions WHERE case_id=? AND round=?').get(id, entry.round)
  ) return null;
  return { round: entry.round, closes, customId: toOpinion(id, entry.round) };
}
export const submitLifeOpinion = db.transaction(
  (guildId: string, userId: string, id: number, round: number, content: string) => {
    const c = getCase(id), window = lifeOpinionWindow(guildId, userId, id);
    check(
      c && c.guild_id === guildId && c.accused_id === userId && c.status === 'final' && window?.round === round &&
        content.trim() && content.length <= 4000,
      'この審査で本人の意見を受け付けられません。',
    );
    const submission = addCaseSubmission(id, userId, `life:${round}`, content.trim());
    db.prepare('INSERT INTO civic_life_opinions VALUES(?,?,?)').run(id, round, submission);
    writeAudit({
      guildId,
      actorType: 'member',
      actorId: userId,
      action: 'civic.life.opinion',
      targetType: 'case',
      targetId: id,
      detail: { round, submission },
    });
    return submission;
  },
);
const reviewing = new Set<number>();
/** A missing review or incomplete opportunity to answer can never extend the existing deadline. */
export async function reviewLifeTerm(
  guild: Guild,
  t: Term,
  s: Life,
  recheck: () => void,
): Promise<'waiting' | 'extended' | 'release'> {
  const e = requireLifeTerm(t, s);
  if (reviewing.has(t.case_id)) return 'waiting';
  reviewing.add(t.case_id);
  try {
    const ch = await destination(guild, t);
    validateMessage(guild, e, await ch.messages.fetch({ message: e.message_id, force: true, cache: false }));
    if (Date.now() < cutoff(e.deadline, s)) return 'waiting';
    const opinion = db.prepare<[number, number], { submission_id: number }>(
      'SELECT submission_id FROM civic_life_opinions WHERE case_id=? AND round=?',
    )
      .get(t.case_id, e.round);
    check(
      !opinion ||
        listCurrentCaseSubmissions(t.case_id).some((submission) =>
          submission.id === opinion.submission_id &&
          submission.author_id === t.user_id && submission.kind === `life:${e.round}`
        ),
      '本人の提出記録を確認できません。',
    );
    recheck();
    const r = request(t, s, e.round), order = await reviewCivicOrder(r);
    if (!order || Date.now() >= e.deadline) return 'release';
    recheck();
    const next = await postTerm(guild, t, s, e.round + 1, order.id);
    db.transaction(() => {
      recheck();
      checkState(t);
      entryValid(t, s, next, e.round + 1);
      check(requireCivicOrder(r).id === order.id && Date.now() < e.deadline, '期間満了後の延長はできません。');
      save(next);
      check(
        db.prepare(
          `UPDATE governance_civic_judgments SET ends_at=? WHERE case_id=? AND ends_at=? AND state='active'`,
        )
          .run(next.deadline, t.case_id, e.deadline).changes === 1,
        '別の審査が先に終了しました。',
      );
      writeAudit({
        guildId: t.guild_id,
        actorType: 'system',
        action: 'civic.life.continued',
        targetType: 'case',
        targetId: t.case_id,
        detail: { round: e.round, orderId: order.id, through: next.deadline },
      });
    })();
    return 'extended';
  } finally {
    reviewing.delete(t.case_id);
  }
}
