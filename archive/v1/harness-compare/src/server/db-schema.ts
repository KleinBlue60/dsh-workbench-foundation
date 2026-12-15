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
  type ModelDescriptor,
  type PromptPreset,
  type ProviderProfile,
  type PublicProviderProfile,
  type RunMetrics,
  type RunnerEngine,
  type TimelineStep,
} from './types.js'

export function genId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${randomBytes(4).toString('hex')}`
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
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

export function migrateCompareDatabase(db: DatabaseSync): void {
  db.exec(`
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
      experiment_json TEXT,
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

  const sessionCols = db.prepare('PRAGMA table_info(hc_sessions)').all() as Array<{ name: string }>
  if (!sessionCols.some((c) => c.name === 'experiment_json')) {
    db.exec('ALTER TABLE hc_sessions ADD COLUMN experiment_json TEXT;')
  }

  const turnCols = db.prepare('PRAGMA table_info(hc_turns)').all() as Array<{ name: string }>
  if (!turnCols.some((c) => c.name === 'experiment_json')) {
    db.exec('ALTER TABLE hc_turns ADD COLUMN experiment_json TEXT;')
  }
}

export function recoverOrphanRunsInDb(db: DatabaseSync): number {
  const now = Date.now()
  db.prepare(`
      UPDATE hc_steps
      SET ok = 0,
          failure_category = 'aborted',
          result_text = '运行因宿主重启或插件重载而中断'
      WHERE run_id IN (SELECT id FROM hc_runs WHERE status IN ('running', 'queued'))
        AND kind = 'tool_call'
        AND result_text IS NULL
    `).run()
  const res = db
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

export function mapProviderRow(r: Record<string, any>): ProviderProfile {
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

export function mapSessionRow(r: Record<string, any>): CompareSession {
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

export function mapTurnRow(r: Record<string, any>): CompareTurn {
  const parsedExp = r.experiment_json
    ? safeJsonParse<Partial<ExperimentConfig> | null>(r.experiment_json, null)
    : null
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    turnIndex: Number(r.turn_index),
    prompt: String(r.prompt),
    attachments: safeJsonParse<AttachmentItem[]>(r.attachments_json, []),
    memoryContext: r.memory_context ? String(r.memory_context) : undefined,
    targetColumnId: r.target_column_id ? String(r.target_column_id) : undefined,
    ...(parsedExp ? { experiment: normalizeExperimentConfig(parsedExp) } : {}),
    createdAt: Number(r.created_at),
  }
}

export function mapRunRow(r: Record<string, any>): ColumnRun {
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

export function mapStepRow(r: Record<string, any>): TimelineStep {
  return {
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
  }
}

export function mapVerdictRow(r: Record<string, any>): CompareVerdict {
  return {
    id: String(r.id),
    sessionId: String(r.session_id),
    turnId: String(r.turn_id),
    winnerColumnId: r.winner_column_id ? String(r.winner_column_id) : undefined,
    ratings: safeJsonParse<Record<string, number>>(r.ratings_json, {}),
    notes: String(r.notes ?? ''),
    memoryCommitStatus: r.memory_commit_status
      ? (String(r.memory_commit_status) as CompareVerdict['memoryCommitStatus'])
      : undefined,
    memoryCommitId: r.memory_commit_id ? String(r.memory_commit_id) : undefined,
    memoryReviewUrl: r.memory_review_url ? String(r.memory_review_url) : undefined,
    createdAt: Number(r.created_at),
  }
}

export function mapPresetRow(r: Record<string, any>): PromptPreset {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ''),
    prompt: String(r.prompt),
    tags: safeJsonParse<string[]>(r.tags_json, []),
    isolationMode: (r.isolation_mode || 'read-only') as IsolationMode,
    memoryEnabled: Boolean(r.memory_enabled),
    updatedAt: Number(r.updated_at),
  }
}
