import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  escapeMarkdown,
  type Guild,
  type GuildMember,
  InteractionContextType,
  type Message,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { db } from '../db.js';
import { getActiveConstitution, getCase, getGovernanceGuild } from './db.js';
import { getCivicPolicy } from './civic-policy.js';
import { civicObserverCanRead, roster, textChannel } from './civic-ballot-discord.js';
import { pardonAuthority } from './civic-penalties.js';
import { validObserverRole } from './civic-observer.js';
import { governanceActionAllowed } from './restrictions.js';
import { releaseCivicEffects } from './civic-justice.js';
import {
  cancelPardon,
  consentPardon,
  eligiblePardonCase,
  expirePardons,
  getPardon,
  openPardons,
  type Pardon,
  proposePardon,
} from './civic-pardon.js';
import type { GovernanceCommand } from './types-service.js';

db.exec(`CREATE TABLE IF NOT EXISTS civic_pardon_cards(
pardon_id INTEGER PRIMARY KEY REFERENCES civic_pardons(id),channel_id TEXT NOT NULL,message_id TEXT UNIQUE NOT NULL,finished INTEGER NOT NULL DEFAULT 0)`);
const card = db.prepare<[number], { channel_id: string; message_id: string; finished: number }>(
  'SELECT * FROM civic_pardon_cards WHERE pardon_id=?',
);
function render(p: Pardon) {
  const active = p.state === 'open';
  const thread = getCase(p.case_id)?.public_thread_id;
  const title = '恩赦 · 事件 #' + p.case_id + (thread ? ' <#' + thread + '>' : '');
  const outcome =
    (active
      ? 'observer 2人の同意で即成立 · 期限 <t:' + Math.floor(p.closes_at / 1000) + ':f>'
      : p.state === 'passed'
      ? '成立'
      : p.state === 'failed'
      ? '失効'
      : '取消') + ' · 同意 ' + p.yes + '/2';
  return {
    content: [title, '提案 <@' + p.proposer_id + '>　' + escapeMarkdown(p.reason), outcome].join('\n'),
    allowedMentions: { parse: [] as never[] },
    components: active
      ? [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId('gov:pardon:' + p.id + ':consent').setLabel('同意する').setStyle(
          ButtonStyle.Success,
        ),
      )]
      : [],
  };
}
export function pardonProposer(member: GuildMember, roleId: string) {
  return !member.pending && !member.user.bot && !member.user.system &&
    (member.id === member.guild.ownerId || member.permissions.has(PermissionFlagsBits.Administrator) ||
      member.roles.cache.has(roleId));
}
const command = new SlashCommandBuilder().setName('pardon').setDescription(
  '終身刑の恩赦を提案します。observer 2人の同意で即成立します',
).setContexts(InteractionContextType.Guild);
command.addIntegerOption((o) => o.setName('case').setDescription('事件番号').setMinValue(1).setRequired(true))
  .addStringOption((o) =>
    o.setName('reason').setDescription('公開する提案理由（個人情報は書かないでください）').setMaxLength(200)
      .setRequired(true)
  );
