import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, type Dirent, lstatSync, readdirSync, realpathSync, type Stats } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { basename, dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { computeLineDiff } from './telemetry.js'
import type { FileDiffSummary } from './types.js'

const execFileAsync = promisify(execFile)

export const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.workbench-data',
  '.next',
  'target',
  '__pycache__',
  '.turbo',
])

export const MAX_COPY_BYTES = 2 * 1024 * 1024
export const MAX_PATCH_CHARS = 16000
export const MAX_DIFF_PREVIEW_FILES = 200

export interface GitWorktreeChangeItem {
  repoRelPath: string
  oldRepoRelPath?: string
  displayPath: string
  status: 'modified' | 'added' | 'deleted'
  untracked: boolean
}

function isWithinPath(targetPath: string, rootPath: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const t = norm(targetPath)
  const r = norm(rootPath)
  const prefix = r.endsWith(sep) ? r : r + sep
  return t === r || t.startsWith(prefix)
}

function resolveRealRoot(absRoot: string): string | null {
  try {
    lstatSync(absRoot)
    return realpathSync(absRoot)
  } catch (err: any) {
    if (err?.code !== 'ENOENT') return null
    try {
      lstatSync(absRoot)
      // lstatSync succeeded while realpathSync threw ENOENT -> dangling symlink at root
      return null
    } catch {
      // absRoot itself does not exist yet; resolve deepest existing ancestor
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
 * Resolves `relPath` strictly inside `rootDir` with both lexical prefix check
 * and segment-by-segment `realpathSync` symlink fencing (blocking valid & dangling escapes).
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
      if (err?.code === 'ENOENT') {
        break
      }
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

export function isRegularFile(filePath: string): boolean {
  try {
    return lstatSync(filePath).isFile()
  } catch {
    return false
  }
}

export function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

export async function sha256File(filePath: string): Promise<string> {
  return await new Promise<string>((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', rejectHash)
  })
}

export function formatLargeFileDiff(input: {
  path: string
  status: FileDiffSummary['status']
  sizeBytes: number
  note: string
}): FileDiffSummary {
  const sizeMb = (input.sizeBytes / (1024 * 1024)).toFixed(2)
  return {
    path: input.path,
    status: input.status,
    additions: 0,
    deletions: 0,
    patch: `[大文件 ${sizeMb}MB (>2MB): ${input.note}]`,
    truncated: true,
    largeFileWarning: true,
    sizeBytes: input.sizeBytes,
  }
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

export function walkFilesSync(rootDir: string, baseDir = rootDir, out: string[] = []): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkFilesSync(full, baseDir, out)
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

export async function walkFilesAsync(
  rootDir: string,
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
    if (SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      await walkFilesAsync(full, baseDir, out)
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

export function normalizeSubdir(repoSubdir?: string): string {
  return (repoSubdir ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
}

export function isPathInSubdir(repoRelPath: string, repoSubdir?: string): boolean {
  const cleanSub = normalizeSubdir(repoSubdir)
  if (!cleanSub) return true
  const cleanRel = repoRelPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!cleanRel || cleanRel === '.' || cleanRel === '..' || cleanRel.startsWith('../')) {
    return false
  }
  return cleanRel === cleanSub || cleanRel.startsWith(`${cleanSub}/`)
}

export function toDisplayPath(repoRelPath: string, repoSubdir?: string): string {
  const cleanSub = normalizeSubdir(repoSubdir)
  if (!cleanSub) return repoRelPath
  if (repoRelPath === cleanSub) return '.'
  if (repoRelPath.startsWith(`${cleanSub}/`)) {
    return repoRelPath.slice(cleanSub.length + 1)
  }
  return relative(cleanSub, repoRelPath).replace(/\\/g, '/')
}

export function parsePorcelainZ(stdout: string, repoSubdir?: string): GitWorktreeChangeItem[] {
  const tokens = stdout.split('\0')
  const items: GitWorktreeChangeItem[] = []
  const hasSubdir = Boolean(normalizeSubdir(repoSubdir))

  for (let i = 0; i < tokens.length; i += 1) {
    const raw = tokens[i]
    if (!raw || raw.length < 4) continue
    const code = raw.slice(0, 2)
    const repoRelPath = raw.slice(3)
    if (!repoRelPath) continue

    const isRenameOrCopy =
      code[0] === 'R' || code[1] === 'R' || code[0] === 'C' || code[1] === 'C'
    let oldRepoRelPath: string | undefined
    if (isRenameOrCopy && i + 1 < tokens.length) {
      oldRepoRelPath = tokens[++i] || undefined
    }

    if (hasSubdir) {
      const newInSub = isPathInSubdir(repoRelPath, repoSubdir)
      const oldInSub = oldRepoRelPath ? isPathInSubdir(oldRepoRelPath, repoSubdir) : false
      if (!newInSub) {
        if ((code[0] === 'R' || code[1] === 'R') && oldInSub && oldRepoRelPath) {
          items.push({
            repoRelPath: oldRepoRelPath,
            displayPath: toDisplayPath(oldRepoRelPath, repoSubdir),
            status: 'deleted',
            untracked: false,
          })
        }
        continue
      }
      if (oldRepoRelPath && !oldInSub) {
        items.push({
          repoRelPath,
          displayPath: toDisplayPath(repoRelPath, repoSubdir),
          status: 'added',
          untracked: false,
        })
        continue
      }
    }

    if (code.includes('?')) {
      items.push({
        repoRelPath,
        displayPath: toDisplayPath(repoRelPath, repoSubdir),
        status: 'added',
        untracked: true,
      })
      continue
    }

    const status: FileDiffSummary['status'] = code.includes('D')
      ? 'deleted'
      : code[0] === 'A' || code[0] === 'C'
        ? 'added'
        : 'modified'

    items.push({
      repoRelPath,
      ...(code[0] === 'R' || code[1] === 'R' ? { oldRepoRelPath } : {}),
      displayPath: toDisplayPath(repoRelPath, repoSubdir),
      status,
      untracked: false,
    })
  }

  return items
}

export function formatUnifiedPatch(relPath: string, leftText: string, rightText: string): {
  additions: number
  deletions: number
  patch: string
  truncated: boolean
} {
  const diff = computeLineDiff(leftText, rightText, `a/${relPath}`, `b/${relPath}`)
  const lines: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`]
  for (const l of diff.lines) {
    if (l.type === 'add') lines.push(`+${l.text}`)
    else if (l.type === 'del') lines.push(`-${l.text}`)
    else lines.push(` ${l.text}`)
  }
  let patch = lines.join('\n')
  let truncated = false
  if (patch.length > MAX_PATCH_CHARS) {
    patch = `${patch.slice(0, MAX_PATCH_CHARS)}\n... [truncated]`
    truncated = true
  }
  return {
    additions: diff.additions,
    deletions: diff.deletions,
    patch,
    truncated,
  }
}
