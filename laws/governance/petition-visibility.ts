import type { PolityStorage } from '../../host/physics/storage.js';
import { sha256Short } from '../shared/polity-utils.js';
import type { CitizenCourtPetitionRecord } from './court-intake.js';

type Petition = CitizenCourtPetitionRecord;
type Ruling = Pick<Petition, 'petitionId' | 'subject' | 'threadId' | 'verdict' | 'rulingSummary'
  | 'recommendedRemediationPaths' | 'remediationPending'>;

export function publicPetition(p: Partial<Petition>, guildId: string) {
  return p?.guildId === guildId && typeof p.petitionId === 'string' && !!p.petitionId &&
    !p.privateAssessment && !p.petitionId.startsWith('petition-ac-');
}

function records(storage: PolityStorage, guildId: string): Petition[] {
  const raw = storage.getLawKv<unknown>('governance', 'court_petitions:' + guildId);
  return Array.isArray(raw) ? raw.filter(p => p?.guildId === guildId && typeof p.petitionId === 'string') : [];
}

export function publicPetitions(storage: PolityStorage, guildId: string) {
  return records(storage, guildId).filter(p => publicPetition(p, guildId));
}

// Only the obligation to reconsider a public proposal leaves the correction
// procedure. A private petition can never contribute its text or its thread.
export function rulingForReview(p: Petition, guildId: string): Ruling | null {
  if (publicPetition(p, guildId)) {
    const { petitionId, subject, threadId, verdict, rulingSummary, recommendedRemediationPaths, remediationPending } = p;
    return { petitionId, subject, threadId, verdict, rulingSummary, recommendedRemediationPaths, remediationPending };
  }
  if (p?.guildId !== guildId || !p.privateAssessment || !p.petitionId.startsWith('petition-ac-') ||
      !p.assessmentProposalId || !/^[a-zA-Z0-9_-]{1,128}$/.test(p.assessmentProposalId) ||
      p.verdict !== 'unconstitutional') return null;
  return {
    petitionId: 'reconsider-' + sha256Short(JSON.stringify([guildId, p.petitionId]), 24),
    subject: '議案 ' + p.assessmentProposalId + ' の再審査', threadId: '', verdict: p.verdict,
    rulingSummary: '判断の根拠に訂正が認められました。元の評価は変更せず、新しい議案として再審査してください。',
    recommendedRemediationPaths: [], remediationPending: p.remediationPending,
  };
}

export function reviewRulings(storage: PolityStorage, guildId: string): Ruling[] {
  return records(storage, guildId).flatMap(p => rulingForReview(p, guildId) ?? []);
}
