import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import {
  applyTempCopyToSource,
  computeTempCopyDiff,
  type DirtyBaselineEntry,
  formatDirtyFileDiff,
} from './isolation-diff.js'
import {
  formatLargeFileDiff,
  isPathInSubdir,
  isRegularFile,
  MAX_COPY_BYTES,
  MAX_DIFF_PREVIEW_FILES,
  MAX_PATCH_CHARS,
  parsePorcelainZ,
  runGit,
  safeJoin,
  sha256Buffer,
  sha256File,
  SKIP_DIRS,
  toDisplayPath,
  walkFilesAsync,
} from './isolation-paths.js'
import type { FileDiffSummary, IsolationMode, SkippedLargeFileNotice } from './types.js'

export { isPathInSubdir, parsePorcelainZ, safeJoin, toDisplayPath }
export type { DirtyBaselineEntry }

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
  dirtyBaseline?: Map<string, DirtyBaselineEntry>
  skippedLargeFiles?: Map<string, SkippedLargeFileNotice>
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
        const effectiveCwd = repoSubdir ? join(isoDir, ...repoSubdir.split('/')) : isoDir
        if (!existsSync(effectiveCwd)) {
          await mkdir(effectiveCwd, { recursive: true })
        }

        const allowedSourceRoot = repoSubdir ? safeJoin(sourceRepoRoot, repoSubdir) : sourceRepoRoot
        const allowedIsoRoot = repoSubdir ? safeJoin(isoDir, repoSubdir) : isoDir

        let dirtyBaseline: Map<string, DirtyBaselineEntry> | undefined
        const skippedLargeFiles = new Map<string, SkippedLargeFileNotice>()
        const srcStatus = await runGit(sourceRepoRoot, ['status', '--porcelain', '-z', '-uall'])
        if (srcStatus.ok && srcStatus.stdout && allowedSourceRoot && allowedIsoRoot) {
          const srcDirtyItems = parsePorcelainZ(srcStatus.stdout, repoSubdir || undefined)
          if (srcDirtyItems.length > 0) {
            dirtyBaseline = new Map()
            for (const item of srcDirtyItems) {
              if (!isPathInSubdir(item.repoRelPath, repoSubdir || undefined)) continue
              if (!item.displayPath || item.displayPath === '.') continue
              const parts = item.repoRelPath.split('/')
              if (parts.some((seg) => SKIP_DIRS.has(seg))) continue

              if (
                item.oldRepoRelPath &&
                item.oldRepoRelPath !== item.repoRelPath &&
                isPathInSubdir(item.oldRepoRelPath, repoSubdir || undefined)
              ) {
                const oldDisplay = toDisplayPath(item.oldRepoRelPath, repoSubdir || undefined)
                const oldDst = oldDisplay !== '.' ? safeJoin(allowedIsoRoot, oldDisplay) : null
                if (oldDst && isRegularFile(oldDst)) {
                  try {
                    unlinkSync(oldDst)
                  } catch {}
                }
                dirtyBaseline.set(item.oldRepoRelPath, { exists: false })
              }

              const dstFull = safeJoin(allowedIsoRoot, item.displayPath)
              if (!dstFull) continue

              if (item.status === 'deleted') {
                if (isRegularFile(dstFull)) {
                  try {
                    unlinkSync(dstFull)
                  } catch {}
                }
                dirtyBaseline.set(item.repoRelPath, { exists: false })
              } else {
                const srcFull = safeJoin(allowedSourceRoot, item.displayPath)
                if (!srcFull) continue
                try {
                  const st = await lstat(srcFull)
                  if (!st.isFile()) continue
                  if (st.size > MAX_COPY_BYTES) {
                    const hash = await sha256File(srcFull)
                    const isoBaselineHash = isRegularFile(dstFull)
                      ? await sha256File(dstFull)
                      : undefined
                    dirtyBaseline.set(item.repoRelPath, {
                      exists: true,
                      hash,
                      skippedLarge: true,
                      sizeBytes: st.size,
                      ...(isoBaselineHash ? { isoBaselineHash } : {}),
                    })
                    skippedLargeFiles.set(item.displayPath, {
                      path: item.displayPath,
                      sizeBytes: st.size,
                      hash,
                      reason: '未复制 >2MB 脏文件进隔离 Worktree，已记录 SHA-256 基线',
                    })
                    continue
                  }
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
          ...(skippedLargeFiles.size ? { skippedLargeFiles } : {}),
        }
        this.handles.set(k, handle)
        return handle
      }
    }

    // Async fallback: filtered temp copy with baseline SHA-256 hashes (non-blocking)
    await mkdir(isoDir, { recursive: true })
    const baselineHashes = new Map<string, string>()
    const skippedLargeFiles = new Map<string, SkippedLargeFileNotice>()
    const files = await walkFilesAsync(absSource)
    for (const rel of files) {
      const srcFile = safeJoin(absSource, rel)
      const dstFile = safeJoin(isoDir, rel)
      if (!srcFile || !dstFile) continue
      try {
        const st = await lstat(srcFile)
        if (!st.isFile()) continue
        if (st.size > MAX_COPY_BYTES) {
          const hash = await sha256File(srcFile)
          skippedLargeFiles.set(rel, {
            path: rel,
            sizeBytes: st.size,
            hash,
            reason: '未复制 >2MB 原文件进隔离副本，已记录 SHA-256 基线',
          })
          continue
        }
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
      ...(skippedLargeFiles.size ? { skippedLargeFiles } : {}),
    }
    this.handles.set(k, copyHandle)
    return copyHandle
  }

  private async collectGitChanges(handle: IsolationHandle) {
    const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
    if (!existsSync(wtRoot)) return []
    const statusRes = await runGit(wtRoot, ['status', '--porcelain', '-z', '-uall'])
    if (!statusRes.ok) return []
    return parsePorcelainZ(statusRes.stdout, handle.repoSubdir).filter(
      (item) =>
        isPathInSubdir(item.repoRelPath, handle.repoSubdir) &&
        Boolean(item.displayPath) &&
        item.displayPath !== '.',
    )
  }

  private resolveGitRoots(handle: IsolationHandle): {
    allowedSourceRoot: string
    allowedWtRoot: string
  } | null {
    const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
    const srcRepoRoot = handle.sourceRepoRoot ?? handle.sourceCwd
    const allowedSourceRoot = handle.repoSubdir
      ? safeJoin(srcRepoRoot, handle.repoSubdir)
      : safeJoin(srcRepoRoot, '.')
    const allowedWtRoot = handle.repoSubdir
      ? safeJoin(wtRoot, handle.repoSubdir)
      : safeJoin(wtRoot, '.')
    if (!allowedSourceRoot || !allowedWtRoot) return null
    return { allowedSourceRoot, allowedWtRoot }
  }

  async computeFileDiff(handle: IsolationHandle): Promise<FileDiffSummary[]> {
    if (handle.kind === 'direct' || !existsSync(handle.effectiveCwd)) {
      return []
    }

    if (handle.kind === 'git-worktree') {
      const roots = this.resolveGitRoots(handle)
      if (!roots) return []
      const { allowedSourceRoot, allowedWtRoot } = roots
      const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
      const dirtyBase = handle.dirtyBaseline
      const changes = await this.collectGitChanges(handle)
      const summaries: FileDiffSummary[] = []
      const seenDirtyPaths = new Set<string>()

      for (const item of changes) {
        if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
        if (!isPathInSubdir(item.repoRelPath, handle.repoSubdir)) continue
        if (!item.displayPath || item.displayPath === '.') continue
        seenDirtyPaths.add(item.repoRelPath)
        if (item.oldRepoRelPath && isPathInSubdir(item.oldRepoRelPath, handle.repoSubdir)) {
          seenDirtyPaths.add(item.oldRepoRelPath)
        }

        const baseEntry = dirtyBase?.get(item.repoRelPath)
        if (baseEntry) {
          const isoFull = safeJoin(allowedWtRoot, item.displayPath)
          const srcFull = safeJoin(allowedSourceRoot, item.displayPath)
          const diffEntry = await formatDirtyFileDiff({
            displayPath: item.displayPath,
            baseEntry,
            isoFull,
            srcFull,
            deletedByStatus: item.status === 'deleted',
          })
          if (diffEntry) summaries.push(diffEntry)
          continue
        }

        if (item.untracked) {
          const full = safeJoin(allowedWtRoot, item.displayPath)
          if (!full || !isRegularFile(full)) continue
          let content = ''
          let truncated = false
          try {
            const st = statSync(full)
            if (st.size > MAX_COPY_BYTES) {
              summaries.push(
                formatLargeFileDiff({
                  path: item.displayPath,
                  status: 'added',
                  sizeBytes: st.size,
                  note: '新增大文件 (>2MB)，跳过逐行文本 Diff',
                }),
              )
              continue
            }
            const raw = readFileSync(full, 'utf8')
            if (raw.length > MAX_PATCH_CHARS) {
              content = raw.slice(0, MAX_PATCH_CHARS)
              truncated = true
            } else {
              content = raw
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

        // Guard against symlinks inside effectiveCwd pointing outside allowedWtRoot
        const checkedIso = safeJoin(allowedWtRoot, item.displayPath)
        if (!checkedIso) continue
        const isoSize = isRegularFile(checkedIso) ? statSync(checkedIso).size : 0
        if (isoSize > MAX_COPY_BYTES) {
          summaries.push(
            formatLargeFileDiff({
              path: item.displayPath,
              status: item.status,
              sizeBytes: isoSize,
              note: '文件体积超过 2MB，跳过逐行文本 Diff',
            }),
          )
          continue
        }
        const safeOld =
          item.oldRepoRelPath && isPathInSubdir(item.oldRepoRelPath, handle.repoSubdir)
            ? item.oldRepoRelPath
            : undefined
        const diffArgs = safeOld
          ? ['diff', '-M', 'HEAD', '--', safeOld, item.repoRelPath]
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
          if (!isPathInSubdir(repoRelPath, handle.repoSubdir)) continue
          const displayPath = toDisplayPath(repoRelPath, handle.repoSubdir)
          if (!displayPath || displayPath === '.') continue
          const isoFull = safeJoin(allowedWtRoot, displayPath)
          const srcFull = safeJoin(allowedSourceRoot, displayPath)
          const diffEntry = await formatDirtyFileDiff({
            displayPath,
            baseEntry,
            isoFull,
            srcFull,
          })
          if (diffEntry) summaries.push(diffEntry)
        }
      }
      return summaries
    }

    return await computeTempCopyDiff({
      sourceCwd: handle.sourceCwd,
      effectiveCwd: handle.effectiveCwd,
      baselineHashes: handle.baselineHashes,
      skippedLargeFiles: handle.skippedLargeFiles,
    })
  }

  async applyToSource(handle: IsolationHandle): Promise<{ appliedFiles: string[] }> {
    if (handle.kind === 'direct') {
      return { appliedFiles: [] }
    }

    if (handle.kind === 'git-worktree') {
      const roots = this.resolveGitRoots(handle)
      if (!roots) return { appliedFiles: [] }
      const { allowedSourceRoot, allowedWtRoot } = roots
      const dirtyBase = handle.dirtyBaseline
      const changes = await this.collectGitChanges(handle)
      const appliedFiles: string[] = []
      const seenDirtyPaths = new Set<string>()

      for (const item of changes) {
        if (!isPathInSubdir(item.repoRelPath, handle.repoSubdir)) continue
        if (!item.displayPath || item.displayPath === '.') continue
        seenDirtyPaths.add(item.repoRelPath)
        if (item.oldRepoRelPath && isPathInSubdir(item.oldRepoRelPath, handle.repoSubdir)) {
          seenDirtyPaths.add(item.oldRepoRelPath)
        }

        const baseEntry = dirtyBase?.get(item.repoRelPath)
        if (baseEntry) {
          const targetPath = safeJoin(allowedSourceRoot, item.displayPath)
          const srcPath = safeJoin(allowedWtRoot, item.displayPath)
          if (!targetPath) continue
          if (item.status === 'deleted') {
            if (!baseEntry.exists) continue
            if (baseEntry.skippedLarge && !baseEntry.isoBaselineHash) continue
            if (isRegularFile(targetPath)) {
              unlinkSync(targetPath)
              appliedFiles.push(item.displayPath)
            }
            dirtyBase!.set(item.repoRelPath, { exists: false })
          } else if (srcPath && isRegularFile(srcPath)) {
            const stSize = statSync(srcPath).size
            const hash = stSize > MAX_COPY_BYTES ? await sha256File(srcPath) : sha256Buffer(readFileSync(srcPath))
            if (baseEntry.skippedLarge && baseEntry.isoBaselineHash && hash === baseEntry.isoBaselineHash) {
              continue
            }
            if (baseEntry.exists && baseEntry.hash === hash) continue
            mkdirSync(dirname(targetPath), { recursive: true })
            copyFileSync(srcPath, targetPath)
            dirtyBase!.set(item.repoRelPath, { exists: true, hash })
            appliedFiles.push(item.displayPath)
          }
          continue
        }

        if (
          item.oldRepoRelPath &&
          item.oldRepoRelPath !== item.repoRelPath &&
          isPathInSubdir(item.oldRepoRelPath, handle.repoSubdir)
        ) {
          const oldDisplay = toDisplayPath(item.oldRepoRelPath, handle.repoSubdir)
          const oldTarget = oldDisplay !== '.' ? safeJoin(allowedSourceRoot, oldDisplay) : null
          if (oldTarget && isRegularFile(oldTarget)) {
            unlinkSync(oldTarget)
          }
        }

        const targetPath = safeJoin(allowedSourceRoot, item.displayPath)
        const srcPath = safeJoin(allowedWtRoot, item.displayPath)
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
          if (!isPathInSubdir(repoRelPath, handle.repoSubdir)) continue
          const displayPath = toDisplayPath(repoRelPath, handle.repoSubdir)
          if (!displayPath || displayPath === '.') continue
          const targetPath = safeJoin(allowedSourceRoot, displayPath)
          const srcPath = safeJoin(allowedWtRoot, displayPath)
          if (!targetPath) continue
          const isoExists = Boolean(srcPath && isRegularFile(srcPath))
          if (baseEntry.exists && !isoExists) {
            if (baseEntry.skippedLarge && !baseEntry.isoBaselineHash) continue
            if (isRegularFile(targetPath)) {
              unlinkSync(targetPath)
              appliedFiles.push(displayPath)
            }
            dirtyBase.set(repoRelPath, { exists: false })
          } else if (!baseEntry.exists && isoExists && srcPath) {
            const stSize = statSync(srcPath).size
            const hash = stSize > MAX_COPY_BYTES ? await sha256File(srcPath) : sha256Buffer(readFileSync(srcPath))
            mkdirSync(dirname(targetPath), { recursive: true })
            copyFileSync(srcPath, targetPath)
            dirtyBase.set(repoRelPath, { exists: true, hash })
            appliedFiles.push(displayPath)
          } else if (baseEntry.exists && isoExists && srcPath) {
            const stSize = statSync(srcPath).size
            const hash = stSize > MAX_COPY_BYTES ? await sha256File(srcPath) : sha256Buffer(readFileSync(srcPath))
            if (baseEntry.skippedLarge && baseEntry.isoBaselineHash && hash === baseEntry.isoBaselineHash) {
              continue
            }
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

    const applied = await applyTempCopyToSource({
      sourceCwd: handle.sourceCwd,
      effectiveCwd: handle.effectiveCwd,
      baselineHashes: handle.baselineHashes,
      skippedLargeFiles: handle.skippedLargeFiles,
    })
    handle.baselineHashes = applied.baselineHashes
    return { appliedFiles: applied.appliedFiles }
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
