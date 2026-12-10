import type { DatabaseSync } from 'node:sqlite'
import { queryCompareLeaderboard } from './db-leaderboard.js'
import {
  deleteProviderInDb,
  getProviderInDb,
  listProvidersInDb,
  pruneStaleBuiltinProvidersInDb,
  saveProviderInDb,
  upsertBuiltinProviderInDb,
} from './db-providers.js'
import {
  genId,
  mapPresetRow,
  mapRunRow,
  mapSessionRow,
  mapStepRow,
  mapTurnRow,
  mapVerdictRow,
  maskSecret,
  migrateCompareDatabase,
  recoverOrphanRunsInDb,
  toPublicProvider,
} from './db-schema.js'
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
  type IsolationMode,
  type LeaderboardRow,
  type PromptPreset,
  type ProviderProfile,
  type ProviderSaveInput,
  type RunnerEngine,
  type TimelineStep,
} from './types.js'

export { genId, maskSecret, toPublicProvider }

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
    migrateCompareDatabase(this.db)
    // Recover any orphan status='running'/'queued' rows left over from abnormal host exit or plugin reload
    this.recoverOrphanRunningRuns()
  }

  recoverOrphanRunningRuns(): number {
    return recoverOrphanRunsInDb(this.db)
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
    return listProvidersInDb(this.db)
  }

  getProvider(id: string): ProviderProfile | undefined {
    return getProviderInDb(this.db, id)
  }

  upsertBuiltinProvider(input: Omit<ProviderProfile, 'updatedAt'>): ProviderProfile {
    return upsertBuiltinProviderInDb(this.db, input)
  }

  saveProvider(input: ProviderSaveInput): ProviderProfile {
    return saveProviderInDb(this.db, input)
  }

  deleteProvider(id: string): boolean {
    return deleteProviderInDb(this.db, id)
  }

  pruneStaleBuiltinProviders(activeBuiltinIds: Iterable<string>): number {
    return pruneStaleBuiltinProvidersInDb(this.db, activeBuiltinIds)
  }

  /* ------------------------------------------------------------------ sessions */

  listSessions(limit = 50): CompareSession[] {
    const rows = this.db
      .prepare('SELECT * FROM hc_sessions ORDER BY updated_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, any>>
    const persisted = rows.map((r) => mapSessionRow(r))
    const temps = [...this.tempSessions.values()].sort((a, b) => b.updatedAt - a.updatedAt)
    return [...temps, ...persisted]
  }

  countPersistedSessions(): number {
    const row = this.db.prepare('SELECT COUNT(*) AS cnt FROM hc_sessions').get() as { cnt: number } | undefined
    return Number(row?.cnt ?? 0)
  }

  getSession(id: string): CompareSession | undefined {
    const temp = this.tempSessions.get(id)
    if (temp) return temp
    const row = this.db.prepare('SELECT * FROM hc_sessions WHERE id = ?').get(id) as
      | Record<string, any>
      | undefined
    return row ? mapSessionRow(row) : undefined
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

  /* ------------------------------------------------------------------ turns, runs & steps */

  createTurn(input: {
    sessionId: string
    prompt: string
    attachments?: AttachmentItem[]
    memoryContext?: string
    targetColumnId?: string
    experiment?: ExperimentConfig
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
      ...(input.experiment ? { experiment: normalizeExperimentConfig(input.experiment) } : {}),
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
        INSERT INTO hc_turns (
          id, session_id, turn_index, prompt, attachments_json,
          memory_context, target_column_id, experiment_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        turn.id,
        turn.sessionId,
        turn.turnIndex,
        turn.prompt,
        JSON.stringify(turn.attachments),
        turn.memoryContext ?? null,
        turn.targetColumnId ?? null,
        turn.experiment ? JSON.stringify(turn.experiment) : null,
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
    return rows.map((r) => mapTurnRow(r))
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
    return rows.map((r) => mapRunRow(r))
  }

  getRun(runId: string): ColumnRun | undefined {
    for (const runs of this.tempRuns.values()) {
      const hit = runs.find((r) => r.id === runId)
      if (hit) return hit
    }
    const row = this.db.prepare('SELECT * FROM hc_runs WHERE id = ?').get(runId) as
      | Record<string, any>
      | undefined
    return row ? mapRunRow(row) : undefined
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
    return rows.map((r) => mapStepRow(r))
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
    return rows.map((r) => mapVerdictRow(r))
  }

  listPresets(): PromptPreset[] {
    const rows = this.db
      .prepare('SELECT * FROM hc_presets ORDER BY updated_at DESC')
      .all() as Array<Record<string, any>>
    return rows.map((r) => mapPresetRow(r))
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

  queryLeaderboard(filter?: { engine?: RunnerEngine; tag?: string }): LeaderboardRow[] {
    return queryCompareLeaderboard(this.db, filter)
  }
}
