import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { createEmptyMetrics } from './telemetry.js'
import {
  normalizeExperimentConfig,
  type AttachmentItem,
  type ColumnConfig,
  type ColumnRun,
  type CompareSession,
  type CompareTurn,
  type CompareVerdict,
  type ExperimentConfig,
  type FileDiffSummary,
  type IsolationMode,
  type LeaderboardRow,
  type ModelDescriptor,
  type PromptPreset,
  type ProviderProfile,
  type ProviderSaveInput,
  type PublicProviderProfile,
  type RunMetrics,
  type RunnerEngine,
  type TimelineStep,
} from './types.js'

export function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function maskSecret(secret?: string): string | undefined {
  if (!secret) return undefined
  if (secret.length <= 8) return '****'
  return `${secret.slice(0, 4)}...${secret.slice(-4)}`
}

export function toPublicProvider(p: ProviderProfile): PublicProviderProfile {
  return {
    id: p.id,
    name: p.name,
    protocol: p.protocol,
    baseUrl: p.baseUrl,
    authMode: p.authMode,
    envVar: p.envVar,
    hasStoredSecret: Boolean(p.localSecret),
    secretPreview: maskSecret(p.localSecret),
    models: p.models,
    isBuiltin: p.isBuiltin,
    updatedAt: p.updatedAt,
  }
}

export class CompareDatabase {
  private tempSessions = new Map<string, CompareSession>()
  private tempTurns = new Map<string, CompareTurn[]>()
  private tempRuns = new Map<string, ColumnRun[]>()
  private tempSteps = new Map<string, TimelineStep[]>()
  private tempVerdicts = new Map<string, CompareVerdict[]>()
  private deletedSessionIds = new Set<string>()

  constructor(private readonly db: DatabaseSync) {
    this.migrate()
  }

  private migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hc_providers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        protocol TEXT NOT NULL,
        base_url TEXT,
        auth_mode TEXT NOT NULL,
        env_var TEXT,
        local_secret TEXT,
        models_json TEXT NOT NULL,
        is_builtin INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hc_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        workspace_id TEXT,
        cwd TEXT NOT NULL,
        default_engine TEXT NOT NULL,
        isolation_mode TEXT NOT NULL,
        memory_enabled INTEGER NOT NULL DEFAULT 0,
        blind_mode INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        columns_json TEXT NOT NULL,
        experiment_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS hc_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_index INTEGER NOT NULL,
        prompt TEXT NOT NULL,
        attachments_json TEXT NOT NULL DEFAULT '[]',
        memory_context TEXT,
        target_column_id TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hc_turns_session ON hc_turns(session_id, turn_index);

