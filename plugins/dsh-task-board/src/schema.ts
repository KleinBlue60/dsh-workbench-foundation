import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export const CURRENT_SCHEMA_VERSION = 4

/**
 * Resolves the default local hot-ledger SQLite path (`~/.dsh/task-board/board.sqlite`,
 * honoring `DSH_HOME` when set so shadow / tenant instances remain strictly isolated).
 */
export function resolveDefaultDbPath(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'board.sqlite')
}

export function ensureParentDir(dbPath: string): void {
  if (dbPath === ':memory:') return
  mkdirSync(dirname(dbPath), { recursive: true })
}

const MIGRATION_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS harness_nodes (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  conn_state TEXT NOT NULL,
  load_state TEXT NOT NULL DEFAULT 'idle',
  declared_capabilities_json TEXT NOT NULL DEFAULT '[]',
  verified_capabilities_json TEXT NOT NULL DEFAULT '[]',
  max_concurrency INTEGER NOT NULL DEFAULT 1,
  error_reason TEXT,
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  is_git_repo INTEGER NOT NULL DEFAULT 1,
  default_branch TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  stage TEXT NOT NULL DEFAULT 'confirm',
  spec_version INTEGER NOT NULL DEFAULT 0,
  locked_spec_text TEXT,
  locked_spec_hash TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  paused_at INTEGER,
  stopped_reason TEXT,
  stopped_node_id TEXT,
  claimed_by_node_id TEXT,
  assigned_node_id TEXT,
  reviewer_node_id TEXT,
  device_test_target TEXT NOT NULL DEFAULT 'both',
  must_preserve_item_ids_json TEXT NOT NULL DEFAULT '[]',
  acceptance_items_json TEXT NOT NULL DEFAULT '[]',
  rework_count INTEGER NOT NULL DEFAULT 0,
  same_root_cause_streak INTEGER NOT NULL DEFAULT 0,
  last_failure_fingerprint TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (project_id) REFERENCES projects(id)
);

CREATE INDEX IF NOT EXISTS idx_tasks_project_stage ON tasks(project_id, stage);
CREATE INDEX IF NOT EXISTS idx_tasks_updated_at ON tasks(updated_at DESC);

CREATE TABLE IF NOT EXISTS task_messages (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  spec_version INTEGER NOT NULL,
  sender_kind TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  sender_session_id TEXT,
  target_recipients_json TEXT NOT NULL DEFAULT '[]',
  reply_to_message_id TEXT,
  content TEXT NOT NULL,
  attachments_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_messages_task_created ON task_messages(task_id, created_at ASC);

CREATE TABLE IF NOT EXISTS task_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  spec_version INTEGER NOT NULL,
  role TEXT NOT NULL,
  node_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL,
  summary TEXT,
  artifact_hash TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_runs_task_spec ON task_runs(task_id, spec_version);

CREATE TABLE IF NOT EXISTS preview_registrations (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  cap_token_hash TEXT NOT NULL,
  port INTEGER,
  pid INTEGER,
  process_started_at INTEGER,
  round INTEGER NOT NULL DEFAULT 1,
  artifact_hash TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  last_accessed_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_previews_task_status ON preview_registrations(task_id, status);

CREATE TABLE IF NOT EXISTS memory_outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  spec_version INTEGER NOT NULL,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_memory_outbox_status ON memory_outbox(status, id ASC);

CREATE TABLE IF NOT EXISTS board_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  project_id TEXT,
  task_id TEXT,
  spec_version INTEGER,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_board_events_task ON board_events(task_id, event_id ASC);
CREATE INDEX IF NOT EXISTS idx_board_events_project ON board_events(project_id, event_id ASC);
`

const MIGRATION_V2_SUBSTEPS_SQL = `
CREATE TABLE IF NOT EXISTS task_substeps (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  parent_substep_id TEXT,
  title TEXT NOT NULL,
  mode TEXT NOT NULL,
  kind TEXT NOT NULL,
  allowed_paths_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'pending',
  worktree_path TEXT,
  branch_name TEXT,
  base_head_sha TEXT,
  verified_at_head_sha TEXT,
  stale INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_substeps_task ON task_substeps(task_id, created_at ASC);
`

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as Record<string, unknown>[]
  return rows.some((r) => String(r.name) === column)
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`)
  }
}

