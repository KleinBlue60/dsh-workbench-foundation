import { Context, Service } from 'cordis'
import {
  EXECUTION_PERMISSION_RANK,
  minExecutionPermission,
  type ExecutionPermission,
  type HarnessPermissionRule,
  type SessionPermissionGrant,
} from '@workbench/shared'
import '../services/storage.js'

declare module 'cordis' {
  interface Context {
    permission: PermissionService
  }
}

export interface StepPermissionEvaluation {
  sessionCeiling: ExecutionPermission
  requested: ExecutionPermission
  effective: ExecutionPermission
  clamped: boolean
  warningLevel: 'none' | 'yellow'
  reason?: string
}

export interface PermissionCapabilityMatrixEntry {
  permission: ExecutionPermission
  canReadWorkspace: boolean
  canWriteWorkspace: boolean
  canRunNonReadonlyShell: boolean
  requiresApproval: boolean
  worktreeScoped: boolean
}

const STORAGE_NS = 'comp-permission'
const KEY_DEFAULTS = 'global-defaults'
const KEY_GRANTS = 'session-grants'

function isValidPermission(val: unknown): val is ExecutionPermission {
  return val === 'readonly' || val === 'ask' || val === 'auto'
}

/**
 * `comp-permission` — Three-layer permission algebra & anti-silent-escalation engine.
 *
 * Enforces `readonly (0) < ask (1) < auto (2)`:
 * - Explicit human `SessionPermissionGrant` sets `sessionCeiling = grant.level` (not down-locked by globalDefault).
 * - Without explicit grant, `sessionCeiling = min(globalDefault, sessionRequested ?? globalDefault)`.
 * - Any step (AI-generated or template) is clamped to `stepEffective = min(sessionCeiling, step.permission)`.
 */
export class PermissionService extends Service {
  static inject = ['storage']

  private globalDefaults = new Map<string, ExecutionPermission>()
  private sessionGrants = new Map<string, SessionPermissionGrant>()

  constructor(ctx: Context) {
    super(ctx, 'permission')
  }

  async [Service.init](): Promise<void> {
    const ns = this.ctx.storage.namespace(STORAGE_NS)
    const savedDefaults = await ns.get<Record<string, ExecutionPermission>>(KEY_DEFAULTS)
    if (savedDefaults && typeof savedDefaults === 'object') {
      for (const [k, v] of Object.entries(savedDefaults)) {
        if (isValidPermission(v)) this.globalDefaults.set(k, v)
      }
    }
    const savedGrants = await ns.get<SessionPermissionGrant[]>(KEY_GRANTS)
    if (Array.isArray(savedGrants)) {
      for (const grant of savedGrants) {
        if (grant && grant.grantedByHuman === true && grant.sessionId && grant.harnessId && isValidPermission(grant.level)) {
          this.sessionGrants.set(this.grantKey(grant.sessionId, grant.harnessId), grant)
        }
      }
    }
  }

  private grantKey(sessionId: string, harnessId: string): string {
    return `${harnessId}::${sessionId}`
  }

  private async persistDefaults(): Promise<void> {
    const obj: Record<string, ExecutionPermission> = {}
    for (const [k, v] of this.globalDefaults.entries()) obj[k] = v
    await this.ctx.storage.namespace(STORAGE_NS).set(KEY_DEFAULTS, obj)
  }

  private async persistGrants(): Promise<void> {
    await this.ctx.storage.namespace(STORAGE_NS).set(KEY_GRANTS, [...this.sessionGrants.values()])
  }

  getGlobalDefault(harnessId: string): ExecutionPermission {
    return this.globalDefaults.get(harnessId) ?? 'ask'
  }

  listRules(): HarnessPermissionRule[] {
    return [...this.globalDefaults.entries()].map(([harnessId, defaultPermission]) => ({
      harnessId,
      defaultPermission,
    }))
  }

  async setGlobalDefault(harnessId: string, defaultPermission: ExecutionPermission): Promise<HarnessPermissionRule> {
    if (!harnessId || !isValidPermission(defaultPermission)) {
      throw new Error(`Invalid HarnessPermissionRule for "${harnessId}"`)
    }
    this.globalDefaults.set(harnessId, defaultPermission)
    await this.persistDefaults()
    return { harnessId, defaultPermission }
  }

