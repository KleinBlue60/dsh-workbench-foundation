import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { computeWorktreeArtifactHash, evaluatePathPolicy } from './mechanical-gate.js'
import { assertValidGitRef, countDirtyEntries, runGit } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import { decodeProjectRow, decodeTaskRow } from './store-decoders.js'
import { listSubsteps } from './store-slice2.js'
import { assertWorktreeAllowedPaths, collectWorktreeChangedPaths } from './worktree-manager.js'
import {
  BoardDomainError,
  type PreflightBaselineChoice,
  type PreflightBlocker,
  type PreflightCheckReport,
} from './types.js'
export {
  finalizeTaskAndCleanup,
  listPendingCleanups,
  reclaimPendingCleanups,
  resolveArchivesRoot,
  type FinalizeTaskInput,
} from './finalize-cleanup.js'
export { submitTestingVerdict } from './testing-verdict.js'
export {
  rehearseShadowMerge,
  type RehearseShadowMergeInput,
  type ShadowMergeCommandSpec,
} from './shadow-merge.js'

const DEFAULT_MERGE_LOCK_LEASE_MS = 5 * 60 * 1000

export function normalizeRepoLockKey(repoRoot: string): string {
  const abs = resolve(repoRoot)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function acquireRepoMergeLock(
  store: TaskBoardStore,
  repoRoot: string,
  taskId: string,
  options: { leaseTtlMs?: number; holderPid?: number } = {},
): { repoLockKey: string; holderId: string; leaseExpiresAt: number } {
  const repoLockKey = normalizeRepoLockKey(repoRoot)
  const holderId = `lock_${randomUUID().slice(0, 8)}`
  const leaseTtlMs = Math.max(100, options.leaseTtlMs ?? DEFAULT_MERGE_LOCK_LEASE_MS)
  const holderPid = options.holderPid ?? process.pid
  let leaseExpiresAt = 0

  store.writeControlTx((db, _emit, now) => {
    const ts = now()
    const existing = db
      .prepare(
        'SELECT repo_key, task_id, holder_id, holder_pid, lease_expires_at FROM repo_merge_locks WHERE repo_key = ?;',
      )
      .get(repoLockKey) as Record<string, unknown> | undefined
    if (existing) {
      const existingExpiry = Number(existing.lease_expires_at ?? 0)
      if (existingExpiry > 0 && existingExpiry <= ts) {
        // Stale lease TTL expired: auto-recover lock cleanly
        db.prepare('DELETE FROM repo_merge_locks WHERE repo_key = ?;').run(repoLockKey)
      } else {
        throw new BoardDomainError(
          'MERGE_LOCK_HELD',
          `Repository merge lock is currently held by task "${String(existing.task_id)}"`,
          409,
          {
            repoLockKey,
            heldByTaskId: String(existing.task_id),
            heldByHolderId: String(existing.holder_id),
            holderPid: existing.holder_pid == null ? null : Number(existing.holder_pid),
            leaseExpiresAt: existingExpiry,
          },
        )
      }
    }
    leaseExpiresAt = ts + leaseTtlMs
    db.prepare(
      `INSERT INTO repo_merge_locks (repo_key, task_id, holder_id, acquired_at, holder_pid, lease_expires_at)
       VALUES (?, ?, ?, ?, ?, ?);`,
    ).run(repoLockKey, taskId, holderId, ts, holderPid, leaseExpiresAt)
  })
  return { repoLockKey, holderId, leaseExpiresAt }
}

export function verifyHeldRepoMergeLock(
  store: TaskBoardStore,
  repoRoot: string,
  holderId: string,
): { repoLockKey: string; holderId: string; taskId: string; leaseExpiresAt: number } {
  const cleanHolder = holderId.trim()
  const repoLockKey = normalizeRepoLockKey(repoRoot)
  const { row, nowMs } = store.readControl((db, now) => ({
    row: db
      .prepare(
        'SELECT repo_key, task_id, holder_id, lease_expires_at FROM repo_merge_locks WHERE repo_key = ?;',
      )
      .get(repoLockKey) as Record<string, unknown> | undefined,
    nowMs: now(),
  }))
  const leaseExpiresAt = row ? Number(row.lease_expires_at ?? 0) : 0
  const expired = Boolean(row && leaseExpiresAt > 0 && leaseExpiresAt <= nowMs)
  if (!cleanHolder || !row || expired || String(row.holder_id) !== cleanHolder) {
    throw new BoardDomainError(
      'MERGE_LOCK_HELD',
      'Provided heldMergeLockHolderId does not hold an active merge lock for this repository',
      409,
      {
        repoLockKey,
        providedHolderId: cleanHolder || null,
        heldByTaskId: row && !expired ? String(row.task_id) : null,
        heldByHolderId: row && !expired ? String(row.holder_id) : null,
      },
    )
  }
  return {
    repoLockKey,
    holderId: String(row.holder_id),
    taskId: String(row.task_id),
    leaseExpiresAt,
  }
}

export function releaseRepoMergeLock(
  store: TaskBoardStore,
  repoRoot: string,
  holderId: string,
): void {
  const repoLockKey = normalizeRepoLockKey(repoRoot)
  try {
    store.writeControlTx((db) => {
      db.prepare('DELETE FROM repo_merge_locks WHERE repo_key = ? AND holder_id = ?;').run(
        repoLockKey,
        holderId,
      )
    })
  } catch {
    // Store may already be closed
  }
}

export function assertPrPushAllowed(options: { force?: boolean } = {}): void {
  if (options.force === true) {
    throw new BoardDomainError(
      'FORCE_PUSH_FORBIDDEN',
      'Force push (--force) is forbidden on pr_open branches; append follow-up commits instead',
      403,
    )
  }
}

function parseMergeTreeConflictedFiles(stdout: string): string[] {
  const files = new Set<string>()
  const lines = stdout.split(/\r?\n/)
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? ''
    if (!line.trim()) break
    const tabIdx = line.indexOf('\t')
    if (tabIdx > 0) {
      const pathPart = line.slice(tabIdx + 1).trim()
      if (pathPart) files.add(pathPart)
    }
  }
  return Array.from(files).sort()
}

