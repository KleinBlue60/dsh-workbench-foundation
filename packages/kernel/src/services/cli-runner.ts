import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { delimiter, extname, isAbsolute, join } from 'node:path'
import { existsSync } from 'node:fs'
import { Context, Service } from 'cordis'

declare module 'cordis' {
  interface Context {
    procRunner: ProcRunnerService
  }
}

export function resolveCommandPath(command: string): string | null {
  if (!command) return null
  if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return existsSync(command) ? command : null
  }
  const pathEnv = process.env.PATH || ''
  const dirs = pathEnv.split(delimiter).filter(Boolean)
  const exts =
    process.platform === 'win32'
      ? (process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
      : ['']
  for (const dir of dirs) {
    const direct = join(dir, command)
    if (existsSync(direct)) return direct
    for (const ext of exts) {
      if (ext) {
        const upper = join(dir, `${command}${ext}`)
        if (existsSync(upper)) return upper
        const lower = join(dir, `${command}${ext.toLowerCase()}`)
        if (existsSync(lower)) return lower
      }
    }
  }
  return null
}

export function commandExists(command: string): boolean {
  return resolveCommandPath(command) !== null
}

export function spawnCommand(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const resolved = resolveCommandPath(command) ?? command
  if (process.platform === 'win32') {
    const ext = extname(resolved).toLowerCase()
    if (ext === '.cmd' || ext === '.bat') {
      return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', resolved, ...args], {
        ...options,
        shell: false,
      })
    }
  }
  return spawn(resolved, args, { ...options, shell: false })
}

/**
 * RT-03 Windows fallback: walk Win32_Process via CIM/PowerShell to terminate
 * an entire descendant tree when `taskkill` fails or is unavailable.
 */
function killWindowsTreeViaCim(pid: number, sync = false): void {
  if (!Number.isInteger(pid) || pid <= 0) return
  const psScript = [
    `$root = ${pid};`,
    '$all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId;',
    '$targets = New-Object System.Collections.Generic.List[int];',
    '$queue = New-Object System.Collections.Generic.Queue[int];',
    '$queue.Enqueue($root);',
    'while ($queue.Count -gt 0) {',
    '  $cur = $queue.Dequeue();',
    '  $targets.Add($cur);',
    '  foreach ($p in $all) { if ($p.ParentProcessId -eq $cur -and -not $targets.Contains($p.ProcessId)) { $queue.Enqueue([int]$p.ProcessId) } }',
    '}',
    'for ($i = $targets.Count - 1; $i -ge 0; $i--) { Stop-Process -Id $targets[$i] -Force -ErrorAction SilentlyContinue }',
  ].join(' ')

  const args = ['-NoProfile', '-NonInteractive', '-Command', psScript]
  if (sync) {
    try {
      execFileSync('powershell.exe', args, {
        windowsHide: true,
        stdio: 'ignore',
        timeout: 3000,
      })
    } catch {
      // Best-effort fallback
    }
    return
  }

  try {
    const ps = spawn('powershell.exe', args, {
      windowsHide: true,
      stdio: 'ignore',
    })
    ps.on('error', () => {})
    ps.unref?.()
  } catch {
    // Best-effort fallback
  }
}

export function killProcessTree(proc: ChildProcess | null | undefined, options?: { sync?: boolean }): void {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return
  const pid = proc.pid

  try {
    if (process.platform === 'win32' && pid) {
      if (options?.sync) {
        let taskkillOk = false
        try {
          execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 2500,
          })
          taskkillOk = true
        } catch {
          taskkillOk = false
        }
        if (!taskkillOk || (proc.exitCode === null && proc.signalCode === null)) {
          killWindowsTreeViaCim(pid, true)
        }
        if (proc.exitCode === null && proc.signalCode === null) {
          try {
            proc.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
        return
      }

      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      const runFallback = () => {
        if (proc.exitCode === null && proc.signalCode === null) {
          killWindowsTreeViaCim(pid, false)
          try {
            proc.kill('SIGKILL')
          } catch {
            // ignore
          }
        }
      }
      killer.on('error', runFallback)
      killer.on('exit', (code) => {
        if (code !== 0) runFallback()
      })
      killer.unref?.()
    } else {
      proc.kill('SIGTERM')
      if (!options?.sync) {
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try {
              proc.kill('SIGKILL')
            } catch {
              // ignore
            }
          }
        }, 1500).unref?.()
      }
    }
  } catch {
    try {
      proc.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
}

/**
 * comp-proc-runner — Pure domain-agnostic child process runner with tracked
 * Fiber cleanup and Windows process tree termination.
 */
export class ProcRunnerService extends Service {
  private activeProcs = new Map<string, ChildProcess>()
  private seq = 0

  constructor(ctx: Context) {
    super(ctx, 'procRunner')

    ctx.effect(() => () => {
      for (const proc of this.activeProcs.values()) {
        killProcessTree(proc)
      }
      this.activeProcs.clear()
    }, 'procRunner.cleanup()')
  }

  spawnTracked(
    command: string,
    args: string[],
    options: SpawnOptions = {},
    id?: string,
  ): { id: string; proc: ChildProcess; cancel: () => void } {
    const procId = id || `proc_${++this.seq}`
    const proc = spawnCommand(command, args, {
      windowsHide: true,
      ...options,
    })
    this.activeProcs.set(procId, proc)
    proc.once('exit', () => {
      if (this.activeProcs.get(procId) === proc) {
        this.activeProcs.delete(procId)
      }
    })
    return {
      id: procId,
      proc,
      cancel: () => this.cancel(procId),
    }
  }

  cancel(id: string): boolean {
    const proc = this.activeProcs.get(id)
    if (!proc) return false
    killProcessTree(proc)
    this.activeProcs.delete(id)
    return true
  }

  activeCount(): number {
    return this.activeProcs.size
  }
}
