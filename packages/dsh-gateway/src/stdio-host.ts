import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import type { NodeManifest } from '@workbench/protocol'
import { StdioTransport } from '@workbench/node-sdk'
import type { DeviceCapabilityBus } from './bus.js'

export interface StdioNodeSpec {
  id: string
  command: string
  args?: string[]
  cwd?: string
  env?: Record<string, string>
  handshakeTimeoutMs?: number
}

const SENSITIVE_ENV_KEY_RE = /^(DSH_.*|.*(?:API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL).*)$/i

/**
 * Strips host credentials and DSH_* variables before spawning isolated stdio atomic nodes.
 */
export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY_RE.test(key)) continue
    clean[key] = value
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      clean[key] = value
    }
  }
  return clean
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // Process already exited
  }
}

interface ManagedStdioProcess {
  spec: StdioNodeSpec
  child: ChildProcess
  transport: StdioTransport
}

/**
 * Spawns and manages local stdio atomic child processes under `isolated-proc` trust tier.
 */
export class StdioNodeHost {
  private readonly bus: DeviceCapabilityBus
  private readonly children = new Map<string, ManagedStdioProcess>()

  constructor(bus: DeviceCapabilityBus) {
    this.bus = bus
  }

  async startNode(spec: StdioNodeSpec): Promise<NodeManifest> {
    if (this.children.has(spec.id)) {
      throw new Error(`Stdio node "${spec.id}" is already running`)
    }

    const child = spawn(spec.command, spec.args ?? [], {
      cwd: spec.cwd,
      env: buildSanitizedChildEnv(process.env, spec.env),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })

    if (!child.stdin || !child.stdout) {
      killProcessTree(child)
      throw new Error(`Failed to open stdio pipes for node "${spec.id}"`)
    }

    const transport = new StdioTransport({
      input: child.stdout,
      output: child.stdin,
    })

    const record: ManagedStdioProcess = { spec, child, transport }
    this.children.set(spec.id, record)

    child.once('exit', () => {
      if (this.children.get(spec.id) === record) {
        this.children.delete(spec.id)
      }
      void transport.close()
    })

    try {
      const manifest = await this.bus.attachTransport(transport, {
        expectedTrustTier: 'isolated-proc',
        handshakeTimeoutMs: spec.handshakeTimeoutMs ?? 10_000,
      })
      return manifest
    } catch (err) {
      await this.stopNode(spec.id)
      throw err
    }
  }

  async stopNode(id: string): Promise<void> {
    const record = this.children.get(id)
    if (!record) return
    this.children.delete(id)

    await record.transport.close().catch(() => {})
    try {
      record.child.stdin?.end()
    } catch {
      // Ignore stdin end errors
    }

    if (record.child.exitCode !== null || record.child.killed) {
      return
    }

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 600)
      record.child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })

    if (!exited) {
      killProcessTree(record.child)
    }
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.children.keys())
    await Promise.all(ids.map((id) => this.stopNode(id)))
  }
}
