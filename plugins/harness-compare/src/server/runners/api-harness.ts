import {
  closeSync,
  type Dirent,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { readdir as readdirAsync, readFile as readFileAsync, stat as statAsync } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { commandExists, killProcessTree } from '@workbench/kernel'
import { safeJoin } from '../isolation.js'
import { buildStructuredOutputInstruction } from '../telemetry.js'
import type { ModelDescriptor, ProviderProfile, StructuredOutputConfig, ToolLayerConfig } from '../types.js'
import { spawnSafeShell } from './proc-spawn.js'
import type {
  CompareHarnessRunner,
  RunnerEventHooks,
  RunnerExecuteInput,
  RunnerExecuteResult,
} from './types.js'

interface ToolDef {
  name: string
  description: string
  parameters: Record<string, any>
}

interface PendingToolCall {
  callId: string
  name: string
  argsText: string
  thoughtSignature?: string
}

interface TurnModelResponse {
  thinkingText: string
  thinkingSignature?: string
  text: string
  textSignature?: string
  toolCalls: PendingToolCall[]
  usage?: {
    inputTokens?: number
    outputTokens?: number
    reasoningTokens?: number
    cacheReadTokens?: number
    totalTokens?: number
  }
}

interface ImageAttachment {
  mimeType: string
  dataUrl: string
}

interface LoopMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  thinkingText?: string
  thinkingSignature?: string
  textSignature?: string
  images?: ImageAttachment[]
  toolCalls?: PendingToolCall[]
  toolCallId?: string
  toolName?: string
}

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024
const LARGE_FILE_SLICE_BYTES = 64 * 1024

function readBoundedUtf8File(filePath: string): { text: string; byteTruncated: boolean } {
  const st = statSync(filePath)
  if (st.size <= MAX_READ_FILE_BYTES) {
    return { text: readFileSync(filePath, 'utf8'), byteTruncated: false }
  }
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.alloc(LARGE_FILE_SLICE_BYTES)
    const bytesRead = readSync(fd, buf, 0, LARGE_FILE_SLICE_BYTES, 0)
    return {
      text: buf.subarray(0, bytesRead).toString('utf8'),
      byteTruncated: true,
    }
  } finally {
    closeSync(fd)
  }
}

function parseDataUrl(dataUrl: string, fallbackMime = 'image/png'): { mediaType: string; base64: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl.trim())
  if (!match) return null
  return {
    mediaType: match[1] || fallbackMime,
    base64: match[2]!,
  }
}

function resolveApiKey(provider: ProviderProfile): string {
  if (provider.authMode === 'local-secret' && provider.localSecret) {
    return provider.localSecret
  }
  if ((provider.authMode === 'env-var' || provider.authMode === 'dsh-managed') && provider.envVar) {
    return process.env[provider.envVar] ?? ''
  }
  return ''
}

function normalizeBaseUrl(url?: string): string {
  return (url || '').trim().replace(/\/+$/, '')
}

function isToolAllowedByExperiment(toolName: string, cfg: ToolLayerConfig): boolean {
  if (!cfg.enabled) return false
  if (toolName === 'list_dir' || toolName === 'read_file' || toolName === 'write_file') {
    return cfg.fs
  }
  if (toolName === 'search_text') return cfg.search
  if (toolName === 'run_command') return cfg.shell
  if (toolName === 'memory_search' || toolName === 'memory_read_detail') return cfg.mcp
  return true
}

function tryParseJsonSchema(cfg: StructuredOutputConfig): Record<string, any> | undefined {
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

function buildToolDefinitions(toolsCfg: ToolLayerConfig, memoryEnabled: boolean): ToolDef[] {
  if (!toolsCfg.enabled) return []
  const tools: ToolDef[] = []

  if (toolsCfg.fs) {
    tools.push(
      {
        name: 'list_dir',
        description: 'List files and subdirectories in the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative path inside workspace (default ".")' },
          },
        },
      },
      {
        name: 'read_file',
        description: 'Read a text file inside the project workspace.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path inside workspace' },
            startLine: { type: 'number', description: '1-based start line (optional)' },
            endLine: { type: 'number', description: '1-based end line (optional)' },
          },
          required: ['path'],
        },
      },
      {
        name: 'write_file',
        description: 'Create or overwrite a file in the project workspace (blocked in read-only mode).',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'Relative file path' },
            content: { type: 'string', description: 'Full file content' },
          },
          required: ['path', 'content'],
        },
      },
    )
  }

  if (toolsCfg.search) {
    tools.push({
      name: 'search_text',
      description: 'Search for a plain text substring across files in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Substring to search for' },
          path: { type: 'string', description: 'Optional relative directory to limit search' },
        },
        required: ['query'],
      },
    })
  }

  if (toolsCfg.shell) {
    tools.push({
      name: 'run_command',
      description: 'Execute a shell command inside the workspace directory (blocked in read-only mode).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command to execute' },
        },
        required: ['command'],
      },
    })
  }

  if (toolsCfg.mcp && memoryEnabled) {
    tools.push(
      {
        name: 'memory_search',
        description: 'Search shared project memory (lan-memory & live blackboard).',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query keywords' },
          },
          required: ['query'],
        },
      },
      {
        name: 'memory_read_detail',
        description: 'Read full detail of a memory page or curated memory path.',
        parameters: {
          type: 'object',
          properties: {
            ref: { type: 'string', description: 'Memory ref (e.g. mem://page/3 or path)' },
          },
          required: ['ref'],
        },
      },
    )
  }

  return tools
}

