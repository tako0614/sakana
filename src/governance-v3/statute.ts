import {
  ORDINARY_ROLE_SANCTIONS,
  SANCTION_KINDS,
  SERIOUS_SANCTIONS,
  isRecord,
  type OffenseSpec,
  type RoleBinding,
  type SanctionKind,
  type SanctionOption,
  type StatuteArticle,
  type StatuteSpec,
} from './types.js';

const MAX_TIMEOUT_DURATION_SECONDS = 28 * 86_400; // Discord native timeout max: 28 days
const MAX_ORDINARY_DURATION_SECONDS = 7 * 86_400; // 7 days max for ordinary capability restrictions
const MAX_PRISON_DURATION_SECONDS = 30 * 86_400; // 30 days max for finite prison
const SANCTION_LABELS: Record<SanctionKind, string> = {
  reprimand: '注意（記録のみ）',
  delete_message: '該当投稿の削除',
  timeout: 'タイムアウト（発言・リアクション停止）',
  attachments: '添付ファイル機能の一時制限',
  threads: 'スレッド作成の一時制限',
  stream: '画面共有・配信の一時制限',
  soundboard: 'サウンドボードの一時制限',
  voice_messages: '音声メッセージの一時制限',
  invites: '招待作成の一時制限',
  prison: '期間限定の利用制限',
  life: '無期限の利用制限（三段階全員一致・解除審査対象）',
};

const KANJI_DIGITS = '〇一二三四五六七八九';
function articleNumber(n: number): string {
  if (n < 10) return KANJI_DIGITS[n]!;
  const tens = Math.floor(n / 10);
  const ones = n % 10;
  return `${tens === 1 ? '' : KANJI_DIGITS[tens]!}十${ones ? KANJI_DIGITS[ones]! : ''}`;
}

export function formatDurationJa(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400}日間`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600}時間`;
  if (seconds % 60 === 0) return `${seconds / 60}分間`;
  return `${seconds}秒間`;
}

export function formatSanctionJa(option: SanctionOption): string {
  const label = SANCTION_LABELS[option.kind];
  const base = option.durationSeconds !== null ? `${label}（最大${formatDurationJa(option.durationSeconds)}）` : label;
  if (option.deleteMessage && option.kind !== 'delete_message') {
    return `${base}＋該当投稿の削除`;
  }
  return base;
}

const SANCTION_SEVERITY: Record<SanctionKind, number> = {
  reprimand: 1,
  delete_message: 2,
  soundboard: 3,
  voice_messages: 3,
  invites: 3,
  stream: 3,
  attachments: 4,
  threads: 4,
  timeout: 5,
  prison: 8,
  life: 10,
};

export function sanctionSeverity(option: SanctionOption): number {
  const base = SANCTION_SEVERITY[option.kind] * 1_000_000;
  return base + (option.durationSeconds ?? 0) + (option.deleteMessage ? 500 : 0);
}

/** Pick the least severe sanction among choices (used to guarantee appeals never increase penalties). */
export function leastSevereSanction(choices: readonly SanctionOption[]): SanctionOption {
  if (!choices.length) return { kind: 'reprimand', durationSeconds: null };
  return [...choices].sort((a, b) => sanctionSeverity(a) - sanctionSeverity(b))[0]!;
}

/**
 * Pick the median sanction among panel seats confirming a violation.
 * Prevents a single overly lenient seat from collapsing a 2/3 or 3/3 serious finding down to a mere reprimand.
 * For 3 seats -> middle choice; for 2 seats -> lighter of the 2; deleteMessage enabled if majority requested it.
 */
export function medianSanction(choices: readonly SanctionOption[]): SanctionOption {
  if (!choices.length) return { kind: 'reprimand', durationSeconds: null };
  const sorted = [...choices].sort((a, b) => sanctionSeverity(a) - sanctionSeverity(b));
  const picked = sorted.length >= 3 ? sorted[Math.floor(sorted.length / 2)]! : sorted[0]!;
  const deleteVotes = choices.filter((c) => c.deleteMessage || c.kind === 'delete_message').length;
  const shouldDelete = picked.kind !== 'delete_message' && deleteVotes * 2 >= choices.length;
  return shouldDelete ? { ...picked, deleteMessage: true } : picked;
}