export const pardonCommand: GovernanceCommand = {
  data: command,
  async execute(i) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const g = i.guild;
    if (!g || i.user.bot || i.user.system) throw Error('サーバー内で利用してください。');
    const policy = getCivicPolicy(getActiveConstitution(g.id)),
      channelId = getGovernanceGuild(g.id)?.procedure_channel_id;
    if (!policy?.observerRoleId || !channelId) throw Error('observerと投票チャンネルが必要です。');
    if (!pardonAuthority(g.id, getActiveConstitution(g.id)?.rules)) {
      throw Error('このサーバーでは恩赦の手続がまだ施行されていません。');
    }
    const member = await g.members.fetch({ user: i.user.id, force: true });
    if (!pardonProposer(member, policy.observerRoleId)) throw Error('管理者またはobserverのみ提案できます。');
    const ch = await g.channels.fetch(channelId, { force: true });
    if (!ch || ch.id !== channelId || ch.guildId !== g.id || !ch.isSendable() || !textChannel(ch)) throw Error('投票チャンネルを確認できません。');
    const ids = await roster(g, policy, ch);
    const reason = i.options.getString('reason', true).replace(/\s+/g, ' ').trim();
    if (/<[@#]|https?:\/\//i.test(reason)) throw Error('リンクとメンションを除いてください。');
    const current = await g.members.fetch({ user: i.user.id, force: true });
    if (
      current.id !== i.user.id || !pardonProposer(current, policy.observerRoleId) ||
      current.roles.cache.has(policy.observerRoleId) !== ids.includes(current.id) ||
      getGovernanceGuild(g.id)?.procedure_channel_id !== channelId ||
      getCivicPolicy(getActiveConstitution(g.id))?.observerRoleId !== policy.observerRoleId
    ) throw Error('提案資格が変わりました。');
    const p = proposePardon(g.id, i.options.getInteger('case', true), i.user.id, ids, reason);
    let m: Message | undefined;
    try {
      m = await ch.send(render(p));
      // A slow send can outlive orphan cleanup and a replacement proposal.
      if (getGovernanceGuild(g.id)?.procedure_channel_id !== ch.id ||
        m.guildId !== g.id || m.channelId !== ch.id || m.author.id !== g.client.user.id ||
        getPardon(g.id, p.id)?.state !== 'open') throw Error('提案の受付が終了しました。');
      db.prepare('INSERT INTO civic_pardon_cards(pardon_id,channel_id,message_id) VALUES(?,?,?)').run(
        p.id,
        ch.id,
        m.id,
      );
    } catch (e) {
      cancelPardon(g.id, p.id);
      await m?.edit(render({ ...p, state: 'cancelled' })).catch(() => {});
      throw e;
    }
    await i.editReply('恩赦を提案しました。 ' + m.url);
  },
};
type Card = NonNullable<ReturnType<typeof card.get>>;
function missingMessage(error: unknown) {
  const failure = error as { code?: number; status?: number } | null;
  return failure?.code === 10008 && failure.status === 404;
}
async function currentCard(g: Guild, c: Card) {
  const ch = await g.channels.fetch(c.channel_id, { force: true });
  if (!ch || ch.id !== c.channel_id || ch.guildId !== g.id || !ch.isSendable() || !textChannel(ch)) {
    throw Error('投票チャンネルを確認できません。');
  }
  const message = await ch.messages.fetch({ message: c.message_id, force: true });
  if (!message || message.id !== c.message_id || message.channelId !== ch.id ||
    message.guildId !== g.id || message.author.id !== g.client.user.id) throw Error('最新の提案を開いてください。');
  return ch;
}
export async function handlePardon(i: ButtonInteraction) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const match = /^gov:pardon:([1-9]\d*):consent$/.exec(i.customId), g = i.guild;
  if (!g || !match || i.user.bot || i.user.system) throw Error('無効な操作です。');
  const id = Number(match[1]), p = getPardon(g.id, id), c = card.get(id);
  if (
    !p || !c || i.channelId !== c.channel_id || i.message.id !== c.message_id ||
    i.message.author.id !== i.client.user.id || getGovernanceGuild(g.id)?.procedure_channel_id !== c.channel_id
  ) throw Error('最新の提案を開いてください。');
  if (!await validObserverRole(g, p.observer_role_id)) throw Error('observerロールを確認できません。');
  const ch = await currentCard(g, c);
  const m = await g.members.fetch({ user: i.user.id, force: true });
  const access = ch.permissionsFor(m);
  if (!civicObserverCanRead(g, ch, p.observer_role_id) ||
    !access?.has(PermissionFlagsBits.ViewChannel) || !access.has(PermissionFlagsBits.ReadMessageHistory)) {
    throw Error('投票チャンネルの閲覧権限を確認できません。');
  }
  if (
    m.id !== i.user.id || m.user.bot || m.user.system || m.pending || !m.roles.cache.has(p.observer_role_id) ||
    getGovernanceGuild(g.id)?.procedure_channel_id !== c.channel_id ||
    !governanceActionAllowed(g.id, m.id, 'vote')
  ) throw Error('observerのみ同意できます。');
  const result = consentPardon(g.id, id, m.id);
  if (result.state === 'passed') {
    await releaseCivicEffects(g).catch((e) => console.error('恩赦後のロール解除を再試行します', e));
  }
  try {
    await i.editReply(
      result.state === 'passed' ? '2人の同意で恩赦が成立しました。' : '同意を記録しました。あと1人で成立します。',
    );
  } finally {
    await syncCard(g, id);
  }
  return true;
}

