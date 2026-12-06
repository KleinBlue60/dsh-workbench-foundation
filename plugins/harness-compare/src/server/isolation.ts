import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, normalize, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { computeLineDiff } from './telemetry.js'
import type { FileDiffSummary, IsolationMode } from './types.js'

const execFileAsync = promisify(execFile)

const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  '.workbench-data',
  '.next',
  'target',
  '__pycache__',
  '.turbo',
])

const MAX_COPY_BYTES = 2 * 1024 * 1024
const MAX_PATCH_CHARS = 16000
const MAX_DIFF_PREVIEW_FILES = 200

export interface IsolationHandle {
  sessionId: string
  columnId: string
  mode: IsolationMode
  kind: 'direct' | 'git-worktree' | 'temp-copy'
  sourceCwd: string
  effectiveCwd: string
  worktreeRoot?: string
  sourceRepoRoot?: string
  repoSubdir?: string
  baselineHashes?: Map<string, string>
  dirtyBaseline?: Map<string, { exists: boolean; hash?: string }>
}

interface GitWorktreeChangeItem {
  repoRelPath: string
  oldRepoRelPath?: string
  displayPath: string
  status: 'modified' | 'added' | 'deleted'
  untracked: boolean
}

export function safeJoin(rootDir: string, relPath: string): string | null {
  const absRoot = resolve(rootDir)
  const cleanRel = normalize(relPath).replace(/^([/\\])+/, '')
  const target = resolve(absRoot, cleanRel)
  const rootPrefix = absRoot.endsWith(sep) ? absRoot : absRoot + sep
  if (target === absRoot || target.startsWith(rootPrefix)) {
    return target
  }
  return null
}

