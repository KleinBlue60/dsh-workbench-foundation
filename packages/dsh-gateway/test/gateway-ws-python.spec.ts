import { spawn, spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  DeviceCapabilityBus,
  DshToolBridge,
  WsGatewayServer,
  type DshToolDefinition,
} from '../src/index.js'

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..')
const PYTHON_NODE_SCRIPT = resolve(REPO_ROOT, 'examples', 'python-node', 'device_node.py')

function resolvePythonBinary(): string {
  const candidates = [process.env.WORKBENCH_PYTHON, 'python3', 'python'].filter(
    (c): c is string => typeof c === 'string' && c.trim().length > 0,
  )
  for (const cmd of candidates) {
    const res = spawnSync(cmd, ['--version'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 3000,
    })
    const out = `${res.stdout ?? ''}${res.stderr ?? ''}`
    if (res.status === 0 && /Python 3\./i.test(out)) {
      return cmd
    }
  }
  throw new Error('PYTHON3_NOT_FOUND: unable to locate Python 3 executable')
}

describe('@workbench/dsh-gateway WS + Python cross-language E2E', () => {
  const servers: WsGatewayServer[] = []
  const buses: DeviceCapabilityBus[] = []
  const procs: Array<{ pid?: number; kill: (sig?: NodeJS.Signals) => boolean }> = []

  afterEach(async () => {
    for (const child of procs) {
      if (child.pid && process.platform === 'win32') {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
        })
      } else {
        try {
          child.kill('SIGKILL')
        } catch {
          // Ignore
        }
      }
    }
    procs.length = 0
    await Promise.all(servers.map((s) => s.stop()))
    await Promise.all(buses.map((b) => b.dispose()))
    servers.length = 0
    buses.length = 0
  })

  it('rejects query tokens & bad auth, connects Python WS node, exposes only allowlisted agent tools, and blocks unauthorized RPC', async () => {
    const bus = new DeviceCapabilityBus({
      policy: {
        rules: [
          {
            nodeId: 'py-sensor-node',
            allowActions: [],
            // Allow sensor.read AND list sensor.calibrate (which has exposeToAgent: false!)
            allowAgentTools: ['sensor.read', 'sensor.calibrate'],
          },
          {
            nodeId: 'dsh-agent',
            allowActions: ['rpc:sensor.read'],
          },
        ],
        allowWildcardAll: false,
      },
    })
    buses.push(bus)

    bus.registerLocalNode(
      {
        protocolVersion: '2.0.0',
        nodeId: 'host-owner',
        name: 'Host Owner',
        version: '0.2.0',
        trustTier: 'owner-inproc',
        provides: [{ id: 'host.secret_op', kind: 'command', description: 'Owner only' }],
      },
      {
        'host.secret_op': () => ({ secret: 'ok' }),
      },
    )

    const registeredTools = new Map<string, DshToolDefinition>()
    const bridge = new DshToolBridge(
      bus,
      {
        register(def) {
          registeredTools.set(def.name, def)
          return () => registeredTools.delete(def.name)
        },
      },
      'lazy',
    )
    bridge.start()

    const gw = new WsGatewayServer(bus, { host: '127.0.0.1', port: 0 })
    servers.push(gw)
    await gw.start()

    // 1. Reject query token on HTTP & WS
    const queryRes = await fetch(`http://127.0.0.1:${gw.port}/nodes?token=${gw.authToken}`)
    expect(queryRes.status).toBe(400)
    expect(await queryRes.json()).toMatchObject({ code: 'TOKEN_IN_QUERY_FORBIDDEN' })

    const unauthHttp = await fetch(`http://127.0.0.1:${gw.port}/nodes`, {
      headers: { Authorization: 'Bearer wrong-token' },
    })
    expect(unauthHttp.status).toBe(401)

    const badWsStatus = await new Promise<number>((resolve, reject) => {
      const badWs = new WebSocket(gw.wsUrl, { headers: { Authorization: 'Bearer wrong' } })
      badWs.once('open', () => {
        badWs.close()
        reject(new Error('Should not open with bad token'))
      })
      badWs.once('unexpected-response', (_req, res) => {
        const statusCode = res.statusCode ?? 0
        res.resume()
        badWs.terminate()
        resolve(statusCode)
      })
      badWs.once('error', (err) => reject(err))
    })
    expect(badWsStatus).toBe(401)

    const streamPayloads: unknown[] = []
    bus.onStream((frame) => {
      streamPayloads.push(frame.payload)
    })

    // 2. Spawn real Python 3 WS node
    const pythonCmd = resolvePythonBinary()
    const py = spawn(
      pythonCmd,
      [PYTHON_NODE_SCRIPT, '--url', gw.wsUrl, '--token', gw.authToken, '--probe-unauthorized'],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    )
    procs.push(py)

    let stdoutBuf = ''
    let stderrBuf = ''
    const readyPromise = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Python node timeout. stdout=${stdoutBuf} stderr=${stderrBuf}`)),
        10_000,
      )
      py.stdout?.on('data', (chunk) => {
        stdoutBuf += chunk.toString('utf8')
        if (stdoutBuf.includes('READY') && stdoutBuf.includes('PROBE_RES:')) {
          clearTimeout(timer)
          resolve()
        }
      })
      py.stderr?.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8')
      })
      py.once('exit', (code) => {
        if (!stdoutBuf.includes('READY')) {
          clearTimeout(timer)
          reject(new Error(`Python node exited early (${code}): ${stderrBuf}`))
        }
      })
    })

    await readyPromise

    // 3. Verify Python unauthorized RPC probe was rejected fail-closed
    const probeLine = stdoutBuf
      .split(/\r?\n/)
      .find((line) => line.startsWith('PROBE_RES:'))
    expect(probeLine).toBeTruthy()
    const probeJson = JSON.parse(probeLine!.slice('PROBE_RES:'.length))
    expect(probeJson).toMatchObject({
      type: 'rpc:res',
      ok: false,
      error: { code: 'ACCESS_DENIED', message: 'no-allow' },
    })

    // 4. Verify state & stream pushed by Python node
    await new Promise((r) => setTimeout(r, 30))
    expect(bus.getState('py-sensor-node', 'sensor.status')?.data).toEqual({
      ready: true,
      runtime: 'python',
    })
    expect(streamPayloads.length).toBeGreaterThanOrEqual(1)

    // 5. Verify DshToolBridge only lists/invokes exposeToAgent=true + allowlisted tools
    const listTool = registeredTools.get('device__list_capabilities')
    const invokeTool = registeredTools.get('device__invoke')
    expect(listTool).toBeDefined()
    expect(invokeTool).toBeDefined()

    const listed = (await listTool!.execute({})) as Array<{ nodeId: string; method: string }>
    expect(listed).toHaveLength(1)
    expect(listed[0]).toMatchObject({ nodeId: 'py-sensor-node', method: 'sensor.read' })

    const readOut = await invokeTool!.execute({ nodeId: 'py-sensor-node', method: 'sensor.read' })
    expect(readOut).toEqual({ tempC: 24.5, unit: 'C', runtime: 'python' })

    // sensor.calibrate has exposeToAgent: false -> MUST be forbidden even though in allowAgentTools
    await expect(
      invokeTool!.execute({ nodeId: 'py-sensor-node', method: 'sensor.calibrate' }),
    ).rejects.toThrow(/AGENT_TOOL_FORBIDDEN/)

    bridge.dispose()
  })
})