function applyMigrationV2(db: DatabaseSync): void {
  db.exec(MIGRATION_V2_SUBSTEPS_SQL)
  addColumnIfMissing(db, 'tasks', 'fingerprint_history_json', "fingerprint_history_json TEXT NOT NULL DEFAULT '[]'")
  addColumnIfMissing(db, 'tasks', 'circuit_breaker_reason', 'circuit_breaker_reason TEXT')
  addColumnIfMissing(db, 'tasks', 'stopped_head_sha', 'stopped_head_sha TEXT')
  addColumnIfMissing(db, 'memory_outbox', 'last_error', 'last_error TEXT')
  addColumnIfMissing(db, 'memory_outbox', 'next_retry_at', 'next_retry_at INTEGER')
  addColumnIfMissing(db, 'memory_outbox', 'archive_ref', 'archive_ref TEXT')
}

const MIGRATION_V3_SLICE3_SQL = `
CREATE TABLE IF NOT EXISTS pending_cleanups (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  project_root TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  reason TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_cleanups_task ON pending_cleanups(task_id, updated_at ASC);

CREATE TABLE IF NOT EXISTS repo_merge_locks (
  repo_key TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  holder_id TEXT NOT NULL,
  acquired_at INTEGER NOT NULL
);
`

function applyMigrationV3(db: DatabaseSync): void {
  addColumnIfMissing(db, 'preview_registrations', 'spec_version', 'spec_version INTEGER NOT NULL DEFAULT 0')
  addColumnIfMissing(db, 'preview_registrations', 'worktree_path', 'worktree_path TEXT')
  addColumnIfMissing(db, 'preview_registrations', 'static_dir', 'static_dir TEXT')
  addColumnIfMissing(db, 'preview_registrations', 'doc_root', 'doc_root TEXT')
  addColumnIfMissing(db, 'preview_registrations', 'shadow_dsh_home', 'shadow_dsh_home TEXT')
  addColumnIfMissing(db, 'preview_registrations', 'runner_schema_json', 'runner_schema_json TEXT')
  addColumnIfMissing(
    db,
    'preview_registrations',
    'device_test_target',
    "device_test_target TEXT NOT NULL DEFAULT 'both'",
  )
  addColumnIfMissing(db, 'preview_registrations', 'metadata_json', "metadata_json TEXT NOT NULL DEFAULT '{}'")
  addColumnIfMissing(db, 'preview_registrations', 'stopped_at', 'stopped_at INTEGER')
  db.exec(MIGRATION_V3_SLICE3_SQL)
}

const MIGRATION_V4_WORKTREES_SQL = `
CREATE TABLE IF NOT EXISTS task_worktrees (
  task_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  worktree_path TEXT NOT NULL,
  branch_name TEXT NOT NULL,
  base_head_sha TEXT NOT NULL,
  last_artifact_hash TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
);
`

function applyMigrationV4(db: DatabaseSync): void {
  db.exec(MIGRATION_V4_WORKTREES_SQL)
}

export function initializeDatabase(db: DatabaseSync, isMemory: boolean): { journalMode: string } {
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  let journalMode = 'memory'
  if (!isMemory) {
    const row = db.prepare('PRAGMA journal_mode = WAL;').get() as Record<string, unknown> | undefined
    journalMode = String(row?.journal_mode ?? 'unknown').toLowerCase()
    db.exec('PRAGMA synchronous = NORMAL;')
  }

  db.exec(MIGRATION_V1_SQL)

  const v1Existing = db
    .prepare('SELECT version FROM schema_migrations WHERE version = ?;')
    .get(1) as Record<string, unknown> | undefined
  if (!v1Existing) {
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?);').run(
      1,
      Date.now(),
    )
  }

  applyMigrationV2(db)
  const v2Existing = db
    .prepare('SELECT version FROM schema_migrations WHERE version = ?;')
    .get(2) as Record<string, unknown> | undefined
  if (!v2Existing) {
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?);').run(
      2,
      Date.now(),
    )
  }

  applyMigrationV3(db)
  const v3Existing = db
    .prepare('SELECT version FROM schema_migrations WHERE version = ?;')
    .get(3) as Record<string, unknown> | undefined
  if (!v3Existing) {
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?);').run(
      3,
      Date.now(),
    )
  }

  applyMigrationV4(db)
  const v4Existing = db
    .prepare('SELECT version FROM schema_migrations WHERE version = ?;')
    .get(CURRENT_SCHEMA_VERSION) as Record<string, unknown> | undefined
  if (!v4Existing) {
    db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?);').run(
      CURRENT_SCHEMA_VERSION,
      Date.now(),
    )
  }

  return { journalMode }
}
