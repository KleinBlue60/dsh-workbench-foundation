import { createHash } from 'node:crypto'
import type { TaskBoardEventBus } from './sse-bus.js'
import type { TaskBoardStore } from './store.js'
import { decodeOutboxRow } from './store-decoders.js'
import {
  BoardDomainError,
  type MemoryOutboxKind,
  type MemoryOutboxRecord,
  type TestBaselineCounts,
} from './types.js'

const MAX_MEMD_RESPONSE_BYTES = 64 * 1024
const SENT_OUTBOX_RETENTION_MS = 7 * 24 * 60 * 60 * 1000
const SENT_OUTBOX_MAX_ROWS = 10_000

const REDACT_PATTERNS: ReadonlyArray<{ re: RegExp; replacement: string }> = [
  {
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[REDACTED_API_KEY]' },
  { re: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: '[REDACTED_GH_TOKEN]' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: '[REDACTED_GOOGLE_KEY]' },
  { re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, replacement: '[REDACTED_AWS_KEY]' },
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
  {
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqp|mssql):\/\/[^\s:@'"]+:[^\s@'"]+@[^\s'"]+/gi,
    replacement: '[REDACTED_DSN]',
  },
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replacement: '$1[REDACTED_TOKEN]' },
  {
    re: /\b((?:set-cookie|cookie)\s*[:=]\s*)(?!\[REDACTED)([^\r\n;]{6,})/gi,
    replacement: '$1[REDACTED_COOKIE]',
  },
  {
    re: /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|agent[_-]?token|cap[_-]?token|x-task-board-agent-token|private[_-]?key|password|secret|token)\s*[:=]\s*['"]?)(?!\[REDACTED)([^\s'"&;]{6,})/gi,
    replacement: '$1[REDACTED]',
  },
]

const SENSITIVE_KEY_RE =
  /^(?:password|secret|apiKey|api_key|accessToken|access_token|authorization|token|agentToken|agent_token|capToken|cap_token|cookie|set-cookie|privateKey|private_key|refreshToken|refresh_token|clientSecret|client_secret|dsn|databaseUrl|database_url|x-task-board-agent-token)$/i

export function redactSensitiveText(input: string): string {
  let out = input
  for (const rule of REDACT_PATTERNS) {
    out = out.replace(rule.re, rule.replacement)
  }
  return out
}

export function redactPayload<T>(value: T): T {
  if (typeof value === 'string') {
    return redactSensitiveText(value) as T
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactPayload(item)) as T
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]'
      } else {
        out[k] = redactPayload(v)
      }
    }
    return out as T
  }
  return value
}

/**
 * Builds a `test_fingerprint` archive payload storing ONLY path + SHA-256 + baseline counts.
 * Never persists raw half-baked `*.spec.ts` source contents in `memory_outbox`.
 */
export function buildTestFingerprintPayload(input: {
  taskId: string
  specVersion: number
  files: Array<{ path: string; contentHash: string }>
  baseline: TestBaselineCounts
}): Record<string, unknown> {
  return {
    taskId: input.taskId,
    specVersion: input.specVersion,
    privacyDomain: 'LOCAL_ONLY',
    files: input.files
      .map((f) => ({
        path: f.path.replace(/\\/g, '/'),
        contentHash: f.contentHash,
      }))
      .sort((a, b) => a.path.localeCompare(b.path)),
    baseline: {
      passed: input.baseline.passed,
      skipped: input.baseline.skipped,
      failed: input.baseline.failed,
    },
  }
}

export function hashContentSha256(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export type MemoryTransportResult =
  | { ok: true; archiveRef?: string }
  | { ok: false; error: string }

export interface MemoryArchiveTransport {
  send(item: MemoryOutboxRecord, signal: AbortSignal): Promise<MemoryTransportResult>
}

export function sanitizeMemdSegment(raw: string, fallback: string, maxLen = 64): string {
  const limit = Math.min(64, Math.max(4, maxLen))
  const cleaned = raw
    .replace(/\.\.+/g, '_')
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^[^a-zA-Z0-9]+/, '')
    .replace(/_+/g, '_')
    .slice(0, limit)
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(cleaned) && !cleaned.includes('..')) {
    return cleaned
  }
  const safeFallback = fallback.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[^a-zA-Z0-9]+/, '')
  return (safeFallback || 'tb_id').slice(0, limit)
}

