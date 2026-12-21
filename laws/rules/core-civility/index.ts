import { EmbedBuilder, MessageFlags, SlashCommandBuilder, type ChatInputCommandInteraction, type Message } from 'discord.js';
import type { LawExecutionContext, LawModule, RuleStatuteSpec, RuntimeEvent } from '../../../constitution/types.js';
import type { CourtLawApi } from '../../organs/court/api.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';

export interface RuleModuleApi {
  getRuleSpec(): RuleStatuteSpec;
}

const PHISHING_PATTERNS: readonly RegExp[] = [
  /https?:\/\/(?:dlscord|discorcl|disc0rd|steamcommunitv|steamcommunity-gift|discrod|discord-nitro-free)\.[a-z]{2,}/i,
  /@(?:everyone|here)[\s\S]{0,140}(?:free\s+nitro|無料\s*nitro|steam\s*gift|airdrop|claim\s+gift)/i,
  /https?:\/\/[^\s]*?(?:grabify\.link|iplogger\.org|2no\.co|yip\.su)\b/i,
];

export function matchesPhishingScam(content: string): boolean {
  return PHISHING_PATTERNS.some((re) => re.test(content));
}

export const CORE_CIVILITY_RULE_SPEC: RuleStatuteSpec = {
  ruleCode: 'R-01',
  domain: 'rules/core-civility',
  title: 'フィッシング詐欺・悪意ある誘引の即時遮断法',
  summary: '偽Discord/Steam詐欺URL・IPロガー・悪質な無料配布メンション詐欺を決定論的コードで即時遮断し、安全なコミュニティ空間を保護します。',
  severity: 'high',
  detectionMode: 'deterministic',
  prohibitedBehaviors: [
    'Discord / Steam 等の偽装ドメインを用いたフィッシング詐欺リンクの投稿',
    'IPロガー（Grabify 等）の悪意ある短縮リンク投稿',
    '@everyone / @here を伴う無料Nitro・ギフト詐欺・不正エアドロップ誘導',
  ],
  protectedBoundaries: [
    '通常の雑談・技術議論・ツールの紹介・公式URLの共有は一切制限しません',
    'セキュリティ研究やニュース記事としての安全な解説（実害リンクを含まない議論）は保護されます',
    'ブラックジョークや砕けた会話・意見の対立は本ルールの対象外です',
  ],
  enforcementLadder: [
    '1. 該当メッセージを即時保護削除（被害拡大の防止）',
    '2. 投稿者本人へ非公開DMで理由と案件IDを通知（公開での晒し上げは禁止）',
    '3. 乗っ取り・誤投稿の事情がある場合は非公開DMへ返信して弁明可能',
    '4. 独立司法機関（organs/court）が最小制約原則に基づき審理・必要時のみ期間限定措置',
  ],
  liveParameters: {
    patternCount: PHISHING_PATTERNS.length,
    instantProtectiveDelete: true,
    publicShamingForbidden: true,
  },
};

const rulesCommandBuilder = new SlashCommandBuilder()
  .setName('rules')
  .setDescription('現在このサーバーで実稼働しているサーバールール（行為規範コード）一覧を表示します。');

export function createCoreCivilityRule(): LawModule<RuleModuleApi> {
  const api: RuleModuleApi = {
    getRuleSpec: () => CORE_CIVILITY_RULE_SPEC,
  };

  return {
    manifest: {
      domain: 'rules/core-civility',
      category: 'rule',
      title: CORE_CIVILITY_RULE_SPEC.title,
      version: '2.0.0',
      statuteSummary: CORE_CIVILITY_RULE_SPEC.summary,
      capabilities: ['discord.read', 'discord.moderate', 'discord.commands', 'db.polity.read', 'db.polity.write', 'audit.append'],
      dependsOn: ['organs/court'],
      eventTimeoutMs: 3_000,
      ruleSpec: CORE_CIVILITY_RULE_SPEC,
    },
    api,
    commands: [
      {
        name: 'rules',
        dataJson: rulesCommandBuilder.toJSON() as unknown as Record<string, unknown>,
        async execute(rawInteraction, ctx) {
          const interaction = rawInteraction as ChatInputCommandInteraction;
          const guildId = interaction.guildId;
          const ruleDomains = ctx.services
            .listDomains()
            .filter((d) => d.startsWith('rules/'))
            .sort();
          const specs: RuleStatuteSpec[] = [];
          for (const domain of ruleDomains) {
            const svc = ctx.services.get<Partial<RuleModuleApi>>(domain);
            const spec = svc?.getRuleSpec?.();
            if (spec) specs.push(spec);
          }
          specs.sort((a, b) => a.ruleCode.localeCompare(b.ruleCode));

          const portal = ctx.services.get<WebPortalSyncApi>('society/web-portal');
          const base = portal?.contextUrl(guildId ?? '')?.replace(/\/(?:polity\/)?context$/, '') ?? null;
          const rulesUrl = base && guildId ? `${base}/rules` : null;

          const embed = new EmbedBuilder()
            .setColor('#238636')
            .setTitle('🛡️ 現行サーバールール（Code-as-Statute）')
            .setDescription(
              [
                'このサーバーのルールは**実稼働中のコードそのもの**として定義・執行されています。',
                '違反時の通知・弁明は必ず**非公開DM**で行われ、自由な雑談や建設的議論は保護されます。',
                '詳しい質問は `@Vexちゃん` にそのまま聞いてください。',
                ...(rulesUrl ? [`🔗 詳細・実コード閲覧: ${rulesUrl}`] : []),
              ].join('\n'),
            );

          for (const spec of specs) {
            const sevIcon = spec.severity === 'high' ? '🔴' : spec.severity === 'medium' ? '🟡' : '🟢';
            embed.addFields({
              name: `${sevIcon} ${spec.ruleCode} ${spec.title} (\`${spec.domain}\`)`,
              value: [
                spec.summary,
                `**禁止:** ${spec.prohibitedBehaviors[0] ?? ''}`,
                `**保護:** ${spec.protectedBoundaries[0] ?? ''}`,
              ]
                .join('\n')
                .slice(0, 1020),
            });
          }

          await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
        },
      },
    ],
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
      if (!matchesPhishingScam(snap.content)) return;

      const rawMsg = snap.raw as Message | undefined;
      if (rawMsg && typeof rawMsg.delete === 'function') {
        await rawMsg.delete().catch(() => {});
      }
      const court = ctx.services.get<CourtLawApi>('organs/court');
      if (court) {
        await court.fileViolationCase({
          guildId: snap.guildId,
          ruleId: 'rules/core-civility',
          targetUserId: snap.authorId,
          channelId: snap.channelId,
          messageId: snap.id,
          severity: 'high',
          evidenceSummary: '既知のフィッシング詐欺・悪意あるIPロガーパターンに該当したため即時保護削除しました。',
        });
      }
    },
  };
}
