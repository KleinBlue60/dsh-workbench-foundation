import { Context, Service } from 'cordis'
import type {
  SyncAppendRequest,
  SyncAppendResult,
  SyncEventEnvelope,
  SyncResumeRequest,
} from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    syncLog: SyncLogService
  }
}

interface SyncEventRow {
  seq: number
  channel_seq: number
  channel_id: string
  component_id: string
  type: string
  origin_platform: SyncEventEnvelope['originPlatform']
  actor_id: string
  idempotency_key: string | null
  payload: string
  created_at: number
}

function rowToEnvelope<T = unknown>(row: SyncEventRow): SyncEventEnvelope<T> {
  let payload: unknown = null
  try {
    payload = JSON.parse(row.payload)
  } catch {
    payload = row.payload
  }
  return {
    seq: Number(row.seq),
    channelSeq: Number(row.channel_seq),
    channelId: row.channel_id,
    componentId: row.component_id,
    type: row.type,
    originPlatform: row.origin_platform,
    actorId: row.actor_id,
    ...(row.idempotency_key ? { idempotencyKey: row.idempotency_key } : {}),
    payload: payload as T,
    createdAt: Number(row.created_at),
  }
}

export type SyncAppendListener = (envelope: SyncEventEnvelope) => void

/**
 * comp-sync-log — Domain-agnostic persistent event log with channel-scoped CAS
 * (`expectedChannelSeq`) and `(channelId, idempotencyKey)` deduplication.
 *
 * High-frequency streaming frames (such as `text-delta`) MUST NOT be written here;
 * use `ctx.workbench.publishEphemeral(...)` instead.
 */
export class SyncLogService extends Service {
  static inject = ['storage', 'server', 'workbench']

  private listeners = new Set<SyncAppendListener>()

  constructor(ctx: Context) {
    super(ctx, 'syncLog')
    this.initSchema()
    this.registerTransportEndpoints()
  }

  private initSchema(): void {
    const db = this.ctx.storage.rawDb
    db.exec(`
      CREATE TABLE IF NOT EXISTS sync_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        channel_id TEXT NOT NULL,
        channel_seq INTEGER NOT NULL,
        component_id TEXT NOT NULL,
        type TEXT NOT NULL,
        origin_platform TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        idempotency_key TEXT,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(channel_id, channel_seq)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_events_idempotency
        ON sync_events(channel_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_sync_events_channel_seq
        ON sync_events(channel_id, channel_seq);
    `)
  }

  private registerTransportEndpoints(): void {
    this.ctx.workbench.rpc<SyncAppendRequest, SyncAppendResult>('sync:append', (params) => {
      return this.append(params)
    })

    this.ctx.workbench.rpc<SyncResumeRequest, SyncEventEnvelope[]>('sync:resume', (params) => {
      return this.resume(params)
    })

    this.ctx.server.app.post('/api/sync/append', async (c) => {
      const body = (await c.req.json().catch(() => null)) as SyncAppendRequest | null
      if (!body || !body.channelId || !body.componentId || !body.type || !body.actorId) {
        return c.json({ ok: false, error: 'Invalid sync append payload' }, 400)
      }
      const result = this.append(body)
      return c.json(result, result.ok ? 200 : 409)
    })

    this.ctx.server.app.get('/api/sync/resume', (c) => {
      const channelId = c.req.query('channelId') || ''
      if (!channelId) {
        return c.json({ ok: false, error: 'channelId query parameter is required' }, 400)
      }
      const afterChannelSeq = Math.max(0, Number(c.req.query('afterChannelSeq') ?? 0) || 0)
      const limitRaw = c.req.query('limit')
      const limit = limitRaw ? Number(limitRaw) : undefined
      const events = this.resume({ channelId, afterChannelSeq, limit })
      return c.json({ ok: true, events, currentChannelSeq: this.getChannelSeq(channelId) })
    })
  }

