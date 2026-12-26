import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { computeFrozenContractsHash } from './mechanical-gate.js'
import { redactSensitiveText } from './memory-outbox-worker.js'
import { assertValidGitRef, readGitHeadSha, resolveCanonicalPath, runGit } from './project-binder.js'
import type { TaskBoardStore } from './store.js'
import { getTaskWorktree } from './store-slice2.js'
import { assertInsideOrEqualRoot, assertInsideRoot, sanitizePathSegment } from './worktree-manager.js'
import {
  BoardDomainError,
  type DeliverySignoffRecord,
  type DeliverySignoffVerdict,
  type EvidenceBundleFileEntry,
  type EvidenceBundleManifest,
  type HostProbeScreenshot,
  type ShadowMergeCommandResult,
} from './types.js'

const MAX_EVIDENCE_SCREENSHOT_BYTES = 10 * 1024 * 1024

export function resolveEvidenceRoot(dshHome?: string): string {
  const baseHome = dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  return resolve(baseHome, 'task-board', 'evidence')
}

export function resolveTaskEvidenceDir(
  projectId: string,
  taskId: string,
  specVersion: number,
  dshHome?: string,
): string {
  const root = resolveEvidenceRoot(dshHome)
  const candidate = resolve(
    root,
    sanitizePathSegment(projectId, 'projectId'),
    sanitizePathSegment(taskId, 'taskId'),
    `v${Math.max(0, Math.trunc(specVersion))}`,
  )
  return assertInsideRoot(candidate, root, 'evidenceBundleDir')
}

function sha256Buffer(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

function computeManifestRootSha256(params: {
  taskId: string
  projectId: string
  specVersion: number
  baseHeadSha: string | null
  branchHeadSha: string | null
  frozenContractsHash: string
  files: ReadonlyArray<EvidenceBundleFileEntry>
}): string {
  const hasher = createHash('sha256')
  hasher.update(`TASK:${params.taskId}\n`)
  hasher.update(`PROJECT:${params.projectId}\n`)
  hasher.update(`SPEC:v${params.specVersion}\n`)
  hasher.update(`BASE:${params.baseHeadSha ?? 'none'}\n`)
  hasher.update(`BRANCH:${params.branchHeadSha ?? 'none'}\n`)
  hasher.update(`CONTRACTS:${params.frozenContractsHash}\n`)
  const sorted = [...params.files].sort((a, b) => a.path.localeCompare(b.path))
  for (const f of sorted) {
    hasher.update(`FILE:${f.path}:${f.sizeBytes}:${f.sha256}\n`)
  }
  return hasher.digest('hex')
}

function assertScreenshotSafe(
  shotPath: string,
  allowedRoots: readonly string[],
): string {
  const canonical = resolveCanonicalPath(shotPath)
  const inside = allowedRoots.some((root) => {
    try {
      assertInsideOrEqualRoot(canonical, root, 'screenshot')
      return true
    } catch {
      return false
    }
  })
  if (!inside) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'Evidence screenshot path escapes allowed root boundaries',
      403,
    )
  }
  const st = lstatSync(canonical)
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new BoardDomainError(
      'WORKTREE_BOUNDARY_VIOLATION',
      'Evidence screenshot must be a regular non-symlink file',
      403,
    )
  }
  if (st.size > MAX_EVIDENCE_SCREENSHOT_BYTES) {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `Evidence screenshot exceeds ${MAX_EVIDENCE_SCREENSHOT_BYTES} byte limit`,
      413,
    )
  }
  return canonical
}

export interface GenerateEvidenceBundleInput {
  taskId: string
  dshHome?: string
  worktreePath?: string
  baseRef?: string
  commandResults?: ShadowMergeCommandResult[]
  screenshots?: HostProbeScreenshot[]
  allowedScreenshotRoots?: readonly string[]
}

