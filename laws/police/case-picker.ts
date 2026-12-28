import type { PolityStorage } from '../../host/physics/storage.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { formatRuleNameJa } from '../shared/polity-utils.js';

interface OpenCase {
  case_id: string;
  status: string;
  rule_id: string;
  evidence_summary: string;
}

export function casePicker(guildId: string, cases: readonly OpenCase[], ephemeral = true) {
  const rows = cases.slice(0, 5);
  const buttons = new ActionRowBuilder<ButtonBuilder>();
  const lines = rows.map((row, i) => {
    const action = row.status === 'awaiting_defense' ? 'defense' : 'appeal';
    const label = row.status === 'awaiting_defense' ? '弁明する' : '異議を申し立てる';
    const number = rows.length > 1 ? `${i + 1}. ` : '';
    buttons.addComponents(new ButtonBuilder()
      .setCustomId(`polity:court:${action}:${guildId}:${row.case_id}`)
      .setLabel(number + label)
      .setStyle(rows.length === 1 ? ButtonStyle.Primary : ButtonStyle.Secondary));
    return `${number}**${formatRuleNameJa(row.rule_id)}**　\`${row.case_id}\`\n> ${row.evidence_summary.split(/通報メモ(?:（チャンネル全体捜査）)?[:：]/u, 1)[0]!.replace(/\s+/g, ' ').slice(0, 120)}`;
  });
  return {
    content: ['**受付中の案件**', ...lines, 'ボタンを押すと入力欄が開きます。提出は1回限りで、内容と判決は #裁判所 に公開されます。'].join('\n'),
    components: [buttons],
    allowedMentions: { parse: [] as never[] },
    ...(ephemeral ? { flags: MessageFlags.Ephemeral as const } : {}),
  };
}

export function pendingTrialNotice(storage: PolityStorage, caseId: string, userId: string): string | null {
  const row = storage.polityDb.prepare(
    'SELECT verdict_json FROM law_cases WHERE case_id = ? AND target_user_id = ?',
  ).get(caseId, userId) as { verdict_json?: string } | undefined;
  if (!row?.verdict_json) return null;
  try {
    return JSON.parse(row.verdict_json)?.trialPending === true
      ? '提出内容を保存しました。審理を再試行するので、再提出は不要です。' : null;
  } catch { return null; }
}
