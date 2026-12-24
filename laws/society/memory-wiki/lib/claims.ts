import { memoryDb } from './store.js';

// v2 の主張を意味検索の索引 (kind = 'claim') に載せる。
//   - 主張 1 つ = 1 つの命題。埋め込む文は「[誰 / 時期 / 種類] 本文」と文脈を前に付ける (短い主張でも誰の何の話かが残る)
//   - 使う主張: wrong 以外。冗談・仮定・ごっこも引ける (モデル種別を付けて出す)
//   - v2 の表が無い DB (v1 のまま) では何もしない

export const TYPE_LABEL: Record<string, string> = {
  stance: '立場', trait: '人柄', skill: '得意', relation: '関係', fact: '事実', definition: '用語', outcome: '結果', claim: '主張'
};
export const MODALITY_LABEL: Record<string, string> = {
  plain: '', self_report: '', hearsay: '伝聞', joke: '冗談', hypothetical: '仮定', roleplay: 'ごっこ'
};

const TZ_MS = 9 * 3_600_000;
export const monthOf = (ms: number): string => new Date(ms + TZ_MS).toISOString().slice(0, 7);

const hasTable = (name: string): boolean =>
  Boolean(memoryDb().prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table', 'view') AND name = ?").get(name));

/** v2 の主張がある DB か。 */
export function hasClaims(guildId: string): boolean {
  const d = memoryDb();
  return (hasTable('v2_claims') && Boolean(d.prepare("SELECT 1 FROM v2_claims WHERE guild_id = ? AND verdict <> 'wrong' LIMIT 1").get(guildId)))
    || (hasTable('v3_claims') && Boolean(d.prepare('SELECT 1 FROM v3_claims WHERE guild_id = ? LIMIT 1').get(guildId)));
}

export interface ClaimView {
  id: number;
  text: string;
  type: string;
  modality: string;
  hedged: boolean;
  asOf: number;
  episodeId: number | null;
  entityId: number | null;
  who: string;
  path: string;
  personId: string | null;
  /** Exact V3 source message IDs; V2 evidence remains episode-backed. */
  sourceIds?: string[];
  relations?: Array<{ kind: 'corrects' | 'continues'; episodeId: number; direction: 'newer' | 'older' }>;
}

interface ClaimRow {
  id: number; text: string; type: string; modality: string; hedged: number; as_of: number; episode_id: number | null;
  who: string | null; path: string | null; entity_id: number | null; about_key: string; about_kind: string; verdict: string
}

interface V3ClaimRow { id: number; text: string; modality: string; as_of: number; episode_id: number | null; article_path: string; source_ids: string | null }

const SELECT = `
  SELECT c.id, c.text, c.type, c.modality, c.hedged, c.as_of, c.episode_id, c.entity_id, e.name AS who, e.path AS path, c.about_key, c.about_kind, c.verdict
  FROM v2_claims c LEFT JOIN v2_entities e ON e.id = c.entity_id
`;

const view = (row: ClaimRow): ClaimView => ({
  id: row.id, text: row.text, type: row.type, modality: row.modality, hedged: row.hedged === 1, asOf: row.as_of, episodeId: row.episode_id,
  entityId: row.entity_id, who: row.who ?? (row.about_key.length > 12 ? '' : row.about_key), path: row.path ?? '',
  personId: row.about_kind === 'person' ? row.about_key : null
});

/** 検索の索引に入れる主張 (wrong 以外)。 */
export function allClaims(guildId: string): ClaimView[] {
  const d = memoryDb();
  const v2 = hasTable('v2_claims')
    ? d.prepare<[string], ClaimRow>(`${SELECT} WHERE c.guild_id = ? AND c.verdict <> 'wrong'`).all(guildId).map(view)
    : [];
  const v3 = hasTable('v3_claims')
    ? d.prepare<[string], V3ClaimRow>(`SELECT c.id, c.text, c.modality, c.as_of, c.episode_id, c.article_path,
        (SELECT json_group_array(s.message_id) FROM v3_claim_sources s WHERE s.guild_id = c.guild_id AND s.claim_id = c.id) AS source_ids
      FROM v3_claims c WHERE c.guild_id = ?`).all(guildId).map((row): ClaimView => ({
        id: row.id, text: row.text, type: 'claim', modality: row.modality, hedged: false, asOf: row.as_of,
        episodeId: row.episode_id, entityId: null, who: '', path: row.article_path, personId: null,
        sourceIds: parseStringList(row.source_ids)
      }))
    : [];
  return [...v2, ...v3];
}

export function loadClaims(guildId: string, ids: readonly number[]): Map<number, ClaimView> {
  const out = new Map<number, ClaimView>();
  if (ids.length === 0) return out;
  const d = memoryDb();
  const stmt = hasTable('v2_claims') ? d.prepare<[string, number], ClaimRow>(`${SELECT} WHERE c.guild_id = ? AND c.id = ?`) : null;
  const v3 = hasTable('v3_claims') ? d.prepare<[string, number], V3ClaimRow>(`SELECT c.id, c.text, c.modality, c.as_of, c.episode_id, c.article_path,
    (SELECT json_group_array(s.message_id) FROM v3_claim_sources s WHERE s.guild_id = c.guild_id AND s.claim_id = c.id) AS source_ids
    FROM v3_claims c WHERE c.guild_id = ? AND c.id = ?`) : null;
  for (const id of ids) {
    const row = stmt?.get(guildId, id);
    if (row && row.verdict !== 'wrong') out.set(id, view(row));
    else {
      const row3 = v3?.get(guildId, id);
      if (row3) out.set(id, {
        id: row3.id, text: row3.text, type: 'claim', modality: row3.modality, hedged: false, asOf: row3.as_of,
        episodeId: row3.episode_id, entityId: null, who: '', path: row3.article_path, personId: null,
        sourceIds: parseStringList(row3.source_ids)
      });
    }
  }
  return out;
}

function parseStringList(raw: string | null): string[] {
  try { return raw ? (JSON.parse(raw) as unknown[]).filter((value): value is string => typeof value === 'string') : []; }
  catch { return []; }
}

/** 埋め込む文: 「[誰 / 時期 / 種類] 本文」。 */
export function claimEmbedText(claim: ClaimView): string {
  const modality = MODALITY_LABEL[claim.modality] ?? '';
  const subject = claim.sourceIds?.length ? claim.path : claim.who;
  const head = [subject, monthOf(claim.asOf), `${TYPE_LABEL[claim.type] ?? claim.type}${modality ? `・${modality}` : ''}`].filter(Boolean).join(' / ');
  return `[${head}] ${claim.text}`;
}