function isRegularFile(filePath: string): boolean {
  try {
    return existsSync(filePath) && statSync(filePath).isFile()
  } catch {
    return false
  }
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function runGit(cwd: string, args: string[]): Promise<{ ok: boolean; stdout: string; stderr: string }> {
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

function walkFilesSync(rootDir: string, baseDir = rootDir, out: string[] = []): string[] {
  let entries: Dirent[]
  try {
    entries = readdirSync(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      walkFilesSync(full, baseDir, out)
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

async function walkFilesAsync(rootDir: string, baseDir = rootDir, out: string[] = []): Promise<string[]> {
  let entries: Dirent[]
  try {
    entries = await readdir(rootDir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(rootDir, entry.name)
    if (entry.isDirectory()) {
      await walkFilesAsync(full, baseDir, out)
    } else if (entry.isFile()) {
      out.push(relative(baseDir, full).replace(/\\/g, '/'))
    }
  }
  return out
}

function toDisplayPath(repoRelPath: string, repoSubdir?: string): string {
  if (!repoSubdir) return repoRelPath
  if (repoRelPath === repoSubdir) return '.'
  if (repoRelPath.startsWith(`${repoSubdir}/`)) {
    return repoRelPath.slice(repoSubdir.length + 1)
  }
  return relative(repoSubdir, repoRelPath).replace(/\\/g, '/')
}

function parsePorcelainZ(stdout: string, repoSubdir?: string): GitWorktreeChangeItem[] {
  const tokens = stdout.split('\0')
  const items: GitWorktreeChangeItem[] = []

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

function formatUnifiedPatch(relPath: string, leftText: string, rightText: string): {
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

export class WorkspaceIsolationManager {
  private handles = new Map<string, IsolationHandle>()
  private readonly baseTempDir = join(tmpdir(), 'dsh-workbench-hc-iso')

  private key(sessionId: string, columnId: string): string {
    return `${sessionId}::${columnId}`
  }

  getHandle(sessionId: string, columnId: string): IsolationHandle | undefined {
    return this.handles.get(this.key(sessionId, columnId))
  }

  listSessionHandles(sessionId: string): IsolationHandle[] {
    return [...this.handles.values()].filter((h) => h.sessionId === sessionId)
  }

  async prepare(
    sessionId: string,
    columnId: string,
    sourceCwd: string,
    mode: IsolationMode,
  ): Promise<IsolationHandle> {
    const absSource = resolve(sourceCwd || process.cwd())
    const k = this.key(sessionId, columnId)
    const existing = this.handles.get(k)

    if (
      existing &&
      existing.mode === mode &&
      existing.sourceCwd === absSource &&
      existsSync(existing.effectiveCwd)
    ) {
      return existing
    }

    if (existing) {
      await this.cleanupHandle(existing)
      this.handles.delete(k)
    }

    if (mode !== 'isolated-worktree' || !existsSync(absSource)) {
      const direct: IsolationHandle = {
        sessionId,
        columnId,
        mode,
        kind: 'direct',
        sourceCwd: absSource,
        effectiveCwd: absSource,
      }
      this.handles.set(k, direct)
      return direct
    }

    const safeCol = columnId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const safeSes = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const isoDir = join(this.baseTempDir, safeSes, safeCol)
    await mkdir(dirname(isoDir), { recursive: true })
    if (existsSync(isoDir)) {
      rmSync(isoDir, { recursive: true, force: true })
    }

    const isGit = await runGit(absSource, ['rev-parse', '--is-inside-work-tree'])
    const hasHead = isGit.ok && (await runGit(absSource, ['rev-parse', '--verify', 'HEAD'])).ok

    if (hasHead) {
      const [topRes, prefixRes] = await Promise.all([
        runGit(absSource, ['rev-parse', '--show-toplevel']),
        runGit(absSource, ['rev-parse', '--show-prefix']),
      ])
      const sourceRepoRoot =
        topRes.ok && topRes.stdout.trim() ? resolve(topRes.stdout.trim()) : absSource
      const repoSubdir = prefixRes.ok
        ? prefixRes.stdout.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
        : ''

      // Prune any stale .git/worktrees entries left behind by abnormal process exits before adding
      await runGit(sourceRepoRoot, ['worktree', 'prune'])
      const wt = await runGit(sourceRepoRoot, [
        'worktree',
        'add',
        '--force',
        '--detach',
        isoDir,
        'HEAD',
      ])
      if (wt.ok) {
        let dirtyBaseline: Map<string, { exists: boolean; hash?: string }> | undefined
        const srcStatus = await runGit(sourceRepoRoot, ['status', '--porcelain', '-z', '-uall'])
        if (srcStatus.ok && srcStatus.stdout) {
          const srcDirtyItems = parsePorcelainZ(srcStatus.stdout)
          if (srcDirtyItems.length > 0) {
            dirtyBaseline = new Map()
            for (const item of srcDirtyItems) {
              const parts = item.repoRelPath.split('/')
              if (parts.some((seg) => SKIP_DIRS.has(seg))) continue

              if (item.oldRepoRelPath && item.oldRepoRelPath !== item.repoRelPath) {
                const oldDst = safeJoin(isoDir, item.oldRepoRelPath)
                if (oldDst && isRegularFile(oldDst)) {
                  try {
                    unlinkSync(oldDst)
                  } catch {}
                }
                dirtyBaseline.set(item.oldRepoRelPath, { exists: false })
              }

              const dstFull = safeJoin(isoDir, item.repoRelPath)
              if (!dstFull) continue

              if (item.status === 'deleted') {
                if (isRegularFile(dstFull)) {
                  try {
                    unlinkSync(dstFull)
                  } catch {}
                }
                dirtyBaseline.set(item.repoRelPath, { exists: false })
              } else {
                const srcFull = safeJoin(sourceRepoRoot, item.repoRelPath)
                if (!srcFull) continue
                try {
                  const st = await stat(srcFull)
                  if (!st.isFile() || st.size > MAX_COPY_BYTES) continue
                  await mkdir(dirname(dstFull), { recursive: true })
                  const buf = await readFile(srcFull)
                  await writeFile(dstFull, buf)
                  dirtyBaseline.set(item.repoRelPath, {
                    exists: true,
                    hash: sha256Buffer(buf),
                  })
                } catch {
                  // Ignore transient/unreadable dirty files
                }
              }
            }
            if (dirtyBaseline.size === 0) dirtyBaseline = undefined
          }
        }

        const effectiveCwd = repoSubdir ? join(isoDir, ...repoSubdir.split('/')) : isoDir
        if (!existsSync(effectiveCwd)) {
          await mkdir(effectiveCwd, { recursive: true })
        }
        const handle: IsolationHandle = {
          sessionId,
          columnId,
          mode,
          kind: 'git-worktree',
          sourceCwd: absSource,
          effectiveCwd,
          worktreeRoot: isoDir,
          sourceRepoRoot,
          repoSubdir: repoSubdir || undefined,
          ...(dirtyBaseline ? { dirtyBaseline } : {}),
        }
        this.handles.set(k, handle)
        return handle
      }
    }

    // Async fallback: filtered temp copy with baseline SHA-256 hashes (non-blocking)
    await mkdir(isoDir, { recursive: true })
    const baselineHashes = new Map<string, string>()
    const files = await walkFilesAsync(absSource)
    for (const rel of files) {
      const srcFile = join(absSource, rel)
      const dstFile = join(isoDir, rel)
      try {
        const st = await stat(srcFile)
        if (!st.isFile() || st.size > MAX_COPY_BYTES) continue
        await mkdir(dirname(dstFile), { recursive: true })
        const buf = await readFile(srcFile)
        await writeFile(dstFile, buf)
        baselineHashes.set(rel, sha256Buffer(buf))
      } catch {
        // Ignore unreadable files
      }
    }

    const copyHandle: IsolationHandle = {
      sessionId,
      columnId,
      mode,
      kind: 'temp-copy',
      sourceCwd: absSource,
      effectiveCwd: isoDir,
      baselineHashes,
    }
    this.handles.set(k, copyHandle)
    return copyHandle
  }

  private async collectGitChanges(handle: IsolationHandle): Promise<GitWorktreeChangeItem[]> {
    const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
    if (!existsSync(wtRoot)) return []
    const statusRes = await runGit(wtRoot, ['status', '--porcelain', '-z', '-uall'])
    if (!statusRes.ok) return []
    return parsePorcelainZ(statusRes.stdout, handle.repoSubdir)
  }

  async computeFileDiff(handle: IsolationHandle): Promise<FileDiffSummary[]> {
    if (handle.kind === 'direct' || !existsSync(handle.effectiveCwd)) {
      return []
    }

    if (handle.kind === 'git-worktree') {
      const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
      const srcRepoRoot = handle.sourceRepoRoot ?? handle.sourceCwd
      const dirtyBase = handle.dirtyBaseline
      const changes = await this.collectGitChanges(handle)
      const summaries: FileDiffSummary[] = []
      const seenDirtyPaths = new Set<string>()

      for (const item of changes) {
        if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
        seenDirtyPaths.add(item.repoRelPath)
        if (item.oldRepoRelPath) seenDirtyPaths.add(item.oldRepoRelPath)

        const baseEntry = dirtyBase?.get(item.repoRelPath)
        if (baseEntry) {
          const isoFull = safeJoin(wtRoot, item.repoRelPath)
          if (item.status === 'deleted') {
            if (!baseEntry.exists) continue // Unchanged relative to dirty baseline
            const srcFull = safeJoin(srcRepoRoot, item.repoRelPath)
            const leftText = srcFull && isRegularFile(srcFull) ? readFileSync(srcFull, 'utf8') : ''
            const formatted = formatUnifiedPatch(item.displayPath, leftText, '')
            summaries.push({
              path: item.displayPath,
              status: 'deleted',
              additions: formatted.additions,
              deletions: formatted.deletions,
              patch: formatted.patch,
              truncated: formatted.truncated,
            })
          } else if (isoFull && isRegularFile(isoFull)) {
            const buf = readFileSync(isoFull)
            const hash = sha256Buffer(buf)
            if (baseEntry.exists && baseEntry.hash === hash) continue // Unchanged relative to dirty baseline
            const srcFull = safeJoin(srcRepoRoot, item.repoRelPath)
            const leftText =
              baseEntry.exists && srcFull && isRegularFile(srcFull)
                ? readFileSync(srcFull, 'utf8')
                : ''
            const formatted = formatUnifiedPatch(item.displayPath, leftText, buf.toString('utf8'))
            summaries.push({
              path: item.displayPath,
              status: baseEntry.exists ? 'modified' : 'added',
              additions: formatted.additions,
              deletions: formatted.deletions,
              patch: formatted.patch,
              truncated: formatted.truncated,
            })
          }
          continue
        }

        if (item.untracked) {
          const full = safeJoin(wtRoot, item.repoRelPath)
          if (!full || !isRegularFile(full)) continue
          let content = ''
          let truncated = false
          try {
            const st = statSync(full)
            if (st.size > MAX_COPY_BYTES) {
              content = `[Binary or large file: ${st.size} bytes]`
              truncated = true
            } else {
              const raw = readFileSync(full, 'utf8')
              if (raw.length > MAX_PATCH_CHARS) {
                content = raw.slice(0, MAX_PATCH_CHARS)
                truncated = true
              } else {
                content = raw
              }
            }
          } catch {
            continue
          }
          const lineCount = content ? content.split(/\r?\n/).length : 0
          summaries.push({
            path: item.displayPath,
            status: 'added',
            additions: lineCount,
            deletions: 0,
            patch: content
              .split(/\r?\n/)
              .map((l) => `+${l}`)
              .join('\n'),
            truncated,
          })
          continue
        }

        const diffArgs = item.oldRepoRelPath
          ? ['diff', '-M', 'HEAD', '--', item.oldRepoRelPath, item.repoRelPath]
          : ['diff', 'HEAD', '--', item.repoRelPath]
        const diffRes = await runGit(wtRoot, diffArgs)
        let patch = diffRes.stdout || ''
        let truncated = false
        if (patch.length > MAX_PATCH_CHARS) {
          patch = `${patch.slice(0, MAX_PATCH_CHARS)}\n... [truncated]`
          truncated = true
        }
        let additions = 0
        let deletions = 0
        for (const pLine of patch.split(/\r?\n/)) {
          if (pLine.startsWith('+') && !pLine.startsWith('+++')) additions += 1
          else if (pLine.startsWith('-') && !pLine.startsWith('---')) deletions += 1
        }
        summaries.push({
          path: item.displayPath,
          status: item.status,
          additions,
          deletions,
          patch,
          truncated,
        })
      }

      if (dirtyBase?.size) {
        for (const [repoRelPath, baseEntry] of dirtyBase.entries()) {
          if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
          if (seenDirtyPaths.has(repoRelPath)) continue
          const isoFull = safeJoin(wtRoot, repoRelPath)
          const isoExists = Boolean(isoFull && isRegularFile(isoFull))
          const displayPath = toDisplayPath(repoRelPath, handle.repoSubdir)
          if (baseEntry.exists && !isoExists) {
            const srcFull = safeJoin(srcRepoRoot, repoRelPath)
            const leftText = srcFull && isRegularFile(srcFull) ? readFileSync(srcFull, 'utf8') : ''
            const formatted = formatUnifiedPatch(displayPath, leftText, '')
            summaries.push({
              path: displayPath,
              status: 'deleted',
              additions: formatted.additions,
              deletions: formatted.deletions,
              patch: formatted.patch,
              truncated: formatted.truncated,
            })
          } else if (!baseEntry.exists && isoExists && isoFull) {
            const rightText = readFileSync(isoFull, 'utf8')
            const formatted = formatUnifiedPatch(displayPath, '', rightText)
            summaries.push({
              path: displayPath,
              status: 'added',
              additions: formatted.additions,
              deletions: formatted.deletions,
              patch: formatted.patch,
              truncated: formatted.truncated,
            })
          } else if (baseEntry.exists && isoExists && isoFull) {
            const buf = readFileSync(isoFull)
            if (sha256Buffer(buf) !== baseEntry.hash) {
              const srcFull = safeJoin(srcRepoRoot, repoRelPath)
              const leftText =
                srcFull && isRegularFile(srcFull) ? readFileSync(srcFull, 'utf8') : ''
              const formatted = formatUnifiedPatch(displayPath, leftText, buf.toString('utf8'))
              summaries.push({
                path: displayPath,
                status: 'modified',
                additions: formatted.additions,
                deletions: formatted.deletions,
                patch: formatted.patch,
                truncated: formatted.truncated,
              })
            }
          }
        }
      }
      return summaries
    }

    // temp-copy diff against baselineHashes & sourceCwd
    const baseline = handle.baselineHashes ?? new Map<string, string>()
    const currentFiles = new Set(walkFilesSync(handle.effectiveCwd))
    const summaries: FileDiffSummary[] = []

    for (const rel of currentFiles) {
      if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
      const isoFile = join(handle.effectiveCwd, rel)
      if (!isRegularFile(isoFile)) continue
      const buf = readFileSync(isoFile)
      const hash = sha256Buffer(buf)
      const prevHash = baseline.get(rel)

      if (!prevHash) {
        const rightText = buf.toString('utf8')
        const formatted = formatUnifiedPatch(rel, '', rightText)
        summaries.push({
          path: rel,
          status: 'added',
          additions: formatted.additions,
          deletions: formatted.deletions,
          patch: formatted.patch,
          truncated: formatted.truncated,
        })
      } else if (prevHash !== hash) {
        const srcFile = safeJoin(handle.sourceCwd, rel)
        const leftText = srcFile && isRegularFile(srcFile) ? readFileSync(srcFile, 'utf8') : ''
        const rightText = buf.toString('utf8')
        const formatted = formatUnifiedPatch(rel, leftText, rightText)
        summaries.push({
          path: rel,
          status: 'modified',
          additions: formatted.additions,
          deletions: formatted.deletions,
          patch: formatted.patch,
          truncated: formatted.truncated,
        })
      }
    }

    for (const rel of baseline.keys()) {
      if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
      if (!currentFiles.has(rel)) {
        const srcFile = safeJoin(handle.sourceCwd, rel)
        const leftText = srcFile && isRegularFile(srcFile) ? readFileSync(srcFile, 'utf8') : ''
        const formatted = formatUnifiedPatch(rel, leftText, '')
        summaries.push({
          path: rel,
          status: 'deleted',
          additions: formatted.additions,
          deletions: formatted.deletions,
          patch: formatted.patch,
          truncated: formatted.truncated,
        })
      }
    }

    return summaries.sort((a, b) => a.path.localeCompare(b.path))
  }

  async applyToSource(handle: IsolationHandle): Promise<{ appliedFiles: string[] }> {
    if (handle.kind === 'direct') {
      return { appliedFiles: [] }
    }

    if (handle.kind === 'git-worktree') {
      const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
      const srcRepoRoot = handle.sourceRepoRoot ?? handle.sourceCwd
      const dirtyBase = handle.dirtyBaseline
      // Collect ALL changed files without any 60-file slice truncation
      const changes = await this.collectGitChanges(handle)
      const appliedFiles: string[] = []
      const seenDirtyPaths = new Set<string>()

      for (const item of changes) {
        seenDirtyPaths.add(item.repoRelPath)
        if (item.oldRepoRelPath) seenDirtyPaths.add(item.oldRepoRelPath)

        const baseEntry = dirtyBase?.get(item.repoRelPath)
        if (baseEntry) {
          const targetPath = safeJoin(srcRepoRoot, item.repoRelPath)
          const srcPath = safeJoin(wtRoot, item.repoRelPath)
          if (!targetPath) continue
          if (item.status === 'deleted') {
            if (!baseEntry.exists) continue
            if (isRegularFile(targetPath)) {
              unlinkSync(targetPath)
              appliedFiles.push(item.displayPath)
            }
            dirtyBase!.set(item.repoRelPath, { exists: false })
          } else if (srcPath && isRegularFile(srcPath)) {
            const buf = readFileSync(srcPath)
            const hash = sha256Buffer(buf)
            if (baseEntry.exists && baseEntry.hash === hash) continue
            mkdirSync(dirname(targetPath), { recursive: true })
            copyFileSync(srcPath, targetPath)
            dirtyBase!.set(item.repoRelPath, { exists: true, hash })
            appliedFiles.push(item.displayPath)
          }
          continue
        }

        if (item.oldRepoRelPath && item.oldRepoRelPath !== item.repoRelPath) {
          const oldTarget = safeJoin(srcRepoRoot, item.oldRepoRelPath)
          if (oldTarget && isRegularFile(oldTarget)) {
            unlinkSync(oldTarget)
          }
        }

        const targetPath = safeJoin(srcRepoRoot, item.repoRelPath)
        const srcPath = safeJoin(wtRoot, item.repoRelPath)
        if (!targetPath) continue

        if (item.status === 'deleted') {
          if (isRegularFile(targetPath)) {
            unlinkSync(targetPath)
            appliedFiles.push(item.displayPath)
          }
        } else if (srcPath && isRegularFile(srcPath)) {
          mkdirSync(dirname(targetPath), { recursive: true })
          copyFileSync(srcPath, targetPath)
          appliedFiles.push(item.displayPath)
        }
      }

      if (dirtyBase?.size) {
        for (const [repoRelPath, baseEntry] of dirtyBase.entries()) {
          if (seenDirtyPaths.has(repoRelPath)) continue
          const targetPath = safeJoin(srcRepoRoot, repoRelPath)
          const srcPath = safeJoin(wtRoot, repoRelPath)
          if (!targetPath) continue
          const isoExists = Boolean(srcPath && isRegularFile(srcPath))
          const displayPath = toDisplayPath(repoRelPath, handle.repoSubdir)
          if (baseEntry.exists && !isoExists) {
            if (isRegularFile(targetPath)) {
              unlinkSync(targetPath)
              appliedFiles.push(displayPath)
            }
            dirtyBase.set(repoRelPath, { exists: false })
          } else if (!baseEntry.exists && isoExists && srcPath) {
            const buf = readFileSync(srcPath)
            mkdirSync(dirname(targetPath), { recursive: true })
            copyFileSync(srcPath, targetPath)
            dirtyBase.set(repoRelPath, { exists: true, hash: sha256Buffer(buf) })
            appliedFiles.push(displayPath)
          } else if (baseEntry.exists && isoExists && srcPath) {
            const buf = readFileSync(srcPath)
            const hash = sha256Buffer(buf)
            if (hash !== baseEntry.hash) {
              mkdirSync(dirname(targetPath), { recursive: true })
              copyFileSync(srcPath, targetPath)
              dirtyBase.set(repoRelPath, { exists: true, hash })
              appliedFiles.push(displayPath)
            }
          }
        }
      }

      return { appliedFiles }
    }

    // temp-copy: apply ALL added/modified/deleted files without truncation & refresh baselineHashes
    const baseline = handle.baselineHashes ?? new Map<string, string>()
    const currentFiles = new Set(walkFilesSync(handle.effectiveCwd))
    const appliedFiles: string[] = []

    for (const rel of currentFiles) {
      const isoFile = safeJoin(handle.effectiveCwd, rel)
      const targetPath = safeJoin(handle.sourceCwd, rel)
      if (!isoFile || !targetPath || !isRegularFile(isoFile)) continue
      const buf = readFileSync(isoFile)
      const hash = sha256Buffer(buf)
      const prevHash = baseline.get(rel)
      if (!prevHash || prevHash !== hash) {
        mkdirSync(dirname(targetPath), { recursive: true })
        copyFileSync(isoFile, targetPath)
        baseline.set(rel, hash)
        appliedFiles.push(rel)
      }
    }

    for (const rel of [...baseline.keys()]) {
      if (!currentFiles.has(rel)) {
        const targetPath = safeJoin(handle.sourceCwd, rel)
        if (targetPath && isRegularFile(targetPath)) {
          unlinkSync(targetPath)
          appliedFiles.push(rel)
        }
        baseline.delete(rel)
      }
    }

    handle.baselineHashes = baseline
    return { appliedFiles }
  }

  private async cleanupHandle(handle: IsolationHandle): Promise<void> {
    if (handle.kind === 'direct') return
    const targetDir = handle.worktreeRoot ?? handle.effectiveCwd
    if (handle.kind === 'git-worktree') {
      const repoRoot = handle.sourceRepoRoot ?? handle.sourceCwd
      await runGit(repoRoot, ['worktree', 'remove', '--force', targetDir])
    }
    if (existsSync(targetDir)) {
      try {
        rmSync(targetDir, { recursive: true, force: true })
      } catch {
        // Ignore transient Windows file handle locks
      }
    }
  }

  async cleanupColumn(sessionId: string, columnId: string): Promise<void> {
    const k = this.key(sessionId, columnId)
    const handle = this.handles.get(k)
    if (!handle) return
    await this.cleanupHandle(handle)
    this.handles.delete(k)
  }

  async cleanupSession(sessionId: string): Promise<number> {
    const matches = [...this.handles.entries()].filter(([, h]) => h.sessionId === sessionId)
    let cleaned = 0
    for (const [k, handle] of matches) {
      await this.cleanupHandle(handle)
      this.handles.delete(k)
      if (handle.kind !== 'direct') cleaned += 1
    }
    const safeSes = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_')
    const sessionDir = join(this.baseTempDir, safeSes)
    if (existsSync(sessionDir)) {
      try {
        rmSync(sessionDir, { recursive: true, force: true })
      } catch {
        // Ignore
      }
    }
    return cleaned
  }

  async cleanupAll(): Promise<void> {
    const all = [...this.handles.values()]
    this.handles.clear()
    for (const handle of all) {
      await this.cleanupHandle(handle)
    }
  }
}
