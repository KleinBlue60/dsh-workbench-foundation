import { copyFileSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  formatLargeFileDiff,
  formatUnifiedPatch,
  isRegularFile,
  MAX_COPY_BYTES,
  MAX_DIFF_PREVIEW_FILES,
  safeJoin,
  sha256Buffer,
  sha256File,
  walkFilesSync,
} from './isolation-paths.js'
import type { FileDiffSummary, SkippedLargeFileNotice } from './types.js'

export interface DirtyBaselineEntry {
  exists: boolean
  hash?: string
  skippedLarge?: boolean
  sizeBytes?: number
  isoBaselineHash?: string
}

async function hashFileBounded(filePath: string, sizeBytes: number): Promise<string> {
  if (sizeBytes > MAX_COPY_BYTES) {
    return await sha256File(filePath)
  }
  return sha256Buffer(readFileSync(filePath))
}

export async function formatDirtyFileDiff(opts: {
  displayPath: string
  baseEntry: DirtyBaselineEntry
  isoFull: string | null
  srcFull: string | null
  deletedByStatus?: boolean
}): Promise<FileDiffSummary | null> {
  const { displayPath, baseEntry, isoFull, srcFull, deletedByStatus } = opts
  const isoExists = Boolean(isoFull && isRegularFile(isoFull))

  if (deletedByStatus || (baseEntry.exists && !isoExists)) {
    if (!baseEntry.exists) return null
    if (baseEntry.skippedLarge && !baseEntry.isoBaselineHash) {
      // Untracked >2MB dirty file was never copied into isoDir; absence in isoDir is not a deletion.
      return null
    }
    const srcSize = srcFull && isRegularFile(srcFull) ? statSync(srcFull).size : baseEntry.sizeBytes ?? 0
    if (baseEntry.skippedLarge || srcSize > MAX_COPY_BYTES) {
      return formatLargeFileDiff({
        path: displayPath,
        status: 'deleted',
        sizeBytes: srcSize,
        note: '原目录文件在隔离区已被删除，未逐行生成文本 Diff',
      })
    }
    const leftText = srcFull && isRegularFile(srcFull) ? readFileSync(srcFull, 'utf8') : ''
    const formatted = formatUnifiedPatch(displayPath, leftText, '')
    return {
      path: displayPath,
      status: 'deleted',
      additions: formatted.additions,
      deletions: formatted.deletions,
      patch: formatted.patch,
      truncated: formatted.truncated,
    }
  }

  if (!isoExists || !isoFull) return null

  const isoSize = statSync(isoFull).size
  const hash = await hashFileBounded(isoFull, isoSize)

  if (baseEntry.skippedLarge && baseEntry.isoBaselineHash && hash === baseEntry.isoBaselineHash) {
    return null
  }
  if (baseEntry.exists && baseEntry.hash === hash) {
    return null
  }

  const srcSize = srcFull && isRegularFile(srcFull) ? statSync(srcFull).size : 0
  if (baseEntry.skippedLarge || isoSize > MAX_COPY_BYTES || srcSize > MAX_COPY_BYTES) {
    return formatLargeFileDiff({
      path: displayPath,
      status: baseEntry.exists ? 'modified' : 'added',
      sizeBytes: Math.max(isoSize, srcSize, baseEntry.sizeBytes ?? 0),
      note: baseEntry.skippedLarge
        ? '已通过 SHA-256 基线检测到变更（原文件未复制到隔离区，跳过逐行文本 Diff）'
        : '文件体积超过 2MB，已通过 SHA-256 校验变更并跳过逐行文本 Diff',
    })
  }

  const leftText =
    baseEntry.exists && srcFull && isRegularFile(srcFull) ? readFileSync(srcFull, 'utf8') : ''
  const formatted = formatUnifiedPatch(displayPath, leftText, readFileSync(isoFull, 'utf8'))
  return {
    path: displayPath,
    status: baseEntry.exists ? 'modified' : 'added',
    additions: formatted.additions,
    deletions: formatted.deletions,
    patch: formatted.patch,
    truncated: formatted.truncated,
  }
}

