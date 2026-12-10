/**
 * Process-tree lifecycle and Node.js runtime probing utilities for `@workbench/dsh-bridge`.
 *
 * Enforces RT-03 (Windows graceful IPC shutdown + taskkill /T /F + CIM tree fallback),
 * RT-32 (Node >= 22 fallback probing), and C8 forward baseline checks (`^24.22.3 || >=26.13.1`).
 */

import { execFileSync, spawn } from 'node:child_process'

export function isAlive(child) {
  return Boolean(child) && child.exitCode === null && child.signalCode === null
}

/**
 * Ordered launcher candidates: configured nodePath, PATH `node`, DSH_NODE_EXECUTABLE,
 * then the DSH Electron executable run with `ELECTRON_RUN_AS_NODE=1`.
 */
export function nodeCandidates(cfg) {
  const list = []
  const pushUnique = (command, runAsNode) => {
    const trimmed = String(command || '').trim()
    if (!trimmed) return
    const taken = list.some((entry) => entry.command.toLowerCase() === trimmed.toLowerCase())
    if (!taken) list.push({ command: trimmed, runAsNode })
  }
  if (cfg.nodePath) pushUnique(cfg.nodePath, false)
  pushUnique('node', false)
  if (process.env.DSH_NODE_EXECUTABLE) pushUnique(process.env.DSH_NODE_EXECUTABLE, true)
  if (process.execPath) pushUnique(process.execPath, true)
  return list
}

export function parseNodeSemver(versionText) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(versionText || '').trim())
  if (!m) return null
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  }
}

/**
 * Forward-compatible check for DSH v0.2.3-alpha.2+ `engines.node`:
 * `^24.22.3 || >=26.13.1` (C8).
 */
export function meetsDsh023NodeBaseline(versionText) {
  const v = parseNodeSemver(versionText)
  if (!v) return false
  if (v.major === 24) {
    return v.minor > 22 || (v.minor === 22 && v.patch >= 3)
  }
  if (v.major === 26) {
    return v.minor > 13 || (v.minor === 13 && v.patch >= 1)
  }
  return v.major > 26
}

export function probeCandidateNodeVersion(candidate) {
  try {
    const env = { ...process.env }
    if (candidate.runAsNode) env.ELECTRON_RUN_AS_NODE = '1'
    else delete env.ELECTRON_RUN_AS_NODE
    return execFileSync(candidate.command, ['-p', 'process.versions.node'], {
      env,
      windowsHide: true,
      timeout: 3000,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return null
  }
}

export function candidateSupportsNode22(candidate) {
  const out = probeCandidateNodeVersion(candidate)
  if (!out) return false
  const v = parseNodeSemver(out)
  return Boolean(v && v.major >= 22)
}

export function isNodeRuntimeIncompatError(stderrText) {
  if (!stderrText) return false
  return /node:sqlite|ERR_UNKNOWN_BUILTIN_MODULE|Unsupported engine|Cannot find module ['"]node:sqlite['"]/i.test(
    stderrText,
  )
}

export function waitExit(child, timeoutMs) {
  if (!isAlive(child)) return Promise.resolve(true)
  return new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      child.removeListener('exit', onExit)
      resolveExit(!isAlive(child))
    }, timeoutMs)
    timer.unref?.()
    const onExit = () => {
      clearTimeout(timer)
      resolveExit(true)
    }
    child.once('exit', onExit)
  })
}

export function killWindowsTreeViaCim(pid, sync) {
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
      execFileSync('powershell.exe', args, { windowsHide: true, stdio: 'ignore', timeout: 3000 })
    } catch {}
    return
  }
  try {
    const ps = spawn('powershell.exe', args, { windowsHide: true, stdio: 'ignore' })
    ps.on('error', () => {})
    ps.unref?.()
  } catch {}
}

export function forceKill(child) {
  if (!isAlive(child)) return
  try {
    if (process.platform === 'win32' && child.pid) {
      const pid = child.pid
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      })
      const fallback = () => {
        if (isAlive(child)) {
          // RT-03: CIM process tree fallback before SIGKILL so grandchildren are not orphaned
          killWindowsTreeViaCim(pid, false)
          try {
            child.kill('SIGKILL')
          } catch {}
        }
      }
      killer.on('error', fallback)
      killer.on('exit', (code) => {
        if (code !== 0) fallback()
      })
      killer.unref?.()
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

export function forceKillSync(child) {
  if (!isAlive(child)) return
  try {
    if (process.platform === 'win32' && child.pid) {
      const pid = child.pid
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
      if (!taskkillOk || isAlive(child)) {
        killWindowsTreeViaCim(pid, true)
      }
      if (isAlive(child)) {
        try {
          child.kill('SIGKILL')
        } catch {}
      }
    } else {
      child.kill('SIGKILL')
    }
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {}
  }
}

export function truncateLine(line) {
  const text = String(line)
  return text.length > 500 ? `${text.slice(0, 500)}…` : text
}

export function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}
