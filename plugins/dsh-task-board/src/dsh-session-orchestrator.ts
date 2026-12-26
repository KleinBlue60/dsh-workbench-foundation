import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import type { DshModelDiscovery } from './dsh-model-discovery.js'
import {
  attachWorkspaceNodeModulesJunctions,
  buildExplorePrompt,
  buildImplementPrompt,
  extractAssistantTextFromWaitOutput,
  type AssistantRecordLike,
} from './dsh-orchestrator-helpers.js'
import { executeVerifyAndReview } from './dsh-orchestrator-verify.js'
import type { HarnessPool } from './harness-pool.js'
import { runMechanicalGate } from './mechanical-gate.js'
import type { PreviewManager } from './preview-manager.js'
import { runGit } from './project-binder.js'
import type { TaskBoardEventBus } from './sse-bus.js'
import type { TaskBoardStore } from './store.js'
import { getTaskWorktree, upsertTaskWorktree } from './store-slice2.js'
import type { BoardEventRecord, TaskRecord } from './types.js'
import { createTaskWorktree } from './worktree-manager.js'

export interface DshSessionControllerLike {
  create: (
    request: { cwd?: string; workspaceId?: string; agentPreset?: string; sessionId?: string },
    signal?: AbortSignal,
  ) => Promise<{ sessionId: string; agentPreset?: string }>
  rename?: (request: { sessionId: string; title: string }, signal?: AbortSignal) => Promise<unknown>
  selectModel?: (
    request: { sessionId: string; provider: string; model: string },
    signal?: AbortSignal,
  ) => Promise<unknown>
  prompt: (
    request: {
      sessionId: string
      requestId: string
      content: Array<{ type: 'text'; text: string }>
      mode?: 'queue' | 'steer'
    },
    signal?: AbortSignal,
  ) => Promise<{ accepted: boolean }>
  wait: (
    request: {
      sessionId: string
      afterSeq?: number
      timeoutMs?: number
      maxMessages?: number
    },
    signal?: AbortSignal,
  ) => Promise<{
    reason: string
    state?: { cursor?: number; running?: boolean; pendingInput?: unknown }
    output?: { records?: AssistantRecordLike[]; truncated?: boolean }
  }>
  cancel?: (request: { sessionId: string }, signal?: AbortSignal) => Promise<unknown> | unknown
}

export interface DshWorkspaceRegistryLike {
  findByMainDirectory?: (dirPath: string) => Promise<Array<{ id: string }>>
  create?: (dirPath: string, title?: string) => Promise<{ id: string }>
}

export interface DshSessionOrchestratorOptions {
  store: TaskBoardStore
  bus: TaskBoardEventBus
  harnessPool: HarnessPool
  previewManager: PreviewManager
  sessionController: DshSessionControllerLike
  workspaceRegistry?: DshWorkspaceRegistryLike
  modelDiscovery?: DshModelDiscovery
  getModelDiscovery?: () => DshModelDiscovery | null
  dshHome?: string
  turnTimeoutMs?: number
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void; error?: (...args: unknown[]) => void }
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
 * Native DSH 0.3.x autonomous orchestrator driving real `SessionController` turns:
 * - Phase A (`confirm`): read-only discovery & co-creation replies
 * - Phase B (`queued` / `developing`): out-of-repo worktree implementation
 * - Phase C (`verifying`): Gate 1 mechanical check -> Gate 2 fresh-context blind review -> delivery preview
 */
