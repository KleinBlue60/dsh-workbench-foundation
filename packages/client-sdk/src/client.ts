import {
  getCurrentScope,
  inject,
  markRaw,
  onScopeDispose,
  provide,
  ref,
  shallowRef,
  type InjectionKey,
  type Ref,
} from 'vue'
import type {
  ClientEntryDescriptor,
  ClientToServerFrame,
  RpcParamsFor,
  RpcResultFor,
  ServerToClientFrame,
  ThemeMode,
} from '@workbench/shared'
import { ClientScope, type ClientDisposer } from './scope.js'
import type {
  ClientCommandRegistration,
  ClientPageRegistration,
  ClientPluginDefinition,
  ClientPluginSetup,
  ClientSlotRegistration,
  NotifyApi,
  RegisteredCommandItem,
  RegisteredPageItem,
  RegisteredSlotItem,
  ScopedClient,
  ThemeController,
  ToastItem,
  WorkbenchHostClient,
} from './types.js'

export const WORKBENCH_CLIENT_KEY: InjectionKey<WorkbenchHostClient> = Symbol('workbench-client')

export function defineClientPlugin(setup: ClientPluginSetup): ClientPluginDefinition {
  return {
    __workbenchClientPlugin: true,
    setup,
  }
}

export function useWorkbench(): WorkbenchHostClient {
  const client = inject(WORKBENCH_CLIENT_KEY)
  if (!client) {
    throw new Error('useWorkbench() must be called inside a component under WorkbenchProvider')
  }
  return client
}

export function provideWorkbench(client: WorkbenchHostClient): void {
  provide(WORKBENCH_CLIENT_KEY, client)
}

interface StateBucket {
  data: Ref<unknown>
  loading: Ref<boolean>
  version: Ref<number>
  refCount: number
}

