import type { ChildProcess } from 'node:child_process'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type { Context } from 'cordis'
import '@workbench/kernel'
import '../services/collab.js'
import type {
  DispatchHooks,
  DispatchRequest,
  DispatchResult,
  LegacyHarnessAdapter,
} from '@workbench/shared'
import { commandExists, killProcessTree, spawnCommand } from '@workbench/kernel'

export interface AcpAdapterConfig {
  id?: string
  displayName?: string
  command?: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  requestTimeoutMs?: number
}

interface PendingRpc {
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class AcpAdapter implements LegacyHarnessAdapter {
  readonly id: string
  readonly displayName: string
  readonly transport = 'acp' as const
  readonly capabilities = {
    canPush: true,
    canPull: true,
    canStream: true,
    canListSessions: false,
    canResumeSession: true,
  }

  private readonly command: string
  private readonly args: string[]
  private readonly cwd?: string
  private readonly env?: Record<string, string>
  private readonly requestTimeoutMs: number

  private proc: ChildProcess | null = null
  private rl: ReadlineInterface | null = null
  private seq = 0
  private initialized = false
  private connecting: Promise<void> | null = null
  private pending = new Map<number, PendingRpc>()
  private activeSessionByDispatch = new Map<string, string>()
  private activeChunkHandler: ((delta: string) => void) | null = null

  constructor(config: AcpAdapterConfig = {}) {
    this.id = config.id || 'dsh'
    this.displayName = config.displayName || 'DSH'
    this.command = config.command || process.env.WORKBENCH_DSH_COMMAND || 'dsh'
    this.args = config.args ?? ['--profile', 'acp']
    this.cwd = config.cwd
    this.env = config.env
    this.requestTimeoutMs = Math.max(2000, Number(config.requestTimeoutMs) || 120000)
  }

  canPushNow(): boolean {
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      return true
    }
    return commandExists(this.command)
  }

  async healthCheck(): Promise<{ online: boolean; detail?: string }> {
    const alive = Boolean(this.proc && this.proc.exitCode === null && this.proc.signalCode === null)
    if (alive) {
      return { online: true, detail: `ACP process connected (pid=${this.proc!.pid})` }
    }
    const available = commandExists(this.command)
    return {
      online: available,
      detail: available
        ? `ACP binary "${this.command}" ready (${this.args.join(' ')})`
        : `ACP binary "${this.command}" not found; mailbox fallback active`,
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.proc && this.proc.exitCode === null && this.initialized) return
    if (this.connecting) return this.connecting

    this.connecting = (async () => {
      if (!commandExists(this.command)) {
        throw new Error(`ACP executable "${this.command}" not found`)
      }

      const proc = spawnCommand(this.command, this.args, {
        cwd: this.cwd || process.cwd(),
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, ...(this.env ?? {}) },
      })
      this.proc = proc
      this.initialized = false

      const rl = createInterface({ input: proc.stdout! })
      this.rl = rl

      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let msg: any
        try {
          msg = JSON.parse(trimmed)
        } catch {
          return
        }

        if (msg.id !== undefined && msg.id !== null && this.pending.has(Number(msg.id))) {
          const p = this.pending.get(Number(msg.id))!
          this.pending.delete(Number(msg.id))
          clearTimeout(p.timer)
          if (msg.error) {
            p.reject(new Error(msg.error.message || 'ACP RPC error'))
          } else {
            p.resolve(msg.result)
          }
          return
        }

        if (msg.method === 'session/update' && this.activeChunkHandler) {
          const delta = this.extractUpdateDelta(msg.params)
          if (delta) this.activeChunkHandler(delta)
        }
      })

      proc.on('close', () => {
        this.cleanupProcessState('ACP process exited')
      })

      proc.on('error', (err) => {
        this.cleanupProcessState(`ACP error: ${err.message}`)
      })

