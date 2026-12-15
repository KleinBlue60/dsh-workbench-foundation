import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { DeviceCapabilityBus, StdioNodeHost } from '../src/index.js'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..')
const ECHO_NODE_ENTRY = resolve(REPO_ROOT, 'packages', 'node-sdk', 'dist', 'examples', 'stdio-echo-node.js')

describe('@workbench/dsh-gateway stdio isolated-proc E2E', () => {
  const hosts: StdioNodeHost[] = []
  const buses: DeviceCapabilityBus[] = []

  afterEach(async () => {
    await Promise.all(hosts.map((h) => h.stopAll()))
    await Promise.all(buses.map((b) => b.dispose()))
    hosts.length = 0
    buses.length = 0
  })

  it('spawns stdio child, handles RPC/state/stream, strips parent secrets, and enforces fail-closed + monotonic guards', async () => {
    const prevDshSecret = process.env.DSH_FAKE_SECRET
    const prevApiKey = process.env.TEST_API_KEY
    process.env.DSH_FAKE_SECRET = 'must-not-leak'
    process.env.TEST_API_KEY = 'must-not-leak-either'

    try {
      const bus = new DeviceCapabilityBus({
        policy: {
          rules: [],
          allowWildcardAll: false,
        },
      })
      buses.push(bus)

      const receivedStreams: unknown[] = []
      bus.onStream((frame) => {
        receivedStreams.push(frame.payload)
      })

      bus.registerLocalNode(
        {
          protocolVersion: '2.0.0',
          nodeId: 'host-local',
          name: 'Local Host Service',
          version: '0.2.0',
          trustTier: 'owner-inproc',
          provides: [{ id: 'host.ping', kind: 'command', description: 'Host ping' }],
        },
        {
          'host.ping': () => ({ pong: true }),
        },
      )

      const host = new StdioNodeHost(bus)
      hosts.push(host)

      const manifest = await host.startNode({
        id: 'demo-stdio-echo',
        command: process.execPath,
        args: [ECHO_NODE_ENTRY],
      })
      expect(manifest.nodeId).toBe('demo-stdio-echo')
      expect(manifest.trustTier).toBe('isolated-proc')

      // Owner calls child RPC -> allowed & verifies sanitized env + state + stream
      const echoRes = (await bus.invoke('demo-stdio-echo', 'demo.echo', { hello: 'v2' })) as {
        echo: { hello: string }
        count: number
        envLeaked: { hasDshSecret: boolean; hasTestApiKey: boolean }
      }
      expect(echoRes.echo).toEqual({ hello: 'v2' })
      expect(echoRes.count).toBe(1)
      expect(echoRes.envLeaked).toEqual({ hasDshSecret: false, hasTestApiKey: false })

      await new Promise((r) => setTimeout(r, 30))
      expect(bus.getState('demo-stdio-echo', 'demo.counter')?.data).toEqual({ count: 1 })
      expect(receivedStreams.length).toBeGreaterThanOrEqual(1)

      // Child attempts unauthorized RPC to host-local -> fail-closed ACCESS_DENIED (no-allow)
      await expect(
        bus.invoke('demo-stdio-echo', 'demo.probe_call', {
          targetNodeId: 'host-local',
          method: 'host.ping',
        }),
      ).rejects.toThrow(/ACCESS_DENIED: no-allow/)

      // Monotonic guard deny cannot be bypassed by later abstain guard
      bus.addGuard((req) =>
        req.action === 'rpc:demo.echo' ? { kind: 'deny', reason: 'estop-locked' } : { kind: 'abstain' },
      )
      bus.addGuard(() => ({ kind: 'abstain' }))

      await expect(bus.invoke('demo-stdio-echo', 'demo.echo', { x: 1 })).rejects.toThrow(
        /ACCESS_DENIED: estop-locked/,
      )
    } finally {
      if (prevDshSecret === undefined) delete process.env.DSH_FAKE_SECRET
      else process.env.DSH_FAKE_SECRET = prevDshSecret
      if (prevApiKey === undefined) delete process.env.TEST_API_KEY
      else process.env.TEST_API_KEY = prevApiKey
    }
  })
})