export interface RunPreflightInput {
  taskId: string
  mode: 'local_merge' | 'pr_open'
  worktreePath?: string
  branchName?: string
  baseBranch?: string
  remoteName?: string
  chosenBaseline?: PreflightBaselineChoice
  expectedArtifactHash?: string
  artifactPaths?: string[]
  allowedPaths?: string[]
  bindTargetBaseRef?: boolean
  heldMergeLockHolderId?: string
}

/**
 * Executes the 5 mandatory Pre-flight safety checks before local merge or opening a PR.
 */
export function runPreflightChecks(
  store: TaskBoardStore,
  input: RunPreflightInput,
): PreflightCheckReport {
  const { task, project } = store.readControl((db) => {
    const tRow = db.prepare('SELECT * FROM tasks WHERE id = ?;').get(input.taskId) as
      | Record<string, unknown>
      | undefined
    if (!tRow) throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    const t = decodeTaskRow(tRow)
    const pRow = db.prepare('SELECT * FROM projects WHERE id = ?;').get(t.projectId) as
      | Record<string, unknown>
      | undefined
    if (!pRow) throw new BoardDomainError('NOT_FOUND', `Project "${t.projectId}" not found`, 404)
    return { task: t, project: decodeProjectRow(pRow) }
  })

  const blockers: PreflightBlocker[] = []
  const warnings: string[] = []
  const repoLockKey = normalizeRepoLockKey(project.rootPath)

  // ── Check 1: Dirty main worktree ──────────────────────────────────────────
  const dirtyCount = project.isGitRepo ? countDirtyEntries(project.rootPath) : 0
  const dirtyOk = dirtyCount === 0
  if (!dirtyOk) {
    warnings.push(`主工作区有 ${dirtyCount} 个未提交改动，已禁用一键本地自动合并`)
  }

  // ── Check 2: ahead/behind baseline check ──────────────────────────────────
  const remoteName = input.remoteName?.trim()
    ? assertValidGitRef(input.remoteName, 'remoteName')
    : 'origin'
  let baseBranch = input.baseBranch?.trim()
    ? assertValidGitRef(input.baseBranch, 'baseBranch')
    : project.defaultBranch || null
  if (project.isGitRepo && !baseBranch) {
    const sym = runGit(project.rootPath, ['symbolic-ref', '--short', 'HEAD'])
    if (sym.ok && sym.stdout.trim()) baseBranch = sym.stdout.trim()
  }
  const safeBranchName = input.branchName?.trim()
    ? assertValidGitRef(input.branchName, 'branchName')
    : undefined

  let hasRemote = false
  let remoteRef: string | null = null
  let ahead = 0
  let behind = 0
  if (project.isGitRepo && baseBranch) {
    const candidateRef = `refs/remotes/${remoteName}/${baseBranch}`
    const refExists = runGit(project.rootPath, ['show-ref', '--verify', '--quiet', candidateRef])
    if (refExists.ok) {
      hasRemote = true
      remoteRef = `${remoteName}/${baseBranch}`
      const counts = runGit(project.rootPath, [
        'rev-list',
        '--left-right',
        '--count',
        `${remoteRef}...${baseBranch}`,
      ])
      if (counts.ok) {
        const parts = counts.stdout.trim().split(/\s+/)
        behind = Number(parts[0] ?? 0) || 0
        ahead = Number(parts[1] ?? 0) || 0
      }
    }
  }

  const requiresBaselineChoice = hasRemote && ahead > 0
  const baselineOptions: PreflightBaselineChoice[] = requiresBaselineChoice
    ? ['origin_base', 'local_head']
    : []
  const chosenBaseline = input.chosenBaseline ?? null
  if (requiresBaselineChoice && !chosenBaseline) {
    warnings.push(
      `本地 ${baseBranch} 领先 ${remoteRef} ${ahead} 个提交；开 PR 前须显式选择基线`,
    )
  }

  // ── Check 3: Traceless `git merge-tree --write-tree` conflict rehearsal ───
  let mergeTreeChecked = false
  let mergeTreeOk = true
  let hasConflicts = false
  let treeSha: string | null = null
  let conflictedFiles: string[] = []
  const targetBaseRef =
    chosenBaseline === 'origin_base' && remoteRef ? remoteRef : baseBranch

  if (!project.isGitRepo) {
    blockers.push({ code: 'NON_GIT_REPO', message: 'Non-Git project cannot run merge-tree pre-flight' })
    mergeTreeOk = false
  } else if (safeBranchName && targetBaseRef) {
    mergeTreeChecked = true
    const mtRes = runGit(project.rootPath, [
      'merge-tree',
      '--write-tree',
      targetBaseRef,
      safeBranchName,
    ])
    if (mtRes.ok) {
      treeSha = mtRes.stdout.split(/\r?\n/)[0]?.trim() || null
      mergeTreeOk = true
    } else if (mtRes.status === 1) {
      hasConflicts = true
      mergeTreeOk = false
      conflictedFiles = parseMergeTreeConflictedFiles(mtRes.stdout)
      blockers.push({
        code: 'MERGE_CONFLICT',
        message: `Conflict detected against "${targetBaseRef}": ${conflictedFiles.join(', ') || 'see merge-tree output'}`,
        details: { targetBaseRef, branchName: safeBranchName, conflictedFiles },
      })
    } else {
      mergeTreeOk = false
      blockers.push({
        code: 'MISSING_BRANCH',
        message: `git merge-tree failed: ${mtRes.stderr.trim() || mtRes.stdout.trim()}`,
      })
    }
  }

  // ── Check 4: "Tested === Merged" artifact hash + hygiene check ────────────
  let artifactChecked = false
  let artifactOk = true
  let currentArtifactHash: string | null = null
  let hashMatched: boolean | null = null
  let pathPolicyStatus: PreflightCheckReport['artifactHygiene']['pathPolicyStatus'] = null
  let hardBlockedPaths: string[] = []

  if (input.worktreePath && existsSync(input.worktreePath)) {
    artifactChecked = true
    currentArtifactHash = computeWorktreeArtifactHash(input.worktreePath, input.artifactPaths, {
      targetBaseRef: input.bindTargetBaseRef && targetBaseRef ? targetBaseRef : undefined,
    })
    if (input.expectedArtifactHash) {
      hashMatched = currentArtifactHash === input.expectedArtifactHash
      if (!hashMatched) {
        artifactOk = false
        blockers.push({
          code: 'ARTIFACT_HASH_MISMATCH',
          message: 'Worktree changed since testing; re-verify before merge',
          details: {
            expectedArtifactHash: input.expectedArtifactHash,
            currentArtifactHash,
          },
        })
      }
    }
    const changed = collectWorktreeChangedPaths(input.worktreePath, targetBaseRef ?? undefined)
    const pkgComparisons: Record<string, { before: string | null; after: string | null }> = {}
    for (const rel of changed) {
      if (rel === 'package.json' || rel.endsWith('/package.json')) {
        const refForBase = targetBaseRef ?? 'HEAD'
        const beforeRes = runGit(input.worktreePath, ['show', `${refForBase}:${rel}`])
        const full = resolve(input.worktreePath, rel)
        const after = existsSync(full) ? readFileSync(full, 'utf8') : null
        pkgComparisons[rel] = {
          before: beforeRes.ok ? beforeRes.stdout : null,
          after,
        }
      }
    }
    const policy = evaluatePathPolicy(changed, { packageJsonComparisons: pkgComparisons })
    pathPolicyStatus = policy.status
    hardBlockedPaths = policy.hardBlocked.map((f) => f.path)
    if (hardBlockedPaths.length > 0) {
      artifactOk = false
      blockers.push({
        code: 'HYGIENE_VIOLATION',
        message: `Hard-blocked path(s) present: ${hardBlockedPaths.join(', ')}`,
        details: { hardBlockedPaths },
      })
    }

    const effectiveAllowedPaths = input.allowedPaths?.length
      ? input.allowedPaths
      : (() => {
          const subs = listSubsteps(store, task.id).filter(
            (s) => s.kind === 'write_code' && s.allowedPaths.length > 0,
          )
          return subs.length > 0 ? Array.from(new Set(subs.flatMap((s) => s.allowedPaths))) : []
        })()
    if (effectiveAllowedPaths.length > 0) {
      try {
        assertWorktreeAllowedPaths(input.worktreePath, effectiveAllowedPaths, targetBaseRef ?? undefined)
      } catch (err) {
        if (err instanceof BoardDomainError) {
          artifactOk = false
          blockers.push({
            code: 'HYGIENE_VIOLATION',
            message: err.message,
            details: err.details,
          })
        } else {
          throw err
        }
      }
    }
  }

  // ── Check 5: Per-repo merge mutex (respecting lease TTL expiry) ───────────
  const { lockRow, nowMs } = store.readControl((db, now) => ({
    lockRow: db
      .prepare('SELECT task_id, holder_id, lease_expires_at FROM repo_merge_locks WHERE repo_key = ?;')
      .get(repoLockKey) as Record<string, unknown> | undefined,
    nowMs: now(),
  }))
  const leaseExpiry = lockRow ? Number(lockRow.lease_expires_at ?? 0) : 0
  const lockExpired = Boolean(lockRow && leaseExpiry > 0 && leaseExpiry <= nowMs)
  const activeLockRow = lockExpired ? undefined : lockRow
  const heldByTaskId = activeLockRow ? String(activeLockRow.task_id) : null
  const heldByHolderId = activeLockRow ? String(activeLockRow.holder_id) : null
  const providedHolderId =
    input.heldMergeLockHolderId !== undefined ? input.heldMergeLockHolderId.trim() : undefined
  const mutexOk =
    providedHolderId !== undefined
      ? Boolean(providedHolderId && activeLockRow && heldByHolderId === providedHolderId)
      : !activeLockRow || heldByTaskId === task.id
  if (!mutexOk) {
    blockers.push({
      code: 'MERGE_LOCK_HELD',
      message:
        providedHolderId !== undefined
          ? 'Provided heldMergeLockHolderId does not hold an active merge lock for this repository'
          : `Repository merge lock held by task "${heldByTaskId}"`,
      details: {
        repoLockKey,
        heldByTaskId,
        heldByHolderId,
        ...(providedHolderId !== undefined ? { providedHolderId: providedHolderId || null } : {}),
      },
    })
  }

  const localBlockers = [...blockers]
  if (!dirtyOk) {
    localBlockers.push({
      code: 'MAIN_WORKTREE_DIRTY',
      message: `Main worktree has ${dirtyCount} uncommitted change(s); one-click local merge is disabled`,
      details: { dirtyCount },
    })
  }
  const prBlockers = [...blockers]
  if (requiresBaselineChoice && !chosenBaseline) {
    prBlockers.push({
      code: 'BASELINE_CHOICE_REQUIRED',
      message: `Local "${baseBranch}" is ahead of "${remoteRef}" by ${ahead} commit(s); choose "origin_base" or "local_head"`,
      details: { ahead, behind, remoteRef, baseBranch },
    })
  }

  const report: PreflightCheckReport = {
    taskId: task.id,
    projectId: project.id,
    mode: input.mode,
    dirtyMainWorktree: { ok: dirtyOk, dirtyCount },
    aheadBehind: {
      hasRemote,
      remoteRef,
      baseBranch,
      ahead,
      behind,
      requiresBaselineChoice,
      baselineOptions,
      chosenBaseline,
    },
    mergeTree: {
      checked: mergeTreeChecked,
      ok: mergeTreeOk,
      hasConflicts,
      treeSha,
      targetBaseRef,
      branchName: safeBranchName ?? null,
      conflictedFiles,
    },
    artifactHygiene: {
      checked: artifactChecked,
      ok: artifactOk,
      expectedArtifactHash: input.expectedArtifactHash ?? null,
      currentArtifactHash,
      hashMatched,
      pathPolicyStatus,
      hardBlockedPaths,
    },
    mergeMutex: {
      ok: mutexOk,
      repoLockKey,
      heldByTaskId,
      heldByHolderId,
    },
    canLocalAutoMerge: localBlockers.length === 0,
    canOpenPr: prBlockers.length === 0,
    blockers: input.mode === 'local_merge' ? localBlockers : prBlockers,
    warnings,
    rollbackTemplate: 'git revert -m 1 <mergeCommitSha>',
  }

  store.writeControlTx((_db, emit) => {
    emit({
      type: 'task.preflight_checked',
      projectId: project.id,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        mode: input.mode,
        canLocalAutoMerge: report.canLocalAutoMerge,
        canOpenPr: report.canOpenPr,
        blockerCodes: report.blockers.map((b) => b.code),
      },
    })
  })

  return report
}
