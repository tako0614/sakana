import { randomUUID } from 'node:crypto';
import { classifyAmendmentTier } from '../../../constitution/amendment.js';
import { INITIAL_CONSTITUTION } from '../../../constitution/charter.js';
import type { LawExecutionContext, LawModule } from '../../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../../host/physics/storage.js';
import type { AiMessage, AiResponse, AiToolDefinition } from '../../../host/physics/types.js';
import {
  createAndVerifyProposalPatch,
  ProposalSandboxSession,
  readFileAtCommit,
  type SandboxPatchResult,
  type SandboxVerifyCommand,
} from '../../../host/watchdog/sandbox.js';
import type { WebPortalSyncApi } from '../../society/web-portal/api.js';
import type { DirectionRealityGap } from '../chronicle/api.js';
import type { ContextDemocracyLawApi } from '../context-democracy/api.js';
import type { CourtLawApi } from '../court/api.js';
import type { HumanBrakeLawApi } from '../human-brake/api.js';
import type { MultiOptionComparisonRecord, ParliamentLawApi, ProposedPatchRecord } from './api.js';

const PARLIAMENT_CODING_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files inside a directory in the isolated worktree sandbox (e.g. "laws", "laws/society").',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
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
        properties: { query: { type: 'string' }, dir: { type: 'string' } },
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
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_file',
      description: 'Delete an obsolete file under laws/ or tests/.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'browse_will_tree',
      description: 'Layer 2 話題インデックス木を俯瞰・ズームし、どの話題に何人の市民コンテキスト C(u) があるか確認する（LLM追加コスト0）。',
      parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '任意の話題キーワードで市民の生のコンテキスト C(u) 全文を検索する（Layer 2 -> 1、LLM追加コスト0）。',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' }, limit: { type: 'integer' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_verify',
      description: 'Run full TypeScript typecheck + health check + Polity test suite inside the sandbox. Read errors and self-fix if failed.',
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
        properties: { title: { type: 'string' }, summary: { type: 'string' } },
        required: ['title', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'abort_proposal',
      description: 'Stop without proposing when no safe or necessary code change is needed.',
      parameters: { type: 'object', properties: { reason: { type: 'string' } } },
    },
  },
];

/** Default full verification command run inside sandbox worktrees (tsc + boot health + constitution protection tests). */
export const DEFAULT_FULL_VERIFY_COMMAND: SandboxVerifyCommand = {
  cmd: 'bash',
  args: [
    '-lc',
    './node_modules/.bin/tsc -p tsconfig.json --noEmit && node --import ./node_modules/tsx/dist/loader.mjs host/boot.ts --health-check && node --import ./node_modules/tsx/dist/loader.mjs tests/check-constitution-and-watchdog.mjs',
  ],
  timeoutMs: 180_000,
};

