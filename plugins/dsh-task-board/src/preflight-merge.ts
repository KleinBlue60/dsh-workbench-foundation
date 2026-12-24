import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { computeWorktreeArtifactHash, evaluatePathPolicy } from './mechanical-gate.js'
import { redactPayload, type MemoryOutboxWorker } from './memory-outbox-worker.js'
import type { PreviewManager } from './preview-manager.js'
import { countDirtyEntries, readGitHeadSha, runGit } from './project-binder.js'
import { assertLegalStageTransition } from './state-machine.js'
import type { TaskBoardStore } from './store.js'
import { decodePendingCleanupRow, decodeProjectRow, decodeTaskRow } from './store-decoders.js'
import { enqueueFinalArchive } from './store-slice2.js'
import {
  collectWorktreeChangedPaths,
  removeTaskWorktree,
  sanitizePathSegment,
  type RemoveWorktreeResult,
} from './worktree-manager.js'
import {
  BoardDomainError,
  type FinalizeTaskResult,
  type HostProbeScreenshot,
  type PendingCleanupRecord,
  type PreflightBaselineChoice,
  type PreflightBlocker,
  type PreflightCheckReport,
} from './types.js'
export { submitTestingVerdict } from './testing-verdict.js'

export function resolveArchivesRoot(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'archives')
}

