import type { DshModelDiscovery } from './dsh-model-discovery.js'
import { buildExplorePrompt } from './dsh-orchestrator-helpers.js'
import {
  createRealOrchestratorSession,
  pickOrchestratorNodeId,
  promoteTaskAttachmentsToPromptParts,
  runOrchestratorTurn,
  safeCancelOrchestratorSession,
  type DshFileUploadsLike,
  type DshSessionControllerLike,
  type DshWorkspaceRegistryLike,
  type PromptContentPart,
} from './dsh-orchestrator-session.js'
import { executeVerifyAndReview } from './dsh-orchestrator-verify.js'
import { executeImplementPhase } from './dsh-orchestrator-worktree.js'
import type { HarnessPool } from './harness-pool.js'
import type { PreviewManager } from './preview-manager.js'
import type { TaskBoardEventBus } from './sse-bus.js'
import type { TaskBoardStore } from './store.js'
import type { BoardEventRecord, TaskRecord } from './types.js'

export type {
  DshFileUploadsLike,
  DshSessionControllerLike,
  DshWorkspaceRegistryLike,
  PromptContentPart,
}

export interface DshSessionOrchestratorOptions {
  store: TaskBoardStore
  bus: TaskBoardEventBus
  harnessPool: HarnessPool
  previewManager: PreviewManager
  sessionController: DshSessionControllerLike
  workspaceRegistry?: DshWorkspaceRegistryLike
  fileUploads?: DshFileUploadsLike
  getFileUploads?: () => DshFileUploadsLike | undefined
  modelDiscovery?: DshModelDiscovery
  getModelDiscovery?: () => DshModelDiscovery | null
  dshHome?: string
  turnTimeoutMs?: number
  logger?: {
    warn?: (...args: unknown[]) => void
    info?: (...args: unknown[]) => void
    error?: (...args: unknown[]) => void
  }
}

interface InFlightTurn {
  role: 'explore' | 'implement' | 'review'
  specVersion: number
  sessionId: string
  abort: AbortController
}

export interface OrchestratorStatus {
  attached: boolean
  activeTurnCount: number
  activeTurns: Array<{ taskId: string; role: string; specVersion: number; sessionId: string }>
}

/**
 * Native DSH 0.3.x/0.4.x autonomous orchestrator driving real `SessionController` turns:
 * - Phase A (`confirm`): read-only discovery & co-creation replies
 * - Phase B (`queued` / `developing`): out-of-repo worktree implementation + multimodal attachments
 * - Phase C (`verifying`): Gate 1 mechanical check -> Gate 2 fresh-context blind review -> preview
 */
export class DshSessionOrchestrator {
  private readonly store: TaskBoardStore
  private readonly bus: TaskBoardEventBus
  private readonly harnessPool: HarnessPool
  private readonly previewManager: PreviewManager
  private readonly sc: DshSessionControllerLike
  private readonly workspaceRegistry?: DshWorkspaceRegistryLike
  private readonly fileUploads?: DshFileUploadsLike
  private readonly getFileUploads?: () => DshFileUploadsLike | undefined
  private readonly modelDiscovery?: DshModelDiscovery
  private readonly getModelDiscovery?: () => DshModelDiscovery | null
  private readonly dshHome?: string
  private readonly turnTimeoutMs: number
  private readonly logger?: DshSessionOrchestratorOptions['logger']

  private readonly inFlight = new Map<string, InFlightTurn>()
  private readonly exploreSessionByTask = new Map<string, { sessionId: string; lastCursor: number }>()
  private unsubBus: (() => void) | null = null
  private stopped = false

  constructor(options: DshSessionOrchestratorOptions) {
    this.store = options.store
    this.bus = options.bus
    this.harnessPool = options.harnessPool
    this.previewManager = options.previewManager
    this.sc = options.sessionController
    this.workspaceRegistry = options.workspaceRegistry
    this.fileUploads = options.fileUploads
    this.getFileUploads = options.getFileUploads
    this.modelDiscovery = options.modelDiscovery
    this.getModelDiscovery = options.getModelDiscovery
    this.dshHome = options.dshHome
    this.turnTimeoutMs = Math.max(5_000, options.turnTimeoutMs ?? 180_000)
    this.logger = options.logger
  }

  start(): void {
    if (this.unsubBus || this.stopped) return
    this.unsubBus = this.bus.subscribe((ev) => this.handleEvent(ev))
  }

  stop(): void {
    this.stopped = true
    if (this.unsubBus) {
      this.unsubBus()
      this.unsubBus = null
    }
    for (const [taskId, turn] of this.inFlight) {
      turn.abort.abort()
      safeCancelOrchestratorSession(this.sc, turn.sessionId)
      this.inFlight.delete(taskId)
    }
  }