// Open cards have only one intermediate tally. After a restart, refresh it once.
// Closed cards retain the durable finished flag until Discord confirms the edit.
const displayedConsent = new Set<number>();
const edits = new Map<number, Promise<void>>();
async function syncCard(g: Guild, id: number) {
  const previous = edits.get(id) ?? Promise.resolve();
  const work = previous.then(async () => {
    const c = card.get(id), p = getPardon(g.id, id);
    if (!c || !p || c.finished) return;
    if (getGovernanceGuild(g.id)?.procedure_channel_id !== c.channel_id) {
      // Never copy case details into a channel that has been repurposed.
      if (p.state !== 'open') {
        db.prepare('UPDATE civic_pardon_cards SET finished=1 WHERE pardon_id=?').run(id);
        displayedConsent.delete(id);
        nextCheck.delete(id);
      }
      return;
    }
    if (p.state === 'open' && (!p.yes || displayedConsent.has(id))) return;
    const ch = await g.channels.fetch(c.channel_id);
    if (!ch || ch.id !== c.channel_id || ch.guildId !== g.id || !ch.isTextBased() ||
      getGovernanceGuild(g.id)?.procedure_channel_id !== c.channel_id) return;
    try {
      await ch.messages.edit(c.message_id, render(p));
    } catch (e) {
      if (p.state === 'open' || !missingMessage(e)) throw e;
    }
    if (p.state === 'open') displayedConsent.add(id);
    else {
      displayedConsent.delete(id);
      nextCheck.delete(id);
      db.prepare('UPDATE civic_pardon_cards SET finished=1 WHERE pardon_id=?').run(id);
    }
  }).catch((e: unknown) => console.error('恩赦の表示更新を再試行します', g.id, id, e));
  edits.set(id, work);
  try {
    await work;
  } finally {
    if (edits.get(id) === work) edits.delete(id);
  }
}

// Verify public cards after restart, then at most once per two minutes per proposal.
const nextCheck = new Map<number, number>();
export async function maintainPardons(g: Guild) {
  const now = Date.now();
  expirePardons(g.id, now);
  for (const p of openPardons(g.id)) {
    const c = card.get(p.id);
    if (!c) {
      if (now - p.opened_at > 120000) cancelPardon(g.id, p.id);
      continue;
    }
    if (!eligiblePardonCase(g.id, p.case_id) || getGovernanceGuild(g.id)?.procedure_channel_id !== c.channel_id) {
      cancelPardon(g.id, p.id);
      continue;
    }
    if ((nextCheck.get(p.id) ?? 0) <= now) {
      nextCheck.set(p.id, now + 120000);
      try {
        await currentCard(g, c);
      } catch (error) {
        if (missingMessage(error)) {
          db.transaction(() => {
            cancelPardon(g.id, p.id);
            db.prepare('UPDATE civic_pardon_cards SET finished=1 WHERE pardon_id=?').run(p.id);
          }).immediate();
          displayedConsent.delete(p.id);
          nextCheck.delete(p.id);
        } else console.error('恩赦の提案を再確認します', g.id, p.id, error);
        continue;
      }
    }
    if (p.yes && !displayedConsent.has(p.id)) await syncCard(g, p.id);
  }
  const pending = db.prepare<[string], { id: number }>(
    `SELECT p.id FROM civic_pardons p JOIN civic_pardon_cards c ON p.id=c.pardon_id
 WHERE p.guild_id=? AND p.state!='open' AND c.finished=0`,
  ).all(g.id);
  for (const { id } of pending) {
    nextCheck.delete(id);
    await syncCard(g, id);
  }
}
