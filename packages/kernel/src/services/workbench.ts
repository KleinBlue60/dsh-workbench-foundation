import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve } from 'node:path'
import type { IncomingMessage } from 'node:http'
import { Context, Service } from 'cordis'
import type { WebSocket } from 'ws'
import type {
  ClientEntryDescriptor,
  ClientToServerFrame,
  PluginNodeInfo,
  ServerToClientFrame,
  SystemOverviewState,
  WorkbenchRpcRegistry,
} from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    workbench: WorkbenchService
  }
}

export interface ClientEntryOptions {
  /** Development entry path (TypeScript/ESM source served through Vite) */
  dev: string
  /** Production built ESM bundle path */
  prod: string
}

export interface RpcMeta {
  socket?: WebSocket
  pluginName: string
}

export type RpcHandler<P = unknown, R = unknown> = (params: P, meta: RpcMeta) => R | Promise<R>

export interface StateProviderHandle {
  refresh: () => void
  dispose: () => void
}

interface RegisteredRpc {
  pluginName: string
  handler: RpcHandler<any, any>
}

interface RegisteredState {
  key: string
  pluginName: string
  version: number
  provider: () => unknown | Promise<unknown>
  lastValue?: unknown
}

interface RegisteredPatternState {
  prefix: string
  pluginName: string
  provider: (key: string) => unknown | Promise<unknown>
  versions: Map<string, number>
}

interface RegisteredEntry extends ClientEntryDescriptor {
  disposer?: () => void
}

interface WsSession {
  socket: WebSocket
  subscriptions: Set<string>
}

function toViteFsUrl(absPath: string, version: number): string {
  const normalized = resolve(absPath).replace(/\\/g, '/')
  const prefixed = normalized.startsWith('/') ? normalized : `/${normalized}`
  return `/@fs${prefixed}?v=${version}`
}

/**
 * RT-16: Compute content SHA-256 short hash over the entry file AND sibling JS/CSS
 * chunks in its build directory, eliminating mtime/size collisions and covering dynamic chunks.
 */
function getBuildTag(absPath: string): string {
  try {
    const entryDir = dirname(absPath)
    const files: string[] = []
    const walk = (dir: string, depth: number) => {
      if (depth > 2) return
      let entries: string[]
      try {
        entries = readdirSync(dir).sort()
      } catch {
        return
      }
      for (const name of entries) {
        const full = join(dir, name)
        let st
        try {
          st = statSync(full)
        } catch {
          continue
        }
        if (st.isDirectory()) {
          walk(full, depth + 1)
        } else if (st.isFile()) {
          const ext = extname(name).toLowerCase()
          if (full === absPath || ext === '.js' || ext === '.mjs' || ext === '.css') {
            files.push(full)
          }
        }
      }
    }

    walk(entryDir, 0)
    if (!files.includes(absPath)) {
      files.unshift(absPath)
    }
    files.sort()

    const hash = createHash('sha256')
    for (const file of files) {
      hash.update(relative(entryDir, file).replace(/\\/g, '/'))
      hash.update('\0')
      hash.update(readFileSync(file))
      hash.update('\0')
    }
    return hash.digest('hex').slice(0, 12)
  } catch {
    return '000000000000'
  }
}

export class WorkbenchService extends Service {
  static inject = ['server', 'workbenchLogger', 'storage', 'timer']

  private sessions = new Map<WebSocket, WsSession>()
  private rpcHandlers = new Map<string, RegisteredRpc>()
  private stateProviders = new Map<string, RegisteredState>()
  private patternProviders = new Map<string, RegisteredPatternState>()
  private entries = new Map<string, RegisteredEntry>()
  private entryVersions = new Map<string, number>()
  private startedAt = Date.now()
  private stateRefreshPending = new Set<string>()
  private ephemeralListeners = new Set<
    (ev: { channelId: string; event: string; payload?: unknown; seq?: number }) => void
  >()

  constructor(ctx: Context) {
    super(ctx, 'workbench')

    ctx.server.onWsConnection((socket, req) => this.handleConnection(socket, req))

    this.registerBuiltinStates()
    this.registerBuiltinRpcs()

    // Periodically refresh system overview uptime every 5s
    ctx.timer.interval(() => {
      this.refreshState('sys:overview')
    }, 5000)

    // Throttled live log stream sync
    const flushLogs = ctx.timer.debounce(() => {
      this.refreshState('sys:logs')
    }, 80)

    ctx.workbenchLogger.onEntry(() => {
      flushLogs()
    })
  }

