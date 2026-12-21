import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PROTOCOL_VERSION,
  type NodeManifest,
  type TransportChannel,
  type WireFrame,
} from '@workbench/protocol'
import {
  IrohClientTransport,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from '@workbench/transport-iroh'
import {
  DeviceCapabilityBus,
  IrohGatewayBridge,
  apply,
  type DshCordisContext,
  type IrohEndpointLike,
} from '../src/index.js'

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')

function makeMockRes() {
  let statusCode = 0
  let body = ''
  const res = {
    writeHead(status: number) {
      statusCode = status
      return res
    },
    end(chunk?: string) {
      if (chunk) body += chunk
    },
  }
  return {
    res: res as unknown as ServerResponse,
    getStatus: () => statusCode,
    getBody: () => JSON.parse(body || '{}') as Record<string, unknown>,
  }
}

async function waitFor<T>(
  predicate: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 5000,
  label = 'condition',
): Promise<T> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    const val = await predicate()
    if (val) return val
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error(`Timed out waiting for ${label}`)
}

function makeRemoteManifest(nodeId: string): NodeManifest {
  return {
    protocolVersion: PROTOCOL_VERSION,
    nodeId,
    name: `Iroh Peer ${nodeId}`,
    version: '0.2.0',
    trustTier: 'remote-node',
    provides: [
      { id: 'peer.ping', kind: 'command', description: 'Ping peer', exposeToAgent: true },
    ],
  }
}

