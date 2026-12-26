/**
 * Canonical domain types for `@workbench/dsh-task-board` (v20 SSOT).
 */

export type NodeConnState =
  | 'active_online'
  | 'standby_wakeable'
  | 'offline_pending'
  | 'error'
  | 'unavailable'

export type NodeLoadState = 'idle' | 'busy'

export const NODE_CONN_STATES: readonly NodeConnState[] = [
  'active_online',
  'standby_wakeable',
  'offline_pending',
  'error',
  'unavailable',
] as const

export type HarnessNodeKind = 'dsh_local' | 'external_agent'
export const HARNESS_NODE_KINDS: readonly HarnessNodeKind[] = ['dsh_local', 'external_agent'] as const

export function isHarnessNodeKind(value: unknown): value is HarnessNodeKind {
  return typeof value === 'string' && (HARNESS_NODE_KINDS as readonly string[]).includes(value)
}

export interface HarnessNodeRecord {
  id: string
  displayName: string
  kind: HarnessNodeKind
  connState: NodeConnState
  loadState: NodeLoadState
  declaredCapabilities: string[]
  verifiedCapabilities: string[]
  maxConcurrency: number
  errorReason: string | null
  lastHeartbeatAt: number | null
  createdAt: number
  updatedAt: number
}

export interface UpsertNodeInput {
  id: string
  displayName: string
  kind: HarnessNodeKind
  connState: NodeConnState
  loadState?: NodeLoadState
  declaredCapabilities?: string[]
  verifiedCapabilities?: string[]
  maxConcurrency?: number
  errorReason?: string | null
  lastHeartbeatAt?: number | null
}

export type ProjectStatus = 'active' | 'archived'

export interface ProjectRecord {
  id: string
  name: string
  rootPath: string
  isGitRepo: boolean
  defaultBranch: string | null
  status: ProjectStatus
  createdAt: number
  updatedAt: number
}

export interface CreateProjectInput {
  id?: string
  name: string
  rootPath: string
  isGitRepo?: boolean
  defaultBranch?: string | null
}

export type TaskStage =
  | 'confirm'
  | 'queued'
  | 'developing'
  | 'verifying'
  | 'testing'
  | 'pr_open'
  | 'done'
  | 'cancelled'

export const TASK_STAGES: readonly TaskStage[] = [
  'confirm',
  'queued',
  'developing',
  'verifying',
  'testing',
  'pr_open',
  'done',
  'cancelled',
] as const

export const TERMINAL_TASK_STAGES: ReadonlySet<TaskStage> = new Set<TaskStage>([
  'done',
  'cancelled',
])

export type DeviceTestTarget = 'both' | 'pc_only' | 'mobile_only'

export interface TaskAcceptanceItem {
  id: string
  label: string
  status: 'pending' | 'passed' | 'issue'
  note?: string
  frozen?: boolean
}

export interface TaskRecord {
  id: string
  projectId: string
  title: string
  summary: string
  stage: TaskStage
  specVersion: number
  lockedSpecText: string | null
  lockedSpecHash: string | null
  paused: boolean
  pausedAt: number | null
  stoppedReason: string | null
  stoppedNodeId: string | null
  claimedByNodeId: string | null
  assignedNodeId: string | null
  reviewerNodeId: string | null
  deviceTestTarget: DeviceTestTarget
  mustPreserveItemIds: string[]
  acceptanceItems: TaskAcceptanceItem[]
  reworkCount: number
  sameRootCauseStreak: number
  lastFailureFingerprint: string | null
  fingerprintHistory: string[]
  circuitBreakerReason: string | null
  stoppedHeadSha: string | null
  createdAt: number
  updatedAt: number
}

export interface CreateTaskInput {
  id?: string
  projectId: string
  title: string
  summary?: string
  assignedNodeId?: string | null
  reviewerNodeId?: string | null
  deviceTestTarget?: DeviceTestTarget
  acceptanceItems?: TaskAcceptanceItem[]
}

export type TaskMessageSenderKind = 'human' | 'ai' | 'system'
export const TASK_MESSAGE_SENDER_KINDS: readonly TaskMessageSenderKind[] = [
  'human',
  'ai',
  'system',
] as const

export function isTaskMessageSenderKind(value: unknown): value is TaskMessageSenderKind {
  return typeof value === 'string' && (TASK_MESSAGE_SENDER_KINDS as readonly string[]).includes(value)
}

export interface TaskMessageRecord {
  id: string
  taskId: string
  specVersion: number
  senderKind: TaskMessageSenderKind
  senderId: string
  senderSessionId: string | null
  targetRecipients: string[]
  replyToMessageId: string | null
  content: string
  attachments: string[]
  createdAt: number
}

export interface AppendMessageInput {
  id?: string
  taskId: string
  senderKind: TaskMessageSenderKind
  senderId: string
  senderSessionId?: string | null
  targetRecipients?: string[]
  replyToMessageId?: string | null
  content: string
  attachments?: string[]
}

