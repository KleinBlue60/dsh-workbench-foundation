import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { type Dirent, lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { readdir } from 'node:fs/promises'
import net from 'node:net'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.venv',
  'venv',
  '.git',
  'target',
  'dist',
  '.workbench-data',
  '.workbench-handoff',
  '.next',
  '__pycache__',
  '.turbo',
])

export const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024
export const DEFAULT_MAX_TOTAL_BYTES = 50 * 1024 * 1024

export function isWithinPath(targetPath: string, rootPath: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const t = norm(resolve(targetPath))
  const r = norm(resolve(rootPath))
  const prefix = r.endsWith(sep) ? r : r + sep
  return t === r || t.startsWith(prefix)
}

export function resolveRealRoot(absRoot: string): string | null {
  try {
    lstatSync(absRoot)
    return realpathSync(absRoot)
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return null
    try {
      lstatSync(absRoot)
      return null
    } catch {
      // Directory doesn't exist yet; resolve deepest existing ancestor
    }
    const parts: string[] = []
    let cur = absRoot
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) return absRoot
      parts.unshift(basename(cur))
      cur = parent
      try {
        lstatSync(cur)
        const realParent = realpathSync(cur)
        return join(realParent, ...parts)
      } catch (e: any) {
        if (e?.code !== 'ENOENT') return null
        try {
          lstatSync(cur)
          return null
        } catch {
          // Walk up further
        }
      }
    }
  }
}

/**
 * Resolves `relPath` strictly inside `rootDir` with both lexical prefix checking
 * and segment-by-segment `realpathSync` symlink containment (blocking dangling escapes too).
 */
export function safeJoin(rootDir: string, relPath: string): string | null {
  if (!rootDir || typeof relPath !== 'string') return null
  if (relPath.includes('\0') || /^[a-zA-Z]:/.test(relPath) || /^[/\\]{2}/.test(relPath)) {
    return null
  }
  const absRoot = resolve(rootDir)
  const cleanRel = normalize(relPath).replace(/^([/\\])+/, '')
  const lexicalTarget = resolve(absRoot, cleanRel)
  if (!isWithinPath(lexicalTarget, absRoot)) {
    return null
  }

  const realRoot = resolveRealRoot(absRoot)
  if (!realRoot) return null

  const relSegments = relative(absRoot, lexicalTarget)
    .split(sep)
    .filter((s) => s.length > 0 && s !== '.')

  let cur = absRoot
  for (const seg of relSegments) {
    cur = join(cur, seg)
    let lst: Stats
    try {
      lst = lstatSync(cur)
    } catch (err: any) {
      if (err?.code === 'ENOENT') break
      return null
    }
    if (!lst) return null
    try {
      const realCur = realpathSync(cur)
      if (!isWithinPath(realCur, realRoot)) {
        return null
      }
    } catch {
      return null
    }
  }

  return lexicalTarget
}

/**
 * Checks whether `candidatePath` (relative to `rootDir` or absolute) stays safely within `rootDir`.
 */
export function checkPathWithinRoot(
  rootDir: string,
  candidatePath: string,
): { allowed: boolean; resolvedPath?: string; reason?: string } {
  if (!candidatePath || candidatePath.includes('\0')) {
    return { allowed: false, reason: 'Invalid path' }
  }
  const absRoot = resolve(rootDir)
  const rel = isAbsolute(candidatePath) ? relative(absRoot, resolve(candidatePath)) : candidatePath
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { allowed: false, reason: `Path "${candidatePath}" escapes sandbox root "${absRoot}"` }
  }
  const joined = safeJoin(absRoot, rel || '.')
  if (!joined) {
    return { allowed: false, reason: `Symlink or traversal blocked for "${candidatePath}"` }
  }
  return { allowed: true, resolvedPath: joined }
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export async function runGit(
  cwd: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  try {
    const res = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
    })
    return { ok: true, stdout: res.stdout, stderr: res.stderr }
  } catch (err: any) {
    return {
      ok: false,
      stdout: String(err?.stdout ?? ''),
      stderr: String(err?.stderr ?? err?.message ?? ''),
    }
  }
}

export async function walkControlledFiles(
  rootDir: string,
  ignoreDirs: Set<string> = DEFAULT_IGNORE_DIRS,
  baseDir = rootDir,
  out: string[] = [],
): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (ignoreDirs.has(entry.name) || entry.isSymbolicLink()) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      await walkControlledFiles(full, ignoreDirs, baseDir, out)
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

export function walkFilesSyncControlled(
  rootDir: string,
  ignoreDirs: Set<string> = DEFAULT_IGNORE_DIRS,
  baseDir = rootDir,
  out: string[] = [],
): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (ignoreDirs.has(entry.name) || entry.isSymbolicLink()) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkFilesSyncControlled(full, ignoreDirs, baseDir, out)
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

export async function allocateLoopbackPort(): Promise<number> {
  return await new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address() as { port: number }
      srv.close(() => resolvePort(addr.port))
    })
  })
}

export function matchSimpleGlob(relPath: string, pattern: string): boolean {
  const normPath = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const normPat = pattern.replace(/\\/g, '/').replace(/^\/+/, '')
  const escaped = normPat
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '::DOUBLE_STAR::')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/::DOUBLE_STAR::/g, '.*')
  return new RegExp(`^${escaped}$`).test(normPath)
}
