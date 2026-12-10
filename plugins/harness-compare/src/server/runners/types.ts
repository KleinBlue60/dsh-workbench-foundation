import type {
  AttachmentItem,
  ExperimentConfig,
  IsolationMode,
  ParamAdaptation,
  ProviderProfile,
  RunnerEngine,
} from '../types.js'

export interface HistoryMessageItem {
  role: 'user' | 'assistant'
  content: string
}

export interface RunnerExecuteInput {
  runId: string
  sessionId: string
  turnId: string
  columnId: string
  prompt: string
  attachments: AttachmentItem[]
  memoryContext?: string
  memoryEnabled: boolean
  systemPrompt?: string
  history: HistoryMessageItem[]
  cwd: string
  isolationMode: IsolationMode
  experiment: ExperimentConfig
  provider: ProviderProfile
  modelId: string
  reasoningEffort?: string
  temperature?: number
  externalSessionId?: string
  dshCommand: string
  timeoutMs: number
  signal: AbortSignal
  searchMemoryFn?: (query: string) => Promise<string>
  readMemoryDetailFn?: (ref: string) => Promise<string>
}

export interface RunnerEventHooks {
  onThinkingDelta: (delta: string) => void
  onTextDelta: (delta: string) => void
  onToolStart: (event: {
    callId: string
    toolName: string
    argsJson?: string
  }) => void
  onToolEnd: (event: {
    callId: string
    toolName: string
    ok: boolean
    resultText: string
    errorText?: string
    durationMs: number
    exitCode?: number
  }) => void
  onUsage: (usage: {
    inputTokens?: number
    outputTokens?: number
    reasoningTokens?: number
    cacheReadTokens?: number
    totalTokens?: number
  }) => void
  onExternalSessionId: (externalSessionId: string) => void
  onParamAdaptation?: (adaptation: ParamAdaptation) => void
}

export interface RunnerExecuteResult {
  ok: boolean
  outputText: string
  thinkingText: string
  authoritative?: boolean
  externalSessionId?: string
  errorText?: string
  aborted?: boolean
  paramAdaptations?: ParamAdaptation[]
}

export interface CompareHarnessRunner {
  readonly engine: RunnerEngine
  run(input: RunnerExecuteInput, hooks: RunnerEventHooks): Promise<RunnerExecuteResult>
}
