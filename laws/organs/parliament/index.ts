import { randomUUID } from 'node:crypto';
import { classifyAmendmentTier } from '../../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { AiMessage, AiResponse, AiToolDefinition } from '../../../host/physics/types.js';
import {
  createAndVerifyProposalPatch,
  ProposalSandboxSession,
  readFileAtCommit,
  type SandboxFileEdit,
  type SandboxPatchResult,
} from '../../../host/watchdog/sandbox.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { ChronicleLawApi, DirectionRealityGap } from '../chronicle/api.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { CourtLawApi } from '../court/api.js';
import type { HumanBrakeLawApi } from '../human-brake/api.js';
import type { ParliamentLawApi, ProposedPatchRecord } from './api.js';

const PARLIAMENT_CODING_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files inside a directory in the isolated worktree sandbox (e.g. "laws", "laws/society").',
      parameters: {
        type: 'object',
        properties: { dir: { type: 'string' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file with line numbers from the sandbox worktree.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          startLine: { type: 'integer' },
          endLine: { type: 'integer' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'Search literal text across files inside a directory.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          dir: { type: 'string' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact target snippet in an existing file under laws/ or tests/.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          target: { type: 'string' },
          replacement: { type: 'string' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file under laws/ or tests/ (host/** forbidden).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete an obsolete file under laws/ or tests/.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_verify',
      description: 'Run TypeScript typecheck and tests inside the sandbox. If errors occur, inspect them and fix the code.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_proposal',
      description: 'Finalize and submit the verified sandbox changes as an atomic law patch proposal.',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['title', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'abort_proposal',
      description: 'Stop without proposing when no safe or necessary code change is needed.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
      },
    },
  },
];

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

  const finalizeSandboxResult = async (input: {
    readonly proposalId: string;
    readonly guildId: string;
    readonly title: string;
    readonly summary: string;
    readonly baseCommit: string;
    readonly sandbox: SandboxPatchResult;
  }): Promise<ProposedPatchRecord> => {
    if (!ctxRef) throw new Error('Parliament not initialized');
    const now = ctxRef.now();
    const { sandbox } = input;
    const tier = classifyAmendmentTier(sandbox.changedFiles, INITIAL_CONSTITUTION);
    let status = !sandbox.ok || !sandbox.candidateCommit ? 'sandbox_failed' : tier === 'forbidden' ? 'forbidden' : 'pending_review';
    let courtApproved = false;
    let courtNotes = sandbox.error ?? '';
    let socialScore: unknown = {};

    if (status === 'pending_review' && sandbox.candidateCommit) {
      const court = ctxRef.services.get<CourtLawApi>('organs/court');
      if (court) {
        const review = await court.reviewProposal({
          proposalId: input.proposalId,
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
      proposalId: input.proposalId,
      guildId: input.guildId,
      tier,
      status,
      title: input.title,
      summary: input.summary,
      baseCommit: input.baseCommit,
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
      oldCommit: input.baseCommit,
      newCommit: sandbox.candidateCommit,
      payload: {
        proposalId: input.proposalId,
        tier,
        status,
        changedFiles: sandbox.changedFiles,
        testPassed: sandbox.testPassed,
        courtApproved,
      },
    });

    if (status === 'reviewed_approved') {
      const brake = ctxRef.services.get<HumanBrakeLawApi>('organs/human-brake');
      if (brake) {
        await brake.publishAndAdvanceProposal(input.proposalId);
      }
    }

    return record;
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
      return finalizeSandboxResult({
        proposalId,
        guildId: input.guildId,
        title: input.title,
        summary: input.summary,
        baseCommit,
        sandbox,
      });
    },

    async draftProposalForGap(guildId, gap, options = {}) {
      if (!ctxRef) throw new Error('Parliament not initialized');
      const now = ctxRef.now();
      const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
      const baseCommit = ctxRef.host.activeCommit;
      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');
      const activeContexts = contextDem?.listActiveContexts(guildId, 30) ?? [];
      const readablePaths =
        options.readablePaths ??
        gap.targetDomains.flatMap((d) => [`laws/${d}/LAW.md`, `laws/${d}/api.ts`, `laws/${d}/index.ts`]);

      const snapshots: string[] = [];
      for (const rel of readablePaths.slice(0, 8)) {
        const text = readFileAtCommit(ctxRef.host.repoDir, baseCommit, rel);
        if (text !== null) {
          snapshots.push(`=== FILE: ${rel} ===\n${text.slice(0, 5000)}`);
        }
      }

      const session = new ProposalSandboxSession({
        repoDir: ctxRef.host.repoDir,
        baseCommit,
        proposalId,
      });

      try {
        const messages: AiMessage[] = [
          {
            role: 'system',
            content: [
              'あなたは自己改変・法治国家OSのツール駆動・立法コード起草機関です。',
              '市民コンテキスト方向性 {C(u)} と現実のギャップを解消する最小限・クリーンな実コードパッチ（laws/** または tests/** のみ。host/** は物理禁止）をサンドボックス上で作成してください。',
              '必ずツール（list_files / read_file / search_code / edit_file / write_file / run_verify / submit_proposal / abort_proposal）を使い、run_verify で型エラーやテスト失敗が出た場合はエラー出力を読んで自ら修正し、全検査が通ってから submit_proposal を呼んでください。',
              '（ツールが使えない環境の場合のみ、JSON {"shouldPropose": boolean, "title": string, "summary": string, "edits": [...]} を返してください。）',
            ].join('\n'),
          },
          {
            role: 'user',
            content: [
              `【課題ギャップ】\n種類: ${gap.kind}\n題名: ${gap.title}\n課題: ${gap.problemStatement}\n根拠: ${gap.evidenceSummary}\n対象ドメイン: ${gap.targetDomains.join(', ')}`,
              `【市民コンテキスト方向性 (${activeContexts.length}枠)】\n${activeContexts.map((c, i) => `#${i + 1}: ${c.effectiveText.slice(0, 260)}`).join('\n') || '（なし）'}`,
              `【初期参照スナップショット】\n${snapshots.join('\n\n') || '（list_files / read_file で確認してください）'}`,
            ].join('\n\n'),
          },
        ];

        const maxSteps = 10;
        let submittedMeta: { title: string; summary: string } | null = null;
        let aborted = false;

        for (let step = 0; step < maxSteps; step++) {
          const aiRes = (await ctxRef.host.canonicalAi({
            spec: INITIAL_CONSTITUTION.canonicalLawModel,
            tools: PARLIAMENT_CODING_TOOLS,
            strictCanonical: true,
            guildId,
            domain: 'organs/parliament',
            role: 'draft_code_patch',
            maxOutputTokens: 3500,
            messages,
          })) as unknown as AiResponse;

          const toolCalls = aiRes.toolCalls ?? [];
          if (toolCalls.length === 0) {
            // Compatibility path: single-turn JSON response when model returns direct edits JSON.
            try {
              const parsed = JSON.parse(String(aiRes.text ?? '{}')) as {
                shouldPropose?: boolean;
                title?: string;
                summary?: string;
                edits?: unknown[];
              };
              if (parsed.shouldPropose && Array.isArray(parsed.edits) && parsed.edits.length > 0) {
                for (const rawEdit of parsed.edits) {
                  if (!rawEdit || typeof rawEdit !== 'object') continue;
                  const e = rawEdit as Record<string, unknown>;
                  if (typeof e.path !== 'string') continue;
                  if (e.op === 'delete') session.deleteFile(e.path);
                  else session.writeFile(e.path, typeof e.content === 'string' ? e.content : '');
                }
                submittedMeta = {
                  title: String(parsed.title ?? gap.title).slice(0, 120),
                  summary: String(parsed.summary ?? gap.problemStatement).slice(0, 600),
                };
              }
            } catch {
              // Non-JSON text -> abort cleanly.
            }
            break;
          }

          messages.push({
            role: 'assistant',
            content: aiRes.text || null,
            tool_calls: toolCalls,
            ...(aiRes.reasoningDetails ? { reasoning_details: aiRes.reasoningDetails } : {}),
          });

          for (const call of toolCalls) {
            let args: Record<string, unknown> = {};
            try {
              args = JSON.parse(call.function.arguments || '{}') as Record<string, unknown>;
            } catch {
              args = {};
            }

            let toolOut: unknown;
            switch (call.function.name) {
              case 'list_files':
                toolOut = { files: session.listFiles(typeof args.dir === 'string' ? args.dir : 'laws') };
                break;
              case 'read_file':
                toolOut = session.readFile(
                  String(args.path ?? ''),
                  typeof args.startLine === 'number' ? args.startLine : 1,
                  typeof args.endLine === 'number' ? args.endLine : 250,
                );
                break;
              case 'search_code':
                toolOut = session.searchCode(String(args.query ?? ''), typeof args.dir === 'string' ? args.dir : 'laws');
                break;
              case 'write_file':
                toolOut = session.writeFile(String(args.path ?? ''), String(args.content ?? ''));
                break;
              case 'edit_file':
                toolOut = session.editFile(String(args.path ?? ''), String(args.target ?? ''), String(args.replacement ?? ''));
                break;
              case 'delete_file':
                toolOut = session.deleteFile(String(args.path ?? ''));
                break;
              case 'run_verify':
                toolOut = session.runVerify(options.verifyCommand);
                break;
              case 'submit_proposal': {
                if (session.needsVerification()) {
                  const check = session.runVerify(options.verifyCommand);
                  if (!check.ok) {
                    toolOut = {
                      ok: false,
                      error: 'Verification failed! Fix these errors before submitting.',
                      summary: check.summary,
                    };
                    break;
                  }
                }
                submittedMeta = {
                  title: String(args.title ?? gap.title).slice(0, 120),
                  summary: String(args.summary ?? gap.problemStatement).slice(0, 600),
                };
                toolOut = { ok: true, submitted: true };
                break;
              }
              case 'abort_proposal':
                aborted = true;
                toolOut = { ok: true, aborted: true, reason: String(args.reason ?? '') };
                break;
              default:
                toolOut = { ok: false, error: `Unknown tool: ${call.function.name}` };
            }

            messages.push({
              role: 'tool',
              tool_call_id: call.id,
              content: JSON.stringify(toolOut),
            });
          }

          if (submittedMeta || aborted) break;
        }

        if (!submittedMeta || aborted) return null;

        const sandbox = session.commitAndFinalize({
          commitMessage: `law(${proposalId}): ${submittedMeta.title}`,
          verifyCommand: options.verifyCommand,
        });
        return finalizeSandboxResult({
          proposalId,
          guildId,
          title: submittedMeta.title,
          summary: submittedMeta.summary,
          baseCommit,
          sandbox,
        });
      } finally {
        session.close();
      }
    },
  };

  return {
    manifest: {
      domain: 'organs/parliament',
      category: 'organ',
      title: '自己改変コード議会',
      version: '1.1.0',
      statuteSummary: '{C(u)}方向性と歴史ギャップから複数ターン自己修正ツールループで実コードパッチを起草・検証し審査へ送る。',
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
