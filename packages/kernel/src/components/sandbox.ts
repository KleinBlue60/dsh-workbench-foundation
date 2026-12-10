import { execFile } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { Context, Service } from 'cordis'
import '../services/cli-runner.js'
import {
  allocateLoopbackPort,
  checkPathWithinRoot,
  DEFAULT_IGNORE_DIRS,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_TOTAL_BYTES,
  runGit,
  safeJoin,
  sha256Buffer,
  walkControlledFiles,
} from './sandbox-paths.js'
import {
  applySandboxChangesToSource,
  computeSandboxDetailedDiff,
  isSandboxJunctionPath,
  type SandboxDiffDetailItem,
} from './sandbox-merge.js'

export type { SandboxDiffDetailItem } from './sandbox-merge.js'

const execFileAsync = promisify(execFile)

declare module 'cordis' {
  interface Context {
    sandbox: SandboxService
  }
}

export type SandboxIsolationMode = 'readonly-session' | 'git-worktree' | 'temp-sandbox'

export class SandboxLimitError extends Error {
  readonly code = 'SANDBOX_COPY_LIMIT_EXCEEDED'

  constructor(message: string) {
    super(message)
    this.name = 'SandboxLimitError'
  }
}

export interface PrepareSandboxInput {
  sessionId: string
  sourceCwd: string
  isolation: SandboxIsolationMode
  reuseNodeModules?: boolean
  copyEnvFiles?: string[]
  setupCommand?: string
  allocatePort?: boolean
  maxFileBytes?: number
  maxTotalBytes?: number
  ignoreDirs?: string[]
}

export interface SandboxHandle {
  sandboxId: string
  sessionId: string
  kind: 'readonly-session' | 'git-worktree' | 'temp-sandbox'
  sourceCwd: string
  effectiveCwd: string
  allowedPaths: string[]
  env: Record<string, string>
  worktreeRoot?: string
  sourceRepoRoot?: string
  repoSubdir?: string
  branchName?: string
  baseCommit?: string
  junctionPaths: string[]
  skippedLargeFiles: string[]
  baselineHashes?: Map<string, string>
}

export interface SandboxFileChange {
  path: string
  status: 'added' | 'modified' | 'deleted'
}

export interface SandboxGcReport {
  prunedWorktrees: string[]
  removedBranches: string[]
  removedDirs: string[]
  errors: string[]
}

export interface SandboxServiceConfig {
  sandboxBaseDir?: string
}

function sanitizeSegment(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9._-]/g, '-').replace(/^-+|-+$/g, '') || 'session'
}

function removeJunctionSafely(junctionPath: string): void {
  try {
    const st = lstatSync(junctionPath)
    if (!st.isSymbolicLink()) return
    try {
      unlinkSync(junctionPath)
    } catch {
      rmdirSync(junctionPath)
    }
  } catch {
    // Already removed
  }
}

/**
 * `comp-sandbox` — Graded workspace isolation manager (L1 Git Worktree with
 * `wb/<sessionId>` branches, dependency junction/env reuse & orphan GC; non-Git
 * controlled copy with ignore list & size fence; L2 path boundary validation).
 */
export class SandboxService extends Service {
  static inject = ['procRunner']

  readonly sandboxBaseDir: string
  private handles = new Map<string, SandboxHandle>()
  private seq = 0

  constructor(ctx: Context, config: SandboxServiceConfig = {}) {
    super(ctx, 'sandbox')
    this.sandboxBaseDir = config.sandboxBaseDir ?? join(tmpdir(), 'dsh-workbench-sandboxes')

    ctx.effect(() => () => {
      void this.cleanupAll()
    }, 'sandbox.cleanupAll()')
  }

  getHandle(sandboxId: string): SandboxHandle | undefined {
    return this.handles.get(sandboxId)
  }

  listHandles(): SandboxHandle[] {
    return [...this.handles.values()]
  }

