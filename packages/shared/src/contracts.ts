/**
 * DSH Workbench Foundation — Spec v3.2 External Contracts (SSOT)
 *
 * Aligns strictly with docs/specs/workbench-atom-canvas-spec.md §3.
 */

/* -------------------------------------------------------------------------- */
/* 3.1 ComponentManifest                                                      */
/* -------------------------------------------------------------------------- */

export type ComponentLayer = 'kernel' | 'host-bridge' | 'adapter' | 'capability' | 'ui'
export type ComponentRuntime = 'kernel' | 'dsh-host' | 'renderer'

export interface ComponentManifest {
  id: string
  name: string
  version: string
  kind: 'declarative' | 'code'
  layer: ComponentLayer
  runtime: ComponentRuntime
  provides: string[]
  requires: string[]
  optionalRequires?: string[]
  entry?: string
  body?: Record<string, unknown> | string
}

/* -------------------------------------------------------------------------- */
/* 3.2 HostBridgeProtocol (Kernel <-> DSH Host Process)                       */
/* -------------------------------------------------------------------------- */

export const HOST_BRIDGE_PROTOCOL_VERSION = '1.0.0' as const
export const HARNESS_ADAPTER_CONTRACT_VERSION = '1.0.0' as const

export interface HostBridgeCapabilities {
  hasPermissionPresets: boolean
  hasWorktrees: boolean
  hasVoiceInput: boolean
  availableSlots: string[]
  /** Forward-compatible DSH 0.2.3+ / 0.3.0+ capability flags (optional, non-breaking). */
  hasSessionData?: boolean
  dshVersion?: string
}

export interface HostBridgeAuthHandshake {
  /** 256-bit one-time random launch token (NEVER passed in URL query strings). */
  token: string
  hostCapabilities: HostBridgeCapabilities
}

export const HOST_BRIDGE_RPC_METHODS = [
  'dsh.sessions.list',
  'dsh.sessions.create',
  'dsh.sessions.prompt',
  'dsh.sessions.cancel',
  'dsh.sessions.dispose',
  'dsh.sessions.setPermission',
  'dsh.worktrees.create',
  'dsh.worktrees.cleanup',
] as const

export type HostBridgeRpcMethod = (typeof HOST_BRIDGE_RPC_METHODS)[number]

export interface HostBridgeRpcRequest<P = unknown> {
  type: 'host-bridge:req'
  id: string
  method: HostBridgeRpcMethod
  params?: P
}

export interface HostBridgeRpcResponse<R = unknown> {
  type: 'host-bridge:res'
  id: string
  ok: boolean
  data?: R
  error?: { code: string; message: string }
}

export interface HostBridgeHelloFrame {
  type: 'host-bridge:hello'
  handshake: HostBridgeAuthHandshake
}

export interface HostBridgeHelloAckFrame {
  type: 'host-bridge:hello-ack'
  ok: boolean
  protocolVersion: string
  error?: string
}

export type HostBridgeEventTopic =
  | 'assistant.text'
  | 'session.state'
  | 'approval.request'
  | 'user.question'

export interface HostBridgeEventFrame<T = unknown> {
  type: 'host-bridge:event'
  event: HostBridgeEventTopic
  payload: T
}

export type HostBridgeWireFrame =
  | HostBridgeHelloFrame
  | HostBridgeHelloAckFrame
  | HostBridgeRpcRequest
  | HostBridgeRpcResponse
  | HostBridgeEventFrame

export type HostBridgeSessionCreateParams = SessionWorkspaceTarget & {
  title?: string
  permission: ExecutionPermission
  env?: Record<string, string>
  allowedPaths?: string[]
  reuseNativeWorktree?: boolean
}

export interface HostBridgePromptParams {
  sessionId: string
  text: string
  requestId?: string
  turnId?: string
  mode?: 'queue'
}

export interface HostBridgePromptResult {
  accepted: boolean
  turnId: string
}

export interface HostBridgeSessionIdParams {
  sessionId: string
}

export interface HostBridgeSetPermissionParams {
  sessionId: string
  permission: ExecutionPermission
}

export interface HostBridgeWorktreeCreateParams {
  sessionId: string
  name?: string
  cwd?: string
}

export interface HostBridgeWorktreeResult {
  ok: boolean
  path?: string
  branch?: string
  baseCommit?: string
  code?: string
  message?: string
}

export interface HostBridgeWorktreeCleanupParams {
  sessionId: string
  path?: string
  branch?: string
}

/* -------------------------------------------------------------------------- */
/* 3.3 HarnessAdapter                                                         */
/* -------------------------------------------------------------------------- */

export type ExecutionPermission = 'readonly' | 'ask' | 'auto'

export type SessionRunState =
  | 'idle'
  | 'busy'
  | 'waiting_approval'
  | 'waiting_user_question'
  | 'offline'

/** Compile-time mutually exclusive workspaceId vs cwd target */
export type SessionWorkspaceTarget =
  | { workspaceId: string; cwd?: never }
  | { cwd: string; workspaceId?: never }

export interface HarnessSessionRef {
  harnessId: string
  sessionId: string
  title?: string
  workspacePath?: string
  effectivePermission: ExecutionPermission
  runState: SessionRunState
  updatedAt: number
}

export type CreateSessionInput = SessionWorkspaceTarget & {
  title?: string
  permission: ExecutionPermission
  env?: Record<string, string>
  allowedPaths?: string[]
  reuseNativeWorktree?: boolean
}

