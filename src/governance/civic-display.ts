import { type CivicIssue, issueDecision } from './civic-store.js';

export const civicHourLabel = (hour: number): string =>
  hour === 12 ? '正午' : hour < 12 ? `午前${hour}時` : `午後${hour - 12}時`;

export const decisionLabel = {
  maintain: '現状維持',
  guidance: '案内を改善',
  amend: '改正を検討',
  enact: '新設を検討',
};
export const civicPublicText = (text: string, length: number): string =>
  text
    .replace(/<t:\d+(?::[a-z])?>/gi, '［時刻］')
    .replace(/[\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/<[@#][!&]?\d+>|\b\d{16,22}\b|@(?:everyone|here)/gi, '［非表示］')
    .replace(/https?:\/\/[^\s]+/gi, '［リンク省略］')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '［連絡先］')
    .replace(/@[\p{L}\p{N}_-]+/gu, '［参加者］')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/[*_~`|\[\]]/g, '').trim().slice(0, length);

export function civicMarker(id: number): string {
  return `[議会事案 #${id}]`;
}

export function archivedFeedbackContent(row: CivicIssue): string {
  const item = issueDecision(row);
  return [
    `[議論 #${row.id}]`,
    `**受付終了**　${decisionLabel[item.decision]}`,
    civicPublicText(item.summary,420),
    '**理由**　'+civicPublicText(item.reason,300),
    '**別案**　'+civicPublicText(item.alternatives,260),
  ].join('\n');
}

export function civicDiscussionName(row: CivicIssue): string {
  const prefix = row.conclusion === 'owner_restart' ? '終了・' : '';
  return `${prefix}議論${row.id}・${civicPublicText(issueDecision(row).title, 80)}`;
}

/** The starter remains the public notice, including after status changes and sync. */
export function civicDiscussionContent(
  row: CivicIssue,
  hours: number,
  until: number | null,
  progress?: string,
): string {
  const item = issueDecision(row);
  if (row.ended_at !== null && row.conclusion === 'owner_restart') {
    return [
      civicMarker(row.id),
      `## 終了｜議案 #${row.proposal_id}　${civicPublicText(item.title,95)}`,
      '採決せずに終了しました。',
      civicPublicText(item.summary,480),
      `**検討理由**　${civicPublicText(item.reason,280)}`,
      `**別案**　${civicPublicText(item.alternatives,210)}`,
    ].join('\n');
  }
  const directReview = hours <= 0 || (until !== null && row.opened_at !== null && until <= row.opened_at);
  return [
    civicMarker(row.id),
    !row.ended_at && !row.ready_at && (!until || Date.now()<until)
      ? '**法案を検討中**　ここでの意見をもとに、法案を採決に進めるか審査します。'
      : !row.ended_at && directReview
      ? '**審議中（自律進行）**　AIが法案の作成・検証・憲法審査を進め、公開投票（オブザーバー確認）にかけます。'
      : '',
    `## ${civicPublicText(item.title, 95)}`,
    civicPublicText(item.summary, 480),
    `**${decisionLabel[item.decision]}**　${civicPublicText(item.reason, 280)}`,
    `**別案**　${civicPublicText(item.alternatives, 210)}`,
    directReview
      ? 'このスレッドにはいつでも意見を書き込めます（返信やリアクションは票には数えません）。'
      : until === null
      ? `公開から${hours}時間の返信を参考にします。`
      : `<t:${Math.ceil(until / 1000)}:F> より前の返信を参考にします。`,
    row.ended_at === null
      ? (directReview ? '' : '返信は何度でもできます。返信やリアクションは票に数えません。')
      : '審議は終了しました。',
    progress,
  ].filter(Boolean).join('\n').slice(0, 2000);
}
