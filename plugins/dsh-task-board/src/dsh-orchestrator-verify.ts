import { existsSync } from 'node:fs'
import {
  buildBlindReviewPrompt,
  parseBlindReviewVerdict,
  writeDeliveryReportHtml,
} from './dsh-orchestrator-helpers.js'
import { buildBlindReviewPacket, runMechanicalGate } from './mechanical-gate.js'
import type { PreviewManager } from './preview-manager.js'
import { runGit } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import {
  getTaskWorktree,
  listSubsteps,
  recordTaskFailureAttempt,
  resetTaskCircuitBreaker,
  updateTaskWorktreeHash,
} from './store-slice2.js'
import type { ProjectRecord, TaskRecord } from './types.js'

export interface VerifyReviewDeps {
  store: TaskBoardStore
  previewManager: PreviewManager
  dshHome?: string
  isStopped: () => boolean
  hasInFlight: (taskId: string) => boolean
  setInFlight: (taskId: string, turn: { role: 'review'; specVersion: number; sessionId: string; abort: AbortController }) => void
  clearInFlight: (taskId: string, abort: AbortController) => void
  resolveProject: (projectId: string) => ProjectRecord | null
  pickNodeId: (task: TaskRecord, role: 'review', forbidNodeId?: string) => Promise<string | null>
  createRealSession: (cwd: string, title: string, nodeId: string, signal: AbortSignal) => Promise<string>
  cancelSession?: (sessionId: string) => void
  runTurn: (
    sessionId: string,
    promptText: string,
    afterSeq: number,
    signal: AbortSignal,
  ) => Promise<{ text: string; cursor: number; reason: string }>
  isTaskStillValid: (taskId: string, expectedSpecVersion: number, signal: AbortSignal) => TaskRecord | null
  logWarn?: (msg: string, err?: unknown) => void
}

/**
 * Executes Phase C:
 * 1. Gate 1 deterministic mechanical check & artifact hash persistence
 * 2. Gate 2 fresh-context blind review in a brand-new real DSH session
 * 3. Safe HTML delivery report generation & preview registration -> `testing`
 */
