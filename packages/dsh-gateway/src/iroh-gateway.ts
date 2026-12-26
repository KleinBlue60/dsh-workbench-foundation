import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, parse, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { TransportChannel } from '@workbench/protocol'
import type { DeviceCapabilityBus } from './bus.js'
import type { IrohPairingStore } from './iroh-pairing-store.js'
import {
  TenantWebManager,
  type DshCommandSpec,
  type TenantWebInstanceConfig,
  type TenantWebPublicStatus,
} from './tenant-web-manager.js'

export interface IrohPeerTenantBinding {
  tenantId: string
  allowedNodeIds?: string[]
  tunnelTargetPort?: number
}

export interface IrohTunnelConfig {
  enabled?: boolean
  alpn?: string
  maxStreamsPerPeer?: number
  idleTimeoutMs?: number
}

export interface IrohTenantWebConfig {
  enabled?: boolean
  baseHomeDir: string
  dshCommand?: DshCommandSpec
  startupTimeoutMs?: number
  tenants?: Record<string, Omit<TenantWebInstanceConfig, 'tenantId'>>
}

export interface IrohGatewayConfig {
  enabled?: boolean
  secretKeyPath?: string
  secretKeyHex?: string
  relayMode?: 'default' | 'custom' | 'disabled'
  relayUrls?: string[]
  allowedPeerIds?: string[]
  peerTenants?: Record<string, IrohPeerTenantBinding>
  alpn?: string
  maxFrameBytes?: number
  handshakeTimeoutMs?: number
  tunnel?: IrohTunnelConfig
  tenantWeb?: IrohTenantWebConfig
  pairingStore?: IrohPairingStore
}

export interface IrohEndpointLike {
  readonly endpointId: string
  readonly ticket: string
  readonly tunnelTicket?: string
  start(): Promise<void>
  stop(): Promise<void>
  onChannel(handler: (channel: TransportChannel) => void): () => void
  allowPeer(endpointId: string): Promise<void>
  revokePeer(endpointId: string): Promise<void>
  listAllowedPeers(): Promise<string[]>
  openPairingWindow?(token: string, ttlMs?: number): Promise<string>
  closePairingWindow?(): Promise<void> | void
  listPendingPairings?():
    | Promise<Array<{ endpointId: string; label?: string; receivedAtMs: number }>>
    | Array<{ endpointId: string; label?: string; receivedAtMs: number }>
  setPeerTunnelTarget?(endpointId: string, targetPort: number): Promise<void>
  clearPeerTunnelTarget?(endpointId: string): Promise<void>
  getPeerTunnelTarget?(endpointId: string): Promise<number | undefined>
  getActiveTunnelStreamCount?(endpointId: string): Promise<number>
}

export interface IrohGatewayStatus {
  enabled: boolean
  endpointId?: string
  ticket?: string
  tunnelTicket?: string
  tenantWeb?: TenantWebPublicStatus[]
  error?: string
}

const IROH_TRANSPORT_PKG = '@workbench/transport-iroh'

interface IrohTransportEndpointOptionsLike {
  secretKeyPath?: string
  secretKeyHex?: string
  relayMode?: 'default' | 'custom' | 'disabled'
  relayUrls?: string[]
  allowedPeerIds?: string[]
  alpn?: string
  maxFrameBytes?: number
  tunnel?: {
    enabled?: boolean
    alpn?: string
    maxStreamsPerPeer?: number
    idleTimeoutMs?: number
    peerTargets?: Record<string, number>
  }
}

interface IrohTransportModuleLike {
  IrohServerEndpoint: new (opts: IrohTransportEndpointOptionsLike) => IrohEndpointLike
}

function isTargetModuleNotFoundError(err: unknown, pkgName: string): boolean {
  if (!err || typeof err !== 'object') return false
  const code = (err as { code?: unknown }).code
  if (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'MODULE_NOT_FOUND') return false
  const msg = err instanceof Error ? err.message : String(err)
  return msg.includes(pkgName)
}

