import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type Guild,
  type GuildMember,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
} from 'discord.js';
import { db } from '../db.js';
import {
  constitutionForSubject,
  getAppeal,
  getCase,
  getGovernanceGuild,
  getWorkflowInstance,
  lawForCase,
} from './db.js';
import { canonicalJson, sha256 } from './policy.js';
import { durationMilliseconds } from './rules.js';
import { type PanelProof, verifyCivicPanel } from './civic-verdict.js';
import { readCivicStatute, sentenceLabel } from './civic-sentencing.js';
import { civicPublicNoticeChannel } from './civic-role-manifest.js';
import type { CaseRecord } from './types.js';

export interface SeriousSpec {
  kind: 'prison' | 'life';
  profileHash: string;
  durationSeconds: number | null;
  reviewSeconds: number | null;
  approvals: number;
}
type Status = 'posting' | 'pending' | 'passed' | 'denied';
interface Approval {
  case_id: number;
  guild_id: string;
  target_hash: string;
  roster_json: string;
  trusted_role_id: string;
  status: Status;
  opened_at: number;
  deadline: number;
  channel_id: string;
  message_id: string | null;
  card_text: string | null;
  resolved_at: number | null;
  reason: string | null;
}
interface Vote {
  user_id: string;
  choice: 'approve' | 'reject';
  target_hash: string;
  voted_at: number;
}
interface Judgment {
  case_id: number;
  guild_id: string;
  user_id: string;
  law_id: number;
  law_hash: string;
  offense_code: string;
  panels_json: string;
  state: string;
  appeal_until: number | null;
  live: number;
}
type CardChannel = {
  id: string;
  send: (payload: unknown) => Promise<Message>;
  messages: { fetch: (id: unknown) => Promise<Message> };
  permissionsFor: (subject: GuildMember | object) => { has: (permission: bigint) => boolean } | null;
};
function check(test: unknown, reason: string): asserts test {
  if (!test) throw new Error(reason);
}
const snowflake = /^[1-9]\d{16,19}$/;
db.exec(`CREATE TABLE IF NOT EXISTS civic_serious_approvals (
 case_id INTEGER PRIMARY KEY,guild_id TEXT NOT NULL,target_hash TEXT NOT NULL,roster_json TEXT NOT NULL,trusted_role_id TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('posting','pending','passed','denied')),opened_at INTEGER NOT NULL,
 deadline INTEGER NOT NULL,channel_id TEXT NOT NULL,message_id TEXT,card_text TEXT,resolved_at INTEGER,reason TEXT);
 CREATE TABLE IF NOT EXISTS civic_serious_votes (case_id INTEGER NOT NULL,user_id TEXT NOT NULL,
 choice TEXT NOT NULL CHECK(choice IN ('approve','reject')),target_hash TEXT NOT NULL,voted_at INTEGER NOT NULL,
 PRIMARY KEY(case_id,user_id));`);
