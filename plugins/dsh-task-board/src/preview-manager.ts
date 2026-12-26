import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  resolvePreviewAccessUrl,
  resolvePreviewHomesRoot,
  validateCliPreviewCommand,
} from './preview-deliverables.js'
import {
  defaultProcessControlAdapter,
  isSameProcess,
  type ProcessControlAdapter,
} from './process-manager.js'
import { resolveCanonicalPath } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import { decodePreviewDetailRow, decodeProjectRow, decodeTaskRow } from './store-decoders.js'
import {
  assertInsideOrEqualRoot,
  assertInsideRoot,
  detachNtfsJunctions,
  resolveWorktreesRoot,
} from './worktree-manager.js'
import {
  BoardDomainError,
  type DeviceTestTarget,
  type PreviewAccessInfo,
  type PreviewKind,
  type PreviewRegistrationDetail,
  type RunnerSchema,
} from './types.js'

export const DEFAULT_MAX_ACTIVE_PREVIEWS = 3
export const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000
const ACCESS_TOUCH_DEBOUNCE_MS = 30_000

export function hashCapToken(capToken: string): string {
  return createHash('sha256').update(capToken, 'utf8').digest('hex')
}

export function verifyCapTokenHash(capToken: string, expectedHashHex: string): boolean {
  if (!capToken || !expectedHashHex) return false
  const actualBuf = Buffer.from(hashCapToken(capToken), 'hex')
  let expectedBuf: Buffer
  try {
    expectedBuf = Buffer.from(expectedHashHex, 'hex')
  } catch {
    return false
  }
  if (actualBuf.byteLength !== expectedBuf.byteLength) return false
  return timingSafeEqual(actualBuf, expectedBuf)
}

export interface RegisterPreviewInput {
  id?: string
  taskId: string
  kind: PreviewKind
  port?: number | null
  pid?: number | null
  processStartedAt?: number | null
  round?: number
  artifactHash?: string | null
  worktreePath?: string | null
  staticDir?: string | null
  docRoot?: string | null
  shadowDshHome?: string | null
  runnerSchema?: RunnerSchema | null
  deviceTestTarget?: DeviceTestTarget
  metadata?: Record<string, unknown>
  localPort?: number
  requestHost?: string
  enableDesktopSubdomain?: boolean
}

export interface PreviewManagerOptions {
  maxActivePreviews?: number
  idleTimeoutMs?: number
  sweepIntervalMs?: number
  dshHome?: string
  apiPrefix?: string
  publicUrl?: string
  enableDesktopSubdomain?: boolean
  allowedPreviewRoots?: readonly string[]
  now?: () => number
  processControl?: ProcessControlAdapter
}

export interface OrphanReclaimReport {
  scanned: number
  reclaimedIds: string[]
  skippedRecycledPidIds: string[]
}

interface TokenCacheEntry {
  preview: PreviewRegistrationDetail
  lastTouchDbMs: number
}

function resolveDshTaskBoardDir(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board')
}

function assertInAnyRoot(
  candidate: string,
  roots: readonly string[],
  label: string,
  strictlyInside = false,
): string {
  for (const root of roots) {
    if (!root) continue
    try {
      return strictlyInside
        ? assertInsideRoot(candidate, root, label)
        : assertInsideOrEqualRoot(candidate, root, label)
    } catch {
      // Try next allowed root
    }
  }
  throw new BoardDomainError(
    'INVALID_PREVIEW_PATH',
    `${label} is outside registered project/worktree boundaries`,
    403,
    { label },
  )
}

export class PreviewManager {
  private readonly store: TaskBoardStore
  private readonly maxActivePreviews: number
  private readonly idleTimeoutMs: number
  private readonly sweepIntervalMs: number
  private readonly dshHome?: string
  private readonly apiPrefix: string
  private readonly publicUrl?: string
  private readonly enableDesktopSubdomain: boolean
  private readonly allowedPreviewRoots: readonly string[]
  private readonly nowFn: () => number
  private readonly processControl: ProcessControlAdapter
  private readonly liveManagedIds = new Set<string>()
  private readonly liveCapTokens = new Map<string, string>()
  private readonly tokenCacheByHash = new Map<string, TokenCacheEntry>()
  private readonly hashByPreviewId = new Map<string, string>()
  private timer: ReturnType<typeof setInterval> | null = null
  private stopped = false