      await this.sendRpc('initialize', {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'dsh-workbench', version: '0.1.0' },
      })
      this.initialized = true
    })().finally(() => {
      this.connecting = null
    })

    return this.connecting
  }

  private extractUpdateDelta(params: any): string {
    if (!params || typeof params !== 'object') return ''
    const u = params.update ?? params
    if (typeof u?.content?.text === 'string') return u.content.text
    if (typeof u?.text === 'string') return u.text
    if (typeof u?.delta === 'string') return u.delta
    if (Array.isArray(u?.content)) {
      return u.content
        .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
        .join('')
    }
    return ''
  }

  private sendRpc<T = any>(method: string, params?: unknown): Promise<T> {
    if (!this.proc || !this.proc.stdin || this.proc.exitCode !== null) {
      return Promise.reject(new Error('ACP process is not running'))
    }
    const id = ++this.seq
    return new Promise<T>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectRpc(new Error(`ACP request "${method}" timed out`))
      }, this.requestTimeoutMs)
      timer.unref?.()

      this.pending.set(id, { resolve: resolveRpc, reject: rejectRpc, timer })
      this.proc!.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  private sendNotification(method: string, params?: unknown) {
    if (!this.proc || !this.proc.stdin || this.proc.exitCode !== null) return
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`)
  }

  async dispatch(req: DispatchRequest, hooks: DispatchHooks): Promise<DispatchResult> {
    try {
      await this.ensureConnected()
    } catch (err) {
      return {
        ok: false,
        output: '',
        error: err instanceof Error ? err.message : String(err),
      }
    }

    const cwd = req.cwd || this.cwd || process.cwd()
    let extSessionId = req.externalSessionId

    if (extSessionId) {
      try {
        await this.sendRpc('session/load', { sessionId: extSessionId, cwd, mcpServers: [] })
      } catch {
        extSessionId = undefined
      }
    }

    if (!extSessionId) {
      const created = await this.sendRpc<{ sessionId: string }>('session/new', {
        cwd,
        mcpServers: [],
      })
      extSessionId = created.sessionId
      hooks.onExternalSessionId?.(extSessionId)
    }

    this.activeSessionByDispatch.set(req.dispatchId, extSessionId)

    let output = ''
    this.activeChunkHandler = (delta: string) => {
      output += delta
      hooks.onChunk(delta)
    }

    const onAbort = () => {
      if (extSessionId) {
        this.sendNotification('session/cancel', { sessionId: extSessionId })
      }
    }
    req.signal.addEventListener('abort', onAbort, { once: true })

    try {
      const fullPrompt = req.blackboardMarkdown
        ? `${req.blackboardMarkdown}\n\n---\nTask:\n${req.prompt}`
        : req.prompt

      const promptResult = await this.sendRpc<any>('session/prompt', {
        sessionId: extSessionId,
        prompt: [{ type: 'text', text: fullPrompt }],
      })

      if (!output && typeof promptResult?.output === 'string') {
        output = promptResult.output
      } else if (!output && typeof promptResult?.text === 'string') {
        output = promptResult.text
      } else if (!output && Array.isArray(promptResult?.content)) {
        output = promptResult.content
          .map((c: any) => (typeof c?.text === 'string' ? c.text : ''))
          .join('')
      }

      return {
        ok: true,
        output,
        externalSessionId: extSessionId,
      }
    } catch (err) {
      return {
        ok: false,
        output,
        externalSessionId: extSessionId,
        error: err instanceof Error ? err.message : String(err),
      }
    } finally {
      req.signal.removeEventListener('abort', onAbort)
      this.activeChunkHandler = null
      this.activeSessionByDispatch.delete(req.dispatchId)
    }
  }

  async cancel(dispatchId: string): Promise<void> {
    const extId = this.activeSessionByDispatch.get(dispatchId)
    if (extId) {
      this.sendNotification('session/cancel', { sessionId: extId })
    }
  }

  private cleanupProcessState(reason: string) {
    this.initialized = false
    this.rl?.close()
    this.rl = null
    this.proc = null
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer)
      p.reject(new Error(reason))
      this.pending.delete(id)
    }
  }

  dispose() {
    const proc = this.proc
    this.cleanupProcessState('ACP adapter disposed')
    killProcessTree(proc)
  }
}

export const AcpAdapterPlugin = {
  name: 'adapter-dsh-acp',
  inject: ['collab'] as const,
  apply(ctx: Context, config?: AcpAdapterConfig) {
    const adapter = new AcpAdapter(config)
    ctx.collab.registerAdapter(adapter)
    ctx.effect(() => () => adapter.dispose(), 'acpAdapter.dispose()')
  },
}
