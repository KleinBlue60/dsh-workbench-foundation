import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import type { SandboxHandle } from './sandbox.js'
import { runGit, safeJoin, sha256Buffer, walkFilesSyncControlled } from './sandbox-paths.js'

export interface SandboxDiffDetailItem {
  path: string
  status: 'added' | 'modified' | 'deleted'
  additions: number
  deletions: number
  patch: string
  truncated: boolean
}

const MAX_PATCH_BYTES = 16 * 1024
const MAX_PREVIEW_FILE_BYTES = 2 * 1024 * 1024
const MAX_DIFF_FILES = 100

function isRegularFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath)
    return st.isFile() && !st.isSymbolicLink()
  } catch {
    return false
  }
}

function readDiffPreviewText(filePath: string): { text: string; omitted: boolean } {
  try {
    const st = lstatSync(filePath)
    if (!st.isFile() || st.isSymbolicLink()) return { text: '', omitted: false }
    if (st.size > MAX_PREVIEW_FILE_BYTES) {
      return { text: '[File > 2MB: diff preview omitted]', omitted: true }
    }
    const buf = readFileSync(filePath)
    if (buf.includes(0)) {
      return { text: '[Binary file: diff preview omitted]', omitted: true }
    }
    return { text: buf.toString('utf8'), omitted: false }
  } catch {
    return { text: '', omitted: false }
  }
}

function isIgnoredSandboxRel(relPath: string, junctionRelPaths: Set<string>): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!norm || norm === '.') return true
  if (norm === '.workbench-handoff' || norm.startsWith('.workbench-handoff/')) return true
  for (const jp of junctionRelPaths) {
    if (norm === jp || norm.startsWith(`${jp}/`)) return true
  }
  return false
}

function toSubdirDisplayPath(repoRelPath: string, repoSubdir?: string): string | null {
  const norm = repoRelPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!repoSubdir) return norm || null
  const prefix = `${repoSubdir}/`
  if (norm === repoSubdir) return null
  if (!norm.startsWith(prefix)) return null
  return norm.slice(prefix.length) || null
}

function collectJunctionRels(handle: SandboxHandle): Set<string> {
  const out = new Set<string>()
  const baseRoot = handle.worktreeRoot ?? handle.effectiveCwd
  for (const jPath of handle.junctionPaths) {
    const rel = relative(baseRoot, jPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (rel && !rel.startsWith('..')) out.add(rel)
    const relEff = relative(handle.effectiveCwd, jPath).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (relEff && !relEff.startsWith('..')) out.add(relEff)
  }
  return out
}

function buildUnifiedDiff(
  relPath: string,
  leftText: string,
  rightText: string,
): { additions: number; deletions: number; patch: string; truncated: boolean } {
  const leftLines = leftText ? leftText.split(/\r?\n/) : []
  const rightLines = rightText ? rightText.split(/\r?\n/) : []
  const body: string[] = [`--- a/${relPath}`, `+++ b/${relPath}`]
  let additions = 0
  let deletions = 0

  let i = 0
  let j = 0
  while (i < leftLines.length || j < rightLines.length) {
    if (i < leftLines.length && j < rightLines.length && leftLines[i] === rightLines[j]) {
      body.push(` ${leftLines[i]}`)
      i += 1
      j += 1
      continue
    }
    if (i < leftLines.length) {
      body.push(`-${leftLines[i]}`)
      deletions += 1
      i += 1
    }
    if (j < rightLines.length) {
      body.push(`+${rightLines[j]}`)
      additions += 1
      j += 1
    }
  }

  let patch = body.join('\n')
  let truncated = false
  if (Buffer.byteLength(patch, 'utf8') > MAX_PATCH_BYTES) {
    patch = `${patch.slice(0, MAX_PATCH_BYTES)}\n... [diff truncated]`
    truncated = true
  }
  return { additions, deletions, patch, truncated }
}

interface RawGitEntry {
  repoRelPath: string
  status: 'added' | 'modified' | 'deleted'
}

function parsePorcelainStatusZ(stdout: string, junctionRels: Set<string>): RawGitEntry[] {
  const out: RawGitEntry[] = []
  const tokens = stdout.split('\0')
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]
    if (!tok || tok.length < 4) continue
    const code = tok.slice(0, 2)
    const filePath = tok.slice(3).replace(/\\/g, '/')
    if (code[0] === 'R' || code[1] === 'R' || code[0] === 'C' || code[1] === 'C') {
      const oldPath = tokens[i + 1]?.replace(/\\/g, '/')
      i += 1
      if (oldPath && !isIgnoredSandboxRel(oldPath, junctionRels) && code[0] === 'R') {
        out.push({ repoRelPath: oldPath, status: 'deleted' })
      }
      if (filePath && !isIgnoredSandboxRel(filePath, junctionRels)) {
        out.push({ repoRelPath: filePath, status: 'added' })
      }
      continue
    }
    if (isIgnoredSandboxRel(filePath, junctionRels)) continue
    const status: RawGitEntry['status'] =
      code.includes('?') || code[0] === 'A'
        ? 'added'
        : code.includes('D')
          ? 'deleted'
          : 'modified'
    out.push({ repoRelPath: filePath, status })
  }
  return out
}