function extractExportTarget(val: unknown): string | undefined {
  if (typeof val === 'string') return val
  if (!val || typeof val !== 'object') return undefined
  const obj = val as Record<string, unknown>
  for (const key of ['import', 'node', 'default']) {
    if (key in obj) {
      const found = extractExportTarget(obj[key])
      if (found) return found
    }
  }
  return undefined
}

function resolvePackageEsmEntry(pkgDir: string): string | undefined {
  const pkgJsonPath = resolve(pkgDir, 'package.json')
  if (!existsSync(pkgJsonPath)) return undefined
  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8')) as {
      main?: unknown
      exports?: Record<string, unknown> | string
    }
    let rel: string | undefined
    if (typeof pkg.exports === 'string') {
      rel = pkg.exports
    } else if (pkg.exports && typeof pkg.exports === 'object') {
      rel = extractExportTarget('.' in pkg.exports ? pkg.exports['.'] : pkg.exports)
    }
    if (!rel && typeof pkg.main === 'string') {
      rel = pkg.main
    }
    const candidate = resolve(pkgDir, rel ?? './dist/index.js')
    return existsSync(candidate) ? candidate : undefined
  } catch {
    return undefined
  }
}

function findRealpathFallbackEntry(): string | undefined {
  let realEntry: string
  try {
    realEntry = realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return undefined
  }

  let dir = dirname(realEntry)
  const root = parse(dir).root
  while (true) {
    const nmPkgDir = resolve(dir, 'node_modules', '@workbench', 'transport-iroh')
    const entry = resolvePackageEsmEntry(nmPkgDir)
    if (entry) return entry
    if (dir === root) break
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
  }

  // Monorepo sibling fallback: packages/dsh-gateway/{src,lib} -> packages/transport-iroh/dist/index.js
  const siblingPkgDir = resolve(dirname(realEntry), '..', '..', 'transport-iroh')
  return resolvePackageEsmEntry(siblingPkgDir)
}

async function loadIrohTransportModule(): Promise<IrohTransportModuleLike> {
  try {
    return (await import(IROH_TRANSPORT_PKG)) as IrohTransportModuleLike
  } catch (primaryErr) {
    if (!isTargetModuleNotFoundError(primaryErr, IROH_TRANSPORT_PKG)) {
      throw primaryErr
    }

    const fallbackEntry = findRealpathFallbackEntry()
    if (fallbackEntry) {
      return (await import(pathToFileURL(fallbackEntry).href)) as IrohTransportModuleLike
    }

    const detail = primaryErr instanceof Error ? primaryErr.message : String(primaryErr)
    throw new Error(
      `Failed to resolve optional transport "${IROH_TRANSPORT_PKG}". Ensure @workbench/transport-iroh is installed and built: ${detail}`,
    )
  }
}

/**
 * Attaches native Rust iroh QUIC peer channels to `DeviceCapabilityBus`
 * under the `remote-node` trust tier with strict EndpointId allowlist enforcement.
 */
function normalizeEndpointId(endpointId: string): string {
  return endpointId.trim().toLowerCase()
}

function validateTunnelTargetPort(port: number): number {
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`INVALID_TUNNEL_PORT: port must be an integer in 1..65535, got ${port}`)
  }
  return port
}

export class IrohGatewayBridge {
  private readonly bus: DeviceCapabilityBus
  private readonly config: IrohGatewayConfig
  private readonly multiTenantEnabled: boolean
  private readonly peerTenantsMap = new Map<string, IrohPeerTenantBinding>()
  private readonly pairingStore?: IrohPairingStore
  private tenantWebManager?: TenantWebManager
  private endpoint?: IrohEndpointLike
  private unsubChannel?: () => void
  private readonly injectedEndpoint?: IrohEndpointLike
  private lastError?: string
  private startPromise?: Promise<IrohGatewayStatus>
  private lifecycleEpoch = 0

