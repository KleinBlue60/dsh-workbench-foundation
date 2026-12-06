import type {
  ColumnRun,
  CompareSession,
  CompareTurn,
  CompareVerdict,
  DiffLine,
  FailureCategory,
  RunMetrics,
  StructureCheckResult,
  StructuredOutputConfig,
  TextDiffResult,
  TimelineStep,
  ToolNameStat,
} from './types.js'

export const EMPTY_FAILURE_BREAKDOWN = (): Record<FailureCategory, number> => ({
  none: 0,
  schema_error: 0,
  permission_denied: 0,
  timeout: 0,
  repeat_loop: 0,
  exec_error: 0,
  provider_error: 0,
  aborted: 0,
})

export function createEmptyMetrics(): RunMetrics {
  return {
    ttftMs: null,
    durationMs: 0,
    tokensPerSec: null,
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    totalTokens: 0,
    stepsCount: 0,
    thinkingChars: 0,
    outputChars: 0,
    toolCallsTotal: 0,
    toolCallsFailed: 0,
    toolFailureRate: 0,
    failureBreakdown: EMPTY_FAILURE_BREAKDOWN(),
    toolStatsByName: [],
  }
}

function indexToCandidateCode(idx: number): string {
  if (idx < 26) return String.fromCharCode(65 + idx)
  const hi = Math.floor(idx / 26)
  const lo = idx % 26
  return `${String.fromCharCode(64 + hi)}${String.fromCharCode(65 + lo)}`
}

export function getBlindCandidateLabel(
  columns: Array<{ id: string }>,
  columnId: string,
  allRuns?: Array<{ columnId: string }>,
): string {
  const idx = columns.findIndex((c) => c.id === columnId)
  if (idx >= 0) {
    return `候选 ${indexToCandidateCode(idx)}`
  }
  if (allRuns?.length) {
    const activeIds = new Set(columns.map((c) => c.id))
    const removedIds: string[] = []
    for (const r of allRuns) {
      if (!activeIds.has(r.columnId) && !removedIds.includes(r.columnId)) {
        removedIds.push(r.columnId)
      }
    }
    const remIdx = removedIds.indexOf(columnId)
    if (remIdx >= 0) {
      return `候选 ${indexToCandidateCode(columns.length + remIdx)} (已移除)`
    }
  }
  return '候选 ? (已移除)'
}

export function dedupeLatestRuns(
  runs: ColumnRun[],
  columnsOrder?: Array<{ id: string }>,
): ColumnRun[] {
  const byTurnCol = new Map<string, ColumnRun>()
  for (const r of runs) {
    byTurnCol.set(`${r.turnId}::${r.columnId}`, r)
  }
  const deduped = [...byTurnCol.values()]
  if (!columnsOrder?.length) return deduped
  const orderMap = new Map<string, number>()
  columnsOrder.forEach((c, idx) => orderMap.set(c.id, idx))
  return deduped.sort((a, b) => {
    if (a.turnId !== b.turnId) return 0
    const ia = orderMap.get(a.columnId) ?? Number.MAX_SAFE_INTEGER
    const ib = orderMap.get(b.columnId) ?? Number.MAX_SAFE_INTEGER
    return ia - ib
  })
}

const ABORTED_ERR_RE =
  /\b(?:aborted|aborterror|operation\s+abort|request\s+abort|user\s+abort|cancell?ed)\b|^abort$/i
const TIMEOUT_ERR_RE =
  /\btimed\s+out\b|\betimedout\b|\bdeadline\s+exceeded\b|\b(?:command|request|execution|run|operation|connection|socket)\s+timeout\b|\btimeout\s+after\b|执行超时|请求超时/i
const PERMISSION_ERR_RE =
  /\bpermission[\s_-]*denied\b|\bread-only\b|\breadonly\s+(?:isolation|mode|sandbox|filesystem)\b|\boutside\s+workspace\b|\bpath\s+traversal\b|\b(?:eacces|eperm)\b|\bnot\s+permitted\b|\brejected\s+by\s+policy\b|\bdisabled\s+by\s+experiment\b/i