  getStatus(): OrchestratorStatus {
    return {
      attached: !this.stopped && this.unsubBus !== null,
      activeTurnCount: this.inFlight.size,
      activeTurns: Array.from(this.inFlight.entries()).map(([taskId, t]) => ({
        taskId,
        role: t.role,
        specVersion: t.specVersion,
        sessionId: t.sessionId,
      })),
    }
  }

  retryTask(taskId: string): { scheduled: boolean; reason: string } {
    if (this.stopped) return { scheduled: false, reason: 'orchestrator_stopped' }
    if (this.inFlight.has(taskId)) return { scheduled: false, reason: 'already_running' }
    const task = this.store.getTask(taskId)
    if (!task) return { scheduled: false, reason: 'task_not_found' }
    if (task.paused) return { scheduled: false, reason: 'task_paused' }
    if (task.stage === 'confirm') {
      this.schedule(() => this.runExploreTurn(taskId))
      return { scheduled: true, reason: 'explore_scheduled' }
    }
    if (task.stage === 'queued' || task.stage === 'developing') {
      this.schedule(() => this.runImplementAndVerify(taskId))
      return { scheduled: true, reason: 'implement_scheduled' }
    }
    if (task.stage === 'verifying') {
      this.schedule(() => this.runVerifyAndReview(taskId, ''))
      return { scheduled: true, reason: 'verify_scheduled' }
    }
    return { scheduled: false, reason: `stage_${task.stage}_not_auto_runnable` }
  }

  private schedule(work: () => Promise<void>): void {
    if (this.stopped) return
    queueMicrotask(() => {
      if (this.stopped) return
      void work().catch((err) => this.logger?.warn?.('dsh-task-board: orchestrator task error:', err))
    })
  }

  private handleEvent(ev: BoardEventRecord): void {
    if (this.stopped || !ev.taskId) return
    const taskId = ev.taskId

    if (ev.type === 'task.spec_bumped' || ev.type === 'task.paused' || ev.type === 'task.cancelled') {
      this.abortTask(taskId)
      return
    }
    if (ev.type === 'task.created') {
      const task = this.store.getTask(taskId)
      if (task && task.stage === 'confirm' && !task.paused) this.schedule(() => this.runExploreTurn(taskId))
      return
    }
    if (ev.type === 'task.message_added') {
      const msg = ev.payload.message as { senderKind?: unknown } | undefined
      if (msg?.senderKind !== 'human') return
      const task = this.store.getTask(taskId)
      if (task && task.stage === 'confirm' && !task.paused) this.schedule(() => this.runExploreTurn(taskId))
      return
    }
    if (ev.type === 'task.spec_locked') {
      const task = this.store.getTask(taskId)
      if (task && task.stage === 'queued' && !task.paused) this.schedule(() => this.runImplementAndVerify(taskId))
      return
    }
    if (ev.type === 'task.stage_changed') {
      const toStage = ev.payload.toStage
      const reason = String(ev.payload.reason ?? '')
      if (toStage === 'queued') {
        this.schedule(() => this.runImplementAndVerify(taskId))
      } else if (
        toStage === 'developing' &&
        (reason === 'gate_rejected_rework' || reason === 'pr_review_rework' || reason === 'drag_move' || reason === 'mobile_drag_move')
      ) {
        this.schedule(() => this.runImplementAndVerify(taskId))
      } else if (toStage === 'verifying' && !this.inFlight.has(taskId)) {
        this.schedule(() => this.runVerifyAndReview(taskId, ''))
      }
      return
    }
    if (ev.type === 'task.reassigned') {
      const task = this.store.getTask(taskId)
      if (!task || task.paused || this.isExternalNode(task.assignedNodeId) || this.isExternalNode(task.claimedByNodeId)) return
      if (task.stage === 'confirm') this.schedule(() => this.runExploreTurn(taskId))
      else if (task.stage === 'queued' || task.stage === 'developing') this.schedule(() => this.runImplementAndVerify(taskId))
      else if (task.stage === 'verifying' && !this.isExternalNode(task.reviewerNodeId)) this.schedule(() => this.runVerifyAndReview(taskId, ''))
      return
    }
    if (ev.type === 'task.testing_verdict') {
      const verdict = String(ev.payload.verdict ?? '')
      if (verdict === 'partial_pass' || verdict === 'reject_impl') this.schedule(() => this.runImplementAndVerify(taskId))
      else if (verdict === 'reject_spec') this.schedule(() => this.runExploreTurn(taskId))
      return
    }
    if (ev.type === 'task.resumed') {
      const task = this.store.getTask(taskId)
      if (!task) return
      if (task.stage === 'developing' || task.stage === 'queued') this.schedule(() => this.runImplementAndVerify(taskId))
      else if (task.stage === 'verifying') this.schedule(() => this.runVerifyAndReview(taskId, ''))
    }
  }

