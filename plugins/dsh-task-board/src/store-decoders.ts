import {
  BoardDomainError,
  type BoardEventRecord,
  type BoardEventType,
  type DeviceTestTarget,
  type HarnessNodeRecord,
  type MemoryOutboxKind,
  type MemoryOutboxRecord,
  type NodeConnState,
  type PendingCleanupRecord,
  type PreviewKind,
  type PreviewRegistrationDetail,
  type PreviewRegistrationRecord,
  type ProjectRecord,
  type RunnerSchema,
  type TaskAcceptanceItem,
  type TaskMessageRecord,
  type TaskRecord,
  type TaskRunRecord,
  type TaskRunRole,
  type TaskRunStatus,
  type TaskStage,
  type TaskSubstepKind,
  type TaskSubstepMode,
  type TaskSubstepRecord,
  type TaskSubstepStatus,
} from './types.js'

export interface PendingEventInput {
  type: BoardEventType
  projectId?: string | null
  taskId?: string | null
  specVersion?: number | null
  payload: Record<string, unknown>
}

export type StoreEmitFn = (ev: PendingEventInput) => BoardEventRecord

export function parseJsonArray<T>(raw: unknown): T[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

export function assertNonEmptyString(val: unknown, field: string): string {
  if (typeof val !== 'string' || !val.trim()) {
    throw new BoardDomainError('INVALID_INPUT', `${field} must be a non-empty string`, 400)
  }
  return val.trim()
}

export function decodeNodeRow(row: Record<string, unknown>): HarnessNodeRecord {
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    kind: row.kind === 'dsh_local' ? 'dsh_local' : 'external_agent',
    connState: String(row.conn_state) as NodeConnState,
    loadState: row.load_state === 'busy' ? 'busy' : 'idle',
    declaredCapabilities: parseJsonArray<string>(row.declared_capabilities_json),
    verifiedCapabilities: parseJsonArray<string>(row.verified_capabilities_json),
    maxConcurrency: Number(row.max_concurrency),
    errorReason: row.error_reason === null ? null : String(row.error_reason),
    lastHeartbeatAt: row.last_heartbeat_at === null ? null : Number(row.last_heartbeat_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function decodeProjectRow(row: Record<string, unknown>): ProjectRecord {
  return {
    id: String(row.id),
    name: String(row.name),
    rootPath: String(row.root_path),
    isGitRepo: Number(row.is_git_repo) === 1,
    defaultBranch: row.default_branch === null ? null : String(row.default_branch),
    status: row.status === 'archived' ? 'archived' : 'active',
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function decodeTaskRow(row: Record<string, unknown>): TaskRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    summary: String(row.summary),
    stage: String(row.stage) as TaskStage,
    specVersion: Number(row.spec_version),
    lockedSpecText: row.locked_spec_text === null ? null : String(row.locked_spec_text),
    lockedSpecHash: row.locked_spec_hash === null ? null : String(row.locked_spec_hash),
    paused: Number(row.paused) === 1,
    pausedAt: row.paused_at === null ? null : Number(row.paused_at),
    stoppedReason: row.stopped_reason === null ? null : String(row.stopped_reason),
    stoppedNodeId: row.stopped_node_id === null ? null : String(row.stopped_node_id),
    claimedByNodeId: row.claimed_by_node_id === null ? null : String(row.claimed_by_node_id),
    assignedNodeId: row.assigned_node_id === null ? null : String(row.assigned_node_id),
    reviewerNodeId: row.reviewer_node_id === null ? null : String(row.reviewer_node_id),
    deviceTestTarget: String(row.device_test_target) as DeviceTestTarget,
    mustPreserveItemIds: parseJsonArray<string>(row.must_preserve_item_ids_json),
    acceptanceItems: parseJsonArray<TaskAcceptanceItem>(row.acceptance_items_json),
    reworkCount: Number(row.rework_count),
    sameRootCauseStreak: Number(row.same_root_cause_streak),
    lastFailureFingerprint:
      row.last_failure_fingerprint === null ? null : String(row.last_failure_fingerprint),
    fingerprintHistory: parseJsonArray<string>(row.fingerprint_history_json),
    circuitBreakerReason:
      row.circuit_breaker_reason === null || row.circuit_breaker_reason === undefined
        ? null
        : String(row.circuit_breaker_reason),
    stoppedHeadSha:
      row.stopped_head_sha === null || row.stopped_head_sha === undefined
        ? null
        : String(row.stopped_head_sha),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function decodeMessageRow(row: Record<string, unknown>): TaskMessageRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    senderKind: String(row.sender_kind) as TaskMessageRecord['senderKind'],
    senderId: String(row.sender_id),
    senderSessionId: row.sender_session_id === null ? null : String(row.sender_session_id),
    targetRecipients: parseJsonArray<string>(row.target_recipients_json),
    replyToMessageId: row.reply_to_message_id === null ? null : String(row.reply_to_message_id),
    content: String(row.content),
    attachments: parseJsonArray<string>(row.attachments_json),
    createdAt: Number(row.created_at),
  }
}

export function decodeRunRow(row: Record<string, unknown>): TaskRunRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    role: String(row.role) as TaskRunRole,
    nodeId: String(row.node_id),
    sessionId: String(row.session_id),
    status: String(row.status) as TaskRunStatus,
    summary: row.summary === null ? null : String(row.summary),
    artifactHash: row.artifact_hash === null ? null : String(row.artifact_hash),
    createdAt: Number(row.created_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at),
  }
}

export function decodePreviewRow(row: Record<string, unknown>): PreviewRegistrationRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind) as PreviewKind,
    capTokenHash: String(row.cap_token_hash),
    port: row.port === null ? null : Number(row.port),
    pid: row.pid === null ? null : Number(row.pid),
    processStartedAt: row.process_started_at === null ? null : Number(row.process_started_at),
    round: Number(row.round),
    artifactHash: row.artifact_hash === null ? null : String(row.artifact_hash),
    status: String(row.status) as PreviewRegistrationRecord['status'],
    lastAccessedAt: Number(row.last_accessed_at),
    createdAt: Number(row.created_at),
  }
}

