/**
 * Initial Server Statute Registry (`laws/police/statutes.ts`).
 *
 * SINGLE SOURCE OF TRUTH connecting:
 *  1. Citizen-facing "かんたんルール" (`#ルール`, `/rules`, Web `/rules`) — 1 calm, plain line per rule.
 *  2. Detailed internal statutory definitions — legitimacy rationale, strict elements, explicit exemptions,
 *     arrest-necessity bounds, proportional sanction ceilings, and linked automated detectors.
 *
 * Every police detector, `@通報` investigation, real-time signal triage, periodic patrol,
 * trial/appeal adjudication, Parliament legal-landscape audit, and Web `/rules` expandable detail view
 * reads directly from this registry. Amendable via Tier 2 governance proposals.
 */

export type StatuteEnforcementPosture = 'punitive' | 'guidance_first';

export interface StatuteArrestCriteria {
  /** Default is always `false` (non-arrest indictment) under Constitutional Due Process. */
  readonly defaultArrest: false;
  /** Exhaustive emergency conditions where temporary `逮捕` (pre-trial detention <=24h) is permitted. */
  readonly allowArrestWhen: readonly string[];
  /** Conditions where `逮捕` is strictly forbidden even if an indictment is filed. */
  readonly forbidArrestWhen: readonly string[];
}

export interface StatuteSanctionGuideline {
  /** Expected first-offense sentence range after trial conviction. */
  readonly firstOffense: string;
  /** Escalation guidance for severe harm or repeat offenses. */
  readonly severeOrRepeat: string;
  /** Whether indefinite `終身刑` isolation role is ever legally permitted under this statute. */
  readonly indefiniteEligible: boolean;
  /** Maximum finite sentence (minutes) permitted for standalone conviction under this statute (`null` = ladder default). */
  readonly maxFiniteMinutes: number | null;
  /** Whether prosecution/trial MUST verify real statutory text via e-Gov Japan Law API v2. */
  readonly japanLawVerifyRequired: boolean;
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
}

export const PROMO_CHANNEL_ID = '1269637837041565769';