  constructor(
    bus: DeviceCapabilityBus,
    config: IrohGatewayConfig = {},
    injectedEndpoint?: IrohEndpointLike,
    pairingStore?: IrohPairingStore,
  ) {
    this.bus = bus
    this.config = config
    this.injectedEndpoint = injectedEndpoint
    this.pairingStore = pairingStore ?? config.pairingStore
    this.multiTenantEnabled = config.peerTenants !== undefined
    if (config.peerTenants) {
      for (const [peerId, binding] of Object.entries(config.peerTenants)) {
        const norm = normalizeEndpointId(peerId)
        if (norm) {
          if (binding.tunnelTargetPort !== undefined) {
            validateTunnelTargetPort(binding.tunnelTargetPort)
          }
          this.peerTenantsMap.set(norm, { ...binding })
        }
      }
      this.assertNoCrossTenantPortCollisions()
    }
  }

  private assertNoCrossTenantPortCollisions(
    candidatePeerId?: string,
    candidateBinding?: IrohPeerTenantBinding,
  ): void {
    const portOwners = new Map<number, string>()
    for (const [peerId, binding] of this.peerTenantsMap.entries()) {
      if (candidatePeerId && peerId === candidatePeerId) continue
      if (binding.tunnelTargetPort === undefined) continue
      const existing = portOwners.get(binding.tunnelTargetPort)
      if (existing && existing !== binding.tenantId) {
        throw new Error(
          `DUPLICATE_TENANT_TUNNEL_PORT: port ${binding.tunnelTargetPort} cannot be shared between tenants "${existing}" and "${binding.tenantId}"`,
        )
      }
      portOwners.set(binding.tunnelTargetPort, binding.tenantId)
    }
    if (candidateBinding?.tunnelTargetPort !== undefined) {
      const existing = portOwners.get(candidateBinding.tunnelTargetPort)
      if (existing && existing !== candidateBinding.tenantId) {
        throw new Error(
          `DUPLICATE_TENANT_TUNNEL_PORT: port ${candidateBinding.tunnelTargetPort} cannot be shared between tenants "${existing}" and "${candidateBinding.tenantId}"`,
        )
      }
    }
  }

  getTenantWebManager(): TenantWebManager | undefined {
    return this.tenantWebManager
  }

  getPairingStore(): IrohPairingStore | undefined {
    return this.pairingStore
  }

  getPeerTunnelTargetPort(endpointId: string): number | undefined {
    return this.peerTenantsMap.get(normalizeEndpointId(endpointId))?.tunnelTargetPort
  }

  getStatus(): IrohGatewayStatus {
    const tenantWeb = this.tenantWebManager?.listPublicStatuses()
    if (!this.endpoint) {
      const base: IrohGatewayStatus = { enabled: Boolean(this.config.enabled) }
      if (this.lastError !== undefined) base.error = this.lastError
      if (tenantWeb && tenantWeb.length > 0) base.tenantWeb = tenantWeb
      return base
    }
    const status: IrohGatewayStatus = {
      enabled: true,
      endpointId: this.endpoint.endpointId,
      ticket: this.endpoint.ticket,
    }
    if (this.endpoint.tunnelTicket !== undefined) {
      status.tunnelTicket = this.endpoint.tunnelTicket
    }
    if (tenantWeb && tenantWeb.length > 0) {
      status.tenantWeb = tenantWeb
    }
    return status
  }

