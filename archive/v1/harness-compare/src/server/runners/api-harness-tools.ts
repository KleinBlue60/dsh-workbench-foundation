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
import { killProcessTree } from '@workbench/kernel'
import { safeJoin } from '../isolation.js'
import type { ToolLayerConfig } from '../types.js'
import type { ToolDef } from './api-harness-types.js'
import { spawnSafeShell } from './proc-spawn.js'
import type { RunnerExecuteInput } from './types.js'

const MAX_READ_FILE_BYTES = 2 * 1024 * 1024
const LARGE_FILE_SLICE_BYTES = 64 * 1024

/**
 * D-02 (RT-05): api-harness intentionally omits parallel web/subagent/planning
 * tool chains; mcp only controls lan-memory retrieval tools.
 */
export const API_HARNESS_UNSUPPORTED_TOOL_GROUPS = ['web', 'subagent', 'planning'] as const
export const API_HARNESS_MCP_CONTROLLED_TOOLS = ['memory_search', 'memory_read_detail'] as const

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

export function isToolAllowedByExperiment(toolName: string, cfg: ToolLayerConfig): boolean {
  if (!cfg.enabled) return false
  if (toolName === 'list_dir' || toolName === 'read_file' || toolName === 'write_file') {
    return cfg.fs
  }
  if (toolName === 'search_text') return cfg.search
  if (toolName === 'run_command') return cfg.shell
  if (toolName === 'memory_search' || toolName === 'memory_read_detail') return cfg.mcp
  return false
}

export function buildToolDefinitions(toolsCfg: ToolLayerConfig, memoryEnabled: boolean): ToolDef[] {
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
            entry.name === '.workbench-data' ||
            entry.isSymbolicLink()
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