export async function executeHarnessTool(
  toolName: string,
  argsText: string,
  input: RunnerExecuteInput,
): Promise<{ ok: boolean; resultText: string; errorText?: string; exitCode?: number }> {
  try {
    if (!isToolAllowedByExperiment(toolName, input.experiment.tools)) {
      return {
        ok: false,
        resultText: '',
        errorText: `Permission denied: tool "${toolName}" disabled by experiment tool-layer switch`,
      }
    }
    let args: Record<string, any>
    try {
      args = argsText.trim() ? (JSON.parse(argsText) as Record<string, any>) : {}
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        return {
          ok: false,
          resultText: '',
          errorText: 'Schema error: tool arguments must be a JSON object',
        }
      }
    } catch (err) {
      return {
        ok: false,
        resultText: '',
        errorText: `Schema error: invalid JSON arguments (${err instanceof Error ? err.message : String(err)})`,
      }
    }

    const rootCwd = input.cwd || process.cwd()

    if (toolName === 'list_dir') {
      const rel = typeof args.path === 'string' && args.path ? args.path : '.'
      const target = safeJoin(rootCwd, rel)
      if (!target) {
        return { ok: false, resultText: '', errorText: 'Permission denied: path outside workspace' }
      }
      if (!existsSync(target)) {
        return { ok: false, resultText: '', errorText: `Directory not found: ${rel}` }
      }
      const st = statSync(target)
      if (!st.isDirectory()) {
        return { ok: false, resultText: '', errorText: `Not a directory: ${rel} (use read_file instead)` }
      }
      const entries = readdirSync(target, { withFileTypes: true })
        .slice(0, 200)
        .map((e) => `${e.isDirectory() ? '[dir] ' : '[file]'} ${e.name}`)
      return { ok: true, resultText: entries.join('\n') || '(empty directory)' }
    }

    if (toolName === 'read_file') {
      if (typeof args.path !== 'string' || !args.path.trim()) {
        return { ok: false, resultText: '', errorText: 'Schema error: missing required "path" string' }
      }
      const target = safeJoin(rootCwd, args.path)
      if (!target) {
        return { ok: false, resultText: '', errorText: 'Permission denied: path outside workspace' }
      }
      if (!existsSync(target) || !statSync(target).isFile()) {
        return { ok: false, resultText: '', errorText: `File not found: ${args.path}` }
      }
      const { text: raw, byteTruncated } = readBoundedUtf8File(target)
      const lines = raw.split(/\r?\n/)
      const start = Math.max(1, Number(args.startLine) || 1)
      const end = Math.min(lines.length, Number(args.endLine) || Math.min(lines.length, start + 299))
      const slice = lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n')
      const suffix = byteTruncated ? '\n... [file > 2MB truncated]' : ''
      return { ok: true, resultText: slice.slice(0, 24000) + suffix }
    }

    if (toolName === 'search_text') {
      if (typeof args.query !== 'string' || !args.query) {
        return { ok: false, resultText: '', errorText: 'Schema error: missing required "query" string' }
      }
      const rel = typeof args.path === 'string' && args.path ? args.path : '.'
      const target = safeJoin(rootCwd, rel)
      if (!target) {
        return { ok: false, resultText: '', errorText: 'Permission denied: path outside workspace' }
      }
      const matches: string[] = []
      let scannedFiles = 0
      const needle = args.query.toLowerCase()
      const walk = async (dir: string): Promise<void> => {
        if (matches.length >= 60 || scannedFiles >= 1500 || input.signal.aborted) return
        let entries: Dirent[]
        try {
          entries = await readdirAsync(dir, { withFileTypes: true })
        } catch {
          return
        }
        for (const entry of entries) {
          if (matches.length >= 60 || scannedFiles >= 1500 || input.signal.aborted) break
          if (
            entry.name === 'node_modules' ||
            entry.name === '.git' ||
            entry.name === 'dist' ||
            entry.name === '.workbench-data'
          ) {
            continue
          }
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            await walk(full)
          } else if (entry.isFile()) {
            scannedFiles += 1
            try {
              const st = await statAsync(full)
              if (st.size > 512 * 1024) continue
              const text = await readFileAsync(full, 'utf8')
              const lines = text.split(/\r?\n/)
              for (let i = 0; i < lines.length; i += 1) {
                if (lines[i]!.toLowerCase().includes(needle)) {
                  matches.push(
                    `${relative(rootCwd, full).replace(/\\/g, '/')}:${i + 1}: ${lines[i]!.trim().slice(0, 160)}`,
                  )
                  if (matches.length >= 60) break
                }
              }
            } catch {
              // Ignore unreadable/binary files
            }
          }
        }
      }
      if (existsSync(target)) {
        const st = await statAsync(target)
        if (st.isFile()) {
          const { text } = readBoundedUtf8File(target)
          const lines = text.split(/\r?\n/)
          for (let i = 0; i < lines.length && matches.length < 60; i += 1) {
            if (lines[i]!.toLowerCase().includes(needle)) {
              matches.push(
                `${relative(rootCwd, target).replace(/\\/g, '/')}:${i + 1}: ${lines[i]!.trim().slice(0, 160)}`,
              )
            }
          }
        } else if (st.isDirectory()) {
          await walk(target)
        }
      }
      return { ok: true, resultText: matches.join('\n') || 'No matches found.' }
    }

    if (toolName === 'write_file') {
      if (input.isolationMode === 'read-only') {
        return {
          ok: false,
          resultText: '',
          errorText: 'Permission denied: read-only isolation mode blocks write_file',
        }
      }
      if (typeof args.path !== 'string' || typeof args.content !== 'string') {
        return { ok: false, resultText: '', errorText: 'Schema error: missing required "path" or "content"' }
      }
      const target = safeJoin(rootCwd, args.path)
      if (!target) {
        return { ok: false, resultText: '', errorText: 'Permission denied: path outside workspace' }
      }
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, args.content, 'utf8')
      return { ok: true, resultText: `Wrote ${args.content.length} chars to ${args.path}` }
    }

    if (toolName === 'run_command') {
      if (input.isolationMode === 'read-only') {
        return {
          ok: false,
          resultText: '',
          errorText: 'Permission denied: read-only isolation mode blocks run_command',
        }
      }
      if (typeof args.command !== 'string' || !args.command.trim()) {
        return { ok: false, resultText: '', errorText: 'Schema error: missing required "command" string' }
      }
      return await new Promise((resolveCmd) => {
        const proc = spawnSafeShell(args.command, {
          cwd: rootCwd,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        let stdout = ''
        let stderr = ''
        let done = false

        const timer = setTimeout(() => {
          if (done) return
          done = true
          killProcessTree(proc)
          resolveCmd({
            ok: false,
            resultText: stdout,
            errorText: 'Command timed out after 30000ms',
            exitCode: 124,
          })
        }, 30000)

        const onAbort = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          killProcessTree(proc)
          resolveCmd({ ok: false, resultText: stdout, errorText: 'Aborted' })
        }
        if (input.signal.aborted) {
          onAbort()
          return
        }
        input.signal.addEventListener('abort', onAbort, { once: true })

        proc.stdout?.setEncoding('utf8')
        proc.stdout?.on('data', (c: string) => {
          if (stdout.length < 16000) stdout += c
        })
        proc.stderr?.setEncoding('utf8')
        proc.stderr?.on('data', (c: string) => {
          if (stderr.length < 8000) stderr += c
        })
        proc.on('error', (err) => {
          if (done) return
          done = true
          clearTimeout(timer)
          input.signal.removeEventListener('abort', onAbort)
          resolveCmd({ ok: false, resultText: stdout, errorText: err.message })
        })
        proc.on('close', (code) => {
          if (done) return
          done = true
          clearTimeout(timer)
          input.signal.removeEventListener('abort', onAbort)
          if (code === 0) {
            resolveCmd({ ok: true, resultText: stdout || stderr || '(exit 0)', exitCode: 0 })
          } else {
            resolveCmd({
              ok: false,
              resultText: stdout,
              errorText: stderr.trim() || `Command exited with code ${code}`,
              exitCode: code ?? 1,
            })
          }
        })
      })
    }

    if (toolName === 'memory_search') {
      if (!input.memoryEnabled || !input.searchMemoryFn) {
        return { ok: false, resultText: '', errorText: 'Permission denied: lan-memory is disabled for this column' }
      }
      if (typeof args.query !== 'string') {
        return { ok: false, resultText: '', errorText: 'Schema error: missing required "query" string' }
      }
      const text = await input.searchMemoryFn(args.query)
      return { ok: true, resultText: text }
    }

    if (toolName === 'memory_read_detail') {
      if (!input.memoryEnabled || !input.readMemoryDetailFn) {
        return { ok: false, resultText: '', errorText: 'Permission denied: lan-memory is disabled for this column' }
      }
      if (typeof args.ref !== 'string' || !args.ref.trim()) {
        return { ok: false, resultText: '', errorText: 'Schema error: missing required "ref" string' }
      }
      const text = await input.readMemoryDetailFn(args.ref)
      return { ok: true, resultText: text }
    }

    return { ok: false, resultText: '', errorText: `Schema error: unknown tool "${toolName}"` }
  } catch (err) {
    return {
      ok: false,
      resultText: '',
      errorText: err instanceof Error ? err.message : String(err),
    }
  }
}