  private abortTask(taskId: string): void {
    const active = this.inFlight.get(taskId)
    if (!active) return
    active.abort.abort()
    safeCancelOrchestratorSession(this.sc, active.sessionId)
    this.inFlight.delete(taskId)
  }

  private isTaskStillValid(taskId: string, expectedSpecVersion: number, signal: AbortSignal): TaskRecord | null {
    if (this.stopped || signal.aborted) return null
    const latest = this.store.getTask(taskId)
    if (!latest || latest.paused || latest.stage === 'cancelled' || latest.stage === 'done') return null
    if (latest.specVersion !== expectedSpecVersion) return null
    return latest
  }

  private resolveDiscovery(): DshModelDiscovery | null {
    return this.getModelDiscovery?.() ?? this.modelDiscovery ?? null
  }

  private resolveFileUploads(): DshFileUploadsLike | undefined {
    return this.getFileUploads?.() ?? this.fileUploads
  }

  private isExternalNode(nodeId: string | null | undefined): boolean {
    if (!nodeId) return false
    return this.store.getNode(nodeId)?.kind === 'external_agent'
  }

  private async runExploreTurn(taskId: string): Promise<void> {
    if (this.stopped || this.inFlight.has(taskId)) return
    const task = this.store.getTask(taskId)
    if (!task || task.paused || task.stage !== 'confirm') return
    if (this.isExternalNode(task.assignedNodeId) || this.isExternalNode(task.claimedByNodeId)) return
    const project = this.store.getProject(task.projectId)
    if (!project) return

    const abort = new AbortController()
    this.inFlight.set(taskId, { role: 'explore', specVersion: task.specVersion, sessionId: '', abort })
    let sessionId = ''
    let runId: string | null = null
    try {
      const nodeId = await pickOrchestratorNodeId({
        store: this.store,
        discovery: this.resolveDiscovery(),
        task,
        role: 'explore',
      })
      if (!nodeId) {
        this.store.markStoppedOffline(task.id, task.assignedNodeId || 'dsh:default', '本机暂无在线 DSH 模型节点')
        return
      }
      if (abort.signal.aborted || this.stopped) return
      const cached = this.exploreSessionByTask.get(taskId)
      let afterSeq = -1
      if (cached) {
        sessionId = cached.sessionId
        afterSeq = cached.lastCursor
      } else {
        sessionId = await createRealOrchestratorSession({
          sc: this.sc,
          workspaceRegistry: this.workspaceRegistry,
          discovery: this.resolveDiscovery(),
          cwd: project.rootPath,
          title: `[摸底] ${task.title.slice(0, 28)}`,
          nodeId,
          signal: abort.signal,
          attachWorkspaceName: project.name,
          logger: this.logger,
        })
      }
      if (abort.signal.aborted || this.stopped) {
        safeCancelOrchestratorSession(this.sc, sessionId)
        return
      }
      this.inFlight.set(taskId, { role: 'explore', specVersion: task.specVersion, sessionId, abort })

      const run = this.store.registerRun({
        taskId: task.id,
        specVersion: task.specVersion,
        role: 'research',
        nodeId,
        sessionId,
      })
      runId = run.id

      const prompt = buildExplorePrompt({
        task,
        projectRoot: project.rootPath,
        projectName: project.name,
        recentMessages: this.store.listMessages(task.id),
      })
      const promoted = await promoteTaskAttachmentsToPromptParts({
        store: this.store,
        taskId: task.id,
        sessionId,
        dshHome: this.dshHome,
        fileUploads: this.resolveFileUploads(),
        signal: abort.signal,
        logger: this.logger,
      })
      const result = await runOrchestratorTurn({
        sc: this.sc,
        turnTimeoutMs: this.turnTimeoutMs,
        sessionId,
        promptText: prompt,
        afterSeq,
        signal: abort.signal,
        promoted,
        logger: this.logger,
      })
      this.exploreSessionByTask.set(taskId, { sessionId, lastCursor: result.cursor })

      if (!this.isTaskStillValid(taskId, task.specVersion, abort.signal)) {
        this.store.completeRun({
          runId: run.id,
          submittedSpecVersion: task.specVersion,
          outcome: 'failed',
          summary: 'Cancelled or fenced by newer specVersion',
        })
        return
      }

      const replyText = result.text || '（本机 DSH 会话已完成摸底但未返回文本，可点击「查看 AI 执行过程」查看完整轨迹。）'
      this.store.completeRun({ runId: run.id, submittedSpecVersion: task.specVersion, outcome: 'accepted', summary: replyText.slice(0, 300) })
      this.store.appendMessage({ taskId: task.id, senderKind: 'ai', senderId: nodeId, senderSessionId: sessionId, content: replyText })
    } catch (err) {
      if (runId) {
        try {
          this.store.completeRun({
            runId,
            submittedSpecVersion: task.specVersion,
            outcome: 'failed',
            summary: err instanceof Error ? err.message : String(err),
          })
        } catch {
          // Ignore teardown error
        }
      }
      if (!abort.signal.aborted && !this.stopped) {
        this.store.appendMessage({
          taskId: task.id,
          senderKind: 'system',
          senderId: 'orchestrator',
          content: `摸底会话执行失败：${err instanceof Error ? err.message : String(err)}。你可在抽屉继续留言重试。`,
        })
      }
    } finally {
      if (this.inFlight.get(taskId)?.abort === abort) this.inFlight.delete(taskId)
    }
  }