/**
 * Generates a pre-merge tamper-evident delivery evidence bundle at
 * `<dshHome>/task-board/evidence/<proj>/<task>/v<spec>/` containing:
 * - `changes.diff`
 * - `commands/*.log` & `commands-summary.json`
 * - validated `host_probe` screenshots
 * - `manifest.json` with per-file SHA-256 checksums, `frozenContractsHash`,
 *   `baseHeadSha`, `branchHeadSha`, and deterministic `rootSha256`.
 */
export function generateEvidenceBundle(
  store: TaskBoardStore,
  input: GenerateEvidenceBundleInput,
): { bundleDir: string; manifest: EvidenceBundleManifest } {
  const task = store.getTask(input.taskId)
  if (!task) {
    throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
  }
  const project = store.getProject(task.projectId)
  if (!project) {
    throw new BoardDomainError('NOT_FOUND', `Project "${task.projectId}" not found`, 404)
  }

  const savedWt = getTaskWorktree(store, task.id)
  const wtPath = input.worktreePath ?? savedWt?.worktreePath ?? undefined
  const bundleDir = resolveTaskEvidenceDir(project.id, task.id, task.specVersion, input.dshHome)
  mkdirSync(bundleDir, { recursive: true })

  let baseHeadSha: string | null = savedWt?.baseHeadSha ?? null
  let branchHeadSha: string | null = null
  let diffText = ''

  if (project.isGitRepo && wtPath && existsSync(wtPath)) {
    branchHeadSha = readGitHeadSha(wtPath)
    const rawBase = input.baseRef?.trim() || savedWt?.baseHeadSha || project.defaultBranch || undefined
    if (rawBase) {
      const safeBase = assertValidGitRef(rawBase, 'baseRef')
      const resolvedBase = runGit(wtPath, ['rev-parse', safeBase])
      if (resolvedBase.ok && resolvedBase.stdout.trim()) {
        baseHeadSha = resolvedBase.stdout.trim()
      }
      const committedDiff = runGit(wtPath, ['diff', `${safeBase}...HEAD`, '--'])
      const uncommittedDiff = runGit(wtPath, ['diff', 'HEAD', '--'])
      diffText = [
        committedDiff.ok ? committedDiff.stdout : '',
        uncommittedDiff.ok ? uncommittedDiff.stdout : '',
      ]
        .filter(Boolean)
        .join('\n')
    } else {
      const d = runGit(wtPath, ['diff', 'HEAD', '--'])
      diffText = d.ok ? d.stdout : ''
    }
  }

  const files: EvidenceBundleFileEntry[] = []
  const writeBundleFile = (relPosix: string, content: Buffer | string) => {
    const absTarget = assertInsideRoot(join(bundleDir, relPosix), bundleDir, 'evidenceFile')
    mkdirSync(resolve(absTarget, '..'), { recursive: true })
    const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    writeFileSync(absTarget, buf)
    files.push({ path: relPosix, sizeBytes: buf.byteLength, sha256: sha256Buffer(buf) })
  }

  writeBundleFile('changes.diff', redactSensitiveText(diffText))

  const cmdResults = input.commandResults ?? []
  const summaryRows: Array<Record<string, unknown>> = []
  for (let i = 0; i < cmdResults.length; i += 1) {
    const cmd = cmdResults[i]!
    const safeName = sanitizePathSegment(cmd.name || `cmd_${i + 1}`, 'commandName')
    const logRel = `commands/${String(i + 1).padStart(2, '0')}-${safeName}.log`
    const logBody = [
      `# ${cmd.name}`,
      `command: ${cmd.command} ${cmd.args.join(' ')}`.trim(),
      `exitCode: ${String(cmd.exitCode)}`,
      `timedOut: ${String(cmd.timedOut)}`,
      `durationMs: ${cmd.durationMs}`,
      '--- STDOUT ---',
      redactSensitiveText(cmd.stdout),
      '--- STDERR ---',
      redactSensitiveText(cmd.stderr),
    ].join('\n')
    writeBundleFile(logRel, logBody)
    summaryRows.push({
      name: cmd.name,
      command: cmd.command,
      args: cmd.args,
      exitCode: cmd.exitCode,
      timedOut: cmd.timedOut,
      durationMs: cmd.durationMs,
      logPath: logRel,
    })
  }
  writeBundleFile('commands-summary.json', JSON.stringify(summaryRows, null, 2))

  const baseHome = input.dshHome?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
  const allowedShotRoots = [
    resolve(baseHome, 'task-board'),
    project.rootPath,
    ...(wtPath ? [wtPath] : []),
    ...(input.allowedScreenshotRoots ?? []),
  ]
  for (const shot of input.screenshots ?? []) {
    if (shot.producer !== 'host_probe') continue
    if (!shot.path || !existsSync(shot.path)) continue
    const safeSrc = assertScreenshotSafe(shot.path, allowedShotRoots)
    const shotRel = `screenshots/${sanitizePathSegment(shot.id, 'shotId')}-${sanitizePathSegment(basename(safeSrc), 'shotFile')}`
    const dest = assertInsideRoot(join(bundleDir, shotRel), bundleDir, 'screenshotDest')
    mkdirSync(resolve(dest, '..'), { recursive: true })
    copyFileSync(safeSrc, dest)
    const bytes = readFileSync(dest)
    files.push({ path: shotRel, sizeBytes: bytes.byteLength, sha256: sha256Buffer(bytes) })
  }

  files.sort((a, b) => a.path.localeCompare(b.path))
  const frozenContracts = computeFrozenContractsHash(project.rootPath)
  const rootSha256 = computeManifestRootSha256({
    taskId: task.id,
    projectId: project.id,
    specVersion: task.specVersion,
    baseHeadSha,
    branchHeadSha,
    frozenContractsHash: frozenContracts.rootSha256,
    files,
  })

  const manifest: EvidenceBundleManifest = {
    schemaVersion: 1,
    taskId: task.id,
    projectId: project.id,
    specVersion: task.specVersion,
    baseHeadSha,
    branchHeadSha,
    frozenContractsHash: frozenContracts.rootSha256,
    frozenContractsFiles: frozenContracts.files,
    files,
    rootSha256,
    generatedAt: Date.now(),
  }

  writeFileSync(join(bundleDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8')
  return { bundleDir, manifest }
}

export function readEvidenceBundle(
  projectId: string,
  taskId: string,
  specVersion: number,
  dshHome?: string,
): { bundleDir: string; manifest: EvidenceBundleManifest } | null {
  const bundleDir = resolveTaskEvidenceDir(projectId, taskId, specVersion, dshHome)
  const manifestPath = join(bundleDir, 'manifest.json')
  if (!existsSync(manifestPath)) return null
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as EvidenceBundleManifest
    if (manifest?.schemaVersion !== 1 || typeof manifest.rootSha256 !== 'string') return null
    return { bundleDir, manifest }
  } catch {
    return null
  }
}

/**
 * Verifies every listed file's SHA-256 and recomputes the deterministic `rootSha256`
 * to detect any post-generation tampering.
 */
export function verifyEvidenceBundle(bundleDir: string): {
  valid: boolean
  mismatches: string[]
  manifest: EvidenceBundleManifest | null
} {
  const manifestPath = join(bundleDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { valid: false, mismatches: ['manifest.json missing'], manifest: null }
  }
  let manifest: EvidenceBundleManifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as EvidenceBundleManifest
  } catch {
    return { valid: false, mismatches: ['manifest.json is invalid JSON'], manifest: null }
  }

  const mismatches: string[] = []
  for (const entry of manifest.files ?? []) {
    let target: string
    try {
      target = assertInsideRoot(join(bundleDir, entry.path), bundleDir, 'bundleFile')
    } catch {
      mismatches.push(`path_escape:${entry.path}`)
      continue
    }
    if (!existsSync(target)) {
      mismatches.push(`missing:${entry.path}`)
      continue
    }
    const buf = readFileSync(target)
    const actualSha = sha256Buffer(buf)
    if (actualSha !== entry.sha256 || buf.byteLength !== entry.sizeBytes) {
      mismatches.push(`checksum_mismatch:${entry.path}`)
    }
  }

  const expectedRoot = computeManifestRootSha256({
    taskId: manifest.taskId,
    projectId: manifest.projectId,
    specVersion: manifest.specVersion,
    baseHeadSha: manifest.baseHeadSha,
    branchHeadSha: manifest.branchHeadSha,
    frozenContractsHash: manifest.frozenContractsHash,
    files: manifest.files ?? [],
  })
  if (expectedRoot !== manifest.rootSha256) {
    mismatches.push('root_sha256_mismatch')
  }

  return { valid: mismatches.length === 0, mismatches, manifest }
}