  constructor(store: TaskBoardStore, options: PreviewManagerOptions = {}) {
    this.store = store
    this.maxActivePreviews = Math.max(1, Math.min(options.maxActivePreviews ?? DEFAULT_MAX_ACTIVE_PREVIEWS, 32))
    this.idleTimeoutMs = Math.max(1_000, options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS)
    this.sweepIntervalMs = Math.max(1_000, options.sweepIntervalMs ?? 60_000)
    this.dshHome = options.dshHome
    this.apiPrefix = options.apiPrefix ?? '/api/task-board'
    this.publicUrl = options.publicUrl
    this.enableDesktopSubdomain = options.enableDesktopSubdomain !== false
    this.allowedPreviewRoots = options.allowedPreviewRoots ?? []
    this.nowFn = options.now ?? (() => Date.now())
    this.processControl = options.processControl ?? defaultProcessControlAdapter
  }

  private invalidateCacheForPreview(previewId: string): void {
    const hash = this.hashByPreviewId.get(previewId)
    if (hash) {
      this.tokenCacheByHash.delete(hash)
      this.hashByPreviewId.delete(previewId)
    }
  }

  private getEffectiveLastAccessed(preview: PreviewRegistrationDetail): number {
    const hash = this.hashByPreviewId.get(preview.id)
    const cached = hash ? this.tokenCacheByHash.get(hash) : undefined
    return Math.max(preview.lastAccessedAt, cached?.preview.lastAccessedAt ?? 0)
  }

  getAllowedRootsForTask(taskId: string): {
    projectAndWorktreeRoots: string[]
    docRoots: string[]
    worktreesRoot: string
    homesRoot: string
  } {
    const tbDir = resolveDshTaskBoardDir(this.dshHome)
    const worktreesRoot = resolveWorktreesRoot(this.dshHome)
    const previewDocsRoot = resolve(tbDir, 'preview-docs')
    const evidenceRoot = resolve(tbDir, 'evidence')
    const homesRoot = resolvePreviewHomesRoot(this.dshHome)

    const projectRoot = this.store.readControl((db) => {
      const tRow = db.prepare('SELECT project_id FROM tasks WHERE id = ?;').get(taskId) as
        | Record<string, unknown>
        | undefined
      if (!tRow) return null
      const pRow = db.prepare('SELECT * FROM projects WHERE id = ?;').get(String(tRow.project_id)) as
        | Record<string, unknown>
        | undefined
      return pRow ? decodeProjectRow(pRow).rootPath : null
    })

    const projectAndWorktreeRoots = [
      ...(projectRoot ? [projectRoot] : []),
      worktreesRoot,
      ...this.allowedPreviewRoots,
    ]
    const docRoots = [...projectAndWorktreeRoots, previewDocsRoot, evidenceRoot]
    return { projectAndWorktreeRoots, docRoots, worktreesRoot, homesRoot }
  }

  start(): void {
    if (this.timer || this.stopped) return
    this.timer = setInterval(() => {
      void this.sweepIdlePreviews()
    }, this.sweepIntervalMs)
    this.timer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    const idsToStop = Array.from(this.liveManagedIds)
    for (const id of idsToStop) {
      try {
        await this.stopPreview(id, 'plugin_shutdown')
      } catch {
        // Best-effort cleanup on shutdown
      }
    }
    this.tokenCacheByHash.clear()
    this.hashByPreviewId.clear()
  }

