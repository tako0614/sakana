import { openDiscussionDraft, createCivicAdoptionDraft, validateCivicPolicy } from './civic-policy.js';
import { compileConstitution } from './rules.js';
import type { BootstrapDocuments } from './config.js';
import { type CivicPolicy, type FoundingLaw, isRecord } from './types.js';

const KEY = 'civicSetupPolicy';

/** Keep the operator's choice with the resumable setup session. */
export function civicSetupResources(
  resources: Record<string, unknown>,
  civic: CivicPolicy,
): Record<string, unknown> {
  return { ...resources, [KEY]: validateCivicPolicy(civic) };
}

export function storedCivicSetupPolicy(resources: Record<string, unknown>): CivicPolicy {
  if (!Object.hasOwn(resources, KEY)) {
    throw new Error('導入時の投票方式を確認できません。/governanceを開き直してください。');
  }
  return validateCivicPolicy(resources[KEY]);
}

export function civicSetupDocuments(documents: BootstrapDocuments, civicInput: CivicPolicy): BootstrapDocuments {
  const civic = validateCivicPolicy(civicInput);
  if (documents.laws.length !== 1) throw new Error('初期組織法を一意に確認できません。');
  const draft = createCivicAdoptionDraft(documents.laws[0]!, civic);
  if (!draft.code || !draft.title || !draft.summary || !draft.text || !draft.provisions) {
    throw new Error('選択された初期組織法の本文が不完全です。');
  }
  // Explicit founding grants for civic installations. A later vote-mode amendment
  // may not expand existing investigative authority as a side effect.
  for (const seat of draft.provisions.governance ?? []) {
    if (
      !isRecord(seat.value) || !Array.isArray(seat.value.tools) || !seat.value.tools.includes('read_precedent')
    ) continue;
    if (!seat.value.tools.includes('read_governance_history')) seat.value.tools.push('read_governance_history');
  }
  Object.assign(draft,openDiscussionDraft(draft));
  const laws: FoundingLaw[] = [{
    code: draft.code,
    title: draft.title,
    summary: draft.summary,
    text: draft.text,
    provisions: draft.provisions,
  }];
  const compiled = compileConstitution({ content: documents.constitution, laws });
  if (!compiled.policy) throw new Error('初期憲法と選択された組織法を確認できません。');
  return { constitution: documents.constitution, policy: compiled.policy, laws };
}
