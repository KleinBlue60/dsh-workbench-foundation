import type { StructuredOutputConfig } from '../types.js'

export function tryParseJsonSchema(cfg: StructuredOutputConfig): Record<string, any> | undefined {
  if (cfg.mode !== 'json-schema') return undefined
  try {
    const parsed = JSON.parse(cfg.jsonSchema)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, any>)
      : undefined
  } catch {
    return undefined
  }
}

function makeNullableForOpenAiStrict(propSchema: Record<string, any>): Record<string, any> {
  if (!propSchema || typeof propSchema !== 'object') return propSchema
  if (Array.isArray(propSchema.anyOf)) {
    const hasNull = propSchema.anyOf.some((b: any) => b && b.type === 'null')
    return hasNull ? propSchema : { ...propSchema, anyOf: [...propSchema.anyOf, { type: 'null' }] }
  }
  if (typeof propSchema.type === 'string' && !Array.isArray(propSchema.enum)) {
    if (propSchema.type === 'null') return propSchema
    return { ...propSchema, type: [propSchema.type, 'null'] }
  }
  if (Array.isArray(propSchema.type) && !Array.isArray(propSchema.enum)) {
    return propSchema.type.includes('null')
      ? propSchema
      : { ...propSchema, type: [...propSchema.type, 'null'] }
  }
  return { anyOf: [propSchema, { type: 'null' }] }
}

/**
 * Normalizes a JSON Schema into OpenAI `strict: true` grammar subset:
 * - Every object sets `additionalProperties: false`
 * - Every key in `properties` appears in `required` (optional properties become nullable)
 */
export function toOpenAiStrictSchema(schema: Record<string, any>): Record<string, any> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const out: Record<string, any> = { ...schema }

  if (Array.isArray(out.anyOf)) {
    out.anyOf = out.anyOf.map((b: any) =>
      b && typeof b === 'object' ? toOpenAiStrictSchema(b) : b,
    )
  }
  if (Array.isArray(out.oneOf)) {
    out.oneOf = out.oneOf.map((b: any) =>
      b && typeof b === 'object' ? toOpenAiStrictSchema(b) : b,
    )
  }
  if (Array.isArray(out.allOf)) {
    out.allOf = out.allOf.map((b: any) =>
      b && typeof b === 'object' ? toOpenAiStrictSchema(b) : b,
    )
  }
  if (out.$defs && typeof out.$defs === 'object' && !Array.isArray(out.$defs)) {
    const nextDefs: Record<string, any> = {}
    for (const [dk, dv] of Object.entries<any>(out.$defs)) {
      nextDefs[dk] = dv && typeof dv === 'object' ? toOpenAiStrictSchema(dv) : dv
    }
    out.$defs = nextDefs
  }
  if (out.definitions && typeof out.definitions === 'object' && !Array.isArray(out.definitions)) {
    const nextDefs: Record<string, any> = {}
    for (const [dk, dv] of Object.entries<any>(out.definitions)) {
      nextDefs[dk] = dv && typeof dv === 'object' ? toOpenAiStrictSchema(dv) : dv
    }
    out.definitions = nextDefs
  }
  if (out.items && typeof out.items === 'object' && !Array.isArray(out.items)) {
    out.items = toOpenAiStrictSchema(out.items)
  }

  const isObjectSchema =
    out.type === 'object' ||
    (Array.isArray(out.type) && out.type.includes('object')) ||
    (out.properties && typeof out.properties === 'object')

  if (isObjectSchema) {
    const rawProps =
      out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)
        ? (out.properties as Record<string, any>)
        : {}
    const origReq = new Set(Array.isArray(out.required) ? out.required.map(String) : [])
    const nextProps: Record<string, any> = {}
    const allKeys = Object.keys(rawProps)
    for (const k of allKeys) {
      const normalizedChild = toOpenAiStrictSchema(rawProps[k])
      nextProps[k] = origReq.has(k) ? normalizedChild : makeNullableForOpenAiStrict(normalizedChild)
    }
    out.properties = nextProps
    out.required = allKeys
    out.additionalProperties = false
  }

  return out
}

const GEMINI_STRIP_SCHEMA_KEYS = new Set([
  'additionalProperties',
  '$schema',
  '$id',
  '$defs',
  'definitions',
  'strict',
  'default',
  'examples',
])

/**
 * Normalizes a JSON Schema into Google Gemini `responseSchema` subset:
 * - Resolves local `#/$defs/...` and `#/definitions/...` `$ref` targets inline
 * - Strips unsupported keywords (`additionalProperties`, `$schema`, `$defs`, etc.)
 * - Converts union `[T, "null"]` types into `{ type: T, nullable: true }`
 */
export function toGeminiResponseSchema(
  schema: Record<string, any>,
  rootDefs?: Record<string, any>,
  seenRefs?: Set<string>,
): Record<string, any> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema
  const defs: Record<string, any> = {
    ...(rootDefs ?? {}),
    ...(schema.$defs && typeof schema.$defs === 'object' ? schema.$defs : {}),
    ...(schema.definitions && typeof schema.definitions === 'object' ? schema.definitions : {}),
  }
  const seen = seenRefs ?? new Set<string>()

  if (typeof schema.$ref === 'string') {
    const refStr = schema.$ref.trim()
    const match = /^#\/(?:\$defs|definitions)\/([^/]+)$/.exec(refStr)
    const defName = match ? decodeURIComponent(match[1]!) : undefined
    if (defName && defs[defName] && typeof defs[defName] === 'object' && !seen.has(refStr)) {
      const nextSeen = new Set(seen)
      nextSeen.add(refStr)
      return toGeminiResponseSchema(defs[defName], defs, nextSeen)
    }
    return { type: 'object' }
  }

  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(schema)) {
    if (GEMINI_STRIP_SCHEMA_KEYS.has(k) || k === '$ref') continue
    out[k] = v
  }

  if (Array.isArray(out.type)) {
    const nonNull = out.type.filter((t: unknown) => t !== 'null')
    if (out.type.includes('null')) {
      out.nullable = true
    }
    out.type = nonNull[0] ?? 'string'
  }

  if (out.properties && typeof out.properties === 'object' && !Array.isArray(out.properties)) {
    const nextProps: Record<string, any> = {}
    for (const [k, prop] of Object.entries<any>(out.properties)) {
      nextProps[k] = toGeminiResponseSchema(prop, defs, seen)
    }
    out.properties = nextProps
    if (Array.isArray(out.required)) {
      out.required = out.required.filter((rk: unknown) => typeof rk === 'string' && rk in nextProps)
    }
  }

  if (out.items && typeof out.items === 'object' && !Array.isArray(out.items)) {
    out.items = toGeminiResponseSchema(out.items, defs, seen)
  }

  if (Array.isArray(out.anyOf)) {
    const nonNullBranches = out.anyOf.filter((b: any) => !(b && b.type === 'null'))
    const hadNull = nonNullBranches.length !== out.anyOf.length
    if (hadNull && nonNullBranches.length === 1 && typeof nonNullBranches[0] === 'object') {
      const merged = toGeminiResponseSchema(nonNullBranches[0], defs, seen)
      merged.nullable = true
      delete out.anyOf
      Object.assign(out, merged)
    } else {
      out.anyOf = out.anyOf.map((b: any) =>
        b && typeof b === 'object' ? toGeminiResponseSchema(b, defs, seen) : b,
      )
    }
  }

  return out
}
