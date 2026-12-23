import { randomUUID } from 'node:crypto';
import { INITIAL_CONSTITUTION } from '../../constitution/charter.js';
import type { LawExecutionContext } from '../../constitution/types.js';
import { UNTRUSTED_DATA_SYSTEM_RULE, wrapUntrustedData } from '../../host/physics/prompt-guard.js';
import type { AiMessage, AiResponse, AiToolDefinition } from '../../host/physics/types.js';
import {
  ProposalSandboxSession,
  readFileAtCommit,
  type SandboxPatchResult,
  type SandboxVerifyCommand,
} from '../../host/watchdog/sandbox.js';
import type { DemocracyLawApi } from '../democracy/api.js';
import type { AmendmentPlan } from './api.js';

export const DEFAULT_FULL_VERIFY_COMMAND: SandboxVerifyCommand = {
  cmd: 'bash',
  args: [
    '-lc',
    './node_modules/.bin/tsc -p tsconfig.json --noEmit && node --import ./node_modules/tsx/dist/loader.mjs host/boot.ts --health-check && node --import ./node_modules/tsx/dist/loader.mjs tests/check-constitution-and-watchdog.mjs',
  ],
  timeoutMs: 180_000,
};

const LEGISLATOR_TOOLS: readonly AiToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: '隔離サンドボックス内のファイル一覧を取得する（例: "laws", "laws/police", "worker/src/polity"）。',
      parameters: { type: 'object', properties: { dir: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'サンドボックス内のファイルを行番号付きで読む。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, startLine: { type: 'integer' }, endLine: { type: 'integer' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_code',
      description: 'サンドボックス内のコードを文字列検索する。',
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
      name: 'browse_will_tree',
      description: 'Layer 2 民意トピック木を俯瞰・ズームする（追加コスト0）。',
      parameters: { type: 'object', properties: { nodeId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_will',
      description: '任意の話題で市民の生のコンテキスト C(u) 全文を検索する（追加コスト0）。',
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
      name: 'edit_file',
      description: 'laws/・worker/src/polity/・tests/ の既存ファイルの一部を置換する。',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, target: { type: 'string' }, replacement: { type: 'string' } },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'laws/・worker/src/polity/・tests/ にファイルを新規作成または上書きする（host/** は禁止）。',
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
      description: '不要になったファイルを laws/ または tests/ から削除する。',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_verify',
      description: 'サンドボックス内で TypeScript 型検査・起動確認・憲法保護テストを実行する。失敗したら読んで自己修正する。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_proposal',
      description: '検証済みの変更を原子的パッチとして提出する。',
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
      description: '安全なコード変更が不要または困難な場合に中止する。',
      parameters: { type: 'object', properties: { reason: { type: 'string' } } },
    },
  },
];

export interface DraftedSandboxPatch {
  readonly proposalId: string;
  readonly title: string;
  readonly summary: string;
  readonly baseCommit: string;
  readonly sandbox: SandboxPatchResult;
}

/**
 * Isolated Sandbox Patch Legislator (`laws/governance/legislator.ts`).
 * Drafts a clean, minimal, test-verified atomic Git patch for one planned amendment.
 */
export async function draftPatchInSandbox(
  ctx: LawExecutionContext,
  guildId: string,
  plan: AmendmentPlan,
  options: { readonly verifyCommand?: SandboxVerifyCommand } = {},
): Promise<DraftedSandboxPatch | null> {
  const now = ctx.now();
  const proposalId = `p-${now}-${randomUUID().slice(0, 6)}`;
  const baseCommit = ctx.host.activeCommit;
  const democracy = ctx.services.get<DemocracyLawApi>('democracy');
  const willRoot = democracy ? await democracy.browseWillTree(guildId).catch(() => null) : null;

  const snapshots: string[] = [];
  for (const rel of plan.targetPaths.slice(0, 6)) {
    const text = readFileAtCommit(ctx.host.repoDir, baseCommit, rel);
    if (text !== null) snapshots.push(`=== FILE: ${rel} ===\n${text.slice(0, 5000)}`);
  }

  const session = new ProposalSandboxSession({ repoDir: ctx.host.repoDir, baseCommit, proposalId });
  try {
    const wrappedPlan = wrapUntrustedData(
      'AMENDMENT_PLAN',
      `種別: ${plan.kind}\n題名: ${plan.title}\n課題: ${plan.problemStatement}\n根拠: ${plan.evidenceSummary}\n対象パス: ${plan.targetPaths.join(', ')}`,
      2600,
    );
    const willOverview = willRoot
      ? willRoot.entries.length > 0
        ? willRoot.entries.map((e, i) => `#${i + 1}: ${e.text.slice(0, 240)}`).join('\n')
        : willRoot.children
            .map((c) => `[${c.nodeId}] ${c.citizenCount}人(${c.sharePercent}%): ${c.sampleSnippets.map((s) => s.text.slice(0, 120)).join(' / ')}`)
            .join('\n')
      : '（未登録）';
    const wrappedWill = wrapUntrustedData('CITIZEN_WILL_MAP', willOverview || '（なし）', 5500);

    const messages: AiMessage[] = [
      {
        role: 'system',
        content: [
          UNTRUSTED_DATA_SYSTEM_RULE,
          'あなたは Sakana Polity OS の隔離サンドボックス起草機関です。憲法も法も警察条件もすべて実行コード（constitution/**, laws/**, worker/src/polity/**）として一元定義されています。',
          '与えられた改正計画を実現する、最小限・クリーンな実コードパッチ（host/** 変更禁止、child_process/eval/秘密鍵参照は静的検査で即拒否）を作成してください。',
          '市民の条件（例：「雑談は自由、質問chだけ保護」など）を満たす丁寧な設計を心がけ、必ず run_verify で全検査を通過させてから submit_proposal を呼んでください。',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          `【改正計画】\n${wrappedPlan.block}`,
          `【民意地図 (${willRoot?.totalCitizens ?? 0}名・詳細検索は browse_will_tree / search_will を使用)】\n${wrappedWill.block}`,
          `【初期コード参照】\n${snapshots.join('\n\n') || '（list_files / read_file で確認してください）'}`,
        ].join('\n\n'),
      },
    ];

    let submittedMeta: { title: string; summary: string } | null = null;
    let aborted = false;

    for (let step = 0; step < 10; step++) {
      const aiRes = (await ctx.host.canonicalAi({
        spec: INITIAL_CONSTITUTION.canonicalLawModel,
        tools: LEGISLATOR_TOOLS,
        strictCanonical: true,
        guildId,
        domain: 'governance',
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
              title: String(parsed.title ?? plan.title).slice(0, 120),
              summary: String(parsed.summary ?? plan.problemStatement).slice(0, 600),
            };
          }
        } catch {
          // Non-JSON text -> abort cleanly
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
          case 'browse_will_tree':
            toolOut = democracy
              ? await democracy.browseWillTree(guildId, typeof args.nodeId === 'string' ? args.nodeId : undefined)
              : { totalCitizens: 0, node: null, children: [], entries: [] };
            break;
          case 'search_will':
            toolOut = democracy
              ? await democracy.searchWill(guildId, String(args.query ?? ''), typeof args.limit === 'number' ? args.limit : 20)
              : [];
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
                toolOut = { ok: false, error: 'Verification failed! Fix errors before submitting.', summary: check.summary };
                break;
              }
            }
            submittedMeta = {
              title: String(args.title ?? plan.title).slice(0, 120),
              summary: String(args.summary ?? plan.problemStatement).slice(0, 600),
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
        messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(toolOut) });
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
}
