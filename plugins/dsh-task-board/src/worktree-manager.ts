import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  assertValidGitRef,
  countDirtyEntries,
  matchesAllowedPattern,
  normalizeRepoRelPath,
  parsePorcelainZ,
  readGitHeadSha,
  resolveCanonicalPath,
  runGit,
} from './project-binder.js'
import { BoardDomainError } from './types.js'

export const TASK_BRANCH_PREFIX = 'task/'

/**
 * Resolves the out-of-repo worktrees root (`~/.dsh/task-board/worktrees`),
 * honoring `DSH_HOME` when set for isolated tests or shadow instances.
 */
export function resolveWorktreesRoot(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'worktrees')
}

export function sanitizePathSegment(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new BoardDomainError('WORKTREE_BOUNDARY_VIOLATION', `${label} must be non-empty`, 400)
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    /[\x00-\x1f\x7f:<>|?*]/.test(trimmed)
  ) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      `${label} contains forbidden path characters: "${trimmed}"`,
      400,
    )
  }
  const safe = trimmed.replace(/\s+/g, '-').slice(0, 64)
  if (!safe || safe === '.' || safe === '..') {
    throw new BoardDomainError('WORKTREE_BOUNDARY_VIOLATION', `${label} sanitized to empty`, 400)
  }
  return safe
}

function normCmp(p: string): string {
  return process.platform === 'win32' ? p.toLowerCase() : p
}

export function assertInsideRoot(targetPath: string, rootPath: string, label: string): string {
  const absRoot = resolveCanonicalPath(rootPath)
  const absTarget = resolveCanonicalPath(targetPath)
  const rel = relative(normCmp(absRoot), normCmp(absTarget))
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel)) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      `${label} escapes allowed root boundary`,
      403,
      { label },
    )
  }
  return absTarget
}

export function assertInsideOrEqualRoot(targetPath: string, rootPath: string, label: string): string {
  const absRoot = resolveCanonicalPath(rootPath)
  const absTarget = resolveCanonicalPath(targetPath)
  if (normCmp(absRoot) === normCmp(absTarget)) return absTarget
  const rel = relative(normCmp(absRoot), normCmp(absTarget))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      `${label} escapes allowed root boundary`,
      403,
      { label },
    )
  }
  return absTarget
}

export function assertOutsideRepo(targetPath: string, repoRoot: string): void {
  const absRepo = resolveCanonicalPath(repoRoot)
  const absTarget = resolveCanonicalPath(targetPath)
  const rel = relative(normCmp(absRepo), normCmp(absTarget))
  const isInsideOrEqual = !rel || rel === '.' || (!rel.startsWith('..') && !isAbsolute(rel))
  if (isInsideOrEqual) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      `Worktree path must reside outside repository`,
      403,
    )
  }
}

export function buildTaskBranchName(
  projectId: string,
  taskId: string,
  substepId?: string,
): string {
  const projSeg = sanitizePathSegment(projectId, 'projectId')
  const taskSeg = sanitizePathSegment(taskId, 'taskId')
  // Use `--` separator for substep branches because Git forbids both `task/p/t` and `task/p/t/sub`
  // existing simultaneously as refs under `.git/refs/heads/`.
  const leaf =
    substepId !== undefined
      ? `${taskSeg}--${sanitizePathSegment(substepId, 'substepId')}`
      : taskSeg
  const branch = `${TASK_BRANCH_PREFIX}${projSeg}/${leaf}`
  if (branch.includes('..') || branch.endsWith('.lock') || branch.includes('//')) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      `Invalid task branch name: "${branch}"`,
      400,
    )
  }
  return branch
}

export function resolveTaskWorktreePath(
  projectId: string,
  taskId: string,
  options: { dshHome?: string; substepId?: string } = {},
): string {
  const root = resolveWorktreesRoot(options.dshHome)
  const projSeg = sanitizePathSegment(projectId, 'projectId')
  const taskSeg = sanitizePathSegment(taskId, 'taskId')
  const candidate =
    options.substepId !== undefined
      ? resolve(root, '_substeps', projSeg, taskSeg, sanitizePathSegment(options.substepId, 'substepId'))
      : resolve(root, projSeg, taskSeg)
  return assertInsideRoot(candidate, root, 'worktreePath')
}