  private async runImplementAndVerify(taskId: string): Promise<void> {
    if (this.stopped || this.inFlight.has(taskId)) return
    const task0 = this.store.getTask(taskId)
    if (!task0 || task0.paused || (task0.stage !== 'queued' && task0.stage !== 'developing')) return
    if (this.isExternalNode(task0.assignedNodeId) || this.isExternalNode(task0.claimedByNodeId)) return
    const project = this.store.getProject(task0.projectId)
    if (!project) return

    const handoff = await executeImplementPhase(
      {
        store: this.store,
        harnessPool: this.harnessPool,
        sc: this.sc,
        workspaceRegistry: this.workspaceRegistry,
        discovery: this.resolveDiscovery(),
        fileUploads: this.resolveFileUploads(),
        dshHome: this.dshHome,
        turnTimeoutMs: this.turnTimeoutMs,
        isStopped: () => this.stopped,
        setInFlight: (id, turn) => this.inFlight.set(id, turn),
        clearInFlight: (id, abort) => {
          if (this.inFlight.get(id)?.abort === abort) this.inFlight.delete(id)
        },
        isTaskStillValid: (id, specV, sig) => this.isTaskStillValid(id, specV, sig),
        logger: this.logger,
      },
      task0,
      project,
    )
    if (handoff) {
      await this.runVerifyAndReview(taskId, handoff.implSummary, handoff.implSessionId, handoff.nodeId)
    }
  }

  private async runVerifyAndReview(
    taskId: string,
    implSummary: string,
    explicitImplSessionId?: string,
    explicitImplNodeId?: string,
  ): Promise<void> {
    await executeVerifyAndReview(
      {
        store: this.store,
        previewManager: this.previewManager,
        dshHome: this.dshHome,
        isStopped: () => this.stopped,
        hasInFlight: (id) => this.inFlight.has(id),
        setInFlight: (id, turn) => this.inFlight.set(id, turn),
        clearInFlight: (id, abort) => {
          if (this.inFlight.get(id)?.abort === abort) this.inFlight.delete(id)
        },
        resolveProject: (pid) => this.store.getProject(pid),
        pickNodeId: (t, role, forbid) =>
          pickOrchestratorNodeId({
            store: this.store,
            discovery: this.resolveDiscovery(),
            task: t,
            role,
            forbidNodeId: forbid,
          }),
        createRealSession: (cwd, title, nodeId, sig) =>
          createRealOrchestratorSession({
            sc: this.sc,
            workspaceRegistry: this.workspaceRegistry,
            discovery: this.resolveDiscovery(),
            cwd,
            title,
            nodeId,
            signal: sig,
            logger: this.logger,
          }),
        cancelSession: (sid) => safeCancelOrchestratorSession(this.sc, sid),
        runTurn: (sid, prompt, afterSeq, sig) =>
          runOrchestratorTurn({
            sc: this.sc,
            turnTimeoutMs: this.turnTimeoutMs,
            sessionId: sid,
            promptText: prompt,
            afterSeq,
            signal: sig,
            logger: this.logger,
          }),
        isTaskStillValid: (id, specV, sig) => this.isTaskStillValid(id, specV, sig),
        logWarn: (msg, err) => this.logger?.warn?.(msg, err),
      },
      taskId,
      implSummary,
      explicitImplSessionId,
      explicitImplNodeId,
    )
  }
}
