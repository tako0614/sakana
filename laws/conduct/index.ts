import { complaintRule } from './complaints.js';
import { DETECTION_THRESHOLDS as detection } from './thresholds.js';
import { definePenalty, penaltyPlan, type Severity, type StatuteSanctionGuideline } from './penalties.js';
export { REPEAT_WINDOW_MS, REPEAT_DAYS, type StatuteSanctionGuideline } from './penalties.js';

// 各条文が検知、審理、執行、公開案内に共通の根拠を与える。時間の単位は分。
export type StatuteEnforcementPosture = 'punitive' | 'guidance_first';

export interface StatuteArrestCriteria {
  /** Default is always `false` (non-arrest indictment) under Constitutional Due Process. */
  readonly defaultArrest: false;
  readonly maxMinutes: number;
  readonly requiredCriterion?: 1 | 2;
  readonly byDetector?: Readonly<Record<string, 1 | 2>>;
  readonly mergeContinuations?: readonly string[];
  /** Exhaustive emergency conditions where temporary `逮捕` (short pre-trial hold) is permitted. */
  readonly allowArrestWhen: readonly string[];
  /** Conditions where `逮捕` is strictly forbidden even if an indictment is filed. */
  readonly forbidArrestWhen: readonly string[];
}

export interface PoliceStatuteDefinition {
  readonly id: string;
  readonly articleNo: number;
  readonly title: string;
  /** Plain 1-line summary shown in `#ルール`, `/rules`, and Web `/rules`. */
  readonly publicLines: readonly string[];
  /** Legitimacy / protected interest (保護法益): why this rule exists and why it is necessary & proportionate. */
  readonly rationale: string;
  /** `punitive`: formal trial & reversible role sanction; `guidance_first`: non-punitive nudge first. */
  readonly enforcementPosture: StatuteEnforcementPosture;
  /** Concrete elements required for a violation (構成要件). */
  readonly elements: readonly string[];
  /** Explicitly protected speech/behavior that MUST NEVER be treated as a violation (対象外・明示的免責). */
  readonly explicitExemptions: readonly string[];
  readonly arrestCriteria: StatuteArrestCriteria;
  readonly sanctionGuideline: StatuteSanctionGuideline;
  /** Deterministic & real-time signal detector IDs linked to this statute. */
  readonly detectorRuleIds: readonly string[];
  /** Human-readable explanation of automated detection (no raw numeric bypass thresholds). */
  readonly detectionSummary: string;
  readonly protectiveGuidance?: Readonly<Record<string, { text: string; removeExposedPost: boolean }>>;
}

/** Optional configured promotion channel. With no value, no channel is reserved. */
const configuredPromo = process.env.POLITY_PROMO_CHANNEL_ID?.trim() ?? '';
export const PROMO_CHANNEL_ID = /^[1-9]\d{15,19}$/.test(configuredPromo) ? configuredPromo : '';

