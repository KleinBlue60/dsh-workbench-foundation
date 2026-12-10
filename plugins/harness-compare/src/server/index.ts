import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from 'cordis'
import Schema from 'schemastery'
import '@workbench/kernel'
import { CompareDatabase, toPublicProvider } from './db.js'
import { CompareEngine } from './engine.js'
import { safeJoin, WorkspaceIsolationManager } from './isolation.js'
import { fetchProviderModels, testProviderConnection } from './runners/api-harness.js'
import {
  buildMemoryCommitDraft,
  dedupeLatestRuns,
  getBlindCandidateLabel,
} from './telemetry.js'
import type {
  AttachmentItem,
  ColumnConfig,
  CompareSession,
  ExperimentConfig,
  IsolationMode,
  PluginCompareConfig,
  ProviderSaveInput,
  RunnerEngine,
} from './types.js'

export const name = 'harness-compare'
export const inject = ['workbench', 'storage', 'server', 'workbenchLogger']

interface OptionalCollabLike {
  listWorkspaces(): Array<{ id: string; name: string; cwd?: string }>
  getWorkspace(id: string): { id: string; name: string; cwd?: string } | undefined
  searchMemory(input: {
    query: string
    workspaceId?: string
    scope?: 'hot' | 'cold' | 'all'
    limit?: number
  }): Promise<{ items: Array<Record<string, unknown>>; source: string }>
}

function getOptionalCollab(ctx: Context): OptionalCollabLike | undefined {
  try {
    const lookup = ctx as Context & {
      get?: (name: string) => unknown
      collab?: OptionalCollabLike
    }
    return (lookup.get?.('collab') as OptionalCollabLike | undefined) ?? lookup.collab
  } catch {
    return undefined
  }
}

export const Config: Schema<PluginCompareConfig> = Schema.object({
  defaultEngine: Schema.union([
    Schema.const('dsh-headless').description('DSH Headless (同构工具链主引擎)'),
    Schema.const('api-harness').description('内置 API Harness (轻量 SSE 工具循环)'),
  ])
    .default('dsh-headless')
    .description('默认执行引擎'),
  defaultIsolationMode: Schema.union([
    Schema.const('read-only').description('只读沙箱 (零副作用)'),
    Schema.const('isolated-worktree').description('独立隔离工作区 (Git Worktree / 临时副本)'),
    Schema.const('shared-cwd').description('共享目录'),
  ])
    .default('read-only')
    .description('默认工作目录隔离模式'),
  dshCommand: Schema.string().default('dsh').description('本机 DSH CLI 可执行命令或路径'),
  runTimeoutSec: Schema.number().min(15).max(1800).default(240).description('单栏单轮超时时间（秒）'),
  maxColumns: Schema.number().min(2).max(4).default(4).description('最大并排对比栏数'),
  autoCleanupTempWorktrees: Schema.boolean()
    .default(true)
    .description('删除会话或停用插件时自动清理隔离工作区'),
})

function buildDefaultColumns(engine: CompareEngine, targetEngine?: RunnerEngine): ColumnConfig[] {
  const providers = engine.db.listProviders()
  const chosen =
    targetEngine === 'api-harness'
      ? providers.find((p) => !p.isBuiltin && p.models.length > 0) ??
        providers.find((p) => p.id !== 'deepseek-account' && p.models.length > 0) ??
        providers[0]
      : providers.find((p) => p.id === 'deepseek-official') ?? providers[0]
  const m1 = chosen?.models[0]?.id || 'deepseek-flash'
  const m2 = chosen?.models[1]?.id || m1
  const pId = chosen?.id || 'deepseek-official'
  return [
    {
      id: 'col_a',
      label: 'Model A',
      providerId: pId,
      modelId: m1,
    },
    {
      id: 'col_b',
      label: 'Model B',
      providerId: pId,
      modelId: m2,
    },
  ]
}

