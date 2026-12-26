import { existsSync } from 'node:fs'
import { attachWorkspaceNodeModulesJunctions, buildImplementPrompt } from './dsh-orchestrator-helpers.js'
import {
  createRealOrchestratorSession,
  pickOrchestratorNodeId,
  promoteTaskAttachmentsToPromptParts,
  runOrchestratorTurn,
  safeCancelOrchestratorSession,
  type DshFileUploadsLike,
  type DshSessionControllerLike,
  type DshWorkspaceRegistryLike,
} from './dsh-orchestrator-session.js'
import type { DshModelDiscovery } from './dsh-model-discovery.js'
import type { HarnessPool } from './harness-pool.js'
import { runMechanicalGate } from './mechanical-gate.js'
import { runGit } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import { getTaskWorktree, upsertTaskWorktree } from './store-slice2.js'
import type { ProjectRecord, TaskRecord } from './types.js'
import { createTaskWorktree } from './worktree-manager.js'

export interface PreparedExecutionWorktree {
  execCwd: string
  branchName: string | null
  baseHeadSha: string | null
}

/**
 * Resolves or creates the out-of-repo git worktree for a task implementation run,
 * reusing an existing on-disk worktree when present and attaching `node_modules` junctions.
 */
export function prepareTaskExecutionWorktree(deps: {
  store: TaskBoardStore
  task: TaskRecord
  project: ProjectRecord
  dshHome?: string
}): PreparedExecutionWorktree {
  if (!deps.project.isGitRepo) {
    return { execCwd: deps.project.rootPath, branchName: null, baseHeadSha: null }
  }
  const existingWt = getTaskWorktree(deps.store, deps.task.id)
  if (existingWt && existsSync(existingWt.worktreePath)) {
    return {
      execCwd: existingWt.worktreePath,
      branchName: existingWt.branchName,
      baseHeadSha: existingWt.baseHeadSha,
    }
  }
  const wt = createTaskWorktree({
    projectRoot: deps.project.rootPath,
    projectId: deps.project.id,
    taskId: deps.task.id,
    dshHome: deps.dshHome,
  })
  upsertTaskWorktree(deps.store, {
    taskId: deps.task.id,
    projectId: deps.project.id,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseHeadSha: wt.baseHeadSha,
  })
  attachWorkspaceNodeModulesJunctions(deps.project.rootPath, wt.worktreePath)
  return { execCwd: wt.worktreePath, branchName: wt.branchName, baseHeadSha: wt.baseHeadSha }
}

/**
 * Stages and commits clean edits strictly inside the isolated task worktree branch
 * (never touching the main branch) when Gate 1 path policy is not hard-blocked.
 */
export function commitWorktreeChangesIfClean(input: {
  execCwd: string
  branchName: string | null
  baseHeadSha: string | null
  isGitRepo: boolean
  task: TaskRecord
  logger?: { warn?: (...args: unknown[]) => void }
}): boolean {
  if (!input.isGitRepo || !input.branchName) return false
  const preGate = runMechanicalGate({ worktreePath: input.execCwd, baseRef: input.baseHeadSha ?? undefined })
  if (preGate.pathPolicy.status === 'blocked') return false
  const st = runGit(input.execCwd, ['status', '--porcelain=v1'])
  if (!st.ok || st.stdout.trim().length === 0) return false
  const addRes = runGit(input.execCwd, ['add', '-A', '--', '.', ':!node_modules'])
  if (!addRes.ok) {
    input.logger?.warn?.('dsh-task-board: worktree git add failed:', addRes.stderr)
    return false
  }
  const commitRes = runGit(input.execCwd, [
    '-c', 'user.name=DSH Task Board',
    '-c', 'user.email=tb@local.invalid',
    'commit', '-m', `feat(task): ${input.task.title.slice(0, 60)} (v${input.task.specVersion})`,
  ])
  if (!commitRes.ok) {
    input.logger?.warn?.('dsh-task-board: worktree git commit failed:', commitRes.stderr)
    return false
  }
  return true
}

export interface ImplementPhaseDeps {
  store: TaskBoardStore
  harnessPool: HarnessPool
  sc: DshSessionControllerLike
  workspaceRegistry?: DshWorkspaceRegistryLike
  discovery: DshModelDiscovery | null
  fileUploads?: DshFileUploadsLike
  dshHome?: string
  turnTimeoutMs: number
  isStopped: () => boolean
  setInFlight: (taskId: string, turn: { role: 'implement'; specVersion: number; sessionId: string; abort: AbortController }) => void
  clearInFlight: (taskId: string, abort: AbortController) => void
  isTaskStillValid: (taskId: string, expectedSpecVersion: number, signal: AbortSignal) => TaskRecord | null
  logger?: { warn?: (...args: unknown[]) => void }
}

/**
 * Executes Phase B (`queued` / `developing`): prepares isolated worktree, launches real DSH
 * session, promotes task attachments into `PromptContentPart[]`, runs turn, commits clean diff,
 * and transitions to `verifying`. Returns handoff details for Phase C or `null` if halted.
 */