const SCHEMA_ERR_RE =
  /\bschema[\s_-]*error\b|\binvalid\s+(?:json\s+)?arguments?\b|\binvalid\s+json\b|\bunexpected\s+token\b|\bmissing\s+required\b|\bvalidation\s+(?:error|failed)\b|\bunknown[\s_-]*tool\b|\btoolnotfounderror\b|\bnot\s+a\s+valid\s+(?:json|object|parameter|argument|tool)\b/i
const PROVIDER_ERR_RE =
  /\brate[\s_-]*limit(?:ed|s)?\b|\btoo\s+many\s+requests\b|\b(?:http|status(?:\s*code)?|error|code)\s*[:=]?\s*(?:401|403|429|502|503|504)\b|^(?:401|403|429)\b\s*(?:unauthorized|forbidden|too\s+many\s+requests)|\b(?:invalid|no|missing)[\s_-]*api[\s_-]*key\b|\bmissing[\s_-]*credential\b|\baccount[\s_-]*sign[\s_-]*in[\s_-]*required\b|\bsign\s+in\s+to\s+deepseek\b|\bunauthorized\b|\bauthentication\s+(?:failed|error|required)\b|\b(?:econnreset|econnrefused|enotfound|enetunreach)\b|\bupstream\s+(?:api|provider)\s+error\b|\bpi_ai_error\b/im
const GENERIC_EXEC_WRAPPER_RE =
  /^(?:command\s+exited\s+with\s+code\s+-?\d+|tool\s+execution\s+failed|run\s+failed)$/i

function matchSpecificFailureText(text: string, allowAbortMatch: boolean): FailureCategory | null {
  if (!text) return null
  if (allowAbortMatch && ABORTED_ERR_RE.test(text)) return 'aborted'
  if (TIMEOUT_ERR_RE.test(text)) return 'timeout'
  if (PERMISSION_ERR_RE.test(text)) return 'permission_denied'
  if (SCHEMA_ERR_RE.test(text)) return 'schema_error'
  if (PROVIDER_ERR_RE.test(text)) return 'provider_error'
  return null
}

export function classifyToolFailure(input: {
  ok: boolean
  toolName?: string
  errorText?: string
  resultText?: string
  exitCode?: number
  isRepeatLoop?: boolean
  aborted?: boolean
}): FailureCategory {
  if (input.ok) return 'none'
  if (input.aborted) return 'aborted'
  if (input.isRepeatLoop) return 'repeat_loop'
  if (input.exitCode === 124) return 'timeout'

  const errText = (input.errorText ?? '').trim()
  const resText = (input.resultText ?? '').trim()

  const fromErr = matchSpecificFailureText(errText, true)
  if (fromErr) return fromErr

  if (!errText || GENERIC_EXEC_WRAPPER_RE.test(errText)) {
    const fromRes = matchSpecificFailureText(resText, false)
    if (fromRes) return fromRes
  }

  return 'exec_error'
}

export function normalizeArgsSignature(toolName: string, argsJson?: string): string {
  const name = toolName.trim().toLowerCase()
  if (!argsJson) return `${name}:`
  try {
    const parsed = JSON.parse(argsJson) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const sorted = Object.keys(parsed as Record<string, unknown>)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = (parsed as Record<string, unknown>)[k]
          return acc
        }, {})
      return `${name}:${JSON.stringify(sorted)}`
    }
    return `${name}:${JSON.stringify(parsed)}`
  } catch {
    return `${name}:${argsJson.trim()}`
  }
}

/**
 * Detects whether the latest tool call forms a repeat loop:
 * either 3+ consecutive identical (toolName, normalizedArgs) calls,
 * or 4+ identical calls within the same run.
 */