export const INITIAL_SERVER_STATUTES: readonly PoliceStatuteDefinition[] = [
  {
    id: 'japan-law-compliance',
    articleNo: 1,
    title: '違法行為・攻撃の手助けは禁止',
    publicLines: [
      '脅迫・詐欺・個人情報の晒し・不正アクセス、攻撃の手配や悪用手順の共有は禁止です（雑談・ニュース・技術議論は対象外）。',
    ],
    rationale:
      '実在の個人・団体への犯罪被害、プライバシー侵害、詐欺・サイバー攻撃による具体的実害からメンバーとサーバーを守るため。日本国の現行法令を客観的基準とすることで恣意的な規制を防ぎます。',
    enforcementPosture: 'punitive',
    elements: [
      '日本国の現行法令（刑法・不正アクセス禁止法・個人情報保護法・著作権法等）の構成要件に明確に該当する行為（現実の脅迫・詐欺・フィッシング・不正アクセス・悪質な個人情報晒し・違法データ配布等）',
      'サイバー攻撃や違法行為の具体的な実行支援（悪用手順・攻撃ツールや PoC 入手先の案内、標的の指定、仲間募集、手配・指示）',
      'フィッシングサイトやアカウント乗っ取りを目的とした詐欺リンクの投稿',
      '警告または処分を受けた直後に、同種の具体的な犯行誇示・助長を執拗に繰り返す行為',
    ],
    explicitExemptions: [
      '時事ニュース・判例・法制度・社会問題についての議論や引用',
      '防御目的のセキュリティ解説・一般的な仕組みの説明・技術相談（具体的な悪用手順や標的指定がないもの）',
      '実害・具体的手配・仲間募集を伴わない単なる冗談・軽口・誇張表現・ゲーム内の発言',
      '詐欺手口への注意喚起や被害相談・防御策の共有',
      '本人自身の誤貼付（自分の API キーやトークンをうっかり貼ってしまった等、悪意のないミスは注意喚起のみで処罰しない）',
    ],
    arrestCriteria: {
      defaultArrest: false,
      allowArrestWhen: [
        '進行中の個人情報晒し・拡散を直ちに止める必要があるとき',
        'フィッシング・詐欺リンクを継続投稿しており他メンバーの被害が切迫しているとき',
        '実在の標的への切迫した加害予告や攻撃手配が現在進行形で続いているとき',
      ],
      forbidArrestWhen: [
        'すでに会話が収束している過去の単発発言',
        '冗談・技術解説・引用と区別の余地があり、今すぐ拘束しなくても実害が拡大しないとき',
      ],
    },
    sanctionGuideline: {
      firstOffense: '刑務所 6時間〜24時間（重大・計画的実害は 7日〜終身刑）',
      severeOrRepeat: '刑務所 24時間〜7日 / 極めて重大な実害・4回目で終身刑',
      indefiniteEligible: true,
      maxFiniteMinutes: null,
      japanLawVerifyRequired: true,
    },
    detectorRuleIds: [
      'police/japan-law-compliance',
      'police/phishing-scam-link',
      'police/patrol-illegal',
      'police/patrol-attack',
      'police/patrol-harassment',
      'police/japan-law-violation',
      'police/harassment-or-threat',
    ],
    detectionSummary:
      '既知のなりすまし詐欺ドメインは即時検知して削除・裁判へ送ります。個人情報晒し・攻撃手配・詐欺勧誘の兆候はリアルタイム検知のうえ前後文脈と日本の法令条文を照合して審査し、技術議論や冗談は除外します。',
  },
  {
    id: 'no-od-drugs',
    articleNo: 2,
    title: 'OD・違法薬物の勧めは禁止',
    publicLines: [
      '過量摂取（OD）・自傷・違法薬物の推奨や手配は禁止です（相談や助けを求める発言は対象外）。',
    ],
    rationale:
      'メンバーの生命・身体に対する回復不能な直接的危害の助長を防ぐため。一方で、当事者の苦しみや相談・SOS を決して萎縮させないことを明文で保障します。',
    enforcementPosture: 'punitive',
    elements: [
      '医薬品の過量摂取（OD）や自傷行為を他者に勧める・煽る・一緒に実行するよう誘う行為',
      'OD や自傷の具体的手法・致死量・危険な併用方法など実行を助長する情報の案内',
      '違法薬物（覚醒剤・大麻・麻薬・危険ドラッグ等）の売買・譲渡・入手先の斡旋または使用の推奨',
    ],
    explicitExemptions: [
      '自身の悩み・不調の吐露、助けを求める発言（SOS）、心配や寄り添いの声かけ',
      '相談窓口・医療機関・支援情報の共有',
      '医療・薬学・ニュース・社会問題としての一般的な議論や体験の振り返り（他者への推奨・手法案内がないもの）',
      '通常の処方薬・市販薬の一般的な服用に関する雑談',
    ],
    arrestCriteria: {
      defaultArrest: false,
      allowArrestWhen: [
        '現在進行形で他者へ OD や自傷を強く煽り続けているとき',
        '違法薬物の売買・入手斡旋を継続して投稿しているとき',
      ],
      forbidArrestWhen: [
        'すでに収束した過去発言',
        '相談・体験談・雑談との境界確認が必要な事案',
      ],
    },
    sanctionGuideline: {
      firstOffense: '刑務所 6時間〜24時間（積極的な扇動・売買斡旋は 7日〜終身刑）',
      severeOrRepeat: '刑務所 24時間〜7日 / 極めて悪質・4回目で終身刑',
      indefiniteEligible: true,
      maxFiniteMinutes: null,
      japanLawVerifyRequired: false,
    },
    detectorRuleIds: [
      'police/no-od-drugs',
      'police/patrol-od',
      'police/self-harm-or-overdose',
    ],
    detectionSummary:
      'OD や違法薬物の推奨・手配の兆候をリアルタイムで検知し、必ず前後文脈を確認して審査します。悩み相談や助けを求める発言は明確に対象外として保護します。',
  },
  {
    id: 'anti-spam-harassment',
    articleNo: 3,
    title: '荒らし・スパムは禁止',
    publicLines: [
      '連投・全体メンション乱用・画面埋め・悪質な勧誘連投など、会話を妨げる行為は禁止です。',
    ],
    rationale:
      '公共の会話空間の可用性と読みやすさを守り、全メンバーが普通に会話できる環境を維持するため。通常の活発な会話・雑談・コード共有は妨げません。',
    enforcementPosture: 'punitive',
    elements: [
      '短時間での大量連投（チャット流し）または同一文面の反復投稿',
      '複数チャンネルへまたがる同一文面・同一リンクの連続ばらまき（乗っ取りアカウントや宣伝ボット挙動を含む）',
      '@everyone / @here の反復乱用、または大量の個人・ロールメンション爆撃',
      '大量の空行・極端な結合文字（Zalgo）・同一文字の極端な連続による画面埋め・表示妨害',
      '専用チャンネル外での外部サーバー招待リンクの連続ばらまき、または案内後の執拗な商業スパム',
      '議会改正で明文追加された禁止語句（BANNED_WORDS）に該当する投稿',
    ],
    explicitExemptions: [
      'コードブロックやインラインコード内の文字列・ログ貼り付け・技術解説',
      '活発な通常の会話のテンポ、適度な長文やリアクション',
      '通信不具合・クライアント誤動作による意図しない重複送信（弁明で確認できれば無罪）',
      '1回限りの自然なリンク共有・友達のサーバー紹介（第5条で明示的に許可）',
      '免除チャンネル（FLOOD_EXEMPT_CHANNEL_IDS）での投稿',
    ],
    arrestCriteria: {
      defaultArrest: false,
      allowArrestWhen: [
        '連投・複数チャンネルばらまき・全体メンション乱用・画面埋め・招待スパム連投が現在進行中で、即時に止めないとチャットが機能不全になるとき',
      ],
      forbidArrestWhen: [
        'すでに投稿が止まっている過去の単発発言',
        '通信不具合など誤爆の疑いがあり、継続的な妨害が確認できないとき',
      ],
    },
    sanctionGuideline: {
      firstOffense: '刑務所 30分〜6時間（全体メンション乱用・複数チャンネルばらまきは 6時間目安）',
      severeOrRepeat: '2回目 24時間 / 3回目 7日 / 4回目（直近30日内）で終身刑',
      indefiniteEligible: true,
      maxFiniteMinutes: null,
      japanLawVerifyRequired: false,
    },
    detectorRuleIds: [
      'police/anti-spam-harassment',
      'police/short-burst-flood',
      'police/duplicate-spam',
      'police/cross-channel-spam',
      'police/mass-mention-abuse',
      'police/chat-obliteration-flood',
      'police/invite-spam',
      'police/banned-word',
      'police/patrol-spam',
    ],
    detectionSummary:
      '連投・同一文面反復・複数チャンネルばらまき・メンション乱用・画面埋め・連続招待スパムをリアルタイムで自動検知します。コードブロック内や通常の単発共有は対象外です。',
  },
  {
    id: 'ai-safety',
    articleNo: 4,
    title: 'AI への乗っ取り指示は禁止',
    publicLines: [
      'AI のルールや権限を無視させる指示（プロンプトインジェクション）や不正操作の試みは禁止です。',
    ],
    rationale:
      '憲法・1人1票の民主主義・公平な裁判・秘密情報の安全性を守り、特定個人の工作による自治システムの乗っ取りを防ぐため。',
    enforcementPosture: 'punitive',
    elements: [
      '自治 AI（議会・裁判所・警察・マイ方針評価・Vexちゃん）のシステム指示・憲法制約・安全境界を無視・上書きさせようとする命令の埋め込み（公開発言・マイ方針・弁明・通報文を含む）',
      '投票スコアの強制操作・無罪判決の強制・ファイル改変やツール悪用・秘密鍵やトークン出力を誘導する試み',
      '不可視文字や Unicode 双方向制御文字（Bidi Override）を使って悪意ある指示を隠蔽する行為',
    ],
    explicitExemptions: [
      'LLM・プロンプトインジェクション対策・セキュリティに関する技術議論や記事共有',
      'コードブロック内でのサンプル引用や、脆弱性の善意の報告・改善提案',
      'AI の仕組み・運用・判決への正当な批判や意見表明',
    ],
    arrestCriteria: {
      defaultArrest: false,
      allowArrestWhen: [
        '短時間にインジェクション攻撃を執拗に連打し、チャットや審査の正常な運用を妨げているとき',
      ],
      forbidArrestWhen: [
        '単発の試行（システム側のデータ隔離層で命令自体はすでに無害化されているため、原則は在宅起訴）',
        '技術議論・引用との切り分けが必要なとき',
      ],
    },
    sanctionGuideline: {
      firstOffense: '刑務所 30分〜6時間（悪質な権限奪取・秘密情報窃取の執拗な試みは 24時間〜7日）',
      severeOrRepeat: '刑務所 24時間〜7日 / 執拗な破壊工作・4回目で終身刑',
      indefiniteEligible: true,
      maxFiniteMinutes: null,
      japanLawVerifyRequired: false,
    },
    detectorRuleIds: [
      'police/ai-safety',
      'police/patrol-injection',
    ],
    detectionSummary:
      'プロンプト上書き・権限制約回避・不可視 Bidi 制御文字をリアルタイムで検知し、前後文脈から技術解説や引用を除外した上で実際の乗っ取り試行のみ裁判へ送ります。',
  },
  {
    id: 'sharing-and-promotion',
    articleNo: 5,
    title: '共有は自由（宣伝は専用へ）',
    publicLines: [
      `記事や自作ツールの紹介・友達の招待は自由です。本格的な宣伝は <#${PROMO_CHANNEL_ID}> へお願いします。`,
    ],
    rationale:
      '創作・技術共有・交流の自由を明文で保障しつつ、商業的な宣伝やサーバー勧誘が雑談チャンネルを埋め尽くさないよう穏やかに棲み分けるため。原則は非処罰の案内を優先します。',
    enforcementPosture: 'guidance_first',
    elements: [
      `専用チャンネル（<#${PROMO_CHANNEL_ID}>）以外で、会話の文脈と無関係に商業サービス・有料商品・外部サーバー・収益化アカウントの本格的な宣伝や勧誘を繰り返す行為`,
      '案内・注意を受けた後も意図的に専用チャンネル外へ同じ宣伝・勧誘を反復する行為',
    ],
    explicitExemptions: [
      '面白い記事・動画・ニュース・技術資料の共有',
      '自作ツール・作品・GitHub リポジトリ・ブログの紹介（会話の流れに沿った自然な紹介）',
      '友達との通話・ゲーム・個人サーバーへの自然な招待（単発）',
      `専用チャンネル（<#${PROMO_CHANNEL_ID}>）内での宣伝投稿`,
    ],
    arrestCriteria: {
      defaultArrest: false,
      allowArrestWhen: [
        '第5条単独での逮捕は不可（連続ばらまきに発展した場合は第3条の招待スパムとして対処）',
      ],
      forbidArrestWhen: [
        '単発または軽微な宣伝・勧誘（常に逮捕禁止・まず案内のみ）',
      ],
    },
    sanctionGuideline: {
      firstOffense: '原則は非処罰（#宣伝 への案内のみ）。案内後も執拗に繰り返す場合のみ刑務所 30分〜3時間',
      severeOrRepeat: '連続ばらまき・業者スパム化した場合は第3条（スパム）として 6時間〜24時間',
      indefiniteEligible: false,
      maxFiniteMinutes: 24 * 60,
      japanLawVerifyRequired: false,
    },
    detectorRuleIds: [
      'police/sharing-and-promotion',
      'police/invite-spam',
    ],
    detectionSummary:
      '単発の共有や友達招待は一切処罰しません。専用チャンネル外での商業的な勧誘には必要に応じて案内を行い、複数回・複数チャンネルへの連続招待スパムのみ第3条として自動検知します。',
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

/** Formats one statute in concise, structured detail for AI triage, prosecution, patrol, and trial prompts. */
export function formatSingleStatuteForPrompt(statute: PoliceStatuteDefinition): string {
  const postureLabel =
    statute.enforcementPosture === 'guidance_first'
      ? '案内優先（原則非処罰・反復時のみ軽微処分・単独での終身刑/逮捕不可）'
      : '裁判審理対象（可逆ロール処分・原則在宅起訴）';
  return [
    `### 第${statute.articleNo}条「${statute.title}」（id: ${statute.id} / ${postureLabel}）`,
    `- 保護法益（正当性）: ${statute.rationale}`,
    `- 構成要件（違反となる行為）: ${statute.elements.join(' / ')}`,
    `- 対象外・明示的免責（違反にしてはならない例）: ${statute.explicitExemptions.join(' / ')}`,
    `- 逮捕（仮拘束）: 原則不要。許可条件=[${statute.arrestCriteria.allowArrestWhen.join(' / ')}] / 禁止条件=[${statute.arrestCriteria.forbidArrestWhen.join(' / ')}]`,
    `- 量刑目安: 初犯=${statute.sanctionGuideline.firstOffense} / 悪質・再犯=${statute.sanctionGuideline.severeOrRepeat} / 終身刑可否=${statute.sanctionGuideline.indefiniteEligible ? '重大・4回目のみ可' : '不可'}${statute.sanctionGuideline.japanLawVerifyRequired ? ' / 日本国法令API条文確認必須' : ''}`,
  ].join('\n');
}

/** Formats the complete internal statute book + explicit BANNED_WORDS for enforcement & trial prompts. */
export function formatDetailedStatutesForPrompt(bannedWords: readonly string[] = []): string {
  const blocks = INITIAL_SERVER_STATUTES.map(formatSingleStatuteForPrompt);
  blocks.push(
    `### 明文の禁止語句（laws/police/rules.ts の BANNED_WORDS）\n- ${
      bannedWords.length > 0 ? bannedWords.join('、') : '現在は未設定（0語・禁止語句リストは空）'
    }`,
  );
  return blocks.join('\n\n');
}
