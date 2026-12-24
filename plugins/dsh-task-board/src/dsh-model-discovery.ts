import type { TaskBoardStore } from './store.js'
import type { HarnessNodeRecord } from './types.js'

export interface DshLlmProviderEntry {
  id?: string
  provider?: string
  displayName?: string
  name?: string
}

export interface DshLlmModelEntry {
  provider: string
  id: string
  name?: string
}

export interface DshLlmLike {
  listProviders: () => DshLlmProviderEntry[] | Promise<DshLlmProviderEntry[]>
  listModels: (provider: string) => Promise<DshLlmModelEntry[]>
}

export interface DshDefaultModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface DshAgentDefaultModelLike {
  currentSelection: () => DshDefaultModelSelection | undefined
}

export interface ModelBinding {
  provider: string
  model: string
}

const DEFAULT_NODE_ID = 'dsh:default'
const DEFAULT_CAPS = ['code_edit', 'explore', 'test_run', 'cross_model_review']
const MAX_EXTRA_MODELS = 4

function sanitizeNodeSeg(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'model'
}

export interface DshModelDiscoveryOptions {
  store: TaskBoardStore
  llm: DshLlmLike
  agentDefaultModel?: DshAgentDefaultModelLike
  getAgentDefaultModel?: () => DshAgentDefaultModelLike | undefined
  logger?: { warn?: (...args: unknown[]) => void; info?: (...args: unknown[]) => void }
  maxExtraModels?: number
}

/**
 * Discovers real LLM providers/models configured in the DSH 0.3.x host
 * and registers them as `dsh_local` nodes in the Harness pool, preserving
 * user-customized `maxConcurrency` values.
 */
export class DshModelDiscovery {
  private readonly store: TaskBoardStore
  private readonly llm: DshLlmLike
  private readonly agentDefaultModel?: DshAgentDefaultModelLike
  private readonly getAgentDefaultModel?: () => DshAgentDefaultModelLike | undefined
  private readonly logger?: DshModelDiscoveryOptions['logger']
  private readonly maxExtraModels: number
  private readonly bindings = new Map<string, ModelBinding>()
  private readonly knownNodeIds = new Set<string>()
  private syncing: Promise<HarnessNodeRecord[]> | null = null
  private resyncPending = false
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null

  constructor(options: DshModelDiscoveryOptions) {
    this.store = options.store
    this.llm = options.llm
    this.agentDefaultModel = options.agentDefaultModel
    this.getAgentDefaultModel = options.getAgentDefaultModel
    this.logger = options.logger
    this.maxExtraModels = Math.max(0, Math.min(options.maxExtraModels ?? MAX_EXTRA_MODELS, 16))
  }

  getModelBinding(nodeId: string): ModelBinding | null {
    return this.bindings.get(nodeId) ?? null
  }

  /**
   * Keeps in-process `dsh_local` nodes fresh while the DSH host is running
   * without emitting noisy `node.upserted` SSE events on every tick.
   */
  touchHeartbeats(nowMs = Date.now()): number {
    if (this.knownNodeIds.size === 0) return 0
    const ids = Array.from(this.knownNodeIds)
    return this.store.writeControlTx((db) => {
      const stmt = db.prepare(
        `UPDATE harness_nodes
         SET conn_state = 'active_online', error_reason = NULL, last_heartbeat_at = ?, updated_at = ?
         WHERE id = ? AND kind = 'dsh_local' AND conn_state IN ('active_online', 'offline_pending');`,
      )
      let touched = 0
      for (const id of ids) {
        const res = stmt.run(nowMs, nowMs, id)
        touched += Number(res.changes ?? 0)
      }
      return touched
    })
  }

  startHeartbeat(intervalMs = 15_000): void {
    if (this.heartbeatTimer) return
    const safeMs = Math.max(1_000, intervalMs)
    this.heartbeatTimer = setInterval(() => {
      try {
        this.touchHeartbeats()
      } catch {
        // Store closed during teardown
      }
    }, safeMs)
    this.heartbeatTimer.unref?.()
  }

  stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  getDefaultNodeId(): string | null {
    const nodes = this.store.listNodes()
    const def = nodes.find((n) => n.id === DEFAULT_NODE_ID && n.connState === 'active_online')
    if (def) return def.id
    const anyLocal = nodes.find(
      (n) => n.kind === 'dsh_local' && (n.connState === 'active_online' || n.connState === 'standby_wakeable'),
    )
    if (anyLocal) return anyLocal.id
    return null
  }