export function detectRepeatToolLoop(
  priorToolSteps: Array<{ toolName?: string; argsJson?: string }>,
  currentToolName: string,
  currentArgsJson?: string,
): boolean {
  const sig = normalizeArgsSignature(currentToolName, currentArgsJson)
  let totalMatches = 0
  let trailingMatches = 0
  let streakBroken = false

  for (let i = priorToolSteps.length - 1; i >= 0; i -= 1) {
    const step = priorToolSteps[i]
    if (!step?.toolName) continue
    const prevSig = normalizeArgsSignature(step.toolName, step.argsJson)
    if (prevSig === sig) {
      totalMatches += 1
      if (!streakBroken) trailingMatches += 1
    } else {
      streakBroken = true
    }
  }

  return trailingMatches >= 2 || totalMatches >= 3
}

export function computeRunMetrics(input: {
  startedAt: number
  finishedAt?: number
  firstTokenAt?: number | null
  inputTokens: number
  outputTokens: number
  reasoningTokens: number
  cacheReadTokens: number
  totalTokens?: number
  thinkingChars: number
  outputChars: number
  steps: TimelineStep[]
  structureCheck?: StructureCheckResult
}): RunMetrics {
  const breakdown = EMPTY_FAILURE_BREAKDOWN()
  const byTool = new Map<string, { total: number; failed: number; totalDuration: number }>()

  let toolCallsTotal = 0
  let toolCallsFailed = 0

  for (const step of input.steps) {
    if (step.kind !== 'tool_call') continue
    toolCallsTotal += 1
    const toolKey = step.toolName || 'unknown'
    const bucket = byTool.get(toolKey) ?? { total: 0, failed: 0, totalDuration: 0 }
    bucket.total += 1
    bucket.totalDuration += Math.max(0, step.durationMs || 0)
    if (!step.ok) {
      toolCallsFailed += 1
      bucket.failed += 1
      const cat = step.failureCategory === 'none' ? 'exec_error' : step.failureCategory
      breakdown[cat] = (breakdown[cat] ?? 0) + 1
    }
    byTool.set(toolKey, bucket)
  }

  const endTs = input.finishedAt ?? Date.now()
  const durationMs = Math.max(0, endTs - input.startedAt)
  const ttftMs =
    typeof input.firstTokenAt === 'number' && input.firstTokenAt >= input.startedAt
      ? input.firstTokenAt - input.startedAt
      : null

  // outputTokens is normalized across adapters to ALREADY include reasoningTokens
  const effectiveOut = Math.max(input.outputTokens, input.reasoningTokens)
  const tokensPerSec =
    durationMs > 50 && effectiveOut > 0
      ? Number(((effectiveOut * 1000) / durationMs).toFixed(1))
      : null

  const toolFailureRate =
    toolCallsTotal > 0 ? Number(((toolCallsFailed / toolCallsTotal) * 100).toFixed(1)) : 0

  const toolStatsByName: ToolNameStat[] = [...byTool.entries()]
    .map(([toolName, stat]) => ({
      toolName,
      total: stat.total,
      failed: stat.failed,
      failureRate: stat.total > 0 ? Number(((stat.failed / stat.total) * 100).toFixed(1)) : 0,
      avgDurationMs: stat.total > 0 ? Math.round(stat.totalDuration / stat.total) : 0,
    }))
    .sort((a, b) => b.total - a.total || b.failed - a.failed)

  const resolvedTotalTokens =
    typeof input.totalTokens === 'number' && input.totalTokens > 0
      ? input.totalTokens
      : input.inputTokens + effectiveOut

  return {
    ttftMs,
    durationMs,
    tokensPerSec,
    inputTokens: input.inputTokens,
    outputTokens: effectiveOut,
    reasoningTokens: input.reasoningTokens,
    cacheReadTokens: input.cacheReadTokens,
    totalTokens: resolvedTotalTokens,
    stepsCount: input.steps.length,
    thinkingChars: input.thinkingChars,
    outputChars: input.outputChars,
    toolCallsTotal,
    toolCallsFailed,
    toolFailureRate,
    failureBreakdown: breakdown,
    toolStatsByName,
    ...(input.structureCheck ? { structureCheck: input.structureCheck } : {}),
  }
}