interface DraftedCandidate {
  readonly proposalId: string;
  readonly title: string;
  readonly summary: string;
  readonly baseCommit: string;
  readonly sandbox: SandboxPatchResult;
}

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
    const tier = classifyAmendmentTier(sandbox.changedFiles, INITIAL_CONSTITUTION, sandbox.diffText);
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
      // Ship candidate commit bundle to privileged root Watchdog over Unix-socket IPC
      // so unprivileged polity-runtime never needs write permission on the canonical Git repo.
      const wd = ctxRef.host.watchdog as { call?: (op: string, payload: Record<string, unknown>) => Promise<unknown> } | null | undefined;
      if (sandbox.bundleBase64 && sandbox.candidateCommit && typeof wd?.call === 'function') {
        await wd.call('import_proposal_bundle', {
          proposalId: input.proposalId,
          baseCommit: input.baseCommit,
          candidateCommit: sandbox.candidateCommit,
          bundleBase64: sandbox.bundleBase64,
        });
      }
      const brake = ctxRef.services.get<HumanBrakeLawApi>('organs/human-brake');
      if (brake) {
        await brake.publishAndAdvanceProposal(input.proposalId);
      }
    }

    return record;
  };

  /** Runs the multi-turn tool-assisted coding loop in an isolated sandbox worktree without yet enacting. */
  const draftCandidateInSandbox = async (
    guildId: string,
    gap: DirectionRealityGap,
    options: {
      readonly readablePaths?: readonly string[];
      readonly verifyCommand?: SandboxVerifyCommand;
      readonly strategyHint?: string;
    } = {},
  ): Promise<DraftedCandidate | null> => {
    if (!ctxRef) throw new Error('Parliament not initialized');
    const now = ctxRef.now();
    const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
    const baseCommit = ctxRef.host.activeCommit;
    const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');
    const willRoot = contextDem ? await contextDem.browseWillTree(guildId).catch(() => null) : null;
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
      const wrappedGap = wrapUntrustedData(
        'GAP_REPORT',
        `種類: ${gap.kind}\n題名: ${gap.title}\n課題: ${gap.problemStatement}\n根拠: ${gap.evidenceSummary}\n対象ドメイン: ${gap.targetDomains.join(', ')}`,
        2600,
      );
      const willOverviewText = willRoot
        ? willRoot.entries.length > 0
          ? willRoot.entries.map((e, i) => `#${i + 1} (${e.source}): ${e.text.slice(0, 260)}`).join('\n')
          : willRoot.children
              .map(
                (c) =>
                  `[${c.nodeId}] ${c.citizenCount}人 (${c.sharePercent}%): ${c.sampleSnippets.map((s) => s.text.slice(0, 120)).join(' / ')}`,
              )
              .join('\n')
        : '（未登録）';
      const wrappedCitizenDir = wrapUntrustedData('CITIZEN_WILL_MAP', willOverviewText || '（なし）', 6000);
      if (wrappedGap.analysis.flagged || wrappedCitizenDir.analysis.flagged) {
        ctxRef.host.auditAppend?.({
          eventType: 'prompt_injection_flagged',
          guildId,
          payload: {
            source: 'parliament_draft',
            gapPatterns: wrappedGap.analysis.matchedPatterns,
            citizenPatterns: wrappedCitizenDir.analysis.matchedPatterns,
          },
        });
      }

      const messages: AiMessage[] = [
        {
          role: 'system',
          content: [
            UNTRUSTED_DATA_SYSTEM_RULE,
            'あなたは自己改変・法治国家OSのツール駆動・立法コード起草機関です。憲法も法もすべて実行可能コード（constitution/**・laws/**・worker/src/polity/**）として一元定義されています。',
            '市民コンテキスト方向性 {C(u)} と現実のギャップを解消する最小限・クリーンな実コードパッチ（laws/**、worker/src/polity/**、または tests/** のみ。host/** は物理禁止、child_process/eval/秘密鍵参照は静的検査で即拒否）をサンドボックス上で作成してください。',
            '必ずツール（list_files / read_file / search_code / edit_file / write_file / run_verify / submit_proposal / abort_proposal）を使い、run_verify で型エラーやテスト失敗が出た場合はエラー出力を読んで自ら修正し、全検査が通ってから submit_proposal を呼んでください。',
          ].join('\n'),
        },
        {
          role: 'user',
          content: [
            `【課題ギャップ】\n${wrappedGap.block}`,
            options.strategyHint ? `【今回設計するアプローチ方針】\n${options.strategyHint}` : '',
            `【市民コンテキスト民意地図 (${willRoot?.totalCitizens ?? 0}名・詳細検索は browse_will_tree / search_will を使用)】\n${wrappedCitizenDir.block}`,
            `【初期参照スナップショット】\n${snapshots.join('\n\n') || '（list_files / read_file で確認してください）'}`,
          ]
            .filter(Boolean)
            .join('\n\n'),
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
          maxOutputTokens: 6000,
          messages,
        })) as unknown as AiResponse;

        const toolCalls = aiRes.toolCalls ?? [];
        if (toolCalls.length === 0) {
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
            case 'browse_will_tree':
              toolOut = contextDem
                ? await contextDem.browseWillTree(guildId, typeof args.nodeId === 'string' ? args.nodeId : undefined)
                : { totalCitizens: 0, node: null, children: [], entries: [] };
              break;
            case 'search_will':
              toolOut = contextDem
                ? await contextDem.searchWill(
                    guildId,
                    String(args.query ?? ''),
                    typeof args.limit === 'number' ? args.limit : 20,
                  )
                : [];
              break;
            case 'run_verify':
              toolOut = session.runVerify(options.verifyCommand);
              break;
            case 'submit_proposal': {
              if (session.needsVerification()) {
                const check = session.runVerify(options.verifyCommand);
                if (!check.ok) {
                  toolOut = { ok: false, error: 'Verification failed! Fix these errors before submitting.', summary: check.summary };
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
      return {
        proposalId,
        title: submittedMeta.title,
        summary: submittedMeta.summary,
        baseCommit,
        sandbox,
      };
    } finally {
      session.close();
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
      const candidate = await draftCandidateInSandbox(guildId, gap, options);
      if (!candidate) return null;
      return finalizeSandboxResult({
        proposalId: candidate.proposalId,
        guildId,
        title: candidate.title,
        summary: candidate.summary,
        baseCommit: candidate.baseCommit,
        sandbox: candidate.sandbox,
      });
    },

    /**
     * Multi-Candidate Methodology Design & Context-Democracy Comparison:
     * Generates distinct competing solutions (e.g., Minimal Non-Restrictive vs Structural/Rich),
     * verifies each in its own sandbox, compares passing candidates deterministically against {C(u)},
     * and submits ONLY the mathematically winning patch to Court & Human Brake!
     */
    async draftAndCompareCandidatesForGap(guildId, gap, options = {}): Promise<MultiOptionComparisonRecord> {
      if (!ctxRef) throw new Error('Parliament not initialized');
      const strategies = options.strategies ?? [
        '案A（最小変更・非制約アプローチ）：市民の自由を制限せず、最小限の差分・調整で課題を解決する。',
        '案B（構造・機能改善アプローチ）：根本的な機能・案内・境界構造を改善し、再発を防ぐ。',
      ];

      const passingCandidates: DraftedCandidate[] = [];
      for (const strategyHint of strategies) {
        const cand = await draftCandidateInSandbox(guildId, gap, {
          readablePaths: options.readablePaths,
          verifyCommand: options.verifyCommand,
          strategyHint,
        });
        if (cand && cand.sandbox.ok && cand.sandbox.candidateCommit) {
          passingCandidates.push(cand);
        }
      }

      if (passingCandidates.length === 0) {
        return { winner: null, candidatesConsidered: 0, comparisonRationale: '検証を通過した候補案がありませんでした。' };
      }

      const contextDem = ctxRef.services.get<ContextDemocracyLawApi>('organs/context-democracy');
      if (!contextDem || passingCandidates.length === 1) {
        const only = passingCandidates[0]!;
        const winner = await finalizeSandboxResult({
          proposalId: only.proposalId,
          guildId,
          title: only.title,
          summary: only.summary,
          baseCommit: only.baseCommit,
          sandbox: only.sandbox,
        });
        return {
          winner,
          candidatesConsidered: passingCandidates.length,
          comparisonRationale: `単一通過案（${only.proposalId}）を提出。`,
        };
      }

      const comparison = await contextDem.compareCandidates(
        guildId,
        passingCandidates.map((c) => ({
          candidateId: c.proposalId,
          title: c.title,
          summary: c.summary,
          diffText: c.sandbox.diffText,
        })),
      );

      ctxRef.host.auditAppend?.({
        eventType: 'parliament_candidate_comparison',
        guildId,
        payload: {
          gapId: gap.gapId,
          candidates: passingCandidates.map((c) => c.proposalId),
          winnerId: comparison.winnerId,
          rationale: comparison.rationale,
        },
      });

      const chosen = passingCandidates.find((c) => c.proposalId === comparison.winnerId);
      if (!chosen) {
        return {
          winner: null,
          candidatesConsidered: passingCandidates.length,
          comparisonRationale: `全候補がコンテキスト民主主義の安全基準を満たさず見送り: ${comparison.rationale}`,
        };
      }

      const winner = await finalizeSandboxResult({
        proposalId: chosen.proposalId,
        guildId,
        title: chosen.title,
        summary: `${chosen.summary}\n\n[複数案比較結果] ${comparison.rationale}`.slice(0, 900),
        baseCommit: chosen.baseCommit,
        sandbox: chosen.sandbox,
      });

      return {
        winner,
        candidatesConsidered: passingCandidates.length,
        comparisonRationale: comparison.rationale,
      };
    },
  };

  return {
    manifest: {
      domain: 'organs/parliament',
      title: '自己改変コード議会',
      version: '3.0.0',
      summary: 'Executiveと単一課題キューからの起案依頼を受け、Layer 2民意探索＋隔離サンドボックス検証でコードパッチを起草し、最終賛否開票と独立司法の違憲審査へ提出する。',
      capabilities: ['db.polity.read', 'db.polity.write', 'db.archive.read', 'ai.canonical', 'git.sandbox', 'watchdog.propose', 'audit.append'],
      dependsOn: ['organs/context-democracy', 'organs/chronicle', 'organs/court', 'organs/human-brake'],
      schedules: [],
    },
    api,
    onReconcile(ctx) {
      ctxRef = ctx;
    },
  };
}
