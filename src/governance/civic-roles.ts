/** The statute selects registered, fixed effects. The model cannot supply a Discord role id. */
export const CIVIC_ROLE_KINDS = [
  'arrest',
  'prison',
  'life',
  'attachments',
  'threads',
  'stream',
  'soundboard',
  'voice_messages',
  'invites',
] as const;
export type CivicRoleKind = typeof CIVIC_ROLE_KINDS[number];
export type CivicRoleOperation = 'add' | 'remove';

export interface CivicRoleRegistration {
  kind: CivicRoleKind;
  roleId: string;
  profileHash: string;
  registrationLawId: number;
  provisionCode: string;
}

export interface CivicRoleGround {
  id: number;
  caseId: number;
  guildId: string;
  userId: string;
  kind: CivicRoleKind;
  status: 'active' | 'revoked' | 'stayed';
  lawId: number;
  provisionCode: string;
  decisionId: number;
  decisionVersion: number;
  profileHash: string;
  startedAt: number;
  endsAt: number | null;
  durationKind: 'finite' | 'indefinite';
}

export interface CivicRoleState {
  guildId: string;
  userId: string;
  registry: readonly CivicRoleRegistration[];
  grounds: readonly CivicRoleGround[];
  presentRoleIds: readonly string[];
  /** Only roles placed by this worker may be removed automatically. */
  ownedRoleIds: readonly string[];
}

export interface CivicRolePlan {
  add: string[];
  remove: string[];
  required: string[];
  expiredGroundIds: number[];
}

const KINDS: readonly CivicRoleKind[] = CIVIC_ROLE_KINDS;
const SNOWFLAKE = /^[1-9]\d{16,19}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const positiveId = (n: number): boolean => Number.isSafeInteger(n) && n > 0;
const finiteTime = (n: number): boolean => Number.isSafeInteger(n) && n >= 0;

export function validateCivicRoleRegistry(registry: readonly CivicRoleRegistration[]): void {
  if (
    !registry.length || registry.length > KINDS.length ||
    new Set(registry.map((entry) => entry.kind)).size !== registry.length ||
    new Set(registry.map((entry) => entry.roleId)).size !== registry.length
  ) {
    throw new Error('登録済みロールが必要です。種類とIDはそれぞれ重複できません。');
  }
  for (const entry of registry) {
    if (
      !KINDS.includes(entry.kind) || !SNOWFLAKE.test(entry.roleId) ||
      !SHA256.test(entry.profileHash) || !positiveId(entry.registrationLawId) ||
      !entry.provisionCode.trim()
    ) throw new Error('ロール登録と法定profileの根拠が不正です。');
  }
}

/**
 * Compute the whole member's target state, so one case's expiry cannot erase another.
 * The caller must load registry and grounds from the authoritative DB under a member lock,
 * and verify the law, judgment, rights and actual Discord permissions on both sides of I/O.
 */
export function planCivicRoles(state: CivicRoleState, now: number): CivicRolePlan {
  validateCivicRoleRegistry(state.registry);
  if (!state.guildId || !state.userId || !finiteTime(now)) throw new Error('対象と現在時刻が不正です。');
  const registered = new Map(state.registry.map((entry) => [entry.kind, entry]));
  const ids = new Set<number>();
  const caseKinds = new Set<string>();
  const required = new Set<string>();
  const expiredGroundIds: number[] = [];
  for (const ground of state.grounds) {
    if (
      !positiveId(ground.id) || !positiveId(ground.caseId) || !positiveId(ground.lawId) ||
      !positiveId(ground.decisionId) || !positiveId(ground.decisionVersion) ||
      !ground.provisionCode?.trim() || ground.guildId !== state.guildId || ground.userId !== state.userId ||
      !finiteTime(ground.startedAt) || !KINDS.includes(ground.kind) ||
      !['active', 'revoked', 'stayed'].includes(ground.status)
    ) {
      throw new Error('事件・判断・対象の根拠が不正です。');
    }
    if (ids.has(ground.id)) throw new Error('同じ執行根拠が重複しています。');
    ids.add(ground.id);
    if (ground.status !== 'active') continue;
    const key = String(ground.caseId);
    if (caseKinds.has(key)) throw new Error('同一事件の有効な処分が重複しています。');
    caseKinds.add(key);
    const registration = registered.get(ground.kind);
    if (!registration || registration.profileHash !== ground.profileHash) {
      throw new Error('事件のprofileが登録済みロールと一致しません。');
    }
    if (ground.kind === 'life') {
      if (ground.durationKind !== 'indefinite' || ground.endsAt !== null) {
        throw new Error('終身刑には明示した無期限の根拠が必要です。');
      }
    } else if (
      ground.durationKind !== 'finite' || ground.endsAt === null ||
      !finiteTime(ground.endsAt) || ground.endsAt <= ground.startedAt
    ) {
      throw new Error('期限付き処分には法定の終了時刻が必要です。');
    }
    if (ground.startedAt > now) continue;
    if (ground.endsAt !== null && ground.endsAt <= now) {
      expiredGroundIds.push(ground.id);
      continue;
    }
    required.add(registration.roleId);
  }
  const present = new Set(state.presentRoleIds);
  const owned = new Set(state.ownedRoleIds);
  const managed = new Set(state.registry.map((entry) => entry.roleId));
  if ([...owned].some((id) => !managed.has(id))) throw new Error('管理外ロールの所有記録が混入しています。');
  // A pre-existing, unowned role cannot be mistaken for a successful execution.
  if ([...required].some((id) => present.has(id) && !owned.has(id))) {
    throw new Error('手動で付与されたロールを法的な執行とみなせません。');
  }
  return {
    add: [...required].filter((id) => !present.has(id)),
    remove: [...owned].filter((id) => present.has(id) && !required.has(id)),
    required: [...required],
    expiredGroundIds,
  };
}