function validateLoopbackMemoryEndpoint(rawBase: string, rawPath: string): string {
  let parsed: URL
  try {
    parsed = new URL(rawBase)
  } catch {
    throw new BoardDomainError('INVALID_INPUT', `Invalid memoryEndpoint URL: "${rawBase}"`, 400)
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `memoryEndpoint must use http: or https: protocol, got "${parsed.protocol}"`,
      400,
    )
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host !== '127.0.0.1' && host !== '::1' && host !== 'localhost') {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `memoryEndpoint must target a loopback host (127.0.0.1 / ::1 / localhost), got "${host}"`,
      400,
    )
  }
  const base = rawBase.replace(/\/+$/, '')
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`
  return `${base}${path}`
}

async function readBoundedResponseText(res: Response, maxBytes: number): Promise<string> {
  const reader = res.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`memd response exceeded ${maxBytes} byte limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks).toString('utf8')
}

export class HttpMemoryArchiveTransport implements MemoryArchiveTransport {
  private readonly endpointUrl: string
  private readonly timeoutMs: number

  constructor(options: { endpoint?: string; path?: string; timeoutMs?: number } = {}) {
    const rawBase = (options.endpoint ?? 'http://127.0.0.1:7799').trim()
    const rawPath = (options.path ?? '/local/capture').trim()
    this.endpointUrl = validateLoopbackMemoryEndpoint(rawBase, rawPath)
    this.timeoutMs = Math.max(500, options.timeoutMs ?? 5000)
  }

  async send(item: MemoryOutboxRecord, signal: AbortSignal): Promise<MemoryTransportResult> {
    const timeoutController = new AbortController()
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs)
    timer.unref?.()
    const onParentAbort = () => timeoutController.abort()
    signal.addEventListener('abort', onParentAbort, { once: true })

    const sessionId = sanitizeMemdSegment(`tb_${item.taskId}`, 'tb_sess', 64)
    const eventId = sanitizeMemdSegment(
      `ev_tb_${item.id}_v${item.specVersion}_${item.kind}`,
      `ev_tb_${item.id}`,
      64,
    )
    const redactedPayload = redactPayload(item.payload)
    const archiveEnvelope = {
      source: 'dsh-task-board',
      outboxId: item.id,
      taskId: item.taskId,
      specVersion: item.specVersion,
      kind: item.kind,
      privacyDomain: 'LOCAL_ONLY' as const,
      payload: redactedPayload,
      createdAt: item.createdAt,
    }

    try {
      const res = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...archiveEnvelope,
          sessionId,
          eventId,
          tailStatus: 'DONE',
          agentType: 'dsh',
          modelId: 'dsh-task-board',
          capturedBy: 'dsh-task-board',
          durationMs: 0,
          signals: {
            hasError: false,
            retryCount: 0,
            userInterrupted: false,
            userCorrected: false,
          },
          steps: [
            {
              stepId: `step_${item.id}`,
              kind: 'assistant_text',
              startedAt: new Date(item.createdAt).toISOString(),
              durationMs: 0,
              modelId: 'dsh-task-board',
              status: 'ok',
              contentRedacted: JSON.stringify(archiveEnvelope),
            },
          ],
        }),
        signal: timeoutController.signal,
      })
      if (!res.ok) {
        return { ok: false, error: `HTTP ${res.status} from memd` }
      }
      let archiveRef: string | undefined
      try {
        const rawText = await readBoundedResponseText(res, MAX_MEMD_RESPONSE_BYTES)
        const json = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : {}
        if (typeof json.archiveRef === 'string') archiveRef = json.archiveRef
        else if (typeof json.ref === 'string') archiveRef = json.ref
        else if (typeof json.idempotencyKey === 'string') {
          archiveRef = `memd://raw/${json.idempotencyKey}`
        } else if (typeof json.eventId === 'string') {
          archiveRef = `memd://raw/${sessionId}/${json.eventId}`
        }
      } catch (parseErr) {
        if (parseErr instanceof Error && parseErr.message.includes('byte limit')) {
          return { ok: false, error: parseErr.message }
        }
        // Non-JSON 2xx response is acceptable
      }
      return { ok: true, archiveRef }
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onParentAbort)
    }
  }
}

export interface OutboxFlushReport {
  attempted: number
  sent: number
  retried: number
  failed: number
}

export interface MemoryOutboxWorkerOptions {
  transport?: MemoryArchiveTransport
  endpoint?: string
  intervalMs?: number
  batchSize?: number
  baseBackoffMs?: number
  maxBackoffMs?: number
  maxAttempts?: number
  now?: () => number
}