export async function executeVerifyAndReview(
  deps: VerifyReviewDeps,
  taskId: string,
  implSummary: string,
  explicitImplSessionId?: string,
  explicitImplNodeId?: string,
): Promise<void> {
  const { store } = deps
  if (deps.isStopped() || deps.hasInFlight(taskId)) return
  const task = store.getTask(taskId)
  if (!task || task.paused || task.stage !== 'verifying') return
  const project = deps.resolveProject(task.projectId)
  if (!project) return

  const wt = project.isGitRepo ? getTaskWorktree(store, task.id) : null
  const wtPath = wt && existsSync(wt.worktreePath) ? wt.worktreePath : undefined
  const activeSubsteps = listSubsteps(store, task.id).filter(
    (s) => s.kind === 'write_code' && s.allowedPaths.length > 0,
  )
  const allowedPaths =
    activeSubsteps.length > 0
      ? Array.from(new Set(activeSubsteps.flatMap((s) => s.allowedPaths)))
      : undefined

  const gate = runMechanicalGate({
    worktreePath: wtPath,
    baseRef: wt?.baseHeadSha ?? undefined,
    allowedPaths,
  })
  if (gate.artifactHash && wt) {
    updateTaskWorktreeHash(store, task.id, gate.artifactHash)
  }

  store.writeControlTx((_db, emit) => {
    emit({
      type: 'task.gate_evaluated',
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        passed: gate.passed,
        pathPolicyStatus: gate.pathPolicy.status,
        violationCount: gate.violations.length,
        artifactHash: gate.artifactHash,
        violations: gate.violations,
      },
    })
  })

  if (!gate.passed) {
    const { evaluation } = recordTaskFailureAttempt(store, {
      taskId: task.id,
      rawFailureLog: gate.violations.join('\n') || 'mechanical_gate_failed',
      diffHash: gate.artifactHash,
    })
    store.appendMessage({
      taskId: task.id,
      senderKind: 'system',
      senderId: 'mechanical-gate',
      content: evaluation.tripped
        ? `第 1 关机械检查未通过且触发熔断（${evaluation.reason}）：${gate.violations.join('；')}。请人工决定处理方式。`
        : `第 1 关机械检查未通过，自动退回修改：${gate.violations.join('；')}`,
    })
    if (!evaluation.tripped) {
      store.transitionStage({
        taskId: task.id,
        toStage: 'developing',
        expectedSpecVersion: task.specVersion,
        reason: 'gate_rejected_rework',
      })
    }
    return
  }

  resetTaskCircuitBreaker(store, task.id)

  const runs = store.listRuns(task.id).filter(
    (r) => r.role === 'implement' && r.specVersion === task.specVersion,
  )
  const lastImpl = runs[runs.length - 1]
  const implSessionId = explicitImplSessionId || lastImpl?.sessionId || ''
  const implNodeId = explicitImplNodeId || lastImpl?.nodeId || ''
  if (task.reviewerNodeId && store.getNode(task.reviewerNodeId)?.kind === 'external_agent') {
    return
  }
  const reviewNodeId = await deps.pickNodeId(task, 'review', implNodeId)
  if (!reviewNodeId) {
    store.markStoppedOffline(
      task.id,
      task.reviewerNodeId || 'dsh:default',
      '盲审节点离线，已停线等待恢复或改派',
    )
    return
  }

  const abort = new AbortController()
  let revRunId: string | null = null
  deps.setInFlight(taskId, {
    role: 'review',
    specVersion: task.specVersion,
    sessionId: '',
    abort,
  })
  try {
    const diffRes = wtPath
      ? runGit(wtPath, wt?.baseHeadSha ? ['diff', `${wt.baseHeadSha}...HEAD`] : ['diff', 'HEAD'])
      : { ok: true, stdout: '' }
    const packet = buildBlindReviewPacket({ task, gateResult: gate })
    const reviewSessionId = await deps.createRealSession(
      wtPath ?? project.rootPath,
      `[盲审] ${task.title.slice(0, 28)}`,
      reviewNodeId,
      abort.signal,
    )
    if (abort.signal.aborted || deps.isStopped()) {
      deps.cancelSession?.(reviewSessionId)
      return
    }
    deps.setInFlight(taskId, {
      role: 'review',
      specVersion: task.specVersion,
      sessionId: reviewSessionId,
      abort,
    })

    const revRun = store.registerRun({
      taskId: task.id,
      specVersion: task.specVersion,
      role: 'review',
      nodeId: reviewNodeId,
      sessionId: reviewSessionId,
      implementerSessionId: implSessionId || undefined,
    })
    revRunId = revRun.id

    const prompt = buildBlindReviewPrompt({
      packet,
      diffExcerpt: diffRes.ok ? diffRes.stdout : '',
    })
    const revTurn = await deps.runTurn(reviewSessionId, prompt, -1, abort.signal)
    const reviewText = revTurn.text.trim()
      ? revTurn.text
      : 'VERDICT: REWORK\n独立盲审未返回明确审查结果，已按 Fail-Closed 退回复查。'

    if (!deps.isTaskStillValid(taskId, task.specVersion, abort.signal)) {
      store.completeRun({
        runId: revRun.id,
        submittedSpecVersion: task.specVersion,
        outcome: 'failed',
        summary: 'Cancelled or fenced by newer specVersion',
      })
      return
    }

    const verdict = parseBlindReviewVerdict(reviewText)
    store.completeRun({
      runId: revRun.id,
      submittedSpecVersion: task.specVersion,
      outcome: verdict === 'PASS' ? 'accepted' : 'failed',
      artifactHash: gate.artifactHash ?? undefined,
      summary: reviewText.slice(0, 400),
    })
    store.appendMessage({
      taskId: task.id,
      senderKind: 'ai',
      senderId: reviewNodeId,
      senderSessionId: reviewSessionId,
      content: reviewText,
    })

    if (verdict === 'REWORK') {
      const { evaluation } = recordTaskFailureAttempt(store, {
        taskId: task.id,
        rawFailureLog: `blind_review_rework:${reviewText.slice(0, 240)}`,
        diffHash: gate.artifactHash,
      })
      if (!evaluation.tripped) {
        store.transitionStage({
          taskId: task.id,
          toStage: 'developing',
          expectedSpecVersion: task.specVersion,
          reason: 'gate_rejected_rework',
        })
      } else {
        store.appendMessage({
          taskId: task.id,
          senderKind: 'system',
          senderId: 'blind-review',
          content: `独立盲审多次要求返工并触发熔断（${evaluation.reason}），请人工介入确认。`,
        })
      }
      return
    }

    const report = writeDeliveryReportHtml({
      dshHome: deps.dshHome,
      task,
      gate,
      implSummary: implSummary || lastImpl?.summary || '',
      reviewSummary: reviewText,
      branchName: wt?.branchName ?? null,
    })
    await deps.previewManager.registerPreview({
      taskId: task.id,
      kind: 'doc_media',
      docRoot: report.docRoot,
      artifactHash: gate.artifactHash,
      metadata: { entryFile: report.entryFile },
    })

    store.transitionStage({
      taskId: task.id,
      toStage: 'testing',
      expectedSpecVersion: task.specVersion,
      reason: 'gate_passed',
    })
    store.appendMessage({
      taskId: task.id,
      senderKind: 'system',
      senderId: 'task-board',
      content: '双关自动检查与独立盲审已通过，已生成沙箱交付报告，请你预览并核对验收。',
    })
  } catch (err) {
    if (revRunId) {
      try {
        store.completeRun({
          runId: revRunId,
          submittedSpecVersion: task.specVersion,
          outcome: 'failed',
          summary: err instanceof Error ? err.message : String(err),
        })
      } catch {
        // Ignore teardown error
      }
    }
    if (!abort.signal.aborted && !deps.isStopped()) {
      deps.logWarn?.('dsh-task-board: blind review failed', err)
      store.appendMessage({
        taskId: task.id,
        senderKind: 'system',
        senderId: 'blind-review',
        content: `独立盲审会话异常：${err instanceof Error ? err.message : String(err)}`,
      })
    }
  } finally {
    deps.clearInFlight(taskId, abort)
  }
}