export interface ApprovalRequestEvent {
  sessionId: string
  requestId: string
  turnId?: string
  toolName: string
  summary: string
  targetPaths?: string[]
  command?: string
  isOutOfBounds?: boolean
}

export interface ApprovalDecisionInput {
  sessionId: string
  requestId: string
  decision: 'allow_once' | 'allow_session' | 'deny'
  reason?: string
}

export interface AssistantTextEvent {
  sessionId: string
  turnId: string
  requestId?: string
  /** Monotonic per-turn streaming frame seq (Ephemeral WS only, never written to sync-log) */
  seq: number
  delta?: string
  completed?: boolean
  fullText?: string
}

export interface SessionStateChangeEvent {
  sessionId: string
  state: SessionRunState
  error?: string
}

export interface UserQuestionEvent {
  sessionId: string
  requestId: string
  prompt: string
  turnId?: string
}

export interface HarnessAdapter {
  readonly harnessId: string
  listSessions(): Promise<HarnessSessionRef[]>
  createSession(input: CreateSessionInput): Promise<HarnessSessionRef>
  setSessionPermission?(sessionId: string, permission: ExecutionPermission): Promise<void>
  enqueuePrompt(input: {
    sessionId: string
    text: string
    requestId?: string
    turnId?: string
  }): Promise<{ accepted: boolean; turnId: string }>
  cancelSession(sessionId: string): Promise<void>
  disposeSession(sessionId: string): Promise<void>
  respondApproval?(input: ApprovalDecisionInput): Promise<{ applied: boolean }>
  onAssistantText(handler: (ev: AssistantTextEvent) => void): () => void
  onStateChange(handler: (ev: SessionStateChangeEvent) => void): () => void
  onApprovalRequest(handler: (ev: ApprovalRequestEvent) => void): () => void
  onUserQuestion?(handler: (ev: UserQuestionEvent) => void): () => void
}

/* -------------------------------------------------------------------------- */
/* 3.4 SyncEventEnvelope (comp-sync-log)                                      */
/* -------------------------------------------------------------------------- */

export type SyncOriginPlatform = 'windows' | 'linux' | 'macos' | 'android' | 'ios' | 'system'

/** Persistent state event envelope. High-frequency text-delta frames must use Ephemeral WS. */
export interface SyncEventEnvelope<T = unknown> {
  seq: number
  channelSeq: number
  channelId: string
  componentId: string
  type: string
  originPlatform: SyncOriginPlatform
  actorId: string
  idempotencyKey?: string
  payload: T
  createdAt: number
}

export interface SyncAppendRequest<T = unknown> {
  channelId: string
  componentId: string
  type: string
  originPlatform: SyncOriginPlatform
  actorId: string
  payload: T
  expectedChannelSeq?: number
  idempotencyKey?: string
}

export type SyncAppendResult<T = unknown> =
  | { ok: true; envelope: SyncEventEnvelope<T>; deduplicated: boolean }
  | { ok: false; code: 'CONFLICT'; currentChannelSeq: number }

export interface SyncResumeRequest {
  channelId: string
  afterChannelSeq: number
  limit?: number
}

/* -------------------------------------------------------------------------- */
/* 3.5 Permission & HarnessProfile (comp-permission / comp-harness-profile)   */
/* -------------------------------------------------------------------------- */

export const EXECUTION_PERMISSION_RANK: Record<ExecutionPermission, number> = {
  readonly: 0,
  ask: 1,
  auto: 2,
}

export function minExecutionPermission(
  a: ExecutionPermission,
  b: ExecutionPermission,
): ExecutionPermission {
  return EXECUTION_PERMISSION_RANK[a] <= EXECUTION_PERMISSION_RANK[b] ? a : b
}

export interface HarnessPermissionRule {
  harnessId: string
  defaultPermission: ExecutionPermission
}

export interface SessionPermissionGrant {
  sessionId: string
  harnessId: string
  level: ExecutionPermission
  grantedByHuman: true
  grantedAt: number
}

export interface HarnessProfile {
  harnessId: string
  displayName: string
  enabled: boolean
  avatarIcon?: string
  avatarColor?: string
}

/* -------------------------------------------------------------------------- */
/* 3.6 VoiceProvider (comp-voice-port)                                        */
/* -------------------------------------------------------------------------- */

export interface VoiceProvider {
  readonly id: string
  isAvailable(): Promise<boolean>
  transcribe(audio: Uint8Array, mimeType: string): Promise<{ text: string; lang?: string }>
}

/* -------------------------------------------------------------------------- */
/* 3.7 DeclarativeStepFlow & HandoffPolicy (comp-rule-pack / comp-handoff)    */
/* -------------------------------------------------------------------------- */

export interface HandoffPolicy {
  mode: 'inline-summary' | 'readonly-dir'
  allowGlobs?: string[]
  maxBytes?: number
}

export interface DeclarativeFlowStep {
  stepId: string
  title: string
  harnessId: string
  instruction: string
  permission: ExecutionPermission
  isolation: 'readonly-session' | 'git-worktree' | 'temp-sandbox'
  handoffFromStepIds?: string[]
  handoffPolicy?: HandoffPolicy
  rulePackIds?: string[]
  timeoutSec?: number
  onFailure?: 'abort' | 'pause' | 'continue'
  requiresMergeReview?: boolean
}

export interface DeclarativeStepFlow {
  flowId: string
  name: string
  steps: DeclarativeFlowStep[]
}
