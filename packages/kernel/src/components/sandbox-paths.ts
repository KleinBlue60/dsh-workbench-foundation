import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { type Dirent, readdirSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import net from 'node:net'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import {
  checkPathWithinRoot,
  isWithinPath,
  resolveRealRoot,
  safeJoin,
} from '../services/fs-fence.js'

export { checkPathWithinRoot, isWithinPath, resolveRealRoot, safeJoin }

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
  } catch (err: unknown) {
    const e = err as { stdout?: unknown; stderr?: unknown; message?: unknown } | undefined
    return {
      ok: false,
      stdout: String(e?.stdout ?? ''),
      stderr: String(e?.stderr ?? e?.message ?? ''),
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
