import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { TaskBoardStore } from './store.js'
import {
  BoardDomainError,
  type ProjectDirectoryProbe,
  type ProjectRecord,
  type TaskSubstepKind,
  type TaskSubstepMode,
} from './types.js'

const execFileAsync = promisify(execFile)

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

export async function runGitAsync(
  cwd: string,
  args: readonly string[],
  maxBuffer = 16 * 1024 * 1024,
): Promise<GitExecResult> {
  try {
    const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer,
      timeout: 30_000,
    })
    return { ok: true, stdout: String(stdout ?? ''), stderr: '', status: 0 }
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string | Buffer; stderr?: string | Buffer; message?: string }
    return {
      ok: false,
      stdout: typeof e.stdout === 'string' ? e.stdout : e.stdout ? e.stdout.toString('utf8') : '',
      stderr:
        typeof e.stderr === 'string'
          ? e.stderr
          : e.stderr
            ? e.stderr.toString('utf8')
            : (e.message ?? 'git command failed'),
      status: typeof e.code === 'number' ? e.code : 1,
    }
  }
}

/**
 * Validates a Git ref/branch/SHA argument to prevent option injection (leading `-`)
 * and invalid ref syntax. Throws `400 GIT_INVALID_REF` on violation.
 */
export function assertValidGitRef(rawRef: string, label = 'gitRef'): string {
  const ref = rawRef.trim()
  if (
    !ref ||
    ref.startsWith('-') ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.endsWith('.lock') ||
    ref.includes('..') ||
    ref.includes('@{') ||
    ref.includes('//') ||
    /[\x00-\x1f\x7f\s\\?*\[\]]/.test(ref)
  ) {
    throw new BoardDomainError(
      'GIT_INVALID_REF',
      `Invalid Git ref for ${label}: "${rawRef}"`,
      400,
      { label },
    )
  }
  return ref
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
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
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

function splitGlobMeta(pattern: string): {
  norm: string
  hasWildcard: boolean
  dirPrefix: string
  literalSuffix: string
  endsWithWildcard: boolean
} {
  const norm = normalizeRepoRelPath(pattern)
  const wildIdx = norm.search(/[*?]/)
  if (wildIdx === -1) {
    return { norm, hasWildcard: false, dirPrefix: norm, literalSuffix: '', endsWithWildcard: false }
  }
  const before = norm.slice(0, wildIdx)
  const lastSlash = before.lastIndexOf('/')
  const dirPrefix = lastSlash >= 0 ? before.slice(0, lastSlash) : ''
  const lastWild = Math.max(norm.lastIndexOf('*'), norm.lastIndexOf('?'))
  const literalSuffix = norm.slice(lastWild + 1)
  return {
    norm,
    hasWildcard: true,
    dirPrefix,
    literalSuffix,
    endsWithWildcard: lastWild === norm.length - 1,
  }
}

function pathsContainOrEqual(a: string, b: string): boolean {
  if (!a || !b) return true
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`)
}

function singlePatternsOverlap(rawA: string, rawB: string): boolean {
  const a = splitGlobMeta(rawA)
  const b = splitGlobMeta(rawB)
  if (!a.norm || !b.norm) return false
  if (a.norm === '**' || b.norm === '**' || a.norm === '.' || b.norm === '.') return true

  if (!a.hasWildcard && !b.hasWildcard) {
    return pathsContainOrEqual(a.norm, b.norm)
  }

  if (!a.hasWildcard && b.hasWildcard) {
    if (matchesAllowedPattern(a.norm, b.norm)) return true
    if (b.dirPrefix && !pathsContainOrEqual(a.norm, b.dirPrefix)) return false
    if (!b.norm.includes('**') && b.dirPrefix && a.norm === b.dirPrefix) return true
    if (b.dirPrefix.startsWith(`${a.norm}/`)) return true
    return matchesAllowedPattern(`${a.norm}/__probe__`, b.norm)
  }

  if (a.hasWildcard && !b.hasWildcard) {
    return singlePatternsOverlap(b.norm, a.norm)
  }

  // Both patterns contain wildcards:
  // 1) If literal directory prefixes before wildcards are disjoint, cannot overlap.
  if (a.dirPrefix && b.dirPrefix && !pathsContainOrEqual(a.dirPrefix, b.dirPrefix)) {
    return false
  }
  // 2) If neither has trailing wildcard and both end with literal suffixes (e.g. `.ts` vs `.md`),
  //    they can only match the same path if one suffix is a suffix of the other.
  if (
    !a.endsWithWildcard &&
    !b.endsWithWildcard &&
    a.literalSuffix &&
    b.literalSuffix &&
    !a.literalSuffix.endsWith(b.literalSuffix) &&
    !b.literalSuffix.endsWith(a.literalSuffix)
  ) {
    return false
  }
  // 3) Single-segment globs in different directory depths cannot overlap (e.g. `src/*.ts` vs `src/a/*.ts`)
  if (!a.norm.includes('**') && !b.norm.includes('**')) {
    const aSegs = a.norm.split('/')
    const bSegs = b.norm.split('/')
    if (aSegs.length !== bSegs.length) return false
    for (let i = 0; i < aSegs.length; i += 1) {
      const sa = aSegs[i]!
      const sb = bSegs[i]!
      if (!sa.includes('*') && !sa.includes('?') && !sb.includes('*') && !sb.includes('?') && sa !== sb) {
        return false
      }
    }
  }
  return true
}

export function allowedPathsOverlap(aList: readonly string[], bList: readonly string[]): boolean {
  for (const aRaw of aList) {
    for (const bRaw of bList) {
      if (singlePatternsOverlap(aRaw, bRaw)) return true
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

function normalizePathForCompare(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function resolveCanonicalPath(targetPath: string): string {
  const abs = resolve(targetPath)
  const missing: string[] = []
  let cursor = abs
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    missing.unshift(relative(parent, cursor))
    cursor = parent
  }
  let base = cursor
  if (existsSync(cursor)) {
    try {
      base = realpathSync(cursor)
    } catch {
      base = cursor
    }
  }
  return missing.length > 0 ? resolve(base, ...missing) : base
}

function isEqualOrInside(candidate: string, root: string): boolean {
  const c = normalizePathForCompare(candidate)
  const r = normalizePathForCompare(root)
  if (c === r) return true
  const rel = relative(r, c)
  return Boolean(rel) && rel !== '.' && !rel.startsWith('..') && !isAbsolute(rel)
}

function getSensitiveSystemDirs(dshHome?: string): string[] {
  const home = homedir()
  const dirs: string[] = [
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.kube'),
    join(home, '.docker'),
    join(home, '.dsh'),
  ]
  const envDsh = (dshHome ?? process.env.DSH_HOME ?? '').trim()
  if (envDsh) dirs.push(envDsh)

  if (process.platform === 'win32') {
    const sysDrive = process.env.SystemDrive || 'C:'
    const winDir = process.env.SystemRoot || `${sysDrive}\\Windows`
    dirs.push(
      winDir,
      `${sysDrive}\\Program Files`,
      `${sysDrive}\\Program Files (x86)`,
      `${sysDrive}\\ProgramData`,
    )
  } else {
    dirs.push('/etc', '/proc', '/sys', '/dev', '/bin', '/sbin', '/usr/bin', '/usr/sbin', '/var/run', '/root')
  }
  return dirs.map(resolveCanonicalPath)
}

function assertWorkspacePathAllowed(
  rawRootPath: string,
  options: { allowedWorkspaceRoots?: readonly string[]; dshHome?: string } = {},
): string {
  const trimmed = rawRootPath.trim()
  if (!trimmed || trimmed.includes('\0')) {
    throw new BoardDomainError('INVALID_INPUT', 'project.rootPath must be a valid non-empty string', 400)
  }
  const canonical = resolveCanonicalPath(trimmed)

  // Block filesystem root (e.g. `/` or `C:\`) and direct user home directory
  const parsedRoot = parse(canonical).root
  if (normalizePathForCompare(canonical) === normalizePathForCompare(parsedRoot)) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'Binding filesystem root directory is forbidden',
      403,
    )
  }
  const canonicalHome = resolveCanonicalPath(homedir())
  if (normalizePathForCompare(canonical) === normalizePathForCompare(canonicalHome)) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'Binding entire user home directory directly is forbidden',
      403,
    )
  }

  for (const denied of getSensitiveSystemDirs(options.dshHome)) {
    if (isEqualOrInside(canonical, denied)) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        'Project directory resides inside a restricted sensitive/system directory',
        403,
      )
    }
  }

  const configuredRoots = options.allowedWorkspaceRoots?.filter(Boolean)
  if (configuredRoots && configuredRoots.length > 0) {
    const canonicalRoots = configuredRoots.map(resolveCanonicalPath)
    const allowed = canonicalRoots.some((root) => isEqualOrInside(canonical, root))
    if (!allowed) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        'Project directory is outside configured allowedWorkspaceRoots',
        403,
      )
    }
  }

  return canonical
}

/**
 * Probes an independent local project directory for existence, Git repository state,
 * default branch, HEAD SHA, and dirty working-tree count.
 */
export function probeProjectDirectory(
  rawRootPath: string,
  options: {
    createIfMissing?: boolean
    allowedWorkspaceRoots?: readonly string[]
    dshHome?: string
  } = {},
): ProjectDirectoryProbe {
  const absPath = assertWorkspacePathAllowed(rawRootPath, {
    allowedWorkspaceRoots: options.allowedWorkspaceRoots,
    dshHome: options.dshHome,
  })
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
  const realAbs = resolveCanonicalPath(absPath)
  const st = statSync(realAbs)
  if (!st.isDirectory()) {
    throw new BoardDomainError('INVALID_INPUT', `Project path is not a directory: "${realAbs}"`, 400)
  }

  const inside = runGit(realAbs, ['rev-parse', '--is-inside-work-tree'])
  const isGitRepo = inside.ok && inside.stdout.trim() === 'true'
  if (!isGitRepo) {
    return {
      rootPath: realAbs,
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

  const topRes = runGit(realAbs, ['rev-parse', '--show-toplevel'])
  const gitTopLevel = topRes.ok && topRes.stdout.trim() ? resolve(topRes.stdout.trim()) : realAbs

  const symBranch = runGit(realAbs, ['symbolic-ref', '--short', 'HEAD'])
  let defaultBranch: string | null = symBranch.ok ? symBranch.stdout.trim() || null : null
  if (!defaultBranch) {
    const abbrev = runGit(realAbs, ['rev-parse', '--abbrev-ref', 'HEAD'])
    if (abbrev.ok) {
      const candidate = abbrev.stdout.trim()
      defaultBranch = candidate && candidate !== 'HEAD' ? candidate : null
    }
  }

  const headSha = readGitHeadSha(realAbs)
  const dirtyCount = countDirtyEntries(realAbs)
  const isolationBanner =
    dirtyCount > 0
      ? `Git 仓外 worktree 隔离（注意：新隔离副本未包含主工作区 ${dirtyCount} 个未提交改动）`
      : 'Git 仓外 worktree 隔离（主工作区干净）'

  return {
    rootPath: realAbs,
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
    allowedWorkspaceRoots?: readonly string[]
    dshHome?: string
  },
): { project: ProjectRecord; probe: ProjectDirectoryProbe } {
  const probe = probeProjectDirectory(input.rootPath, {
    createIfMissing: input.createIfMissing,
    allowedWorkspaceRoots: input.allowedWorkspaceRoots,
    dshHome: input.dshHome,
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
