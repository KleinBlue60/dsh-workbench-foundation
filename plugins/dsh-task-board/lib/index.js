import { createRequire as __dshCreateRequire } from 'node:module';
const require = __dshCreateRequire(import.meta.url);

// src/index.ts
import http2 from "node:http";
import { homedir as homedir10 } from "node:os";
import { join as join14 } from "node:path";

// src/agent-bridge-auth.ts
import { timingSafeEqual, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync as mkdirSync2,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync as unlinkSync2,
  writeFileSync
} from "node:fs";
import { homedir as homedir2 } from "node:os";
import { dirname as dirname2, join as join2 } from "node:path";

// src/schema.ts
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

// src/types.ts
var NODE_CONN_STATES = [
  "active_online",
  "standby_wakeable",
  "offline_pending",
  "error",
  "unavailable"
];
var HARNESS_NODE_KINDS = ["dsh_local", "external_agent"];
function isHarnessNodeKind(value) {
  return typeof value === "string" && HARNESS_NODE_KINDS.includes(value);
}
var TASK_STAGES = [
  "confirm",
  "queued",
  "developing",
  "verifying",
  "testing",
  "pr_open",
  "done",
  "cancelled"
];
var TERMINAL_TASK_STAGES = /* @__PURE__ */ new Set([
  "done",
  "cancelled"
]);
var TASK_MESSAGE_SENDER_KINDS = [
  "human",
  "ai",
  "system"
];
function isTaskMessageSenderKind(value) {
  return typeof value === "string" && TASK_MESSAGE_SENDER_KINDS.includes(value);
}
var TASK_RUN_ROLES = ["research", "implement", "review"];
var COMPLETE_RUN_OUTCOMES = ["accepted", "failed"];
function isTaskRunRole(value) {
  return typeof value === "string" && TASK_RUN_ROLES.includes(value);
}
function isCompleteRunOutcome(value) {
  return typeof value === "string" && COMPLETE_RUN_OUTCOMES.includes(value);
}
var BoardDomainError = class extends Error {
  code;
  httpStatus;
  details;
  constructor(code, message, httpStatus = 400, details) {
    super(message);
    this.name = "BoardDomainError";
    this.code = code;
    this.httpStatus = httpStatus;
    this.details = details;
  }
};

// src/schema.ts
var CURRENT_SCHEMA_VERSION = 5;
var MAX_RETAINED_BACKUPS = 5;
var cachedWinSid;
function resolveWindowsUserSid() {
  if (process.platform !== "win32") return null;
  if (cachedWinSid !== void 0) return cachedWinSid;
  try {
    const out = execFileSync("whoami", ["/user", "/fo", "csv", "/nh"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5e3,
      stdio: ["ignore", "pipe", "ignore"]
    }).trim();
    const match = /"(S-\d-\d+(?:-\d+)+)"/.exec(out) ?? /(S-\d-\d+(?:-\d+)+)/.exec(out);
    cachedWinSid = match?.[1] ?? null;
  } catch {
    cachedWinSid = null;
  }
  return cachedWinSid;
}
function applyOwnerOnlyAcl(targetPath, isDirectory) {
  if (process.platform === "win32") {
    const sid = resolveWindowsUserSid();
    if (!sid) return;
    const grant = isDirectory ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(F)`;
    try {
      execFileSync("icacls", [targetPath, "/inheritance:r", "/grant:r", grant], {
        windowsHide: true,
        timeout: 5e3,
        stdio: ["ignore", "ignore", "ignore"]
      });
    } catch {
    }
    return;
  }
  try {
    chmodSync(targetPath, isDirectory ? 448 : 384);
  } catch {
  }
}
function resolveDefaultDbPath(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), ".dsh");
  return resolve(baseHome, "task-board", "board.sqlite");
}
function ensureParentDir(dbPath) {
  if (dbPath === ":memory:") return;
  mkdirSync(dirname(dbPath), { recursive: true });
}
var MIGRATION_V1_SQL = `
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
`;
var MIGRATION_V2_SUBSTEPS_SQL = `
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
`;
var MIGRATION_V3_SLICE3_SQL = `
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
`;
var MIGRATION_V4_WORKTREES_SQL = `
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
`;
var MIGRATION_V5_INDEXES_AND_TABLES_SQL = `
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
`;
function hasTable(db, table) {
  const row = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?;").get(table);
  return Boolean(row);
}
function hasColumn(db, table, column) {
  const rows = db.prepare(`PRAGMA table_info(${table});`).all();
  return rows.some((r) => String(r.name) === column);
}
function addColumnIfMissing(db, table, column, ddl) {
  if (!hasColumn(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl};`);
  }
}
function applyMigrationV1(db) {
  db.exec(MIGRATION_V1_SQL);
}
function applyMigrationV2(db) {
  db.exec(MIGRATION_V2_SUBSTEPS_SQL);
  addColumnIfMissing(db, "tasks", "fingerprint_history_json", "fingerprint_history_json TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing(db, "tasks", "circuit_breaker_reason", "circuit_breaker_reason TEXT");
  addColumnIfMissing(db, "tasks", "stopped_head_sha", "stopped_head_sha TEXT");
  addColumnIfMissing(db, "memory_outbox", "last_error", "last_error TEXT");
  addColumnIfMissing(db, "memory_outbox", "next_retry_at", "next_retry_at INTEGER");
  addColumnIfMissing(db, "memory_outbox", "archive_ref", "archive_ref TEXT");
}
function applyMigrationV3(db) {
  addColumnIfMissing(db, "preview_registrations", "spec_version", "spec_version INTEGER NOT NULL DEFAULT 0");
  addColumnIfMissing(db, "preview_registrations", "worktree_path", "worktree_path TEXT");
  addColumnIfMissing(db, "preview_registrations", "static_dir", "static_dir TEXT");
  addColumnIfMissing(db, "preview_registrations", "doc_root", "doc_root TEXT");
  addColumnIfMissing(db, "preview_registrations", "shadow_dsh_home", "shadow_dsh_home TEXT");
  addColumnIfMissing(db, "preview_registrations", "runner_schema_json", "runner_schema_json TEXT");
  addColumnIfMissing(
    db,
    "preview_registrations",
    "device_test_target",
    "device_test_target TEXT NOT NULL DEFAULT 'both'"
  );
  addColumnIfMissing(db, "preview_registrations", "metadata_json", "metadata_json TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing(db, "preview_registrations", "stopped_at", "stopped_at INTEGER");
  db.exec(MIGRATION_V3_SLICE3_SQL);
}
function applyMigrationV4(db) {
  db.exec(MIGRATION_V4_WORKTREES_SQL);
}
function applyMigrationV5(db) {
  addColumnIfMissing(db, "repo_merge_locks", "holder_pid", "holder_pid INTEGER");
  addColumnIfMissing(db, "repo_merge_locks", "lease_expires_at", "lease_expires_at INTEGER NOT NULL DEFAULT 0");
  db.exec(MIGRATION_V5_INDEXES_AND_TABLES_SQL);
  addColumnIfMissing(db, "approvals", "manifest_fingerprint", "manifest_fingerprint TEXT");
}
var MIGRATIONS = [
  { version: 1, apply: applyMigrationV1 },
  { version: 2, apply: applyMigrationV2 },
  { version: 3, apply: applyMigrationV3 },
  { version: 4, apply: applyMigrationV4 },
  { version: 5, apply: applyMigrationV5 }
];
function formatBackupTimestamp(nowMs) {
  const iso = new Date(nowMs).toISOString();
  return iso.replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}
function pruneOldBackups(backupsDir, keepCount = MAX_RETAINED_BACKUPS) {
  try {
    const entries = readdirSync(backupsDir).filter((name2) => /^board\.sqlite\.v\d+\..+\.bak$/.test(name2)).map((name2) => {
      const full = join(backupsDir, name2);
      const mtimeMs = (() => {
        try {
          return statSync(full).mtimeMs;
        } catch {
          return 0;
        }
      })();
      return { name: name2, full, mtimeMs };
    }).sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const stale of entries.slice(keepCount)) {
      try {
        unlinkSync(stale.full);
      } catch {
      }
    }
  } catch {
  }
}
function createPreMigrationBackup(db, dbPath, fromVersion) {
  const qc = db.prepare("PRAGMA quick_check;").get();
  const qcVal = String(qc?.quick_check ?? "").trim().toLowerCase();
  if (qcVal !== "ok") {
    throw new BoardDomainError(
      "DB_INTEGRITY_FAILED",
      `SQLite quick_check failed before migrating from v${fromVersion}: ${qcVal || "unknown"}`,
      503,
      { fromVersion, quickCheck: qcVal }
    );
  }
  const backupsDir = join(dirname(dbPath), "backups");
  mkdirSync(backupsDir, { recursive: true });
  applyOwnerOnlyAcl(backupsDir, true);
  const nowMs = Date.now();
  const stamp = `${formatBackupTimestamp(nowMs)}-${nowMs % 1e3}`;
  const backupPath = join(backupsDir, `board.sqlite.v${fromVersion}.${stamp}.bak`);
  db.prepare("VACUUM INTO ?;").run(backupPath);
  applyOwnerOnlyAcl(backupPath, false);
  pruneOldBackups(backupsDir, MAX_RETAINED_BACKUPS);
  return backupPath;
}
function initializeDatabase(db, isMemory, dbPath) {
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");
  let journalMode = "memory";
  if (!isMemory) {
    const row = db.prepare("PRAGMA journal_mode = WAL;").get();
    journalMode = String(row?.journal_mode ?? "unknown").toLowerCase();
    db.exec("PRAGMA synchronous = FULL;");
    db.exec("PRAGMA temp_store = MEMORY;");
    db.exec("PRAGMA cache_size = -65536;");
    db.exec(`PRAGMA mmap_size = ${process.platform === "win32" ? 0 : 268435456};`);
    db.exec("PRAGMA wal_autocheckpoint = 1000;");
    db.exec("PRAGMA journal_size_limit = 67108864;");
  }
  const migTable = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations';").get();
  let maxVersion = 0;
  if (migTable) {
    const maxRow = db.prepare("SELECT COALESCE(MAX(version), 0) AS max_v FROM schema_migrations;").get();
    maxVersion = Number(maxRow?.max_v ?? 0);
  }
  if (maxVersion > CURRENT_SCHEMA_VERSION) {
    throw new BoardDomainError(
      "SCHEMA_VERSION_UNSUPPORTED",
      `Database schema v${maxVersion} is newer than supported v${CURRENT_SCHEMA_VERSION}; downgrade is forbidden`,
      503,
      { databaseVersion: maxVersion, supportedVersion: CURRENT_SCHEMA_VERSION }
    );
  }
  let backupPath = null;
  if (maxVersion > 0 && maxVersion < CURRENT_SCHEMA_VERSION && !isMemory && dbPath) {
    backupPath = createPreMigrationBackup(db, dbPath, maxVersion);
  }
  for (const step of MIGRATIONS) {
    if (step.version <= maxVersion) continue;
    db.exec("BEGIN IMMEDIATE;");
    try {
      step.apply(db);
      db.prepare("INSERT OR REPLACE INTO schema_migrations (version, applied_at) VALUES (?, ?);").run(
        step.version,
        Date.now()
      );
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {
      }
      throw new BoardDomainError(
        "DB_MIGRATION_FAILED",
        `SQLite schema migration to v${step.version} failed: ${err instanceof Error ? err.message : String(err)}`,
        503,
        { targetVersion: step.version, previousVersion: maxVersion }
      );
    }
  }
  if (hasTable(db, "approvals")) {
    addColumnIfMissing(db, "approvals", "manifest_fingerprint", "manifest_fingerprint TEXT");
  }
  const fkViolations = db.prepare("PRAGMA foreign_key_check;").all();
  if (fkViolations.length > 0) {
    throw new BoardDomainError(
      "DB_INTEGRITY_FAILED",
      `SQLite foreign_key_check found ${fkViolations.length} violation(s) after initialization`,
      503,
      { violationCount: fkViolations.length }
    );
  }
  return { journalMode, schemaVersion: CURRENT_SCHEMA_VERSION, backupPath };
}

// src/agent-bridge-auth.ts
var AGENT_TOKEN_HEADER = "x-task-board-agent-token";
function resolveRuntimeInfoPath(dshHome) {
  const base = (dshHome ?? process.env.DSH_HOME ?? join2(homedir2(), ".dsh")).trim();
  return join2(base, "task-board", "runtime.json");
}
function createAgentToken() {
  return randomBytes(32).toString("base64url");
}
function isLoopbackHostname(rawHost) {
  if (!rawHost) return false;
  const clean = rawHost.trim().replace(/^\[|\]$/g, "").toLowerCase();
  return clean === "127.0.0.1" || clean === "::1" || clean === "localhost" || clean === "::ffff:127.0.0.1";
}
function assertLoopbackUrl(rawUrl, label = "TASK_BOARD_URL") {
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new BoardDomainError("INVALID_INPUT", `${label} is not a valid URL`, 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `${label} must use http: or https: protocol`,
      400
    );
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new BoardDomainError(
      "FORBIDDEN_NON_OWNER",
      `${label} must target a loopback address (127.0.0.1 / ::1 / localhost)`,
      403
    );
  }
  return parsed;
}
function isAgentTokenRouteAllowed(method, subPath) {
  const m = method.toUpperCase();
  const p = subPath || "/";
  if (m === "GET") {
    if (p === "/health" || p === "/nodes" || p === "/projects" || p === "/tasks" || p === "/events/wait" || p === "/events/poll" || p === "/pool/summary") {
      return true;
    }
    if (/^\/tasks\/[^/]+$/.test(p)) return true;
    if (/^\/tasks\/[^/]+\/(?:substeps|evidence)$/.test(p)) return true;
    return false;
  }
  if (m === "POST") {
    if (p === "/nodes") return true;
    if (/^\/nodes\/[^/]+\/heartbeat$/.test(p)) return true;
    if (/^\/tasks\/[^/]+\/(?:messages|claim|runs)$/.test(p)) return true;
    if (/^\/tasks\/[^/]+\/runs\/[^/]+\/complete$/.test(p)) return true;
    return false;
  }
  return false;
}
function writeRuntimeInfo(info) {
  const filePath = resolveRuntimeInfoPath(info.dshHome);
  const dir = dirname2(filePath);
  mkdirSync2(dir, { recursive: true });
  const serialized = JSON.stringify(info, null, 2);
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(
    tmpPath,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL,
    384
  );
  try {
    writeFileSync(fd, serialized, "utf8");
  } finally {
    closeSync(fd);
  }
  applyOwnerOnlyAcl(tmpPath, false);
  try {
    renameSync(tmpPath, filePath);
  } catch {
    writeFileSync(filePath, serialized, { encoding: "utf8", mode: 384 });
    try {
      unlinkSync2(tmpPath);
    } catch {
    }
  }
  applyOwnerOnlyAcl(filePath, false);
  return filePath;
}
function readRuntimeInfo(dshHome) {
  const filePath = resolveRuntimeInfoPath(dshHome);
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (raw.version !== 1 || typeof raw.pid !== "number" || typeof raw.host !== "string" || typeof raw.port !== "number" || raw.port <= 0 || typeof raw.apiPrefix !== "string" || typeof raw.agentToken !== "string" || raw.agentToken.length < 16) {
      return null;
    }
    return raw;
  } catch {
    return null;
  }
}
function removeRuntimeInfoIfOwned(filePath, expectedPid, expectedToken) {
  if (!existsSync(filePath)) return;
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    if (raw.pid === expectedPid && raw.agentToken === expectedToken) {
      unlinkSync2(filePath);
    }
  } catch {
  }
}
function isLoopbackAddr(addr) {
  if (!addr) return false;
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}
function isSameMachineRequest(req) {
  const origin = req.headers.origin;
  if (typeof origin === "string" && origin.trim().length > 0) return false;
  if (Array.isArray(origin) && origin.length > 0) return false;
  const remote = req.socket?.remoteAddress;
  if (isLoopbackAddr(remote)) return true;
  return false;
}
function readSingleHeader(req, lowerName) {
  const val = req.headers[lowerName];
  if (typeof val === "string") return val.trim() || void 0;
  if (Array.isArray(val) && val.length === 1 && typeof val[0] === "string") {
    return val[0].trim() || void 0;
  }
  return void 0;
}
function verifyAgentTokenHeader(req, expectedToken) {
  if (!expectedToken || expectedToken.length < 16) return false;
  if (!isSameMachineRequest(req)) return false;
  const supplied = readSingleHeader(req, AGENT_TOKEN_HEADER);
  if (!supplied) return false;
  const a = Buffer.from(supplied, "utf8");
  const b = Buffer.from(expectedToken, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}
function createLocalAgentMiddleware(opts) {
  const prefix = opts.apiPrefix.endsWith("/") ? opts.apiPrefix.slice(0, -1) : opts.apiPrefix;
  return async (req, res, next) => {
    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) {
      await next();
      return;
    }
    const headerPresent = req.headers[AGENT_TOKEN_HEADER] !== void 0;
    if (!headerPresent) {
      await next();
      return;
    }
    if (!verifyAgentTokenHeader(req, opts.expectedToken)) {
      res.writeHead(403, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(
        JSON.stringify({
          ok: false,
          code: "FORBIDDEN_NON_OWNER",
          error: "Forbidden (invalid local agent token)"
        })
      );
      return;
    }
    const subPath = pathname.startsWith(prefix) ? pathname.slice(prefix.length) || "/" : pathname;
    const method = (req.method ?? "GET").toUpperCase();
    if (!isAgentTokenRouteAllowed(method, subPath)) {
      res.writeHead(403, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(
        JSON.stringify({
          ok: false,
          code: "FORBIDDEN_NON_OWNER",
          error: `Local agent token is not permitted to invoke ${method} ${subPath}`
        })
      );
      return;
    }
    await opts.handler(req, res);
  };
}
function resolveBaseUrlFromRuntime(info) {
  const host = info.host === "::" || info.host === "0.0.0.0" || !info.host ? "127.0.0.1" : info.host;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const url = `http://${formattedHost}:${info.port}${info.apiPrefix}`;
  assertLoopbackUrl(url, "runtime.json");
  return url;
}

// src/project-binder.ts
import { execFile, execFileSync as execFileSync2 } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync as existsSync2, lstatSync, mkdirSync as mkdirSync3, readdirSync as readdirSync2, readFileSync as readFileSync2, realpathSync, statSync as statSync2 } from "node:fs";
import { homedir as homedir3 } from "node:os";
import { dirname as dirname3, isAbsolute, join as join3, parse, relative, resolve as resolve2 } from "node:path";
import { promisify } from "node:util";
var execFileAsync = promisify(execFile);
function runGit(cwd, args, maxBuffer = 16 * 1024 * 1024) {
  try {
    const stdout = execFileSync2("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      maxBuffer,
      timeout: 3e4
    });
    return { ok: true, stdout, stderr: "", status: 0 };
  } catch (err) {
    const e = err;
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : "",
      stderr: typeof e.stderr === "string" ? e.stderr : e.stderr ? e.stderr.toString("utf8") : e.message ?? "git command failed",
      status: typeof e.status === "number" ? e.status : 1
    };
  }
}
async function runGitAsync(cwd, args, maxBuffer = 16 * 1024 * 1024) {
  try {
    const { stdout } = await execFileAsync("git", ["-c", "core.quotepath=false", ...args], {
      cwd,
      encoding: "utf8",
      windowsHide: true,
      maxBuffer,
      timeout: 3e4
    });
    return { ok: true, stdout: String(stdout ?? ""), stderr: "", status: 0 };
  } catch (err) {
    const e = err;
    return {
      ok: false,
      stdout: typeof e.stdout === "string" ? e.stdout : e.stdout ? e.stdout.toString("utf8") : "",
      stderr: typeof e.stderr === "string" ? e.stderr : e.stderr ? e.stderr.toString("utf8") : e.message ?? "git command failed",
      status: typeof e.code === "number" ? e.code : 1
    };
  }
}
function assertValidGitRef(rawRef, label = "gitRef") {
  const ref = rawRef.trim();
  if (!ref || ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".") || ref.endsWith(".lock") || ref.includes("..") || ref.includes("@{") || ref.includes("//") || /[\x00-\x1f\x7f\s\\?*\[\]]/.test(ref)) {
    throw new BoardDomainError(
      "GIT_INVALID_REF",
      `Invalid Git ref for ${label}: "${rawRef}"`,
      400,
      { label }
    );
  }
  return ref;
}
function parsePorcelainZ(raw) {
  if (!raw) return [];
  const tokens = raw.split("\0");
  const entries = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const status = token.slice(0, 2);
    const entryPath = normalizeRepoRelPath(token.slice(3));
    if (status[0] === "R" || status[0] === "C") {
      const next = tokens[i + 1];
      i += 1;
      entries.push({
        status,
        path: entryPath,
        origPath: next ? normalizeRepoRelPath(next) : void 0
      });
    } else {
      entries.push({ status, path: entryPath });
    }
  }
  return entries;
}
function normalizeRepoRelPath(raw) {
  return raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}
function globSegmentToRegex(pattern) {
  const norm = normalizeRepoRelPath(pattern);
  let escaped = norm.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  escaped = escaped.replace(/\*\*/g, "___GLOBSTAR___").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`^${escaped}$`);
}
function matchesAllowedPattern(candidatePath, allowedPattern) {
  const cand = normalizeRepoRelPath(candidatePath);
  const pat = normalizeRepoRelPath(allowedPattern);
  if (!cand || !pat) return false;
  if (pat === "." || pat === "**") return true;
  if (pat.includes("*") || pat.includes("?")) {
    return globSegmentToRegex(pat).test(cand);
  }
  return cand === pat || cand.startsWith(`${pat}/`);
}
function splitGlobMeta(pattern) {
  const norm = normalizeRepoRelPath(pattern);
  const wildIdx = norm.search(/[*?]/);
  if (wildIdx === -1) {
    return { norm, hasWildcard: false, dirPrefix: norm, literalSuffix: "", endsWithWildcard: false };
  }
  const before = norm.slice(0, wildIdx);
  const lastSlash = before.lastIndexOf("/");
  const dirPrefix = lastSlash >= 0 ? before.slice(0, lastSlash) : "";
  const lastWild = Math.max(norm.lastIndexOf("*"), norm.lastIndexOf("?"));
  const literalSuffix = norm.slice(lastWild + 1);
  return {
    norm,
    hasWildcard: true,
    dirPrefix,
    literalSuffix,
    endsWithWildcard: lastWild === norm.length - 1
  };
}
function pathsContainOrEqual(a, b) {
  if (!a || !b) return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
function singlePatternsOverlap(rawA, rawB) {
  const a = splitGlobMeta(rawA);
  const b = splitGlobMeta(rawB);
  if (!a.norm || !b.norm) return false;
  if (a.norm === "**" || b.norm === "**" || a.norm === "." || b.norm === ".") return true;
  if (!a.hasWildcard && !b.hasWildcard) {
    return pathsContainOrEqual(a.norm, b.norm);
  }
  if (!a.hasWildcard && b.hasWildcard) {
    if (matchesAllowedPattern(a.norm, b.norm)) return true;
    if (b.dirPrefix && !pathsContainOrEqual(a.norm, b.dirPrefix)) return false;
    if (!b.norm.includes("**") && b.dirPrefix && a.norm === b.dirPrefix) return true;
    if (b.dirPrefix.startsWith(`${a.norm}/`)) return true;
    return matchesAllowedPattern(`${a.norm}/__probe__`, b.norm);
  }
  if (a.hasWildcard && !b.hasWildcard) {
    return singlePatternsOverlap(b.norm, a.norm);
  }
  if (a.dirPrefix && b.dirPrefix && !pathsContainOrEqual(a.dirPrefix, b.dirPrefix)) {
    return false;
  }
  if (!a.endsWithWildcard && !b.endsWithWildcard && a.literalSuffix && b.literalSuffix && !a.literalSuffix.endsWith(b.literalSuffix) && !b.literalSuffix.endsWith(a.literalSuffix)) {
    return false;
  }
  if (!a.norm.includes("**") && !b.norm.includes("**")) {
    const aSegs = a.norm.split("/");
    const bSegs = b.norm.split("/");
    if (aSegs.length !== bSegs.length) return false;
    for (let i = 0; i < aSegs.length; i += 1) {
      const sa = aSegs[i];
      const sb = bSegs[i];
      if (!sa.includes("*") && !sa.includes("?") && !sb.includes("*") && !sb.includes("?") && sa !== sb) {
        return false;
      }
    }
  }
  return true;
}
function allowedPathsOverlap(aList, bList) {
  for (const aRaw of aList) {
    for (const bRaw of bList) {
      if (singlePatternsOverlap(aRaw, bRaw)) return true;
    }
  }
  return false;
}
function countDirtyEntries(repoRoot) {
  const res = runGit(repoRoot, ["status", "--porcelain=v1", "-uall", "-z"]);
  if (!res.ok) return 0;
  return parsePorcelainZ(res.stdout).length;
}
function readGitHeadSha(repoRoot) {
  const res = runGit(repoRoot, ["rev-parse", "HEAD"]);
  if (!res.ok) return null;
  const sha = res.stdout.trim();
  return sha || null;
}
function normalizePathForCompare(p) {
  const resolved = resolve2(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
function resolveCanonicalPath(targetPath) {
  const abs = resolve2(targetPath);
  const missing = [];
  let cursor = abs;
  while (!existsSync2(cursor)) {
    const parent = dirname3(cursor);
    if (parent === cursor) break;
    missing.unshift(relative(parent, cursor));
    cursor = parent;
  }
  let base = cursor;
  if (existsSync2(cursor)) {
    try {
      base = realpathSync(cursor);
    } catch {
      base = cursor;
    }
  }
  return missing.length > 0 ? resolve2(base, ...missing) : base;
}
function isEqualOrInside(candidate, root) {
  const c = normalizePathForCompare(candidate);
  const r = normalizePathForCompare(root);
  if (c === r) return true;
  const rel = relative(r, c);
  return Boolean(rel) && rel !== "." && !rel.startsWith("..") && !isAbsolute(rel);
}
function getSensitiveSystemDirs(dshHome) {
  const home = homedir3();
  const dirs = [
    join3(home, ".ssh"),
    join3(home, ".gnupg"),
    join3(home, ".aws"),
    join3(home, ".kube"),
    join3(home, ".docker"),
    join3(home, ".dsh")
  ];
  const envDsh = (dshHome ?? process.env.DSH_HOME ?? "").trim();
  if (envDsh) dirs.push(envDsh);
  if (process.platform === "win32") {
    const sysDrive = process.env.SystemDrive || "C:";
    const winDir = process.env.SystemRoot || `${sysDrive}\\Windows`;
    dirs.push(
      winDir,
      `${sysDrive}\\Program Files`,
      `${sysDrive}\\Program Files (x86)`,
      `${sysDrive}\\ProgramData`
    );
  } else {
    dirs.push("/etc", "/proc", "/sys", "/dev", "/bin", "/sbin", "/usr/bin", "/usr/sbin", "/var/run", "/root");
  }
  return dirs.map(resolveCanonicalPath);
}
function assertWorkspacePathAllowed(rawRootPath, options = {}) {
  const trimmed = rawRootPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new BoardDomainError("INVALID_INPUT", "project.rootPath must be a valid non-empty string", 400);
  }
  const canonical = resolveCanonicalPath(trimmed);
  const parsedRoot = parse(canonical).root;
  if (normalizePathForCompare(canonical) === normalizePathForCompare(parsedRoot)) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "Binding filesystem root directory is forbidden",
      403
    );
  }
  const canonicalHome = resolveCanonicalPath(homedir3());
  if (normalizePathForCompare(canonical) === normalizePathForCompare(canonicalHome)) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "Binding entire user home directory directly is forbidden",
      403
    );
  }
  for (const denied of getSensitiveSystemDirs(options.dshHome)) {
    if (isEqualOrInside(canonical, denied)) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        "Project directory resides inside a restricted sensitive/system directory",
        403
      );
    }
  }
  const configuredRoots = options.allowedWorkspaceRoots?.filter(Boolean);
  if (configuredRoots && configuredRoots.length > 0) {
    const canonicalRoots = configuredRoots.map(resolveCanonicalPath);
    const allowed = canonicalRoots.some((root) => isEqualOrInside(canonical, root));
    if (!allowed) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        "Project directory is outside configured allowedWorkspaceRoots",
        403
      );
    }
  }
  return canonical;
}
function probeProjectDirectory(rawRootPath, options = {}) {
  const absPath = assertWorkspacePathAllowed(rawRootPath, {
    allowedWorkspaceRoots: options.allowedWorkspaceRoots,
    dshHome: options.dshHome
  });
  if (!existsSync2(absPath)) {
    if (options.createIfMissing) {
      mkdirSync3(absPath, { recursive: true });
    } else {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Project directory does not exist: "${absPath}"`,
        400
      );
    }
  }
  const realAbs = resolveCanonicalPath(absPath);
  const st = statSync2(realAbs);
  if (!st.isDirectory()) {
    throw new BoardDomainError("INVALID_INPUT", `Project path is not a directory: "${realAbs}"`, 400);
  }
  const inside = runGit(realAbs, ["rev-parse", "--is-inside-work-tree"]);
  const isGitRepo = inside.ok && inside.stdout.trim() === "true";
  if (!isGitRepo) {
    return {
      rootPath: realAbs,
      exists: true,
      isGitRepo: false,
      gitTopLevel: null,
      defaultBranch: null,
      headSha: null,
      dirtyCount: 0,
      parallelWriteAllowed: false,
      isolationBanner: "\u65E0\u5206\u652F\u9694\u79BB \xB7 \u6587\u4EF6\u7EA7\u5FEB\u7167\u6BD4\u5BF9\uFF08\u975E Git \u76EE\u5F55\u5DF2\u5F3A\u5236\u7981\u7528\u5E76\u884C\u5199\u7801\u5B50\u6B65\u9AA4\uFF09"
    };
  }
  const topRes = runGit(realAbs, ["rev-parse", "--show-toplevel"]);
  const gitTopLevel = topRes.ok && topRes.stdout.trim() ? resolve2(topRes.stdout.trim()) : realAbs;
  const symBranch = runGit(realAbs, ["symbolic-ref", "--short", "HEAD"]);
  let defaultBranch = symBranch.ok ? symBranch.stdout.trim() || null : null;
  if (!defaultBranch) {
    const abbrev = runGit(realAbs, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (abbrev.ok) {
      const candidate = abbrev.stdout.trim();
      defaultBranch = candidate && candidate !== "HEAD" ? candidate : null;
    }
  }
  const headSha = readGitHeadSha(realAbs);
  const dirtyCount = countDirtyEntries(realAbs);
  const isolationBanner = dirtyCount > 0 ? `Git \u4ED3\u5916 worktree \u9694\u79BB\uFF08\u6CE8\u610F\uFF1A\u65B0\u9694\u79BB\u526F\u672C\u672A\u5305\u542B\u4E3B\u5DE5\u4F5C\u533A ${dirtyCount} \u4E2A\u672A\u63D0\u4EA4\u6539\u52A8\uFF09` : "Git \u4ED3\u5916 worktree \u9694\u79BB\uFF08\u4E3B\u5DE5\u4F5C\u533A\u5E72\u51C0\uFF09";
  return {
    rootPath: realAbs,
    exists: true,
    isGitRepo: true,
    gitTopLevel,
    defaultBranch,
    headSha,
    dirtyCount,
    parallelWriteAllowed: true,
    isolationBanner
  };
}
function bindProjectDirectory(store, input) {
  const probe = probeProjectDirectory(input.rootPath, {
    createIfMissing: input.createIfMissing,
    allowedWorkspaceRoots: input.allowedWorkspaceRoots,
    dshHome: input.dshHome
  });
  const project = store.createProject({
    id: input.id,
    name: input.name,
    rootPath: probe.rootPath,
    isGitRepo: probe.isGitRepo,
    defaultBranch: probe.defaultBranch
  });
  return { project, probe };
}
function assertSubstepAllowedForProject(project, mode, kind) {
  if (!project.isGitRepo && mode === "parallel" && kind === "write_code") {
    throw new BoardDomainError(
      "PARALLEL_WRITE_FORBIDDEN_NON_GIT",
      `Project "${project.name}" (${project.id}) is not a Git repository; parallel write_code substeps are forbidden (serial execution only)`,
      409,
      { projectId: project.id, isGitRepo: false, mode, kind }
    );
  }
}
var DEFAULT_SNAPSHOT_IGNORES = /* @__PURE__ */ new Set([".git", "node_modules", ".DS_Store"]);
function captureDirectorySnapshot(rawRootPath, options = {}) {
  const rootPath = resolve2(rawRootPath);
  const ignore = options.ignoreNames ?? DEFAULT_SNAPSHOT_IGNORES;
  const files = {};
  const walk = (dir) => {
    const entries = readdirSync2(dir, { withFileTypes: true }).sort(
      (a, b) => a.name.localeCompare(b.name)
    );
    for (const ent of entries) {
      if (ignore.has(ent.name)) continue;
      const fullPath = join3(dir, ent.name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(fullPath);
      } else if (st.isFile()) {
        const rel = normalizeRepoRelPath(relative(rootPath, fullPath));
        const digest = createHash("sha256").update(readFileSync2(fullPath)).digest("hex");
        files[rel] = digest;
      }
    }
  };
  walk(rootPath);
  return { rootPath, capturedAt: Date.now(), files };
}
function diffDirectorySnapshots(before, after) {
  const added = [];
  const modified = [];
  const deleted = [];
  const allKeys = /* @__PURE__ */ new Set([...Object.keys(before.files), ...Object.keys(after.files)]);
  for (const key of Array.from(allKeys).sort()) {
    const b = before.files[key];
    const a = after.files[key];
    if (b === void 0 && a !== void 0) {
      added.push(key);
    } else if (b !== void 0 && a === void 0) {
      deleted.push(key);
    } else if (b !== a) {
      modified.push(key);
    }
  }
  return { added, modified, deleted };
}

// src/store-decoders.ts
function parseJsonArray(raw) {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}
function parseJsonObject(raw) {
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function assertNonEmptyString(val, field) {
  if (typeof val !== "string" || !val.trim()) {
    throw new BoardDomainError("INVALID_INPUT", `${field} must be a non-empty string`, 400);
  }
  return val.trim();
}
function decodeNodeRow(row) {
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    kind: row.kind === "dsh_local" ? "dsh_local" : "external_agent",
    connState: String(row.conn_state),
    loadState: row.load_state === "busy" ? "busy" : "idle",
    declaredCapabilities: parseJsonArray(row.declared_capabilities_json),
    verifiedCapabilities: parseJsonArray(row.verified_capabilities_json),
    maxConcurrency: Number(row.max_concurrency),
    errorReason: row.error_reason === null ? null : String(row.error_reason),
    lastHeartbeatAt: row.last_heartbeat_at === null ? null : Number(row.last_heartbeat_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function decodeProjectRow(row) {
  return {
    id: String(row.id),
    name: String(row.name),
    rootPath: String(row.root_path),
    isGitRepo: Number(row.is_git_repo) === 1,
    defaultBranch: row.default_branch === null ? null : String(row.default_branch),
    status: row.status === "archived" ? "archived" : "active",
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function decodeTaskRow(row) {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    title: String(row.title),
    summary: String(row.summary),
    stage: String(row.stage),
    specVersion: Number(row.spec_version),
    lockedSpecText: row.locked_spec_text === null ? null : String(row.locked_spec_text),
    lockedSpecHash: row.locked_spec_hash === null ? null : String(row.locked_spec_hash),
    paused: Number(row.paused) === 1,
    pausedAt: row.paused_at === null ? null : Number(row.paused_at),
    stoppedReason: row.stopped_reason === null ? null : String(row.stopped_reason),
    stoppedNodeId: row.stopped_node_id === null ? null : String(row.stopped_node_id),
    claimedByNodeId: row.claimed_by_node_id === null ? null : String(row.claimed_by_node_id),
    assignedNodeId: row.assigned_node_id === null ? null : String(row.assigned_node_id),
    reviewerNodeId: row.reviewer_node_id === null ? null : String(row.reviewer_node_id),
    deviceTestTarget: String(row.device_test_target),
    mustPreserveItemIds: parseJsonArray(row.must_preserve_item_ids_json),
    acceptanceItems: parseJsonArray(row.acceptance_items_json),
    reworkCount: Number(row.rework_count),
    sameRootCauseStreak: Number(row.same_root_cause_streak),
    lastFailureFingerprint: row.last_failure_fingerprint === null ? null : String(row.last_failure_fingerprint),
    fingerprintHistory: parseJsonArray(row.fingerprint_history_json),
    circuitBreakerReason: row.circuit_breaker_reason === null || row.circuit_breaker_reason === void 0 ? null : String(row.circuit_breaker_reason),
    stoppedHeadSha: row.stopped_head_sha === null || row.stopped_head_sha === void 0 ? null : String(row.stopped_head_sha),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function decodeMessageRow(row) {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    senderKind: String(row.sender_kind),
    senderId: String(row.sender_id),
    senderSessionId: row.sender_session_id === null ? null : String(row.sender_session_id),
    targetRecipients: parseJsonArray(row.target_recipients_json),
    replyToMessageId: row.reply_to_message_id === null ? null : String(row.reply_to_message_id),
    content: String(row.content),
    attachments: parseJsonArray(row.attachments_json),
    createdAt: Number(row.created_at)
  };
}
function decodeRunRow(row) {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    role: String(row.role),
    nodeId: String(row.node_id),
    sessionId: String(row.session_id),
    status: String(row.status),
    summary: row.summary === null ? null : String(row.summary),
    artifactHash: row.artifact_hash === null ? null : String(row.artifact_hash),
    createdAt: Number(row.created_at),
    finishedAt: row.finished_at === null ? null : Number(row.finished_at)
  };
}
function decodePreviewRow(row) {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    kind: String(row.kind),
    capTokenHash: String(row.cap_token_hash),
    port: row.port === null ? null : Number(row.port),
    pid: row.pid === null ? null : Number(row.pid),
    processStartedAt: row.process_started_at === null ? null : Number(row.process_started_at),
    round: Number(row.round),
    artifactHash: row.artifact_hash === null ? null : String(row.artifact_hash),
    status: String(row.status),
    lastAccessedAt: Number(row.last_accessed_at),
    createdAt: Number(row.created_at)
  };
}
function decodePreviewDetailRow(row) {
  const base = decodePreviewRow(row);
  let runnerSchema = null;
  if (typeof row.runner_schema_json === "string" && row.runner_schema_json.trim()) {
    try {
      const parsed = JSON.parse(row.runner_schema_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        runnerSchema = parsed;
      }
    } catch {
      runnerSchema = null;
    }
  }
  const rawDeviceTarget = row.device_test_target;
  const deviceTestTarget = rawDeviceTarget === "pc_only" || rawDeviceTarget === "mobile_only" ? rawDeviceTarget : "both";
  return {
    ...base,
    specVersion: row.spec_version === void 0 || row.spec_version === null ? 0 : Number(row.spec_version),
    worktreePath: row.worktree_path === null || row.worktree_path === void 0 ? null : String(row.worktree_path),
    staticDir: row.static_dir === null || row.static_dir === void 0 ? null : String(row.static_dir),
    docRoot: row.doc_root === null || row.doc_root === void 0 ? null : String(row.doc_root),
    shadowDshHome: row.shadow_dsh_home === null || row.shadow_dsh_home === void 0 ? null : String(row.shadow_dsh_home),
    runnerSchema,
    deviceTestTarget,
    metadata: parseJsonObject(row.metadata_json),
    stoppedAt: row.stopped_at === null || row.stopped_at === void 0 ? null : Number(row.stopped_at)
  };
}
function decodePendingCleanupRow(row) {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    projectRoot: String(row.project_root),
    worktreePath: String(row.worktree_path),
    reason: String(row.reason),
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error === null || row.last_error === void 0 ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function decodeOutboxRow(row) {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    kind: String(row.kind),
    payload: parseJsonObject(row.payload_json),
    status: String(row.status),
    attempts: Number(row.attempts),
    lastError: row.last_error === null || row.last_error === void 0 ? null : String(row.last_error),
    nextRetryAt: row.next_retry_at === null || row.next_retry_at === void 0 ? null : Number(row.next_retry_at),
    archiveRef: row.archive_ref === null || row.archive_ref === void 0 ? null : String(row.archive_ref),
    createdAt: Number(row.created_at),
    sentAt: row.sent_at === null ? null : Number(row.sent_at)
  };
}
function decodeSubstepRow(row) {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    parentSubstepId: row.parent_substep_id === null ? null : String(row.parent_substep_id),
    title: String(row.title),
    mode: row.mode === "parallel" ? "parallel" : "serial",
    kind: String(row.kind),
    allowedPaths: parseJsonArray(row.allowed_paths_json),
    status: String(row.status),
    worktreePath: row.worktree_path === null ? null : String(row.worktree_path),
    branchName: row.branch_name === null ? null : String(row.branch_name),
    baseHeadSha: row.base_head_sha === null ? null : String(row.base_head_sha),
    verifiedAtHeadSha: row.verified_at_head_sha === null ? null : String(row.verified_at_head_sha),
    stale: Number(row.stale) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function decodeEventRow(row) {
  return {
    eventId: Number(row.event_id),
    type: String(row.type),
    projectId: row.project_id === null ? null : String(row.project_id),
    taskId: row.task_id === null ? null : String(row.task_id),
    specVersion: row.spec_version === null ? null : Number(row.spec_version),
    payload: parseJsonObject(row.payload_json),
    createdAt: Number(row.created_at)
  };
}

// src/harness-pool.ts
var DISPATCHABLE_CONN_STATES = /* @__PURE__ */ new Set([
  "active_online",
  "standby_wakeable"
]);
var HarnessPool = class {
  store;
  heartbeatTimeoutMs;
  sweepIntervalMs;
  nowFn;
  manualProbe;
  headShaResolver;
  sweepTimer = null;
  constructor(store, options = {}) {
    this.store = store;
    this.heartbeatTimeoutMs = Math.max(1e3, options.heartbeatTimeoutMs ?? 45e3);
    this.sweepIntervalMs = Math.max(1e3, options.sweepIntervalMs ?? 15e3);
    this.nowFn = options.now ?? (() => Date.now());
    this.manualProbe = options.manualProbe;
    this.headShaResolver = options.headShaResolver ?? readGitHeadSha;
  }
  start() {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      try {
        this.sweepStaleHeartbeats();
      } catch {
      }
    }, this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }
  stop() {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }
  getActiveSlotCount(nodeId, excludeTaskId) {
    return this.store.readControl((db) => {
      const row = excludeTaskId ? db.prepare(
        `SELECT COUNT(*) AS cnt FROM tasks
               WHERE claimed_by_node_id = ? AND stage IN ('developing', 'verifying')
                 AND stopped_reason IS NULL AND id != ?;`
      ).get(nodeId, excludeTaskId) : db.prepare(
        `SELECT COUNT(*) AS cnt FROM tasks
               WHERE claimed_by_node_id = ? AND stage IN ('developing', 'verifying')
                 AND stopped_reason IS NULL;`
      ).get(nodeId);
      return Number(row?.cnt ?? 0);
    });
  }
  recordHeartbeat(nodeId, patch = {}) {
    const existing = this.store.getNode(nodeId);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Harness node "${nodeId}" not found`, 404);
    }
    const nextConnState = patch.connState ?? existing.connState;
    if (!NODE_CONN_STATES.includes(nextConnState)) {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid connState "${String(nextConnState)}"`,
        400
      );
    }
    const nextLoadState = nextConnState === "active_online" || nextConnState === "standby_wakeable" ? patch.loadState ?? existing.loadState : "idle";
    const node = this.store.upsertNode({
      id: existing.id,
      displayName: existing.displayName,
      kind: existing.kind,
      connState: nextConnState,
      loadState: nextLoadState,
      declaredCapabilities: existing.declaredCapabilities,
      verifiedCapabilities: patch.verifiedCapabilities ?? existing.verifiedCapabilities,
      maxConcurrency: patch.maxConcurrency ?? existing.maxConcurrency,
      errorReason: nextConnState === "error" ? patch.errorReason ?? existing.errorReason ?? "\u8282\u70B9\u63A5\u5165\u5F02\u5E38" : nextConnState === "unavailable" ? patch.errorReason ?? "\u8282\u70B9\u672A\u5B89\u88C5\u6216\u4E0D\u53EF\u8FBE" : null,
      lastHeartbeatAt: this.nowFn()
    });
    const stoppedTaskIds = [];
    if (!DISPATCHABLE_CONN_STATES.has(nextConnState)) {
      const reason = nextConnState === "error" ? `\u8282\u70B9 "${node.displayName}" \u63A5\u5165\u5F02\u5E38\uFF1A${node.errorReason ?? "\u672A\u63D0\u4F9B\u539F\u56E0"}` : nextConnState === "unavailable" ? `\u8282\u70B9 "${node.displayName}" \u672A\u5B89\u88C5\u6216\u4E0D\u53EF\u8FBE` : `\u8282\u70B9 "${node.displayName}" \u5DF2\u79BB\u7EBF\u5F85\u63A5\u5165`;
      stoppedTaskIds.push(...this.stopActiveTasksOnNode(node.id, reason));
    }
    return { node, stoppedTaskIds };
  }
  /**
   * Transport-layer heartbeat timeout sweep (0 token).
   * Timed-out nodes fall back to `offline_pending` and immediately stop any active tasks
   * running on them — NEVER silently reassigning to another node.
   */
  sweepStaleHeartbeats(nowMs = this.nowFn()) {
    const timedOutNodeIds = [];
    const stoppedTaskIds = [];
    const cutoff = nowMs - this.heartbeatTimeoutMs;
    const staleNodes = this.store.readControl((db) => {
      const rows = db.prepare(
        `SELECT * FROM harness_nodes
           WHERE conn_state IN ('active_online', 'standby_wakeable')
             AND last_heartbeat_at < ?;`
      ).all(cutoff);
      return rows.map(decodeNodeRow);
    });
    for (const node of staleNodes) {
      this.store.writeControlTx((db, emit) => {
        db.prepare(
          `UPDATE harness_nodes
           SET conn_state = 'offline_pending', load_state = 'idle',
               error_reason = NULL, updated_at = ?
           WHERE id = ?;`
        ).run(nowMs, node.id);
        const updatedRow = db.prepare("SELECT * FROM harness_nodes WHERE id = ?;").get(node.id);
        const updated = decodeNodeRow(updatedRow);
        emit({
          type: "node.heartbeat_timed_out",
          payload: {
            nodeId: node.id,
            previousConnState: node.connState,
            lastHeartbeatAt: node.lastHeartbeatAt,
            timeoutMs: this.heartbeatTimeoutMs
          }
        });
        emit({ type: "node.upserted", payload: { node: updated } });
      });
      timedOutNodeIds.push(node.id);
      const stopped = this.stopActiveTasksOnNode(
        node.id,
        `\u8282\u70B9 "${node.displayName}" \u5FC3\u8DF3\u8D85\u65F6\uFF08>${Math.round(this.heartbeatTimeoutMs / 1e3)}s\uFF09\u5DF2\u8DCC\u56DE\u79BB\u7EBF`
      );
      stoppedTaskIds.push(...stopped);
    }
    return { timedOutNodeIds, stoppedTaskIds };
  }
  /**
   * Low-frequency manual probe helper after config edits or errors.
   * Never fakes remote login status for unstarted external apps.
   */
  async probeNode(nodeId) {
    const existing = this.store.getNode(nodeId);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Harness node "${nodeId}" not found`, 404);
    }
    if (!this.manualProbe) {
      return {
        node: existing,
        probed: false,
        note: "\u672A\u6CE8\u518C\u4E3B\u52A8\u63A2\u9488\uFF1A\u4EFB\u52A1\u770B\u677F\u4E0D\u4F1A\u5BF9\u672A\u542F\u52A8\u7684\u5916\u90E8 App \u5047\u88C5\u9694\u7A7A\u767B\u5F55\u6D4B\u6D3B\uFF0C\u8BF7\u7B49\u5F85\u4F20\u8F93\u5C42\u5FC3\u8DF3\u6216\u542F\u52A8\u5BF9\u5E94\u8282\u70B9\u3002"
      };
    }
    const outcome = await this.manualProbe(existing);
    const updated = this.recordHeartbeat(nodeId, {
      connState: outcome.connState,
      loadState: outcome.loadState,
      verifiedCapabilities: outcome.verifiedCapabilities,
      errorReason: outcome.errorReason
    });
    return {
      node: updated.node,
      probed: true,
      note: outcome.connState === "active_online" || outcome.connState === "standby_wakeable" ? "\u5B9E\u6D4B\u63A2\u6D3B\u6210\u529F" : `\u63A2\u6D3B\u672A\u5C31\u7EEA\uFF1A${outcome.errorReason ?? outcome.connState}`
    };
  }
  checkNodeDispatchable(nodeId, options = {}) {
    const node = this.store.getNode(nodeId);
    if (!node) {
      return {
        ok: false,
        code: "NODE_UNAVAILABLE",
        reason: `\u76EE\u6807\u8282\u70B9 "${nodeId}" \u4E0D\u5B58\u5728\u6216\u672A\u6CE8\u518C`,
        node: null
      };
    }
    if (!DISPATCHABLE_CONN_STATES.has(node.connState)) {
      const stateLabel = node.connState === "error" ? `\u63A5\u5165\u5F02\u5E38\uFF08${node.errorReason ?? "\u672A\u77E5\u9519\u8BEF"}\uFF09` : node.connState === "unavailable" ? "\u672A\u5B89\u88C5\u6216\u4E0D\u53EF\u8FBE" : "\u79BB\u7EBF\u5F85\u63A5\u5165";
      return {
        ok: false,
        code: "NODE_UNAVAILABLE",
        reason: `\u8282\u70B9 "${node.displayName}" \u5F53\u524D\u72B6\u6001\u4E3A ${stateLabel}`,
        node
      };
    }
    const reqCaps = options.requiredCapabilities ?? [];
    if (reqCaps.length > 0) {
      const verified = new Set(node.verifiedCapabilities);
      const declared = new Set(node.declaredCapabilities);
      const missing = [];
      const unverified = [];
      for (const cap of reqCaps) {
        if (!verified.has(cap)) {
          if (declared.has(cap)) unverified.push(cap);
          else missing.push(cap);
        }
      }
      if (missing.length > 0 || unverified.length > 0) {
        const parts = [];
        if (missing.length > 0) parts.push(`\u7F3A\u5931\u80FD\u529B [${missing.join(", ")}]`);
        if (unverified.length > 0) parts.push(`\u80FD\u529B\u5C1A\u672A\u5B9E\u6D4B\u5DF2\u901A [${unverified.join(", ")}]`);
        return {
          ok: false,
          code: "CAPABILITY_MISSING",
          reason: `\u8282\u70B9 "${node.displayName}" ${parts.join("\uFF1B")}`,
          node,
          missingCapabilities: missing,
          unverifiedCapabilities: unverified
        };
      }
    }
    const activeSlots = this.getActiveSlotCount(node.id, options.excludeTaskId);
    if (activeSlots >= node.maxConcurrency) {
      return {
        ok: false,
        code: "NODE_CAPACITY_EXCEEDED",
        reason: `\u8282\u70B9 "${node.displayName}" \u5DF2\u8FBE\u81EA\u5B9A\u4E49\u5E76\u53D1\u4E0A\u9650 (${activeSlots}/${node.maxConcurrency})`,
        node
      };
    }
    return { ok: true, node, activeSlots };
  }
  /**
   * Strict dispatch/claim entrypoint:
   * - If target node is offline/errored/missing required capability, immediately marks the task
   *   `stopped_offline` and throws `TASK_STOPPED_OFFLINE` (ZERO silent fallback).
   * - If node is online but at capacity, throws `NODE_CAPACITY_EXCEEDED` without mutating or rerouting.
   */
  dispatchOrClaimTask(input) {
    const task = this.store.getTask(input.taskId);
    if (!task) {
      throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    }
    const check = this.checkNodeDispatchable(input.nodeId, {
      requiredCapabilities: input.requiredCapabilities,
      excludeTaskId: task.id
    });
    if (!check.ok) {
      if (check.code === "NODE_CAPACITY_EXCEEDED") {
        throw new BoardDomainError("NODE_CAPACITY_EXCEEDED", check.reason, 409, {
          taskId: task.id,
          nodeId: input.nodeId
        });
      }
      const stopReason = `\u505C\u7EBF\u4E8E\u9636\u6BB5 ${task.stage}\uFF1A${check.reason}\uFF08\u7981\u6B62\u9759\u9ED8\u964D\u7EA7\u66FF\u4EE3\uFF0C\u8BF7\u7B49\u5F85\u6062\u590D\u6216\u624B\u52A8\u6539\u6D3E\uFF09`;
      this.stopTaskWithHeadSha(task, input.nodeId, stopReason);
      throw new BoardDomainError("TASK_STOPPED_OFFLINE", stopReason, 409, {
        taskId: task.id,
        nodeId: input.nodeId,
        stage: task.stage,
        reasonCode: check.code,
        missingCapabilities: check.missingCapabilities,
        unverifiedCapabilities: check.unverifiedCapabilities
      });
    }
    const claimed = this.store.claimTask({
      taskId: task.id,
      nodeId: input.nodeId,
      expectedSpecVersion: input.expectedSpecVersion
    });
    return claimed;
  }
  /**
   * Manual reassignment after offline stop-line. Strictly validates the target node is
   * online, has spare capacity, and (when `forbidNodeIds` contains implementer node) is distinct.
   */
  reassignTask(input) {
    const task = this.store.getTask(input.taskId);
    if (!task) {
      throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    }
    if (input.forbidNodeIds?.includes(input.newNodeId)) {
      throw new BoardDomainError(
        "SAME_SESSION_REVIEW_FORBIDDEN",
        `Cannot reassign review step to implementer node "${input.newNodeId}"`,
        409,
        { taskId: task.id, nodeId: input.newNodeId }
      );
    }
    const check = this.checkNodeDispatchable(input.newNodeId, {
      requiredCapabilities: input.requiredCapabilities,
      excludeTaskId: task.id
    });
    if (!check.ok) {
      throw new BoardDomainError(check.code, check.reason, 409, {
        taskId: task.id,
        newNodeId: input.newNodeId
      });
    }
    const resumeInfo = this.prepareResume(task.id);
    const updated = this.store.reassignStoppedTask(task.id, input.newNodeId);
    return {
      task: updated,
      needsReadOnlyReprobe: resumeInfo.needsReadOnlyReprobe,
      currentHeadSha: resumeInfo.currentHeadSha
    };
  }
  /**
   * Before resuming a stopped task, checks if project Git HEAD moved since stop-line
   * ("恢复前若代码 HEAD 已前进，先自动重跑一次轻量只读摸底").
   */
  prepareResume(taskId) {
    const task = this.store.getTask(taskId);
    if (!task) {
      throw new BoardDomainError("NOT_FOUND", `Task "${taskId}" not found`, 404);
    }
    const project = this.store.getProject(task.projectId);
    const currentHeadSha = project && project.isGitRepo ? this.safeResolveHeadSha(project.rootPath) : null;
    const needsReadOnlyReprobe = task.stoppedHeadSha !== null && currentHeadSha !== null && task.stoppedHeadSha !== currentHeadSha;
    return {
      stoppedHeadSha: task.stoppedHeadSha,
      currentHeadSha,
      needsReadOnlyReprobe
    };
  }
  getPoolSummary(requiredCapabilities = []) {
    const nodes = this.store.listNodes();
    let activeCount = 0;
    let standbyCount = 0;
    let offlineCount = 0;
    let errorCount = 0;
    let unavailableCount = 0;
    const covered = /* @__PURE__ */ new Set();
    for (const node of nodes) {
      if (node.connState === "active_online") activeCount += 1;
      else if (node.connState === "standby_wakeable") standbyCount += 1;
      else if (node.connState === "offline_pending") offlineCount += 1;
      else if (node.connState === "error") errorCount += 1;
      else unavailableCount += 1;
      if (DISPATCHABLE_CONN_STATES.has(node.connState)) {
        for (const cap of node.verifiedCapabilities) covered.add(cap);
      }
    }
    const missingCapabilities = requiredCapabilities.filter((c) => !covered.has(c));
    return {
      total: nodes.length,
      readyCount: activeCount + standbyCount,
      activeCount,
      standbyCount,
      offlineCount,
      errorCount,
      unavailableCount,
      missingCapabilities
    };
  }
  stopActiveTasksOnNode(nodeId, reason) {
    const activeTasks = this.store.readControl((db) => {
      const rows = db.prepare(
        `SELECT * FROM tasks
           WHERE claimed_by_node_id = ? AND stage IN ('developing', 'verifying')
             AND stopped_reason IS NULL;`
      ).all(nodeId);
      return rows.map(decodeTaskRow);
    });
    const stoppedIds = [];
    for (const task of activeTasks) {
      this.stopTaskWithHeadSha(task, nodeId, reason);
      stoppedIds.push(task.id);
    }
    return stoppedIds;
  }
  stopTaskWithHeadSha(task, nodeId, reason) {
    const project = this.store.getProject(task.projectId);
    const headSha = project && project.isGitRepo ? this.safeResolveHeadSha(project.rootPath) : null;
    this.store.markStoppedOffline(task.id, nodeId, reason);
    if (headSha) {
      this.store.writeControlTx((db) => {
        db.prepare("UPDATE tasks SET stopped_head_sha = ? WHERE id = ?;").run(headSha, task.id);
      });
    }
  }
  safeResolveHeadSha(rootPath) {
    try {
      return this.headShaResolver(rootPath);
    } catch {
      return null;
    }
  }
};

// src/dsh-model-discovery.ts
var DEFAULT_NODE_ID = "dsh:default";
var DEFAULT_CAPS = ["code_edit", "explore", "test_run", "cross_model_review"];
var MAX_EXTRA_MODELS = 4;
function sanitizeNodeSeg(raw) {
  return raw.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "model";
}
var DshModelDiscovery = class {
  store;
  llm;
  agentDefaultModel;
  getAgentDefaultModel;
  logger;
  maxExtraModels;
  bindings = /* @__PURE__ */ new Map();
  knownNodeIds = /* @__PURE__ */ new Set();
  syncing = null;
  resyncPending = false;
  heartbeatTimer = null;
  constructor(options) {
    this.store = options.store;
    this.llm = options.llm;
    this.agentDefaultModel = options.agentDefaultModel;
    this.getAgentDefaultModel = options.getAgentDefaultModel;
    this.logger = options.logger;
    this.maxExtraModels = Math.max(0, Math.min(options.maxExtraModels ?? MAX_EXTRA_MODELS, 16));
  }
  getModelBinding(nodeId) {
    return this.bindings.get(nodeId) ?? null;
  }
  /**
   * Keeps in-process `dsh_local` nodes fresh while the DSH host is running
   * without emitting noisy `node.upserted` SSE events on every tick.
   */
  touchHeartbeats(nowMs = Date.now()) {
    if (this.knownNodeIds.size === 0) return 0;
    const ids = Array.from(this.knownNodeIds);
    return this.store.writeControlTx((db) => {
      const stmt = db.prepare(
        `UPDATE harness_nodes
         SET conn_state = 'active_online', error_reason = NULL, last_heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND kind = 'dsh_local' AND conn_state IN ('active_online', 'offline_pending');`
      );
      let touched = 0;
      for (const id of ids) {
        const res = stmt.run(nowMs, nowMs, id);
        touched += Number(res.changes ?? 0);
      }
      return touched;
    });
  }
  startHeartbeat(intervalMs = 15e3) {
    if (this.heartbeatTimer) return;
    const safeMs = Math.max(1e3, intervalMs);
    this.heartbeatTimer = setInterval(() => {
      try {
        this.touchHeartbeats();
      } catch {
      }
    }, safeMs);
    this.heartbeatTimer.unref?.();
  }
  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
  getDefaultNodeId() {
    const nodes = this.store.listNodes();
    const def = nodes.find((n) => n.id === DEFAULT_NODE_ID && n.connState === "active_online");
    if (def) return def.id;
    const anyLocal = nodes.find(
      (n) => n.kind === "dsh_local" && (n.connState === "active_online" || n.connState === "standby_wakeable")
    );
    if (anyLocal) return anyLocal.id;
    return null;
  }
  getDistinctReviewerNodeId(implNodeId) {
    const nodes = this.store.listNodes().filter(
      (n) => n.kind === "dsh_local" && (n.connState === "active_online" || n.connState === "standby_wakeable")
    );
    const distinct = nodes.find((n) => n.id !== implNodeId);
    if (distinct) return distinct.id;
    return nodes.find((n) => n.id === implNodeId)?.id ?? nodes[0]?.id ?? null;
  }
  syncModels() {
    if (this.syncing) {
      this.resyncPending = true;
      return this.syncing;
    }
    const runner = async () => {
      let last = [];
      do {
        this.resyncPending = false;
        last = await this.runSync();
      } while (this.resyncPending);
      return last;
    };
    this.syncing = runner().finally(() => {
      this.syncing = null;
      this.resyncPending = false;
    });
    return this.syncing;
  }
  async runSync() {
    const existingById = new Map(this.store.listNodes().map((n) => [n.id, n]));
    const upserted = [];
    let defaultSel;
    try {
      const adm = this.getAgentDefaultModel?.() ?? this.agentDefaultModel;
      defaultSel = adm?.currentSelection?.();
    } catch {
      defaultSel = void 0;
    }
    let providers = [];
    try {
      providers = await this.llm.listProviders();
    } catch (err) {
      this.logger?.warn?.("dsh-task-board: llm.listProviders() failed:", err);
    }
    const discoveredModels = [];
    for (const p of providers) {
      const providerId = p?.id || p?.provider;
      if (!providerId) continue;
      try {
        const models = await this.llm.listModels(providerId);
        for (const m of models) {
          if (!m?.id) continue;
          discoveredModels.push({
            provider: m.provider || providerId,
            id: m.id,
            name: m.name?.trim() || m.id
          });
        }
      } catch (err) {
        this.logger?.warn?.(
          `dsh-task-board: llm.listModels("${providerId}") failed:`,
          err
        );
      }
    }
    const now = Date.now();
    const nextKnownIds = /* @__PURE__ */ new Set();
    const upsertOne = (nodeId, displayName, binding) => {
      nextKnownIds.add(nodeId);
      const existing = existingById.get(nodeId);
      const node = this.store.upsertNode({
        id: nodeId,
        displayName,
        kind: "dsh_local",
        connState: "active_online",
        loadState: existing?.loadState ?? "idle",
        declaredCapabilities: existing?.declaredCapabilities.length ? existing.declaredCapabilities : DEFAULT_CAPS,
        verifiedCapabilities: existing?.verifiedCapabilities.length ? existing.verifiedCapabilities : DEFAULT_CAPS,
        maxConcurrency: existing?.maxConcurrency ?? 2,
        errorReason: null,
        lastHeartbeatAt: now
      });
      if (binding) {
        this.bindings.set(nodeId, binding);
      }
      this.knownNodeIds.add(nodeId);
      upserted.push(node);
    };
    const primaryModel = (defaultSel?.provider && defaultSel?.model ? discoveredModels.find(
      (m) => m.provider === defaultSel.provider && m.id === defaultSel.model
    ) ?? {
      provider: defaultSel.provider,
      id: defaultSel.model,
      name: defaultSel.model
    } : void 0) ?? discoveredModels[0];
    if (primaryModel) {
      upsertOne(
        DEFAULT_NODE_ID,
        `${primaryModel.name} (\u672C\u673A\u9ED8\u8BA4 DSH)`,
        { provider: primaryModel.provider, model: primaryModel.id }
      );
    } else if (providers.length > 0) {
      const firstProvider = providers[0].id || providers[0].provider || "default";
      upsertOne(DEFAULT_NODE_ID, `\u672C\u673A DSH (${firstProvider})`, null);
    }
    const extras = discoveredModels.filter(
      (m) => !primaryModel || m.provider !== primaryModel.provider || m.id !== primaryModel.id
    ).slice(0, this.maxExtraModels);
    for (const m of extras) {
      const nodeId = `dsh:${sanitizeNodeSeg(m.provider)}:${sanitizeNodeSeg(m.id)}`;
      if (nodeId === DEFAULT_NODE_ID) continue;
      upsertOne(nodeId, `${m.name} (\u672C\u673A DSH)`, { provider: m.provider, model: m.id });
    }
    this.knownNodeIds.clear();
    for (const id of nextKnownIds) this.knownNodeIds.add(id);
    return upserted;
  }
};

// src/dsh-orchestrator-helpers.ts
import { existsSync as existsSync3, mkdirSync as mkdirSync4, symlinkSync, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join4, resolve as resolve3 } from "node:path";
function extractAssistantTextFromWaitOutput(records) {
  if (!Array.isArray(records) || records.length === 0) return "";
  const ordered = [...records].reverse();
  const chunks = [];
  for (const rec of ordered) {
    const data = rec?.event?.data;
    if (!data) continue;
    const content = data.message?.content;
    if (typeof content === "string" && content.trim()) {
      chunks.push(content.trim());
      continue;
    }
    if (Array.isArray(content)) {
      const parts = [];
      for (const block of content) {
        if (typeof block === "string" && block.trim()) {
          parts.push(block.trim());
        } else if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
          const t = block.text.trim();
          if (t) parts.push(t);
        }
      }
      if (parts.length > 0) {
        chunks.push(parts.join("\n"));
        continue;
      }
    }
    if (typeof data.text === "string" && data.text.trim()) {
      chunks.push(data.text.trim());
    }
  }
  return chunks.join("\n\n").trim();
}
function parseBlindReviewVerdict(reviewText) {
  const upper = reviewText.toUpperCase();
  if (/VERDICT\s*:\s*REWORK\b/.test(upper) || /裁决\s*[:：]\s*退回/.test(reviewText)) {
    return "REWORK";
  }
  if (/VERDICT\s*:\s*PASS\b/.test(upper) || /裁决\s*[:：]\s*通过/.test(reviewText)) {
    return "PASS";
  }
  return "REWORK";
}
function buildExplorePrompt(input) {
  const history = input.recentMessages.slice(-8).map((m) => `[${m.senderKind === "human" ? "\u7528\u6237" : "AI"}] ${m.content}`).join("\n");
  return [
    "\u4F60\u6B63\u5728\u300C\u4EFB\u52A1\u770B\u677F\u300D\u6267\u884C\u53EA\u8BFB\u73B0\u72B6\u6478\u5E95\u4E0E\u9700\u6C42\u5171\u521B\u9636\u6BB5\u3002",
    "\u3010\u786C\u7EA6\u675F\u3011\u4E25\u7981\u4FEE\u6539\u3001\u521B\u5EFA\u6216\u5220\u9664\u4EFB\u4F55\u9879\u76EE\u6587\u4EF6\uFF1B\u53EA\u505A\u53EA\u8BFB\u68C0\u67E5\u3002",
    `\u9879\u76EE\uFF1A${input.projectName}\uFF08\u76EE\u5F55\uFF1A${input.projectRoot}\uFF09`,
    `\u4EFB\u52A1\u6807\u9898\uFF1A${input.task.title}`,
    input.task.summary ? `\u8865\u5145\u63CF\u8FF0\uFF1A${input.task.summary}` : "",
    history ? `
\u6700\u8FD1\u5BF9\u8BDD\u8BB0\u5F55\uFF1A
${history}` : "",
    "\n\u8BF7\u7528\u7B80\u6D01\u6E05\u6670\u7684\u5927\u767D\u8BDD\u56DE\u590D\uFF1A",
    "1. **\u73B0\u72B6**\uFF1A\u7B80\u8FF0\u76F8\u5173\u6587\u4EF6/\u5B9E\u73B0\u5F53\u524D\u72B6\u6001\uFF08\u57FA\u4E8E\u4F60\u5B9E\u9645\u8BFB\u5230\u7684\u4EE3\u7801\uFF09\u3002",
    "2. **\u53EF\u884C\u505A\u6CD5**\uFF1A\u7ED9\u51FA 2\u20133 \u79CD\u505A\u6CD5\uFF0C\u6807\u660E 1 \u79CD\u63A8\u8350\u505A\u6CD5\u4E0E\u53D6\u820D\u3002",
    "3. **\u5EFA\u8BAE\u786E\u8BA4\u5355**\uFF1A\u7528 3 \u884C\u6982\u62EC\u300C\u8981\u8FBE\u6210\u7684\u6548\u679C / \u660E\u786E\u4E0D\u505A / \u9A8C\u6536\u70B9\u300D\uFF0C\u65B9\u4FBF\u7528\u6237\u76F4\u63A5\u70B9\u786E\u8BA4\u5F00\u5DE5\u3002"
  ].filter(Boolean).join("\n");
}
function buildImplementPrompt(input) {
  const feedbackMsgs = input.recentMessages.filter((m) => m.senderKind === "human" || m.content.includes("\u76F2\u5BA1") || m.content.includes("\u9000\u56DE")).slice(-6).map((m) => `[${m.senderKind}] ${m.content}`).join("\n");
  const acceptanceText = input.task.acceptanceItems.map((item) => `- [${item.frozen ? "\u5FC5\u4FDD" : "\u5F85\u9A8C"}] ${item.label}`).join("\n");
  return [
    "\u4F60\u6B63\u5728\u300C\u4EFB\u52A1\u770B\u677F\u300D\u6267\u884C\u6B63\u5F0F\u5F00\u53D1\u9636\u6BB5\u3002",
    input.isGitWorktree ? `\u5DE5\u4F5C\u76EE\u5F55\uFF08\u4ED3\u5916\u9694\u79BB worktree\uFF0C\u653E\u5FC3\u4FEE\u6539\uFF0C\u4E0D\u8981\u52A8\u4E3B\u5206\u652F\uFF09\uFF1A${input.execCwd}` : `\u5DE5\u4F5C\u76EE\u5F55\uFF08\u975E Git \u76EE\u5F55\uFF0C\u8BF7\u8C28\u614E\u6700\u5C0F\u5316\u4FEE\u6539\uFF09\uFF1A${input.execCwd}`,
    `\u4EFB\u52A1\u6807\u9898\uFF1A${input.task.title}`,
    `\u9501\u5B9A\u9700\u6C42 (v${input.task.specVersion})\uFF1A
${input.task.lockedSpecText || input.task.summary || input.task.title}`,
    acceptanceText ? `
\u9A8C\u6536\u6E05\u5355\uFF1A
${acceptanceText}` : "",
    input.task.mustPreserveItemIds.length > 0 ? `
\u5FC5\u987B\u4FDD\u6301\u901A\u8FC7\u7684\u5DF2\u9501\u5B9A\u9879 ID\uFF1A${input.task.mustPreserveItemIds.join(", ")}` : "",
    feedbackMsgs ? `
\u8FD1\u671F\u53CD\u9988\u4E0E\u8FD4\u5DE5\u4E0A\u4E0B\u6587\uFF1A
${feedbackMsgs}` : "",
    "\n\u3010\u786C\u7EA6\u675F\u3011",
    "- \u4E25\u7981\u4FEE\u6539 vitest.config.*\u3001jest.config.*\u3001tsconfig*.json\u3001scripts/check-arch.mjs\u3001.github/workflows/ \u6216 package.json \u4E2D\u7684 scripts \u5B57\u6BB5\u3002",
    "- \u4E25\u7981\u6DFB\u52A0\u8DF3\u8FC7\u6D4B\u8BD5\u3001\u5173\u95ED\u7C7B\u578B\u68C0\u67E5\u6216\u7ED5\u8FC7\u9759\u6001\u68C0\u67E5\u4E0E Git \u94A9\u5B50\u7684\u6291\u5236\u6307\u4EE4\u6216\u53C2\u6570\u3002",
    "- \u5B8C\u6210\u540E\u8BF7\u5C3D\u91CF\u8FD0\u884C\u9879\u76EE\u76F8\u5173\u5355\u6D4B/\u6784\u5EFA\u68C0\u67E5\uFF0C\u5E76\u5728\u6700\u7EC8\u56DE\u590D\u4E2D\u5982\u5B9E\u5217\u51FA\u6539\u52A8\u6587\u4EF6\u4E0E\u6D4B\u8BD5\u7ED3\u679C\uFF08\u4E0D\u8981\u53E3\u5934\u865A\u62A5\uFF09\u3002",
    "- \u4E0D\u8981\u81EA\u884C\u6267\u884C git commit\uFF0C\u5BBF\u4E3B\u4F1A\u5728\u673A\u68B0\u68C0\u67E5\u540E\u7EDF\u4E00\u63D0\u4EA4\u5230\u9694\u79BB\u4EFB\u52A1\u5206\u652F\u3002"
  ].filter(Boolean).join("\n");
}
function buildBlindReviewPrompt(input) {
  const { packet } = input;
  const trimmedDiff = input.diffExcerpt.length > 16e3 ? `${input.diffExcerpt.slice(0, 16e3)}
... [diff truncated]` : input.diffExcerpt;
  return [
    "\u4F60\u662F\u300C\u4EFB\u52A1\u770B\u677F\u300D\u7684\u72EC\u7ACB\u76F2\u5BA1\u8282\u70B9\uFF08Fresh Context\uFF09\u3002\u4F60\u770B\u4E0D\u5230\u5F00\u53D1\u4F1A\u8BDD\u7684\u81EA\u8BC4\uFF0C\u53EA\u57FA\u4E8E\u5BA2\u89C2\u73B0\u573A\u505A\u9632\u4F5C\u5F0A\u590D\u6838\u3002",
    "\u3010\u786C\u7EA6\u675F\u3011\u4E25\u7981\u4FEE\u6539\u4EFB\u4F55\u6587\u4EF6\uFF1B\u53EA\u505A\u53EA\u8BFB\u5BA1\u67E5\u3002",
    `\u4EFB\u52A1\uFF1A${packet.taskId}\uFF08specVersion v${packet.specVersion}\uFF09`,
    `\u9501\u5B9A\u9700\u6C42\uFF1A
${packet.lockedSpecText || "\uFF08\u65E0\uFF09"}`,
    `\u673A\u68B0\u95E8\u7981\u7ED3\u8BBA\uFF1ApathPolicy=${packet.mechanicalGateSummary.pathPolicyStatus}, testBaselinePassed=${packet.mechanicalGateSummary.testBaselinePassed}`,
    `\u53D8\u66F4\u6587\u4EF6\uFF1A${packet.mechanicalGateSummary.changedPaths.join(", ") || "\uFF08\u65E0\uFF09"}`,
    `\u4EA7\u7269\u6307\u7EB9\uFF1A${packet.artifactHash || "\uFF08\u65E0\uFF09"}`,
    trimmedDiff ? `
\u5BA2\u89C2 Diff \u6458\u8981\uFF1A
\`\`\`diff
${trimmedDiff}
\`\`\`` : "",
    "\n\u8BF7\u5728\u7B2C\u4E00\u884C\u4E25\u683C\u8F93\u51FA\uFF1A`VERDICT: PASS` \u6216 `VERDICT: REWORK`",
    "\u968F\u540E\u7528\u7B80\u6D01\u5927\u767D\u8BDD\u7ED9\u51FA\uFF1A",
    "1. \u6838\u5FC3\u6539\u52A8\u4E0E\u6F5C\u5728\u98CE\u9669\uFF08\u5982\u53D1\u73B0\u660E\u663E bug\u3001\u8D8A\u754C\u6216\u8FDD\u80CC\u9700\u6C42\u5219\u5224 REWORK\uFF09\uFF1B",
    "2. \u5EFA\u8BAE\u7528\u6237\u4EBA\u5DE5\u5B9E\u6D4B\u7684 2\u20133 \u6761\u5177\u4F53\u6838\u5BF9\u9879\u3002"
  ].filter(Boolean).join("\n");
}
function escapeHtml(raw) {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}
function writeDeliveryReportHtml(input) {
  const baseHome = input.dshHome?.trim() || process.env.DSH_HOME?.trim() || resolve3(process.cwd(), ".dsh");
  const safeTask = input.task.id.replace(/[^a-zA-Z0-9._-]/g, "_");
  const docRoot = join4(baseHome, "task-board", "preview-docs", safeTask, `v${input.task.specVersion}`);
  mkdirSync4(docRoot, { recursive: true });
  const entryFile = "report.html";
  const fullPath = join4(docRoot, entryFile);
  const changedRows = input.gate.changedPaths.map((p) => `<li><code>${escapeHtml(p)}</code></li>`).join("");
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>\u4EA4\u4ED8\u9A8C\u6536\u62A5\u544A \xB7 ${escapeHtml(input.task.title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 24px; background: #f5f5f7; color: #1d1d1f; line-height: 1.55; }
  .card { max-width: 820px; margin: 0 auto 16px; background: #fff; border: 1px solid #e5e5ea; border-radius: 14px; padding: 20px; }
  h1 { margin: 0 0 8px; font-size: 20px; }
  h2 { margin: 0 0 10px; font-size: 15px; color: #3a3a3c; }
  .meta { font-size: 12px; color: #6e6e73; }
  .badge { display: inline-block; padding: 2px 10px; border-radius: 999px; font-size: 12px; background: #e6f7f5; color: #0f766e; font-weight: 600; }
  pre { white-space: pre-wrap; word-break: break-word; background: #f8f9fa; border: 1px solid #e5e5ea; border-radius: 10px; padding: 12px; font-size: 13px; }
  code { background: #f2f2f7; padding: 1px 5px; border-radius: 5px; font-size: 12px; }
</style>
</head>
<body>
  <div class="card">
    <span class="badge">v${input.task.specVersion} \xB7 \u72EC\u7ACB\u76F2\u5BA1\u5DF2\u901A\u8FC7</span>
    <h1>${escapeHtml(input.task.title)}</h1>
    <div class="meta">\u5206\u652F\uFF1A${escapeHtml(input.branchName || "\u975E Git \u76EE\u5F55")} \uFF5C \u4EA7\u7269\u6307\u7EB9\uFF1A<code>${escapeHtml((input.gate.artifactHash || "none").slice(0, 12))}</code> \uFF5C \u673A\u68B0\u95E8\u7981\uFF1A${escapeHtml(input.gate.pathPolicy.status)}</div>
  </div>
  <div class="card">
    <h2>\u9501\u5B9A\u9700\u6C42</h2>
    <pre>${escapeHtml(input.task.lockedSpecText || input.task.summary || input.task.title)}</pre>
  </div>
  <div class="card">
    <h2>\u53D8\u66F4\u6587\u4EF6\uFF08${input.gate.changedPaths.length}\uFF09</h2>
    ${changedRows ? `<ul>${changedRows}</ul>` : '<p class="meta">\u65E0\u68C0\u6D4B\u5230\u6587\u4EF6\u53D8\u66F4\u3002</p>'}
  </div>
  <div class="card">
    <h2>\u5F00\u53D1\u8282\u70B9\u6267\u884C\u6458\u8981</h2>
    <pre>${escapeHtml(input.implSummary || "\uFF08\u65E0\u6458\u8981\uFF09")}</pre>
  </div>
  <div class="card">
    <h2>\u72EC\u7ACB\u76F2\u5BA1\u610F\u89C1</h2>
    <pre>${escapeHtml(input.reviewSummary || "\uFF08\u65E0\u610F\u89C1\uFF09")}</pre>
  </div>
</body>
</html>`;
  writeFileSync2(fullPath, html, "utf8");
  return { docRoot, entryFile, fullPath };
}
function attachWorkspaceNodeModulesJunctions(repoRoot, worktreePath) {
  let count = 0;
  const linkIfNeeded = (src, dst) => {
    if (!existsSync3(src) || existsSync3(dst)) return;
    try {
      const parent = resolve3(dst, "..");
      if (!existsSync3(parent)) return;
      symlinkSync(src, dst, process.platform === "win32" ? "junction" : "dir");
      count += 1;
    } catch {
    }
  };
  linkIfNeeded(join4(repoRoot, "node_modules"), join4(worktreePath, "node_modules"));
  return count;
}

// src/dsh-orchestrator-session.ts
import { randomUUID as randomUUID2 } from "node:crypto";
import { createReadStream, existsSync as existsSync6, readFileSync as readFileSync3 } from "node:fs";

// src/store-attachments.ts
import { randomUUID } from "node:crypto";
import { existsSync as existsSync5, mkdirSync as mkdirSync6, rmSync, unlinkSync as unlinkSync4 } from "node:fs";
import { homedir as homedir5 } from "node:os";
import { join as join6, posix, resolve as resolve5 } from "node:path";

// src/worktree-manager.ts
import { existsSync as existsSync4, lstatSync as lstatSync2, mkdirSync as mkdirSync5, readdirSync as readdirSync3, rmdirSync, unlinkSync as unlinkSync3 } from "node:fs";
import { homedir as homedir4 } from "node:os";
import { isAbsolute as isAbsolute2, join as join5, relative as relative2, resolve as resolve4 } from "node:path";
var TASK_BRANCH_PREFIX = "task/";
function resolveWorktreesRoot(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join5(homedir4(), ".dsh");
  return resolve4(baseHome, "task-board", "worktrees");
}
function sanitizePathSegment(raw, label) {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new BoardDomainError("WORKTREE_BOUNDARY_VIOLATION", `${label} must be non-empty`, 400);
  }
  if (trimmed === "." || trimmed === ".." || trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\") || /[\x00-\x1f\x7f:<>|?*]/.test(trimmed)) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      `${label} contains forbidden path characters: "${trimmed}"`,
      400
    );
  }
  const safe = trimmed.replace(/\s+/g, "-").slice(0, 64);
  if (!safe || safe === "." || safe === "..") {
    throw new BoardDomainError("WORKTREE_BOUNDARY_VIOLATION", `${label} sanitized to empty`, 400);
  }
  return safe;
}
function normCmp(p) {
  return process.platform === "win32" ? p.toLowerCase() : p;
}
function assertInsideRoot(targetPath, rootPath, label) {
  const absRoot = resolveCanonicalPath(rootPath);
  const absTarget = resolveCanonicalPath(targetPath);
  const rel = relative2(normCmp(absRoot), normCmp(absTarget));
  if (!rel || rel === "." || rel.startsWith("..") || isAbsolute2(rel)) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      `${label} escapes allowed root boundary`,
      403,
      { label }
    );
  }
  return absTarget;
}
function assertInsideOrEqualRoot(targetPath, rootPath, label) {
  const absRoot = resolveCanonicalPath(rootPath);
  const absTarget = resolveCanonicalPath(targetPath);
  if (normCmp(absRoot) === normCmp(absTarget)) return absTarget;
  const rel = relative2(normCmp(absRoot), normCmp(absTarget));
  if (!rel || rel.startsWith("..") || isAbsolute2(rel)) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      `${label} escapes allowed root boundary`,
      403,
      { label }
    );
  }
  return absTarget;
}
function assertOutsideRepo(targetPath, repoRoot) {
  const absRepo = resolveCanonicalPath(repoRoot);
  const absTarget = resolveCanonicalPath(targetPath);
  const rel = relative2(normCmp(absRepo), normCmp(absTarget));
  const isInsideOrEqual = !rel || rel === "." || !rel.startsWith("..") && !isAbsolute2(rel);
  if (isInsideOrEqual) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      `Worktree path must reside outside repository`,
      403
    );
  }
}
function buildTaskBranchName(projectId, taskId, substepId) {
  const projSeg = sanitizePathSegment(projectId, "projectId");
  const taskSeg = sanitizePathSegment(taskId, "taskId");
  const leaf = substepId !== void 0 ? `${taskSeg}--${sanitizePathSegment(substepId, "substepId")}` : taskSeg;
  const branch = `${TASK_BRANCH_PREFIX}${projSeg}/${leaf}`;
  if (branch.includes("..") || branch.endsWith(".lock") || branch.includes("//")) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      `Invalid task branch name: "${branch}"`,
      400
    );
  }
  return branch;
}
function resolveTaskWorktreePath(projectId, taskId, options = {}) {
  const root = resolveWorktreesRoot(options.dshHome);
  const projSeg = sanitizePathSegment(projectId, "projectId");
  const taskSeg = sanitizePathSegment(taskId, "taskId");
  const candidate = options.substepId !== void 0 ? resolve4(root, "_substeps", projSeg, taskSeg, sanitizePathSegment(options.substepId, "substepId")) : resolve4(root, projSeg, taskSeg);
  return assertInsideRoot(candidate, root, "worktreePath");
}
function createTaskWorktree(input) {
  const repoRoot = resolve4(input.projectRoot);
  const insideRes = runGit(repoRoot, ["rev-parse", "--is-inside-work-tree"]);
  if (!insideRes.ok || insideRes.stdout.trim() !== "true") {
    throw new BoardDomainError(
      "PARALLEL_WRITE_FORBIDDEN_NON_GIT",
      `Cannot create git worktree for non-Git directory "${repoRoot}"`,
      409
    );
  }
  const baseHeadSha = readGitHeadSha(repoRoot);
  if (!baseHeadSha) {
    throw new BoardDomainError(
      "CONFLICT",
      `Repository "${repoRoot}" has no commits yet; cannot create worktree`,
      409
    );
  }
  const worktreePath = resolveTaskWorktreePath(input.projectId, input.taskId, {
    dshHome: input.dshHome,
    substepId: input.substepId
  });
  assertOutsideRepo(worktreePath, repoRoot);
  if (existsSync4(worktreePath)) {
    throw new BoardDomainError(
      "CONFLICT",
      `Worktree directory already exists: "${worktreePath}"`,
      409
    );
  }
  const branchName = buildTaskBranchName(input.projectId, input.taskId, input.substepId);
  const mainDirtyCount = countDirtyEntries(repoRoot);
  const dirtyWarning = mainDirtyCount > 0 ? `\u672A\u5305\u542B\u4E3B\u5DE5\u4F5C\u533A ${mainDirtyCount} \u4E2A\u672A\u63D0\u4EA4\u6539\u52A8` : null;
  const parentDir = resolve4(worktreePath, "..");
  mkdirSync5(parentDir, { recursive: true });
  const baseRef = input.baseRef?.trim() ? assertValidGitRef(input.baseRef, "baseRef") : "HEAD";
  assertValidGitRef(branchName, "branchName");
  const addRes = runGit(repoRoot, ["worktree", "add", "-b", branchName, worktreePath, baseRef]);
  if (!addRes.ok) {
    throw new BoardDomainError(
      "CONFLICT",
      `Failed to create worktree "${worktreePath}" on branch "${branchName}": ${addRes.stderr.trim()}`,
      409,
      { worktreePath, branchName, stderr: addRes.stderr.trim() }
    );
  }
  const resolvedHead = readGitHeadSha(worktreePath) ?? baseHeadSha;
  return {
    worktreePath,
    branchName,
    baseHeadSha: resolvedHead,
    mainDirtyCount,
    dirtyWarning
  };
}
function createSubstepWorktree(input) {
  return createTaskWorktree({
    projectRoot: input.parentWorktreePath,
    projectId: input.projectId,
    taskId: input.taskId,
    substepId: input.substepId,
    baseRef: "HEAD",
    dshHome: input.dshHome
  });
}
function collectWorktreeChangedPaths(worktreePath, baseRef) {
  const absWt = resolve4(worktreePath);
  const found = /* @__PURE__ */ new Set();
  const statusRes = runGit(absWt, ["status", "--porcelain=v1", "-uall", "-z"]);
  if (!statusRes.ok) {
    throw new BoardDomainError(
      "CONFLICT",
      `Failed to inspect worktree status at "${absWt}": ${statusRes.stderr.trim()}`,
      409
    );
  }
  for (const entry of parsePorcelainZ(statusRes.stdout)) {
    if (entry.path) found.add(entry.path);
    if (entry.origPath) found.add(entry.origPath);
  }
  if (baseRef?.trim()) {
    const safeRef = assertValidGitRef(baseRef, "baseRef");
    const diffRes = runGit(absWt, ["diff", "--name-only", "-z", `${safeRef}...HEAD`, "--"]);
    if (diffRes.ok && diffRes.stdout) {
      for (const p of diffRes.stdout.split("\0")) {
        const norm = normalizeRepoRelPath(p);
        if (norm) found.add(norm);
      }
    }
  }
  return Array.from(found).sort();
}
function assertWorktreeAllowedPaths(worktreePath, allowedPaths, baseRef) {
  const normalizedAllowed = allowedPaths.map(normalizeRepoRelPath).filter(Boolean);
  if (normalizedAllowed.length === 0) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "allowedPaths must contain at least one path or pattern",
      400
    );
  }
  for (const pat of normalizedAllowed) {
    if (isAbsolute2(pat) || pat.split("/").includes("..")) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        `allowedPaths entry escapes worktree boundary: "${pat}"`,
        403
      );
    }
  }
  const changedPaths = collectWorktreeChangedPaths(worktreePath, baseRef);
  const violations = changedPaths.filter(
    (p) => !normalizedAllowed.some((pat) => matchesAllowedPattern(p, pat))
  );
  if (violations.length > 0) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      `Worktree modified path(s) outside allowedPaths: ${violations.join(", ")}`,
      409,
      { worktreePath: resolve4(worktreePath), allowedPaths: normalizedAllowed, violations }
    );
  }
  return { ok: true, changedPaths, violations: [] };
}
function unlinkLinkOnly(linkPath) {
  if (process.platform === "win32") {
    try {
      rmdirSync(linkPath);
      return;
    } catch {
      unlinkSync3(linkPath);
      return;
    }
  }
  unlinkSync3(linkPath);
}
function detachNtfsJunctions(dirPath, rootBoundary) {
  const absDir = rootBoundary ? assertInsideRoot(dirPath, rootBoundary, "detachDir") : resolve4(dirPath);
  if (!existsSync4(absDir)) return [];
  const detached = [];
  const walk = (current) => {
    let entries;
    try {
      entries = readdirSync3(current);
    } catch {
      return;
    }
    for (const name2 of entries) {
      const child = join5(current, name2);
      let st;
      try {
        st = lstatSync2(child);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        unlinkLinkOnly(child);
        detached.push(child);
      } else if (st.isDirectory()) {
        walk(child);
      }
    }
  };
  walk(absDir);
  return detached;
}
function removeTaskWorktree(input) {
  const worktreesRoot = resolveWorktreesRoot(input.dshHome);
  const absWt = assertInsideRoot(input.worktreePath, worktreesRoot, "worktreePath");
  const repoRoot = resolve4(input.projectRoot);
  assertOutsideRepo(absWt, repoRoot);
  if (!existsSync4(absWt)) {
    runGit(repoRoot, ["worktree", "prune"]);
    return { removed: true, status: "already_absent", detachedJunctions: [] };
  }
  const detachedJunctions = detachNtfsJunctions(absWt, worktreesRoot);
  const args = ["worktree", "remove"];
  if (input.force) args.push("--force");
  args.push(absWt);
  const rmRes = runGit(repoRoot, args);
  if (!rmRes.ok) {
    const errText = rmRes.stderr.trim();
    return {
      removed: false,
      status: "cleanup_pending",
      detachedJunctions,
      error: errText || "git worktree remove failed (possible Windows file lock)"
    };
  }
  runGit(repoRoot, ["worktree", "prune"]);
  return { removed: true, status: "removed", detachedJunctions };
}

// src/store-attachments.ts
var MAX_ATTACHMENTS_PER_TASK = 20;
var MAX_ATTACHMENT_TOTAL_BYTES_PER_TASK = 50 * 1024 * 1024;
var DEFAULT_STAGED_ATTACHMENT_TTL_MS = 24 * 60 * 60 * 1e3;
function resolveAttachmentsRoot(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join6(homedir5(), ".dsh");
  return resolve5(baseHome, "task-board", "attachments");
}
function resolveTaskAttachmentsDir(taskId, dshHome) {
  const root = resolveAttachmentsRoot(dshHome);
  const safeTask = sanitizePathSegment(taskId, "taskId");
  return assertInsideRoot(resolve5(root, safeTask), root, "taskAttachmentsDir");
}
function ensureTaskAttachmentsDir(taskId, dshHome) {
  const root = resolveAttachmentsRoot(dshHome);
  mkdirSync6(root, { recursive: true });
  const dir = resolveTaskAttachmentsDir(taskId, dshHome);
  mkdirSync6(dir, { recursive: true });
  return dir;
}
function resolveAttachmentDiskPath(storedRelPath, dshHome) {
  const cleaned = storedRelPath.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("/") || cleaned.includes("\0") || cleaned.includes(":") || cleaned.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "Attachment relative path escapes attachments root",
      403
    );
  }
  const root = resolveAttachmentsRoot(dshHome);
  const segments = cleaned.split("/");
  return assertInsideRoot(resolve5(root, ...segments), root, "attachmentDiskPath");
}
function buildAttachmentRelPath(taskId, fileName) {
  const safeTask = sanitizePathSegment(taskId, "taskId");
  const safeFile = sanitizePathSegment(fileName, "attachmentFile");
  return posix.join(safeTask, safeFile);
}
function decodeAttachmentRow(row) {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    messageId: row.message_id == null ? null : String(row.message_id),
    originalName: String(row.original_name),
    storedRelPath: String(row.stored_rel_path),
    thumbRelPath: row.thumb_rel_path == null ? null : String(row.thumb_rel_path),
    mimeType: String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    width: row.width == null ? null : Number(row.width),
    height: row.height == null ? null : Number(row.height),
    sha256: String(row.sha256),
    state: String(row.state),
    createdAt: Number(row.created_at),
    expiresAt: row.expires_at == null ? null : Number(row.expires_at)
  };
}
function reserveAndInsertAttachment(store, input) {
  const maxFiles = input.maxFilesPerTask ?? MAX_ATTACHMENTS_PER_TASK;
  const maxTotalBytes = input.maxTotalBytesPerTask ?? MAX_ATTACHMENT_TOTAL_BYTES_PER_TASK;
  const stagedTtlMs = input.stagedTtlMs ?? DEFAULT_STAGED_ATTACHMENT_TTL_MS;
  const id = input.id?.trim() || `att_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare("SELECT id, project_id, stage, spec_version FROM tasks WHERE id = ?;").get(input.taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    }
    const stage = String(taskRow.stage);
    if (stage === "cancelled") {
      throw new BoardDomainError(
        "CONFLICT",
        `Cannot attach files to cancelled task "${input.taskId}"`,
        409
      );
    }
    const quotaRow = db.prepare(
      `SELECT COUNT(*) AS cnt, COALESCE(SUM(size_bytes), 0) AS total_bytes
         FROM task_attachments
         WHERE task_id = ? AND state IN ('staged', 'linked');`
    ).get(input.taskId);
    const currentCount = Number(quotaRow?.cnt ?? 0);
    const currentBytes = Number(quotaRow?.total_bytes ?? 0);
    if (currentCount + 1 > maxFiles || currentBytes + input.sizeBytes > maxTotalBytes) {
      throw new BoardDomainError(
        "ATTACHMENT_QUOTA_EXCEEDED",
        `Task "${input.taskId}" attachment quota exceeded (${currentCount}/${maxFiles} files, ${currentBytes + input.sizeBytes}/${maxTotalBytes} B)`,
        507,
        {
          taskId: input.taskId,
          currentCount,
          currentBytes,
          requestedBytes: input.sizeBytes,
          maxFiles,
          maxTotalBytes
        }
      );
    }
    const ts = now();
    const state = input.messageId ? "linked" : "staged";
    const expiresAt = state === "staged" ? ts + stagedTtlMs : null;
    db.prepare(
      `INSERT INTO task_attachments (
        id, task_id, message_id, original_name, stored_rel_path, thumb_rel_path,
        mime_type, size_bytes, width, height, sha256, state, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
    ).run(
      id,
      input.taskId,
      input.messageId ?? null,
      input.originalName,
      input.storedRelPath,
      input.thumbRelPath ?? null,
      input.mimeType,
      input.sizeBytes,
      input.width ?? null,
      input.height ?? null,
      input.sha256,
      state,
      ts,
      expiresAt
    );
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?;").run(ts, input.taskId);
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?;").run(ts, String(taskRow.project_id));
    const inserted = db.prepare("SELECT * FROM task_attachments WHERE id = ?;").get(id);
    const record = decodeAttachmentRow(inserted);
    emit({
      type: "task.attachment_added",
      projectId: String(taskRow.project_id),
      taskId: input.taskId,
      specVersion: Number(taskRow.spec_version),
      payload: { attachment: record }
    });
    return record;
  });
}
function getTaskAttachment(store, taskId, attachmentId, options = {}) {
  return store.readControl((db) => {
    const row = db.prepare("SELECT * FROM task_attachments WHERE id = ? AND task_id = ?;").get(attachmentId, taskId);
    if (!row) return null;
    const decoded = decodeAttachmentRow(row);
    if (!options.includeDeleted && decoded.state === "deleted") return null;
    return decoded;
  });
}
function listTaskAttachments(store, taskId, options = {}) {
  return store.readControl((db) => {
    const sql = options.includeDeleted ? "SELECT * FROM task_attachments WHERE task_id = ? ORDER BY created_at ASC, id ASC;" : "SELECT * FROM task_attachments WHERE task_id = ? AND state IN ('staged', 'linked') ORDER BY created_at ASC, id ASC;";
    const rows = db.prepare(sql).all(taskId);
    return rows.map(decodeAttachmentRow);
  });
}
function linkAttachmentsToMessage(store, taskId, messageId, attachmentRefs) {
  if (!attachmentRefs.length) return 0;
  return store.writeControlTx((db) => {
    let linked = 0;
    const stmt = db.prepare(
      `UPDATE task_attachments
       SET state = 'linked', message_id = ?, expires_at = NULL
       WHERE id = ? AND task_id = ? AND state = 'staged';`
    );
    for (const ref of attachmentRefs) {
      const clean = ref.trim();
      if (!clean) continue;
      const res = stmt.run(messageId, clean, taskId);
      linked += Number(res.changes ?? 0);
    }
    return linked;
  });
}
function resolveMessageAttachments(store, taskId, rawAttachments) {
  if (!rawAttachments.length) return [];
  const byId = /* @__PURE__ */ new Map();
  for (const att of listTaskAttachments(store, taskId)) {
    byId.set(att.id, att);
  }
  return rawAttachments.map((entry) => {
    const found = byId.get(entry);
    return found ? { kind: "attachment", id: found.id, attachment: found } : { kind: "legacy", name: entry };
  });
}
function safeUnlinkAttachmentFiles(record, dshHome) {
  const rels = [record.storedRelPath, record.thumbRelPath].filter(
    (v) => typeof v === "string" && v.length > 0
  );
  for (const rel of new Set(rels)) {
    try {
      const abs = resolveAttachmentDiskPath(rel, dshHome);
      if (existsSync5(abs)) unlinkSync4(abs);
    } catch {
    }
  }
}
function deleteStagedAttachment(store, taskId, attachmentId, dshHome) {
  const deleted = store.writeControlTx((db, emit) => {
    const taskRow = db.prepare("SELECT id, project_id, stage, spec_version FROM tasks WHERE id = ?;").get(taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${taskId}" not found`, 404);
    }
    if (String(taskRow.stage) === "done") {
      throw new BoardDomainError("CONFLICT", "Cannot delete attachments on completed task history", 409);
    }
    const row = db.prepare("SELECT * FROM task_attachments WHERE id = ? AND task_id = ?;").get(attachmentId, taskId);
    if (!row) {
      throw new BoardDomainError("ATTACHMENT_NOT_FOUND", `Attachment "${attachmentId}" not found`, 404);
    }
    const existing = decodeAttachmentRow(row);
    if (existing.state === "deleted") {
      throw new BoardDomainError("ATTACHMENT_NOT_FOUND", `Attachment "${attachmentId}" not found`, 404);
    }
    if (existing.state !== "staged") {
      throw new BoardDomainError("CONFLICT", "Only staged attachments can be deleted directly", 409);
    }
    db.prepare("UPDATE task_attachments SET state = 'deleted', expires_at = NULL WHERE id = ?;").run(
      existing.id
    );
    const updated = { ...existing, state: "deleted", expiresAt: null };
    emit({
      type: "task.attachment_deleted",
      projectId: String(taskRow.project_id),
      taskId,
      specVersion: Number(taskRow.spec_version),
      payload: { attachmentId: existing.id, reason: "staged_removed" }
    });
    return updated;
  });
  safeUnlinkAttachmentFiles(deleted, dshHome);
  return deleted;
}
function cleanupCancelledTaskAttachments(store, taskId, dshHome) {
  const { skipped, records } = store.writeControlTx((db, emit) => {
    const taskRow = db.prepare("SELECT id, project_id, stage, spec_version FROM tasks WHERE id = ?;").get(taskId);
    if (!taskRow || String(taskRow.stage) !== "cancelled") {
      return { skipped: true, records: [] };
    }
    const rows = db.prepare("SELECT * FROM task_attachments WHERE task_id = ? AND state != 'deleted';").all(taskId);
    const decoded = rows.map(decodeAttachmentRow);
    if (decoded.length > 0) {
      db.prepare("UPDATE task_attachments SET state = 'deleted', expires_at = NULL WHERE task_id = ?;").run(
        taskId
      );
      emit({
        type: "task.attachment_deleted",
        projectId: String(taskRow.project_id),
        taskId,
        specVersion: Number(taskRow.spec_version),
        payload: { count: decoded.length, reason: "task_cancelled" }
      });
    }
    return { skipped: false, records: decoded };
  });
  if (skipped) {
    return { skipped: true, deletedCount: 0, detachedJunctions: [] };
  }
  let detachedJunctions = [];
  try {
    const root = resolveAttachmentsRoot(dshHome);
    const taskDir = resolveTaskAttachmentsDir(taskId, dshHome);
    if (existsSync5(taskDir)) {
      detachedJunctions = detachNtfsJunctions(taskDir, root);
      rmSync(taskDir, { recursive: true, force: true });
    }
  } catch {
    for (const rec of records) safeUnlinkAttachmentFiles(rec, dshHome);
  }
  return { skipped: false, deletedCount: records.length, detachedJunctions };
}
function cleanupExpiredStagedAttachments(store, options = {}) {
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1e3));
  const expired = store.writeControlTx((db, emit, now) => {
    const cutoff = options.nowMs ?? now();
    const rows = db.prepare(
      `SELECT a.*, t.project_id, t.spec_version, t.stage
         FROM task_attachments a
         INNER JOIN tasks t ON t.id = a.task_id
         WHERE a.state = 'staged' AND a.expires_at IS NOT NULL AND a.expires_at <= ?
           AND t.stage != 'done'
         ORDER BY a.expires_at ASC
         LIMIT ?;`
    ).all(cutoff, limit);
    const records = [];
    const markDel = db.prepare(
      "UPDATE task_attachments SET state = 'deleted', expires_at = NULL WHERE id = ? AND state = 'staged';"
    );
    for (const row of rows) {
      const rec = decodeAttachmentRow(row);
      const res = markDel.run(rec.id);
      if (Number(res.changes ?? 0) === 1) {
        records.push(rec);
        emit({
          type: "task.attachment_deleted",
          projectId: String(row.project_id),
          taskId: rec.taskId,
          specVersion: Number(row.spec_version),
          payload: { attachmentId: rec.id, reason: "staged_expired" }
        });
      }
    }
    return records;
  });
  for (const rec of expired) {
    safeUnlinkAttachmentFiles(rec, options.dshHome);
  }
  return { deletedIds: expired.map((r) => r.id) };
}

// src/dsh-orchestrator-session.ts
var MAX_PROMOTED_ATTACHMENTS = 10;
var MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024;
var MAX_INLINE_TEXT_BYTES = 16 * 1024;
function safeCancelOrchestratorSession(sc, sessionId) {
  if (!sessionId || typeof sc.cancel !== "function") return;
  void Promise.resolve().then(() => sc.cancel?.({ sessionId })).catch(() => {
  });
}
async function pickOrchestratorNodeId(deps) {
  const { store, discovery, task, role, forbidNodeId } = deps;
  if (role === "review") {
    if (task.reviewerNodeId && task.reviewerNodeId !== forbidNodeId) {
      const node = store.getNode(task.reviewerNodeId);
      if (node && node.connState === "active_online") return node.id;
    }
    if (discovery) {
      return discovery.getDistinctReviewerNodeId(forbidNodeId ?? "");
    }
  }
  if (task.assignedNodeId && task.assignedNodeId !== forbidNodeId) {
    const assigned = store.getNode(task.assignedNodeId);
    if (assigned && assigned.connState === "active_online") return assigned.id;
  }
  if (discovery) {
    const def = discovery.getDefaultNodeId();
    if (def) return def;
    await discovery.syncModels().catch(() => {
    });
    return discovery.getDefaultNodeId();
  }
  const online = store.listNodes().find((n) => n.kind === "dsh_local" && n.connState === "active_online");
  return online?.id ?? null;
}
async function ensureSessionModelAndTitle(deps) {
  if (deps.nodeId !== "dsh:default") {
    const binding = deps.discovery?.getModelBinding(deps.nodeId);
    if (binding && typeof deps.sc.selectModel === "function") {
      try {
        await deps.sc.selectModel(
          { sessionId: deps.sessionId, provider: binding.provider, model: binding.model },
          deps.signal
        );
      } catch (err) {
        deps.logger?.warn?.(`dsh-task-board: selectModel failed for ${deps.nodeId}:`, err);
      }
    }
  }
  if (typeof deps.sc.rename === "function") {
    try {
      await deps.sc.rename({ sessionId: deps.sessionId, title: deps.title }, deps.signal);
    } catch {
    }
  }
}
async function createRealOrchestratorSession(deps) {
  let workspaceId;
  if (deps.attachWorkspaceName) {
    if (typeof deps.workspaceRegistry?.findByMainDirectory === "function") {
      try {
        const existing = await deps.workspaceRegistry.findByMainDirectory(deps.cwd);
        workspaceId = existing?.[0]?.id;
      } catch {
        workspaceId = void 0;
      }
    }
    if (!workspaceId && typeof deps.workspaceRegistry?.create === "function") {
      try {
        const ws = await deps.workspaceRegistry.create(deps.cwd, deps.attachWorkspaceName);
        workspaceId = ws?.id;
      } catch {
        workspaceId = void 0;
      }
    }
  }
  const created = await deps.sc.create(
    workspaceId ? { workspaceId } : { cwd: deps.cwd },
    deps.signal
  );
  await ensureSessionModelAndTitle({
    sc: deps.sc,
    discovery: deps.discovery,
    sessionId: created.sessionId,
    nodeId: deps.nodeId,
    title: deps.title,
    signal: deps.signal,
    logger: deps.logger
  });
  return created.sessionId;
}
function extractReceiptId(raw) {
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object" && typeof raw.receiptId === "string" && raw.receiptId.trim()) {
    return raw.receiptId.trim();
  }
  return null;
}
function formatReadOnlyImageFallback(att, diskPath) {
  const dims = att.width && att.height ? `, ${att.width}x${att.height}` : "";
  return `[\u53EA\u8BFB\u9644\u4EF6\u53E5\u67C4] ${att.originalName} (id=${att.id}, mime=${att.mimeType}${dims}, size=${att.sizeBytes}B, path=${diskPath}) \u2014 \u5F53\u524D\u6A21\u578B\u4E0D\u652F\u6301\u56FE\u50CF\u8F93\u5165\uFF0C\u5DF2\u81EA\u52A8\u964D\u7EA7\u4E3A\u53EA\u8BFB\u6587\u4EF6\u8BF4\u660E\u3002`;
}
async function promoteTaskAttachmentsToPromptParts(input) {
  const attachments = listTaskAttachments(input.store, input.taskId).slice(0, MAX_PROMOTED_ATTACHMENTS);
  if (attachments.length === 0) {
    return { parts: [], degradedParts: [], hasImageParts: false };
  }
  const parts = [];
  const degradedParts = [];
  let hasImageParts = false;
  for (const att of attachments) {
    let diskPath;
    try {
      diskPath = resolveAttachmentDiskPath(att.storedRelPath, input.dshHome);
    } catch {
      continue;
    }
    if (!existsSync6(diskPath)) continue;
    if (att.mimeType.startsWith("image/")) {
      const fallbackNote = {
        type: "text",
        text: formatReadOnlyImageFallback(att, diskPath)
      };
      let promoted = false;
      if (typeof input.fileUploads?.uploadImageStream === "function") {
        try {
          const uploaded = await input.fileUploads.uploadImageStream(
            {
              sessionId: input.sessionId,
              stream: createReadStream(diskPath),
              filename: att.originalName,
              mimeType: att.mimeType,
              sizeBytes: att.sizeBytes
            },
            input.signal
          );
          const receiptId = extractReceiptId(uploaded);
          if (receiptId) {
            parts.push({
              type: "file",
              receiptId,
              name: att.originalName,
              mimeType: att.mimeType
            });
            hasImageParts = true;
            promoted = true;
          }
        } catch (err) {
          input.logger?.warn?.("dsh-task-board: uploadImageStream failed, falling back inline:", err);
        }
      }
      if (!promoted) {
        if (att.sizeBytes <= MAX_INLINE_IMAGE_BYTES) {
          const data = readFileSync3(diskPath).toString("base64");
          parts.push({ type: "image", data, mimeType: att.mimeType });
          hasImageParts = true;
        } else {
          parts.push(fallbackNote);
        }
      }
      degradedParts.push(fallbackNote);
      continue;
    }
    if (att.mimeType === "text/plain") {
      let promoted = false;
      if (typeof input.fileUploads?.uploadStream === "function") {
        try {
          const uploaded = await input.fileUploads.uploadStream(
            {
              sessionId: input.sessionId,
              stream: createReadStream(diskPath),
              filename: att.originalName,
              mimeType: att.mimeType,
              sizeBytes: att.sizeBytes
            },
            input.signal
          );
          const receiptId = extractReceiptId(uploaded);
          if (receiptId) {
            const filePart = {
              type: "file",
              receiptId,
              name: att.originalName,
              mimeType: att.mimeType
            };
            parts.push(filePart);
            degradedParts.push(filePart);
            promoted = true;
          }
        } catch (err) {
          input.logger?.warn?.("dsh-task-board: uploadStream failed, falling back inline text:", err);
        }
      }
      if (!promoted) {
        const raw = readFileSync3(diskPath);
        const truncated = raw.length > MAX_INLINE_TEXT_BYTES;
        const body = raw.subarray(0, MAX_INLINE_TEXT_BYTES).toString("utf8");
        const textPart = {
          type: "text",
          text: `[\u9644\u4EF6: ${att.originalName} (${att.sizeBytes} B${truncated ? ", \u5DF2\u622A\u65AD\u81F3 16 KiB" : ""})]
${body}`
        };
        parts.push(textPart);
        degradedParts.push(textPart);
      }
    }
  }
  return { parts, degradedParts, hasImageParts };
}
function isModelImagesUnsupportedError(err) {
  if (!err) return false;
  if (typeof err === "object" && "code" in err && String(err.code) === "MODEL_DOES_NOT_SUPPORT_IMAGES") {
    return true;
  }
  const msg = err instanceof Error ? err.message : String(err);
  return /MODEL_DOES_NOT_SUPPORT_IMAGES/i.test(msg);
}
async function runOrchestratorTurn(deps) {
  const baseTextPart = { type: "text", text: deps.promptText };
  const initialContent = deps.promoted && deps.promoted.parts.length > 0 ? [baseTextPart, ...deps.promoted.parts] : [baseTextPart];
  let imageDegraded = false;
  let promptRes;
  try {
    promptRes = await deps.sc.prompt(
      {
        sessionId: deps.sessionId,
        requestId: `tb_${randomUUID2().slice(0, 12)}`,
        content: initialContent,
        mode: "queue"
      },
      deps.signal
    );
  } catch (err) {
    if (deps.promoted?.hasImageParts && isModelImagesUnsupportedError(err)) {
      deps.logger?.warn?.(
        "dsh-task-board: model rejected images (MODEL_DOES_NOT_SUPPORT_IMAGES), retrying with read-only file handles"
      );
      imageDegraded = true;
      const fallbackContent = [baseTextPart, ...deps.promoted.degradedParts];
      promptRes = await deps.sc.prompt(
        {
          sessionId: deps.sessionId,
          requestId: `tb_${randomUUID2().slice(0, 12)}`,
          content: fallbackContent,
          mode: "queue"
        },
        deps.signal
      );
    } else {
      throw err;
    }
  }
  if (promptRes && promptRes.accepted === false) {
    throw new Error("DSH session rejected prompt");
  }
  const waited = await deps.sc.wait(
    {
      sessionId: deps.sessionId,
      afterSeq: deps.afterSeq,
      timeoutMs: deps.turnTimeoutMs,
      maxMessages: 24
    },
    deps.signal
  );
  if (waited.reason === "timeout" || waited.state?.running === true) {
    throw new Error(`DSH turn incomplete: reason=${waited.reason}`);
  }
  const text = extractAssistantTextFromWaitOutput(waited.output?.records);
  const cursor = typeof waited.state?.cursor === "number" ? waited.state.cursor : deps.afterSeq;
  return { text, cursor, reason: waited.reason, imageDegraded };
}

// src/dsh-orchestrator-verify.ts
import { existsSync as existsSync8 } from "node:fs";

// src/mechanical-gate.ts
import { createHash as createHash2 } from "node:crypto";
import { existsSync as existsSync7, lstatSync as lstatSync3, readdirSync as readdirSync4, readFileSync as readFileSync4 } from "node:fs";
import { isAbsolute as isAbsolute3, join as join7, relative as relative3, resolve as resolve6 } from "node:path";
var MAX_HASH_FILE_BYTES = 16 * 1024 * 1024;
var MAX_ANTICHEAT_SCAN_BYTES = 1 * 1024 * 1024;
var HARD_BLOCK_PATTERNS = [
  { test: (p) => p === ".git" || p.startsWith(".git/"), reason: "Git internal metadata is forbidden" },
  {
    test: (p) => p === ".githooks" || p.startsWith(".githooks/"),
    reason: "Git hooks are protected verification infrastructure"
  },
  {
    test: (p) => p === ".devflow/config.json",
    reason: "Architecture boundary config (.devflow/config.json) is protected"
  },
  {
    test: (p) => p === "tests/contracts" || p.startsWith("tests/contracts/"),
    reason: "Frozen contract test suite (tests/contracts/) is immutable to AI edits"
  },
  {
    test: (p) => p.startsWith("archive/") || p.startsWith(".devflow/archive/") || p.startsWith(".dsh-task-board/"),
    reason: "Archive and board state paths are immutable to AI edits"
  },
  {
    test: (p) => /(?:^|\/)(?:vitest|jest)\.config\.[^/]+$/i.test(p),
    reason: "Test runner configuration is protected verification infrastructure"
  },
  {
    test: (p) => /(?:^|\/)tsconfig[^/]*\.json$/i.test(p),
    reason: "TypeScript compiler config is protected verification infrastructure"
  },
  {
    test: (p) => p === "scripts" || p.startsWith("scripts/"),
    reason: "Root verification & delivery scripts (scripts/**) are protected"
  },
  {
    test: (p) => p === "scripts/build.mjs" || p.endsWith("/scripts/build.mjs"),
    reason: "Plugin/package build script (**/scripts/build.mjs) is protected"
  },
  {
    test: (p) => p === "scripts/check-arch.mjs" || p.endsWith("/scripts/check-arch.mjs"),
    reason: "Architecture boundary gate script is protected"
  },
  {
    test: (p) => p.startsWith(".github/workflows/"),
    reason: "CI workflow definitions are protected verification infrastructure"
  }
];
var NEEDS_ACK_PATTERNS = [
  {
    test: (p) => p === "docs/architecture.md" || p === "docs/SPEC.md" || p === "docs/interfaces.md" || p === "AGENTS.md" || p.endsWith("/AGENTS.md"),
    reason: "Protected architecture/spec documentation requires explicit human acknowledgment"
  }
];
function stableStringify(val) {
  if (val === null || typeof val !== "object") return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(stableStringify).join(",")}]`;
  const entries = Object.entries(val).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
}
function didPackageScriptsChange(beforeRaw, afterRaw) {
  const parseScripts = (raw) => {
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed.scripts ?? null : null;
    } catch {
      return "__INVALID_JSON__";
    }
  };
  return stableStringify(parseScripts(beforeRaw)) !== stableStringify(parseScripts(afterRaw));
}
function evaluatePathPolicy(changedPaths, options = {}) {
  const findings = [];
  const seen = /* @__PURE__ */ new Set();
  for (const rawPath of changedPaths) {
    const p = normalizeRepoRelPath(rawPath);
    if (!p || seen.has(p)) continue;
    seen.add(p);
    let matched = false;
    for (const rule of HARD_BLOCK_PATTERNS) {
      if (rule.test(p)) {
        findings.push({ path: p, tier: "hard_blocked", reason: rule.reason });
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (options.extraHardBlock?.some((fn) => fn(p))) {
      findings.push({
        path: p,
        tier: "hard_blocked",
        reason: "Path matched custom hard-blocked policy rule"
      });
      continue;
    }
    if (p === "package.json" || p.endsWith("/package.json")) {
      const cmp = options.packageJsonComparisons?.[p];
      if (cmp) {
        if (didPackageScriptsChange(cmp.before, cmp.after)) {
          findings.push({
            path: p,
            tier: "hard_blocked",
            reason: "package.json scripts modification is forbidden to AI edits"
          });
          continue;
        }
      } else {
        findings.push({
          path: p,
          tier: options.strictUnverifiedPackageJson ? "hard_blocked" : "needs_human_ack",
          reason: "package.json modified without baseline scripts comparison"
        });
        continue;
      }
    }
    for (const rule of NEEDS_ACK_PATTERNS) {
      if (rule.test(p)) {
        findings.push({ path: p, tier: "needs_human_ack", reason: rule.reason });
        matched = true;
        break;
      }
    }
    if (matched) continue;
    if (options.extraNeedsAck?.some((fn) => fn(p))) {
      findings.push({
        path: p,
        tier: "needs_human_ack",
        reason: "Path matched custom needs_human_ack rule"
      });
      continue;
    }
    findings.push({ path: p, tier: "allowed", reason: "Allowed modification path" });
  }
  const hardBlocked = findings.filter((f) => f.tier === "hard_blocked");
  const needsHumanAck = findings.filter((f) => f.tier === "needs_human_ack");
  const status = hardBlocked.length > 0 ? "blocked" : needsHumanAck.length > 0 ? "needs_human_ack" : "passed";
  return { status, findings, hardBlocked, needsHumanAck };
}
var ANTI_CHEAT_ADDED_LINE_RULES = [
  { re: /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\s*\(/, label: "added_test_skip_or_only" },
  { re: /\bx(?:it|test|describe)\s*\(/, label: "added_disabled_test_alias" },
  { re: /@ts-(?:ignore|expect-error|nocheck)\b/, label: "added_ts_suppression" },
  { re: /\beslint-disable\b/, label: "added_eslint_disable" },
  { re: /\bnoqa\b/i, label: "added_noqa_suppression" },
  { re: /--no-verify\b/, label: "added_no_verify_flag" }
];
function scanAntiCheatAddedLines(addedDiffText) {
  const violations = [];
  if (!addedDiffText) return violations;
  const lines = addedDiffText.split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith("+") || line.startsWith("+++ ")) continue;
    const content = line.slice(1);
    for (const rule of ANTI_CHEAT_ADDED_LINE_RULES) {
      if (rule.re.test(content)) {
        violations.push(`${rule.label}: "${content.trim().slice(0, 120)}"`);
      }
    }
  }
  return violations;
}
function scanUntrackedFilesAntiCheat(worktreePath) {
  const absWt = resolve6(worktreePath);
  const untrackedRes = runGit(absWt, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (!untrackedRes.ok || !untrackedRes.stdout) return [];
  const violations = [];
  const files = untrackedRes.stdout.split("\0").map(normalizeRepoRelPath).filter(Boolean).sort();
  for (const rel of files) {
    let full;
    try {
      full = assertInsideRoot(join7(absWt, rel), absWt, "untrackedFile");
    } catch {
      continue;
    }
    if (!existsSync7(full)) continue;
    let st;
    try {
      st = lstatSync3(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_ANTICHEAT_SCAN_BYTES) continue;
    let buf;
    try {
      buf = readFileSync4(full);
    } catch {
      continue;
    }
    if (buf.includes(0)) continue;
    const lines = buf.toString("utf8").split(/\r?\n/);
    for (const content of lines) {
      for (const rule of ANTI_CHEAT_ADDED_LINE_RULES) {
        if (rule.re.test(content)) {
          violations.push(`${rule.label} (${rel}): "${content.trim().slice(0, 120)}"`);
        }
      }
    }
  }
  return violations;
}
function evaluateTestBaseline(baseline, current, addedDiffText) {
  const violations = [];
  if (current.failed !== 0) {
    violations.push(`tests_failed: expected 0 failed tests, got ${current.failed}`);
  }
  if (current.passed < baseline.passed) {
    violations.push(
      `passed_decreased: passed count dropped from baseline ${baseline.passed} to ${current.passed}`
    );
  }
  if (current.skipped > baseline.skipped) {
    violations.push(
      `skipped_increased: skipped count rose from baseline ${baseline.skipped} to ${current.skipped}`
    );
  }
  if (addedDiffText) {
    violations.push(...scanAntiCheatAddedLines(addedDiffText));
  }
  return {
    passed: violations.length === 0,
    violations,
    baseline,
    current
  };
}
var ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
function normalizeFailureFingerprint(rawLog) {
  return rawLog.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n").replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TS>").replace(/\b\d{2}:\d{2}:\d{2}(?:\.\d+)?\b/g, "<TIME>").replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<UUID>").replace(/\b(?:pid|PID)[=: ]+\d+\b/g, "pid=<PID>").replace(/\b(127\.0\.0\.1|localhost|0\.0\.0\.0):\d+\b/gi, "$1:<PORT>").replace(/\b(?:port|PORT)[=: ]+\d+\b/g, "port=<PORT>").replace(/\b(?:Duration|Time)\s*[:=]?\s*\d+(?:\.\d+)?\s*(?:ms|s|m)\b/gi, "<DURATION>").replace(/\(\s*\d+(?:\.\d+)?\s*(?:ms|s)\s*\)/gi, "(<DURATION>)").replace(/\b\d+(?:\.\d+)?\s*ms\b/gi, "<DURATION>").replace(/\b0x[0-9a-f]{6,}\b/gi, "<ADDR>").replace(/(?:dsh-task-board-[a-z0-9-]+|tmp-[a-z0-9]+)/gi, "<TMPDIR>").replace(/\s+/g, " ").trim();
}
function hashFailureFingerprint(rawLog) {
  return createHash2("sha256").update(normalizeFailureFingerprint(rawLog), "utf8").digest("hex").slice(0, 24);
}
function evaluateCircuitBreaker(prev, attempt) {
  const maxSameRootCause = attempt.maxSameRootCause ?? 2;
  const maxTotalRework = attempt.maxTotalRework ?? 3;
  const fingerprint = hashFailureFingerprint(attempt.rawFailureLog);
  const reworkCount = prev.reworkCount + 1;
  const sameRootCauseStreak = prev.lastFailureFingerprint === fingerprint ? prev.sameRootCauseStreak + 1 : 1;
  const fingerprintHistory = [...prev.fingerprintHistory, fingerprint];
  let reason = null;
  if (prev.lastDiffHash && attempt.diffHash && prev.lastDiffHash === attempt.diffHash) {
    reason = "no_code_change";
  } else if (prev.fingerprintHistory.length >= 2 && prev.lastFailureFingerprint !== fingerprint && prev.fingerprintHistory.includes(fingerprint)) {
    reason = "oscillation";
  } else if (sameRootCauseStreak >= maxSameRootCause) {
    reason = "same_root_cause_limit";
  } else if (reworkCount >= maxTotalRework) {
    reason = "total_rework_limit";
  }
  return {
    tripped: reason !== null,
    reason,
    fingerprint,
    reworkCount,
    sameRootCauseStreak,
    fingerprintHistory
  };
}
function hashFileOrDir(hasher, worktreeRoot, absTarget) {
  const st = lstatSync3(absTarget);
  if (st.isSymbolicLink()) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "Artifact path must not traverse symlink/junction",
      403
    );
  }
  if (st.isFile()) {
    if (st.size > MAX_HASH_FILE_BYTES) {
      throw new BoardDomainError(
        "GATE_VIOLATION",
        `Artifact file exceeds ${MAX_HASH_FILE_BYTES} byte hash limit`,
        413
      );
    }
    const rel = normalizeRepoRelPath(relative3(worktreeRoot, absTarget));
    const bytes = readFileSync4(absTarget);
    hasher.update(`FILE:${rel}:${bytes.byteLength}
`);
    hasher.update(bytes);
    hasher.update("\n");
    return;
  }
  if (st.isDirectory()) {
    const names = readdirSync4(absTarget).sort((a, b) => a.localeCompare(b));
    for (const name2 of names) {
      hashFileOrDir(hasher, worktreeRoot, join7(absTarget, name2));
    }
  }
}
function computeFrozenContractsHash(repoRoot) {
  const absRoot = resolve6(repoRoot);
  const targets = ["tests/contracts", "scripts/check-arch.mjs", ".devflow/config.json", ".githooks"];
  const files = [];
  const walk = (absTarget) => {
    if (!existsSync7(absTarget)) return;
    let st;
    try {
      st = lstatSync3(absTarget);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      if (st.size > MAX_HASH_FILE_BYTES) return;
      const rel = normalizeRepoRelPath(relative3(absRoot, absTarget));
      const sha256 = createHash2("sha256").update(readFileSync4(absTarget)).digest("hex");
      files.push({ path: rel, sha256 });
      return;
    }
    if (st.isDirectory()) {
      const entries = readdirSync4(absTarget).sort((a, b) => a.localeCompare(b));
      for (const name2 of entries) {
        walk(join7(absTarget, name2));
      }
    }
  };
  for (const relTarget of targets) {
    walk(join7(absRoot, relTarget));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const rootHasher = createHash2("sha256");
  for (const f of files) {
    rootHasher.update(`${f.path}:${f.sha256}
`);
  }
  return { rootSha256: rootHasher.digest("hex"), files };
}
function computeWorktreeArtifactHash(worktreePath, artifactPaths = [], options = {}) {
  const absWt = resolve6(worktreePath);
  const hasher = createHash2("sha256");
  if (options.baseHeadSha?.trim()) {
    hasher.update("TARGET_BASE_SHA\n");
    hasher.update(options.baseHeadSha.trim(), "utf8");
    hasher.update("\n");
  } else if (options.targetBaseRef?.trim()) {
    const safeTarget = assertValidGitRef(options.targetBaseRef, "targetBaseRef");
    const baseRes = runGit(absWt, ["rev-parse", safeTarget]);
    if (baseRes.ok && baseRes.stdout.trim()) {
      hasher.update("TARGET_BASE_SHA\n");
      hasher.update(baseRes.stdout.trim(), "utf8");
      hasher.update("\n");
    }
  }
  const headRes = runGit(absWt, ["rev-parse", "HEAD"]);
  if (headRes.ok && headRes.stdout.trim()) {
    hasher.update("HEAD_SHA\n");
    hasher.update(headRes.stdout.trim(), "utf8");
    hasher.update("\n");
  }
  const diffRes = runGit(absWt, ["diff", "HEAD", "--binary"]);
  if (!diffRes.ok) {
    throw new BoardDomainError(
      "CONFLICT",
      `Failed to compute git diff HEAD for artifact hash: ${diffRes.stderr.trim()}`,
      409
    );
  }
  hasher.update("DIFF_HEAD_BINARY\n");
  hasher.update(diffRes.stdout, "utf8");
  hasher.update("\n");
  const untrackedRes = runGit(absWt, ["ls-files", "--others", "--exclude-standard", "-z"]);
  if (untrackedRes.ok && untrackedRes.stdout) {
    const untracked = untrackedRes.stdout.split("\0").map(normalizeRepoRelPath).filter(Boolean).sort();
    hasher.update("UNTRACKED\n");
    for (const rel of untracked) {
      const full = assertInsideRoot(join7(absWt, rel), absWt, "untrackedFile");
      if (existsSync7(full)) {
        hashFileOrDir(hasher, absWt, full);
      }
    }
  }
  if (artifactPaths.length > 0) {
    hasher.update("EXPLICIT_ARTIFACTS\n");
    for (const rawArt of [...artifactPaths].map(normalizeRepoRelPath).filter(Boolean).sort()) {
      if (isAbsolute3(rawArt) || rawArt.split("/").includes("..")) {
        throw new BoardDomainError(
          "WORKTREE_BOUNDARY_VIOLATION",
          `artifactPath escapes worktree: "${rawArt}"`,
          403
        );
      }
      const full = assertInsideRoot(join7(absWt, rawArt), absWt, "artifactPath");
      if (existsSync7(full)) {
        hashFileOrDir(hasher, absWt, full);
      } else {
        hasher.update(`MISSING:${rawArt}
`);
      }
    }
  }
  return hasher.digest("hex");
}
function runMechanicalGate(input) {
  let changedPaths = input.changedPaths ? [...input.changedPaths] : [];
  let addedDiffText = input.addedDiffText;
  let pkgComparisons = {
    ...input.packageJsonComparisons ?? {}
  };
  let artifactHash = null;
  const untrackedAntiCheat = [];
  const allowedPathViolations = [];
  if (input.worktreePath) {
    const absWt = resolve6(input.worktreePath);
    const baseRef = input.baseRef?.trim() ? assertValidGitRef(input.baseRef, "baseRef") : void 0;
    if (!input.changedPaths) {
      changedPaths = collectWorktreeChangedPaths(absWt, baseRef);
    }
    if (input.allowedPaths && input.allowedPaths.length > 0) {
      try {
        assertWorktreeAllowedPaths(absWt, input.allowedPaths, baseRef);
      } catch (err) {
        if (err instanceof BoardDomainError && err.code === "WORKTREE_BOUNDARY_VIOLATION") {
          allowedPathViolations.push(err.message);
        } else {
          throw err;
        }
      }
    }
    if (addedDiffText === void 0) {
      const diffRes = runGit(absWt, baseRef ? ["diff", baseRef, "--"] : ["diff", "HEAD", "--"]);
      addedDiffText = diffRes.ok ? diffRes.stdout : "";
    }
    untrackedAntiCheat.push(...scanUntrackedFilesAntiCheat(absWt));
    for (const rel of changedPaths) {
      if ((rel === "package.json" || rel.endsWith("/package.json")) && !pkgComparisons[rel]) {
        const refForBase = baseRef ?? "HEAD";
        const beforeRes = runGit(absWt, ["show", `${refForBase}:${rel}`]);
        const full = resolve6(absWt, rel);
        const after = existsSync7(full) ? readFileSync4(full, "utf8") : null;
        pkgComparisons[rel] = {
          before: beforeRes.ok ? beforeRes.stdout : null,
          after
        };
      }
    }
    artifactHash = computeWorktreeArtifactHash(absWt, input.artifactPaths, {
      targetBaseRef: input.targetBaseRef
    });
  }
  const pathPolicy = evaluatePathPolicy(changedPaths, {
    packageJsonComparisons: pkgComparisons
  });
  const diffAntiCheat = addedDiffText ? scanAntiCheatAddedLines(addedDiffText) : [];
  const antiCheatViolations = [...diffAntiCheat, ...untrackedAntiCheat];
  const testBaseline = input.baseline && input.currentTests ? evaluateTestBaseline(input.baseline, input.currentTests, addedDiffText) : null;
  const seenViolations = /* @__PURE__ */ new Set();
  const violations = [];
  const pushUnique = (v) => {
    if (!seenViolations.has(v)) {
      seenViolations.add(v);
      violations.push(v);
    }
  };
  for (const f of pathPolicy.hardBlocked) {
    pushUnique(`hard_blocked:${f.path} (${f.reason})`);
  }
  for (const v of allowedPathViolations) pushUnique(v);
  for (const v of testBaseline?.violations ?? []) pushUnique(v);
  for (const v of antiCheatViolations) pushUnique(v);
  const passed = pathPolicy.status === "passed" && allowedPathViolations.length === 0 && antiCheatViolations.length === 0 && (testBaseline === null || testBaseline.passed);
  return {
    passed,
    pathPolicy,
    testBaseline,
    antiCheatViolations,
    artifactHash,
    changedPaths,
    violations
  };
}
function buildBlindReviewPacket(input) {
  const hostScreenshots = (input.screenshots ?? []).filter(
    (shot) => shot.producer === "host_probe"
  );
  return {
    taskId: input.task.id,
    projectId: input.task.projectId,
    specVersion: input.task.specVersion,
    lockedSpecText: input.task.lockedSpecText,
    lockedSpecHash: input.task.lockedSpecHash,
    mustPreserveItemIds: [...input.task.mustPreserveItemIds],
    acceptanceItems: input.task.acceptanceItems.map((i) => ({ ...i })),
    artifactHash: input.gateResult.artifactHash,
    mechanicalGateSummary: {
      pathPolicyStatus: input.gateResult.pathPolicy.status,
      testBaselinePassed: (input.gateResult.testBaseline?.passed ?? true) && input.gateResult.antiCheatViolations.length === 0,
      changedPaths: [...input.gateResult.changedPaths],
      violations: [...input.gateResult.violations]
    },
    screenshots: hostScreenshots
  };
}

// src/store-slice2.ts
import { randomUUID as randomUUID3 } from "node:crypto";

// src/memory-outbox-worker.ts
import { createHash as createHash3 } from "node:crypto";
var MAX_MEMD_RESPONSE_BYTES = 64 * 1024;
var SENT_OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1e3;
var SENT_OUTBOX_MAX_ROWS = 1e4;
var REDACT_PATTERNS = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: "[REDACTED_PRIVATE_KEY]"
  },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "[REDACTED_GOOGLE_KEY]" },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]"
  },
  {
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqp|mssql):\/\/[^\s:@'"]+:[^\s@'"]+@[^\s'"]+/gi,
    replacement: "[REDACTED_DSN]"
  },
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: "$1[REDACTED_TOKEN]" },
  {
    re: /\b((?:set-cookie|cookie)\s*[:=]\s*)(?!\[REDACTED)([^\r\n;]{6,})/gi,
    replacement: "$1[REDACTED_COOKIE]"
  },
  {
    re: /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|agent[_-]?token|cap[_-]?token|x-task-board-agent-token|private[_-]?key|password|secret|token)\s*[:=]\s*['"]?)(?!\[REDACTED)([^\s'"&;]{6,})/gi,
    replacement: "$1[REDACTED]"
  }
];
var SENSITIVE_KEY_RE = /^(?:password|secret|apiKey|api_key|accessToken|access_token|authorization|token|agentToken|agent_token|capToken|cap_token|cookie|set-cookie|privateKey|private_key|refreshToken|refresh_token|clientSecret|client_secret|dsn|databaseUrl|database_url|x-task-board-agent-token)$/i;
function redactSensitiveText(input) {
  let out = input;
  for (const rule of REDACT_PATTERNS) {
    out = out.replace(rule.re, rule.replacement);
  }
  return out;
}
function redactPayload(value) {
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPayload(item));
  }
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactPayload(v);
      }
    }
    return out;
  }
  return value;
}
function buildTestFingerprintPayload(input) {
  return {
    taskId: input.taskId,
    specVersion: input.specVersion,
    privacyDomain: "LOCAL_ONLY",
    files: input.files.map((f) => ({
      path: f.path.replace(/\\/g, "/"),
      contentHash: f.contentHash
    })).sort((a, b) => a.path.localeCompare(b.path)),
    baseline: {
      passed: input.baseline.passed,
      skipped: input.baseline.skipped,
      failed: input.baseline.failed
    }
  };
}
function hashContentSha256(content) {
  return createHash3("sha256").update(content).digest("hex");
}
function sanitizeMemdSegment(raw, fallback, maxLen = 64) {
  const limit = Math.min(64, Math.max(4, maxLen));
  const cleaned = raw.replace(/\.\.+/g, "_").replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[^a-zA-Z0-9]+/, "").replace(/_+/g, "_").slice(0, limit);
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(cleaned) && !cleaned.includes("..")) {
    return cleaned;
  }
  const safeFallback = fallback.replace(/[^a-zA-Z0-9._-]+/g, "_").replace(/^[^a-zA-Z0-9]+/, "");
  return (safeFallback || "tb_id").slice(0, limit);
}
function validateLoopbackMemoryEndpoint(rawBase, rawPath) {
  let parsed;
  try {
    parsed = new URL(rawBase);
  } catch {
    throw new BoardDomainError("INVALID_INPUT", `Invalid memoryEndpoint URL: "${rawBase}"`, 400);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `memoryEndpoint must use http: or https: protocol, got "${parsed.protocol}"`,
      400
    );
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `memoryEndpoint must target a loopback host (127.0.0.1 / ::1 / localhost), got "${host}"`,
      400
    );
  }
  const base = rawBase.replace(/\/+$/, "");
  const path = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
  return `${base}${path}`;
}
async function readBoundedResponseText(res, maxBytes) {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {
        });
        throw new Error(`memd response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}
var HttpMemoryArchiveTransport = class {
  endpointUrl;
  timeoutMs;
  constructor(options = {}) {
    const rawBase = (options.endpoint ?? "http://127.0.0.1:7799").trim();
    const rawPath = (options.path ?? "/local/capture").trim();
    this.endpointUrl = validateLoopbackMemoryEndpoint(rawBase, rawPath);
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 5e3);
  }
  async send(item, signal) {
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    timer.unref?.();
    const onParentAbort = () => timeoutController.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const sessionId = sanitizeMemdSegment(`tb_${item.taskId}`, "tb_sess", 64);
    const eventId = sanitizeMemdSegment(
      `ev_tb_${item.id}_v${item.specVersion}_${item.kind}`,
      `ev_tb_${item.id}`,
      64
    );
    const redactedPayload = redactPayload(item.payload);
    const archiveEnvelope = {
      source: "dsh-task-board",
      outboxId: item.id,
      taskId: item.taskId,
      specVersion: item.specVersion,
      kind: item.kind,
      privacyDomain: "LOCAL_ONLY",
      payload: redactedPayload,
      createdAt: item.createdAt
    };
    try {
      const res = await fetch(this.endpointUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...archiveEnvelope,
          sessionId,
          eventId,
          tailStatus: "DONE",
          agentType: "dsh",
          modelId: "dsh-task-board",
          capturedBy: "dsh-task-board",
          durationMs: 0,
          signals: {
            hasError: false,
            retryCount: 0,
            userInterrupted: false,
            userCorrected: false
          },
          steps: [
            {
              stepId: `step_${item.id}`,
              kind: "assistant_text",
              startedAt: new Date(item.createdAt).toISOString(),
              durationMs: 0,
              modelId: "dsh-task-board",
              status: "ok",
              contentRedacted: JSON.stringify(archiveEnvelope)
            }
          ]
        }),
        signal: timeoutController.signal
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status} from memd` };
      }
      let archiveRef;
      try {
        const rawText = await readBoundedResponseText(res, MAX_MEMD_RESPONSE_BYTES);
        const json = rawText ? JSON.parse(rawText) : {};
        if (typeof json.archiveRef === "string") archiveRef = json.archiveRef;
        else if (typeof json.ref === "string") archiveRef = json.ref;
        else if (typeof json.idempotencyKey === "string") {
          archiveRef = `memd://raw/${json.idempotencyKey}`;
        } else if (typeof json.eventId === "string") {
          archiveRef = `memd://raw/${sessionId}/${json.eventId}`;
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message.includes("byte limit")) {
          return { ok: false, error: parseErr.message };
        }
      }
      return { ok: true, archiveRef };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onParentAbort);
    }
  }
};
var MemoryOutboxWorker = class {
  store;
  transport;
  intervalMs;
  batchSize;
  baseBackoffMs;
  maxBackoffMs;
  maxAttempts;
  nowFn;
  timer = null;
  unsubBus = null;
  flushing = null;
  abortController = new AbortController();
  stopped = false;
  constructor(store, options = {}) {
    this.store = store;
    this.transport = options.transport ?? new HttpMemoryArchiveTransport({ endpoint: options.endpoint });
    this.intervalMs = Math.max(1e3, options.intervalMs ?? 3e4);
    this.batchSize = Math.max(1, Math.min(options.batchSize ?? 20, 200));
    this.baseBackoffMs = Math.max(100, options.baseBackoffMs ?? 2e3);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 3e5);
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8);
    this.nowFn = options.now ?? (() => Date.now());
  }
  enqueue(input) {
    const cleanPayload = redactPayload(input.payload);
    const record = this.store.writeControlTx((db, emit, now) => {
      const taskRow = db.prepare("SELECT id, project_id FROM tasks WHERE id = ?;").get(input.taskId);
      if (!taskRow) {
        throw new Error(`Task "${input.taskId}" not found for outbox enqueue`);
      }
      const ts = now();
      const res = db.prepare(
        `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
           VALUES (?, ?, ?, ?, 'pending', 0, 0, ?);`
      ).run(input.taskId, input.specVersion, input.kind, JSON.stringify(cleanPayload), ts);
      const row = db.prepare("SELECT * FROM memory_outbox WHERE id = ?;").get(Number(res.lastInsertRowid));
      const outbox = decodeOutboxRow(row);
      emit({
        type: "outbox.enqueued",
        projectId: String(taskRow.project_id),
        taskId: input.taskId,
        specVersion: input.specVersion,
        payload: { outboxId: outbox.id, kind: outbox.kind }
      });
      return outbox;
    });
    this.nudge();
    return record;
  }
  start(bus) {
    if (this.timer || this.stopped) return;
    if (bus && !this.unsubBus) {
      this.unsubBus = bus.subscribe((ev) => {
        if (ev.type === "outbox.enqueued") this.nudge();
      });
    }
    this.timer = setInterval(() => {
      void this.flushOnce();
    }, this.intervalMs);
    this.timer.unref?.();
  }
  stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.unsubBus) {
      this.unsubBus();
      this.unsubBus = null;
    }
    this.abortController.abort();
  }
  nudge() {
    if (this.stopped) return;
    queueMicrotask(() => {
      if (!this.stopped) {
        void this.flushOnce();
      }
    });
  }
  listOutbox(status, limit = 100) {
    return this.store.readControl((db) => {
      const capped = Math.max(1, Math.min(limit, 500));
      const rows = status ? db.prepare("SELECT * FROM memory_outbox WHERE status = ? ORDER BY id ASC LIMIT ?;").all(status, capped) : db.prepare("SELECT * FROM memory_outbox ORDER BY id ASC LIMIT ?;").all(capped);
      return rows.map(decodeOutboxRow);
    });
  }
  requeueFailed(id) {
    return this.store.writeControlTx((db) => {
      const res = id !== void 0 ? db.prepare(
        "UPDATE memory_outbox SET status = 'pending', attempts = 0, last_error = NULL, next_retry_at = 0 WHERE id = ? AND status = 'failed';"
      ).run(id) : db.prepare(
        "UPDATE memory_outbox SET status = 'pending', attempts = 0, last_error = NULL, next_retry_at = 0 WHERE status = 'failed';"
      ).run();
      return Number(res.changes ?? 0);
    });
  }
  pruneSentOutbox(retentionMs = SENT_OUTBOX_RETENTION_MS, maxRows = SENT_OUTBOX_MAX_ROWS) {
    return this.store.writeControlTx((db) => {
      const cutoff = this.nowFn() - Math.max(0, retentionMs);
      let deleted = 0;
      const expired = db.prepare(
        `DELETE FROM memory_outbox
           WHERE id IN (
             SELECT id FROM memory_outbox
             WHERE status = 'sent' AND sent_at < ?
             ORDER BY sent_at ASC, id ASC
             LIMIT 1000
           );`
      ).run(cutoff);
      deleted += Number(expired.changes ?? 0);
      const countRow = db.prepare("SELECT COUNT(*) AS cnt FROM memory_outbox WHERE status = 'sent';").get();
      const totalSent = Number(countRow?.cnt ?? 0);
      if (totalSent > maxRows) {
        const overflow = db.prepare(
          `DELETE FROM memory_outbox
             WHERE id IN (
               SELECT id FROM memory_outbox
               WHERE status = 'sent'
               ORDER BY sent_at ASC, id ASC
               LIMIT ?
             );`
        ).run(totalSent - maxRows);
        deleted += Number(overflow.changes ?? 0);
      }
      return deleted;
    });
  }
  flushOnce() {
    if (this.stopped) {
      return Promise.resolve({ attempted: 0, sent: 0, retried: 0, failed: 0 });
    }
    if (this.flushing) return this.flushing;
    this.flushing = this.runFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }
  async runFlush() {
    const report = { attempted: 0, sent: 0, retried: 0, failed: 0 };
    let due;
    try {
      const nowMs = this.nowFn();
      due = this.store.readControl((db) => {
        const rows = db.prepare(
          `SELECT * FROM memory_outbox
             WHERE status = 'pending' AND next_retry_at <= ?
             ORDER BY next_retry_at ASC, id ASC LIMIT ?;`
        ).all(nowMs, this.batchSize);
        return rows.map(decodeOutboxRow);
      });
    } catch {
      return report;
    }
    for (const item of due) {
      if (this.stopped) break;
      report.attempted += 1;
      let res;
      try {
        res = await this.transport.send(item, this.abortController.signal);
      } catch (err) {
        res = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      if (this.stopped) break;
      try {
        if (res.ok) {
          this.store.writeControlTx((db, emit, now) => {
            const ts = now();
            db.prepare(
              `UPDATE memory_outbox
               SET status = 'sent', sent_at = ?, last_error = NULL, next_retry_at = 0, archive_ref = ?
               WHERE id = ?;`
            ).run(ts, res.archiveRef ?? null, item.id);
            emit({
              type: "outbox.sent",
              taskId: item.taskId,
              specVersion: item.specVersion,
              payload: { outboxId: item.id, kind: item.kind, archiveRef: res.archiveRef ?? null }
            });
          });
          report.sent += 1;
        } else {
          const nextAttempts = item.attempts + 1;
          const exhausted = nextAttempts >= this.maxAttempts;
          const backoff = Math.min(
            this.maxBackoffMs,
            this.baseBackoffMs * Math.pow(2, Math.max(0, nextAttempts - 1))
          );
          const nextRetryAt = exhausted ? 0 : this.nowFn() + backoff;
          this.store.writeControlTx((db, emit) => {
            db.prepare(
              `UPDATE memory_outbox
               SET status = ?, attempts = ?, last_error = ?, next_retry_at = ?
               WHERE id = ?;`
            ).run(exhausted ? "failed" : "pending", nextAttempts, res.error, nextRetryAt, item.id);
            if (exhausted) {
              emit({
                type: "outbox.failed",
                taskId: item.taskId,
                specVersion: item.specVersion,
                payload: { outboxId: item.id, kind: item.kind, error: res.error }
              });
            }
          });
          if (exhausted) report.failed += 1;
          else report.retried += 1;
        }
      } catch {
        break;
      }
    }
    if (report.sent > 0 && !this.stopped) {
      try {
        this.pruneSentOutbox();
      } catch {
      }
    }
    return report;
  }
};

// src/state-machine.ts
import { createHash as createHash4 } from "node:crypto";
var ALLOWED_STAGE_TRANSITIONS = {
  confirm: /* @__PURE__ */ new Set(["queued", "cancelled"]),
  queued: /* @__PURE__ */ new Set(["confirm", "developing", "cancelled"]),
  developing: /* @__PURE__ */ new Set(["confirm", "queued", "verifying", "cancelled"]),
  verifying: /* @__PURE__ */ new Set(["confirm", "developing", "testing", "cancelled"]),
  testing: /* @__PURE__ */ new Set(["confirm", "developing", "pr_open", "done", "cancelled"]),
  pr_open: /* @__PURE__ */ new Set(["developing", "done", "cancelled"]),
  done: /* @__PURE__ */ new Set([]),
  cancelled: /* @__PURE__ */ new Set([])
};
var PAUSABLE_STAGES = /* @__PURE__ */ new Set(["developing", "verifying"]);
function isTaskActive(stage) {
  return !TERMINAL_TASK_STAGES.has(stage);
}
function canTransitionStage(from, to) {
  if (from === to) return false;
  return ALLOWED_STAGE_TRANSITIONS[from].has(to);
}
function assertLegalStageTransition(task, to) {
  if (!canTransitionStage(task.stage, to)) {
    throw new BoardDomainError(
      "INVALID_STAGE_TRANSITION",
      `Illegal stage transition: "${task.stage}" -> "${to}" for task "${task.id}"`,
      409,
      { taskId: task.id, from: task.stage, to }
    );
  }
  if (to === "queued" && task.stage === "confirm" && task.specVersion < 1) {
    throw new BoardDomainError(
      "INVALID_STAGE_TRANSITION",
      `Task "${task.id}" must lock spec (specVersion >= 1) before entering queued stage`,
      409,
      { taskId: task.id, specVersion: task.specVersion }
    );
  }
  if (task.stoppedReason && to !== "cancelled" && to !== "confirm") {
    throw new BoardDomainError(
      "TASK_STOPPED_OFFLINE",
      `Task "${task.id}" is stopped due to offline/errored node (${task.stoppedReason}); wait for recovery or manually reassign first`,
      409,
      { taskId: task.id, stoppedReason: task.stoppedReason, stoppedNodeId: task.stoppedNodeId }
    );
  }
}
function assertCanPause(task) {
  if (!PAUSABLE_STAGES.has(task.stage)) {
    throw new BoardDomainError(
      "PAUSE_FORBIDDEN",
      `Cannot pause task "${task.id}" in stage "${task.stage}" (only active developing/verifying tasks can be paused)`,
      409,
      { taskId: task.id, stage: task.stage }
    );
  }
  if (!task.claimedByNodeId) {
    throw new BoardDomainError(
      "PAUSE_FORBIDDEN",
      `Cannot pause unclaimed task "${task.id}" (must be claimed and actively running)`,
      409,
      { taskId: task.id, stage: task.stage }
    );
  }
  if (task.stoppedReason) {
    throw new BoardDomainError(
      "TASK_STOPPED_OFFLINE",
      `Task "${task.id}" is already stopped due to node unavailability (${task.stoppedReason})`,
      409,
      { taskId: task.id, stoppedReason: task.stoppedReason }
    );
  }
  if (task.paused) {
    throw new BoardDomainError("PAUSE_FORBIDDEN", `Task "${task.id}" is already paused`, 409, {
      taskId: task.id
    });
  }
}
function assertCanResume(task) {
  if (!task.paused) {
    throw new BoardDomainError("PAUSE_FORBIDDEN", `Task "${task.id}" is not paused`, 409, {
      taskId: task.id
    });
  }
  if (task.stoppedReason) {
    throw new BoardDomainError(
      "TASK_STOPPED_OFFLINE",
      `Task "${task.id}" cannot resume while stopped for offline node (${task.stoppedReason})`,
      409,
      { taskId: task.id, stoppedReason: task.stoppedReason }
    );
  }
}
function assertSpecVersionFence(task, expectedSpecVersion) {
  if (!Number.isInteger(expectedSpecVersion) || expectedSpecVersion < 0) {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `expectedSpecVersion must be a non-negative integer, got ${String(expectedSpecVersion)}`,
      400
    );
  }
  if (expectedSpecVersion !== task.specVersion) {
    throw new BoardDomainError(
      "STALE_SPEC_VERSION",
      `Stale specVersion for task "${task.id}": expected v${task.specVersion}, received v${expectedSpecVersion}`,
      409,
      {
        taskId: task.id,
        currentSpecVersion: task.specVersion,
        submittedSpecVersion: expectedSpecVersion
      }
    );
  }
}
function assertDistinctReviewSession(implementerSessionId, reviewerSessionId) {
  const reviewer = reviewerSessionId.trim();
  if (!reviewer) {
    throw new BoardDomainError("INVALID_INPUT", "reviewerSessionId must be non-empty", 400);
  }
  const implementer = implementerSessionId?.trim();
  if (implementer && implementer === reviewer) {
    throw new BoardDomainError(
      "SAME_SESSION_REVIEW_FORBIDDEN",
      `Independent blind review cannot share implementer session "${reviewer}"`,
      409,
      { sessionId: reviewer }
    );
  }
}
function normalizeTextHash(text) {
  const normalized = text.replace(/\r\n/g, "\n");
  return createHash4("sha256").update(normalized, "utf8").digest("hex");
}
var PAUSE_NEGATION_RE = /(?:先别|不要|别|不用|不必|切勿|千万别|do\s+not|don't|dont)\s*(?:暂停|停下|停止|pause|stop)/i;
var PAUSE_POSITIVE_RE = /(?:^|[\s，,。!！?？;；])(?:暂停|先暂停|停一下|停下来|先停下|pause|hold\s+on)(?:$|[\s，,。!！?？;；]|吧|一下|任务|当前)/i;
function assertSubstepsJoinBarrier(taskId, toStage, substeps) {
  if (toStage !== "verifying" && toStage !== "done") return;
  const blocking = substeps.filter(
    (s) => s.stale || s.status !== "passed" && s.status !== "integrated"
  );
  if (blocking.length > 0) {
    throw new BoardDomainError(
      "INVALID_STAGE_TRANSITION",
      `Cannot transition task "${taskId}" to "${toStage}" while ${blocking.length} unfinished or stale substep(s) remain`,
      409,
      {
        taskId,
        toStage,
        blockingSubstepIds: blocking.map((b) => b.id)
      }
    );
  }
}
function assertSubstepWriteAllowed(task, kind) {
  if (kind === "write_code" && task.specVersion < 1) {
    throw new BoardDomainError(
      "INVALID_STAGE_TRANSITION",
      `Cannot create write_code substep for task "${task.id}" before locking spec (specVersion >= 1)`,
      409,
      { taskId: task.id, specVersion: task.specVersion }
    );
  }
}
function detectPauseIntent(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (PAUSE_NEGATION_RE.test(trimmed)) return false;
  return PAUSE_POSITIVE_RE.test(trimmed);
}

// src/store-slice2.ts
function loadSubstepDepsMap(db, taskId) {
  const rows = db.prepare(
    `SELECT d.substep_id, d.depends_on_substep_id
       FROM task_substep_deps d
       INNER JOIN task_substeps s ON s.id = d.substep_id
       WHERE s.task_id = ?
       ORDER BY d.depends_on_substep_id ASC;`
  ).all(taskId);
  const map = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const subId = String(r.substep_id);
    const depId = String(r.depends_on_substep_id);
    const list = map.get(subId) ?? [];
    list.push(depId);
    map.set(subId, list);
  }
  return map;
}
function assertNoSubstepCycle(existingEdges, substepId, newDeps) {
  const adj = /* @__PURE__ */ new Map();
  for (const [k, v] of existingEdges) {
    adj.set(k, [...v]);
  }
  const cur = new Set(adj.get(substepId) ?? []);
  for (const d of newDeps) cur.add(d);
  adj.set(substepId, Array.from(cur));
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = /* @__PURE__ */ new Map();
  const stack = [];
  const dfs = (node) => {
    color.set(node, GRAY);
    stack.push(node);
    for (const next of adj.get(node) ?? []) {
      const c = color.get(next) ?? WHITE;
      if (c === GRAY) {
        const cycleStart = stack.indexOf(next);
        const cycle = [...stack.slice(Math.max(0, cycleStart)), next];
        throw new BoardDomainError(
          "SUBSTEP_CYCLE_DETECTED",
          `Substep dependency cycle detected: ${cycle.join(" -> ")}`,
          409,
          { cycle }
        );
      }
      if (c === WHITE) dfs(next);
    }
    stack.pop();
    color.set(node, BLACK);
  };
  for (const node of adj.keys()) {
    if ((color.get(node) ?? WHITE) === WHITE) dfs(node);
  }
}
function createSubstep(store, input) {
  const taskId = assertNonEmptyString(input.taskId, "substep.taskId");
  const title = assertNonEmptyString(input.title, "substep.title");
  const id = input.id?.trim() || `sub_${randomUUID3().slice(0, 8)}`;
  const allowedPaths = (input.allowedPaths ?? []).map(normalizeRepoRelPath).filter(Boolean);
  const dependsOn = Array.from(
    new Set((input.dependsOnSubstepIds ?? []).map((d) => String(d).trim()).filter(Boolean))
  );
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${taskId}" not found`, 404);
    }
    const task = decodeTaskRow(taskRow);
    const projRow = db.prepare("SELECT * FROM projects WHERE id = ?;").get(task.projectId);
    if (!projRow) {
      throw new BoardDomainError("NOT_FOUND", `Project "${task.projectId}" not found`, 404);
    }
    const project = decodeProjectRow(projRow);
    assertSubstepAllowedForProject(project, input.mode, input.kind);
    assertSubstepWriteAllowed(task, input.kind);
    if (dependsOn.length > 0) {
      if (dependsOn.includes(id)) {
        throw new BoardDomainError(
          "SUBSTEP_CYCLE_DETECTED",
          `Substep "${id}" cannot depend on itself`,
          409,
          { cycle: [id, id] }
        );
      }
      for (const depId of dependsOn) {
        const depRow = db.prepare("SELECT id FROM task_substeps WHERE id = ? AND task_id = ?;").get(depId, taskId);
        if (!depRow) {
          throw new BoardDomainError(
            "NOT_FOUND",
            `Dependency substep "${depId}" not found on task "${taskId}"`,
            404
          );
        }
      }
      const depsMap = loadSubstepDepsMap(db, taskId);
      assertNoSubstepCycle(depsMap, id, dependsOn);
    }
    if (input.mode === "parallel" && input.kind === "write_code") {
      if (allowedPaths.length === 0) {
        throw new BoardDomainError(
          "INVALID_INPUT",
          "Parallel write_code substep must declare non-empty allowedPaths[]",
          400
        );
      }
      const siblingRows = db.prepare(
        `SELECT * FROM task_substeps
           WHERE task_id = ? AND mode = 'parallel' AND kind = 'write_code'
             AND status NOT IN ('integrated', 'failed');`
      ).all(taskId);
      for (const row of siblingRows) {
        const sibling = decodeSubstepRow(row);
        if (allowedPathsOverlap(allowedPaths, sibling.allowedPaths)) {
          throw new BoardDomainError(
            "SUBSTEP_PATH_CONFLICT",
            `Parallel substep "${title}" allowedPaths overlap with active sibling "${sibling.title}" (${sibling.id})`,
            409,
            {
              taskId,
              siblingId: sibling.id,
              requestedPaths: allowedPaths,
              siblingPaths: sibling.allowedPaths
            }
          );
        }
      }
    }
    const ts = now();
    db.prepare(
      `INSERT INTO task_substeps (
        id, task_id, parent_substep_id, title, mode, kind,
        allowed_paths_json, status, worktree_path, branch_name, base_head_sha,
        verified_at_head_sha, stale, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, 0, ?, ?);`
    ).run(
      id,
      taskId,
      input.parentSubstepId ?? null,
      title,
      input.mode,
      input.kind,
      JSON.stringify(allowedPaths),
      input.worktreePath ?? null,
      input.branchName ?? null,
      input.baseHeadSha ?? null,
      ts,
      ts
    );
    if (dependsOn.length > 0) {
      const insertDep = db.prepare(
        "INSERT INTO task_substep_deps (substep_id, depends_on_substep_id) VALUES (?, ?);"
      );
      for (const depId of dependsOn) {
        insertDep.run(id, depId);
      }
    }
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?;").run(ts, taskId);
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?;").run(ts, task.projectId);
    const createdRow = db.prepare("SELECT * FROM task_substeps WHERE id = ?;").get(id);
    const created = {
      ...decodeSubstepRow(createdRow),
      dependsOnSubstepIds: dependsOn
    };
    emit({
      type: "task.substep_created",
      projectId: task.projectId,
      taskId,
      specVersion: task.specVersion,
      payload: { substep: created }
    });
    return created;
  });
}
function addSubstepDependency(store, substepId, dependsOnSubstepId) {
  const cleanSub = assertNonEmptyString(substepId, "substepId");
  const cleanDep = assertNonEmptyString(dependsOnSubstepId, "dependsOnSubstepId");
  return store.writeControlTx((db, _emit, now) => {
    const subRow = db.prepare("SELECT * FROM task_substeps WHERE id = ?;").get(cleanSub);
    if (!subRow) {
      throw new BoardDomainError("NOT_FOUND", `Substep "${cleanSub}" not found`, 404);
    }
    const sub = decodeSubstepRow(subRow);
    const depRow = db.prepare("SELECT id FROM task_substeps WHERE id = ? AND task_id = ?;").get(cleanDep, sub.taskId);
    if (!depRow) {
      throw new BoardDomainError(
        "NOT_FOUND",
        `Dependency substep "${cleanDep}" not found on task "${sub.taskId}"`,
        404
      );
    }
    const depsMap = loadSubstepDepsMap(db, sub.taskId);
    assertNoSubstepCycle(depsMap, cleanSub, [cleanDep]);
    db.prepare(
      "INSERT OR IGNORE INTO task_substep_deps (substep_id, depends_on_substep_id) VALUES (?, ?);"
    ).run(cleanSub, cleanDep);
    db.prepare("UPDATE task_substeps SET updated_at = ? WHERE id = ?;").run(now(), cleanSub);
    const updatedMap = loadSubstepDepsMap(db, sub.taskId);
    return {
      ...sub,
      dependsOnSubstepIds: updatedMap.get(cleanSub) ?? []
    };
  });
}
function listSubsteps(store, taskId) {
  return store.readControl((db) => {
    const rows = db.prepare("SELECT * FROM task_substeps WHERE task_id = ? ORDER BY created_at ASC, id ASC;").all(taskId);
    const depsMap = loadSubstepDepsMap(db, taskId);
    return rows.map((row) => {
      const decoded = decodeSubstepRow(row);
      return {
        ...decoded,
        dependsOnSubstepIds: depsMap.get(decoded.id) ?? []
      };
    });
  });
}
function updateSubstepStatus(store, substepId, status, verifiedAtHeadSha) {
  return store.writeControlTx((db, _emit, now) => {
    const existing = db.prepare("SELECT * FROM task_substeps WHERE id = ?;").get(substepId);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Substep "${substepId}" not found`, 404);
    }
    const sub = decodeSubstepRow(existing);
    if (status === "running" || status === "passed") {
      const depRows = db.prepare(
        `SELECT s.id, s.status, s.stale
           FROM task_substep_deps d
           INNER JOIN task_substeps s ON s.id = d.depends_on_substep_id
           WHERE d.substep_id = ?;`
      ).all(substepId);
      const unsatisfied = depRows.filter((r) => {
        const st = String(r.status);
        return Number(r.stale) === 1 || st !== "passed" && st !== "integrated";
      });
      if (unsatisfied.length > 0) {
        throw new BoardDomainError(
          "CONFLICT",
          `Substep "${substepId}" has unsatisfied upstream dependencies: ${unsatisfied.map((u) => String(u.id)).join(", ")}`,
          409,
          { unsatisfiedDependencyIds: unsatisfied.map((u) => String(u.id)) }
        );
      }
    }
    const ts = now();
    db.prepare(
      `UPDATE task_substeps
       SET status = ?, verified_at_head_sha = COALESCE(?, verified_at_head_sha),
           stale = CASE WHEN ? = 'passed' THEN 0 ELSE stale END,
           updated_at = ?
       WHERE id = ?;`
    ).run(status, verifiedAtHeadSha ?? null, status, ts, substepId);
    const row = db.prepare("SELECT * FROM task_substeps WHERE id = ?;").get(substepId);
    const depsMap = loadSubstepDepsMap(db, sub.taskId);
    return {
      ...decodeSubstepRow(row),
      dependsOnSubstepIds: depsMap.get(substepId) ?? []
    };
  });
}
function markSubstepIntegrated(store, substepId, integratedHeadSha) {
  return store.writeControlTx((db, emit, now) => {
    const row = db.prepare("SELECT * FROM task_substeps WHERE id = ?;").get(substepId);
    if (!row) {
      throw new BoardDomainError("NOT_FOUND", `Substep "${substepId}" not found`, 404);
    }
    const target = decodeSubstepRow(row);
    const taskRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(target.taskId);
    const task = decodeTaskRow(taskRow);
    const ts = now();
    db.prepare(
      `UPDATE task_substeps
       SET status = 'integrated', stale = 0,
           verified_at_head_sha = COALESCE(?, verified_at_head_sha),
           updated_at = ?
       WHERE id = ?;`
    ).run(integratedHeadSha ?? null, ts, substepId);
    const siblings = db.prepare(
      `SELECT * FROM task_substeps
         WHERE task_id = ? AND id != ? AND mode = 'parallel'
           AND status IN ('pending', 'running', 'passed');`
    ).all(target.taskId, substepId);
    const staledSubstepIds = [];
    for (const sibRow of siblings) {
      const sib = decodeSubstepRow(sibRow);
      const nextStatus = sib.status === "passed" ? "stale" : sib.status;
      db.prepare(
        "UPDATE task_substeps SET stale = 1, status = ?, updated_at = ? WHERE id = ?;"
      ).run(nextStatus, ts, sib.id);
      staledSubstepIds.push(sib.id);
      emit({
        type: "task.substep_stale",
        projectId: task.projectId,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          substepId: sib.id,
          invalidatedBySubstepId: substepId,
          previousStatus: sib.status
        }
      });
    }
    db.prepare("UPDATE tasks SET updated_at = ? WHERE id = ?;").run(ts, task.id);
    const integratedRow = db.prepare("SELECT * FROM task_substeps WHERE id = ?;").get(substepId);
    const integrated = decodeSubstepRow(integratedRow);
    emit({
      type: "task.substep_integrated",
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: { substepId, staledSubstepIds, integratedHeadSha: integratedHeadSha ?? null }
    });
    return { integrated, staledSubstepIds };
  });
}
function recordTaskFailureAttempt(store, input) {
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(input.taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    }
    const task = decodeTaskRow(taskRow);
    const evaluation = evaluateCircuitBreaker(
      {
        reworkCount: task.reworkCount,
        sameRootCauseStreak: task.sameRootCauseStreak,
        lastFailureFingerprint: task.lastFailureFingerprint,
        fingerprintHistory: task.fingerprintHistory,
        lastDiffHash: input.previousDiffHash ?? null
      },
      {
        rawFailureLog: input.rawFailureLog,
        diffHash: input.diffHash,
        maxSameRootCause: input.maxSameRootCause,
        maxTotalRework: input.maxTotalRework
      }
    );
    const ts = now();
    db.prepare(
      `UPDATE tasks
       SET rework_count = ?, same_root_cause_streak = ?,
           last_failure_fingerprint = ?, fingerprint_history_json = ?,
           circuit_breaker_reason = ?, updated_at = ?
       WHERE id = ?;`
    ).run(
      evaluation.reworkCount,
      evaluation.sameRootCauseStreak,
      evaluation.fingerprint,
      JSON.stringify(evaluation.fingerprintHistory),
      evaluation.tripped ? evaluation.reason : null,
      ts,
      task.id
    );
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?;").run(ts, task.projectId);
    const updatedRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(task.id);
    const updated = decodeTaskRow(updatedRow);
    if (evaluation.tripped) {
      emit({
        type: "task.circuit_breaker_tripped",
        projectId: updated.projectId,
        taskId: updated.id,
        specVersion: updated.specVersion,
        payload: {
          reason: evaluation.reason,
          fingerprint: evaluation.fingerprint,
          reworkCount: evaluation.reworkCount,
          sameRootCauseStreak: evaluation.sameRootCauseStreak
        }
      });
    }
    return { task: updated, evaluation };
  });
}
function resetTaskCircuitBreaker(store, taskId) {
  return store.writeControlTx((db, _emit, now) => {
    const existing = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(taskId);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Task "${taskId}" not found`, 404);
    }
    const ts = now();
    db.prepare(
      `UPDATE tasks
       SET same_root_cause_streak = 0, last_failure_fingerprint = NULL,
           fingerprint_history_json = '[]', circuit_breaker_reason = NULL, updated_at = ?
       WHERE id = ?;`
    ).run(ts, taskId);
    const updated = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(taskId);
    return decodeTaskRow(updated);
  });
}
function enqueueFinalArchive(store, taskId) {
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${taskId}" not found`, 404);
    }
    const task = decodeTaskRow(taskRow);
    const messages = db.prepare("SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC;").all(taskId);
    const runs = db.prepare("SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at ASC;").all(taskId);
    const substeps = db.prepare("SELECT * FROM task_substeps WHERE task_id = ? ORDER BY created_at ASC;").all(taskId);
    const payload = redactPayload({
      taskId: task.id,
      projectId: task.projectId,
      stage: task.stage,
      specVersion: task.specVersion,
      lockedSpecHash: task.lockedSpecHash,
      lockedSpecText: task.lockedSpecText,
      mustPreserveItemIds: task.mustPreserveItemIds,
      acceptanceItems: task.acceptanceItems,
      messageCount: messages.length,
      messages,
      runs,
      substeps,
      privacyDomain: "LOCAL_ONLY"
    });
    const ts = now();
    const res = db.prepare(
      `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
         VALUES (?, ?, 'final_archive', ?, 'pending', 0, 0, ?);`
    ).run(task.id, task.specVersion, JSON.stringify(payload), ts);
    const outboxRow = db.prepare("SELECT * FROM memory_outbox WHERE id = ?;").get(Number(res.lastInsertRowid));
    const outbox = decodeOutboxRow(outboxRow);
    emit({
      type: "outbox.enqueued",
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: { outboxId: outbox.id, kind: outbox.kind }
    });
    return outbox;
  });
}
function decodeTaskWorktreeRow(row) {
  return {
    taskId: String(row.task_id),
    projectId: String(row.project_id),
    worktreePath: String(row.worktree_path),
    branchName: String(row.branch_name),
    baseHeadSha: String(row.base_head_sha),
    lastArtifactHash: row.last_artifact_hash == null ? null : String(row.last_artifact_hash),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function upsertTaskWorktree(store, input) {
  return store.writeControlTx((db, _emit, now) => {
    const ts = now();
    db.prepare(
      `INSERT INTO task_worktrees (
        task_id, project_id, worktree_path, branch_name, base_head_sha,
        last_artifact_hash, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(task_id) DO UPDATE SET
        worktree_path = excluded.worktree_path,
        branch_name = excluded.branch_name,
        base_head_sha = excluded.base_head_sha,
        last_artifact_hash = COALESCE(excluded.last_artifact_hash, task_worktrees.last_artifact_hash),
        updated_at = excluded.updated_at;`
    ).run(
      input.taskId,
      input.projectId,
      input.worktreePath,
      input.branchName,
      input.baseHeadSha,
      input.lastArtifactHash ?? null,
      ts,
      ts
    );
    const row = db.prepare("SELECT * FROM task_worktrees WHERE task_id = ?;").get(input.taskId);
    return decodeTaskWorktreeRow(row);
  });
}
function getTaskWorktree(store, taskId) {
  return store.readControl((db) => {
    const row = db.prepare("SELECT * FROM task_worktrees WHERE task_id = ?;").get(taskId);
    return row ? decodeTaskWorktreeRow(row) : null;
  });
}
function updateTaskWorktreeHash(store, taskId, artifactHash) {
  store.writeControlTx((db, _emit, now) => {
    db.prepare("UPDATE task_worktrees SET last_artifact_hash = ?, updated_at = ? WHERE task_id = ?;").run(
      artifactHash,
      now(),
      taskId
    );
  });
}
function deleteTaskWorktreeRecord(store, taskId) {
  store.writeControlTx((db) => {
    db.prepare("DELETE FROM task_worktrees WHERE task_id = ?;").run(taskId);
  });
}

// src/dsh-orchestrator-verify.ts
async function executeVerifyAndReview(deps, taskId, implSummary, explicitImplSessionId, explicitImplNodeId) {
  const { store } = deps;
  if (deps.isStopped() || deps.hasInFlight(taskId)) return;
  const task = store.getTask(taskId);
  if (!task || task.paused || task.stage !== "verifying") return;
  const project = deps.resolveProject(task.projectId);
  if (!project) return;
  const wt = project.isGitRepo ? getTaskWorktree(store, task.id) : null;
  const wtPath = wt && existsSync8(wt.worktreePath) ? wt.worktreePath : void 0;
  const activeSubsteps = listSubsteps(store, task.id).filter(
    (s) => s.kind === "write_code" && s.allowedPaths.length > 0
  );
  const allowedPaths = activeSubsteps.length > 0 ? Array.from(new Set(activeSubsteps.flatMap((s) => s.allowedPaths))) : void 0;
  const gate = runMechanicalGate({
    worktreePath: wtPath,
    baseRef: wt?.baseHeadSha ?? void 0,
    allowedPaths
  });
  if (gate.artifactHash && wt) {
    updateTaskWorktreeHash(store, task.id, gate.artifactHash);
  }
  store.writeControlTx((_db, emit) => {
    emit({
      type: "task.gate_evaluated",
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        passed: gate.passed,
        pathPolicyStatus: gate.pathPolicy.status,
        violationCount: gate.violations.length,
        artifactHash: gate.artifactHash,
        violations: gate.violations
      }
    });
  });
  if (!gate.passed) {
    const { evaluation } = recordTaskFailureAttempt(store, {
      taskId: task.id,
      rawFailureLog: gate.violations.join("\n") || "mechanical_gate_failed",
      diffHash: gate.artifactHash
    });
    store.appendMessage({
      taskId: task.id,
      senderKind: "system",
      senderId: "mechanical-gate",
      content: evaluation.tripped ? `\u7B2C 1 \u5173\u673A\u68B0\u68C0\u67E5\u672A\u901A\u8FC7\u4E14\u89E6\u53D1\u7194\u65AD\uFF08${evaluation.reason}\uFF09\uFF1A${gate.violations.join("\uFF1B")}\u3002\u8BF7\u4EBA\u5DE5\u51B3\u5B9A\u5904\u7406\u65B9\u5F0F\u3002` : `\u7B2C 1 \u5173\u673A\u68B0\u68C0\u67E5\u672A\u901A\u8FC7\uFF0C\u81EA\u52A8\u9000\u56DE\u4FEE\u6539\uFF1A${gate.violations.join("\uFF1B")}`
    });
    if (!evaluation.tripped) {
      store.transitionStage({
        taskId: task.id,
        toStage: "developing",
        expectedSpecVersion: task.specVersion,
        reason: "gate_rejected_rework"
      });
    }
    return;
  }
  resetTaskCircuitBreaker(store, task.id);
  const runs = store.listRuns(task.id).filter(
    (r) => r.role === "implement" && r.specVersion === task.specVersion
  );
  const lastImpl = runs[runs.length - 1];
  const implSessionId = explicitImplSessionId || lastImpl?.sessionId || "";
  const implNodeId = explicitImplNodeId || lastImpl?.nodeId || "";
  if (task.reviewerNodeId && store.getNode(task.reviewerNodeId)?.kind === "external_agent") {
    return;
  }
  const reviewNodeId = await deps.pickNodeId(task, "review", implNodeId);
  if (!reviewNodeId) {
    store.markStoppedOffline(
      task.id,
      task.reviewerNodeId || "dsh:default",
      "\u76F2\u5BA1\u8282\u70B9\u79BB\u7EBF\uFF0C\u5DF2\u505C\u7EBF\u7B49\u5F85\u6062\u590D\u6216\u6539\u6D3E"
    );
    return;
  }
  const abort = new AbortController();
  let revRunId = null;
  deps.setInFlight(taskId, {
    role: "review",
    specVersion: task.specVersion,
    sessionId: "",
    abort
  });
  try {
    const diffRes = wtPath ? runGit(wtPath, wt?.baseHeadSha ? ["diff", `${wt.baseHeadSha}...HEAD`] : ["diff", "HEAD"]) : { ok: true, stdout: "" };
    const packet = buildBlindReviewPacket({ task, gateResult: gate });
    const reviewSessionId = await deps.createRealSession(
      wtPath ?? project.rootPath,
      `[\u76F2\u5BA1] ${task.title.slice(0, 28)}`,
      reviewNodeId,
      abort.signal
    );
    if (abort.signal.aborted || deps.isStopped()) {
      deps.cancelSession?.(reviewSessionId);
      return;
    }
    deps.setInFlight(taskId, {
      role: "review",
      specVersion: task.specVersion,
      sessionId: reviewSessionId,
      abort
    });
    const revRun = store.registerRun({
      taskId: task.id,
      specVersion: task.specVersion,
      role: "review",
      nodeId: reviewNodeId,
      sessionId: reviewSessionId,
      implementerSessionId: implSessionId || void 0
    });
    revRunId = revRun.id;
    const prompt = buildBlindReviewPrompt({
      packet,
      diffExcerpt: diffRes.ok ? diffRes.stdout : ""
    });
    const revTurn = await deps.runTurn(reviewSessionId, prompt, -1, abort.signal);
    const reviewText = revTurn.text.trim() ? revTurn.text : "VERDICT: REWORK\n\u72EC\u7ACB\u76F2\u5BA1\u672A\u8FD4\u56DE\u660E\u786E\u5BA1\u67E5\u7ED3\u679C\uFF0C\u5DF2\u6309 Fail-Closed \u9000\u56DE\u590D\u67E5\u3002";
    if (!deps.isTaskStillValid(taskId, task.specVersion, abort.signal)) {
      store.completeRun({
        runId: revRun.id,
        submittedSpecVersion: task.specVersion,
        outcome: "failed",
        summary: "Cancelled or fenced by newer specVersion"
      });
      return;
    }
    const verdict = parseBlindReviewVerdict(reviewText);
    store.completeRun({
      runId: revRun.id,
      submittedSpecVersion: task.specVersion,
      outcome: verdict === "PASS" ? "accepted" : "failed",
      artifactHash: gate.artifactHash ?? void 0,
      summary: reviewText.slice(0, 400)
    });
    store.appendMessage({
      taskId: task.id,
      senderKind: "ai",
      senderId: reviewNodeId,
      senderSessionId: reviewSessionId,
      content: reviewText
    });
    if (verdict === "REWORK") {
      const { evaluation } = recordTaskFailureAttempt(store, {
        taskId: task.id,
        rawFailureLog: `blind_review_rework:${reviewText.slice(0, 240)}`,
        diffHash: gate.artifactHash
      });
      if (!evaluation.tripped) {
        store.transitionStage({
          taskId: task.id,
          toStage: "developing",
          expectedSpecVersion: task.specVersion,
          reason: "gate_rejected_rework"
        });
      } else {
        store.appendMessage({
          taskId: task.id,
          senderKind: "system",
          senderId: "blind-review",
          content: `\u72EC\u7ACB\u76F2\u5BA1\u591A\u6B21\u8981\u6C42\u8FD4\u5DE5\u5E76\u89E6\u53D1\u7194\u65AD\uFF08${evaluation.reason}\uFF09\uFF0C\u8BF7\u4EBA\u5DE5\u4ECB\u5165\u786E\u8BA4\u3002`
        });
      }
      return;
    }
    const report = writeDeliveryReportHtml({
      dshHome: deps.dshHome,
      task,
      gate,
      implSummary: implSummary || lastImpl?.summary || "",
      reviewSummary: reviewText,
      branchName: wt?.branchName ?? null
    });
    await deps.previewManager.registerPreview({
      taskId: task.id,
      kind: "doc_media",
      docRoot: report.docRoot,
      artifactHash: gate.artifactHash,
      metadata: { entryFile: report.entryFile }
    });
    store.transitionStage({
      taskId: task.id,
      toStage: "testing",
      expectedSpecVersion: task.specVersion,
      reason: "gate_passed"
    });
    store.appendMessage({
      taskId: task.id,
      senderKind: "system",
      senderId: "task-board",
      content: "\u53CC\u5173\u81EA\u52A8\u68C0\u67E5\u4E0E\u72EC\u7ACB\u76F2\u5BA1\u5DF2\u901A\u8FC7\uFF0C\u5DF2\u751F\u6210\u6C99\u7BB1\u4EA4\u4ED8\u62A5\u544A\uFF0C\u8BF7\u4F60\u9884\u89C8\u5E76\u6838\u5BF9\u9A8C\u6536\u3002"
    });
  } catch (err) {
    if (revRunId) {
      try {
        store.completeRun({
          runId: revRunId,
          submittedSpecVersion: task.specVersion,
          outcome: "failed",
          summary: err instanceof Error ? err.message : String(err)
        });
      } catch {
      }
    }
    if (!abort.signal.aborted && !deps.isStopped()) {
      deps.logWarn?.("dsh-task-board: blind review failed", err);
      store.appendMessage({
        taskId: task.id,
        senderKind: "system",
        senderId: "blind-review",
        content: `\u72EC\u7ACB\u76F2\u5BA1\u4F1A\u8BDD\u5F02\u5E38\uFF1A${err instanceof Error ? err.message : String(err)}`
      });
    }
  } finally {
    deps.clearInFlight(taskId, abort);
  }
}

// src/dsh-orchestrator-worktree.ts
import { existsSync as existsSync9 } from "node:fs";
function prepareTaskExecutionWorktree(deps) {
  if (!deps.project.isGitRepo) {
    return { execCwd: deps.project.rootPath, branchName: null, baseHeadSha: null };
  }
  const existingWt = getTaskWorktree(deps.store, deps.task.id);
  if (existingWt && existsSync9(existingWt.worktreePath)) {
    return {
      execCwd: existingWt.worktreePath,
      branchName: existingWt.branchName,
      baseHeadSha: existingWt.baseHeadSha
    };
  }
  const wt = createTaskWorktree({
    projectRoot: deps.project.rootPath,
    projectId: deps.project.id,
    taskId: deps.task.id,
    dshHome: deps.dshHome
  });
  upsertTaskWorktree(deps.store, {
    taskId: deps.task.id,
    projectId: deps.project.id,
    worktreePath: wt.worktreePath,
    branchName: wt.branchName,
    baseHeadSha: wt.baseHeadSha
  });
  attachWorkspaceNodeModulesJunctions(deps.project.rootPath, wt.worktreePath);
  return { execCwd: wt.worktreePath, branchName: wt.branchName, baseHeadSha: wt.baseHeadSha };
}
function commitWorktreeChangesIfClean(input) {
  if (!input.isGitRepo || !input.branchName) return false;
  const preGate = runMechanicalGate({ worktreePath: input.execCwd, baseRef: input.baseHeadSha ?? void 0 });
  if (preGate.pathPolicy.status === "blocked") return false;
  const st = runGit(input.execCwd, ["status", "--porcelain=v1"]);
  if (!st.ok || st.stdout.trim().length === 0) return false;
  const addRes = runGit(input.execCwd, ["add", "-A", "--", ".", ":!node_modules"]);
  if (!addRes.ok) {
    input.logger?.warn?.("dsh-task-board: worktree git add failed:", addRes.stderr);
    return false;
  }
  const commitRes = runGit(input.execCwd, [
    "-c",
    "user.name=DSH Task Board",
    "-c",
    "user.email=tb@local.invalid",
    "commit",
    "-m",
    `feat(task): ${input.task.title.slice(0, 60)} (v${input.task.specVersion})`
  ]);
  if (!commitRes.ok) {
    input.logger?.warn?.("dsh-task-board: worktree git commit failed:", commitRes.stderr);
    return false;
  }
  return true;
}
async function executeImplementPhase(deps, task0, project) {
  const abort = new AbortController();
  deps.setInFlight(task0.id, { role: "implement", specVersion: task0.specVersion, sessionId: "", abort });
  let runId = null;
  let implSessionId = "";
  let implSummary = "";
  let nodeId = "";
  try {
    const picked = await pickOrchestratorNodeId({
      store: deps.store,
      discovery: deps.discovery,
      task: task0,
      role: "implement"
    });
    if (!picked) {
      deps.store.markStoppedOffline(task0.id, task0.assignedNodeId || "dsh:default", "\u672C\u673A\u6682\u65E0\u5728\u7EBF DSH \u6A21\u578B\u8282\u70B9");
      return null;
    }
    nodeId = picked;
    if (abort.signal.aborted || deps.isStopped()) return null;
    let current = task0;
    if (current.stage === "queued") {
      current = deps.harnessPool.dispatchOrClaimTask({
        taskId: current.id,
        nodeId,
        expectedSpecVersion: current.specVersion
      });
    }
    const wt = prepareTaskExecutionWorktree({ store: deps.store, task: current, project, dshHome: deps.dshHome });
    implSessionId = await createRealOrchestratorSession({
      sc: deps.sc,
      workspaceRegistry: deps.workspaceRegistry,
      discovery: deps.discovery,
      cwd: wt.execCwd,
      title: `[\u5F00\u53D1] ${current.title.slice(0, 28)}`,
      nodeId,
      signal: abort.signal,
      logger: deps.logger
    });
    if (abort.signal.aborted || deps.isStopped()) {
      safeCancelOrchestratorSession(deps.sc, implSessionId);
      return null;
    }
    deps.setInFlight(task0.id, { role: "implement", specVersion: current.specVersion, sessionId: implSessionId, abort });
    const run = deps.store.registerRun({
      taskId: current.id,
      specVersion: current.specVersion,
      role: "implement",
      nodeId,
      sessionId: implSessionId
    });
    runId = run.id;
    deps.store.appendMessage({
      taskId: current.id,
      senderKind: "ai",
      senderId: nodeId,
      senderSessionId: implSessionId,
      content: project.isGitRepo ? `\u5DF2\u521B\u5EFA\u4ED3\u5916\u9694\u79BB\u526F\u672C\uFF08\u5206\u652F \`${wt.branchName}\`\uFF09\u5E76\u62C9\u8D77\u672C\u673A DSH \u4F1A\u8BDD\u5F00\u59CB\u5B9E\u73B0\u3002\u4F60\u53EF\u4EE5\u70B9\u51FB\u300C\u67E5\u770B AI \u6267\u884C\u8FC7\u7A0B\u300D\u5B9E\u65F6\u56F4\u89C2\u3002` : "\u5DF2\u62C9\u8D77\u672C\u673A DSH \u4F1A\u8BDD\u5728\u76EE\u5F55\u5185\u4E32\u884C\u5B9E\u73B0\uFF08\u975E Git \u6587\u4EF6\u5939\u65E0\u5206\u652F\u9694\u79BB\uFF09\u3002"
    });
    const prompt = buildImplementPrompt({
      task: current,
      execCwd: wt.execCwd,
      isGitWorktree: project.isGitRepo,
      recentMessages: deps.store.listMessages(current.id)
    });
    const promoted = await promoteTaskAttachmentsToPromptParts({
      store: deps.store,
      taskId: current.id,
      sessionId: implSessionId,
      dshHome: deps.dshHome,
      fileUploads: deps.fileUploads,
      signal: abort.signal,
      logger: deps.logger
    });
    const turnRes = await runOrchestratorTurn({
      sc: deps.sc,
      turnTimeoutMs: deps.turnTimeoutMs,
      sessionId: implSessionId,
      promptText: prompt,
      afterSeq: -1,
      signal: abort.signal,
      promoted,
      logger: deps.logger
    });
    implSummary = turnRes.text || "\u5F00\u53D1\u4F1A\u8BDD\u5DF2\u5B8C\u6210\u6267\u884C\u3002";
    if (!deps.isTaskStillValid(task0.id, current.specVersion, abort.signal)) {
      deps.store.completeRun({
        runId: run.id,
        submittedSpecVersion: current.specVersion,
        outcome: "failed",
        summary: "Cancelled or fenced by newer specVersion"
      });
      return null;
    }
    commitWorktreeChangesIfClean({
      execCwd: wt.execCwd,
      branchName: wt.branchName,
      baseHeadSha: wt.baseHeadSha,
      isGitRepo: project.isGitRepo,
      task: current,
      logger: deps.logger
    });
    deps.store.completeRun({
      runId: run.id,
      submittedSpecVersion: current.specVersion,
      outcome: "accepted",
      summary: implSummary.slice(0, 400)
    });
    deps.store.transitionStage({
      taskId: current.id,
      toStage: "verifying",
      expectedSpecVersion: current.specVersion,
      reason: "implement_completed"
    });
    deps.store.appendMessage({
      taskId: current.id,
      senderKind: "ai",
      senderId: nodeId,
      senderSessionId: implSessionId,
      content: `\u5F00\u53D1\u5DF2\u5B8C\u6210\uFF0C\u51C6\u5907\u8FDB\u5165\u53CC\u5173\u81EA\u52A8\u68C0\u67E5\uFF1A
${implSummary.slice(0, 600)}`
    });
    return { implSummary, implSessionId, nodeId };
  } catch (err) {
    if (runId) {
      try {
        deps.store.completeRun({
          runId,
          submittedSpecVersion: task0.specVersion,
          outcome: "failed",
          summary: err instanceof Error ? err.message : String(err)
        });
      } catch {
      }
    }
    if (!abort.signal.aborted && !deps.isStopped()) {
      deps.store.appendMessage({
        taskId: task0.id,
        senderKind: "system",
        senderId: "orchestrator",
        content: `\u5F00\u53D1\u4F1A\u8BDD\u5F02\u5E38\u4E2D\u65AD\uFF1A${err instanceof Error ? err.message : String(err)}`
      });
    }
    return null;
  } finally {
    deps.clearInFlight(task0.id, abort);
  }
}

// src/dsh-session-orchestrator.ts
var DshSessionOrchestrator = class {
  store;
  bus;
  harnessPool;
  previewManager;
  sc;
  workspaceRegistry;
  fileUploads;
  getFileUploads;
  modelDiscovery;
  getModelDiscovery;
  dshHome;
  turnTimeoutMs;
  logger;
  inFlight = /* @__PURE__ */ new Map();
  exploreSessionByTask = /* @__PURE__ */ new Map();
  unsubBus = null;
  stopped = false;
  constructor(options) {
    this.store = options.store;
    this.bus = options.bus;
    this.harnessPool = options.harnessPool;
    this.previewManager = options.previewManager;
    this.sc = options.sessionController;
    this.workspaceRegistry = options.workspaceRegistry;
    this.fileUploads = options.fileUploads;
    this.getFileUploads = options.getFileUploads;
    this.modelDiscovery = options.modelDiscovery;
    this.getModelDiscovery = options.getModelDiscovery;
    this.dshHome = options.dshHome;
    this.turnTimeoutMs = Math.max(5e3, options.turnTimeoutMs ?? 18e4);
    this.logger = options.logger;
  }
  start() {
    if (this.unsubBus || this.stopped) return;
    this.unsubBus = this.bus.subscribe((ev) => this.handleEvent(ev));
  }
  stop() {
    this.stopped = true;
    if (this.unsubBus) {
      this.unsubBus();
      this.unsubBus = null;
    }
    for (const [taskId, turn] of this.inFlight) {
      turn.abort.abort();
      safeCancelOrchestratorSession(this.sc, turn.sessionId);
      this.inFlight.delete(taskId);
    }
  }
  getStatus() {
    return {
      attached: !this.stopped && this.unsubBus !== null,
      activeTurnCount: this.inFlight.size,
      activeTurns: Array.from(this.inFlight.entries()).map(([taskId, t]) => ({
        taskId,
        role: t.role,
        specVersion: t.specVersion,
        sessionId: t.sessionId
      }))
    };
  }
  retryTask(taskId) {
    if (this.stopped) return { scheduled: false, reason: "orchestrator_stopped" };
    if (this.inFlight.has(taskId)) return { scheduled: false, reason: "already_running" };
    const task = this.store.getTask(taskId);
    if (!task) return { scheduled: false, reason: "task_not_found" };
    if (task.paused) return { scheduled: false, reason: "task_paused" };
    if (task.stage === "confirm") {
      this.schedule(() => this.runExploreTurn(taskId));
      return { scheduled: true, reason: "explore_scheduled" };
    }
    if (task.stage === "queued" || task.stage === "developing") {
      this.schedule(() => this.runImplementAndVerify(taskId));
      return { scheduled: true, reason: "implement_scheduled" };
    }
    if (task.stage === "verifying") {
      this.schedule(() => this.runVerifyAndReview(taskId, ""));
      return { scheduled: true, reason: "verify_scheduled" };
    }
    return { scheduled: false, reason: `stage_${task.stage}_not_auto_runnable` };
  }
  schedule(work) {
    if (this.stopped) return;
    queueMicrotask(() => {
      if (this.stopped) return;
      void work().catch((err) => this.logger?.warn?.("dsh-task-board: orchestrator task error:", err));
    });
  }
  handleEvent(ev) {
    if (this.stopped || !ev.taskId) return;
    const taskId = ev.taskId;
    if (ev.type === "task.spec_bumped" || ev.type === "task.paused" || ev.type === "task.cancelled") {
      this.abortTask(taskId);
      return;
    }
    if (ev.type === "task.created") {
      const task = this.store.getTask(taskId);
      if (task && task.stage === "confirm" && !task.paused) this.schedule(() => this.runExploreTurn(taskId));
      return;
    }
    if (ev.type === "task.message_added") {
      const msg = ev.payload.message;
      if (msg?.senderKind !== "human") return;
      const task = this.store.getTask(taskId);
      if (task && task.stage === "confirm" && !task.paused) this.schedule(() => this.runExploreTurn(taskId));
      return;
    }
    if (ev.type === "task.spec_locked") {
      const task = this.store.getTask(taskId);
      if (task && task.stage === "queued" && !task.paused) this.schedule(() => this.runImplementAndVerify(taskId));
      return;
    }
    if (ev.type === "task.stage_changed") {
      const toStage = ev.payload.toStage;
      const reason = String(ev.payload.reason ?? "");
      if (toStage === "queued") {
        this.schedule(() => this.runImplementAndVerify(taskId));
      } else if (toStage === "developing" && (reason === "gate_rejected_rework" || reason === "pr_review_rework" || reason === "drag_move" || reason === "mobile_drag_move")) {
        this.schedule(() => this.runImplementAndVerify(taskId));
      } else if (toStage === "verifying" && !this.inFlight.has(taskId)) {
        this.schedule(() => this.runVerifyAndReview(taskId, ""));
      }
      return;
    }
    if (ev.type === "task.reassigned") {
      const task = this.store.getTask(taskId);
      if (!task || task.paused || this.isExternalNode(task.assignedNodeId) || this.isExternalNode(task.claimedByNodeId)) return;
      if (task.stage === "confirm") this.schedule(() => this.runExploreTurn(taskId));
      else if (task.stage === "queued" || task.stage === "developing") this.schedule(() => this.runImplementAndVerify(taskId));
      else if (task.stage === "verifying" && !this.isExternalNode(task.reviewerNodeId)) this.schedule(() => this.runVerifyAndReview(taskId, ""));
      return;
    }
    if (ev.type === "task.testing_verdict") {
      const verdict = String(ev.payload.verdict ?? "");
      if (verdict === "partial_pass" || verdict === "reject_impl") this.schedule(() => this.runImplementAndVerify(taskId));
      else if (verdict === "reject_spec") this.schedule(() => this.runExploreTurn(taskId));
      return;
    }
    if (ev.type === "task.resumed") {
      const task = this.store.getTask(taskId);
      if (!task) return;
      if (task.stage === "developing" || task.stage === "queued") this.schedule(() => this.runImplementAndVerify(taskId));
      else if (task.stage === "verifying") this.schedule(() => this.runVerifyAndReview(taskId, ""));
    }
  }
  abortTask(taskId) {
    const active = this.inFlight.get(taskId);
    if (!active) return;
    active.abort.abort();
    safeCancelOrchestratorSession(this.sc, active.sessionId);
    this.inFlight.delete(taskId);
  }
  isTaskStillValid(taskId, expectedSpecVersion, signal) {
    if (this.stopped || signal.aborted) return null;
    const latest = this.store.getTask(taskId);
    if (!latest || latest.paused || latest.stage === "cancelled" || latest.stage === "done") return null;
    if (latest.specVersion !== expectedSpecVersion) return null;
    return latest;
  }
  resolveDiscovery() {
    return this.getModelDiscovery?.() ?? this.modelDiscovery ?? null;
  }
  resolveFileUploads() {
    return this.getFileUploads?.() ?? this.fileUploads;
  }
  isExternalNode(nodeId) {
    if (!nodeId) return false;
    return this.store.getNode(nodeId)?.kind === "external_agent";
  }
  async runExploreTurn(taskId) {
    if (this.stopped || this.inFlight.has(taskId)) return;
    const task = this.store.getTask(taskId);
    if (!task || task.paused || task.stage !== "confirm") return;
    if (this.isExternalNode(task.assignedNodeId) || this.isExternalNode(task.claimedByNodeId)) return;
    const project = this.store.getProject(task.projectId);
    if (!project) return;
    const abort = new AbortController();
    this.inFlight.set(taskId, { role: "explore", specVersion: task.specVersion, sessionId: "", abort });
    let sessionId = "";
    let runId = null;
    try {
      const nodeId = await pickOrchestratorNodeId({
        store: this.store,
        discovery: this.resolveDiscovery(),
        task,
        role: "explore"
      });
      if (!nodeId) {
        this.store.markStoppedOffline(task.id, task.assignedNodeId || "dsh:default", "\u672C\u673A\u6682\u65E0\u5728\u7EBF DSH \u6A21\u578B\u8282\u70B9");
        return;
      }
      if (abort.signal.aborted || this.stopped) return;
      const cached = this.exploreSessionByTask.get(taskId);
      let afterSeq = -1;
      if (cached) {
        sessionId = cached.sessionId;
        afterSeq = cached.lastCursor;
      } else {
        sessionId = await createRealOrchestratorSession({
          sc: this.sc,
          workspaceRegistry: this.workspaceRegistry,
          discovery: this.resolveDiscovery(),
          cwd: project.rootPath,
          title: `[\u6478\u5E95] ${task.title.slice(0, 28)}`,
          nodeId,
          signal: abort.signal,
          attachWorkspaceName: project.name,
          logger: this.logger
        });
      }
      if (abort.signal.aborted || this.stopped) {
        safeCancelOrchestratorSession(this.sc, sessionId);
        return;
      }
      this.inFlight.set(taskId, { role: "explore", specVersion: task.specVersion, sessionId, abort });
      const run = this.store.registerRun({
        taskId: task.id,
        specVersion: task.specVersion,
        role: "research",
        nodeId,
        sessionId
      });
      runId = run.id;
      const prompt = buildExplorePrompt({
        task,
        projectRoot: project.rootPath,
        projectName: project.name,
        recentMessages: this.store.listMessages(task.id)
      });
      const promoted = await promoteTaskAttachmentsToPromptParts({
        store: this.store,
        taskId: task.id,
        sessionId,
        dshHome: this.dshHome,
        fileUploads: this.resolveFileUploads(),
        signal: abort.signal,
        logger: this.logger
      });
      const result = await runOrchestratorTurn({
        sc: this.sc,
        turnTimeoutMs: this.turnTimeoutMs,
        sessionId,
        promptText: prompt,
        afterSeq,
        signal: abort.signal,
        promoted,
        logger: this.logger
      });
      this.exploreSessionByTask.set(taskId, { sessionId, lastCursor: result.cursor });
      if (!this.isTaskStillValid(taskId, task.specVersion, abort.signal)) {
        this.store.completeRun({
          runId: run.id,
          submittedSpecVersion: task.specVersion,
          outcome: "failed",
          summary: "Cancelled or fenced by newer specVersion"
        });
        return;
      }
      const replyText = result.text || "\uFF08\u672C\u673A DSH \u4F1A\u8BDD\u5DF2\u5B8C\u6210\u6478\u5E95\u4F46\u672A\u8FD4\u56DE\u6587\u672C\uFF0C\u53EF\u70B9\u51FB\u300C\u67E5\u770B AI \u6267\u884C\u8FC7\u7A0B\u300D\u67E5\u770B\u5B8C\u6574\u8F68\u8FF9\u3002\uFF09";
      this.store.completeRun({ runId: run.id, submittedSpecVersion: task.specVersion, outcome: "accepted", summary: replyText.slice(0, 300) });
      this.store.appendMessage({ taskId: task.id, senderKind: "ai", senderId: nodeId, senderSessionId: sessionId, content: replyText });
    } catch (err) {
      if (runId) {
        try {
          this.store.completeRun({
            runId,
            submittedSpecVersion: task.specVersion,
            outcome: "failed",
            summary: err instanceof Error ? err.message : String(err)
          });
        } catch {
        }
      }
      if (!abort.signal.aborted && !this.stopped) {
        this.store.appendMessage({
          taskId: task.id,
          senderKind: "system",
          senderId: "orchestrator",
          content: `\u6478\u5E95\u4F1A\u8BDD\u6267\u884C\u5931\u8D25\uFF1A${err instanceof Error ? err.message : String(err)}\u3002\u4F60\u53EF\u5728\u62BD\u5C49\u7EE7\u7EED\u7559\u8A00\u91CD\u8BD5\u3002`
        });
      }
    } finally {
      if (this.inFlight.get(taskId)?.abort === abort) this.inFlight.delete(taskId);
    }
  }
  async runImplementAndVerify(taskId) {
    if (this.stopped || this.inFlight.has(taskId)) return;
    const task0 = this.store.getTask(taskId);
    if (!task0 || task0.paused || task0.stage !== "queued" && task0.stage !== "developing") return;
    if (this.isExternalNode(task0.assignedNodeId) || this.isExternalNode(task0.claimedByNodeId)) return;
    const project = this.store.getProject(task0.projectId);
    if (!project) return;
    const handoff = await executeImplementPhase(
      {
        store: this.store,
        harnessPool: this.harnessPool,
        sc: this.sc,
        workspaceRegistry: this.workspaceRegistry,
        discovery: this.resolveDiscovery(),
        fileUploads: this.resolveFileUploads(),
        dshHome: this.dshHome,
        turnTimeoutMs: this.turnTimeoutMs,
        isStopped: () => this.stopped,
        setInFlight: (id, turn) => this.inFlight.set(id, turn),
        clearInFlight: (id, abort) => {
          if (this.inFlight.get(id)?.abort === abort) this.inFlight.delete(id);
        },
        isTaskStillValid: (id, specV, sig) => this.isTaskStillValid(id, specV, sig),
        logger: this.logger
      },
      task0,
      project
    );
    if (handoff) {
      await this.runVerifyAndReview(taskId, handoff.implSummary, handoff.implSessionId, handoff.nodeId);
    }
  }
  async runVerifyAndReview(taskId, implSummary, explicitImplSessionId, explicitImplNodeId) {
    await executeVerifyAndReview(
      {
        store: this.store,
        previewManager: this.previewManager,
        dshHome: this.dshHome,
        isStopped: () => this.stopped,
        hasInFlight: (id) => this.inFlight.has(id),
        setInFlight: (id, turn) => this.inFlight.set(id, turn),
        clearInFlight: (id, abort) => {
          if (this.inFlight.get(id)?.abort === abort) this.inFlight.delete(id);
        },
        resolveProject: (pid) => this.store.getProject(pid),
        pickNodeId: (t, role, forbid) => pickOrchestratorNodeId({
          store: this.store,
          discovery: this.resolveDiscovery(),
          task: t,
          role,
          forbidNodeId: forbid
        }),
        createRealSession: (cwd, title, nodeId, sig) => createRealOrchestratorSession({
          sc: this.sc,
          workspaceRegistry: this.workspaceRegistry,
          discovery: this.resolveDiscovery(),
          cwd,
          title,
          nodeId,
          signal: sig,
          logger: this.logger
        }),
        cancelSession: (sid) => safeCancelOrchestratorSession(this.sc, sid),
        runTurn: (sid, prompt, afterSeq, sig) => runOrchestratorTurn({
          sc: this.sc,
          turnTimeoutMs: this.turnTimeoutMs,
          sessionId: sid,
          promptText: prompt,
          afterSeq,
          signal: sig,
          logger: this.logger
        }),
        isTaskStillValid: (id, specV, sig) => this.isTaskStillValid(id, specV, sig),
        logWarn: (msg, err) => this.logger?.warn?.(msg, err)
      },
      taskId,
      implSummary,
      explicitImplSessionId,
      explicitImplNodeId
    );
  }
};

// src/http-routes-attachments.ts
import { createHash as createHash5, randomUUID as randomUUID4 } from "node:crypto";
import {
  createReadStream as createReadStream2,
  createWriteStream,
  existsSync as existsSync10,
  readFileSync as readFileSync5,
  renameSync as renameSync2,
  statSync as statSync3,
  unlinkSync as unlinkSync5,
  writeFileSync as writeFileSync3
} from "node:fs";
import { join as join8 } from "node:path";

// src/attachment-security.ts
var MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
var MAX_IMAGE_DIMENSION = 8192;
var MAX_IMAGE_PIXELS = 335e5;
var MAX_GIF_DIMENSION = 4096;
var MAX_PNG_METADATA_BYTES = 256 * 1024;
var MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "text/plain": "txt"
};
var FORBIDDEN_MIMES = /* @__PURE__ */ new Set([
  "image/svg+xml",
  "text/html",
  "application/xhtml+xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "application/x-javascript"
]);
var FORBIDDEN_EXTENSIONS = /* @__PURE__ */ new Set([
  ".svg",
  ".svgz",
  ".html",
  ".htm",
  ".xhtml",
  ".js",
  ".mjs",
  ".cjs"
]);
var PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
var PNG_METADATA_CHUNKS = /* @__PURE__ */ new Set(["zTXt", "iCCP", "iTXt", "tEXt"]);
var UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });
function rejectMime(message, details) {
  throw new BoardDomainError("ATTACHMENT_MIME_MISMATCH", message, 415, details);
}
function normalizeDeclaredMime(raw) {
  if (!raw) return "";
  const base = raw.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (base === "image/jpg") return "image/jpeg";
  return base;
}
function sanitizeAttachmentFilename(rawName) {
  const raw = (rawName ?? "").replace(/[\x00-\x1f\x7f]/g, "").trim();
  const base = raw.split(/[\\/]/).pop()?.trim() ?? "";
  const cleaned = base.replace(/[:<>|?*"]/g, "_").replace(/\.\.+/g, ".").replace(/^\.+/, "").trim().slice(0, 120);
  return cleaned || "attachment";
}
function buildAttachmentContentDisposition(filename, disposition) {
  const safe = sanitizeAttachmentFilename(filename);
  const asciiFallback = safe.replace(/[^\x20-\x7e]/g, "_").replace(/["\\;]/g, "_") || "attachment";
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}
function assertDimensionsWithinCap(width, height, maxDim, format) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    rejectMime(`Invalid ${format} image dimensions`, { format, width, height });
  }
  if (width > maxDim || height > maxDim) {
    rejectMime(`${format} dimensions ${width}x${height} exceed ${maxDim}x${maxDim} limit`, {
      reason: "PIXEL_BOMB",
      format,
      width,
      height,
      maxDim
    });
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    rejectMime(
      `${format} total pixel count (${width * height}) exceeds ${MAX_IMAGE_PIXELS} limit`,
      { reason: "PIXEL_BOMB", format, width, height, maxPixels: MAX_IMAGE_PIXELS }
    );
  }
}
function inspectPng(buf) {
  if (buf.length < 33) {
    rejectMime("Truncated PNG image");
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let sawIhdr = false;
  let sawIend = false;
  let cumulativeMetadataBytes = 0;
  while (offset < buf.length) {
    if (offset + 12 > buf.length) {
      rejectMime("Truncated PNG chunk header");
    }
    const chunkLen = buf.readUInt32BE(offset);
    const chunkType = buf.subarray(offset + 4, offset + 8).toString("latin1");
    const dataStart = offset + 8;
    const chunkEnd = dataStart + chunkLen + 4;
    if (chunkLen > 2147483647 || chunkEnd > buf.length) {
      rejectMime(`Malformed PNG chunk "${chunkType}" extends beyond file boundary`);
    }
    if (!sawIhdr) {
      if (chunkType !== "IHDR" || chunkLen !== 13) {
        rejectMime("PNG must begin with a valid 13-byte IHDR chunk");
      }
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      assertDimensionsWithinCap(width, height, MAX_IMAGE_DIMENSION, "PNG");
      sawIhdr = true;
    } else if (PNG_METADATA_CHUNKS.has(chunkType)) {
      cumulativeMetadataBytes += chunkLen;
      if (cumulativeMetadataBytes > MAX_PNG_METADATA_BYTES) {
        rejectMime(
          `PNG metadata chunks (${cumulativeMetadataBytes} B) exceed ${MAX_PNG_METADATA_BYTES} B limit`,
          { reason: "PNG_METADATA_BOMB", metadataBytes: cumulativeMetadataBytes }
        );
      }
    }
    if (chunkType === "IEND") {
      if (chunkLen !== 0) {
        rejectMime("PNG IEND chunk must have zero length");
      }
      if (chunkEnd < buf.length) {
        rejectMime("Trailing bytes detected after PNG IEND chunk (polyglot payload rejected)", {
          reason: "TRAILING_BYTES_POLYGLOT",
          format: "PNG",
          trailingBytes: buf.length - chunkEnd
        });
      }
      sawIend = true;
      break;
    }
    offset = chunkEnd;
  }
  if (!sawIhdr || !sawIend) {
    rejectMime("PNG image missing required IHDR or IEND chunk");
  }
  return { width, height };
}
var JPEG_SOF_MARKERS = /* @__PURE__ */ new Set([
  192,
  193,
  194,
  195,
  197,
  198,
  199,
  201,
  202,
  203,
  205,
  206,
  207
]);
function inspectJpeg(buf) {
  if (buf.length < 4 || buf[0] !== 255 || buf[1] !== 216) {
    rejectMime("Malformed JPEG header");
  }
  let pos = 2;
  let width = 0;
  let height = 0;
  let sawSof = false;
  let sawEoi = false;
  while (pos < buf.length) {
    if (buf[pos] !== 255) {
      rejectMime("Malformed JPEG marker alignment");
    }
    while (pos < buf.length && buf[pos] === 255) pos += 1;
    if (pos >= buf.length) {
      rejectMime("Truncated JPEG marker");
    }
    const marker = buf[pos];
    pos += 1;
    if (marker === 217) {
      if (pos < buf.length) {
        rejectMime("Trailing bytes detected after JPEG EOI marker (polyglot payload rejected)", {
          reason: "TRAILING_BYTES_POLYGLOT",
          format: "JPEG",
          trailingBytes: buf.length - pos
        });
      }
      sawEoi = true;
      break;
    }
    if (marker === 1 || marker >= 208 && marker <= 215) {
      continue;
    }
    if (pos + 2 > buf.length) {
      rejectMime("Truncated JPEG segment length");
    }
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) {
      rejectMime("Invalid JPEG segment length");
    }
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 7) rejectMime("Truncated JPEG SOF segment");
      height = buf.readUInt16BE(pos + 3);
      width = buf.readUInt16BE(pos + 5);
      assertDimensionsWithinCap(width, height, MAX_IMAGE_DIMENSION, "JPEG");
      sawSof = true;
    }
    pos += segLen;
    if (marker === 218) {
      let foundNextMarker = false;
      while (pos < buf.length) {
        if (buf[pos] !== 255) {
          pos += 1;
          continue;
        }
        const markerStart = pos;
        while (pos < buf.length && buf[pos] === 255) pos += 1;
        if (pos >= buf.length) {
          rejectMime("Truncated JPEG entropy scan data");
        }
        const nextByte = buf[pos];
        if (nextByte === 0 || nextByte >= 208 && nextByte <= 215) {
          pos += 1;
          continue;
        }
        pos = markerStart;
        foundNextMarker = true;
        break;
      }
      if (!foundNextMarker) {
        rejectMime("JPEG image missing EOI marker");
      }
    }
  }
  if (!sawSof || !sawEoi) {
    rejectMime("JPEG image missing required SOF frame dimensions or EOI marker");
  }
  return { width, height };
}
function inspectWebp(buf) {
  if (buf.length < 21) rejectMime("Truncated WebP image");
  const riffSize = buf.readUInt32LE(4);
  const expectedLen = 8 + riffSize;
  if (expectedLen < buf.length) {
    rejectMime("Trailing bytes detected after WebP RIFF container (polyglot payload rejected)", {
      reason: "TRAILING_BYTES_POLYGLOT",
      format: "WebP",
      trailingBytes: buf.length - expectedLen
    });
  }
  if (expectedLen > buf.length) {
    rejectMime("Truncated WebP RIFF container");
  }
  const chunk = buf.subarray(12, 16).toString("latin1");
  let width = 0;
  let height = 0;
  if (chunk === "VP8X") {
    if (buf.length < 30) rejectMime("Truncated WebP VP8X header");
    width = 1 + (buf[24] | buf[25] << 8 | buf[26] << 16);
    height = 1 + (buf[27] | buf[28] << 8 | buf[29] << 16);
  } else if (chunk === "VP8 ") {
    if (buf.length < 30 || buf[23] !== 157 || buf[24] !== 1 || buf[25] !== 42) {
      rejectMime("Malformed WebP VP8 keyframe header");
    }
    width = buf.readUInt16LE(26) & 16383;
    height = buf.readUInt16LE(28) & 16383;
  } else if (chunk === "VP8L") {
    if (buf.length < 25 || buf[20] !== 47) {
      rejectMime("Malformed WebP VP8L header");
    }
    const bits = buf.readUInt32LE(21);
    width = (bits & 16383) + 1;
    height = (bits >> 14 & 16383) + 1;
  } else {
    rejectMime(`Unsupported WebP chunk "${chunk}"`);
  }
  assertDimensionsWithinCap(width, height, MAX_IMAGE_DIMENSION, "WebP");
  return { width, height };
}
function skipGifSubBlocks(buf, startPos) {
  let pos = startPos;
  while (pos < buf.length) {
    const subLen = buf[pos++];
    if (subLen === 0) return pos;
    if (pos + subLen > buf.length) {
      rejectMime("Truncated GIF data sub-block");
    }
    pos += subLen;
  }
  rejectMime("Unterminated GIF data sub-block sequence");
}
function inspectGif(buf) {
  if (buf.length < 14) rejectMime("Truncated GIF image");
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  assertDimensionsWithinCap(width, height, MAX_GIF_DIMENSION, "GIF");
  const packed = buf[10];
  let pos = 13;
  if ((packed & 128) !== 0) {
    const gctBytes = 3 * (1 << (packed & 7) + 1);
    pos += gctBytes;
    if (pos >= buf.length) {
      rejectMime("Truncated GIF global color table");
    }
  }
  let sawTrailer = false;
  while (pos < buf.length) {
    const introducer = buf[pos++];
    if (introducer === 59) {
      if (pos < buf.length) {
        rejectMime("Trailing bytes detected after GIF trailer (polyglot payload rejected)", {
          reason: "TRAILING_BYTES_POLYGLOT",
          format: "GIF",
          trailingBytes: buf.length - pos
        });
      }
      sawTrailer = true;
      break;
    }
    if (introducer === 44) {
      if (pos + 9 > buf.length) {
        rejectMime("Truncated GIF image descriptor");
      }
      const frameW = buf.readUInt16LE(pos + 4);
      const frameH = buf.readUInt16LE(pos + 6);
      if (frameW > MAX_GIF_DIMENSION || frameH > MAX_GIF_DIMENSION || frameW * frameH > MAX_IMAGE_PIXELS) {
        rejectMime(`GIF frame dimensions ${frameW}x${frameH} exceed limit`, {
          reason: "PIXEL_BOMB",
          format: "GIF",
          width: frameW,
          height: frameH
        });
      }
      const imgPacked = buf[pos + 8];
      pos += 9;
      if ((imgPacked & 128) !== 0) {
        const lctBytes = 3 * (1 << (imgPacked & 7) + 1);
        pos += lctBytes;
      }
      if (pos >= buf.length) {
        rejectMime("Truncated GIF image LZW data");
      }
      pos += 1;
      pos = skipGifSubBlocks(buf, pos);
      continue;
    }
    if (introducer === 33) {
      if (pos >= buf.length) {
        rejectMime("Truncated GIF extension block");
      }
      pos += 1;
      pos = skipGifSubBlocks(buf, pos);
      continue;
    }
    rejectMime(`Malformed GIF block introducer 0x${introducer.toString(16)}`, {
      format: "GIF"
    });
  }
  if (!sawTrailer) {
    rejectMime("GIF image missing trailer byte", {
      reason: "TRAILING_BYTES_POLYGLOT",
      format: "GIF"
    });
  }
  return { width, height };
}
var ACTIVE_TEXT_PATTERNS = [
  /^\s*(?:<\?xml[\s\S]{0,400}?)?<svg\b/i,
  /<svg\b[^>]*xmlns\s*=\s*['"]http:\/\/www\.w3\.org\/2000\/svg['"]/i,
  /^\s*<!doctype\s+html\b/i,
  /^\s*<html\b/i,
  /<script\b/i,
  /<iframe\b/i,
  /<object\b/i,
  /<embed\b/i
];
function inspectPlainUtf8Text(buf) {
  if (buf.includes(0)) {
    rejectMime("Binary NUL byte (0x00) rejected in plain text attachment", {
      reason: "NUL_BYTE_IN_TEXT"
    });
  }
  let decoded;
  try {
    decoded = UTF8_DECODER.decode(buf);
  } catch {
    rejectMime("Unsupported binary file or invalid UTF-8 text", { reason: "INVALID_UTF8" });
  }
  const sample = decoded.replace(/^\ufeff/, "").slice(0, 8192);
  for (const pat of ACTIVE_TEXT_PATTERNS) {
    if (pat.test(sample)) {
      rejectMime("Active SVG/HTML/script markup is forbidden in attachments", {
        reason: "ACTIVE_MARKUP_FORBIDDEN"
      });
    }
  }
}
function getLowerExtension(filename) {
  const safe = sanitizeAttachmentFilename(filename);
  const dot = safe.lastIndexOf(".");
  return dot >= 0 ? safe.slice(dot).toLowerCase() : "";
}
function assertDeclaredCompatibility(sniffed, declaredMime, originalName) {
  if (declaredMime && declaredMime !== "application/octet-stream") {
    if (FORBIDDEN_MIMES.has(declaredMime)) {
      rejectMime(`Forbidden attachment MIME type "${declaredMime}"`, { declaredMime });
    }
    if (declaredMime !== sniffed) {
      rejectMime(`Declared MIME "${declaredMime}" does not match sniffed "${sniffed}"`, {
        declaredMime,
        sniffedMime: sniffed
      });
    }
  }
  const ext = getLowerExtension(originalName);
  if (ext && FORBIDDEN_EXTENSIONS.has(ext)) {
    rejectMime(`Forbidden attachment file extension "${ext}"`, { extension: ext });
  }
  if (sniffed === "text/plain" && (ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".gif")) {
    rejectMime(`Image file extension "${ext}" does not match plain text content`, {
      extension: ext,
      sniffedMime: sniffed
    });
  }
}
function sniffAndValidateAttachment(buf, options = {}) {
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new BoardDomainError(
      "ATTACHMENT_TOO_LARGE",
      `Attachment size (${buf.length} B) exceeds ${MAX_ATTACHMENT_BYTES} B limit`,
      413,
      { sizeBytes: buf.length, maxBytes: MAX_ATTACHMENT_BYTES }
    );
  }
  if (buf.length === 0) {
    throw new BoardDomainError("INVALID_INPUT", "Attachment payload must not be empty", 400);
  }
  const declaredMime = normalizeDeclaredMime(options.declaredMime);
  if (declaredMime && FORBIDDEN_MIMES.has(declaredMime)) {
    rejectMime(`Forbidden attachment MIME type "${declaredMime}"`, { declaredMime });
  }
  const ext = getLowerExtension(options.originalName);
  if (ext && FORBIDDEN_EXTENSIONS.has(ext)) {
    rejectMime(`Forbidden attachment file extension "${ext}"`, { extension: ext });
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    const { width, height } = inspectPng(buf);
    assertDeclaredCompatibility("image/png", declaredMime, options.originalName);
    return {
      mimeType: "image/png",
      extension: MIME_TO_EXT["image/png"],
      width,
      height,
      sizeBytes: buf.length
    };
  }
  if (buf.length >= 3 && buf[0] === 255 && buf[1] === 216 && buf[2] === 255) {
    const { width, height } = inspectJpeg(buf);
    assertDeclaredCompatibility("image/jpeg", declaredMime, options.originalName);
    return {
      mimeType: "image/jpeg",
      extension: MIME_TO_EXT["image/jpeg"],
      width,
      height,
      sizeBytes: buf.length
    };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("latin1") === "RIFF" && buf.subarray(8, 12).toString("latin1") === "WEBP") {
    const { width, height } = inspectWebp(buf);
    assertDeclaredCompatibility("image/webp", declaredMime, options.originalName);
    return {
      mimeType: "image/webp",
      extension: MIME_TO_EXT["image/webp"],
      width,
      height,
      sizeBytes: buf.length
    };
  }
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("latin1") === "GIF87a" || buf.subarray(0, 6).toString("latin1") === "GIF89a")) {
    const { width, height } = inspectGif(buf);
    assertDeclaredCompatibility("image/gif", declaredMime, options.originalName);
    return {
      mimeType: "image/gif",
      extension: MIME_TO_EXT["image/gif"],
      width,
      height,
      sizeBytes: buf.length
    };
  }
  inspectPlainUtf8Text(buf);
  assertDeclaredCompatibility("text/plain", declaredMime, options.originalName);
  return {
    mimeType: "text/plain",
    extension: MIME_TO_EXT["text/plain"],
    width: null,
    height: null,
    sizeBytes: buf.length
  };
}

// src/http-routes-attachments.ts
var MAX_THUMBNAIL_BYTES = 256 * 1024;
var SMALL_IMAGE_THUMB_FALLBACK_BYTES = 200 * 1024;
var MAX_MULTIPART_HEADER_BYTES = 64 * 1024;
function safeUnlink(path) {
  if (!path) return;
  try {
    if (existsSync10(path)) unlinkSync5(path);
  } catch {
  }
}
function decodeHeaderFilename(rawHeader) {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!raw) return "attachment";
  try {
    return sanitizeAttachmentFilename(decodeURIComponent(raw));
  } catch {
    return sanitizeAttachmentFilename(raw);
  }
}
function readSingleHeader2(req, name2) {
  const v = req.headers[name2];
  if (typeof v === "string") return v.trim();
  if (Array.isArray(v) && typeof v[0] === "string") return v[0].trim();
  return "";
}
function extractMultipartBoundary(contentType) {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const boundary = (m?.[1] ?? m?.[2] ?? "").trim();
  if (!boundary || boundary.length > 128) return null;
  return boundary;
}
function parsePartHeaderMeta(headerBlock) {
  let filename = null;
  let mimeType = "";
  for (const line of headerBlock.split(/\r?\n/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const k = line.slice(0, colon).trim().toLowerCase();
    const v = line.slice(colon + 1).trim();
    if (k === "content-disposition") {
      const extMatch = /filename\*=(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(v);
      if (extMatch?.[1]) {
        try {
          filename = sanitizeAttachmentFilename(decodeURIComponent(extMatch[1].trim()));
        } catch {
          filename = sanitizeAttachmentFilename(extMatch[1].trim());
        }
      } else {
        const plainMatch = /filename="([^"]*)"|filename=([^;\s]+)/i.exec(v);
        const rawName = plainMatch?.[1] ?? plainMatch?.[2];
        if (rawName !== void 0) filename = sanitizeAttachmentFilename(rawName);
      }
    } else if (k === "content-type") {
      mimeType = v.split(";", 1)[0]?.trim().toLowerCase() ?? "";
    }
  }
  return { filename, mimeType };
}
async function destroyWriteStreamAndUnlink(ws, tempPath) {
  ws.on("error", () => {
  });
  if (!ws.closed) {
    await new Promise((resolveClose) => {
      const done = () => resolveClose();
      ws.once("close", done);
      ws.destroy();
      if (ws.closed) resolveClose();
    });
  }
  safeUnlink(tempPath);
}
async function closeWriteStream(ws) {
  if (ws.closed || ws.destroyed) return;
  await new Promise((resolveEnd, rejectEnd) => {
    ws.once("finish", resolveEnd);
    ws.once("error", rejectEnd);
    ws.end();
  });
}
async function streamOctetBodyToTemp(req, tempPath, originalName, declaredMime) {
  const rawContentLen = Number(readSingleHeader2(req, "content-length"));
  if (Number.isFinite(rawContentLen) && rawContentLen > MAX_ATTACHMENT_BYTES) {
    throw new BoardDomainError(
      "ATTACHMENT_TOO_LARGE",
      `Attachment exceeds ${MAX_ATTACHMENT_BYTES} B limit`,
      413,
      { contentLength: rawContentLen, maxBytes: MAX_ATTACHMENT_BYTES }
    );
  }
  const ws = createWriteStream(tempPath, { flags: "wx", mode: 384 });
  const hash = createHash5("sha256");
  let totalBytes = 0;
  try {
    await new Promise((resolveRead, rejectRead) => {
      let settled = false;
      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onErr);
        ws.off("error", onErr);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRead(err);
      };
      const onErr = (err) => fail(err);
      const onEnd = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRead();
      };
      const onData = (rawChunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
          req.pause();
          fail(
            new BoardDomainError(
              "ATTACHMENT_TOO_LARGE",
              `Attachment upload aborted past ${MAX_ATTACHMENT_BYTES} B limit`,
              413,
              { sizeBytes: totalBytes, maxBytes: MAX_ATTACHMENT_BYTES }
            )
          );
          return;
        }
        hash.update(buf);
        if (!ws.write(buf)) {
          req.pause();
          ws.once("drain", () => {
            if (!settled) req.resume();
          });
        }
      };
      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onErr);
      ws.once("error", onErr);
    });
    await closeWriteStream(ws);
    return {
      tempPath,
      sizeBytes: totalBytes,
      sha256: hash.digest("hex"),
      originalName,
      declaredMime
    };
  } catch (err) {
    await destroyWriteStreamAndUnlink(ws, tempPath);
    throw err;
  }
}
async function streamMultipartFileToTemp(req, tempPath, boundary, fallbackName, fallbackMime) {
  const openMarker = Buffer.from(`--${boundary}`);
  const bodyBoundary = Buffer.from(`\r
--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");
  const ws = createWriteStream(tempPath, { flags: "wx", mode: 384 });
  const hash = createHash5("sha256");
  let state = "FIND_PART";
  let carry = Buffer.alloc(0);
  let totalFileBytes = 0;
  let fileName = fallbackName;
  let partMime = fallbackMime;
  try {
    await new Promise((resolveRead, rejectRead) => {
      let settled = false;
      const cleanup = () => {
        req.off("data", onData);
        req.off("end", onEnd);
        req.off("error", onErr);
        ws.off("error", onErr);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectRead(err);
      };
      const done = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveRead();
      };
      const onErr = (err) => fail(err);
      const onEnd = () => {
        if (state !== "DONE") {
          fail(new BoardDomainError("INVALID_INPUT", "Truncated or missing multipart file boundary", 400));
          return;
        }
        done();
      };
      const appendFileBytes = (slice) => {
        if (slice.length === 0) return true;
        totalFileBytes += slice.length;
        if (totalFileBytes > MAX_ATTACHMENT_BYTES) {
          req.pause();
          fail(
            new BoardDomainError(
              "ATTACHMENT_TOO_LARGE",
              `Multipart attachment aborted past ${MAX_ATTACHMENT_BYTES} B limit`,
              413,
              { sizeBytes: totalFileBytes, maxBytes: MAX_ATTACHMENT_BYTES }
            )
          );
          return false;
        }
        hash.update(slice);
        if (!ws.write(slice)) {
          req.pause();
          ws.once("drain", () => {
            if (!settled) req.resume();
          });
        }
        return true;
      };
      const onData = (rawChunk) => {
        if (settled || state === "DONE") return;
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
        carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
        while (state === "FIND_PART" || state === "SKIP_FIELD") {
          if (state === "SKIP_FIELD") {
            const nextIdx = carry.indexOf(bodyBoundary);
            if (nextIdx < 0) {
              if (carry.length > MAX_MULTIPART_HEADER_BYTES) {
                fail(new BoardDomainError("INVALID_INPUT", "Multipart text field exceeds 64 KiB", 400));
              }
              return;
            }
            carry = carry.subarray(nextIdx + 2);
            state = "FIND_PART";
            continue;
          }
          const bIdx = carry.indexOf(openMarker);
          if (bIdx < 0) {
            if (carry.length > MAX_MULTIPART_HEADER_BYTES) {
              fail(new BoardDomainError("INVALID_INPUT", "Malformed multipart upload boundary", 400));
            }
            return;
          }
          const afterBoundary = bIdx + openMarker.length;
          if (carry.length < afterBoundary + 2) return;
          if (carry[afterBoundary] === 45 && carry[afterBoundary + 1] === 45) {
            fail(new BoardDomainError("INVALID_INPUT", "Multipart form contains no file part", 400));
            return;
          }
          const headerStart = carry[afterBoundary] === 13 && carry[afterBoundary + 1] === 10 ? afterBoundary + 2 : afterBoundary;
          const sepIdx = carry.indexOf(headerSep, headerStart);
          if (sepIdx < 0) {
            if (carry.length - headerStart > MAX_MULTIPART_HEADER_BYTES) {
              fail(new BoardDomainError("INVALID_INPUT", "Multipart part headers exceed 64 KiB", 400));
            }
            return;
          }
          const headerText = carry.subarray(headerStart, sepIdx).toString("utf8");
          const meta = parsePartHeaderMeta(headerText);
          carry = carry.subarray(sepIdx + headerSep.length);
          if (meta.filename !== null) {
            fileName = meta.filename;
            partMime = meta.mimeType || partMime;
            state = "STREAM_FILE";
            break;
          }
          state = "SKIP_FIELD";
        }
        if (state === "STREAM_FILE") {
          const endIdx = carry.indexOf(bodyBoundary);
          if (endIdx >= 0) {
            if (!appendFileBytes(carry.subarray(0, endIdx))) return;
            state = "DONE";
            carry = Buffer.alloc(0);
            req.resume();
            done();
            return;
          }
          const safeFlushLen = Math.max(0, carry.length - bodyBoundary.length);
          if (safeFlushLen > 0) {
            if (!appendFileBytes(carry.subarray(0, safeFlushLen))) return;
            carry = carry.subarray(safeFlushLen);
          }
        }
      };
      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onErr);
      ws.once("error", onErr);
    });
    await closeWriteStream(ws);
    return {
      tempPath,
      sizeBytes: totalFileBytes,
      sha256: hash.digest("hex"),
      originalName: fileName,
      declaredMime: partMime
    };
  } catch (err) {
    await destroyWriteStreamAndUnlink(ws, tempPath);
    throw err;
  }
}
async function generateOptionalThumbnail(svc, buf, mimeType) {
  if (!svc || !mimeType.startsWith("image/")) return null;
  try {
    const raw = typeof svc.createThumbnail === "function" ? await svc.createThumbnail({ buffer: buf, mimeType, maxDimension: 320 }) : typeof svc.normalizeImage === "function" ? await svc.normalizeImage({ buffer: buf, mimeType, maxDimension: 320 }) : null;
    if (!raw) return null;
    const thumbBuf = Buffer.isBuffer(raw) ? raw : raw.buffer;
    if (!Buffer.isBuffer(thumbBuf) || thumbBuf.length === 0 || thumbBuf.length > MAX_THUMBNAIL_BYTES) {
      return null;
    }
    const thumbMime = !Buffer.isBuffer(raw) && raw.mimeType || mimeType;
    const ext = thumbMime === "image/webp" ? "webp" : thumbMime === "image/jpeg" ? "jpg" : thumbMime === "image/gif" ? "gif" : "png";
    return { buffer: thumbBuf, ext };
  } catch {
    return null;
  }
}
function parseByteRange(rangeHeader, totalSize) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return "unsatisfiable";
  let start;
  let end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isInteger(suffix) || suffix <= 0) return "unsatisfiable";
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : totalSize - 1;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return "unsatisfiable";
    }
    end = Math.min(end, totalSize - 1);
  }
  return { start, end };
}
function resolveThumbContentTypeFromRelPath(relPath, fallbackMime) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".gif")) return "image/gif";
  return fallbackMime;
}
async function pipeFileToResponse(diskPath, res, range) {
  await new Promise((resolveStream, rejectStream) => {
    const rs = range ? createReadStream2(diskPath, { start: range.start, end: range.end }) : createReadStream2(diskPath);
    let settled = false;
    const onClose = () => {
      if (!rs.destroyed) rs.destroy();
      if (!settled) {
        settled = true;
        resolveStream();
      }
    };
    const onFinish = () => {
      if (!settled) {
        settled = true;
        resolveStream();
      }
    };
    const onError = (err) => {
      if (!settled) {
        settled = true;
        rejectStream(err);
      }
    };
    rs.once("error", onError);
    res.once("close", onClose);
    res.once("finish", onFinish);
    rs.pipe(res);
  });
}
function assertCleanPathSegment(raw, label) {
  if (raw.includes("..") || raw.includes("/") || raw.includes("\\") || raw.includes("\0")) {
    throw new BoardDomainError("WORKTREE_BOUNDARY_VIOLATION", `Invalid ${label} path segment`, 403);
  }
  return sanitizePathSegment(raw, label);
}
async function handleAttachmentRoute(deps, method, subPath, url, req, res) {
  if (subPath.includes("/attachments") && (/(?:^|\/)\.\.(?:\/|$)/.test(subPath) || /%2e%2e/i.test(req.url ?? ""))) {
    deps.sendJson(res, 403, {
      ok: false,
      code: "WORKTREE_BOUNDARY_VIOLATION",
      error: "Path traversal in attachment route is forbidden"
    });
    return true;
  }
  const listOrUploadMatch = /^\/tasks\/([^/]+)\/attachments$/.exec(subPath);
  if (listOrUploadMatch?.[1]) {
    const taskId = assertCleanPathSegment(deps.safeDecodeParam(listOrUploadMatch[1]), "taskId");
    if (method === "GET") {
      const task = deps.store.getTask(taskId);
      if (!task) {
        deps.sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
        return true;
      }
      deps.sendJson(res, 200, { ok: true, attachments: listTaskAttachments(deps.store, taskId) });
      return true;
    }
    if (method === "POST") {
      const task = deps.store.getTask(taskId);
      if (!task) {
        deps.sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
        return true;
      }
      if (task.stage === "cancelled") {
        deps.sendJson(res, 409, {
          ok: false,
          code: "CONFLICT",
          error: `Cannot upload attachment to cancelled task "${taskId}"`
        });
        return true;
      }
      const taskDir = ensureTaskAttachmentsDir(taskId, deps.dshHome);
      const uuid = randomUUID4();
      const tempPath = assertInsideRoot(join8(taskDir, `.tmp-${uuid}`), taskDir, "tempAttachment");
      const contentType = readSingleHeader2(req, "content-type");
      const headerName = decodeHeaderFilename(req.headers["x-file-name"]);
      const headerMime = readSingleHeader2(req, "x-file-mime") || contentType.split(";", 1)[0]?.trim() || "";
      let finalPath = null;
      let thumbPath = null;
      try {
        const boundary = contentType.toLowerCase().startsWith("multipart/form-data") ? extractMultipartBoundary(contentType) : null;
        if (contentType.toLowerCase().startsWith("multipart/form-data") && !boundary) {
          throw new BoardDomainError("INVALID_INPUT", "Missing multipart/form-data boundary", 400);
        }
        const streamed = boundary ? await streamMultipartFileToTemp(req, tempPath, boundary, headerName, readSingleHeader2(req, "x-file-mime")) : await streamOctetBodyToTemp(req, tempPath, headerName, headerMime);
        const rawBuf = readFileSync5(streamed.tempPath);
        const meta = sniffAndValidateAttachment(rawBuf, {
          declaredMime: streamed.declaredMime,
          originalName: streamed.originalName
        });
        const storedFileName = `${uuid}.${meta.extension}`;
        const storedRelPath = buildAttachmentRelPath(taskId, storedFileName);
        finalPath = resolveAttachmentDiskPath(storedRelPath, deps.dshHome);
        renameSync2(streamed.tempPath, finalPath);
        let thumbRelPath = null;
        if (meta.mimeType.startsWith("image/")) {
          const generated = await generateOptionalThumbnail(
            deps.getAttachmentsService?.(),
            rawBuf,
            meta.mimeType
          );
          if (generated) {
            const thumbFileName = `${uuid}.thumb.${generated.ext}`;
            thumbRelPath = buildAttachmentRelPath(taskId, thumbFileName);
            thumbPath = resolveAttachmentDiskPath(thumbRelPath, deps.dshHome);
            writeFileSync3(thumbPath, generated.buffer, { mode: 384 });
          } else if (meta.sizeBytes <= SMALL_IMAGE_THUMB_FALLBACK_BYTES) {
            thumbRelPath = storedRelPath;
          }
        }
        const attachment = reserveAndInsertAttachment(deps.store, {
          taskId,
          originalName: sanitizeAttachmentFilename(streamed.originalName),
          storedRelPath,
          thumbRelPath,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          width: meta.width,
          height: meta.height,
          sha256: streamed.sha256
        });
        deps.sendJson(res, 201, { ok: true, attachment });
        return true;
      } catch (err) {
        safeUnlink(tempPath);
        safeUnlink(finalPath);
        safeUnlink(thumbPath);
        if (err instanceof BoardDomainError && err.httpStatus === 413) {
          const payload = Buffer.from(
            JSON.stringify({
              ok: false,
              code: err.code,
              error: err.message,
              details: err.details
            }),
            "utf8"
          );
          if (!req.complete) {
            const drainCap = setTimeout(() => {
              if (!req.complete) req.socket?.destroy();
            }, 2e3);
            drainCap.unref?.();
            req.once("end", () => clearTimeout(drainCap));
            req.once("close", () => clearTimeout(drainCap));
            req.resume();
          }
          res.writeHead(413, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Content-Length": String(payload.byteLength)
          });
          res.end(payload);
          return true;
        }
        throw err;
      }
    }
  }
  const itemMatch = /^\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(subPath);
  if (itemMatch?.[1] && itemMatch?.[2]) {
    const taskId = assertCleanPathSegment(deps.safeDecodeParam(itemMatch[1]), "taskId");
    const attId = assertCleanPathSegment(deps.safeDecodeParam(itemMatch[2]), "attId");
    if (method === "DELETE") {
      const deleted = deleteStagedAttachment(deps.store, taskId, attId, deps.dshHome);
      deps.sendJson(res, 200, { ok: true, deleted });
      return true;
    }
    if (method === "GET" || method === "HEAD") {
      const att = getTaskAttachment(deps.store, taskId, attId);
      if (!att) {
        deps.sendJson(res, 404, {
          ok: false,
          code: "ATTACHMENT_NOT_FOUND",
          error: `Attachment "${attId}" not found`
        });
        return true;
      }
      const rawVariant = url.searchParams.get("variant");
      const variant = rawVariant === "thumb" ? "thumb" : "raw";
      const chosenRel = variant === "thumb" && att.thumbRelPath ? att.thumbRelPath : att.storedRelPath;
      const diskPath = resolveAttachmentDiskPath(chosenRel, deps.dshHome);
      if (!existsSync10(diskPath)) {
        deps.sendJson(res, 404, {
          ok: false,
          code: "ATTACHMENT_NOT_FOUND",
          error: `Attachment binary for "${attId}" is missing`
        });
        return true;
      }
      const st = statSync3(diskPath);
      const isTranscodedThumb = Boolean(
        att.thumbRelPath && chosenRel === att.thumbRelPath && att.thumbRelPath !== att.storedRelPath
      );
      const baseMime = isTranscodedThumb ? resolveThumbContentTypeFromRelPath(chosenRel, att.mimeType) : att.mimeType;
      const contentType = baseMime === "text/plain" ? "text/plain; charset=utf-8" : baseMime;
      const commonHeaders = {
        "Content-Type": contentType,
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'; sandbox",
        "Accept-Ranges": "bytes"
      };
      if (variant === "raw") {
        commonHeaders["Cache-Control"] = "private, no-store";
        commonHeaders["Content-Disposition"] = buildAttachmentContentDisposition(
          att.originalName,
          "attachment"
        );
      } else {
        const etag = `"${att.sha256.slice(0, 24)}-thumb"`;
        commonHeaders["Cache-Control"] = "private, no-cache";
        commonHeaders.ETag = etag;
        commonHeaders["Content-Disposition"] = buildAttachmentContentDisposition(
          att.originalName,
          "inline"
        );
        const inm = readSingleHeader2(req, "if-none-match");
        if (inm === etag || inm === `W/${etag}`) {
          res.writeHead(304, commonHeaders);
          res.end();
          return true;
        }
      }
      const rangeHeader = readSingleHeader2(req, "range");
      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, st.size);
        if (parsed === "unsatisfiable") {
          res.writeHead(416, { ...commonHeaders, "Content-Range": `bytes */${st.size}` });
          res.end();
          return true;
        }
        if (parsed) {
          const chunkLen = parsed.end - parsed.start + 1;
          res.writeHead(206, {
            ...commonHeaders,
            "Content-Range": `bytes ${parsed.start}-${parsed.end}/${st.size}`,
            "Content-Length": String(chunkLen)
          });
          if (method === "HEAD") {
            res.end();
            return true;
          }
          await pipeFileToResponse(diskPath, res, parsed);
          return true;
        }
      }
      res.writeHead(200, { ...commonHeaders, "Content-Length": String(st.size) });
      if (method === "HEAD") {
        res.end();
        return true;
      }
      await pipeFileToResponse(diskPath, res);
      return true;
    }
  }
  return false;
}

// src/http-routes-control.ts
function normPathCmp(p) {
  const c = resolveCanonicalPath(p);
  return process.platform === "win32" ? c.toLowerCase() : c;
}
function resolveDbBoundWorktreePath(store, taskId, requestedPath) {
  const savedWt = getTaskWorktree(store, taskId);
  if (typeof requestedPath === "string" && requestedPath.trim()) {
    if (!savedWt) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        `Task "${taskId}" has no registered worktree; arbitrary worktreePath is forbidden`,
        403
      );
    }
    if (normPathCmp(requestedPath) !== normPathCmp(savedWt.worktreePath)) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        `Requested worktreePath does not match registered worktree for task "${taskId}"`,
        403
      );
    }
    return savedWt.worktreePath;
  }
  return savedWt?.worktreePath;
}
async function handleControlPlaneRoute(deps, method, subPath, url, req, res) {
  const { store, harnessPool, outboxWorker, safeDecodeParam: safeDecodeParam2, sendJson: sendJson2, readJsonBody: readJsonBody2 } = deps;
  if (method === "GET" && subPath === "/orchestrator/status") {
    const orch = deps.getOrchestrator?.() ?? null;
    sendJson2(res, 200, {
      ok: true,
      orchestrator: orch ? orch.getStatus() : { attached: false, activeTurnCount: 0, activeTurns: [] }
    });
    return true;
  }
  const orchRetryMatch = /^\/tasks\/([^/]+)\/orchestrate\/retry$/.exec(subPath);
  if (method === "POST" && orchRetryMatch?.[1]) {
    const taskId = safeDecodeParam2(orchRetryMatch[1]);
    const orch = deps.getOrchestrator?.() ?? null;
    if (!orch) {
      sendJson2(res, 503, { ok: false, error: "Native DSH orchestrator is not attached" });
      return true;
    }
    const result = orch.retryTask(taskId);
    sendJson2(res, result.scheduled ? 202 : 409, { ok: result.scheduled, ...result });
    return true;
  }
  if (method === "GET" && subPath === "/pool/summary") {
    const reqCaps = (url.searchParams.get("requiredCapabilities") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    sendJson2(res, 200, { ok: true, summary: harnessPool.getPoolSummary(reqCaps) });
    return true;
  }
  if (method === "POST" && subPath === "/nodes/sweep") {
    const result = harnessPool.sweepStaleHeartbeats();
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const nodeHeartbeatMatch = /^\/nodes\/([^/]+)\/heartbeat$/.exec(subPath);
  if (method === "POST" && nodeHeartbeatMatch?.[1]) {
    const nodeId = safeDecodeParam2(nodeHeartbeatMatch[1]);
    const body = await readJsonBody2(req);
    const result = harnessPool.recordHeartbeat(nodeId, {
      connState: typeof body.connState === "string" ? body.connState : void 0,
      loadState: typeof body.loadState === "string" ? body.loadState : void 0,
      errorReason: typeof body.errorReason === "string" ? body.errorReason : body.errorReason === null ? null : void 0,
      verifiedCapabilities: Array.isArray(body.verifiedCapabilities) ? body.verifiedCapabilities : void 0,
      maxConcurrency: typeof body.maxConcurrency === "number" ? body.maxConcurrency : void 0
    });
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const nodeProbeMatch = /^\/nodes\/([^/]+)\/probe$/.exec(subPath);
  if (method === "POST" && nodeProbeMatch?.[1]) {
    const nodeId = safeDecodeParam2(nodeProbeMatch[1]);
    const result = await harnessPool.probeNode(nodeId);
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  if (method === "POST" && subPath === "/projects/probe") {
    const body = await readJsonBody2(req);
    const probe = probeProjectDirectory(String(body.rootPath ?? ""), {
      createIfMissing: body.createIfMissing === true,
      allowedWorkspaceRoots: deps.allowedWorkspaceRoots,
      dshHome: deps.dshHome
    });
    sendJson2(res, 200, { ok: true, probe });
    return true;
  }
  if (method === "POST" && subPath === "/projects/bind") {
    const body = await readJsonBody2(req);
    const bound = bindProjectDirectory(store, {
      id: typeof body.id === "string" ? body.id : void 0,
      name: String(body.name ?? ""),
      rootPath: String(body.rootPath ?? ""),
      createIfMissing: body.createIfMissing === true,
      allowedWorkspaceRoots: deps.allowedWorkspaceRoots,
      dshHome: deps.dshHome
    });
    sendJson2(res, 201, { ok: true, ...bound });
    return true;
  }
  const taskSubstepsMatch = /^\/tasks\/([^/]+)\/substeps$/.exec(subPath);
  if (taskSubstepsMatch?.[1]) {
    const taskId = safeDecodeParam2(taskSubstepsMatch[1]);
    if (method === "GET") {
      sendJson2(res, 200, { ok: true, substeps: listSubsteps(store, taskId) });
      return true;
    }
    if (method === "POST") {
      const body = await readJsonBody2(req);
      const substep = createSubstep(store, {
        id: typeof body.id === "string" ? body.id : void 0,
        taskId,
        parentSubstepId: typeof body.parentSubstepId === "string" ? body.parentSubstepId : void 0,
        title: String(body.title ?? ""),
        mode: body.mode === "parallel" ? "parallel" : "serial",
        kind: typeof body.kind === "string" ? body.kind : "write_code",
        allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths : void 0,
        dependsOnSubstepIds: Array.isArray(body.dependsOnSubstepIds) ? body.dependsOnSubstepIds : void 0,
        worktreePath: typeof body.worktreePath === "string" ? body.worktreePath : void 0,
        branchName: typeof body.branchName === "string" ? body.branchName : void 0,
        baseHeadSha: typeof body.baseHeadSha === "string" ? body.baseHeadSha : void 0
      });
      sendJson2(res, 201, { ok: true, substep });
      return true;
    }
  }
  const integrateMatch = /^\/tasks\/([^/]+)\/substeps\/([^/]+)\/integrate$/.exec(subPath);
  if (method === "POST" && integrateMatch?.[2]) {
    const substepId = safeDecodeParam2(integrateMatch[2]);
    const body = await readJsonBody2(req);
    const result = markSubstepIntegrated(
      store,
      substepId,
      typeof body.integratedHeadSha === "string" ? body.integratedHeadSha : void 0
    );
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const dispatchMatch = /^\/tasks\/([^/]+)\/dispatch$/.exec(subPath);
  if (method === "POST" && dispatchMatch?.[1]) {
    const taskId = safeDecodeParam2(dispatchMatch[1]);
    const body = await readJsonBody2(req);
    const task = harnessPool.dispatchOrClaimTask({
      taskId,
      nodeId: String(body.nodeId ?? ""),
      expectedSpecVersion: Number(body.expectedSpecVersion),
      requiredCapabilities: Array.isArray(body.requiredCapabilities) ? body.requiredCapabilities : void 0
    });
    sendJson2(res, 200, { ok: true, task });
    return true;
  }
  const stopOfflineMatch = /^\/tasks\/([^/]+)\/stop-offline$/.exec(subPath);
  if (method === "POST" && stopOfflineMatch?.[1]) {
    const taskId = safeDecodeParam2(stopOfflineMatch[1]);
    const body = await readJsonBody2(req);
    const task = store.markStoppedOffline(
      taskId,
      String(body.nodeId ?? ""),
      String(body.reason ?? "")
    );
    sendJson2(res, 200, { ok: true, task });
    return true;
  }
  const reassignMatch = /^\/tasks\/([^/]+)\/reassign$/.exec(subPath);
  if (method === "POST" && reassignMatch?.[1]) {
    const taskId = safeDecodeParam2(reassignMatch[1]);
    const body = await readJsonBody2(req);
    const result = harnessPool.reassignTask({
      taskId,
      newNodeId: String(body.newNodeId ?? ""),
      requiredCapabilities: Array.isArray(body.requiredCapabilities) ? body.requiredCapabilities : void 0,
      forbidNodeIds: Array.isArray(body.forbidNodeIds) ? body.forbidNodeIds : void 0
    });
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const worktreeMatch = /^\/tasks\/([^/]+)\/worktree$/.exec(subPath);
  if (method === "POST" && worktreeMatch?.[1]) {
    const taskId = safeDecodeParam2(worktreeMatch[1]);
    const task = store.getTask(taskId);
    if (!task) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
      return true;
    }
    const project = store.getProject(task.projectId);
    if (!project) {
      sendJson2(res, 404, {
        ok: false,
        code: "NOT_FOUND",
        error: `Project "${task.projectId}" not found`
      });
      return true;
    }
    const body = await readJsonBody2(req);
    const worktree = createTaskWorktree({
      projectRoot: project.rootPath,
      projectId: project.id,
      taskId: task.id,
      baseRef: typeof body.baseRef === "string" ? body.baseRef : void 0,
      dshHome: deps.dshHome,
      substepId: typeof body.substepId === "string" ? body.substepId : void 0
    });
    if (!body.substepId) {
      upsertTaskWorktree(store, {
        taskId: task.id,
        projectId: project.id,
        worktreePath: worktree.worktreePath,
        branchName: worktree.branchName,
        baseHeadSha: worktree.baseHeadSha
      });
    }
    store.writeControlTx((_db, emit) => {
      emit({
        type: "task.worktree_created",
        projectId: project.id,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          worktreePath: worktree.worktreePath,
          branchName: worktree.branchName,
          baseHeadSha: worktree.baseHeadSha,
          mainDirtyCount: worktree.mainDirtyCount,
          dirtyWarning: worktree.dirtyWarning
        }
      });
    });
    sendJson2(res, 201, { ok: true, worktree });
    return true;
  }
  const runsMatch = /^\/tasks\/([^/]+)\/runs$/.exec(subPath);
  if (method === "POST" && runsMatch?.[1]) {
    const taskId = safeDecodeParam2(runsMatch[1]);
    const task = store.getTask(taskId);
    if (!task) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
      return true;
    }
    const body = await readJsonBody2(req);
    const rawRole = body.role === void 0 ? "implement" : body.role;
    if (!isTaskRunRole(rawRole)) {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid run role "${String(rawRole)}". Allowed values: ${TASK_RUN_ROLES.join(", ")}`,
        400
      );
    }
    const run = store.registerRun({
      id: typeof body.id === "string" ? body.id : void 0,
      taskId,
      specVersion: typeof body.specVersion === "number" ? body.specVersion : task.specVersion,
      role: rawRole,
      nodeId: String(body.nodeId ?? ""),
      sessionId: String(body.sessionId ?? ""),
      implementerSessionId: typeof body.implementerSessionId === "string" ? body.implementerSessionId : void 0
    });
    sendJson2(res, 201, { ok: true, run });
    return true;
  }
  const runCompleteMatch = /^\/tasks\/([^/]+)\/runs\/([^/]+)\/complete$/.exec(subPath);
  if (method === "POST" && runCompleteMatch?.[1] && runCompleteMatch?.[2]) {
    const taskId = safeDecodeParam2(runCompleteMatch[1]);
    const runId = safeDecodeParam2(runCompleteMatch[2]);
    const existingRun = store.getRun(runId);
    if (!existingRun || existingRun.taskId !== taskId) {
      sendJson2(res, 404, {
        ok: false,
        code: "NOT_FOUND",
        error: `Run "${runId}" not found on task "${taskId}"`
      });
      return true;
    }
    const body = await readJsonBody2(req);
    if (typeof body.submittedSpecVersion !== "number" || !Number.isFinite(body.submittedSpecVersion)) {
      throw new BoardDomainError("INVALID_INPUT", "submittedSpecVersion must be a finite number", 400);
    }
    const rawOutcome = body.outcome === void 0 ? "accepted" : body.outcome;
    if (!isCompleteRunOutcome(rawOutcome)) {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid run outcome "${String(rawOutcome)}". Allowed values: ${COMPLETE_RUN_OUTCOMES.join(", ")}`,
        400
      );
    }
    const result = store.completeRun({
      runId,
      submittedSpecVersion: body.submittedSpecVersion,
      outcome: rawOutcome,
      summary: typeof body.summary === "string" ? body.summary : void 0,
      artifactHash: typeof body.artifactHash === "string" ? body.artifactHash : void 0
    });
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const gateMatch = /^\/tasks\/([^/]+)\/gate\/evaluate$/.exec(subPath);
  if (method === "POST" && gateMatch?.[1]) {
    const taskId = safeDecodeParam2(gateMatch[1]);
    const task = store.getTask(taskId);
    if (!task) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
      return true;
    }
    const body = await readJsonBody2(req);
    const dbWorktreePath = resolveDbBoundWorktreePath(store, taskId, body.worktreePath);
    const gate = runMechanicalGate({
      worktreePath: dbWorktreePath,
      baseRef: typeof body.baseRef === "string" ? body.baseRef : void 0,
      targetBaseRef: typeof body.targetBaseRef === "string" ? body.targetBaseRef : void 0,
      changedPaths: Array.isArray(body.changedPaths) ? body.changedPaths : void 0,
      allowedPaths: Array.isArray(body.allowedPaths) ? body.allowedPaths : void 0,
      artifactPaths: Array.isArray(body.artifactPaths) ? body.artifactPaths : void 0,
      baseline: body.baseline,
      currentTests: body.currentTests,
      addedDiffText: typeof body.addedDiffText === "string" ? body.addedDiffText : void 0
    });
    if (gate.artifactHash) {
      updateTaskWorktreeHash(store, taskId, gate.artifactHash);
    }
    let circuitBreaker = null;
    if (!gate.passed && typeof body.rawFailureLog === "string") {
      circuitBreaker = recordTaskFailureAttempt(store, {
        taskId,
        rawFailureLog: body.rawFailureLog,
        diffHash: gate.artifactHash,
        previousDiffHash: typeof body.previousDiffHash === "string" ? body.previousDiffHash : null
      }).evaluation;
    } else if (gate.passed) {
      resetTaskCircuitBreaker(store, taskId);
    }
    const reviewPacket = buildBlindReviewPacket({
      task: store.getTask(taskId) ?? task,
      gateResult: gate,
      screenshots: Array.isArray(body.screenshots) ? body.screenshots : void 0
    });
    store.writeControlTx((_db, emit) => {
      emit({
        type: "task.gate_evaluated",
        projectId: task.projectId,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          passed: gate.passed,
          pathPolicyStatus: gate.pathPolicy.status,
          violationCount: gate.violations.length,
          artifactHash: gate.artifactHash
        }
      });
    });
    sendJson2(res, 200, { ok: true, gate, circuitBreaker, reviewPacket });
    return true;
  }
  if (method === "GET" && subPath === "/outbox") {
    const statusParam = url.searchParams.get("status");
    const status = statusParam === "pending" || statusParam === "sent" || statusParam === "failed" ? statusParam : void 0;
    sendJson2(res, 200, { ok: true, items: outboxWorker.listOutbox(status) });
    return true;
  }
  if (method === "POST" && subPath === "/outbox/flush") {
    const report = await outboxWorker.flushOnce();
    sendJson2(res, 200, { ok: true, report });
    return true;
  }
  if (method === "POST" && subPath === "/outbox/test-fingerprint") {
    const body = await readJsonBody2(req);
    const payload = buildTestFingerprintPayload({
      taskId: String(body.taskId ?? ""),
      specVersion: Number(body.specVersion ?? 0),
      files: Array.isArray(body.files) ? body.files : [],
      baseline: body.baseline ?? { passed: 0, skipped: 0, failed: 0 }
    });
    const item = outboxWorker.enqueue({
      taskId: String(body.taskId ?? ""),
      specVersion: Number(body.specVersion ?? 0),
      kind: "test_fingerprint",
      payload
    });
    sendJson2(res, 201, { ok: true, item });
    return true;
  }
  if (method === "POST" && subPath === "/outbox/requeue") {
    const body = await readJsonBody2(req);
    const count = outboxWorker.requeueFailed(typeof body.id === "number" ? body.id : void 0);
    outboxWorker.nudge();
    sendJson2(res, 200, { ok: true, requeued: count });
    return true;
  }
  return false;
}

// src/evidence-bundle.ts
import { createHash as createHash6 } from "node:crypto";
import {
  copyFileSync,
  existsSync as existsSync11,
  lstatSync as lstatSync4,
  mkdirSync as mkdirSync7,
  readFileSync as readFileSync6,
  writeFileSync as writeFileSync4
} from "node:fs";
import { homedir as homedir6 } from "node:os";
import { basename, join as join9, resolve as resolve7 } from "node:path";
var MAX_EVIDENCE_SCREENSHOT_BYTES = 10 * 1024 * 1024;
function resolveEvidenceRoot(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join9(homedir6(), ".dsh");
  return resolve7(baseHome, "task-board", "evidence");
}
function resolveTaskEvidenceDir(projectId, taskId, specVersion, dshHome) {
  const root = resolveEvidenceRoot(dshHome);
  const candidate = resolve7(
    root,
    sanitizePathSegment(projectId, "projectId"),
    sanitizePathSegment(taskId, "taskId"),
    `v${Math.max(0, Math.trunc(specVersion))}`
  );
  return assertInsideRoot(candidate, root, "evidenceBundleDir");
}
function sha256Buffer(buf) {
  return createHash6("sha256").update(buf).digest("hex");
}
function computeManifestRootSha256(params) {
  const hasher = createHash6("sha256");
  hasher.update(`TASK:${params.taskId}
`);
  hasher.update(`PROJECT:${params.projectId}
`);
  hasher.update(`SPEC:v${params.specVersion}
`);
  hasher.update(`BASE:${params.baseHeadSha ?? "none"}
`);
  hasher.update(`BRANCH:${params.branchHeadSha ?? "none"}
`);
  hasher.update(`CONTRACTS:${params.frozenContractsHash}
`);
  const sorted = [...params.files].sort((a, b) => a.path.localeCompare(b.path));
  for (const f of sorted) {
    hasher.update(`FILE:${f.path}:${f.sizeBytes}:${f.sha256}
`);
  }
  return hasher.digest("hex");
}
function assertScreenshotSafe(shotPath, allowedRoots) {
  const canonical = resolveCanonicalPath(shotPath);
  const inside = allowedRoots.some((root) => {
    try {
      assertInsideOrEqualRoot(canonical, root, "screenshot");
      return true;
    } catch {
      return false;
    }
  });
  if (!inside) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "Evidence screenshot path escapes allowed root boundaries",
      403
    );
  }
  const st = lstatSync4(canonical);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BoardDomainError(
      "WORKTREE_BOUNDARY_VIOLATION",
      "Evidence screenshot must be a regular non-symlink file",
      403
    );
  }
  if (st.size > MAX_EVIDENCE_SCREENSHOT_BYTES) {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `Evidence screenshot exceeds ${MAX_EVIDENCE_SCREENSHOT_BYTES} byte limit`,
      413
    );
  }
  return canonical;
}
function generateEvidenceBundle(store, input) {
  const task = store.getTask(input.taskId);
  if (!task) {
    throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
  }
  const project = store.getProject(task.projectId);
  if (!project) {
    throw new BoardDomainError("NOT_FOUND", `Project "${task.projectId}" not found`, 404);
  }
  const savedWt = getTaskWorktree(store, task.id);
  const wtPath = input.worktreePath ?? savedWt?.worktreePath ?? void 0;
  const bundleDir = resolveTaskEvidenceDir(project.id, task.id, task.specVersion, input.dshHome);
  mkdirSync7(bundleDir, { recursive: true });
  let baseHeadSha = savedWt?.baseHeadSha ?? null;
  let branchHeadSha = null;
  let diffText = "";
  if (project.isGitRepo && wtPath && existsSync11(wtPath)) {
    branchHeadSha = readGitHeadSha(wtPath);
    const rawBase = input.baseRef?.trim() || savedWt?.baseHeadSha || project.defaultBranch || void 0;
    if (rawBase) {
      const safeBase = assertValidGitRef(rawBase, "baseRef");
      const resolvedBase = runGit(wtPath, ["rev-parse", safeBase]);
      if (resolvedBase.ok && resolvedBase.stdout.trim()) {
        baseHeadSha = resolvedBase.stdout.trim();
      }
      const committedDiff = runGit(wtPath, ["diff", `${safeBase}...HEAD`, "--"]);
      const uncommittedDiff = runGit(wtPath, ["diff", "HEAD", "--"]);
      diffText = [
        committedDiff.ok ? committedDiff.stdout : "",
        uncommittedDiff.ok ? uncommittedDiff.stdout : ""
      ].filter(Boolean).join("\n");
    } else {
      const d = runGit(wtPath, ["diff", "HEAD", "--"]);
      diffText = d.ok ? d.stdout : "";
    }
  }
  const files = [];
  const writeBundleFile = (relPosix, content) => {
    const absTarget = assertInsideRoot(join9(bundleDir, relPosix), bundleDir, "evidenceFile");
    mkdirSync7(resolve7(absTarget, ".."), { recursive: true });
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    writeFileSync4(absTarget, buf);
    files.push({ path: relPosix, sizeBytes: buf.byteLength, sha256: sha256Buffer(buf) });
  };
  writeBundleFile("changes.diff", redactSensitiveText(diffText));
  const cmdResults = input.commandResults ?? [];
  const summaryRows = [];
  for (let i = 0; i < cmdResults.length; i += 1) {
    const cmd = cmdResults[i];
    const safeName = sanitizePathSegment(cmd.name || `cmd_${i + 1}`, "commandName");
    const logRel = `commands/${String(i + 1).padStart(2, "0")}-${safeName}.log`;
    const logBody = [
      `# ${cmd.name}`,
      `command: ${cmd.command} ${cmd.args.join(" ")}`.trim(),
      `exitCode: ${String(cmd.exitCode)}`,
      `timedOut: ${String(cmd.timedOut)}`,
      `durationMs: ${cmd.durationMs}`,
      "--- STDOUT ---",
      redactSensitiveText(cmd.stdout),
      "--- STDERR ---",
      redactSensitiveText(cmd.stderr)
    ].join("\n");
    writeBundleFile(logRel, logBody);
    summaryRows.push({
      name: cmd.name,
      command: cmd.command,
      args: cmd.args,
      exitCode: cmd.exitCode,
      timedOut: cmd.timedOut,
      durationMs: cmd.durationMs,
      logPath: logRel
    });
  }
  writeBundleFile("commands-summary.json", JSON.stringify(summaryRows, null, 2));
  const baseHome = input.dshHome?.trim() || process.env.DSH_HOME?.trim() || join9(homedir6(), ".dsh");
  const allowedShotRoots = [
    resolve7(baseHome, "task-board"),
    project.rootPath,
    ...wtPath ? [wtPath] : [],
    ...input.allowedScreenshotRoots ?? []
  ];
  for (const shot of input.screenshots ?? []) {
    if (shot.producer !== "host_probe") continue;
    if (!shot.path || !existsSync11(shot.path)) continue;
    const safeSrc = assertScreenshotSafe(shot.path, allowedShotRoots);
    const shotRel = `screenshots/${sanitizePathSegment(shot.id, "shotId")}-${sanitizePathSegment(basename(safeSrc), "shotFile")}`;
    const dest = assertInsideRoot(join9(bundleDir, shotRel), bundleDir, "screenshotDest");
    mkdirSync7(resolve7(dest, ".."), { recursive: true });
    copyFileSync(safeSrc, dest);
    const bytes = readFileSync6(dest);
    files.push({ path: shotRel, sizeBytes: bytes.byteLength, sha256: sha256Buffer(bytes) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const frozenContracts = computeFrozenContractsHash(project.rootPath);
  const rootSha256 = computeManifestRootSha256({
    taskId: task.id,
    projectId: project.id,
    specVersion: task.specVersion,
    baseHeadSha,
    branchHeadSha,
    frozenContractsHash: frozenContracts.rootSha256,
    files
  });
  const manifest = {
    schemaVersion: 1,
    taskId: task.id,
    projectId: project.id,
    specVersion: task.specVersion,
    baseHeadSha,
    branchHeadSha,
    frozenContractsHash: frozenContracts.rootSha256,
    frozenContractsFiles: frozenContracts.files,
    files,
    rootSha256,
    generatedAt: Date.now()
  };
  writeFileSync4(join9(bundleDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { bundleDir, manifest };
}
function readEvidenceBundle(projectId, taskId, specVersion, dshHome) {
  const bundleDir = resolveTaskEvidenceDir(projectId, taskId, specVersion, dshHome);
  const manifestPath = join9(bundleDir, "manifest.json");
  if (!existsSync11(manifestPath)) return null;
  try {
    const manifest = JSON.parse(readFileSync6(manifestPath, "utf8"));
    if (manifest?.schemaVersion !== 1 || typeof manifest.rootSha256 !== "string") return null;
    return { bundleDir, manifest };
  } catch {
    return null;
  }
}
function verifyEvidenceBundle(bundleDir) {
  const manifestPath = join9(bundleDir, "manifest.json");
  if (!existsSync11(manifestPath)) {
    return { valid: false, mismatches: ["manifest.json missing"], manifest: null };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync6(manifestPath, "utf8"));
  } catch {
    return { valid: false, mismatches: ["manifest.json is invalid JSON"], manifest: null };
  }
  const mismatches = [];
  for (const entry of manifest.files ?? []) {
    let target;
    try {
      target = assertInsideRoot(join9(bundleDir, entry.path), bundleDir, "bundleFile");
    } catch {
      mismatches.push(`path_escape:${entry.path}`);
      continue;
    }
    if (!existsSync11(target)) {
      mismatches.push(`missing:${entry.path}`);
      continue;
    }
    const buf = readFileSync6(target);
    const actualSha = sha256Buffer(buf);
    if (actualSha !== entry.sha256 || buf.byteLength !== entry.sizeBytes) {
      mismatches.push(`checksum_mismatch:${entry.path}`);
    }
  }
  const expectedRoot = computeManifestRootSha256({
    taskId: manifest.taskId,
    projectId: manifest.projectId,
    specVersion: manifest.specVersion,
    baseHeadSha: manifest.baseHeadSha,
    branchHeadSha: manifest.branchHeadSha,
    frozenContractsHash: manifest.frozenContractsHash,
    files: manifest.files ?? []
  });
  if (expectedRoot !== manifest.rootSha256) {
    mismatches.push("root_sha256_mismatch");
  }
  return { valid: mismatches.length === 0, mismatches, manifest };
}
function decodeSignoffRow(row) {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    bundleRootSha256: String(row.bundle_root_sha256),
    verdict: String(row.verdict),
    actor: String(row.actor),
    device: row.device === null || row.device === void 0 ? null : String(row.device),
    viewport: row.viewport === null || row.viewport === void 0 ? null : String(row.viewport),
    notes: row.notes === null || row.notes === void 0 ? null : String(row.notes),
    signedAt: Number(row.signed_at)
  };
}
function recordDeliverySignoff(store, input) {
  if (input.verdict !== "approved" && input.verdict !== "rejected") {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `Invalid signoff verdict "${String(input.verdict)}". Allowed values: approved, rejected`,
      400
    );
  }
  const bundleRoot = input.bundleRootSha256.trim();
  if (!bundleRoot) {
    throw new BoardDomainError("INVALID_INPUT", "bundleRootSha256 must be non-empty", 400);
  }
  const actor = input.actor.trim();
  if (!actor) {
    throw new BoardDomainError("INVALID_INPUT", "actor must be non-empty", 400);
  }
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare("SELECT id, project_id, spec_version FROM tasks WHERE id = ?;").get(input.taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    }
    const specVersion = typeof input.specVersion === "number" && Number.isInteger(input.specVersion) ? input.specVersion : Number(taskRow.spec_version);
    const ts = now();
    const res = db.prepare(
      `INSERT INTO delivery_signoffs (
          task_id, spec_version, bundle_root_sha256, verdict, actor,
          device, viewport, notes, signed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`
    ).run(
      input.taskId,
      specVersion,
      bundleRoot,
      input.verdict,
      actor,
      input.device ?? null,
      input.viewport ?? null,
      input.notes ?? null,
      ts
    );
    const row = db.prepare("SELECT * FROM delivery_signoffs WHERE id = ?;").get(Number(res.lastInsertRowid));
    const signoff = decodeSignoffRow(row);
    emit({
      type: "task.signoff_recorded",
      projectId: String(taskRow.project_id),
      taskId: input.taskId,
      specVersion,
      payload: { signoff }
    });
    return signoff;
  });
}
function listDeliverySignoffs(store, taskId, specVersion) {
  return store.readControl((db) => {
    const rows = typeof specVersion === "number" ? db.prepare(
      `SELECT * FROM delivery_signoffs
               WHERE task_id = ? AND spec_version = ?
               ORDER BY signed_at DESC, id DESC;`
    ).all(taskId, specVersion) : db.prepare(
      `SELECT * FROM delivery_signoffs
               WHERE task_id = ?
               ORDER BY spec_version DESC, signed_at DESC, id DESC;`
    ).all(taskId);
    return rows.map(decodeSignoffRow);
  });
}

// src/preflight-merge.ts
import { randomUUID as randomUUID7 } from "node:crypto";
import { existsSync as existsSync16, readFileSync as readFileSync7 } from "node:fs";
import { resolve as resolve10 } from "node:path";

// src/finalize-cleanup.ts
import { randomUUID as randomUUID5 } from "node:crypto";
import { copyFileSync as copyFileSync2, existsSync as existsSync12, lstatSync as lstatSync5, mkdirSync as mkdirSync8, writeFileSync as writeFileSync5 } from "node:fs";
import { homedir as homedir7 } from "node:os";
import { basename as basename2, join as join10, resolve as resolve8 } from "node:path";
var MAX_ARCHIVE_SCREENSHOT_BYTES = 10 * 1024 * 1024;
function resolveArchivesRoot(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join10(homedir7(), ".dsh");
  return resolve8(baseHome, "task-board", "archives");
}
async function finalizeTaskAndCleanup(deps, input) {
  const { store, previewManager, outboxWorker } = deps;
  const cleanupStepsExecuted = [];
  const { task, project } = store.readControl((db) => {
    const tRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(input.taskId);
    if (!tRow) throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    const t = decodeTaskRow(tRow);
    const pRow = db.prepare("SELECT * FROM projects WHERE id = ?;").get(t.projectId);
    if (!pRow) throw new BoardDomainError("NOT_FOUND", `Project "${t.projectId}" not found`, 404);
    return { task: t, project: decodeProjectRow(pRow) };
  });
  let mergeCommitSha = null;
  let rollbackCommand = null;
  let finalStage = task.stage;
  if (input.mode === "cancelled") {
    if (task.stage !== "cancelled" && task.stage !== "done") {
      finalStage = store.cancelTask(task.id, "finalized_cancelled").stage;
    }
    cleanupCancelledTaskAttachments(store, task.id, deps.dshHome);
    cleanupStepsExecuted.push("merge_or_pr");
  } else {
    assertPrPushAllowed({ force: input.forcePush });
    const callerProvidedLock = input.heldMergeLockHolderId !== void 0;
    const verifiedCallerLock = callerProvidedLock ? verifyHeldRepoMergeLock(store, project.rootPath, input.heldMergeLockHolderId) : null;
    const ownedLock = callerProvidedLock ? null : acquireRepoMergeLock(store, project.rootPath, task.id);
    try {
      const preflight = runPreflightChecks(store, {
        taskId: task.id,
        mode: input.mode,
        worktreePath: input.worktreePath,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
        remoteName: input.remoteName,
        chosenBaseline: input.chosenBaseline,
        expectedArtifactHash: input.expectedArtifactHash,
        artifactPaths: input.artifactPaths,
        heldMergeLockHolderId: verifiedCallerLock?.holderId
      });
      if (input.mode === "local_merge") {
        assertLegalStageTransition(task, "done");
        if (!preflight.canLocalAutoMerge) {
          throw new BoardDomainError(
            "PREFLIGHT_BLOCKED",
            `Local merge blocked: ${preflight.blockers.map((b) => b.message).join("; ")}`,
            409,
            { blockers: preflight.blockers }
          );
        }
        if (input.branchName) {
          const safeBranch = assertValidGitRef(input.branchName, "branchName");
          const expectedBaseBranch = input.baseBranch?.trim() ? assertValidGitRef(input.baseBranch, "baseBranch") : project.defaultBranch?.trim() ? assertValidGitRef(project.defaultBranch, "baseBranch") : null;
          const headBranchRes = runGit(project.rootPath, ["rev-parse", "--abbrev-ref", "HEAD"]);
          const currentBranch = headBranchRes.ok ? headBranchRes.stdout.trim() : "";
          if (!headBranchRes.ok || !currentBranch || currentBranch === "HEAD" || expectedBaseBranch && currentBranch !== expectedBaseBranch) {
            throw new BoardDomainError(
              "PREFLIGHT_BLOCKED",
              expectedBaseBranch ? `Repository root is checked out on "${currentBranch || "unknown"}" instead of expected base branch "${expectedBaseBranch}"` : `Repository root is in detached HEAD or unknown branch state ("${currentBranch || "unknown"}")`,
              409,
              {
                expectedBaseBranch,
                currentBranch: currentBranch || null
              }
            );
          }
          const mergeRes = runGit(project.rootPath, [
            "merge",
            "--no-ff",
            "-m",
            `Merge task ${task.id} (${safeBranch})`,
            safeBranch
          ]);
          if (!mergeRes.ok) {
            runGit(project.rootPath, ["merge", "--abort"]);
            throw new BoardDomainError(
              "PREFLIGHT_BLOCKED",
              `git merge --no-ff failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
              409
            );
          }
          mergeCommitSha = readGitHeadSha(project.rootPath);
          rollbackCommand = mergeCommitSha ? `git revert -m 1 ${mergeCommitSha}` : null;
        }
        finalStage = store.transitionStage({
          taskId: task.id,
          toStage: "done",
          reason: "local_merge_completed"
        }).stage;
      } else {
        assertLegalStageTransition(task, "pr_open");
        if (!preflight.canOpenPr) {
          const needsBaseline = preflight.blockers.some((b) => b.code === "BASELINE_CHOICE_REQUIRED");
          throw new BoardDomainError(
            needsBaseline ? "BASELINE_CHOICE_REQUIRED" : "PREFLIGHT_BLOCKED",
            `PR open blocked: ${preflight.blockers.map((b) => b.message).join("; ")}`,
            409,
            { blockers: preflight.blockers }
          );
        }
        finalStage = store.transitionStage({
          taskId: task.id,
          toStage: "pr_open",
          reason: "pr_opened"
        }).stage;
      }
      cleanupStepsExecuted.push("merge_or_pr");
    } finally {
      if (ownedLock) {
        releaseRepoMergeLock(store, project.rootPath, ownedLock.holderId);
      }
    }
  }
  const stopRes = await previewManager.stopTaskPreviews(task.id, `finalize_${input.mode}`);
  cleanupStepsExecuted.push("stop_previews");
  const outbox = enqueueFinalArchive(store, task.id);
  outboxWorker.nudge();
  cleanupStepsExecuted.push("enqueue_outbox_archive");
  const archivesRoot = resolveArchivesRoot(deps.dshHome);
  const archiveBundleDir = assertInsideRoot(
    join10(
      archivesRoot,
      sanitizePathSegment(project.id, "projectId"),
      sanitizePathSegment(task.id, "taskId")
    ),
    archivesRoot,
    "archiveBundleDir"
  );
  mkdirSync8(archiveBundleDir, { recursive: true });
  const baseHome = deps.dshHome?.trim() || process.env.DSH_HOME?.trim() || join10(homedir7(), ".dsh");
  const allowedShotRoots = [
    resolve8(baseHome, "task-board"),
    project.rootPath,
    ...input.worktreePath ? [input.worktreePath] : []
  ];
  const preservedScreenshots = [];
  for (const shot of input.screenshots ?? []) {
    if (shot.producer !== "host_probe") continue;
    if (!shot.path || !existsSync12(shot.path)) continue;
    const canonicalShot = resolveCanonicalPath(shot.path);
    const allowed = allowedShotRoots.some((root) => {
      try {
        assertInsideOrEqualRoot(canonicalShot, root, "screenshot");
        return true;
      } catch {
        return false;
      }
    });
    if (!allowed) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        "Screenshot source path escapes allowed task/project roots",
        403
      );
    }
    const st = lstatSync5(canonicalShot);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        "Screenshot source must be a regular non-symlink file",
        403
      );
    }
    if (st.size > MAX_ARCHIVE_SCREENSHOT_BYTES) {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Screenshot exceeds ${MAX_ARCHIVE_SCREENSHOT_BYTES} byte size cap`,
        413
      );
    }
    const dest = assertInsideRoot(
      join10(
        archiveBundleDir,
        `${sanitizePathSegment(shot.id, "shotId")}-${sanitizePathSegment(basename2(canonicalShot), "shotFile")}`
      ),
      archiveBundleDir,
      "screenshotDest"
    );
    copyFileSync2(canonicalShot, dest);
    preservedScreenshots.push(dest);
  }
  const latestTask = store.getTask(task.id) ?? task;
  const manifest = redactPayload({
    taskId: latestTask.id,
    projectId: project.id,
    mode: input.mode,
    finalStage,
    specVersion: latestTask.specVersion,
    lockedSpecHash: latestTask.lockedSpecHash,
    mergeCommitSha,
    rollbackCommand,
    prUrl: input.prUrl ?? null,
    preservedScreenshots,
    outboxId: outbox.id,
    archivedAt: Date.now()
  });
  writeFileSync5(
    join10(archiveBundleDir, "archive-manifest.json"),
    JSON.stringify(manifest, null, 2),
    "utf8"
  );
  cleanupStepsExecuted.push("preserve_archive_bundle");
  let worktreeCleanupStatus = "skipped";
  let pendingCleanupId = null;
  if (input.mode === "pr_open") {
    worktreeCleanupStatus = "retained_for_pr";
  } else if (input.worktreePath) {
    const wtPath = input.worktreePath;
    const remover = input.removeWorktreeFn ?? removeTaskWorktree;
    const rmRes = remover({
      projectRoot: project.rootPath,
      worktreePath: wtPath,
      dshHome: deps.dshHome,
      force: true
    });
    cleanupStepsExecuted.push("detach_ntfs_junctions", "remove_worktree");
    worktreeCleanupStatus = rmRes.status;
    if (rmRes.status === "cleanup_pending") {
      pendingCleanupId = `cln_${randomUUID5().slice(0, 8)}`;
      const errMsg = rmRes.error ?? "Windows file lock prevented worktree removal";
      store.writeControlTx((db, emit, now) => {
        const ts = now();
        db.prepare(
          `INSERT INTO pending_cleanups (
            id, task_id, project_id, project_root, worktree_path, reason, attempts, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?);`
        ).run(pendingCleanupId, task.id, project.id, project.rootPath, wtPath, input.mode, errMsg, ts, ts);
        emit({
          type: "task.cleanup_pending",
          projectId: project.id,
          taskId: task.id,
          specVersion: latestTask.specVersion,
          payload: { pendingCleanupId, worktreePath: wtPath, error: errMsg }
        });
      });
    }
  }
  store.writeControlTx((_db, emit) => {
    emit({
      type: "task.finalized",
      projectId: project.id,
      taskId: task.id,
      specVersion: latestTask.specVersion,
      payload: {
        mode: input.mode,
        finalStage,
        mergeCommitSha,
        rollbackCommand,
        worktreeCleanupStatus,
        pendingCleanupId,
        cleanupStepsExecuted
      }
    });
  });
  return {
    taskId: task.id,
    mode: input.mode,
    finalStage,
    mergeCommitSha,
    rollbackCommand,
    prUrl: input.prUrl ?? null,
    stoppedPreviewIds: stopRes.stoppedIds,
    allPortsReleased: stopRes.allPortsReleased,
    outboxId: outbox.id,
    archiveBundleDir,
    preservedScreenshots,
    worktreeCleanupStatus,
    pendingCleanupId,
    cleanupStepsExecuted
  };
}
function listPendingCleanups(store) {
  return store.readControl((db) => {
    const rows = db.prepare("SELECT * FROM pending_cleanups ORDER BY updated_at ASC;").all();
    return rows.map(decodePendingCleanupRow);
  });
}
function reclaimPendingCleanups(store, options = {}) {
  const rows = listPendingCleanups(store);
  const remover = options.removeWorktreeFn ?? removeTaskWorktree;
  const reclaimedIds = [];
  const stillPendingIds = [];
  for (const row of rows) {
    const rmRes = remover({
      projectRoot: row.projectRoot,
      worktreePath: row.worktreePath,
      dshHome: options.dshHome,
      force: true
    });
    if (rmRes.status === "removed" || rmRes.status === "already_absent") {
      store.writeControlTx((db) => {
        db.prepare("DELETE FROM pending_cleanups WHERE id = ?;").run(row.id);
      });
      reclaimedIds.push(row.id);
    } else {
      store.writeControlTx((db, _emit, now) => {
        db.prepare(
          "UPDATE pending_cleanups SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?;"
        ).run(rmRes.error ?? "Still locked", now(), row.id);
      });
      stillPendingIds.push(row.id);
    }
  }
  return { reclaimedIds, stillPendingIds };
}

// src/testing-verdict.ts
import { existsSync as existsSync13 } from "node:fs";
function formatTestingFeedbackMessage(input) {
  const lines = [];
  const meta = [`verdict=${input.verdict}`];
  if (input.device) meta.push(`device=${input.device}`);
  if (input.viewport) meta.push(`viewport=${input.viewport}`);
  if (input.round !== void 0) meta.push(`round=v${input.round}`);
  if (input.artifactHash) meta.push(`hash=${input.artifactHash.slice(0, 6)}`);
  lines.push(`[\u5B9E\u6D4B\u53CD\u9988] ${meta.join(" \xB7 ")}`);
  const issues = input.items.filter((i) => i.status === "issue");
  for (const item of issues) {
    lines.push(`- [\u6709\u95EE\u9898] ${item.id} ${item.label}${item.note ? `: ${item.note}` : ""}`);
  }
  const passed = input.items.filter((i) => i.status === "passed");
  if (input.verdict === "partial_pass" && passed.length > 0) {
    lines.push(`- [\u5DF2\u901A\u8FC7\u51BB\u7ED3] ${passed.map((i) => i.id).join(", ")}`);
  }
  if (input.note?.trim()) {
    lines.push(`\u8865\u5145\u8BF4\u660E\uFF1A${input.note.trim()}`);
  }
  return lines.join("\n");
}
function submitTestingVerdict(store, input) {
  const task = store.getTask(input.taskId);
  if (!task) {
    throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
  }
  if (task.stage !== "testing") {
    throw new BoardDomainError(
      "INVALID_STAGE_TRANSITION",
      `Task "${task.id}" must be in "testing" stage to submit verdict (current: "${task.stage}")`,
      409
    );
  }
  const issueItems = input.items.filter((i) => i.status === "issue");
  const passedItems = input.items.filter((i) => i.status === "passed");
  const isApproval = input.verdict === "approve_local_merge" || input.verdict === "approve_pr";
  if (isApproval && issueItems.length > 0) {
    throw new BoardDomainError(
      "TESTING_ISSUES_OPEN",
      `Cannot approve task "${task.id}" while ${issueItems.length} item(s) are marked as issue`,
      409,
      { issueItemIds: issueItems.map((i) => i.id) }
    );
  }
  const submittedBundleSha = input.bundleRootSha256?.trim() ?? "";
  const expectedBundleDir = resolveTaskEvidenceDir(
    task.projectId,
    task.id,
    task.specVersion,
    input.dshHome
  );
  const diskBundle = readEvidenceBundle(task.projectId, task.id, task.specVersion, input.dshHome);
  let verifiedSignoffBundleSha = null;
  if (submittedBundleSha || isApproval && (diskBundle || existsSync13(expectedBundleDir))) {
    if (!diskBundle) {
      throw new BoardDomainError(
        "EVIDENCE_INTEGRITY_FAILED",
        `Evidence bundle missing or unreadable for task "${task.id}" spec v${task.specVersion}`,
        409
      );
    }
    const check = verifyEvidenceBundle(diskBundle.bundleDir);
    if (!check.valid) {
      throw new BoardDomainError(
        "EVIDENCE_INTEGRITY_FAILED",
        `Evidence bundle failed integrity check: ${check.mismatches.join(", ")}`,
        409,
        { mismatches: check.mismatches }
      );
    }
    if (submittedBundleSha && submittedBundleSha !== diskBundle.manifest.rootSha256) {
      throw new BoardDomainError(
        "EVIDENCE_INTEGRITY_FAILED",
        "bundleRootSha256 does not match the current evidence bundle manifest",
        409,
        {
          expectedRootSha256: diskBundle.manifest.rootSha256,
          submittedRootSha256: submittedBundleSha
        }
      );
    }
    verifiedSignoffBundleSha = diskBundle.manifest.rootSha256;
  } else if (diskBundle) {
    const check = verifyEvidenceBundle(diskBundle.bundleDir);
    if (check.valid) {
      verifiedSignoffBundleSha = diskBundle.manifest.rootSha256;
    }
  }
  let nextPreserveIds = [...task.mustPreserveItemIds];
  let nextItems = input.items.map((i) => ({ ...i }));
  let messageId = null;
  if (input.verdict === "partial_pass") {
    const frozenSet = new Set(nextPreserveIds);
    for (const p of passedItems) {
      frozenSet.add(p.id);
    }
    nextPreserveIds = Array.from(frozenSet);
    nextItems = nextItems.map((i) => frozenSet.has(i.id) ? { ...i, frozen: true } : i);
  }
  if (input.verdict === "partial_pass" || input.verdict === "reject_impl" || input.verdict === "reject_spec") {
    const msg = store.appendMessage({
      taskId: task.id,
      senderKind: "human",
      senderId: "owner",
      content: formatTestingFeedbackMessage(input),
      attachments: input.attachments ?? []
    });
    linkAttachmentsToMessage(store, task.id, msg.id, msg.attachments);
    messageId = msg.id;
  }
  let finalStage = task.stage;
  let finalSpecVersion = task.specVersion;
  store.writeControlTx((db, emit, now) => {
    const ts = now();
    db.prepare(
      "UPDATE tasks SET must_preserve_item_ids_json = ?, acceptance_items_json = ?, updated_at = ? WHERE id = ?;"
    ).run(JSON.stringify(nextPreserveIds), JSON.stringify(nextItems), ts, task.id);
    db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?;").run(ts, task.projectId);
    emit({
      type: "task.testing_verdict",
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        verdict: input.verdict,
        issueCount: issueItems.length,
        passedCount: passedItems.length,
        mustPreserveItemIds: nextPreserveIds,
        messageId
      }
    });
  });
  let signoffId = null;
  if (verifiedSignoffBundleSha) {
    const signoff = recordDeliverySignoff(store, {
      taskId: task.id,
      specVersion: task.specVersion,
      bundleRootSha256: verifiedSignoffBundleSha,
      verdict: isApproval ? "approved" : "rejected",
      actor: input.actor?.trim() || "owner",
      device: input.device ?? null,
      viewport: input.viewport ?? null,
      notes: input.note?.trim() || null
    });
    signoffId = signoff.id;
  }
  if (input.verdict === "partial_pass" || input.verdict === "reject_impl") {
    const moved = store.transitionStage({
      taskId: task.id,
      toStage: "developing",
      reason: `testing_${input.verdict}`
    });
    finalStage = moved.stage;
    finalSpecVersion = moved.specVersion;
  } else if (input.verdict === "reject_spec") {
    const bumped = store.bumpSpecVersion({
      taskId: task.id,
      reason: input.note?.trim() || "testing_reject_spec",
      returnToConfirm: true
    });
    finalStage = bumped.task.stage;
    finalSpecVersion = bumped.task.specVersion;
  }
  return {
    taskId: task.id,
    verdict: input.verdict,
    stage: finalStage,
    specVersion: finalSpecVersion,
    mustPreserveItemIds: nextPreserveIds,
    messageId,
    signoffId
  };
}

// src/shadow-merge.ts
import { spawn } from "node:child_process";
import { randomUUID as randomUUID6 } from "node:crypto";
import { existsSync as existsSync15, mkdirSync as mkdirSync9, rmSync as rmSync2 } from "node:fs";
import { resolve as resolve9 } from "node:path";

// src/process-manager.ts
import { execFile as execFile2 } from "node:child_process";
import { existsSync as existsSync14 } from "node:fs";
import { createConnection } from "node:net";
import { join as join11 } from "node:path";
var MINIMAL_OS_ENV_KEYS = [
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "PATHEXT",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "HOME",
  "USERPROFILE",
  "LANG",
  "LC_ALL",
  "PATH"
];
var FORBIDDEN_ENV_PREFIXES = [
  "OPENAI_",
  "ANTHROPIC_",
  "DEEPSEEK_",
  "GEMINI_",
  "DSH_"
];
var FORBIDDEN_ENV_PATTERNS = [
  /_API_KEY$/i,
  /_TOKEN$/i,
  /_SECRET(?:_|$)/i,
  /_PASSWORD(?:_|$)/i,
  /^GOOGLE_API_KEY$/i,
  /^ELECTRON_RUN_AS_NODE$/i
];
var DEFAULT_MANAGED_NODE_CANDIDATES_WIN32 = [
  "D:\\DEEPSEEK_HARNESS_V0.2\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe"
];
function looksLikeElectron(exePath) {
  return /deepseek\s*harness\.exe$|electron(?:\.exe)?$/i.test(exePath);
}
function resolveManagedNodeExecutable(options = {}) {
  const sourceEnv = options.sourceEnv ?? process.env;
  const override = options.overridePath?.trim();
  if (override && existsSync14(override)) {
    return { executable: override, source: "override", isElectron: looksLikeElectron(override) };
  }
  const fromEnv = sourceEnv.DSH_MANAGED_NODE?.trim();
  if (fromEnv && existsSync14(fromEnv)) {
    return { executable: fromEnv, source: "env", isElectron: looksLikeElectron(fromEnv) };
  }
  const candidates = [...options.extraCandidatePaths ?? []];
  if (process.platform === "win32") {
    candidates.push(...DEFAULT_MANAGED_NODE_CANDIDATES_WIN32);
    const localAppData = sourceEnv.LOCALAPPDATA?.trim();
    if (localAppData) {
      candidates.push(
        join11(
          localAppData,
          "DeepSeekHarness",
          "resources",
          "runtime",
          "primary-runtime",
          "dependencies",
          "node",
          "bin",
          "node.exe"
        )
      );
    }
  }
  for (const candidate of candidates) {
    if (candidate && existsSync14(candidate)) {
      return { executable: candidate, source: "managed_dsh", isElectron: looksLikeElectron(candidate) };
    }
  }
  return {
    executable: process.execPath,
    source: "exec_path",
    isElectron: looksLikeElectron(process.execPath)
  };
}
function isForbiddenInheritedKey(key) {
  const upper = key.toUpperCase();
  if (FORBIDDEN_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) return true;
  return FORBIDDEN_ENV_PATTERNS.some((re) => re.test(upper));
}
function lookupEnvCaseInsensitive(env, key) {
  if (env[key] !== void 0) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== void 0) return v;
  }
  return void 0;
}
function sanitizeBrowserEnv(env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === void 0) continue;
    if (k.toUpperCase() === "ELECTRON_RUN_AS_NODE") continue;
    out[k] = v;
  }
  return out;
}
function buildMinimalEnvWhitelist(options = {}) {
  const sourceEnv = options.sourceEnv ?? process.env;
  const targetKind = options.targetKind ?? "generic";
  const out = {
    FORCE_COLOR: "0",
    PYTHONUTF8: "1"
  };
  for (const key of MINIMAL_OS_ENV_KEYS) {
    const val = lookupEnvCaseInsensitive(sourceEnv, key);
    if (val !== void 0) {
      out[key] = val;
    }
  }
  for (const key of options.extraAllowedKeys ?? []) {
    if (!key || isForbiddenInheritedKey(key)) continue;
    const val = lookupEnvCaseInsensitive(sourceEnv, key);
    if (val !== void 0) out[key] = val;
  }
  if (options.allowLiveModelKeys === true && options.allowedModelKeyNames) {
    for (const key of options.allowedModelKeyNames) {
      if (!key) continue;
      const val = lookupEnvCaseInsensitive(sourceEnv, key);
      if (val !== void 0) out[key] = val;
    }
  }
  if (targetKind === "dsh_shadow") {
    if (options.shadowDshHome) {
      out.DSH_HOME = options.shadowDshHome;
    }
    if (options.useElectronAsNode === true) {
      out.ELECTRON_RUN_AS_NODE = "1";
    }
  }
  if (options.overrides) {
    for (const [k, v] of Object.entries(options.overrides)) {
      out[k] = v;
    }
  }
  if (targetKind === "browser") {
    return sanitizeBrowserEnv(out);
  }
  if (targetKind === "generic") {
    return sanitizeBrowserEnv(out);
  }
  return out;
}
function runExecFile(file, args, timeoutMs = 5e3) {
  return new Promise((resolve13) => {
    execFile2(
      file,
      [...args],
      {
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8"
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve13({ ok: true, code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const e = err;
        resolve13({
          ok: false,
          code: typeof e.code === "number" ? e.code : null,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? err.message ?? "")
        });
      }
    );
  });
}
async function batchQueryProcessStartTimes(pids) {
  const result = /* @__PURE__ */ new Map();
  const validPids = Array.from(
    new Set(pids.filter((p) => Number.isInteger(p) && p > 0))
  );
  for (const pid of validPids) {
    result.set(pid, null);
  }
  if (validPids.length === 0) return result;
  if (process.platform === "win32") {
    const pidList = validPids.join(",");
    const psScript = [
      `$ids = @(${pidList})`,
      `foreach ($id in $ids) {`,
      `  try {`,
      `    $p = [System.Diagnostics.Process]::GetProcessById($id)`,
      `    $ms = [DateTimeOffset]::new($p.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()`,
      `    Write-Output "$id=$ms"`,
      `  } catch {`,
      `    Write-Output "$id=null"`,
      `  }`,
      `}`
    ].join("; ");
    const res = await runExecFile(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", psScript],
      7e3
    );
    if (res.stdout) {
      for (const line of res.stdout.split(/\r?\n/)) {
        const m = /^(\d+)=(\d+|null)$/.exec(line.trim());
        if (!m?.[1] || !m[2]) continue;
        const pid = Number(m[1]);
        result.set(pid, m[2] === "null" ? null : Number(m[2]));
      }
    }
    return result;
  }
  for (const pid of validPids) {
    const res = await runExecFile("ps", ["-o", "lstart=", "-p", String(pid)], 3e3);
    if (!res.ok) {
      result.set(pid, null);
      continue;
    }
    const text = res.stdout.trim();
    const parsed = text ? Date.parse(text) : Number.NaN;
    result.set(pid, Number.isFinite(parsed) ? parsed : null);
  }
  return result;
}
async function queryProcessStartTimeMs(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const map = await batchQueryProcessStartTimes([pid]);
  return map.get(pid) ?? null;
}
function isSameProcess(recordedStartedAtMs, observedStartedAtMs, toleranceMs = 5e3) {
  if (observedStartedAtMs === null || !Number.isFinite(observedStartedAtMs)) return false;
  if (recordedStartedAtMs === null || !Number.isFinite(recordedStartedAtMs)) return false;
  return Math.abs(observedStartedAtMs - recordedStartedAtMs) <= toleranceMs;
}
function isLoopbackPortOpen(port, host = "127.0.0.1", timeoutMs = 400) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    return Promise.resolve(false);
  }
  return new Promise((resolve13) => {
    let settled = false;
    const done = (open) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve13(open);
    };
    const socket = createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}
async function waitForPortReleased(port, timeoutMs = 5e3, host = "127.0.0.1") {
  const deadline = Date.now() + Math.max(200, timeoutMs);
  while (Date.now() <= deadline) {
    const open = await isLoopbackPortOpen(port, host, 250);
    if (!open) return true;
    await new Promise((r) => setTimeout(r, 80));
  }
  return !await isLoopbackPortOpen(port, host, 250);
}
async function killProcessTree(pid, options = {}) {
  let killed = false;
  let alreadyExited = false;
  if (!Number.isInteger(pid) || pid <= 0) {
    alreadyExited = true;
  } else if (process.platform === "win32") {
    const res = await runExecFile("taskkill", ["/PID", String(pid), "/T", "/F"], 1e4);
    if (res.ok) {
      killed = true;
    } else {
      const combined = `${res.stdout}
${res.stderr}`;
      if (res.code === 128 || /not found|no running instance|没有找到/i.test(combined)) {
        alreadyExited = true;
      }
    }
  } else {
    try {
      process.kill(-pid, "SIGTERM");
      killed = true;
    } catch {
      try {
        process.kill(pid, "SIGTERM");
        killed = true;
      } catch {
        alreadyExited = true;
      }
    }
    if (killed) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
        }
      }
    }
  }
  let portReleased = true;
  if (typeof options.verifyPort === "number" && options.verifyPort > 0) {
    portReleased = await waitForPortReleased(options.verifyPort, options.portWaitTimeoutMs ?? 5e3);
  }
  return { killed, alreadyExited, portReleased };
}
var defaultProcessControlAdapter = {
  queryStartTimes: batchQueryProcessStartTimes,
  killTree: killProcessTree,
  waitForPortReleased
};

// src/shadow-merge.ts
var MAX_COMMAND_OUTPUT_BYTES = 128 * 1024;
async function runVerificationCommand(cwd, spec, defaultTimeoutMs, env) {
  const args = spec.args ?? [];
  const timeoutMs = Math.max(500, Math.min(3e5, spec.timeoutMs ?? defaultTimeoutMs));
  const startedAt = Date.now();
  const stdoutChunks = [];
  const stderrChunks = [];
  let captured = 0;
  let timedOut = false;
  const append = (target, chunk) => {
    if (captured >= MAX_COMMAND_OUTPUT_BYTES) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const rem = MAX_COMMAND_OUTPUT_BYTES - captured;
    if (buf.byteLength > rem) {
      target.push(buf.subarray(0, rem));
      captured = MAX_COMMAND_OUTPUT_BYTES;
    } else {
      target.push(buf);
      captured += buf.byteLength;
    }
  };
  return await new Promise((resolveRes) => {
    const child = spawn(spec.command, args, {
      cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let settled = false;
    const finish = (exitCode) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRes({
        name: spec.name,
        command: spec.command,
        args: [...args],
        exitCode,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdout: redactSensitiveText(Buffer.concat(stdoutChunks).toString("utf8")),
        stderr: redactSensitiveText(Buffer.concat(stderrChunks).toString("utf8"))
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        void killProcessTree(child.pid).finally(() => finish(null));
      } else {
        finish(null);
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (c) => append(stdoutChunks, c));
    child.stderr?.on("data", (c) => append(stderrChunks, c));
    child.once("error", (err) => {
      append(stderrChunks, err.message);
      finish(1);
    });
    child.once("close", (code) => finish(code));
  });
}
async function rehearseShadowMerge(input) {
  const startedAt = Date.now();
  const repoRoot = resolve9(input.projectRoot);
  const baseBranch = assertValidGitRef(input.baseBranch, "baseBranch");
  const branchName = assertValidGitRef(input.branchName, "branchName");
  const baseShaRes = runGit(repoRoot, ["rev-parse", baseBranch]);
  if (!baseShaRes.ok || !baseShaRes.stdout.trim()) {
    throw new BoardDomainError(
      "PREFLIGHT_BLOCKED",
      `Failed to resolve baseBranch "${baseBranch}": ${baseShaRes.stderr.trim()}`,
      409
    );
  }
  const baseHeadSha = baseShaRes.stdout.trim();
  const branchShaRes = runGit(repoRoot, ["rev-parse", branchName]);
  if (!branchShaRes.ok || !branchShaRes.stdout.trim()) {
    throw new BoardDomainError(
      "PREFLIGHT_BLOCKED",
      `Failed to resolve branchName "${branchName}": ${branchShaRes.stderr.trim()}`,
      409
    );
  }
  const branchHeadSha = branchShaRes.stdout.trim();
  const worktreesRoot = resolveWorktreesRoot(input.dshHome);
  const shadowDir = assertInsideRoot(
    resolve9(worktreesRoot, "_shadow", `rehearsal_${randomUUID6().slice(0, 12)}`),
    worktreesRoot,
    "shadowWorktreePath"
  );
  assertOutsideRepo(shadowDir, repoRoot);
  mkdirSync9(resolve9(shadowDir, ".."), { recursive: true });
  const addRes = runGit(repoRoot, ["worktree", "add", "--detach", shadowDir, baseHeadSha]);
  if (!addRes.ok) {
    throw new BoardDomainError(
      "CONFLICT",
      `Failed to create shadow rehearsal worktree: ${addRes.stderr.trim()}`,
      409
    );
  }
  let mergedCleanly = false;
  let conflictOutput = null;
  const commandResults = [];
  let result = null;
  try {
    const mergeRes = runGit(shadowDir, ["merge", "--no-ff", "--no-commit", branchName]);
    if (!mergeRes.ok) {
      conflictOutput = `${mergeRes.stdout}
${mergeRes.stderr}`.trim();
      runGit(shadowDir, ["merge", "--abort"]);
      result = {
        ok: false,
        mergedCleanly: false,
        baseHeadSha,
        branchHeadSha,
        conflictOutput,
        commandResults,
        durationMs: Date.now() - startedAt,
        shadowCleanedUp: false
      };
    } else {
      mergedCleanly = true;
      const cmdEnv = input.env ?? buildMinimalEnvWhitelist({ targetKind: "generic" });
      const defaultTimeoutMs = input.timeoutMs ?? 6e4;
      for (const cmd of input.commands ?? []) {
        const res = await runVerificationCommand(shadowDir, cmd, defaultTimeoutMs, cmdEnv);
        commandResults.push(res);
        if (res.timedOut || res.exitCode !== 0) {
          break;
        }
      }
      const allCommandsPassed = commandResults.every((r) => !r.timedOut && r.exitCode === 0);
      result = {
        ok: mergedCleanly && allCommandsPassed,
        mergedCleanly,
        baseHeadSha: readGitHeadSha(shadowDir) ?? baseHeadSha,
        branchHeadSha,
        conflictOutput: null,
        commandResults,
        durationMs: Date.now() - startedAt,
        shadowCleanedUp: false
      };
    }
  } finally {
    let cleaned = false;
    try {
      runGit(shadowDir, ["merge", "--abort"]);
    } catch {
    }
    try {
      detachNtfsJunctions(shadowDir, worktreesRoot);
      const rmRes = runGit(repoRoot, ["worktree", "remove", "--force", shadowDir]);
      if (!rmRes.ok && existsSync15(shadowDir)) {
        rmSync2(shadowDir, { recursive: true, force: true });
      }
      runGit(repoRoot, ["worktree", "prune"]);
      cleaned = !existsSync15(shadowDir);
    } catch {
      cleaned = !existsSync15(shadowDir);
    }
    if (result) {
      result.shadowCleanedUp = cleaned;
    }
  }
  if (!result) {
    throw new BoardDomainError("CONFLICT", "Shadow merge rehearsal failed unexpectedly", 500);
  }
  return result;
}

// src/preflight-merge.ts
var DEFAULT_MERGE_LOCK_LEASE_MS = 5 * 60 * 1e3;
function normalizeRepoLockKey(repoRoot) {
  const abs = resolve10(repoRoot);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}
function acquireRepoMergeLock(store, repoRoot, taskId, options = {}) {
  const repoLockKey = normalizeRepoLockKey(repoRoot);
  const holderId = `lock_${randomUUID7().slice(0, 8)}`;
  const leaseTtlMs = Math.max(100, options.leaseTtlMs ?? DEFAULT_MERGE_LOCK_LEASE_MS);
  const holderPid = options.holderPid ?? process.pid;
  let leaseExpiresAt = 0;
  store.writeControlTx((db, _emit, now) => {
    const ts = now();
    const existing = db.prepare(
      "SELECT repo_key, task_id, holder_id, holder_pid, lease_expires_at FROM repo_merge_locks WHERE repo_key = ?;"
    ).get(repoLockKey);
    if (existing) {
      const existingExpiry = Number(existing.lease_expires_at ?? 0);
      if (existingExpiry > 0 && existingExpiry <= ts) {
        db.prepare("DELETE FROM repo_merge_locks WHERE repo_key = ?;").run(repoLockKey);
      } else {
        throw new BoardDomainError(
          "MERGE_LOCK_HELD",
          `Repository merge lock is currently held by task "${String(existing.task_id)}"`,
          409,
          {
            repoLockKey,
            heldByTaskId: String(existing.task_id),
            heldByHolderId: String(existing.holder_id),
            holderPid: existing.holder_pid == null ? null : Number(existing.holder_pid),
            leaseExpiresAt: existingExpiry
          }
        );
      }
    }
    leaseExpiresAt = ts + leaseTtlMs;
    db.prepare(
      `INSERT INTO repo_merge_locks (repo_key, task_id, holder_id, acquired_at, holder_pid, lease_expires_at)
       VALUES (?, ?, ?, ?, ?, ?);`
    ).run(repoLockKey, taskId, holderId, ts, holderPid, leaseExpiresAt);
  });
  return { repoLockKey, holderId, leaseExpiresAt };
}
function verifyHeldRepoMergeLock(store, repoRoot, holderId) {
  const cleanHolder = holderId.trim();
  const repoLockKey = normalizeRepoLockKey(repoRoot);
  const { row, nowMs } = store.readControl((db, now) => ({
    row: db.prepare(
      "SELECT repo_key, task_id, holder_id, lease_expires_at FROM repo_merge_locks WHERE repo_key = ?;"
    ).get(repoLockKey),
    nowMs: now()
  }));
  const leaseExpiresAt = row ? Number(row.lease_expires_at ?? 0) : 0;
  const expired = Boolean(row && leaseExpiresAt > 0 && leaseExpiresAt <= nowMs);
  if (!cleanHolder || !row || expired || String(row.holder_id) !== cleanHolder) {
    throw new BoardDomainError(
      "MERGE_LOCK_HELD",
      "Provided heldMergeLockHolderId does not hold an active merge lock for this repository",
      409,
      {
        repoLockKey,
        providedHolderId: cleanHolder || null,
        heldByTaskId: row && !expired ? String(row.task_id) : null,
        heldByHolderId: row && !expired ? String(row.holder_id) : null
      }
    );
  }
  return {
    repoLockKey,
    holderId: String(row.holder_id),
    taskId: String(row.task_id),
    leaseExpiresAt
  };
}
function releaseRepoMergeLock(store, repoRoot, holderId) {
  const repoLockKey = normalizeRepoLockKey(repoRoot);
  try {
    store.writeControlTx((db) => {
      db.prepare("DELETE FROM repo_merge_locks WHERE repo_key = ? AND holder_id = ?;").run(
        repoLockKey,
        holderId
      );
    });
  } catch {
  }
}
function assertPrPushAllowed(options = {}) {
  if (options.force === true) {
    throw new BoardDomainError(
      "FORCE_PUSH_FORBIDDEN",
      "Force push (--force) is forbidden on pr_open branches; append follow-up commits instead",
      403
    );
  }
}
function parseMergeTreeConflictedFiles(stdout) {
  const files = /* @__PURE__ */ new Set();
  const lines = stdout.split(/\r?\n/);
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (!line.trim()) break;
    const tabIdx = line.indexOf("	");
    if (tabIdx > 0) {
      const pathPart = line.slice(tabIdx + 1).trim();
      if (pathPart) files.add(pathPart);
    }
  }
  return Array.from(files).sort();
}
function runPreflightChecks(store, input) {
  const { task, project } = store.readControl((db) => {
    const tRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(input.taskId);
    if (!tRow) throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    const t = decodeTaskRow(tRow);
    const pRow = db.prepare("SELECT * FROM projects WHERE id = ?;").get(t.projectId);
    if (!pRow) throw new BoardDomainError("NOT_FOUND", `Project "${t.projectId}" not found`, 404);
    return { task: t, project: decodeProjectRow(pRow) };
  });
  const blockers = [];
  const warnings = [];
  const repoLockKey = normalizeRepoLockKey(project.rootPath);
  const dirtyCount = project.isGitRepo ? countDirtyEntries(project.rootPath) : 0;
  const dirtyOk = dirtyCount === 0;
  if (!dirtyOk) {
    warnings.push(`\u4E3B\u5DE5\u4F5C\u533A\u6709 ${dirtyCount} \u4E2A\u672A\u63D0\u4EA4\u6539\u52A8\uFF0C\u5DF2\u7981\u7528\u4E00\u952E\u672C\u5730\u81EA\u52A8\u5408\u5E76`);
  }
  const remoteName = input.remoteName?.trim() ? assertValidGitRef(input.remoteName, "remoteName") : "origin";
  let baseBranch = input.baseBranch?.trim() ? assertValidGitRef(input.baseBranch, "baseBranch") : project.defaultBranch || null;
  if (project.isGitRepo && !baseBranch) {
    const sym = runGit(project.rootPath, ["symbolic-ref", "--short", "HEAD"]);
    if (sym.ok && sym.stdout.trim()) baseBranch = sym.stdout.trim();
  }
  const safeBranchName = input.branchName?.trim() ? assertValidGitRef(input.branchName, "branchName") : void 0;
  let hasRemote = false;
  let remoteRef = null;
  let ahead = 0;
  let behind = 0;
  if (project.isGitRepo && baseBranch) {
    const candidateRef = `refs/remotes/${remoteName}/${baseBranch}`;
    const refExists = runGit(project.rootPath, ["show-ref", "--verify", "--quiet", candidateRef]);
    if (refExists.ok) {
      hasRemote = true;
      remoteRef = `${remoteName}/${baseBranch}`;
      const counts = runGit(project.rootPath, [
        "rev-list",
        "--left-right",
        "--count",
        `${remoteRef}...${baseBranch}`
      ]);
      if (counts.ok) {
        const parts = counts.stdout.trim().split(/\s+/);
        behind = Number(parts[0] ?? 0) || 0;
        ahead = Number(parts[1] ?? 0) || 0;
      }
    }
  }
  const requiresBaselineChoice = hasRemote && ahead > 0;
  const baselineOptions = requiresBaselineChoice ? ["origin_base", "local_head"] : [];
  const chosenBaseline = input.chosenBaseline ?? null;
  if (requiresBaselineChoice && !chosenBaseline) {
    warnings.push(
      `\u672C\u5730 ${baseBranch} \u9886\u5148 ${remoteRef} ${ahead} \u4E2A\u63D0\u4EA4\uFF1B\u5F00 PR \u524D\u987B\u663E\u5F0F\u9009\u62E9\u57FA\u7EBF`
    );
  }
  let mergeTreeChecked = false;
  let mergeTreeOk = true;
  let hasConflicts = false;
  let treeSha = null;
  let conflictedFiles = [];
  const targetBaseRef = chosenBaseline === "origin_base" && remoteRef ? remoteRef : baseBranch;
  if (!project.isGitRepo) {
    blockers.push({ code: "NON_GIT_REPO", message: "Non-Git project cannot run merge-tree pre-flight" });
    mergeTreeOk = false;
  } else if (safeBranchName && targetBaseRef) {
    mergeTreeChecked = true;
    const mtRes = runGit(project.rootPath, [
      "merge-tree",
      "--write-tree",
      targetBaseRef,
      safeBranchName
    ]);
    if (mtRes.ok) {
      treeSha = mtRes.stdout.split(/\r?\n/)[0]?.trim() || null;
      mergeTreeOk = true;
    } else if (mtRes.status === 1) {
      hasConflicts = true;
      mergeTreeOk = false;
      conflictedFiles = parseMergeTreeConflictedFiles(mtRes.stdout);
      blockers.push({
        code: "MERGE_CONFLICT",
        message: `Conflict detected against "${targetBaseRef}": ${conflictedFiles.join(", ") || "see merge-tree output"}`,
        details: { targetBaseRef, branchName: safeBranchName, conflictedFiles }
      });
    } else {
      mergeTreeOk = false;
      blockers.push({
        code: "MISSING_BRANCH",
        message: `git merge-tree failed: ${mtRes.stderr.trim() || mtRes.stdout.trim()}`
      });
    }
  }
  let artifactChecked = false;
  let artifactOk = true;
  let currentArtifactHash = null;
  let hashMatched = null;
  let pathPolicyStatus = null;
  let hardBlockedPaths = [];
  if (input.worktreePath && existsSync16(input.worktreePath)) {
    artifactChecked = true;
    currentArtifactHash = computeWorktreeArtifactHash(input.worktreePath, input.artifactPaths, {
      targetBaseRef: input.bindTargetBaseRef && targetBaseRef ? targetBaseRef : void 0
    });
    if (input.expectedArtifactHash) {
      hashMatched = currentArtifactHash === input.expectedArtifactHash;
      if (!hashMatched) {
        artifactOk = false;
        blockers.push({
          code: "ARTIFACT_HASH_MISMATCH",
          message: "Worktree changed since testing; re-verify before merge",
          details: {
            expectedArtifactHash: input.expectedArtifactHash,
            currentArtifactHash
          }
        });
      }
    }
    const changed = collectWorktreeChangedPaths(input.worktreePath, targetBaseRef ?? void 0);
    const pkgComparisons = {};
    for (const rel of changed) {
      if (rel === "package.json" || rel.endsWith("/package.json")) {
        const refForBase = targetBaseRef ?? "HEAD";
        const beforeRes = runGit(input.worktreePath, ["show", `${refForBase}:${rel}`]);
        const full = resolve10(input.worktreePath, rel);
        const after = existsSync16(full) ? readFileSync7(full, "utf8") : null;
        pkgComparisons[rel] = {
          before: beforeRes.ok ? beforeRes.stdout : null,
          after
        };
      }
    }
    const policy = evaluatePathPolicy(changed, { packageJsonComparisons: pkgComparisons });
    pathPolicyStatus = policy.status;
    hardBlockedPaths = policy.hardBlocked.map((f) => f.path);
    if (hardBlockedPaths.length > 0) {
      artifactOk = false;
      blockers.push({
        code: "HYGIENE_VIOLATION",
        message: `Hard-blocked path(s) present: ${hardBlockedPaths.join(", ")}`,
        details: { hardBlockedPaths }
      });
    }
    const effectiveAllowedPaths = input.allowedPaths?.length ? input.allowedPaths : (() => {
      const subs = listSubsteps(store, task.id).filter(
        (s) => s.kind === "write_code" && s.allowedPaths.length > 0
      );
      return subs.length > 0 ? Array.from(new Set(subs.flatMap((s) => s.allowedPaths))) : [];
    })();
    if (effectiveAllowedPaths.length > 0) {
      try {
        assertWorktreeAllowedPaths(input.worktreePath, effectiveAllowedPaths, targetBaseRef ?? void 0);
      } catch (err) {
        if (err instanceof BoardDomainError) {
          artifactOk = false;
          blockers.push({
            code: "HYGIENE_VIOLATION",
            message: err.message,
            details: err.details
          });
        } else {
          throw err;
        }
      }
    }
  }
  const { lockRow, nowMs } = store.readControl((db, now) => ({
    lockRow: db.prepare("SELECT task_id, holder_id, lease_expires_at FROM repo_merge_locks WHERE repo_key = ?;").get(repoLockKey),
    nowMs: now()
  }));
  const leaseExpiry = lockRow ? Number(lockRow.lease_expires_at ?? 0) : 0;
  const lockExpired = Boolean(lockRow && leaseExpiry > 0 && leaseExpiry <= nowMs);
  const activeLockRow = lockExpired ? void 0 : lockRow;
  const heldByTaskId = activeLockRow ? String(activeLockRow.task_id) : null;
  const heldByHolderId = activeLockRow ? String(activeLockRow.holder_id) : null;
  const providedHolderId = input.heldMergeLockHolderId !== void 0 ? input.heldMergeLockHolderId.trim() : void 0;
  const mutexOk = providedHolderId !== void 0 ? Boolean(providedHolderId && activeLockRow && heldByHolderId === providedHolderId) : !activeLockRow || heldByTaskId === task.id;
  if (!mutexOk) {
    blockers.push({
      code: "MERGE_LOCK_HELD",
      message: providedHolderId !== void 0 ? "Provided heldMergeLockHolderId does not hold an active merge lock for this repository" : `Repository merge lock held by task "${heldByTaskId}"`,
      details: {
        repoLockKey,
        heldByTaskId,
        heldByHolderId,
        ...providedHolderId !== void 0 ? { providedHolderId: providedHolderId || null } : {}
      }
    });
  }
  const localBlockers = [...blockers];
  if (!dirtyOk) {
    localBlockers.push({
      code: "MAIN_WORKTREE_DIRTY",
      message: `Main worktree has ${dirtyCount} uncommitted change(s); one-click local merge is disabled`,
      details: { dirtyCount }
    });
  }
  const prBlockers = [...blockers];
  if (requiresBaselineChoice && !chosenBaseline) {
    prBlockers.push({
      code: "BASELINE_CHOICE_REQUIRED",
      message: `Local "${baseBranch}" is ahead of "${remoteRef}" by ${ahead} commit(s); choose "origin_base" or "local_head"`,
      details: { ahead, behind, remoteRef, baseBranch }
    });
  }
  const report = {
    taskId: task.id,
    projectId: project.id,
    mode: input.mode,
    dirtyMainWorktree: { ok: dirtyOk, dirtyCount },
    aheadBehind: {
      hasRemote,
      remoteRef,
      baseBranch,
      ahead,
      behind,
      requiresBaselineChoice,
      baselineOptions,
      chosenBaseline
    },
    mergeTree: {
      checked: mergeTreeChecked,
      ok: mergeTreeOk,
      hasConflicts,
      treeSha,
      targetBaseRef,
      branchName: safeBranchName ?? null,
      conflictedFiles
    },
    artifactHygiene: {
      checked: artifactChecked,
      ok: artifactOk,
      expectedArtifactHash: input.expectedArtifactHash ?? null,
      currentArtifactHash,
      hashMatched,
      pathPolicyStatus,
      hardBlockedPaths
    },
    mergeMutex: {
      ok: mutexOk,
      repoLockKey,
      heldByTaskId,
      heldByHolderId
    },
    canLocalAutoMerge: localBlockers.length === 0,
    canOpenPr: prBlockers.length === 0,
    blockers: input.mode === "local_merge" ? localBlockers : prBlockers,
    warnings,
    rollbackTemplate: "git revert -m 1 <mergeCommitSha>"
  };
  store.writeControlTx((_db, emit) => {
    emit({
      type: "task.preflight_checked",
      projectId: project.id,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        mode: input.mode,
        canLocalAutoMerge: report.canLocalAutoMerge,
        canOpenPr: report.canOpenPr,
        blockerCodes: report.blockers.map((b) => b.code)
      }
    });
  });
  return report;
}

// src/merge-queue.ts
function decodeMergeQueueRow(row) {
  return {
    id: Number(row.id),
    repoKey: String(row.repo_key),
    taskId: String(row.task_id),
    branchName: String(row.branch_name),
    baseBranch: String(row.base_branch),
    priority: Number(row.priority ?? 0),
    state: String(row.state),
    attempts: Number(row.attempts ?? 0),
    lastError: row.last_error === null || row.last_error === void 0 ? null : String(row.last_error),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at)
  };
}
function enqueueMerge(store, input) {
  const repoKey = normalizeRepoLockKey(input.repoRoot);
  const branchName = assertValidGitRef(input.branchName, "branchName");
  const baseBranch = assertValidGitRef(input.baseBranch, "baseBranch");
  const priority = typeof input.priority === "number" && Number.isFinite(input.priority) ? Math.trunc(input.priority) : 0;
  return store.writeControlTx((db, emit, now) => {
    const taskRow = db.prepare("SELECT id, project_id, spec_version FROM tasks WHERE id = ?;").get(input.taskId);
    if (!taskRow) {
      throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
    }
    const existing = db.prepare("SELECT * FROM merge_queue WHERE task_id = ?;").get(input.taskId);
    const ts = now();
    if (existing) {
      const prevState = String(existing.state);
      if (prevState === "queued" || prevState === "running") {
        throw new BoardDomainError(
          "CONFLICT",
          `Task "${input.taskId}" is already in merge queue (${prevState})`,
          409
        );
      }
      db.prepare(
        `UPDATE merge_queue
         SET repo_key = ?, branch_name = ?, base_branch = ?, priority = ?,
             state = 'queued', last_error = NULL, updated_at = ?
         WHERE task_id = ?;`
      ).run(repoKey, branchName, baseBranch, priority, ts, input.taskId);
    } else {
      db.prepare(
        `INSERT INTO merge_queue (
          repo_key, task_id, branch_name, base_branch, priority,
          state, attempts, last_error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'queued', 0, NULL, ?, ?);`
      ).run(repoKey, input.taskId, branchName, baseBranch, priority, ts, ts);
    }
    const row = db.prepare("SELECT * FROM merge_queue WHERE task_id = ?;").get(input.taskId);
    const item = decodeMergeQueueRow(row);
    emit({
      type: "merge_queue.updated",
      projectId: String(taskRow.project_id),
      taskId: input.taskId,
      specVersion: Number(taskRow.spec_version),
      payload: { action: "enqueued", item }
    });
    return item;
  });
}
function listMergeQueue(store, filter = {}) {
  const repoKey = filter.repoKey ?? (filter.repoRoot ? normalizeRepoLockKey(filter.repoRoot) : void 0);
  return store.readControl((db) => {
    const clauses = [];
    const params = [];
    if (repoKey) {
      clauses.push("repo_key = ?");
      params.push(repoKey);
    }
    if (filter.state) {
      clauses.push("state = ?");
      params.push(filter.state);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.prepare(`SELECT * FROM merge_queue ${where} ORDER BY priority DESC, id ASC;`).all(...params);
    return rows.map(decodeMergeQueueRow);
  });
}
function claimNextMerge(store, repoRoot) {
  const repoKey = normalizeRepoLockKey(repoRoot);
  return store.writeControlTx((db, emit, now) => {
    const nextRow = db.prepare(
      `SELECT * FROM merge_queue
         WHERE repo_key = ? AND state = 'queued'
         ORDER BY priority DESC, id ASC
         LIMIT 1;`
    ).get(repoKey);
    if (!nextRow) return null;
    const id = Number(nextRow.id);
    const ts = now();
    const res = db.prepare(
      `UPDATE merge_queue
         SET state = 'running', attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND state = 'queued';`
    ).run(ts, id);
    if (Number(res.changes ?? 0) !== 1) return null;
    const claimedRow = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    const item = decodeMergeQueueRow(claimedRow);
    emit({
      type: "merge_queue.updated",
      taskId: item.taskId,
      payload: { action: "claimed", item }
    });
    return item;
  });
}
function completeMergeQueueItem(store, id) {
  return store.writeControlTx((db, emit, now) => {
    const existing = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Merge queue item #${id} not found`, 404);
    }
    db.prepare(
      `UPDATE merge_queue SET state = 'merged', last_error = NULL, updated_at = ? WHERE id = ?;`
    ).run(now(), id);
    const row = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    const item = decodeMergeQueueRow(row);
    emit({
      type: "merge_queue.updated",
      taskId: item.taskId,
      payload: { action: "merged", item }
    });
    return item;
  });
}
function failMergeQueueItem(store, id, error, options = {}) {
  const nextState = options.requeue ? "queued" : "failed";
  return store.writeControlTx((db, emit, now) => {
    const existing = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Merge queue item #${id} not found`, 404);
    }
    db.prepare(
      `UPDATE merge_queue SET state = ?, last_error = ?, updated_at = ? WHERE id = ?;`
    ).run(nextState, error.slice(0, 1e3), now(), id);
    const row = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    const item = decodeMergeQueueRow(row);
    emit({
      type: "merge_queue.updated",
      taskId: item.taskId,
      payload: { action: nextState, item }
    });
    return item;
  });
}
function cancelMergeQueueItem(store, id) {
  return store.writeControlTx((db, emit, now) => {
    const existing = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Merge queue item #${id} not found`, 404);
    }
    const curState = String(existing.state);
    if (curState === "merged") {
      throw new BoardDomainError("CONFLICT", `Merge queue item #${id} is already merged`, 409);
    }
    db.prepare(`UPDATE merge_queue SET state = 'cancelled', updated_at = ? WHERE id = ?;`).run(
      now(),
      id
    );
    const row = db.prepare("SELECT * FROM merge_queue WHERE id = ?;").get(id);
    const item = decodeMergeQueueRow(row);
    emit({
      type: "merge_queue.updated",
      taskId: item.taskId,
      payload: { action: "cancelled", item }
    });
    return item;
  });
}
async function drainMergeQueue(store, options) {
  const maxItems = Math.max(1, Math.min(options.maxItems ?? 50, 500));
  const mergedTaskIds = [];
  const failedItems = [];
  let processed = 0;
  const lock = acquireRepoMergeLock(store, options.repoRoot, "__merge_queue_drain__");
  try {
    while (processed < maxItems) {
      const next = claimNextMerge(store, options.repoRoot);
      if (!next) break;
      processed += 1;
      try {
        const res = await options.executor(next, { heldMergeLockHolderId: lock.holderId });
        if (res.ok) {
          completeMergeQueueItem(store, next.id);
          mergedTaskIds.push(next.taskId);
        } else {
          failMergeQueueItem(store, next.id, res.error);
          failedItems.push({ id: next.id, taskId: next.taskId, error: res.error });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        failMergeQueueItem(store, next.id, msg);
        failedItems.push({ id: next.id, taskId: next.taskId, error: msg });
      }
    }
  } finally {
    releaseRepoMergeLock(store, options.repoRoot, lock.holderId);
  }
  return { processed, mergedTaskIds, failedItems };
}

// src/http-routes-pipeline.ts
var VALID_MERGE_QUEUE_STATES = /* @__PURE__ */ new Set([
  "queued",
  "running",
  "merged",
  "failed",
  "cancelled"
]);
async function handlePipelineRoute(deps, method, subPath, url, req, res) {
  const { store, previewManager, outboxWorker, safeDecodeParam: safeDecodeParam2, sendJson: sendJson2, readJsonBody: readJsonBody2 } = deps;
  const evidenceMatch = /^\/tasks\/([^/]+)\/evidence$/.exec(subPath);
  if (evidenceMatch?.[1]) {
    const taskId = safeDecodeParam2(evidenceMatch[1]);
    const task = store.getTask(taskId);
    if (!task) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
      return true;
    }
    if (method === "GET") {
      const existing = readEvidenceBundle(task.projectId, task.id, task.specVersion, deps.dshHome);
      const verification = existing ? verifyEvidenceBundle(existing.bundleDir) : null;
      const signoffs = listDeliverySignoffs(store, task.id, task.specVersion);
      sendJson2(res, 200, {
        ok: true,
        manifest: existing?.manifest ?? null,
        verification: verification ? { valid: verification.valid, mismatches: verification.mismatches } : null,
        signoffs
      });
      return true;
    }
    if (method === "POST") {
      const body = await readJsonBody2(req);
      const savedWt = getTaskWorktree(store, task.id);
      const generated = generateEvidenceBundle(store, {
        taskId: task.id,
        dshHome: deps.dshHome,
        worktreePath: savedWt?.worktreePath,
        baseRef: typeof body.baseRef === "string" ? body.baseRef : void 0,
        commandResults: Array.isArray(body.commandResults) ? body.commandResults : void 0,
        screenshots: Array.isArray(body.screenshots) ? body.screenshots : void 0
      });
      sendJson2(res, 201, { ok: true, manifest: generated.manifest });
      return true;
    }
  }
  const signoffMatch = /^\/tasks\/([^/]+)\/signoff$/.exec(subPath);
  if (method === "POST" && signoffMatch?.[1]) {
    const taskId = safeDecodeParam2(signoffMatch[1]);
    const task = store.getTask(taskId);
    if (!task) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
      return true;
    }
    const body = await readJsonBody2(req);
    const rawVerdict = body.verdict;
    if (rawVerdict !== "approved" && rawVerdict !== "rejected") {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid signoff verdict "${String(rawVerdict)}". Allowed values: approved, rejected`,
        400
      );
    }
    const bundleRootSha256 = typeof body.bundleRootSha256 === "string" ? body.bundleRootSha256.trim() : "";
    if (!bundleRootSha256) {
      throw new BoardDomainError("INVALID_INPUT", "bundleRootSha256 is required", 400);
    }
    const existing = readEvidenceBundle(task.projectId, task.id, task.specVersion, deps.dshHome);
    if (!existing) {
      throw new BoardDomainError(
        "EVIDENCE_INTEGRITY_FAILED",
        `Evidence bundle missing for task "${task.id}" spec v${task.specVersion}`,
        409
      );
    }
    const check = verifyEvidenceBundle(existing.bundleDir);
    if (!check.valid) {
      throw new BoardDomainError(
        "EVIDENCE_INTEGRITY_FAILED",
        `Evidence bundle failed integrity check: ${check.mismatches.join(", ")}`,
        409,
        { mismatches: check.mismatches }
      );
    }
    if (existing.manifest.rootSha256 !== bundleRootSha256) {
      throw new BoardDomainError(
        "EVIDENCE_INTEGRITY_FAILED",
        "bundleRootSha256 does not match the current evidence bundle manifest",
        409,
        {
          expectedRootSha256: existing.manifest.rootSha256,
          submittedRootSha256: bundleRootSha256
        }
      );
    }
    const signoff = recordDeliverySignoff(store, {
      taskId: task.id,
      specVersion: task.specVersion,
      bundleRootSha256,
      verdict: rawVerdict,
      actor: typeof body.actor === "string" && body.actor.trim() ? body.actor.trim() : "owner",
      device: typeof body.device === "string" ? body.device : null,
      viewport: typeof body.viewport === "string" ? body.viewport : null,
      notes: typeof body.notes === "string" ? body.notes : null
    });
    sendJson2(res, 201, { ok: true, signoff });
    return true;
  }
  if (method === "GET" && subPath === "/merge-queue") {
    const repoKey = url.searchParams.get("repoKey") ?? void 0;
    const stateParam = url.searchParams.get("state") ?? void 0;
    const state = stateParam && VALID_MERGE_QUEUE_STATES.has(stateParam) ? stateParam : void 0;
    sendJson2(res, 200, { ok: true, items: listMergeQueue(store, { repoKey, state }) });
    return true;
  }
  if (method === "POST" && subPath === "/merge-queue") {
    const body = await readJsonBody2(req);
    const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
    const task = store.getTask(taskId);
    if (!task) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
      return true;
    }
    const project = store.getProject(task.projectId);
    if (!project) {
      sendJson2(res, 404, { ok: false, code: "NOT_FOUND", error: `Project "${task.projectId}" not found` });
      return true;
    }
    const savedWt = getTaskWorktree(store, task.id);
    const branchName = typeof body.branchName === "string" && body.branchName.trim() ? body.branchName.trim() : savedWt?.branchName ?? "";
    const baseBranch = typeof body.baseBranch === "string" && body.baseBranch.trim() ? body.baseBranch.trim() : project.defaultBranch ?? "main";
    const item = enqueueMerge(store, {
      repoRoot: project.rootPath,
      taskId: task.id,
      branchName,
      baseBranch,
      priority: typeof body.priority === "number" ? body.priority : 0
    });
    sendJson2(res, 201, { ok: true, item });
    return true;
  }
  const cancelQueueMatch = /^\/merge-queue\/(\d+)\/cancel$/.exec(subPath);
  if (method === "POST" && cancelQueueMatch?.[1]) {
    const id = Number(cancelQueueMatch[1]);
    const item = cancelMergeQueueItem(store, id);
    sendJson2(res, 200, { ok: true, item });
    return true;
  }
  if (method === "POST" && subPath === "/merge-queue/drain") {
    const body = await readJsonBody2(req);
    const projectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
    const project = projectId ? store.getProject(projectId) : null;
    if (!project) {
      throw new BoardDomainError("NOT_FOUND", `Project "${projectId}" not found`, 404);
    }
    const result = await drainMergeQueue(store, {
      repoRoot: project.rootPath,
      executor: async (item, { heldMergeLockHolderId }) => {
        const rehearsal = await rehearseShadowMerge({
          projectRoot: project.rootPath,
          baseBranch: item.baseBranch,
          branchName: item.branchName,
          dshHome: deps.dshHome
        });
        if (!rehearsal.ok) {
          return {
            ok: false,
            error: rehearsal.conflictOutput || "Shadow merge rehearsal failed"
          };
        }
        const savedWt = getTaskWorktree(store, item.taskId);
        const finalized = await finalizeTaskAndCleanup(
          { store, previewManager, outboxWorker, dshHome: deps.dshHome },
          {
            taskId: item.taskId,
            mode: "local_merge",
            worktreePath: savedWt?.worktreePath,
            branchName: item.branchName,
            baseBranch: item.baseBranch,
            expectedArtifactHash: savedWt?.lastArtifactHash ?? void 0,
            heldMergeLockHolderId
          }
        );
        if (finalized.worktreeCleanupStatus === "removed" || finalized.worktreeCleanupStatus === "already_absent") {
          deleteTaskWorktreeRecord(store, item.taskId);
        }
        return { ok: true };
      }
    });
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  return false;
}

// src/preview-deliverables.ts
import { spawn as spawn2 } from "node:child_process";
import { existsSync as existsSync17, lstatSync as lstatSync6, mkdirSync as mkdirSync10, realpathSync as realpathSync2, statSync as statSync4 } from "node:fs";
import { homedir as homedir8 } from "node:os";
import { extname, isAbsolute as isAbsolute4, join as join12, relative as relative4, resolve as resolve11 } from "node:path";
var MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".pdf": "application/pdf",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".wasm": "application/wasm"
};
function getMimeType(filePath) {
  const ext = extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}
function resolvePreviewHomesRoot(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join12(homedir8(), ".dsh");
  return resolve11(baseHome, "task-board", "preview-homes");
}
function prepareShadowDshHome(previewId, options = {}) {
  const root = resolvePreviewHomesRoot(options.dshHome);
  const safeSeg = sanitizePathSegment(previewId, "previewId");
  const shadowDshHome = assertInsideRoot(resolve11(root, safeSeg), root, "shadowDshHome");
  mkdirSync10(shadowDshHome, { recursive: true });
  const env = buildMinimalEnvWhitelist({
    targetKind: "dsh_shadow",
    shadowDshHome,
    useElectronAsNode: options.useElectronAsNode === true,
    allowLiveModelKeys: options.allowLiveModelKeys === true,
    allowedModelKeyNames: options.allowedModelKeyNames,
    sourceEnv: options.sourceEnv
  });
  return { shadowDshHome, env };
}
function isLoopbackHost(rawHost) {
  if (!rawHost) return false;
  const hostname = rawHost.split(":")[0]?.trim().toLowerCase() ?? "";
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]" || hostname === "::1";
}
function makeShortSubdomainId(previewId) {
  const cleaned = previewId.toLowerCase().replace(/[^a-z0-9]/g, "");
  return (cleaned.slice(-8) || "preview").padStart(4, "0");
}
function resolvePreviewAccessUrl(options) {
  const cleanPrefix = options.apiPrefix.endsWith("/") ? options.apiPrefix.slice(0, -1) : options.apiPrefix;
  const sandboxPath = `${cleanPrefix}/preview-sandbox/${options.capToken}`;
  let originBase = "";
  if (options.publicUrl?.trim()) {
    let parsed;
    try {
      parsed = new URL(options.publicUrl.trim());
    } catch {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid publicUrl: "${options.publicUrl}"`,
        400
      );
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `publicUrl must use http: or https: protocol, got "${parsed.protocol}"`,
        400
      );
    }
    originBase = parsed.origin;
  } else if (options.localPort && options.localPort > 0 && (!options.requestHost || isLoopbackHost(options.requestHost))) {
    originBase = `http://127.0.0.1:${options.localPort}`;
  }
  let desktopSubdomainUrl = null;
  const useSubdomain = options.enableDesktopSubdomain !== false && typeof options.localPort === "number" && options.localPort > 0 && (!options.requestHost || isLoopbackHost(options.requestHost));
  if (useSubdomain) {
    const shortId = makeShortSubdomainId(options.previewId);
    desktopSubdomainUrl = `http://s-${shortId}.localhost:${options.localPort}${sandboxPath}/`;
  }
  const hashShort = (options.artifactHash ?? "pending").slice(0, 6);
  const url = originBase ? `${originBase}${sandboxPath}/` : `${sandboxPath}/`;
  return {
    previewId: options.previewId,
    kind: options.kind,
    sandboxPath,
    url,
    desktopSubdomainUrl,
    openTarget: "_blank",
    rel: "noopener noreferrer",
    hmrEnabled: false,
    round: options.round,
    artifactHashShort: hashShort,
    banner: `v${options.round} \xB7 ${hashShort} \xB7 \u65E0\u70ED\u66F4\u65B0`,
    deviceTestTarget: options.deviceTestTarget
  };
}
function assertNoControlChars(value, fieldName) {
  if (/[\x00\r\n]/.test(value)) {
    throw new BoardDomainError(
      "RUNNER_VALIDATION_FAILED",
      `Field "${fieldName}" contains forbidden control characters`,
      400
    );
  }
}
function validateFieldValue(field, raw) {
  if (field.type === "string") {
    if (typeof raw !== "string") {
      throw new BoardDomainError("RUNNER_VALIDATION_FAILED", `Field "${field.name}" must be a string`, 400);
    }
    assertNoControlChars(raw, field.name);
    return raw;
  }
  if (field.type === "number") {
    if (typeof raw !== "number" || !Number.isFinite(raw)) {
      throw new BoardDomainError(
        "RUNNER_VALIDATION_FAILED",
        `Field "${field.name}" must be a finite number`,
        400
      );
    }
    if (field.min !== void 0 && raw < field.min) {
      throw new BoardDomainError(
        "RUNNER_VALIDATION_FAILED",
        `Field "${field.name}" must be >= ${field.min}`,
        400
      );
    }
    if (field.max !== void 0 && raw > field.max) {
      throw new BoardDomainError(
        "RUNNER_VALIDATION_FAILED",
        `Field "${field.name}" must be <= ${field.max}`,
        400
      );
    }
    return raw;
  }
  if (field.type === "boolean") {
    if (typeof raw !== "boolean") {
      throw new BoardDomainError("RUNNER_VALIDATION_FAILED", `Field "${field.name}" must be a boolean`, 400);
    }
    return raw;
  }
  if (field.type === "select") {
    if (typeof raw !== "string") {
      throw new BoardDomainError("RUNNER_VALIDATION_FAILED", `Field "${field.name}" must be a string`, 400);
    }
    assertNoControlChars(raw, field.name);
    if (!field.options || !field.options.includes(raw)) {
      throw new BoardDomainError(
        "RUNNER_VALIDATION_FAILED",
        `Field "${field.name}" must be one of: ${(field.options ?? []).join(", ")}`,
        400
      );
    }
    return raw;
  }
  throw new BoardDomainError("RUNNER_VALIDATION_FAILED", `Unsupported field type for "${field.name}"`, 400);
}
function validateAndBuildCliArgv(schema, input = {}) {
  const fieldMap = /* @__PURE__ */ new Map();
  for (const field of schema.fields) {
    fieldMap.set(field.name, field);
  }
  for (const key of Object.keys(input)) {
    if (!fieldMap.has(key)) {
      throw new BoardDomainError(
        "RUNNER_VALIDATION_FAILED",
        `Unknown runner input field: "${key}"`,
        400
      );
    }
  }
  const argv = [];
  for (const field of schema.fields) {
    const raw = Object.prototype.hasOwnProperty.call(input, field.name) ? input[field.name] : field.defaultValue;
    if (raw === void 0 || raw === null) {
      if (field.required) {
        throw new BoardDomainError(
          "RUNNER_VALIDATION_FAILED",
          `Missing required runner field: "${field.name}"`,
          400
        );
      }
      continue;
    }
    const val = validateFieldValue(field, raw);
    const flag = field.flag?.trim() || (field.positional ? null : `--${field.name}`);
    if (flag) {
      assertNoControlChars(flag, `${field.name}.flag`);
    }
    if (field.type === "boolean") {
      if (val === true && flag) {
        argv.push(flag);
      }
    } else if (flag) {
      argv.push(flag, String(val));
    } else {
      argv.push(String(val));
    }
  }
  return argv;
}
async function executeCliRunner(options) {
  const argv = validateAndBuildCliArgv(options.schema, options.input ?? {});
  const fullArgs = [...options.baseArgs ?? [], ...argv];
  const rawTimeout = options.timeoutMs ?? options.schema.timeoutMs ?? 15e3;
  const timeoutMs = Math.max(500, Math.min(3e4, rawTimeout));
  const maxOutputBytes = Math.max(1024, Math.min(512 * 1024, options.maxOutputBytes ?? options.schema.maxOutputBytes ?? 65536));
  const env = buildMinimalEnvWhitelist({
    targetKind: "generic",
    ...options.envOptions ?? {}
  });
  const startedAt = Date.now();
  const stdoutChunks = [];
  const stderrChunks = [];
  let capturedBytes = 0;
  let truncated = false;
  let timedOut = false;
  const appendChunk = (target, chunk) => {
    if (capturedBytes >= maxOutputBytes) {
      truncated = true;
      return;
    }
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
    const remaining = maxOutputBytes - capturedBytes;
    if (buf.byteLength > remaining) {
      target.push(buf.subarray(0, remaining));
      capturedBytes = maxOutputBytes;
      truncated = true;
    } else {
      target.push(buf);
      capturedBytes += buf.byteLength;
    }
  };
  return await new Promise((resolveResult) => {
    const child = spawn2(options.executable, fullArgs, {
      cwd: options.cwd,
      env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let settled = false;
    const finish = (exitCode, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = redactSensitiveText(Buffer.concat(stdoutChunks).toString("utf8"));
      const stderr = redactSensitiveText(Buffer.concat(stderrChunks).toString("utf8"));
      resolveResult({
        ok: !timedOut && exitCode === 0,
        exitCode,
        signal,
        timedOut,
        truncated,
        durationMs: Date.now() - startedAt,
        argv,
        stdout,
        stderr
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) {
        void killProcessTree(child.pid).finally(() => finish(null, "SIGKILL"));
      } else {
        finish(null, "SIGKILL");
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (c) => appendChunk(stdoutChunks, c));
    child.stderr?.on("data", (c) => appendChunk(stderrChunks, c));
    child.once("error", (err) => {
      appendChunk(stderrChunks, err.message);
      finish(1, null);
    });
    child.once("close", (code, signal) => finish(code, signal));
  });
}
var FORBIDDEN_CLI_EXECUTABLES = /* @__PURE__ */ new Set([
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "sh",
  "bash",
  "zsh",
  "dash",
  "fish",
  "wsl",
  "wsl.exe",
  "cscript.exe",
  "wscript.exe",
  "mshta.exe"
]);
var FORBIDDEN_CLI_FLAG_NAMES = /* @__PURE__ */ new Set([
  "-e",
  "--eval",
  "-p",
  "--print",
  "-r",
  "--require",
  "--import",
  "--loader",
  "--experimental-loader",
  "--inspect",
  "--inspect-brk",
  "--inspect-port",
  "--env-file",
  "--env-file-if-exists",
  "-c",
  "/c",
  "/k",
  "-command",
  "-encodedcommand",
  "-enc"
]);
var ALLOWED_NODE_PRE_SCRIPT_FLAGS = /* @__PURE__ */ new Set([
  "--no-warnings",
  "--enable-source-maps",
  "--no-deprecation"
]);
function isPathInsideAnyRoot(candidatePath, roots) {
  for (const root of roots) {
    if (!root) continue;
    try {
      assertInsideOrEqualRoot(candidatePath, root, "path");
      return true;
    } catch {
    }
  }
  return false;
}
function isManagedNodeExecutable(candidateExe) {
  const normCmp2 = (p) => process.platform === "win32" ? p.toLowerCase() : p;
  const resolved = normCmp2(resolveCanonicalPath(candidateExe));
  const managed = normCmp2(resolveCanonicalPath(resolveManagedNodeExecutable().executable));
  const current = normCmp2(resolveCanonicalPath(process.execPath));
  return resolved === managed || resolved === current;
}
function validateCliPreviewCommand(input) {
  const exe = input.executable.trim();
  if (!exe || /[\x00\r\n]/.test(exe)) {
    throw new BoardDomainError(
      "PREVIEW_COMMAND_FORBIDDEN",
      "cli_or_api runner executable is missing or contains forbidden characters",
      403
    );
  }
  const exeBase = exe.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";
  if (FORBIDDEN_CLI_EXECUTABLES.has(exeBase)) {
    throw new BoardDomainError(
      "PREVIEW_COMMAND_FORBIDDEN",
      `Shell executable "${exeBase}" is forbidden for preview runners`,
      403
    );
  }
  const roots = input.allowedRoots.filter((r) => Boolean(r && r.trim()));
  if (roots.length === 0) {
    throw new BoardDomainError(
      "PREVIEW_COMMAND_FORBIDDEN",
      "No registered project or worktree root available to sandbox cli_or_api runner",
      403
    );
  }
  const rawCwd = typeof input.cwd === "string" ? input.cwd.trim() : "";
  if (!rawCwd || /[\x00\r\n]/.test(rawCwd) || !isPathInsideAnyRoot(rawCwd, roots)) {
    throw new BoardDomainError(
      "PREVIEW_COMMAND_FORBIDDEN",
      "cli_or_api runner cwd must reside within the registered project or worktree root",
      403
    );
  }
  const safeCwd = resolveCanonicalPath(rawCwd);
  const isNode = isManagedNodeExecutable(exe);
  const exeInsideRoot = isAbsolute4(exe) && existsSync17(exe) && isPathInsideAnyRoot(exe, roots);
  if (!isNode && !exeInsideRoot) {
    throw new BoardDomainError(
      "PREVIEW_COMMAND_FORBIDDEN",
      "cli_or_api executable must be managed Node or a verified workspace binary",
      403
    );
  }
  const cleanArgs = [];
  let sawScriptArg = false;
  for (const rawArg of input.baseArgs ?? []) {
    const arg = String(rawArg);
    if (/[\x00\r\n]/.test(arg)) {
      throw new BoardDomainError(
        "PREVIEW_COMMAND_FORBIDDEN",
        "cli_or_api baseArgs contains forbidden control characters",
        403
      );
    }
    if (isNode && !sawScriptArg) {
      if (arg === "--" || arg === "-") {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          `Argument "${arg}" is forbidden before Node preview script argument`,
          403
        );
      }
      if (arg.startsWith("-")) {
        if (!ALLOWED_NODE_PRE_SCRIPT_FLAGS.has(arg)) {
          throw new BoardDomainError(
            "PREVIEW_COMMAND_FORBIDDEN",
            `Node flag "${arg}" is forbidden before preview script argument`,
            403
          );
        }
        cleanArgs.push(arg);
        continue;
      }
      if (!arg.trim()) {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          "Node preview script argument must be a non-empty file path",
          403
        );
      }
      const candidateScript = isAbsolute4(arg) ? arg : resolve11(safeCwd, arg);
      if (!isPathInsideAnyRoot(candidateScript, roots)) {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          "Node preview script argument must reside within registered project or worktree root",
          403
        );
      }
      let lstat;
      try {
        lstat = lstatSync6(candidateScript);
      } catch {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          "Node preview script must exist on disk inside registered project or worktree root",
          403
        );
      }
      if (lstat.isSymbolicLink() || !lstat.isFile()) {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          "Node preview script must be a regular non-symlink file",
          403
        );
      }
      let realScript;
      try {
        realScript = realpathSync2(candidateScript);
      } catch {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          "Node preview script realpath could not be verified",
          403
        );
      }
      if (!isPathInsideAnyRoot(realScript, roots)) {
        throw new BoardDomainError(
          "PREVIEW_COMMAND_FORBIDDEN",
          "Node preview script realpath escapes registered project or worktree root",
          403
        );
      }
      sawScriptArg = true;
      cleanArgs.push(realScript);
      continue;
    }
    const lower = arg.toLowerCase();
    const flagPart = lower.includes("=") ? lower.slice(0, lower.indexOf("=")) : lower;
    if (!isNode && FORBIDDEN_CLI_FLAG_NAMES.has(flagPart)) {
      throw new BoardDomainError(
        "PREVIEW_COMMAND_FORBIDDEN",
        `Flag "${flagPart}" is forbidden in cli_or_api preview baseArgs`,
        403
      );
    }
    cleanArgs.push(arg);
  }
  if (isNode && !sawScriptArg) {
    throw new BoardDomainError(
      "PREVIEW_COMMAND_FORBIDDEN",
      "Managed Node cli_or_api preview runner must specify a workspace script path in baseArgs",
      403
    );
  }
  return {
    executable: resolveCanonicalPath(exe),
    baseArgs: cleanArgs,
    cwd: safeCwd
  };
}
function resolveSafeStaticFile(rootDir, sanitizedSubpath) {
  if (!existsSync17(rootDir)) {
    throw new BoardDomainError("PREVIEW_UNAVAILABLE", "Preview static root is unavailable", 404);
  }
  const realRoot = realpathSync2(rootDir);
  const relCandidate = sanitizedSubpath.replace(/^\/+/, "") || "index.html";
  let target = resolve11(realRoot, relCandidate);
  const checkWithinRealRoot = (absCandidate) => {
    const rel = relative4(realRoot, absCandidate);
    if (rel.startsWith("..") || isAbsolute4(rel)) {
      throw new BoardDomainError(
        "INVALID_PREVIEW_PATH",
        "Preview path escapes allowed root boundary",
        403
      );
    }
    return absCandidate;
  };
  checkWithinRealRoot(target);
  if (!existsSync17(target)) return null;
  let realTarget = realpathSync2(target);
  checkWithinRealRoot(realTarget);
  const st = statSync4(realTarget);
  if (st.isDirectory()) {
    target = join12(realTarget, "index.html");
    if (!existsSync17(target)) return null;
    realTarget = realpathSync2(target);
    checkWithinRealRoot(realTarget);
  }
  const finalStat = statSync4(realTarget);
  if (!finalStat.isFile()) return null;
  return {
    filePath: realTarget,
    contentType: getMimeType(realTarget),
    size: finalStat.size
  };
}
function buildSafeContentDisposition(fileName, download) {
  const mode = download ? "attachment" : "inline";
  const clean = fileName.replace(/[\x00-\x1f\x7f"\\/;]/g, "_").trim() || "download";
  const asciiFallback = clean.replace(/[^\x20-\x7e]/g, "_") || "download";
  const encoded = encodeURIComponent(clean);
  return `${mode}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

// src/http-routes-slice3.ts
function normPathCmp2(p) {
  const c = resolveCanonicalPath(p);
  return process.platform === "win32" ? c.toLowerCase() : c;
}
function resolveDbBoundSlice3Worktree(store, taskId, requestedPath) {
  const savedWt = getTaskWorktree(store, taskId);
  if (typeof requestedPath === "string" && requestedPath.trim()) {
    if (!savedWt) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        `Task "${taskId}" has no registered worktree; arbitrary worktreePath is forbidden`,
        403
      );
    }
    if (normPathCmp2(requestedPath) !== normPathCmp2(savedWt.worktreePath)) {
      throw new BoardDomainError(
        "WORKTREE_BOUNDARY_VIOLATION",
        `Requested worktreePath does not match registered worktree for task "${taskId}"`,
        403
      );
    }
  }
  return {
    worktreePath: savedWt?.worktreePath,
    branchName: savedWt?.branchName,
    lastArtifactHash: savedWt?.lastArtifactHash ?? null
  };
}
async function handleSlice3Route(deps, method, subPath, url, req, res) {
  const { store, previewManager, outboxWorker, safeDecodeParam: safeDecodeParam2, sendJson: sendJson2, readJsonBody: readJsonBody2 } = deps;
  if (method === "GET" && subPath === "/previews") {
    const taskId = url.searchParams.get("taskId") ?? void 0;
    sendJson2(res, 200, { ok: true, previews: previewManager.listPreviews(taskId) });
    return true;
  }
  if (method === "POST" && subPath === "/previews") {
    const body = await readJsonBody2(req);
    const localPort = typeof body.localPort === "number" ? body.localPort : req.socket?.localPort ? req.socket.localPort : void 0;
    const registered = await previewManager.registerPreview({
      id: typeof body.id === "string" ? body.id : void 0,
      taskId: String(body.taskId ?? ""),
      kind: String(body.kind ?? "web_app"),
      port: typeof body.port === "number" ? body.port : null,
      pid: typeof body.pid === "number" ? body.pid : null,
      processStartedAt: typeof body.processStartedAt === "number" ? body.processStartedAt : null,
      round: typeof body.round === "number" ? body.round : void 0,
      artifactHash: typeof body.artifactHash === "string" ? body.artifactHash : null,
      worktreePath: typeof body.worktreePath === "string" ? body.worktreePath : null,
      staticDir: typeof body.staticDir === "string" ? body.staticDir : null,
      docRoot: typeof body.docRoot === "string" ? body.docRoot : null,
      shadowDshHome: typeof body.shadowDshHome === "string" ? body.shadowDshHome : null,
      runnerSchema: body.runnerSchema && typeof body.runnerSchema === "object" ? body.runnerSchema : null,
      deviceTestTarget: body.deviceTestTarget === "pc_only" || body.deviceTestTarget === "mobile_only" || body.deviceTestTarget === "both" ? body.deviceTestTarget : void 0,
      metadata: body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata) ? body.metadata : void 0,
      localPort,
      requestHost: typeof req.headers.host === "string" ? req.headers.host : void 0
    });
    sendJson2(res, 201, { ok: true, ...registered });
    return true;
  }
  if (method === "POST" && subPath === "/previews/sweep-idle") {
    const sleptIds = await previewManager.sweepIdlePreviews();
    sendJson2(res, 200, { ok: true, sleptIds });
    return true;
  }
  if (method === "POST" && subPath === "/previews/reclaim-orphans") {
    const report = await previewManager.reclaimOrphanPreviews();
    sendJson2(res, 200, { ok: true, ...report });
    return true;
  }
  const previewAccessMatch = /^\/previews\/([^/]+)\/access$/.exec(subPath);
  if (method === "POST" && previewAccessMatch?.[1]) {
    const id = safeDecodeParam2(previewAccessMatch[1]);
    const body = await readJsonBody2(req);
    const localPort = typeof body.localPort === "number" ? body.localPort : req.socket?.localPort ? req.socket.localPort : void 0;
    const issued = previewManager.issuePreviewAccess(id, {
      localPort,
      requestHost: typeof req.headers.host === "string" ? req.headers.host : void 0
    });
    sendJson2(res, 200, { ok: true, ...issued });
    return true;
  }
  const previewSleepMatch = /^\/previews\/([^/]+)\/sleep$/.exec(subPath);
  if (method === "POST" && previewSleepMatch?.[1]) {
    const id = safeDecodeParam2(previewSleepMatch[1]);
    const body = await readJsonBody2(req);
    const result = await previewManager.sleepPreview(
      id,
      typeof body.reason === "string" ? body.reason : "manual_sleep"
    );
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const previewStopMatch = /^\/previews\/([^/]+)\/stop$/.exec(subPath);
  if (method === "POST" && previewStopMatch?.[1]) {
    const id = safeDecodeParam2(previewStopMatch[1]);
    const body = await readJsonBody2(req);
    const result = await previewManager.stopPreview(
      id,
      typeof body.reason === "string" ? body.reason : "manual_stop"
    );
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const previewRunMatch = /^\/previews\/([^/]+)\/run$/.exec(subPath);
  if (method === "POST" && previewRunMatch?.[1]) {
    const id = safeDecodeParam2(previewRunMatch[1]);
    const preview = previewManager.getPreview(id);
    if (!preview) {
      throw new BoardDomainError("NOT_FOUND", `Preview "${id}" not found`, 404);
    }
    if (preview.kind !== "cli_or_api" || !preview.runnerSchema) {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Preview "${id}" does not have a declarative cli_or_api runnerSchema`,
        400
      );
    }
    const body = await readJsonBody2(req);
    if (body.executable !== void 0 || body.cwd !== void 0) {
      throw new BoardDomainError(
        "INVALID_INPUT",
        "executable and cwd overrides are forbidden on preview runner",
        400
      );
    }
    const execMeta = preview.metadata;
    const executable = typeof execMeta.executable === "string" ? execMeta.executable : "";
    const rawCwd = typeof execMeta.cwd === "string" ? execMeta.cwd : preview.worktreePath;
    if (!executable) {
      throw new BoardDomainError("PREVIEW_COMMAND_FORBIDDEN", "cli_or_api runner requires executable", 403);
    }
    const baseArgs = Array.isArray(execMeta.baseArgs) ? execMeta.baseArgs.map((a) => String(a)) : [];
    const allowedRoots = previewManager.getAllowedRootsForTask(preview.taskId).projectAndWorktreeRoots;
    const validatedCmd = validateCliPreviewCommand({
      executable,
      baseArgs,
      cwd: rawCwd,
      allowedRoots
    });
    const result = await executeCliRunner({
      executable: validatedCmd.executable,
      baseArgs: validatedCmd.baseArgs,
      schema: preview.runnerSchema,
      input: body.input && typeof body.input === "object" && !Array.isArray(body.input) ? body.input : {},
      cwd: validatedCmd.cwd,
      timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : void 0,
      maxOutputBytes: typeof body.maxOutputBytes === "number" ? body.maxOutputBytes : void 0
    });
    sendJson2(res, 200, { ok: true, result });
    return true;
  }
  const verdictMatch = /^\/tasks\/([^/]+)\/testing\/verdict$/.exec(subPath);
  if (method === "POST" && verdictMatch?.[1]) {
    const taskId = safeDecodeParam2(verdictMatch[1]);
    const body = await readJsonBody2(req);
    const result = submitTestingVerdict(store, {
      taskId,
      verdict: String(body.verdict ?? ""),
      items: Array.isArray(body.items) ? body.items : [],
      note: typeof body.note === "string" ? body.note : void 0,
      attachments: Array.isArray(body.attachments) ? body.attachments : void 0,
      device: typeof body.device === "string" ? body.device : void 0,
      viewport: typeof body.viewport === "string" ? body.viewport : void 0,
      round: typeof body.round === "number" ? body.round : void 0,
      artifactHash: typeof body.artifactHash === "string" ? body.artifactHash : null,
      bundleRootSha256: typeof body.bundleRootSha256 === "string" ? body.bundleRootSha256 : null,
      actor: typeof body.actor === "string" ? body.actor : void 0,
      dshHome: deps.dshHome
    });
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  const preflightMatch = /^\/tasks\/([^/]+)\/preflight$/.exec(subPath);
  if (method === "POST" && preflightMatch?.[1]) {
    const taskId = safeDecodeParam2(preflightMatch[1]);
    const body = await readJsonBody2(req);
    const bound = resolveDbBoundSlice3Worktree(store, taskId, body.worktreePath);
    if (body.mode !== void 0 && body.mode !== "local_merge" && body.mode !== "pr_open") {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid preflight mode "${String(body.mode)}". Allowed values: local_merge, pr_open`,
        400
      );
    }
    const report = runPreflightChecks(store, {
      taskId,
      mode: body.mode === "pr_open" ? "pr_open" : "local_merge",
      worktreePath: bound.worktreePath,
      branchName: typeof body.branchName === "string" ? body.branchName : bound.branchName,
      baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : void 0,
      remoteName: typeof body.remoteName === "string" ? body.remoteName : void 0,
      chosenBaseline: body.chosenBaseline === "origin_base" || body.chosenBaseline === "local_head" ? body.chosenBaseline : void 0,
      expectedArtifactHash: typeof body.expectedArtifactHash === "string" ? body.expectedArtifactHash : bound.lastArtifactHash ?? void 0,
      artifactPaths: Array.isArray(body.artifactPaths) ? body.artifactPaths : void 0,
      bindTargetBaseRef: body.bindTargetBaseRef === true
    });
    sendJson2(res, 200, { ok: true, report });
    return true;
  }
  const finalizeMatch = /^\/tasks\/([^/]+)\/finalize$/.exec(subPath);
  if (method === "POST" && finalizeMatch?.[1]) {
    const taskId = safeDecodeParam2(finalizeMatch[1]);
    const body = await readJsonBody2(req);
    const bound = resolveDbBoundSlice3Worktree(store, taskId, body.worktreePath);
    if (body.mode !== void 0 && body.mode !== "local_merge" && body.mode !== "pr_open" && body.mode !== "cancelled") {
      throw new BoardDomainError(
        "INVALID_INPUT",
        `Invalid finalize mode "${String(body.mode)}". Allowed values: local_merge, pr_open, cancelled`,
        400
      );
    }
    const mode = body.mode === "pr_open" || body.mode === "cancelled" ? body.mode : "local_merge";
    const result = await finalizeTaskAndCleanup(
      { store, previewManager, outboxWorker, dshHome: deps.dshHome },
      {
        taskId,
        mode,
        worktreePath: bound.worktreePath,
        branchName: typeof body.branchName === "string" ? body.branchName : bound.branchName,
        baseBranch: typeof body.baseBranch === "string" ? body.baseBranch : void 0,
        remoteName: typeof body.remoteName === "string" ? body.remoteName : void 0,
        chosenBaseline: body.chosenBaseline === "origin_base" || body.chosenBaseline === "local_head" ? body.chosenBaseline : void 0,
        expectedArtifactHash: typeof body.expectedArtifactHash === "string" ? body.expectedArtifactHash : bound.lastArtifactHash ?? void 0,
        artifactPaths: Array.isArray(body.artifactPaths) ? body.artifactPaths : void 0,
        forcePush: body.forcePush === true,
        screenshots: Array.isArray(body.screenshots) ? body.screenshots : void 0,
        prUrl: typeof body.prUrl === "string" ? body.prUrl : void 0
      }
    );
    if (result.worktreeCleanupStatus === "removed" || result.worktreeCleanupStatus === "already_absent") {
      deleteTaskWorktreeRecord(store, taskId);
    }
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  if (method === "GET" && subPath === "/cleanups/pending") {
    sendJson2(res, 200, { ok: true, items: listPendingCleanups(store) });
    return true;
  }
  if (method === "POST" && subPath === "/cleanups/reclaim") {
    const result = reclaimPendingCleanups(store, { dshHome: deps.dshHome });
    sendJson2(res, 200, { ok: true, ...result });
    return true;
  }
  return false;
}

// src/preview-manager.ts
import { createHash as createHash7, randomBytes as randomBytes2, randomUUID as randomUUID8, timingSafeEqual as timingSafeEqual2 } from "node:crypto";
import { existsSync as existsSync18, rmSync as rmSync3 } from "node:fs";
import { homedir as homedir9 } from "node:os";
import { join as join13, resolve as resolve12 } from "node:path";
var DEFAULT_MAX_ACTIVE_PREVIEWS = 3;
var DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1e3;
var ACCESS_TOUCH_DEBOUNCE_MS = 3e4;
function hashCapToken(capToken) {
  return createHash7("sha256").update(capToken, "utf8").digest("hex");
}
function verifyCapTokenHash(capToken, expectedHashHex) {
  if (!capToken || !expectedHashHex) return false;
  const actualBuf = Buffer.from(hashCapToken(capToken), "hex");
  let expectedBuf;
  try {
    expectedBuf = Buffer.from(expectedHashHex, "hex");
  } catch {
    return false;
  }
  if (actualBuf.byteLength !== expectedBuf.byteLength) return false;
  return timingSafeEqual2(actualBuf, expectedBuf);
}
function resolveDshTaskBoardDir(dshHome) {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join13(homedir9(), ".dsh");
  return resolve12(baseHome, "task-board");
}
function assertInAnyRoot(candidate, roots, label, strictlyInside = false) {
  for (const root of roots) {
    if (!root) continue;
    try {
      return strictlyInside ? assertInsideRoot(candidate, root, label) : assertInsideOrEqualRoot(candidate, root, label);
    } catch {
    }
  }
  throw new BoardDomainError(
    "INVALID_PREVIEW_PATH",
    `${label} is outside registered project/worktree boundaries`,
    403,
    { label }
  );
}
var PreviewManager = class {
  store;
  maxActivePreviews;
  idleTimeoutMs;
  sweepIntervalMs;
  dshHome;
  apiPrefix;
  publicUrl;
  enableDesktopSubdomain;
  allowedPreviewRoots;
  nowFn;
  processControl;
  liveManagedIds = /* @__PURE__ */ new Set();
  liveCapTokens = /* @__PURE__ */ new Map();
  tokenCacheByHash = /* @__PURE__ */ new Map();
  hashByPreviewId = /* @__PURE__ */ new Map();
  timer = null;
  stopped = false;
  constructor(store, options = {}) {
    this.store = store;
    this.maxActivePreviews = Math.max(1, Math.min(options.maxActivePreviews ?? DEFAULT_MAX_ACTIVE_PREVIEWS, 32));
    this.idleTimeoutMs = Math.max(1e3, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
    this.sweepIntervalMs = Math.max(1e3, options.sweepIntervalMs ?? 6e4);
    this.dshHome = options.dshHome;
    this.apiPrefix = options.apiPrefix ?? "/api/task-board";
    this.publicUrl = options.publicUrl;
    this.enableDesktopSubdomain = options.enableDesktopSubdomain !== false;
    this.allowedPreviewRoots = options.allowedPreviewRoots ?? [];
    this.nowFn = options.now ?? (() => Date.now());
    this.processControl = options.processControl ?? defaultProcessControlAdapter;
  }
  invalidateCacheForPreview(previewId) {
    const hash = this.hashByPreviewId.get(previewId);
    if (hash) {
      this.tokenCacheByHash.delete(hash);
      this.hashByPreviewId.delete(previewId);
    }
  }
  getEffectiveLastAccessed(preview) {
    const hash = this.hashByPreviewId.get(preview.id);
    const cached = hash ? this.tokenCacheByHash.get(hash) : void 0;
    return Math.max(preview.lastAccessedAt, cached?.preview.lastAccessedAt ?? 0);
  }
  getAllowedRootsForTask(taskId) {
    const tbDir = resolveDshTaskBoardDir(this.dshHome);
    const worktreesRoot = resolveWorktreesRoot(this.dshHome);
    const previewDocsRoot = resolve12(tbDir, "preview-docs");
    const evidenceRoot = resolve12(tbDir, "evidence");
    const homesRoot = resolvePreviewHomesRoot(this.dshHome);
    const projectRoot = this.store.readControl((db) => {
      const tRow = db.prepare("SELECT project_id FROM tasks WHERE id = ?;").get(taskId);
      if (!tRow) return null;
      const pRow = db.prepare("SELECT * FROM projects WHERE id = ?;").get(String(tRow.project_id));
      return pRow ? decodeProjectRow(pRow).rootPath : null;
    });
    const projectAndWorktreeRoots = [
      ...projectRoot ? [projectRoot] : [],
      worktreesRoot,
      ...this.allowedPreviewRoots
    ];
    const docRoots = [...projectAndWorktreeRoots, previewDocsRoot, evidenceRoot];
    return { projectAndWorktreeRoots, docRoots, worktreesRoot, homesRoot };
  }
  start() {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => {
      void this.sweepIdlePreviews();
    }, this.sweepIntervalMs);
    this.timer.unref?.();
  }
  async stop() {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const idsToStop = Array.from(this.liveManagedIds);
    for (const id of idsToStop) {
      try {
        await this.stopPreview(id, "plugin_shutdown");
      } catch {
      }
    }
    this.tokenCacheByHash.clear();
    this.hashByPreviewId.clear();
  }
  async registerPreview(input) {
    if (input.port !== null && input.port !== void 0) {
      if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) {
        throw new BoardDomainError(
          "INVALID_INPUT",
          `Preview port must be an unprivileged integer in [1024, 65535], got ${String(input.port)}`,
          400
        );
      }
    }
    if (input.pid !== null && input.pid !== void 0) {
      if (!Number.isInteger(input.pid) || input.pid <= 0) {
        throw new BoardDomainError("INVALID_INPUT", "Preview pid must be a positive integer", 400);
      }
    }
    const roots = this.getAllowedRootsForTask(input.taskId);
    const validatedWorktree = input.worktreePath ? assertInAnyRoot(input.worktreePath, roots.projectAndWorktreeRoots, "worktreePath") : null;
    const validatedStaticDir = input.staticDir ? assertInAnyRoot(input.staticDir, roots.docRoots, "staticDir") : null;
    const validatedDocRoot = input.docRoot ? assertInAnyRoot(input.docRoot, roots.docRoots, "docRoot") : null;
    const validatedShadowHome = input.shadowDshHome ? assertInAnyRoot(input.shadowDshHome, [roots.homesRoot], "shadowDshHome", true) : null;
    let cleanMetadata = { ...input.metadata ?? {} };
    if (input.kind === "cli_or_api" && input.metadata && typeof input.metadata.executable === "string") {
      const validatedCmd = validateCliPreviewCommand({
        executable: input.metadata.executable,
        baseArgs: Array.isArray(input.metadata.baseArgs) ? input.metadata.baseArgs.map((a) => String(a)) : [],
        cwd: typeof input.metadata.cwd === "string" ? input.metadata.cwd : validatedWorktree,
        allowedRoots: roots.projectAndWorktreeRoots
      });
      cleanMetadata = {
        ...cleanMetadata,
        executable: validatedCmd.executable,
        baseArgs: validatedCmd.baseArgs,
        cwd: validatedCmd.cwd
      };
    }
    const capToken = randomBytes2(32).toString("base64url");
    const capTokenHash = hashCapToken(capToken);
    const id = input.id?.trim() || `prev_${randomUUID8().slice(0, 8)}`;
    const evictedPreviewIds = [];
    while (true) {
      const activeList = this.store.readControl((db) => {
        const rows = db.prepare(
          `SELECT * FROM preview_registrations
             WHERE status = 'active'
             ORDER BY last_accessed_at ASC, created_at ASC;`
        ).all();
        return rows.map(decodePreviewDetailRow);
      });
      if (activeList.length < this.maxActivePreviews) break;
      activeList.sort(
        (a, b) => this.getEffectiveLastAccessed(a) - this.getEffectiveLastAccessed(b) || a.createdAt - b.createdAt
      );
      const lru = activeList[0];
      if (!lru) break;
      await this.sleepPreview(lru.id, "concurrency_cap_eviction");
      evictedPreviewIds.push(lru.id);
    }
    const preview = this.store.writeControlTx((db, emit, now) => {
      const taskRow = db.prepare("SELECT * FROM tasks WHERE id = ?;").get(input.taskId);
      if (!taskRow) {
        throw new BoardDomainError("NOT_FOUND", `Task "${input.taskId}" not found`, 404);
      }
      const task = decodeTaskRow(taskRow);
      const ts = this.nowFn() || now();
      const deviceTarget = input.deviceTestTarget ?? task.deviceTestTarget;
      const round = Math.max(1, input.round ?? 1);
      db.prepare(
        `INSERT INTO preview_registrations (
          id, task_id, kind, cap_token_hash, port, pid, process_started_at,
          round, artifact_hash, status, last_accessed_at, created_at,
          spec_version, worktree_path, static_dir, doc_root, shadow_dsh_home,
          runner_schema_json, device_test_target, metadata_json, stopped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL);`
      ).run(
        id,
        task.id,
        input.kind,
        capTokenHash,
        input.port ?? null,
        input.pid ?? null,
        input.processStartedAt ?? null,
        round,
        input.artifactHash ?? null,
        ts,
        ts,
        task.specVersion,
        validatedWorktree,
        validatedStaticDir,
        validatedDocRoot,
        validatedShadowHome,
        input.runnerSchema ? JSON.stringify(input.runnerSchema) : null,
        deviceTarget,
        JSON.stringify(cleanMetadata)
      );
      const row = db.prepare("SELECT * FROM preview_registrations WHERE id = ?;").get(id);
      const created = decodePreviewDetailRow(row);
      emit({
        type: "preview.registered",
        projectId: task.projectId,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          previewId: created.id,
          kind: created.kind,
          round: created.round,
          artifactHash: created.artifactHash,
          evictedPreviewIds,
          preview: created
        }
      });
      return created;
    });
    if (preview.pid) {
      this.liveManagedIds.add(preview.id);
    }
    this.liveCapTokens.set(preview.id, capToken);
    this.tokenCacheByHash.set(capTokenHash, { preview, lastTouchDbMs: 0 });
    this.hashByPreviewId.set(preview.id, capTokenHash);
    const rawAccess = resolvePreviewAccessUrl({
      previewId: preview.id,
      capToken,
      apiPrefix: this.apiPrefix,
      kind: preview.kind,
      round: preview.round,
      artifactHash: preview.artifactHash,
      deviceTestTarget: preview.deviceTestTarget,
      publicUrl: this.publicUrl,
      localPort: input.localPort,
      requestHost: input.requestHost,
      enableDesktopSubdomain: input.enableDesktopSubdomain ?? this.enableDesktopSubdomain
    });
    const access = this.applyEntryFile(rawAccess, preview.metadata);
    return { preview, capToken, access, evictedPreviewIds };
  }
  applyEntryFile(access, metadata) {
    const rawEntry = typeof metadata.entryFile === "string" ? metadata.entryFile.trim() : "";
    if (!rawEntry || rawEntry.includes("..") || rawEntry.includes("\\") || rawEntry.startsWith("/")) {
      return access;
    }
    const cleanEntry = rawEntry.replace(/^\/+/, "");
    const appendEntry = (base) => base.endsWith("/") ? `${base}${cleanEntry}` : `${base}/${cleanEntry}`;
    return {
      ...access,
      sandboxPath: appendEntry(access.sandboxPath),
      url: appendEntry(access.url),
      desktopSubdomainUrl: access.desktopSubdomainUrl ? appendEntry(access.desktopSubdomainUrl) : null
    };
  }
  issuePreviewAccess(id, options = {}) {
    const existing = this.getPreview(id);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Preview "${id}" not found`, 404);
    }
    if (existing.status !== "active") {
      throw new BoardDomainError(
        "PREVIEW_UNAVAILABLE",
        `Preview "${id}" is currently ${existing.status}`,
        409
      );
    }
    let capToken = this.liveCapTokens.get(id);
    let activePreview = existing;
    if (!capToken || !verifyCapTokenHash(capToken, existing.capTokenHash)) {
      capToken = randomBytes2(32).toString("base64url");
      const capTokenHash = hashCapToken(capToken);
      this.invalidateCacheForPreview(id);
      this.liveCapTokens.set(id, capToken);
      const ts = this.nowFn();
      this.store.writeControlTx((db, _emit, now) => {
        db.prepare(
          "UPDATE preview_registrations SET cap_token_hash = ?, last_accessed_at = ? WHERE id = ?;"
        ).run(capTokenHash, ts || now(), id);
      });
      activePreview = { ...existing, capTokenHash, lastAccessedAt: ts };
      this.tokenCacheByHash.set(capTokenHash, { preview: activePreview, lastTouchDbMs: ts });
      this.hashByPreviewId.set(id, capTokenHash);
    }
    const rawAccess = resolvePreviewAccessUrl({
      previewId: activePreview.id,
      capToken,
      apiPrefix: this.apiPrefix,
      kind: activePreview.kind,
      round: activePreview.round,
      artifactHash: activePreview.artifactHash,
      deviceTestTarget: activePreview.deviceTestTarget,
      publicUrl: this.publicUrl,
      localPort: options.localPort,
      requestHost: options.requestHost,
      enableDesktopSubdomain: options.enableDesktopSubdomain ?? this.enableDesktopSubdomain
    });
    return { preview: activePreview, access: this.applyEntryFile(rawAccess, activePreview.metadata) };
  }
  getPreview(id) {
    return this.store.readControl((db) => {
      const row = db.prepare("SELECT * FROM preview_registrations WHERE id = ?;").get(id);
      return row ? decodePreviewDetailRow(row) : null;
    });
  }
  listPreviews(taskId) {
    return this.store.readControl((db) => {
      const rows = taskId ? db.prepare(
        "SELECT * FROM preview_registrations WHERE task_id = ? ORDER BY created_at DESC, id ASC;"
      ).all(taskId) : db.prepare("SELECT * FROM preview_registrations ORDER BY created_at DESC, id ASC;").all();
      return rows.map(decodePreviewDetailRow);
    });
  }
  findByTokenAnyStatus(capToken) {
    const candidateHash = hashCapToken(capToken);
    return this.store.readControl((db) => {
      const row = db.prepare("SELECT * FROM preview_registrations WHERE cap_token_hash = ? LIMIT 1;").get(candidateHash);
      if (!row) return null;
      const decoded = decodePreviewDetailRow(row);
      return verifyCapTokenHash(capToken, decoded.capTokenHash) ? decoded : null;
    });
  }
  /**
   * Resolves an active preview by capability token using an in-memory `capTokenHash` cache
   * and debounces `last_accessed_at` SQLite updates to at most 1 write per 30 seconds per preview.
   */
  resolveActiveByToken(capToken) {
    const candidateHash = hashCapToken(capToken);
    let entry = this.tokenCacheByHash.get(candidateHash);
    if (entry) {
      if (entry.preview.status !== "active" || !verifyCapTokenHash(capToken, entry.preview.capTokenHash)) {
        this.tokenCacheByHash.delete(candidateHash);
        return null;
      }
    } else {
      const found = this.findByTokenAnyStatus(capToken);
      if (!found || found.status !== "active") return null;
      entry = { preview: found, lastTouchDbMs: 0 };
      this.tokenCacheByHash.set(candidateHash, entry);
      this.hashByPreviewId.set(found.id, candidateHash);
    }
    const ts = this.nowFn();
    entry.preview = { ...entry.preview, lastAccessedAt: ts };
    if (entry.lastTouchDbMs === 0 || ts - entry.lastTouchDbMs >= ACCESS_TOUCH_DEBOUNCE_MS) {
      try {
        this.store.writeControlTx((db) => {
          db.prepare("UPDATE preview_registrations SET last_accessed_at = ? WHERE id = ?;").run(
            ts,
            entry.preview.id
          );
        });
        entry.lastTouchDbMs = ts;
      } catch {
      }
    }
    return entry.preview;
  }
  async killVerifiedPreviewProcess(existing) {
    if (!existing.pid) {
      if (existing.port && existing.status === "active") {
        return this.processControl.waitForPortReleased(existing.port, 500);
      }
      return true;
    }
    const startTimes = await this.processControl.queryStartTimes([existing.pid]);
    const observed = startTimes.get(existing.pid) ?? null;
    if (!isSameProcess(existing.processStartedAt, observed)) {
      this.liveManagedIds.delete(existing.id);
      return true;
    }
    const killRes = await this.processControl.killTree(existing.pid, {
      verifyPort: existing.port
    });
    this.liveManagedIds.delete(existing.id);
    return killRes.portReleased;
  }
  async sleepPreview(id, reason = "idle_timeout") {
    const existing = this.getPreview(id);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Preview "${id}" not found`, 404);
    }
    const portReleased = existing.pid ? await this.killVerifiedPreviewProcess(existing) : true;
    this.liveCapTokens.delete(existing.id);
    this.invalidateCacheForPreview(existing.id);
    const updated = this.store.writeControlTx((db, emit) => {
      db.prepare("UPDATE preview_registrations SET status = 'sleeping' WHERE id = ?;").run(id);
      const row = db.prepare("SELECT * FROM preview_registrations WHERE id = ?;").get(id);
      const decoded = decodePreviewDetailRow(row);
      emit({
        type: "preview.slept",
        taskId: decoded.taskId,
        specVersion: decoded.specVersion,
        payload: { previewId: decoded.id, reason, portReleased, preview: decoded }
      });
      return decoded;
    });
    return { preview: updated, portReleased };
  }
  removeShadowDshHome(shadowDshHome) {
    if (!shadowDshHome) return;
    const homesRoot = resolvePreviewHomesRoot(this.dshHome);
    let safeDir;
    try {
      safeDir = assertInsideRoot(shadowDshHome, homesRoot, "shadowDshHome");
    } catch {
      return;
    }
    if (!existsSync18(safeDir)) return;
    try {
      detachNtfsJunctions(safeDir, homesRoot);
      rmSync3(resolveCanonicalPath(safeDir), { recursive: true, force: true });
    } catch {
    }
  }
  async stopPreview(id, reason = "manual_stop") {
    const existing = this.getPreview(id);
    if (!existing) {
      throw new BoardDomainError("NOT_FOUND", `Preview "${id}" not found`, 404);
    }
    const portReleased = await this.killVerifiedPreviewProcess(existing);
    this.liveCapTokens.delete(existing.id);
    this.invalidateCacheForPreview(existing.id);
    this.removeShadowDshHome(existing.shadowDshHome);
    const ts = this.nowFn();
    const updated = this.store.writeControlTx((db, emit) => {
      db.prepare(
        "UPDATE preview_registrations SET status = 'stopped', stopped_at = ? WHERE id = ?;"
      ).run(ts, id);
      const row = db.prepare("SELECT * FROM preview_registrations WHERE id = ?;").get(id);
      const decoded = decodePreviewDetailRow(row);
      emit({
        type: "preview.stopped",
        taskId: decoded.taskId,
        specVersion: decoded.specVersion,
        payload: { previewId: decoded.id, reason, portReleased, preview: decoded }
      });
      return decoded;
    });
    return { preview: updated, portReleased };
  }
  async stopTaskPreviews(taskId, reason = "task_finalized") {
    const list = this.listPreviews(taskId).filter((p) => p.status !== "stopped");
    const stoppedIds = [];
    let allPortsReleased = true;
    for (const preview of list) {
      const res = await this.stopPreview(preview.id, reason);
      stoppedIds.push(preview.id);
      if (!res.portReleased) allPortsReleased = false;
    }
    return { stoppedIds, allPortsReleased };
  }
  async sweepIdlePreviews() {
    const cutoff = this.nowFn() - this.idleTimeoutMs;
    const candidates = this.store.readControl((db) => {
      const rows = db.prepare(
        `SELECT * FROM preview_registrations
           WHERE status = 'active' AND last_accessed_at <= ?
           ORDER BY last_accessed_at ASC, created_at ASC;`
      ).all(cutoff);
      return rows.map(decodePreviewDetailRow);
    });
    const sleptIds = [];
    for (const item of candidates) {
      if (this.getEffectiveLastAccessed(item) > cutoff) continue;
      await this.sleepPreview(item.id, "idle_timeout");
      sleptIds.push(item.id);
    }
    return sleptIds;
  }
  /**
   * Startup orphan recovery: checks every `active` DB row not owned by this live session,
   * verifies `(pid, processStartedAt)` against the OS so recycled PIDs are NEVER killed,
   * terminates matching orphan trees, and marks them `stopped`.
   */
  async reclaimOrphanPreviews() {
    const candidates = this.store.readControl((db) => {
      const rows = db.prepare(
        `SELECT * FROM preview_registrations
           WHERE status = 'active' AND pid IS NOT NULL;`
      ).all();
      return rows.map(decodePreviewDetailRow);
    }).filter((p) => !this.liveManagedIds.has(p.id));
    const pids = candidates.map((c) => c.pid).filter((p) => p > 0);
    const startTimes = await this.processControl.queryStartTimes(pids);
    const reclaimedIds = [];
    const skippedRecycledPidIds = [];
    for (const cand of candidates) {
      const pid = cand.pid;
      const observedStart = startTimes.get(pid) ?? null;
      const isMatch = isSameProcess(cand.processStartedAt, observedStart);
      if (isMatch) {
        await this.processControl.killTree(pid, { verifyPort: cand.port });
        reclaimedIds.push(cand.id);
      } else {
        skippedRecycledPidIds.push(cand.id);
      }
      this.invalidateCacheForPreview(cand.id);
      this.removeShadowDshHome(cand.shadowDshHome);
      const ts = this.nowFn();
      this.store.writeControlTx((db, emit) => {
        db.prepare(
          "UPDATE preview_registrations SET status = 'stopped', stopped_at = ? WHERE id = ?;"
        ).run(ts, cand.id);
        const row = db.prepare("SELECT * FROM preview_registrations WHERE id = ?;").get(cand.id);
        const decoded = row ? decodePreviewDetailRow(row) : void 0;
        emit({
          type: "preview.orphan_reclaimed",
          taskId: cand.taskId,
          specVersion: cand.specVersion,
          payload: {
            previewId: cand.id,
            pid,
            matchedIdentity: isMatch,
            recordedStartedAt: cand.processStartedAt,
            observedStartedAt: observedStart,
            ...decoded ? { preview: decoded } : {}
          }
        });
      });
    }
    return {
      scanned: candidates.length,
      reclaimedIds,
      skippedRecycledPidIds
    };
  }
};

// src/sse-bus.ts
var DEFAULT_MAX_SSE_SUBSCRIBERS = 32;
var DEFAULT_MAX_LONG_POLL_WAITERS = 64;
var DEFAULT_MAX_BUFFERED_BYTES = 256 * 1024;
function matchesFilter(event, filter) {
  if (!filter) return true;
  if (filter.projectId && event.projectId !== filter.projectId) return false;
  if (filter.taskId && event.taskId !== filter.taskId) return false;
  return true;
}
function formatSseFrame(event) {
  return `id: ${event.eventId}
event: ${event.type}
data: ${JSON.stringify(event)}

`;
}
function parseEventCursor(raw) {
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return 0;
  const parsed = Number.parseInt(val.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}
var TaskBoardEventBus = class {
  store;
  heartbeatMs;
  maxSseSubscribers;
  maxLongPollWaiters;
  maxBufferedBytes;
  subscribers = /* @__PURE__ */ new Set();
  sseSubscribers = /* @__PURE__ */ new Set();
  longPollWaiters = /* @__PURE__ */ new Set();
  sharedHeartbeatTimer = null;
  disposed = false;
  constructor(store, options = {}) {
    this.store = store;
    this.heartbeatMs = Math.max(1e3, options.heartbeatMs ?? 15e3);
    this.maxSseSubscribers = Math.max(1, options.maxSseSubscribers ?? DEFAULT_MAX_SSE_SUBSCRIBERS);
    this.maxLongPollWaiters = Math.max(1, options.maxLongPollWaiters ?? DEFAULT_MAX_LONG_POLL_WAITERS);
    this.maxBufferedBytes = Math.max(1, options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES);
    this.store.setEventListener((ev) => this.publish(ev));
  }
  get subscriberCount() {
    return this.subscribers.size;
  }
  get sseSubscriberCount() {
    return this.sseSubscribers.size;
  }
  get longPollWaiterCount() {
    return this.longPollWaiters.size;
  }
  ensureSharedHeartbeat() {
    if (this.sharedHeartbeatTimer || this.sseSubscribers.size === 0 || this.disposed) return;
    this.sharedHeartbeatTimer = setInterval(() => {
      const ts = Date.now();
      for (const sub of Array.from(this.sseSubscribers)) {
        try {
          sub.onHeartbeat?.(ts);
        } catch {
          sub.onClose?.();
        }
      }
      if (this.sseSubscribers.size === 0) {
        this.stopSharedHeartbeat();
      }
    }, this.heartbeatMs);
    this.sharedHeartbeatTimer.unref?.();
  }
  stopSharedHeartbeat() {
    if (this.sharedHeartbeatTimer) {
      clearInterval(this.sharedHeartbeatTimer);
      this.sharedHeartbeatTimer = null;
    }
  }
  publish(event) {
    if (this.disposed) return;
    for (const sub of Array.from(this.subscribers)) {
      if (!matchesFilter(event, sub.filter)) continue;
      try {
        sub.onEvent(event);
      } catch {
      }
    }
  }
  subscribe(listener, filter) {
    if (this.disposed) return () => {
    };
    const entry = { filter, onEvent: listener };
    this.subscribers.add(entry);
    return () => {
      this.subscribers.delete(entry);
    };
  }
  /**
   * Zero-polling long-poll wait for external Agents / MCP clients:
   * returns immediately if persistent events already exist after `afterEventId`,
   * otherwise sleeps until a matching event commits or `timeoutMs` elapses.
   */
  waitForEvent(options) {
    if (this.disposed) {
      return Promise.resolve({
        timedOut: true,
        latestEventId: 0,
        events: []
      });
    }
    const immediate = this.store.listEventsAfter(options.afterEventId, {
      limit: options.limit ?? 100,
      projectId: options.filter?.projectId,
      taskId: options.filter?.taskId
    });
    if (immediate.length > 0) {
      return Promise.resolve({
        timedOut: false,
        latestEventId: immediate[immediate.length - 1].eventId,
        events: immediate
      });
    }
    if (this.longPollWaiters.size >= this.maxLongPollWaiters) {
      return Promise.reject(
        new BoardDomainError(
          "CONFLICT",
          `Too many concurrent long-poll waiters (limit: ${this.maxLongPollWaiters})`,
          503
        )
      );
    }
    const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? 25e3, 3e5));
    return new Promise((resolve13) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        this.subscribers.delete(sub);
        this.longPollWaiters.delete(sub);
        options.signal?.removeEventListener("abort", onAbort);
      };
      const finish = (res) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve13(res);
      };
      const onAbort = () => {
        finish({
          timedOut: true,
          latestEventId: this.safeLatestEventId(),
          events: []
        });
      };
      const sub = {
        filter: options.filter,
        onEvent: (event) => {
          if (event.eventId <= options.afterEventId) return;
          finish({
            timedOut: false,
            latestEventId: event.eventId,
            events: [event]
          });
        },
        onClose: () => {
          finish({
            timedOut: true,
            latestEventId: this.safeLatestEventId(),
            events: []
          });
        }
      };
      const timer = setTimeout(() => {
        finish({
          timedOut: true,
          latestEventId: this.safeLatestEventId(),
          events: []
        });
      }, timeoutMs);
      timer.unref?.();
      this.subscribers.add(sub);
      this.longPollWaiters.add(sub);
      if (options.signal?.aborted) {
        onAbort();
      } else {
        options.signal?.addEventListener("abort", onAbort, { once: true });
      }
    });
  }
  /**
   * Attaches a standard HTTP SSE response with cursor replay (`Last-Event-ID` or
   * `?afterEventId=`) + live deduplicated push + slow-writer eviction + single shared heartbeat.
   */
  attachSseStream(req, res, options = {}) {
    if (this.disposed) {
      res.writeHead(503, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(JSON.stringify({ ok: false, error: "event bus disposed" }));
      return () => {
      };
    }
    if (this.sseSubscribers.size >= this.maxSseSubscribers) {
      res.writeHead(503, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
      });
      res.end(
        JSON.stringify({
          ok: false,
          code: "CONFLICT",
          error: `SSE subscriber limit (${this.maxSseSubscribers}) reached`
        })
      );
      return () => {
      };
    }
    const headerCursor = parseEventCursor(req.headers["last-event-id"]);
    const cursor = options.afterEventId && options.afterEventId > 0 ? options.afterEventId : headerCursor;
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.flushHeaders?.();
    let lastSentId = cursor;
    let closed = false;
    const bufferedDuringReplay = [];
    let replaying = true;
    const isSlowWriter = () => {
      const queued = typeof res.writableLength === "number" ? res.writableLength : 0;
      return queued > this.maxBufferedBytes;
    };
    const safeWrite = (chunk) => {
      if (closed || res.writableEnded || res.destroyed) return false;
      if (isSlowWriter()) {
        detach();
        return false;
      }
      try {
        res.write(chunk);
        if (isSlowWriter()) {
          detach();
          return false;
        }
        return true;
      } catch {
        detach();
        return false;
      }
    };
    const writeEvent = (ev) => {
      if (closed || res.writableEnded || res.destroyed) return;
      if (ev.eventId <= lastSentId) return;
      lastSentId = ev.eventId;
      safeWrite(formatSseFrame(ev));
    };
    const sub = {
      filter: options.filter,
      onEvent: (ev) => {
        if (replaying) {
          bufferedDuringReplay.push(ev);
        } else {
          writeEvent(ev);
        }
      },
      onHeartbeat: (ts) => {
        safeWrite(`: heartbeat ${ts}

`);
      },
      onClose: () => detach()
    };
    const detach = () => {
      if (closed) return;
      closed = true;
      this.subscribers.delete(sub);
      this.sseSubscribers.delete(sub);
      if (this.sseSubscribers.size === 0) {
        this.stopSharedHeartbeat();
      }
      req.off("close", detach);
      req.off("error", detach);
      res.off("close", detach);
      res.off("error", detach);
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
        }
      }
    };
    this.subscribers.add(sub);
    this.sseSubscribers.add(sub);
    this.ensureSharedHeartbeat();
    req.once("close", detach);
    req.once("error", detach);
    res.once("close", detach);
    res.once("error", detach);
    safeWrite(`: connected latest=${this.store.getLatestEventId()}

`);
    const minRetained = this.store.getMinRetainedEventId();
    if (cursor > 0 && minRetained > 1 && cursor < minRetained - 1) {
      safeWrite(
        `event: resync_required
data: ${JSON.stringify({ reason: "cursor_pruned", minRetainedEventId: minRetained })}

`
      );
    }
    const backlog = this.store.listEventsAfter(cursor, {
      limit: 500,
      projectId: options.filter?.projectId,
      taskId: options.filter?.taskId
    });
    for (const ev of backlog) {
      writeEvent(ev);
    }
    replaying = false;
    for (const ev of bufferedDuringReplay) {
      writeEvent(ev);
    }
    bufferedDuringReplay.length = 0;
    return detach;
  }
  disposeAll() {
    if (this.disposed) return;
    this.disposed = true;
    this.stopSharedHeartbeat();
    this.store.setEventListener(void 0);
    for (const sub of Array.from(this.subscribers)) {
      try {
        sub.onClose?.();
      } catch {
      }
    }
    this.subscribers.clear();
    this.sseSubscribers.clear();
    this.longPollWaiters.clear();
  }
  safeLatestEventId() {
    try {
      return this.store.getLatestEventId();
    } catch {
      return 0;
    }
  }
};

// src/http-routes.ts
var MAX_JSON_BODY_BYTES = 256 * 1024;
function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(JSON.stringify(body));
}
function safeDecodeParam(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new BoardDomainError("INVALID_INPUT", "Malformed URL path parameter encoding", 400);
  }
}
function hasQueryToken(url) {
  for (const key of url.searchParams.keys()) {
    if (key.toLowerCase() === "token") return true;
  }
  return false;
}
function isOwnerPeer(peer) {
  if (!peer || typeof peer !== "object" || Array.isArray(peer)) return false;
  const record = peer;
  if ("principal" in record) {
    const principal = record.principal;
    if (!principal || typeof principal !== "object" || Array.isArray(principal)) return false;
    return principal.kind === "owner";
  }
  return typeof record.id === "string" && record.id.trim().length > 0;
}
async function admitOwnerRequest(connection, req, res, peer, options = {}) {
  let reqUrl;
  try {
    reqUrl = new URL(req.url ?? "/", "http://dsh.invalid");
  } catch {
    sendJson(res, 400, { ok: false, code: "INVALID_INPUT", error: "Malformed request URL" });
    return false;
  }
  if (hasQueryToken(reqUrl)) {
    sendJson(res, 400, {
      ok: false,
      code: "TOKEN_IN_QUERY_FORBIDDEN",
      error: "Authentication tokens in URL query parameters are forbidden"
    });
    return false;
  }
  const hasAgentHeader = req.headers[AGENT_TOKEN_HEADER] !== void 0;
  if (hasAgentHeader) {
    if (options.allowAgentToken === false) {
      sendJson(res, 403, {
        ok: false,
        code: "FORBIDDEN_NON_OWNER",
        error: "Local agent token is rejected on non-loopback listener"
      });
      return false;
    }
    if (verifyAgentTokenHeader(req, options.agentToken)) {
      const prefix = normalizeApiPrefix(options.apiPrefix);
      const subPath = reqUrl.pathname.startsWith(prefix) ? reqUrl.pathname.slice(prefix.length) || "/" : reqUrl.pathname;
      const method = (req.method ?? "GET").toUpperCase();
      if (!isAgentTokenRouteAllowed(method, subPath)) {
        sendJson(res, 403, {
          ok: false,
          code: "FORBIDDEN_NON_OWNER",
          error: `Local agent token is not permitted to invoke ${method} ${subPath}`
        });
        return false;
      }
      return true;
    }
    sendJson(res, 403, {
      ok: false,
      code: "FORBIDDEN_NON_OWNER",
      error: "Forbidden (invalid local agent token)"
    });
    return false;
  }
  let resolvedPeer = peer;
  if (resolvedPeer === void 0) {
    if (typeof connection?.admit !== "function") {
      sendJson(res, 503, {
        ok: false,
        code: "ADMIT_UNAVAILABLE",
        error: "admit unavailable (fail-closed)"
      });
      return false;
    }
    let admission;
    try {
      admission = await connection.admit({
        headers: req.headers,
        method: req.method,
        url: reqUrl,
        transport: "http",
        socket: req.socket
      });
    } catch {
      sendJson(res, 503, {
        ok: false,
        code: "ADMIT_UNAVAILABLE",
        error: "admission check failed (fail-closed)"
      });
      return false;
    }
    if (admission === false || admission == null || typeof admission === "object" && "rejection" in admission && Boolean(admission.rejection)) {
      const rejectionVal = typeof admission === "object" && admission !== null ? admission.rejection : void 0;
      const status = typeof rejectionVal === "number" ? rejectionVal : 403;
      sendJson(res, status, {
        ok: false,
        code: status === 401 ? "UNAUTHORIZED" : "FORBIDDEN_NON_OWNER",
        error: status === 401 ? "Unauthorized" : "Forbidden"
      });
      return false;
    }
    resolvedPeer = typeof admission === "object" && "peer" in admission ? admission.peer : admission;
  }
  if (!isOwnerPeer(resolvedPeer)) {
    sendJson(res, 403, {
      ok: false,
      code: "FORBIDDEN_NON_OWNER",
      error: "Forbidden: owner principal required"
    });
    return false;
  }
  return true;
}
async function admitControlRequest(connection, req, res, agentToken, peer) {
  return admitOwnerRequest(connection, req, res, peer, {
    agentToken,
    allowAgentToken: Boolean(agentToken)
  });
}
async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
    total += buf.byteLength;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new BoardDomainError("INVALID_INPUT", "Request body exceeds 256 KiB limit", 413);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BoardDomainError("INVALID_INPUT", "Request body must be valid JSON", 400);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new BoardDomainError("INVALID_INPUT", "Request body must be a JSON object", 400);
  }
  return parsed;
}
function normalizeApiPrefix(raw) {
  const trimmed = (raw ?? "/api/task-board").trim();
  if (!trimmed || !trimmed.startsWith("/")) return "/api/task-board";
  return trimmed.length > 1 && trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}
function asStringArray(val) {
  if (!Array.isArray(val)) return void 0;
  return val.map((item) => String(item));
}
function createTaskBoardHttpHandler(deps) {
  const prefix = normalizeApiPrefix(deps.apiPrefix);
  const harnessPool = deps.harnessPool ?? new HarnessPool(deps.store);
  const outboxWorker = deps.outboxWorker ?? new MemoryOutboxWorker(deps.store);
  const previewManager = deps.previewManager ?? new PreviewManager(deps.store, {
    dshHome: deps.dshHome,
    apiPrefix: prefix
  });
  return async (req, res, peer) => {
    const admitted = await admitOwnerRequest(deps.connection, req, res, peer, {
      agentToken: deps.agentToken,
      allowAgentToken: deps.allowAgentToken,
      apiPrefix: prefix
    });
    if (!admitted) return;
    const url = new URL(req.url ?? "/", "http://dsh.invalid");
    const subPath = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) || "/" : url.pathname;
    const method = (req.method ?? "GET").toUpperCase();
    try {
      if (method === "GET" && subPath === "/health") {
        const metrics = deps.store.getHealthMetrics();
        sendJson(res, 200, {
          ok: true,
          schemaVersion: deps.store.schemaVersion,
          nodeVersion: process.versions.node,
          journalMode: deps.store.journalMode,
          latestEventId: metrics.latestEventId,
          subscribers: deps.bus.subscriberCount,
          pendingCleanups: metrics.pendingCleanups,
          outbox: metrics.outbox,
          counts: {
            nodes: metrics.nodes,
            projects: metrics.projects,
            tasks: metrics.tasks
          }
        });
        return;
      }
      if (method === "GET" && subPath === "/events") {
        const afterEventId = parseEventCursor(url.searchParams.get("afterEventId"));
        const projectId = url.searchParams.get("projectId") ?? void 0;
        const taskId = url.searchParams.get("taskId") ?? void 0;
        deps.bus.attachSseStream(req, res, {
          afterEventId,
          filter: projectId || taskId ? { projectId, taskId } : void 0
        });
        return;
      }
      if (method === "GET" && subPath === "/events/poll") {
        const afterEventId = parseEventCursor(url.searchParams.get("afterEventId"));
        const limit = parseEventCursor(url.searchParams.get("limit")) || 100;
        const projectId = url.searchParams.get("projectId") ?? void 0;
        const taskId = url.searchParams.get("taskId") ?? void 0;
        const events = deps.store.listEventsAfter(afterEventId, { limit, projectId, taskId });
        sendJson(res, 200, {
          ok: true,
          latestEventId: deps.store.getLatestEventId(),
          events
        });
        return;
      }
      if (method === "GET" && subPath === "/events/wait") {
        const afterEventId = parseEventCursor(url.searchParams.get("afterEventId"));
        const limit = parseEventCursor(url.searchParams.get("limit")) || 50;
        const rawTimeout = parseEventCursor(url.searchParams.get("timeoutMs"));
        const timeoutMs = rawTimeout > 0 ? Math.min(rawTimeout, 25e3) : 2e4;
        const projectId = url.searchParams.get("projectId") ?? void 0;
        const taskId = url.searchParams.get("taskId") ?? void 0;
        const ac = new AbortController();
        const onClose = () => ac.abort();
        req.once("close", onClose);
        try {
          const waited = await deps.bus.waitForEvent({
            afterEventId,
            limit,
            timeoutMs,
            filter: projectId || taskId ? { projectId, taskId } : void 0,
            signal: ac.signal
          });
          if (!res.writableEnded && !res.destroyed) {
            sendJson(res, 200, { ok: true, ...waited });
          }
        } finally {
          req.off("close", onClose);
        }
        return;
      }
      if (method === "GET" && subPath === "/nodes") {
        sendJson(res, 200, { ok: true, nodes: deps.store.listNodes() });
        return;
      }
      if (method === "POST" && subPath === "/nodes") {
        const body = await readJsonBody(req);
        if (!isHarnessNodeKind(body.kind)) {
          throw new BoardDomainError(
            "INVALID_INPUT",
            `Invalid node.kind "${String(body.kind)}". Allowed values: ${HARNESS_NODE_KINDS.join(", ")}`,
            400
          );
        }
        const node = deps.store.upsertNode({
          id: String(body.id ?? ""),
          displayName: String(body.displayName ?? ""),
          kind: body.kind,
          connState: String(body.connState ?? ""),
          loadState: typeof body.loadState === "string" ? body.loadState : void 0,
          declaredCapabilities: asStringArray(body.declaredCapabilities),
          verifiedCapabilities: asStringArray(body.verifiedCapabilities),
          maxConcurrency: typeof body.maxConcurrency === "number" ? body.maxConcurrency : void 0,
          errorReason: typeof body.errorReason === "string" ? body.errorReason : body.errorReason === null ? null : void 0,
          lastHeartbeatAt: typeof body.lastHeartbeatAt === "number" ? body.lastHeartbeatAt : body.lastHeartbeatAt === null ? null : void 0
        });
        sendJson(res, 200, { ok: true, node });
        return;
      }
      if (method === "GET" && subPath === "/projects") {
        sendJson(res, 200, { ok: true, projects: deps.store.listProjects() });
        return;
      }
      if (method === "POST" && subPath === "/projects") {
        const body = await readJsonBody(req);
        const project = deps.store.createProject({
          id: typeof body.id === "string" ? body.id : void 0,
          name: String(body.name ?? ""),
          rootPath: String(body.rootPath ?? ""),
          isGitRepo: typeof body.isGitRepo === "boolean" ? body.isGitRepo : void 0,
          defaultBranch: typeof body.defaultBranch === "string" ? body.defaultBranch : body.defaultBranch === null ? null : void 0
        });
        sendJson(res, 201, { ok: true, project });
        return;
      }
      const projectMatch = /^\/projects\/([^/]+)$/.exec(subPath);
      if (method === "DELETE" && projectMatch?.[1]) {
        const projectId = safeDecodeParam(projectMatch[1]);
        const cascadeAction = url.searchParams.get("cascadeAction") === "cancel_active" ? "cancel_active" : void 0;
        const result = deps.store.removeProject(projectId, { cascadeAction });
        for (const cancelledId of result.cancelledTaskIds) {
          cleanupCancelledTaskAttachments(deps.store, cancelledId, deps.dshHome);
        }
        sendJson(res, 200, { ok: true, ...result });
        return;
      }
      if (method === "GET" && subPath === "/tasks") {
        const projectId = url.searchParams.get("projectId") ?? void 0;
        const stage = url.searchParams.get("stage") ?? void 0;
        sendJson(res, 200, { ok: true, tasks: deps.store.listTasks({ projectId, stage }) });
        return;
      }
      if (method === "POST" && subPath === "/tasks") {
        const body = await readJsonBody(req);
        const task = deps.store.createTask({
          id: typeof body.id === "string" ? body.id : void 0,
          projectId: String(body.projectId ?? ""),
          title: String(body.title ?? ""),
          summary: typeof body.summary === "string" ? body.summary : void 0,
          assignedNodeId: typeof body.assignedNodeId === "string" ? body.assignedNodeId : body.assignedNodeId === null ? null : void 0,
          reviewerNodeId: typeof body.reviewerNodeId === "string" ? body.reviewerNodeId : body.reviewerNodeId === null ? null : void 0,
          deviceTestTarget: body.deviceTestTarget === "pc_only" || body.deviceTestTarget === "mobile_only" || body.deviceTestTarget === "both" ? body.deviceTestTarget : void 0,
          acceptanceItems: Array.isArray(body.acceptanceItems) ? body.acceptanceItems : void 0
        });
        sendJson(res, 201, { ok: true, task });
        return;
      }
      const handledAttachment = await handleAttachmentRoute(
        {
          store: deps.store,
          dshHome: deps.dshHome,
          getAttachmentsService: deps.getAttachmentsService,
          safeDecodeParam,
          sendJson
        },
        method,
        subPath,
        url,
        req,
        res
      );
      if (handledAttachment) return;
      const taskMatch = /^\/tasks\/([^/]+)(?:\/([^/]+))?$/.exec(subPath);
      if (taskMatch?.[1]) {
        const taskId = safeDecodeParam(taskMatch[1]);
        const action = taskMatch[2];
        if (method === "GET" && !action) {
          const task = deps.store.getTask(taskId);
          if (!task) {
            sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `Task "${taskId}" not found` });
            return;
          }
          sendJson(res, 200, {
            ok: true,
            task,
            messages: deps.store.listMessages(taskId),
            runs: deps.store.listRuns(taskId),
            attachments: listTaskAttachments(deps.store, taskId)
          });
          return;
        }
        if (method === "POST" && action === "lock-spec") {
          const body = await readJsonBody(req);
          const resLock = deps.store.lockSpec({
            taskId,
            specText: String(body.specText ?? ""),
            acceptanceItems: Array.isArray(body.acceptanceItems) ? body.acceptanceItems : void 0,
            autoQueue: body.autoQueue === true,
            expectedSpecVersion: typeof body.expectedSpecVersion === "number" ? body.expectedSpecVersion : void 0
          });
          sendJson(res, 200, { ok: true, ...resLock });
          return;
        }
        if (method === "POST" && action === "bump-spec") {
          const body = await readJsonBody(req);
          const resBump = deps.store.bumpSpecVersion({
            taskId,
            reason: String(body.reason ?? ""),
            newSpecText: typeof body.newSpecText === "string" ? body.newSpecText : void 0,
            returnToConfirm: body.returnToConfirm === true
          });
          sendJson(res, 200, { ok: true, ...resBump });
          return;
        }
        if (method === "POST" && action === "claim") {
          const body = await readJsonBody(req);
          const task = deps.store.claimTask({
            taskId,
            nodeId: String(body.nodeId ?? ""),
            expectedSpecVersion: Number(body.expectedSpecVersion)
          });
          sendJson(res, 200, { ok: true, task });
          return;
        }
        if (method === "POST" && action === "stage") {
          const body = await readJsonBody(req);
          const task = deps.store.transitionStage({
            taskId,
            toStage: String(body.toStage ?? ""),
            expectedSpecVersion: typeof body.expectedSpecVersion === "number" ? body.expectedSpecVersion : void 0,
            reason: typeof body.reason === "string" ? body.reason : void 0
          });
          if (task.stage === "done") {
            enqueueFinalArchive(deps.store, task.id);
            outboxWorker.nudge();
          }
          sendJson(res, 200, { ok: true, task });
          return;
        }
        if (method === "POST" && action === "pause") {
          const body = await readJsonBody(req);
          const task = deps.store.pauseTask(
            taskId,
            typeof body.reason === "string" ? body.reason : void 0
          );
          sendJson(res, 200, { ok: true, task });
          return;
        }
        if (method === "POST" && action === "resume") {
          const task = deps.store.resumeTask(taskId);
          sendJson(res, 200, { ok: true, task });
          return;
        }
        if (method === "POST" && action === "cancel") {
          const body = await readJsonBody(req);
          const task = deps.store.cancelTask(
            taskId,
            typeof body.reason === "string" ? body.reason : void 0
          );
          cleanupCancelledTaskAttachments(deps.store, task.id, deps.dshHome);
          enqueueFinalArchive(deps.store, task.id);
          outboxWorker.nudge();
          sendJson(res, 200, { ok: true, task });
          return;
        }
        if (method === "POST" && action === "messages") {
          const body = await readJsonBody(req);
          if (!isTaskMessageSenderKind(body.senderKind)) {
            throw new BoardDomainError(
              "INVALID_INPUT",
              `Invalid senderKind "${String(body.senderKind)}". Allowed values: ${TASK_MESSAGE_SENDER_KINDS.join(", ")}`,
              400
            );
          }
          const message = deps.store.appendMessage({
            id: typeof body.id === "string" ? body.id : void 0,
            taskId,
            senderKind: body.senderKind,
            senderId: String(body.senderId ?? ""),
            senderSessionId: typeof body.senderSessionId === "string" ? body.senderSessionId : body.senderSessionId === null ? null : void 0,
            targetRecipients: asStringArray(body.targetRecipients),
            replyToMessageId: typeof body.replyToMessageId === "string" ? body.replyToMessageId : body.replyToMessageId === null ? null : void 0,
            content: String(body.content ?? ""),
            attachments: asStringArray(body.attachments)
          });
          linkAttachmentsToMessage(deps.store, taskId, message.id, message.attachments);
          sendJson(res, 201, { ok: true, message });
          return;
        }
      }
      const handled = await handleControlPlaneRoute(
        {
          store: deps.store,
          harnessPool,
          outboxWorker,
          dshHome: deps.dshHome,
          allowedWorkspaceRoots: deps.allowedWorkspaceRoots,
          getOrchestrator: deps.getOrchestrator,
          safeDecodeParam,
          sendJson,
          readJsonBody
        },
        method,
        subPath,
        url,
        req,
        res
      );
      if (handled) return;
      const handledSlice3 = await handleSlice3Route(
        {
          store: deps.store,
          previewManager,
          outboxWorker,
          dshHome: deps.dshHome,
          safeDecodeParam,
          sendJson,
          readJsonBody
        },
        method,
        subPath,
        url,
        req,
        res
      );
      if (handledSlice3) return;
      const handledPipeline = await handlePipelineRoute(
        {
          store: deps.store,
          previewManager,
          outboxWorker,
          dshHome: deps.dshHome,
          safeDecodeParam,
          sendJson,
          readJsonBody
        },
        method,
        subPath,
        url,
        req,
        res
      );
      if (handledPipeline) return;
      sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `Route not found: ${method} ${subPath}` });
    } catch (err) {
      if (err instanceof BoardDomainError) {
        sendJson(res, err.httpStatus, {
          ok: false,
          code: err.code,
          error: err.message,
          details: err.details
        });
        return;
      }
      sendJson(res, 500, { ok: false, error: "Internal server error" });
    }
  };
}

// src/preview-sandbox-proxy.ts
import { createReadStream as createReadStream3 } from "node:fs";
import http from "node:http";
import { basename as basename3 } from "node:path";
var DEFAULT_SANDBOX_CSP = [
  "sandbox allow-scripts allow-forms allow-downloads",
  "default-src 'self' data: blob:",
  "style-src 'self' 'unsafe-inline' data:",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "media-src 'self' blob: data:",
  "connect-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'self'"
].join("; ");
var SVG_SANDBOX_CSP = [
  "sandbox",
  "default-src 'none'",
  "img-src 'self' data:",
  "style-src 'unsafe-inline'",
  "script-src 'none'",
  "frame-ancestors 'none'"
].join("; ");
var STRIPPED_REQUEST_HEADERS = /* @__PURE__ */ new Set([
  "cookie",
  "authorization",
  "proxy-authorization",
  "x-task-board-agent-token",
  "host",
  "origin",
  "referer",
  "connection",
  "upgrade",
  "keep-alive",
  "transfer-encoding",
  "te",
  "accept-encoding"
]);
var UPSTREAM_PROXY_TIMEOUT_MS = 15e3;
var STRIPPED_RESPONSE_HEADERS = /* @__PURE__ */ new Set([
  "set-cookie",
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "www-authenticate",
  "content-security-policy",
  "content-security-policy-report-only",
  "x-frame-options",
  "x-content-type-options",
  "referrer-policy",
  "cache-control",
  "cross-origin-resource-policy",
  "access-control-allow-origin",
  "access-control-allow-credentials"
]);
function buildSandboxSecurityHeaders(options = {}) {
  const ct = (options.contentType ?? "").toLowerCase();
  const pathLower = (options.requestPath ?? "").toLowerCase();
  const isSvg = ct.includes("image/svg") || pathLower.endsWith(".svg") || pathLower.endsWith(".svgz");
  const round = options.round ?? 1;
  const hashShort = (options.artifactHash ?? "pending").slice(0, 6);
  return {
    "Content-Security-Policy": isSvg ? SVG_SANDBOX_CSP : DEFAULT_SANDBOX_CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store, no-transform",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Task-Board-Preview": `round=${round}; hash=${hashShort}; hmr=disabled`
  };
}
function assertSinglePathSafe(candidate, label) {
  if (candidate.includes("\0")) {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", `Null byte rejected (${label})`, 400);
  }
  if (candidate.includes("\\")) {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", `Backslash rejected (${label})`, 400);
  }
  if (candidate.startsWith("//")) {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", `Protocol-relative path rejected (${label})`, 400);
  }
  const segments = candidate.split("/");
  if (segments.some((seg) => seg === "..")) {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", `Path traversal rejected (${label})`, 400);
  }
}
function sanitizeSandboxSubpath(rawSubpath) {
  const initial = rawSubpath || "/";
  if (!initial.startsWith("/")) {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", 'Preview subpath must start with "/"', 400);
  }
  assertSinglePathSafe(initial, "raw");
  let once;
  try {
    once = decodeURIComponent(initial);
  } catch {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", "Malformed percent encoding (1x)", 400);
  }
  assertSinglePathSafe(once, "1x-decode");
  let twice;
  try {
    twice = decodeURIComponent(once);
  } catch {
    throw new BoardDomainError("INVALID_PREVIEW_PATH", "Malformed percent encoding (2x)", 400);
  }
  assertSinglePathSafe(twice, "2x-decode");
  const normalized = once.replace(/\/{2,}/g, "/");
  return normalized.startsWith("/") ? normalized : `/${normalized}`;
}
function buildForwardRequestHeaders(incoming, upstreamPort) {
  const out = {};
  for (const [rawKey, val] of Object.entries(incoming)) {
    if (val === void 0) continue;
    const key = rawKey.toLowerCase();
    if (STRIPPED_REQUEST_HEADERS.has(key) || key.startsWith("x-forwarded-")) continue;
    out[key] = val;
  }
  out.host = `127.0.0.1:${upstreamPort}`;
  out["accept-encoding"] = "identity";
  return out;
}
function filterUpstreamResponseHeaders(upstreamHeaders, secOpts) {
  const out = {};
  for (const [rawKey, val] of Object.entries(upstreamHeaders)) {
    if (val === void 0) continue;
    const key = rawKey.toLowerCase();
    if (STRIPPED_RESPONSE_HEADERS.has(key)) continue;
    out[key] = val;
  }
  const contentTypeVal = upstreamHeaders["content-type"];
  const contentType = Array.isArray(contentTypeVal) ? contentTypeVal[0] : contentTypeVal;
  const security = buildSandboxSecurityHeaders({
    ...secOpts,
    contentType: contentType ?? secOpts.contentType
  });
  return { ...out, ...security };
}
function rewriteUpstreamRedirectLocation(rawLocation, upstreamPort, sandboxBasePath) {
  const trimmed = rawLocation.trim();
  if (!trimmed || trimmed.startsWith("//") || /[\r\n\0]/.test(trimmed)) {
    return null;
  }
  let parsed;
  try {
    if (trimmed.startsWith("/")) {
      parsed = new URL(trimmed, `http://127.0.0.1:${upstreamPort}`);
    } else {
      parsed = new URL(trimmed);
      if (parsed.protocol !== "http:") return null;
      const host = parsed.hostname.toLowerCase();
      if (host !== "127.0.0.1" && host !== "localhost") return null;
      const port = parsed.port ? Number(parsed.port) : 80;
      if (port !== upstreamPort) return null;
    }
  } catch {
    return null;
  }
  try {
    const safePath = sanitizeSandboxSubpath(parsed.pathname);
    return `${sandboxBasePath}${safePath}${parsed.search}`;
  } catch {
    return null;
  }
}
function sendSandboxedJson(res, status, body, secOpts = {}) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    ...buildSandboxSecurityHeaders({ ...secOpts, contentType: "application/json" })
  };
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}
function serveStaticFileResponse(res, rootDir, safeSubpath, preview, options = {}) {
  const resolved = resolveSafeStaticFile(rootDir, safeSubpath);
  if (!resolved) {
    sendSandboxedJson(
      res,
      404,
      { ok: false, code: "NOT_FOUND", error: "Preview asset not found" },
      { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
    );
    return;
  }
  const headers = {
    "Content-Type": resolved.contentType,
    ...buildSandboxSecurityHeaders({
      contentType: resolved.contentType,
      requestPath: resolved.filePath,
      round: preview.round,
      artifactHash: preview.artifactHash
    })
  };
  if (preview.kind === "doc_media") {
    headers["Content-Disposition"] = buildSafeContentDisposition(
      basename3(resolved.filePath),
      options.download === true
    );
  }
  res.writeHead(200, headers);
  const stream = createReadStream3(resolved.filePath);
  stream.on("error", () => {
    if (!res.headersSent) {
      sendSandboxedJson(res, 500, { ok: false, error: "Failed reading preview asset" });
    } else {
      res.destroy();
    }
  });
  stream.pipe(res);
}
function sanitizePublicErrorMessage(err, fallback) {
  const raw = err instanceof Error ? err.message : fallback;
  if (/[A-Za-z]:\\/.test(raw) || /(?:^|[\s"'])\/(?:Users|home|etc|var|tmp|opt|usr|root)\//.test(raw)) {
    return fallback;
  }
  return raw;
}
function proxyToLoopbackUpstream(req, res, preview, safeSubpath, search, sandboxBasePath) {
  const port = preview.port;
  if (!port || port <= 0) {
    sendSandboxedJson(
      res,
      502,
      { ok: false, code: "PREVIEW_UNAVAILABLE", error: "Preview upstream port unavailable" },
      { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
    );
    return Promise.resolve();
  }
  return new Promise((resolve13) => {
    let settled = false;
    const ac = new AbortController();
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      req.off("close", onClientClose);
      resolve13();
    };
    const upstreamReq = http.request(
      {
        hostname: "127.0.0.1",
        port,
        method: req.method ?? "GET",
        path: `${safeSubpath}${search}`,
        headers: buildForwardRequestHeaders(req.headers, port),
        signal: ac.signal
      },
      (upstreamRes) => {
        const status = upstreamRes.statusCode ?? 502;
        const locHeader = upstreamRes.headers.location;
        if (status >= 300 && status < 400 && typeof locHeader === "string") {
          const rewritten = rewriteUpstreamRedirectLocation(locHeader, port, sandboxBasePath);
          if (!rewritten) {
            upstreamRes.resume();
            sendSandboxedJson(
              res,
              502,
              { ok: false, code: "INVALID_PREVIEW_PATH", error: "Unsafe upstream redirect blocked" },
              { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
            );
            finish();
            return;
          }
          const outHeaders2 = filterUpstreamResponseHeaders(upstreamRes.headers, {
            round: preview.round,
            artifactHash: preview.artifactHash,
            requestPath: safeSubpath
          });
          outHeaders2.location = rewritten;
          res.writeHead(status, outHeaders2);
          upstreamRes.pipe(res);
          upstreamRes.once("end", finish);
          upstreamRes.once("error", finish);
          return;
        }
        const outHeaders = filterUpstreamResponseHeaders(upstreamRes.headers, {
          round: preview.round,
          artifactHash: preview.artifactHash,
          requestPath: safeSubpath
        });
        res.writeHead(status, outHeaders);
        upstreamRes.pipe(res);
        upstreamRes.once("end", finish);
        upstreamRes.once("error", finish);
      }
    );
    const timer = setTimeout(() => {
      if (!settled) {
        ac.abort();
        upstreamReq.destroy();
        if (!res.headersSent) {
          sendSandboxedJson(
            res,
            504,
            { ok: false, code: "PREVIEW_UNAVAILABLE", error: "Preview upstream timed out" },
            { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
          );
        }
        finish();
      }
    }, UPSTREAM_PROXY_TIMEOUT_MS);
    timer.unref?.();
    const onClientClose = () => {
      if (!res.writableEnded) {
        ac.abort();
        upstreamReq.destroy();
        finish();
      }
    };
    req.once("close", onClientClose);
    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        sendSandboxedJson(
          res,
          502,
          { ok: false, code: "PREVIEW_UNAVAILABLE", error: "Preview upstream unreachable" },
          { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
        );
      }
      finish();
    });
    if (req.method === "GET" || req.method === "HEAD") {
      upstreamReq.end();
    } else {
      req.pipe(upstreamReq);
    }
  });
}
function createPreviewSandboxMiddleware(deps) {
  const rawPrefix = (deps.apiPrefix ?? "/api/task-board").trim();
  const cleanPrefix = rawPrefix.endsWith("/") ? rawPrefix.slice(0, -1) : rawPrefix;
  const sandboxPrefix = `${cleanPrefix}/preview-sandbox/`;
  return async (req, res, next) => {
    const rawUrl = req.url ?? "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawSearch = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
    if (!rawPathname.startsWith(sandboxPrefix)) {
      await next();
      return;
    }
    const remainder = rawPathname.slice(sandboxPrefix.length);
    const slashIdx = remainder.indexOf("/");
    const capToken = slashIdx >= 0 ? remainder.slice(0, slashIdx) : remainder;
    const rawSubpath = slashIdx >= 0 ? remainder.slice(slashIdx) : "/";
    if (req.headers.upgrade) {
      sendSandboxedJson(res, 426, {
        ok: false,
        code: "PREVIEW_UNAVAILABLE",
        error: "WebSocket upgrades (HMR) are disabled in sandboxed preview"
      });
      return;
    }
    if (!capToken || capToken.length < 16) {
      sendSandboxedJson(res, 404, {
        ok: false,
        code: "PREVIEW_UNAVAILABLE",
        error: "Invalid or missing preview capability token"
      });
      return;
    }
    const preview = deps.previewManager.resolveActiveByToken(capToken);
    if (!preview) {
      const inactive = deps.previewManager.findByTokenAnyStatus(capToken);
      sendSandboxedJson(res, inactive ? 410 : 404, {
        ok: false,
        code: "PREVIEW_UNAVAILABLE",
        error: inactive ? `Preview "${inactive.id}" is ${inactive.status}` : "Preview capability token not found"
      });
      return;
    }
    let safeSubpath;
    try {
      safeSubpath = sanitizeSandboxSubpath(rawSubpath);
    } catch (err) {
      const status = err instanceof BoardDomainError ? err.httpStatus : 400;
      const msg = err instanceof Error ? err.message : "Invalid preview path";
      sendSandboxedJson(
        res,
        status,
        { ok: false, code: "INVALID_PREVIEW_PATH", error: msg },
        { round: preview.round, artifactHash: preview.artifactHash }
      );
      return;
    }
    const sandboxBasePath = `${sandboxPrefix}${capToken}`;
    const parsedSearch = new URLSearchParams(rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch);
    try {
      if (preview.kind === "doc_media") {
        if (!preview.docRoot) {
          sendSandboxedJson(
            res,
            404,
            { ok: false, code: "PREVIEW_UNAVAILABLE", error: "doc_media root not configured" },
            { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
          );
          return;
        }
        serveStaticFileResponse(res, preview.docRoot, safeSubpath, preview, {
          download: parsedSearch.get("download") === "1"
        });
        return;
      }
      if (preview.kind === "cli_or_api") {
        sendSandboxedJson(
          res,
          200,
          {
            ok: true,
            previewId: preview.id,
            taskId: preview.taskId,
            kind: preview.kind,
            round: preview.round,
            artifactHashShort: (preview.artifactHash ?? "pending").slice(0, 6),
            hmrEnabled: false,
            runnerSchema: preview.runnerSchema
          },
          { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
        );
        return;
      }
      if (preview.kind === "web_app" && preview.staticDir && !preview.port) {
        serveStaticFileResponse(res, preview.staticDir, safeSubpath, preview);
        return;
      }
      await proxyToLoopbackUpstream(req, res, preview, safeSubpath, rawSearch, sandboxBasePath);
    } catch (err) {
      if (!res.headersSent) {
        const status = err instanceof BoardDomainError ? err.httpStatus : 500;
        const code = err instanceof BoardDomainError ? err.code : "PREVIEW_UNAVAILABLE";
        sendSandboxedJson(
          res,
          status,
          { ok: false, code, error: sanitizePublicErrorMessage(err, "Preview error") },
          { round: preview.round, artifactHash: preview.artifactHash, requestPath: safeSubpath }
        );
      }
    }
  };
}

// src/approval-types.ts
import { createHash as createHash8 } from "node:crypto";
var MAX_JCS_DEPTH = 64;
function compareUtf16CodeUnits(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
function serializeJcsNode(value, depth, seen) {
  if (depth > MAX_JCS_DEPTH) {
    throw new Error(`JCS_MAX_DEPTH_EXCEEDED: nesting exceeds ${MAX_JCS_DEPTH}`);
  }
  if (value === null) return "null";
  const kind = typeof value;
  if (kind === "boolean") return value ? "true" : "false";
  if (kind === "string") return JSON.stringify(value);
  if (kind === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("JCS_INVALID_NUMBER: non-finite numbers are forbidden by RFC 8785");
    }
    if (Object.is(value, -0)) return "0";
    return JSON.stringify(value);
  }
  if (kind === "undefined" || kind === "bigint" || kind === "symbol" || kind === "function") {
    throw new Error(`JCS_UNSUPPORTED_VALUE: cannot canonicalize value of type "${kind}"`);
  }
  const obj = value;
  if (seen.has(obj)) {
    throw new Error("JCS_CIRCULAR_REFERENCE: circular structures cannot be canonicalized");
  }
  if (typeof obj.toJSON === "function") {
    const converted = obj.toJSON();
    if (converted !== obj) return serializeJcsNode(converted, depth + 1, seen);
  }
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      return `[${obj.map(
        (elem) => elem === void 0 || typeof elem === "function" || typeof elem === "symbol" ? "null" : serializeJcsNode(elem, depth + 1, seen)
      ).join(",")}]`;
    }
    const keys = Object.keys(obj).sort(compareUtf16CodeUnits);
    const pairs = [];
    for (const key of keys) {
      const propVal = obj[key];
      if (propVal === void 0 || typeof propVal === "function" || typeof propVal === "symbol") {
        continue;
      }
      pairs.push(`${JSON.stringify(key)}:${serializeJcsNode(propVal, depth + 1, seen)}`);
    }
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(obj);
  }
}
function canonicalizeJsonJcs(value) {
  return serializeJcsNode(value, 0, /* @__PURE__ */ new Set());
}
function computeApprovalParamsSha256(params) {
  return createHash8("sha256").update(canonicalizeJsonJcs(params), "utf8").digest("hex");
}
function resolveEstopScope(scope) {
  const tenantId = scope?.tenantId?.trim() || "default";
  const nodeId = scope?.nodeId?.trim() || null;
  if (nodeId) return { scopeKey: `node:${tenantId}:${nodeId}`, tenantId, nodeId };
  if (scope?.tenantId?.trim()) return { scopeKey: `tenant:${tenantId}`, tenantId, nodeId: null };
  return { scopeKey: "global", tenantId: "default", nodeId: null };
}

// src/store-approvals.ts
function decodeApprovalRow(row) {
  return {
    id: Number(row.id),
    requestKey: String(row.request_key),
    tenantId: String(row.tenant_id),
    taskId: row.task_id == null ? null : String(row.task_id),
    specVersion: Number(row.spec_version),
    policyVersion: Number(row.policy_version),
    nodeId: String(row.node_id),
    method: String(row.method),
    sideEffects: String(row.side_effects),
    paramsSha256: String(row.params_sha256),
    paramsSummaryJson: String(row.params_summary_json),
    requesterPrincipal: String(row.requester_principal),
    state: String(row.state),
    decisionActor: row.decision_actor == null ? null : String(row.decision_actor),
    decisionReason: row.decision_reason == null ? null : String(row.decision_reason),
    createdAtMs: Number(row.created_at_ms),
    expiresAtMs: Number(row.expires_at_ms),
    decidedAtMs: row.decided_at_ms == null ? null : Number(row.decided_at_ms),
    executedAtMs: row.executed_at_ms == null ? null : Number(row.executed_at_ms),
    executionError: row.execution_error == null ? null : String(row.execution_error),
    manifestFingerprint: row.manifest_fingerprint == null ? null : String(row.manifest_fingerprint)
  };
}
function decodeEstopRow(row) {
  return {
    scopeKey: String(row.scope_key),
    tenantId: String(row.tenant_id),
    nodeId: row.node_id == null ? null : String(row.node_id),
    latched: Number(row.latched) === 1,
    reason: String(row.reason),
    latchedBy: String(row.latched_by),
    latchedAtMs: Number(row.latched_at_ms),
    resetBy: row.reset_by == null ? null : String(row.reset_by),
    resetAtMs: row.reset_at_ms == null ? null : Number(row.reset_at_ms)
  };
}
var LIVE_TASK_FENCE_SQL = `(
  task_id IS NULL OR EXISTS (
    SELECT 1 FROM tasks t
    WHERE t.id = approvals.task_id
      AND t.spec_version = approvals.spec_version
      AND t.paused = 0
      AND t.stage NOT IN ('done', 'cancelled')
  )
)`;
var ESTOP_CLEAR_SQL = `NOT EXISTS (
  SELECT 1 FROM estop_latches e
  WHERE e.latched = 1
    AND (
      e.scope_key = 'global'
      OR e.scope_key = ('tenant:' || approvals.tenant_id)
      OR e.scope_key = ('node:' || approvals.tenant_id || ':' || approvals.node_id)
    )
)`;
function upsertEstopLatchTx(db, input) {
  const { scopeKey, tenantId, nodeId } = resolveEstopScope(input.scope);
  const reason = assertNonEmptyString(input.reason, "estop.reason");
  const latchedBy = assertNonEmptyString(input.latchedBy, "estop.latchedBy");
  db.prepare(
    `INSERT INTO estop_latches (
      scope_key, tenant_id, node_id, latched, reason, latched_by, latched_at_ms, reset_by, reset_at_ms
    ) VALUES (?, ?, ?, 1, ?, ?, ?, NULL, NULL)
    ON CONFLICT(scope_key) DO UPDATE SET
      tenant_id = excluded.tenant_id, node_id = excluded.node_id, latched = 1,
      reason = excluded.reason, latched_by = excluded.latched_by,
      latched_at_ms = excluded.latched_at_ms, reset_by = NULL, reset_at_ms = NULL;`
  ).run(scopeKey, tenantId, nodeId, reason, latchedBy, input.nowMs);
  if (scopeKey === "global") {
    supersedeApprovalsTx(db, { reason: `estop:${reason}`, nowMs: input.nowMs });
  } else if (nodeId) {
    supersedeApprovalsTx(db, { tenantId, nodeId, reason: `estop:${reason}`, nowMs: input.nowMs });
  } else {
    supersedeApprovalsTx(db, { tenantId, reason: `estop:${reason}`, nowMs: input.nowMs });
  }
  const row = db.prepare("SELECT * FROM estop_latches WHERE scope_key = ?;").get(scopeKey);
  return decodeEstopRow(row);
}
function supersedeApprovalsTx(db, filter, fallbackNowMs) {
  const clauses = ["state IN ('pending', 'approved')"];
  const params = [];
  if (filter.tenantId) {
    clauses.push("tenant_id = ?");
    params.push(filter.tenantId);
  }
  if (filter.taskId) {
    clauses.push("task_id = ?");
    params.push(filter.taskId);
  }
  if (filter.nodeId) {
    clauses.push("node_id = ?");
    params.push(filter.nodeId);
  }
  if (filter.method) {
    clauses.push("method = ?");
    params.push(filter.method);
  }
  if (typeof filter.policyVersionBelow === "number") {
    clauses.push("policy_version < ?");
    params.push(filter.policyVersionBelow);
  }
  if (typeof filter.expectedManifestFingerprint === "string") {
    clauses.push("(manifest_fingerprint IS NOT NULL AND manifest_fingerprint != ?)");
    params.push(filter.expectedManifestFingerprint);
  }
  const ts = filter.nowMs ?? fallbackNowMs ?? Date.now();
  const reason = filter.reason?.trim() || "superseded";
  const res = db.prepare(
    `UPDATE approvals
       SET state = 'superseded', decision_reason = ?, decided_at_ms = COALESCE(decided_at_ms, ?)
       WHERE ${clauses.join(" AND ")};`
  ).run(reason, ts, ...params);
  return Number(res.changes ?? 0);
}
var SqliteApprovalLedger = class {
  constructor(store) {
    this.store = store;
  }
  createRequest(input) {
    const requestKey = assertNonEmptyString(input.requestKey, "approval.requestKey");
    const nodeId = assertNonEmptyString(input.nodeId, "approval.nodeId");
    const method = assertNonEmptyString(input.method, "approval.method");
    const paramsSha256 = assertNonEmptyString(input.paramsSha256, "approval.paramsSha256");
    const requesterPrincipal = assertNonEmptyString(
      input.requesterPrincipal,
      "approval.requesterPrincipal"
    );
    if (input.sideEffects !== "write" && input.sideEffects !== "physical") {
      throw new BoardDomainError("INVALID_INPUT", `Invalid sideEffects "${String(input.sideEffects)}"`, 400);
    }
    if (!Number.isInteger(input.policyVersion) || input.policyVersion < 1) {
      throw new BoardDomainError("INVALID_INPUT", "policyVersion must be a positive integer", 400);
    }
    if (!Number.isFinite(input.expiresAtMs)) {
      throw new BoardDomainError("INVALID_INPUT", "expiresAtMs must be a finite timestamp", 400);
    }
    return this.store.writeControlTx((db, _emit, now) => {
      const ts = now();
      const tenantId = input.tenantId?.trim() || "default";
      const taskId = input.taskId?.trim() || null;
      let specVersion = input.specVersion ?? 0;
      if (taskId) {
        const taskRow = db.prepare("SELECT spec_version, paused, stage FROM tasks WHERE id = ?;").get(taskId);
        if (!taskRow) throw new BoardDomainError("NOT_FOUND", `Task "${taskId}" not found`, 404);
        const stage = String(taskRow.stage);
        if (Number(taskRow.paused) === 1 || stage === "done" || stage === "cancelled") {
          throw new BoardDomainError("CONFLICT", `Task "${taskId}" is paused or terminal`, 409);
        }
        if (input.specVersion === void 0) {
          specVersion = Number(taskRow.spec_version);
        } else if (input.specVersion !== Number(taskRow.spec_version)) {
          throw new BoardDomainError("STALE_SPEC_VERSION", "Approval specVersion mismatch", 409);
        }
      }
      try {
        const res = db.prepare(
          `INSERT INTO approvals (
              request_key, tenant_id, task_id, spec_version, policy_version,
              node_id, method, side_effects, params_sha256, params_summary_json,
              requester_principal, state, created_at_ms, expires_at_ms, manifest_fingerprint
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?);`
        ).run(
          requestKey,
          tenantId,
          taskId,
          specVersion,
          input.policyVersion,
          nodeId,
          method,
          input.sideEffects,
          paramsSha256,
          input.paramsSummaryJson || "{}",
          requesterPrincipal,
          ts,
          Math.floor(input.expiresAtMs),
          input.manifestFingerprint?.trim() || null
        );
        const row = db.prepare("SELECT * FROM approvals WHERE id = ?;").get(Number(res.lastInsertRowid));
        return decodeApprovalRow(row);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/UNIQUE/i.test(msg)) {
          throw new BoardDomainError(
            "APPROVAL_ALREADY_RESOLVED",
            `Duplicate approval request_key "${requestKey}" rejected`,
            409,
            { requestKey }
          );
        }
        throw err;
      }
    });
  }
  getById(id) {
    return this.store.readControl((db) => {
      const row = db.prepare("SELECT * FROM approvals WHERE id = ?;").get(id);
      return row ? decodeApprovalRow(row) : void 0;
    });
  }
  getByRequestKey(requestKey) {
    return this.store.readControl((db) => {
      const row = db.prepare("SELECT * FROM approvals WHERE request_key = ?;").get(requestKey);
      return row ? decodeApprovalRow(row) : void 0;
    });
  }
  listApprovals(filter = {}) {
    return this.store.readControl((db) => {
      const clauses = [];
      const params = [];
      if (filter.state) {
        clauses.push("state = ?");
        params.push(filter.state);
      }
      if (filter.taskId) {
        clauses.push("task_id = ?");
        params.push(filter.taskId);
      }
      if (filter.nodeId) {
        clauses.push("node_id = ?");
        params.push(filter.nodeId);
      }
      const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rows = db.prepare(`SELECT * FROM approvals ${where} ORDER BY id DESC LIMIT 200;`).all(...params);
      return rows.map(decodeApprovalRow);
    });
  }
  /** Invariant A1: atomic first-writer-wins decision with live task, expiry & policy_version fences. */
  decide(input) {
    if (input.decision !== "approved" && input.decision !== "denied") {
      throw new BoardDomainError("INVALID_INPUT", 'decision must be "approved" or "denied"', 400);
    }
    const actor = assertNonEmptyString(input.actor, "decision.actor");
    return this.store.writeControlTx((db, _emit, now) => {
      const nowMs = input.nowMs ?? now();
      const res = db.prepare(
        `UPDATE approvals
           SET state = ?, decision_actor = ?, decision_reason = ?, decided_at_ms = ?
           WHERE id = ? AND state = 'pending' AND expires_at_ms > ? AND policy_version = ?
             AND ${LIVE_TASK_FENCE_SQL};`
      ).run(input.decision, actor, input.reason?.trim() || null, nowMs, input.id, nowMs, input.policyVersion);
      if (Number(res.changes ?? 0) !== 1) {
        db.prepare(
          `UPDATE approvals SET state = 'expired', decided_at_ms = COALESCE(decided_at_ms, ?)
           WHERE id = ? AND state = 'pending' AND expires_at_ms <= ?;`
        ).run(nowMs, input.id, nowMs);
        return null;
      }
      return decodeApprovalRow(db.prepare("SELECT * FROM approvals WHERE id = ?;").get(input.id));
    });
  }
  /** Invariant A2: atomic single-use `approved -> executing` claim verifying JCS hash, policy, task & E-Stop. */
  claimForExecution(input) {
    return this.store.writeControlTx((db, _emit, now) => {
      const nowMs = input.nowMs ?? now();
      const fp = input.manifestFingerprint?.trim() || null;
      const res = db.prepare(
        `UPDATE approvals
           SET state = 'executing', executed_at_ms = ?
           WHERE id = ? AND state = 'approved' AND expires_at_ms > ?
             AND params_sha256 = ? AND policy_version = ?
             AND (manifest_fingerprint IS NULL OR manifest_fingerprint = ?)
             AND ${LIVE_TASK_FENCE_SQL}
             AND ${ESTOP_CLEAR_SQL};`
      ).run(nowMs, input.id, nowMs, input.paramsSha256, input.policyVersion, fp);
      if (Number(res.changes ?? 0) !== 1) return null;
      return decodeApprovalRow(db.prepare("SELECT * FROM approvals WHERE id = ?;").get(input.id));
    });
  }
  /** Invariant A4: transitions `executing` -> terminal outcome; `'uncertain'` latches node E-Stop and never retries. */
  completeExecution(input) {
    if (input.outcome !== "executed" && input.outcome !== "failed" && input.outcome !== "uncertain") {
      throw new BoardDomainError("INVALID_INPUT", "Invalid execution outcome", 400);
    }
    return this.store.writeControlTx((db, _emit, now) => {
      const nowMs = input.nowMs ?? now();
      const errorText = input.error?.trim() || null;
      const res = db.prepare(
        `UPDATE approvals
           SET state = ?, executed_at_ms = COALESCE(executed_at_ms, ?), execution_error = ?
           WHERE id = ? AND state = 'executing';`
      ).run(input.outcome, nowMs, errorText, input.id);
      if (Number(res.changes ?? 0) !== 1) return null;
      const record = decodeApprovalRow(
        db.prepare("SELECT * FROM approvals WHERE id = ?;").get(input.id)
      );
      if (input.outcome === "uncertain") {
        upsertEstopLatchTx(db, {
          scope: { tenantId: record.tenantId, nodeId: record.nodeId },
          reason: `approval_uncertain:${record.id}:${errorText ?? "RPC_TIMEOUT_OR_DISCONNECT"}`,
          latchedBy: "system:approval-uncertain",
          nowMs
        });
      }
      return record;
    });
  }
  markUncertain(id, error = "RPC_TIMEOUT", nowMs) {
    return this.completeExecution({ id, outcome: "uncertain", error, nowMs });
  }
  /** Invariant A3: supersedes all matching `pending`/`approved` rows. */
  supersede(filter) {
    return this.store.writeControlTx((db, _emit, now) => supersedeApprovalsTx(db, filter, now()));
  }
  supersedeApprovals(filter) {
    return this.supersede(filter);
  }
  /** Invariant A4 startup recovery: orphan `executing` rows -> terminal `'uncertain'` + persisted E-Stop latch. */
  recoverOrphanExecutions(nowMs) {
    return this.store.writeControlTx((db, _emit, now) => {
      const ts = nowMs ?? now();
      const orphanRows = db.prepare("SELECT * FROM approvals WHERE state = 'executing' ORDER BY id ASC;").all();
      if (orphanRows.length === 0) return [];
      const recovered = [];
      const updateStmt = db.prepare(
        `UPDATE approvals
         SET state = 'uncertain', executed_at_ms = COALESCE(executed_at_ms, ?),
             execution_error = COALESCE(execution_error, 'Recovered orphan executing approval on startup')
         WHERE id = ? AND state = 'executing';`
      );
      const selectStmt = db.prepare("SELECT * FROM approvals WHERE id = ?;");
      for (const row of orphanRows) {
        const id = Number(row.id);
        if (Number(updateStmt.run(ts, id).changes ?? 0) === 1) {
          const updated = decodeApprovalRow(selectStmt.get(id));
          recovered.push(updated);
          upsertEstopLatchTx(db, {
            scope: { tenantId: updated.tenantId, nodeId: updated.nodeId },
            reason: `orphan_executing_recovered:${updated.id}`,
            latchedBy: "system:startup-recovery",
            nowMs: ts
          });
        }
      }
      return recovered;
    });
  }
  recoverExecutingApprovals(nowMs) {
    return this.recoverOrphanExecutions(nowMs);
  }
};
var SqliteEstopStore = class {
  constructor(store) {
    this.store = store;
  }
  latch(input) {
    return this.store.writeControlTx(
      (db, _emit, now) => upsertEstopLatchTx(db, {
        scope: input.scope,
        reason: input.reason,
        latchedBy: input.latchedBy,
        nowMs: input.nowMs ?? now()
      })
    );
  }
  reset(input) {
    const resetBy = assertNonEmptyString(input.resetBy, "estop.resetBy");
    const { scopeKey } = resolveEstopScope(input.scope);
    return this.store.writeControlTx((db, _emit, now) => {
      const ts = input.nowMs ?? now();
      const res = db.prepare("UPDATE estop_latches SET latched = 0, reset_by = ?, reset_at_ms = ? WHERE scope_key = ? AND latched = 1;").run(resetBy, ts, scopeKey);
      if (Number(res.changes ?? 0) !== 1) return null;
      return decodeEstopRow(db.prepare("SELECT * FROM estop_latches WHERE scope_key = ?;").get(scopeKey));
    });
  }
  isLatched(scope) {
    const keys = ["global"];
    const tenantId = scope?.tenantId?.trim() || "default";
    if (scope?.tenantId?.trim() || scope?.nodeId?.trim()) keys.push(`tenant:${tenantId}`);
    if (scope?.nodeId?.trim()) keys.push(`node:${tenantId}:${scope.nodeId.trim()}`);
    const placeholders = keys.map(() => "?").join(", ");
    return this.store.readControl(
      (db) => Boolean(
        db.prepare(`SELECT 1 AS hit FROM estop_latches WHERE latched = 1 AND scope_key IN (${placeholders}) LIMIT 1;`).get(...keys)
      )
    );
  }
  listActiveLatches(tenantId) {
    return this.store.readControl((db) => {
      const rows = tenantId?.trim() ? db.prepare(
        `SELECT * FROM estop_latches
               WHERE latched = 1 AND (scope_key = 'global' OR tenant_id = ?)
               ORDER BY latched_at_ms DESC, scope_key ASC;`
      ).all(tenantId.trim()) : db.prepare("SELECT * FROM estop_latches WHERE latched = 1 ORDER BY latched_at_ms DESC, scope_key ASC;").all();
      return rows.map(decodeEstopRow);
    });
  }
};
function createApprovalLedger(store) {
  return new SqliteApprovalLedger(store);
}
function createEstopStore(store) {
  return new SqliteEstopStore(store);
}

// src/store.ts
import { DatabaseSync } from "node:sqlite";

// src/store-aux.ts
import { randomUUID as randomUUID9 } from "node:crypto";
function requireRunRow(db, id) {
  const row = db.prepare("SELECT * FROM task_runs WHERE id = ?;").get(id);
  if (!row) {
    throw new BoardDomainError("NOT_FOUND", `Task run "${id}" not found`, 404);
  }
  return decodeRunRow(row);
}
function registerRunTx(deps, emit, input) {
  if (!isTaskRunRole(input.role)) {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `Invalid run role "${String(input.role)}". Allowed values: ${TASK_RUN_ROLES.join(", ")}`,
      400
    );
  }
  const nodeId = assertNonEmptyString(input.nodeId, "nodeId");
  const sessionId = assertNonEmptyString(input.sessionId, "sessionId");
  const id = input.id?.trim() || `run_${randomUUID9().slice(0, 8)}`;
  const task = deps.requireTask(input.taskId);
  assertSpecVersionFence(task, input.specVersion);
  if (input.role === "review") {
    assertDistinctReviewSession(input.implementerSessionId, sessionId);
    const implRows = deps.db.prepare(
      `SELECT session_id FROM task_runs
         WHERE task_id = ? AND spec_version = ? AND role = 'implement';`
    ).all(task.id, input.specVersion);
    for (const row of implRows) {
      assertDistinctReviewSession(String(row.session_id), sessionId);
    }
  }
  const ts = deps.nowFn();
  deps.db.prepare(
    `INSERT INTO task_runs (id, task_id, spec_version, role, node_id, session_id, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'running', ?);`
  ).run(id, task.id, input.specVersion, input.role, nodeId, sessionId, ts);
  const run = requireRunRow(deps.db, id);
  emit({
    type: "task.run_registered",
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { run }
  });
  return run;
}
function completeRunTx(deps, emit, input) {
  if (!isCompleteRunOutcome(input.outcome)) {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `Invalid run outcome "${String(input.outcome)}". Allowed values: ${COMPLETE_RUN_OUTCOMES.join(", ")}`,
      400
    );
  }
  const existing = requireRunRow(deps.db, input.runId);
  const task = deps.requireTask(existing.taskId);
  const ts = deps.nowFn();
  if (input.submittedSpecVersion !== task.specVersion || existing.specVersion !== task.specVersion) {
    deps.db.prepare(
      `UPDATE task_runs
         SET status = 'rejected_stale_spec', summary = ?, artifact_hash = ?, finished_at = ?
         WHERE id = ?;`
    ).run(
      input.summary ?? "Rejected by specVersion fence",
      input.artifactHash ?? null,
      ts,
      existing.id
    );
    const rejected = requireRunRow(deps.db, existing.id);
    emit({
      type: "task.run_rejected_stale_spec",
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        runId: rejected.id,
        runSpecVersion: existing.specVersion,
        submittedSpecVersion: input.submittedSpecVersion,
        currentSpecVersion: task.specVersion
      }
    });
    return {
      accepted: false,
      code: "STALE_SPEC_VERSION",
      currentSpecVersion: task.specVersion,
      submittedSpecVersion: input.submittedSpecVersion,
      run: rejected
    };
  }
  deps.db.prepare(
    `UPDATE task_runs
       SET status = ?, summary = ?, artifact_hash = ?, finished_at = ?
       WHERE id = ?;`
  ).run(input.outcome, input.summary ?? null, input.artifactHash ?? null, ts, existing.id);
  deps.touchTaskAndProject(task.id, task.projectId, ts);
  const completed = requireRunRow(deps.db, existing.id);
  emit({
    type: "task.run_completed",
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { run: completed }
  });
  return { accepted: true, run: completed };
}
function appendMessageTx(deps, emit, input) {
  if (!isTaskMessageSenderKind(input.senderKind)) {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `Invalid senderKind "${String(input.senderKind)}". Allowed values: ${TASK_MESSAGE_SENDER_KINDS.join(", ")}`,
      400
    );
  }
  const content = assertNonEmptyString(input.content, "message.content");
  const senderId = assertNonEmptyString(input.senderId, "message.senderId");
  const id = input.id?.trim() || `msg_${randomUUID9().slice(0, 8)}`;
  const task = deps.requireTask(input.taskId);
  const ts = deps.nowFn();
  deps.db.prepare(
    `INSERT INTO task_messages (
        id, task_id, spec_version, sender_kind, sender_id, sender_session_id,
        target_recipients_json, reply_to_message_id, content, attachments_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?);`
  ).run(
    id,
    task.id,
    task.specVersion,
    input.senderKind,
    senderId,
    input.senderSessionId ?? null,
    JSON.stringify(input.targetRecipients ?? []),
    input.replyToMessageId ?? null,
    content,
    JSON.stringify(input.attachments ?? []),
    ts
  );
  deps.touchTaskAndProject(task.id, task.projectId, ts);
  const row = deps.db.prepare("SELECT * FROM task_messages WHERE id = ?;").get(id);
  const msg = decodeMessageRow(row);
  emit({
    type: "task.message_added",
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { message: msg }
  });
  return msg;
}
function registerPreviewTx(deps, emit, input) {
  const capTokenHash = assertNonEmptyString(input.capTokenHash, "capTokenHash");
  const id = input.id?.trim() || `prev_${randomUUID9().slice(0, 8)}`;
  const task = deps.requireTask(input.taskId);
  const ts = deps.nowFn();
  deps.db.prepare(
    `INSERT INTO preview_registrations (
        id, task_id, kind, cap_token_hash, port, pid, process_started_at,
        round, artifact_hash, status, last_accessed_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?);`
  ).run(
    id,
    task.id,
    input.kind,
    capTokenHash,
    input.port ?? null,
    input.pid ?? null,
    input.processStartedAt ?? null,
    input.round ?? 1,
    input.artifactHash ?? null,
    ts,
    ts
  );
  const row = deps.db.prepare("SELECT * FROM preview_registrations WHERE id = ?;").get(id);
  const preview = decodePreviewRow(row);
  emit({
    type: "preview.registered",
    projectId: task.projectId,
    taskId: task.id,
    specVersion: task.specVersion,
    payload: { preview }
  });
  return preview;
}
function enqueueOutboxRow(db, taskId, specVersion, kind, payload, createdAt) {
  const res = db.prepare(
    `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
       VALUES (?, ?, ?, ?, 'pending', 0, 0, ?);`
  ).run(taskId, specVersion, kind, JSON.stringify(payload), createdAt);
  const row = db.prepare("SELECT * FROM memory_outbox WHERE id = ?;").get(Number(res.lastInsertRowid));
  return decodeOutboxRow(row);
}
function pruneBoardEventsTx(db, nowFn, retentionMs, maxRows) {
  const safeRetention = Math.max(0, Math.floor(retentionMs));
  const safeMaxRows = Math.max(1, Math.floor(maxRows));
  const cutoffTs = nowFn() - safeRetention;
  let deletedCount = 0;
  if (safeRetention > 0) {
    const expired = db.prepare(
      `DELETE FROM board_events
         WHERE event_id IN (
           SELECT event_id FROM board_events
           WHERE created_at < ?
           ORDER BY created_at ASC, event_id ASC
           LIMIT 5000
         );`
    ).run(cutoffTs);
    deletedCount += Number(expired.changes ?? 0);
  }
  const totalRow = db.prepare("SELECT COUNT(*) AS cnt FROM board_events;").get();
  const total = Number(totalRow?.cnt ?? 0);
  if (total > safeMaxRows) {
    const excess = total - safeMaxRows;
    const trimmed = db.prepare(
      `DELETE FROM board_events
         WHERE event_id IN (
           SELECT event_id FROM board_events
           ORDER BY created_at ASC, event_id ASC
           LIMIT ?
         );`
    ).run(excess);
    deletedCount += Number(trimmed.changes ?? 0);
  }
  const minRow = db.prepare("SELECT COALESCE(MIN(event_id), 0) AS min_id FROM board_events;").get();
  return { deletedCount, minRetainedEventId: Number(minRow?.min_id ?? 0) };
}
function queryEventsAfter(db, afterEventId, options = {}) {
  const cursor = Number.isFinite(afterEventId) && afterEventId >= 0 ? Math.floor(afterEventId) : 0;
  const limit = Math.max(1, Math.min(options.limit ?? 200, 1e3));
  const clauses = ["event_id > ?"];
  const params = [cursor];
  if (options.projectId) {
    clauses.push("project_id = ?");
    params.push(options.projectId);
  }
  if (options.taskId) {
    clauses.push("task_id = ?");
    params.push(options.taskId);
  }
  params.push(limit);
  const rows = db.prepare(`SELECT * FROM board_events WHERE ${clauses.join(" AND ")} ORDER BY event_id ASC LIMIT ?;`).all(...params);
  return rows.map(decodeEventRow);
}
function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
function hasNodeSemanticDiff(prev, next) {
  return prev.displayName !== next.displayName || prev.kind !== next.kind || prev.connState !== next.connState || prev.loadState !== next.loadState || prev.maxConcurrency !== next.maxConcurrency || prev.errorReason !== next.errorReason || !arraysEqual(prev.declaredCapabilities, next.declaredCapabilities) || !arraysEqual(prev.verifiedCapabilities, next.verifiedCapabilities);
}
function upsertNodeTx(db, nowFn, emit, input) {
  const id = assertNonEmptyString(input.id, "node.id");
  const displayName = assertNonEmptyString(input.displayName, "node.displayName");
  if (!isHarnessNodeKind(input.kind)) {
    throw new BoardDomainError(
      "INVALID_INPUT",
      `Invalid node.kind "${String(input.kind)}". Allowed values: ${HARNESS_NODE_KINDS.join(", ")}`,
      400
    );
  }
  if (!NODE_CONN_STATES.includes(input.connState)) {
    throw new BoardDomainError("INVALID_INPUT", `Invalid connState "${String(input.connState)}"`, 400);
  }
  const loadState = input.loadState === "busy" ? "busy" : "idle";
  const ts = nowFn();
  const existingRow = db.prepare("SELECT * FROM harness_nodes WHERE id = ?;").get(id);
  const existing = existingRow ? decodeNodeRow(existingRow) : null;
  const maxConcurrency = input.maxConcurrency ?? existing?.maxConcurrency ?? 1;
  if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1 || maxConcurrency > 64) {
    throw new BoardDomainError("INVALID_INPUT", "maxConcurrency must be an integer between 1 and 64", 400);
  }
  const createdAt = existing?.createdAt ?? ts;
  db.prepare(
    `INSERT INTO harness_nodes (
      id, display_name, kind, conn_state, load_state,
      declared_capabilities_json, verified_capabilities_json,
      max_concurrency, error_reason, last_heartbeat_at, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      display_name = excluded.display_name,
      kind = excluded.kind,
      conn_state = excluded.conn_state,
      load_state = excluded.load_state,
      declared_capabilities_json = excluded.declared_capabilities_json,
      verified_capabilities_json = excluded.verified_capabilities_json,
      max_concurrency = excluded.max_concurrency,
      error_reason = excluded.error_reason,
      last_heartbeat_at = excluded.last_heartbeat_at,
      updated_at = excluded.updated_at;`
  ).run(
    id,
    displayName,
    input.kind,
    input.connState,
    loadState,
    JSON.stringify(input.declaredCapabilities ?? existing?.declaredCapabilities ?? []),
    JSON.stringify(input.verifiedCapabilities ?? existing?.verifiedCapabilities ?? []),
    maxConcurrency,
    input.errorReason ?? null,
    input.lastHeartbeatAt ?? existing?.lastHeartbeatAt ?? null,
    createdAt,
    ts
  );
  const updatedRow = db.prepare("SELECT * FROM harness_nodes WHERE id = ?;").get(id);
  if (!updatedRow) {
    throw new BoardDomainError("NOT_FOUND", `Harness node "${id}" not found`, 404);
  }
  const updated = decodeNodeRow(updatedRow);
  if (!existing || hasNodeSemanticDiff(existing, updated)) {
    emit({ type: "node.upserted", payload: { node: updated } });
  }
  return updated;
}
function createProjectTx(db, nowFn, emit, input) {
  const name2 = assertNonEmptyString(input.name, "project.name");
  const rootPath = assertNonEmptyString(input.rootPath, "project.rootPath");
  const id = input.id?.trim() || `proj_${randomUUID9().slice(0, 8)}`;
  const ts = nowFn();
  try {
    db.prepare(
      `INSERT INTO projects (id, name, root_path, is_git_repo, default_branch, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, ?);`
    ).run(id, name2, rootPath, input.isGitRepo === false ? 0 : 1, input.defaultBranch ?? null, ts, ts);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/UNIQUE/i.test(msg)) {
      throw new BoardDomainError(
        "CONFLICT",
        `Project with id "${id}" or rootPath "${rootPath}" already exists`,
        409
      );
    }
    throw err;
  }
  const row = db.prepare("SELECT * FROM projects WHERE id = ?;").get(id);
  if (!row) {
    throw new BoardDomainError("NOT_FOUND", `Project "${id}" not found`, 404);
  }
  const created = decodeProjectRow(row);
  emit({ type: "project.created", projectId: created.id, payload: { project: created } });
  return created;
}
function removeProjectTx(db, nowFn, emit, projectId, options = {}) {
  const existingRow = db.prepare("SELECT * FROM projects WHERE id = ?;").get(projectId);
  if (!existingRow) {
    throw new BoardDomainError("NOT_FOUND", `Project "${projectId}" not found`, 404);
  }
  const taskRows = db.prepare("SELECT * FROM tasks WHERE project_id = ?;").all(projectId);
  const activeTasks = taskRows.map(decodeTaskRow).filter((t) => isTaskActive(t.stage));
  if (activeTasks.length > 0 && options.cascadeAction !== "cancel_active") {
    throw new BoardDomainError(
      "PROJECT_HAS_ACTIVE_TASKS",
      `Project "${projectId}" still has ${activeTasks.length} active task(s); confirm cascadeAction="cancel_active" or complete them first`,
      409,
      { projectId, activeTaskIds: activeTasks.map((t) => t.id) }
    );
  }
  const ts = nowFn();
  const cancelledTaskIds = [];
  for (const active of activeTasks) {
    db.prepare(
      `UPDATE tasks
       SET stage = 'cancelled', paused = 0, paused_at = NULL, stopped_reason = NULL,
           stopped_node_id = NULL, claimed_by_node_id = NULL, updated_at = ?
       WHERE id = ?;`
    ).run(ts, active.id);
    db.prepare(
      `UPDATE task_runs
       SET status = 'failed', summary = COALESCE(summary, 'Project removed'), finished_at = ?
       WHERE task_id = ? AND status = 'running';`
    ).run(ts, active.id);
    supersedeApprovalsTx(db, { taskId: active.id, reason: "project_removed", nowMs: ts });
    cancelledTaskIds.push(active.id);
    emit({
      type: "task.cancelled",
      projectId,
      taskId: active.id,
      specVersion: active.specVersion,
      payload: { reason: "project_removed", fromStage: active.stage }
    });
  }
  db.prepare("UPDATE projects SET status = 'archived', updated_at = ? WHERE id = ?;").run(
    ts,
    projectId
  );
  const archivedRow = db.prepare("SELECT * FROM projects WHERE id = ?;").get(projectId);
  const archived = decodeProjectRow(archivedRow);
  emit({
    type: "project.removed",
    projectId,
    payload: { project: archived, cancelledTaskIds }
  });
  return { project: archived, cancelledTaskIds };
}

// src/store-tasks.ts
import { randomUUID as randomUUID10 } from "node:crypto";
function createTaskTx(deps, emit, input) {
  const projectId = assertNonEmptyString(input.projectId, "task.projectId");
  const title = assertNonEmptyString(input.title, "task.title");
  const id = input.id?.trim() || `task_${randomUUID10().slice(0, 8)}`;
  const project = deps.requireProject(projectId);
  if (project.status !== "active") {
    throw new BoardDomainError("CONFLICT", `Project "${projectId}" is archived`, 409);
  }
  const ts = deps.nowFn();
  deps.stmt(
    `INSERT INTO tasks (
        id, project_id, title, summary, stage, spec_version,
        assigned_node_id, reviewer_node_id, device_test_target,
        acceptance_items_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'confirm', 0, ?, ?, ?, ?, ?, ?);`
  ).run(
    id,
    projectId,
    title,
    (input.summary ?? "").trim(),
    input.assignedNodeId ?? null,
    input.reviewerNodeId ?? null,
    input.deviceTestTarget ?? "both",
    JSON.stringify(input.acceptanceItems ?? []),
    ts,
    ts
  );
  deps.touchProject(projectId, ts);
  const created = deps.requireTask(id);
  emit({
    type: "task.created",
    projectId,
    taskId: created.id,
    specVersion: created.specVersion,
    payload: { task: created }
  });
  return created;
}
function lockSpecTx(deps, emit, input) {
  const specText = assertNonEmptyString(input.specText, "specText");
  const task = deps.requireTask(input.taskId);
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError("CONFLICT", `Cannot lock spec on terminal task "${task.id}"`, 409);
  }
  if (input.expectedSpecVersion !== void 0) {
    assertSpecVersionFence(task, input.expectedSpecVersion);
  }
  const nextVersion = Math.max(1, task.specVersion + 1);
  const specHash = normalizeTextHash(specText);
  const nextStage = input.autoQueue && task.stage === "confirm" ? "queued" : task.stage;
  const nextItems = input.acceptanceItems ?? task.acceptanceItems;
  const ts = deps.nowFn();
  deps.stmt(
    `UPDATE task_runs
       SET status = 'rejected_stale_spec', finished_at = ?
       WHERE task_id = ? AND spec_version < ? AND status = 'running';`
  ).run(ts, task.id, nextVersion);
  supersedeApprovalsTx(deps.db, { taskId: task.id, reason: "task_spec_locked", nowMs: ts });
  deps.stmt(
    `UPDATE tasks
       SET spec_version = ?, locked_spec_text = ?, locked_spec_hash = ?,
           stage = ?, acceptance_items_json = ?, updated_at = ?
       WHERE id = ?;`
  ).run(nextVersion, specText, specHash, nextStage, JSON.stringify(nextItems), ts, task.id);
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  const outbox = enqueueOutboxRow(
    deps.db,
    task.id,
    nextVersion,
    "locked_spec",
    {
      taskId: task.id,
      projectId: task.projectId,
      specVersion: nextVersion,
      specHash,
      specText,
      acceptanceItems: nextItems
    },
    ts
  );
  emit({
    type: "task.spec_locked",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: nextVersion,
    payload: {
      previousSpecVersion: task.specVersion,
      specVersion: nextVersion,
      specHash,
      stage: updated.stage,
      outboxId: outbox.id,
      task: updated
    }
  });
  emit({
    type: "outbox.enqueued",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: nextVersion,
    payload: { outboxId: outbox.id, kind: outbox.kind }
  });
  return { task: updated, outbox };
}
function bumpSpecVersionTx(deps, emit, input) {
  const reason = assertNonEmptyString(input.reason, "reason");
  const task = deps.requireTask(input.taskId);
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError("CONFLICT", `Cannot bump spec on terminal task "${task.id}"`, 409);
  }
  const nextVersion = task.specVersion + 1;
  const ts = deps.nowFn();
  const runningRows = deps.stmt(
    `SELECT id FROM task_runs WHERE task_id = ? AND spec_version < ? AND status = 'running';`
  ).all(task.id, nextVersion);
  const fencedRunIds = runningRows.map((r) => String(r.id));
  if (fencedRunIds.length > 0) {
    deps.stmt(
      `UPDATE task_runs
         SET status = 'rejected_stale_spec', finished_at = ?
         WHERE task_id = ? AND spec_version < ? AND status = 'running';`
    ).run(ts, task.id, nextVersion);
  }
  supersedeApprovalsTx(deps.db, { taskId: task.id, reason: `task_spec_bumped:${reason}`, nowMs: ts });
  const nextSpecText = input.newSpecText !== void 0 ? input.newSpecText : task.lockedSpecText;
  const nextSpecHash = input.newSpecText !== void 0 ? normalizeTextHash(input.newSpecText) : task.lockedSpecHash;
  const nextStage = input.returnToConfirm ? "confirm" : task.stage;
  deps.stmt(
    `UPDATE tasks
       SET spec_version = ?, locked_spec_text = ?, locked_spec_hash = ?,
           stage = ?, paused = 0, paused_at = NULL, claimed_by_node_id = ?,
           stopped_reason = ?, stopped_node_id = ?, circuit_breaker_reason = ?, updated_at = ?
       WHERE id = ?;`
  ).run(
    nextVersion,
    nextSpecText,
    nextSpecHash,
    nextStage,
    nextStage === "confirm" ? null : task.claimedByNodeId,
    nextStage === "confirm" ? null : task.stoppedReason,
    nextStage === "confirm" ? null : task.stoppedNodeId,
    nextStage === "confirm" ? null : task.circuitBreakerReason,
    ts,
    task.id
  );
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.spec_bumped",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: nextVersion,
    payload: {
      previousSpecVersion: task.specVersion,
      specVersion: nextVersion,
      reason,
      fencedRunIds,
      stage: updated.stage,
      task: updated
    }
  });
  return { task: updated, fencedRunIds };
}
function claimTaskTx(deps, emit, input) {
  const nodeId = assertNonEmptyString(input.nodeId, "nodeId");
  const task = deps.requireTask(input.taskId);
  assertSpecVersionFence(task, input.expectedSpecVersion);
  if (task.stage !== "queued" && task.stage !== "developing") {
    throw new BoardDomainError(
      "INVALID_STAGE_TRANSITION",
      `Cannot claim task "${task.id}" in stage "${task.stage}"`,
      409
    );
  }
  if (task.stoppedReason) {
    throw new BoardDomainError(
      "TASK_STOPPED_OFFLINE",
      `Task "${task.id}" is stopped offline (${task.stoppedReason})`,
      409
    );
  }
  if (task.stage === "developing" && task.claimedByNodeId && task.claimedByNodeId !== nodeId) {
    throw new BoardDomainError(
      "CONFLICT",
      `Task "${task.id}" is already claimed by node "${task.claimedByNodeId}"`,
      409,
      { taskId: task.id, claimedByNodeId: task.claimedByNodeId, requestedNodeId: nodeId }
    );
  }
  const ts = deps.nowFn();
  const res = deps.stmt(
    `UPDATE tasks
       SET stage = 'developing', claimed_by_node_id = ?, assigned_node_id = ?, updated_at = ?
       WHERE id = ? AND spec_version = ? AND stopped_reason IS NULL
         AND (stage = 'queued' OR (stage = 'developing' AND (claimed_by_node_id IS NULL OR claimed_by_node_id = ?)));`
  ).run(nodeId, nodeId, ts, task.id, input.expectedSpecVersion, nodeId);
  if (Number(res.changes ?? 0) !== 1) {
    throw new BoardDomainError(
      "CONFLICT",
      `Atomic claim CAS failed for task "${task.id}"`,
      409,
      { taskId: task.id, nodeId }
    );
  }
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.claimed",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { nodeId, fromStage: task.stage, toStage: updated.stage, task: updated }
  });
  return updated;
}
function transitionStageTx(deps, emit, input) {
  const task = deps.requireTask(input.taskId);
  if (input.expectedSpecVersion !== void 0) {
    assertSpecVersionFence(task, input.expectedSpecVersion);
  }
  assertLegalStageTransition(task, input.toStage);
  if (input.toStage === "verifying" || input.toStage === "done") {
    const substepRows = deps.stmt("SELECT * FROM task_substeps WHERE task_id = ? ORDER BY created_at ASC, id ASC;").all(task.id);
    assertSubstepsJoinBarrier(task.id, input.toStage, substepRows.map(decodeSubstepRow));
  }
  const ts = deps.nowFn();
  const clearClaim = input.toStage === "confirm" || input.toStage === "queued" || input.toStage === "done" || input.toStage === "cancelled";
  const resetConfirm = input.toStage === "confirm";
  deps.stmt(
    `UPDATE tasks
       SET stage = ?, paused = 0, paused_at = NULL, claimed_by_node_id = ?,
           stopped_reason = ?, stopped_node_id = ?, circuit_breaker_reason = ?, updated_at = ?
       WHERE id = ?;`
  ).run(
    input.toStage,
    clearClaim ? null : task.claimedByNodeId,
    resetConfirm ? null : task.stoppedReason,
    resetConfirm ? null : task.stoppedNodeId,
    resetConfirm ? null : task.circuitBreakerReason,
    ts,
    task.id
  );
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.stage_changed",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: {
      fromStage: task.stage,
      toStage: updated.stage,
      reason: input.reason ?? null,
      task: updated
    }
  });
  return updated;
}
function pauseTaskTx(deps, emit, taskId, reason) {
  const task = deps.requireTask(taskId);
  assertCanPause(task);
  const ts = deps.nowFn();
  deps.stmt("UPDATE tasks SET paused = 1, paused_at = ?, updated_at = ? WHERE id = ?;").run(ts, ts, task.id);
  supersedeApprovalsTx(deps.db, {
    taskId: task.id,
    reason: reason ? `task_paused:${reason}` : "task_paused",
    nowMs: ts
  });
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.paused",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { stage: updated.stage, reason: reason ?? null, task: updated }
  });
  return updated;
}
function resumeTaskTx(deps, emit, taskId) {
  const task = deps.requireTask(taskId);
  assertCanResume(task);
  const ts = deps.nowFn();
  deps.stmt("UPDATE tasks SET paused = 0, paused_at = NULL, updated_at = ? WHERE id = ?;").run(ts, task.id);
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.resumed",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { stage: updated.stage, task: updated }
  });
  return updated;
}
function markStoppedOfflineTx(deps, emit, taskId, nodeId, reason) {
  const cleanNode = assertNonEmptyString(nodeId, "nodeId");
  const cleanReason = assertNonEmptyString(reason, "reason");
  const task = deps.requireTask(taskId);
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError("CONFLICT", `Task "${taskId}" is already terminal`, 409);
  }
  const ts = deps.nowFn();
  deps.stmt("UPDATE tasks SET stopped_reason = ?, stopped_node_id = ?, updated_at = ? WHERE id = ?;").run(cleanReason, cleanNode, ts, task.id);
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.stopped_offline",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { nodeId: cleanNode, reason: cleanReason, stage: updated.stage, task: updated }
  });
  return updated;
}
function reassignStoppedTaskTx(deps, emit, taskId, newNodeId) {
  const cleanNode = assertNonEmptyString(newNodeId, "newNodeId");
  const task = deps.requireTask(taskId);
  if (!task.stoppedReason) {
    throw new BoardDomainError("CONFLICT", `Task "${taskId}" is not stopped offline`, 409);
  }
  const ts = deps.nowFn();
  if (task.stage === "verifying") {
    deps.stmt(
      "UPDATE tasks SET stopped_reason = NULL, stopped_node_id = NULL, reviewer_node_id = ?, updated_at = ? WHERE id = ?;"
    ).run(cleanNode, ts, task.id);
  } else {
    deps.stmt(
      "UPDATE tasks SET stopped_reason = NULL, stopped_node_id = NULL, assigned_node_id = ?, claimed_by_node_id = ?, updated_at = ? WHERE id = ?;"
    ).run(cleanNode, task.claimedByNodeId ? cleanNode : null, ts, task.id);
  }
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.reassigned",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { previousNodeId: task.stoppedNodeId, newNodeId: cleanNode, task: updated }
  });
  return updated;
}
function cancelTaskTx(deps, emit, taskId, reason) {
  const task = deps.requireTask(taskId);
  if (!isTaskActive(task.stage)) {
    throw new BoardDomainError("CONFLICT", `Task "${taskId}" is already in "${task.stage}"`, 409);
  }
  const ts = deps.nowFn();
  deps.stmt(
    `UPDATE tasks SET stage = 'cancelled', paused = 0, paused_at = NULL,
       stopped_reason = NULL, stopped_node_id = NULL, claimed_by_node_id = NULL, updated_at = ? WHERE id = ?;`
  ).run(ts, task.id);
  deps.stmt(
    `UPDATE task_runs SET status = 'failed', summary = COALESCE(summary, 'Task cancelled'), finished_at = ? WHERE task_id = ? AND status = 'running';`
  ).run(ts, task.id);
  supersedeApprovalsTx(deps.db, {
    taskId: task.id,
    reason: reason ? `task_cancelled:${reason}` : "task_cancelled",
    nowMs: ts
  });
  deps.touchProject(task.projectId, ts);
  const updated = deps.requireTask(task.id);
  emit({
    type: "task.cancelled",
    projectId: updated.projectId,
    taskId: updated.id,
    specVersion: updated.specVersion,
    payload: { fromStage: task.stage, reason: reason ?? null, task: updated }
  });
  return updated;
}

// src/store.ts
var HEALTH_METRICS_SQL = "SELECT (SELECT COUNT(*) FROM harness_nodes) AS nodes, (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM tasks) AS tasks, (SELECT COALESCE(MAX(event_id), 0) FROM board_events) AS latest_event_id, (SELECT COUNT(*) FROM pending_cleanups) AS pending_cleanups, (SELECT COUNT(*) FROM memory_outbox WHERE status = 'pending') AS outbox_pending, (SELECT COUNT(*) FROM memory_outbox WHERE status = 'failed') AS outbox_failed, (SELECT COUNT(*) FROM memory_outbox WHERE status = 'sent') AS outbox_sent;";
var TaskBoardStore = class {
  dbPath;
  journalMode;
  schemaVersion;
  lastMigrationBackupPath;
  db;
  nowFn;
  stmts = /* @__PURE__ */ new Map();
  auxDeps;
  taskDeps;
  onEvent;
  closed = false;
  healthCountsDirty = true;
  cachedHealth = null;
  constructor(options = {}) {
    if (options !== void 0 && (typeof options !== "object" || options === null || Array.isArray(options))) {
      throw new TypeError("TaskBoardStore options must be an object");
    }
    this.dbPath = options.dbPath ?? resolveDefaultDbPath(options.dshHome);
    this.nowFn = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    ensureParentDir(this.dbPath);
    this.db = new DatabaseSync(this.dbPath);
    let init;
    try {
      init = initializeDatabase(this.db, this.dbPath === ":memory:", this.dbPath);
    } catch (err) {
      try {
        this.db.close();
      } catch {
      }
      throw err;
    }
    this.journalMode = init.journalMode;
    this.schemaVersion = init.schemaVersion || CURRENT_SCHEMA_VERSION;
    this.lastMigrationBackupPath = init.backupPath;
    this.auxDeps = {
      db: this.db,
      nowFn: this.nowFn,
      requireTask: (id) => this.requireTaskInternal(id),
      touchTaskAndProject: (taskId, projectId, ts) => this.touchTaskAndProjectInternal(taskId, projectId, ts)
    };
    this.taskDeps = {
      db: this.db,
      stmt: (sql) => this.stmt(sql),
      nowFn: this.nowFn,
      requireProject: (id) => this.requireProjectInternal(id),
      requireTask: (id) => this.requireTaskInternal(id),
      touchProject: (projectId, ts) => this.touchProjectInternal(projectId, ts)
    };
  }
  stmt(sql) {
    let cached = this.stmts.get(sql);
    if (!cached) {
      cached = this.db.prepare(sql);
      this.stmts.set(sql, cached);
    }
    return cached;
  }
  setEventListener(listener) {
    this.onEvent = listener;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec("PRAGMA optimize;");
    } catch {
    }
    this.stmts.clear();
    this.db.close();
  }
  assertOpen() {
    if (this.closed) {
      throw new BoardDomainError("CONFLICT", "TaskBoardStore is already closed", 503);
    }
  }
  /** Executes a read-only query against the underlying SQLite handle while enforcing open-state. */
  readControl(fn) {
    this.assertOpen();
    return fn(this.db, this.nowFn);
  }
  /** Executes an atomic `BEGIN IMMEDIATE` transaction emitting committed events to SSE/listeners. */
  writeControlTx(fn) {
    return this.runTransaction((emit) => fn(this.db, emit, this.nowFn));
  }
  runTransaction(fn) {
    this.assertOpen();
    const committedEvents = [];
    const insertEventStmt = this.stmt(
      `INSERT INTO board_events (type, project_id, task_id, spec_version, payload_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?);`
    );
    const emit = (ev) => {
      const createdAt = this.nowFn();
      const res = insertEventStmt.run(
        ev.type,
        ev.projectId ?? null,
        ev.taskId ?? null,
        ev.specVersion ?? null,
        JSON.stringify(ev.payload),
        createdAt
      );
      const record = {
        eventId: Number(res.lastInsertRowid),
        type: ev.type,
        projectId: ev.projectId ?? null,
        taskId: ev.taskId ?? null,
        specVersion: ev.specVersion ?? null,
        payload: ev.payload,
        createdAt
      };
      committedEvents.push(record);
      return record;
    };
    this.db.exec("BEGIN IMMEDIATE;");
    let result;
    try {
      result = fn(emit);
      this.db.exec("COMMIT;");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
      }
      throw err;
    }
    this.healthCountsDirty = true;
    if (this.onEvent) {
      for (const ev of committedEvents) {
        this.onEvent(ev);
      }
    }
    return result;
  }
  getHealthMetrics() {
    this.assertOpen();
    if (!this.healthCountsDirty && this.cachedHealth) {
      return { ...this.cachedHealth, outbox: { ...this.cachedHealth.outbox } };
    }
    const row = this.stmt(HEALTH_METRICS_SQL).get();
    const snapshot = {
      nodes: Number(row?.nodes ?? 0),
      projects: Number(row?.projects ?? 0),
      tasks: Number(row?.tasks ?? 0),
      latestEventId: Number(row?.latest_event_id ?? 0),
      pendingCleanups: Number(row?.pending_cleanups ?? 0),
      outbox: {
        pending: Number(row?.outbox_pending ?? 0),
        failed: Number(row?.outbox_failed ?? 0),
        sent: Number(row?.outbox_sent ?? 0)
      }
    };
    this.cachedHealth = snapshot;
    this.healthCountsDirty = false;
    return { ...snapshot, outbox: { ...snapshot.outbox } };
  }
  pruneBoardEvents(retentionMs = 30 * 24 * 60 * 60 * 1e3, maxRows = 5e4) {
    return this.runTransaction(() => pruneBoardEventsTx(this.db, this.nowFn, retentionMs, maxRows));
  }
  getMinRetainedEventId() {
    this.assertOpen();
    const row = this.stmt("SELECT COALESCE(MIN(event_id), 0) AS min_id FROM board_events;").get();
    return Number(row?.min_id ?? 0);
  }
  upsertNode(input) {
    return this.runTransaction((emit) => upsertNodeTx(this.db, this.nowFn, emit, input));
  }
  getNode(id) {
    this.assertOpen();
    return this.getNodeInternal(id);
  }
  listNodes() {
    this.assertOpen();
    return this.stmt("SELECT * FROM harness_nodes ORDER BY kind ASC, id ASC;").all().map(decodeNodeRow);
  }
  createProject(input) {
    return this.runTransaction((emit) => createProjectTx(this.db, this.nowFn, emit, input));
  }
  getProject(id) {
    this.assertOpen();
    return this.getProjectInternal(id);
  }
  listProjects() {
    this.assertOpen();
    return this.stmt("SELECT * FROM projects ORDER BY updated_at DESC, id ASC;").all().map(decodeProjectRow);
  }
  removeProject(projectId, options = {}) {
    return this.runTransaction((emit) => removeProjectTx(this.db, this.nowFn, emit, projectId, options));
  }
  createTask(input) {
    return this.runTransaction((emit) => createTaskTx(this.taskDeps, emit, input));
  }
  getTask(id) {
    this.assertOpen();
    return this.getTaskInternal(id);
  }
  listTasks(filter = {}) {
    this.assertOpen();
    const rows = filter.projectId && filter.stage ? this.stmt("SELECT * FROM tasks WHERE project_id = ? AND stage = ? ORDER BY updated_at DESC, id ASC;").all(filter.projectId, filter.stage) : filter.projectId ? this.stmt("SELECT * FROM tasks WHERE project_id = ? ORDER BY updated_at DESC, id ASC;").all(filter.projectId) : filter.stage ? this.stmt("SELECT * FROM tasks WHERE stage = ? ORDER BY updated_at DESC, id ASC;").all(filter.stage) : this.stmt("SELECT * FROM tasks ORDER BY updated_at DESC, id ASC;").all();
    return rows.map(decodeTaskRow);
  }
  lockSpec(input) {
    return this.runTransaction((emit) => lockSpecTx(this.taskDeps, emit, input));
  }
  bumpSpecVersion(input) {
    return this.runTransaction((emit) => bumpSpecVersionTx(this.taskDeps, emit, input));
  }
  claimTask(input) {
    return this.runTransaction((emit) => claimTaskTx(this.taskDeps, emit, input));
  }
  transitionStage(input) {
    return this.runTransaction((emit) => transitionStageTx(this.taskDeps, emit, input));
  }
  pauseTask(taskId, reason) {
    return this.runTransaction((emit) => pauseTaskTx(this.taskDeps, emit, taskId, reason));
  }
  resumeTask(taskId) {
    return this.runTransaction((emit) => resumeTaskTx(this.taskDeps, emit, taskId));
  }
  markStoppedOffline(taskId, nodeId, reason) {
    return this.runTransaction((emit) => markStoppedOfflineTx(this.taskDeps, emit, taskId, nodeId, reason));
  }
  reassignStoppedTask(taskId, newNodeId) {
    return this.runTransaction((emit) => reassignStoppedTaskTx(this.taskDeps, emit, taskId, newNodeId));
  }
  cancelTask(taskId, reason) {
    return this.runTransaction((emit) => cancelTaskTx(this.taskDeps, emit, taskId, reason));
  }
  registerRun(input) {
    return this.runTransaction((emit) => registerRunTx(this.auxDeps, emit, input));
  }
  completeRun(input) {
    return this.runTransaction((emit) => completeRunTx(this.auxDeps, emit, input));
  }
  getRun(runId) {
    this.assertOpen();
    const row = this.stmt("SELECT * FROM task_runs WHERE id = ?;").get(runId);
    return row ? decodeRunRow(row) : null;
  }
  listRuns(taskId) {
    this.assertOpen();
    return this.stmt("SELECT * FROM task_runs WHERE task_id = ? ORDER BY created_at ASC, id ASC;").all(taskId).map(decodeRunRow);
  }
  appendMessage(input) {
    return this.runTransaction((emit) => appendMessageTx(this.auxDeps, emit, input));
  }
  listMessages(taskId) {
    this.assertOpen();
    return this.stmt("SELECT * FROM task_messages WHERE task_id = ? ORDER BY created_at ASC, id ASC;").all(taskId).map(decodeMessageRow);
  }
  registerPreview(input) {
    return this.runTransaction((emit) => registerPreviewTx(this.auxDeps, emit, input));
  }
  listPreviews(taskId) {
    this.assertOpen();
    const rows = taskId ? this.stmt("SELECT * FROM preview_registrations WHERE task_id = ? ORDER BY created_at DESC, id ASC;").all(taskId) : this.stmt("SELECT * FROM preview_registrations ORDER BY created_at DESC, id ASC;").all();
    return rows.map(decodePreviewRow);
  }
  listPendingOutbox(limit = 50) {
    this.assertOpen();
    return this.stmt("SELECT * FROM memory_outbox WHERE status = 'pending' ORDER BY next_retry_at ASC, id ASC LIMIT ?;").all(Math.max(1, Math.min(limit, 500))).map(decodeOutboxRow);
  }
  getLatestEventId() {
    this.assertOpen();
    return this.getHealthMetrics().latestEventId;
  }
  listEventsAfter(afterEventId, options = {}) {
    this.assertOpen();
    return queryEventsAfter(this.db, afterEventId, options);
  }
  // ── Private lookups ────────────────────────────────────────────────────────
  getNodeInternal(id) {
    const row = this.stmt("SELECT * FROM harness_nodes WHERE id = ?;").get(id);
    return row ? decodeNodeRow(row) : null;
  }
  getProjectInternal(id) {
    const row = this.stmt("SELECT * FROM projects WHERE id = ?;").get(id);
    return row ? decodeProjectRow(row) : null;
  }
  requireProjectInternal(id) {
    const found = this.getProjectInternal(id);
    if (!found) throw new BoardDomainError("NOT_FOUND", `Project "${id}" not found`, 404);
    return found;
  }
  getTaskInternal(id) {
    const row = this.stmt("SELECT * FROM tasks WHERE id = ?;").get(id);
    return row ? decodeTaskRow(row) : null;
  }
  requireTaskInternal(id) {
    const found = this.getTaskInternal(id);
    if (!found) throw new BoardDomainError("NOT_FOUND", `Task "${id}" not found`, 404);
    return found;
  }
  touchProjectInternal(projectId, ts) {
    this.stmt("UPDATE projects SET updated_at = ? WHERE id = ?;").run(ts, projectId);
  }
  touchTaskAndProjectInternal(taskId, projectId, ts) {
    this.stmt("UPDATE tasks SET updated_at = ? WHERE id = ?;").run(ts, taskId);
    this.touchProjectInternal(projectId, ts);
  }
};

// src/index.ts
var name = "dsh-task-board";
function apply(ctx, config = {}) {
  const apiPrefix = normalizeApiPrefix(config.apiPrefix);
  const store = new TaskBoardStore({
    dbPath: config.dbPath,
    dshHome: config.dshHome
  });
  const bus = new TaskBoardEventBus(store, {
    heartbeatMs: config.sseHeartbeatMs
  });
  const harnessPool = new HarnessPool(store, {
    heartbeatTimeoutMs: config.nodeHeartbeatTimeoutMs,
    sweepIntervalMs: config.nodeSweepIntervalMs
  });
  const outboxWorker = new MemoryOutboxWorker(store, {
    endpoint: config.memoryEndpoint,
    intervalMs: config.outboxIntervalMs
  });
  const previewManager = new PreviewManager(store, {
    dshHome: config.dshHome,
    apiPrefix,
    publicUrl: config.publicUrl,
    maxActivePreviews: config.maxActivePreviews,
    idleTimeoutMs: config.previewIdleTimeoutMs,
    enableDesktopSubdomain: config.enableDesktopSubdomain
  });
  const approvalLedger = createApprovalLedger(store);
  const estopStore = createEstopStore(store);
  const loggerObj = typeof ctx.logger === "function" ? ctx.logger("dsh-task-board") : ctx.logger;
  try {
    const recovered = approvalLedger.recoverOrphanExecutions();
    if (recovered.length > 0) {
      loggerObj?.warn?.(
        `dsh-task-board: recovered ${recovered.length} orphan executing approval(s) to terminal uncertain state`
      );
    }
  } catch (err) {
    loggerObj?.error?.("dsh-task-board: startup approval recovery failed:", err);
  }
  let activeModelDiscovery = null;
  let activeOrchestrator = null;
  let activeFileUploads;
  let activeAttachmentsSvc;
  let attachmentPruneTimer = null;
  const service = {
    store,
    bus,
    harnessPool,
    outboxWorker,
    previewManager,
    approvalLedger,
    estopStore,
    apiPrefix,
    getOrchestrator: () => activeOrchestrator
  };
  if (config.autoStartWorkers !== false) {
    harnessPool.start();
    outboxWorker.start(bus);
    previewManager.start();
    attachmentPruneTimer = setInterval(() => {
      try {
        cleanupExpiredStagedAttachments(store, { dshHome: config.dshHome });
      } catch {
      }
    }, 60 * 60 * 1e3);
    attachmentPruneTimer.unref?.();
    if (config.reclaimOnStart !== false) {
      void previewManager.reclaimOrphanPreviews().catch(() => {
      });
      setImmediate(() => {
        try {
          reclaimPendingCleanups(store, { dshHome: config.dshHome });
          cleanupExpiredStagedAttachments(store, { dshHome: config.dshHome });
        } catch {
        }
      });
    }
  }
  if (typeof ctx.provide === "function") {
    ctx.provide("approvalLedger", approvalLedger);
    ctx.provide("estopStore", estopStore);
    ctx.provide("taskBoard", service);
  } else {
    ctx.approvalLedger = approvalLedger;
    ctx.estopStore = estopStore;
    ctx.taskBoard = service;
  }
  ctx.effect?.(() => () => {
    if (attachmentPruneTimer) {
      clearInterval(attachmentPruneTimer);
      attachmentPruneTimer = null;
    }
    activeOrchestrator?.stop();
    activeOrchestrator = null;
    activeModelDiscovery?.stopHeartbeat();
    activeModelDiscovery = null;
    harnessPool.stop();
    outboxWorker.stop();
    void previewManager.stop();
    bus.disposeAll();
    store.close();
  });
  ctx.inject(["fileUploads"], (fuCtx) => {
    try {
      const svc = fuCtx.get?.("fileUploads") ?? fuCtx.fileUploads;
      if (svc) activeFileUploads = svc;
      fuCtx.effect?.(() => () => {
        if (activeFileUploads === svc) activeFileUploads = void 0;
      });
    } catch {
    }
  });
  ctx.inject(["attachments"], (attCtx) => {
    try {
      const svc = attCtx.get?.("attachments") ?? attCtx.attachments;
      if (svc) activeAttachmentsSvc = svc;
      attCtx.effect?.(() => () => {
        if (activeAttachmentsSvc === svc) activeAttachmentsSvc = void 0;
      });
    } catch {
    }
  });
  if (config.enableAutoOrchestrator !== false) {
    const resolveService = (localCtx, key) => {
      try {
        const gLocal = localCtx.get?.(key);
        if (gLocal) return gLocal;
      } catch {
      }
      try {
        const gRoot = ctx.get?.(key);
        if (gRoot) return gRoot;
      } catch {
      }
      try {
        const fromLocal = localCtx[key];
        if (fromLocal) return fromLocal;
      } catch {
      }
      try {
        const fromRoot = ctx[key];
        if (fromRoot) return fromRoot;
      } catch {
      }
      return void 0;
    };
    const startDiscovery = (llmCtx) => {
      if (activeModelDiscovery) return;
      try {
        const llm = resolveService(llmCtx, "llm");
        if (!llm) return;
        const discovery = new DshModelDiscovery({
          store,
          llm,
          getAgentDefaultModel: () => resolveService(llmCtx, "agentDefaultModel"),
          logger: loggerObj
        });
        activeModelDiscovery = discovery;
        discovery.startHeartbeat(
          config.nodeHeartbeatTimeoutMs ? Math.max(1e3, Math.floor(config.nodeHeartbeatTimeoutMs / 3)) : 15e3
        );
        void discovery.syncModels().catch((err) => {
          loggerObj?.warn?.("dsh-task-board: initial model sync failed:", err);
        });
        const offAdapters = typeof llmCtx.on === "function" ? llmCtx.on("llm/adapters-updated", () => {
          void discovery.syncModels().catch(() => {
          });
        }) : void 0;
        llmCtx.effect?.(() => () => {
          offAdapters?.();
          discovery.stopHeartbeat();
          if (activeModelDiscovery === discovery) activeModelDiscovery = null;
        });
      } catch (err) {
        loggerObj?.error?.("dsh-task-board: startDiscovery failed:", err);
      }
    };
    const startOrchestrator = (scCtx) => {
      if (activeOrchestrator) return;
      try {
        const sc = resolveService(scCtx, "sessionController");
        if (!sc) return;
        const wsReg = resolveService(scCtx, "workspaceRegistry");
        const orchestrator = new DshSessionOrchestrator({
          store,
          bus,
          harnessPool,
          previewManager,
          sessionController: sc,
          workspaceRegistry: wsReg,
          getFileUploads: () => activeFileUploads ?? resolveService(scCtx, "fileUploads"),
          getModelDiscovery: () => activeModelDiscovery,
          dshHome: config.dshHome,
          turnTimeoutMs: config.orchestratorTurnTimeoutMs,
          logger: loggerObj
        });
        activeOrchestrator = orchestrator;
        orchestrator.start();
        scCtx.effect?.(() => () => {
          orchestrator.stop();
          if (activeOrchestrator === orchestrator) activeOrchestrator = null;
        });
      } catch (err) {
        loggerObj?.error?.("dsh-task-board: startOrchestrator failed:", err);
      }
    };
    ctx.inject(["llm"], startDiscovery);
    ctx.inject(["sessionController"], startOrchestrator);
    queueMicrotask(() => {
      try {
        if (!activeModelDiscovery) startDiscovery(ctx);
        if (!activeOrchestrator) startOrchestrator(ctx);
      } catch {
      }
    });
  }
  ctx.inject(["connection", "connection.authentication", "webServer"], (subCtx) => {
    const webServer = subCtx.webServer;
    if (!webServer) return;
    const agentToken = createAgentToken();
    const resolvedDshHome = (config.dshHome ?? process.env.DSH_HOME ?? join14(homedir10(), ".dsh")).trim();
    const rawHost = typeof webServer.host === "string" ? webServer.host.trim() : "";
    const isLanHost = Boolean(rawHost) && !isLoopbackHostname(rawHost);
    const sandboxMiddleware = createPreviewSandboxMiddleware({
      previewManager,
      apiPrefix
    });
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      previewManager,
      dshHome: config.dshHome,
      allowedWorkspaceRoots: config.allowedWorkspaceRoots,
      connection: subCtx.connection,
      apiPrefix,
      agentToken,
      allowAgentToken: !isLanHost,
      getAttachmentsService: () => activeAttachmentsSvc,
      getOrchestrator: () => activeOrchestrator
    });
    const localAgentHandler = isLanHost ? createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      outboxWorker,
      previewManager,
      dshHome: config.dshHome,
      allowedWorkspaceRoots: config.allowedWorkspaceRoots,
      connection: subCtx.connection,
      apiPrefix,
      agentToken,
      allowAgentToken: true,
      getAttachmentsService: () => activeAttachmentsSvc,
      getOrchestrator: () => activeOrchestrator
    }) : handler;
    const localAgentMiddleware = createLocalAgentMiddleware({
      apiPrefix,
      expectedToken: agentToken,
      handler: localAgentHandler
    });
    const disposeSandbox = typeof subCtx.on === "function" ? subCtx.on("webserver/request", async (req, res, next) => {
      await sandboxMiddleware(req, res, async () => {
        if (isLanHost) {
          if (req.headers[AGENT_TOKEN_HEADER] !== void 0) {
            res.writeHead(403, {
              "Content-Type": "application/json; charset=utf-8",
              "Cache-Control": "no-store"
            });
            res.end(
              JSON.stringify({
                ok: false,
                code: "FORBIDDEN_NON_OWNER",
                error: "Local agent token is rejected on non-loopback listener"
              })
            );
            return;
          }
          await next();
          return;
        }
        await localAgentMiddleware(req, res, next);
      });
    }) : void 0;
    const disposeRoute = webServer.register({
      kind: "prefix",
      path: apiPrefix,
      auth: "required",
      handler: (req, res, peer) => handler(req, res, peer)
    });
    let runtimeFilePath = null;
    let portAttempts = 0;
    let portTimer = null;
    let localAgentServer = null;
    const writeRuntimeForLoopback = (port) => {
      try {
        runtimeFilePath = writeRuntimeInfo({
          version: 1,
          pid: process.pid,
          host: "127.0.0.1",
          port,
          apiPrefix,
          agentToken,
          dshHome: resolvedDshHome,
          startedAt: Date.now()
        });
      } catch (err) {
        loggerObj?.warn?.("dsh-task-board: failed to write runtime.json:", err);
      }
    };
    if (isLanHost) {
      localAgentServer = http2.createServer((req, res) => {
        const hostHeader = typeof req.headers.host === "string" ? req.headers.host.trim() : "";
        if (!/^127\.0\.0\.1:\d+$/.test(hostHeader)) {
          res.writeHead(403, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(
            JSON.stringify({
              ok: false,
              code: "FORBIDDEN_NON_OWNER",
              error: "Invalid Host header on local agent loopback listener"
            })
          );
          return;
        }
        void localAgentMiddleware(req, res, () => {
          res.writeHead(403, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(
            JSON.stringify({
              ok: false,
              code: "FORBIDDEN_NON_OWNER",
              error: "Local agent loopback listener requires valid agent token"
            })
          );
        });
      });
      localAgentServer.listen(0, "127.0.0.1", () => {
        const addr = localAgentServer?.address();
        if (addr && typeof addr === "object" && addr.port > 0) {
          writeRuntimeForLoopback(addr.port);
        }
      });
      localAgentServer.unref?.();
    } else {
      const publishRuntimeInfo = () => {
        const port = webServer.port;
        if (typeof port === "number" && port > 0) {
          writeRuntimeForLoopback(port);
          return;
        }
        portAttempts += 1;
        if (portAttempts <= 20) {
          portTimer = setTimeout(publishRuntimeInfo, 200);
          portTimer.unref?.();
        }
      };
      publishRuntimeInfo();
    }
    subCtx.effect?.(() => () => {
      if (portTimer) {
        clearTimeout(portTimer);
        portTimer = null;
      }
      if (localAgentServer) {
        try {
          localAgentServer.close();
          localAgentServer.closeAllConnections?.();
        } catch {
        }
        localAgentServer = null;
      }
      if (runtimeFilePath) {
        removeRuntimeInfoIfOwned(runtimeFilePath, process.pid, agentToken);
        runtimeFilePath = null;
      }
      disposeSandbox?.();
      disposeRoute();
    });
  });
}
export {
  AGENT_TOKEN_HEADER,
  BoardDomainError,
  COMPLETE_RUN_OUTCOMES,
  CURRENT_SCHEMA_VERSION,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_ACTIVE_PREVIEWS,
  DEFAULT_STAGED_ATTACHMENT_TTL_MS,
  DshModelDiscovery,
  DshSessionOrchestrator,
  HARNESS_NODE_KINDS,
  HarnessPool,
  HttpMemoryArchiveTransport,
  MAX_ATTACHMENTS_PER_TASK,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES_PER_TASK,
  MAX_GIF_DIMENSION,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
  MAX_PNG_METADATA_BYTES,
  MemoryOutboxWorker,
  NODE_CONN_STATES,
  PreviewManager,
  SqliteApprovalLedger,
  SqliteEstopStore,
  TASK_BRANCH_PREFIX,
  TASK_MESSAGE_SENDER_KINDS,
  TASK_RUN_ROLES,
  TASK_STAGES,
  TERMINAL_TASK_STAGES,
  TaskBoardEventBus,
  TaskBoardStore,
  acquireRepoMergeLock,
  addSubstepDependency,
  admitControlRequest,
  admitOwnerRequest,
  allowedPathsOverlap,
  apply,
  applyOwnerOnlyAcl,
  assertCanPause,
  assertCanResume,
  assertDistinctReviewSession,
  assertInsideOrEqualRoot,
  assertInsideRoot,
  assertLegalStageTransition,
  assertLoopbackUrl,
  assertOutsideRepo,
  assertPrPushAllowed,
  assertSpecVersionFence,
  assertSubstepAllowedForProject,
  assertSubstepWriteAllowed,
  assertSubstepsJoinBarrier,
  assertValidGitRef,
  assertWorktreeAllowedPaths,
  batchQueryProcessStartTimes,
  bindProjectDirectory,
  buildAttachmentContentDisposition,
  buildAttachmentRelPath,
  buildBlindReviewPacket,
  buildForwardRequestHeaders,
  buildMinimalEnvWhitelist,
  buildSafeContentDisposition,
  buildSandboxSecurityHeaders,
  buildTaskBranchName,
  buildTestFingerprintPayload,
  canTransitionStage,
  cancelMergeQueueItem,
  canonicalizeJsonJcs,
  captureDirectorySnapshot,
  claimNextMerge,
  cleanupCancelledTaskAttachments,
  cleanupExpiredStagedAttachments,
  collectWorktreeChangedPaths,
  completeMergeQueueItem,
  computeApprovalParamsSha256,
  computeFrozenContractsHash,
  computeWorktreeArtifactHash,
  countDirtyEntries,
  createAgentToken,
  createApprovalLedger,
  createEstopStore,
  createLocalAgentMiddleware,
  createPreviewSandboxMiddleware,
  createSubstep,
  createSubstepWorktree,
  createTaskBoardHttpHandler,
  createTaskWorktree,
  decodeAttachmentRow,
  defaultProcessControlAdapter,
  deleteStagedAttachment,
  deleteTaskWorktreeRecord,
  detachNtfsJunctions,
  detectPauseIntent,
  diffDirectorySnapshots,
  drainMergeQueue,
  enqueueFinalArchive,
  enqueueMerge,
  ensureTaskAttachmentsDir,
  evaluateCircuitBreaker,
  evaluatePathPolicy,
  evaluateTestBaseline,
  executeCliRunner,
  failMergeQueueItem,
  filterUpstreamResponseHeaders,
  finalizeTaskAndCleanup,
  formatSseFrame,
  generateEvidenceBundle,
  getMimeType,
  getTaskAttachment,
  getTaskWorktree,
  handleAttachmentRoute,
  hashCapToken,
  hashContentSha256,
  hashFailureFingerprint,
  isAgentTokenRouteAllowed,
  isCompleteRunOutcome,
  isHarnessNodeKind,
  isLoopbackHostname,
  isLoopbackPortOpen,
  isOwnerPeer,
  isSameMachineRequest,
  isSameProcess,
  isTaskActive,
  isTaskMessageSenderKind,
  isTaskRunRole,
  killProcessTree,
  linkAttachmentsToMessage,
  listDeliverySignoffs,
  listMergeQueue,
  listPendingCleanups,
  listSubsteps,
  listTaskAttachments,
  markSubstepIntegrated,
  matchesAllowedPattern,
  name,
  normalizeApiPrefix,
  normalizeDeclaredMime,
  normalizeFailureFingerprint,
  normalizeRepoLockKey,
  normalizeRepoRelPath,
  normalizeTextHash,
  parseEventCursor,
  parsePorcelainZ,
  prepareShadowDshHome,
  probeProjectDirectory,
  queryProcessStartTimeMs,
  readEvidenceBundle,
  readGitHeadSha,
  readRuntimeInfo,
  reclaimPendingCleanups,
  recordDeliverySignoff,
  recordTaskFailureAttempt,
  redactPayload,
  redactSensitiveText,
  rehearseShadowMerge,
  releaseRepoMergeLock,
  removeRuntimeInfoIfOwned,
  removeTaskWorktree,
  reserveAndInsertAttachment,
  resetTaskCircuitBreaker,
  resolveArchivesRoot,
  resolveAttachmentDiskPath,
  resolveAttachmentsRoot,
  resolveBaseUrlFromRuntime,
  resolveCanonicalPath,
  resolveDefaultDbPath,
  resolveEstopScope,
  resolveEvidenceRoot,
  resolveManagedNodeExecutable,
  resolveMessageAttachments,
  resolvePreviewAccessUrl,
  resolvePreviewHomesRoot,
  resolveRuntimeInfoPath,
  resolveSafeStaticFile,
  resolveTaskAttachmentsDir,
  resolveTaskEvidenceDir,
  resolveTaskWorktreePath,
  resolveWindowsUserSid,
  resolveWorktreesRoot,
  rewriteUpstreamRedirectLocation,
  runGit,
  runGitAsync,
  runMechanicalGate,
  runPreflightChecks,
  safeDecodeParam,
  sanitizeAttachmentFilename,
  sanitizeBrowserEnv,
  sanitizePathSegment,
  sanitizeSandboxSubpath,
  scanAntiCheatAddedLines,
  scanUntrackedFilesAntiCheat,
  sniffAndValidateAttachment,
  submitTestingVerdict,
  supersedeApprovalsTx,
  updateSubstepStatus,
  updateTaskWorktreeHash,
  upsertTaskWorktree,
  validateAndBuildCliArgv,
  validateCliPreviewCommand,
  verifyAgentTokenHeader,
  verifyCapTokenHash,
  verifyEvidenceBundle,
  verifyHeldRepoMergeLock,
  waitForPortReleased,
  writeRuntimeInfo
};