function buildMarkdownExport(
  session: CompareSession,
  turns: ReturnType<CompareDatabase['listTurnsBySession']>,
  runs: ReturnType<CompareDatabase['listRunsBySession']>,
  stepsByRun: Record<string, ReturnType<CompareDatabase['listStepsByRun']>>,
  verdicts: ReturnType<CompareDatabase['listVerdictsBySession']>,
  allSessionRuns?: ReturnType<CompareDatabase['listRunsBySession']>,
): string {
  const isBlind = Boolean(session.blindMode)
  const latestRuns = dedupeLatestRuns(runs, session.columns)
  const refRuns = allSessionRuns ?? runs
  const lines: string[] = [
    `# ${session.title}`,
    '',
    `- **Session ID**: \`${session.id}\``,
    `- **Engine**: \`${session.defaultEngine}\` | **Isolation**: \`${session.isolationMode}\` | **Memory**: ${session.memoryEnabled ? 'ON' : 'OFF'}${isBlind ? ' | **Blind Mode**: ON' : ''}`,
    `- **CWD**: \`${session.cwd}\``,
    '',
  ]

  for (const turn of turns) {
    lines.push(`## Turn ${turn.turnIndex}`, '', `> ${turn.prompt}`, '')
    const turnRuns = latestRuns.filter((r) => r.turnId === turn.id)
    for (const r of turnRuns) {
      const colLabel = isBlind
        ? getBlindCandidateLabel(session.columns, r.columnId, refRuns)
        : r.columnLabel
      const modelDisplay = isBlind ? '[盲测隐藏]' : `${r.providerId}/${r.modelId}`
      lines.push(
        `### ${colLabel} — \`${modelDisplay}\` (${r.status})`,
        `- 耗时: ${(r.metrics.durationMs / 1000).toFixed(2)}s | TTFT: ${r.metrics.ttftMs != null ? `${r.metrics.ttftMs}ms` : '-'} | 工具调用: ${r.metrics.toolCallsTotal} (失败 ${r.metrics.toolCallsFailed}, ${r.metrics.toolFailureRate}%) | Token: ${r.metrics.totalTokens}`,
      )
      const steps = stepsByRun[r.id] ?? []
      if (steps.some((s) => s.kind === 'tool_call')) {
        lines.push('', '#### 工具步骤')
        for (const s of steps.filter((x) => x.kind === 'tool_call')) {
          lines.push(
            `- \`${s.toolName}\`: ${s.ok ? 'OK' : `FAILED (${s.failureCategory})`} (${s.durationMs}ms)`,
          )
        }
      }
      if (r.outputText) {
        lines.push('', '#### 输出', '', r.outputText)
      }
      if (r.errorText) {
        lines.push('', '#### 错误', '', `\`${r.errorText}\``)
      }
      lines.push('')
    }

    const v = verdicts.find((x) => x.turnId === turn.id)
    if (v) {
      const winnerLabel = v.winnerColumnId
        ? isBlind
          ? getBlindCandidateLabel(session.columns, v.winnerColumnId, refRuns)
          : v.winnerColumnId
        : '未指定'
      lines.push(
        `### 人工裁决`,
        `- Winner: ${winnerLabel}`,
        `- Notes: ${v.notes || '-'}`,
        '',
      )
    }
  }

  return lines.join('\n')
}

