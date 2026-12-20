import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { ArchiveLawApi } from '../../society/archive/api.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { ChronicleDocument, ChronicleLawApi, DirectionRealityGap } from './api.js';

function rowToDoc(row: Record<string, unknown>): ChronicleDocument {
  return {
    docKey: String(row.doc_key),
    guildId: String(row.guild_id),
    kind: String(row.kind) as ChronicleDocument['kind'],
    title: String(row.title),
    contentMd: String(row.content_md),
    version: Number(row.version ?? 1),
    sourceCursorMs: Number(row.source_cursor_ms ?? 0),
    updatedAtMs: Number(row.updated_at_ms ?? 0),
  };
}

export function createChronicleLaw(): LawModule<ChronicleLawApi> {
  let ctxRef: LawExecutionContext | null = null;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to chronicle');
    return s;
  };

  const upsertDoc = (doc: Omit<ChronicleDocument, 'version'>): ChronicleDocument => {
    const storage = getStorage();
    const existing = storage.polityDb
      .prepare(`SELECT version FROM chronicle_docs WHERE doc_key = ?`)
      .get(doc.docKey) as { version?: number } | undefined;
    const version = (existing?.version ?? 0) + 1;
    storage.polityDb
      .prepare(
        `INSERT INTO chronicle_docs (doc_key, guild_id, kind, title, content_md, version, source_cursor_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_key) DO UPDATE SET
           kind = excluded.kind,
           title = excluded.title,
           content_md = excluded.content_md,
           version = excluded.version,
           source_cursor_ms = excluded.source_cursor_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(doc.docKey, doc.guildId, doc.kind, doc.title, doc.contentMd, version, doc.sourceCursorMs, doc.updatedAtMs);

    const saved: ChronicleDocument = { ...doc, version };
    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    if (portal?.isConfigured()) {
      void portal
        .syncChronicle({
          guildId: saved.guildId,
          docKey: saved.docKey,
          kind: saved.kind,
          title: saved.title,
          contentMd: saved.contentMd,
          version: saved.version,
          updatedAtMs: saved.updatedAtMs,
        })
        .catch(() => {});
    }
    return saved;
  };

  const api: ChronicleLawApi = {
    getDocument(docKey) {
      const storage = getStorage();
      const row = storage.polityDb.prepare(`SELECT * FROM chronicle_docs WHERE doc_key = ?`).get(docKey) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToDoc(row) : null;
    },

    listDocuments(guildId) {
      const storage = getStorage();
      const rows = storage.polityDb
        .prepare(`SELECT * FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC`)
        .all(guildId) as Array<Record<string, unknown>>;
      return rows.map(rowToDoc);
    },

    async compileChronicleAndGaps(guildId) {
      if (!ctxRef) throw new Error('Chronicle law not initialized');
      const now = ctxRef.now();
      const archive = ctxRef.services.get<ArchiveLawApi>('society/archive');
      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');

      const docKey = `whitepaper:${guildId}`;
      const previous = api.getDocument(docKey);
      const sinceMs = previous?.sourceCursorMs ?? Math.max(0, now - 7 * 24 * 60 * 60 * 1000);
      const recentMsgs = archive?.getRecentPublicMessages(guildId, { sinceMs, limit: 150, excludeBots: true }) ?? [];
      const activity = archive?.getChannelActivity(guildId, Math.max(0, now - 7 * 24 * 60 * 60 * 1000), 15) ?? [];
      const contexts = contextDem?.listActiveContexts(guildId, 50) ?? [];
      const newestCursor = recentMsgs.reduce((acc, m) => Math.max(acc, m.createdAtMs), previous?.sourceCursorMs ?? now);

      const contextDigest = contexts
        .map((c, idx) => `- 市民枠#${idx + 1} (${c.source}): ${c.effectiveText.replace(/\s+/g, ' ').slice(0, 320)}`)
        .join('\n');
      const logDigest = recentMsgs
        .slice(-80)
        .map((m) => `[ch:${m.channelId}] ${m.content.replace(/\s+/g, ' ').slice(0, 180)}`)
        .join('\n');
      const activityDigest = activity
        .map((a) => `ch:${a.channelId} (${a.messageCount}件 / ${a.uniqueAuthors}人)`)
        .join(', ');

      let whitepaperMd = previous?.contentMd ?? '# コミュニティ歴史白書\n（初期観測待ち）';
      let gaps: DirectionRealityGap[] = [];

      if (ctxRef.host.canonicalAi && (recentMsgs.length > 0 || contexts.length > 0)) {
        const aiRes = await ctxRef.host.canonicalAi({
          spec: INITIAL_CONSTITUTION.canonicalLawModel,
          jsonOnly: true,
          strictCanonical: true,
          guildId,
          domain: 'organs/chronicle',
          role: 'compile_chronicle_and_gaps',
          maxOutputTokens: 2000,
          messages: [
            {
              role: 'system',
              content: [
                'あなたは全ログ歴史編纂機関です。',
                '【方向性（目的）】＝全市民のコンテキスト枠 {C(u)}、',
                '【現実（証拠）】＝全公開ログとチャンネル活動統計、の2つを照合してください。',
                '個人名や生の引用は晒さず、一般化した歴史白書(whitepaperMd)と、方向性と現実の具体的なズレ(gaps配列)をJSONで返してください。',
                '出力形式: {"whitepaperMd": string, "gaps": [{"gapId": string, "kind": "build"|"coordinate"|"protect", "title": string, "problemStatement": string, "evidenceSummary": string, "targetDomains": string[]}]}',
              ].join('\n'),
            },
            {
              role: 'user',
              content: [
                `【既存白書】\n${whitepaperMd.slice(0, 2000)}`,
                `【全市民コンテキスト方向性 {C(u)} (${contexts.length}枠)】\n${contextDigest || '（未登録）'}`,
                `【過去7日の活発チャンネル】\n${activityDigest || '（記録なし）'}`,
                `【新着公開ログ (${recentMsgs.length}件)】\n${logDigest || '（新着なし）'}`,
              ].join('\n\n'),
            },
          ],
        });
        try {
          const parsed = JSON.parse(String(aiRes.text ?? '{}')) as {
            whitepaperMd?: unknown;
            gaps?: unknown[];
          };
          if (typeof parsed.whitepaperMd === 'string' && parsed.whitepaperMd.trim()) {
            whitepaperMd = parsed.whitepaperMd.trim().slice(0, 12_000);
          }
          if (Array.isArray(parsed.gaps)) {
            gaps = parsed.gaps
              .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'))
              .slice(0, 5)
              .map((g, idx) => ({
                gapId: String(g.gapId || `gap-${now}-${idx}`),
                kind: g.kind === 'protect' || g.kind === 'coordinate' ? g.kind : 'build',
                title: String(g.title ?? '無題の課題').slice(0, 120),
                problemStatement: String(g.problemStatement ?? '').slice(0, 800),
                evidenceSummary: String(g.evidenceSummary ?? '').slice(0, 800),
                targetDomains: Array.isArray(g.targetDomains) ? g.targetDomains.map(String).slice(0, 5) : ['society/community-life'],
              }));
          }
        } catch (error) {
          ctxRef.log('warn', 'Failed to parse chronicle AI output', { error: String(error) });
        }
      }

      const whitepaper = upsertDoc({
        docKey,
        guildId,
        kind: 'whitepaper',
        title: 'コミュニティ歴史・現況白書',
        contentMd: whitepaperMd,
        sourceCursorMs: newestCursor,
        updatedAtMs: now,
      });

      if (gaps.length > 0) {
        upsertDoc({
          docKey: `gaps:${guildId}`,
          guildId,
          kind: 'gap_report',
          title: '方向性 {C(u)} vs 現実 ギャップ報告',
          contentMd: gaps
            .map((g) => `## [${g.kind}] ${g.title}\n- 対象法ドメイン: ${g.targetDomains.join(', ')}\n- 課題: ${g.problemStatement}\n- 根拠: ${g.evidenceSummary}`)
            .join('\n\n'),
          sourceCursorMs: newestCursor,
          updatedAtMs: now,
        });
      }

      return { whitepaper, gaps };
    },
  };

  return {
    manifest: {
      domain: 'organs/chronicle',
      category: 'organ',
      title: '全ログ歴史編纂機関',
      version: '1.0.0',
      statuteSummary: '全公開ログから歴史・現況白書を編纂し、{C(u)}方向性とのギャップを抽出。',
      capabilities: ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'web.sync'],
      dependsOn: ['society/archive', 'organs/context-democracy'],
      schedules: [{ id: 'compile-chronicle', intervalMs: 60 * 60_000, timeoutMs: 120_000 }],
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'compile-chronicle') return;
      const guildId = process.env.POLITY_PRIMARY_GUILD_ID ?? process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim();
      if (!guildId) return;
      await api.compileChronicleAndGaps(guildId);
    },
  };
}
