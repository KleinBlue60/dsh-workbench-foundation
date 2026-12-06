import type Schema from 'schemastery'

export interface SerializedSchemaMeta {
  default?: unknown
  required?: boolean
  disabled?: boolean
  hidden?: boolean
  collapse?: boolean
  role?: string
  description?: string
  comment?: string
  min?: number
  max?: number
  step?: number
  badges?: Array<{ text: string; type: string }>
}

export interface SerializedSchema {
  type: string
  meta: SerializedSchemaMeta
  dict?: Record<string, SerializedSchema>
  inner?: SerializedSchema
  list?: SerializedSchema[]
  value?: unknown
}

function normalizeDescription(desc: string | Record<string, string> | undefined): string | undefined {
  if (!desc) return undefined
  if (typeof desc === 'string') return desc
  return desc['zh-CN'] ?? desc['zh'] ?? desc['en'] ?? desc[''] ?? Object.values(desc)[0]
}

function serializeMeta(raw: Record<string, unknown> | undefined): SerializedSchemaMeta {
  if (!raw) return {}
  const meta: SerializedSchemaMeta = {}
  if ('default' in raw && raw.default !== undefined) meta.default = cloneSafe(raw.default)
  if (typeof raw.required === 'boolean') meta.required = raw.required
  if (typeof raw.disabled === 'boolean') meta.disabled = raw.disabled
  if (typeof raw.hidden === 'boolean') meta.hidden = raw.hidden
  if (typeof raw.collapse === 'boolean') meta.collapse = raw.collapse
  if (typeof raw.role === 'string') meta.role = raw.role
  const desc = normalizeDescription(raw.description as string | Record<string, string> | undefined)
  if (desc) meta.description = desc
  if (typeof raw.comment === 'string') meta.comment = raw.comment
  if (typeof raw.min === 'number') meta.min = raw.min
  if (typeof raw.max === 'number') meta.max = raw.max
  if (typeof raw.step === 'number') meta.step = raw.step
  if (Array.isArray(raw.badges)) {
    meta.badges = raw.badges.map((b: { text?: unknown; type?: unknown }) => ({
      text: String(b?.text ?? ''),
      type: String(b?.type ?? 'info'),
    }))
  }
  return meta
}

function cloneSafe(val: unknown): unknown {
  if (val === undefined || typeof val === 'function' || typeof val === 'symbol') return undefined
  try {
    return JSON.parse(JSON.stringify(val))
  } catch {
    return String(val)
  }
}

export function serializeSchema(schema: Schema | unknown, seen = new WeakSet<object>()): SerializedSchema {
  if (!schema || typeof schema !== 'function' && typeof schema !== 'object') {
    return { type: 'any', meta: {} }
  }
  const s = schema as Schema
  if (seen.has(s as unknown as object)) {
    return { type: s.type || 'any', meta: serializeMeta(s.meta as Record<string, unknown>) }
  }
  seen.add(s as unknown as object)

  const out: SerializedSchema = {
    type: s.type || 'any',
    meta: serializeMeta(s.meta as Record<string, unknown>),
  }

  if (s.dict && typeof s.dict === 'object') {
    out.dict = {}
    for (const [key, child] of Object.entries(s.dict)) {
      out.dict[key] = serializeSchema(child, seen)
    }
  }
  if (s.inner) {
    out.inner = serializeSchema(s.inner, seen)
  }
  if (Array.isArray(s.list)) {
    out.list = s.list.map((child) => serializeSchema(child, seen))
  }
  if ('value' in s && s.value !== undefined) {
    out.value = cloneSafe(s.value)
  }
  return out
}

export function extractSchemaDefaults(schema: SerializedSchema | undefined): Record<string, unknown> {
  if (!schema) return {}
  if (schema.type === 'object' && schema.dict) {
    const result: Record<string, unknown> = {}
    for (const [key, prop] of Object.entries(schema.dict)) {
      if (prop.meta.default !== undefined) {
        result[key] = cloneSafe(prop.meta.default)
      } else if (prop.type === 'object') {
        result[key] = extractSchemaDefaults(prop)
      } else if (prop.type === 'array') {
        result[key] = []
      } else if (prop.type === 'boolean') {
        result[key] = false
      }
    }
    return result
  }
  return {}
}
