import { Context, Service } from 'cordis'
import type {
  ApprovalRequestEvent,
  AssistantTextEvent,
  CreateSessionInput,
  ExecutionPermission,
  HarnessAdapter,
  HarnessSessionRef,
  HostBridgePromptParams,
  HostBridgePromptResult,
  HostBridgeSessionCreateParams,
  HostBridgeWorktreeCleanupParams,
  HostBridgeWorktreeCreateParams,
  HostBridgeWorktreeResult,
  SessionStateChangeEvent,
  UserQuestionEvent,
} from '@workbench/shared'
import '../services/host-bridge.js'
import type { SessionRouterService } from '../components/session-router.js'

declare module 'cordis' {
  interface Context {
    dshAdapter: DshAdapterService
  }
}

/**
 * `comp-adapter-dsh` — Kernel-side `HarnessAdapter` client communicating strictly
 * over `HostBridgeProtocol` (`HostBridgeService`) with zero direct DSH memory injection (C1 / C9).
 */
export class DshAdapterService extends Service implements HarnessAdapter {
  static inject = ['hostBridge']

  readonly harnessId = 'dsh'

  private textListeners = new Set<(ev: AssistantTextEvent) => void>()
  private stateListeners = new Set<(ev: SessionStateChangeEvent) => void>()
  private approvalListeners = new Set<(ev: ApprovalRequestEvent) => void>()
  private questionListeners = new Set<(ev: UserQuestionEvent) => void>()
  private turnSeqTracker = new Map<string, number>()

  constructor(ctx: Context) {
    super(ctx, 'dshAdapter')

    ctx.hostBridge.onEvent<AssistantTextEvent>('assistant.text', (ev) => {
      const key = `${ev.sessionId}::${ev.turnId}`
      const prevSeq = this.turnSeqTracker.get(key) ?? 0
      const nextSeq = typeof ev.seq === 'number' && ev.seq > prevSeq ? ev.seq : prevSeq + 1
      if (ev.completed) this.turnSeqTracker.delete(key)
      else this.turnSeqTracker.set(key, nextSeq)

      const normalized: AssistantTextEvent = { ...ev, seq: nextSeq }
      for (const fn of [...this.textListeners]) {
        try {
          fn(normalized)
        } catch {}
      }
    })

    ctx.hostBridge.onEvent<SessionStateChangeEvent>('session.state', (ev) => {
      for (const fn of [...this.stateListeners]) {
        try {
          fn(ev)
        } catch {}
      }
    })

    ctx.hostBridge.onEvent<ApprovalRequestEvent>('approval.request', (ev) => {
      for (const fn of [...this.approvalListeners]) {
        try {
          fn(ev)
        } catch {}
      }
    })

    ctx.hostBridge.onEvent<UserQuestionEvent>('user.question', (ev) => {
      for (const fn of [...this.questionListeners]) {
        try {
          fn(ev)
        } catch {}
      }
    })

    // Lazily register with SessionRouter when present without hard-coupling boot order
    ctx.inject(['sessionRouter'], (scoped) => {
      const router = (scoped as unknown as { sessionRouter?: SessionRouterService }).sessionRouter
      if (!router || typeof router.registerAdapter !== 'function') return
      return router.registerAdapter(this)
    })
  }

  async listSessions(): Promise<HarnessSessionRef[]> {
    return await this.ctx.hostBridge.call<undefined, HarnessSessionRef[]>('dsh.sessions.list')
  }

  async createSession(input: CreateSessionInput): Promise<HarnessSessionRef> {
    const hasWorkspaceId = Boolean(input.workspaceId)
    const hasCwd = Boolean(input.cwd)
    if (hasWorkspaceId && hasCwd) {
      throw new Error('DshAdapter.createSession enforces workspaceId XOR cwd mutual exclusivity')
    }
    if (!hasWorkspaceId && !hasCwd) {
      throw new Error('DshAdapter.createSession requires workspaceId or cwd')
    }
    return await this.ctx.hostBridge.call<HostBridgeSessionCreateParams, HarnessSessionRef>(
      'dsh.sessions.create',
      input,
    )
  }

  async setSessionPermission(sessionId: string, permission: ExecutionPermission): Promise<void> {
    await this.ctx.hostBridge.call('dsh.sessions.setPermission', { sessionId, permission })
  }

  async enqueuePrompt(input: {
    sessionId: string
    text: string
    requestId?: string
    turnId?: string
  }): Promise<{ accepted: boolean; turnId: string }> {
    return await this.ctx.hostBridge.call<HostBridgePromptParams, HostBridgePromptResult>(
      'dsh.sessions.prompt',
      {
        sessionId: input.sessionId,
        text: input.text,
        ...(input.requestId ? { requestId: input.requestId } : {}),
        ...(input.turnId ? { turnId: input.turnId } : {}),
        mode: 'queue',
      },
    )
  }

  async cancelSession(sessionId: string): Promise<void> {
    await this.ctx.hostBridge.call('dsh.sessions.cancel', { sessionId })
  }

  async disposeSession(sessionId: string): Promise<void> {
    await this.ctx.hostBridge.call('dsh.sessions.dispose', { sessionId })
  }

  async createNativeWorktree(params: HostBridgeWorktreeCreateParams): Promise<HostBridgeWorktreeResult> {
    return await this.ctx.hostBridge.call<HostBridgeWorktreeCreateParams, HostBridgeWorktreeResult>(
      'dsh.worktrees.create',
      params,
    )
  }

  async cleanupNativeWorktree(params: HostBridgeWorktreeCleanupParams): Promise<HostBridgeWorktreeResult> {
    return await this.ctx.hostBridge.call<HostBridgeWorktreeCleanupParams, HostBridgeWorktreeResult>(
      'dsh.worktrees.cleanup',
      params,
    )
  }

  onAssistantText(handler: (ev: AssistantTextEvent) => void): () => void {
    this.textListeners.add(handler)
    return () => {
      this.textListeners.delete(handler)
    }
  }

  onStateChange(handler: (ev: SessionStateChangeEvent) => void): () => void {
    this.stateListeners.add(handler)
    return () => {
      this.stateListeners.delete(handler)
    }
  }

  onApprovalRequest(handler: (ev: ApprovalRequestEvent) => void): () => void {
    this.approvalListeners.add(handler)
    return () => {
      this.approvalListeners.delete(handler)
    }
  }

  onUserQuestion(handler: (ev: UserQuestionEvent) => void): () => void {
    this.questionListeners.add(handler)
    return () => {
      this.questionListeners.delete(handler)
    }
  }
}