function parseDiffNameStatusZ(stdout: string, junctionRels: Set<string>): RawGitEntry[] {
  const out: RawGitEntry[] = []
  const tokens = stdout.split('\0').filter(Boolean)
  for (let i = 0; i < tokens.length; i += 1) {
    const statusTok = tokens[i] || ''
    const code = statusTok[0] || ''
    if (code === 'R' || code === 'C') {
      const oldPath = (tokens[i + 1] || '').replace(/\\/g, '/')
      const newPath = (tokens[i + 2] || '').replace(/\\/g, '/')
      i += 2
      if (code === 'R' && oldPath && !isIgnoredSandboxRel(oldPath, junctionRels)) {
        out.push({ repoRelPath: oldPath, status: 'deleted' })
      }
      if (newPath && !isIgnoredSandboxRel(newPath, junctionRels)) {
        out.push({ repoRelPath: newPath, status: 'added' })
      }
      continue
    }
    const filePath = (tokens[i + 1] || '').replace(/\\/g, '/')
    i += 1
    if (!filePath || isIgnoredSandboxRel(filePath, junctionRels)) continue
    out.push({
      repoRelPath: filePath,
      status: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'modified',
    })
  }
  return out
}

async function collectWorktreeChanges(
  handle: SandboxHandle,
): Promise<Array<{ displayPath: string; status: 'added' | 'modified' | 'deleted' }>> {
  const wtRoot = handle.worktreeRoot ?? handle.effectiveCwd
  if (!existsSync(wtRoot)) return []
  const junctionRels = collectJunctionRels(handle)
  const merged = new Map<string, 'added' | 'modified' | 'deleted'>()

  if (handle.baseCommit) {
    const headRes = await runGit(wtRoot, ['rev-parse', 'HEAD'])
    if (headRes.ok && headRes.stdout.trim() && headRes.stdout.trim() !== handle.baseCommit) {
      const committed = await runGit(wtRoot, ['diff', '--name-status', '-z', `${handle.baseCommit}..HEAD`])
      if (committed.ok) {
        for (const item of parseDiffNameStatusZ(committed.stdout, junctionRels)) {
          const display = toSubdirDisplayPath(item.repoRelPath, handle.repoSubdir)
          if (display && !isIgnoredSandboxRel(display, junctionRels)) {
            merged.set(display, item.status)
          }
        }
      }
    }
  }

  const statusRes = await runGit(wtRoot, ['status', '--porcelain', '-z', '-uall'])
  if (statusRes.ok) {
    for (const item of parsePorcelainStatusZ(statusRes.stdout, junctionRels)) {
      const display = toSubdirDisplayPath(item.repoRelPath, handle.repoSubdir)
      if (!display || isIgnoredSandboxRel(display, junctionRels)) continue
      const prev = merged.get(display)
      if (prev === 'added' && item.status === 'deleted') {
        merged.delete(display)
      } else if (prev === 'added' && item.status === 'modified') {
        merged.set(display, 'added')
      } else {
        merged.set(display, item.status)
      }
    }
  }

  return [...merged.entries()].map(([displayPath, status]) => ({ displayPath, status }))
}

