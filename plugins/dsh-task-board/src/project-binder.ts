import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import type { TaskBoardStore } from './store.js'
import {
  BoardDomainError,
  type ProjectDirectoryProbe,
  type ProjectRecord,
  type TaskSubstepKind,
  type TaskSubstepMode,
} from './types.js'

export interface GitExecResult {
  ok: boolean
  stdout: string
  stderr: string
  status: number
}

export function runGit(cwd: string, args: readonly string[], maxBuffer = 16 * 1024 * 1024): GitExecResult {
  try {
    const stdout = execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      maxBuffer,
      timeout: 30_000,
    })
    return { ok: true, stdout, stderr: '', status: 0 }
  } catch (err) {
    const e = err as { status?: number; stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : '',
      stderr:
        typeof e.stderr === 'string'
          ? e.stderr
          : e.stderr
            ? e.stderr.toString('utf8')
            : (e.message ?? 'git command failed'),
      status: typeof e.status === 'number' ? e.status : 1,
    }
  }
}

export interface PorcelainEntry {
  status: string
  path: string
  origPath?: string
}

/**
 * Parses `git -c core.quotepath=false status --porcelain=v1 -uall -z` accurately,
 * preserving UTF-8 filenames, spaces, and both old/new paths on renames/copies.
 */
export function parsePorcelainZ(raw: string): PorcelainEntry[] {
  if (!raw) return []
  const tokens = raw.split('\0')
  const entries: PorcelainEntry[] = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token || token.length < 4) continue
    const status = token.slice(0, 2)
    const entryPath = normalizeRepoRelPath(token.slice(3))
    if (status[0] === 'R' || status[0] === 'C') {
      const next = tokens[i + 1]
      i += 1
      entries.push({
        status,
        path: entryPath,
        origPath: next ? normalizeRepoRelPath(next) : undefined,
      })
    } else {
      entries.push({ status, path: entryPath })
    }
  }
  return entries
}

export function normalizeRepoRelPath(raw: string): string {
  const normalized = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
  return normalized
}

