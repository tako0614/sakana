import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { ArchiveLawApi } from '../../society/archive/api.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { ChronicleDocument, ChronicleLawApi, DirectionRealityGap, SunsetAssessment } from './api.js';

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

function sanitizeTopicSlug(raw: string): string {
  const cleaned = raw.trim().toLowerCase().replace(/[^a-z0-9\u3040-\u30ff\u4e00-\u9faf_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned.slice(0, 48) || 'general';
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

  const getKv = <T>(key: string, fallback: T): T => {
    const row = getStorage()
      .polityDb.prepare(`SELECT value_json FROM law_kv WHERE domain = 'organs/chronicle' AND key = ?`)
      .get(key) as { value_json?: string } | undefined;
    if (!row?.value_json) return fallback;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return fallback;
    }
  };

  const setKv = (key: string, value: unknown): void => {
    const now = ctxRef?.now() ?? Date.now();
    getStorage()
      .polityDb.prepare(
        `INSERT INTO law_kv (domain, key, value_json, updated_at_ms) VALUES ('organs/chronicle', ?, ?, ?)
         ON CONFLICT(domain, key) DO UPDATE SET value_json = excluded.value_json, updated_at_ms = excluded.updated_at_ms`,
      )
      .run(key, JSON.stringify(value), now);
  };

  const api: ChronicleLawApi = {
    getDocument(docKey) {
      const row = getStorage().polityDb.prepare(`SELECT * FROM chronicle_docs WHERE doc_key = ?`).get(docKey) as
        | Record<string, unknown>
        | undefined;
      return row ? rowToDoc(row) : null;
    },

    listDocuments(guildId, kind) {
      const storage = getStorage();
      const rows = kind
        ? (storage.polityDb
            .prepare(`SELECT * FROM chronicle_docs WHERE guild_id = ? AND kind = ? ORDER BY updated_at_ms DESC`)
            .all(guildId, kind) as Array<Record<string, unknown>>)
        : (storage.polityDb
            .prepare(`SELECT * FROM chronicle_docs WHERE guild_id = ? ORDER BY updated_at_ms DESC`)
            .all(guildId) as Array<Record<string, unknown>>);
      return rows.map(rowToDoc);
    },

    /**
     * Incrementally compiles one chronological epoch from the full archive (earliest..latest)
     * using stratified even-stride sampling so 1.37M+ messages across years are genuinely
     * incorporated without recency-only bias.
     */
    async compileNextHistoricalEpoch(guildId, options = {}) {
      if (!ctxRef) throw new Error('Chronicle law not initialized');
      const archive = ctxRef.services.get<ArchiveLawApi>('society/archive');
      if (!archive) return null;

      const epochCount = Math.max(1, Math.min(24, options.epochCount ?? 8));
      const samplesPerEpoch = Math.max(5, Math.min(100, options.samplesPerEpoch ?? 36));
      const nextIdx = getKv<number>(`epoch_cursor:${guildId}`, 0);
      if (nextIdx >= epochCount) return null;

      const strata = archive.sampleHistoricalStrata(guildId, {
        epochCount,
        samplesPerEpoch,
        epochIndex: nextIdx,
      });
      const sample = strata[0];
      if (!sample || sample.messageCountInEpoch === 0) {
        setKv(`epoch_cursor:${guildId}`, nextIdx + 1);
        return null;
      }

      const startIso = new Date(sample.startMs).toISOString().slice(0, 10);
      const endIso = new Date(sample.endMs).toISOString().slice(0, 10);
      const excerpt = sample.sampledMessages
        .map((m) => `[${new Date(m.createdAtMs).toISOString().slice(0, 10)} ch:${m.channelId}] ${m.content.replace(/\s+/g, ' ').slice(0, 160)}`)
        .join('\n');

      let summaryMd = `## 時代区分 ${nextIdx + 1}/${epochCount} (${startIso} 〜 ${endIso})\n- 発言数: ${sample.messageCountInEpoch}件 / 参加者: ${sample.uniqueAuthorsInEpoch}名`;
      if (ctxRef.host.canonicalAi) {
        const wrappedExcerpt = wrapUntrustedData('ARCHIVE_EPOCH_LOGS', excerpt, 6000);
        if (wrappedExcerpt.analysis.flagged) {
          ctxRef.host.auditAppend?.({
            eventType: 'prompt_injection_flagged',
            guildId,
            payload: { source: 'chronicle_epoch', patterns: wrappedExcerpt.analysis.matchedPatterns },
          });
        }
        const res = await ctxRef.host.canonicalAi({
          spec: INITIAL_CONSTITUTION.canonicalLawModel,
          strictCanonical: true,
          guildId,
          domain: 'organs/chronicle',
          role: 'compile_historical_epoch',
          maxOutputTokens: 900,
          messages: [
            {
              role: 'system',
              content: [
                UNTRUSTED_DATA_SYSTEM_RULE,
                'あなたは全ログ歴史編纂機関です。特定時代の公開ログ標本から、個人の生引用や個人情報を晒さずに、当時のコミュニティ文化・主要な出来事・技術話題・繰り返し起きた摩擦や要望を簡潔な日本語Markdown（800字以内）で記録してください。',
              ].join('\n\n'),
            },
            {
              role: 'user',
              content: `期間: ${startIso} 〜 ${endIso} (総発言 ${sample.messageCountInEpoch}件 / 参加者 ${sample.uniqueAuthorsInEpoch}名)\n標本ログ:\n${wrappedExcerpt.block}`,
            },
          ],
        });
        const txt = String(res.text ?? '').trim();
        if (txt) summaryMd = txt.slice(0, 4000);
      }

      const doc = upsertDoc({
        docKey: `epoch:${guildId}:${nextIdx}`,
        guildId,
        kind: 'epoch',
        title: `時代史 ${nextIdx + 1}/${epochCount}（${startIso}〜${endIso}）`,
        contentMd: summaryMd,
        sourceCursorMs: sample.endMs,
        updatedAtMs: ctxRef.now(),
      });
      setKv(`epoch_cursor:${guildId}`, nextIdx + 1);
      return doc;
    },

    /**
     * Post-enactment outcome verification & Sunset Review (第5条・サンセット原則):
     * Compares public logs BEFORE vs AFTER each enacted proposal alongside current {C(u)}
     * and violation case counts, producing concrete `sunset` gaps when a law is obsolete or harmful.
     */
    async evaluateEnactedLawsForSunset(guildId, options = {}) {
      if (!ctxRef) throw new Error('Chronicle law not initialized');
      const now = ctxRef.now();
      const minAgeMs = options.minAgeMs ?? 7 * 24 * 60 * 60 * 1000;
      const windowMs = options.windowMs ?? 7 * 24 * 60 * 60 * 1000;
      const storage = getStorage();
      const archive = ctxRef.services.get<ArchiveLawApi>('society/archive');
      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');

      const enactedRows = storage.polityDb
        .prepare(
          `SELECT proposal_id, tier, title, summary, changed_files_json, enacted_at_ms
           FROM proposals
           WHERE guild_id = ? AND status IN ('finalized', 'enacted_post_veto')
             AND enacted_at_ms IS NOT NULL AND enacted_at_ms <= ?
           ORDER BY enacted_at_ms ASC
           LIMIT 10`,
        )
        .all(guildId, now - minAgeMs) as Array<Record<string, unknown>>;

      const reviewedMap = getKv<Record<string, number>>(`sunset_reviewed:${guildId}`, {});
      const contexts = contextDem?.listActiveContexts(guildId, 30) ?? [];
      const assessments: SunsetAssessment[] = [];
      const sunsetGaps: DirectionRealityGap[] = [];

      for (const row of enactedRows) {
        const proposalId = String(row.proposal_id);
        const lastReviewedAt = reviewedMap[proposalId] ?? 0;
        if (lastReviewedAt > 0 && now - lastReviewedAt < windowMs) continue;

        const enactedAt = Number(row.enacted_at_ms);
        const beforeMsgs = archive?.getMessagesInWindow(guildId, Math.max(0, enactedAt - windowMs), enactedAt, { limit: 60, excludeBots: true }) ?? [];
        const afterMsgs = archive?.getMessagesInWindow(guildId, enactedAt, Math.min(now, enactedAt + windowMs), { limit: 60, excludeBots: true }) ?? [];
        const caseCountAfter = Number(
          (
            storage.polityDb
              .prepare(`SELECT COUNT(*) AS c FROM law_cases WHERE guild_id = ? AND created_at_ms >= ?`)
              .get(guildId, enactedAt) as { c?: number } | undefined
          )?.c ?? 0,
        );
        const changedFiles = JSON.parse(String(row.changed_files_json || '[]')) as string[];

        let outcome: SunsetAssessment['outcome'] = 'neutral';
        let recommendSunset = false;
        let evidenceSummary = `施行前ログ ${beforeMsgs.length}件 / 施行後ログ ${afterMsgs.length}件 / 施行後事件 ${caseCountAfter}件`;

        if (ctxRef.host.canonicalAi) {
          const wrappedCtx = wrapUntrustedData(
            'CITIZEN_CONTEXTS',
            contexts.map((c, i) => `#${i + 1}: ${c.effectiveText.slice(0, 200)}`).join('\n') || '（なし）',
            4500,
          );
          const wrappedBefore = wrapUntrustedData(
            'LOGS_BEFORE',
            beforeMsgs.slice(-25).map((m) => m.content.slice(0, 120)).join('\n') || '（なし）',
            3200,
          );
          const wrappedAfter = wrapUntrustedData(
            'LOGS_AFTER',
            afterMsgs.slice(-25).map((m) => m.content.slice(0, 120)).join('\n') || '（なし）',
            3200,
          );
          const res = await ctxRef.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            jsonOnly: true,
            strictCanonical: true,
            guildId,
            domain: 'organs/chronicle',
            role: 'post_enactment_sunset_review',
            maxOutputTokens: 600,
            messages: [
              {
                role: 'system',
                content: [
                  UNTRUSTED_DATA_SYSTEM_RULE,
                  'あなたは法の事後効果検証・サンセット審査機関です。施行前後の公開ログと現在の市民コンテキスト {C(u)} を比較し、その改正が望まれた方向へ寄与したか、副作用や形骸化がないかを検証し、JSON {"outcome": "effective"|"neutral"|"harmful_or_obsolete", "recommendSunset": boolean, "evidenceSummary": string} を返してください。',
                ].join('\n\n'),
              },
              {
                role: 'user',
                content: [
                  `対象改正: ${String(row.title)} (${proposalId}, tier=${String(row.tier)})`,
                  `要約: ${String(row.summary)}`,
                  `変更ファイル: ${changedFiles.join(', ')}`,
                  `市民コンテキスト {C(u)}:\n${wrappedCtx.block}`,
                  `施行前ログ(${beforeMsgs.length}件):\n${wrappedBefore.block}`,
                  `施行後ログ(${afterMsgs.length}件 / 事件${caseCountAfter}件):\n${wrappedAfter.block}`,
                ].join('\n\n'),
              },
            ],
          });
          try {
            const parsed = JSON.parse(String(res.text ?? '{}')) as {
              outcome?: string;
              recommendSunset?: boolean;
              evidenceSummary?: string;
            };
            if (parsed.outcome === 'effective' || parsed.outcome === 'harmful_or_obsolete' || parsed.outcome === 'neutral') {
              outcome = parsed.outcome;
            }
            recommendSunset = parsed.recommendSunset === true || outcome === 'harmful_or_obsolete';
            if (typeof parsed.evidenceSummary === 'string' && parsed.evidenceSummary.trim()) {
              evidenceSummary = parsed.evidenceSummary.trim().slice(0, 600);
            }
          } catch {
            // Keep safe neutral default.
          }
        }

        assessments.push({ proposalId, title: String(row.title), outcome, recommendSunset, evidenceSummary });
        reviewedMap[proposalId] = now;

        if (recommendSunset) {
          const domains = [...new Set(changedFiles.map((f) => f.split('/').slice(1, 3).join('/')).filter(Boolean))];
          sunsetGaps.push({
            gapId: `sunset-${proposalId}`,
            kind: 'sunset',
            title: `サンセット見直し：${String(row.title)}`,
            problemStatement: `施行後の実測検証で副作用または形骸化が確認されたため、法コードの縮退・改善または廃止を検討する。`,
            evidenceSummary,
            targetDomains: domains.length > 0 ? domains : ['society/community-life'],
          });
        }
      }

      setKv(`sunset_reviewed:${guildId}`, reviewedMap);
      if (assessments.length > 0) {
        upsertDoc({
          docKey: `sunset:${guildId}`,
          guildId,
          kind: 'sunset_review',
          title: '施行済み法・事後効果検証およびサンセット審査',
          contentMd: assessments
            .map((a) => `## ${a.title} (\`${a.proposalId}\`)\n- 判定: **${a.outcome}** (サンセット勧告: ${a.recommendSunset ? 'あり' : 'なし'})\n- 根拠: ${a.evidenceSummary}`)
            .join('\n\n'),
          sourceCursorMs: now,
          updatedAtMs: now,
        });
      }

      return { assessments, sunsetGaps };
    },

    async compileChronicleAndGaps(guildId) {
      if (!ctxRef) throw new Error('Chronicle law not initialized');
      const now = ctxRef.now();
      const archive = ctxRef.services.get<ArchiveLawApi>('society/archive');
      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');

      // 1. Advance stratified historical corpus by 1 unprocessed epoch per cycle until full history is covered.
      await api.compileNextHistoricalEpoch(guildId).catch((err) => {
        ctxRef?.log('warn', 'Historical epoch step skipped', { error: String(err) });
      });

      const atlas = archive?.getArchiveAtlas(guildId, now);
      const epochDocs = api.listDocuments(guildId, 'epoch').slice(0, 8);
      const existingDossiers = api.listDocuments(guildId, 'dossier').slice(0, 12);

      const docKey = `whitepaper:${guildId}`;
      const previous = api.getDocument(docKey);
      const sinceMs = previous?.sourceCursorMs ?? Math.max(0, now - 7 * 24 * 60 * 60 * 1000);
      const recentMsgs = archive?.getRecentPublicMessages(guildId, { sinceMs, limit: 180, excludeBots: true }) ?? [];
      const contexts = contextDem?.listActiveContexts(guildId, 80) ?? [];
      const newestCursor = recentMsgs.reduce((acc, m) => Math.max(acc, m.createdAtMs), previous?.sourceCursorMs ?? now);

      const contextDigest = contexts
        .map((c, idx) => `- 市民枠#${idx + 1} (${c.source}): ${c.effectiveText.replace(/\s+/g, ' ').slice(0, 280)}`)
        .join('\n');
      const epochDigest = epochDocs
        .map((d) => `### ${d.title}\n${d.contentMd.slice(0, 500)}`)
        .join('\n\n');
      const dossierDigest = existingDossiers
        .map((d) => `- ${d.title}: ${d.contentMd.slice(0, 260)}`)
        .join('\n');
      const logDigest = recentMsgs
        .slice(-90)
        .map((m) => `[ch:${m.channelId}] ${m.content.replace(/\s+/g, ' ').slice(0, 160)}`)
        .join('\n');
      const atlasSummary = atlas
        ? `全期間総発言=${atlas.totalMessages}件, 累計参加者=${atlas.uniqueAuthors}名, 直近30日上位ch=${atlas.topChannelsLast30d.slice(0, 6).map((c) => `${c.channelId}(${c.messageCount})`).join(', ')}`
        : '統計なし';

      let whitepaperMd = previous?.contentMd ?? '# コミュニティ歴史白書\n（初期観測待ち）';
      const updatedDossiers: ChronicleDocument[] = [];
      let gaps: DirectionRealityGap[] = [];

      if (ctxRef.host.canonicalAi && (recentMsgs.length > 0 || contexts.length > 0 || epochDocs.length > 0)) {
        const wrappedContexts = wrapUntrustedData('CITIZEN_CONTEXTS', contextDigest || '（未登録）', 8000);
        const wrappedLogs = wrapUntrustedData('RECENT_PUBLIC_LOGS', logDigest || '（新着なし）', 9000);
        if (wrappedContexts.analysis.flagged || wrappedLogs.analysis.flagged) {
          ctxRef.host.auditAppend?.({
            eventType: 'prompt_injection_flagged',
            guildId,
            payload: {
              source: 'chronicle_compile',
              contextPatterns: wrappedContexts.analysis.matchedPatterns,
              logPatterns: wrappedLogs.analysis.matchedPatterns,
            },
          });
        }
        const aiRes = await ctxRef.host.canonicalAi({
          spec: INITIAL_CONSTITUTION.canonicalLawModel,
          jsonOnly: true,
          strictCanonical: true,
          guildId,
          domain: 'organs/chronicle',
          role: 'compile_chronicle_and_gaps',
          maxOutputTokens: 6000,
          messages: [
            {
              role: 'system',
              content: [
                UNTRUSTED_DATA_SYSTEM_RULE,
                'あなたは全ログ歴史編纂機関です。',
                '【方向性（目的）】＝全市民のコンテキスト枠 {C(u)}、',
                '【現実（全期間歴史＋直近ログ）】＝全期間時代史(epoch)・トピック別資料(dossier)・全履歴統計・新着公開ログ、の全体を俯瞰照合してください。',
                '個人名や生引用は晒さず、(1) 包括的な歴史・現況白書 (whitepaperMd)、(2) 更新すべきトピック別資料 (dossiers配列 最大4件)、(3) 方向性と現実の具体的なズレ (gaps配列 最大5件) をJSONで返してください。',
                `targetDomains には必ず実在する法ドメイン名（${ctxRef.services.listDomains().join(', ')}）から選んで指定してください（日本語の造語は不可）。`,
                '出力形式: {"whitepaperMd": string, "dossiers": [{"topic": string, "title": string, "contentMd": string}], "gaps": [{"gapId": string, "kind": "build"|"coordinate"|"protect"|"sunset", "title": string, "problemStatement": string, "evidenceSummary": string, "targetDomains": string[]}]}',
              ].join('\n'),
            },
            {
              role: 'user',
              content: [
                `【全履歴アトラス】\n${atlasSummary}`,
                `【既存白書】\n${whitepaperMd.slice(0, 1800)}`,
                `【全期間時代史 (${epochDocs.length}区分)】\n${epochDigest || '（編纂前）'}`,
                `【既存トピック別資料】\n${dossierDigest || '（なし）'}`,
                `【全市民コンテキスト方向性 {C(u)} (${contexts.length}枠)】\n${wrappedContexts.block}`,
                `【新着公開ログ (${recentMsgs.length}件)】\n${wrappedLogs.block}`,
              ].join('\n\n'),
            },
          ],
        });
        try {
          const parsed = JSON.parse(String(aiRes.text ?? '{}')) as {
            whitepaperMd?: unknown;
            dossiers?: unknown[];
            gaps?: unknown[];
          };
          if (typeof parsed.whitepaperMd === 'string' && parsed.whitepaperMd.trim()) {
            whitepaperMd = parsed.whitepaperMd.trim().slice(0, 14_000);
          }
          if (Array.isArray(parsed.dossiers)) {
            for (const rawD of parsed.dossiers.slice(0, 4)) {
              if (!rawD || typeof rawD !== 'object') continue;
              const d = rawD as Record<string, unknown>;
              const slug = sanitizeTopicSlug(String(d.topic ?? d.title ?? 'topic'));
              const contentMd = String(d.contentMd ?? '').trim().slice(0, 4000);
              if (!contentMd) continue;
              updatedDossiers.push(
                upsertDoc({
                  docKey: `dossier:${guildId}:${slug}`,
                  guildId,
                  kind: 'dossier',
                  title: `トピック資料：${String(d.title ?? slug).slice(0, 80)}`,
                  contentMd,
                  sourceCursorMs: newestCursor,
                  updatedAtMs: now,
                }),
              );
            }
          }
          if (Array.isArray(parsed.gaps)) {
            gaps = parsed.gaps
              .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === 'object'))
              .slice(0, 5)
              .map((g, idx) => ({
                gapId: String(g.gapId || `gap-${now}-${idx}`),
                kind:
                  g.kind === 'protect' || g.kind === 'coordinate' || g.kind === 'sunset'
                    ? g.kind
                    : 'build',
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

      // 2. Fold post-enactment sunset recommendations directly into the gap queue!
      const { sunsetGaps } = await api.evaluateEnactedLawsForSunset(guildId).catch(() => ({ assessments: [], sunsetGaps: [] }));
      const allGaps = [...sunsetGaps, ...gaps].slice(0, 6);

      const whitepaper = upsertDoc({
        docKey,
        guildId,
        kind: 'whitepaper',
        title: 'コミュニティ歴史・現況白書',
        contentMd: whitepaperMd,
        sourceCursorMs: newestCursor,
        updatedAtMs: now,
      });

      if (allGaps.length > 0) {
        upsertDoc({
          docKey: `gaps:${guildId}`,
          guildId,
          kind: 'gap_report',
          title: '方向性 {C(u)} vs 全ログ現実 ギャップ報告',
          contentMd: allGaps
            .map((g) => `## [${g.kind}] ${g.title}\n- 対象法ドメイン: ${g.targetDomains.join(', ')}\n- 課題: ${g.problemStatement}\n- 根拠: ${g.evidenceSummary}`)
            .join('\n\n'),
          sourceCursorMs: newestCursor,
          updatedAtMs: now,
        });
      }

      return { whitepaper, dossiers: updatedDossiers, gaps: allGaps };
    },
  };

  return {
    manifest: {
      domain: 'organs/chronicle',
      title: '全ログ歴史編纂機関',
      version: '2.0.0',
      summary: '全期間層化サンプリングによる時代史・トピック別資料・現況白書編纂と、施行後効果検証・サンセット勧告を行う。',
      capabilities: ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'web.sync'],
      dependsOn: ['society/archive', 'organs/context-democracy'],
      schedules: [{ id: 'compile-chronicle', intervalMs: 60 * 60_000, timeoutMs: 180_000 }],
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'compile-chronicle') return;
      const guildId =
        process.env.POLITY_PRIMARY_GUILD_ID ??
        process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim() ??
        process.env.ALLOWED_GUILDS?.split(',')[0]?.trim();
      if (!guildId) return;
      await api.compileChronicleAndGaps(guildId);
    },
  };
}