export async function computeSandboxDetailedDiff(
  handle: SandboxHandle,
): Promise<SandboxDiffDetailItem[]> {
  if (handle.kind === 'readonly-session' || !existsSync(handle.effectiveCwd)) {
    return []
  }

  const details: SandboxDiffDetailItem[] = []
  if (handle.kind === 'git-worktree') {
    const changes = await collectWorktreeChanges(handle)
    for (const item of changes.slice(0, MAX_DIFF_FILES)) {
      const srcPath = safeJoin(handle.sourceCwd, item.displayPath)
      const wtPath = safeJoin(handle.effectiveCwd, item.displayPath)
      if (!srcPath || !wtPath) continue
      const left = item.status !== 'added' && isRegularFile(srcPath) ? readDiffPreviewText(srcPath) : { text: '', omitted: false }
      const right = item.status !== 'deleted' && isRegularFile(wtPath) ? readDiffPreviewText(wtPath) : { text: '', omitted: false }
      const diff = buildUnifiedDiff(item.displayPath, left.text, right.text)
      details.push({
        path: item.displayPath,
        status: item.status,
        ...diff,
        truncated: diff.truncated || left.omitted || right.omitted,
      })
    }
    return details
  }

  // temp-sandbox
  const baseline = handle.baselineHashes ?? new Map<string, string>()
  const currentFiles = walkFilesSyncControlled(handle.effectiveCwd)
  const currentSet = new Set(currentFiles)

  for (const rel of currentFiles) {
    if (details.length >= MAX_DIFF_FILES) break
    const isoFull = safeJoin(handle.effectiveCwd, rel)
    const srcFull = safeJoin(handle.sourceCwd, rel)
    if (!isoFull || !srcFull || !isRegularFile(isoFull)) continue
    const rightBuf = readFileSync(isoFull)
    const prevHash = baseline.get(rel)
    if (prevHash && sha256Buffer(rightBuf) === prevHash) continue
    const left = prevHash && isRegularFile(srcFull) ? readDiffPreviewText(srcFull) : { text: '', omitted: false }
    const right = readDiffPreviewText(isoFull)
    const diff = buildUnifiedDiff(rel, left.text, right.text)
    details.push({
      path: rel,
      status: prevHash ? 'modified' : 'added',
      ...diff,
      truncated: diff.truncated || left.omitted || right.omitted,
    })
  }

  for (const rel of baseline.keys()) {
    if (details.length >= MAX_DIFF_FILES) break
    if (currentSet.has(rel)) continue
    const srcFull = safeJoin(handle.sourceCwd, rel)
    if (!srcFull) continue
    const left = isRegularFile(srcFull) ? readDiffPreviewText(srcFull) : { text: '', omitted: false }
    const diff = buildUnifiedDiff(rel, left.text, '')
    details.push({
      path: rel,
      status: 'deleted',
      ...diff,
      truncated: diff.truncated || left.omitted,
    })
  }

  return details
}

export async function applySandboxChangesToSource(
  handle: SandboxHandle,
): Promise<{ appliedFiles: string[] }> {
  if (handle.kind === 'readonly-session' || !existsSync(handle.effectiveCwd)) {
    return { appliedFiles: [] }
  }

  const appliedFiles: string[] = []
  if (handle.kind === 'git-worktree') {
    const changes = await collectWorktreeChanges(handle)
    for (const item of changes) {
      const targetPath = safeJoin(handle.sourceCwd, item.displayPath)
      const wtPath = safeJoin(handle.effectiveCwd, item.displayPath)
      if (!targetPath || !wtPath) continue
      if (item.status === 'deleted') {
        if (isRegularFile(targetPath)) {
          unlinkSync(targetPath)
          appliedFiles.push(item.displayPath)
        }
      } else if (isRegularFile(wtPath)) {
        mkdirSync(dirname(targetPath), { recursive: true })
        copyFileSync(wtPath, targetPath)
        appliedFiles.push(item.displayPath)
      }
    }
    return { appliedFiles }
  }

  // temp-sandbox
  const baseline = handle.baselineHashes ?? new Map<string, string>()
  const currentFiles = new Set(walkFilesSyncControlled(handle.effectiveCwd))
  for (const rel of currentFiles) {
    const isoFull = safeJoin(handle.effectiveCwd, rel)
    const targetPath = safeJoin(handle.sourceCwd, rel)
    if (!isoFull || !targetPath || !isRegularFile(isoFull)) continue
    const buf = readFileSync(isoFull)
    const hash = sha256Buffer(buf)
    if (baseline.get(rel) === hash) continue
    mkdirSync(dirname(targetPath), { recursive: true })
    copyFileSync(isoFull, targetPath)
    baseline.set(rel, hash)
    appliedFiles.push(rel)
  }

  for (const rel of [...baseline.keys()]) {
    if (currentFiles.has(rel)) continue
    const targetPath = safeJoin(handle.sourceCwd, rel)
    if (targetPath && isRegularFile(targetPath)) {
      unlinkSync(targetPath)
      appliedFiles.push(rel)
    }
    baseline.delete(rel)
  }
  handle.baselineHashes = baseline
  return { appliedFiles }
}

export function isSandboxJunctionPath(handle: SandboxHandle, relPath: string): boolean {
  const junctionRels = collectJunctionRels(handle)
  return isIgnoredSandboxRel(relPath, junctionRels)
}