  async prepareSandbox(input: PrepareSandboxInput): Promise<SandboxHandle> {
    const absSource = resolve(input.sourceCwd)
    const sandboxId = `sb_${sanitizeSegment(input.sessionId)}_${++this.seq}`
    const env: Record<string, string> = {
      WORKBENCH_SANDBOX_ID: sandboxId,
      WORKBENCH_SESSION_ID: input.sessionId,
      WORKBENCH_ISOLATION_MODE: input.isolation,
    }
    if (input.allocatePort) {
      const port = await allocateLoopbackPort()
      env.WORKBENCH_PORT = String(port)
      env.PORT = String(port)
    }

    if (input.isolation === 'readonly-session') {
      const handle: SandboxHandle = {
        sandboxId,
        sessionId: input.sessionId,
        kind: 'readonly-session',
        sourceCwd: absSource,
        effectiveCwd: absSource,
        allowedPaths: [absSource],
        env,
        junctionPaths: [],
        skippedLargeFiles: [],
      }
      this.handles.set(sandboxId, handle)
      return handle
    }

    if (input.isolation === 'git-worktree' && existsSync(absSource)) {
      const isGit = await runGit(absSource, ['rev-parse', '--is-inside-work-tree'])
      const hasHead = isGit.ok && (await runGit(absSource, ['rev-parse', '--verify', 'HEAD'])).ok
      if (hasHead) {
        return await this.prepareGitWorktree(sandboxId, absSource, input, env)
      }
    }

    return await this.prepareTempCopy(sandboxId, absSource, input, env)
  }