export function computeLineDiff(
  leftText: string,
  rightText: string,
  leftLabel = 'Left',
  rightLabel = 'Right',
): TextDiffResult {
  const a = leftText.replace(/\r\n/g, '\n').split('\n')
  const b = rightText.replace(/\r\n/g, '\n').split('\n')

  // Guard LCS matrix size for huge outputs
  const maxLines = 1500
  const leftLines = a.length > maxLines ? a.slice(0, maxLines) : a
  const rightLines = b.length > maxLines ? b.slice(0, maxLines) : b

  const n = leftLines.length
  const m = rightLines.length
  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1))

  for (let i = n - 1; i >= 0; i -= 1) {
    const row = dp[i]!
    const nextRow = dp[i + 1]!
    const li = leftLines[i]
    for (let j = m - 1; j >= 0; j -= 1) {
      if (li === rightLines[j]) {
        row[j] = nextRow[j + 1]! + 1
      } else {
        row[j] = Math.max(nextRow[j]!, row[j + 1]!)
      }
    }
  }

  const lines: DiffLine[] = []
  let i = 0
  let j = 0
  let additions = 0
  let deletions = 0
  let unchanged = 0

  while (i < n && j < m) {
    if (leftLines[i] === rightLines[j]) {
      lines.push({
        type: 'context',
        leftLine: i + 1,
        rightLine: j + 1,
        text: leftLines[i]!,
      })
      unchanged += 1
      i += 1
      j += 1
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      lines.push({
        type: 'del',
        leftLine: i + 1,
        text: leftLines[i]!,
      })
      deletions += 1
      i += 1
    } else {
      lines.push({
        type: 'add',
        rightLine: j + 1,
        text: rightLines[j]!,
      })
      additions += 1
      j += 1
    }
  }

  while (i < n) {
    lines.push({ type: 'del', leftLine: i + 1, text: leftLines[i]! })
    deletions += 1
    i += 1
  }
  while (j < m) {
    lines.push({ type: 'add', rightLine: j + 1, text: rightLines[j]! })
    additions += 1
    j += 1
  }

  return {
    leftLabel,
    rightLabel,
    additions,
    deletions,
    unchanged,
    lines,
  }
}

export function buildStructuredOutputInstruction(cfg: StructuredOutputConfig): string {
  if (!cfg.enabled) return ''

  if (cfg.mode === 'json-object') {
    return [
      '[Structured Output Requirement]',
      'Return ONLY a single valid JSON object in your final response (no prose outside JSON).',
    ].join('\n')
  }

  if (cfg.mode === 'json-schema') {
    return [
      '[Structured Output Requirement]',
      'Your final response MUST be a single valid JSON document strictly conforming to the JSON Schema below (no markdown prose outside the JSON):',
      cfg.jsonSchema.trim(),
    ].join('\n')
  }

  return [
    '[Structured Output Requirement]',
    'Format your final response using the exact Markdown section headings specified below:',
    cfg.markdownTemplate.trim(),
  ].join('\n')
}

function extractTrailingBalancedJson(text: string): string | null {
  for (let end = text.length - 1; end >= 0; end -= 1) {
    const closeCh = text[end]
    if (closeCh !== '}' && closeCh !== ']') continue
    const openCh = closeCh === '}' ? '{' : '['
    let pos = text.lastIndexOf(openCh, end - 1)
    let tries = 0
    while (pos >= 0 && tries < 24) {
      const slice = text.slice(pos, end + 1)
      try {
        JSON.parse(slice)
        return slice
      } catch {
        pos = text.lastIndexOf(openCh, pos - 1)
        tries += 1
      }
    }
    break
  }
  return null
}