export async function computeTempCopyDiff(opts: {
  sourceCwd: string
  effectiveCwd: string
  baselineHashes?: Map<string, string>
  skippedLargeFiles?: Map<string, SkippedLargeFileNotice>
}): Promise<FileDiffSummary[]> {
  const baseline = opts.baselineHashes ?? new Map<string, string>()
  const skippedMap = opts.skippedLargeFiles ?? new Map<string, SkippedLargeFileNotice>()
  const currentFiles = new Set(walkFilesSync(opts.effectiveCwd))
  const summaries: FileDiffSummary[] = []

  for (const rel of currentFiles) {
    if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
    const isoFile = safeJoin(opts.effectiveCwd, rel)
    if (!isoFile || !isRegularFile(isoFile)) continue

    const isoSize = statSync(isoFile).size
    const hash = await hashFileBounded(isoFile, isoSize)
    const skippedBase = skippedMap.get(rel)

    if (skippedBase) {
      if (hash === skippedBase.hash) continue
      summaries.push(
        formatLargeFileDiff({
          path: rel,
          status: 'modified',
          sizeBytes: Math.max(isoSize, skippedBase.sizeBytes),
          note: '原目录存在 >2MB 同名文件（基线未复制进隔离区），应用将覆盖原文件',
        }),
      )
      continue
    }

    const prevHash = baseline.get(rel)
    if (!prevHash) {
      if (isoSize > MAX_COPY_BYTES) {
        summaries.push(
          formatLargeFileDiff({
            path: rel,
            status: 'added',
            sizeBytes: isoSize,
            note: '新增大文件 (>2MB)，跳过逐行文本 Diff',
          }),
        )
      } else {
        const rightText = readFileSync(isoFile, 'utf8')
        const formatted = formatUnifiedPatch(rel, '', rightText)
        summaries.push({
          path: rel,
          status: 'added',
          additions: formatted.additions,
          deletions: formatted.deletions,
          patch: formatted.patch,
          truncated: formatted.truncated,
        })
      }
    } else if (prevHash !== hash) {
      const srcFile = safeJoin(opts.sourceCwd, rel)
      const srcSize = srcFile && isRegularFile(srcFile) ? statSync(srcFile).size : 0
      if (isoSize > MAX_COPY_BYTES || srcSize > MAX_COPY_BYTES) {
        summaries.push(
          formatLargeFileDiff({
            path: rel,
            status: 'modified',
            sizeBytes: Math.max(isoSize, srcSize),
            note: '修改后文件超过 2MB，已通过 SHA-256 校验变更并跳过逐行文本 Diff',
          }),
        )
      } else {
        const leftText = srcFile && isRegularFile(srcFile) ? readFileSync(srcFile, 'utf8') : ''
        const rightText = readFileSync(isoFile, 'utf8')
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
  }

  for (const rel of baseline.keys()) {
    if (summaries.length >= MAX_DIFF_PREVIEW_FILES) break
    if (!currentFiles.has(rel)) {
      const srcFile = safeJoin(opts.sourceCwd, rel)
      const srcSize = srcFile && isRegularFile(srcFile) ? statSync(srcFile).size : 0
      if (srcSize > MAX_COPY_BYTES) {
        summaries.push(
          formatLargeFileDiff({
            path: rel,
            status: 'deleted',
            sizeBytes: srcSize,
            note: '原文件超过 2MB 且在隔离区被删除',
          }),
        )
      } else {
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
  }

  return summaries.sort((a, b) => a.path.localeCompare(b.path))
}

export async function applyTempCopyToSource(opts: {
  sourceCwd: string
  effectiveCwd: string
  baselineHashes?: Map<string, string>
  skippedLargeFiles?: Map<string, SkippedLargeFileNotice>
}): Promise<{ appliedFiles: string[]; baselineHashes: Map<string, string> }> {
  const baseline = opts.baselineHashes ?? new Map<string, string>()
  const skippedMap = opts.skippedLargeFiles ?? new Map<string, SkippedLargeFileNotice>()
  const currentFiles = new Set(walkFilesSync(opts.effectiveCwd))
  const appliedFiles: string[] = []

  for (const rel of currentFiles) {
    const isoFile = safeJoin(opts.effectiveCwd, rel)
    const targetPath = safeJoin(opts.sourceCwd, rel)
    if (!isoFile || !targetPath || !isRegularFile(isoFile)) continue
    const isoSize = statSync(isoFile).size
    const hash = await hashFileBounded(isoFile, isoSize)

    const skippedBase = skippedMap.get(rel)
    if (skippedBase) {
      if (hash !== skippedBase.hash) {
        mkdirSync(dirname(targetPath), { recursive: true })
        copyFileSync(isoFile, targetPath)
        skippedBase.hash = hash
        skippedBase.sizeBytes = isoSize
        appliedFiles.push(rel)
      }
      continue
    }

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
      const targetPath = safeJoin(opts.sourceCwd, rel)
      if (targetPath && isRegularFile(targetPath)) {
        unlinkSync(targetPath)
        appliedFiles.push(rel)
      }
      baseline.delete(rel)
    }
  }

  return { appliedFiles, baselineHashes: baseline }
}
