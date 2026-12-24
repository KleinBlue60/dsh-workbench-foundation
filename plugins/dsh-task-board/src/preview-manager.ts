import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, rmSync } from 'node:fs'
import {
  resolvePreviewAccessUrl,
  resolvePreviewHomesRoot,
} from './preview-deliverables.js'
import {
  defaultProcessControlAdapter,
  isSameProcess,
  type ProcessControlAdapter,
} from './process-manager.js'
import type { TaskBoardStore } from './store.js'
import { decodePreviewDetailRow, decodeTaskRow } from './store-decoders.js'
import { assertInsideRoot, detachNtfsJunctions } from './worktree-manager.js'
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
  now?: () => number
  processControl?: ProcessControlAdapter
}

export interface OrphanReclaimReport {
  scanned: number
  reclaimedIds: string[]
  skippedRecycledPidIds: string[]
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
  private readonly nowFn: () => number
  private readonly processControl: ProcessControlAdapter
  private readonly liveManagedIds = new Set<string>()
  private readonly liveCapTokens = new Map<string, string>()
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
    this.nowFn = options.now ?? (() => Date.now())
    this.processControl = options.processControl ?? defaultProcessControlAdapter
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
  }

  async registerPreview(input: RegisterPreviewInput): Promise<{
    preview: PreviewRegistrationDetail
    capToken: string
    access: PreviewAccessInfo
    evictedPreviewIds: string[]
  }> {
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
        input.worktreePath ?? null,
        input.staticDir ?? null,
        input.docRoot ?? null,
        input.shadowDshHome ?? null,
        input.runnerSchema ? JSON.stringify(input.runnerSchema) : null,
        deviceTarget,
        JSON.stringify(input.metadata ?? {}),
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
        },
      })
      return created
    })

    if (preview.pid) {
      this.liveManagedIds.add(preview.id)
    }
    this.liveCapTokens.set(preview.id, capToken)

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
    if (!capToken || !verifyCapTokenHash(capToken, existing.capTokenHash)) {
      capToken = randomBytes(32).toString('base64url')
      const capTokenHash = hashCapToken(capToken)
      this.liveCapTokens.set(id, capToken)
      this.store.writeControlTx((db, _emit, now) => {
        db.prepare(
          'UPDATE preview_registrations SET cap_token_hash = ?, last_accessed_at = ? WHERE id = ?;',
        ).run(capTokenHash, this.nowFn() || now(), id)
      })
    }
    const rawAccess = resolvePreviewAccessUrl({
      previewId: existing.id,
      capToken,
      apiPrefix: this.apiPrefix,
      kind: existing.kind,
      round: existing.round,
      artifactHash: existing.artifactHash,
      deviceTestTarget: existing.deviceTestTarget,
      publicUrl: this.publicUrl,
      localPort: options.localPort,
      requestHost: options.requestHost,
      enableDesktopSubdomain: options.enableDesktopSubdomain ?? this.enableDesktopSubdomain,
    })
    return { preview: existing, access: this.applyEntryFile(rawAccess, existing.metadata) }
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

  resolveActiveByToken(capToken: string): PreviewRegistrationDetail | null {
    const found = this.findByTokenAnyStatus(capToken)
    if (!found || found.status !== 'active') return null
    const ts = this.nowFn()
    try {
      this.store.writeControlTx((db) => {
        db.prepare('UPDATE preview_registrations SET last_accessed_at = ? WHERE id = ?;').run(
          ts,
          found.id,
        )
      })
      return { ...found, lastAccessedAt: ts }
    } catch {
      return found
    }
  }

  async sleepPreview(
    id: string,
    reason = 'idle_timeout',
  ): Promise<{ preview: PreviewRegistrationDetail; portReleased: boolean }> {
    const existing = this.getPreview(id)
    if (!existing) {
      throw new BoardDomainError('NOT_FOUND', `Preview "${id}" not found`, 404)
    }

    let portReleased = true
    if (existing.pid) {
      const killRes = await this.processControl.killTree(existing.pid, {
        verifyPort: existing.port,
      })
      portReleased = killRes.portReleased
      this.liveManagedIds.delete(existing.id)
    }
    this.liveCapTokens.delete(existing.id)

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
        payload: { previewId: decoded.id, reason, portReleased },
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
      rmSync(safeDir, { recursive: true, force: true })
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

    let portReleased = true
    if (existing.pid) {
      const killRes = await this.processControl.killTree(existing.pid, {
        verifyPort: existing.port,
      })
      portReleased = killRes.portReleased
      this.liveManagedIds.delete(existing.id)
    } else if (existing.port && existing.status === 'active') {
      portReleased = await this.processControl.waitForPortReleased(existing.port, 500)
    }
    this.liveCapTokens.delete(existing.id)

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
        payload: { previewId: decoded.id, reason, portReleased },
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
    const idle = this.store.readControl((db) => {
      const rows = db
        .prepare(
          `SELECT * FROM preview_registrations
           WHERE status = 'active' AND last_accessed_at <= ?
           ORDER BY last_accessed_at ASC;`,
        )
        .all(cutoff) as Record<string, unknown>[]
      return rows.map(decodePreviewDetailRow)
    })

    const sleptIds: string[] = []
    for (const item of idle) {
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

      this.removeShadowDshHome(cand.shadowDshHome)
      const ts = this.nowFn()
      this.store.writeControlTx((db, emit) => {
        db.prepare(
          "UPDATE preview_registrations SET status = 'stopped', stopped_at = ? WHERE id = ?;",
        ).run(ts, cand.id)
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
