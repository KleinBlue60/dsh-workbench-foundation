import { execFile, spawn, type ChildProcess } from 'node:child_process'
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
  onStderr?: (chunk: string) => void
}

const MAX_STDERR_TAIL_CHARS = 8 * 1024

const STRIPPED_EXACT_ENV_KEYS = new Set([
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'ELECTRON_RUN_AS_NODE',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'RUBYOPT',
  'PERL5OPT',
  'BASH_ENV',
])

const SENSITIVE_ENV_KEY_RE =
  /^(?:DSH_.*|(?:OPENAI|ANTHROPIC|DEEPSEEK|GEMINI|GOOGLE_API|AZURE_OPENAI|COHERE|MISTRAL|HF_TOKEN|HUGGING_FACE|AWS_SECRET|AWS_ACCESS|AWS_SESSION|GH_TOKEN|GITHUB_TOKEN|GITLAB_TOKEN|NPM_TOKEN)_?.*|.*(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE_KEY).*)$/i

/**
 * Strips host credentials, runtime injection variables (NODE_OPTIONS, LD_PRELOAD,
 * ELECTRON_RUN_AS_NODE), model API keys, and DSH_* variables before spawning isolated stdio nodes.
 */
export function buildSanitizedChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const clean: Record<string, string> = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (STRIPPED_EXACT_ENV_KEYS.has(key.toUpperCase())) continue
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

async function killProcessTreeAsync(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (!pid || pid <= 0) return

  if (process.platform === 'win32') {
    const failed = await new Promise<boolean>((resolve) => {
      execFile(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, timeout: 5000 },
        (err) => resolve(Boolean(err)),
      )
    })
    if (failed && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL')
      } catch {
        // Process already exited
      }
    }
    return
  }

  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      // Process already exited
    }
  }
}

interface ManagedStdioProcess {
  spec: StdioNodeSpec
  child: ChildProcess
  transport: StdioTransport
  stderrTail: string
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
      detached: process.platform !== 'win32',
    })

    if (!child.stdin || !child.stdout) {
      await killProcessTreeAsync(child)
      throw new Error(`Failed to open stdio pipes for node "${spec.id}"`)
    }

    const transport = new StdioTransport({
      input: child.stdout,
      output: child.stdin,
    })

    const record: ManagedStdioProcess = { spec, child, transport, stderrTail: '' }
    this.children.set(spec.id, record)

    // Continuously drain stderr to prevent 4–64 KiB OS pipe buffer deadlocks.
    child.stderr?.on('data', (chunk: Buffer | string) => {
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      const combined = record.stderrTail + text
      record.stderrTail =
        combined.length > MAX_STDERR_TAIL_CHARS
          ? combined.slice(-MAX_STDERR_TAIL_CHARS)
          : combined
      if (spec.onStderr) {
        try {
          spec.onStderr(text)
        } catch {
          // Ignore callback errors
        }
      }
    })

    let spawnError: Error | undefined
    child.once('error', (err) => {
      spawnError = err instanceof Error ? err : new Error(String(err))
      if (this.children.get(spec.id) === record) {
        this.children.delete(spec.id)
      }
      void transport.close()
    })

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
      throw spawnError ?? err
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
      timer.unref?.()
      record.child.once('exit', () => {
        clearTimeout(timer)
        resolve(true)
      })
    })

    if (!exited) {
      await killProcessTreeAsync(record.child)
    }
  }

  async stopAll(): Promise<void> {
    const ids = Array.from(this.children.keys())
    await Promise.all(ids.map((id) => this.stopNode(id)))
  }
}