export class DshSessionOrchestrator {
  private readonly store: TaskBoardStore
  private readonly bus: TaskBoardEventBus
  private readonly harnessPool: HarnessPool
  private readonly previewManager: PreviewManager
  private readonly sc: DshSessionControllerLike
  private readonly workspaceRegistry?: DshWorkspaceRegistryLike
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
    this.modelDiscovery = options.modelDiscovery
    this.getModelDiscovery = options.getModelDiscovery
    this.dshHome = options.dshHome
    this.turnTimeoutMs = Math.max(5_000, options.turnTimeoutMs ?? 180_000)
    this.logger = options.logger
  }

  start(): void {
    if (this.unsubBus || this.stopped) return
    this.unsubBus = this.bus.subscribe((ev) => {
      this.handleEvent(ev)
    })
  }

  stop(): void {
    this.stopped = true
    if (this.unsubBus) {
      this.unsubBus()
      this.unsubBus = null
    }
    for (const [taskId, turn] of this.inFlight) {
      turn.abort.abort()
      this.safeCancelSession(turn.sessionId)
      this.inFlight.delete(taskId)
    }
  }

  private safeCancelSession(sessionId: string): void {
    if (!sessionId || typeof this.sc.cancel !== 'function') return
    void Promise.resolve()
      .then(() => this.sc.cancel?.({ sessionId }))
      .catch(() => {})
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
      void work().catch((err) => {
        this.logger?.warn?.('dsh-task-board: orchestrator task error:', err)
      })
    })
  }

  private handleEvent(ev: BoardEventRecord): void {
    if (this.stopped || !ev.taskId) return
    const taskId = ev.taskId

    // Abort in-flight work immediately on spec bump / pause / cancel
    if (
      ev.type === 'task.spec_bumped' ||
      ev.type === 'task.paused' ||
      ev.type === 'task.cancelled'
    ) {
      this.abortTask(taskId)
      return
    }

    if (ev.type === 'task.created') {
      const task = this.store.getTask(taskId)
      if (task && task.stage === 'confirm' && !task.paused) {
        this.schedule(() => this.runExploreTurn(taskId))
      }
      return
    }

    if (ev.type === 'task.message_added') {
      const msg = ev.payload.message as { senderKind?: unknown } | undefined
      if (msg?.senderKind !== 'human') return
      const task = this.store.getTask(taskId)
      if (task && task.stage === 'confirm' && !task.paused) {
        this.schedule(() => this.runExploreTurn(taskId))
      }
      return
    }

    if (ev.type === 'task.spec_locked') {
      const task = this.store.getTask(taskId)
      if (task && task.stage === 'queued' && !task.paused) {
        this.schedule(() => this.runImplementAndVerify(taskId))
      }
      return
    }

    if (ev.type === 'task.stage_changed') {
      const toStage = ev.payload.toStage
      const reason = String(ev.payload.reason ?? '')
      if (toStage === 'queued') {
        this.schedule(() => this.runImplementAndVerify(taskId))
      } else if (
        toStage === 'developing' &&
        (reason === 'gate_rejected_rework' ||
          reason === 'pr_review_rework' ||
          reason === 'drag_move' ||
          reason === 'mobile_drag_move')
      ) {
        this.schedule(() => this.runImplementAndVerify(taskId))
      } else if (toStage === 'verifying' && !this.inFlight.has(taskId)) {
        // Manual drag/advance to verifying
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
      if (verdict === 'partial_pass' || verdict === 'reject_impl') {
        this.schedule(() => this.runImplementAndVerify(taskId))
      } else if (verdict === 'reject_spec') {
        this.schedule(() => this.runExploreTurn(taskId))
      }
      return
    }

    if (ev.type === 'task.resumed') {
      const task = this.store.getTask(taskId)
      if (!task) return
      if (task.stage === 'developing' || task.stage === 'queued') {
        this.schedule(() => this.runImplementAndVerify(taskId))
      } else if (task.stage === 'verifying') {
        this.schedule(() => this.runVerifyAndReview(taskId, ''))
      }
    }
  }

  private abortTask(taskId: string): void {
    const active = this.inFlight.get(taskId)
    if (!active) return
    active.abort.abort()
    this.safeCancelSession(active.sessionId)
    this.inFlight.delete(taskId)
  }

  private isTaskStillValid(taskId: string, expectedSpecVersion: number, signal: AbortSignal): TaskRecord | null {
    if (this.stopped || signal.aborted) return null
    const latest = this.store.getTask(taskId)
    if (!latest || latest.paused || latest.stage === 'cancelled' || latest.stage === 'done') return null
    if (latest.specVersion !== expectedSpecVersion) return null
    return latest
  }

  private resolveProject(projectId: string) {
    return this.store.listProjects().find((p) => p.id === projectId) ?? null
  }

  private resolveDiscovery(): DshModelDiscovery | null {
    return this.getModelDiscovery?.() ?? this.modelDiscovery ?? null
  }

  private async pickNodeId(task: TaskRecord, role: 'explore' | 'implement' | 'review', forbidNodeId?: string): Promise<string | null> {
    const discovery = this.resolveDiscovery()
    if (role === 'review') {
      if (task.reviewerNodeId && task.reviewerNodeId !== forbidNodeId) {
        const node = this.store.listNodes().find((n) => n.id === task.reviewerNodeId)
        if (node && node.connState === 'active_online') return node.id
      }
      if (discovery) {
        return discovery.getDistinctReviewerNodeId(forbidNodeId ?? '')
      }
    }
    if (task.assignedNodeId && task.assignedNodeId !== forbidNodeId) {
      const assigned = this.store.listNodes().find((n) => n.id === task.assignedNodeId)
      if (assigned && assigned.connState === 'active_online') return assigned.id
    }
    if (discovery) {
      const def = discovery.getDefaultNodeId()
      if (def) return def
      await discovery.syncModels().catch(() => {})
      return discovery.getDefaultNodeId()
    }
    const online = this.store.listNodes().find(
      (n) => n.kind === 'dsh_local' && n.connState === 'active_online',
    )
    return online?.id ?? null
  }

  private async ensureModelAndTitle(sessionId: string, nodeId: string, title: string, signal: AbortSignal): Promise<void> {
    if (nodeId !== 'dsh:default') {
      const binding = this.resolveDiscovery()?.getModelBinding(nodeId)
      if (binding && typeof this.sc.selectModel === 'function') {
        try {
          await this.sc.selectModel(
            { sessionId, provider: binding.provider, model: binding.model },
            signal,
          )
        } catch (err) {
          this.logger?.warn?.(`dsh-task-board: selectModel failed for ${nodeId}:`, err)
        }
      }
    }
    if (typeof this.sc.rename === 'function') {
      try {
        await this.sc.rename({ sessionId, title }, signal)
      } catch {
        // Non-fatal
      }
    }
  }

  private async createRealSession(cwd: string, title: string, nodeId: string, signal: AbortSignal, attachWorkspaceName?: string): Promise<string> {
    let workspaceId: string | undefined
    if (attachWorkspaceName) {
      if (typeof this.workspaceRegistry?.findByMainDirectory === 'function') {
        try {
          const existing = await this.workspaceRegistry.findByMainDirectory(cwd)
          workspaceId = existing?.[0]?.id
        } catch {
          workspaceId = undefined
        }
      }
      if (!workspaceId && typeof this.workspaceRegistry?.create === 'function') {
        try {
          const ws = await this.workspaceRegistry.create(cwd, attachWorkspaceName)
          workspaceId = ws?.id
        } catch {
          workspaceId = undefined
        }
      }
    }
    const created = await this.sc.create(
      workspaceId ? { workspaceId } : { cwd },
      signal,
    )
    const sessionId = created.sessionId
    await this.ensureModelAndTitle(sessionId, nodeId, title, signal)
    return sessionId
  }

  private async runTurn(
    sessionId: string,
    promptText: string,
    afterSeq: number,
    signal: AbortSignal,
  ): Promise<{ text: string; cursor: number; reason: string }> {
    const requestId = `tb_${randomUUID().slice(0, 12)}`
    const promptRes = await this.sc.prompt(
      {
        sessionId,
        requestId,
        content: [{ type: 'text', text: promptText }],
        mode: 'queue',
      },
      signal,
    )
    if (promptRes && promptRes.accepted === false) {
      throw new Error('DSH session rejected prompt')
    }
    const waited = await this.sc.wait(
      {
        sessionId,
        afterSeq,
        timeoutMs: this.turnTimeoutMs,
        maxMessages: 24,
      },
      signal,
    )
    if (waited.reason === 'timeout' || waited.state?.running === true) {
      throw new Error(`DSH turn incomplete: reason=${waited.reason}`)
    }
    const text = extractAssistantTextFromWaitOutput(waited.output?.records)
    const cursor = typeof waited.state?.cursor === 'number' ? waited.state.cursor : afterSeq
    return { text, cursor, reason: waited.reason }
  }

  private isExternalNode(nodeId: string | null | undefined): boolean {
    if (!nodeId) return false
    const node = this.store.getNode(nodeId)
    return node?.kind === 'external_agent'
  }

  private async runExploreTurn(taskId: string): Promise<void> {
    if (this.stopped || this.inFlight.has(taskId)) return
    const task = this.store.getTask(taskId)
    if (!task || task.paused || task.stage !== 'confirm') return
    if (this.isExternalNode(task.assignedNodeId) || this.isExternalNode(task.claimedByNodeId)) return
    const project = this.resolveProject(task.projectId)
    if (!project) return

    const abort = new AbortController()
    this.inFlight.set(taskId, { role: 'explore', specVersion: task.specVersion, sessionId: '', abort })
    let sessionId = ''
    let runId: string | null = null
    try {
      const nodeId = await this.pickNodeId(task, 'explore')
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
        sessionId = await this.createRealSession(
          project.rootPath,
          `[摸底] ${task.title.slice(0, 28)}`,
          nodeId,
          abort.signal,
          project.name,
        )
      }
      if (abort.signal.aborted || this.stopped) {
        this.safeCancelSession(sessionId)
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
      const result = await this.runTurn(sessionId, prompt, afterSeq, abort.signal)
      this.exploreSessionByTask.set(taskId, { sessionId, lastCursor: result.cursor })

      const still = this.isTaskStillValid(taskId, task.specVersion, abort.signal)
      if (!still) {
        this.store.completeRun({
          runId: run.id,
          submittedSpecVersion: task.specVersion,
          outcome: 'failed',
          summary: 'Cancelled or fenced by newer specVersion',
        })
        return
      }

      const replyText = result.text || '（本机 DSH 会话已完成摸底但未返回文本，可点击「查看 AI 执行过程」查看完整轨迹。）'
      this.store.completeRun({
        runId: run.id,
        submittedSpecVersion: task.specVersion,
        outcome: 'accepted',
        summary: replyText.slice(0, 300),
      })
      this.store.appendMessage({
        taskId: task.id,
        senderKind: 'ai',
        senderId: nodeId,
        senderSessionId: sessionId,
        content: replyText,
      })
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
      if (this.inFlight.get(taskId)?.abort === abort) {
        this.inFlight.delete(taskId)
      }
    }
  }

  private async runImplementAndVerify(taskId: string): Promise<void> {
    if (this.stopped || this.inFlight.has(taskId)) return
    const task0 = this.store.getTask(taskId)
    if (!task0 || task0.paused || (task0.stage !== 'queued' && task0.stage !== 'developing')) return
    if (this.isExternalNode(task0.assignedNodeId) || this.isExternalNode(task0.claimedByNodeId)) return
    const project = this.resolveProject(task0.projectId)
    if (!project) return

    const abort = new AbortController()
    this.inFlight.set(taskId, { role: 'implement', specVersion: task0.specVersion, sessionId: '', abort })
    let runId: string | null = null
    let implSessionId = ''
    let implSummary = ''
    let nodeId = ''
    let execCwd = project.rootPath
    let branchName: string | null = null
    let baseHeadSha: string | null = null

    try {
      const picked = await this.pickNodeId(task0, 'implement')
      if (!picked) {
        this.store.markStoppedOffline(task0.id, task0.assignedNodeId || 'dsh:default', '本机暂无在线 DSH 模型节点')
        return
      }
      nodeId = picked
      if (abort.signal.aborted || this.stopped) return
      let current = task0
      if (current.stage === 'queued') {
        current = this.harnessPool.dispatchOrClaimTask({
          taskId: current.id,
          nodeId,
          expectedSpecVersion: current.specVersion,
        })
      }

      if (project.isGitRepo) {
        const existingWt = getTaskWorktree(this.store, current.id)
        if (existingWt && existsSync(existingWt.worktreePath)) {
          execCwd = existingWt.worktreePath
          branchName = existingWt.branchName
          baseHeadSha = existingWt.baseHeadSha
        } else {
          const wt = createTaskWorktree({
            projectRoot: project.rootPath,
            projectId: project.id,
            taskId: current.id,
            dshHome: this.dshHome,
          })
          upsertTaskWorktree(this.store, {
            taskId: current.id,
            projectId: project.id,
            worktreePath: wt.worktreePath,
            branchName: wt.branchName,
            baseHeadSha: wt.baseHeadSha,
          })
          attachWorkspaceNodeModulesJunctions(project.rootPath, wt.worktreePath)
          execCwd = wt.worktreePath
          branchName = wt.branchName
          baseHeadSha = wt.baseHeadSha
        }
      }

      implSessionId = await this.createRealSession(
        execCwd,
        `[开发] ${current.title.slice(0, 28)}`,
        nodeId,
        abort.signal,
      )
      if (abort.signal.aborted || this.stopped) {
        this.safeCancelSession(implSessionId)
        return
      }
      this.inFlight.set(taskId, {
        role: 'implement',
        specVersion: current.specVersion,
        sessionId: implSessionId,
        abort,
      })

      const run = this.store.registerRun({
        taskId: current.id,
        specVersion: current.specVersion,
        role: 'implement',
        nodeId,
        sessionId: implSessionId,
      })
      runId = run.id

      this.store.appendMessage({
        taskId: current.id,
        senderKind: 'ai',
        senderId: nodeId,
        senderSessionId: implSessionId,
        content: project.isGitRepo
          ? `已创建仓外隔离副本（分支 \`${branchName}\`）并拉起本机 DSH 会话开始实现。你可以点击「查看 AI 执行过程」实时围观。`
          : '已拉起本机 DSH 会话在目录内串行实现（非 Git 文件夹无分支隔离）。',
      })

      const prompt = buildImplementPrompt({
        task: current,
        execCwd,
        isGitWorktree: project.isGitRepo,
        recentMessages: this.store.listMessages(current.id),
      })
      const turnRes = await this.runTurn(implSessionId, prompt, -1, abort.signal)
      implSummary = turnRes.text || '开发会话已完成执行。'

      const still = this.isTaskStillValid(taskId, current.specVersion, abort.signal)
      if (!still) {
        this.store.completeRun({
          runId: run.id,
          submittedSpecVersion: current.specVersion,
          outcome: 'failed',
          summary: 'Cancelled or fenced by newer specVersion',
        })
        return
      }

      // Stage & commit clean changes inside isolated worktree branch (NEVER main!)
      if (project.isGitRepo && branchName) {
        const preGate = runMechanicalGate({
          worktreePath: execCwd,
          baseRef: baseHeadSha ?? undefined,
        })
        if (preGate.pathPolicy.status !== 'blocked') {
          const st = runGit(execCwd, ['status', '--porcelain=v1'])
          if (st.ok && st.stdout.trim().length > 0) {
            const addRes = runGit(execCwd, ['add', '-A', '--', '.', ':!node_modules'])
            if (!addRes.ok) {
              this.logger?.warn?.('dsh-task-board: worktree git add failed:', addRes.stderr)
            } else {
              const commitRes = runGit(execCwd, [
                '-c',
                'user.name=DSH Task Board',
                '-c',
                'user.email=tb@local.invalid',
                'commit',
                '-m',
                `feat(task): ${current.title.slice(0, 60)} (v${current.specVersion})`,
              ])
              if (!commitRes.ok) {
                this.logger?.warn?.('dsh-task-board: worktree git commit failed:', commitRes.stderr)
              }
            }
          }
        }
      }

      this.store.completeRun({
        runId: run.id,
        submittedSpecVersion: current.specVersion,
        outcome: 'accepted',
        summary: implSummary.slice(0, 400),
      })
      this.store.transitionStage({
        taskId: current.id,
        toStage: 'verifying',
        expectedSpecVersion: current.specVersion,
        reason: 'implement_completed',
      })
      this.store.appendMessage({
        taskId: current.id,
        senderKind: 'ai',
        senderId: nodeId,
        senderSessionId: implSessionId,
        content: `开发已完成，准备进入双关自动检查：\n${implSummary.slice(0, 600)}`,
      })
    } catch (err) {
      if (runId) {
        try {
          this.store.completeRun({
            runId,
            submittedSpecVersion: task0.specVersion,
            outcome: 'failed',
            summary: err instanceof Error ? err.message : String(err),
          })
        } catch {
          // Ignore teardown error
        }
      }
      if (!abort.signal.aborted && !this.stopped) {
        this.store.appendMessage({
          taskId: task0.id,
          senderKind: 'system',
          senderId: 'orchestrator',
          content: `开发会话异常中断：${err instanceof Error ? err.message : String(err)}`,
        })
      }
      return
    } finally {
      if (this.inFlight.get(taskId)?.abort === abort) {
        this.inFlight.delete(taskId)
      }
    }

    await this.runVerifyAndReview(taskId, implSummary, implSessionId, nodeId)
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
        resolveProject: (pid) => this.resolveProject(pid),
        pickNodeId: (t, role, forbid) => this.pickNodeId(t, role, forbid),
        createRealSession: (cwd, title, nodeId, sig) =>
          this.createRealSession(cwd, title, nodeId, sig),
        cancelSession: (sid) => this.safeCancelSession(sid),
        runTurn: (sid, prompt, afterSeq, sig) => this.runTurn(sid, prompt, afterSeq, sig),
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
