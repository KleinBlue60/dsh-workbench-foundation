import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { BoardDomainError } from './types.js'

export const CURRENT_SCHEMA_VERSION = 5
const MAX_RETAINED_BACKUPS = 5

let cachedWinSid: string | null | undefined

/**
 * Resolves the current Windows user SID via locale-independent `whoami /user /fo csv /nh` (~25ms),
 * cached per process. Returns `null` on non-Windows platforms or if lookup fails.
 */
export function resolveWindowsUserSid(): string | null {
  if (process.platform !== 'win32') return null
  if (cachedWinSid !== undefined) return cachedWinSid
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const match = /"(S-\d-\d+(?:-\d+)+)"/.exec(out) ?? /(S-\d-\d+(?:-\d+)+)/.exec(out)
    cachedWinSid = match?.[1] ?? null
  } catch {
    cachedWinSid = null
  }
  return cachedWinSid
}

/**
 * Restricts a sensitive file or directory to owner-only permissions:
 * - POSIX: `0o700` (dir) / `0o600` (file)
 * - Windows: `icacls <path> /inheritance:r /grant:r "*<SID>:(OI)(CI)(F)"` (dir) or `:(F)` (file)
 */
export function applyOwnerOnlyAcl(targetPath: string, isDirectory: boolean): void {
  if (process.platform === 'win32') {
    const sid = resolveWindowsUserSid()
    if (!sid) return
    const grant = isDirectory ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(F)`
    try {
      execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', grant], {
        windowsHide: true,
        timeout: 5_000,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
    } catch {
      // Best-effort under restricted test/CI shells
    }
    return
  }
  try {
    chmodSync(targetPath, isDirectory ? 0o700 : 0o600)
  } catch {
    // Ignore on filesystems that do not support POSIX modes
  }
}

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

const MIGRATION_V5_INDEXES_AND_TABLES_SQL = `
UPDATE memory_outbox SET next_retry_at = 0 WHERE next_retry_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_harness_nodes_kind_id
  ON harness_nodes(kind ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_harness_nodes_heartbeat
  ON harness_nodes(conn_state, last_heartbeat_at)
  WHERE conn_state IN ('active_online', 'standby_wakeable');
CREATE INDEX IF NOT EXISTS idx_projects_updated_id
  ON projects(updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_updated_id
  ON tasks(updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_stage_updated
  ON tasks(stage, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_project_updated
  ON tasks(project_id, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_project_stage_updated
  ON tasks(project_id, stage, updated_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_tasks_active_claimed
  ON tasks(claimed_by_node_id, stage, id)
  WHERE stopped_reason IS NULL AND stage IN ('developing', 'verifying');
CREATE INDEX IF NOT EXISTS idx_task_messages_task_created_id
  ON task_messages(task_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_task_runs_task_created
  ON task_runs(task_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_task_runs_running
  ON task_runs(task_id, spec_version, id)
  WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_previews_cap_token_hash
  ON preview_registrations(cap_token_hash);
CREATE INDEX IF NOT EXISTS idx_previews_created_id
  ON preview_registrations(created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_previews_task_created_id
  ON preview_registrations(task_id, created_at DESC, id ASC);
CREATE INDEX IF NOT EXISTS idx_previews_active_lru
  ON preview_registrations(status, last_accessed_at ASC, created_at ASC)
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_memory_outbox_status_due
  ON memory_outbox(status, next_retry_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_memory_outbox_status_sent
  ON memory_outbox(status, sent_at ASC);
CREATE INDEX IF NOT EXISTS idx_board_events_type_id
  ON board_events(type, event_id DESC);
CREATE INDEX IF NOT EXISTS idx_board_events_created_id
  ON board_events(created_at ASC, event_id ASC);

CREATE TABLE IF NOT EXISTS task_attachments (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  message_id TEXT,
  original_name TEXT NOT NULL,
  stored_rel_path TEXT NOT NULL UNIQUE,
  thumb_rel_path TEXT,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  width INTEGER,
  height INTEGER,
  sha256 TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'staged' CHECK (state IN ('staged', 'linked', 'deleted')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_task_attachments_task_created
  ON task_attachments(task_id, created_at ASC, id ASC);
CREATE INDEX IF NOT EXISTS idx_task_attachments_sha256
  ON task_attachments(sha256);
CREATE INDEX IF NOT EXISTS idx_task_attachments_staged_exp
  ON task_attachments(expires_at ASC)
  WHERE state = 'staged';

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  request_key TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  task_id TEXT,
  spec_version INTEGER NOT NULL DEFAULT 0,
  policy_version INTEGER NOT NULL DEFAULT 1,
  node_id TEXT NOT NULL,
  method TEXT NOT NULL,
  side_effects TEXT NOT NULL CHECK (side_effects IN ('write', 'physical')),
  params_sha256 TEXT NOT NULL,
  params_summary_json TEXT NOT NULL,
  requester_principal TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (
    state IN ('pending', 'approved', 'denied', 'expired', 'superseded', 'executing', 'executed', 'failed', 'uncertain')
  ),
  decision_actor TEXT,
  decision_reason TEXT,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  decided_at_ms INTEGER,
  executed_at_ms INTEGER,
  execution_error TEXT,
  manifest_fingerprint TEXT
) STRICT;
CREATE INDEX IF NOT EXISTS idx_approvals_pending_expiry
  ON approvals(expires_at_ms ASC, id ASC)
  WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS idx_approvals_task_spec
  ON approvals(task_id, spec_version, state)
  WHERE task_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_approvals_node_state
  ON approvals(tenant_id, node_id, state);
CREATE INDEX IF NOT EXISTS idx_approvals_executing
  ON approvals(id)
  WHERE state = 'executing';

CREATE TABLE IF NOT EXISTS estop_latches (
  scope_key TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL DEFAULT 'default',
  node_id TEXT,
  latched INTEGER NOT NULL DEFAULT 1 CHECK (latched IN (0, 1)),
  reason TEXT NOT NULL,
  latched_by TEXT NOT NULL,
  latched_at_ms INTEGER NOT NULL,
  reset_by TEXT,
  reset_at_ms INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS idx_estop_latches_active
  ON estop_latches(latched, scope_key);

CREATE TABLE IF NOT EXISTS task_substep_deps (
  substep_id TEXT NOT NULL,
  depends_on_substep_id TEXT NOT NULL,
  PRIMARY KEY (substep_id, depends_on_substep_id),
  FOREIGN KEY (substep_id) REFERENCES task_substeps(id) ON DELETE CASCADE,
  FOREIGN KEY (depends_on_substep_id) REFERENCES task_substeps(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_task_substep_deps_dep
  ON task_substep_deps(depends_on_substep_id);

CREATE TABLE IF NOT EXISTS merge_queue (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_key TEXT NOT NULL,
  task_id TEXT NOT NULL UNIQUE,
  branch_name TEXT NOT NULL,
  base_branch TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'merged', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_merge_queue_repo_state
  ON merge_queue(repo_key, state, priority DESC, id ASC);

CREATE TABLE IF NOT EXISTS delivery_signoffs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL,
  spec_version INTEGER NOT NULL,
  bundle_root_sha256 TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('approved', 'rejected')),
  actor TEXT NOT NULL,
  device TEXT,
  viewport TEXT,
  notes TEXT,
  signed_at INTEGER NOT NULL,
  FOREIGN KEY (task_id) REFERENCES tasks(id) ON DELETE CASCADE
) STRICT;
CREATE INDEX IF NOT EXISTS idx_delivery_signoffs_task_spec
  ON delivery_signoffs(task_id, spec_version, signed_at DESC);
`

function hasTable(db: DatabaseSync, table: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?;")
    .get(table) as Record<string, unknown> | undefined
  return Boolean(row)
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all() as Record<string, unknown>[]
  return rows.some((r) => String(r.name) === column)
}

function addColumnIfMissing(db: DatabaseSync, table: string, column: string, ddl: string): void {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`)
  }
}

function applyMigrationV1(db: DatabaseSync): void {
  db.exec(MIGRATION_V1_SQL)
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

function applyMigrationV4(db: DatabaseSync): void {
  db.exec(MIGRATION_V4_WORKTREES_SQL)
}

function applyMigrationV5(db: DatabaseSync): void {
  addColumnIfMissing(db, 'repo_merge_locks', 'holder_pid', 'holder_pid INTEGER')
  addColumnIfMissing(db, 'repo_merge_locks', 'lease_expires_at', 'lease_expires_at INTEGER NOT NULL DEFAULT 0')
  db.exec(MIGRATION_V5_INDEXES_AND_TABLES_SQL)
  addColumnIfMissing(db, 'approvals', 'manifest_fingerprint', 'manifest_fingerprint TEXT')
}

const MIGRATIONS: ReadonlyArray<{ version: number; apply: (db: DatabaseSync) => void }> = [
  { version: 1, apply: applyMigrationV1 },
  { version: 2, apply: applyMigrationV2 },
  { version: 3, apply: applyMigrationV3 },
  { version: 4, apply: applyMigrationV4 },
  { version: 5, apply: applyMigrationV5 },
]

function formatBackupTimestamp(nowMs: number): string {
  const iso = new Date(nowMs).toISOString()
  return iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
}

function pruneOldBackups(backupsDir: string, keepCount = MAX_RETAINED_BACKUPS): void {
  try {
    const entries = readdirSync(backupsDir)
      .filter((name) => /^board\.sqlite\.v\d+\..+\.bak$/.test(name))
      .map((name) => {
        const full = join(backupsDir, name)
        const mtimeMs = (() => {
          try {
            return statSync(full).mtimeMs
          } catch {
            return 0
          }
        })()
        return { name, full, mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name))

    for (const stale of entries.slice(keepCount)) {
      try {
        unlinkSync(stale.full)
      } catch {
        // Best-effort backup rotation
      }
    }
  } catch {
    // Ignore backup directory enumeration errors
  }
}

function createPreMigrationBackup(
  db: DatabaseSync,
  dbPath: string,
  fromVersion: number,
): string {
  const qc = db.prepare('PRAGMA quick_check;').get() as Record<string, unknown> | undefined
  const qcVal = String(qc?.quick_check ?? '').trim().toLowerCase()
  if (qcVal !== 'ok') {
    throw new BoardDomainError(
      'DB_INTEGRITY_FAILED',
      `SQLite quick_check failed before migrating from v${fromVersion}: ${qcVal || 'unknown'}`,
      503,
      { fromVersion, quickCheck: qcVal },
    )
  }

  const backupsDir = join(dirname(dbPath), 'backups')
  mkdirSync(backupsDir, { recursive: true })
  applyOwnerOnlyAcl(backupsDir, true)

  const nowMs = Date.now()
  const stamp = `${formatBackupTimestamp(nowMs)}-${nowMs % 1000}`
  const backupPath = join(backupsDir, `board.sqlite.v${fromVersion}.${stamp}.bak`)
  db.prepare('VACUUM INTO ?;').run(backupPath)
  applyOwnerOnlyAcl(backupPath, false)
  pruneOldBackups(backupsDir, MAX_RETAINED_BACKUPS)
  return backupPath
}

export function initializeDatabase(
  db: DatabaseSync,
  isMemory: boolean,
  dbPath?: string,
): { journalMode: string; schemaVersion: number; backupPath: string | null } {
  db.exec('PRAGMA foreign_keys = ON;')
  db.exec('PRAGMA busy_timeout = 5000;')
  let journalMode = 'memory'
  if (!isMemory) {
    const row = db.prepare('PRAGMA journal_mode = WAL;').get() as Record<string, unknown> | undefined
    journalMode = String(row?.journal_mode ?? 'unknown').toLowerCase()
    db.exec('PRAGMA synchronous = FULL;')
    db.exec('PRAGMA temp_store = MEMORY;')
    db.exec('PRAGMA cache_size = -65536;')
    db.exec(`PRAGMA mmap_size = ${process.platform === 'win32' ? 0 : 268435456};`)
    db.exec('PRAGMA wal_autocheckpoint = 1000;')
    db.exec('PRAGMA journal_size_limit = 67108864;')
  }

  const migTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations';")
    .get() as Record<string, unknown> | undefined

  let maxVersion = 0
  if (migTable) {
    const maxRow = db
      .prepare('SELECT COALESCE(MAX(version), 0) AS max_v FROM schema_migrations;')
      .get() as Record<string, unknown> | undefined
    maxVersion = Number(maxRow?.max_v ?? 0)
  }

  if (maxVersion > CURRENT_SCHEMA_VERSION) {
    throw new BoardDomainError(
      'SCHEMA_VERSION_UNSUPPORTED',
      `Database schema v${maxVersion} is newer than supported v${CURRENT_SCHEMA_VERSION}; downgrade is forbidden`,
      503,
      { databaseVersion: maxVersion, supportedVersion: CURRENT_SCHEMA_VERSION },
    )
  }

  let backupPath: string | null = null
  if (maxVersion > 0 && maxVersion < CURRENT_SCHEMA_VERSION && !isMemory && dbPath) {
    backupPath = createPreMigrationBackup(db, dbPath, maxVersion)
  }

  for (const step of MIGRATIONS) {
    if (step.version <= maxVersion) continue
    db.exec('BEGIN IMMEDIATE;')
    try {
      step.apply(db)
      db.prepare('INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?);').run(
        step.version,
        Date.now(),
      )
      db.exec('COMMIT;')
    } catch (err) {
      try {
        db.exec('ROLLBACK;')
      } catch {
        // Ignore rollback failure
      }
      throw new BoardDomainError(
        'DB_MIGRATION_FAILED',
        `SQLite schema migration to v${step.version} failed: ${err instanceof Error ? err.message : String(err)}`,
        503,
        { targetVersion: step.version, previousVersion: maxVersion },
      )
    }
  }

  // Idempotently ensure v5 incremental columns exist on already-v5 databases
  if (hasTable(db, 'approvals')) {
    addColumnIfMissing(db, 'approvals', 'manifest_fingerprint', 'manifest_fingerprint TEXT')
  }

  const fkViolations = db.prepare('PRAGMA foreign_key_check;').all() as Record<string, unknown>[]
  if (fkViolations.length > 0) {
    throw new BoardDomainError(
      'DB_INTEGRITY_FAILED',
      `SQLite foreign_key_check found ${fkViolations.length} violation(s) after initialization`,
      503,
      { violationCount: fkViolations.length },
    )
  }

  return { journalMode, schemaVersion: CURRENT_SCHEMA_VERSION, backupPath }
}
