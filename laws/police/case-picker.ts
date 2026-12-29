import type { PolityStorage } from '../../host/physics/storage.js';
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, MessageFlags } from 'discord.js';
import { resolveStatuteForRuleId } from '../conduct/index.js';
import { verdictMetadata } from './case-notifications.js';
import { formatRuleNameJa } from '../shared/polity-utils.js';

interface OpenCase {
  case_id: string;
  status: string;
  rule_id: string;
  evidence_summary: string;
  channel_id?: string | null;
  message_id?: string | null;
  verdict_json?: string | null;
}

// Only render after the guild, owner and case stage have been checked.
// Raw report notes and AI-generated descriptions are not source quotations.
export function privateCaseEvidence(guildId: string, row: OpenCase) {
  const meta = verdictMetadata(row.verdict_json);
  const statute = resolveStatuteForRuleId(String(meta.statuteId || row.rule_id));
  const label = statute ? `第${statute.articleNo}条　${statute.title}` : formatRuleNameJa(row.rule_id);
  const ids = [guildId, row.channel_id, row.message_id];
  const link = ids.every(id => id && /^\d{16,20}$/.test(id))
    ? '[元の投稿を開く](https://discord.com/channels/' + ids.join('/') + ')' : '';
  const timestamp = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
    ? '<t:' + Math.floor(v / 1000) + ':f>' : '';
  const when = timestamp(meta.occurredAtMs);
  const deadline = row.status === 'awaiting_defense' ? timestamp(meta.defenseDeadlineMs) : '';
  const summary = row.evidence_summary.split(/通報メモ(?:（チャンネル全体捜査）)?[:：]|\n追加根拠/u, 1)[0]!;
  const quoted = summary.match(/(?:^|\n)(?:対象発言|直近発言)[:：]\s*([\s\S]+)/u)?.[1];
  const saved = typeof meta.observedPost === 'string' ? meta.observedPost : quoted;
  const media = summary.match(/^【通報画像】確認用画像([0-3])枚/u)?.[1];
  const snippet = (saved || (row.rule_id !== 'police/member-report' ? summary : '')).trim();
  const text = snippet.replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/gu, ' ')
    .replace(/([\\*_~`|<>\[\]@])/gu, '\\$1').replace(/https?:\/\//giu, m => m.replace(':', '：'));
  const excerpt = (max: number) => text.length > max ? text.slice(0, max - 1) + '…' : text;
  const source = [when, link].filter(Boolean).join('　');
  const detail = [
    '**' + label + '**', source,
    text ? (saved ? '**対象投稿の抜粋**' : '**検知記録**') + '\n> ' + excerpt(1250) : '保存された投稿本文はありません。',
    media ? '添付の確認記録　静止画 ' + media + ' 枚' : '',
    deadline ? '弁明期限　' + deadline : '',
    'この証拠欄は本人だけに表示されます。下の回答は裁判所で公開されます。',
  ].filter(Boolean).join('\n');
  return { label, detail, source, preview: excerpt(105) || (media ? '添付画像 ' + media + ' 枚' : '保存された本文なし') };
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
    const evidence = privateCaseEvidence(guildId, row);
    return [number + '**' + evidence.label + '**　`' + row.case_id + '`', evidence.source, '> ' + evidence.preview].filter(Boolean).join('\n');
  });
  return {
    content: ['**受付中の案件**', ...lines, 'ボタンを押すと入力欄が開きます。提出は1回限りで、内容と判決は #裁判所 に公開されます。'].join('\n').slice(0, 1950),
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
