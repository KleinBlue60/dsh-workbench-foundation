import { Context, Service } from 'cordis'
import type {
  ApprovalDecisionInput,
  ApprovalRequestEvent,
  SyncEventEnvelope,
  SyncOriginPlatform,
} from '@workbench/shared'
import '../services/workbench.js'
import '../services/sync-log.js'
import './sandbox.js'
import './session-router.js'
import type { SandboxDiffDetailItem } from './sandbox.js'
import { currentSyncOriginPlatform } from './session-flow.js'

declare module 'cordis' {
  interface Context {
    approvalGate: ApprovalGateService
  }
}

export interface ApprovalTicket {
  requestId: string
  managedSessionId: string
  adapterSessionId: string
  harnessId: string
  channelId: string
  turnId?: string
  toolName: string
  summary: string
  targetPaths?: string[]
  command?: string
  isOutOfBounds: boolean
  status: 'pending' | 'resolved'
  decision?: ApprovalDecisionInput['decision']
  reason?: string
  decidedBy?: string
  createdAt: number
  decidedAt?: number
}

export interface ResolveApprovalInput {
  requestId: string
  decision: ApprovalDecisionInput['decision']
  reason?: string
  actorId?: string
  originPlatform?: SyncOriginPlatform
}

export interface ResolveApprovalResult {
  applied: boolean
  deduplicated: boolean
  adapterApplied: boolean
  ticket: ApprovalTicket
  envelope: SyncEventEnvelope
}

export interface MergeReviewTicket {
  reviewId: string
  managedSessionId: string
  sandboxId: string
  harnessId: string
  channelId: string
  sourceCwd: string
  effectiveCwd: string
  branchName?: string
  summary?: string
  changes: SandboxDiffDetailItem[]
  status: 'pending' | 'merged' | 'rejected'
  appliedFiles?: string[]
  reviewerNotes?: string
  decidedBy?: string
  createdAt: number
  decidedAt?: number
}

export interface CreateMergeReviewInput {
  sessionId: string
  reviewId?: string
  summary?: string
  reviewerNotes?: string
  actorId?: string
  originPlatform?: SyncOriginPlatform
}

export interface DecideMergeReviewInput {
  reviewId: string
  decision: 'merge' | 'reject'
  reason?: string
  actorId?: string
  cleanupSandbox?: boolean
  originPlatform?: SyncOriginPlatform
}

export interface DecideMergeReviewResult {
  applied: boolean
  deduplicated: boolean
  ticket: MergeReviewTicket
  envelope: SyncEventEnvelope
}

type ApprovalRequestedPayload = ApprovalRequestEvent & {
  managedSessionId?: string
}

/**
 * `comp-approval-gate` — Synchronous L2 tool-interception approval gate and
 * Worktree/Sandbox merge review coordinator. Uses `comp-sync-log` `idempotencyKey`
 * as the atomic concurrency barrier against duplicate decisions or merges.
 */
export class ApprovalGateService extends Service {
  static inject = ['workbench', 'syncLog', 'sandbox', 'sessionRouter']

  private approvals = new Map<string, ApprovalTicket>()
  private mergeReviews = new Map<string, MergeReviewTicket>()
  private seq = 0

  constructor(ctx: Context) {
    super(ctx, 'approvalGate')

    ctx.syncLog.onAppend((envelope) => {
      this.handleSyncLogEnvelope(envelope)
    })

    this.registerEndpoints()
  }

  private handleSyncLogEnvelope(envelope: SyncEventEnvelope): void {
    if (envelope.type !== 'approval.requested') return
    const payload = (envelope.payload ?? {}) as ApprovalRequestedPayload
    if (!payload.requestId || this.approvals.has(payload.requestId)) return

    const harnessId = envelope.actorId.startsWith('harness:')
      ? envelope.actorId.slice('harness:'.length)
      : 'unknown'
    const managedSessionId =
      payload.managedSessionId ||
      this.ctx.sessionRouter.getSession(payload.sessionId)?.managedSessionId ||
      payload.sessionId

    const ticket: ApprovalTicket = {
      requestId: payload.requestId,
      managedSessionId,
      adapterSessionId: payload.sessionId,
      harnessId,
      channelId: envelope.channelId,
      ...(payload.turnId ? { turnId: payload.turnId } : {}),
      toolName: payload.toolName || 'unknown',
      summary: payload.summary || '',
      ...(Array.isArray(payload.targetPaths) ? { targetPaths: [...payload.targetPaths] } : {}),
      ...(payload.command ? { command: payload.command } : {}),
      isOutOfBounds: Boolean(payload.isOutOfBounds),
      status: 'pending',
      createdAt: envelope.createdAt || Date.now(),
    }
    this.approvals.set(ticket.requestId, ticket)
    this.ctx.workbench.broadcast('approval:requested', { ...ticket })
    this.ctx.workbench.refreshState('approval:pending')
  }

