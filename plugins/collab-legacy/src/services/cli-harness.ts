import type { ChildProcess } from 'node:child_process'
import { Context, Service } from 'cordis'
import { commandExists, killProcessTree, spawnCommand } from '@workbench/kernel'
import type {
  CliHarnessConfig,
  DispatchHooks,
  DispatchRequest,
  DispatchResult,
  LegacyHarnessAdapter,
} from '@workbench/shared'
import './collab.js'

declare module 'cordis' {
  interface Context {
    cliRunner: LegacyCliHarnessService
  }
}

function getByDotPath(obj: unknown, path?: string): unknown {
  if (!path || obj == null || typeof obj !== 'object') return undefined
  let curr: any = obj
  for (const seg of path.split('.')) {
    if (curr == null || typeof curr !== 'object') return undefined
    curr = curr[seg]
  }
  return curr
}

function interpolateTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => vars[key] ?? '')
}

export class LegacyCliHarnessService extends Service {
  static inject = ['server', 'collab', 'workbenchLogger']

  private activeProcs = new Map<string, ChildProcess>()

  constructor(ctx: Context) {
    super(ctx, 'cliRunner')

    ctx.effect(() => () => {
      for (const proc of this.activeProcs.values()) {
        killProcessTree(proc)
      }
      this.activeProcs.clear()
    }, 'legacyCliHarness.cleanup()')
  }

  registerCliHarness(config: CliHarnessConfig): () => void {
    const adapter = this.createAdapter(config)
    return this.ctx.collab.registerAdapter(adapter)
  }

  createAdapter(config: CliHarnessConfig): LegacyHarnessAdapter {
    return {
      id: config.id,
      displayName: config.displayName,
      transport: 'cli-exec',
      capabilities: {
        canPush: true,
        canPull: false,
        canStream: true,
        canListSessions: false,
        canResumeSession: config.argsTemplate.some((a) => a.includes('{{externalSessionId}}')),
      },
      healthCheck: async () => {
        const exists = commandExists(config.command)
        return {
          online: exists,
          detail: exists
            ? `CLI "${config.command}" available`
            : `CLI "${config.command}" not found in PATH`,
        }
      },
      canPushNow: () => commandExists(config.command),
      dispatch: (req, hooks) => this.execute(config, req, hooks),
      cancel: async (dispatchId) => this.cancel(dispatchId),
    }
  }

  cancel(dispatchId: string): void {
    const proc = this.activeProcs.get(dispatchId)
    if (proc) {
      killProcessTree(proc)
      this.activeProcs.delete(dispatchId)
    }
  }

  async execute(
    config: CliHarnessConfig,
    req: DispatchRequest,
    hooks: DispatchHooks,
  ): Promise<DispatchResult> {
    const fullPrompt = req.blackboardMarkdown
      ? `${req.blackboardMarkdown}\n\n---\nTask:\n${req.prompt}`
      : req.prompt

    const vars: Record<string, string> = {
      prompt: fullPrompt,
      cwd: req.cwd || process.cwd(),
      externalSessionId: req.externalSessionId || '',
      workspaceId: req.workspaceId,
      sessionId: req.sessionId,
    }

    const args = config.argsTemplate.map((t) => interpolateTemplate(t, vars))
    const baseUrl = this.ctx.server.baseUrl

    return await new Promise<DispatchResult>((resolveExec) => {
      let settled = false
      let output = ''
      let externalSessionId = req.externalSessionId
      let lineBuf = ''
      let stderrBuf = ''

      const finish = (result: DispatchResult) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        req.signal.removeEventListener('abort', onAbort)
        this.activeProcs.delete(req.dispatchId)
        resolveExec(result)
      }

      const proc = spawnCommand(config.command, args, {
        cwd: req.cwd || process.cwd(),
        windowsHide: true,
        stdio: [config.inputMode === 'stdin' ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(config.env ?? {}),
          WORKBENCH_URL: baseUrl,
          WORKBENCH_MCP_URL: `${baseUrl}/mcp`,
          WORKBENCH_WORKSPACE_ID: req.workspaceId,
          WORKBENCH_SESSION_ID: req.sessionId,
        },
      })

      this.activeProcs.set(req.dispatchId, proc)

      const timeoutMs = Math.max(1000, Number(config.timeoutMs) || 300000)
      const timeoutTimer = setTimeout(() => {
        killProcessTree(proc)
        finish({
          ok: false,
          output,
          externalSessionId,
          error: `CLI process timed out after ${timeoutMs}ms`,
        })
      }, timeoutMs)

      const onAbort = () => {
        killProcessTree(proc)
        finish({
          ok: false,
          output,
          externalSessionId,
          error: 'Aborted',
        })
      }

      if (req.signal.aborted) {
        onAbort()
        return
      }
      req.signal.addEventListener('abort', onAbort, { once: true })

      if (config.inputMode === 'stdin' && proc.stdin) {
        proc.stdin.write(fullPrompt)
        proc.stdin.end()
      }

      const handleNdjsonLine = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let obj: any
        try {
          obj = JSON.parse(trimmed)
        } catch {
          output += `${trimmed}\n`
          hooks.onChunk(`${trimmed}\n`)
          return
        }

        const extId = getByDotPath(obj, config.ndjsonMap?.sessionIdPath || 'session_id')
        if (typeof extId === 'string' && extId) {
          externalSessionId = extId
          hooks.onExternalSessionId?.(extId)
        }

        const delta =
          getByDotPath(obj, config.ndjsonMap?.deltaPath || 'delta.text') ??
          getByDotPath(obj, 'content') ??
          getByDotPath(obj, 'text')
        if (typeof delta === 'string' && delta) {
          output += delta
          hooks.onChunk(delta)
        }

        hooks.onMeta?.(obj)
      }

      proc.stdout?.setEncoding('utf8')
      proc.stdout?.on('data', (chunk: string) => {
        if (config.outputMode === 'ndjson') {
          lineBuf += chunk
          let idx = lineBuf.indexOf('\n')
          while (idx !== -1) {
            handleNdjsonLine(lineBuf.slice(0, idx))
            lineBuf = lineBuf.slice(idx + 1)
            idx = lineBuf.indexOf('\n')
          }
        } else {
          output += chunk
          hooks.onChunk(chunk)
        }
      })

      proc.stderr?.setEncoding('utf8')
      proc.stderr?.on('data', (chunk: string) => {
        if (stderrBuf.length < 4096) stderrBuf += chunk
      })

      proc.on('error', (err) => {
        finish({
          ok: false,
          output,
          externalSessionId,
          error: err.message,
        })
      })

      proc.on('close', (code) => {
        if (config.outputMode === 'ndjson' && lineBuf.trim()) {
          handleNdjsonLine(lineBuf)
        }
        if (code === 0) {
          finish({ ok: true, output, externalSessionId })
        } else {
          finish({
            ok: false,
            output,
            externalSessionId,
            error: stderrBuf.trim() || `Process exited with code ${code}`,
          })
        }
      })
    })
  }
}
