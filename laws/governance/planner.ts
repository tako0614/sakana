import { buildPolicyContext, policyContextPrompt, savePolicyFrame, sourceMessageIds, validatePolicyRationale } from './policy-context.js';
import { charterText } from '../shared/charter-text.js';
import { randomUUID } from 'node:crypto';
import { ballotChange } from '../../constitution/assessment-change.js';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { AiToolDefinition, LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { PolityStorage } from '../../host/physics/storage.js';
import type { SandboxDevCheckName } from '../../host/watchdog/dev-env.js';
import { ProposalSandboxSession, type SandboxVerifyCommand } from '../../host/watchdog/sandbox.js';
import { runAgentLoop } from '../shared/agent-loop.js';
import { getReadyDiscordClient } from '../shared/discord.js';
import type { AmendmentPlan, GovernanceActionRecord, ProposalRecord } from './api.js';
import { reviewUsingBase, slotIsChanging } from './brake.js';
import { inspectDraft, PROPOSAL_SCOPE_PROMPT, SANDBOX_CODING_TOOLS, proposalTextFields } from './legislator.js';
import { createPlannerToolExecutor, currentWork, PLANNER_TOOLS } from './planner-tools.js';
import {
  evaluateAndFinalizeSandboxSubmission,
  MAX_PROPOSAL_SUBMIT_ATTEMPTS,
  persistRejectedDraftSnapshot,
  type RejectedDraftSnapshot,
} from './submission-gate.js';

export function proposalAction(record: Pick<ProposalRecord, 'proposalId' | 'status' | 'title'>, atMs: number): GovernanceActionRecord {
  return {
    tool: 'legislate_amendment', target: record.proposalId, atMs,
    ok: ['enacted_post_veto', 'finalized', 'voting_window', 'awaiting_watchdog', 'review_pending', 'reviewed_approved'].includes(record.status),
    detail: record.title + ' (' + record.status + ')',
  };
}

export interface PlannerOutput {
  readonly frame: ReturnType<typeof buildPolicyContext>;
  readonly summary: string;
  readonly actions: GovernanceActionRecord[];
  readonly amendmentPlans: AmendmentPlan[];
  readonly proposals: ProposalRecord[];
}

// Runaway infinite-loop fuse only (physical daily AI budget is the real economic brake)
const MAX_PARLIAMENT_TURNS = 500;

interface PlannerOptions {
  readonly verifyCommand?: SandboxVerifyCommand;
  readonly enqueue?: (plan: AmendmentPlan) => void;
  readonly pending?: readonly AmendmentPlan[];
  readonly previousActions?: readonly GovernanceActionRecord[];
  readonly turnsUsed?: number;
  readonly checkpoint?: (turnsUsed: number, actions: readonly GovernanceActionRecord[], proposalId?: string) => void;
}

const PARLIAMENT_UNIFIED_TOOLS: readonly AiToolDefinition[] = [
  ...PLANNER_TOOLS,
  ...SANDBOX_CODING_TOOLS,
  {
    type: 'function',
    function: {
      name: 'submit_proposal',
      description: '変更と政策理由を提出する。技術上の失敗や司法の指摘は修正できる。現行版で別案の審査・投票が進行中なら、変更内容を保存してその結果を待つ。',
      parameters: {
        type: 'object',
        properties: {
          ...proposalTextFields,
          evidenceSummary: { type: 'string', description: '根拠資料・議論・申立ての要点。確認できた資料と未確認の範囲を分ける。' },
          deliberationId: { type: 'string' },
          petitionId: { type: 'string' },
        },
        required: ['title', 'summary', 'rationale'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reset_sandbox',
      description: '未提出の編集を破棄してクリーンな状態に戻す。',
      parameters: { type: 'object', properties: {} },
    },
  },
];

/**
 * Unified Autonomous Parliament Agent (`laws/governance/planner.ts`).
 *
 * Pure Agent Loop (`runAgentLoop`) with full legislative separation-of-powers toolset:
 *   - Survey tools: guild state, chronicle, citizen contexts {C(u)}, archive, `#話し合い` deliberations, `#裁判所` rulings.
 *   - Direct sandbox coding & live submission tools: edit/write/test/verify and call `submit_proposal`
 *     with specific technical and court feedback before assessment.
 *   - A submission ends its own draft. Only an activation interrupts the planner for a slot handoff.
 */
export async function runGovernancePlanner(
  ctx: LawExecutionContext,
  storage: PolityStorage,
  guildId: string,
  reason: string,
  options: PlannerOptions = {},
): Promise<PlannerOutput> {
  const actions: GovernanceActionRecord[] = [];
  const amendmentPlans: AmendmentPlan[] = [];
  const proposals: ProposalRecord[] = [];
  let summary = '審議を終了しました。';
  const turnsUsed = options.turnsUsed ?? 0;
  if (turnsUsed >= MAX_PARLIAMENT_TURNS) throw new Error('審議の実行上限に達しました。');

  const client = getReadyDiscordClient(ctx);
  const guild = client ? await client.guilds.fetch(guildId).catch(() => null) : null;
  if (guild) {
    await guild.channels.fetch().catch(() => null);
    await guild.roles.fetch().catch(() => null);
  }

  const frame = buildPolicyContext(ctx, storage, guildId);
  const executeSurveyTool = createPlannerToolExecutor({
    ctx, storage, guildId, guild, reason, actions, amendmentPlans, frame, previousActions: options.previousActions,
    enqueue(plan) {
      savePolicyFrame(storage, frame);
      options.enqueue?.({ ...plan, planningFrameId: frame.id });
    },
  });

  // Lazily create a sandbox worktree only if the Parliament Agent decides to edit/test code directly
  let activeSession: ProposalSandboxSession | null = null;
  let activeProposalId = '';
  let submitAttemptsOnCurrent = 0;
  let pausedDraftTurn = 0;
  let lastRejected: RejectedDraftSnapshot | null = null;

  const ensureSandbox = (): ProposalSandboxSession => {
    if (!activeSession) {
      activeProposalId = `p-${ctx.now()}-${randomUUID().slice(0, 6)}`;
      submitAttemptsOnCurrent = 0;
      lastRejected = null;
      activeSession = new ProposalSandboxSession({
        repoDir: ctx.host.gitRepoDir ?? ctx.host.repoDir,
        baseCommit: ctx.host.activeCommit,
        proposalId: activeProposalId,
      });
    }
    return activeSession;
  };

  const closeSandbox = (): void => {
    if (activeSession) {
      activeSession.close();
      activeSession = null;
      activeProposalId = '';
      submitAttemptsOnCurrent = 0;
    }
  };

  const recordProposal = (record: ProposalRecord) => {
    proposals.push(record);
    actions.push(proposalAction(record, ctx.now()));
  };
  const recordRejection = async () => {
    if (!lastRejected) return;
    recordProposal(await persistRejectedDraftSnapshot(ctx, storage, lastRejected));
    lastRejected = null;
  };
  const hasDraft = () => !!activeSession?.getChangedFiles().length;

  const plannerSpec = {
    ...INITIAL_CONSTITUTION.canonicalLawModel,
    reasoningEffort:
      INITIAL_CONSTITUTION.canonicalLawModel.provider === 'openai'
        ? ('high' as const)
        : INITIAL_CONSTITUTION.canonicalLawModel.reasoningEffort,
  };

  try {
    // Put the current institutional state in the first request, including
    // unresolved rulings even on cycles where no member raised a new issue.
    const overview = await Promise.all(['inspect_state', 'inspect_legal_landscape'].map(async name => {
      try {
        const result = await executeSurveyTool(name, { overview: true });
        return result.length <= 12_000 ? result : `${name} は長いため、ツールで取得してください。`;
      } catch {
        return `${name} の取得に失敗しました。必要な資料は再取得してください。`;
      }
    }));
    const outcome = await runAgentLoop<string>({
      ctx,
      spec: plannerSpec,
      guildId,
      domain: 'governance',
      role: 'periodic_governance_planner',
      tools: PARLIAMENT_UNIFIED_TOOLS,
      decisionTools: ['finish_cycle'],
      maxTurns: MAX_PARLIAMENT_TURNS - turnsUsed,
      maxOutputTokens: 10_000,
      maxToolOutputChars: 11_000,
      systemPrompt: [
        UNTRUSTED_DATA_SYSTEM_RULE,
        PROPOSAL_SCOPE_PROMPT,
        '憲法の目的と共同体の記録を照らし合わせ、今できる改善を一度の審議でやり切る。直近の要望に限らず、制度全体の不足・矛盾や施行後の影響を調べる。',
        '未是正の判決を重く見て、必要な根拠は原文と前後の会話で確かめる。判断が分かれれば話し合いを開ける。ほかの議案の投票や返信を待つ間も、独立した課題は進める。',
        '一緒に判断できる変更はまとめ、別々に判断すべきものは分ける。独立した課題は queue_amendment にそれぞれ登録すると、審査中も並行して起草・検証できる。直接実装して検証・提出することもできる。否決された案を採点し直さない。変更が不要なら理由を伝えて終える。',
        'ルールは laws/conduct/index.ts の公開文と判断基準を揃え、対象と対象外を検証する。日本の法令は原文を確認する。',
        charterText(),
      ].join('\n\n'),
      userPrompt: [
        wrapUntrustedData('DELIBERATION_CONTEXT', '審議のきっかけ　' + reason, 4000).block,
        ...(options.previousActions ? ['再起動をまたいで同じ審議を続けます。実行済みの操作は thisCycle、起草予定は queued です。最新の法と審査状況を基に続きを判断してください。'] : []),
        currentWork(ctx, storage, guildId, options.pending ?? [], options.previousActions ?? []),
        policyContextPrompt(frame), ...overview,
      ].join('\n\n'),
      executeTool: async (name, args, { turn, hasFollowingCalls }) => {
        if (slotIsChanging(ctx)) return { output: { paused: true }, done: true, result: '法の切り替え後に再開します。' };
        // Handle independent operations in the same response before a possible
        // restart. Never apply edits intended for a second proposal to the first.
        if (name === 'submit_proposal' && hasFollowingCalls) pausedDraftTurn = turn;
        if (turn === pausedDraftTurn && !PLANNER_TOOLS.some(t => t.function.name === name)) {
          return { output: { ok: false, deferred: true, message: '別案の変更が混ざらないよう編集を保留しました。現在の差分を確認して提出できます。' } };
        }
        if (name === 'finish_cycle') {
          if (!lastRejected && hasDraft()) {
            return { output: { ok: false, error: '未提出の変更があります。提出するか、破棄する場合は reset_sandbox を使えます。' } };
          }
          const finalSummary = String(args.summary ?? summary).slice(0, 800);
          return { output: { ok: true }, done: true, result: finalSummary };
        }

        // Sandbox coding & live submission tools
        if (name === 'list_files') {
          const s = activeSession;
          if (s) return { output: { files: s.listFiles(typeof args.dir === 'string' ? args.dir : '.') } };
          const rawOut = await executeSurveyTool('list_repo_files', args);
          return { output: rawOut };
        }
        if (name === 'read_file') {
          if (activeSession) {
            return {
              output: activeSession.readFile(
                String(args.path ?? ''),
                typeof args.startLine === 'number' ? args.startLine : 1,
                typeof args.endLine === 'number' ? args.endLine : 300,
              ),
            };
          }
          const rawOut = await executeSurveyTool('read_code', args);
          return { output: rawOut };
        }
        if (name === 'search_code') {
          const s = ensureSandbox();
          return { output: s.searchCode(String(args.query ?? ''), typeof args.dir === 'string' ? args.dir : '.') };
        }
        if (name === 'edit_file') {
          const s = ensureSandbox();
          return {
            output: s.editFile(
              String(args.path ?? ''),
              String(args.target ?? ''),
              String(args.replacement ?? ''),
              Boolean(args.replaceAll),
            ),
          };
        }
        if (name === 'write_file') {
          const s = ensureSandbox();
          return { output: s.writeFile(String(args.path ?? ''), String(args.content ?? '')) };
        }
        if (name === 'delete_file') {
          const s = ensureSandbox();
          return { output: s.deleteFile(String(args.path ?? '')) };
        }
        if (name === 'git_diff') {
          if (!activeSession) return { output: { changedFiles: [], diffText: '', note: 'まだ編集はありません。' } };
          return { output: inspectDraft(activeSession, typeof args.path === 'string' ? args.path : undefined) };
        }
        if (name === 'run_check') {
          const s = ensureSandbox();
          const checkName = String(args.check ?? 'full_verify') as SandboxDevCheckName;
          return {
            output:
              checkName === 'full_verify' && options.verifyCommand
                ? s.runVerify(options.verifyCommand)
                : s.runDevCheck(checkName),
          };
        }
        if (name === 'run_test_file') {
          const s = ensureSandbox();
          return { output: s.runTestFile(String(args.path ?? '')) };
        }
        if (name === 'run_verify') {
          const s = ensureSandbox();
          return { output: options.verifyCommand ? s.runVerify(options.verifyCommand) : s.runSmartVerify() };
        }
        if (name === 'reset_sandbox') {
          await recordRejection();
          closeSandbox();
          options.checkpoint?.(turnsUsed + turn, actions);
          return { output: { ok: true, reset: true } };
        }
        if (name === 'submit_proposal') {
          if (!activeSession) {
            return { output: { ok: false, error: '先に edit_file または write_file で変更を作成してください。' } };
          }
          const title = String(args.title ?? '法改正案').trim().slice(0, 120) || '法改正案';
          const propSummary = String(args.summary ?? title).trim().slice(0, 600) || title;
          const deliberationId = typeof args.deliberationId === 'string' && args.deliberationId.trim() ? args.deliberationId.trim() : undefined;
          const petitionId = typeof args.petitionId === 'string' && args.petitionId.trim() ? args.petitionId.trim() : undefined;
          const rationale = validatePolicyRationale(args.rationale);
          if (!rationale) return { output: { ok: false, error: 'rationale に5項目を各500字以内で指定してください。' } };

          const draft = activeSession.getStatusAndDiff();
          const waitingFor = reviewUsingBase(storage, guildId, ctx.host.activeCommit,
            { targetPaths: draft.changedFiles, deliberationId, petitionId });
          if (waitingFor && options.enqueue) {
            const change = ballotChange(activeSession.getLiveDiff());
            if (!change || draft.tier === 'forbidden' || !draft.securityScan.ok || draft.closureCheck?.ok === false) {
              return { output: { ok: false, error: '保存できる変更を確認できません。差分と検証結果を確認してください。' } };
            }
            const live = storage.polityDb.prepare(
              'SELECT title, status, diff_text FROM proposals WHERE guild_id=? AND proposal_id=?',
            ).get(guildId, waitingFor) as { title: string; status: string; diff_text: string };
            if (waitingFor === activeProposalId || change === ballotChange(live.diff_text)) {
              if (waitingFor === activeProposalId) actions.push(proposalAction({ ...live, proposalId: waitingFor }, ctx.now()));
              lastRejected = null;
              closeSandbox();
              options.checkpoint?.(turnsUsed + turn, actions);
              return { output: { submitted: true, retryable: false, proposalId: waitingFor, status: live.status,
                message: 'すでに審査中です。重ねて提出する必要はありません。' } };
            }
            const saved = JSON.parse(await executeSurveyTool('queue_amendment', {
              ...args, title, problemStatement: propSummary, targetPaths: draft.changedFiles,
            }, change));
            if (!saved.ok) return { output: saved };
            await recordRejection();
            closeSandbox();
            options.checkpoint?.(turnsUsed + turn, actions);
            return { output: { ...saved, waitingFor, submitted: false,
              message: '変更内容を保存しました。先行する議案の決着後、最新の法から起草・審査します。' } };
          }

          // The supervisor may stop this process as soon as the Watchdog
          // switches slots, before Discord sync or the tool response returns.
          options.checkpoint?.(turnsUsed + turn, actions, activeProposalId);
          submitAttemptsOnCurrent += 1;
          const gate = await evaluateAndFinalizeSandboxSubmission(ctx, storage, {
            session: activeSession,
            frame, sourceMessageIds: sourceMessageIds(args.sourceMessageIds),
            proposalId: activeProposalId,
            guildId,
            title,
            summary: propSummary,
            evidenceSummary: String(args.evidenceSummary ?? '').trim().slice(0, 1200) || undefined,
            rationale,
            baseCommit: ctx.host.activeCommit,
            verifyCommand: options.verifyCommand,
            deliberationId,
            petitionId,
            attemptNumber: submitAttemptsOnCurrent,
            maxAttempts: MAX_PROPOSAL_SUBMIT_ATTEMPTS,
          });
          if (gate.rejectedSnapshot) lastRejected = gate.rejectedSnapshot;
          if (gate.finalized && gate.record) {
            lastRejected = null;
            recordProposal(gate.record);
            closeSandbox();
            if (!gate.enactedNow) {
              options.checkpoint?.(turnsUsed + turn, actions);
              return { output: { ...gate.feedback, retryable: false, message: 'この案の起草は終了しました。ほかに進められることがあれば続けられます。' } };
            }
            return { output: gate.feedback, done: true, result: `「${gate.record.title}」が発効しました。` };
          }
          return { output: gate.feedback };
        }

        // Standard survey / deliberation / queue tools
        const before = actions.length;
        const out = await executeSurveyTool(name, args);
        if (actions.length !== before) options.checkpoint?.(turnsUsed + turn, actions);
        return { output: out };
      },
      onNoToolCalls: (text) => {
        if (!lastRejected && hasDraft()) throw new Error('未提出の変更を残したまま審議が中断されました。');
        return text.trim().slice(0, 800) || undefined;
      },
    });

    if (!outcome.result && !proposals.length && !amendmentPlans.length && !lastRejected) {
      throw new Error('審議の結論を取得できませんでした。');
    }
    if (outcome.result) summary = outcome.result;
    await recordRejection();
  } finally {
    closeSandbox();
  }

  return { frame, summary, actions, amendmentPlans, proposals };
}
