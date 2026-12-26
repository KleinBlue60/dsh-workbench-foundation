import { randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, lstatSync, mkdirSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { redactPayload, type MemoryOutboxWorker } from './memory-outbox-worker.js'
import {
  acquireRepoMergeLock,
  assertPrPushAllowed,
  releaseRepoMergeLock,
  runPreflightChecks,
  verifyHeldRepoMergeLock,
} from './preflight-merge.js'
import type { PreviewManager } from './preview-manager.js'
import { assertValidGitRef, readGitHeadSha, resolveCanonicalPath, runGit } from './project-binder.js'
import { assertLegalStageTransition } from './state-machine.js'
import type { TaskBoardStore } from './store.js'
import { decodePendingCleanupRow, decodeProjectRow, decodeTaskRow } from './store-decoders.js'
import { cleanupCancelledTaskAttachments } from './store-attachments.js'
import { enqueueFinalArchive } from './store-slice2.js'
import {
  assertInsideOrEqualRoot,
  assertInsideRoot,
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
} from './types.js'

const MAX_ARCHIVE_SCREENSHOT_BYTES = 10 * 1024 * 1024

export function resolveArchivesRoot(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'archives')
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
  heldMergeLockHolderId?: string
  removeWorktreeFn?: (args: {
    projectRoot: string
    worktreePath: string
    dshHome?: string
    force?: boolean
  }) => RemoveWorktreeResult
}

/**
 * Executes the strict 6-step completion & cleanup sequence:
 * 1. `merge_or_pr` (under per-repo merge mutex; `git merge --abort` on failure)
 * 2. `stop_previews` (process trees + verify port release)
 * 3. `enqueue_outbox_archive` (redacted, offline non-blocking)
 * 4. `preserve_archive_bundle` (manifest + validated `host_probe` screenshots outside worktree)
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
    cleanupCancelledTaskAttachments(store, task.id, deps.dshHome)
    cleanupStepsExecuted.push('merge_or_pr')
  } else {
    assertPrPushAllowed({ force: input.forcePush })
    const callerProvidedLock = input.heldMergeLockHolderId !== undefined
    const verifiedCallerLock = callerProvidedLock
      ? verifyHeldRepoMergeLock(store, project.rootPath, input.heldMergeLockHolderId!)
      : null
    const ownedLock = callerProvidedLock
      ? null
      : acquireRepoMergeLock(store, project.rootPath, task.id)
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
        heldMergeLockHolderId: verifiedCallerLock?.holderId,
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
          const safeBranch = assertValidGitRef(input.branchName, 'branchName')
          const expectedBaseBranch = input.baseBranch?.trim()
            ? assertValidGitRef(input.baseBranch, 'baseBranch')
            : project.defaultBranch?.trim()
              ? assertValidGitRef(project.defaultBranch, 'baseBranch')
              : null
          const headBranchRes = runGit(project.rootPath, ['rev-parse', '--abbrev-ref', 'HEAD'])
          const currentBranch = headBranchRes.ok ? headBranchRes.stdout.trim() : ''
          if (
            !headBranchRes.ok ||
            !currentBranch ||
            currentBranch === 'HEAD' ||
            (expectedBaseBranch && currentBranch !== expectedBaseBranch)
          ) {
            throw new BoardDomainError(
              'PREFLIGHT_BLOCKED',
              expectedBaseBranch
                ? `Repository root is checked out on "${currentBranch || 'unknown'}" instead of expected base branch "${expectedBaseBranch}"`
                : `Repository root is in detached HEAD or unknown branch state ("${currentBranch || 'unknown'}")`,
              409,
              {
                expectedBaseBranch,
                currentBranch: currentBranch || null,
              },
            )
          }
          const mergeRes = runGit(project.rootPath, [
            'merge',
            '--no-ff',
            '-m',
            `Merge task ${task.id} (${safeBranch})`,
            safeBranch,
          ])
          if (!mergeRes.ok) {
            runGit(project.rootPath, ['merge', '--abort'])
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
      if (ownedLock) {
        releaseRepoMergeLock(store, project.rootPath, ownedLock.holderId)
      }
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
  const archiveBundleDir = assertInsideRoot(
    join(
      archivesRoot,
      sanitizePathSegment(project.id, 'projectId'),
      sanitizePathSegment(task.id, 'taskId'),
    ),
    archivesRoot,
    'archiveBundleDir',
  )
  mkdirSync(archiveBundleDir, { recursive: true })
  const baseHome = deps.dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const allowedShotRoots = [
    resolve(baseHome, 'task-board'),
    project.rootPath,
    ...(input.worktreePath ? [input.worktreePath] : []),
  ]
  const preservedScreenshots: string[] = []
  for (const shot of input.screenshots ?? []) {
    if (shot.producer !== 'host_probe') continue
    if (!shot.path || !existsSync(shot.path)) continue
    const canonicalShot = resolveCanonicalPath(shot.path)
    const allowed = allowedShotRoots.some((root) => {
      try {
        assertInsideOrEqualRoot(canonicalShot, root, 'screenshot')
        return true
      } catch {
        return false
      }
    })
    if (!allowed) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        'Screenshot source path escapes allowed task/project roots',
        403,
      )
    }
    const st = lstatSync(canonicalShot)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new BoardDomainError(
        'WORKTREE_BOUNDARY_VIOLATION',
        'Screenshot source must be a regular non-symlink file',
        403,
      )
    }
    if (st.size > MAX_ARCHIVE_SCREENSHOT_BYTES) {
      throw new BoardDomainError(
        'INVALID_INPUT',
        `Screenshot exceeds ${MAX_ARCHIVE_SCREENSHOT_BYTES} byte size cap`,
        413,
      )
    }
    const dest = assertInsideRoot(
      join(
        archiveBundleDir,
        `${sanitizePathSegment(shot.id, 'shotId')}-${sanitizePathSegment(basename(canonicalShot), 'shotFile')}`,
      ),
      archiveBundleDir,
      'screenshotDest',
    )
    copyFileSync(canonicalShot, dest)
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
  writeFileSync(
    join(archiveBundleDir, 'archive-manifest.json'),
    JSON.stringify(manifest, null, 2),
    'utf8',
  )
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