  async registerPreview(input: RegisterPreviewInput): Promise<{
    preview: PreviewRegistrationDetail
    capToken: string
    access: PreviewAccessInfo
    evictedPreviewIds: string[]
  }> {
    if (input.port !== null && input.port !== undefined) {
      if (!Number.isInteger(input.port) || input.port < 1024 || input.port > 65535) {
        throw new BoardDomainError(
          'INVALID_INPUT',
          `Preview port must be an unprivileged integer in [1024, 65535], got ${String(input.port)}`,
          400,
        )
      }
    }
    if (input.pid !== null && input.pid !== undefined) {
      if (!Number.isInteger(input.pid) || input.pid <= 0) {
        throw new BoardDomainError('INVALID_INPUT', 'Preview pid must be a positive integer', 400)
      }
    }

    const roots = this.getAllowedRootsForTask(input.taskId)
    const validatedWorktree = input.worktreePath
      ? assertInAnyRoot(input.worktreePath, roots.projectAndWorktreeRoots, 'worktreePath')
      : null
    const validatedStaticDir = input.staticDir
      ? assertInAnyRoot(input.staticDir, roots.docRoots, 'staticDir')
      : null
    const validatedDocRoot = input.docRoot
      ? assertInAnyRoot(input.docRoot, roots.docRoots, 'docRoot')
      : null
    const validatedShadowHome = input.shadowDshHome
      ? assertInAnyRoot(input.shadowDshHome, [roots.homesRoot], 'shadowDshHome', true)
      : null

    let cleanMetadata: Record<string, unknown> = { ...(input.metadata ?? {}) }
    if (input.kind === 'cli_or_api' && input.metadata && typeof input.metadata.executable === 'string') {
      const validatedCmd = validateCliPreviewCommand({
        executable: input.metadata.executable,
        baseArgs: Array.isArray(input.metadata.baseArgs)
          ? input.metadata.baseArgs.map((a) => String(a))
          : [],
        cwd:
          typeof input.metadata.cwd === 'string'
            ? input.metadata.cwd
            : validatedWorktree,
        allowedRoots: roots.projectAndWorktreeRoots,
      })
      cleanMetadata = {
        ...cleanMetadata,
        executable: validatedCmd.executable,
        baseArgs: validatedCmd.baseArgs,
        cwd: validatedCmd.cwd,
      }
    }

    const capToken = randomBytes(32).toString('base64url')
    const capTokenHash = hashCapToken(capToken)
    const id = input.id?.trim() || `prev_${randomUUID().slice(0, 8)}`
    const evictedPreviewIds: string[] = []

    // Enforce concurrency cap (default 3) by hibernating LRU active previews
    while (true) {
      const activeList = this.store.readControl((db) => {
        const rows = db
          .prepare(
            `SELECT * FROM preview_registrations
             WHERE status = 'active'
             ORDER BY last_accessed_at ASC, created_at ASC;`,
          )
          .all() as Record<string, unknown>[]
        return rows.map(decodePreviewDetailRow)
      })
      if (activeList.length < this.maxActivePreviews) break
      activeList.sort(
        (a, b) =>
          this.getEffectiveLastAccessed(a) - this.getEffectiveLastAccessed(b) ||
          a.createdAt - b.createdAt,
      )
      const lru = activeList[0]
      if (!lru) break
      await this.sleepPreview(lru.id, 'concurrency_cap_eviction')
      evictedPreviewIds.push(lru.id)
    }

    const preview = this.store.writeControlTx((db, emit, now) => {
      const taskRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(input.taskId) as
        | Record<string, unknown>
        | undefined
      if (!taskRow) {
        throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
      }
      const task = decodeTaskRow(taskRow)
      const ts = this.nowFn() || now()
      const deviceTarget: DeviceTestTarget = input.deviceTestTarget ?? task.deviceTestTarget
      const round = Math.max(1, input.round ?? 1)

      db.prepare(
        `INSERT INTO preview_registrations (
          id, task_id, kind, cap_token_hash, port, pid, process_started_at,
          round, artifact_hash, status, last_accessed_at, created_at,
          spec_version, worktree_path, static_dir, doc_root, shadow_dsh_home,
          runner_schema_json, device_test_target, metadata_json, stopped_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL);`,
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
        JSON.stringify(cleanMetadata),
      )

      const row = db
        .prepare('SELECT * FROM preview_registrations WHERE id = ?;')
        .get(id) as Record<string, unknown>
      const created = decodePreviewDetailRow(row)
      emit({
        type: 'preview.registered',
        projectId: task.projectId,
        taskId: task.id,
        specVersion: task.specVersion,
        payload: {
          previewId: created.id,
          kind: created.kind,
          round: created.round,
          artifactHash: created.artifactHash,
          evictedPreviewIds,
          preview: created,
        },
      })
      return created
    })

    if (preview.pid) {
      this.liveManagedIds.add(preview.id)
    }
    this.liveCapTokens.set(preview.id, capToken)
    this.tokenCacheByHash.set(capTokenHash, { preview, lastTouchDbMs: 0 })
    this.hashByPreviewId.set(preview.id, capTokenHash)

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
      enableDesktopSubdomain: input.enableDesktopSubdomain ?? this.enableDesktopSubdomain,
    })
    const access = this.applyEntryFile(rawAccess, preview.metadata)

    return { preview, capToken, access, evictedPreviewIds }
  }

  private applyEntryFile(
    access: PreviewAccessInfo,
    metadata: Record<string, unknown>,
  ): PreviewAccessInfo {
    const rawEntry = typeof metadata.entryFile === 'string' ? metadata.entryFile.trim() : ''
    if (!rawEntry || rawEntry.includes('..') || rawEntry.includes('\\') || rawEntry.startsWith('/')) {
      return access
    }
    const cleanEntry = rawEntry.replace(/^\/+/, '')
    const appendEntry = (base: string) =>
      base.endsWith('/') ? `${base}${cleanEntry}` : `${base}/${cleanEntry}`
    return {
      ...access,
      sandboxPath: appendEntry(access.sandboxPath),
      url: appendEntry(access.url),
      desktopSubdomainUrl: access.desktopSubdomainUrl
        ? appendEntry(access.desktopSubdomainUrl)
        : null,
    }
  }

  issuePreviewAccess(
    id: string,
    options: { localPort?: number; requestHost?: string; enableDesktopSubdomain?: boolean } = {},
  ): { preview: PreviewRegistrationDetail; access: PreviewAccessInfo } {
    const existing = this.getPreview(id)
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Preview "${id}" not found`, 404)
    }
    if (existing.status !== 'active') {
      throw new BoardDomainError(
        'PREVIEW_UNAVAILABLE',
        `Preview "${id}" is currently ${existing.status}`,
        409,
      )
    }
    let capToken = this.liveCapTokens.get(id)
    let activePreview = existing
    if (!capToken || !verifyCapTokenHash(capToken, existing.capTokenHash)) {
      capToken = randomBytes(32).toString('base64url')
      const capTokenHash = hashCapToken(capToken)
      this.invalidateCacheForPreview(id)
      this.liveCapTokens.set(id, capToken)
      const ts = this.nowFn()
      this.store.writeControlTx((db, _emit, now) => {
        db.prepare(
          'UPDATE preview_registrations SET cap_token_hash = ?, last_accessed_at = ? WHERE id = ?;',
        ).run(capTokenHash, ts || now(), id)
      })
      activePreview = { ...existing, capTokenHash, lastAccessedAt: ts }
      this.tokenCacheByHash.set(capTokenHash, { preview: activePreview, lastTouchDbMs: ts })
      this.hashByPreviewId.set(id, capTokenHash)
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
      enableDesktopSubdomain: options.enableDesktopSubdomain ?? this.enableDesktopSubdomain,
    })
    return { preview: activePreview, access: this.applyEntryFile(rawAccess, activePreview.metadata) }
  }

  getPreview(id: string): PreviewRegistrationDetail | null {
    return this.store.readControl((db) => {
      const row = db.prepare('SELECT * FROM preview_registrations WHERE id = ?;').get(id) as
        | Record<string, unknown>
        | undefined
      return row ? decodePreviewDetailRow(row) : null
    })
  }

  listPreviews(taskId?: string): PreviewRegistrationDetail[] {
    return this.store.readControl((db) => {
      const rows = taskId
        ? (db
            .prepare(
              'SELECT * FROM preview_registrations WHERE task_id = ? ORDER BY created_at DESC, id ASC;',
            )
            .all(taskId) as Record<string, unknown>[])
        : (db
            .prepare('SELECT * FROM preview_registrations ORDER BY created_at DESC, id ASC;')
            .all() as Record<string, unknown>[])
      return rows.map(decodePreviewDetailRow)
    })
  }

  findByTokenAnyStatus(capToken: string): PreviewRegistrationDetail | null {
    const candidateHash = hashCapToken(capToken)
    return this.store.readControl((db) => {
      const row = db
        .prepare('SELECT * FROM preview_registrations WHERE cap_token_hash = ? LIMIT 1;')
        .get(candidateHash) as Record<string, unknown> | undefined
      if (!row) return null
      const decoded = decodePreviewDetailRow(row)
      return verifyCapTokenHash(capToken, decoded.capTokenHash) ? decoded : null
    })
  }

  /**
   * Resolves an active preview by capability token using an in-memory `capTokenHash` cache
   * and debounces `last_accessed_at` SQLite updates to at most 1 write per 30 seconds per preview.
   */
  resolveActiveByToken(capToken: string): PreviewRegistrationDetail | null {
    const candidateHash = hashCapToken(capToken)
    let entry = this.tokenCacheByHash.get(candidateHash)

    if (entry) {
      if (entry.preview.status !== 'active' || !verifyCapTokenHash(capToken, entry.preview.capTokenHash)) {
        this.tokenCacheByHash.delete(candidateHash)
        return null
      }
    } else {
      const found = this.findByTokenAnyStatus(capToken)
      if (!found || found.status !== 'active') return null
      entry = { preview: found, lastTouchDbMs: 0 }
      this.tokenCacheByHash.set(candidateHash, entry)
      this.hashByPreviewId.set(found.id, candidateHash)
    }

    const ts = this.nowFn()
    entry.preview = { ...entry.preview, lastAccessedAt: ts }

    if (entry.lastTouchDbMs === 0 || ts - entry.lastTouchDbMs >= ACCESS_TOUCH_DEBOUNCE_MS) {
      try {
        this.store.writeControlTx((db) => {
          db.prepare('UPDATE preview_registrations SET last_accessed_at = ? WHERE id = ?;').run(
            ts,
            entry!.preview.id,
          )
        })
        entry.lastTouchDbMs = ts
      } catch {
        // Non-fatal if store closed
      }
    }
    return entry.preview
  }

  private async killVerifiedPreviewProcess(
    existing: PreviewRegistrationDetail,
  ): Promise<boolean> {
    if (!existing.pid) {
      if (existing.port && existing.status === 'active') {
        return this.processControl.waitForPortReleased(existing.port, 500)
      }
      return true
    }
    const startTimes = await this.processControl.queryStartTimes([existing.pid])
    const observed = startTimes.get(existing.pid) ?? null
    if (!isSameProcess(existing.processStartedAt, observed)) {
      this.liveManagedIds.delete(existing.id)
      return true
    }
    const killRes = await this.processControl.killTree(existing.pid, {
      verifyPort: existing.port,
    })
    this.liveManagedIds.delete(existing.id)
    return killRes.portReleased
  }

  async sleepPreview(
    id: string,
    reason = 'idle_timeout',
  ): Promise<{ preview: PreviewRegistrationDetail; portReleased: boolean }> {
    const existing = this.getPreview(id)
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Preview "${id}" not found`, 404)
    }

    const portReleased = existing.pid ? await this.killVerifiedPreviewProcess(existing) : true
    this.liveCapTokens.delete(existing.id)
    this.invalidateCacheForPreview(existing.id)

    const updated = this.store.writeControlTx((db, emit) => {
      db.prepare("UPDATE preview_registrations SET status = 'sleeping' WHERE id = ?;").run(id)
      const row = db
        .prepare('SELECT * FROM preview_registrations WHERE id = ?;')
        .get(id) as Record<string, unknown>
      const decoded = decodePreviewDetailRow(row)
      emit({
        type: 'preview.slept',
        taskId: decoded.taskId,
        specVersion: decoded.specVersion,
        payload: { previewId: decoded.id, reason, portReleased, preview: decoded },
      })
      return decoded
    })

    return { preview: updated, portReleased }
  }

  private removeShadowDshHome(shadowDshHome: string | null): void {
    if (!shadowDshHome) return
    const homesRoot = resolvePreviewHomesRoot(this.dshHome)
    let safeDir: string
    try {
      safeDir = assertInsideRoot(shadowDshHome, homesRoot, 'shadowDshHome')
    } catch {
      return
    }
    if (!existsSync(safeDir)) return
    try {
      detachNtfsJunctions(safeDir, homesRoot)
      rmSync(resolveCanonicalPath(safeDir), { recursive: true, force: true })
    } catch {
      // Best-effort cleanup if Windows file lock persists
    }
  }

  async stopPreview(
    id: string,
    reason = 'manual_stop',
  ): Promise<{ preview: PreviewRegistrationDetail; portReleased: boolean }> {
    const existing = this.getPreview(id)
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Preview "${id}" not found`, 404)
    }

    const portReleased = await this.killVerifiedPreviewProcess(existing)
    this.liveCapTokens.delete(existing.id)
    this.invalidateCacheForPreview(existing.id)

    this.removeShadowDshHome(existing.shadowDshHome)

    const ts = this.nowFn()
    const updated = this.store.writeControlTx((db, emit) => {
      db.prepare(
        "UPDATE preview_registrations SET status = 'stopped', stopped_at = ? WHERE id = ?;",
      ).run(ts, id)
      const row = db
        .prepare('SELECT * FROM preview_registrations WHERE id = ?;')
        .get(id) as Record<string, unknown>
      const decoded = decodePreviewDetailRow(row)
      emit({
        type: 'preview.stopped',
        taskId: decoded.taskId,
        specVersion: decoded.specVersion,
        payload: { previewId: decoded.id, reason, portReleased, preview: decoded },
      })
      return decoded
    })

    return { preview: updated, portReleased }
  }

  async stopTaskPreviews(
    taskId: string,
    reason = 'task_finalized',
  ): Promise<{ stoppedIds: string[]; allPortsReleased: boolean }> {
    const list = this.listPreviews(taskId).filter((p) => p.status !== 'stopped')
    const stoppedIds: string[] = []
    let allPortsReleased = true
    for (const preview of list) {
      const res = await this.stopPreview(preview.id, reason)
      stoppedIds.push(preview.id)
      if (!res.portReleased) allPortsReleased = false
    }
    return { stoppedIds, allPortsReleased }
  }

  async sweepIdlePreviews(): Promise<string[]> {
    const cutoff = this.nowFn() - this.idleTimeoutMs
    const candidates = this.store.readControl((db) => {
      const rows = db
        .prepare(
          `SELECT * FROM preview_registrations
           WHERE status = 'active' AND last_accessed_at <= ?
           ORDER BY last_accessed_at ASC, created_at ASC;`,
        )
        .all(cutoff) as Record<string, unknown>[]
      return rows.map(decodePreviewDetailRow)
    })

    const sleptIds: string[] = []
    for (const item of candidates) {
      if (this.getEffectiveLastAccessed(item) > cutoff) continue
      await this.sleepPreview(item.id, 'idle_timeout')
      sleptIds.push(item.id)
    }
    return sleptIds
  }

  /**
   * Startup orphan recovery: checks every `active` DB row not owned by this live session,
   * verifies `(pid, processStartedAt)` against the OS so recycled PIDs are NEVER killed,
   * terminates matching orphan trees, and marks them `stopped`.
   */
  async reclaimOrphanPreviews(): Promise<OrphanReclaimReport> {
    const candidates = this.store.readControl((db) => {
      const rows = db
        .prepare(
          `SELECT * FROM preview_registrations
           WHERE status = 'active' AND pid IS NOT NULL;`,
        )
        .all() as Record<string, unknown>[]
      return rows.map(decodePreviewDetailRow)
    }).filter((p) => !this.liveManagedIds.has(p.id))

    const pids = candidates.map((c) => c.pid!).filter((p) => p > 0)
    const startTimes = await this.processControl.queryStartTimes(pids)

    const reclaimedIds: string[] = []
    const skippedRecycledPidIds: string[] = []

    for (const cand of candidates) {
      const pid = cand.pid!
      const observedStart = startTimes.get(pid) ?? null
      const isMatch = isSameProcess(cand.processStartedAt, observedStart)

      if (isMatch) {
        await this.processControl.killTree(pid, { verifyPort: cand.port })
        reclaimedIds.push(cand.id)
      } else {
        skippedRecycledPidIds.push(cand.id)
      }

      this.invalidateCacheForPreview(cand.id)
      this.removeShadowDshHome(cand.shadowDshHome)
      const ts = this.nowFn()
      this.store.writeControlTx((db, emit) => {
        db.prepare(
          "UPDATE preview_registrations SET status = 'stopped', stopped_at = ? WHERE id = ?;",
        ).run(ts, cand.id)
        const row = db
          .prepare('SELECT * FROM preview_registrations WHERE id = ?;')
          .get(cand.id) as Record<string, unknown> | undefined
        const decoded = row ? decodePreviewDetailRow(row) : undefined
        emit({
          type: 'preview.orphan_reclaimed',
          taskId: cand.taskId,
          specVersion: cand.specVersion,
          payload: {
            previewId: cand.id,
            pid,
            matchedIdentity: isMatch,
            recordedStartedAt: cand.processStartedAt,
            observedStartedAt: observedStart,
            ...(decoded ? { preview: decoded } : {}),
          },
        })
      })
    }

    return {
      scanned: candidates.length,
      reclaimedIds,
      skippedRecycledPidIds,
    }
  }
}
