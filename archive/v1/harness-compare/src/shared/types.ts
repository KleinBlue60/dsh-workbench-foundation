/**
 * Single Source of Truth (SSOT) domain & DTO contracts shared between
 * `@workbench/plugin-harness-compare` server and client layers.
 */

export type RunnerEngine = 'dsh-headless' | 'api-harness'
export type IsolationMode = 'read-only' | 'isolated-worktree' | 'shared-cwd'
export type ProviderProtocol =
  | 'dsh-builtin'
  | 'openai-completions'
  | 'openai-responses'
  | 'anthropic-messages'
  | 'google-generative-ai'

export type AuthMode = 'dsh-managed' | 'env-var' | 'local-secret' | 'none'

export type FailureCategory =
  | 'none'
  | 'schema_error'
  | 'permission_denied'
  | 'timeout'
  | 'repeat_loop'
  | 'exec_error'
  | 'provider_error'
  | 'aborted'

export type RunStatus = 'idle' | 'queued' | 'running' | 'completed' | 'failed' | 'aborted'
export type StepKind = 'thinking' | 'tool_call' | 'output' | 'error'

export interface ModelDescriptor {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  reasoningEfforts?: string[]
  supportsVision?: boolean
}

export interface PublicProviderProfile {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl?: string
  authMode: AuthMode
  envVar?: string
  hasStoredSecret: boolean
  secretPreview?: string
  models: ModelDescriptor[]
  isBuiltin: boolean
  updatedAt: number
}

export interface ProviderSaveInput {
  id?: string
  name: string
  protocol: Exclude<ProviderProtocol, 'dsh-builtin'>
  baseUrl: string
  authMode: Exclude<AuthMode, 'dsh-managed'>
  envVar?: string
  localSecret?: string
  clearSecret?: boolean
  models: ModelDescriptor[]
}

export interface ColumnConfig {
  id: string
  label: string
  engineOverride?: RunnerEngine
  providerId: string
  modelId: string
  reasoningEffort?: string
  temperature?: number
  systemPrompt?: string
  memoryEnabledOverride?: boolean
  externalSessionId?: string
}

export interface ToolLayerConfig {
  enabled: boolean
  fs: boolean
  search: boolean
  shell: boolean
  web: boolean
  subagent: boolean
  planning: boolean
  mcp: boolean
}

export type StructuredOutputMode = 'json-object' | 'json-schema' | 'markdown-template'

export interface StructuredOutputConfig {
  enabled: boolean
  mode: StructuredOutputMode
  presetId: string
  jsonSchema: string
  markdownTemplate: string
  validateOutput: boolean
}

export interface FairnessConfig {
  lockUniformParams: boolean
  neutralPersona: boolean
  injectWorkspaceInstructions: boolean
  injectRuntimeContext: boolean
  sharedSystemPrompt: string
  sharedTemperature: number | null
  sharedReasoningEffort: string
  maxToolSteps: number
}

export interface ExperimentConfig {
  tools: ToolLayerConfig
  structuredOutput: StructuredOutputConfig
  fairness: FairnessConfig
}

export interface StructureCheckResult {
  checked: boolean
  mode: StructuredOutputMode
  valid: boolean
  errors: string[]
  parsedPreview?: string
}

export type ParamAdaptationKind = 'temperature' | 'reasoningEffort' | 'structuredOutput'
export type ParamAdaptationAction = 'dropped' | 'mapped' | 'downgraded'

export interface ParamAdaptation {
  param: ParamAdaptationKind
  action: ParamAdaptationAction
  requested: string
  effective: string
  reason: string
}

export interface StructuredOutputPresetItem {
  id: string
  name: string
  mode: StructuredOutputMode
  description: string
  jsonSchema: string
  markdownTemplate: string
}