describe('@workbench/dsh-gateway IrohGatewayBridge', () => {
  const buses: DeviceCapabilityBus[] = []
  const bridges: IrohGatewayBridge[] = []

  afterEach(async () => {
    await Promise.all(bridges.map((b) => b.stop()))
    await Promise.all(buses.map((b) => b.dispose()))
    bridges.length = 0
    buses.length = 0
  })

  it('attaches incoming iroh channels as remote-node and exposes safe status metadata', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    let emitChannel: ((ch: TransportChannel) => void) | undefined
    const allowed: string[] = []
    let stopped = false

    const fakeEndpoint: IrohEndpointLike = {
      endpointId: 'abc123peerid',
      ticket: 'fake-ticket-v1',
      async start() {},
      async stop() {
        stopped = true
      },
      onChannel(handler) {
        emitChannel = handler
        return () => {
          emitChannel = undefined
        }
      },
      async allowPeer(id) {
        allowed.push(id)
      },
      async revokePeer(id) {
        const idx = allowed.indexOf(id)
        if (idx >= 0) allowed.splice(idx, 1)
      },
      async listAllowedPeers() {
        return [...allowed]
      },
    }

    const bridge = new IrohGatewayBridge(bus, { enabled: true }, fakeEndpoint)
    bridges.push(bridge)

    const status = await bridge.start()
    expect(status).toEqual({
      enabled: true,
      endpointId: 'abc123peerid',
      ticket: 'fake-ticket-v1',
    })

    await bridge.allowPeer('peer-xyz')
    expect(allowed).toEqual(['peer-xyz'])

    const frameHandlers = new Set<(frame: WireFrame) => void>()
    const closeHandlers = new Set<(reason?: string) => void>()
    const sent: WireFrame[] = []

    const fakeChannel: TransportChannel = {
      kind: 'iroh',
      async send(frame) {
        sent.push(frame)
      },
      onFrame(h) {
        frameHandlers.add(h)
        return () => frameHandlers.delete(h)
      },
      onClose(h) {
        closeHandlers.add(h)
        return () => closeHandlers.delete(h)
      },
      async close() {
        for (const h of closeHandlers) h('closed')
      },
    }

    emitChannel?.(fakeChannel)
    for (const h of frameHandlers) {
      h({ type: 'hello', manifest: makeRemoteManifest('iroh-device-1') })
    }
    await new Promise((r) => setTimeout(r, 20))

    expect(sent.some((f) => f.type === 'hello:ack' && f.ok)).toBe(true)
    expect(bus.listNodes()).toEqual([
      expect.objectContaining({
        transportKind: 'iroh',
        manifest: expect.objectContaining({
          nodeId: 'iroh-device-1',
          trustTier: 'remote-node',
        }),
      }),
    ])

    await bridge.stop()
    expect(stopped).toBe(true)
  })

  it('resolves real @workbench/transport-iroh without injectedEndpoint and completes E2E bus handshake & RPC', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    const bridge = new IrohGatewayBridge(bus, {
      enabled: true,
      relayMode: 'disabled',
    })
    bridges.push(bridge)

    const status = await bridge.start()
    expect(status.enabled).toBe(true)
    expect(status.endpointId).toBeTruthy()
    expect(status.ticket).toBeTruthy()
    expect(status.error).toBeUndefined()

    // Derive client EndpointId deterministically, allow it on the bridge, and connect over real QUIC
    const clientKey = loadOrCreateSecretKeyHex()
    const clientEndpointId = deriveEndpointIdFromSecretKeyHex(clientKey)

    await bridge.allowPeer(clientEndpointId)

    const client = new IrohClientTransport({
      ticket: status.ticket!,
      secretKeyHex: clientKey,
      relayMode: 'disabled',
    })
    const clientFrames: WireFrame[] = []
    client.onFrame((frame) => {
      clientFrames.push(frame)
      if (frame.type === 'rpc:req') {
        void client.send({
          type: 'rpc:res',
          id: frame.id,
          ok: true,
          data: { pong: frame.params },
        })
      }
    })

    try {
      await client.open()
      await client.send({ type: 'hello', manifest: makeRemoteManifest('real-iroh-node') })
      await waitFor(
        () => clientFrames.find((f) => f.type === 'hello:ack' && f.ok),
        5000,
        'real iroh hello:ack',
      )

      const res = await bus.invoke('real-iroh-node', 'peer.ping', { v: 42 })
      expect(res).toEqual({ pong: { v: 42 } })
    } finally {
      await client.close()
    }
  })

  it('reports irohBridge.start errors via ctx.logger and status endpoint instead of swallowing them', async () => {
    const loggedErrors: Array<{ scope: string; args: unknown[] }> = []
    const cleanups: Array<() => void> = []
    let routeHandler:
      | ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void)
      | undefined

    const mockCtx: DshCordisContext = {
      logger(scope = '') {
        return {
          error(...args: unknown[]) {
            loggedErrors.push({ scope, args })
          },
        }
      },
      effect(factory) {
        cleanups.push(factory())
      },
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            inject: mockCtx.inject,
            effect: mockCtx.effect,
            webServer: {
              register(opts) {
                routeHandler = opts.handler
                return () => {}
              },
            },
          })
        }
      },
    }

    // Invalid hex key forces irohBridge.start() to fail deterministically
    apply(mockCtx, {
      wsEnabled: false,
      iroh: {
        enabled: true,
        relayMode: 'disabled',
        secretKeyHex: 'not-a-valid-32-byte-hex-secret',
      },
    })

    await waitFor(() => loggedErrors.length > 0, 5000, 'ctx.logger error on irohBridge.start failure')
    expect(loggedErrors[0]?.scope).toBe('workbench-device-gateway')
    expect(String(loggedErrors[0]?.args[0])).toContain('irohBridge.start failed')

    expect(routeHandler).toBeDefined()
    const mockRes = makeMockRes()
    await routeHandler!({ headers: {} } as IncomingMessage, mockRes.res, {
      principal: { kind: 'owner' },
    })
    expect(mockRes.getStatus()).toBe(200)
    const body = mockRes.getBody() as { ok: boolean; iroh?: { enabled: boolean; error?: string } }
    expect(body.ok).toBe(true)
    expect(body.iroh?.enabled).toBe(true)
    expect(typeof body.iroh?.error).toBe('string')
    expect(body.iroh!.error!.length).toBeGreaterThan(0)

    for (const fn of cleanups) fn()
  })

  it('deduplicates concurrent IrohGatewayBridge.start() calls and isolates start -> stop -> start races', async () => {
    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    // 1. Injected endpoint: concurrent start() invokes endpoint.start() exactly once
    let startCalls = 0
    let stopCalls = 0
    const slowEndpoint: IrohEndpointLike = {
      endpointId: 'dedup-peer-id',
      ticket: 'dedup-ticket',
      async start() {
        startCalls += 1
        await new Promise((r) => setTimeout(r, 40))
      },
      async stop() {
        stopCalls += 1
      },
      onChannel() {
        return () => {}
      },
      async allowPeer() {},
      async revokePeer() {},
      async listAllowedPeers() {
        return []
      },
    }
    const bridge1 = new IrohGatewayBridge(bus, { enabled: true }, slowEndpoint)
    bridges.push(bridge1)

    const [stA, stB] = await Promise.all([bridge1.start(), bridge1.start()])
    expect(startCalls).toBe(1)
    expect(stopCalls).toBe(0)
    expect(stA).toEqual(stB)
    expect(stA.endpointId).toBe('dedup-peer-id')

    // 2. Real transport-iroh: concurrent start() creates a single QUIC endpoint
    const bridgeReal = new IrohGatewayBridge(bus, { enabled: true, relayMode: 'disabled' })
    bridges.push(bridgeReal)
    const [realA, realB] = await Promise.all([bridgeReal.start(), bridgeReal.start()])
    expect(realA.endpointId).toBeTruthy()
    expect(realA.endpointId).toBe(realB.endpointId)
    expect(realA.ticket).toBe(realB.ticket)

    // 3. start() -> stop() while in flight: stale start cleans up its endpoint instead of leaking
    let staleStopped = 0
    let staleUnsubbed = 0
    const abortEndpoint: IrohEndpointLike = {
      endpointId: 'abort-peer-id',
      ticket: 'abort-ticket',
      async start() {
        await new Promise((r) => setTimeout(r, 60))
      },
      async stop() {
        staleStopped += 1
      },
      onChannel() {
        return () => {
          staleUnsubbed += 1
        }
      },
      async allowPeer() {},
      async revokePeer() {},
      async listAllowedPeers() {
        return []
      },
    }
    const bridgeAbort = new IrohGatewayBridge(bus, { enabled: true }, abortEndpoint)
    bridges.push(bridgeAbort)
    const abortedStart = bridgeAbort.start()
    await new Promise((r) => setTimeout(r, 10))
    await bridgeAbort.stop()
    await abortedStart
    expect(staleStopped).toBe(1)
    expect(staleUnsubbed).toBe(1)
    expect(bridgeAbort.getStatus().endpointId).toBeUndefined()

    // 4. start() -> stop() -> start() race: stale first start unsubscribes without stopping active restart
    let callIdx = 0
    let raceStopped = 0
    let raceUnsubbed = 0
    const raceEndpoint: IrohEndpointLike = {
      endpointId: 'race-peer-id',
      ticket: 'race-ticket',
      async start() {
        const my = ++callIdx
        await new Promise((r) => setTimeout(r, my === 1 ? 80 : 15))
      },
      async stop() {
        raceStopped += 1
      },
      onChannel() {
        return () => {
          raceUnsubbed += 1
        }
      },
      async allowPeer() {},
      async revokePeer() {},
      async listAllowedPeers() {
        return []
      },
    }
    const bridgeRace = new IrohGatewayBridge(bus, { enabled: true }, raceEndpoint)
    bridges.push(bridgeRace)
    const staleStart = bridgeRace.start()
    await new Promise((r) => setTimeout(r, 10))
    await bridgeRace.stop()
    const freshStart = bridgeRace.start()
    await Promise.all([staleStart, freshStart])
    expect(raceUnsubbed).toBe(1)
    expect(raceStopped).toBe(0)
    expect(bridgeRace.getStatus().endpointId).toBe('race-peer-id')
  })

  it('handles isolated file: copy without @workbench/transport-iroh cleanly (no error when disabled, clean error when enabled)', () => {
    const isoDir = mkdtempSync(resolve(tmpdir(), 'dsh-gw-iso-'))
    try {
      mkdirSync(resolve(isoDir, 'lib'), { recursive: true })
      copyFileSync(resolve(PKG_ROOT, 'lib', 'index.js'), resolve(isoDir, 'lib', 'index.js'))
      copyFileSync(resolve(PKG_ROOT, 'package.json'), resolve(isoDir, 'package.json'))

      const entryUrl = pathToFileURL(resolve(isoDir, 'lib', 'index.js')).href
      const script = `
        const mod = await import(${JSON.stringify(entryUrl)});
        const loggedErrors = [];
        const cleanups = [];
        let routeHandler;
        const makeCtx = () => ({
          logger() {
            return { error: (...args) => loggedErrors.push(args.map(String)) };
          },
          effect(fn) { cleanups.push(fn()); },
          inject(deps, cb) {
            if (deps.includes('webServer')) {
              cb({
                inject() {},
                effect(fn) { cleanups.push(fn()); },
                webServer: {
                  register(opts) { routeHandler = opts.handler; return () => {}; },
                },
              });
            }
          },
        });

        mod.apply(makeCtx(), { wsEnabled: false });
        await new Promise((r) => setTimeout(r, 40));
        const disabledErrors = loggedErrors.length;
        for (const fn of cleanups.splice(0)) fn();

        mod.apply(makeCtx(), { wsEnabled: false, iroh: { enabled: true, relayMode: 'disabled' } });
        for (let i = 0; i < 50 && loggedErrors.length === 0; i++) {
          await new Promise((r) => setTimeout(r, 20));
        }
        let body = '';
        await routeHandler({ headers: {} }, { writeHead() {}, end(chunk) { body += chunk || ''; } }, { principal: { kind: 'owner' } });
        for (const fn of cleanups.splice(0)) fn();
        console.log(JSON.stringify({ disabledErrors, loggedErrors, httpBody: JSON.parse(body) }));
      `
      const proc = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: isoDir,
        encoding: 'utf8',
        timeout: 10_000,
      })
      expect(proc.status).toBe(0)
      const result = JSON.parse(proc.stdout.trim()) as {
        disabledErrors: number
        loggedErrors: string[][]
        httpBody: { ok: boolean; iroh?: { enabled: boolean; error?: string } }
      }
      expect(result.disabledErrors).toBe(0)
      expect(result.loggedErrors.length).toBeGreaterThan(0)
      expect(result.loggedErrors[0]?.[0]).toContain('irohBridge.start failed')
      expect(result.httpBody.ok).toBe(true)
      expect(result.httpBody.iroh?.enabled).toBe(true)
      expect(result.httpBody.iroh?.error).toContain('@workbench/transport-iroh')
    } finally {
      rmSync(isoDir, { recursive: true, force: true })
    }
  })

  it('falls back to console.error when ctx.logger is absent and resolves @workbench/transport-iroh from built DSH bundle', async () => {
    const builtPath = resolve(PKG_ROOT, 'lib', 'index.js')
    const cleanups: Array<() => void> = []
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    try {
      const bundleMod = (await import(`${pathToFileURL(builtPath).href}?t=${Date.now()}`)) as {
        apply: typeof apply
      }

      // 1. Built bundle resolves real @workbench/transport-iroh directly
      let okRoute:
        | ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void)
        | undefined
      const okCtx: DshCordisContext = {
        effect(factory) {
          cleanups.push(factory())
        },
        inject(deps, cb) {
          if (deps.includes('webServer')) {
            cb({
              inject: okCtx.inject,
              effect: okCtx.effect,
              webServer: {
                register(opts) {
                  okRoute = opts.handler
                  return () => {}
                },
              },
            })
          }
        },
      }
      bundleMod.apply(okCtx, {
        wsEnabled: false,
        iroh: { enabled: true, relayMode: 'disabled' },
      })

      const startedStatus = await waitFor(async () => {
        if (!okRoute) return false
        const r = makeMockRes()
        await okRoute({ headers: {} } as IncomingMessage, r.res, { principal: { kind: 'owner' } })
        const b = r.getBody() as { iroh?: { endpointId?: string; ticket?: string; error?: string } }
        if (b.iroh?.error) throw new Error(`Bundle iroh failed: ${b.iroh.error}`)
        return b.iroh?.endpointId && b.iroh?.ticket ? b.iroh : false
      }, 8000, 'built bundle iroh start')
      expect(startedStatus).toBeTruthy()

      // 2. Built bundle without ctx.logger logs startup failures via console.error
      const errCtx: DshCordisContext = {
        effect(factory) {
          cleanups.push(factory())
        },
        inject() {},
      }
      bundleMod.apply(errCtx, {
        wsEnabled: false,
        iroh: { enabled: true, relayMode: 'disabled', secretKeyHex: 'bad-hex' },
      })
      await waitFor(() => consoleSpy.mock.calls.length > 0, 5000, 'console.error fallback')
      expect(String(consoleSpy.mock.calls[0]?.[0])).toContain('irohBridge.start failed')
    } finally {
      for (const fn of cleanups) fn()
      consoleSpy.mockRestore()
    }
  })

  it('resolves @workbench/transport-iroh from built DSH bundle loaded through a symlinked plugin directory', async () => {
    const tmpParent = mkdtempSync(resolve(tmpdir(), 'dsh-gw-link-'))
    const linkedPluginDir = resolve(tmpParent, 'dsh-gateway-link')
    const cleanups: Array<() => void> = []

    try {
      symlinkSync(PKG_ROOT, linkedPluginDir, process.platform === 'win32' ? 'junction' : 'dir')
      const linkedEntry = resolve(linkedPluginDir, 'lib', 'index.js')
      const bundleMod = (await import(`${pathToFileURL(linkedEntry).href}?t=${Date.now()}`)) as {
        apply: typeof apply
      }

      let okRoute:
        | ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void)
        | undefined
      const okCtx: DshCordisContext = {
        effect(factory) {
          cleanups.push(factory())
        },
        inject(deps, cb) {
          if (deps.includes('webServer')) {
            cb({
              inject: okCtx.inject,
              effect: okCtx.effect,
              webServer: {
                register(opts) {
                  okRoute = opts.handler
                  return () => {}
                },
              },
            })
          }
        },
      }
      bundleMod.apply(okCtx, {
        wsEnabled: false,
        iroh: { enabled: true, relayMode: 'disabled' },
      })

      const startedStatus = await waitFor(async () => {
        if (!okRoute) return false
        const r = makeMockRes()
        await okRoute({ headers: {} } as IncomingMessage, r.res, { principal: { kind: 'owner' } })
        const b = r.getBody() as { iroh?: { endpointId?: string; ticket?: string; error?: string } }
        if (b.iroh?.error) throw new Error(`Symlinked bundle iroh failed: ${b.iroh.error}`)
        return b.iroh?.endpointId && b.iroh?.ticket ? b.iroh : false
      }, 8000, 'symlinked built bundle iroh start')
      expect(startedStatus).toBeTruthy()
    } finally {
      for (const fn of cleanups) fn()
      try {
        unlinkSync(linkedPluginDir)
      } catch {
        // Ignore if junction was not created
      }
      rmSync(tmpParent, { recursive: true, force: true })
    }
  })
})
