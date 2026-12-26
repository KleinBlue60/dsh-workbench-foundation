import type {
  BoardEventRecord,
  BoardEventType,
  DeviceTestTarget,
  HarnessNodeRecord,
  MemoryOutboxRecord,
  NodeConnState,
  PendingCleanupRecord,
  PoolSummary,
  PreflightBaselineChoice,
  PreflightCheckReport,
  PreviewAccessInfo,
  PreviewRegistrationDetail,
  ProjectDirectoryProbe,
  ProjectRecord,
  TaskAcceptanceItem,
  TaskAttachmentRecord,
  TaskAttachmentState,
  TaskMessageRecord,
  TaskRecord,
  TaskRunRecord,
  TaskStage,
  TaskSubstepRecord,
  TestingVerdictKind,
} from '../types.js'

export type {
  BoardEventRecord,
  BoardEventType,
  DeviceTestTarget,
  HarnessNodeRecord,
  MemoryOutboxRecord,
  NodeConnState,
  PendingCleanupRecord,
  PoolSummary,
  PreflightBaselineChoice,
  PreflightCheckReport,
  PreviewAccessInfo,
  PreviewRegistrationDetail,
  ProjectDirectoryProbe,
  ProjectRecord,
  TaskAcceptanceItem,
  TaskAttachmentRecord,
  TaskAttachmentState,
  TaskMessageRecord,
  TaskRecord,
  TaskRunRecord,
  TaskStage,
  TaskSubstepRecord,
  TestingVerdictKind,
}

export type DesktopRowKey = 'confirm' | 'developing' | 'verifying' | 'testing'
export type ConnectionState = 'connected' | 'reconnecting' | 'offline'
export type ThemePreference = 'auto' | 'light' | 'dark'
export type LayoutPreference = 'auto' | 'desktop' | 'mobile'
export type CompletionDefaultMode = 'local_merge' | 'pr_open'

export interface UiPreferences {
  theme: ThemePreference
  layout: LayoutPreference
  reducedMotion: boolean
  wakeExternalIdle: boolean
  defaultFinishMode: CompletionDefaultMode
  previewLiveModel: boolean
  deckMode: 'deck' | 'flat'
}

export interface QueuedOfflineMessage {
  localId: string
  taskId: string
  content: string
  targetRecipients: string[]
  replyToMessageId: string | null
  attachments: string[]
  createdAt: number
}

export interface GateStatusSnapshot {
  passed: boolean
  pathPolicyStatus: 'passed' | 'needs_human_ack' | 'blocked'
  violationCount: number
  artifactHash: string | null
  violations: string[]
  updatedAt: number
}

export interface TaskDetailPayload {
  task: TaskRecord
  messages: TaskMessageRecord[]
  runs: TaskRunRecord[]
  substeps?: TaskSubstepRecord[]
  attachments?: TaskAttachmentRecord[]
}

export interface PendingSpecChangePrompt {
  localId: string
  taskId: string
  originalText: string
  createdAt: number
  resolved?: 'bumped' | 'supplement'
}

export interface PendingCancelDraft {
  taskId: string
  reason: string
}

export interface MobileRouteState {
  tab: 'projects' | 'todo' | 'settings'
  projectId: string | null
  taskId: string | null
  taskTab: 'chat' | 'work'
  sessionOpen: boolean
  sessionFocusId: string | null
  settingsPage:
    | null
    | 'nodes'
    | 'projects'
    | 'memory'
    | 'previews'
    | 'appearance'
    | 'advanced'
}

export type ActiveModal =
  | null
  | { kind: 'create-task'; defaultProjectId?: string; prefillText?: string }
  | { kind: 'add-project' }
  | { kind: 'remove-project'; project: ProjectRecord; activeCount: number }
  | { kind: 'cancel-task'; task: TaskRecord }
  | { kind: 'settings' }
  | { kind: 'session'; taskId: string; focusSessionId?: string | null }
  | { kind: 'reassign'; task: TaskRecord; forbidNodeIds: string[] }
  | { kind: 'preflight'; task: TaskRecord; mode: 'local_merge' | 'pr_open' }

export interface BoardToast {
  id: number
  text: string
  tone?: 'info' | 'warn' | 'danger' | 'ok'
}

export interface DshClientSlotContext {
  effect?: (factory: () => () => void, label?: string) => void
  inject?: (deps: string[], callback: (subCtx: DshClientSlotContext) => void) => void
  get?: (key: string) => unknown
  slots?: DshSlotsService
}

export interface DshSlotsService {
  inject?: (slotName: string, factory: () => (() => void) | void) => (() => void) | void
  register?: (
    options: Record<string, unknown>,
    component: (props: Record<string, unknown>) => unknown,
  ) => (() => void) | void
}

export interface BoardCacheSnapshot {
  savedAt: number
  latestEventId: number
  nodes: HarnessNodeRecord[]
  projects: ProjectRecord[]
  tasks: TaskRecord[]
  previews: PreviewRegistrationDetail[]
  messagesByTask: Record<string, TaskMessageRecord[]>
  runsByTask: Record<string, TaskRunRecord[]>
}

export interface ApiErrorPayload {
  ok: false
  code?: string
  error?: string
  details?: Record<string, unknown>
}