export async function apply(ctx: Context, config: PluginCompareConfig) {
  const here = dirname(fileURLToPath(import.meta.url))
  const pluginRoot = resolve(here, '../..')

  const db = new CompareDatabase(ctx.storage.rawDb)
  const isolation = new WorkspaceIsolationManager()

  let statusHandle: { refresh: () => void } | null = null
  const engine = new CompareEngine(ctx, db, isolation, config, () => {
    statusHandle?.refresh()
  })

  ctx.workbench.addEntry({
    dev: resolve(pluginRoot, 'src', 'client', 'index.ts'),
    prod: resolve(pluginRoot, 'dist', 'client', 'index.js'),
  })

  statusHandle = ctx.workbench.provideState('hc:status', async () => {
    return await engine.getStatusSnapshot()
  })

  // Cleanup active processes & isolated temp worktrees on plugin disable/reload
  ctx.effect(() => () => {
    return engine.dispose(Boolean(config.autoCleanupTempWorktrees)).catch((err) => {
      ctx.workbenchLogger.warn('harness-compare', 'Error during harness-compare dispose', {
        error: err instanceof Error ? err.message : String(err),
      })
    })
  }, 'harness-compare.dispose()')

  ctx.workbenchLogger.info('harness-compare', 'Plugin initialized', {
    defaultEngine: config.defaultEngine,
    defaultIsolationMode: config.defaultIsolationMode,
  })

  /* ------------------------------------------------------------------ Reversible HTTP Routes */

  ctx.server.route('GET', '/api/plugins/harness-compare/health', async (c) => {
    const status = await engine.getStatusSnapshot()
    return c.json({ ok: true, plugin: name, ...status })
  })

  ctx.server.route('GET', '/api/plugins/harness-compare/export/:sessionId', (c) => {
    const pathname = new URL(c.req.url).pathname
    const match = /\/export\/([^/]+)$/.exec(pathname)
    const sessionId = match ? decodeURIComponent(match[1]!) : ''
    const format = c.req.query('format') === 'json' ? 'json' : 'md'
    const session = db.getSession(sessionId)
    if (!session) {
      return c.json({ ok: false, error: 'Session not found' }, 404)
    }
    const safeFileId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'session'
    const turns = db.listTurnsBySession(sessionId)
    const allSessionRuns = db.listRunsBySession(sessionId)
    const latestRuns = dedupeLatestRuns(allSessionRuns, session.columns)
    const stepsByRun: Record<string, ReturnType<CompareDatabase['listStepsByRun']>> = {}
    for (const r of latestRuns) {
      stepsByRun[r.id] = db.listStepsByRun(r.id)
    }
    const verdicts = db.listVerdictsBySession(sessionId)

    if (format === 'json') {
      const isBlind = Boolean(session.blindMode)
      const exportSession: CompareSession = isBlind
        ? {
            ...session,
            columns: session.columns.map((col, idx) => ({
              ...col,
              label: `候选 ${String.fromCharCode(65 + idx)}`,
              providerId: 'blind-hidden',
              modelId: `候选 ${String.fromCharCode(65 + idx)}`,
              engineOverride: undefined,
              reasoningEffort: undefined,
              systemPrompt: undefined,
              externalSessionId: undefined,
            })),
          }
        : session
      const exportRuns = isBlind
        ? latestRuns.map((r) => {
            const cand = getBlindCandidateLabel(session.columns, r.columnId, allSessionRuns)
            return {
              ...r,
              columnLabel: cand,
              providerId: 'blind-hidden',
              modelId: cand,
              reasoningEffort: undefined,
              isolatedCwd: undefined,
              externalSessionId: undefined,
            }
          })
        : latestRuns

      return new Response(
        JSON.stringify(
          {
            ok: true,
            session: exportSession,
            turns,
            runs: exportRuns,
            stepsByRun,
            verdicts,
          },
          null,
          2,
        ),
        {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Disposition': `attachment; filename="harness-compare-${safeFileId}.json"`,
          },
        },
      )
    }
    const md = buildMarkdownExport(
      session,
      turns,
      latestRuns,
      stepsByRun,
      verdicts,
      allSessionRuns,
    )
    return new Response(md, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="harness-compare-${safeFileId}.md"`,
      },
    })
  })

  /* ------------------------------------------------------------------ RPC Contracts */

  ctx.workbench.rpc('hc:bootstrap', async () => {
    const discovery = engine.refreshDiscovery()
    const status = await engine.getStatusSnapshot()
    return {
      config,
      status,
      discovery: {
        dshAvailable: discovery.dshAvailable,
        dshCommand: discovery.dshCommand,
        detail: discovery.detail,
      },
      providers: db.listProviders().map(toPublicProvider),
      sessions: db.listSessions(40),
      presets: db.listPresets(),
      workspaces: getOptionalCollab(ctx)?.listWorkspaces() ?? [],
      defaultCwd: ctx.server.config.workspaceRoot,
    }
  })

  ctx.workbench.rpc('hc:providers.list', () => {
    return db.listProviders().map(toPublicProvider)
  })

  ctx.workbench.rpc<ProviderSaveInput>('hc:providers.save', (params) => {
    const saved = db.saveProvider(params)
    statusHandle?.refresh()
    return toPublicProvider(saved)
  })

  ctx.workbench.rpc<{ id: string }>('hc:providers.delete', ({ id }) => {
    const deleted = db.deleteProvider(id)
    statusHandle?.refresh()
    return { deleted }
  })

  ctx.workbench.rpc<{ id: string }>('hc:providers.test', async ({ id }) => {
    const p = db.getProvider(id)
    if (!p) throw new Error(`Provider "${id}" not found`)
    return await testProviderConnection(p, config.dshCommand)
  })

  ctx.workbench.rpc<{ id: string }>('hc:providers.fetchModels', async ({ id }) => {
    const p = db.getProvider(id)
    if (!p) throw new Error(`Provider "${id}" not found`)
    const models = await fetchProviderModels(p)
    if (models.length && !p.isBuiltin) {
      db.saveProvider({
        id: p.id,
        name: p.name,
        protocol: p.protocol === 'dsh-builtin' ? 'openai-completions' : p.protocol,
        baseUrl: p.baseUrl || '',
        authMode: p.authMode === 'dsh-managed' ? 'none' : p.authMode,
        envVar: p.envVar,
        models,
      })
    }
    return { models }
  })

  ctx.workbench.rpc('hc:sessions.list', () => db.listSessions(60))

  ctx.workbench.rpc<{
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
  }>('hc:sessions.create', (params) => {
    const validWsId = engine.resolveValidWorkspaceId(params?.workspaceId)
    const ws = validWsId ? getOptionalCollab(ctx)?.getWorkspace(validWsId) : undefined
    const resolvedCwd = params?.cwd?.trim() || ws?.cwd || ctx.server.config.workspaceRoot
    const resolvedEngine = params?.defaultEngine ?? config.defaultEngine

    if (params?.reuseEmpty && !params?.temporary) {
      const normPath = (p?: string) => (p ? resolve(p).toLowerCase() : '')
      const targetCwdNorm = normPath(resolvedCwd)
      const reusable = db.listSessions(60).find((s) => {
        if (s.temporary) return false
        const cwdMatches = normPath(s.cwd) === targetCwdNorm
        if (validWsId && params?.cwd) {
          if (!(s.workspaceId === validWsId || cwdMatches)) return false
          if (s.workspaceId && s.workspaceId !== validWsId) return false
        } else if (validWsId) {
          if (!(s.workspaceId === validWsId || (!s.workspaceId && cwdMatches))) return false
        } else if (params?.cwd) {
          if (!cwdMatches) return false
        }
        return db.listTurnsBySession(s.id).length === 0 && !engine.isSessionRunning(s.id)
      })
      if (reusable) {
        if (validWsId && reusable.workspaceId !== validWsId) {
          return db.updateSession(reusable.id, { workspaceId: validWsId }) ?? reusable
        }
        return reusable
      }
    }

    const maxCols = Math.max(2, Number(config.maxColumns) || 4)
    const initialCols = params?.columns?.length
      ? params.columns.slice(0, maxCols)
      : buildDefaultColumns(engine, resolvedEngine).slice(0, maxCols)

    const session = db.createSession({
      title: params?.title,
      workspaceId: validWsId ?? params?.workspaceId,
      cwd: resolvedCwd,
      defaultEngine: resolvedEngine,
      isolationMode: params?.isolationMode ?? config.defaultIsolationMode,
      memoryEnabled: Boolean(params?.memoryEnabled),
      blindMode: Boolean(params?.blindMode),
      temporary: Boolean(params?.temporary),
      tags: params?.tags ?? [],
      columns: initialCols,
      experiment: params?.experiment,
    })
    statusHandle?.refresh()
    return session
  })

  ctx.workbench.rpc<{ id: string }>('hc:sessions.get', ({ id }) => {
    const session = db.getSession(id)
    if (!session) throw new Error(`Session "${id}" not found`)
    const turns = db.listTurnsBySession(id)
    const runs = db.listRunsBySession(id)
    const stepsByRun: Record<string, ReturnType<CompareDatabase['listStepsByRun']>> = {}
    for (const r of runs) {
      stepsByRun[r.id] = db.listStepsByRun(r.id)
    }
    const verdicts = db.listVerdictsBySession(id)
    return { session, turns, runs, stepsByRun, verdicts }
  })

  ctx.workbench.rpc<{
    id: string
    patch: Partial<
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
  }>('hc:sessions.update', async ({ id, patch }) => {
    const prev = db.getSession(id)
    if (!prev) throw new Error(`Session "${id}" not found`)

    const sanitizedPatch = { ...patch }
    if (Array.isArray(sanitizedPatch.columns)) {
      const cap = Math.max(2, Number(config.maxColumns) || 4, prev.columns.length)
      if (sanitizedPatch.columns.length > cap) {
        sanitizedPatch.columns = sanitizedPatch.columns.slice(0, cap)
      }
    }

    const updated = db.updateSession(id, sanitizedPatch)
    if (!updated) throw new Error(`Session "${id}" not found`)

    if (!engine.isSessionRunning(id)) {
      const cwdOrIsoChanged =
        (sanitizedPatch.cwd !== undefined && sanitizedPatch.cwd !== prev.cwd) ||
        (sanitizedPatch.isolationMode !== undefined &&
          sanitizedPatch.isolationMode !== prev.isolationMode)
      if (cwdOrIsoChanged) {
        await isolation.cleanupSession(id)
      } else if (Array.isArray(sanitizedPatch.columns)) {
        const nextColIds = new Set(updated.columns.map((c) => c.id))
        for (const oldCol of prev.columns) {
          if (!nextColIds.has(oldCol.id)) {
            await isolation.cleanupColumn(id, oldCol.id)
          }
        }
      }
    }

    ctx.workbench.broadcast('hc:event', { type: 'session:updated', session: updated })
    return updated
  })

  ctx.workbench.rpc<{ id: string }>('hc:sessions.persistTemp', ({ id }) => {
    const persisted = db.persistTemporarySession(id)
    if (!persisted) throw new Error(`Session "${id}" not found`)
    statusHandle?.refresh()
    return persisted
  })

  ctx.workbench.rpc<{ id: string }>('hc:sessions.delete', async ({ id }) => {
    engine.abort({ sessionId: id })
    await isolation.cleanupSession(id)
    const deleted = db.deleteSession(id)
    statusHandle?.refresh()
    return { deleted }
  })

  ctx.workbench.rpc<{
    sessionId: string
    prompt: string
    attachments?: AttachmentItem[]
    memoryContext?: string
    targetColumnId?: string
  }>('hc:run.send', async (params) => {
    return await engine.sendTurn(params)
  })

  ctx.workbench.rpc<{ sessionId: string; runId: string }>('hc:run.retryColumn', async (params) => {
    return await engine.retryColumnRun(params)
  })

  ctx.workbench.rpc<{ sessionId?: string; runId?: string }>('hc:run.abort', (params) => {
    return { abortedCount: engine.abort(params ?? {}) }
  })

  ctx.workbench.rpc<{ engine?: RunnerEngine; tag?: string } | undefined>(
    'hc:stats.leaderboard',
    (params) => db.queryLeaderboard(params),
  )

  ctx.workbench.rpc<{ leftRunId: string; rightRunId: string }>('hc:diff.text', (params) => {
    return engine.computeTextDiff(params)
  })

  ctx.workbench.rpc<{ sessionId: string; columnId: string }>(
    'hc:diff.workspace',
    async ({ sessionId, columnId }) => {
      const handle = isolation.getHandle(sessionId, columnId)
      if (!handle || handle.kind === 'direct') {
        return { kind: 'direct', files: [], skippedLargeFiles: [] }
      }
      const files = await isolation.computeFileDiff(handle)
      const skippedLargeFiles = handle.skippedLargeFiles
        ? [...handle.skippedLargeFiles.values()]
        : []
      return {
        kind: handle.kind,
        effectiveCwd: handle.effectiveCwd,
        files,
        skippedLargeFiles,
      }
    },
  )

  ctx.workbench.rpc<{ sessionId: string; columnId: string }>(
    'hc:isolation.applyWinner',
    async ({ sessionId, columnId }) => {
      const handle = isolation.getHandle(sessionId, columnId)
      if (!handle || handle.kind === 'direct') {
        throw new Error('该对比栏未使用隔离工作区，无需应用改动')
      }
      return await isolation.applyToSource(handle)
    },
  )

  ctx.workbench.rpc<{ sessionId: string }>('hc:isolation.cleanup', async ({ sessionId }) => {
    const cleaned = await isolation.cleanupSession(sessionId)
    if (cleaned > 0) {
      const sess = db.getSession(sessionId)
      if (sess) {
        db.updateSession(sessionId, {
          columns: sess.columns.map((c) => ({ ...c, externalSessionId: undefined })),
        })
      }
    }
    return { cleaned }
  })

  ctx.workbench.rpc<{
    sessionId: string
    turnId: string
    winnerColumnId?: string
    ratings: Record<string, number>
    notes: string
  }>('hc:verdict.save', (params) => {
    return db.saveVerdict(params)
  })

  ctx.workbench.rpc<{ sessionId: string; turnId?: string }>('hc:memory.draft', ({ sessionId, turnId }) => {
    const session = db.getSession(sessionId)
    if (!session) throw new Error(`Session "${sessionId}" not found`)
    const turns = db.listTurnsBySession(sessionId)
    const turn = turnId ? turns.find((t) => t.id === turnId) : turns[turns.length - 1]
    const allSessionRuns = db.listRunsBySession(sessionId)
    const runs = dedupeLatestRuns(
      allSessionRuns.filter((r) => !turn || r.turnId === turn.id),
      session.columns,
    )
    const verdict = db
      .listVerdictsBySession(sessionId)
      .find((v) => !turn || v.turnId === turn.id)
    return buildMemoryCommitDraft({ session, turn, runs, allSessionRuns, verdict })
  })

  ctx.workbench.rpc<{
    query: string
    workspaceId?: string
    limit?: number
  }>('hc:memory.search', async (params) => {
    try {
      const validWsId = engine.resolveValidWorkspaceId(params?.workspaceId)
      const collab = getOptionalCollab(ctx)
      if (!collab) return { items: [], source: 'offline-fallback' }
      return await collab.searchMemory({
        query: params?.query ?? '',
        workspaceId: validWsId,
        scope: 'all',
        limit: params?.limit ?? 8,
      })
    } catch {
      return { items: [], source: 'offline-fallback' }
    }
  })

  ctx.workbench.rpc<{
    sessionId: string
    turnId?: string
    kind?: 'decision' | 'pitfall' | 'verified'
    title?: string
    content?: string
    tags?: string[]
  }>('hc:memory.commitSummary', async (params) => {
    return await engine.commitSummaryToMemory(params)
  })

  ctx.workbench.rpc('hc:presets.list', () => db.listPresets())

  ctx.workbench.rpc<{
    id?: string
    name: string
    description: string
    prompt: string
    tags: string[]
    isolationMode: IsolationMode
    memoryEnabled: boolean
  }>('hc:presets.save', (params) => db.savePreset(params))

  ctx.workbench.rpc<{ id: string }>('hc:presets.delete', ({ id }) => ({
    deleted: db.deletePreset(id),
  }))

  ctx.workbench.rpc<{ cwd: string; relPath: string }>('hc:fs.readContextFile', ({ cwd, relPath }) => {
    const abs = safeJoin(cwd || ctx.server.config.workspaceRoot, relPath)
    if (!abs || !existsSync(abs)) {
      throw new Error(`找不到文件: ${relPath}`)
    }
    const st = statSync(abs)
    if (!st.isFile()) {
      throw new Error(`找不到文件: ${relPath}`)
    }
    const maxBytes = 64 * 1024
    const maxChars = 16000
    const fd = openSync(abs, 'r')
    let raw = ''
    try {
      const readLen = Math.min(st.size, maxBytes)
      const buf = Buffer.alloc(readLen)
      const n = readSync(fd, buf, 0, readLen, 0)
      raw = buf.subarray(0, n).toString('utf8')
    } finally {
      closeSync(fd)
    }
    return {
      path: relPath,
      textContent: raw.slice(0, maxChars),
      truncated: st.size > maxBytes || raw.length > maxChars,
    }
  })

  ctx.workbench.rpc('hc:workspaces.list', () => getOptionalCollab(ctx)?.listWorkspaces() ?? [])
}