/**
 * Deterministic Compiler & Validator (Fuller's Internal Morality of Law).
 * Guarantees every statute is clear, prospective, general, proportionate, and backed only by
 * actually registered server capabilities — with zero legacy/civic incompatibility traps.
 */
export function validateStatuteSpec(
  raw: unknown,
  registeredBindings: readonly RoleBinding[],
): StatuteSpec {
  if (!isRecord(raw)) throw new Error('statute spec must be an object');
  const code = typeof raw.code === 'string' ? raw.code.trim().toUpperCase() : '';
  if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(code)) {
    throw new Error('code must be 3-32 uppercase alphanumeric/hyphen/underscore characters (e.g. ANTI-SPAM)');
  }
  if (code === 'GOVERNANCE-ORGANIZATION') {
    throw new Error('GOVERNANCE-ORGANIZATION is reserved for the constitutional charter and cannot be drafted as a statute');
  }
  const title = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!title || title.length > 60) throw new Error('title must be 1-60 characters');
  const summary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
  if (!summary || summary.length > 300) throw new Error('summary must be 1-300 characters');

  if (!Array.isArray(raw.articles) || raw.articles.length < 1 || raw.articles.length > 10) {
    throw new Error('articles must contain 1-10 entries');
  }
  const seenArticleCodes = new Set<string>();
  const articles: StatuteArticle[] = raw.articles.map((entry, idx) => {
    if (!isRecord(entry)) throw new Error(`articles[${idx}] must be an object`);
    const acode = typeof entry.code === 'string' && entry.code.trim() ? entry.code.trim() : `A${idx + 1}`;
    const heading = typeof entry.heading === 'string' ? entry.heading.trim() : '';
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!heading || heading.length > 40) throw new Error(`articles[${idx}].heading must be 1-40 chars`);
    if (!text || text.length > 600) throw new Error(`articles[${idx}].text must be 1-600 chars`);
    if (seenArticleCodes.has(acode)) throw new Error(`duplicate article code ${acode}`);
    seenArticleCodes.add(acode);
    return { code: acode, heading, text };
  });

  // Never target specific members by Discord mention/user ID inside penal rules.
  const fullProse = [title, summary, ...articles.map((a) => `${a.heading} ${a.text}`)].join('\n');
  if (/<@!?\d{16,22}>/.test(fullProse)) {
    throw new Error('statute must be general and must never name or mention a specific user');
  }

  let offense: OffenseSpec | null = null;
  if (raw.offense !== null && raw.offense !== undefined) {
    if (!isRecord(raw.offense)) throw new Error('offense must be an object or null');
    const o = raw.offense;
    const ocode = typeof o.code === 'string' ? o.code.trim().toUpperCase() : '';
    if (!/^[A-Z0-9][A-Z0-9_-]{2,31}$/.test(ocode)) {
      throw new Error('offense.code must be 3-32 uppercase alphanumeric/underscore/hyphen chars');
    }
    const otitle = typeof o.title === 'string' ? o.title.trim() : '';
    if (!otitle || otitle.length > 60) throw new Error('offense.title must be 1-60 chars');
    if (!Array.isArray(o.elements) || o.elements.length < 1 || o.elements.length > 6) {
      throw new Error('offense.elements must contain 1-6 concrete factual conditions');
    }
    const elements = o.elements.map((e, i) => {
      if (typeof e !== 'string' || !e.trim() || e.trim().length > 220) {
        throw new Error(`offense.elements[${i}] must be 1-220 chars`);
      }
      if (/<@!?\d{16,22}>/.test(e)) throw new Error('offense.elements must not name individuals');
      return e.trim();
    });
    if (!Array.isArray(o.exceptions) || o.exceptions.length < 1 || o.exceptions.length > 6) {
      throw new Error('offense.exceptions must contain 1-6 explicit non-violation boundaries');
    }
    const exceptions = o.exceptions.map((e, i) => {
      if (typeof e !== 'string' || !e.trim() || e.trim().length > 220) {
        throw new Error(`offense.exceptions[${i}] must be 1-220 chars`);
      }
      return e.trim();
    });
    const guidance = typeof o.guidance === 'string' ? o.guidance.trim() : '';
    if (!guidance || guidance.length > 140) throw new Error('offense.guidance must be 1-140 chars');

    if (!Array.isArray(o.sanctions) || o.sanctions.length < 1 || o.sanctions.length > 6) {
      throw new Error('offense.sanctions must contain 1-6 entries');
    }
    const registeredKinds = new Set(registeredBindings.map((b) => b.kind));
    const seenKinds = new Set<SanctionKind>();
    const sanctions: SanctionOption[] = o.sanctions.map((s, i) => {
      if (!isRecord(s)) throw new Error(`offense.sanctions[${i}] must be an object`);
      const kind = s.kind as SanctionKind;
      if (!SANCTION_KINDS.includes(kind)) {
        throw new Error(`unsupported sanction kind: ${String(s.kind)}`);
      }
      if (seenKinds.has(kind)) throw new Error(`duplicate sanction kind: ${kind}`);
      seenKinds.add(kind);
      const deleteMessage = s.deleteMessage === true ? true : undefined;

      const rawDur = s.durationSeconds;
      if (kind === 'reprimand' || kind === 'delete_message' || kind === 'life') {
        if (kind === 'life' && !registeredKinds.has('life')) {
          throw new Error('sanction kind "life" is not registered in server role manifest');
        }
        return { kind, durationSeconds: null, ...(deleteMessage && kind !== 'delete_message' ? { deleteMessage: true } : {}) };
      }
      if (kind === 'timeout') {
        const dur = Number(rawDur);
        if (!Number.isInteger(dur) || dur < 60 || dur > MAX_TIMEOUT_DURATION_SECONDS) {
          throw new Error(`offense.sanctions[${i}].durationSeconds for timeout must be integer 60..${MAX_TIMEOUT_DURATION_SECONDS}`);
        }
        return { kind, durationSeconds: dur, ...(deleteMessage ? { deleteMessage: true } : {}) };
      }
      if (!registeredKinds.has(kind)) {
        throw new Error(`sanction kind "${kind}" is not registered in server role manifest`);
      }
      const dur = Number(rawDur);
      const maxDur = kind === 'prison' ? MAX_PRISON_DURATION_SECONDS : MAX_ORDINARY_DURATION_SECONDS;
      if (!Number.isInteger(dur) || dur < 60 || dur > maxDur) {
        throw new Error(`offense.sanctions[${i}].durationSeconds must be integer 60..${maxDur}`);
      }
      return { kind, durationSeconds: dur, ...(deleteMessage ? { deleteMessage: true } : {}) };
    });

    if (seenKinds.has('prison') && seenKinds.has('life')) {
      throw new Error('choose at most one serious sanction (prison OR life), not both');
    }
    sanctions.sort((a, b) => sanctionSeverity(a) - sanctionSeverity(b));

    let scopeChannelIds: string[] | undefined;
    if (Array.isArray(o.scopeChannelIds) && o.scopeChannelIds.length > 0) {
      scopeChannelIds = o.scopeChannelIds.map((id) => String(id).trim()).filter((id) => /^\d{16,22}$/.test(id));
    }

    let burstTrigger: OffenseSpec['burstTrigger'] = null;
    if (o.burstTrigger !== null && o.burstTrigger !== undefined) {
      if (!isRecord(o.burstTrigger)) throw new Error('burstTrigger must be an object or null');
      const minMsg = Number(o.burstTrigger.minimumMessages);
      const winSec = Number(o.burstTrigger.windowSeconds);
      if (
        o.burstTrigger.type !== 'message_burst' ||
        !Number.isInteger(minMsg) ||
        minMsg < 5 ||
        minMsg > 30 ||
        !Number.isInteger(winSec) ||
        winSec < 10 ||
        winSec > 300
      ) {
        throw new Error('burstTrigger requires type:"message_burst", minimumMessages:5..30, windowSeconds:10..300');
      }
      burstTrigger = { type: 'message_burst', minimumMessages: minMsg, windowSeconds: winSec };
    }

    const deleteOnViolation = o.deleteOnViolation === true ? true : undefined;
    const emergencyDelete = o.emergencyDelete === true ? true : undefined;

    offense = {
      code: ocode,
      title: otitle,
      elements,
      exceptions,
      guidance,
      sanctions,
      ...(scopeChannelIds?.length ? { scopeChannelIds } : {}),
      ...(burstTrigger ? { burstTrigger } : {}),
      ...(deleteOnViolation ? { deleteOnViolation: true } : {}),
      ...(emergencyDelete ? { emergencyDelete: true } : {}),
    };
  }

  return {
    version: 3,
    code,
    title,
    summary,
    articles,
    offense,
  };
}

