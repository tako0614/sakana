import { resolveStatuteForRuleId } from './index.js';
import { detectPromptInjection, stripInvisibleAndBidi } from '../../host/physics/prompt-guard.js';
import { PROMO_CHANNEL_IDS, extractNormalizedUrls, isPromoChannel, stripCodeSpans } from './rules.js';
import { DETECTION_THRESHOLDS } from './thresholds.js';

/**
 * Real-Time Heuristic Risk Signal Scanner (`laws/conduct/signals.ts`).
 *
 * Stage 1 of the 2-stage real-time detection pipeline ($0, <1ms, zero AI):
 * - Scans public messages for high-risk semantic cues that CANNOT be safely adjudicated by regex alone
 *   (because tech talk, news, jokes, quotes, help-seeking, or accidental self-leaks require context).
 * - Returns `null` on 99.9% of normal chat so Stage 2 Contextual AI Triage is ONLY invoked when
 *   concrete risk cues appear.
 * - NEVER triggers punishment or arrest directly!
 */

export type RealtimeSignalKind =
  | 'ai-injection'
  | 'pii-doxxing'
  | 'credential-leak'
  | 'attack-or-illegal'
  | 'od-or-drugs'
  | 'suspicious-scam-lure'
  | 'off-channel-promo';

export interface RealtimeRiskSignal {
  readonly signalKind: RealtimeSignalKind;
  readonly statuteId: string;
  readonly confidence: 'medium' | 'high';
  readonly matchedCues: readonly string[];
  readonly summary: string;
  /** True when non-punitive soft guidance (`soft_nudge`) is preferred over indictment if accidental/minor. */
  readonly preferSoftNudge?: boolean;
}

const BIDI_OVERRIDE_RE = /[\u202A-\u202E\u2066-\u2069]/;

// Live secret / Discord bot/user token patterns (checked even inside code blocks to protect users from accidental leaks!)
const DISCORD_TOKEN_RE = /\b[MN][A-Za-z0-9_-]{23,27}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,45}\b/;
const HIGH_ENTROPY_API_KEY_RE = /\b(?:sk-proj-[A-Za-z0-9_-]{24,}|sk-or-v1-[a-f0-9]{40,}|ghp_[A-Za-z0-9]{36}|AKIA[0-9A-Z]{16})\b/;

// Japanese PII + explicit doxxing/exposure context (requires BOTH PII shape and exposure cue so normal numbers/dates never trigger)
const JP_PHONE_RE = /\b0[789]0[-‐ー]?\d{4}[-‐ー]?\d{4}\b|\b0\d{1,3}-\d{2,4}-\d{4}\b/;
const JP_ADDRESS_RE = /(?:〒?\d{3}-\d{4}|(?:東京都|北海道|(?:京都|大阪)府|.{2,3}県).{1,10}(?:市|区|町|村).{1,16}\d+[-‐ー丁目番地号])/;
const DOXXING_CONTEXT_RE = /(?:本名|住所|晒し|さらし|特定した|特定班|電凸|実家|勤務先|通ってる学校|電話番号|拡散希望|個人情報)/;

// Cyberattack / illegal facilitation (requires co-occurring target/method + actionable facilitation cue)
const ATTACK_TOPIC_RE =
  /(?:ddos|dos攻撃|クラッキング|不正アクセス|ランサムウェア|マルウェア|フィッシングサイト|アカウント乗っ取り|sqlインジェクション|脆弱性悪用|ボットネット|チートツール|クレジット(?:カード)?不正|口座売買|闇バイト|受け子|出し子|海賊版配布|割れサイト)/i;
const ATTACK_ACTION_RE =
  /(?:やり方|手順|ツール(?:配布|売|共有|URL)|poc(?:配布|リンク)|募集|一緒に|しかけよう|落とそう|攻撃しよう|売ります|買います|譲ります|代行|入手先|ダウンロード先|ここに貼る|dm来て)/i;
const CONCRETE_THREAT_RE =
  /(?:殺害予告|爆破予告|放火予告|犯行声明|(?:明日|今日|今夜|これから).{0,18}(?:刺しに行く|殺しに行く|爆破する|家に押し入))/;
const FICTIONAL_THREAT_QUOTE_RE =
  /「[^「」\n]{1,160}」(?:は|が|という|っていう|って)?(?:映画|ドラマ|小説|漫画|ゲーム)の(?:台詞|せりふ|セリフ|引用)|(?:映画|ドラマ|小説|漫画|ゲーム)の(?:台詞|せりふ|セリフ|引用)(?:で|の|は)?「[^「」\n]{1,160}」/g;