async function* iterateSseLines(body: ReadableStream<Uint8Array>): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []

  const flush = () => {
    if (!dataLines.length) return null
    const evt = { event: currentEvent, data: dataLines.join('\n') }
    currentEvent = undefined
    dataLines = []
    return evt
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '')
      buffer = buffer.slice(idx + 1)
      if (line === '') {
        const evt = flush()
        if (evt) yield evt
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
      idx = buffer.indexOf('\n')
    }
  }
  const rest = flush()
  if (rest) yield rest
}

async function callOpenAiCompletions(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
): Promise<TurnModelResponse> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const apiMessages = messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        // Preserve reasoning_content for DeepSeek Reasoner / reasoning-enabled multi-step tool calls
        ...(m.thinkingText ? { reasoning_content: m.thinkingText } : {}),
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.callId,
          type: 'function',
          function: { name: tc.name, arguments: tc.argsText || '{}' },
        })),
      }
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: m.content,
      }
    }
    if (m.role === 'user' && m.images?.length) {
      return {
        role: 'user',
        content: [
          { type: 'text', text: m.content },
          ...m.images.map((img) => ({
            type: 'image_url',
            image_url: { url: img.dataUrl },
          })),
        ],
      }
    }
    return { role: m.role, content: m.content }
  })

  const body: Record<string, unknown> = {
    model: modelId,
    messages: apiMessages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }))
  }
  const so = input.experiment.structuredOutput
  if (so.enabled && (so.mode === 'json-object' || so.mode === 'json-schema')) {
    const parsedSchema = tryParseJsonSchema(so)
    body.response_format = parsedSchema
      ? {
          type: 'json_schema',
          json_schema: {
            name: 'harness_compare_output',
            strict: true,
            schema: toOpenAiStrictSchema(parsedSchema),
          },
        }
      : { type: 'json_object' }
  }
  if (typeof input.temperature === 'number') body.temperature = input.temperature
  if (input.reasoningEffort && input.reasoningEffort !== 'off') {
    body.reasoning_effort = input.reasoningEffort
  }

  let res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
  })
  let errBody = ''
  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    for (let attempt = 0; attempt < 3 && (res.status === 400 || res.status === 422); attempt += 1) {
      let mutated = false
      const rf = body.response_format as { type?: string } | undefined
      if (rf?.type === 'json_schema' && /response_format|json_schema|schema/i.test(errBody)) {
        body.response_format = { type: 'json_object' }
        mutated = true
      } else if (rf?.type === 'json_object' && /response_format/i.test(errBody)) {
        delete body.response_format
        mutated = true
      }
      if ('reasoning_effort' in body && /reasoning_effort/i.test(errBody)) {
        delete body.reasoning_effort
        mutated = true
      }
      if ('temperature' in body && /temperature/i.test(errBody)) {
        delete body.temperature
        mutated = true
      }
      if ('stream_options' in body && /stream_options/i.test(errBody)) {
        delete body.stream_options
        mutated = true
      }
      if (!mutated) break
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: input.signal,
      })
      if (res.ok) break
      errBody = await res.text().catch(() => '')
    }
  }

  if (!res.ok || !res.body) {
    throw new Error(`Provider HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  let thinkingText = ''
  let text = ''
  const toolMap = new Map<number, PendingToolCall>()
  let usage: TurnModelResponse['usage']

  for await (const sse of iterateSseLines(res.body)) {
    if (sse.data === '[DONE]') break
    let chunk: any
    try {
      chunk = JSON.parse(sse.data)
    } catch {
      continue
    }

    if (chunk.error) {
      const msg =
        typeof chunk.error === 'string'
          ? chunk.error
          : chunk.error.message || JSON.stringify(chunk.error)
      throw new Error(`Provider stream error: ${msg}`)
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      const inTok = Number(chunk.usage.prompt_tokens ?? chunk.usage.input_tokens ?? 0)
      const outTok = Number(chunk.usage.completion_tokens ?? chunk.usage.output_tokens ?? 0)
      const totTok = Number(chunk.usage.total_tokens ?? 0)
      usage = {
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: Number(
          chunk.usage.completion_tokens_details?.reasoning_tokens ?? chunk.usage.reasoning_tokens ?? 0,
        ),
        cacheReadTokens: Number(
          chunk.usage.prompt_tokens_details?.cached_tokens ??
            chunk.usage.prompt_cache_hit_tokens ??
            0,
        ),
        totalTokens: totTok > 0 ? totTok : inTok + outTok,
      }
      hooks.onUsage(usage)
    }

    const choice = chunk.choices?.[0]
    const delta = choice?.delta
    if (!delta) continue

    const rDelta = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
    if (typeof rDelta === 'string' && rDelta) {
      thinkingText += rDelta
      hooks.onThinkingDelta(rDelta)
    }

    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content
      hooks.onTextDelta(delta.content)
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number(tc.index ?? 0)
        const existing = toolMap.get(idx) ?? {
          callId: tc.id || `call_${idx}_${Date.now()}`,
          name: '',
          argsText: '',
        }
        if (tc.id) existing.callId = String(tc.id)
        if (tc.function?.name) existing.name += String(tc.function.name)
        if (tc.function?.arguments) existing.argsText += String(tc.function.arguments)
        toolMap.set(idx, existing)
      }
    }
  }

  const toolCalls = [...toolMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc)

  return { thinkingText, text, toolCalls, usage }
}

async function callOpenAiResponses(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
): Promise<TurnModelResponse> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const systemParts: string[] = []
  const inputItems: Array<Record<string, any>> = []
  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content)
    } else if (m.role === 'assistant') {
      if (m.content) {
        inputItems.push({ role: 'assistant', content: m.content })
      }
      for (const tc of m.toolCalls ?? []) {
        inputItems.push({
          type: 'function_call',
          call_id: tc.callId,
          name: tc.name,
          arguments: tc.argsText || '{}',
        })
      }
    } else if (m.role === 'tool') {
      inputItems.push({
        type: 'function_call_output',
        call_id: m.toolCallId,
        output: m.content,
      })
    } else if (m.images?.length) {
      inputItems.push({
        role: 'user',
        content: [
          { type: 'input_text', text: m.content },
          ...m.images.map((img) => ({
            type: 'input_image',
            image_url: img.dataUrl,
          })),
        ],
      })
    } else {
      inputItems.push({ role: 'user', content: m.content })
    }
  }

  const body: Record<string, unknown> = {
    model: modelId,
    input: inputItems,
    stream: true,
    ...(systemParts.length ? { instructions: systemParts.join('\n\n') } : {}),
  }
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
  }
  const so = input.experiment.structuredOutput
  if (so.enabled && (so.mode === 'json-object' || so.mode === 'json-schema')) {
    const parsedSchema = tryParseJsonSchema(so)
    body.text = {
      format: parsedSchema
        ? {
            type: 'json_schema',
            name: 'harness_compare_output',
            strict: true,
            schema: toOpenAiStrictSchema(parsedSchema),
          }
        : { type: 'json_object' },
    }
  }
  if (typeof input.temperature === 'number') body.temperature = input.temperature
  if (input.reasoningEffort && input.reasoningEffort !== 'off') {
    body.reasoning = { effort: input.reasoningEffort }
  }

  let res = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
  })
  let errBody = ''
  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    for (let attempt = 0; attempt < 2 && (res.status === 400 || res.status === 422); attempt += 1) {
      let mutated = false
      if ('temperature' in body && /temperature/i.test(errBody)) {
        delete body.temperature
        mutated = true
      }
      if ('reasoning' in body && /reasoning/i.test(errBody)) {
        delete body.reasoning
        mutated = true
      }
      const txtFmt = (body.text as any)?.format
      if (txtFmt?.type === 'json_schema' && /schema|format/i.test(errBody)) {
        body.text = { format: { type: 'json_object' } }
        mutated = true
      }
      if (!mutated) break
      res = await fetch(`${baseUrl}/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: input.signal,
      })
      if (res.ok) break
      errBody = await res.text().catch(() => '')
    }
  }
  if (!res.ok || !res.body) {
    throw new Error(`OpenAI Responses HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  let thinkingText = ''
  let text = ''
  const orderedToolCalls: PendingToolCall[] = []
  const toolByItemId = new Map<string, PendingToolCall>()
  const toolByOutputIdx = new Map<number, PendingToolCall>()
  let usage: TurnModelResponse['usage']

  const resolveToolEntry = (itemId?: unknown, outputIdx?: unknown): PendingToolCall | undefined => {
    if (typeof itemId === 'string' && itemId && toolByItemId.has(itemId)) {
      return toolByItemId.get(itemId)
    }
    if (typeof outputIdx === 'number' && toolByOutputIdx.has(outputIdx)) {
      return toolByOutputIdx.get(outputIdx)
    }
    return undefined
  }

  for await (const sse of iterateSseLines(res.body)) {
    if (sse.data === '[DONE]') break
    let evt: any
    try {
      evt = JSON.parse(sse.data)
    } catch {
      continue
    }

    const evtType = String(evt.type || sse.event || '')
    if (evtType === 'error' || evtType === 'response.failed' || evt.error) {
      const errObj = evt.error ?? evt.response?.error ?? evt
      const msg = typeof errObj === 'string' ? errObj : errObj?.message || JSON.stringify(errObj)
      throw new Error(`OpenAI Responses stream error: ${msg}`)
    }

    if (
      (evtType === 'response.reasoning_summary_text.delta' ||
        evtType === 'response.reasoning_text.delta') &&
      typeof evt.delta === 'string'
    ) {
      thinkingText += evt.delta
      hooks.onThinkingDelta(evt.delta)
    } else if (evtType === 'response.output_text.delta' && typeof evt.delta === 'string') {
      text += evt.delta
      hooks.onTextDelta(evt.delta)
    } else if (evtType === 'response.output_item.added' && evt.item?.type === 'function_call') {
      const tc: PendingToolCall = {
        callId: String(evt.item.call_id || evt.item.id || `call_${Date.now()}_${orderedToolCalls.length}`),
        name: String(evt.item.name || ''),
        argsText: String(evt.item.arguments || ''),
      }
      orderedToolCalls.push(tc)
      if (evt.item.id) toolByItemId.set(String(evt.item.id), tc)
      if (typeof evt.output_index === 'number') toolByOutputIdx.set(evt.output_index, tc)
    } else if (evtType === 'response.function_call_arguments.delta' && typeof evt.delta === 'string') {
      const tc = resolveToolEntry(evt.item_id, evt.output_index)
      if (tc) tc.argsText += evt.delta
    } else if (evtType === 'response.function_call_arguments.done' && typeof evt.arguments === 'string') {
      const tc = resolveToolEntry(evt.item_id, evt.output_index)
      if (tc && evt.arguments) tc.argsText = evt.arguments
    } else if (evtType === 'response.output_item.done' && evt.item?.type === 'function_call') {
      let tc = resolveToolEntry(evt.item.id, evt.output_index)
      if (!tc) {
        tc = {
          callId: String(evt.item.call_id || evt.item.id || `call_${Date.now()}_${orderedToolCalls.length}`),
          name: String(evt.item.name || ''),
          argsText: String(evt.item.arguments || ''),
        }
        orderedToolCalls.push(tc)
        if (evt.item.id) toolByItemId.set(String(evt.item.id), tc)
      } else {
        if (!tc.name && evt.item.name) tc.name = String(evt.item.name)
        if (!tc.argsText && typeof evt.item.arguments === 'string') tc.argsText = evt.item.arguments
      }
    } else if (evtType === 'response.completed' && evt.response?.usage) {
      const u = evt.response.usage
      const inTok = Number(u.input_tokens ?? 0)
      const outTok = Number(u.output_tokens ?? 0)
      const totTok = Number(u.total_tokens ?? 0)
      usage = {
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: Number(u.output_tokens_details?.reasoning_tokens ?? 0),
        cacheReadTokens: Number(u.input_tokens_details?.cached_tokens ?? 0),
        totalTokens: totTok > 0 ? totTok : inTok + outTok,
      }
      hooks.onUsage(usage)
    }
  }

  return {
    thinkingText,
    text,
    toolCalls: orderedToolCalls,
    usage,
  }
}

function toAnthropicBlocks(content: unknown): any[] {
  if (Array.isArray(content)) return content
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  return []
}

async function callAnthropicMessages(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
): Promise<TurnModelResponse> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  if (apiKey) headers['x-api-key'] = apiKey

  const systemParts: string[] = []
  const apiMessages: Array<{ role: 'user' | 'assistant'; content: any[] }> = []

  const pushMergedMessage = (role: 'user' | 'assistant', blocks: any[]) => {
    if (blocks.length === 0) return
    const prev = apiMessages[apiMessages.length - 1]
    if (prev && prev.role === role) {
      // Anthropic strictly forbids consecutive same-role messages and requires
      // all parallel tool_result blocks in ONE user message (with tool_result blocks first).
      if (role === 'user') {
        const combined = [...prev.content, ...blocks]
        const toolResults = combined.filter((b) => b.type === 'tool_result')
        const others = combined.filter((b) => b.type !== 'tool_result')
        prev.content = [...toolResults, ...others]
      } else {
        prev.content = [...prev.content, ...blocks]
      }
      return
    }
    apiMessages.push({ role, content: [...blocks] })
  }

  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content)
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: any[] = []
      if (m.thinkingText && m.thinkingSignature) {
        blocks.push({ type: 'thinking', thinking: m.thinkingText, signature: m.thinkingSignature })
      }
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls) {
        let parsedInput: any = {}
        try {
          parsedInput = tc.argsText ? JSON.parse(tc.argsText) : {}
        } catch {
          parsedInput = {}
        }
        blocks.push({ type: 'tool_use', id: tc.callId, name: tc.name, input: parsedInput })
      }
      pushMergedMessage('assistant', blocks)
    } else if (m.role === 'tool') {
      pushMergedMessage('user', [
        { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(empty)' },
      ])
    } else if (m.role === 'user' && m.images?.length) {
      const blocks: any[] = [{ type: 'text', text: m.content || ' ' }]
      for (const img of m.images) {
        const parsed = parseDataUrl(img.dataUrl, img.mimeType)
        if (parsed) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: parsed.mediaType, data: parsed.base64 },
          })
        }
      }
      pushMergedMessage('user', blocks)
    } else if (m.role === 'assistant') {
      const blocks = toAnthropicBlocks(m.content)
      if (blocks.length > 0) {
        pushMergedMessage('assistant', blocks)
      }
    } else {
      pushMergedMessage('user', [{ type: 'text', text: m.content || ' ' }])
    }
  }

  const modelMeta = provider.models.find((m) => m.id === modelId)
  const maxTokens = modelMeta?.maxTokens ? Math.min(modelMeta.maxTokens, 16384) : 8192

  const body: Record<string, unknown> = {
    model: modelId,
    max_tokens: maxTokens,
    stream: true,
    ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
    ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
    messages: apiMessages,
    ...(tools.length
      ? {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
        }
      : {}),
  }

  let res = await fetch(`${baseUrl}/messages`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
  })
  let errBody = ''
  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    if ((res.status === 400 || res.status === 422) && 'temperature' in body && /temperature/i.test(errBody)) {
      delete body.temperature
      res = await fetch(`${baseUrl}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: input.signal,
      })
      if (!res.ok) {
        errBody = await res.text().catch(() => '')
      }
    }
  }
  if (!res.ok || !res.body) {
    throw new Error(`Anthropic HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  let thinkingText = ''
  let thinkingSignature: string | undefined
  let text = ''
  const toolByIndex = new Map<number, PendingToolCall>()
  const usage: NonNullable<TurnModelResponse['usage']> = {}

  for await (const sse of iterateSseLines(res.body)) {
    let evt: any
    try {
      evt = JSON.parse(sse.data)
    } catch {
      continue
    }

    if (evt.type === 'error' || evt.error) {
      const msg = evt.error?.message || JSON.stringify(evt.error ?? evt)
      throw new Error(`Anthropic stream error: ${msg}`)
    }

    if (evt.type === 'message_start' && evt.message?.usage) {
      const uncachedIn = Number(evt.message.usage.input_tokens ?? 0)
      const cacheRead = Number(evt.message.usage.cache_read_input_tokens ?? 0)
      const cacheCreate = Number(evt.message.usage.cache_creation_input_tokens ?? 0)
      usage.inputTokens = uncachedIn + cacheRead + cacheCreate
      usage.cacheReadTokens = cacheRead
      usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      hooks.onUsage({ ...usage })
    } else if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
      toolByIndex.set(Number(evt.index ?? 0), {
        callId: String(evt.content_block.id || `tc_${Date.now()}`),
        name: String(evt.content_block.name || ''),
        argsText: '',
      })
    } else if (evt.type === 'content_block_delta') {
      const d = evt.delta
      if (d?.type === 'thinking_delta' && typeof d.thinking === 'string') {
        thinkingText += d.thinking
        hooks.onThinkingDelta(d.thinking)
      } else if (d?.type === 'signature_delta' && typeof d.signature === 'string') {
        thinkingSignature = (thinkingSignature ?? '') + d.signature
      } else if (d?.type === 'text_delta' && typeof d.text === 'string') {
        text += d.text
        hooks.onTextDelta(d.text)
      } else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        const tc = toolByIndex.get(Number(evt.index ?? 0))
        if (tc) tc.argsText += d.partial_json
      }
    } else if (evt.type === 'message_delta' && evt.usage) {
      usage.outputTokens = Number(evt.usage.output_tokens ?? 0)
      usage.totalTokens = (usage.inputTokens ?? 0) + usage.outputTokens
      hooks.onUsage({ ...usage })
    }
  }

  return {
    thinkingText,
    ...(thinkingSignature ? { thinkingSignature } : {}),
    text,
    toolCalls: [...toolByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t),
    usage,
  }
}

async function callGoogleGemini(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
): Promise<TurnModelResponse> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers['x-goog-api-key'] = apiKey

  const systemParts: string[] = []
  const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = []

  const pushMergedContent = (role: 'user' | 'model', parts: any[]) => {
    if (parts.length === 0) return
    const prev = contents[contents.length - 1]
    if (prev && prev.role === role) {
      // Gemini forbids consecutive same-role turns; parallel functionResponses MUST share one user turn
      prev.parts.push(...parts)
      return
    }
    contents.push({ role, parts: [...parts] })
  }

  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content)
    } else if (m.role === 'assistant') {
      const parts: any[] = []
      if (m.thinkingText || m.thinkingSignature) {
        parts.push({
          thought: true,
          text: m.thinkingText ?? '',
          ...(m.thinkingSignature ? { thoughtSignature: m.thinkingSignature } : {}),
        })
      }
      if (m.content || m.textSignature) {
        parts.push({
          text: m.content ?? '',
          ...(m.textSignature ? { thoughtSignature: m.textSignature } : {}),
        })
      }
      for (const tc of m.toolCalls ?? []) {
        let args: any = {}
        try {
          args = tc.argsText ? JSON.parse(tc.argsText) : {}
        } catch {
          args = {}
        }
        parts.push({
          functionCall: { name: tc.name, args },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        })
      }
      pushMergedContent('model', parts)
    } else if (m.role === 'tool') {
      pushMergedContent('user', [
        {
          functionResponse: {
            name: m.toolName || 'tool',
            response: { result: m.content },
          },
        },
      ])
    } else if (m.role === 'user' && m.images?.length) {
      const parts: any[] = [{ text: m.content }]
      for (const img of m.images) {
        const parsed = parseDataUrl(img.dataUrl, img.mimeType)
        if (parsed) {
          parts.push({
            inlineData: { mimeType: parsed.mediaType, data: parsed.base64 },
          })
        }
      }
      pushMergedContent('user', parts)
    } else {
      pushMergedContent('user', [{ text: m.content }])
    }
  }

  const sanitizedTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toGeminiResponseSchema(t.parameters),
  }))

  const body: Record<string, unknown> = {
    contents,
    ...(systemParts.length ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } } : {}),
    ...(sanitizedTools.length ? { tools: [{ functionDeclarations: sanitizedTools }] } : {}),
  }
  const so = input.experiment.structuredOutput
  const generationConfig: Record<string, unknown> = {
    ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
  }
  if (so.enabled && (so.mode === 'json-object' || so.mode === 'json-schema')) {
    const parsedSchema = tryParseJsonSchema(so)
    generationConfig.responseMimeType = 'application/json'
    if (parsedSchema) {
      generationConfig.responseSchema = toGeminiResponseSchema(parsedSchema)
    }
  }
  if (Object.keys(generationConfig).length) {
    body.generationConfig = generationConfig
  }

  const geminiUrl = `${baseUrl}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
  let res = await fetch(geminiUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
  })
  let errBody = ''
  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    for (let attempt = 0; attempt < 2 && (res.status === 400 || res.status === 422); attempt += 1) {
      let mutated = false
      if ('responseSchema' in generationConfig && /schema|responseSchema/i.test(errBody)) {
        delete generationConfig.responseSchema
        mutated = true
      }
      if ('temperature' in generationConfig && /temperature/i.test(errBody)) {
        delete generationConfig.temperature
        mutated = true
      }
      if (!mutated) break
      body.generationConfig = Object.keys(generationConfig).length ? generationConfig : undefined
      res = await fetch(geminiUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: input.signal,
      })
      if (res.ok) break
      errBody = await res.text().catch(() => '')
    }
  }
  if (!res.ok || !res.body) {
    throw new Error(`Gemini HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  let thinkingText = ''
  let thinkingSignature: string | undefined
  let text = ''
  let textSignature: string | undefined
  const toolCalls: PendingToolCall[] = []
  let usage: TurnModelResponse['usage']

  for await (const sse of iterateSseLines(res.body)) {
    let chunk: any
    try {
      chunk = JSON.parse(sse.data)
    } catch {
      continue
    }
    if (chunk.error) {
      const msg = chunk.error.message || JSON.stringify(chunk.error)
      throw new Error(`Gemini stream error: ${msg}`)
    }
    const parts = chunk.candidates?.[0]?.content?.parts
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const sig =
          typeof part.thoughtSignature === 'string'
            ? part.thoughtSignature
            : typeof part.thought_signature === 'string'
              ? part.thought_signature
              : undefined

        if (part.thought) {
          if (sig) thinkingSignature = sig
          if (typeof part.text === 'string' && part.text) {
            thinkingText += part.text
            hooks.onThinkingDelta(part.text)
          }
        } else if (part.functionCall) {
          toolCalls.push({
            callId: `gem_${Date.now()}_${toolCalls.length}`,
            name: String(part.functionCall.name || ''),
            argsText: JSON.stringify(part.functionCall.args ?? {}),
            ...(sig ? { thoughtSignature: sig } : {}),
          })
        } else if (typeof part.text === 'string' || sig) {
          if (sig) textSignature = sig
          if (typeof part.text === 'string' && part.text) {
            text += part.text
            hooks.onTextDelta(part.text)
          }
        }
      }
    }
    if (chunk.usageMetadata) {
      const promptTok = Number(chunk.usageMetadata.promptTokenCount ?? 0)
      const candidatesTok = Number(chunk.usageMetadata.candidatesTokenCount ?? 0)
      const thoughtsTok = Number(chunk.usageMetadata.thoughtsTokenCount ?? 0)
      const cachedTok = Number(chunk.usageMetadata.cachedContentTokenCount ?? 0)
      const reportedTotal = Number(chunk.usageMetadata.totalTokenCount ?? 0)
      // Gemini candidatesTokenCount EXCLUDES thoughtsTokenCount; normalize outputTokens = candidates + thoughts
      const normalizedOutput = candidatesTok + thoughtsTok
      usage = {
        inputTokens: promptTok,
        outputTokens: normalizedOutput,
        reasoningTokens: thoughtsTok,
        cacheReadTokens: cachedTok,
        totalTokens: reportedTotal > 0 ? reportedTotal : promptTok + normalizedOutput,
      }
      hooks.onUsage(usage)
    }
  }

  return {
    thinkingText,
    thinkingSignature,
    text,
    ...(textSignature ? { textSignature } : {}),
    toolCalls,
    usage,
  }
}

async function dispatchModelProtocol(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
): Promise<TurnModelResponse> {
  if (provider.protocol === 'openai-responses') {
    return await callOpenAiResponses(provider, modelId, messages, tools, input, hooks)
  }
  if (provider.protocol === 'anthropic-messages') {
    return await callAnthropicMessages(provider, modelId, messages, tools, input, hooks)
  }
  if (provider.protocol === 'google-generative-ai') {
    return await callGoogleGemini(provider, modelId, messages, tools, input, hooks)
  }
  return await callOpenAiCompletions(provider, modelId, messages, tools, input, hooks)
}

export async function fetchProviderModels(provider: ProviderProfile): Promise<ModelDescriptor[]> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  if (!baseUrl) return provider.models

  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = {}
  if (provider.protocol === 'anthropic-messages') {
    if (apiKey) headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else if (provider.protocol === 'google-generative-ai') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  const res = await fetch(`${baseUrl}/models`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching /models`)
  }
  const json = (await res.json()) as any
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
  return list
    .filter((m: any) => m && (m.id || m.name))
    .map((m: any) => {
      const rawId = String(m.id || m.name).replace(/^models\//, '')
      return {
        id: rawId,
        name: String(m.displayName || m.name || rawId),
      }
    })
}