  private async ensureTenantWebInstances(): Promise<void> {
    const cfg = this.config.tenantWeb
    if (!cfg?.enabled) return

    const manager = new TenantWebManager({
      baseHomeDir: cfg.baseHomeDir,
      dshCommand: cfg.dshCommand,
      startupTimeoutMs: cfg.startupTimeoutMs,
    })
    this.tenantWebManager = manager

    const tenantIds = new Set<string>(Object.keys(cfg.tenants ?? {}))
    for (const binding of this.peerTenantsMap.values()) {
      tenantIds.add(binding.tenantId)
    }

    for (const tenantId of tenantIds) {
      const tenantCfg = cfg.tenants?.[tenantId] ?? {}
      const pinnedPort = Array.from(this.peerTenantsMap.values()).find(
        (b) => b.tenantId === tenantId && b.tunnelTargetPort !== undefined,
      )?.tunnelTargetPort
      const started = await manager.startTenant({
        ...tenantCfg,
        tenantId,
        port: tenantCfg.port ?? pinnedPort ?? 0,
      })
      for (const [peerId, binding] of this.peerTenantsMap.entries()) {
        if (binding.tenantId === tenantId && binding.tunnelTargetPort === undefined) {
          this.peerTenantsMap.set(peerId, { ...binding, tunnelTargetPort: started.port })
        }
      }
    }
    this.assertNoCrossTenantPortCollisions()
  }

  private collectPeerTunnelTargets(): Record<string, number> | undefined {
    const out: Record<string, number> = {}
    let count = 0
    for (const [peerId, binding] of this.peerTenantsMap.entries()) {
      if (binding.tunnelTargetPort !== undefined) {
        out[peerId] = binding.tunnelTargetPort
        count += 1
      }
    }
    return count > 0 ? out : undefined
  }

  private hydrateFromPairingStore(): {
    effectiveAllowedPeers: string[] | undefined
    revokedPeerIds: string[]
  } {
    const revokedSet = new Set<string>()
    const persistedPeerIds: string[] = []

    if (this.pairingStore) {
      for (const tomb of this.pairingStore.listRevocations()) {
        const norm = normalizeEndpointId(tomb.endpointId)
        if (!norm) continue
        revokedSet.add(norm)
        this.peerTenantsMap.delete(norm)
      }

      for (const rec of this.pairingStore.listPeers()) {
        const norm = normalizeEndpointId(rec.endpointId)
        if (!norm || revokedSet.has(norm)) continue
        if (rec.tenantId) {
          if (rec.tunnelTargetPort !== undefined) {
            validateTunnelTargetPort(rec.tunnelTargetPort)
          }
          const binding: IrohPeerTenantBinding = {
            tenantId: rec.tenantId,
            allowedNodeIds: rec.allowedNodeIds ? [...rec.allowedNodeIds] : undefined,
            tunnelTargetPort: rec.tunnelTargetPort,
          }
          this.assertNoCrossTenantPortCollisions(norm, binding)
          this.peerTenantsMap.set(norm, binding)
        }
        if (!this.multiTenantEnabled || this.peerTenantsMap.has(norm)) {
          persistedPeerIds.push(norm)
        }
      }
    }

    const staticAllowed = this.config.allowedPeerIds
      ?.map(normalizeEndpointId)
      .filter((id) => id.length > 0 && !revokedSet.has(id))

    let effectiveAllowedPeers: string[] | undefined
    if (this.multiTenantEnabled) {
      const staticTenantIds = Object.keys(this.config.peerTenants ?? {})
        .map(normalizeEndpointId)
        .filter((id) => id.length > 0 && !revokedSet.has(id))
      const baseStatic =
        staticAllowed !== undefined
          ? staticTenantIds.filter((id) => new Set(staticAllowed).has(id))
          : staticTenantIds
      effectiveAllowedPeers = Array.from(new Set([...baseStatic, ...persistedPeerIds]))
    } else if (staticAllowed !== undefined || persistedPeerIds.length > 0 || revokedSet.size > 0) {
      effectiveAllowedPeers = Array.from(new Set([...(staticAllowed ?? []), ...persistedPeerIds]))
    }

    return {
      effectiveAllowedPeers,
      revokedPeerIds: Array.from(revokedSet),
    }
  }

