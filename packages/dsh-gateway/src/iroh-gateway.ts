import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, parse, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { TransportChannel } from '@workbench/protocol'
import type { DeviceCapabilityBus } from './bus.js'

export interface IrohGatewayConfig {
  enabled?: boolean
  secretKeyPath?: string
  secretKeyHex?: string
  relayMode?: 'default' | 'disabled'
  allowedPeerIds?: string[]
  alpn?: string
  maxFrameBytes?: number
  handshakeTimeoutMs?: number
}

export interface IrohEndpointLike {
  readonly endpointId: string
  readonly ticket: string
  start(): Promise<void>
  stop(): Promise<void>
  onChannel(handler: (channel: TransportChannel) => void): () => void
  allowPeer(endpointId: string): Promise<void>
  revokePeer(endpointId: string): Promise<void>
  listAllowedPeers(): Promise<string[]>
}

export interface IrohGatewayStatus {
  enabled: boolean
  endpointId?: string
  ticket?: string
  error?: string
}

const IROH_TRANSPORT_PKG = '@workbench/transport-iroh'

interface IrohTransportModuleLike {
  IrohServerEndpoint: new (
    opts: Omit<IrohGatewayConfig, 'enabled' | 'handshakeTimeoutMs'>,
  ) => IrohEndpointLike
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
export class IrohGatewayBridge {
  private readonly bus: DeviceCapabilityBus
  private readonly config: IrohGatewayConfig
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
  ) {
    this.bus = bus
    this.config = config
    this.injectedEndpoint = injectedEndpoint
  }

  getStatus(): IrohGatewayStatus {
    if (!this.endpoint) {
      if (this.lastError !== undefined) {
        return { enabled: Boolean(this.config.enabled), error: this.lastError }
      }
      return { enabled: Boolean(this.config.enabled) }
    }
    return {
      enabled: true,
      endpointId: this.endpoint.endpointId,
      ticket: this.endpoint.ticket,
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
        let endpoint = this.injectedEndpoint
        if (!endpoint) {
          const mod = await loadIrohTransportModule()
          if (this.lifecycleEpoch !== myEpoch) {
            return this.getStatus()
          }
          endpoint = new mod.IrohServerEndpoint({
            secretKeyPath: this.config.secretKeyPath,
            secretKeyHex: this.config.secretKeyHex,
            relayMode: this.config.relayMode,
            allowedPeerIds: this.config.allowedPeerIds,
            alpn: this.config.alpn,
            maxFrameBytes: this.config.maxFrameBytes,
          })
        }

        unsub = endpoint.onChannel((channel) => {
          void this.bus
            .attachTransport(channel, {
              expectedTrustTier: 'remote-node',
              handshakeTimeoutMs: this.config.handshakeTimeoutMs ?? 10_000,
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

        this.unsubChannel = unsub
        this.endpoint = endpoint
        return this.getStatus()
      } catch (err) {
        unsub?.()
        if (this.lifecycleEpoch === myEpoch) {
          this.lastError = err instanceof Error ? err.message : String(err)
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

  async allowPeer(endpointId: string): Promise<void> {
    if (!this.endpoint) throw new Error('IrohGatewayBridge is not started')
    await this.endpoint.allowPeer(endpointId)
  }

  async revokePeer(endpointId: string): Promise<void> {
    if (!this.endpoint) throw new Error('IrohGatewayBridge is not started')
    await this.endpoint.revokePeer(endpointId)
  }

  async stop(): Promise<void> {
    this.lifecycleEpoch += 1
    this.startPromise = undefined
    this.unsubChannel?.()
    this.unsubChannel = undefined
    const ep = this.endpoint
    this.endpoint = undefined
    if (ep) {
      await ep.stop().catch(() => {})
    }
  }
}
