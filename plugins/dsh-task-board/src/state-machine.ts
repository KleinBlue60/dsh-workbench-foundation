import { createHash } from 'node:crypto'
import {
  BoardDomainError,
  TERMINAL_TASK_STAGES,
  type TaskRecord,
  type TaskStage,
  type TaskSubstepRecord,
} from './types.js'

/**
 * Allowed stage transitions matching the v20 controlled-drag & workflow matrix.
 * Direct skips (e.g. confirm -> testing, developing -> done) are hard-blocked.
 */
const ALLOWED_STAGE_TRANSITIONS: Readonly<Record<TaskStage, ReadonlySet<TaskStage>>> = {
  confirm: new Set<TaskStage>(['queued', 'cancelled']),
  queued: new Set<TaskStage>(['confirm', 'developing', 'cancelled']),
  developing: new Set<TaskStage>(['confirm', 'queued', 'verifying', 'cancelled']),
  verifying: new Set<TaskStage>(['confirm', 'developing', 'testing', 'cancelled']),
  testing: new Set<TaskStage>(['confirm', 'developing', 'pr_open', 'done', 'cancelled']),
  pr_open: new Set<TaskStage>(['developing', 'done', 'cancelled']),
  done: new Set<TaskStage>([]),
  cancelled: new Set<TaskStage>([]),
}

const PAUSABLE_STAGES: ReadonlySet<TaskStage> = new Set<TaskStage>(['developing', 'verifying'])

export function isTaskActive(stage: TaskStage): boolean {
  return !TERMINAL_TASK_STAGES.has(stage)
}

export function canTransitionStage(from: TaskStage, to: TaskStage): boolean {
  if (from === to) return false
  return ALLOWED_STAGE_TRANSITIONS[from].has(to)
}

export function assertLegalStageTransition(task: TaskRecord, to: TaskStage): void {
  if (!canTransitionStage(task.stage, to)) {
    throw new BoardDomainError(
      'INVALID_STAGE_TRANSITION',
      `Illegal stage transition: "${task.stage}" -> "${to}" for task "${task.id}"`,
      409,
      { taskId: task.id, from: task.stage, to },
    )
  }
  if (to === 'queued' && task.stage === 'confirm' && task.specVersion < 1) {
    throw new BoardDomainError(
      'INVALID_STAGE_TRANSITION',
      `Task "${task.id}" must lock spec (specVersion >= 1) before entering queued stage`,
      409,
      { taskId: task.id, specVersion: task.specVersion },
    )
  }
  if (task.stoppedReason && to !== 'cancelled' && to !== 'confirm') {
    throw new BoardDomainError(
      'TASK_STOPPED_OFFLINE',
      `Task "${task.id}" is stopped due to offline/errored node (${task.stoppedReason}); wait for recovery or manually reassign first`,
      409,
      { taskId: task.id, stoppedReason: task.stoppedReason, stoppedNodeId: task.stoppedNodeId },
    )
  }
}

/**
 * §5.4 Rule 2: Pause is ONLY permitted for claimed in-progress tasks (`developing` / `verifying`).
 * `confirm`, `queued`, `testing`, `pr_open`, `done`, `cancelled`, and unclaimed tasks cannot pause.
 */
export function assertCanPause(task: TaskRecord): void {
  if (!PAUSABLE_STAGES.has(task.stage)) {
    throw new BoardDomainError(
      'PAUSE_FORBIDDEN',
      `Cannot pause task "${task.id}" in stage "${task.stage}" (only active developing/verifying tasks can be paused)`,
      409,
      { taskId: task.id, stage: task.stage },
    )
  }
  if (!task.claimedByNodeId) {
    throw new BoardDomainError(
      'PAUSE_FORBIDDEN',
      `Cannot pause unclaimed task "${task.id}" (must be claimed and actively running)`,
      409,
      { taskId: task.id, stage: task.stage },
    )
  }
  if (task.stoppedReason) {
    throw new BoardDomainError(
      'TASK_STOPPED_OFFLINE',
      `Task "${task.id}" is already stopped due to node unavailability (${task.stoppedReason})`,
      409,
      { taskId: task.id, stoppedReason: task.stoppedReason },
    )
  }
  if (task.paused) {
    throw new BoardDomainError('PAUSE_FORBIDDEN', `Task "${task.id}" is already paused`, 409, {
      taskId: task.id,
    })
  }
}