/**
 * Deterministically render plain, human-readable Japanese statute text from a validated StatuteSpec.
 * Every member can read one statute in 20 seconds and know exact rules, exceptions, penalties, and remedies.
 */
export function renderStatuteText(spec: StatuteSpec): string {
  const lines: string[] = [];
  spec.articles.forEach((article, idx) => {
    lines.push(`第${articleNumber(idx + 1)}条（${article.heading}）　${article.text}`);
  });
  if (spec.offense) {
    const o = spec.offense;
    const hasSerious = o.sanctions.some((s) => SERIOUS_SANCTIONS.has(s.kind));
    const hasRole = o.sanctions.some((s) => ORDINARY_ROLE_SANCTIONS.has(s.kind) || SERIOUS_SANCTIONS.has(s.kind));
    lines.push('');
    lines.push(`【対象となる行為：${o.title}】`);
    if (o.scopeChannelIds?.length) {
      lines.push(`適用範囲：${o.scopeChannelIds.map((id) => `<#${id}>`).join('、')} のみ`);
    }
    lines.push('本法の施行後に本人が公開チャンネルで行った行為であり、次のすべてを満たす場合に限る。');
    o.elements.forEach((el, i) => lines.push(`（${i + 1}）${el}`));
    lines.push('');
    lines.push('【違反にならない例外】');
    o.exceptions.forEach((ex) => lines.push(`・${ex}`));
    lines.push('');
    lines.push('【モデレーション措置と手続】');
    lines.push(`全条件が公開証拠で確認され、当事者に非公開で弁明の機会を与えた場合に限り、被害の程度・累犯状況に応じた実効的な措置を選ぶ：${o.sanctions.map(formatSanctionJa).join('、')}。`);
    if (o.deleteOnViolation) {
      lines.push('違反が確定した該当投稿は、他の利用制限と併用して確実に削除する。');
    }
    if (o.emergencyDelete) {
      lines.push('被害拡大を防ぐ緊急の必要がある場合は、証拠を非公開審査記録へ保全したうえで審査開始と同時に該当投稿を即時削除し、事後の弁明・再審査で救済を保障する。');
    }
    if (hasSerious) {
      lines.push('重大な利用制限（期間限定または無期限の利用制限）は、一次審査・再審査・最終審査の三段階すべてで全席一致した場合に限り適用し、無期限の利用制限はオブザーバー2名の合意による個別解除の対象とする。');
    } else if (hasRole) {
      lines.push('措置に不服があるときは再審査を申し立てることができ、受付中・再審査中は適用しない。');
    } else {
      lines.push('措置に不服があるときは独立審査パネルへ再審査・異議を申し立てられる。');
    }
    lines.push(`案内：${o.guidance}`);
  }
  return lines.join('\n').trim();
}

/**
 * Render a 5-second scannable plain-Japanese Discord card (no monospace wall-of-text, no 4x repetition).
 * Full formal legal prose and constitutional review details live cleanly on sakana.takos.jp.
 */
export function renderCompactBillCard(spec: StatuteSpec | null, fallbackSummary: string): string {
  if (!spec) return fallbackSummary.slice(0, 400);
  const lines: string[] = [`> ${spec.summary}`];
  const o = spec.offense;
  if (o) {
    lines.push('');
    lines.push('**❌ 対象となる行為**');
    for (const el of o.elements.slice(0, 3)) {
      lines.push(`・${el}`);
    }
    lines.push('');
    lines.push('**✅ 対象外（保護される発言）**');
    lines.push(`・${o.exceptions.slice(0, 3).join(' / ')}`);
    lines.push('');
    const extraFlags = [
      o.deleteOnViolation ? '違反投稿の削除併用' : '',
      o.emergencyDelete ? '緊急時は即時保全削除' : '',
    ]
      .filter(Boolean)
      .join('／');
    lines.push(`**⚖️ 措置**：${o.sanctions.map(formatSanctionJa).join('、')}（${extraFlags ? `${extraFlags}／` : ''}非公開弁明・再審査あり）`);
  } else if (spec.articles.length) {
    lines.push('');
    for (const art of spec.articles.slice(0, 3)) {
      lines.push(`・**${art.heading}**：${art.text.slice(0, 140)}`);
    }
  }
  return lines.join('\n');
}
