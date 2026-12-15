import { resolve } from 'node:path'
import type { Context } from 'cordis'
import type { CompareDatabase } from './db.js'
import { genId } from './db.js'
import { discoverDshEnvironment, type DshDiscoveryResult } from './dsh-discovery.js'
import {
  type DeltaBuffer,
  type EngineCollabBridge,
  executeColumnRun,
  type RunExecutionContext,
} from './engine-executor.js'
import type { WorkspaceIsolationManager } from './isolation.js'
import { ApiHarnessRunner } from './runners/api-harness.js'
import { DshHeadlessRunner } from './runners/dsh-headless.js'
import type { CompareHarnessRunner, HistoryMessageItem } from './runners/types.js'
import {
  buildMemoryCommitDraft,
  computeLineDiff,
  dedupeLatestRuns,
  getBlindCandidateLabel,
} from './telemetry.js'
import type {
  AttachmentItem,
  ColumnConfig,
  ColumnRun,
  CompareSession,
  CompareStatusSnapshot,
  CompareTurn,
  CompareVerdict,
  HcStreamEvent,
  PluginCompareConfig,
  RunnerEngine,
} from './types.js'

export class CompareEngine {
  private static readonly MEMORY_HEALTH_TTL_MS = 10_000
  private static readonly MAX_ATTACHMENTS_PER_TURN = 10
  private static readonly MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

  private runners = new Map<RunnerEngine, CompareHarnessRunner>()
  private activeControllers = new Map<string, { sessionId: string; turnId: string; controller: AbortController }>()
  private preparingSessions = new Set<string>()
  private deltaBuffers = new Map<string, DeltaBuffer>()
  private discoveryCache: DshDiscoveryResult
  private memoryHealthCache: { online: boolean; detail: string; expiresAt: number } | null = null
  private memoryHealthInFlight: Promise<{ online: boolean; detail: string }> | null = null

  constructor(
    private readonly ctx: Context,
    public readonly db: CompareDatabase,
    public readonly isolation: WorkspaceIsolationManager,
    private config: PluginCompareConfig,
    private readonly onStatusChanged: () => void,
  ) {
    this.runners.set('dsh-headless', new DshHeadlessRunner())
    this.runners.set('api-harness', new ApiHarnessRunner())
    this.discoveryCache = discoverDshEnvironment(config.dshCommand)
    this.syncBuiltinProviders()
  }

  updateConfig(nextConfig: PluginCompareConfig) {
    this.config = nextConfig
    this.discoveryCache = discoverDshEnvironment(nextConfig.dshCommand)
    this.syncBuiltinProviders()
    this.onStatusChanged()
  }

  private syncBuiltinProviders() {
    const activeIds: string[] = []
    for (const bp of this.discoveryCache.builtinProviders) {
      this.db.upsertBuiltinProvider(bp)
      activeIds.push(bp.id)
    }
    this.db.pruneStaleBuiltinProviders(activeIds)
  }

  getDiscovery(): DshDiscoveryResult {
    return this.discoveryCache
  }

  refreshDiscovery(customDshHome?: string): DshDiscoveryResult {
    this.discoveryCache = discoverDshEnvironment(this.config.dshCommand, customDshHome)
    this.syncBuiltinProviders()
    this.onStatusChanged()
    return this.discoveryCache
  }

  private getOptionalCollab(): EngineCollabBridge | undefined {
    try {
      const lookup = this.ctx as Context & {
        get?: (name: string) => unknown
        collab?: EngineCollabBridge
      }
      return (lookup.get?.('collab') as EngineCollabBridge | undefined) ?? lookup.collab
    } catch {
      return undefined
    }
  }

  resolveValidWorkspaceId(preferredWorkspaceId?: string): string | undefined {
    if (!preferredWorkspaceId) return undefined
    try {
      return this.getOptionalCollab()?.getWorkspace(preferredWorkspaceId) ? preferredWorkspaceId : undefined
    } catch {
      return undefined
    }
  }