export interface CivicRolePort {
  /** A cross-process lock for this guild/member, including the full read and write cycle. */
  withMemberLock<T>(guildId: string, userId: string, task: () => Promise<T>): Promise<T>;
  readState(guildId: string, userId: string): Promise<CivicRoleState>;
  /** Must verify enacted registration, effective law, judgment, target, rights and profile. */
  verifyAuthority(state: CivicRoleState, now: number): Promise<void>;
  /** Must test effective permissions, including other roles, owner and Administrator. */
  verifyAccess(state: CivicRoleState, requiredRoleIds: readonly string[]): Promise<void>;
  addRole(guildId: string, userId: string, roleId: string): Promise<void>;
  removeRole(guildId: string, userId: string, roleId: string): Promise<void>;
  audit(event: string, detail: Record<string, unknown>): Promise<void>;
}

/** Re-read before and after each effect. A stale operation cannot be the final state. */
export async function reconcileCivicRoles(
  port: CivicRolePort,
  guildId: string,
  userId: string,
  clock: () => number = Date.now,
): Promise<CivicRolePlan> {
  try {
    return await port.withMemberLock(guildId, userId, async () => {
      let last: CivicRolePlan | null = null;
      const attemptedAdds: string[] = [];
      try {
        for (let pass = 0; pass < 3; pass++) {
          const state = await port.readState(guildId, userId);
          if (state.guildId !== guildId || state.userId !== userId) {
            throw new Error('ロール状態の対象が変わりました。');
          }
          const checkedAt = clock();
          const plan = planCivicRoles(state, checkedAt);
          await port.verifyAuthority(state, checkedAt);
          await port.verifyAccess(state, plan.required);
          if (!plan.add.length && !plan.remove.length) {
            await port.audit('civic.roles.reconciled', {
              guildId,
              userId,
              required: plan.required,
              expiredGroundIds: plan.expiredGroundIds,
            });
            return plan;
          }
          for (const roleId of plan.remove) {
            const fresh = await port.readState(guildId, userId);
            if (fresh.guildId !== guildId || fresh.userId !== userId) throw new Error('解除対象が変わりました。');
            const freshAt = clock();
            const freshPlan = planCivicRoles(fresh, freshAt);
            await port.verifyAuthority(fresh, freshAt);
            await port.verifyAccess(fresh, freshPlan.required);
            if (!freshPlan.remove.includes(roleId)) continue;
            await port.removeRole(guildId, userId, roleId);
            await port.audit('civic.role.removed', { guildId, userId, roleId });
          }
          for (const roleId of plan.add) {
            // Authority can change between queueing and external I/O.
            const fresh = await port.readState(guildId, userId);
            if (fresh.guildId !== guildId || fresh.userId !== userId) throw new Error('付与対象が変わりました。');
            const freshAt = clock();
            const freshPlan = planCivicRoles(fresh, freshAt);
            await port.verifyAuthority(fresh, freshAt);
            await port.verifyAccess(fresh, freshPlan.required);
            if (!freshPlan.add.includes(roleId)) continue;
            attemptedAdds.push(roleId);
            await port.addRole(guildId, userId, roleId);
            await port.audit('civic.role.added', { guildId, userId, roleId });
          }
          last = plan;
          const after = await port.readState(guildId, userId);
          if (after.guildId !== guildId || after.userId !== userId) throw new Error('照合対象が変わりました。');
          const afterAt = clock();
          const afterPlan = planCivicRoles(after, afterAt);
          await port.verifyAuthority(after, afterAt);
          await port.verifyAccess(after, afterPlan.required);
          if (!afterPlan.add.length && !afterPlan.remove.length) {
            await port.audit('civic.roles.reconciled', {
              guildId,
              userId,
              required: afterPlan.required,
              expiredGroundIds: afterPlan.expiredGroundIds,
            });
            return afterPlan;
          }
        }
        await port.audit('civic.roles.reconcile_failed', { guildId, userId, last });
        throw new Error('ロール状態が安定しません。執行を停止し、解除を優先してください。');
      } catch (error) {
        // Roll back only roles this invocation attempted and still owns. Never restore or erase unrelated roles.
        for (const roleId of attemptedAdds.reverse()) {
          try {
            const current = await port.readState(guildId, userId);
            if (
              current.guildId === guildId && current.userId === userId &&
              current.ownedRoleIds.includes(roleId) && current.presentRoleIds.includes(roleId)
            ) {
              await port.removeRole(guildId, userId, roleId);
              await port.audit('civic.role.rollback', { guildId, userId, roleId });
            }
          } catch (rollbackError) {
            await port.audit('civic.role.rollback_failed', {
              guildId,
              userId,
              roleId,
              error: String(rollbackError),
            }).catch(() => {});
          }
        }
        throw error;
      }
    });
  } catch (error) {
    await port.audit('civic.roles.failed', { guildId, userId, error: String(error) }).catch(() => {});
    throw error;
  }
}
