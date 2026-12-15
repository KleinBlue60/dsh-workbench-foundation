import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { extname } from 'node:path'
import { resolveCommandPath } from '@workbench/kernel'

function quoteWindowsCmdArg(arg: string): string {
  if (arg === '') return '""'
  if (!/[\s"&|<>^()]/.test(arg)) return arg
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

/**
 * Spawns a CLI executable safely across platforms.
 * On Windows, `.cmd` / `.bat` shims are wrapped with `windowsVerbatimArguments: true`
 * and outer `cmd.exe /d /s /c "..."` quoting so executable paths AND arguments
 * containing spaces both work without MSVCRT `\"` corruption.
 */
export function spawnSafeCli(command: string, args: string[], options: SpawnOptions): ChildProcess {
  const resolved = resolveCommandPath(command) ?? command
  if (process.platform === 'win32') {
    const ext = extname(resolved).toLowerCase()
    if (ext === '.cmd' || ext === '.bat') {
      const comspec = process.env.ComSpec || 'cmd.exe'
      const quotedExe = /[\s"&|<>^()]/.test(resolved) ? `"${resolved}"` : resolved
      const quotedArgs = args.map(quoteWindowsCmdArg)
      const innerCmd = [quotedExe, ...quotedArgs].join(' ')
      return spawn(comspec, ['/d', '/s', '/c', `"${innerCmd}"`], {
        ...options,
        shell: false,
        windowsVerbatimArguments: true,
      })
    }
  }
  return spawn(resolved, args, { ...options, shell: false })
}

/**
 * Executes an arbitrary shell command string safely across platforms.
 * On Windows, uses `cmd.exe /d /s /c "<commandLine>"` with `windowsVerbatimArguments: true`
 * so embedded double quotes (e.g. `node -e "console.log(123)"` or `echo "a b" "c d"`)
 * are not mangled into literal `\"` by libuv.
 */
export function spawnSafeShell(commandLine: string, options: SpawnOptions): ChildProcess {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe'
    return spawn(comspec, ['/d', '/s', '/c', `"${commandLine}"`], {
      ...options,
      shell: false,
      windowsVerbatimArguments: true,
    })
  }
  return spawn('sh', ['-c', commandLine], {
    ...options,
    shell: false,
  })
}