  private async getMemoryHealthCached(): Promise<{ online: boolean; detail: string }> {
    const now = Date.now()
    if (this.memoryHealthCache && now < this.memoryHealthCache.expiresAt) {
      return {
        online: this.memoryHealthCache.online,
        detail: this.memoryHealthCache.detail,
      }
    }
    if (this.memoryHealthInFlight) {
      return await this.memoryHealthInFlight
    }
    const probe = (async () => {
      try {
        const collab = this.getOptionalCollab()
        if (!collab) {
          return { online: false, detail: '记忆桥接未挂载（离线降级）' }
        }
        const health = await collab.checkMemoryHealth()
        const online = Boolean(health.online)
        const detail = health.detail || (online ? 'lan-memory 在线' : 'lan-memory 离线')
        if (health.providerId) {
          this.memoryHealthCache = {
            online,
            detail,
            expiresAt: Date.now() + CompareEngine.MEMORY_HEALTH_TTL_MS,
          }
        }
        return { online, detail }
      } catch {
        const detail = 'lan-memory 离线降级'
        this.memoryHealthCache = {
          online: false,
          detail,
          expiresAt: Date.now() + CompareEngine.MEMORY_HEALTH_TTL_MS,
        }
        return { online: false, detail }
      } finally {
        this.memoryHealthInFlight = null
      }
    })()
    this.memoryHealthInFlight = probe
    return await probe
  }

  async getStatusSnapshot(): Promise<CompareStatusSnapshot> {
    const { online: memoryOnline, detail: memoryDetail } = await this.getMemoryHealthCached()

    return {
      dshAvailable: this.discoveryCache.dshAvailable,
      dshCommand: this.discoveryCache.dshCommand,
      dshDetail: this.discoveryCache.detail,
      activeRuns: this.activeControllers.size,
      providerCount: this.db.listProviders().length,
      sessionCount: this.db.countPersistedSessions(),
      memoryOnline,
      memoryDetail,
    }
  }

  private broadcastEvent(event: HcStreamEvent) {
    this.ctx.workbench.broadcast('hc:event', event)
  }

  private resolveColumnHistory(sessionId: string, columnId: string, beforeTurnId: string): HistoryMessageItem[] {
    const turns = this.db.listTurnsBySession(sessionId)
    const latestRuns = dedupeLatestRuns(this.db.listRunsBySession(sessionId))
    const latestByTurn = new Map<string, ColumnRun>()
    for (const r of latestRuns) {
      if (r.columnId === columnId) {
        latestByTurn.set(r.turnId, r)
      }
    }

    const history: HistoryMessageItem[] = []
    for (const turn of turns) {
      if (turn.id === beforeTurnId) break
      if (turn.targetColumnId && turn.targetColumnId !== columnId) continue
      const run = latestByTurn.get(turn.id)
      if (!run || !run.outputText || run.status === 'aborted') continue

      const userParts: string[] = []
      for (const att of turn.attachments ?? []) {
        if (att.kind !== 'image' && att.textContent) {
          userParts.push(
            `[Attachment: ${att.name}${att.path ? ` (${att.path})` : ''}]\n${att.textContent}`,
          )
        }
      }
      userParts.push(turn.prompt)

      history.push({ role: 'user', content: userParts.join('\n\n') })
      history.push({ role: 'assistant', content: run.outputText })
    }
    return history
  }