export type TaskRunRole = 'research' | 'implement' | 'review'
export const TASK_RUN_ROLES: readonly TaskRunRole[] = ['research', 'implement', 'review'] as const
export type TaskRunStatus = 'running' | 'accepted' | 'rejected_stale_spec' | 'failed'
export type CompleteRunOutcome = 'accepted' | 'failed'
export const COMPLETE_RUN_OUTCOMES: readonly CompleteRunOutcome[] = ['accepted', 'failed'] as const

export function isTaskRunRole(value: unknown): value is TaskRunRole {
  return typeof value === 'string' && (TASK_RUN_ROLES as readonly string[]).includes(value)
}

export function isCompleteRunOutcome(value: unknown): value is CompleteRunOutcome {
  return typeof value === 'string' && (COMPLETE_RUN_OUTCOMES as readonly string[]).includes(value)
}

export interface TaskRunRecord {
  id: string
  taskId: string
  specVersion: number
  role: TaskRunRole
  nodeId: string
  sessionId: string
  status: TaskRunStatus
  summary: string | null
  artifactHash: string | null
  createdAt: number
  finishedAt: number | null
}

export interface RegisterRunInput {
  id?: string
  taskId: string
  specVersion: number
  role: TaskRunRole
  nodeId: string
  sessionId: string
  implementerSessionId?: string | null
}

export interface CompleteRunInput {
  runId: string
  submittedSpecVersion: number
  outcome: CompleteRunOutcome
  summary?: string | null
  artifactHash?: string | null
}

export type CompleteRunResult =
  | { accepted: true; run: TaskRunRecord }
  | {
      accepted: false
      code: 'STALE_SPEC_VERSION'
      currentSpecVersion: number
      submittedSpecVersion: number
      run: TaskRunRecord
    }

export type PreviewKind = 'web_app' | 'dsh_plugin' | 'cli_or_api' | 'doc_media'
export type PreviewStatus = 'active' | 'sleeping' | 'stopped'

export interface PreviewRegistrationRecord {
  id: string
  taskId: string
  kind: PreviewKind
  capTokenHash: string
  port: number | null
  pid: number | null
  processStartedAt: number | null
  round: number
  artifactHash: string | null
  status: PreviewStatus
  lastAccessedAt: number
  createdAt: number
}

export type MemoryOutboxKind =
  | 'locked_spec'
  | 'test_plan'
  | 'test_fingerprint'
  | 'milestone'
  | 'final_archive'

export type MemoryOutboxStatus = 'pending' | 'sent' | 'failed'

export interface MemoryOutboxRecord {
  id: number
  taskId: string
  specVersion: number
  kind: MemoryOutboxKind
  payload: Record<string, unknown>
  status: MemoryOutboxStatus
  attempts: number
  lastError: string | null
  nextRetryAt: number | null
  archiveRef: string | null
  createdAt: number
  sentAt: number | null
}

export type BoardEventType =
  | 'node.upserted'
  | 'node.heartbeat_timed_out'
  | 'project.created'
  | 'project.removed'
  | 'task.created'
  | 'task.spec_locked'
  | 'task.spec_bumped'
  | 'task.claimed'
  | 'task.stage_changed'
  | 'task.paused'
  | 'task.resumed'
  | 'task.stopped_offline'
  | 'task.reassigned'
  | 'task.cancelled'
  | 'task.message_added'
  | 'task.attachment_added'
  | 'task.attachment_deleted'
  | 'task.run_registered'
  | 'task.run_completed'
  | 'task.run_rejected_stale_spec'
  | 'task.substep_created'
  | 'task.substep_integrated'
  | 'task.substep_stale'
  | 'task.worktree_created'
  | 'task.gate_evaluated'
  | 'task.circuit_breaker_tripped'
  | 'preview.registered'
  | 'preview.slept'
  | 'preview.stopped'
  | 'preview.orphan_reclaimed'
  | 'task.testing_verdict'
  | 'task.signoff_recorded'
  | 'task.preflight_checked'
  | 'task.finalized'
  | 'task.cleanup_pending'
  | 'merge_queue.updated'
  | 'outbox.enqueued'
  | 'outbox.sent'
  | 'outbox.failed'

export interface BoardEventRecord {
  eventId: number
  type: BoardEventType
  projectId: string | null
  taskId: string | null
  specVersion: number | null
  payload: Record<string, unknown>
  createdAt: number
}