export async function testProviderConnection(
  provider: ProviderProfile,
  dshCommand = 'dsh',
): Promise<{ ok: boolean; detail: string; modelCount?: number }> {
  if (provider.protocol === 'dsh-builtin') {
    const cmd = dshCommand.trim() || 'dsh'
    const ok = commandExists(cmd)
    return {
      ok,
      detail: ok
        ? `DSH CLI 就绪（${provider.models.length} 个内建模型）`
        : `未在 PATH 中找到 ${cmd} 命令，DSH 内建渠道不可用`,
      modelCount: provider.models.length,
    }
  }
  if (!provider.baseUrl) {
    return { ok: false, detail: '未配置 Base URL' }
  }
  try {
    const models = await fetchProviderModels(provider)
    return {
      ok: true,
      detail: `连接成功，发现 ${models.length} 个模型`,
      modelCount: models.length,
    }
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

export class ApiHarnessRunner implements CompareHarnessRunner {
  readonly engine = 'api-harness' as const

  async run(input: RunnerExecuteInput, hooks: RunnerEventHooks): Promise<RunnerExecuteResult> {
    if (input.provider.id === 'deepseek-account') {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText:
          'DeepSeek Account (DSH 账号登录) 依赖 DSH 客户端 OAuth 授权，仅支持 DSH Headless 引擎；请将引擎切换为 dsh-headless，或在「渠道」中配置 API Key。',
      }
    }
    if (input.provider.id === 'deepseek-official' && !process.env.DEEPSEEK_API_KEY) {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText:
          '内置 API Harness 运行 deepseek-official 需要环境变量 DEEPSEEK_API_KEY；请切换引擎为 dsh-headless（自动复用 DSH 凭据），或在「渠道」中添加自定义 API Key 渠道。',
      }
    }
    if (
      input.provider.authMode === 'dsh-managed' &&
      input.provider.id.startsWith('dsh:') &&
      input.provider.envVar &&
      !process.env[input.provider.envVar]
    ) {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText: `DSH 配置渠道 "${input.provider.name}" 的密钥托管于 DSH 凭据库 (${input.provider.envVar})，当前进程环境变量未导出该 Key；请切换引擎为 dsh-headless，或在「渠道」中配置自定义 API Key。`,
      }
    }
    if (!input.provider.baseUrl && input.provider.protocol !== 'dsh-builtin') {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText: `渠道 "${input.provider.name}" 缺少 Base URL，无法运行内置 API Harness。`,
      }
    }

    const baseUrl =
      normalizeBaseUrl(input.provider.baseUrl) || 'https://api.deepseek.com/v1'
    const effectiveProvider: ProviderProfile =
      input.provider.protocol === 'dsh-builtin'
        ? {
            ...input.provider,
            protocol: 'openai-completions',
            baseUrl,
            authMode: 'env-var',
            envVar: 'DEEPSEEK_API_KEY',
          }
        : input.provider

    const tools = buildToolDefinitions(input.experiment.tools, input.memoryEnabled)
    const defaultPersona = input.experiment.fairness.neutralPersona
      ? 'You are a coding agent.'
      : 'You are an engineering assistant running inside the DSH Workbench Harness.'
    const systemLines = [
      input.systemPrompt?.trim() || defaultPersona,
      ...(input.experiment.tools.enabled
        ? [
            `Workspace cwd: ${input.cwd}`,
            `Isolation mode: ${input.isolationMode}${input.isolationMode === 'read-only' ? ' (write_file and run_command are blocked by policy)' : ''}`,
          ]
        : []),
    ]
    const structInst = buildStructuredOutputInstruction(input.experiment.structuredOutput)
    if (structInst) {
      systemLines.push(`\n${structInst}`)
    }
    if (input.memoryContext?.trim()) {
      systemLines.push(`\n[Shared Memory Context]\n${input.memoryContext.trim()}`)
    }

    const userParts: string[] = [input.prompt]
    const images: ImageAttachment[] = []
    for (const att of input.attachments) {
      if (att.kind === 'image' && att.dataUrl) {
        images.push({
          mimeType: att.mimeType || 'image/png',
          dataUrl: att.dataUrl,
        })
      } else if (att.textContent) {
        userParts.push(`\n[Attachment: ${att.name}${att.path ? ` (${att.path})` : ''}]\n${att.textContent}`)
      }
    }

    const messages: LoopMessage[] = [
      { role: 'system', content: systemLines.join('\n') },
      ...input.history.map((h) => ({ role: h.role, content: h.content })),
      {
        role: 'user',
        content: userParts.join('\n'),
        ...(images.length ? { images } : {}),
      },
    ]

    let allThinking = ''
    let allText = ''
    let baseInput = 0
    let baseOutput = 0
    let baseReasoning = 0
    let baseCacheRead = 0
    let baseTotal = 0

    // Enforce overall run timeout linked with user abort signal
    const runController = new AbortController()
    let timedOut = false
    const onParentAbort = () => runController.abort()
    if (input.signal.aborted) {
      runController.abort()
    } else {
      input.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const effectiveTimeoutMs = Math.max(1000, Number(input.timeoutMs) || 240000)
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      runController.abort()
    }, effectiveTimeoutMs)

    const scopedInput: RunnerExecuteInput = {
      ...input,
      signal: runController.signal,
    }

    const maxSteps = Math.max(1, Math.min(25, Number(input.experiment.fairness.maxToolSteps) || 10))

    const runOneModelStep = async (stepTools: ToolDef[]): Promise<TurnModelResponse> => {
      let stepInput = 0
      let stepOutput = 0
      let stepReasoning = 0
      let stepCacheRead = 0
      let stepTotal = 0
      let emittedThinkSep = false
      let emittedTextSep = false

      const stepHooks: RunnerEventHooks = {
        ...hooks,
        onThinkingDelta: (d) => {
          if (!emittedThinkSep && allThinking && !allThinking.endsWith('\n')) {
            emittedThinkSep = true
            hooks.onThinkingDelta(`\n${d}`)
          } else {
            emittedThinkSep = true
            hooks.onThinkingDelta(d)
          }
        },
        onTextDelta: (d) => {
          if (!emittedTextSep && allText && !allText.endsWith('\n')) {
            emittedTextSep = true
            hooks.onTextDelta(`\n\n${d}`)
          } else {
            emittedTextSep = true
            hooks.onTextDelta(d)
          }
        },
        onUsage: (u) => {
          if (typeof u.inputTokens === 'number') stepInput = Math.max(stepInput, u.inputTokens)
          if (typeof u.outputTokens === 'number') stepOutput = Math.max(stepOutput, u.outputTokens)
          if (typeof u.reasoningTokens === 'number') stepReasoning = Math.max(stepReasoning, u.reasoningTokens)
          if (typeof u.cacheReadTokens === 'number') stepCacheRead = Math.max(stepCacheRead, u.cacheReadTokens)
          if (typeof u.totalTokens === 'number') stepTotal = Math.max(stepTotal, u.totalTokens)
          const effStepTotal = stepTotal > 0 ? stepTotal : stepInput + stepOutput
          hooks.onUsage({
            inputTokens: baseInput + stepInput,
            outputTokens: baseOutput + stepOutput,
            reasoningTokens: baseReasoning + stepReasoning,
            cacheReadTokens: baseCacheRead + stepCacheRead,
            totalTokens: baseTotal + effStepTotal,
          })
        },
      }

      const resp = await dispatchModelProtocol(
        effectiveProvider,
        scopedInput.modelId,
        messages,
        stepTools,
        scopedInput,
        stepHooks,
      )

      baseInput += stepInput
      baseOutput += stepOutput
      baseReasoning += stepReasoning
      baseCacheRead += stepCacheRead
      baseTotal += stepTotal > 0 ? stepTotal : stepInput + stepOutput

      if (resp.thinkingText) {
        allThinking =
          allThinking && !allThinking.endsWith('\n')
            ? `${allThinking}\n${resp.thinkingText}`
            : allThinking + resp.thinkingText
      }
      if (resp.text) {
        allText =
          allText && !allText.endsWith('\n')
            ? `${allText}\n\n${resp.text}`
            : allText + resp.text
      }
      return resp
    }

    try {
      for (let iter = 0; iter < maxSteps; iter += 1) {
        if (scopedInput.signal.aborted) {
          if (timedOut) {
            return {
              ok: false,
              outputText: allText,
              thinkingText: allThinking,
              errorText: `API Harness 执行超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`,
              aborted: false,
            }
          }
          return {
            ok: false,
            outputText: allText,
            thinkingText: allThinking,
            errorText: 'Aborted by user',
            aborted: true,
          }
        }

        const resp = await runOneModelStep(tools)

        if (!resp.toolCalls.length) {
          return {
            ok: true,
            outputText: allText,
            thinkingText: allThinking,
          }
        }

        messages.push({
          role: 'assistant',
          content: resp.text,
          thinkingText: resp.thinkingText || undefined,
          thinkingSignature: resp.thinkingSignature,
          textSignature: resp.textSignature,
          toolCalls: resp.toolCalls,
        })

        for (const tc of resp.toolCalls) {
          hooks.onToolStart({
            callId: tc.callId,
            toolName: tc.name,
            argsJson: tc.argsText,
          })
          const started = Date.now()
          const res = await executeHarnessTool(tc.name, tc.argsText, scopedInput)
          const durationMs = Date.now() - started

          hooks.onToolEnd({
            callId: tc.callId,
            toolName: tc.name,
            ok: res.ok,
            resultText: res.resultText,
            errorText: res.errorText,
            durationMs,
            exitCode: res.exitCode,
          })

          messages.push({
            role: 'tool',
            toolCallId: tc.callId,
            toolName: tc.name,
            content: res.ok ? res.resultText : `ERROR: ${res.errorText ?? 'Tool execution failed'}`,
          })
        }
      }

      // All maxSteps tool rounds were used and tool outputs are still pending:
      // perform one final tool-free synthesis turn so the model returns a complete answer.
      if (!scopedInput.signal.aborted) {
        messages.push({
          role: 'user',
          content:
            '[System Notice] Maximum tool steps reached. Provide your complete final response now based on the tool outputs above without calling further tools.',
        })
        await runOneModelStep([])
      }

      return {
        ok: true,
        outputText: allText,
        thinkingText: allThinking,
      }
    } catch (err) {
      if (timedOut) {
        return {
          ok: false,
          outputText: allText,
          thinkingText: allThinking,
          errorText: `API Harness 执行超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`,
          aborted: false,
        }
      }
      const userAborted =
        input.signal.aborted ||
        (!timedOut && err instanceof Error && err.name === 'AbortError')
      return {
        ok: false,
        outputText: allText,
        thinkingText: allThinking,
        errorText: userAborted ? 'Aborted by user' : err instanceof Error ? err.message : String(err),
        aborted: userAborted,
      }
    } finally {
      clearTimeout(timeoutTimer)
      input.signal.removeEventListener('abort', onParentAbort)
    }
  }
}