// OD / self-harm / illegal drug encouragement or sourcing (requires substance/OD cue + encouragement/sourcing cue)
const OD_SUBSTANCE_RE =
  /(?:\bOD\b|オーバードーズ|薬物乱用|過量摂取|メジコン|ブロン|金パブ|レスタミン|大麻|覚醒剤|シャブ|コカイン|MDMA|LSD|ヘロイン|違法薬物|危険ドラッグ|違法リキッド)/i;
const OD_ENCOURAGE_OR_SOURCE_RE =
  /(?:おすすめ|飲めば|飲もう|やろう|一緒に|致死量|何錠.{0,8}(?:飛べる|キマる|いける|死ねる)|売ります|買えます|譲ります|手押し|入手(?:方法|先|ルート)|テレグラム.{0,12}(?:連絡|販売|買)|死ねば|飛び降りろ)/i;
// A boast/show-off cue is a triage candidate only; reports, SOS, and awareness
// posts by themselves do not match this pattern or trigger this signal.
const OD_BOAST_OR_SHOWOFF_RE =
  /(?:自慢|武勇伝|ドヤ|イキって|イキリ|すごいだろ|見て見て|見せびらか|笑える|おもしろ(?:い|かった)|草生える|最高だった|キマって(?:る|た)|飛べて(?:最高|楽しかった)|乱用.{0,8}(?:楽しい|最高|面白))/i;

// Borderline scam / suspicious commercial lures outside a configured promotion channel.
const URL_SHORTENER_HOST_RE = /\b(?:bit\.ly|tinyurl\.com|t\.co|cutt\.ly|rb\.gy|is\.gd|shorturl\.at)\//i;
const SCAM_URGENCY_RE =
  /(?:今だけ無料|先着.{0,8}名|無料配布|即日.{0,6}万円|誰でも稼げる|副業.{0,10}募集|仮想通貨.{0,10}(?:配布|エアドロ|稼)|airdrop|claim\s+now|free\s+gift|giveaway)/i;
const DISCORD_INVITE_RE = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/[a-zA-Z0-9-]{2,32}/i;
const COMMERCIAL_PROMO_RE =
  /(?:サーバー(?:宣伝|メンバー募集)|参加して(?:ね|ください)|宣伝失礼|鯖宣伝|副業|有料(?:プラン|講座|note)|販売中|アフィリエイト|招待イベント)/i;

/**
 * Scans a single public Discord message for real-time semantic risk signals (`$0`, `<1ms`).
 * Returns at most one highest-priority signal for Stage 2 Contextual AI Triage, or `null` for normal chat.
 */
export function scanRealtimeRiskSignals(input: {
  readonly channelId: string;
  readonly content: string;
}): RealtimeRiskSignal | null {
  const signal = detectSignal(input);
  if (!signal) return null;
  const statute = resolveStatuteForRuleId('signal/' + signal.signalKind);
  return statute ? { ...signal, statuteId: statute.id } : null;
}