  onAppend(listener: SyncAppendListener): () => void {
    return this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }, 'syncLog.onAppend()')
  }

  getChannelSeq(channelId: string): number {
    const row = this.ctx.storage.rawDb
      .prepare('SELECT COALESCE(MAX(channel_seq), 0) AS max_seq FROM sync_events WHERE channel_id = ?')
      .get(channelId) as { max_seq: number } | undefined
    return Number(row?.max_seq ?? 0)
  }

  getLatestGlobalSeq(): number {
    const row = this.ctx.storage.rawDb
      .prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM sync_events')
      .get() as { max_seq: number } | undefined
    return Number(row?.max_seq ?? 0)
  }

  append<T = unknown>(req: SyncAppendRequest<T>): SyncAppendResult<T> {
    if (!req.channelId || !req.componentId || !req.type || !req.actorId) {
      throw new Error('SyncAppendRequest requires channelId, componentId, type, and actorId')
    }

    const db = this.ctx.storage.rawDb
    const findByIdem = db.prepare(
      'SELECT * FROM sync_events WHERE channel_id = ? AND idempotency_key = ? LIMIT 1',
    )
    const maxSeqStmt = db.prepare(
      'SELECT COALESCE(MAX(channel_seq), 0) AS max_seq FROM sync_events WHERE channel_id = ?',
    )
    const insertStmt = db.prepare(`
      INSERT INTO sync_events (
        channel_id, channel_seq, component_id, type, origin_platform, actor_id, idempotency_key, payload, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const findBySeq = db.prepare('SELECT * FROM sync_events WHERE seq = ? LIMIT 1')

    db.exec('BEGIN IMMEDIATE')
    try {
      // 1. Idempotency check first (safe retry even if channelSeq moved forward)
      if (req.idempotencyKey) {
        const existing = findByIdem.get(req.channelId, req.idempotencyKey) as unknown as SyncEventRow | undefined
        if (existing) {
          db.exec('COMMIT')
          return {
            ok: true,
            envelope: rowToEnvelope<T>(existing),
            deduplicated: true,
          }
        }
      }

      // 2. Channel-scoped CAS check (eliminates cross-channel false conflicts)
      const currentRow = maxSeqStmt.get(req.channelId) as { max_seq: number } | undefined
      const currentChannelSeq = Number(currentRow?.max_seq ?? 0)
      if (req.expectedChannelSeq !== undefined && req.expectedChannelSeq !== currentChannelSeq) {
        db.exec('ROLLBACK')
        return {
          ok: false,
          code: 'CONFLICT',
          currentChannelSeq,
        }
      }

      const nextChannelSeq = currentChannelSeq + 1
      const now = Date.now()
      const serializedPayload = JSON.stringify(req.payload ?? null)
      const info = insertStmt.run(
        req.channelId,
        nextChannelSeq,
        req.componentId,
        req.type,
        req.originPlatform,
        req.actorId,
        req.idempotencyKey ?? null,
        serializedPayload,
        now,
      )

      const inserted = findBySeq.get(Number(info.lastInsertRowid)) as unknown as SyncEventRow
      db.exec('COMMIT')

      const envelope = rowToEnvelope<T>(inserted)
      for (const listener of this.listeners) {
        try {
          listener(envelope)
        } catch {
          // Listener isolation
        }
      }
      this.ctx.workbench.broadcast('sync:event', envelope)

      return {
        ok: true,
        envelope,
        deduplicated: false,
      }
    } catch (err) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback failure
      }
      throw err
    }
  }

  resume<T = unknown>(req: SyncResumeRequest): SyncEventEnvelope<T>[] {
    const limit = Math.min(1000, Math.max(1, Number(req.limit) || 200))
    const rows = this.ctx.storage.rawDb
      .prepare(
        `SELECT * FROM sync_events
         WHERE channel_id = ? AND channel_seq > ?
         ORDER BY channel_seq ASC
         LIMIT ?`,
      )
      .all(req.channelId, Math.max(0, Number(req.afterChannelSeq) || 0), limit) as unknown as SyncEventRow[]
    return rows.map((row) => rowToEnvelope<T>(row))
  }
}