  private registerEndpoints(): void {
    this.ctx.workbench.provideState('approval:pending', () => ({
      approvals: this.listPendingApprovals(),
      mergeReviews: this.listPendingMergeReviews(),
    }))

    this.ctx.workbench.rpc('approval:list', () => ({
      approvals: this.listApprovals(),
      mergeReviews: this.listMergeReviews(),
    }))

    this.ctx.workbench.rpc<ResolveApprovalInput, ResolveApprovalResult>('approval:decide', async (params) => {
      return await this.resolveApproval(params)
    })

    this.ctx.workbench.rpc<CreateMergeReviewInput, MergeReviewTicket>('approval:merge.create', async (params) => {
      return await this.createMergeReview(params)
    })

    this.ctx.workbench.rpc<DecideMergeReviewInput, DecideMergeReviewResult>(
      'approval:merge.decide',
      async (params) => {
        return await this.decideMergeReview(params)
      },
    )

    const app = this.ctx.get('server')?.app
    if (!app) return

    app.get('/api/approval/pending', (c) => {
      return c.json({
        ok: true,
        approvals: this.listPendingApprovals(),
        mergeReviews: this.listPendingMergeReviews(),
      })
    })

    app.post('/api/approval/decide', async (c) => {
      const body = (await c.req.json().catch(() => null)) as ResolveApprovalInput | null
      if (!body || !body.requestId || !body.decision) {
        return c.json({ ok: false, error: 'requestId and decision are required' }, 400)
      }
      const res = await this.resolveApproval(body)
      return c.json({ ok: true, ...res })
    })

    app.post('/api/approval/merge/create', async (c) => {
      const body = (await c.req.json().catch(() => null)) as CreateMergeReviewInput | null
      if (!body || !body.sessionId) {
        return c.json({ ok: false, error: 'sessionId is required' }, 400)
      }
      const ticket = await this.createMergeReview(body)
      return c.json({ ok: true, ticket })
    })

    app.post('/api/approval/merge/decide', async (c) => {
      const body = (await c.req.json().catch(() => null)) as DecideMergeReviewInput | null
      if (!body || !body.reviewId || !body.decision) {
        return c.json({ ok: false, error: 'reviewId and decision are required' }, 400)
      }
      const res = await this.decideMergeReview(body)
      return c.json({ ok: true, ...res })
    })
  }

  registerApprovalRequest(input: {
    harnessId: string
    channelId: string
    managedSessionId?: string
    event: ApprovalRequestEvent
  }): ApprovalTicket {
    const existing = this.approvals.get(input.event.requestId)
    if (existing) return { ...existing }
    const ticket: ApprovalTicket = {
      requestId: input.event.requestId,
      managedSessionId: input.managedSessionId ?? input.event.sessionId,
      adapterSessionId: input.event.sessionId,
      harnessId: input.harnessId,
      channelId: input.channelId,
      ...(input.event.turnId ? { turnId: input.event.turnId } : {}),
      toolName: input.event.toolName,
      summary: input.event.summary,
      ...(input.event.targetPaths ? { targetPaths: [...input.event.targetPaths] } : {}),
      ...(input.event.command ? { command: input.event.command } : {}),
      isOutOfBounds: Boolean(input.event.isOutOfBounds),
      status: 'pending',
      createdAt: Date.now(),
    }
    this.approvals.set(ticket.requestId, ticket)
    this.ctx.workbench.broadcast('approval:requested', { ...ticket })
    this.ctx.workbench.refreshState('approval:pending')
    return { ...ticket }
  }

  getApproval(requestId: string): ApprovalTicket | undefined {
    const found = this.approvals.get(requestId)
    return found ? { ...found } : undefined
  }

  listApprovals(): ApprovalTicket[] {
    return [...this.approvals.values()].map((t) => ({ ...t }))
  }

  listPendingApprovals(): ApprovalTicket[] {
    return [...this.approvals.values()].filter((t) => t.status === 'pending').map((t) => ({ ...t }))
  }