export function assertCanResume(task: TaskRecord): void {
  if (!task.paused) {
    throw new BoardDomainError('PAUSE_FORBIDDEN', `Task "${task.id}" is not paused`, 409, {
      taskId: task.id,
    })
  }
  if (task.stoppedReason) {
    throw new BoardDomainError(
      'TASK_STOPPED_OFFLINE',
      `Task "${task.id}" cannot resume while stopped for offline node (${task.stoppedReason})`,
      409,
      { taskId: task.id, stoppedReason: task.stoppedReason },
    )
  }
}

export function assertSpecVersionFence(
  task: Pick<TaskRecord, 'id' | 'specVersion'>,
  expectedSpecVersion: number,
): void {
  if (!Number.isInteger(expectedSpecVersion) || expectedSpecVersion < 0) {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `expectedSpecVersion must be a non-negative integer, got ${String(expectedSpecVersion)}`,
      400,
    )
  }
  if (expectedSpecVersion !== task.specVersion) {
    throw new BoardDomainError(
      'STALE_SPEC_VERSION',
      `Stale specVersion for task "${task.id}": expected v${task.specVersion}, received v${expectedSpecVersion}`,
      409,
      {
        taskId: task.id,
        currentSpecVersion: task.specVersion,
        submittedSpecVersion: expectedSpecVersion,
      },
    )
  }
}

/**
 * Gate 2 anti-cheat invariant: blind review session MUST NOT equal the implementer session.
 */
export function assertDistinctReviewSession(
  implementerSessionId: string | null | undefined,
  reviewerSessionId: string,
): void {
  const reviewer = reviewerSessionId.trim()
  if (!reviewer) {
    throw new BoardDomainError('INVALID_INPUT', 'reviewerSessionId must be non-empty', 400)
  }
  const implementer = implementerSessionId?.trim()
  if (implementer && implementer === reviewer) {
    throw new BoardDomainError(
      'SAME_SESSION_REVIEW_FORBIDDEN',
      `Independent blind review cannot share implementer session "${reviewer}"`,
      409,
      { sessionId: reviewer },
    )
  }
}

/**
 * SHA-256 over `\r\n`-normalized text so Windows/POSIX line endings never cause spec hash drift.
 */
export function normalizeTextHash(text: string): string {
  const normalized = text.replace(/\r\n/g, '\n')
  return createHash('sha256').update(normalized, 'utf8').digest('hex')
}

const PAUSE_NEGATION_RE = /(?:先别|不要|别|不用|不必|切勿|千万别|do\s+not|don't|dont)\s*(?:暂停|停下|停止|pause|stop)/i
const PAUSE_POSITIVE_RE = /(?:^|[\s，,。!！?？;；])(?:暂停|先暂停|停一下|停下来|先停下|pause|hold\s+on)(?:$|[\s，,。!！?？;；]|吧|一下|任务|当前)/i

export function assertSubstepsJoinBarrier(
  taskId: string,
  toStage: TaskStage,
  substeps: ReadonlyArray<Pick<TaskSubstepRecord, 'id' | 'title' | 'status' | 'stale'>>,
): void {
  if (toStage !== 'verifying' && toStage !== 'done') return
  const blocking = substeps.filter(
    (s) => s.stale || (s.status !== 'passed' && s.status !== 'integrated'),
  )
  if (blocking.length > 0) {
    throw new BoardDomainError(
      'INVALID_STAGE_TRANSITION',
      `Cannot transition task "${taskId}" to "${toStage}" while ${blocking.length} unfinished or stale substep(s) remain`,
      409,
      {
        taskId,
        toStage,
        blockingSubstepIds: blocking.map((b) => b.id),
      },
    )
  }
}

export function assertSubstepWriteAllowed(
  task: Pick<TaskRecord, 'id' | 'specVersion'>,
  kind: string,
): void {
  if (kind === 'write_code' && task.specVersion < 1) {
    throw new BoardDomainError(
      'INVALID_STAGE_TRANSITION',
      `Cannot create write_code substep for task "${task.id}" before locking spec (specVersion >= 1)`,
      409,
      { taskId: task.id, specVersion: task.specVersion },
    )
  }
}

/**
 * §5.4 Rule 2 helper: detects explicit user pause intent while rejecting negated phrases
 * such as "先别暂停" or "don't pause".
 */
export function detectPauseIntent(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (PAUSE_NEGATION_RE.test(trimmed)) return false
  return PAUSE_POSITIVE_RE.test(trimmed)
}