  private registerBuiltinStates() {
    this.provideState<SystemOverviewState>('sys:overview', () => {
      const pm = this.ctx.get('pluginManager')
      const plugins: PluginNodeInfo[] = pm ? pm.listPlugins() : []
      return {
        mode: this.ctx.server.config.mode,
        host: this.ctx.server.config.host,
        port: this.ctx.server.actualPort,
        startedAt: this.startedAt,
        uptimeSec: Math.floor((Date.now() - this.startedAt) / 1000),
        nodeVersion: process.version,
        platform: `${process.platform} (${process.arch})`,
        pid: process.pid,
        wsClients: this.sessions.size,
        pluginsTotal: plugins.length,
        pluginsActive: plugins.filter((p) => p.status === 'active').length,
        pluginsFailed: plugins.filter((p) => p.status === 'failed').length,
        pluginsDisabled: plugins.filter((p) => p.status === 'disabled').length,
        servicesRegistered: this.listRegisteredServices(),
      }
    })

    this.provideState<PluginNodeInfo[]>('sys:plugins', () => {
      const pm = this.ctx.get('pluginManager')
      return pm ? pm.listPlugins() : []
    })

    this.provideState('sys:logs', () => {
      return this.ctx.workbenchLogger.getEntries()
    })
  }

  private listRegisteredServices(): string[] {
    const props = this.ctx.reflect.props
    const out: string[] = []
    for (const [key, prop] of Object.entries(props)) {
      if (prop.type === 'service') out.push(key)
    }
    return out.sort()
  }

  private registerBuiltinRpcs() {
    this.rpc('sys:ping', () => ({ pong: true as const, ts: Date.now() }))

    this.rpc('sys:plugins.list', () => {
      const pm = this.ctx.get('pluginManager')
      return pm ? pm.listPlugins() : []
    })

    this.rpc<{ id: string; enabled: boolean }, PluginNodeInfo>('sys:plugins.toggle', async ({ id, enabled }) => {
      const pm = this.ctx.get('pluginManager')
      if (!pm) throw new Error('PluginManager service unavailable')
      return await pm.togglePlugin(id, enabled)
    })

    this.rpc<{ id: string; config: Record<string, unknown> }, PluginNodeInfo>(
      'sys:plugins.updateConfig',
      async ({ id, config }) => {
        const pm = this.ctx.get('pluginManager')
        if (!pm) throw new Error('PluginManager service unavailable')
        return await pm.updatePluginConfig(id, config)
      },
    )

    this.rpc<{ id: string }, PluginNodeInfo>('sys:plugins.reload', async ({ id }) => {
      const pm = this.ctx.get('pluginManager')
      if (!pm) throw new Error('PluginManager service unavailable')
      return await pm.reloadPlugin(id)
    })

    this.rpc<{ packageName: string; config?: Record<string, unknown>; enabled?: boolean }, PluginNodeInfo>(
      'sys:plugins.create',
      async (params) => {
        const pm = this.ctx.get('pluginManager')
        if (!pm) throw new Error('PluginManager service unavailable')
        return await pm.addPlugin(params.packageName, params.config ?? {}, params.enabled ?? true)
      },
    )

    this.rpc<{ id: string }, { removed: boolean }>('sys:plugins.remove', async ({ id }) => {
      const pm = this.ctx.get('pluginManager')
      if (!pm) throw new Error('PluginManager service unavailable')
      const removed = await pm.removePlugin(id)
      return { removed }
    })

    this.rpc('sys:logs.clear', () => {
      this.ctx.workbenchLogger.clear()
      this.refreshState('sys:logs')
      return { cleared: true }
    })

    this.rpc<{ namespace?: string } | undefined>('sys:storage.inspect', (params) => {
      return this.ctx.storage.inspect(params?.namespace)
    })

    this.rpc<{ namespace: string; key: string }>('sys:storage.deleteKey', ({ namespace, key }) => {
      return { deleted: this.ctx.storage.deleteKey(namespace, key) }
    })
  }