  getSessionGrant(sessionId: string, harnessId: string): SessionPermissionGrant | undefined {
    return this.sessionGrants.get(this.grantKey(sessionId, harnessId))
  }

  async grantSessionPermission(input: {
    sessionId: string
    harnessId: string
    level: ExecutionPermission
    grantedByHuman: boolean
  }): Promise<SessionPermissionGrant> {
    if (input.grantedByHuman !== true) {
      throw new Error('Silent permission escalation forbidden: SessionPermissionGrant requires grantedByHuman === true')
    }
    if (!input.sessionId || !input.harnessId || !isValidPermission(input.level)) {
      throw new Error('Invalid SessionPermissionGrant input')
    }
    const grant: SessionPermissionGrant = {
      sessionId: input.sessionId,
      harnessId: input.harnessId,
      level: input.level,
      grantedByHuman: true,
      grantedAt: Date.now(),
    }
    this.sessionGrants.set(this.grantKey(input.sessionId, input.harnessId), grant)
    await this.persistGrants()
    return grant
  }

  async revokeSessionPermission(sessionId: string, harnessId: string): Promise<boolean> {
    const removed = this.sessionGrants.delete(this.grantKey(sessionId, harnessId))
    if (removed) await this.persistGrants()
    return removed
  }

  resolveSessionCeiling(input: {
    sessionId?: string
    harnessId: string
    sessionRequested?: ExecutionPermission
  }): ExecutionPermission {
    if (input.sessionId) {
      const grant = this.getSessionGrant(input.sessionId, input.harnessId)
      if (grant && grant.grantedByHuman === true) {
        return grant.level
      }
    }
    const globalDefault = this.getGlobalDefault(input.harnessId)
    return minExecutionPermission(globalDefault, input.sessionRequested ?? globalDefault)
  }

  evaluateStepPermission(input: {
    sessionId?: string
    harnessId: string
    stepPermission: ExecutionPermission
    sessionRequested?: ExecutionPermission
    humanApprovedStepLevel?: ExecutionPermission
  }): StepPermissionEvaluation {
    if (!isValidPermission(input.stepPermission)) {
      throw new Error(`Invalid step permission "${String(input.stepPermission)}"`)
    }

    const baseCeiling = this.resolveSessionCeiling({
      sessionId: input.sessionId,
      harnessId: input.harnessId,
      sessionRequested: input.sessionRequested,
    })

    const sessionCeiling =
      input.humanApprovedStepLevel &&
      EXECUTION_PERMISSION_RANK[input.humanApprovedStepLevel] > EXECUTION_PERMISSION_RANK[baseCeiling]
        ? input.humanApprovedStepLevel
        : baseCeiling

    const effective = minExecutionPermission(sessionCeiling, input.stepPermission)
    const clamped = EXECUTION_PERMISSION_RANK[input.stepPermission] > EXECUTION_PERMISSION_RANK[effective]

    return {
      sessionCeiling,
      requested: input.stepPermission,
      effective,
      clamped,
      warningLevel: clamped ? 'yellow' : 'none',
      ...(clamped
        ? {
            reason: `Requested step permission "${input.stepPermission}" exceeds session ceiling "${sessionCeiling}"; clamped to "${effective}"`,
          }
        : {}),
    }
  }

  describeCapabilityMatrix(permission: ExecutionPermission): PermissionCapabilityMatrixEntry {
    switch (permission) {
      case 'readonly':
        return {
          permission,
          canReadWorkspace: true,
          canWriteWorkspace: false,
          canRunNonReadonlyShell: false,
          requiresApproval: true,
          worktreeScoped: false,
        }
      case 'ask':
        return {
          permission,
          canReadWorkspace: true,
          canWriteWorkspace: true,
          canRunNonReadonlyShell: true,
          requiresApproval: true,
          worktreeScoped: true,
        }
      case 'auto':
        return {
          permission,
          canReadWorkspace: true,
          canWriteWorkspace: true,
          canRunNonReadonlyShell: true,
          requiresApproval: false,
          worktreeScoped: true,
        }
    }
  }
}