interface PendingRpc {
  resolve: (value: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface CreateWorkbenchClientOptions {
  wsUrl: string
  theme: ThemeController
  onNavigate?: (path: string) => void
  heartbeatIntervalMs?: number
  pongTimeoutMs?: number
  reconnectBaseMs?: number
}

export function createWorkbenchClient(options: CreateWorkbenchClientOptions): WorkbenchHostClient {
  const connected = ref(false)
  const connecting = ref(false)
  const entrySyncReady = ref(false)
  const mountingEntries = shallowRef<string[]>([])
  const pages = shallowRef<RegisteredPageItem[]>([])
  const slots = shallowRef<Record<string, RegisteredSlotItem[]>>({})
  const commands = shallowRef<RegisteredCommandItem[]>([])
  const entries = shallowRef<ClientEntryDescriptor[]>([])
  const entryErrors = ref<Record<string, string>>({})
  const toasts = ref<ToastItem[]>([])

  const heartbeatIntervalMs = Math.max(50, options.heartbeatIntervalMs ?? 15000)
  const pongTimeoutMs = Math.max(50, options.pongTimeoutMs ?? 10000)
  const reconnectBaseMs = Math.max(50, options.reconnectBaseMs ?? 500)

  const WAKE_COOLDOWN_MS = 300

  let navigatorFn: (path: string) => void = options.onNavigate ?? (() => {})
  let ws: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null
  let pongTimer: ReturnType<typeof setTimeout> | null = null
  let pongDeadlineAt = 0
  let lastWakeAt = -Infinity
  let reconnectAttempt = 0
  let lifecycleBound = false
  let manuallyClosed = false
  let rpcSeq = 0
  let toastSeq = 0
  let itemSeq = 0
  let mountTokenSeq = 0

  const pendingRpcs = new Map<string, PendingRpc>()
  const stateBuckets = new Map<string, StateBucket>()
  const eventListeners = new Map<string, Set<(payload: unknown) => void>>()
  const entryScopes = new Map<string, { desc: ClientEntryDescriptor; scope: ClientScope }>()
  const activeMountTokens = new Map<string, number>()

  const syncMountingEntries = () => {
    mountingEntries.value = [...activeMountTokens.keys()]
  }

  const pushToast = (type: ToastItem['type'], message: string) => {
    const id = ++toastSeq
    toasts.value = [...toasts.value.slice(-4), { id, type, message, ts: Date.now() }]
    setTimeout(() => {
      dismissToast(id)
    }, 4500)
  }

  const dismissToast = (id: number) => {
    toasts.value = toasts.value.filter((t) => t.id !== id)
  }

  const notify: NotifyApi = {
    info: (msg) => pushToast('info', msg),
    success: (msg) => pushToast('success', msg),
    warn: (msg) => pushToast('warn', msg),
    error: (msg) => pushToast('error', msg),
  }

  const sendFrame = (frame: ClientToServerFrame) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false
    ws.send(JSON.stringify(frame))
    return true
  }

  const rpc = <M extends string>(
    method: M,
    params?: RpcParamsFor<M>,
  ): Promise<RpcResultFor<M>> => {
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('WebSocket is not connected'))
    }
    const id = `rpc_${++rpcSeq}_${Date.now()}`
    return new Promise<RpcResultFor<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpcs.delete(id)
        reject(new Error(`RPC timeout for "${method}"`))
      }, 20000)

      pendingRpcs.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      })
      sendFrame({
        type: 'rpc:req',
        id,
        method,
        params,
      })
    })
  }

  const ensureBucket = (key: string, initialValue?: unknown): StateBucket => {
    let bucket = stateBuckets.get(key)
    if (!bucket) {
      bucket = {
        data: shallowRef(initialValue),
        loading: ref(true),
        version: ref(0),
        refCount: 0,
      }
      stateBuckets.set(key, bucket)
    } else if (bucket.data.value === undefined && initialValue !== undefined) {
      bucket.data.value = initialValue
    }
    return bucket
  }

  const useState = <T = unknown>(key: string, initialValue?: T) => {
    const bucket = ensureBucket(key, initialValue)
    bucket.refCount += 1
    if (bucket.refCount === 1 && connected.value) {
      sendFrame({ type: 'state:sub', key })
    }

    if (getCurrentScope()) {
      onScopeDispose(() => {
        bucket.refCount = Math.max(0, bucket.refCount - 1)
        if (bucket.refCount === 0) {
          sendFrame({ type: 'state:unsub', key })
          stateBuckets.delete(key)
        }
      })
    }

    return {
      data: bucket.data as Ref<T | undefined>,
      loading: bucket.loading,
      version: bucket.version,
    }
  }

  const onEvent = (event: string, listener: (payload: unknown) => void): ClientDisposer => {
    let set = eventListeners.get(event)
    if (!set) {
      set = new Set()
      eventListeners.set(event, set)
    }
    set.add(listener)
    return () => {
      set?.delete(listener)
      if (set && set.size === 0) eventListeners.delete(event)
    }
  }

  const addPageInternal = (pluginId: string, reg: ClientPageRegistration): ClientDisposer => {
    const id = `page_${++itemSeq}`
    const item: RegisteredPageItem = {
      id,
      pluginId,
      path: reg.path.startsWith('/') ? reg.path : `/${reg.path}`,
      name: reg.name,
      title: reg.title,
      icon: reg.icon,
      order: reg.order ?? 100,
      component: markRaw(reg.component),
    }
    pages.value = [...pages.value, item].sort((a, b) => a.order - b.order)
    return () => {
      pages.value = pages.value.filter((p) => p.id !== id)
    }
  }

  const addSlotInternal = (pluginId: string, reg: ClientSlotRegistration): ClientDisposer => {
    const id = `slot_${++itemSeq}`
    const item: RegisteredSlotItem = {
      id,
      pluginId,
      slot: reg.slot,
      order: reg.order ?? 100,
      component: markRaw(reg.component),
    }
    const currentList = slots.value[reg.slot] ?? []
    slots.value = {
      ...slots.value,
      [reg.slot]: [...currentList, item].sort((a, b) => a.order - b.order),
    }
    return () => {
      const next = (slots.value[reg.slot] ?? []).filter((s) => s.id !== id)
      const copy = { ...slots.value }
      if (next.length) {
        copy[reg.slot] = next
      } else {
        delete copy[reg.slot]
      }
      slots.value = copy
    }
  }

  const addCommandInternal = (pluginId: string, reg: ClientCommandRegistration): ClientDisposer => {
    const item: RegisteredCommandItem = {
      id: reg.id,
      pluginId,
      title: reg.title,
      category: reg.category,
      shortcut: reg.shortcut,
      run: reg.run,
    }
    commands.value = [...commands.value.filter((c) => c.id !== item.id), item]
    return () => {
      commands.value = commands.value.filter((c) => c.id !== item.id)
    }
  }

  const createScopedClient = (pluginId: string, scope: ClientScope): ScopedClient => {
    return {
      pluginId,
      addPage: (page) => scope.effect(addPageInternal(pluginId, page)),
      addSlot: (slot) => scope.effect(addSlotInternal(pluginId, slot)),
      addCommand: (cmd) => scope.effect(addCommandInternal(pluginId, cmd)),
      effect: (disposer) => scope.effect(disposer),
      rpc,
      useState,
      useResource: useState,
      onEvent: (event, listener) => scope.effect(onEvent(event, listener)),
      notify,
      theme: options.theme,
      navigate: (path) => navigatorFn(path),
    }
  }

  const mountEntry = async (desc: ClientEntryDescriptor) => {
    // Unmount existing scope for the same entry ID if already mounted
    unmountEntry(desc.id)

    const mountToken = ++mountTokenSeq
    activeMountTokens.set(desc.id, mountToken)
    syncMountingEntries()

    const scope = new ClientScope()
    entryScopes.set(desc.id, { desc, scope })
    entries.value = [...entryScopes.values()].map((e) => e.desc)

    const nextErrors = { ...entryErrors.value }
    delete nextErrors[desc.id]
    entryErrors.value = nextErrors

    try {
      const mod = (await import(/* @vite-ignore */ desc.url)) as {
        default?: ClientPluginDefinition | ClientPluginSetup
      }
      if (scope.isDisposed) return

      const exported = mod.default
      const setupFn =
        typeof exported === 'function'
          ? exported
          : exported && exported.__workbenchClientPlugin
            ? exported.setup
            : null

      if (!setupFn) {
        throw new Error(`Client entry "${desc.id}" does not default-export defineClientPlugin(...)`)
      }

      const scopedClient = createScopedClient(desc.pluginId, scope)
      const cleanup = setupFn(scopedClient)
      if (typeof cleanup === 'function') {
        scope.effect(cleanup)
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      entryErrors.value = { ...entryErrors.value, [desc.id]: message }
      console.error(`[workbench] Failed to mount client entry "${desc.id}" (${desc.url}):`, err)
      notify.error(`前端插件 ${desc.pluginName} 加载失败: ${message}`)
    } finally {
      if (activeMountTokens.get(desc.id) === mountToken) {
        activeMountTokens.delete(desc.id)
        syncMountingEntries()
      }
    }
  }

  const unmountEntry = (id: string) => {
    if (activeMountTokens.delete(id)) {
      syncMountingEntries()
    }
    const existing = entryScopes.get(id)
    if (existing) {
      existing.scope.dispose()
      entryScopes.delete(id)
      entries.value = [...entryScopes.values()].map((e) => e.desc)
    }
    if (id in entryErrors.value) {
      const next = { ...entryErrors.value }
      delete next[id]
      entryErrors.value = next
    }
  }

  const syncSnapshotEntries = (incoming: ClientEntryDescriptor[]) => {
    const incomingIds = new Set(incoming.map((e) => e.id))
    for (const oldId of [...entryScopes.keys()]) {
      if (!incomingIds.has(oldId)) {
        unmountEntry(oldId)
      }
    }
    for (const desc of incoming) {
      const existing = entryScopes.get(desc.id)
      if (!existing || existing.desc.version !== desc.version || existing.desc.url !== desc.url) {
        void mountEntry(desc)
      }
    }
  }

  const handleServerFrame = (frame: ServerToClientFrame) => {
    if (frame.type === 'pong') return

    if (frame.type === 'rpc:res') {
      const pending = pendingRpcs.get(frame.id)
      if (!pending) return
      pendingRpcs.delete(frame.id)
      clearTimeout(pending.timer)
      if (frame.ok) {
        pending.resolve(frame.data)
      } else {
        pending.reject(new Error(frame.error?.message || 'RPC Error'))
      }
      return
    }

    if (frame.type === 'state:snapshot' || frame.type === 'state:patch') {
      const bucket = stateBuckets.get(frame.key)
      if (!bucket) return
      bucket.data.value = frame.data
      bucket.version.value = frame.version
      bucket.loading.value = false
      return
    }

    if (frame.type === 'entry:sync') {
      if (frame.action === 'snapshot') {
        syncSnapshotEntries(frame.entries)
        entrySyncReady.value = true
      } else if (frame.action === 'add') {
        for (const desc of frame.entries) {
          void mountEntry(desc)
        }
      } else if (frame.action === 'remove') {
        for (const desc of frame.entries) {
          unmountEntry(desc.id)
        }
      }
      return
    }

    if (frame.type === 'event:push') {
      const listeners = eventListeners.get(frame.event)
      if (listeners) {
        for (const fn of listeners) {
          try {
            fn(frame.payload)
          } catch (err) {
            console.error(`[workbench] Event listener error (${frame.event}):`, err)
          }
        }
      }
      return
    }

    if (frame.type === 'ephemeral:stream') {
      const keys = [`ephemeral:${frame.channelId}:${frame.event}`, `ephemeral:${frame.event}`, 'ephemeral:*']
      for (const k of keys) {
        const listeners = eventListeners.get(k)
        if (!listeners) continue
        for (const fn of listeners) {
          try {
            fn(frame)
          } catch (err) {
            console.error(`[workbench] Ephemeral listener error (${k}):`, err)
          }
        }
      }
    }
  }

  const clearPongTimer = () => {
    if (pongTimer) {
      clearTimeout(pongTimer)
      pongTimer = null
    }
    pongDeadlineAt = 0
  }

  const clearTimers = () => {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    clearPongTimer()
  }

  const rejectPendingRpcs = (reason: string) => {
    for (const [id, pending] of pendingRpcs.entries()) {
      clearTimeout(pending.timer)
      pending.reject(new Error(reason))
      pendingRpcs.delete(id)
    }
  }

  const scheduleReconnect = () => {
    if (manuallyClosed) return
    const delayMs = Math.min(4000, reconnectBaseMs * Math.pow(2, Math.min(reconnectAttempt, 4)))
    reconnectAttempt += 1
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = setTimeout(connect, delayMs)
  }

  const teardownSocket = (
    target: WebSocket,
    reason: string,
    shouldReconnect: boolean,
    closeCode?: number,
  ) => {
    if (ws === target) {
      ws = null
    }
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    clearPongTimer()
    connected.value = false
    connecting.value = false
    entrySyncReady.value = false
    rejectPendingRpcs(reason)

    if (closeCode !== undefined) {
      try {
        target.close(closeCode, reason)
      } catch {
        // Ignore close errors
      }
    }

    if (shouldReconnect && !manuallyClosed) {
      scheduleReconnect()
    }
  }

  const armPongTimer = (active: WebSocket, deadlineMs: number, deadlineAt: number) => {
    if (pongTimer) {
      clearTimeout(pongTimer)
    }
    pongDeadlineAt = deadlineAt
    pongTimer = setTimeout(() => {
      pongTimer = null
      pongDeadlineAt = 0
      if (ws === active && active.readyState === WebSocket.OPEN) {
        // Half-open TCP socket (e.g. after OS sleep/suspend): force close and reconnect immediately
        teardownSocket(active, 'Heartbeat pong timeout', true, 4000)
      }
    }, deadlineMs)
  }

  const probeSocketLiveness = (deadlineMs = pongTimeoutMs) => {
    const active = ws
    if (!active || active.readyState !== WebSocket.OPEN) return

    const now = Date.now()
    const nextDeadlineAt = now + deadlineMs
    if (pongTimer) {
      if (nextDeadlineAt < pongDeadlineAt) {
        armPongTimer(active, deadlineMs, nextDeadlineAt)
      }
      return
    }

    if (!sendFrame({ type: 'ping', ts: now })) return
    armPongTimer(active, deadlineMs, nextDeadlineAt)
  }

  const handleWakeEvent = () => {
    if (manuallyClosed) return
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    const now = Date.now()
    if (now - lastWakeAt < WAKE_COOLDOWN_MS) return
    lastWakeAt = now
    if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
      reconnectAttempt = 0
      if (reconnectTimer) {
        clearTimeout(reconnectTimer)
        reconnectTimer = null
      }
      connect()
      return
    }
    if (ws.readyState === WebSocket.OPEN) {
      probeSocketLiveness(Math.min(5000, pongTimeoutMs))
    }
  }

  const bindLifecycleListeners = () => {
    if (lifecycleBound) return
    lifecycleBound = true
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleWakeEvent)
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', handleWakeEvent)
    }
  }

  const unbindLifecycleListeners = () => {
    if (!lifecycleBound) return
    lifecycleBound = false
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', handleWakeEvent)
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', handleWakeEvent)
    }
  }

  const connect = () => {
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      return
    }
    if (ws) {
      teardownSocket(ws, 'WebSocket replaced', false)
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    manuallyClosed = false
    connecting.value = true
    bindLifecycleListeners()

    const socket = new WebSocket(options.wsUrl)
    ws = socket

    socket.onopen = () => {
      if (ws !== socket) {
        try {
          socket.close()
        } catch {
          // Ignore stale socket close
        }
        return
      }
      connected.value = true
      connecting.value = false
      clearPongTimer()

      // Re-subscribe all active state buckets upon reconnect
      for (const [key, bucket] of stateBuckets.entries()) {
        if (bucket.refCount > 0) {
          sendFrame({ type: 'state:sub', key })
        }
      }

      if (heartbeatTimer) clearInterval(heartbeatTimer)
      heartbeatTimer = setInterval(() => {
        probeSocketLiveness()
      }, heartbeatIntervalMs)
    }

    socket.onmessage = (evt) => {
      if (ws !== socket) return
      try {
        const frame = JSON.parse(String(evt.data)) as ServerToClientFrame
        if (!frame || typeof frame !== 'object' || typeof frame.type !== 'string') {
          return
        }
        clearPongTimer()
        reconnectAttempt = 0
        handleServerFrame(frame)
      } catch {
        // Ignore malformed frames
      }
    }

    socket.onclose = () => {
      if (ws !== socket) return
      teardownSocket(socket, 'WebSocket disconnected', true)
    }

    socket.onerror = () => {
      // onclose will handle reconnect
    }
  }

  const disconnect = () => {
    manuallyClosed = true
    reconnectAttempt = 0
    lastWakeAt = -Infinity
    unbindLifecycleListeners()
    clearTimers()
    const current = ws
    if (current) {
      teardownSocket(current, 'WebSocket disconnected', false)
      try {
        current.close()
      } catch {
        // Ignore close errors
      }
    } else {
      connected.value = false
      connecting.value = false
      entrySyncReady.value = false
      rejectPendingRpcs('WebSocket disconnected')
    }
  }

  return {
    connected,
    connecting,
    entrySyncReady,
    mountingEntries,
    pages,
    slots,
    commands,
    entries,
    entryErrors,
    toasts,
    notify,
    theme: options.theme,
    setNavigator: (fn) => {
      navigatorFn = fn
    },
    navigate: (path) => navigatorFn(path),
    dismissToast,
    connect,
    disconnect,
    rpc,
    useState,
    useResource: useState,
    onEvent,
    registerBuiltinCommand: (cmd) => addCommandInternal('__core__', cmd),
    executeCommand: async (id) => {
      const cmd = commands.value.find((c) => c.id === id)
      if (!cmd) return
      await cmd.run()
    },
  }
}

export type { ThemeMode }