function extractFencedBlocks(text: string): Array<{ lang: string; content: string }> {
  const lines = text.replace(/\r\n/g, '\n').split('\n')
  const blocks: Array<{ lang: string; content: string }> = []
  let activeChar: string | null = null
  let activeLen = 0
  let activeLang = ''
  let buf: string[] = []

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!activeChar) {
      const openMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(trimmed)
      if (openMatch) {
        const marker = openMatch[1]!
        const info = openMatch[2]!.trim()
        // CommonMark: backtick fence info string cannot contain backticks on the opening line
        if (marker[0] === '`' && info.includes('`')) continue
        activeChar = marker[0]!
        activeLen = marker.length
        activeLang = (info.split(/\s+/)[0] || '').toLowerCase()
        buf = []
      }
      continue
    }

    const closeRe = new RegExp(`^\\${activeChar}{${activeLen},}\\s*$`)
    if (closeRe.test(trimmed)) {
      blocks.push({ lang: activeLang, content: buf.join('\n').trim() })
      activeChar = null
      activeLen = 0
      activeLang = ''
      buf = []
    } else {
      buf.push(rawLine)
    }
  }
  return blocks
}

const JSON_FENCE_LANGS = new Set(['', 'json', 'jsonc', 'json5', 'application/json'])

function extractJsonCandidate(raw: string): { parsed?: unknown; parseError?: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { parseError: '输出为空，无法解析 JSON' }

  // 1. Fast path: entire output is already pure JSON
  try {
    return { parsed: JSON.parse(trimmed) }
  } catch {
    // Fall through to multi-block / trailing extraction
  }

  const candidates: string[] = []
  const pushUnique = (s?: string | null) => {
    const clean = s?.trim()
    if (clean && !candidates.includes(clean)) candidates.push(clean)
  }

  // 2. Prefer the LAST valid fenced JSON block in reverse document order:
  //    json/jsonc and untagged fences share top priority in reverse positional order;
  //    explicitly non-JSON language fences (e.g. bash/ts) are tried only after.
  const fencedBlocks = extractFencedBlocks(trimmed)
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const b = fencedBlocks[i]!
    if (JSON_FENCE_LANGS.has(b.lang)) {
      pushUnique(b.content)
    }
  }
  for (let i = fencedBlocks.length - 1; i >= 0; i -= 1) {
    const b = fencedBlocks[i]!
    if (!JSON_FENCE_LANGS.has(b.lang)) {
      pushUnique(b.content)
    }
  }
  // Single-line ```json {...}``` fallback
  const inlineJsonFences = [...trimmed.matchAll(/```(?:json|jsonc)?\s*(\{[\s\S]*?\}|\[[\s\S]*?\])\s*```/gi)]
  for (let i = inlineJsonFences.length - 1; i >= 0; i -= 1) {
    pushUnique(inlineJsonFences[i]?.[1])
  }

  // 3. Trailing balanced JSON object/array & final paragraph
  pushUnique(extractTrailingBalancedJson(trimmed))

  const paragraphs = trimmed
    .split(/\r?\n\r?\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
  if (paragraphs.length > 1) {
    pushUnique(paragraphs[paragraphs.length - 1]!)
  }

  const firstBrace = trimmed.indexOf('{')
  const lastBrace = trimmed.lastIndexOf('}')
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    pushUnique(trimmed.slice(firstBrace, lastBrace + 1))
  }

  const firstBracket = trimmed.indexOf('[')
  const lastBracket = trimmed.lastIndexOf(']')
  if (firstBracket >= 0 && lastBracket > firstBracket) {
    pushUnique(trimmed.slice(firstBracket, lastBracket + 1))
  }

  let lastErr = '无效的 JSON 格式'
  for (const cand of candidates) {
    try {
      return { parsed: JSON.parse(cand) }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err)
    }
  }
  return { parseError: `JSON 解析失败: ${lastErr}` }
}

function matchesSingleJsonType(value: unknown, expectedType: string): boolean {
  return (
    (expectedType === 'object' && value !== null && typeof value === 'object' && !Array.isArray(value)) ||
    (expectedType === 'array' && Array.isArray(value)) ||
    (expectedType === 'string' && typeof value === 'string') ||
    (expectedType === 'number' && typeof value === 'number' && Number.isFinite(value)) ||
    (expectedType === 'integer' && typeof value === 'number' && Number.isInteger(value)) ||
    (expectedType === 'boolean' && typeof value === 'boolean') ||
    (expectedType === 'null' && value === null)
  )
}