  async start(): Promise<IrohGatewayStatus> {
    if (this.endpoint) return this.getStatus()
    if (this.startPromise) return this.startPromise

    const myEpoch = ++this.lifecycleEpoch
    this.lastError = undefined

    const run = (async (): Promise<IrohGatewayStatus> => {
      let unsub: (() => void) | undefined
      try {
        const { effectiveAllowedPeers, revokedPeerIds } = this.hydrateFromPairingStore()
        await this.ensureTenantWebInstances()
        if (this.lifecycleEpoch !== myEpoch) {
          await this.tenantWebManager?.stopAll().catch(() => {})
          this.tenantWebManager = undefined
          return this.getStatus()
        }

        let endpoint = this.injectedEndpoint
        const tunnelEnabled = Boolean(this.config.tunnel?.enabled)
        const peerTargets = this.collectPeerTunnelTargets()
        if (!endpoint) {
          const mod = await loadIrohTransportModule()
          if (this.lifecycleEpoch !== myEpoch) {
            await this.tenantWebManager?.stopAll().catch(() => {})
            this.tenantWebManager = undefined
            return this.getStatus()
          }
          endpoint = new mod.IrohServerEndpoint({
            secretKeyPath: this.config.secretKeyPath,
            secretKeyHex: this.config.secretKeyHex,
            relayMode: this.config.relayMode,
            relayUrls: this.config.relayUrls,
            allowedPeerIds: effectiveAllowedPeers,
            alpn: this.config.alpn,
            maxFrameBytes: this.config.maxFrameBytes,
            tunnel: tunnelEnabled
              ? {
                  enabled: true,
                  alpn: this.config.tunnel?.alpn,
                  maxStreamsPerPeer: this.config.tunnel?.maxStreamsPerPeer,
                  idleTimeoutMs: this.config.tunnel?.idleTimeoutMs,
                  peerTargets,
                }
              : undefined,
          })
        }

        unsub = endpoint.onChannel((channel) => {
          const rawPeerId = (channel as { remoteEndpointId?: unknown }).remoteEndpointId
          const remoteEndpointId =
            typeof rawPeerId === 'string' && rawPeerId.trim().length > 0
              ? normalizeEndpointId(rawPeerId)
              : undefined
          const binding = remoteEndpointId
            ? this.peerTenantsMap.get(remoteEndpointId)
            : undefined
          if (this.multiTenantEnabled && !binding) {
            void channel.close().catch(() => {})
            return
          }
          void this.bus
            .attachTransport(channel, {
              expectedTrustTier: 'remote-node',
              handshakeTimeoutMs: this.config.handshakeTimeoutMs ?? 10_000,
              tenantId: binding?.tenantId,
              peerEndpointId: remoteEndpointId,
              allowedNodeIds: binding?.allowedNodeIds,
            })
            .catch(() => {
              // Handshake errors already close the channel cleanly
            })
        })

        await endpoint.start()

        if (this.lifecycleEpoch !== myEpoch) {
          unsub()
          if (this.endpoint !== endpoint) {
            await endpoint.stop().catch(() => {})
          }
          return this.getStatus()
        }

        if (this.injectedEndpoint) {
          if (this.pairingStore) {
            for (const revokedId of revokedPeerIds) {
              await endpoint.revokePeer(revokedId).catch(() => {})
            }
            for (const peerId of effectiveAllowedPeers ?? []) {
              await endpoint.allowPeer(peerId)
            }
          }
          if (tunnelEnabled && peerTargets && endpoint.setPeerTunnelTarget) {
            for (const [peerId, port] of Object.entries(peerTargets)) {
              await endpoint.setPeerTunnelTarget(peerId, port)
            }
          }
          if (this.lifecycleEpoch !== myEpoch) {
            unsub()
            if (this.endpoint !== endpoint) {
              await endpoint.stop().catch(() => {})
            }
            return this.getStatus()
          }
        }

        this.unsubChannel = unsub
        this.endpoint = endpoint
        return this.getStatus()
      } catch (err) {
        unsub?.()
        if (this.lifecycleEpoch === myEpoch) {
          this.lastError = err instanceof Error ? err.message : String(err)
          await this.tenantWebManager?.stopAll().catch(() => {})
          this.tenantWebManager = undefined
        }
        throw err
      }
    })()

    this.startPromise = run
    try {
      return await run
    } finally {
      if (this.startPromise === run) {
        this.startPromise = undefined
      }
    }
  }