  private async prepareGitWorktree(
    sandboxId: string,
    absSource: string,
    input: PrepareSandboxInput,
    env: Record<string, string>,
  ): Promise<SandboxHandle> {
    const [topRes, prefixRes, headRes] = await Promise.all([
      runGit(absSource, ['rev-parse', '--show-toplevel']),
      runGit(absSource, ['rev-parse', '--show-prefix']),
      runGit(absSource, ['rev-parse', 'HEAD']),
    ])
    const sourceRepoRoot =
      topRes.ok && topRes.stdout.trim() ? resolve(topRes.stdout.trim()) : absSource
    const repoSubdir = prefixRes.ok
      ? prefixRes.stdout.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      : ''
    const baseCommit = headRes.ok ? headRes.stdout.trim() || undefined : undefined

    await runGit(sourceRepoRoot, ['worktree', 'prune'])

    const safeSess = sanitizeSegment(input.sessionId)
    let branchName = `wb/${safeSess}`
    const branchExists = await runGit(sourceRepoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`])
    if (branchExists.ok) {
      branchName = `wb/${safeSess}-${Date.now().toString(36)}`
    }

    const worktreeRoot = join(this.sandboxBaseDir, sandboxId)
    await mkdir(dirname(worktreeRoot), { recursive: true })
    if (existsSync(worktreeRoot)) {
      rmSync(worktreeRoot, { recursive: true, force: true })
    }

    const added = await runGit(sourceRepoRoot, ['worktree', 'add', '-b', branchName, worktreeRoot, 'HEAD'])
    if (!added.ok) {
      throw new Error(`git worktree add failed: ${added.stderr || added.stdout}`)
    }

    const effectiveCwd = repoSubdir ? join(worktreeRoot, ...repoSubdir.split('/')) : worktreeRoot
    if (!existsSync(effectiveCwd)) {
      await mkdir(effectiveCwd, { recursive: true })
    }

    const junctionPaths: string[] = []
    if (input.reuseNodeModules !== false) {
      this.linkNodeModules(absSource, effectiveCwd, junctionPaths)
      if (repoSubdir) {
        this.linkNodeModules(sourceRepoRoot, worktreeRoot, junctionPaths)
      }
    }

    if (Array.isArray(input.copyEnvFiles) && input.copyEnvFiles.length > 0) {
      const maxBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
      for (const relEnv of input.copyEnvFiles) {
        const srcEnv = safeJoin(absSource, relEnv)
        const dstEnv = safeJoin(effectiveCwd, relEnv)
        if (!srcEnv || !dstEnv || !existsSync(srcEnv)) continue
        try {
          const st = await lstat(srcEnv)
          if (!st.isFile() || st.size > maxBytes) continue
          await mkdir(dirname(dstEnv), { recursive: true })
          await writeFile(dstEnv, await readFile(srcEnv))
        } catch {
          // Ignore unreadable env file
        }
      }
    }

    if (input.setupCommand && input.setupCommand.trim()) {
      await this.runSetupCommand(input.setupCommand.trim(), effectiveCwd, env)
    }

    const handle: SandboxHandle = {
      sandboxId,
      sessionId: input.sessionId,
      kind: 'git-worktree',
      sourceCwd: absSource,
      effectiveCwd,
      allowedPaths: [effectiveCwd, ...(repoSubdir ? [worktreeRoot] : [])],
      env: { ...env, WORKBENCH_ISOLATED_CWD: effectiveCwd },
      worktreeRoot,
      sourceRepoRoot,
      repoSubdir: repoSubdir || undefined,
      branchName,
      baseCommit,
      junctionPaths,
      skippedLargeFiles: [],
    }
    this.handles.set(sandboxId, handle)
    return handle
  }

  private linkNodeModules(srcRoot: string, dstRoot: string, junctionPaths: string[]): void {
    const srcNm = join(srcRoot, 'node_modules')
    const dstNm = join(dstRoot, 'node_modules')
    if (!existsSync(srcNm) || existsSync(dstNm)) return
    try {
      symlinkSync(srcNm, dstNm, process.platform === 'win32' ? 'junction' : 'dir')
      junctionPaths.push(dstNm)
    } catch {
      // Non-fatal if symlink/junction unavailable
    }
  }

  private async runSetupCommand(
    command: string,
    cwd: string,
    env: Record<string, string>,
  ): Promise<void> {
    const shell = process.platform === 'win32' ? process.env.ComSpec || 'cmd.exe' : '/bin/sh'
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
    await execFileAsync(shell, args, {
      cwd,
      env: { ...process.env, ...env },
      windowsHide: true,
      timeout: 60000,
    })
  }

  private async prepareTempCopy(
    sandboxId: string,
    absSource: string,
    input: PrepareSandboxInput,
    env: Record<string, string>,
  ): Promise<SandboxHandle> {
    const worktreeRoot = join(this.sandboxBaseDir, sandboxId)
    await mkdir(worktreeRoot, { recursive: true })

    const ignoreSet = new Set(DEFAULT_IGNORE_DIRS)
    for (const extra of input.ignoreDirs ?? []) ignoreSet.add(extra)

    const maxFileBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES
    const maxTotalBytes = input.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES
    const baselineHashes = new Map<string, string>()
    const skippedLargeFiles: string[] = []
    let totalBytes = 0

    if (existsSync(absSource)) {
      const files = await walkControlledFiles(absSource, ignoreSet)
      for (const rel of files) {
        const srcFile = safeJoin(absSource, rel)
        const dstFile = safeJoin(worktreeRoot, rel)
        if (!srcFile || !dstFile) continue
        try {
          const st = await lstat(srcFile)
          if (!st.isFile()) continue
          if (st.size > maxFileBytes) {
            skippedLargeFiles.push(rel)
            continue
          }
          if (totalBytes + st.size > maxTotalBytes) {
            rmSync(worktreeRoot, { recursive: true, force: true })
            throw new SandboxLimitError(
              `Non-Git sandbox copy refused: source size exceeds maxTotalBytes (${maxTotalBytes} bytes) at "${rel}"`,
            )
          }
          await mkdir(dirname(dstFile), { recursive: true })
          const buf = await readFile(srcFile)
          await writeFile(dstFile, buf)
          totalBytes += buf.byteLength
          baselineHashes.set(rel, sha256Buffer(buf))
        } catch (err) {
          if (err instanceof SandboxLimitError) throw err
          // Skip transient/unreadable files
        }
      }
    }

    const handle: SandboxHandle = {
      sandboxId,
      sessionId: input.sessionId,
      kind: 'temp-sandbox',
      sourceCwd: absSource,
      effectiveCwd: worktreeRoot,
      allowedPaths: [worktreeRoot],
      env: { ...env, WORKBENCH_ISOLATED_CWD: worktreeRoot },
      worktreeRoot,
      junctionPaths: [],
      skippedLargeFiles,
      baselineHashes,
    }
    this.handles.set(sandboxId, handle)
    return handle
  }

  checkPathAccess(
    sandboxId: string,
    targetPath: string,
  ): { allowed: boolean; isOutOfBounds: boolean; resolvedPath?: string; reason?: string } {
    const handle = this.handles.get(sandboxId)
    if (!handle) {
      return { allowed: false, isOutOfBounds: true, reason: `Unknown sandbox "${sandboxId}"` }
    }
    for (const allowedRoot of handle.allowedPaths) {
      const check = checkPathWithinRoot(allowedRoot, targetPath)
      if (check.allowed) {
        return { allowed: true, isOutOfBounds: false, resolvedPath: check.resolvedPath }
      }
    }
    return {
      allowed: false,
      isOutOfBounds: true,
      reason: `Path "${targetPath}" is outside sandbox allowedPaths`,
    }
  }

  async computeDiff(sandboxId: string): Promise<SandboxFileChange[]> {
    const handle = this.handles.get(sandboxId)
    if (!handle || handle.kind === 'readonly-session' || !existsSync(handle.effectiveCwd)) {
      return []
    }

    if (handle.kind === 'git-worktree') {
      const status = await runGit(handle.worktreeRoot ?? handle.effectiveCwd, [
        'status',
        '--porcelain',
        '-z',
        '-uall',
      ])
      if (!status.ok) return []
      const changes: SandboxFileChange[] = []
      const tokens = status.stdout.split('\0')
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]
        if (!tok || tok.length < 4) continue
        const code = tok.slice(0, 2)
        const filePath = tok.slice(3)
        if (code[0] === 'R' || code[1] === 'R' || code[0] === 'C' || code[1] === 'C') i += 1
        if (!filePath || isSandboxJunctionPath(handle, filePath)) continue
        const statusVal: SandboxFileChange['status'] = code.includes('?') || code[0] === 'A'
          ? 'added'
          : code.includes('D')
            ? 'deleted'
            : 'modified'
        changes.push({ path: filePath, status: statusVal })
      }
      return changes
    }

    const base = handle.baselineHashes ?? new Map<string, string>()
    const currentFiles = await walkControlledFiles(handle.effectiveCwd)
    const currentSet = new Set(currentFiles)
    const changes: SandboxFileChange[] = []

    for (const rel of currentFiles) {
      const full = safeJoin(handle.effectiveCwd, rel)
      if (!full) continue
      const buf = readFileSync(full)
      const prevHash = base.get(rel)
      if (!prevHash) {
        changes.push({ path: rel, status: 'added' })
      } else if (sha256Buffer(buf) !== prevHash) {
        changes.push({ path: rel, status: 'modified' })
      }
    }
    for (const rel of base.keys()) {
      if (!currentSet.has(rel)) {
        changes.push({ path: rel, status: 'deleted' })
      }
    }
    return changes
  }

  async computeDetailedDiff(sandboxId: string): Promise<SandboxDiffDetailItem[]> {
    const handle = this.handles.get(sandboxId)
    if (!handle) return []
    return await computeSandboxDetailedDiff(handle)
  }

  async applyToSource(sandboxId: string): Promise<{ appliedFiles: string[] }> {
    const handle = this.handles.get(sandboxId)
    if (!handle) {
      throw new Error(`Unknown sandbox "${sandboxId}"`)
    }
    return await applySandboxChangesToSource(handle)
  }

  async cleanupSandbox(sandboxId: string): Promise<boolean> {
    const handle = this.handles.get(sandboxId)
    if (!handle) return false
    this.handles.delete(sandboxId)

    // Unlink directory junctions FIRST so source node_modules is never touched
    for (const jPath of handle.junctionPaths) {
      removeJunctionSafely(jPath)
    }

    if (handle.kind === 'git-worktree' && handle.sourceRepoRoot && handle.worktreeRoot) {
      await runGit(handle.sourceRepoRoot, ['worktree', 'remove', '--force', handle.worktreeRoot])
      if (existsSync(handle.worktreeRoot)) {
        try {
          rmSync(handle.worktreeRoot, { recursive: true, force: true })
        } catch {}
      }
      await runGit(handle.sourceRepoRoot, ['worktree', 'prune'])
      if (handle.branchName) {
        await runGit(handle.sourceRepoRoot, ['branch', '-D', handle.branchName])
      }
      return true
    }

    if (handle.kind === 'temp-sandbox' && handle.worktreeRoot && existsSync(handle.worktreeRoot)) {
      try {
        rmSync(handle.worktreeRoot, { recursive: true, force: true })
      } catch {}
    }
    return true
  }

  async gcOrphans(options?: { repoRoot?: string }): Promise<SandboxGcReport> {
    const report: SandboxGcReport = {
      prunedWorktrees: [],
      removedBranches: [],
      removedDirs: [],
      errors: [],
    }
    const activeRoots = new Set(
      [...this.handles.values()].map((h) => h.worktreeRoot).filter((x): x is string => Boolean(x)),
    )
    const activeBranches = new Set(
      [...this.handles.values()]
        .map((h) => (h.branchName ? `refs/heads/${h.branchName}` : undefined))
        .filter((x): x is string => Boolean(x)),
    )

    if (options?.repoRoot && existsSync(options.repoRoot)) {
      const repoRoot = resolve(options.repoRoot)
      await runGit(repoRoot, ['worktree', 'prune'])
      const listRes = await runGit(repoRoot, ['worktree', 'list', '--porcelain'])
      if (listRes.ok) {
        const blocks = listRes.stdout.split(/\r?\n\r?\n/)
        for (const block of blocks) {
          const wtLine = /^worktree\s+(.+)$/m.exec(block)
          const brLine = /^branch\s+(.+)$/m.exec(block)
          if (!wtLine) continue
          const wtPath = resolve(wtLine[1]!.trim())
          const branchRef = brLine?.[1]?.trim()
          if (!branchRef || !branchRef.startsWith('refs/heads/wb/')) continue
          if (activeRoots.has(wtPath) || activeBranches.has(branchRef)) continue

          const nmPath = join(wtPath, 'node_modules')
          removeJunctionSafely(nmPath)
          const remRes = await runGit(repoRoot, ['worktree', 'remove', '--force', wtPath])
          if (!remRes.ok && existsSync(wtPath)) {
            try {
              rmSync(wtPath, { recursive: true, force: true })
            } catch (err) {
              report.errors.push(`Failed removing ${wtPath}: ${String(err)}`)
            }
          }
          report.prunedWorktrees.push(wtPath)
          const shortBranch = branchRef.replace(/^refs\/heads\//, '')
          const brDel = await runGit(repoRoot, ['branch', '-D', shortBranch])
          if (brDel.ok) report.removedBranches.push(shortBranch)
        }
        await runGit(repoRoot, ['worktree', 'prune'])
      }
    }

    if (existsSync(this.sandboxBaseDir)) {
      try {
        for (const entry of readdirSync(this.sandboxBaseDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue
          const dirPath = resolve(join(this.sandboxBaseDir, entry.name))
          if (activeRoots.has(dirPath)) continue
          removeJunctionSafely(join(dirPath, 'node_modules'))
          try {
            rmSync(dirPath, { recursive: true, force: true })
            report.removedDirs.push(dirPath)
          } catch (err) {
            report.errors.push(`Failed removing orphan dir ${dirPath}: ${String(err)}`)
          }
        }
      } catch (err) {
        report.errors.push(String(err))
      }
    }

    return report
  }

  private async cleanupAll(): Promise<void> {
    for (const id of [...this.handles.keys()]) {
      await this.cleanupSandbox(id).catch(() => {})
    }
    if (existsSync(this.sandboxBaseDir)) {
      try {
        mkdirSync(this.sandboxBaseDir, { recursive: true })
      } catch {}
    }
  }
}
