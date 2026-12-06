import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context, Service } from 'cordis'
import type { StorageNamespaceSnapshot } from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    storage: StorageService
  }
}

export interface StorageNamespace {
  get<T = unknown>(key: string): Promise<T | undefined>
  set<T = unknown>(key: string, value: T): Promise<void>
  delete(key: string): Promise<boolean>
  has(key: string): Promise<boolean>
  list<T = unknown>(prefix?: string): Promise<Array<{ key: string; value: T; updatedAt: number }>>
  clear(): Promise<void>
}

export interface StorageConfig {
  dbPath: string
}

export class StorageService extends Service {
  private db: DatabaseSync

  constructor(ctx: Context, config: StorageConfig) {
    super(ctx, 'storage')
    mkdirSync(dirname(config.dbPath), { recursive: true })
    this.db = new DatabaseSync(config.dbPath)
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS kv_store (
        namespace TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (namespace, key)
      );
    `)

    ctx.effect(() => () => {
      try {
        this.db.close()
      } catch {
        // Ignore double-close
      }
    }, 'storage.db.close()')
  }

  get rawDb(): DatabaseSync {
    return this.db
  }

  namespace(ns: string): StorageNamespace {
    const getStmt = this.db.prepare('SELECT value FROM kv_store WHERE namespace = ? AND key = ?')
    const setStmt = this.db.prepare(`
      INSERT INTO kv_store (namespace, key, value, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(namespace, key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `)
    const delStmt = this.db.prepare('DELETE FROM kv_store WHERE namespace = ? AND key = ?')
    const hasStmt = this.db.prepare('SELECT 1 AS ok FROM kv_store WHERE namespace = ? AND key = ?')
    const listAllStmt = this.db.prepare(
      'SELECT key, value, updated_at FROM kv_store WHERE namespace = ? ORDER BY key ASC',
    )
    const listPrefixStmt = this.db.prepare(
      'SELECT key, value, updated_at FROM kv_store WHERE namespace = ? AND key LIKE ? ORDER BY key ASC',
    )
    const clearStmt = this.db.prepare('DELETE FROM kv_store WHERE namespace = ?')

    return {
      get: async <T = unknown>(key: string): Promise<T | undefined> => {
        const row = getStmt.get(ns, key) as { value: string } | undefined
        if (!row) return undefined
        return JSON.parse(row.value) as T
      },
      set: async <T = unknown>(key: string, value: T): Promise<void> => {
        const serialized = JSON.stringify(value ?? null)
        setStmt.run(ns, key, serialized, Date.now())
      },
      delete: async (key: string): Promise<boolean> => {
        const res = delStmt.run(ns, key)
        return Number(res.changes) > 0
      },
      has: async (key: string): Promise<boolean> => {
        return Boolean(hasStmt.get(ns, key))
      },
      list: async <T = unknown>(prefix?: string) => {
        const rows = (
          prefix ? listPrefixStmt.all(ns, `${prefix}%`) : listAllStmt.all(ns)
        ) as Array<{ key: string; value: string; updated_at: number }>
        return rows.map((row) => ({
          key: row.key,
          value: JSON.parse(row.value) as T,
          updatedAt: row.updated_at,
        }))
      },
      clear: async (): Promise<void> => {
        clearStmt.run(ns)
      },
    }
  }

  inspect(namespace?: string): StorageNamespaceSnapshot[] {
    const stmt = namespace
      ? this.db.prepare(
          'SELECT namespace, key, value, updated_at FROM kv_store WHERE namespace = ? ORDER BY namespace ASC, key ASC',
        )
      : this.db.prepare(
          'SELECT namespace, key, value, updated_at FROM kv_store ORDER BY namespace ASC, key ASC',
        )
    const rows = (namespace ? stmt.all(namespace) : stmt.all()) as Array<{
      namespace: string
      key: string
      value: string
      updated_at: number
    }>

    const grouped = new Map<string, StorageNamespaceSnapshot>()
    for (const row of rows) {
      let bucket = grouped.get(row.namespace)
      if (!bucket) {
        bucket = { namespace: row.namespace, entries: [] }
        grouped.set(row.namespace, bucket)
      }
      let parsed: unknown = row.value
      try {
        parsed = JSON.parse(row.value)
      } catch {
        // Keep raw string if invalid JSON
      }
      bucket.entries.push({
        key: row.key,
        value: parsed,
        updatedAt: row.updated_at,
      })
    }
    return [...grouped.values()]
  }

  deleteKey(namespace: string, key: string): boolean {
    const res = this.db.prepare('DELETE FROM kv_store WHERE namespace = ? AND key = ?').run(namespace, key)
    return Number(res.changes) > 0
  }
}