  getDistinctReviewerNodeId(implNodeId: string): string | null {
    const nodes = this.store.listNodes().filter(
      (n) =>
        n.kind === 'dsh_local' &&
        (n.connState === 'active_online' || n.connState === 'standby_wakeable'),
    )
    const distinct = nodes.find((n) => n.id !== implNodeId)
    if (distinct) return distinct.id
    return nodes.find((n) => n.id === implNodeId)?.id ?? nodes[0]?.id ?? null
  }

  syncModels(): Promise<HarnessNodeRecord[]> {
    if (this.syncing) {
      this.resyncPending = true
      return this.syncing
    }
    const runner = async (): Promise<HarnessNodeRecord[]> => {
      let last: HarnessNodeRecord[] = []
      do {
        this.resyncPending = false
        last = await this.runSync()
      } while (this.resyncPending)
      return last
    }
    this.syncing = runner().finally(() => {
      this.syncing = null
      this.resyncPending = false
    })
    return this.syncing
  }

  private async runSync(): Promise<HarnessNodeRecord[]> {
    const existingById = new Map(this.store.listNodes().map((n) => [n.id, n]))
    const upserted: HarnessNodeRecord[] = []
    let defaultSel: DshDefaultModelSelection | undefined
    try {
      const adm = this.getAgentDefaultModel?.() ?? this.agentDefaultModel
      defaultSel = adm?.currentSelection?.()
    } catch {
      defaultSel = undefined
    }

    let providers: DshLlmProviderEntry[] = []
    try {
      providers = await this.llm.listProviders()
    } catch (err) {
      this.logger?.warn?.('dsh-task-board: llm.listProviders() failed:', err)
    }

    const discoveredModels: Array<{ provider: string; id: string; name: string }> = []
    for (const p of providers) {
      const providerId = p?.id || p?.provider
      if (!providerId) continue
      try {
        const models = await this.llm.listModels(providerId)
        for (const m of models) {
          if (!m?.id) continue
          discoveredModels.push({
            provider: m.provider || providerId,
            id: m.id,
            name: m.name?.trim() || m.id,
          })
        }
      } catch (err) {
        this.logger?.warn?.(
          `dsh-task-board: llm.listModels("${providerId}") failed:`,
          err,
        )
      }
    }

    const now = Date.now()
    const nextKnownIds = new Set<string>()
    const upsertOne = (nodeId: string, displayName: string, binding: ModelBinding | null) => {
      nextKnownIds.add(nodeId)
      const existing = existingById.get(nodeId)
      const node = this.store.upsertNode({
        id: nodeId,
        displayName,
        kind: 'dsh_local',
        connState: 'active_online',
        loadState: existing?.loadState ?? 'idle',
        declaredCapabilities: existing?.declaredCapabilities.length
          ? existing.declaredCapabilities
          : DEFAULT_CAPS,
        verifiedCapabilities: existing?.verifiedCapabilities.length
          ? existing.verifiedCapabilities
          : DEFAULT_CAPS,
        maxConcurrency: existing?.maxConcurrency ?? 2,
        errorReason: null,
        lastHeartbeatAt: now,
      })
      if (binding) {
        this.bindings.set(nodeId, binding)
      }
      this.knownNodeIds.add(nodeId)
      upserted.push(node)
    }

    const primaryModel =
      (defaultSel?.provider && defaultSel?.model
        ? discoveredModels.find(
            (m) => m.provider === defaultSel!.provider && m.id === defaultSel!.model,
          ) ?? {
            provider: defaultSel.provider,
            id: defaultSel.model,
            name: defaultSel.model,
          }
        : undefined) ?? discoveredModels[0]

    if (primaryModel) {
      upsertOne(
        DEFAULT_NODE_ID,
        `${primaryModel.name} (本机默认 DSH)`,
        { provider: primaryModel.provider, model: primaryModel.id },
      )
    } else if (providers.length > 0) {
      const firstProvider = providers[0]!.id || providers[0]!.provider || 'default'
      upsertOne(DEFAULT_NODE_ID, `本机 DSH (${firstProvider})`, null)
    }

    const extras = discoveredModels
      .filter(
        (m) =>
          !primaryModel || m.provider !== primaryModel.provider || m.id !== primaryModel.id,
      )
      .slice(0, this.maxExtraModels)

    for (const m of extras) {
      const nodeId = `dsh:${sanitizeNodeSeg(m.provider)}:${sanitizeNodeSeg(m.id)}`
      if (nodeId === DEFAULT_NODE_ID) continue
      upsertOne(nodeId, `${m.name} (本机 DSH)`, { provider: m.provider, model: m.id })
    }

    this.knownNodeIds.clear()
    for (const id of nextKnownIds) this.knownNodeIds.add(id)
    return upserted
  }
}