/**
 * Asynchronous `dsh-lan-memory` outbox archiver.
 *
 * Guarantees:
 * - Enqueuing is always local SQLite + redacted (`LOCAL_ONLY`).
 * - Offline/unreachable `memd` never throws or blocks task execution.
 * - Uses exponential backoff and clean Cordis teardown (`stop()`).
 */
export class MemoryOutboxWorker {
  private readonly store: TaskBoardStore
  private readonly transport: MemoryArchiveTransport
  private readonly intervalMs: number
  private readonly batchSize: number
  private readonly baseBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly maxAttempts: number
  private readonly nowFn: () => number
  private timer: ReturnType<typeof setInterval> | null = null
  private unsubBus: (() => void) | null = null
  private flushing: Promise<OutboxFlushReport> | null = null
  private abortController = new AbortController()
  private stopped = false

  constructor(store: TaskBoardStore, options: MemoryOutboxWorkerOptions = {}) {
    this.store = store
    this.transport = options.transport ?? new HttpMemoryArchiveTransport({ endpoint: options.endpoint })
    this.intervalMs = Math.max(1000, options.intervalMs ?? 30_000)
    this.batchSize = Math.max(1, Math.min(options.batchSize ?? 20, 200))
    this.baseBackoffMs = Math.max(100, options.baseBackoffMs ?? 2000)
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 300_000)
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 8)
    this.nowFn = options.now ?? (() => Date.now())
  }

  enqueue(input: {
    taskId: string
    specVersion: number
    kind: MemoryOutboxKind
    payload: Record<string, unknown>
  }): MemoryOutboxRecord {
    const cleanPayload = redactPayload(input.payload)
    const record = this.store.writeControlTx((db, emit, now) => {
      const taskRow = db
        .prepare('SELECT id, project_id FROM tasks WHERE id = ?;')
        .get(input.taskId) as Record<string, unknown> | undefined
      if (!taskRow) {
        throw new Error(`Task "${input.taskId}" not found for outbox enqueue`)
      }
      const ts = now()
      const res = db
        .prepare(
          `INSERT INTO memory_outbox (task_id, spec_version, kind, payload_json, status, attempts, next_retry_at, created_at)
           VALUES (?, ?, ?, ?, 'pending', 0, 0, ?);`,
        )
        .run(input.taskId, input.specVersion, input.kind, JSON.stringify(cleanPayload), ts)
      const row = db
        .prepare('SELECT * FROM memory_outbox WHERE id = ?;')
        .get(Number(res.lastInsertRowid)) as Record<string, unknown>
      const outbox = decodeOutboxRow(row)
      emit({
        type: 'outbox.enqueued',
        projectId: String(taskRow.project_id),
        taskId: input.taskId,
        specVersion: input.specVersion,
        payload: { outboxId: outbox.id, kind: outbox.kind },
      })
      return outbox
    })
    this.nudge()
    return record
  }

  start(bus?: TaskBoardEventBus): void {
    if (this.timer || this.stopped) return
    if (bus && !this.unsubBus) {
      this.unsubBus = bus.subscribe((ev) => {
        if (ev.type === 'outbox.enqueued') this.nudge()
      })
    }
    this.timer = setInterval(() => {
      void this.flushOnce()
    }, this.intervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.unsubBus) {
      this.unsubBus()
      this.unsubBus = null
    }
    this.abortController.abort()
  }

  nudge(): void {
    if (this.stopped) return
    queueMicrotask(() => {
      if (!this.stopped) {
        void this.flushOnce()
      }
    })
  }

  listOutbox(status?: MemoryOutboxRecord['status'], limit = 100): MemoryOutboxRecord[] {
    return this.store.readControl((db) => {
      const capped = Math.max(1, Math.min(limit, 500))
      const rows = status
        ? (db
            .prepare('SELECT * FROM memory_outbox WHERE status = ? ORDER BY id ASC LIMIT ?;')
            .all(status, capped) as Record<string, unknown>[])
        : (db
            .prepare('SELECT * FROM memory_outbox ORDER BY id ASC LIMIT ?;')
            .all(capped) as Record<string, unknown>[])
      return rows.map(decodeOutboxRow)
    })
  }

  requeueFailed(id?: number): number {
    return this.store.writeControlTx((db) => {
      const res =
        id !== undefined
          ? db
              .prepare(
                "UPDATE memory_outbox SET status = 'pending', attempts = 0, last_error = NULL, next_retry_at = 0 WHERE id = ? AND status = 'failed';",
              )
              .run(id)
          : db
              .prepare(
                "UPDATE memory_outbox SET status = 'pending', attempts = 0, last_error = NULL, next_retry_at = 0 WHERE status = 'failed';",
              )
              .run()
      return Number(res.changes ?? 0)
    })
  }

  pruneSentOutbox(
    retentionMs = SENT_OUTBOX_RETENTION_MS,
    maxRows = SENT_OUTBOX_MAX_ROWS,
  ): number {
    return this.store.writeControlTx((db) => {
      const cutoff = this.nowFn() - Math.max(0, retentionMs)
      let deleted = 0
      const expired = db
        .prepare(
          `DELETE FROM memory_outbox
           WHERE id IN (
             SELECT id FROM memory_outbox
             WHERE status = 'sent' AND sent_at < ?
             ORDER BY sent_at ASC, id ASC
             LIMIT 1000
           );`,
        )
        .run(cutoff)
      deleted += Number(expired.changes ?? 0)

      const countRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM memory_outbox WHERE status = 'sent';")
        .get() as Record<string, unknown> | undefined
      const totalSent = Number(countRow?.cnt ?? 0)
      if (totalSent > maxRows) {
        const overflow = db
          .prepare(
            `DELETE FROM memory_outbox
             WHERE id IN (
               SELECT id FROM memory_outbox
               WHERE status = 'sent'
               ORDER BY sent_at ASC, id ASC
               LIMIT ?
             );`,
          )
          .run(totalSent - maxRows)
        deleted += Number(overflow.changes ?? 0)
      }
      return deleted
    })
  }

  flushOnce(): Promise<OutboxFlushReport> {
    if (this.stopped) {
      return Promise.resolve({ attempted: 0, sent: 0, retried: 0, failed: 0 })
    }
    if (this.flushing) return this.flushing
    this.flushing = this.runFlush().finally(() => {
      this.flushing = null
    })
    return this.flushing
  }

  private async runFlush(): Promise<OutboxFlushReport> {
    const report: OutboxFlushReport = { attempted: 0, sent: 0, retried: 0, failed: 0 }
    let due: MemoryOutboxRecord[]
    try {
      const nowMs = this.nowFn()
      due = this.store.readControl((db) => {
        const rows = db
          .prepare(
            `SELECT * FROM memory_outbox
             WHERE status = 'pending' AND next_retry_at <= ?
             ORDER BY next_retry_at ASC, id ASC LIMIT ?;`,
          )
          .all(nowMs, this.batchSize) as Record<string, unknown>[]
        return rows.map(decodeOutboxRow)
      })
    } catch {
      return report
    }

    for (const item of due) {
      if (this.stopped) break
      report.attempted += 1
      let res: MemoryTransportResult
      try {
        res = await this.transport.send(item, this.abortController.signal)
      } catch (err) {
        res = { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
      if (this.stopped) break

      try {
        if (res.ok) {
          this.store.writeControlTx((db, emit, now) => {
            const ts = now()
            db.prepare(
              `UPDATE memory_outbox
               SET status = 'sent', sent_at = ?, last_error = NULL, next_retry_at = 0, archive_ref = ?
               WHERE id = ?;`,
            ).run(ts, res.archiveRef ?? null, item.id)
            emit({
              type: 'outbox.sent',
              taskId: item.taskId,
              specVersion: item.specVersion,
              payload: { outboxId: item.id, kind: item.kind, archiveRef: res.archiveRef ?? null },
            })
          })
          report.sent += 1
        } else {
          const nextAttempts = item.attempts + 1
          const exhausted = nextAttempts >= this.maxAttempts
          const backoff = Math.min(
            this.maxBackoffMs,
            this.baseBackoffMs * Math.pow(2, Math.max(0, nextAttempts - 1)),
          )
          const nextRetryAt = exhausted ? 0 : this.nowFn() + backoff
          this.store.writeControlTx((db, emit) => {
            db.prepare(
              `UPDATE memory_outbox
               SET status = ?, attempts = ?, last_error = ?, next_retry_at = ?
               WHERE id = ?;`,
            ).run(exhausted ? 'failed' : 'pending', nextAttempts, res.error, nextRetryAt, item.id)
            if (exhausted) {
              emit({
                type: 'outbox.failed',
                taskId: item.taskId,
                specVersion: item.specVersion,
                payload: { outboxId: item.id, kind: item.kind, error: res.error },
              })
            }
          })
          if (exhausted) report.failed += 1
          else report.retried += 1
        }
      } catch {
        // Store closed during shutdown; never crash background loop
        break
      }
    }

      if (report.sent > 0 && !this.stopped) {
        try {
          this.pruneSentOutbox()
        } catch {
          // Best-effort outbox housekeeping
        }
      }
      return report
  }
}
