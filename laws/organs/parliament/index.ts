import { randomUUID } from 'node:crypto';
import { classifyAmendmentTier } from '../../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import {
  createAndVerifyProposalPatch,
  readFileAtCommit,
  type SandboxFileEdit,
} from '../../../host/watchdog/sandbox.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { ChronicleLawApi, DirectionRealityGap } from '../chronicle/api.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { CourtLawApi } from '../court/api.js';
import type { HumanBrakeLawApi } from '../human-brake/api.js';
import type { ParliamentLawApi, ProposedPatchRecord } from './api.js';

export function createParliamentLaw(): LawModule<ParliamentLawApi> {
  let ctxRef: LawExecutionContext | null = null;

  const getStorage = (): PolityStorage => {
    const s = ctxRef?.host.storage as PolityStorage | null | undefined;
    if (!s) throw new Error('PolityStorage not bound to parliament');
    return s;
  };

  const persistProposal = (rec: ProposedPatchRecord, socialScore: unknown = {}): void => {
    const storage = getStorage();
    storage.polityDb
      .prepare(
        `INSERT INTO proposals (
          proposal_id, guild_id, tier, status, title, summary, proposer_domain,
          base_commit, candidate_commit, branch_name, diff_text, changed_files_json,
          test_passed, test_summary, court_approved, court_notes, social_score_json, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'organs/parliament', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(proposal_id) DO UPDATE SET
          tier = excluded.tier,
          status = excluded.status,
          candidate_commit = excluded.candidate_commit,
          diff_text = excluded.diff_text,
          changed_files_json = excluded.changed_files_json,
          test_passed = excluded.test_passed,
          test_summary = excluded.test_summary,
          court_approved = excluded.court_approved,
          court_notes = excluded.court_notes,
          social_score_json = excluded.social_score_json`,
      )
      .run(
        rec.proposalId,
        rec.guildId,
        rec.tier,
        rec.status,
        rec.title,
        rec.summary,
        rec.baseCommit,
        rec.candidateCommit,
        rec.branchName,
        rec.diffText,
        JSON.stringify(rec.changedFiles),
        rec.testPassed ? 1 : 0,
        rec.testSummary,
        rec.courtApproved ? 1 : 0,
        rec.courtNotes,
        JSON.stringify(socialScore),
        rec.createdAtMs,
      );

    const portal = ctxRef?.services.get<WebPortalSyncApi>('society/web-portal');
    if (portal?.isConfigured()) {
      void portal
        .syncProposal({
          guildId: rec.guildId,
          proposalId: rec.proposalId,
          tier: rec.tier,
          status: rec.status,
          title: rec.title,
          summary: rec.summary,
          baseCommit: rec.baseCommit,
          candidateCommit: rec.candidateCommit,
          diffText: rec.diffText,
          changedFiles: rec.changedFiles,
          testPassed: rec.testPassed,
          testSummary: rec.testSummary,
          courtApproved: rec.courtApproved,
          courtNotes: rec.courtNotes,
          socialScore,
          createdAtMs: rec.createdAtMs,
        })
        .catch(() => {});
    }
  };

  const api: ParliamentLawApi = {
    async proposePatchFromEdits(input) {
      if (!ctxRef) throw new Error('Parliament not initialized');
      const now = ctxRef.now();
      const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
      const baseCommit = ctxRef.host.activeCommit;
      const sandbox = createAndVerifyProposalPatch({
        repoDir: ctxRef.host.repoDir,
        baseCommit,
        proposalId,
        commitMessage: `law(${proposalId}): ${input.title}`,
        edits: input.edits,
        verifyCommand: input.verifyCommand,
      });

      const tier = classifyAmendmentTier(sandbox.changedFiles, INITIAL_CONSTITUTION);
      let status = !sandbox.ok || !sandbox.candidateCommit ? 'sandbox_failed' : tier === 'forbidden' ? 'forbidden' : 'pending_review';
      let courtApproved = false;
      let courtNotes = sandbox.error ?? '';
      let socialScore: unknown = {};

      if (status === 'pending_review' && sandbox.candidateCommit) {
        const court = ctxRef.services.get<CourtLawApi>('organs/court');
        if (court) {
          const review = await court.reviewProposal({
            proposalId,
            guildId: input.guildId,
            tier,
            title: input.title,
            summary: input.summary,
            changedFiles: sandbox.changedFiles,
            diffText: sandbox.diffText,
            testPassed: sandbox.testPassed,
            testSummary: sandbox.testSummary,
          });
          courtApproved = review.approved;
          courtNotes = review.notes;
          socialScore = review.socialScore;
          status = review.approved ? 'reviewed_approved' : 'court_rejected';
        }
      }

      const record: ProposedPatchRecord = {
        proposalId,
        guildId: input.guildId,
        tier,
        status,
        title: input.title,
        summary: input.summary,
        baseCommit,
        candidateCommit: sandbox.candidateCommit,
        branchName: sandbox.branchName,
        diffText: sandbox.diffText,
        changedFiles: sandbox.changedFiles,
        testPassed: sandbox.testPassed,
        testSummary: sandbox.testSummary,
        courtApproved,
        courtNotes,
        createdAtMs: now,
      };
      persistProposal(record, socialScore);

      ctxRef.host.auditAppend?.({
        eventType: 'proposal_created',
        guildId: input.guildId,
        oldCommit: baseCommit,
        newCommit: sandbox.candidateCommit,
        payload: { proposalId, tier, status, changedFiles: sandbox.changedFiles, testPassed: sandbox.testPassed, courtApproved },
      });

      if (status === 'reviewed_approved') {
        const brake = ctxRef.services.get<HumanBrakeLawApi>('organs/human-brake');
        if (brake) {
          await brake.publishAndAdvanceProposal(proposalId);
        }
      }

      return record;
    },

    async draftProposalForGap(guildId, gap, options = {}) {
      if (!ctxRef) throw new Error('Parliament not initialized');
      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');
      const activeContexts = contextDem?.listActiveContexts(guildId, 30) ?? [];
      const readablePaths =
        options.readablePaths ??
        gap.targetDomains.flatMap((d) => [`laws/${d}/LAW.md`, `laws/${d}/api.ts`, `laws/${d}/index.ts`]);

      const snapshots: string[] = [];
      for (const rel of readablePaths.slice(0, 8)) {
        const text = readFileAtCommit(ctxRef.host.repoDir, ctxRef.host.activeCommit, rel);
        if (text !== null) {
          snapshots.push(`=== FILE: ${rel} ===\n${text.slice(0, 6000)}`);
        }
      }

      const aiRes = await ctxRef.host.canonicalAi({
        spec: INITIAL_CONSTITUTION.canonicalLawModel,
        jsonOnly: true,
        strictCanonical: true,
        guildId,
        domain: 'organs/parliament',
        role: 'draft_code_patch',
        maxOutputTokens: 3500,
        messages: [
          {
            role: 'system',
            content: [
              'あなたは自己改変・法治国家OSの立法コード起草機関です。',
              '市民コンテキスト方向性 {C(u)} と現実のギャップを埋めるため、最小限かつクリーンな法律コードパッチ（laws/** または tests/** のみ。host/** は絶対禁止）をJSONで起草してください。',
              '出力形式: {"shouldPropose": boolean, "title": string, "summary": string, "edits": [{"path": string, "op": "write"|"delete", "content": string}]}',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `【課題ギャップ】\n種類: ${gap.kind}\n題名: ${gap.title}\n課題: ${gap.problemStatement}\n根拠: ${gap.evidenceSummary}`,
              `【市民コンテキスト方向性 (${activeContexts.length}枠)】\n${activeContexts.map((c, i) => `#${i + 1}: ${c.effectiveText.slice(0, 260)}`).join('\n') || '（なし）'}`,
              `【対象ファイル現状】\n${snapshots.join('\n\n') || '（新規法モジュール作成可）'}`,
            ].join('\n\n'),
          },
        ],
      });

      const parsed = JSON.parse(String(aiRes.text ?? '{}')) as {
        shouldPropose?: boolean;
        title?: string;
        summary?: string;
        edits?: unknown[];
      };
      if (!parsed.shouldPropose || !Array.isArray(parsed.edits) || parsed.edits.length === 0) {
        return null;
      }

      const edits: SandboxFileEdit[] = parsed.edits
        .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === 'object' && typeof (e as Record<string, unknown>).path === 'string'))
        .map((e) => ({
          path: String(e.path),
          op: e.op === 'delete' ? 'delete' : 'write',
          content: typeof e.content === 'string' ? e.content : '',
        }));
      if (edits.length === 0) return null;

      return api.proposePatchFromEdits({
        guildId,
        title: String(parsed.title ?? gap.title).slice(0, 120),
        summary: String(parsed.summary ?? gap.problemStatement).slice(0, 600),
        edits,
        verifyCommand: options.verifyCommand,
      });
    },
  };

  return {
    manifest: {
      domain: 'organs/parliament',
      category: 'organ',
      title: '自己改変コード議会',
      version: '1.0.0',
      statuteSummary: '{C(u)}方向性と歴史ギャップから実コードパッチをサンドボックス起草・検証し審査へ送る。',
      capabilities: ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'git.sandbox', 'watchdog.propose', 'audit.append'],
      dependsOn: ['organs/context-democracy', 'organs/chronicle', 'organs/court', 'organs/human-brake'],
      schedules: [{ id: 'autonomous-legislation-cycle', intervalMs: 4 * 60 * 60_000, timeoutMs: 240_000 }],
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
    },
    async onSchedule(scheduleId, ctx) {
      ctxRef = ctx;
      if (scheduleId !== 'autonomous-legislation-cycle') return;
      const guildId = process.env.POLITY_PRIMARY_GUILD_ID ?? process.env.ALLOWED_GUILD_IDS?.split(',')[0]?.trim();
      if (!guildId) return;
      const chronicle = ctx.services.get<ChronicleLawApi>('organs/chronicle');
      if (!chronicle) return;
      const { gaps } = await chronicle.compileChronicleAndGaps(guildId);
      const topGap = gaps[0];
      if (!topGap) return;
      await api.draftProposalForGap(guildId, topGap, {
        verifyCommand: { cmd: 'npx', args: ['tsc', '-p', 'tsconfig.json', '--noEmit'], timeoutMs: 90_000 },
      });
    },
  };
}