export interface CreatedWorktreeResult {
  worktreePath: string
  branchName: string
  baseHeadSha: string
  mainDirtyCount: number
  dirtyWarning: string | null
}

export function createTaskWorktree(input: {
  projectRoot: string
  projectId: string
  taskId: string
  baseRef?: string
  dshHome?: string
  substepId?: string
}): CreatedWorktreeResult {
  const repoRoot = resolve(input.projectRoot)
  const insideRes = runGit(repoRoot, ['rev-parse', '--is-inside-work-tree'])
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
    throw new BoardDomainError(
      'PARALLEL_WRITE_FORBIDDEN_NON_GIT',
      `Cannot create git worktree for non-Git directory "${repoRoot}"`,
      409,
    )
  }
  const baseHeadSha = readGitHeadSha(repoRoot)
  if (!baseHeadSha) {
    throw new BoardDomainError(
      'CONFLICT',
      `Repository "${repoRoot}" has no commits yet; cannot create worktree`,
      409,
    )
  }

  const worktreePath = resolveTaskWorktreePath(input.projectId, input.taskId, {
    dshHome: input.dshHome,
    substepId: input.substepId,
  })
  assertOutsideRepo(worktreePath, repoRoot)

  if (existsSync(worktreePath)) {
    throw new BoardDomainError(
      'CONFLICT',
      `Worktree directory already exists: "${worktreePath}"`,
      409,
    )
  }

  const branchName = buildTaskBranchName(input.projectId, input.taskId, input.substepId)
  const mainDirtyCount = countDirtyEntries(repoRoot)
  const dirtyWarning =
    mainDirtyCount > 0 ? `未包含主工作区 ${mainDirtyCount} 个未提交改动` : null

  const parentDir = resolve(worktreePath, '..')
  mkdirSync(parentDir, { recursive: true })

  const baseRef = input.baseRef?.trim() ? assertValidGitRef(input.baseRef, 'baseRef') : 'HEAD'
  assertValidGitRef(branchName, 'branchName')
  const addRes = runGit(repoRoot, ['worktree', 'add', '-b', branchName, worktreePath, baseRef])
  if (!addRes.ok) {
    throw new BoardDomainError(
      'CONFLICT',
      `Failed to create worktree "${worktreePath}" on branch "${branchName}": ${addRes.stderr.trim()}`,
      409,
      { worktreePath, branchName, stderr: addRes.stderr.trim() },
    )
  }

  const resolvedHead = readGitHeadSha(worktreePath) ?? baseHeadSha
  return {
    worktreePath,
    branchName,
    baseHeadSha: resolvedHead,
    mainDirtyCount,
    dirtyWarning,
  }
}

export function createSubstepWorktree(input: {
  parentWorktreePath: string
  projectId: string
  taskId: string
  substepId: string
  dshHome?: string
}): CreatedWorktreeResult {
  return createTaskWorktree({
    projectRoot: input.parentWorktreePath,
    projectId: input.projectId,
    taskId: input.taskId,
    substepId: input.substepId,
    baseRef: 'HEAD',
    dshHome: input.dshHome,
  })
}

export interface AllowedPathsCheckResult {
  ok: boolean
  changedPaths: string[]
  violations: string[]
}

export function collectWorktreeChangedPaths(worktreePath: string, baseRef?: string): string[] {
  const absWt = resolve(worktreePath)
  const found = new Set<string>()
  const statusRes = runGit(absWt, ['status', '--porcelain=v1', '-uall', '-z'])
  if (!statusRes.ok) {
    throw new BoardDomainError(
      'CONFLICT',
      `Failed to inspect worktree status at "${absWt}": ${statusRes.stderr.trim()}`,
      409,
    )
  }
  for (const entry of parsePorcelainZ(statusRes.stdout)) {
    if (entry.path) found.add(entry.path)
    if (entry.origPath) found.add(entry.origPath)
  }
  if (baseRef?.trim()) {
    const safeRef = assertValidGitRef(baseRef, 'baseRef')
    const diffRes = runGit(absWt, ['diff', '--name-only', '-z', `${safeRef}...HEAD`, '--'])
    if (diffRes.ok && diffRes.stdout) {
      for (const p of diffRes.stdout.split('\0')) {
        const norm = normalizeRepoRelPath(p)
        if (norm) found.add(norm)
      }
    }
  }
  return Array.from(found).sort()
}