export async function executeImplementPhase(
  deps: ImplementPhaseDeps,
  task0: TaskRecord,
  project: ProjectRecord,
): Promise<{ implSummary: string; implSessionId: string; nodeId: string } | null> {
  const abort = new AbortController()
  deps.setInFlight(task0.id, { role: 'implement', specVersion: task0.specVersion, sessionId: '', abort })
  let runId: string | null = null
  let implSessionId = ''
  let implSummary = ''
  let nodeId = ''

  try {
    const picked = await pickOrchestratorNodeId({
      store: deps.store,
      discovery: deps.discovery,
      task: task0,
      role: 'implement',
    })
    if (!picked) {
      deps.store.markStoppedOffline(task0.id, task0.assignedNodeId || 'dsh:default', '本机暂无在线 DSH 模型节点')
      return null
    }
    nodeId = picked
    if (abort.signal.aborted || deps.isStopped()) return null
    let current = task0
    if (current.stage === 'queued') {
      current = deps.harnessPool.dispatchOrClaimTask({
        taskId: current.id,
        nodeId,
        expectedSpecVersion: current.specVersion,
      })
    }

    const wt = prepareTaskExecutionWorktree({ store: deps.store, task: current, project, dshHome: deps.dshHome })
    implSessionId = await createRealOrchestratorSession({
      sc: deps.sc,
      workspaceRegistry: deps.workspaceRegistry,
      discovery: deps.discovery,
      cwd: wt.execCwd,
      title: `[开发] ${current.title.slice(0, 28)}`,
      nodeId,
      signal: abort.signal,
      logger: deps.logger,
    })
    if (abort.signal.aborted || deps.isStopped()) {
      safeCancelOrchestratorSession(deps.sc, implSessionId)
      return null
    }
    deps.setInFlight(task0.id, { role: 'implement', specVersion: current.specVersion, sessionId: implSessionId, abort })

    const run = deps.store.registerRun({
      taskId: current.id,
      specVersion: current.specVersion,
      role: 'implement',
      nodeId,
      sessionId: implSessionId,
    })
    runId = run.id

    deps.store.appendMessage({
      taskId: current.id,
      senderKind: 'ai',
      senderId: nodeId,
      senderSessionId: implSessionId,
      content: project.isGitRepo
        ? `已创建仓外隔离副本（分支 \`${wt.branchName}\`）并拉起本机 DSH 会话开始实现。你可以点击「查看 AI 执行过程」实时围观。`
        : '已拉起本机 DSH 会话在目录内串行实现（非 Git 文件夹无分支隔离）。',
    })

    const prompt = buildImplementPrompt({
      task: current,
      execCwd: wt.execCwd,
      isGitWorktree: project.isGitRepo,
      recentMessages: deps.store.listMessages(current.id),
    })
    const promoted = await promoteTaskAttachmentsToPromptParts({
      store: deps.store,
      taskId: current.id,
      sessionId: implSessionId,
      dshHome: deps.dshHome,
      fileUploads: deps.fileUploads,
      signal: abort.signal,
      logger: deps.logger,
    })
    const turnRes = await runOrchestratorTurn({
      sc: deps.sc,
      turnTimeoutMs: deps.turnTimeoutMs,
      sessionId: implSessionId,
      promptText: prompt,
      afterSeq: -1,
      signal: abort.signal,
      promoted,
      logger: deps.logger,
    })
    implSummary = turnRes.text || '开发会话已完成执行。'

    if (!deps.isTaskStillValid(task0.id, current.specVersion, abort.signal)) {
      deps.store.completeRun({
        runId: run.id,
        submittedSpecVersion: current.specVersion,
        outcome: 'failed',
        summary: 'Cancelled or fenced by newer specVersion',
      })
      return null
    }

    commitWorktreeChangesIfClean({
      execCwd: wt.execCwd,
      branchName: wt.branchName,
      baseHeadSha: wt.baseHeadSha,
      isGitRepo: project.isGitRepo,
      task: current,
      logger: deps.logger,
    })

    deps.store.completeRun({
      runId: run.id,
      submittedSpecVersion: current.specVersion,
      outcome: 'accepted',
      summary: implSummary.slice(0, 400),
    })
    deps.store.transitionStage({
      taskId: current.id,
      toStage: 'verifying',
      expectedSpecVersion: current.specVersion,
      reason: 'implement_completed',
    })
    deps.store.appendMessage({
      taskId: current.id,
      senderKind: 'ai',
      senderId: nodeId,
      senderSessionId: implSessionId,
      content: `开发已完成，准备进入双关自动检查：\n${implSummary.slice(0, 600)}`,
    })
    return { implSummary, implSessionId, nodeId }
  } catch (err) {
    if (runId) {
      try {
        deps.store.completeRun({
          runId,
          submittedSpecVersion: task0.specVersion,
          outcome: 'failed',
          summary: err instanceof Error ? err.message : String(err),
        })
      } catch {
        // Ignore teardown error
      }
    }
    if (!abort.signal.aborted && !deps.isStopped()) {
      deps.store.appendMessage({
        taskId: task0.id,
        senderKind: 'system',
        senderId: 'orchestrator',
        content: `开发会话异常中断：${err instanceof Error ? err.message : String(err)}`,
      })
    }
    return null
  } finally {
    deps.clearInFlight(task0.id, abort)
  }
}
