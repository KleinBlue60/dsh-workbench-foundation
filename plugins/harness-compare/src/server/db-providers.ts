import type { DatabaseSync } from 'node:sqlite'
import { genId, mapProviderRow } from './db-schema.js'
import type { ProviderProfile, ProviderSaveInput } from './types.js'

export function listProvidersInDb(db: DatabaseSync): ProviderProfile[] {
  const rows = db
    .prepare(`
      SELECT * FROM hc_providers
      ORDER BY is_builtin DESC,
               CASE
                 WHEN id = 'deepseek-official' THEN 0
                 WHEN id = 'deepseek-account' THEN 1
                 ELSE 2
               END ASC,
               updated_at DESC
    `)
    .all() as Array<Record<string, any>>
  return rows.map((r) => mapProviderRow(r))
}

export function getProviderInDb(db: DatabaseSync, id: string): ProviderProfile | undefined {
  const row = db.prepare('SELECT * FROM hc_providers WHERE id = ?').get(id) as
    | Record<string, any>
    | undefined
  return row ? mapProviderRow(row) : undefined
}

export function upsertBuiltinProviderInDb(
  db: DatabaseSync,
  input: Omit<ProviderProfile, 'updatedAt'>,
): ProviderProfile {
  const now = Date.now()
  db.prepare(`
      INSERT INTO hc_providers (id, name, protocol, base_url, auth_mode, env_var, local_secret, models_json, is_builtin, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        auth_mode = excluded.auth_mode,
        env_var = excluded.env_var,
        models_json = excluded.models_json,
        is_builtin = 1,
        updated_at = excluded.updated_at
    `).run(
    input.id,
    input.name,
    input.protocol,
    input.baseUrl ?? null,
    input.authMode,
    input.envVar ?? null,
    input.localSecret ?? null,
    JSON.stringify(input.models),
    now,
  )
  return getProviderInDb(db, input.id)!
}

export function saveProviderInDb(db: DatabaseSync, input: ProviderSaveInput): ProviderProfile {
  const trimmedName = input.name?.trim() || ''
  const trimmedUrl = input.baseUrl?.trim() || ''
  if (!trimmedName) {
    throw new Error('渠道名称不能为空')
  }
  if (!trimmedUrl) {
    throw new Error('Base URL 不能为空')
  }
  const cleanModels = Array.isArray(input.models)
    ? input.models.filter((m) => m && typeof m.id === 'string' && m.id.trim())
    : []
  if (cleanModels.length === 0) {
    throw new Error('请至少配置 1 个模型 ID')
  }
  if (input.authMode === 'env-var' && !input.envVar?.trim()) {
    throw new Error('环境变量鉴权模式下必须填写环境变量名')
  }

  const id = input.id?.trim() || genId('prov')
  const existing = getProviderInDb(db, id)
  const now = Date.now()

  let nextSecret = existing?.localSecret
  if (input.clearSecret || input.authMode !== 'local-secret') {
    nextSecret = undefined
  } else if (input.localSecret !== undefined && input.localSecret !== '') {
    nextSecret = input.localSecret
  }
  if (input.authMode === 'local-secret' && !nextSecret?.trim()) {
    throw new Error('本地密钥鉴权模式下必须填写 API Key')
  }

  db.prepare(`
      INSERT INTO hc_providers (id, name, protocol, base_url, auth_mode, env_var, local_secret, models_json, is_builtin, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        protocol = excluded.protocol,
        base_url = excluded.base_url,
        auth_mode = excluded.auth_mode,
        env_var = excluded.env_var,
        local_secret = excluded.local_secret,
        models_json = excluded.models_json,
        updated_at = excluded.updated_at
    `).run(
    id,
    trimmedName,
    input.protocol,
    trimmedUrl,
    input.authMode,
    input.authMode === 'env-var' ? input.envVar?.trim() || null : null,
    nextSecret ?? null,
    JSON.stringify(cleanModels),
    now,
  )

  return getProviderInDb(db, id)!
}

export function deleteProviderInDb(db: DatabaseSync, id: string): boolean {
  const existing = getProviderInDb(db, id)
  if (!existing || existing.isBuiltin) return false
  const res = db.prepare('DELETE FROM hc_providers WHERE id = ? AND is_builtin = 0').run(id)
  return Number(res.changes) > 0
}

export function pruneStaleBuiltinProvidersInDb(
  db: DatabaseSync,
  activeBuiltinIds: Iterable<string>,
): number {
  const keep = new Set(activeBuiltinIds)
  const rows = db
    .prepare('SELECT id FROM hc_providers WHERE is_builtin = 1')
    .all() as Array<{ id: string }>
  let removed = 0
  const delStmt = db.prepare('DELETE FROM hc_providers WHERE id = ? AND is_builtin = 1')
  for (const r of rows) {
    const id = String(r.id)
    if (!keep.has(id)) {
      const res = delStmt.run(id)
      removed += Number(res.changes)
    }
  }
  return removed
}