function approval(id: number): Approval | null {
  return db.prepare<[number], Approval>('SELECT * FROM civic_serious_approvals WHERE case_id=?').get(id) ?? null;
}
function judgment(id: number): Judgment | null {
  return db.prepare<[number], Judgment>('SELECT * FROM governance_civic_judgments WHERE case_id=?').get(id) ??
    null;
}
function roster(a: Approval): string[] {
  const value: unknown = JSON.parse(a.roster_json);
  check(
    Array.isArray(value) && value.length > 0 &&
      value.every((id) => typeof id === 'string' && snowflake.test(id)) &&
      new Set(value).size === value.length && canonicalJson(value) === a.roster_json,
    '承認者名簿が不正です。',
  );
  return value as string[];
}
function votes(a: Approval): Vote[] {
  return db.prepare<[number], Vote>(
    'SELECT user_id,choice,target_hash,voted_at FROM civic_serious_votes WHERE case_id=?',
  ).all(a.case_id);
}
function tally(a: Approval, required: number, rejectVotes: number, all = votes(a)) {
  const ids = new Set(roster(a));
  check(
    all.every((v) =>
      ids.has(v.user_id) && v.target_hash === a.target_hash && v.voted_at >= a.opened_at &&
      v.voted_at < a.deadline &&
      ['approve', 'reject'].includes(v.choice)
    ),
    '承認票の正本が不正です。',
  );
  const yes = all.filter((v) => v.choice === 'approve').length,
    no = all.filter((v) => v.choice === 'reject').length;
  return { passed: yes >= required, denied: rejectVotes > 0 && no >= rejectVotes };
}
function target(record: CaseRecord, spec: SeriousSpec, opening = false) {
  const c = getCase(record.id), j = judgment(record.id);
  check(
    c && j && c.guild_id === record.guild_id && c.guild_id === j.guild_id && c.accused_id === j.user_id &&
      c.law_id === j.law_id && c.offense_code === j.offense_code && j.live === 1,
    '事件・判決・新制度の執行経路を確認できません。',
  );
  check(
    (c.workflow_handler === 'sanction_execution' && ['ready', 'applying'].includes(j.state) && !c.finalized_at) ||
      (!opening && c.workflow_handler === 'terminal' && c.status === 'final' && !!c.finalized_at &&
        j.state === 'active'),
    '独立裁判後の執行段階ではありません。',
  );
  if (opening) {
    check(
      c.workflow_handler === 'sanction_execution' && j.state === 'ready' && j.live === 1 &&
        getGovernanceGuild(c.guild_id)?.enforcement_mode === 'live',
      '実執行の承認を開始できません。',
    );
  }
  const law = lawForCase(c),
    legal = constitutionForSubject('case', c),
    instance = getWorkflowInstance('case', c.id);
  check(
    law.id === j.law_id && law.content_hash === j.law_hash && legal?.rules && !legal.rules.recovery &&
      instance?.legal_snapshot_hash && instance.workflow_key === 'criminalCase',
    '当時の法令を確認できません。',
  );
  const chain: unknown = JSON.parse(j.panels_json);
  check(Array.isArray(chain) && chain.length >= 2 && chain.length <= 3, '裁判記録が不足しています。');
  let original: any;
  for (const [i, raw] of chain.entries()) {
    const p = raw as PanelProof, phase = (['police', 'trial', 'appeal'] as const)[i];
    check(
      phase && p.phase === phase && typeof p.panelId === 'string' && typeof p.stage === 'string',
      '裁判の順序が不正です。',
    );
    const verified = verifyCivicPanel(c, phase, p.panelId, p.stage, original);
    check(canonicalJson(verified) === canonicalJson(p), '裁判判断を再現できません。');
    original = p.sentence;
  }
  const final = chain.at(-1) as PanelProof, trial = chain[1] as PanelProof;
  check(
    final.phase !== 'police' && final.panelId === c.panel_id &&
      canonicalJson(final.sentence) === canonicalJson(spec) &&
      (spec.kind === 'prison' || spec.kind === 'life') && /^[a-f0-9]{64}$/.test(spec.profileHash) &&
      Number.isSafeInteger(spec.approvals) && spec.approvals >= 1 && spec.approvals <= 100 &&
      (spec.kind === 'prison'
        ? Number.isSafeInteger(spec.durationSeconds) && Number(spec.durationSeconds) > 0 &&
          spec.reviewSeconds === null
        : spec.durationSeconds === null && Number.isSafeInteger(spec.reviewSeconds) &&
          Number(spec.reviewSeconds) > 0),
    '判決の重大処分と承認対象が一致しません。',
  );
  const notice = db.prepare<[number, string], { thread_id: string; message_id: string; deadline: number | null }>(
    'SELECT thread_id,message_id,deadline FROM civic_judgment_notices WHERE case_id=? AND panel_id=?',
  ).get(c.id, trial.panelId);
  const finalNotice = db.prepare<[number, string], { thread_id: string; message_id: string }>(
    'SELECT thread_id,message_id FROM civic_judgment_notices WHERE case_id=? AND panel_id=?',
  ).get(c.id, final.panelId);
  const appeal = getAppeal(c.id);
  check(
    notice?.thread_id === c.public_thread_id && !!notice.message_id &&
      finalNotice?.thread_id === c.public_thread_id &&
      !!finalNotice.message_id && notice.deadline === j.appeal_until && j.appeal_until &&
      (final.phase === 'appeal'
        ? appeal?.status === 'upheld' && !!appeal.decided_at
        : appeal
        ? appeal.status === 'withdrawn' && !!appeal.decided_at
        : j.appeal_until <= Date.now()),
    '上訴期間と最終判決を確認できません。',
  );
  const stages = Object.values(legal.rules.workflows.criminalCase.states).filter((s) =>
    s.handler === 'human_approval'
  );
  check(stages.length === 1, '重大処分の独立人間承認を一意に特定できません。');
  const stage = stages[0]!;
  check(
    stage.config.scope === 'trusted' && stage.config.excludeParties === true && stage.config.veto == null &&
      stage.config.users === undefined && stage.config.roles === undefined &&
      Number.isSafeInteger(stage.config.rejectVotes) && Number(stage.config.rejectVotes) >= 0 &&
      Number(stage.config.rejectVotes) <= 100 &&
      stage.duration &&
      spec.approvals >= Math.max(legal.policy.judiciary.kickApprovals, legal.policy.judiciary.banApprovals),
    '組織法A3の独立承認要件を確認できません。',
  );
  const period = durationMilliseconds(stage.duration);
  check(Number.isSafeInteger(period) && period > 0, '承認期間が不正です。');
  const offense = law.provisions.offenses?.find((o) => o.code === c.offense_code);
  const article = offense?.civic && typeof offense.civic === 'object' && 'article' in offense.civic
    ? String(offense.civic.article)
    : null;
  check(article && article.length <= 80, '適用条文を確認できません。');
  const statute = offense ? readCivicStatute(offense) : null;
  check(
    statute && statute.options.some((option) => canonicalJson(option) === canonicalJson(spec)) &&
      Array.isArray(statute.scopeChannelIds) && statute.scopeChannelIds.length > 0,
    '成立法の重大処分または適用チャンネルを確認できません。',
  );
  const hash = sha256(
    canonicalJson({
      caseId: c.id,
      guildId: c.guild_id,
      userId: c.accused_id,
      reporterId: c.reporter_id,
      lawId: j.law_id,
      lawHash: j.law_hash,
      offenseCode: j.offense_code,
      live: j.live,
      panels: j.panels_json,
      legalHash: instance.legal_snapshot_hash,
      finalDecision: final.decisionId,
      spec,
      rejectVotes: stage.config.rejectVotes,
      scope: stage.config.scope,
      duration: stage.duration,
    }),
  );
  return {
    c,
    j,
    law,
    article,
    final,
    hash,
    required: spec.approvals,
    rejectVotes: Number(stage.config.rejectVotes),
    period,
    sentenceLabel: sentenceLabel(final.sentence),
    scopeChannelIds: statute.scopeChannelIds,
    trialRecordUrl: `https://discord.com/channels/${c.guild_id}/${notice.thread_id}/${notice.message_id}`,
    finalRecordUrl:
      `https://discord.com/channels/${c.guild_id}/${finalNotice.thread_id}/${finalNotice.message_id}`,
  };
}
function pinned(a: Approval, record: CaseRecord, spec: SeriousSpec) {
  const t = target(record, spec);
  const g = getGovernanceGuild(t.c.guild_id);
  check(
    a.guild_id === t.c.guild_id && a.target_hash === t.hash && a.deadline === a.opened_at + t.period &&
      a.channel_id === (g && civicPublicNoticeChannel(g)) && a.trusted_role_id === g?.trusted_role_id && a.message_id &&
      roster(a).length >= t.required,
    '承認対象・名簿・公開カードを確認できません。',
  );
  return t;
}
function asChannel(value: unknown): CardChannel | null {
  if (!value || typeof value !== 'object') return null;
  const c = value as Partial<CardChannel>;
  return typeof c.id === 'string' && typeof c.send === 'function' && typeof c.messages?.fetch === 'function' &&
      typeof c.permissionsFor === 'function'
    ? c as CardChannel
    : null;
}
function readable(ch: CardChannel, who: GuildMember | object) {
  const p = ch.permissionsFor(who);
  return p?.has(PermissionFlagsBits.ViewChannel) === true && p.has(PermissionFlagsBits.ReadMessageHistory);
}
function isMissing(error: unknown, code: number) {
  return !!error && typeof error === 'object' && (error as { code?: unknown; status?: unknown }).code === code &&
    (error as { status?: unknown }).status === 404;
}
async function freshMember(guild: Guild, id: string): Promise<GuildMember | null> {
  try {
    return await guild.members.fetch({ user: id, force: true, cache: false });
  } catch (e) {
    if (isMissing(e, 10007)) return null;
    throw e;
  }
}
async function card(guild: Guild, a: Approval): Promise<CardChannel> {
  const g = getGovernanceGuild(guild.id);
  check(
    g?.status === 'active' && civicPublicNoticeChannel(g) === a.channel_id && g.trusted_role_id === a.trusted_role_id &&
      a.guild_id === guild.id && a.message_id,
    '公開承認カードの所在を確認できません。',
  );
  const ch = asChannel(await guild.channels.fetch(a.channel_id, { force: true, cache: false }));
  check(
    ch && guild.roles.everyone && readable(ch, guild.roles.everyone) && guild.members.me &&
      readable(ch, guild.members.me),
    '公開カードの閲覧権限を確認できません。',
  );
  let m: Message;
  try {
    m = await ch.messages.fetch({ message: a.message_id, force: true, cache: false });
  } catch (e) {
    if (isMissing(e, 10008)) throw new Error('公開承認カードがありません。');
    throw e;
  }
  check(
    m?.id === a.message_id && m.channelId === a.channel_id && m.author?.id === guild.client.user?.id &&
      a.card_text && m.content === a.card_text,
    '公開承認カードの正本を確認できません。',
  );
  const ids: (string | undefined)[] = [];
  for (const row of m.components) {
    if (!('components' in row)) continue;
    for (const component of row.components) {
      const button = component as unknown as {
        customId?: string;
        data?: { custom_id?: string; disabled?: boolean };
        disabled?: boolean;
      };
      check(button.disabled !== true && button.data?.disabled !== true, '承認カードのボタンが無効です。');
      ids.push(button.customId ?? button.data?.custom_id);
    }
  }
  check(
    ids.length === 2 && ids[0] === customId(a, 'approve') && ids[1] === customId(a, 'reject'),
    '承認カードのボタンを確認できません。',
  );
  return ch;
}
function customId(a: Approval, choice: 'approve' | 'reject') {
  return `gov:civic-serious:${a.case_id}:${a.target_hash.slice(0, 16)}:${choice}`;
}
function buttons(a: Approval) {
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(customId(a, 'approve')).setLabel('執行を承認').setStyle(ButtonStyle.Success),
    new ButtonBuilder().setCustomId(customId(a, 'reject')).setLabel('執行を拒否').setStyle(ButtonStyle.Danger),
  )];
}

