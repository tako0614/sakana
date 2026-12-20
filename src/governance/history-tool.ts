import { publicForumThreads, publicProcedureChannel } from '../archive/visibility.js';
import { getGovernanceGuild } from './db.js';
import { parseHistoryArgs, readGovernanceHistory, type HistoryArgs } from './history.js';
import { lawSiteLink } from './lawsite.js';
import { sha256 } from './policy.js';
import { isRecord } from './types.js';

// Public history is a reference for interpretation, never evidence of a new act.
export const historyProperties = {
  kind: { type: 'string', enum: ['deliberations', 'laws', 'precedents'],
    description: 'deliberations＝過去の法審議、laws＝法令の各版、precedents＝判例と控訴の経過' },
  id: { type: 'integer', description: '個別の議案ID（経過・記録済みの確定集計付き）、法律の版ID（本文付き）、事件ID（記録された手続と関連する違憲審査付き）。内部参照用' },
  lawId: { type: 'integer', description: 'いずれかの版IDで、同じ法律の全版に関連する記録に絞る' },
  query: { type: 'string', description: '議案名・要旨、法律名・法令コード、判例では適用法名・コードや違反コードの一部。100文字まで' },
  at: { type: 'integer', description: 'laws のみ。指定時点の施行期間で絞る。Unixミリ秒' },
  includeProvisions: { type: 'boolean', description: 'laws の id 指定時に、本文と併せて公示済みの条項・違反要件・制限・統治の定義を読む' },
  beforeId: { type: 'integer', description: '古い記録へ進むには前回の nextBeforeId を渡す' },
  limit: { type: 'integer', minimum: 1, maximum: 20, description: '1〜20件。省略時は10件' }
};

type Audience = Parameters<typeof publicForumThreads>[2];
interface HistoryProof { args: HistoryArgs; hash: string }

function invalidated(): Error {
  return Object.assign(new Error('公開記録または閲覧範囲が変わりました。履歴を読み直してください。'),
    { code: 'AGENT_CONTEXT_INVALIDATED' });
}

/** One reader per chat turn or investigation seat. Never save a copy of records in the proof. */
export class GovernanceHistoryReader {
  private readonly proofs = new Map<string, HistoryProof>();

  constructor(private readonly guildId: string, private readonly audience?: Audience, private readonly caseId?: number) {}

  private lookup(args: HistoryArgs) {
    const guild = getGovernanceGuild(this.guildId);
    if (!guild) throw invalidated();
    const forums = args.kind === 'deliberations' ? [guild.parliament_forum_id] : [guild.court_forum_id, guild.parliament_forum_id];
    const visibleThreadIds = args.kind === 'laws' ? [] : publicForumThreads(this.guildId, forums, this.audience);
    const visibleStatuteThreadIds = publicForumThreads(this.guildId,
      [guild.statute_forum_id ?? guild.parliament_forum_id], this.audience);
    const result = readGovernanceHistory(this.guildId, args, {
      visibleThreadIds, visibleStatuteThreadIds, excludeCaseId: this.caseId,
      visibleProcedureChannelId:args.kind==='deliberations' ? publicProcedureChannel(this.guildId,guild.procedure_channel_id,this.audience) : undefined
    });
    const items = result.items.map(item => ({
      ...item,
      source: item.sourceThreadId
        ? `https://discord.com/channels/${this.guildId}/${item.sourceThreadId}`
        : lawSiteLink(this.guildId, Number(item.id))
    }));
    return { ...result, items };
  }

  read(raw: Record<string, unknown>) {
    const args = parseHistoryArgs(raw);
    const result = this.lookup(args);
    const key = JSON.stringify(args);
    const hash = sha256(JSON.stringify(result));
    const previous = this.proofs.get(key);
    if (previous && previous.hash !== hash) throw invalidated();
    this.proofs.set(key, { args, hash });
    return result;
  }

  checkpoint(): HistoryProof[] {
    return [...this.proofs.values()];
  }

  restore(saved: unknown): void {
    if (saved === undefined) return; // Previous versions had no history tool.
    if (!Array.isArray(saved)) throw invalidated();
    for (const entry of saved) {
      if (!isRecord(entry) || !isRecord(entry.args) || typeof entry.hash !== 'string') throw invalidated();
      let args: HistoryArgs;
      try { args = parseHistoryArgs(entry.args); } catch { throw invalidated(); }
      if (sha256(JSON.stringify(this.lookup(args))) !== entry.hash) throw invalidated();
      this.proofs.set(JSON.stringify(args), { args, hash: entry.hash });
    }
  }

  // A restored transcript must not retain a result without the matching proof.
  assertObserved(raw: unknown): void {
    if (!isRecord(raw)) throw invalidated();
    let args: HistoryArgs;
    try { args = parseHistoryArgs(raw); } catch { throw invalidated(); }
    if (!this.proofs.has(JSON.stringify(args))) throw invalidated();
  }

  // A decision may be overturned, or a forum made private, after the original call.
  assertCurrent(): void {
    for (const { args, hash } of this.proofs.values()) {
      if (sha256(JSON.stringify(this.lookup(args))) !== hash) throw invalidated();
    }
  }
}