  async allowPeer(endpointId: string, binding?: IrohPeerTenantBinding): Promise<void> {
    if (!this.endpoint) throw new Error('IrohGatewayBridge is not started')
    if (this.multiTenantEnabled && !binding) {
      throw new Error(
        'PEER_TENANT_REQUIRED: binding with tenantId is required when peerTenants is enabled',
      )
    }
    const norm = normalizeEndpointId(endpointId)
    let normalizedBinding: IrohPeerTenantBinding | undefined
    if (binding) {
      normalizedBinding = { ...binding }
      if (normalizedBinding.tunnelTargetPort !== undefined) {
        validateTunnelTargetPort(normalizedBinding.tunnelTargetPort)
      } else if (this.tenantWebManager) {
        const managedPort = this.tenantWebManager.getTenantPort(normalizedBinding.tenantId)
        if (managedPort !== undefined) {
          normalizedBinding.tunnelTargetPort = managedPort
        }
      }
      this.assertNoCrossTenantPortCollisions(norm, normalizedBinding)
    }

    await this.endpoint.allowPeer(norm)

    if (normalizedBinding) {
      if (normalizedBinding.tunnelTargetPort !== undefined && this.endpoint.setPeerTunnelTarget) {
        try {
          await this.endpoint.setPeerTunnelTarget(norm, normalizedBinding.tunnelTargetPort)
        } catch (err) {
          await this.endpoint.revokePeer(norm).catch(() => {})
          throw err
        }
      }
      this.peerTenantsMap.set(norm, normalizedBinding)
    }
  }

  async revokePeer(endpointId: string): Promise<void> {
    if (!this.endpoint) throw new Error('IrohGatewayBridge is not started')
    const norm = normalizeEndpointId(endpointId)
    this.peerTenantsMap.delete(norm)
    try {
      await this.endpoint.revokePeer(norm)
    } finally {
      await this.bus.disconnectNodesByPeer(norm)
    }
  }

  async listAllowedPeers(): Promise<string[]> {
    if (!this.endpoint) throw new Error('IrohGatewayBridge is not started')
    return this.endpoint.listAllowedPeers()
  }

  async openPairingWindow(token: string, ttlMs = 60_000): Promise<string> {
    if (!this.endpoint) throw new Error('IrohGatewayBridge is not started')
    if (typeof this.endpoint.openPairingWindow !== 'function') {
      throw new Error('Iroh endpoint does not support openPairingWindow')
    }
    return this.endpoint.openPairingWindow(token, ttlMs)
  }

  async closePairingWindow(): Promise<void> {
    if (!this.endpoint?.closePairingWindow) return
    await this.endpoint.closePairingWindow()
  }

  async listPendingPairings(): Promise<
    Array<{ endpointId: string; label?: string; receivedAtMs: number }>
  > {
    if (!this.endpoint?.listPendingPairings) return []
    return await this.endpoint.listPendingPairings()
  }

  async stop(): Promise<void> {
    this.lifecycleEpoch += 1
    this.startPromise = undefined
    this.unsubChannel?.()
    this.unsubChannel = undefined
    const ep = this.endpoint
    this.endpoint = undefined
    const mgr = this.tenantWebManager
    this.tenantWebManager = undefined
    if (ep) {
      await ep.stop().catch(() => {})
    }
    if (mgr) {
      await mgr.stopAll().catch(() => {})
    }
  }
}
