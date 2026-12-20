import type { Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';

const SECRET_PATTERNS: readonly { readonly label: string; readonly regex: RegExp }[] = [
  { label: 'Discord Token', regex: /\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}\b/ },
  { label: 'OpenAI/Secret Key', regex: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/ },
  { label: 'GitHub PAT', regex: /\bghp_[A-Za-z0-9]{36}\b/ },
];

export function detectSensitiveLeak(content: string): string | null {
  for (const pat of SECRET_PATTERNS) {
    if (pat.regex.test(content)) return pat.label;
  }
  return null;
}

export function createPrivacyDoxxingRule(): LawModule {
  return {
    manifest: {
      domain: 'rules/privacy-doxxing',
      category: 'rule',
      title: '個人情報・認証鍵漏洩保護法',
      version: '1.0.0',
      statuteSummary: '認証トークン・秘密鍵の誤爆漏洩を決定論的コードで即時保護削除し、本人へ非公開通知。',
      capabilities: ['discord.read', 'discord.moderate', 'db.polity.read', 'db.polity.write', 'audit.append'],
      dependsOn: ['organs/court'],
      eventTimeoutMs: 3_000,
    },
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