export type BoardErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_STAGE_TRANSITION'
  | 'PAUSE_FORBIDDEN'
  | 'TASK_STOPPED_OFFLINE'
  | 'STALE_SPEC_VERSION'
  | 'PROJECT_HAS_ACTIVE_TASKS'
  | 'SAME_SESSION_REVIEW_FORBIDDEN'
  | 'NODE_UNAVAILABLE'
  | 'NODE_CAPACITY_EXCEEDED'
  | 'CAPABILITY_MISSING'
  | 'PARALLEL_WRITE_FORBIDDEN_NON_GIT'
  | 'SUBSTEP_PATH_CONFLICT'
  | 'WORKTREE_BOUNDARY_VIOLATION'
  | 'GATE_VIOLATION'
  | 'CIRCUIT_BREAKER_OPEN'
  | 'PREVIEW_UNAVAILABLE'
  | 'INVALID_PREVIEW_PATH'
  | 'PREFLIGHT_BLOCKED'
  | 'BASELINE_CHOICE_REQUIRED'
  | 'ARTIFACT_HASH_MISMATCH'
  | 'MERGE_LOCK_HELD'
  | 'FORCE_PUSH_FORBIDDEN'
  | 'RUNNER_VALIDATION_FAILED'
  | 'TESTING_ISSUES_OPEN'
  | 'SCHEMA_VERSION_UNSUPPORTED'
  | 'DB_INTEGRITY_FAILED'
  | 'DB_MIGRATION_FAILED'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_NON_OWNER'
  | 'TOKEN_IN_QUERY_FORBIDDEN'
  | 'ADMIT_UNAVAILABLE'
  | 'PREVIEW_COMMAND_FORBIDDEN'
  | 'GIT_INVALID_REF'
  | 'SUBSTEP_CYCLE_DETECTED'
  | 'EVIDENCE_INTEGRITY_FAILED'
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_MIME_MISMATCH'
  | 'ATTACHMENT_QUOTA_EXCEEDED'
  | 'ATTACHMENT_NOT_FOUND'
  | 'APPROVAL_DENIED'
  | 'APPROVAL_EXPIRED'
  | 'APPROVAL_SUPERSEDED'
  | 'APPROVAL_ALREADY_RESOLVED'
  | 'APPROVAL_UNCERTAIN'
  | 'ESTOP_LATCHED'

export type TaskSubstepMode = 'serial' | 'parallel'
export type TaskSubstepKind = 'research' | 'write_code' | 'integrate'
export type TaskSubstepStatus = 'pending' | 'running' | 'passed' | 'integrated' | 'stale' | 'failed'

export interface TaskSubstepRecord {
  id: string
  taskId: string
  parentSubstepId: string | null
  title: string
  mode: TaskSubstepMode
  kind: TaskSubstepKind
  allowedPaths: string[]
  dependsOnSubstepIds?: string[]
  status: TaskSubstepStatus
  worktreePath: string | null
  branchName: string | null
  baseHeadSha: string | null
  verifiedAtHeadSha: string | null
  stale: boolean
  createdAt: number
  updatedAt: number
}

export interface CreateSubstepInput {
  id?: string
  taskId: string
  parentSubstepId?: string | null
  title: string
  mode: TaskSubstepMode
  kind: TaskSubstepKind
  allowedPaths?: string[]
  dependsOnSubstepIds?: string[]
  worktreePath?: string | null
  branchName?: string | null
  baseHeadSha?: string | null
}

export interface PoolSummary {
  total: number
  readyCount: number
  activeCount: number
  standbyCount: number
  offlineCount: number
  errorCount: number
  unavailableCount: number
  missingCapabilities: string[]
}

export interface ProjectDirectoryProbe {
  rootPath: string
  exists: boolean
  isGitRepo: boolean
  gitTopLevel: string | null
  defaultBranch: string | null
  headSha: string | null
  dirtyCount: number
  parallelWriteAllowed: boolean
  isolationBanner: string
}

export interface HostProbeScreenshot {
  id: string
  path: string
  producer: 'host_probe'
  capturedAt: number
  viewport?: string
}

export interface TestBaselineCounts {
  passed: number
  skipped: number
  failed: number
}

export type PathPolicyTier = 'allowed' | 'needs_human_ack' | 'hard_blocked'

export interface PathPolicyFinding {
  path: string
  tier: PathPolicyTier
  reason: string
}

export interface PathPolicyResult {
  status: 'passed' | 'needs_human_ack' | 'blocked'
  findings: PathPolicyFinding[]
  hardBlocked: PathPolicyFinding[]
  needsHumanAck: PathPolicyFinding[]
}

export interface TestBaselineResult {
  passed: boolean
  violations: string[]
  baseline: TestBaselineCounts
  current: TestBaselineCounts
}

export interface CircuitBreakerEvaluation {
  tripped: boolean
  reason:
    | 'same_root_cause_limit'
    | 'total_rework_limit'
    | 'no_code_change'
    | 'oscillation'
    | null
  fingerprint: string
  reworkCount: number
  sameRootCauseStreak: number
  fingerprintHistory: string[]
}

export interface BlindReviewPacket {
  taskId: string
  projectId: string
  specVersion: number
  lockedSpecText: string | null
  lockedSpecHash: string | null
  mustPreserveItemIds: string[]
  acceptanceItems: TaskAcceptanceItem[]
  artifactHash: string | null
  mechanicalGateSummary: {
    pathPolicyStatus: PathPolicyResult['status']
    testBaselinePassed: boolean
    changedPaths: string[]
    violations: string[]
  }
  screenshots: HostProbeScreenshot[]
}

export class BoardDomainError extends Error {
  readonly code: BoardErrorCode
  readonly httpStatus: number
  readonly details?: Record<string, unknown>

  constructor(
    code: BoardErrorCode,
    message: string,
    httpStatus = 400,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'BoardDomainError'
    this.code = code
    this.httpStatus = httpStatus
    this.details = details
  }
}

export * from './types-slice3.js'
