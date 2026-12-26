/**
 * Slice 3 domain types: sandbox preview deliverables, process hygiene,
 * testing verdicts, 5 pre-flight checks, and strict cleanup ordering.
 */

import type {
  DeviceTestTarget,
  PreviewKind,
  PreviewRegistrationRecord,
  TaskAcceptanceItem,
} from './types.js'

export type RunnerFieldType = 'string' | 'number' | 'boolean' | 'select'

export interface RunnerFieldSchema {
  name: string
  label: string
  type: RunnerFieldType
  required?: boolean
  defaultValue?: string | number | boolean
  flag?: string
  positional?: boolean
  description?: string
  min?: number
  max?: number
  options?: string[]
}

export interface RunnerSchema {
  title: string
  description?: string
  fields: RunnerFieldSchema[]
  timeoutMs?: number
  maxOutputBytes?: number
}

export interface CliRunnerExecutionResult {
  ok: boolean
  exitCode: number | null
  signal: string | null
  timedOut: boolean
  truncated: boolean
  durationMs: number
  argv: string[]
  stdout: string
  stderr: string
}

export interface PreviewAccessInfo {
  previewId: string
  kind: PreviewKind
  sandboxPath: string
  url: string
  desktopSubdomainUrl: string | null
  openTarget: '_blank'
  rel: 'noopener noreferrer'
  hmrEnabled: false
  round: number
  artifactHashShort: string
  banner: string
  deviceTestTarget: DeviceTestTarget
}

export interface PreviewRegistrationDetail extends PreviewRegistrationRecord {
  specVersion: number
  worktreePath: string | null
  staticDir: string | null
  docRoot: string | null
  shadowDshHome: string | null
  runnerSchema: RunnerSchema | null
  deviceTestTarget: DeviceTestTarget
  metadata: Record<string, unknown>
  stoppedAt: number | null
}

