import type { Context } from 'cordis'
import type {
  DeclarativeFlowStep,
  DeclarativeStepFlow,
  ExecutionPermission,
} from '@workbench/shared'
import type { HandoffResult } from './handoff.js'
import type { StepPermissionEvaluation } from './permission.js'
import type { ManagedSessionRecord, TurnCompletionResult } from './session-router.js'

export interface StepExecutionResult {
  stepId: string
  sessionId: string
  adapterSessionId: string
  turnId: string
  outputText: string
  effectiveCwd?: string
  sandboxId?: string
  branchName?: string
  mergeReviewId?: string
  permissionEval: StepPermissionEvaluation
  handoffs: HandoffResult[]
}

export interface FlowExecutionResult {
  flowId: string
  steps: Record<string, StepExecutionResult>
  clampedSteps: string[]
}

export interface ExecuteFlowOptions {
  sourceCwd?: string
  workspaceId?: string
  sessionRequestedPermission?: ExecutionPermission
  reuseNodeModules?: boolean
  copyEnvFiles?: string[]
}

export interface SessionFlowRunnerHost {
  createManagedSession(input: {
    harnessId: string
    title?: string
    isolation: DeclarativeFlowStep['isolation']
    cwd?: string
    workspaceId?: string
    sessionRequestedPermission?: ExecutionPermission
    reuseNodeModules?: boolean
    copyEnvFiles?: string[]
  }): Promise<ManagedSessionRecord>
  sendTurnAndWait(input: {
    sessionId: string
    text: string
    stepPermission?: ExecutionPermission
  }): Promise<TurnCompletionResult>
}

export function topologicalSteps(steps: DeclarativeFlowStep[]): DeclarativeFlowStep[] {
  const byId = new Map(steps.map((s) => [s.stepId, s]))
  const visited = new Set<string>()
  const out: DeclarativeFlowStep[] = []
  const visit = (step: DeclarativeFlowStep) => {
    if (visited.has(step.stepId)) return
    visited.add(step.stepId)
    for (const depId of step.handoffFromStepIds ?? []) {
      const dep = byId.get(depId)
      if (dep) visit(dep)
    }
    out.push(step)
  }
  for (const s of steps) visit(s)
  return out
}

export function currentSyncOriginPlatform(): 'windows' | 'macos' | 'linux' {
  return process.platform === 'win32'
    ? 'windows'
    : process.platform === 'darwin'
      ? 'macos'
      : 'linux'
}

export async function executeDeclarativeFlow(
  ctx: Context,
  router: SessionFlowRunnerHost,
  flowInput: DeclarativeStepFlow,
  options: ExecuteFlowOptions,
): Promise<FlowExecutionResult> {
  const checked = ctx.rulePack.validateFlow(flowInput)
  if (!checked.ok) {
    throw new Error(`Flow validation failed: ${checked.errors.map((e) => e.message).join('; ')}`)
  }
  const flow = checked.flow
  const ordered = topologicalSteps(flow.steps)
  const results: Record<string, StepExecutionResult> = {}
  const clampedSteps: string[] = []
  const originPlatform = currentSyncOriginPlatform()

  for (const step of ordered) {
    const permEval = ctx.permission.evaluateStepPermission({
      harnessId: step.harnessId,
      stepPermission: step.permission,
      sessionRequested: options.sessionRequestedPermission,
    })
    if (permEval.clamped) {
      clampedSteps.push(step.stepId)
    }

    const session = await router.createManagedSession({
      harnessId: step.harnessId,
      title: `${flow.name}: ${step.title}`,
      isolation: step.isolation,
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : { cwd: options.sourceCwd }),
      sessionRequestedPermission: permEval.effective,
      reuseNodeModules: options.reuseNodeModules,
      copyEnvFiles: options.copyEnvFiles,
    })

    const handoffs: HandoffResult[] = []
    const handoffNotes: string[] = []
    for (const upId of step.handoffFromStepIds ?? []) {
      const up = results[upId]
      if (!up) continue
      const delivered = await ctx.handoff.deliver({
        fromStepId: up.stepId,
        fromSessionId: up.sessionId,
        sourceCwd: up.effectiveCwd,
        targetCwd: session.effectiveCwd,
        summaryText: up.outputText,
        policy: step.handoffPolicy,
      })
      handoffs.push(delivered)
      ctx.syncLog.append({
        channelId: session.channelId,
        componentId: 'comp-handoff',
        type: 'handoff.delivered',
        originPlatform,
        actorId: `step:${up.stepId}`,
        idempotencyKey: `flow:${flow.flowId}:${up.stepId}->${step.stepId}`,
        payload: {
          flowId: flow.flowId,
          fromStepId: up.stepId,
          toStepId: step.stepId,
          mode: delivered.mode,
          copiedFiles: delivered.copiedFiles,
          gitExcluded: delivered.gitExcluded,
        },
      })
      handoffNotes.push(
        delivered.handoffDir
          ? `[Handoff from ${up.stepId} (readonly dir: ${delivered.handoffDir})]\n${delivered.summaryText}`
          : `[Handoff from ${up.stepId}]\n${delivered.summaryText}`,
      )
    }

    const promptText = [...handoffNotes, step.instruction].filter(Boolean).join('\n\n')
    const turnRes = await router.sendTurnAndWait({
      sessionId: session.managedSessionId,
      text: promptText,
      stepPermission: step.permission,
    })

    const sandbox = session.sandboxId ? ctx.sandbox.getHandle(session.sandboxId) : undefined
    let mergeReviewId: string | undefined
    if (step.requiresMergeReview && session.sandboxId) {
      const gate = ctx.get('approvalGate') as
        | { createMergeReview: (i: { sessionId: string; summary?: string }) => Promise<{ reviewId: string }> }
        | undefined
      if (gate && typeof gate.createMergeReview === 'function') {
        const review = await gate.createMergeReview({
          sessionId: session.managedSessionId,
          summary: `Worktree review for step "${step.title}" (${step.harnessId})`,
        })
        mergeReviewId = review.reviewId
      }
    }

    ctx.syncLog.append({
      channelId: session.channelId,
      componentId: 'comp-session-router',
      type: 'step.completed',
      originPlatform,
      actorId: `harness:${step.harnessId}`,
      idempotencyKey: `flow:${flow.flowId}:step:${step.stepId}`,
      payload: {
        flowId: flow.flowId,
        stepId: step.stepId,
        sessionId: session.managedSessionId,
        turnId: turnRes.turnId,
        effectivePermission: permEval.effective,
        clamped: permEval.clamped,
      },
    })

    results[step.stepId] = {
      stepId: step.stepId,
      sessionId: session.managedSessionId,
      adapterSessionId: session.adapterSessionId,
      turnId: turnRes.turnId,
      outputText: turnRes.fullText,
      effectiveCwd: session.effectiveCwd,
      sandboxId: session.sandboxId,
      branchName: sandbox?.branchName,
      ...(mergeReviewId ? { mergeReviewId } : {}),
      permissionEval: permEval,
      handoffs,
    }
  }

  return {
    flowId: flow.flowId,
    steps: results,
    clampedSteps,
  }
}
