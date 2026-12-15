import type {
  AttachmentItem,
  BootstrapPayload,
  ColumnConfig,
  ColumnRun,
  CompareSession,
  CompareStatusSnapshot,
  CompareTurn,
  CompareVerdict,
  ExperimentConfig,
  IsolationMode,
  LeaderboardRow,
  ModelDescriptor,
  PromptPreset,
  ProviderSaveInput,
  PublicProviderProfile,
  RunnerEngine,
  SessionDetailBundle,
  TextDiffResult,
  WorkspaceDiffPayload,
} from './types.js'

export type HcSessionPatch = Partial<
  Pick<
    CompareSession,
    | 'title'
    | 'workspaceId'
    | 'cwd'
    | 'defaultEngine'
    | 'isolationMode'
    | 'memoryEnabled'
    | 'blindMode'
    | 'tags'
    | 'columns'
    | 'experiment'
  >
>

export interface HcSessionCreateInput {
  title?: string
  workspaceId?: string
  cwd?: string
  defaultEngine?: RunnerEngine
  isolationMode?: IsolationMode
  memoryEnabled?: boolean
  blindMode?: boolean
  temporary?: boolean
  reuseEmpty?: boolean
  tags?: string[]
  columns?: ColumnConfig[]
  experiment?: Partial<ExperimentConfig>
}

export interface HcMemorySearchHit {
  id: string
  title: string
  summary: string
  source?: string
  path?: string
  pageRef?: string
  tags?: string[]
}

export type HcMemoryCommitSummaryResult =
  | (CompareVerdict & { draftOnly?: false; status?: undefined; note?: undefined })
  | { draftOnly: true; status: 'offline'; note: string }

declare module '@workbench/shared' {
  interface WorkbenchStateRegistry {
    'hc:status': CompareStatusSnapshot
  }

  interface WorkbenchRpcRegistry {
    'hc:bootstrap': {
      params: undefined
      result: BootstrapPayload
    }
    'hc:providers.list': {
      params: undefined
      result: PublicProviderProfile[]
    }
    'hc:providers.save': {
      params: ProviderSaveInput
      result: PublicProviderProfile
    }
    'hc:providers.delete': {
      params: { id: string }
      result: { deleted: boolean }
    }
    'hc:providers.test': {
      params: { id: string }
      result: { ok: boolean; detail: string }
    }
    'hc:providers.fetchModels': {
      params: { id: string }
      result: { models: ModelDescriptor[] }
    }
    'hc:sessions.list': {
      params: undefined
      result: CompareSession[]
    }
    'hc:sessions.create': {
      params: HcSessionCreateInput
      result: CompareSession
    }
    'hc:sessions.get': {
      params: { id: string }
      result: SessionDetailBundle
    }
    'hc:sessions.update': {
      params: { id: string; patch: HcSessionPatch }
      result: CompareSession
    }
    'hc:sessions.persistTemp': {
      params: { id: string }
      result: CompareSession
    }
    'hc:sessions.delete': {
      params: { id: string }
      result: { deleted: boolean }
    }
    'hc:run.send': {
      params: {
        sessionId: string
        prompt: string
        attachments?: AttachmentItem[]
        memoryContext?: string
        targetColumnId?: string
      }
      result: { turn: CompareTurn; runs: ColumnRun[] }
    }
    'hc:run.retryColumn': {
      params: { sessionId: string; runId: string }
      result: ColumnRun
    }
    'hc:run.abort': {
      params: { sessionId?: string; runId?: string } | undefined
      result: { abortedCount: number }
    }
    'hc:stats.leaderboard': {
      params: { engine?: RunnerEngine; tag?: string } | undefined
      result: LeaderboardRow[]
    }
    'hc:diff.text': {
      params: { leftRunId: string; rightRunId: string }
      result: TextDiffResult
    }
    'hc:diff.workspace': {
      params: { sessionId: string; columnId: string }
      result: WorkspaceDiffPayload
    }
    'hc:isolation.applyWinner': {
      params: { sessionId: string; columnId: string }
      result: { appliedFiles: string[] }
    }
    'hc:isolation.cleanup': {
      params: { sessionId: string }
      result: { cleaned: number }
    }
    'hc:verdict.save': {
      params: {
        sessionId: string
        turnId: string
        winnerColumnId?: string
        ratings: Record<string, number>
        notes: string
      }
      result: CompareVerdict
    }
    'hc:memory.draft': {
      params: { sessionId: string; turnId?: string }
      result: {
        kind: 'decision' | 'pitfall' | 'verified'
        title: string
        content: string
        tags: string[]
      }
    }
    'hc:memory.search': {
      params: { query: string; workspaceId?: string; limit?: number }
      result: { items: HcMemorySearchHit[]; source: string }
    }
    'hc:memory.commitSummary': {
      params: {
        sessionId: string
        turnId?: string
        kind?: 'decision' | 'pitfall' | 'verified'
        title?: string
        content?: string
        tags?: string[]
      }
      result: HcMemoryCommitSummaryResult
    }
    'hc:presets.list': {
      params: undefined
      result: PromptPreset[]
    }
    'hc:presets.save': {
      params: {
        id?: string
        name: string
        description: string
        prompt: string
        tags: string[]
        isolationMode: IsolationMode
        memoryEnabled: boolean
      }
      result: PromptPreset
    }
    'hc:presets.delete': {
      params: { id: string }
      result: { deleted: boolean }
    }
    'hc:fs.readContextFile': {
      params: { cwd: string; relPath: string }
      result: { path: string; textContent: string; truncated: boolean }
    }
    'hc:workspaces.list': {
      params: undefined
      result: Array<{ id: string; name: string; cwd?: string }>
    }
  }
}