      CREATE TABLE IF NOT EXISTS hc_runs (
        id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        column_id TEXT NOT NULL,
        column_label TEXT NOT NULL,
        engine TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        reasoning_effort TEXT,
        status TEXT NOT NULL,
        external_session_id TEXT,
        isolated_cwd TEXT,
        thinking_text TEXT NOT NULL DEFAULT '',
        output_text TEXT NOT NULL DEFAULT '',
        error_text TEXT,
        metrics_json TEXT NOT NULL,
        diff_summary_json TEXT NOT NULL DEFAULT '[]',
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_hc_runs_session ON hc_runs(session_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_hc_runs_model ON hc_runs(engine, provider_id, model_id);

      CREATE TABLE IF NOT EXISTS hc_steps (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        tool_name TEXT,
        call_id TEXT,
        args_json TEXT,
        result_text TEXT,
        ok INTEGER NOT NULL DEFAULT 1,
        failure_category TEXT NOT NULL DEFAULT 'none',
        duration_ms INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hc_steps_run ON hc_steps(run_id, seq);

      CREATE TABLE IF NOT EXISTS hc_verdicts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        winner_column_id TEXT,
        ratings_json TEXT NOT NULL DEFAULT '{}',
        notes TEXT NOT NULL DEFAULT '',
        memory_commit_status TEXT,
        memory_commit_id TEXT,
        memory_review_url TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_hc_verdicts_session ON hc_verdicts(session_id, created_at);

      CREATE TABLE IF NOT EXISTS hc_presets (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        isolation_mode TEXT NOT NULL DEFAULT 'read-only',
        memory_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `)

    // Backward-compatible schema migration for existing hc_sessions tables
    const cols = this.db.prepare('PRAGMA table_info(hc_sessions)').all() as Array<{ name: string }>
    if (!cols.some((c) => c.name === 'experiment_json')) {
      this.db.exec('ALTER TABLE hc_sessions ADD COLUMN experiment_json TEXT;')
    }

    // Recover any orphan status='running'/'queued' rows left over from abnormal host exit or plugin reload
    this.recoverOrphanRunningRuns()
  }

  recoverOrphanRunningRuns(): number {
    const now = Date.now()
    this.db
      .prepare(`
        UPDATE hc_steps
        SET ok = 0,
            failure_category = 'aborted',
            result_text = '运行因宿主重启或插件重载而中断'
        WHERE run_id IN (SELECT id FROM hc_runs WHERE status IN ('running', 'queued'))
          AND kind = 'tool_call'
          AND result_text IS NULL
      `)
      .run()
    const res = this.db
      .prepare(`
        UPDATE hc_runs
        SET status = 'failed',
            error_text = CASE
              WHEN error_text IS NULL OR error_text = '' THEN '运行因宿主重启或插件重载而中断'
              ELSE error_text
            END,
            finished_at = COALESCE(finished_at, ?)
        WHERE status IN ('running', 'queued')
      `)
      .run(now)
    return Number(res.changes)
  }

  private markSessionDeleted(id: string) {
    if (this.deletedSessionIds.size >= 2000) {
      const oldest = this.deletedSessionIds.values().next().value
      if (oldest) this.deletedSessionIds.delete(oldest)
    }
    this.deletedSessionIds.add(id)
  }

  private hasPersistedSessionRow(id: string): boolean {
    const row = this.db.prepare('SELECT 1 AS ok FROM hc_sessions WHERE id = ?').get(id) as
      | { ok: number }
      | undefined
    return Boolean(row?.ok)
  }

  /* ------------------------------------------------------------------ providers */

  listProviders(): ProviderProfile[] {
    const rows = this.db
      .prepare(`
        SELECT * FROM hc_providers
        ORDER BY is_builtin DESC,
                 CASE
                   WHEN id = 'deepseek-official' THEN 0
                   WHEN id = 'deepseek-account' THEN 1
                   ELSE 2
                 END ASC,
                 updated_at DESC
      `)
      .all() as Array<Record<string, any>>
    return rows.map((r) => this.mapProviderRow(r))
  }

  getProvider(id: string): ProviderProfile | undefined {
    const row = this.db.prepare('SELECT * FROM hc_providers WHERE id = ?').get(id) as
      | Record<string, any>
      | undefined
    return row ? this.mapProviderRow(row) : undefined
  }

  upsertBuiltinProvider(input: Omit<ProviderProfile, 'updatedAt'>): ProviderProfile {
    const now = Date.now()
    this.db
      .prepare(`
        INSERT INTO hc_providers (id, name, protocol, base_url, auth_mode, env_var, local_secret, models_json, is_builtin, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          protocol = excluded.protocol,
          base_url = excluded.base_url,
          auth_mode = excluded.auth_mode,
          env_var = excluded.env_var,
          models_json = excluded.models_json,
          is_builtin = 1,
          updated_at = excluded.updated_at
      `)
      .run(
        input.id,
        input.name,
        input.protocol,
        input.baseUrl ?? null,
        input.authMode,
        input.envVar ?? null,
        input.localSecret ?? null,
        JSON.stringify(input.models),
        now,
      )
    return this.getProvider(input.id)!
  }

  saveProvider(input: ProviderSaveInput): ProviderProfile {
    const trimmedName = input.name?.trim() || ''
    const trimmedUrl = input.baseUrl?.trim() || ''
    if (!trimmedName) {
      throw new Error('渠道名称不能为空')
    }
    if (!trimmedUrl) {
      throw new Error('Base URL 不能为空')
    }
    const cleanModels = Array.isArray(input.models)
      ? input.models.filter((m) => m && typeof m.id === 'string' && m.id.trim())
      : []
    if (cleanModels.length === 0) {
      throw new Error('请至少配置 1 个模型 ID')
    }
    if (input.authMode === 'env-var' && !input.envVar?.trim()) {
      throw new Error('环境变量鉴权模式下必须填写环境变量名')
    }

    const id = input.id?.trim() || genId('prov')
    const existing = this.getProvider(id)
    const now = Date.now()

    let nextSecret = existing?.localSecret
    if (input.clearSecret || input.authMode !== 'local-secret') {
      nextSecret = undefined
    } else if (input.localSecret !== undefined && input.localSecret !== '') {
      nextSecret = input.localSecret
    }
    if (input.authMode === 'local-secret' && !nextSecret?.trim()) {
      throw new Error('本地密钥鉴权模式下必须填写 API Key')
    }

    this.db
      .prepare(`
        INSERT INTO hc_providers (id, name, protocol, base_url, auth_mode, env_var, local_secret, models_json, is_builtin, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          protocol = excluded.protocol,
          base_url = excluded.base_url,
          auth_mode = excluded.auth_mode,
          env_var = excluded.env_var,
          local_secret = excluded.local_secret,
          models_json = excluded.models_json,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        trimmedName,
        input.protocol,
        trimmedUrl,
        input.authMode,
        input.authMode === 'env-var' ? input.envVar?.trim() || null : null,
        nextSecret ?? null,
        JSON.stringify(cleanModels),
        now,
      )

    return this.getProvider(id)!
  }

  deleteProvider(id: string): boolean {
    const existing = this.getProvider(id)
    if (!existing || existing.isBuiltin) return false
    const res = this.db.prepare('DELETE FROM hc_providers WHERE id = ? AND is_builtin = 0').run(id)
    return Number(res.changes) > 0
  }

  pruneStaleBuiltinProviders(activeBuiltinIds: Iterable<string>): number {
    const keep = new Set(activeBuiltinIds)
    const rows = this.db
      .prepare('SELECT id FROM hc_providers WHERE is_builtin = 1')
      .all() as Array<{ id: string }>
    let removed = 0
    const delStmt = this.db.prepare('DELETE FROM hc_providers WHERE id = ? AND is_builtin = 1')
    for (const r of rows) {
      const id = String(r.id)
      if (!keep.has(id)) {
        const res = delStmt.run(id)
        removed += Number(res.changes)
      }
    }
    return removed
  }

  private mapProviderRow(r: Record<string, any>): ProviderProfile {
    return {
      id: String(r.id),
      name: String(r.name),
      protocol: r.protocol as ProviderProfile['protocol'],
      baseUrl: r.base_url ? String(r.base_url) : undefined,
      authMode: r.auth_mode as ProviderProfile['authMode'],
      envVar: r.env_var ? String(r.env_var) : undefined,
      localSecret: r.local_secret ? String(r.local_secret) : undefined,
      models: safeJsonParse<ModelDescriptor[]>(r.models_json, []),
      isBuiltin: Boolean(r.is_builtin),
      updatedAt: Number(r.updated_at),
    }
  }

  /* ------------------------------------------------------------------ sessions */

  listSessions(limit = 50): CompareSession[] {
    const rows = this.db
      .prepare('SELECT * FROM hc_sessions ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, any>>
    const persisted = rows.map((r) => this.mapSessionRow(r))
    const temps = [...this.tempSessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    return [...temps, ...persisted]
  }

  countPersistedSessions(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM hc_sessions').get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0) + this.tempSessions.size
  }

  getSession(id: string): CompareSession | undefined {
    const temp = this.tempSessions.get(id)
    if (temp) return temp
    const row = this.db.prepare('SELECT * FROM hc_sessions WHERE id = ?').get(id) as
      | Record<string, any>
      | undefined
    return row ? this.mapSessionRow(row) : undefined
  }

  createSession(input: {
    title?: string
    workspaceId?: string
    cwd: string
    defaultEngine: RunnerEngine
    isolationMode: IsolationMode
    memoryEnabled: boolean
    blindMode?: boolean
    temporary?: boolean
    tags?: string[]
    columns: ColumnConfig[]
    experiment?: Partial<ExperimentConfig>
  }): CompareSession {
    const now = Date.now()
    const session: CompareSession = {
      id: genId('hcs'),
      title: input.title?.trim() || '新建多模型对比',
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      defaultEngine: input.defaultEngine,
      isolationMode: input.isolationMode,
      memoryEnabled: input.memoryEnabled,
      blindMode: Boolean(input.blindMode),
      temporary: Boolean(input.temporary),
      tags: input.tags ?? [],
      columns: input.columns,
      experiment: normalizeExperimentConfig(input.experiment),
      createdAt: now,
      updatedAt: now,
    }

    if (session.temporary) {
      this.tempSessions.set(session.id, session)
      this.tempTurns.set(session.id, [])
      this.tempRuns.set(session.id, [])
      this.tempVerdicts.set(session.id, [])
      return session
    }

    this.insertSessionRow(session)
    return session
  }

  private insertSessionRow(session: CompareSession) {
    this.db
      .prepare(`
        INSERT INTO hc_sessions (
          id, title, workspace_id, cwd, default_engine, isolation_mode,
          memory_enabled, blind_mode, tags_json, columns_json, experiment_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        session.id,
        session.title,
        session.workspaceId ?? null,
        session.cwd,
        session.defaultEngine,
        session.isolationMode,
        session.memoryEnabled ? 1 : 0,
        session.blindMode ? 1 : 0,
        JSON.stringify(session.tags),
        JSON.stringify(session.columns),
        JSON.stringify(session.experiment),
        session.createdAt,
        session.updatedAt,
      )
  }

  updateSession(
    id: string,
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
    >,
  ): CompareSession | undefined {
    if (this.deletedSessionIds.has(id)) return undefined
    const existing = this.getSession(id)
    if (!existing) return undefined
    const sessionRouteChanged =
      (patch.cwd !== undefined && patch.cwd !== existing.cwd) ||
      (patch.isolationMode !== undefined && patch.isolationMode !== existing.isolationMode) ||
      (patch.defaultEngine !== undefined && patch.defaultEngine !== existing.defaultEngine)
    const rawCols = patch.columns ?? existing.columns
    const prevColById = new Map(existing.columns.map((c) => [c.id, c]))
    const resolvedCols = rawCols.map((c) => {
      if (sessionRouteChanged) {
        return { ...c, externalSessionId: undefined }
      }
      const prev = prevColById.get(c.id)
      if (
        prev &&
        (prev.providerId !== c.providerId ||
          prev.modelId !== c.modelId ||
          prev.engineOverride !== c.engineOverride)
      ) {
        return { ...c, externalSessionId: undefined }
      }
      return c
    })
    const next: CompareSession = {
      ...existing,
      ...patch,
      columns: resolvedCols,
      experiment: patch.experiment
        ? normalizeExperimentConfig(patch.experiment)
        : existing.experiment,
      updatedAt: Date.now(),
    }

    if (next.temporary) {
      this.tempSessions.set(id, next)
      return next
    }

    this.db
      .prepare(`
        UPDATE hc_sessions SET
          title = ?,
          workspace_id = ?,
          cwd = ?,
          default_engine = ?,
          isolation_mode = ?,
          memory_enabled = ?,
          blind_mode = ?,
          tags_json = ?,
          columns_json = ?,
          experiment_json = ?,
          updated_at = ?
        WHERE id = ?
      `)
      .run(
        next.title,
        next.workspaceId ?? null,
        next.cwd,
        next.defaultEngine,
        next.isolationMode,
        next.memoryEnabled ? 1 : 0,
        next.blindMode ? 1 : 0,
        JSON.stringify(next.tags),
        JSON.stringify(next.columns),
        JSON.stringify(next.experiment),
        next.updatedAt,
        id,
      )
    return next
  }

  persistTemporarySession(id: string): CompareSession | undefined {
    const temp = this.tempSessions.get(id)
    if (!temp) return this.getSession(id)
    const persisted: CompareSession = { ...temp, temporary: false, updatedAt: Date.now() }
    this.insertSessionRow(persisted)

    for (const turn of this.tempTurns.get(id) ?? []) {
      this.insertTurnRow(turn)
    }
    for (const run of this.tempRuns.get(id) ?? []) {
      this.insertRunRow(run)
      for (const step of this.tempSteps.get(run.id) ?? []) {
        this.insertStepRow(step)
      }
      this.tempSteps.delete(run.id)
    }
    for (const verdict of this.tempVerdicts.get(id) ?? []) {
      this.insertVerdictRow(verdict)
    }

    this.tempSessions.delete(id)
    this.tempTurns.delete(id)
    this.tempRuns.delete(id)
    this.tempVerdicts.delete(id)
    return persisted
  }

  deleteSession(id: string): boolean {
    this.markSessionDeleted(id)
    if (this.tempSessions.has(id)) {
      for (const r of this.tempRuns.get(id) ?? []) {
        this.tempSteps.delete(r.id)
      }
      this.tempSessions.delete(id)
      this.tempTurns.delete(id)
      this.tempRuns.delete(id)
      this.tempVerdicts.delete(id)
      return true
    }

    const runs = this.listRunsBySession(id)
    for (const r of runs) {
      this.db.prepare('DELETE FROM hc_steps WHERE run_id = ?').run(r.id)
    }
    this.db.prepare('DELETE FROM hc_runs WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM hc_turns WHERE session_id = ?').run(id)
    this.db.prepare('DELETE FROM hc_verdicts WHERE session_id = ?').run(id)
    const res = this.db.prepare('DELETE FROM hc_sessions WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  private mapSessionRow(r: Record<string, any>): CompareSession {
    return {
      id: String(r.id),
      title: String(r.title),
      workspaceId: r.workspace_id ? String(r.workspace_id) : undefined,
      cwd: String(r.cwd),
      defaultEngine: r.default_engine as RunnerEngine,
      isolationMode: r.isolation_mode as IsolationMode,
      memoryEnabled: Boolean(r.memory_enabled),
      blindMode: Boolean(r.blind_mode),
      temporary: false,
      tags: safeJsonParse<string[]>(r.tags_json, []),
      columns: safeJsonParse<ColumnConfig[]>(r.columns_json, []),
      experiment: normalizeExperimentConfig(
        safeJsonParse<Partial<ExperimentConfig> | null>(r.experiment_json, null),
      ),
      createdAt: Number(r.created_at),
      updatedAt: Number(r.updated_at),
    }
  }

  /* ------------------------------------------------------------------ turns, runs & steps */

  createTurn(input: {
    sessionId: string
    prompt: string
    attachments?: AttachmentItem[]
    memoryContext?: string
    targetColumnId?: string
  }): CompareTurn {
    const existingTurns = this.listTurnsBySession(input.sessionId)
    const turn: CompareTurn = {
      id: genId('hct'),
      sessionId: input.sessionId,
      turnIndex: existingTurns.length + 1,
      prompt: input.prompt,
      attachments: input.attachments ?? [],
      memoryContext: input.memoryContext,
      targetColumnId: input.targetColumnId,
      createdAt: Date.now(),
    }

    if (this.deletedSessionIds.has(input.sessionId)) {
      return turn
    }

    if (this.tempSessions.has(input.sessionId)) {
      const list = this.tempTurns.get(input.sessionId) ?? []
      list.push(turn)
      this.tempTurns.set(input.sessionId, list)
      return turn
    }

    if (this.hasPersistedSessionRow(input.sessionId)) {
      this.insertTurnRow(turn)
    }
    return turn
  }

  private insertTurnRow(turn: CompareTurn) {
    this.db
      .prepare(`
        INSERT INTO hc_turns (id, session_id, turn_index, prompt, attachments_json, memory_context, target_column_id, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        turn.id,
        turn.sessionId,
        turn.turnIndex,
        turn.prompt,
        JSON.stringify(turn.attachments),
        turn.memoryContext ?? null,
        turn.targetColumnId ?? null,
        turn.createdAt,
      )
  }

  listTurnsBySession(sessionId: string): CompareTurn[] {
    if (this.tempSessions.has(sessionId)) {
      return [...(this.tempTurns.get(sessionId) ?? [])]
    }
    const rows = this.db
      .prepare('SELECT * FROM hc_turns WHERE session_id = ? ORDER BY turn_index ASC')
      .all(sessionId) as Array<Record<string, any>>
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      turnIndex: Number(r.turn_index),
      prompt: String(r.prompt),
      attachments: safeJsonParse<AttachmentItem[]>(r.attachments_json, []),
      memoryContext: r.memory_context ? String(r.memory_context) : undefined,
      targetColumnId: r.target_column_id ? String(r.target_column_id) : undefined,
      createdAt: Number(r.created_at),
    }))
  }

  createRun(input: {
    turnId: string
    sessionId: string
    column: ColumnConfig
    engine: RunnerEngine
    effectiveReasoningEffort?: string
    isolatedCwd?: string
  }): ColumnRun {
    const run: ColumnRun = {
      id: genId('hcr'),
      turnId: input.turnId,
      sessionId: input.sessionId,
      columnId: input.column.id,
      columnLabel: input.column.label,
      engine: input.engine,
      providerId: input.column.providerId,
      modelId: input.column.modelId,
      reasoningEffort:
        'effectiveReasoningEffort' in input
          ? input.effectiveReasoningEffort
          : input.column.reasoningEffort,
      status: 'running',
      externalSessionId: input.column.externalSessionId,
      isolatedCwd: input.isolatedCwd,
      thinkingText: '',
      outputText: '',
      metrics: createEmptyMetrics(),
      diffSummary: [],
      startedAt: Date.now(),
    }

    if (this.deletedSessionIds.has(input.sessionId)) {
      return run
    }

    if (this.tempSessions.has(input.sessionId)) {
      const list = this.tempRuns.get(input.sessionId) ?? []
      list.push(run)
      this.tempRuns.set(input.sessionId, list)
      this.tempSteps.set(run.id, [])
      return run
    }

    if (this.hasPersistedSessionRow(input.sessionId)) {
      this.insertRunRow(run)
    }
    return run
  }

  private insertRunRow(run: ColumnRun) {
    this.db
      .prepare(`
        INSERT INTO hc_runs (
          id, turn_id, session_id, column_id, column_label, engine, provider_id, model_id,
          reasoning_effort, status, external_session_id, isolated_cwd, thinking_text,
          output_text, error_text, metrics_json, diff_summary_json, started_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        run.id,
        run.turnId,
        run.sessionId,
        run.columnId,
        run.columnLabel,
        run.engine,
        run.providerId,
        run.modelId,
        run.reasoningEffort ?? null,
        run.status,
        run.externalSessionId ?? null,
        run.isolatedCwd ?? null,
        run.thinkingText,
        run.outputText,
        run.errorText ?? null,
        JSON.stringify(run.metrics),
        JSON.stringify(run.diffSummary),
        run.startedAt,
        run.finishedAt ?? null,
      )
  }

  saveRun(run: ColumnRun) {
    if (this.deletedSessionIds.has(run.sessionId)) return

    if (this.tempSessions.has(run.sessionId)) {
      const list = this.tempRuns.get(run.sessionId) ?? []
      const idx = list.findIndex((r) => r.id === run.id)
      if (idx >= 0) list[idx] = run
      else list.push(run)
      this.tempRuns.set(run.sessionId, list)
      return
    }

    if (!this.hasPersistedSessionRow(run.sessionId)) return

    this.db
      .prepare(`
        UPDATE hc_runs SET
          status = ?,
          external_session_id = ?,
          isolated_cwd = ?,
          thinking_text = ?,
          output_text = ?,
          error_text = ?,
          metrics_json = ?,
          diff_summary_json = ?,
          finished_at = ?
        WHERE id = ?
      `)
      .run(
        run.status,
        run.externalSessionId ?? null,
        run.isolatedCwd ?? null,
        run.thinkingText,
        run.outputText,
        run.errorText ?? null,
        JSON.stringify(run.metrics),
        JSON.stringify(run.diffSummary),
        run.finishedAt ?? null,
        run.id,
      )
  }

  listRunsBySession(sessionId: string): ColumnRun[] {
    if (this.tempSessions.has(sessionId)) {
      return [...(this.tempRuns.get(sessionId) ?? [])]
    }
    const rows = this.db
      .prepare('SELECT * FROM hc_runs WHERE session_id = ? ORDER BY started_at ASC, rowid ASC')
      .all(sessionId) as Array<Record<string, any>>
    return rows.map((r) => this.mapRunRow(r))
  }

  getRun(runId: string): ColumnRun | undefined {
    for (const runs of this.tempRuns.values()) {
      const hit = runs.find((r) => r.id === runId)
      if (hit) return hit
    }
    const row = this.db.prepare('SELECT * FROM hc_runs WHERE id = ?').get(runId) as
      | Record<string, any>
      | undefined
    return row ? this.mapRunRow(row) : undefined
  }

  private mapRunRow(r: Record<string, any>): ColumnRun {
    return {
      id: String(r.id),
      turnId: String(r.turn_id),
      sessionId: String(r.session_id),
      columnId: String(r.column_id),
      columnLabel: String(r.column_label),
      engine: r.engine as RunnerEngine,
      providerId: String(r.provider_id),
      modelId: String(r.model_id),
      reasoningEffort: r.reasoning_effort ? String(r.reasoning_effort) : undefined,
      status: r.status as ColumnRun['status'],
      externalSessionId: r.external_session_id ? String(r.external_session_id) : undefined,
      isolatedCwd: r.isolated_cwd ? String(r.isolated_cwd) : undefined,
      thinkingText: String(r.thinking_text ?? ''),
      outputText: String(r.output_text ?? ''),
      errorText: r.error_text ? String(r.error_text) : undefined,
      metrics: safeJsonParse<RunMetrics>(r.metrics_json, createEmptyMetrics()),
      diffSummary: safeJsonParse<FileDiffSummary[]>(r.diff_summary_json, []),
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at != null ? Number(r.finished_at) : undefined,
    }
  }

  upsertStep(sessionId: string, step: TimelineStep) {
    // Prevent deleted temporary/persisted sessions from ever leaking steps into SQLite
    if (this.deletedSessionIds.has(sessionId)) return

    if (this.tempSessions.has(sessionId)) {
      const list = this.tempSteps.get(step.runId) ?? []
      const idx = list.findIndex((s) => s.id === step.id)
      if (idx >= 0) list[idx] = step
      else list.push(step)
      this.tempSteps.set(step.runId, list)
      return
    }

    if (!this.hasPersistedSessionRow(sessionId)) return
    this.insertStepRow(step)
  }

  private insertStepRow(step: TimelineStep) {
    this.db
      .prepare(`
        INSERT INTO hc_steps (
          id, run_id, seq, kind, tool_name, call_id, args_json, result_text,
          ok, failure_category, duration_ms, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          result_text = excluded.result_text,
          ok = excluded.ok,
          failure_category = excluded.failure_category,
          duration_ms = excluded.duration_ms
      `)
      .run(
        step.id,
        step.runId,
        step.seq,
        step.kind,
        step.toolName ?? null,
        step.callId ?? null,
        step.argsJson ?? null,
        step.resultText ?? null,
        step.ok ? 1 : 0,
        step.failureCategory,
        step.durationMs,
        step.createdAt,
      )
  }

  listStepsByRun(runId: string): TimelineStep[] {
    if (this.tempSteps.has(runId)) {
      return [...(this.tempSteps.get(runId) ?? [])].sort((a, b) => a.seq - b.seq)
    }
    const rows = this.db
      .prepare('SELECT * FROM hc_steps WHERE run_id = ? ORDER BY seq ASC')
      .all(runId) as Array<Record<string, any>>
    return rows.map((r) => ({
      id: String(r.id),
      runId: String(r.run_id),
      seq: Number(r.seq),
      kind: r.kind as TimelineStep['kind'],
      toolName: r.tool_name ? String(r.tool_name) : undefined,
      callId: r.call_id ? String(r.call_id) : undefined,
      argsJson: r.args_json ? String(r.args_json) : undefined,
      resultText: r.result_text ? String(r.result_text) : undefined,
      ok: Boolean(r.ok),
      failureCategory: r.failure_category as TimelineStep['failureCategory'],
      durationMs: Number(r.duration_ms),
      createdAt: Number(r.created_at),
    }))
  }

  /* ------------------------------------------------------------------ verdicts & presets */

  saveVerdict(input: Omit<CompareVerdict, 'id' | 'createdAt'>): CompareVerdict {
    const existingList = this.listVerdictsBySession(input.sessionId)
    const existing = existingList.find((v) => v.turnId === input.turnId)
    const verdict: CompareVerdict = {
      id: existing?.id ?? genId('hcv'),
      sessionId: input.sessionId,
      turnId: input.turnId,
      winnerColumnId: input.winnerColumnId,
      ratings: input.ratings,
      notes: input.notes,
      memoryCommitStatus: input.memoryCommitStatus ?? existing?.memoryCommitStatus,
      memoryCommitId: input.memoryCommitId ?? existing?.memoryCommitId,
      memoryReviewUrl: input.memoryReviewUrl ?? existing?.memoryReviewUrl,
      createdAt: existing?.createdAt ?? Date.now(),
    }

    if (this.deletedSessionIds.has(input.sessionId)) {
      return verdict
    }

    if (this.tempSessions.has(input.sessionId)) {
      const list = this.tempVerdicts.get(input.sessionId) ?? []
      const idx = list.findIndex((v) => v.turnId === input.turnId)
      if (idx >= 0) list[idx] = verdict
      else list.push(verdict)
      this.tempVerdicts.set(input.sessionId, list)
      return verdict
    }

    if (!this.hasPersistedSessionRow(input.sessionId)) {
      return verdict
    }

    this.insertVerdictRow(verdict)
    return verdict
  }

  private insertVerdictRow(verdict: CompareVerdict) {
    this.db
      .prepare(`
        INSERT INTO hc_verdicts (
          id, session_id, turn_id, winner_column_id, ratings_json, notes,
          memory_commit_status, memory_commit_id, memory_review_url, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          winner_column_id = excluded.winner_column_id,
          ratings_json = excluded.ratings_json,
          notes = excluded.notes,
          memory_commit_status = excluded.memory_commit_status,
          memory_commit_id = excluded.memory_commit_id,
          memory_review_url = excluded.memory_review_url
      `)
      .run(
        verdict.id,
        verdict.sessionId,
        verdict.turnId,
        verdict.winnerColumnId ?? null,
        JSON.stringify(verdict.ratings),
        verdict.notes,
        verdict.memoryCommitStatus ?? null,
        verdict.memoryCommitId ?? null,
        verdict.memoryReviewUrl ?? null,
        verdict.createdAt,
      )
  }

  listVerdictsBySession(sessionId: string): CompareVerdict[] {
    if (this.tempSessions.has(sessionId)) {
      return [...(this.tempVerdicts.get(sessionId) ?? [])]
    }
    const rows = this.db
      .prepare('SELECT * FROM hc_verdicts WHERE session_id = ? ORDER BY created_at DESC')
      .all(sessionId) as Array<Record<string, any>>
    return rows.map((r) => ({
      id: String(r.id),
      sessionId: String(r.session_id),
      turnId: String(r.turn_id),
      winnerColumnId: r.winner_column_id ? String(r.winner_column_id) : undefined,
      ratings: safeJsonParse<Record<string, number>>(r.ratings_json, {}),
      notes: String(r.notes ?? ''),
      memoryCommitStatus: r.memory_commit_status ? (String(r.memory_commit_status) as CompareVerdict['memoryCommitStatus']) : undefined,
      memoryCommitId: r.memory_commit_id ? String(r.memory_commit_id) : undefined,
      memoryReviewUrl: r.memory_review_url ? String(r.memory_review_url) : undefined,
      createdAt: Number(r.created_at),
    }))
  }

  listPresets(): PromptPreset[] {
    const rows = this.db
      .prepare('SELECT * FROM hc_presets ORDER BY updated_at DESC')
      .all() as Array<Record<string, any>>
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      description: String(r.description ?? ''),
      prompt: String(r.prompt),
      tags: safeJsonParse<string[]>(r.tags_json, []),
      isolationMode: (r.isolation_mode || 'read-only') as IsolationMode,
      memoryEnabled: Boolean(r.memory_enabled),
      updatedAt: Number(r.updated_at),
    }))
  }

  savePreset(input: Omit<PromptPreset, 'id' | 'updatedAt'> & { id?: string }): PromptPreset {
    const id = input.id?.trim() || genId('hcpr')
    const now = Date.now()
    this.db
      .prepare(`
        INSERT INTO hc_presets (id, name, description, prompt, tags_json, isolation_mode, memory_enabled, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          prompt = excluded.prompt,
          tags_json = excluded.tags_json,
          isolation_mode = excluded.isolation_mode,
          memory_enabled = excluded.memory_enabled,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.name.trim(),
        input.description.trim(),
        input.prompt,
        JSON.stringify(input.tags ?? []),
        input.isolationMode,
        input.memoryEnabled ? 1 : 0,
        now,
      )
    return this.listPresets().find((p) => p.id === id)!
  }

  deletePreset(id: string): boolean {
    const res = this.db.prepare('DELETE FROM hc_presets WHERE id = ?').run(id)
    return Number(res.changes) > 0
  }

  /* ------------------------------------------------------------------ leaderboard */

  queryLeaderboard(filter?: { engine?: RunnerEngine; tag?: string }): LeaderboardRow[] {
    const sessionRows = this.db
      .prepare('SELECT id, tags_json FROM hc_sessions')
      .all() as Array<{ id: string; tags_json: string }>
    const allowedSessions = new Set<string>()
    for (const s of sessionRows) {
      if (filter?.tag) {
        const tags = safeJsonParse<string[]>(s.tags_json, [])
        if (!tags.includes(filter.tag)) continue
      }
      allowedSessions.add(s.id)
    }

    const rawRunRows = this.db
      .prepare('SELECT rowid AS _rowid, * FROM hc_runs ORDER BY started_at ASC, _rowid ASC')
      .all() as Array<Record<string, any>>

    // Deduplicate retries by (turn_id, column_id), keeping only the latest run per turn+column
    const latestRunByTurnCol = new Map<string, Record<string, any>>()
    for (const row of rawRunRows) {
      const sessionId = String(row.session_id)
      if (!allowedSessions.has(sessionId)) continue
      latestRunByTurnCol.set(`${row.turn_id}::${row.column_id}`, row)
    }

    const verdictRows = this.db
      .prepare('SELECT * FROM hc_verdicts ORDER BY created_at ASC, rowid ASC')
      .all() as Array<Record<string, any>>

    const verdictByTurn = new Map<string, { winnerColumnId?: string; ratings: Record<string, number> }>()
    for (const v of verdictRows) {
      verdictByTurn.set(String(v.turn_id), {
        winnerColumnId: v.winner_column_id ? String(v.winner_column_id) : undefined,
        ratings: safeJsonParse<Record<string, number>>(v.ratings_json, {}),
      })
    }

    interface Bucket {
      engine: RunnerEngine
      providerId: string
      modelId: string
      runsCount: number
      completedCount: number
      failedRunCount: number
      durationSum: number
      durationCount: number
      ttftSum: number
      ttftCount: number
      stepsSum: number
      stepsDenomCount: number
      finishedToolCallsSum: number
      totalToolCalls: number
      failedToolCalls: number
      winCount: number
      judgedCount: number
      ratingSum: number
      ratingCount: number
      structureCheckedCount: number
      structurePassedCount: number
    }

    const buckets = new Map<string, Bucket>()
    const judgedTurnBuckets = new Set<string>()
    const wonTurnBuckets = new Set<string>()

    for (const row of latestRunByTurnCol.values()) {
      const engine = row.engine as RunnerEngine
      if (filter?.engine && engine !== filter.engine) continue

      const providerId = String(row.provider_id)
      const modelId = String(row.model_id)
      const key = `${engine}::${providerId}::${modelId}`
      let b = buckets.get(key)
      if (!b) {
        b = {
          engine,
          providerId,
          modelId,
          runsCount: 0,
          completedCount: 0,
          failedRunCount: 0,
          durationSum: 0,
          durationCount: 0,
          ttftSum: 0,
          ttftCount: 0,
          stepsSum: 0,
          stepsDenomCount: 0,
          finishedToolCallsSum: 0,
          totalToolCalls: 0,
          failedToolCalls: 0,
          winCount: 0,
          judgedCount: 0,
          ratingSum: 0,
          ratingCount: 0,
          structureCheckedCount: 0,
          structurePassedCount: 0,
        }
        buckets.set(key, b)
      }

      const status = String(row.status)
      const isFinishedNonAborted = status === 'completed' || status === 'failed'
      const metrics = safeJsonParse<RunMetrics>(row.metrics_json, createEmptyMetrics())

      b.runsCount += 1
      if (status === 'completed') b.completedCount += 1
      if (status === 'failed') b.failedRunCount += 1

      // Exclude running/queued/aborted runs from avgDurationMs, avgSteps, and avgToolCalls
      if (isFinishedNonAborted) {
        b.durationSum += metrics.durationMs || 0
        b.durationCount += 1
        b.stepsSum += metrics.stepsCount || 0
        b.stepsDenomCount += 1
        b.finishedToolCallsSum += metrics.toolCallsTotal || 0
      }

      if (typeof metrics.ttftMs === 'number' && isFinishedNonAborted) {
        b.ttftSum += metrics.ttftMs
        b.ttftCount += 1
      }
      b.totalToolCalls += metrics.toolCallsTotal || 0
      b.failedToolCalls += metrics.toolCallsFailed || 0
      if (metrics.structureCheck?.checked) {
        b.structureCheckedCount += 1
        if (metrics.structureCheck.valid) b.structurePassedCount += 1
      }

      const turnIdStr = String(row.turn_id)
      const verdict = verdictByTurn.get(turnIdStr)
      if (verdict) {
        const colId = String(row.column_id)
        if (verdict.winnerColumnId) {
          const turnBucketKey = `${turnIdStr}::${key}`
          if (!judgedTurnBuckets.has(turnBucketKey)) {
            judgedTurnBuckets.add(turnBucketKey)
            b.judgedCount += 1
          }
          if (verdict.winnerColumnId === colId && !wonTurnBuckets.has(turnBucketKey)) {
            wonTurnBuckets.add(turnBucketKey)
            b.winCount += 1
          }
        }
        const rating = verdict.ratings[colId]
        if (typeof rating === 'number' && rating > 0) {
          b.ratingSum += rating
          b.ratingCount += 1
        }
      }
    }

    return [...buckets.values()]
      .map((b) => ({
        engine: b.engine,
        providerId: b.providerId,
        modelId: b.modelId,
        runsCount: b.runsCount,
        completedCount: b.completedCount,
        failedRunCount: b.failedRunCount,
        avgDurationMs: b.durationCount > 0 ? Math.round(b.durationSum / b.durationCount) : 0,
        avgTtftMs: b.ttftCount > 0 ? Math.round(b.ttftSum / b.ttftCount) : null,
        avgSteps: b.stepsDenomCount > 0 ? Number((b.stepsSum / b.stepsDenomCount).toFixed(1)) : 0,
        avgToolCalls:
          b.stepsDenomCount > 0
            ? Number((b.finishedToolCallsSum / b.stepsDenomCount).toFixed(1))
            : 0,
        totalToolCalls: b.totalToolCalls,
        failedToolCalls: b.failedToolCalls,
        toolFailureRate:
          b.totalToolCalls > 0
            ? Number(((b.failedToolCalls / b.totalToolCalls) * 100).toFixed(1))
            : 0,
        winCount: b.winCount,
        judgedCount: b.judgedCount,
        winRate: b.judgedCount > 0 ? Number(((b.winCount / b.judgedCount) * 100).toFixed(1)) : 0,
        avgRating: b.ratingCount > 0 ? Number((b.ratingSum / b.ratingCount).toFixed(1)) : null,
        structureCheckedCount: b.structureCheckedCount,
        structurePassRate:
          b.structureCheckedCount > 0
            ? Number(((b.structurePassedCount / b.structureCheckedCount) * 100).toFixed(1))
            : null,
      }))
      .sort((a, b) => b.runsCount - a.runsCount || a.toolFailureRate - b.toolFailureRate)
  }
}