function validateSchemaNode(value: unknown, schema: Record<string, any>, path: string, errors: string[]) {
  if (!schema || typeof schema !== 'object') return

  if (schema.nullable === true && value === null) {
    return
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const matched = schema.anyOf.some((branch: Record<string, any>) => {
      const branchErrors: string[] = []
      validateSchemaNode(value, branch, path, branchErrors)
      return branchErrors.length === 0
    })
    if (!matched) {
      errors.push(`${path}: 不满足 anyOf 任一分支约束`)
      return
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const matchedCount = schema.oneOf.filter((branch: Record<string, any>) => {
      const branchErrors: string[] = []
      validateSchemaNode(value, branch, path, branchErrors)
      return branchErrors.length === 0
    }).length
    if (matchedCount !== 1) {
      errors.push(`${path}: 必须恰好满足 oneOf 的一个分支约束`)
      return
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: 值必须为 [${schema.enum.join(', ')}] 之一`)
    return
  }

  const expectedType = schema.type
  if (typeof expectedType === 'string') {
    if (!matchesSingleJsonType(value, expectedType)) {
      errors.push(`${path}: 类型应为 ${expectedType}`)
      return
    }
  } else if (Array.isArray(expectedType) && expectedType.length > 0) {
    const okAny = expectedType.some((t) => typeof t === 'string' && matchesSingleJsonType(value, t))
    if (!okAny) {
      errors.push(`${path}: 类型应为 [${expectedType.join(' | ')}]`)
      return
    }
    if (value === null) return
  }

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (!(String(reqKey) in obj)) {
          errors.push(`${path}: 缺少必填字段 "${reqKey}"`)
        }
      }
    }
    const reqSet = new Set(Array.isArray(schema.required) ? schema.required.map(String) : [])
    if (schema.properties && typeof schema.properties === 'object') {
      for (const [k, propSchema] of Object.entries<any>(schema.properties)) {
        if (k in obj) {
          if (obj[k] === null && !reqSet.has(k)) continue
          validateSchemaNode(obj[k], propSchema, `${path}.${k}`, errors)
        }
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(obj)) {
          if (!(k in schema.properties)) {
            errors.push(`${path}: 不允许存在未定义字段 "${k}"`)
          }
        }
      }
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.slice(0, 50).forEach((item, idx) => {
      validateSchemaNode(item, schema.items, `${path}[${idx}]`, errors)
    })
  }
}

function normalizeMarkdownHeadingKey(rawLine: string): { level: number; key: string } | null {
  const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(rawLine.trim())
  if (!match) return null
  const hashes = match[1]!
  const cleanTitle = match[2]!
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[:：]\s*$/, '')
    .trim()
    .toLowerCase()
  if (!cleanTitle) return null
  return {
    level: hashes.length,
    key: `${hashes} ${cleanTitle}`,
  }
}

export function validateStructuredOutput(
  outputText: string,
  cfg: StructuredOutputConfig,
): StructureCheckResult {
  if (!cfg.enabled || !cfg.validateOutput) {
    return { checked: false, mode: cfg.mode, valid: true, errors: [] }
  }

  if (cfg.mode === 'markdown-template') {
    const requiredHeadings = cfg.markdownTemplate
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => /^#{1,6}\s+/.test(l))

    const rawLines = outputText.replace(/\r\n/g, '\n').split('\n')
    const parsedHeadings: Array<{ lineIdx: number; level: number; key: string }> = []
    const lineState: Array<'prose' | 'fence-delim' | 'fence-body'> = new Array(rawLines.length).fill(
      'prose',
    )
    let activeFenceChar: string | null = null
    let activeFenceLen = 0

    for (let idx = 0; idx < rawLines.length; idx += 1) {
      const trimmed = rawLines[idx]!.trim()
      if (!activeFenceChar) {
        const openMatch = /^(`{3,}|~{3,})([^\n]*)$/.exec(trimmed)
        if (openMatch && !(openMatch[1]![0] === '`' && openMatch[2]!.includes('`'))) {
          activeFenceChar = openMatch[1]![0]!
          activeFenceLen = openMatch[1]!.length
          lineState[idx] = 'fence-delim'
          continue
        }
      } else {
        const closeRe = new RegExp(`^\\${activeFenceChar}{${activeFenceLen},}\\s*$`)
        if (closeRe.test(trimmed)) {
          activeFenceChar = null
          activeFenceLen = 0
          lineState[idx] = 'fence-delim'
        } else {
          lineState[idx] = 'fence-body'
        }
        continue
      }

      const parsed = normalizeMarkdownHeadingKey(trimmed)
      if (parsed) {
        parsedHeadings.push({ lineIdx: idx, level: parsed.level, key: parsed.key })
      }
    }

    const requiredKeys = new Set(
      requiredHeadings
        .map((h) => normalizeMarkdownHeadingKey(h)?.key)
        .filter((k): k is string => Boolean(k)),
    )

    const errors: string[] = []
    for (const h of requiredHeadings) {
      const req = normalizeMarkdownHeadingKey(h)
      if (!req) continue
      const matches = parsedHeadings.filter((ph) => ph.key === req.key)
      if (!matches.length) {
        errors.push(`缺少必需分段标题: "${h}"`)
        continue
      }
      const hasNonEmptyBody = matches.some((matched) => {
        const nextBoundary = parsedHeadings.find(
          (ph) =>
            ph.lineIdx > matched.lineIdx &&
            (ph.level <= matched.level ||
              (requiredKeys.has(ph.key) && ph.level === matched.level)),
        )
        const endIdx = nextBoundary ? nextBoundary.lineIdx : rawLines.length
        for (let k = matched.lineIdx + 1; k < endIdx; k += 1) {
          const line = rawLines[k]!.trim()
          if (!line) continue
          const st = lineState[k]
          if (st === 'fence-delim') continue
          if (st === 'fence-body') return true
          if (!/^[-*_]{3,}$/.test(line) && !normalizeMarkdownHeadingKey(line)) {
            return true
          }
        }
        return false
      })
      if (!hasNonEmptyBody) {
        errors.push(`分段内容为空: "${h}"`)
      }
    }
    return {
      checked: true,
      mode: cfg.mode,
      valid: errors.length === 0,
      errors,
    }
  }

  const { parsed, parseError } = extractJsonCandidate(outputText)
  if (parseError) {
    return {
      checked: true,
      mode: cfg.mode,
      valid: false,
      errors: [parseError],
    }
  }

  if (cfg.mode === 'json-object') {
    const isObj = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    return {
      checked: true,
      mode: cfg.mode,
      valid: isObj,
      errors: isObj ? [] : ['根节点必须为 JSON Object'],
      parsedPreview: JSON.stringify(parsed, null, 2).slice(0, 600),
    }
  }

  // json-schema mode
  let schemaObj: Record<string, any>
  try {
    schemaObj = JSON.parse(cfg.jsonSchema) as Record<string, any>
  } catch (err) {
    return {
      checked: true,
      mode: cfg.mode,
      valid: false,
      errors: [`配置中的 JSON Schema 本身无效: ${err instanceof Error ? err.message : String(err)}`],
    }
  }

  const errors: string[] = []
  validateSchemaNode(parsed, schemaObj, '$', errors)
  return {
    checked: true,
    mode: cfg.mode,
    valid: errors.length === 0,
    errors,
    parsedPreview: JSON.stringify(parsed, null, 2).slice(0, 600),
  }
}