/**
 * Enforces substep/task `allowedPaths[]` using `git status --porcelain=v1 -uall -z`
 * (catches untracked new files and renames) plus optional committed diff against `baseRef`.
 */
export function assertWorktreeAllowedPaths(
  worktreePath: string,
  allowedPaths: readonly string[],
  baseRef?: string,
): AllowedPathsCheckResult {
  const normalizedAllowed = allowedPaths.map(normalizeRepoRelPath).filter(Boolean)
  if (normalizedAllowed.length === 0) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'allowedPaths must contain at least one path or pattern',
      400,
    )
  }
  for (const pat of normalizedAllowed) {
    if (isAbsolute(pat) || pat.split('/').includes('..')) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        `allowedPaths entry escapes worktree boundary: "${pat}"`,
        403,
      )
    }
  }

  const changedPaths = collectWorktreeChangedPaths(worktreePath, baseRef)
  const violations = changedPaths.filter(
    (p) => !normalizedAllowed.some((pat) => matchesAllowedPattern(p, pat)),
  )
  if (violations.length > 0) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      `Worktree modified path(s) outside allowedPaths: ${violations.join(', ')}`,
      409,
      { worktreePath: resolve(worktreePath), allowedPaths: normalizedAllowed, violations },
    )
  }
  return { ok: true, changedPaths, violations: [] }
}

function unlinkLinkOnly(linkPath: string): void {
  // On Windows, NTFS directory junctions must be removed via `rmdirSync` (which unlinks the reparse point
  // without touching the target directory). Try `rmdirSync` first when Windows, fallback to `unlinkSync`.
  if (process.platform === 'win32') {
    try {
      rmdirSync(linkPath)
      return
    } catch {
      unlinkSync(linkPath)
      return
    }
  }
  unlinkSync(linkPath)
}

/**
 * Safely detaches NTFS junctions and symlinks inside `dirPath` WITHOUT recursing into
 * or deleting the target directory contents.
 */
export function detachNtfsJunctions(dirPath: string, rootBoundary?: string): string[] {
  const absDir = rootBoundary ? assertInsideRoot(dirPath, rootBoundary, 'detachDir') : resolve(dirPath)
  if (!existsSync(absDir)) return []
  const detached: string[] = []

  const walk = (current: string): void => {
    let entries: string[]
    try {
      entries = readdirSync(current)
    } catch {
      return
    }
    for (const name of entries) {
      const child = join(current, name)
      let st
      try {
        st = lstatSync(child)
      } catch {
        continue
      }
      if (st.isSymbolicLink()) {
        unlinkLinkOnly(child)
        detached.push(child)
      } else if (st.isDirectory()) {
        walk(child)
      }
    }
  }

  walk(absDir)
  return detached
}

export interface RemoveWorktreeResult {
  removed: boolean
  status: 'removed' | 'cleanup_pending' | 'already_absent'
  detachedJunctions: string[]
  error?: string
}

export function removeTaskWorktree(input: {
  projectRoot: string
  worktreePath: string
  dshHome?: string
  force?: boolean
}): RemoveWorktreeResult {
  const worktreesRoot = resolveWorktreesRoot(input.dshHome)
  const absWt = assertInsideRoot(input.worktreePath, worktreesRoot, 'worktreePath')
  const repoRoot = resolve(input.projectRoot)
  assertOutsideRepo(absWt, repoRoot)

  if (!existsSync(absWt)) {
    runGit(repoRoot, ['worktree', 'prune'])
    return { removed: true, status: 'already_absent', detachedJunctions: [] }
  }

  const detachedJunctions = detachNtfsJunctions(absWt, worktreesRoot)
  const args = ['worktree', 'remove']
  if (input.force) args.push('--force')
  args.push(absWt)
  const rmRes = runGit(repoRoot, args)
  if (!rmRes.ok) {
    const errText = rmRes.stderr.trim()
    return {
      removed: false,
      status: 'cleanup_pending',
      detachedJunctions,
      error: errText || 'git worktree remove failed (possible Windows file lock)',
    }
  }
  runGit(repoRoot, ['worktree', 'prune'])
  return { removed: true, status: 'removed', detachedJunctions }
}