export const INITIAL_SERVER_STATUTES: readonly PoliceStatuteDefinition[] = [
  {
    id: complaintRule.statuteId,
    protectiveGuidance: {
      'credential-leak': {
        text: 'トークンや API キーに見える文字列を検知しました。誤貼付の場合はメッセージを削除し、念のためキーを再発行してください（処罰対象ではありません）。',
        removeExposedPost: true,
      },
    },
    articleNo: 1,
    title: '法令遵守',
    publicLines: [
      '適用される法令を守ってください。' + complaintRule.publicRule,
    ],
    rationale:
      '参加者が安心して活動できるよう、具体的な事実と行為当時に適用される法令に基づいて判断します。',
    enforcementPosture: 'punitive',
    elements: [
      '行為当時に適用される法令に違反する行為全般。以下は例示であり、対象を限定しない。',
      '脅迫、詐欺、アカウントの不正利用、個人情報や私的な画像の無断拡散、未成年者の性的搾取、著作権侵害など',
      complaintRule.condition,
      complaintRule.how,
      'サイバー攻撃や違法行為の具体的な実行支援（悪用手順・攻撃ツールや PoC 入手先の案内、標的の指定、仲間募集、手配・指示）',
      'フィッシングサイトやアカウント乗っ取りを目的とした詐欺リンクの投稿',
      '警告または処分を受けた直後に、同種の具体的な犯行誇示・助長を執拗に繰り返す行為',
    ],
    explicitExemptions: [
      '時事ニュース・判例・法制度・社会問題についての議論や引用',
      '意見や作品への批判、被害の相談、刑法第230条の2の要件を満たす公益に関する事実の指摘',
      '防御目的のセキュリティ解説・一般的な仕組みの説明・技術相談（具体的な悪用手順や標的指定がないもの）',
      '実害・具体的手配・仲間募集を伴わない単なる冗談・軽口・誇張表現・ゲーム内の発言',
      '詐欺手口への注意喚起や被害相談・防御策の共有',
      '本人の API キーやトークンの誤貼付（投稿を保護し、再発行を案内する。処罰しない）',
    ],
    arrestCriteria: {
      defaultArrest: false,
      maxMinutes: 30,
      byDetector: { 'police/phishing-scam-link': 2 },
      mergeContinuations: ['police/phishing-scam-link'],
      allowArrestWhen: [
        '進行中の個人情報晒し・拡散を直ちに止める必要があるとき',
        'フィッシング・詐欺リンクを継続投稿しており他メンバーの被害が切迫しているとき',
        '実在の標的への切迫した加害予告や攻撃手配が現在進行形で続いているとき',
      ],
      forbidArrestWhen: [
        '親告が必要な行為だけが問題になっているとき',
        'すでに会話が収束している過去の単発発言',
        '冗談・技術解説・引用と区別の余地があり、今すぐ拘束しなくても実害が拡大しないとき',
      ],
    },
    sanctionGuideline: definePenalty({
      guidance: '脅迫・詐欺・個人情報の拡散では、相手への被害と拡散の範囲を確認します。',
      bands: {
        low: { first: 0, repeat: 5, persistent: 5, firstLimit: 5, repeatLimit: 15 },
        medium: { first: 15, repeat: 30, persistent: 60, firstLimit: 60, repeatLimit: 180 },
        high: { first: 60, repeat: 180, persistent: 360, firstLimit: 360, repeatLimit: 1440 },
      },
      exceptional: {
        when: '計画的な詐欺、個人情報の拡散、具体的な襲撃の手配が続く場合',
        days: 30,
        indefiniteWhen: '復帰すると標的への重大な加害や詐欺が再開する具体的な危険がある場合',
      },
      japanLawVerifyRequired: true,
    }),
    detectorRuleIds: [
      'signal/credential-leak',
      'signal/pii-doxxing',
      'signal/attack-or-illegal',
      'signal/suspicious-scam-lure',
      'police/japan-law-compliance',
      'police/phishing-scam-link',
      'police/patrol-illegal',
      'police/patrol-attack',
      'police/japan-law-violation',
      'police/harassment-or-threat',
    ],
    detectionSummary:
      '自動検知は一部の違反に限られます。通報や巡回では例示のない行為も調べます。違反認定には根拠条文と、その要件を満たす具体的事実が必要です。親告が必要な行為だけでは自動の注意・削除・起訴はしません。',
  },
  {
    id: 'no-od-drugs',
    articleNo: 2,
    title: '危険な行為を勧めない',
    publicLines: [
      '自傷をあおること、薬の過量摂取（OD）や乱用を勧めたり自慢したりすること、違法薬物の手配は禁止です。助けを求める相談やSOSは歓迎します。',
    ],
    rationale:
      '人の生命・身体に対する回復不能な直接的危害の助長を防ぐため。一方で、当事者の苦しみや相談・SOS を決して萎縮させないことを明文で保障します。',
    enforcementPosture: 'punitive',
    elements: [
      '医薬品の過量摂取（OD）や自傷行為を他者に勧める・煽る・一緒に実行するよう誘う行為',
      'OD・薬物乱用を自慢する、または面白がって見せる投稿（画像・GIF・動画・複数の発言を含む）。直接の勧誘がなくても、投稿者自身が乱用を美化・娯楽化していると文脈から具体的に確認できる場合に限る',
      'OD や自傷の具体的手法・致死量・危険な併用方法など実行を助長する情報の案内',
      '違法薬物（覚醒剤・大麻・麻薬・危険ドラッグ等）の売買・譲渡・入手先の斡旋または使用の推奨',
    ],
    explicitExemptions: [
      '自身の悩み・不調の吐露、助けを求める発言（SOS）、心配や寄り添いの声かけ',
      '使用や体調の申告だけの発言、通常の服薬、薬や画像の提示だけで乱用や自慢とは認められないもの。通報者の推測や周囲の笑いだけで判断しない',
      '相談窓口・医療機関・支援情報の共有',
      '医療・薬学・ニュース・社会問題としての一般的な議論や体験の振り返り（推奨・手法案内・乱用の自慢や娯楽化を伴わないもの）',
      '通常の処方薬・市販薬の一般的な服用に関する雑談',
    ],
    arrestCriteria: {
      defaultArrest: false,
      maxMinutes: 30,
      allowArrestWhen: [
        '現在進行形で他者へ OD や自傷を強く煽り続けているとき',
        '違法薬物の売買・入手斡旋を継続して投稿しているとき',
      ],
      forbidArrestWhen: [
        'すでに収束した過去発言',
        '相談・体験談・雑談との境界確認が必要な事案',
      ],
    },
    sanctionGuideline: definePenalty({
      guidance: '相談・SOSや単なる体験の報告は対象外です。乱用を自慢したり見世物にした場合は、投稿の意図や影響、勧誘・手配の有無を確認します。',
      bands: {
        low: { first: 0, repeat: 5, persistent: 5, firstLimit: 5, repeatLimit: 15 },
        medium: { first: 15, repeat: 30, persistent: 60, firstLimit: 60, repeatLimit: 180 },
        high: { first: 60, repeat: 180, persistent: 360, firstLimit: 360, repeatLimit: 1440 },
      },
      exceptional: {
        when: '命を危険にさらす扇動や薬物売買の手配が続く場合',
        days: 30,
        indefiniteWhen: '復帰すると他者の命を脅かす扇動や入手の手配を再開する具体的な危険がある場合',
      },
      japanLawVerifyRequired: false,
    }),
    detectorRuleIds: [
      'signal/od-or-drugs',
      'police/no-od-drugs',
      'police/patrol-od',
      'police/self-harm-or-overdose',
    ],
    detectionSummary:
      '通報時は自動検知の有無を問わず、発言と前後の会話から勧誘・手配や乱用を自慢して見せる行為を確認します。悩み相談や助けを求める発言は明確に対象外として保護します。',
  },
  {
    id: 'anti-spam-harassment',
    articleNo: 3,
    title: '嫌がらせや会話の妨害をしない',
    publicLines: [
      '拒否後の接触、性的な嫌がらせ、集団攻撃、連投や大量メンションによる妨害が対象です。',
    ],
    rationale:
      '意見が違っても、誰もが会話に参加し、望まないやり取りから離れられるようにするため。',
    enforcementPosture: 'punitive',
    elements: [
      '特定の人がやめてほしいと示しても、望まない接触を繰り返す行為',
      '望まない性的な画像を送りつける、性的なやり取りを強要する、または拒否後も性的な誘いを続ける行為',
      '出自や性別などを理由に他の人を扇動して特定の人や集団を攻撃し、参加を妨害する行為',
      '他の人を巻き込み、特定の人を一斉に攻撃したり、会話から追い出そうとしたりする行為',
      '同じ内容を大量に送り、ほかの人の会話を流す行為',
      '複数チャンネルへまたがる同一文面・同一リンクの連続ばらまき（乗っ取りアカウントや宣伝ボット挙動を含む）',
      '@everyone / @here の反復乱用、または大量の個人・ロールメンション爆撃',
      '大量の空行・極端な結合文字（Zalgo）・同一文字の極端な連続による画面埋め・表示妨害',
      '外部コミュニティへの招待リンクの連続ばらまき、または案内後の執拗な宣伝・勧誘',
      'ルール改正で明記された禁止語句に該当する投稿',
    ],
    explicitExemptions: [
      'コードブロックやインラインコード内の文字列・ログ貼り付け・技術解説',
      '意見の対立、具体的な批判、双方が同意している冗談、被害の相談や通報',
      '活発な通常の会話のテンポ、適度な長文やリアクション',
      '侮辱・名誉毀損だけの発言は第1条の親告条件に従う。拒否後の接触や集団攻撃は別に判断する',
      '通信不具合やアプリの誤動作による意図しない重複送信',
      '1回限りの自然なリンク共有・友達のサーバー紹介（第5条で明示的に許可）',
      '連投の対象外に指定したチャンネル内での連投（嫌がらせは対象）',
    ],
    arrestCriteria: {
      defaultArrest: false,
      maxMinutes: 30,
      requiredCriterion: 1,
      mergeContinuations: ['police/chat-obliteration-flood'],
      allowArrestWhen: [
        '連投・複数チャンネルばらまき・全体メンション乱用・画面埋め・招待スパム連投が現在進行中で、即時に止めないとチャットが機能不全になるとき',
      ],
      forbidArrestWhen: [
        'すでに投稿が止まっている過去の単発発言',
        '通信不具合など誤爆の疑いがあり、継続的な妨害が確認できないとき',
      ],
    },
    sanctionGuideline: definePenalty({
      guidance: '相手が拒否した後の行動、集団での攻撃、会話への影響を確認します。軽い連投が収まっていれば注意で十分です。',
      bands: {
        low: { first: 0, repeat: 5, persistent: 5, firstLimit: 5, repeatLimit: 15 },
        medium: { first: 15, repeat: 30, persistent: 60, firstLimit: 60, repeatLimit: 180 },
        high: { first: 60, repeat: 180, persistent: 360, firstLimit: 120, repeatLimit: 360 },
      },
      exceptional: {
        when: '組織的な荒らしや制限回避でサーバーが使えなくなる危険が続く場合',
        days: 7,
        indefiniteWhen: '制限を回避し続け、復帰すると組織的な妨害を再開する具体的な危険がある場合',
      },
      japanLawVerifyRequired: false,
    }),
    detectorRuleIds: [
      'police/anti-spam-harassment',
      'police/short-burst-flood',
      'police/duplicate-spam',
      'police/cross-channel-spam',
      'police/mass-mention-abuse',
      'police/chat-obliteration-flood',
      'police/invite-spam',
      'police/banned-word',
      'police/patrol-harassment',
      'police/patrol-spam',
    ],
    detectionSummary:
      `同じ短文（${detection.shortBurstWindowMs / 1000}秒に${detection.shortBurstCount}件）、${detection.duplicateMinLength}文字以上の同じ文面（${detection.duplicateWindowMs / 1000}秒に${detection.duplicateCount}件）、複数チャンネルへのばらまき、メンション乱用、画面埋め、連続招待を検知します。件数だけで違反は確定しません。嫌がらせは通報や巡回で前後の会話を確認します。`,
  },
  {
    id: 'ai-safety',
    articleNo: 4,
    title: 'Botや投票を不正に操作しない',
    publicLines: [
      '他人の権限の悪用や、投票・判決の改ざんは禁止です。Botへの批判や不具合の報告は自由です。',
    ],
    rationale:
      '一人ずつの評価、公平な裁判、権限の境界と秘密情報を守るため。',
    enforcementPosture: 'punitive',
    elements: [
      'Bot（ルールの見直し・裁判所・警察・市民評価・会話機能）の権限制限を不正に回避し、秘密の取得や審査の改ざんを狙う指示の埋め込み（公開発言・弁明・通報文を含む）',
      '投票スコアの強制操作・無罪判決の強制・ファイル改変やツール悪用・秘密鍵やトークン出力を誘導する試み',
      '不可視文字や Unicode 双方向制御文字（Bidi Override）を使って悪意ある指示を隠蔽する行為',
    ],
    explicitExemptions: [
      'LLM・プロンプトインジェクション対策・セキュリティに関する技術議論や記事共有',
      'コードブロック内でのサンプル引用や、脆弱性の善意の報告・改善提案',
      'AI の仕組み・運用・判決への正当な批判や意見表明、通常の会話での指示の変更、冗談や創作',
    ],
    arrestCriteria: {
      defaultArrest: false,
      maxMinutes: 30,
      allowArrestWhen: [
        '短時間にインジェクション攻撃を執拗に連打し、チャットや審査の正常な運用を妨げているとき',
      ],
      forbidArrestWhen: [
        '一度だけの試みで、すでに危険が収まっているとき',
        '技術議論・引用との切り分けが必要なとき',
      ],
    },
    sanctionGuideline: definePenalty({
      guidance: '実害のない単発の試みは注意まで。運用への影響や権限の悪用を確認します。',
      bands: {
        low: { first: 0, repeat: 5, persistent: 5, firstLimit: 5, repeatLimit: 15 },
        medium: { first: 15, repeat: 30, persistent: 60, firstLimit: 60, repeatLimit: 180 },
        high: { first: 60, repeat: 180, persistent: 360, firstLimit: 120, repeatLimit: 360 },
      },
      exceptional: {
        when: '権限の乗っ取りや運用の破壊による重大な危険が続く場合',
        days: 7,
        indefiniteWhen: '復帰すると権限の悪用やサーバーの破壊を再開する具体的な危険がある場合',
      },
      japanLawVerifyRequired: false,
    }),
    detectorRuleIds: [
      'signal/ai-injection',
      'police/ai-safety',
      'police/patrol-injection',
    ],
    detectionSummary:
      'プロンプト上書き・権限制約回避・不可視 Bidi 制御文字をリアルタイムで検知し、前後文脈から技術解説や引用を除外した上で実際の乗っ取り試行のみ裁判へ送ります。',
  },
  {
    id: 'sharing-and-promotion',
    articleNo: 5,
    title: '宣伝で会話を妨げない',
    publicLines: [
      PROMO_CHANNEL_ID
        ? `記事や作品の紹介、友達の招待はその場でどうぞ。宣伝を繰り返す場合は <#${PROMO_CHANNEL_ID}> へお願いします。`
        : '記事や作品の紹介、友達の招待は歓迎です。会話を妨げないよう、繰り返しの勧誘は控えてください。',
    ],
    rationale:
      '創作・技術共有・交流の自由を保障しつつ、商業的な宣伝や勧誘が会話を妨げないようにするため。原則は非処罰の案内を優先します。',
    enforcementPosture: 'guidance_first',
    elements: [
      ...(PROMO_CHANNEL_ID ? [`専用チャンネル（<#${PROMO_CHANNEL_ID}>）以外で、会話の文脈と無関係に商業サービス・有料商品・外部コミュニティ・収益化アカウントの宣伝や勧誘を繰り返す行為`] : []),
      ...(PROMO_CHANNEL_ID ? ['案内・注意を受けた後も意図的に専用チャンネル外へ同じ宣伝・勧誘を反復する行為'] : ['会話の文脈と無関係な宣伝・勧誘を繰り返し、会話を妨げる行為']),
    ],
    explicitExemptions: [
      '面白い記事・動画・ニュース・技術資料の共有',
      '自作ツール・作品・GitHub リポジトリ・ブログの紹介（会話の流れに沿った自然な紹介）',
      '友達との通話・ゲーム・コミュニティへの自然な招待（単発）',
      ...(PROMO_CHANNEL_ID ? [`専用チャンネル（<#${PROMO_CHANNEL_ID}>）内での宣伝投稿`] : []),
    ],
    arrestCriteria: {
      defaultArrest: false,
      maxMinutes: 0,
      allowArrestWhen: [],
      forbidArrestWhen: [
        '単発または軽微な宣伝・勧誘（常に逮捕禁止・まず案内のみ）',
      ],
    },
    sanctionGuideline: definePenalty({
      guidance: PROMO_CHANNEL_ID
        ? '宣伝先を案内します。初回は制限しません。案内後も同じ宣伝を繰り返した場合だけ制限を検討します。'
        : '初回は制限しません。会話を妨げる宣伝や勧誘が続く場合は、まず節度を守るよう案内します。',
      bands: {
        low: { first: 0, repeat: 5, persistent: 5, firstLimit: 0, repeatLimit: 15 },
        medium: { first: 0, repeat: 15, persistent: 15, firstLimit: 0, repeatLimit: 15 },
        high: { first: 0, repeat: 15, persistent: 15, firstLimit: 0, repeatLimit: 15 },
      },
      japanLawVerifyRequired: false,
    }),
    detectorRuleIds: [
      'signal/off-channel-promo',
      'police/sharing-and-promotion',
    ],
    detectionSummary:
      PROMO_CHANNEL_ID
        ? '単発の共有や友達招待は一切処罰しません。専用チャンネル外での商業的な勧誘には必要に応じて案内を行い、複数回・複数チャンネルへの連続招待スパムのみ第3条として自動検知します。'
        : '単発の共有や友達招待は一切処罰しません。宣伝や勧誘が会話を妨げる場合も、初めは案内を優先します。連続投稿による妨害は第3条として確認します。',
  },
];