export interface PendingCleanupRecord {
  id: string
  taskId: string
  projectId: string
  projectRoot: string
  worktreePath: string
  reason: string
  attempts: number
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export type TestingVerdictKind =
  | 'approve_local_merge'
  | 'approve_pr'
  | 'partial_pass'
  | 'reject_impl'
  | 'reject_spec'

export interface TestingFeedbackPayload {
  taskId: string
  verdict: TestingVerdictKind
  items: TaskAcceptanceItem[]
  note?: string
  attachments?: string[]
  device?: string
  viewport?: string
  round?: number
  artifactHash?: string | null
  bundleRootSha256?: string | null
  actor?: string
  dshHome?: string
}

export interface TestingVerdictResult {
  taskId: string
  verdict: TestingVerdictKind
  stage: string
  specVersion: number
  mustPreserveItemIds: string[]
  messageId: string | null
  signoffId?: number | null
}

export type PreflightBaselineChoice = 'origin_base' | 'local_head'

export interface PreflightBlocker {
  code:
    | 'MAIN_WORKTREE_DIRTY'
    | 'BASELINE_CHOICE_REQUIRED'
    | 'MERGE_CONFLICT'
    | 'ARTIFACT_HASH_MISMATCH'
    | 'HYGIENE_VIOLATION'
    | 'MERGE_LOCK_HELD'
    | 'NON_GIT_REPO'
    | 'MISSING_BRANCH'
  message: string
  details?: Record<string, unknown>
}

export interface PreflightCheckReport {
  taskId: string
  projectId: string
  mode: 'local_merge' | 'pr_open'
  dirtyMainWorktree: {
    ok: boolean
    dirtyCount: number
  }
  aheadBehind: {
    hasRemote: boolean
    remoteRef: string | null
    baseBranch: string | null
    ahead: number
    behind: number
    requiresBaselineChoice: boolean
    baselineOptions: PreflightBaselineChoice[]
    chosenBaseline: PreflightBaselineChoice | null
  }
  mergeTree: {
    checked: boolean
    ok: boolean
    hasConflicts: boolean
    treeSha: string | null
    targetBaseRef: string | null
    branchName: string | null
    conflictedFiles: string[]
  }
  artifactHygiene: {
    checked: boolean
    ok: boolean
    expectedArtifactHash: string | null
    currentArtifactHash: string | null
    hashMatched: boolean | null
    pathPolicyStatus: 'passed' | 'needs_human_ack' | 'blocked' | null
    hardBlockedPaths: string[]
  }
  mergeMutex: {
    ok: boolean
    repoLockKey: string
    heldByTaskId: string | null
    heldByHolderId: string | null
  }
  canLocalAutoMerge: boolean
  canOpenPr: boolean
  blockers: PreflightBlocker[]
  warnings: string[]
  rollbackTemplate: string
}

export interface FinalizeTaskResult {
  taskId: string
  mode: 'local_merge' | 'pr_open' | 'cancelled'
  finalStage: string
  mergeCommitSha: string | null
  rollbackCommand: string | null
  prUrl: string | null
  stoppedPreviewIds: string[]
  allPortsReleased: boolean
  outboxId: number | null
  archiveBundleDir: string | null
  preservedScreenshots: string[]
  worktreeCleanupStatus: 'removed' | 'cleanup_pending' | 'already_absent' | 'retained_for_pr' | 'skipped'
  pendingCleanupId: string | null
  cleanupStepsExecuted: string[]
}

export interface HealthMetricsSnapshot {
  nodes: number
  projects: number
  tasks: number
  latestEventId: number
  pendingCleanups: number
  outbox: {
    pending: number
    failed: number
    sent: number
  }
}

export type MergeQueueState = 'queued' | 'running' | 'merged' | 'failed' | 'cancelled'

export interface MergeQueueItem {
  id: number
  repoKey: string
  taskId: string
  branchName: string
  baseBranch: string
  priority: number
  state: MergeQueueState
  attempts: number
  lastError: string | null
  createdAt: number
  updatedAt: number
}

export type DeliverySignoffVerdict = 'approved' | 'rejected'

export interface DeliverySignoffRecord {
  id: number
  taskId: string
  specVersion: number
  bundleRootSha256: string
  verdict: DeliverySignoffVerdict
  actor: string
  device: string | null
  viewport: string | null
  notes: string | null
  signedAt: number
}

export interface ShadowMergeCommandResult {
  name: string
  command: string
  args: string[]
  exitCode: number | null
  timedOut: boolean
  durationMs: number
  stdout: string
  stderr: string
}

export interface ShadowMergeRehearsalResult {
  ok: boolean
  mergedCleanly: boolean
  baseHeadSha: string | null
  branchHeadSha: string | null
  conflictOutput: string | null
  commandResults: ShadowMergeCommandResult[]
  durationMs: number
  shadowCleanedUp: boolean
}

export interface EvidenceBundleFileEntry {
  path: string
  sizeBytes: number
  sha256: string
}

export interface EvidenceBundleManifest {
  schemaVersion: 1
  taskId: string
  projectId: string
  specVersion: number
  baseHeadSha: string | null
  branchHeadSha: string | null
  frozenContractsHash: string
  frozenContractsFiles: Array<{ path: string; sha256: string }>
  files: EvidenceBundleFileEntry[]
  rootSha256: string
  generatedAt: number
}

export type TaskAttachmentState = 'staged' | 'linked' | 'deleted'

export interface TaskAttachmentRecord {
  id: string
  taskId: string
  messageId: string | null
  originalName: string
  storedRelPath: string
  thumbRelPath: string | null
  mimeType: string
  sizeBytes: number
  width: number | null
  height: number | null
  sha256: string
  state: TaskAttachmentState
  createdAt: number
  expiresAt: number | null
}

export type ResolvedMessageAttachment =
  | { kind: 'attachment'; id: string; attachment: TaskAttachmentRecord }
  | { kind: 'legacy'; name: string }