  private handleConnection(socket: WebSocket, _req: IncomingMessage) {
    const session: WsSession = {
      socket,
      subscriptions: new Set(),
    }
    this.sessions.set(socket, session)
    this.refreshState('sys:overview')

    // Push current frontend plugin entry snapshot immediately
    this.send(socket, {
      type: 'entry:sync',
      action: 'snapshot',
      entries: this.listEntries(),
    })

    socket.on('message', (raw) => {
      void this.handleMessage(session, raw.toString())
    })

    socket.on('close', () => {
      this.sessions.delete(socket)
      this.refreshState('sys:overview')
    })

    socket.on('error', (err) => {
      this.ctx.workbenchLogger.warn('workbench-ws', `WebSocket client error: ${err.message}`)
    })
  }

  private async handleMessage(session: WsSession, rawText: string) {
    let frame: ClientToServerFrame
    try {
      frame = JSON.parse(rawText) as ClientToServerFrame
    } catch {
      return
    }

    if (frame.type === 'ping') {
      this.send(session.socket, { type: 'pong', ts: Date.now() })
      return
    }

    if (frame.type === 'state:sub') {
      session.subscriptions.add(frame.key)
      const provider = this.stateProviders.get(frame.key)
      if (provider) {
        try {
          const data = await provider.provider()
          provider.lastValue = data
          this.send(session.socket, {
            type: 'state:snapshot',
            key: frame.key,
            version: provider.version,
            data,
          })
        } catch (err) {
          this.ctx.workbenchLogger.error('workbench-state', `Failed to read state "${frame.key}"`, {
            error: err instanceof Error ? err.message : String(err),
          })
        }
        return
      }
      const patternProvider = this.findPatternProvider(frame.key)
      if (patternProvider) {
        try {
          const data = await patternProvider.provider(frame.key)
          const version = patternProvider.versions.get(frame.key) ?? 1
          patternProvider.versions.set(frame.key, version)
          this.send(session.socket, {
            type: 'state:snapshot',
            key: frame.key,
            version,
            data,
          })
        } catch (err) {
          this.ctx.workbenchLogger.error('workbench-state', `Failed to read pattern state "${frame.key}"`, {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      }
      return
    }

    if (frame.type === 'state:unsub') {
      session.subscriptions.delete(frame.key)
      return
    }

    if (frame.type === 'rpc:req') {
      const reg = this.rpcHandlers.get(frame.method)
      if (!reg) {
        this.send(session.socket, {
          type: 'rpc:res',
          id: frame.id,
          ok: false,
          error: {
            code: 'METHOD_NOT_FOUND',
            message: `RPC method "${frame.method}" is not registered`,
          },
        })
        return
      }
      try {
        const result = await reg.handler(frame.params, {
          socket: session.socket,
          pluginName: reg.pluginName,
        })
        this.send(session.socket, {
          type: 'rpc:res',
          id: frame.id,
          ok: true,
          data: result,
        })
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.send(session.socket, {
          type: 'rpc:res',
          id: frame.id,
          ok: false,
          error: {
            code: 'RPC_ERROR',
            message,
          },
        })
      }
    }
  }

  private send(socket: WebSocket, frame: ServerToClientFrame) {
    if (socket.readyState !== 1) return
    try {
      socket.send(JSON.stringify(frame))
    } catch {
      // Ignore closed socket send errors
    }
  }

  private broadcastFrame(frame: ServerToClientFrame) {
    const text = JSON.stringify(frame)
    for (const { socket } of this.sessions.values()) {
      if (socket.readyState === 1) {
        try {
          socket.send(text)
        } catch {
          // Ignore send failures
        }
      }
    }
  }

  /**
   * Register a frontend client plugin entry bound to the caller's Fiber lifecycle.
   */
  addEntry(options: ClientEntryOptions): () => void {
    const callerCtx = this.ctx
    const callerFiber = callerCtx.fiber
    const pluginName = callerFiber.name || 'root'
    const sanitized = pluginName.replace(/[^a-zA-Z0-9_-]/g, '-')
    const entryId = `${sanitized}-${callerFiber.uid ?? 0}`

    return callerCtx.effect(() => {
      const version = (this.entryVersions.get(entryId) ?? 0) + 1
      this.entryVersions.set(entryId, version)

      let url: string
      let unmountDir: (() => void) | undefined

      if (this.ctx.server.config.mode === 'dev') {
        url = toViteFsUrl(options.dev, version)
      } else {
        const prodAbs = resolve(options.prod)
        const dir = dirname(prodAbs)
        const file = basename(prodAbs)
        const buildTag = getBuildTag(prodAbs)
        unmountDir = callerCtx.server.mountEntryDir(entryId, dir)
        url = `/entries/${entryId}/${file}?v=${version}&b=${buildTag}`
      }

      const descriptor: RegisteredEntry = {
        id: entryId,
        pluginId: pluginName,
        pluginName,
        url,
        version,
        disposer: unmountDir,
      }
      this.entries.set(entryId, descriptor)

      this.broadcastFrame({
        type: 'entry:sync',
        action: 'add',
        entries: [{ id: descriptor.id, pluginId: descriptor.pluginId, pluginName: descriptor.pluginName, url: descriptor.url, version: descriptor.version }],
      })

      return () => {
        this.entries.delete(entryId)
        unmountDir?.()
        this.broadcastFrame({
          type: 'entry:sync',
          action: 'remove',
          entries: [{ id: descriptor.id, pluginId: descriptor.pluginId, pluginName: descriptor.pluginName, url: descriptor.url, version: descriptor.version }],
        })
      }
    }, `workbench.addEntry(${entryId})`)
  }

  /**
   * Register an RPC handler bound to the calling plugin's Fiber lifecycle.
   */
  rpc<M extends keyof WorkbenchRpcRegistry & string>(
    method: M,
    handler: RpcHandler<WorkbenchRpcRegistry[M]['params'], WorkbenchRpcRegistry[M]['result']>,
  ): () => void
  rpc<P = unknown, R = unknown>(method: string, handler: RpcHandler<P, R>): () => void
  rpc(method: string, handler: RpcHandler<any, any>): () => void {
    const callerCtx = this.ctx
    const pluginName = callerCtx.fiber.name || 'root'

    return callerCtx.effect(() => {
      if (this.rpcHandlers.has(method)) {
        throw new Error(`RPC method "${method}" is already registered`)
      }
      this.rpcHandlers.set(method, {
        pluginName,
        handler: handler as RpcHandler,
      })
      return () => {
        const current = this.rpcHandlers.get(method)
        if (current?.handler === (handler as RpcHandler)) {
          this.rpcHandlers.delete(method)
        }
      }
    }, `workbench.rpc(${method})`)
  }

  /**
   * Register a reactive state provider synced to subscribed WebSocket clients.
   */
  provideState<T>(key: string, provider: () => T | Promise<T>): StateProviderHandle {
    const callerCtx = this.ctx
    const pluginName = callerCtx.fiber.name || 'root'

    const record: RegisteredState = {
      key,
      pluginName,
      version: 1,
      provider,
    }

    const dispose = callerCtx.effect(() => {
      this.stateProviders.set(key, record)
      // Immediately push snapshot to any clients already waiting on this state key
      void this.pushStateToSubscribers(record, 'state:snapshot')
      return () => {
        if (this.stateProviders.get(key) === record) {
          this.stateProviders.delete(key)
        }
      }
    }, `workbench.provideState(${key})`)

    return {
      refresh: () => this.refreshState(key),
      dispose: () => {
        void dispose()
      },
    }
  }

  /**
   * Register a dynamic prefix-matched state provider synced to subscribed WebSocket clients.
   */
  providePatternState<T>(prefix: string, provider: (key: string) => T | Promise<T>): () => void {
    const callerCtx = this.ctx
    const pluginName = callerCtx.fiber.name || 'root'
    const record: RegisteredPatternState = {
      prefix,
      pluginName,
      provider,
      versions: new Map(),
    }

    return callerCtx.effect(() => {
      this.patternProviders.set(prefix, record)
      return () => {
        if (this.patternProviders.get(prefix) === record) {
          this.patternProviders.delete(prefix)
        }
      }
    }, `workbench.providePatternState(${prefix})`)
  }

  private findPatternProvider(key: string): RegisteredPatternState | undefined {
    for (const [prefix, rec] of this.patternProviders.entries()) {
      if (key.startsWith(prefix)) return rec
    }
    return undefined
  }

  refreshState(key: string): void {
    const record = this.stateProviders.get(key)
    const patternRecord = record ? undefined : this.findPatternProvider(key)
    if (!record && !patternRecord) return
    if (this.stateRefreshPending.has(key)) return
    this.stateRefreshPending.add(key)

    queueMicrotask(async () => {
      this.stateRefreshPending.delete(key)
      if (record) {
        if (this.stateProviders.get(key) !== record) return
        await this.pushStateToSubscribers(record, 'state:patch')
      } else if (patternRecord) {
        if (this.patternProviders.get(patternRecord.prefix) !== patternRecord) return
        await this.pushPatternStateToSubscribers(patternRecord, key, 'state:patch')
      }
    })
  }

  private async pushPatternStateToSubscribers(
    record: RegisteredPatternState,
    key: string,
    frameType: 'state:snapshot' | 'state:patch',
  ): Promise<void> {
    const interested: WsSession[] = []
    for (const session of this.sessions.values()) {
      if (session.subscriptions.has(key)) {
        interested.push(session)
      }
    }
    if (!interested.length) return

    try {
      const data = await record.provider(key)
      const version = (record.versions.get(key) ?? 1) + 1
      record.versions.set(key, version)
      const payload: ServerToClientFrame = {
        type: frameType,
        key,
        version,
        data,
      }
      for (const session of interested) {
        this.send(session.socket, payload)
      }
    } catch (err) {
      this.ctx.workbenchLogger.error('workbench-state', `Failed to compute pattern state "${key}"`, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  private async pushStateToSubscribers(
    record: RegisteredState,
    frameType: 'state:snapshot' | 'state:patch',
  ): Promise<void> {
    const interested: WsSession[] = []
    for (const session of this.sessions.values()) {
      if (session.subscriptions.has(record.key)) {
        interested.push(session)
      }
    }
    if (!interested.length) return

    try {
      const data = await record.provider()
      record.version += 1
      record.lastValue = data
      const payload: ServerToClientFrame = {
        type: frameType,
        key: record.key,
        version: record.version,
        data,
      }
      for (const session of interested) {
        this.send(session.socket, payload)
      }
    } catch (err) {
      this.ctx.workbenchLogger.error('workbench-state', `Failed to compute state "${record.key}"`, {
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  broadcast(event: string, payload?: unknown): void {
    this.broadcastFrame({
      type: 'event:push',
      event,
      payload,
    })
  }

  /**
   * High-frequency in-memory ephemeral streaming fanout (e.g. text-delta).
   * Strictly bypasses SQLite comp-sync-log persistence.
   */
  publishEphemeral(channelId: string, event: string, payload?: unknown, seq?: number): void {
    this.broadcastFrame({
      type: 'ephemeral:stream',
      channelId,
      event,
      ...(seq !== undefined ? { seq } : {}),
      payload,
    })
    for (const listener of this.ephemeralListeners) {
      try {
        listener({ channelId, event, payload, seq })
      } catch {
        // Isolate in-process ephemeral subscribers
      }
    }
  }

  onEphemeral(
    listener: (ev: { channelId: string; event: string; payload?: unknown; seq?: number }) => void,
  ): () => void {
    return this.ctx.effect(() => {
      this.ephemeralListeners.add(listener)
      return () => {
        this.ephemeralListeners.delete(listener)
      }
    }, 'workbench.onEphemeral()')
  }

  listEntries(): ClientEntryDescriptor[] {
    return [...this.entries.values()].map(({ id, pluginId, pluginName, url, version }) => ({
      id,
      pluginId,
      pluginName,
      url,
      version,
    }))
  }

  getEntriesByPlugin(pluginName: string): number {
    let count = 0
    for (const e of this.entries.values()) {
      if (e.pluginName === pluginName) count++
    }
    return count
  }

  getRpcMethodsByPlugin(pluginName: string): string[] {
    const out: string[] = []
    for (const [method, reg] of this.rpcHandlers.entries()) {
      if (reg.pluginName === pluginName) out.push(method)
    }
    return out.sort()
  }

  getStateKeysByPlugin(pluginName: string): string[] {
    const out: string[] = []
    for (const [key, reg] of this.stateProviders.entries()) {
      if (reg.pluginName === pluginName) out.push(key)
    }
    return out.sort()
  }

  /** Invoke an RPC directly in-process (helpful for testing & server-side hooks) */
  async invokeRpc<P = unknown, R = unknown>(method: string, params?: P): Promise<R> {
    const reg = this.rpcHandlers.get(method)
    if (!reg) {
      throw new Error(`RPC method "${method}" is not registered`)
    }
    return (await reg.handler(params, { pluginName: reg.pluginName })) as R
  }
}