/** A stored resolution remains valid after later departures, but its verdict and law are rechecked. */
export function requireSeriousApproval(record: CaseRecord, spec: SeriousSpec): void {
  const a = approval(record.id);
  check(a?.status === 'passed', '重大処分の独立人間承認がありません。');
  const t = pinned(a, record, spec), r = tally(a, t.required, t.rejectVotes);
  check(
    a.resolved_at && a.resolved_at >= a.opened_at && a.resolved_at <= a.deadline && r.passed && !r.denied,
    '独立人間承認を再現できません。',
  );
}
const running = new Map<number, Promise<'pending' | 'passed' | 'denied'>>();
export async function advanceSeriousApproval(
  guild: Guild,
  record: CaseRecord,
  spec: SeriousSpec,
): Promise<'pending' | 'passed' | 'denied'> {
  while (true) {
    const previous = running.get(record.id);
    if (!previous) break;
    await previous.catch(() => undefined);
  }
  const task = advance(guild, record, spec);
  running.set(record.id, task);
  try {
    return await task;
  } finally {
    if (running.get(record.id) === task) running.delete(record.id);
  }
}
async function advance(
  guild: Guild,
  record: CaseRecord,
  spec: SeriousSpec,
): Promise<'pending' | 'passed' | 'denied'> {
  check(guild.id === record.guild_id, '別サーバーの事件です。');
  const t = target(record, spec, true);
  let a = approval(record.id);
  if (!a) {
    const g = getGovernanceGuild(guild.id);
    check(g?.status === 'active', '統治が停止中です。');
    if (!g.trusted_role_id || !snowflake.test(g.trusted_role_id) || g.trusted_role_id === guild.id) {
      return 'denied';
    }
    const noticeChannelId = civicPublicNoticeChannel(g);
    if (!noticeChannelId) return 'denied';
    const ch = asChannel(await guild.channels.fetch(noticeChannelId, { force: true, cache: false }));
    check(
      ch && guild.roles.everyone && readable(ch, guild.roles.everyone) && guild.members.me &&
        readable(ch, guild.members.me) &&
        ch.permissionsFor(guild.members.me)?.has(PermissionFlagsBits.SendMessages),
      '公開投票チャンネルを確認できません。',
    );
    const members = await guild.members.fetch();
    check(
      Number.isSafeInteger(guild.memberCount) && members.size === guild.memberCount,
      '全メンバーを取得できません。',
    );
    const ids = [...members.values()].filter((m) =>
      !m.user.bot && !m.user.system && !m.pending && m.id !== t.c.accused_id &&
      m.id !== t.c.reporter_id && m.roles.cache.has(g.trusted_role_id) && readable(ch, m)
    ).map((m) => m.id).sort();
    if (ids.length < t.required) return 'denied';
    const freshTarget = target(record, spec, true);
    check(
      freshTarget.hash === t.hash && freshTarget.c.guild_id === guild.id,
      '名簿を取得している間に承認対象が変わりました。',
    );
    const opened = Date.now(), deadline = opened + t.period;
    const inserted = db.prepare(`INSERT OR IGNORE INTO civic_serious_approvals
     (case_id,guild_id,target_hash,roster_json,trusted_role_id,status,opened_at,deadline,channel_id)
     VALUES(?,?,?,?,?,'posting',?,?,?)`).run(
      t.c.id,
      guild.id,
      t.hash,
      canonicalJson(ids),
      g.trusted_role_id,
      opened,
      deadline,
      ch.id,
    );
    a = approval(t.c.id);
    check(a, '承認ラウンドを保存できません。');
    if (inserted.changes) {
      const records = t.trialRecordUrl === t.finalRecordUrl
        ? `[判決を読む](${t.trialRecordUrl})`
        : `[一審](${t.trialRecordUrl}) ・ [上訴審](${t.finalRecordUrl})`;
      const text = `**重大処分の承認　事件 #${t.c.id}**　${records}\n` +
        `法 #${t.law.id}・条文 ${t.article} (${t.c.offense_code})\n` +
        `法定の判決　${t.sentenceLabel}\n` +
        `適用チャンネル ${t.scopeChannelIds.map((id) => `<#${id}>`).join(' ')}\n` +
        `承認条件　対象の${ids.length}人のうち${t.required}人以上の承認\n` +
        `受付期限 <t:${Math.floor(deadline / 1000)}:F>（<t:${Math.floor(deadline / 1000)}:R>） / ` +
        `${
          t.rejectVotes > 0 ? '拒否 ' + t.rejectVotes + '票で否決' : '拒否票の即時否決なし'
        }。名簿外・当事者・botは投票不可。`;
      check(text.length <= 2000, '公開承認カードが長すぎます。');
      db.prepare("UPDATE civic_serious_approvals SET card_text=? WHERE case_id=? AND status='posting'").run(
        text,
        a.case_id,
      );
      try {
        const sent = await ch.send({ content: text, components: buttons(a), allowedMentions: { parse: [] } });
        check(sent?.id && sent.channelId === ch.id, '公示結果を確認できません。');
        const publishedTarget = target(record, spec, true);
        check(
          publishedTarget.hash === a.target_hash && publishedTarget.c.guild_id === guild.id,
          '公示中に承認対象が変わりました。受付を停止します。',
        );
        db.prepare(
          "UPDATE civic_serious_approvals SET message_id=?,status='pending' WHERE case_id=? AND status='posting' AND target_hash=?",
        )
          .run(sent.id, a.case_id, a.target_hash);
      } catch (error) {
        db.prepare(
          "UPDATE civic_serious_approvals SET status='denied',reason=? WHERE case_id=? AND status='posting'",
        ).run(String(error), a.case_id);
        return 'denied';
      }
      a = approval(t.c.id)!;
    }
  }
  if (a.status === 'posting') return Date.now() < a.deadline ? 'pending' : 'denied';
  if (a.status === 'denied') return 'denied';
  if (a.status === 'pending' && Date.now() >= a.deadline) {
    db.prepare(
      "UPDATE civic_serious_approvals SET status='denied',reason='expired',resolved_at=? WHERE case_id=? AND status='pending'",
    )
      .run(Date.now(), a.case_id);
    return 'denied';
  }
  pinned(a, record, spec);
  await card(guild, a);
  if (a.status === 'passed') {
    requireSeriousApproval(record, spec);
    return 'passed';
  }
  const verifiedVotes = Date.now() < a.deadline ? await liveTally(guild, a) : null;
  const decision = db.transaction((): 'pending' | 'passed' | 'denied' => {
    const latest = approval(a.case_id);
    check(latest && latest.target_hash === a.target_hash, '承認対象が変わりました。');
    if (latest.status === 'denied') return 'denied';
    if (latest.status === 'passed') return 'passed';
    check(latest.status === 'pending', '承認カードが公示されていません。');
    const current = pinned(latest, record, spec),
      r = tally(latest, current.required, current.rejectVotes),
      at = Date.now();
    if (verifiedVotes) {
      check(
        sameVotes(votes(latest), verifiedVotes),
        '承認資格の確認中に投票が更新されました。次の再確認まで執行しません。',
      );
    }
    const denied = r.denied || at >= latest.deadline;
    if (!denied && !r.passed) return 'pending';
    db.prepare('UPDATE civic_serious_approvals SET status=?,reason=?,resolved_at=? WHERE case_id=? AND status=?')
      .run(
        denied ? 'denied' : 'passed',
        denied ? (r.denied ? 'rejected' : 'expired') : null,
        at,
        latest.case_id,
        'pending',
      );
    return denied ? 'denied' : 'passed';
  })();
  if (decision === 'passed') requireSeriousApproval(record, spec);
  return decision;
}
function sameVotes(left: Vote[], right: Vote[]): boolean {
  const order = (rows: Vote[]) =>
    rows.map((v) => ({ user_id: v.user_id, choice: v.choice, target_hash: v.target_hash, voted_at: v.voted_at }))
      .sort((x, y) => x.user_id.localeCompare(y.user_id));
  return canonicalJson(order(left)) === canonicalJson(order(right));
}
async function liveTally(guild: Guild, a: Approval): Promise<Vote[]> {
  const g = getGovernanceGuild(guild.id);
  check(g?.trusted_role_id && snowflake.test(g.trusted_role_id), '承認者資格を確認できません。');
  check(g.trusted_role_id === a.trusted_role_id, '承認者ロールが変わりました。');
  const ch = await card(guild, a);
  const snapshot = votes(a);
  for (const v of snapshot) {
    const m = await freshMember(guild, v.user_id);
    check(
      m && !m.user.bot && !m.user.system && !m.pending && m.roles.cache.has(g.trusted_role_id) && readable(ch, m),
      '投票者の現在の資格を確認できません。',
    );
  }
  tally(a, Number.MAX_SAFE_INTEGER, 0, snapshot);
  return snapshot;
}
export async function handleSeriousApproval(interaction: ButtonInteraction): Promise<boolean> {
  if (!interaction.customId.startsWith('gov:civic-serious:')) return false;
  const respond = async (message: string) => {
    if (interaction.deferred && !interaction.replied) {
      await interaction.editReply({ content: message, allowedMentions: { parse: [] } });
    } else if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: message, flags: MessageFlags.Ephemeral });
    }
  };
  try {
    const match = /^gov:civic-serious:(\d+):([a-f0-9]{16}):(approve|reject)$/.exec(interaction.customId);
    check(
      match && interaction.guild && !interaction.user.bot && !interaction.user.system,
      'このカードでは投票できません。',
    );
    const a = approval(Number(match[1]));
    check(
      a?.status === 'pending' && a.guild_id === interaction.guild.id && match[2] === a.target_hash.slice(0, 16) &&
        interaction.channelId === a.channel_id && interaction.message.id === a.message_id &&
        Date.now() < a.deadline,
      'この承認カードの受付は終了しました。',
    );
    const c = getCase(a.case_id), j = judgment(a.case_id);
    check(
      c && j?.state === 'ready' && c.workflow_handler === 'sanction_execution' && !c.finalized_at &&
        c.accused_id !== interaction.user.id && c.reporter_id !== interaction.user.id &&
        roster(a).includes(interaction.user.id),
      'この事件の承認資格がありません。',
    );
    const final = (JSON.parse(j.panels_json) as PanelProof[]).at(-1);
    const sentence = final?.sentence as unknown as SeriousSpec | undefined;
    check(sentence && (sentence.kind === 'prison' || sentence.kind === 'life'), '承認する重大処分がありません。');
    const t = pinned(a, c, sentence);
    if (!interaction.replied && !interaction.deferred && typeof interaction.deferReply === 'function') {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    }
    const ch = await card(interaction.guild, a),
      m = await freshMember(interaction.guild, interaction.user.id),
      g = getGovernanceGuild(interaction.guild.id);
    check(
      m && g?.trusted_role_id && m.roles.cache.has(g.trusted_role_id) && !m.user.bot && !m.user.system &&
        !m.pending &&
        readable(ch, m),
      '現在の承認資格を確認できません。',
    );
    const choice = match[3] as 'approve' | 'reject';
    db.transaction(() => {
      const latest = approval(a.case_id);
      check(
        latest?.status === 'pending' && latest.target_hash === a.target_hash &&
          Date.now() < latest.deadline,
        '承認受付が終了しました。',
      );
      pinned(latest, c, sentence);
      db.prepare(`INSERT INTO civic_serious_votes(case_id,user_id,choice,target_hash,voted_at) VALUES(?,?,?,?,?)
       ON CONFLICT(case_id,user_id) DO UPDATE SET choice=excluded.choice,target_hash=excluded.target_hash,voted_at=excluded.voted_at`)
        .run(a.case_id, m.id, choice, a.target_hash, Date.now());
      if (tally(latest, t.required, t.rejectVotes).denied) {
        db.prepare(
          "UPDATE civic_serious_approvals SET status='denied',reason='rejected',resolved_at=? WHERE case_id=? AND status='pending'",
        )
          .run(Date.now(), a.case_id);
      }
    })();
    await respond(choice === 'approve' ? '承認票を記録しました。' : '拒否票を記録しました。');
  } catch (error) {
    await respond(error instanceof Error ? error.message : '承認票を確認できませんでした。');
  }
  return true;
}