export function decodePreviewDetailRow(row: Record<string, unknown>): PreviewRegistrationDetail {
  const base = decodePreviewRow(row)
  let runnerSchema: RunnerSchema | null = null
  if (typeof row.runner_schema_json === 'string' && row.runner_schema_json.trim()) {
    try {
      const parsed: unknown = JSON.parse(row.runner_schema_json)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        runnerSchema = parsed as RunnerSchema
      }
    } catch {
      runnerSchema = null
    }
  }
  const rawDeviceTarget = row.device_test_target
  const deviceTestTarget: DeviceTestTarget =
    rawDeviceTarget === 'pc_only' || rawDeviceTarget === 'mobile_only' ? rawDeviceTarget : 'both'
  return {
    ...base,
    specVersion: row.spec_version === undefined || row.spec_version === null ? 0 : Number(row.spec_version),
    worktreePath: row.worktree_path === null || row.worktree_path === undefined ? null : String(row.worktree_path),
    staticDir: row.static_dir === null || row.static_dir === undefined ? null : String(row.static_dir),
    docRoot: row.doc_root === null || row.doc_root === undefined ? null : String(row.doc_root),
    shadowDshHome:
      row.shadow_dsh_home === null || row.shadow_dsh_home === undefined ? null : String(row.shadow_dsh_home),
    runnerSchema,
    deviceTestTarget,
    metadata: parseJsonObject(row.metadata_json),
    stoppedAt: row.stopped_at === null || row.stopped_at === undefined ? null : Number(row.stopped_at),
  }
}

export function decodePendingCleanupRow(row: Record<string, unknown>): PendingCleanupRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    projectRoot: String(row.project_root),
    worktreePath: String(row.worktree_path),
    reason: String(row.reason),
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function decodeOutboxRow(row: Record<string, unknown>): MemoryOutboxRecord {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    kind: String(row.kind) as MemoryOutboxKind,
    payload: parseJsonObject(row.payload_json),
    status: String(row.status) as MemoryOutboxRecord['status'],
    attempts: Number(row.attempts),
    lastError: row.last_error === null || row.last_error === undefined ? null : String(row.last_error),
    nextRetryAt:
      row.next_retry_at === null || row.next_retry_at === undefined
        ? null
        : Number(row.next_retry_at),
    archiveRef:
      row.archive_ref === null || row.archive_ref === undefined ? null : String(row.archive_ref),
    createdAt: Number(row.created_at),
    sentAt: row.sent_at === null ? null : Number(row.sent_at),
  }
}

export function decodeSubstepRow(row: Record<string, unknown>): TaskSubstepRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    parentSubstepId: row.parent_substep_id === null ? null : String(row.parent_substep_id),
    title: String(row.title),
    mode: row.mode === 'parallel' ? ('parallel' as TaskSubstepMode) : ('serial' as TaskSubstepMode),
    kind: String(row.kind) as TaskSubstepKind,
    allowedPaths: parseJsonArray<string>(row.allowed_paths_json),
    status: String(row.status) as TaskSubstepStatus,
    worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
    branchName: row.branch_name === null ? null : String(row.branch_name),
    baseHeadSha: row.base_head_sha === null ? null : String(row.base_head_sha),
    verifiedAtHeadSha: row.verified_at_head_sha === null ? null : String(row.verified_at_head_sha),
    stale: Number(row.stale) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  }
}

export function decodeEventRow(row: Record<string, unknown>): BoardEventRecord {
  return {
    eventId: Number(row.event_id),
    type: String(row.type) as BoardEventType,
    projectId: row.project_id === null ? null : String(row.project_id),
    taskId: row.task_id === null ? null : String(row.task_id),
    specVersion: row.spec_version === null ? null : Number(row.spec_version),
    payload: parseJsonObject(row.payload_json),
    createdAt: Number(row.created_at),
  }
}