function decodeSignoffRow(row: Record<string, unknown>): DeliverySignoffRecord {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    specVersion: Number(row.spec_version),
    bundleRootSha256: String(row.bundle_root_sha256),
    verdict: String(row.verdict) as DeliverySignoffVerdict,
    actor: String(row.actor),
    device: row.device === null || row.device === undefined ? null : String(row.device),
    viewport: row.viewport === null || row.viewport === undefined ? null : String(row.viewport),
    notes: row.notes === null || row.notes === undefined ? null : String(row.notes),
    signedAt: Number(row.signed_at),
  }
}

export function recordDeliverySignoff(
  store: TaskBoardStore,
  input: {
    taskId: string
    specVersion?: number
    bundleRootSha256: string
    verdict: DeliverySignoffVerdict
    actor: string
    device?: string | null
    viewport?: string | null
    notes?: string | null
  },
): DeliverySignoffRecord {
  if (input.verdict !== 'approved' && input.verdict !== 'rejected') {
    throw new BoardDomainError(
      'INVALID_INPUT',
      `Invalid signoff verdict "${String(input.verdict)}". Allowed values: approved, rejected`,
      400,
    )
  }
  const bundleRoot = input.bundleRootSha256.trim()
  if (!bundleRoot) {
    throw new BoardDomainError('INVALID_INPUT', 'bundleRootSha256 must be non-empty', 400)
  }
  const actor = input.actor.trim()
  if (!actor) {
    throw new BoardDomainError('INVALID_INPUT', 'actor must be non-empty', 400)
  }

  return store.writeControlTx((db, emit, now) => {
    const taskRow = db
      .prepare('SELECT id, project_id, spec_version FROM tasks WHERE id = ?;')
      .get(input.taskId) as Record<string, unknown> | undefined
    if (!taskRow) {
      throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
    }
    const specVersion =
      typeof input.specVersion === 'number' && Number.isInteger(input.specVersion)
        ? input.specVersion
        : Number(taskRow.spec_version)
    const ts = now()
    const res = db
      .prepare(
        `INSERT INTO delivery_signoffs (
          task_id, spec_version, bundle_root_sha256, verdict, actor,
          device, viewport, notes, signed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);`,
      )
      .run(
        input.taskId,
        specVersion,
        bundleRoot,
        input.verdict,
        actor,
        input.device ?? null,
        input.viewport ?? null,
        input.notes ?? null,
        ts,
      )
    const row = db
      .prepare('SELECT * FROM delivery_signoffs WHERE id = ?;')
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>
    const signoff = decodeSignoffRow(row)
    emit({
      type: 'task.signoff_recorded',
      projectId: String(taskRow.project_id),
      taskId: input.taskId,
      specVersion,
      payload: { signoff },
    })
    return signoff
  })
}

export function listDeliverySignoffs(
  store: TaskBoardStore,
  taskId: string,
  specVersion?: number,
): DeliverySignoffRecord[] {
  return store.readControl((db) => {
    const rows =
      typeof specVersion === 'number'
        ? (db
            .prepare(
              `SELECT * FROM delivery_signoffs
               WHERE task_id = ? AND spec_version = ?
               ORDER BY signed_at DESC, id DESC;`,
            )
            .all(taskId, specVersion) as Record<string, unknown>[])
        : (db
            .prepare(
              `SELECT * FROM delivery_signoffs
               WHERE task_id = ?
               ORDER BY spec_version DESC, signed_at DESC, id DESC;`,
            )
            .all(taskId) as Record<string, unknown>[])
    return rows.map(decodeSignoffRow)
  })
}