export function normalizeRepoLockKey(repoRoot: string): string {
  const abs = resolve(repoRoot)
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

export function acquireRepoMergeLock(
  store: TaskBoardStore,
  repoRoot: string,
  taskId: string,
): { repoLockKey: string; holderId: string } {
  const repoLockKey = normalizeRepoLockKey(repoRoot)
  const holderId = `lock_${randomUUID().slice(0, 8)}`
  store.writeControlTx((db, _emit, now) => {
    const existing = db
      .prepare('SELECT repo_key, task_id, holder_id FROM repo_merge_locks WHERE repo_key = ?;')
      .get(repoLockKey) as Record<string, unknown> | undefined
    if (existing) {
      throw new BoardDomainError(
        'MERGE_LOCK_HELD',
        `Repository merge lock is currently held by task "${String(existing.task_id)}"`,
        409,
        {
          repoLockKey,
          heldByTaskId: String(existing.task_id),
          heldByHolderId: String(existing.holder_id),
        },
      )
    }
    db.prepare(
      'INSERT INTO repo_merge_locks (repo_key, task_id, holder_id, acquired_at) VALUES (?, ?, ?, ?);',
    ).run(repoLockKey, taskId, holderId, now())
  })
  return { repoLockKey, holderId }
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
  // Skip first line (tree OID) and stop at blank line separating index entries from messages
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
  const remoteName = input.remoteName?.trim() || 'origin'
  let baseBranch = input.baseBranch?.trim() || project.defaultBranch || null
  if (project.isGitRepo && !baseBranch) {
    const sym = runGit(project.rootPath, ['symbolic-ref', '--short', 'HEAD'])
    if (sym.ok && sym.stdout.trim()) baseBranch = sym.stdout.trim()
  }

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
  } else if (input.branchName && targetBaseRef) {
    mergeTreeChecked = true
    const mtRes = runGit(project.rootPath, [
      'merge-tree',
      '--write-tree',
      targetBaseRef,
      input.branchName,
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
        details: { targetBaseRef, branchName: input.branchName, conflictedFiles },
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
    currentArtifactHash = computeWorktreeArtifactHash(input.worktreePath, input.artifactPaths)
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
    const policy = evaluatePathPolicy(changed)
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
  }

  // ── Check 5: Per-repo merge mutex ─────────────────────────────────────────
  const lockRow = store.readControl((db) =>
    db
      .prepare('SELECT task_id, holder_id FROM repo_merge_locks WHERE repo_key = ?;')
      .get(repoLockKey) as Record<string, unknown> | undefined,
  )
  const heldByTaskId = lockRow ? String(lockRow.task_id) : null
  const heldByHolderId = lockRow ? String(lockRow.holder_id) : null
  const mutexOk = !lockRow || heldByTaskId === task.id
  if (!mutexOk) {
    blockers.push({
      code: 'MERGE_LOCK_HELD',
      message: `Repository merge lock held by task "${heldByTaskId}"`,
      details: { repoLockKey, heldByTaskId, heldByHolderId },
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
      branchName: input.branchName ?? null,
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

export interface FinalizeTaskInput {
  taskId: string
  mode: 'local_merge' | 'pr_open' | 'cancelled'
  worktreePath?: string
  branchName?: string
  baseBranch?: string
  remoteName?: string
  chosenBaseline?: PreflightBaselineChoice
  expectedArtifactHash?: string
  artifactPaths?: string[]
  forcePush?: boolean
  screenshots?: HostProbeScreenshot[]
  prUrl?: string
  removeWorktreeFn?: (args: {
    projectRoot: string
    worktreePath: string
    dshHome?: string
    force?: boolean
  }) => RemoveWorktreeResult
}

/**
 * Executes the strict 6-step completion & cleanup sequence:
 * 1. `merge_or_pr` (under per-repo merge mutex)
 * 2. `stop_previews` (process trees + verify port release)
 * 3. `enqueue_outbox_archive` (redacted, offline non-blocking)
 * 4. `preserve_archive_bundle` (manifest + `host_probe` screenshots outside worktree)
 * 5. `detach_ntfs_junctions` & 6. `remove_worktree` (skipped when `mode === 'pr_open'`;
 *    records `pending_cleanups` on Windows file lock)
 */
export async function finalizeTaskAndCleanup(
  deps: {
    store: TaskBoardStore
    previewManager: PreviewManager
    outboxWorker: MemoryOutboxWorker
    dshHome?: string
  },
  input: FinalizeTaskInput,
): Promise<FinalizeTaskResult> {
  const { store, previewManager, outboxWorker } = deps
  const cleanupStepsExecuted: string[] = []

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

  let mergeCommitSha: string | null = null
  let rollbackCommand: string | null = null
  let finalStage: string = task.stage

  // Step 1: Merge / PR / Cancel (with mutex for merge/PR)
  if (input.mode === 'cancelled') {
    if (task.stage !== 'cancelled' && task.stage !== 'done') {
      finalStage = store.cancelTask(task.id, 'finalized_cancelled').stage
    }
    cleanupStepsExecuted.push('merge_or_pr')
  } else {
    assertPrPushAllowed({ force: input.forcePush })
    const lock = acquireRepoMergeLock(store, project.rootPath, task.id)
    try {
      const preflight = runPreflightChecks(store, {
        taskId: task.id,
        mode: input.mode,
        worktreePath: input.worktreePath,
        branchName: input.branchName,
        baseBranch: input.baseBranch,
        remoteName: input.remoteName,
        chosenBaseline: input.chosenBaseline,
        expectedArtifactHash: input.expectedArtifactHash,
        artifactPaths: input.artifactPaths,
      })

      if (input.mode === 'local_merge') {
        assertLegalStageTransition(task, 'done')
        if (!preflight.canLocalAutoMerge) {
          throw new BoardDomainError(
            'PREFLIGHT_BLOCKED',
            `Local merge blocked: ${preflight.blockers.map((b) => b.message).join('; ')}`,
            409,
            { blockers: preflight.blockers },
          )
        }
        if (input.branchName) {
          const mergeRes = runGit(project.rootPath, [
            'merge',
            '--no-ff',
            input.branchName,
            '-m',
            `Merge task ${task.id} (${input.branchName})`,
          ])
          if (!mergeRes.ok) {
            throw new BoardDomainError(
              'PREFLIGHT_BLOCKED',
              `git merge --no-ff failed: ${mergeRes.stderr.trim() || mergeRes.stdout.trim()}`,
              409,
            )
          }
          mergeCommitSha = readGitHeadSha(project.rootPath)
          rollbackCommand = mergeCommitSha ? `git revert -m 1 ${mergeCommitSha}` : null
        }
        finalStage = store.transitionStage({
          taskId: task.id,
          toStage: 'done',
          reason: 'local_merge_completed',
        }).stage
      } else {
        assertLegalStageTransition(task, 'pr_open')
        if (!preflight.canOpenPr) {
          const needsBaseline = preflight.blockers.some((b) => b.code === 'BASELINE_CHOICE_REQUIRED')
          throw new BoardDomainError(
            needsBaseline ? 'BASELINE_CHOICE_REQUIRED' : 'PREFLIGHT_BLOCKED',
            `PR open blocked: ${preflight.blockers.map((b) => b.message).join('; ')}`,
            409,
            { blockers: preflight.blockers },
          )
        }
        finalStage = store.transitionStage({
          taskId: task.id,
          toStage: 'pr_open',
          reason: 'pr_opened',
        }).stage
      }
      cleanupStepsExecuted.push('merge_or_pr')
    } finally {
      releaseRepoMergeLock(store, project.rootPath, lock.holderId)
    }
  }

  // Step 2: Stop preview process trees & verify port release
  const stopRes = await previewManager.stopTaskPreviews(task.id, `finalize_${input.mode}`)
  cleanupStepsExecuted.push('stop_previews')

  // Step 3: Enqueue redacted outbox archive (offline non-blocking)
  const outbox = enqueueFinalArchive(store, task.id)
  outboxWorker.nudge()
  cleanupStepsExecuted.push('enqueue_outbox_archive')

  // Step 4: Preserve archive bundle & host_probe screenshots BEFORE deleting worktree
  const archivesRoot = resolveArchivesRoot(deps.dshHome)
  const archiveBundleDir = join(
    archivesRoot,
    sanitizePathSegment(project.id, 'projectId'),
    sanitizePathSegment(task.id, 'taskId'),
  )
  mkdirSync(archiveBundleDir, { recursive: true })
  const preservedScreenshots: string[] = []
  for (const shot of input.screenshots ?? []) {
    if (shot.producer !== 'host_probe') continue
    if (!shot.path || !existsSync(shot.path)) continue
    const dest = join(archiveBundleDir, `${sanitizePathSegment(shot.id, 'shotId')}-${basename(shot.path)}`)
    copyFileSync(shot.path, dest)
    preservedScreenshots.push(dest)
  }
  const latestTask = store.getTask(task.id) ?? task
  const manifest = redactPayload({
    taskId: latestTask.id,
    projectId: project.id,
    mode: input.mode,
    finalStage,
    specVersion: latestTask.specVersion,
    lockedSpecHash: latestTask.lockedSpecHash,
    mergeCommitSha,
    rollbackCommand,
    prUrl: input.prUrl ?? null,
    preservedScreenshots,
    outboxId: outbox.id,
    archivedAt: Date.now(),
  })
  writeFileSync(join(archiveBundleDir, 'archive-manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  cleanupStepsExecuted.push('preserve_archive_bundle')

  // Steps 5 & 6: Detach NTFS junctions & remove worktree (retained for pr_open!)
  let worktreeCleanupStatus: FinalizeTaskResult['worktreeCleanupStatus'] = 'skipped'
  let pendingCleanupId: string | null = null

  if (input.mode === 'pr_open') {
    worktreeCleanupStatus = 'retained_for_pr'
  } else if (input.worktreePath) {
    const wtPath = input.worktreePath
    const remover = input.removeWorktreeFn ?? removeTaskWorktree
    const rmRes = remover({
      projectRoot: project.rootPath,
      worktreePath: wtPath,
      dshHome: deps.dshHome,
      force: true,
    })
    cleanupStepsExecuted.push('detach_ntfs_junctions', 'remove_worktree')
    worktreeCleanupStatus = rmRes.status

    if (rmRes.status === 'cleanup_pending') {
      pendingCleanupId = `cln_${randomUUID().slice(0, 8)}`
      const errMsg = rmRes.error ?? 'Windows file lock prevented worktree removal'
      store.writeControlTx((db, emit, now) => {
        const ts = now()
        db.prepare(
          `INSERT INTO pending_cleanups (
            id, task_id, project_id, project_root, worktree_path, reason, attempts, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?);`,
        ).run(pendingCleanupId, task.id, project.id, project.rootPath, wtPath, input.mode, errMsg, ts, ts)
        emit({
          type: 'task.cleanup_pending',
          projectId: project.id,
          taskId: task.id,
          specVersion: latestTask.specVersion,
          payload: { pendingCleanupId, worktreePath: wtPath, error: errMsg },
        })
      })
    }
  }

  store.writeControlTx((_db, emit) => {
    emit({
      type: 'task.finalized',
      projectId: project.id,
      taskId: task.id,
      specVersion: latestTask.specVersion,
      payload: {
        mode: input.mode,
        finalStage,
        mergeCommitSha,
        rollbackCommand,
        worktreeCleanupStatus,
        pendingCleanupId,
        cleanupStepsExecuted,
      },
    })
  })

  return {
    taskId: task.id,
    mode: input.mode,
    finalStage,
    mergeCommitSha,
    rollbackCommand,
    prUrl: input.prUrl ?? null,
    stoppedPreviewIds: stopRes.stoppedIds,
    allPortsReleased: stopRes.allPortsReleased,
    outboxId: outbox.id,
    archiveBundleDir,
    preservedScreenshots,
    worktreeCleanupStatus,
    pendingCleanupId,
    cleanupStepsExecuted,
  }
}

export function listPendingCleanups(store: TaskBoardStore): PendingCleanupRecord[] {
  return store.readControl((db) => {
    const rows = db
      .prepare('SELECT * FROM pending_cleanups ORDER BY updated_at ASC;')
      .all() as Record<string, unknown>[]
    return rows.map(decodePendingCleanupRow)
  })
}

export function reclaimPendingCleanups(
  store: TaskBoardStore,
  options: {
    dshHome?: string
    removeWorktreeFn?: (args: {
      projectRoot: string
      worktreePath: string
      dshHome?: string
      force?: boolean
    }) => RemoveWorktreeResult
  } = {},
): { reclaimedIds: string[]; stillPendingIds: string[] } {
  const rows = listPendingCleanups(store)
  const remover = options.removeWorktreeFn ?? removeTaskWorktree
  const reclaimedIds: string[] = []
  const stillPendingIds: string[] = []

  for (const row of rows) {
    const rmRes = remover({
      projectRoot: row.projectRoot,
      worktreePath: row.worktreePath,
      dshHome: options.dshHome,
      force: true,
    })
    if (rmRes.status === 'removed' || rmRes.status === 'already_absent') {
      store.writeControlTx((db) => {
        db.prepare('DELETE FROM pending_cleanups WHERE id = ?;').run(row.id)
      })
      reclaimedIds.push(row.id)
    } else {
      store.writeControlTx((db, _emit, now) => {
        db.prepare(
          'UPDATE pending_cleanups SET attempts = attempts + 1, last_error = ?, updated_at = ? WHERE id = ?;',
        ).run(rmRes.error ?? 'Still locked', now(), row.id)
      })
      stillPendingIds.push(row.id)
    }
  }

  return { reclaimedIds, stillPendingIds }
}
