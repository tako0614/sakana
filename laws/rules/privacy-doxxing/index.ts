import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuleStatuteSpec, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';
import type { RuleModuleApi } from '../core-civility/index.js';

const SECRET_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: 'Discord Bot/User Token', regex: /\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}\b/ },
  { label: 'OpenAI / Anthropic API Key', regex: /\bsk-(?:proj-|ant-api\d+-)?[A-Za-z0-9_-]{32,}\b/ },
  { label: 'GitHub Personal Access Token', regex: /\b(?:ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{40,})\b/ },
  { label: 'AWS Access Key ID', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Private Key PEM Block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/ },
];

export function detectSensitiveLeak(content: string): string | null {
  for (const pat of SECRET_PATTERNS) {
    if (pat.regex.test(content)) return pat.label;
  }
  return null;
}

export const PRIVACY_DOXXING_RULE_SPEC: RuleStatuteSpec = {
  ruleCode: 'R-02',
  domain: 'rules/privacy-doxxing',
  title: '個人情報・認証鍵漏洩保護法',
  summary: '認証トークン・APIキー・秘密鍵（PEM等）の公開漏洩を決定論的コードで即時保護削除し、本人へ非公開通知します。',
  severity: 'high',
  detectionMode: 'deterministic',
  prohibitedBehaviors: [
    'Discord Token・OpenAI/Anthropic APIキー・GitHub PAT・AWSアクセスキー・SSH/PGP秘密鍵の公開投稿',
    '他者の非公開な個人情報（住所・電話番号・本名等）を同意なく晒す行為（ドクシング）',
  ],
  protectedBoundaries: [
    'ダミー値（例: sk-xxxx、EXAMPLE_KEY）を用いたプログラミング相談やコード例は保護されます',
    '公開済みのハンドルネーム・GitHub公開プロフィール・本人が意図的に公開したポートフォリオURLは問題ありません',
  ],
  enforcementLadder: [
    '1. 漏洩メッセージを数ミリ秒以内に自動削除（悪用防止のための緊急保護）',
    '2. 投稿者本人へ非公開DMで「漏洩種別」と「速やかなキー失効の案内」を送付',
    '3. 誤爆漏洩の場合は罰則ではなく保護目的であり、非公開DM弁明で即座に無罪クローズ可能',
  ],
  liveParameters: {
    protectedPatternCount: SECRET_PATTERNS.length,
    instantProtectiveDelete: true,
    privateDmOnly: true,
  },
};

export function createPrivacyDoxxingRule(): LawModule<RuleModuleApi> {
  const api: RuleModuleApi = {
    getRuleSpec: () => PRIVACY_DOXXING_RULE_SPEC,
  };

  return {
    manifest: {
      domain: 'rules/privacy-doxxing',
      category: 'rule',
      title: PRIVACY_DOXXING_RULE_SPEC.title,
      version: '2.0.0',
      statuteSummary: PRIVACY_DOXXING_RULE_SPEC.summary,
      capabilities: ['discord.read', 'discord.moderate', 'db.polity.read', 'db.polity.write', 'audit.append'],
      dependsOn: ['organs/court'],
      eventTimeoutMs: 3_000,
      ruleSpec: PRIVACY_DOXXING_RULE_SPEC,
    },
    api,
    async onEvent(event: RuntimeEvent, ctx: LawExecutionContext) {
      if (event.type !== 'messageCreate') return;
      const snap = event.message as {
        id: string;
        guildId: string;
        channelId: string;
        authorId: string;
        authorIsBot: boolean;
        content: string;
        raw: unknown;
      };
      if (!snap || snap.authorIsBot || !snap.content) return;

      const leakLabel = detectSensitiveLeak(snap.content);
      if (!leakLabel) return;

      const rawMsg = snap.raw as Message | undefined;
      if (rawMsg && typeof rawMsg.delete === 'function') {
        await rawMsg.delete().catch(() => {});
      }
      const court = ctx.services.get<CourtLawApi>('organs/court');
      if (court) {
        await court.fileViolationCase({
          guildId: snap.guildId,
          ruleId: 'rules/privacy-doxxing',
          targetUserId: snap.authorId,
          channelId: snap.channelId,
          messageId: snap.id,
          severity: 'high',
          evidenceSummary: `秘密情報（${leakLabel}）の公開漏洩を検知し即時保護削除しました。速やかにキーを失効してください。`,
        });
      }
    },
  };
}
