import { PROTOCOL_VERSION } from '@workbench/protocol'
import { DeviceNode } from '../node-client.js'
import { StdioTransport } from '../transport-stdio.js'

let counter = 0

const node = new DeviceNode({
  manifest: {
    protocolVersion: PROTOCOL_VERSION,
    nodeId: 'demo-stdio-echo',
    name: 'Demo Stdio Echo Node',
    version: '0.2.0',
    trustTier: 'isolated-proc',
    provides: [
      {
        id: 'demo.echo',
        kind: 'command',
        description: 'Echoes input parameters and emits a state update plus stream tick.',
        exposeToAgent: true,
        sideEffects: 'none',
      },
      {
        id: 'demo.secret_admin',
        kind: 'command',
        description: 'Internal-only command never exposed to LLM agents.',
        exposeToAgent: false,
        sideEffects: 'write',
      },
      {
        id: 'demo.probe_call',
        kind: 'command',
        description: 'Forwards an RPC call to another node to verify bus access control.',
        exposeToAgent: false,
        sideEffects: 'none',
      },
      {
        id: 'demo.counter',
        kind: 'state',
        description: 'Number of echo calls handled.',
      },
      {
        id: 'demo.ticks',
        kind: 'stream',
        description: 'High-frequency echo tick stream.',
      },
    ],
  },
})

node.handleCommand('demo.echo', async (params) => {
  counter += 1
  await node.publishState('demo.counter', { count: counter })
  await node.sendStream('demo-channel', 'demo.ticks', { tick: counter, params })
  return {
    echo: params ?? null,
    count: counter,
    envLeaked: {
      hasDshSecret: 'DSH_FAKE_SECRET' in process.env,
      hasTestApiKey: 'TEST_API_KEY' in process.env,
    },
  }
})

node.handleCommand('demo.secret_admin', async () => {
  return { admin: true }
})

node.handleCommand('demo.probe_call', async (params) => {
  const req = (params ?? {}) as { targetNodeId: string; method: string; args?: unknown }
  return node.invoke(req.targetNodeId, req.method, req.args)
})

const transport = new StdioTransport()

async function main() {
  await node.connect(transport)
  await node.publishState('demo.counter', { count: counter })
}

main().catch((err) => {
  process.stderr.write(`[stdio-echo-node] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
  process.exit(1)
})