function globSegmentToRegex(pattern: string): RegExp {
  const norm = normalizeRepoRelPath(pattern)
  let escaped = norm.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  escaped = escaped
    .replace(/\*\*/g, '___GLOBSTAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___GLOBSTAR___/g, '.*')
  return new RegExp(`^${escaped}$`)
}

export function matchesAllowedPattern(candidatePath: string, allowedPattern: string): boolean {
  const cand = normalizeRepoRelPath(candidatePath)
  const pat = normalizeRepoRelPath(allowedPattern)
  if (!cand || !pat) return false
  if (pat === '.' || pat === '**') return true
  if (pat.includes('*') || pat.includes('?')) {
    return globSegmentToRegex(pat).test(cand)
  }
  return cand === pat || cand.startsWith(`${pat}/`)
}

export function allowedPathsOverlap(aList: readonly string[], bList: readonly string[]): boolean {
  const stripWildcard = (p: string): string => {
    const norm = normalizeRepoRelPath(p)
    const wildcardIdx = norm.search(/[*?]/)
    if (wildcardIdx === -1) return norm
    const prefix = norm.slice(0, wildcardIdx).replace(/\/+$/, '')
    return prefix || '**'
  }
  for (const aRaw of aList) {
    const a = stripWildcard(aRaw)
    for (const bRaw of bList) {
      const b = stripWildcard(bRaw)
      if (!a || !b) continue
      if (a === '**' || b === '**' || a === '.' || b === '.') return true
      if (a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return true
    }
  }
  return false
}

export function countDirtyEntries(repoRoot: string): number {
  const res = runGit(repoRoot, ['status', '--porcelain=v1', '-uall', '-z'])
  if (!res.ok) return 0
  return parsePorcelainZ(res.stdout).length
}

export function readGitHeadSha(repoRoot: string): string | null {
  const res = runGit(repoRoot, ['rev-parse', 'HEAD'])
  if (!res.ok) return null
  const sha = res.stdout.trim()
  return sha || null
}

/**
 * Probes an independent local project directory for existence, Git repository state,
 * default branch, HEAD SHA, and dirty working-tree count.
 */
export function probeProjectDirectory(
  rawRootPath: string,
  options: { createIfMissing?: boolean } = {},
): ProjectDirectoryProbe {
  const trimmed = rawRootPath.trim()
  if (!trimmed) {
    throw new BoardDomainError('INVALID_INPUT', 'project.rootPath must be a non-empty string', 400)
  }
  const absPath = resolve(trimmed)
  if (!existsSync(absPath)) {
    if (options.createIfMissing) {
      mkdirSync(absPath, { recursive: true })
    } else {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Project directory does not exist: "${absPath}"`,
        400,
      )
    }
  }
  const st = statSync(absPath)
  if (!st.isDirectory()) {
    throw new BoardDomainError('INVALID_INPUT', `Project path is not a directory: "${absPath}"`, 400)
  }

  const inside = runGit(absPath, ['rev-parse', '--is-inside-work-tree'])
  const isGitRepo = inside.ok && inside.stdout.trim() === 'true'
  if (!isGitRepo) {
    return {
      rootPath: absPath,
      exists: true,
      isGitRepo: false,
      gitTopLevel: null,
      defaultBranch: null,
      headSha: null,
      dirtyCount: 0,
      parallelWriteAllowed: false,
      isolationBanner: '无分支隔离 · 文件级快照比对（非 Git 目录已强制禁用并行写码子步骤）',
    }
  }

  const topRes = runGit(absPath, ['rev-parse', '--show-toplevel'])
  const gitTopLevel = topRes.ok && topRes.stdout.trim() ? resolve(topRes.stdout.trim()) : absPath

  const symBranch = runGit(absPath, ['symbolic-ref', '--short', 'HEAD'])
  let defaultBranch: string | null = symBranch.ok ? symBranch.stdout.trim() || null : null
  if (!defaultBranch) {
    const abbrev = runGit(absPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (abbrev.ok) {
      const candidate = abbrev.stdout.trim()
      defaultBranch = candidate && candidate !== 'HEAD' ? candidate : null
    }
  }

  const headSha = readGitHeadSha(absPath)
  const dirtyCount = countDirtyEntries(absPath)
  const isolationBanner =
    dirtyCount > 0
      ? `Git 仓外 worktree 隔离（注意：新隔离副本未包含主工作区 ${dirtyCount} 个未提交改动）`
      : 'Git 仓外 worktree 隔离（主工作区干净）'

  return {
    rootPath: absPath,
    exists: true,
    isGitRepo: true,
    gitTopLevel,
    defaultBranch,
    headSha,
    dirtyCount,
    parallelWriteAllowed: true,
    isolationBanner,
  }
}

export function bindProjectDirectory(
  store: TaskBoardStore,
  input: {
    id?: string
    name: string
    rootPath: string
    createIfMissing?: boolean
  },
): { project: ProjectRecord; probe: ProjectDirectoryProbe } {
  const probe = probeProjectDirectory(input.rootPath, {
    createIfMissing: input.createIfMissing,
  })
  const project = store.createProject({
    id: input.id,
    name: input.name,
    rootPath: probe.rootPath,
    isGitRepo: probe.isGitRepo,
    defaultBranch: probe.defaultBranch,
  })
  return { project, probe }
}

/**
 * Hard rule (Slice 2 §3 Step 3): non-Git directories are strictly forbidden from
 * spawning parallel `write_code` substeps. Serial execution only.
 */
export function assertSubstepAllowedForProject(
  project: Pick<ProjectRecord, 'id' | 'name' | 'isGitRepo'>,
  mode: TaskSubstepMode,
  kind: TaskSubstepKind,
): void {
  if (!project.isGitRepo && mode === 'parallel' && kind === 'write_code') {
    throw new BoardDomainError(
      'PARALLEL_WRITE_FORBIDDEN_NON_GIT',
      `Project "${project.name}" (${project.id}) is not a Git repository; parallel write_code substeps are forbidden (serial execution only)`,
      409,
      { projectId: project.id, isGitRepo: false, mode, kind },
    )
  }
}

export interface DirectorySnapshot {
  rootPath: string
  capturedAt: number
  files: Record<string, string>
}

export interface DirectorySnapshotDiff {
  added: string[]
  modified: string[]
  deleted: string[]
}

const DEFAULT_SNAPSHOT_IGNORES = new Set(['.git', 'node_modules', '.DS_Store'])

/**
 * Non-Git fallback file-level SHA-256 snapshot (never follows symlinks/junctions).
 */
export function captureDirectorySnapshot(
  rawRootPath: string,
  options: { ignoreNames?: ReadonlySet<string> } = {},
): DirectorySnapshot {
  const rootPath = resolve(rawRootPath)
  const ignore = options.ignoreNames ?? DEFAULT_SNAPSHOT_IGNORES
  const files: Record<string, string> = {}

  const walk = (dir: string): void => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )
    for (const ent of entries) {
      if (ignore.has(ent.name)) continue
      const fullPath = join(dir, ent.name)
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) continue
      if (st.isDirectory()) {
        walk(fullPath)
      } else if (st.isFile()) {
        const rel = normalizeRepoRelPath(relative(rootPath, fullPath))
        const digest = createHash('sha256').update(readFileSync(fullPath)).digest('hex')
        files[rel] = digest
      }
    }
  }

  walk(rootPath)
  return { rootPath, capturedAt: Date.now(), files }
}

export function diffDirectorySnapshots(
  before: DirectorySnapshot,
  after: DirectorySnapshot,
): DirectorySnapshotDiff {
  const added: string[] = []
  const modified: string[] = []
  const deleted: string[] = []

  const allKeys = new Set([...Object.keys(before.files), ...Object.keys(after.files)])
  for (const key of Array.from(allKeys).sort()) {
    const b = before.files[key]
    const a = after.files[key]
    if (b === undefined && a !== undefined) {
      added.push(key)
    } else if (b !== undefined && a === undefined) {
      deleted.push(key)
    } else if (b !== a) {
      modified.push(key)
    }
  }
  return { added, modified, deleted }
}