export function buildMemoryCommitDraft(input: {
  session: CompareSession
  turn?: CompareTurn
  runs: ColumnRun[]
  allSessionRuns?: ColumnRun[]
  verdict?: CompareVerdict
}): { kind: 'decision' | 'pitfall' | 'verified'; title: string; content: string; tags: string[] } {
  const { session, turn, verdict } = input
  const latestRuns = dedupeLatestRuns(input.runs, session.columns)
  const refRuns = input.allSessionRuns ?? input.runs
  const isBlind = Boolean(session.blindMode)

  const colTitle = (r: ColumnRun) =>
    isBlind ? getBlindCandidateLabel(session.columns, r.columnId, refRuns) : r.columnLabel
  const modelTitle = (r: ColumnRun) =>
    isBlind ? getBlindCandidateLabel(session.columns, r.columnId, refRuns) : r.modelId
  const providerModelTitle = (r: ColumnRun) =>
    isBlind ? '[盲测隐藏]' : `${r.providerId}/${r.modelId}`

  const winner = verdict?.winnerColumnId
    ? latestRuns.find((r) => r.columnId === verdict.winnerColumnId)
    : undefined

  const highFailureRuns = latestRuns.filter(
    (r) => r.metrics.toolFailureRate >= 25 || r.status === 'failed',
  )
  const kind: 'decision' | 'pitfall' | 'verified' = winner
    ? 'decision'
    : highFailureRuns.length > 0
      ? 'pitfall'
      : 'verified'

  const promptPreview = turn?.prompt
    ? turn.prompt.replace(/\s+/g, ' ').slice(0, 60)
    : session.title

  const title = winner
    ? `Harness ${isBlind ? '盲测' : ''}对比优选: ${modelTitle(winner)} (${session.defaultEngine})`
    : highFailureRuns.length > 0
      ? `Harness ${isBlind ? '盲测' : ''}工具踩坑: ${highFailureRuns.map((r) => modelTitle(r)).join(', ')}`
      : `Harness ${isBlind ? '盲测' : ''}对比记录: ${promptPreview}`

  const exp = session.experiment
  const enabledTools = exp
    ? exp.tools.enabled
      ? Object.entries(exp.tools)
          .filter(([k, v]) => k !== 'enabled' && v)
          .map(([k]) => k)
          .join(', ') || '无'
      : '全部禁用（纯对话）'
    : '默认全开'

  const lines: string[] = [
    `## 对比场景`,
    `- **会话**: ${session.title}`,
    `- **引擎 / 隔离**: ${session.defaultEngine} / ${session.isolationMode}`,
    `- **记忆注入**: ${session.memoryEnabled ? '开启' : '关闭'}`,
    `- **实验控制**: 工具层 [${enabledTools}] | 结构输出 [${exp?.structuredOutput.enabled ? exp.structuredOutput.mode : '关闭'}] | 公平锁定 [${exp?.fairness.lockUniformParams ? '开' : '关'}]`,
    turn ? `- **测试任务**: ${turn.prompt.slice(0, 400)}` : '',
    '',
    `## 多模型多维遥测结果`,
    `| 栏位 | 模型 | 状态 | 耗时 | 工具调用 (失败率) | 结构合规 | Token | 评分 |`,
    `| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |`,
  ].filter(Boolean)

  for (const r of latestRuns) {
    const rating = verdict?.ratings?.[r.columnId]
    const failSummary = Object.entries(r.metrics.failureBreakdown)
      .filter(([, count]) => count > 0)
      .map(([cat, count]) => `${cat}:${count}`)
      .join(', ')
    const structText = r.metrics.structureCheck?.checked
      ? r.metrics.structureCheck.valid
        ? '合规 ✓'
        : `违约 (${r.metrics.structureCheck.errors[0] ?? ''})`
      : '-'
    lines.push(
      `| ${colTitle(r)} | ${providerModelTitle(r)} | ${r.status} | ${(r.metrics.durationMs / 1000).toFixed(2)}s | ${r.metrics.toolCallsTotal} (失败 ${r.metrics.toolCallsFailed}, ${r.metrics.toolFailureRate}%${failSummary ? ` · ${failSummary}` : ''}) | ${structText} | ${r.metrics.totalTokens} | ${rating ? `${rating}/5` : '-'} |`,
    )
  }

  if (winner) {
    lines.push(
      '',
      `## 人工裁决优选`,
      `- **胜出**: ${colTitle(winner)} (${providerModelTitle(winner)})`,
    )
  }
  if (verdict?.notes?.trim()) {
    lines.push('', `## 结论备注`, verdict.notes.trim())
  }

  return {
    kind,
    title,
    content: lines.join('\n'),
    tags: ['harness-compare', session.defaultEngine, ...session.tags].slice(0, 8),
  }
}
