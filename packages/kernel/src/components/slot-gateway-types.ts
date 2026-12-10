import type {
  DeclarativeFlowStep,
  ExecutionPermission,
  HarnessProfile,
} from '@workbench/shared'
import type { ManagedSessionRecord } from './session-router.js'
import type { ApprovalTicket, MergeReviewTicket } from './approval-gate.js'

export interface SlotStepSnapshot {
  stepId: string
  index: number
  title: string
  harnessId: string
  instruction: string
  requestedPermission: ExecutionPermission
  effectivePermission: ExecutionPermission
  clamped: boolean
  isolation: DeclarativeFlowStep['isolation']
  handoffFromStepIds: string[]
  requiresMergeReview: boolean
  status: 'pending' | 'running' | 'completed' | 'failed'
  sessionId?: string
  branchName?: string
  effectiveCwd?: string
  mergeReviewId?: string
  outputPreview?: string
  outputText?: string
  durationMs?: number
  error?: string
}

export interface SlotFlowSnapshot {
  flowId: string
  name: string
  status: 'draft' | 'running' | 'completed' | 'failed'
  sourceCwd?: string
  workspaceId?: string
  dshSessionId?: string
  dshTurn?: number
  createdAt: number
  updatedAt: number
  error?: string
  steps: SlotStepSnapshot[]
}

export interface SlotSessionSnapshot extends ManagedSessionRecord {
  streamPreview: string
  streamText: string
  lastTurnId?: string
  streamUpdatedAt?: number
  hasHumanGrant: boolean
  branchName?: string
}

export interface SlotHarnessSettingsEntry {
  harnessId: string
  displayName: string
  enabled: boolean
  defaultPermission: ExecutionPermission
  avatarIcon?: string
  avatarColor?: string
  detected: boolean
  available: boolean
  binaryPath?: string
  detail: string
}

export interface CompCompareDescriptor {
  componentId: 'comp-compare'
  available: boolean
  pluginId: string
  path: string
  embedPath: string
  status: string
}

export interface SlotGatewayStateSnapshot {
  ts: number
  hostBridgeConnected: boolean
  sessions: SlotSessionSnapshot[]
  flows: SlotFlowSnapshot[]
  approvals: ApprovalTicket[]
  mergeReviews: MergeReviewTicket[]
  harnesses: SlotHarnessSettingsEntry[]
  compare: CompCompareDescriptor
}

export const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/

export const DEFAULT_CODEX_PROFILE: HarnessProfile = {
  harnessId: 'codex',
  displayName: 'Codex CLI',
  enabled: false,
  avatarIcon: 'codex-native',
  avatarColor: '#5A5D66',
}

export function isExecutionPermission(value: unknown): value is ExecutionPermission {
  return value === 'readonly' || value === 'ask' || value === 'auto'
}

export function makePreview(text: string, maxLines = 2, maxChars = 180): string {
  const clean = text.trim()
  if (!clean) return ''
  const lines = clean.split(/\r?\n/).slice(0, maxLines)
  const joined = lines.join('\n')
  if (joined.length <= maxChars && clean.split(/\r?\n/).length <= maxLines) {
    return joined
  }
  return `${joined.slice(0, maxChars).trimEnd()}…`
}