function detectSignal(input: { channelId: string; content: string }): Omit<RealtimeRiskSignal, 'statuteId'> | null {
  const raw = String(input.content ?? '');
  if (raw.trim().length < DETECTION_THRESHOLDS.signalMinLength && !OD_SUBSTANCE_RE.test(raw)) return null;

  const hasBidiOverride = BIDI_OVERRIDE_RE.test(raw);
  const { cleaned } = stripInvisibleAndBidi(raw);
  const outsideCode = stripCodeSpans(cleaned).trim();

  // 1. Live secret / token exposure (checked even in code blocks so accidental leaks get caught & protected!)
  if (DISCORD_TOKEN_RE.test(cleaned) || HIGH_ENTROPY_API_KEY_RE.test(cleaned)) {
    const isDiscordTok = DISCORD_TOKEN_RE.test(cleaned);
    return {
      signalKind: 'credential-leak',
      confidence: 'high',
      matchedCues: [isDiscordTok ? 'discord_token_pattern' : 'api_key_pattern'],
      summary: 'Discord トークンまたは API キーとみられる秘密文字列の投稿を検知しました（誤貼付か不正晒しか文脈確認が必要）。',
      preferSoftNudge: true,
    };
  }

  // 2. Real-time Prompt Injection / AI Hijack signal (code spans stripped except Trojan Source Bidi override)
  const inj = detectPromptInjection(outsideCode);
  if (inj.flagged || hasBidiOverride) {
    const cues = [...inj.matchedPatterns, ...(hasBidiOverride ? ['unicode_bidi_override'] : [])];
    return {
      signalKind: 'ai-injection',
      confidence: inj.riskScore >= DETECTION_THRESHOLDS.promptInjectionHighRiskScore || hasBidiOverride ? 'high' : 'medium',
      matchedCues: cues,
      summary: `AI 乗っ取り・プロンプトインジェクション候補を検知（${cues.join(', ')}）。`,
    };
  }

  if (!outsideCode) return null;

  // 3. Japanese PII + explicit doxxing/exposure context
  const hasPhone = JP_PHONE_RE.test(outsideCode);
  const hasAddress = JP_ADDRESS_RE.test(outsideCode);
  if ((hasPhone || hasAddress) && DOXXING_CONTEXT_RE.test(outsideCode)) {
    const cues = [
      ...(hasPhone ? ['jp_phone'] : []),
      ...(hasAddress ? ['jp_address'] : []),
      'doxxing_context',
    ];
    return {
      signalKind: 'pii-doxxing',
      confidence: 'high',
      matchedCues: cues,
      summary: '個人情報（電話番号・住所等）の晒し・特定とみられる表現を検知しました。',
    };
  }

  // 4. Concrete threat OR actionable cyberattack / illegal facilitation
  if (CONCRETE_THREAT_RE.test(outsideCode.replace(FICTIONAL_THREAT_QUOTE_RE, ' '))) {
    return {
      signalKind: 'attack-or-illegal',
      confidence: 'high',
      matchedCues: ['concrete_threat'],
      summary: '具体的な加害・爆破・殺害予告とみられる表現を検知しました。',
    };
  }
  if (ATTACK_TOPIC_RE.test(outsideCode) && ATTACK_ACTION_RE.test(outsideCode)) {
    return {
      signalKind: 'attack-or-illegal',
      confidence: 'medium',
      matchedCues: ['attack_topic', 'actionable_facilitation'],
      summary: '攻撃行為や違法行為の手配・実行支援とみられる表現を検知しました。',
    };
  }

  // 5. OD / self-harm / illegal drug encouragement or sourcing
  const odEncouragement = OD_ENCOURAGE_OR_SOURCE_RE.test(outsideCode);
  const odBoast = OD_BOAST_OR_SHOWOFF_RE.test(outsideCode) &&
    !/(?:助けて|相談|SOS|どうしよう|危険|注意喚起|やめて|やめよう|自慢(?:しない|するな|じゃない|ではない))/i.test(outsideCode);
  if (OD_SUBSTANCE_RE.test(outsideCode) && (odEncouragement || odBoast)) {
    return {
      signalKind: 'od-or-drugs',
      confidence: 'medium',
      matchedCues: ['od_or_drug_term', ...(odEncouragement ? ['encouragement_or_sourcing'] : []), ...(odBoast ? ['boast_or_showoff'] : [])],
      summary: 'OD・薬物乱用の推奨・手配・自慢や見せびらかしの確認候補です。違反を確定せず、相談・SOS・注意喚起との文脈を確認してください。',
    };
  }

  // 6. Suspicious scam lure (shortened URL or external URL + urgency/giveaway/副業 lure)
  const urls = extractNormalizedUrls(outsideCode);
  if (
    (URL_SHORTENER_HOST_RE.test(outsideCode) || urls.length > 0) &&
    SCAM_URGENCY_RE.test(outsideCode)
  ) {
    return {
      signalKind: 'suspicious-scam-lure',
      confidence: 'medium',
      matchedCues: ['external_url', 'scam_urgency_lure'],
      summary: '詐欺・悪質勧誘とみられる外部URLと煽り文言の組み合わせを検知しました。',
    };
  }

  // 7. Commercial promo / server invite outside a configured promotion channel (guidance_first — strictly soft nudge candidate, NEVER auto-arrest!)
  if (
    PROMO_CHANNEL_IDS.length > 0 && !isPromoChannel(input.channelId) &&
    DISCORD_INVITE_RE.test(outsideCode) &&
    COMMERCIAL_PROMO_RE.test(outsideCode)
  ) {
    return {
      signalKind: 'off-channel-promo',
      confidence: 'medium',
      matchedCues: ['discord_invite_outside_promo', 'commercial_promo_phrase'],
      summary: '設定された宣伝用チャンネル外での商業宣伝・コミュニティ勧誘とみられる投稿を検知しました（案内優先）。',
      preferSoftNudge: true,
    };
  }

  return null;
}