  async resolveApproval(input: ResolveApprovalInput): Promise<ResolveApprovalResult> {
    if (
      input.decision !== 'allow_once' &&
      input.decision !== 'allow_session' &&
      input.decision !== 'deny'
    ) {
      throw new Error(`Invalid approval decision "${String(input.decision)}"`)
    }
    const ticket = this.approvals.get(input.requestId)
    if (!ticket) {
      throw new Error(`Unknown approval request "${input.requestId}"`)
    }

    const actorId = input.actorId?.trim() || 'human:desktop'
    const originPlatform = input.originPlatform ?? currentSyncOriginPlatform()
    const appendRes = this.ctx.syncLog.append<{
      requestId: string
      managedSessionId: string
      adapterSessionId: string
      harnessId: string
      decision: ApprovalDecisionInput['decision']
      reason?: string
    }>({
      channelId: ticket.channelId,
      componentId: 'comp-approval-gate',
      type: 'approval.decided',
      originPlatform,
      actorId,
      idempotencyKey: `approval-decide:${input.requestId}`,
      payload: {
        requestId: input.requestId,
        managedSessionId: ticket.managedSessionId,
        adapterSessionId: ticket.adapterSessionId,
        harnessId: ticket.harnessId,
        decision: input.decision,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    })

    if (!appendRes.ok) {
      throw new Error(`SyncLog conflict resolving approval "${input.requestId}"`)
    }

    if (appendRes.deduplicated) {
      const winner = appendRes.envelope.payload
      ticket.status = 'resolved'
      ticket.decision = winner.decision
      ticket.reason = winner.reason
      ticket.decidedBy = appendRes.envelope.actorId
      ticket.decidedAt = appendRes.envelope.createdAt
      return {
        applied: false,
        deduplicated: true,
        adapterApplied: false,
        ticket: { ...ticket },
        envelope: appendRes.envelope,
      }
    }

    ticket.status = 'resolved'
    ticket.decision = input.decision
    ticket.reason = input.reason
    ticket.decidedBy = actorId
    ticket.decidedAt = appendRes.envelope.createdAt

    let adapterApplied = false
    const adapter = this.ctx.sessionRouter.getAdapter(ticket.harnessId)
    if (adapter?.respondApproval) {
      const res = await adapter.respondApproval({
        sessionId: ticket.adapterSessionId,
        requestId: input.requestId,
        decision: input.decision,
        ...(input.reason ? { reason: input.reason } : {}),
      })
      adapterApplied = Boolean(res?.applied)
    }

    this.ctx.workbench.broadcast('approval:resolved', { ...ticket })
    this.ctx.workbench.refreshState('approval:pending')

    return {
      applied: true,
      deduplicated: false,
      adapterApplied,
      ticket: { ...ticket },
      envelope: appendRes.envelope,
    }
  }

  async createMergeReview(input: CreateMergeReviewInput): Promise<MergeReviewTicket> {
    const session = this.ctx.sessionRouter.getSession(input.sessionId)
    if (!session) {
      throw new Error(`Unknown session "${input.sessionId}" for merge review`)
    }
    if (!session.sandboxId) {
      throw new Error(`Session "${session.managedSessionId}" has no isolated sandbox to merge`)
    }
    const sandbox = this.ctx.sandbox.getHandle(session.sandboxId)
    if (!sandbox) {
      throw new Error(`Sandbox "${session.sandboxId}" no longer exists`)
    }

    const reviewId = input.reviewId?.trim() || `mr_${++this.seq}_${Date.now().toString(36)}`
    const existing = this.mergeReviews.get(reviewId)
    if (existing) return { ...existing, changes: [...existing.changes] }

    const changes = await this.ctx.sandbox.computeDetailedDiff(sandbox.sandboxId)
    const originPlatform = input.originPlatform ?? currentSyncOriginPlatform()
    const actorId = input.actorId?.trim() || `harness:${session.harnessId}`

    const appendRes = this.ctx.syncLog.append({
      channelId: session.channelId,
      componentId: 'comp-approval-gate',
      type: 'merge_review.requested',
      originPlatform,
      actorId,
      idempotencyKey: `merge-req:${reviewId}`,
      payload: {
        reviewId,
        managedSessionId: session.managedSessionId,
        sandboxId: sandbox.sandboxId,
        branchName: sandbox.branchName,
        changedFiles: changes.map((c) => ({ path: c.path, status: c.status })),
        ...(input.summary ? { summary: input.summary } : {}),
      },
    })

    const ticket: MergeReviewTicket = {
      reviewId,
      managedSessionId: session.managedSessionId,
      sandboxId: sandbox.sandboxId,
      harnessId: session.harnessId,
      channelId: session.channelId,
      sourceCwd: sandbox.sourceCwd,
      effectiveCwd: sandbox.effectiveCwd,
      ...(sandbox.branchName ? { branchName: sandbox.branchName } : {}),
      ...(input.summary ? { summary: input.summary } : {}),
      ...(input.reviewerNotes ? { reviewerNotes: input.reviewerNotes } : {}),
      changes,
      status: 'pending',
      createdAt: appendRes.ok ? appendRes.envelope.createdAt : Date.now(),
    }
    this.mergeReviews.set(reviewId, ticket)
    this.ctx.workbench.broadcast('approval:merge_requested', { ...ticket })
    this.ctx.workbench.refreshState('approval:pending')
    return { ...ticket, changes: [...ticket.changes] }
  }

  getMergeReview(reviewId: string): MergeReviewTicket | undefined {
    const found = this.mergeReviews.get(reviewId)
    return found ? { ...found, changes: [...found.changes] } : undefined
  }

  listMergeReviews(): MergeReviewTicket[] {
    return [...this.mergeReviews.values()].map((t) => ({ ...t, changes: [...t.changes] }))
  }

  listPendingMergeReviews(): MergeReviewTicket[] {
    return [...this.mergeReviews.values()]
      .filter((t) => t.status === 'pending')
      .map((t) => ({ ...t, changes: [...t.changes] }))
  }

  async decideMergeReview(input: DecideMergeReviewInput): Promise<DecideMergeReviewResult> {
    if (input.decision !== 'merge' && input.decision !== 'reject') {
      throw new Error(`Invalid merge review decision "${String(input.decision)}"`)
    }
    const ticket = this.mergeReviews.get(input.reviewId)
    if (!ticket) {
      throw new Error(`Unknown merge review "${input.reviewId}"`)
    }

    const actorId = input.actorId?.trim() || 'human:desktop'
    const originPlatform = input.originPlatform ?? currentSyncOriginPlatform()
    const appendRes = this.ctx.syncLog.append<{
      reviewId: string
      decision: 'merge' | 'reject'
      sandboxId: string
      reason?: string
    }>({
      channelId: ticket.channelId,
      componentId: 'comp-approval-gate',
      type: 'merge_review.decided',
      originPlatform,
      actorId,
      idempotencyKey: `merge-decide:${input.reviewId}`,
      payload: {
        reviewId: input.reviewId,
        decision: input.decision,
        sandboxId: ticket.sandboxId,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    })

    if (!appendRes.ok) {
      throw new Error(`SyncLog conflict deciding merge review "${input.reviewId}"`)
    }

    if (appendRes.deduplicated) {
      const winner = appendRes.envelope.payload
      ticket.status = winner.decision === 'merge' ? 'merged' : 'rejected'
      ticket.decidedBy = appendRes.envelope.actorId
      ticket.decidedAt = appendRes.envelope.createdAt
      if (winner.reason) ticket.reviewerNotes = winner.reason
      return {
        applied: false,
        deduplicated: true,
        ticket: { ...ticket, changes: [...ticket.changes] },
        envelope: appendRes.envelope,
      }
    }

    let appliedFiles: string[] = []
    if (input.decision === 'merge') {
      const applyRes = await this.ctx.sandbox.applyToSource(ticket.sandboxId)
      appliedFiles = applyRes.appliedFiles
      ticket.status = 'merged'
      ticket.appliedFiles = appliedFiles
    } else {
      ticket.status = 'rejected'
      ticket.appliedFiles = []
    }
    ticket.decidedBy = actorId
    ticket.decidedAt = appendRes.envelope.createdAt
    if (input.reason) ticket.reviewerNotes = input.reason

    if (input.cleanupSandbox) {
      await this.ctx.sandbox.cleanupSandbox(ticket.sandboxId).catch(() => {})
    }

    this.ctx.workbench.broadcast('approval:merge_resolved', { ...ticket })
    this.ctx.workbench.refreshState('approval:pending')

    return {
      applied: true,
      deduplicated: false,
      ticket: { ...ticket, changes: [...ticket.changes] },
      envelope: appendRes.envelope,
    }
  }
}