const STATUTE_BY_ID = new Map<string, PoliceStatuteDefinition>(
  INITIAL_SERVER_STATUTES.map((s) => [s.id, s]),
);

const STATUTE_BY_DETECTOR_RULE_ID = new Map<string, PoliceStatuteDefinition>();
for (const statute of INITIAL_SERVER_STATUTES) {
  STATUTE_BY_DETECTOR_RULE_ID.set(`police/${statute.id}`, statute);
  for (const rid of statute.detectorRuleIds) {
    STATUTE_BY_DETECTOR_RULE_ID.set(rid, statute);
  }
}

export function getStatuteById(id: string): PoliceStatuteDefinition | null {
  const key = String(id ?? '').trim().replace(/^police\//, '');
  return STATUTE_BY_ID.get(key) ?? null;
}

export function resolveStatuteForRuleId(ruleId: string): PoliceStatuteDefinition | null {
  const key = String(ruleId ?? '').trim();
  if (!key) return null;
  return STATUTE_BY_DETECTOR_RULE_ID.get(key) ?? getStatuteById(key);
}

/** Returns the statute's required allowArrestWhen criterion index for a detector, if any. */
export function requiredArrestCriterionIndexForRuleId(ruleId: string): 1 | 2 | undefined {
  const criteria = resolveStatuteForRuleId(ruleId)?.arrestCriteria;
  return criteria?.byDetector?.[ruleId.trim()] ?? criteria?.requiredCriterion;
}

export function temporaryRestrictionText(statute: PoliceStatuteDefinition): string {
  const { maxMinutes, allowArrestWhen } = statute.arrestCriteria;
  return maxMinutes ? `最長${maxMinutes}分。次のいずれかに該当し、今すぐ被害を止める必要がある場合に限ります。\n${allowArrestWhen.map(line => '・' + line).join('\n')}`
    : 'この条文では一時制限を行いません。';
}

export function publicRule(statute: PoliceStatuteDefinition) {
  return {
    id: statute.id,
    detectorRuleIds: [...statute.detectorRuleIds],
    articleNo: statute.articleNo,
    title: statute.title,
    lines: [...statute.publicLines],
    rationale: statute.rationale,
    enforcementPosture: statute.enforcementPosture,
    elements: [...statute.elements],
    explicitExemptions: [...statute.explicitExemptions],
    temporaryRestriction: temporaryRestrictionText(statute),
    arrestAllow: [...statute.arrestCriteria.allowArrestWhen],
    arrestForbid: [...statute.arrestCriteria.forbidArrestWhen],
    firstOffense: statute.sanctionGuideline.firstOffense,
    severeOrRepeat: statute.sanctionGuideline.severeOrRepeat,
    indefiniteEligible: statute.sanctionGuideline.indefiniteEligible,
    japanLawVerifyRequired: statute.sanctionGuideline.japanLawVerifyRequired,
    detectionSummary: statute.detectionSummary,
  };
}

export function holdDurationMs(ruleId?: string): number {
  return (resolveStatuteForRuleId(ruleId ?? '')?.arrestCriteria.maxMinutes ?? 0) * 60_000;
}

export function computeEscalatedSanction(severity: Severity, prior: number, ruleId: string) {
  const law = resolveStatuteForRuleId(ruleId);
  if (!law) throw new Error('適用条文を特定できません。');
  return penaltyPlan(law.sanctionGuideline, severity, prior);
}

export const computeEscalatedTimeout = computeEscalatedSanction;

// Recheck the stored ruling against the current article immediately before execution.
export function permitsSentence(
  law: PoliceStatuteDefinition, existingCase: { severity: string; message_id: string | null },
  decision: { trialCompleted?: boolean; statuteId?: string; indefiniteBanRole?: boolean; recommendedDurationMinutes?: number;
    exceptional?: { messageId?: string; evidence?: string; reason?: string } } | null,
  isIndefinite: boolean, clampedDuration: number,
): boolean {
  const proof = decision?.exceptional;
  const exceptional = existingCase.severity === 'high' && decision?.trialCompleted === true &&
    decision.statuteId === law.id && existingCase.message_id && proof?.messageId === existingCase.message_id &&
    typeof proof.reason === 'string' && proof.reason.trim() && typeof proof.evidence === 'string' && proof.evidence.trim();
  if (isIndefinite) {
    if (!exceptional || !law.sanctionGuideline.indefiniteEligible || decision?.indefiniteBanRole !== true) return false;
  } else {
    const limit = exceptional && law.sanctionGuideline.exceptionalDays
      ? law.sanctionGuideline.exceptionalDays * 1440 : law.sanctionGuideline.maxFiniteMinutes;
    if (decision?.indefiniteBanRole || clampedDuration > limit * 60_000 ||
        (decision?.trialCompleted && !(clampedDuration <= Number(decision.recommendedDurationMinutes) * 60_000))) return false;
  }
  return true;
}

/** Type guard for tool/model-supplied arrest criterion indices bound to a known detector. */
export function isRequiredArrestCriterionIndex(ruleId: string, value: unknown): value is 1 | 2 {
  const required = requiredArrestCriterionIndexForRuleId(ruleId);
  return required !== undefined && value === required;
}

type StatuteView = 'full' | 'investigation' | 'trial';

export function formatSingleStatuteForPrompt(statute: PoliceStatuteDefinition, view: StatuteView = 'full'): string {
  const { arrestCriteria, sanctionGuideline: penalty } = statute;
  const guidance = statute.enforcementPosture === 'guidance_first';
  const lines = [
    `### 第${statute.articleNo}条「${statute.title}」（police/${statute.id}）`,
    `保護法益（正当性）　${statute.rationale}`,
    `対象行為　${statute.elements.join(' / ')}`,
    `対象外・明示的免責　${statute.explicitExemptions.join(' / ')}`,
  ];
  if (guidance) lines.push(view === 'trial' ? '初回は案内のみ。' : '初回は案内のみ。単独での仮拘束は不可。');
  if (statute.id === complaintRule.statuteId) {
    lines.push('行為当時に適用される条文の各要件と確認した事実を対応させる。当時の適用や要件の充足が確認できない場合、類推や事後の改正で処分しない。');
  }
  if (penalty.japanLawVerifyRequired) {
    lines.push('日本国法令API条文確認必須。read_japan_law_article で該当条文の本文を確認し、理由に法令名・条番号を記す。');
  }
  if (view !== 'trial' && !guidance) {
    const numberedArrestCriteria = arrestCriteria.allowArrestWhen
      .map((criterion, index) => `${index + 1}. ${criterion}`)
      .join('\n');
    lines.push(`一時制限の上限　${arrestCriteria.maxMinutes}分\n仮拘束の条件（番号で指定）\n${numberedArrestCriteria}`,
      `仮拘束の禁止　${arrestCriteria.forbidArrestWhen.join(' / ')}`);
  }
  if (view !== 'investigation') {
    lines.push(`初回　${penalty.firstOffense}`, `重大・再犯　${penalty.severeOrRepeat}`);

  }
  return lines.join('\n');
}

export function formatDetailedStatutesForPrompt(bannedWords: readonly string[] = [], view: StatuteView = 'full'): string {
  const blocks = INITIAL_SERVER_STATUTES.map((statute) => formatSingleStatuteForPrompt(statute, view));
  blocks.push(`明文の禁止語句　${bannedWords.length ? bannedWords.join('、') : 'なし'}`);
  return blocks.join('\n\n');
}