  private async preloadMemoryContext(prompt: string, workspaceId?: string): Promise<string | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const collab = this.getOptionalCollab()
      if (!collab) return undefined
      const validWsId = this.resolveValidWorkspaceId(workspaceId)
      const memRes = await Promise.race([
        collab.searchMemory({
          query: prompt.slice(0, 120),
          workspaceId: validWsId,
          scope: 'all',
          limit: 4,
        }),
        new Promise<null>((res) => {
          timer = setTimeout(() => res(null), 4000)
        }),
      ])
      if (memRes && memRes.items.length) {
        return memRes.items
          .map((item) => `- [${item.source}] ${item.title}: ${item.summary}`)
          .join('\n')
      }
    } catch {
      // Offline or deleted-workspace fallback
    } finally {
      if (timer) clearTimeout(timer)
    }
    return undefined
  }

  private createInitialColumnRun(
    session: CompareSession,
    turn: CompareTurn,
    col: ColumnConfig,
  ): ColumnRun {
    const fairness = session.experiment.fairness
    const locked = fairness.lockUniformParams
    const engine = locked ? session.defaultEngine : (col.engineOverride ?? session.defaultEngine)
    const effectiveReasoningEffort = locked
      ? (fairness.sharedReasoningEffort || undefined)
      : (col.reasoningEffort || fairness.sharedReasoningEffort || undefined)
    return this.db.createRun({
      turnId: turn.id,
      sessionId: session.id,
      column: col,
      engine,
      effectiveReasoningEffort,
    })
  }

  isSessionRunning(sessionId: string): boolean {
    if (this.preparingSessions.has(sessionId)) return true
    for (const entry of this.activeControllers.values()) {
      if (entry.sessionId === sessionId) return true
    }
    return false
  }

  private buildExecutionContext(): RunExecutionContext {
    return {
      db: this.db,
      isolation: this.isolation,
      runners: this.runners,
      getConfig: () => this.config,
      activeControllers: this.activeControllers,
      deltaBuffers: this.deltaBuffers,
      resolveColumnHistory: (s, c, t) => this.resolveColumnHistory(s, c, t),
      preloadMemoryContext: (p, w) => this.preloadMemoryContext(p, w),
      resolveValidWorkspaceId: (w) => this.resolveValidWorkspaceId(w),
      getOptionalCollab: () => this.getOptionalCollab(),
      broadcastEvent: (ev) => this.broadcastEvent(ev),
      onStatusChanged: () => this.onStatusChanged(),
    }
  }

  async sendTurn(input: {
    sessionId: string
    prompt: string
    attachments?: AttachmentItem[]
    memoryContext?: string
    targetColumnId?: string
  }): Promise<{ turn: CompareTurn; runs: ColumnRun[] }> {
    const session = this.db.getSession(input.sessionId)
    if (!session) {
      throw new Error(`Session "${input.sessionId}" not found`)
    }
    if (this.isSessionRunning(session.id)) {
      throw new Error('当前会话已有正在运行的评测任务，请等待完成或先点击停止')
    }

    const targetColumns = input.targetColumnId
      ? session.columns.filter((c) => c.id === input.targetColumnId)
      : session.columns

    if (!targetColumns.length) {
      throw new Error('No target columns configured for this session')
    }

    if (input.attachments !== undefined) {
      if (!Array.isArray(input.attachments)) {
        throw new Error('附件参数格式无效')
      }
      if (input.attachments.length > CompareEngine.MAX_ATTACHMENTS_PER_TURN) {
        throw new Error(
          `单轮最多附加 ${CompareEngine.MAX_ATTACHMENTS_PER_TURN} 个附件（当前 ${input.attachments.length} 个）`,
        )
      }
      for (const att of input.attachments) {
        if (!att || typeof att !== 'object') {
          throw new Error('附件条目格式无效')
        }
        const label = typeof att.name === 'string' && att.name.trim() ? att.name.trim() : 'unnamed'
        if (typeof att.textContent === 'string') {
          const textBytes = Buffer.byteLength(att.textContent, 'utf8')
          if (textBytes > CompareEngine.MAX_ATTACHMENT_BYTES) {
            throw new Error(`附件 "${label}" 文本体积超过 5MB 上限，已被服务端拒绝`)
          }
        }
        if (typeof att.dataUrl === 'string' && att.dataUrl.length > 0) {
          const maxB64Chars = Math.ceil((CompareEngine.MAX_ATTACHMENT_BYTES * 4) / 3) + 512
          if (att.dataUrl.length > maxB64Chars) {
            throw new Error(`附件 "${label}" 体积超过 5MB 上限，已被服务端拒绝`)
          }
          const commaIdx = att.dataUrl.indexOf(',')
          const header = commaIdx >= 0 ? att.dataUrl.slice(0, commaIdx) : ''
          const payload = commaIdx >= 0 ? att.dataUrl.slice(commaIdx + 1) : att.dataUrl
          let decodedBytes: number
          if (/;base64/i.test(header)) {
            const clean = payload.replace(/\s+/g, '')
            const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
            decodedBytes = Math.floor((clean.length * 3) / 4) - padding
          } else {
            decodedBytes = Buffer.byteLength(payload, 'utf8')
          }
          if (decodedBytes > CompareEngine.MAX_ATTACHMENT_BYTES) {
            throw new Error(`附件 "${label}" 体积超过 5MB 上限，已被服务端拒绝`)
          }
        }
      }
    }

    this.preparingSessions.add(session.id)
    const createdRuns: ColumnRun[] = []
    try {
      const anyColumnNeedsMemory = session.experiment.fairness.lockUniformParams
        ? session.memoryEnabled
        : targetColumns.some((c) => c.memoryEnabledOverride ?? session.memoryEnabled)

      let resolvedMemoryContext = input.memoryContext
      if (anyColumnNeedsMemory && !resolvedMemoryContext) {
        resolvedMemoryContext = await this.preloadMemoryContext(input.prompt, session.workspaceId)
      }

      const turn = this.db.createTurn({
        sessionId: session.id,
        prompt: input.prompt,
        attachments: input.attachments,
        memoryContext: resolvedMemoryContext,
        targetColumnId: input.targetColumnId,
        experiment: structuredClone(session.experiment),
      })

      let latestSession = session
      if (turn.turnIndex === 1 && (session.title === '新建多模型对比' || !session.title.trim())) {
        const autoTitle = input.prompt.replace(/\s+/g, ' ').trim().slice(0, 36) || '多模型对比'
        const updated = this.db.updateSession(session.id, { title: autoTitle })
        if (updated) {
          latestSession = updated
          this.broadcastEvent({ type: 'session:updated', session: updated })
        }
      } else {
        latestSession = this.db.updateSession(session.id, {}) ?? session
      }

      for (const col of targetColumns) {
        const run = this.createInitialColumnRun(latestSession, turn, col)
        createdRuns.push(run)
      }

      const controllers = createdRuns.map((r) => {
        const controller = new AbortController()
        this.activeControllers.set(r.id, {
          sessionId: session.id,
          turnId: turn.id,
          controller,
        })
        return controller
      })

      this.broadcastEvent({
        type: 'turn:created',
        sessionId: session.id,
        turn,
        runs: createdRuns,
      })
      for (const run of createdRuns) {
        this.broadcastEvent({
          type: 'run:started',
          sessionId: session.id,
          turnId: turn.id,
          run,
        })
      }
      this.onStatusChanged()

      void this.executeRunsParallel(latestSession, turn, targetColumns, createdRuns, controllers)

      return { turn, runs: createdRuns }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err)
      for (const r of createdRuns) {
        r.status = 'failed'
        r.errorText = errMsg
        r.finishedAt = Date.now()
        this.db.saveRun(r)
      }
      throw err
    } finally {
      this.preparingSessions.delete(session.id)
    }
  }

  async retryColumnRun(input: { sessionId: string; runId: string }): Promise<ColumnRun> {
    const session = this.db.getSession(input.sessionId)
    if (!session) throw new Error(`Session "${input.sessionId}" not found`)
    if (this.isSessionRunning(session.id)) {
      throw new Error('当前会话已有正在运行的评测任务，请等待完成或先点击停止')
    }
    const oldRun = this.db.getRun(input.runId)
    if (!oldRun) throw new Error(`Run "${input.runId}" not found`)
    const turn = this.db.listTurnsBySession(session.id).find((t) => t.id === oldRun.turnId)
    if (!turn) throw new Error(`Turn "${oldRun.turnId}" not found`)
    const col = session.columns.find((c) => c.id === oldRun.columnId)
    if (!col) throw new Error(`Column "${oldRun.columnId}" not found`)

    this.preparingSessions.add(session.id)
    try {
      const targetCol: ColumnConfig = { ...col, externalSessionId: undefined }
      let effectiveSession = session
      if (col.externalSessionId) {
        const nextCols = session.columns.map((c) =>
          c.id === col.id ? { ...c, externalSessionId: undefined } : c,
        )
        const updated = this.db.updateSession(session.id, { columns: nextCols })
        if (updated) {
          effectiveSession = updated
          this.broadcastEvent({ type: 'session:updated', session: updated })
        }
      }

      const turnSession: CompareSession = turn.experiment
        ? { ...effectiveSession, experiment: turn.experiment }
        : effectiveSession
      const nextRun = this.createInitialColumnRun(turnSession, turn, targetCol)
      const controller = new AbortController()
      this.activeControllers.set(nextRun.id, {
        sessionId: session.id,
        turnId: turn.id,
        controller,
      })
      this.broadcastEvent({
        type: 'run:started',
        sessionId: session.id,
        turnId: turn.id,
        run: nextRun,
      })
      this.onStatusChanged()
      void this.executeRunsParallel(turnSession, turn, [targetCol], [nextRun], [controller])
      return nextRun
    } finally {
      this.preparingSessions.delete(session.id)
    }
  }

  private async executeRunsParallel(
    session: CompareSession,
    turn: CompareTurn,
    columns: ColumnConfig[],
    runs: ColumnRun[],
    controllers: AbortController[],
  ) {
    const execCtx = this.buildExecutionContext()
    await Promise.allSettled(
      runs.map((run, idx) =>
        executeColumnRun(execCtx, session, turn, columns[idx]!, run, controllers[idx]!),
      ),
    )
  }

  abort(input: { sessionId?: string; runId?: string }): number {
    let count = 0
    for (const [id, entry] of this.activeControllers.entries()) {
      if (
        (input.runId && id === input.runId) ||
        (input.sessionId && entry.sessionId === input.sessionId) ||
        (!input.runId && !input.sessionId)
      ) {
        entry.controller.abort()
        count += 1
      }
    }
    return count
  }

  async commitSummaryToMemory(input: {
    sessionId: string
    turnId?: string
    kind?: 'decision' | 'pitfall' | 'verified'
    title?: string
    content?: string
    tags?: string[]
  }): Promise<CompareVerdict | { draftOnly: true; status: 'offline'; note: string }> {
    const session = this.db.getSession(input.sessionId)
    if (!session) throw new Error(`Session "${input.sessionId}" not found`)

    const turns = this.db.listTurnsBySession(session.id)
    const turn = input.turnId ? turns.find((t) => t.id === input.turnId) : turns[turns.length - 1]
    if (!turn) {
      return {
        draftOnly: true,
        status: 'offline',
        note: '暂无轮次记录',
      }
    }

    const allSessionRuns = this.db.listRunsBySession(session.id)
    const turnRuns = dedupeLatestRuns(
      allSessionRuns.filter((r) => r.turnId === turn.id),
      session.columns,
    )
    const verdicts = this.db.listVerdictsBySession(session.id)
    const verdict = verdicts.find((v) => v.turnId === turn.id)

    const draft = buildMemoryCommitDraft({
      session,
      turn,
      runs: turnRuns,
      allSessionRuns,
      verdict,
    })
    const kind = input.kind ?? draft.kind
    const title = input.title?.trim() || draft.title
    const content = input.content?.trim() || draft.content
    const tags = input.tags?.length ? input.tags : draft.tags

    const collab = this.getOptionalCollab()
    let workspaceId = this.resolveValidWorkspaceId(session.workspaceId)
    if (!workspaceId && collab) {
      const allWorkspaces = collab.listWorkspaces()
      const normCwd = session.cwd ? resolve(session.cwd).toLowerCase() : ''
      const matchedByCwd = normCwd
        ? allWorkspaces.find((w) => w.cwd && resolve(w.cwd).toLowerCase() === normCwd)
        : undefined
      workspaceId = matchedByCwd?.id ?? allWorkspaces[0]?.id
    }

    let res: { id: string; status: 'published' | 'pending' | 'offline'; reviewUrl?: string }
    if (!workspaceId || !collab) {
      res = { id: genId('mem_offline'), status: 'offline' }
    } else {
      try {
        res = await collab.commitMemory({
          workspaceId,
          kind,
          title,
          content,
          tags,
        })
      } catch {
        res = { id: genId('mem_offline'), status: 'offline' }
      }
    }

    return this.db.saveVerdict({
      sessionId: session.id,
      turnId: turn.id,
      winnerColumnId: verdict?.winnerColumnId,
      ratings: verdict?.ratings ?? {},
      notes: verdict?.notes ?? '',
      memoryCommitStatus: res.status,
      memoryCommitId: res.id,
      memoryReviewUrl: res.reviewUrl,
    })
  }

  computeTextDiff(input: { leftRunId: string; rightRunId: string }) {
    const left = this.db.getRun(input.leftRunId)
    const right = this.db.getRun(input.rightRunId)
    if (!left || !right) {
      throw new Error('Selected runs not found for text diff')
    }
    const leftSession = this.db.getSession(left.sessionId)
    const rightSession = this.db.getSession(right.sessionId)
    const leftLabel = leftSession?.blindMode
      ? getBlindCandidateLabel(
          leftSession.columns,
          left.columnId,
          this.db.listRunsBySession(leftSession.id),
        )
      : `${left.columnLabel} (${left.modelId})`
    const rightLabel = rightSession?.blindMode
      ? getBlindCandidateLabel(
          rightSession.columns,
          right.columnId,
          this.db.listRunsBySession(rightSession.id),
        )
      : `${right.columnLabel} (${right.modelId})`
    return computeLineDiff(left.outputText, right.outputText, leftLabel, rightLabel)
  }

  async dispose(cleanupWorktrees = true) {
    this.abort({})
    this.memoryHealthCache = null
    this.memoryHealthInFlight = null
    for (const buf of this.deltaBuffers.values()) {
      if (buf.timer) clearTimeout(buf.timer)
    }
    this.deltaBuffers.clear()
    if (cleanupWorktrees) {
      await this.isolation.cleanupAll()
    }
  }
}