export const STRUCTURED_OUTPUT_PRESETS: StructuredOutputPresetItem[] = [
  {
    id: 'generic-analysis',
    name: '通用任务结论 JSON',
    mode: 'json-schema',
    description: '包含 summary、steps、confidence 与 risks 的通用结构化响应',
    jsonSchema: JSON.stringify(
      {
        type: 'object',
        required: ['summary', 'steps', 'confidence'],
        properties: {
          summary: { type: 'string' },
          steps: { type: 'array', items: { type: 'string' } },
          confidence: { type: 'number' },
          risks: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
      null,
      2,
    ),
    markdownTemplate: '## 核心结论\n## 执行步骤\n## 风险提示',
  },
  {
    id: 'code-review',
    name: '代码审查问题清单 JSON',
    mode: 'json-schema',
    description: '包含 verdict、issues（severity/file/detail）与 recommendations',
    jsonSchema: JSON.stringify(
      {
        type: 'object',
        required: ['verdict', 'issues'],
        properties: {
          verdict: { type: 'string', enum: ['approve', 'request_changes', 'comment'] },
          issues: {
            type: 'array',
            items: {
              type: 'object',
              required: ['severity', 'detail'],
              properties: {
                severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
                file: { type: 'string' },
                detail: { type: 'string' },
              },
              additionalProperties: false,
            },
          },
          recommendations: { type: 'array', items: { type: 'string' } },
        },
        additionalProperties: false,
      },
      null,
      2,
    ),
    markdownTemplate: '## 审查结论\n## 发现的问题\n## 改进建议',
  },
  {
    id: 'root-cause',
    name: '根因定位与修复方案 JSON',
    mode: 'json-schema',
    description: '包含 root_cause、evidence、fix_plan 与 verification',
    jsonSchema: JSON.stringify(
      {
        type: 'object',
        required: ['root_cause', 'evidence', 'fix_plan'],
        properties: {
          root_cause: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          fix_plan: { type: 'string' },
          verification: { type: 'string' },
        },
        additionalProperties: false,
      },
      null,
      2,
    ),
    markdownTemplate: '## 根因定位\n## 关键证据\n## 修复与验证方案',
  },
  {
    id: 'markdown-sections',
    name: '固定分段 Markdown 模板',
    mode: 'markdown-template',
    description: '强制输出固定的二级标题结构，便于横向对齐阅读',
    jsonSchema: JSON.stringify(
      {
        type: 'object',
        required: ['summary'],
        properties: { summary: { type: 'string' } },
        additionalProperties: false,
      },
      null,
      2,
    ),
    markdownTemplate: '## 问题理解\n## 排查过程\n## 最终方案\n## 风险与边界',
  },
]

export interface CompareSession {
  id: string
  title: string
  workspaceId?: string
  cwd: string
  defaultEngine: RunnerEngine
  isolationMode: IsolationMode
  memoryEnabled: boolean
  blindMode: boolean
  temporary: boolean
  tags: string[]
  columns: ColumnConfig[]
  experiment: ExperimentConfig
  createdAt: number
  updatedAt: number
}

export interface AttachmentItem {
  id: string
  kind: 'file' | 'image' | 'memory'
  name: string
  path?: string
  mimeType?: string
  textContent?: string
  dataUrl?: string
  truncated?: boolean
}

export interface CompareTurn {
  id: string
  sessionId: string
  turnIndex: number
  prompt: string
  attachments: AttachmentItem[]
  memoryContext?: string
  targetColumnId?: string
  experiment?: ExperimentConfig
  createdAt: number
}

export interface ToolNameStat {
  toolName: string
  total: number
  failed: number
  failureRate: number
  avgDurationMs: number
}

export interface RunMetrics {
  ttftMs: number | null
  durationMs: number
  tokensPerSec: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  totalTokens: number
  stepsCount: number
  thinkingChars: number
  outputChars: number
  toolCallsTotal: number
  toolCallsFailed: number
  toolFailureRate: number
  failureBreakdown: Record<FailureCategory, number>
  toolStatsByName: ToolNameStat[]
  structureCheck?: StructureCheckResult
  paramAdaptations?: ParamAdaptation[]
}

export interface FileDiffSummary {
  path: string
  status: 'modified' | 'added' | 'deleted'
  additions: number
  deletions: number
  patch: string
  truncated?: boolean
  largeFileWarning?: boolean
  sizeBytes?: number
}

export interface SkippedLargeFileNotice {
  path: string
  sizeBytes: number
  hash: string
  reason: string
}

export interface ColumnRun {
  id: string
  turnId: string
  sessionId: string
  columnId: string
  columnLabel: string
  engine: RunnerEngine
  providerId: string
  modelId: string
  reasoningEffort?: string
  status: RunStatus
  externalSessionId?: string
  isolatedCwd?: string
  thinkingText: string
  outputText: string
  errorText?: string
  metrics: RunMetrics
  diffSummary: FileDiffSummary[]
  startedAt: number
  finishedAt?: number
}

export interface TimelineStep {
  id: string
  runId: string
  seq: number
  kind: StepKind
  toolName?: string
  callId?: string
  argsJson?: string
  resultText?: string
  ok: boolean
  failureCategory: FailureCategory
  durationMs: number
  createdAt: number
}

export interface CompareVerdict {
  id: string
  sessionId: string
  turnId: string
  winnerColumnId?: string
  ratings: Record<string, number>
  notes: string
  memoryCommitStatus?: 'published' | 'pending' | 'offline'
  memoryCommitId?: string
  memoryReviewUrl?: string
  createdAt: number
}

export interface PromptPreset {
  id: string
  name: string
  description: string
  prompt: string
  tags: string[]
  isolationMode: IsolationMode
  memoryEnabled: boolean
  updatedAt: number
}

export interface LeaderboardRow {
  engine: RunnerEngine
  providerId: string
  modelId: string
  runsCount: number
  completedCount: number
  failedRunCount: number
  avgDurationMs: number
  avgTtftMs: number | null
  avgSteps: number
  avgToolCalls: number
  totalToolCalls: number
  failedToolCalls: number
  toolFailureRate: number
  winCount: number
  judgedCount: number
  winRate: number
  avgRating: number | null
  structureCheckedCount: number
  structurePassRate: number | null
}

export interface DiffLine {
  type: 'context' | 'add' | 'del'
  leftLine?: number
  rightLine?: number
  text: string
}

export interface TextDiffResult {
  leftLabel: string
  rightLabel: string
  additions: number
  deletions: number
  unchanged: number
  lines: DiffLine[]
}

export interface SessionDetailBundle {
  session: CompareSession
  turns: CompareTurn[]
  runs: ColumnRun[]
  stepsByRun: Record<string, TimelineStep[]>
  verdicts: CompareVerdict[]
}

export interface PluginCompareConfig {
  defaultEngine: RunnerEngine
  defaultIsolationMode: IsolationMode
  dshCommand: string
  runTimeoutSec: number
  maxColumns: number
  autoCleanupTempWorktrees: boolean
}

export interface CompareStatusSnapshot {
  dshAvailable: boolean
  dshCommand: string
  dshDetail: string
  activeRuns: number
  providerCount: number
  sessionCount: number
  memoryOnline: boolean
  memoryDetail: string
}

export interface BootstrapPayload {
  config?: PluginCompareConfig
  status: CompareStatusSnapshot
  discovery: {
    dshAvailable: boolean
    dshCommand: string
    detail: string
  }
  providers: PublicProviderProfile[]
  sessions: CompareSession[]
  presets: PromptPreset[]
  workspaces: Array<{ id: string; name: string; cwd?: string }>
  defaultCwd: string
}

export interface WorkspaceDiffPayload {
  kind: 'direct' | 'git-worktree' | 'temp-copy'
  effectiveCwd?: string
  files: FileDiffSummary[]
  skippedLargeFiles: SkippedLargeFileNotice[]
}

export type HcStreamEvent =
  | {
      type: 'turn:created'
      sessionId: string
      turn: CompareTurn
      runs: ColumnRun[]
    }
  | {
      type: 'run:started'
      sessionId: string
      turnId: string
      run: ColumnRun
    }
  | {
      type: 'run:delta'
      sessionId: string
      turnId: string
      runId: string
      columnId: string
      thinkingDelta?: string
      textDelta?: string
      metrics: RunMetrics
    }
  | {
      type: 'step:start'
      sessionId: string
      turnId: string
      runId: string
      columnId: string
      step: TimelineStep
    }
  | {
      type: 'step:end'
      sessionId: string
      turnId: string
      runId: string
      columnId: string
      step: TimelineStep
      metrics: RunMetrics
    }
  | {
      type: 'run:completed'
      sessionId: string
      turnId: string
      run: ColumnRun
      steps: TimelineStep[]
    }
  | {
      type: 'run:aborted'
      sessionId: string
      turnId: string
      run: ColumnRun
    }
  | {
      type: 'session:updated'
      session: CompareSession
    }
