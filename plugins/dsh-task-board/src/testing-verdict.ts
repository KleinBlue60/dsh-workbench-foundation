import { existsSync } from 'node:fs'
import {
  readEvidenceBundle,
  recordDeliverySignoff,
  resolveTaskEvidenceDir,
  verifyEvidenceBundle,
} from './evidence-bundle.js'
import { linkAttachmentsToMessage } from './store-attachments.js'
import type { TaskBoardStore } from './store.js'
import {
  BoardDomainError,
  type TestingFeedbackPayload,
  type TestingVerdictResult,
} from './types.js'

function formatTestingFeedbackMessage(input: TestingFeedbackPayload): string {
  const lines: string[] = []
  const meta: string[] = [`verdict=${input.verdict}`]
  if (input.device) meta.push(`device=${input.device}`)
  if (input.viewport) meta.push(`viewport=${input.viewport}`)
  if (input.round !== undefined) meta.push(`round=v${input.round}`)
  if (input.artifactHash) meta.push(`hash=${input.artifactHash.slice(0, 6)}`)
  lines.push(`[实测反馈] ${meta.join(' · ')}`)

  const issues = input.items.filter((i) => i.status === 'issue')
  for (const item of issues) {
    lines.push(`- [有问题] ${item.id} ${item.label}${item.note ? `: ${item.note}` : ''}`)
  }
  const passed = input.items.filter((i) => i.status === 'passed')
  if (input.verdict === 'partial_pass' && passed.length > 0) {
    lines.push(`- [已通过冻结] ${passed.map((i) => i.id).join(', ')}`)
  }
  if (input.note?.trim()) {
    lines.push(`补充说明：${input.note.trim()}`)
  }
  return lines.join('\n')
}

/**
 * Records human testing verdict:
 * - Unchecked `pending` items are allowed on approve.
 * - Any `issue` item hard-blocks `approve_local_merge` / `approve_pr`.
 * - `partial_pass` freezes passed item IDs into `mustPreserveItemIds` to prevent regressions.
 * - Rejections append full feedback + attachments to `task_messages` (§5.4 Rule 5) and NEVER
 *   increment automatic `rework_count`.
 */
export function submitTestingVerdict(
  store: TaskBoardStore,
  input: TestingFeedbackPayload,
): TestingVerdictResult {
  const task = store.getTask(input.taskId)
  if (!task) {
    throw new BoardDomainError('NOT_FOUND', `Task "${input.taskId}" not found`, 404)
  }
  if (task.stage !== 'testing') {
    throw new BoardDomainError(
      'INVALID_STAGE_TRANSITION',
      `Task "${task.id}" must be in "testing" stage to submit verdict (current: "${task.stage}")`,
      409,
    )
  }

  const issueItems = input.items.filter((i) => i.status === 'issue')
  const passedItems = input.items.filter((i) => i.status === 'passed')

  const isApproval =
    input.verdict === 'approve_local_merge' || input.verdict === 'approve_pr'
  if (isApproval && issueItems.length > 0) {
    throw new BoardDomainError(
      'TESTING_ISSUES_OPEN',
      `Cannot approve task "${task.id}" while ${issueItems.length} item(s) are marked as issue`,
      409,
      { issueItemIds: issueItems.map((i) => i.id) },
    )
  }

  const submittedBundleSha = input.bundleRootSha256?.trim() ?? ''
  const expectedBundleDir = resolveTaskEvidenceDir(
    task.projectId,
    task.id,
    task.specVersion,
    input.dshHome,
  )
  const diskBundle = readEvidenceBundle(task.projectId, task.id, task.specVersion, input.dshHome)
  let verifiedSignoffBundleSha: string | null = null
  if (submittedBundleSha || (isApproval && (diskBundle || existsSync(expectedBundleDir)))) {
    if (!diskBundle) {
      throw new BoardDomainError(
        'EVIDENCE_INTEGRITY_FAILED',
        `Evidence bundle missing or unreadable for task "${task.id}" spec v${task.specVersion}`,
        409,
      )
    }
    const check = verifyEvidenceBundle(diskBundle.bundleDir)
    if (!check.valid) {
      throw new BoardDomainError(
        'EVIDENCE_INTEGRITY_FAILED',
        `Evidence bundle failed integrity check: ${check.mismatches.join(', ')}`,
        409,
        { mismatches: check.mismatches },
      )
    }
    if (submittedBundleSha && submittedBundleSha !== diskBundle.manifest.rootSha256) {
      throw new BoardDomainError(
        'EVIDENCE_INTEGRITY_FAILED',
        'bundleRootSha256 does not match the current evidence bundle manifest',
        409,
        {
          expectedRootSha256: diskBundle.manifest.rootSha256,
          submittedRootSha256: submittedBundleSha,
        },
      )
    }
    verifiedSignoffBundleSha = diskBundle.manifest.rootSha256
  } else if (diskBundle) {
    const check = verifyEvidenceBundle(diskBundle.bundleDir)
    if (check.valid) {
      verifiedSignoffBundleSha = diskBundle.manifest.rootSha256
    }
  }

  let nextPreserveIds = [...task.mustPreserveItemIds]
  let nextItems = input.items.map((i) => ({ ...i }))
  let messageId: string | null = null

  if (input.verdict === 'partial_pass') {
    const frozenSet = new Set(nextPreserveIds)
    for (const p of passedItems) {
      frozenSet.add(p.id)
    }
    nextPreserveIds = Array.from(frozenSet)
    nextItems = nextItems.map((i) => (frozenSet.has(i.id) ? { ...i, frozen: true } : i))
  }

  if (
    input.verdict === 'partial_pass' ||
    input.verdict === 'reject_impl' ||
    input.verdict === 'reject_spec'
  ) {
    const msg = store.appendMessage({
      taskId: task.id,
      senderKind: 'human',
      senderId: 'owner',
      content: formatTestingFeedbackMessage(input),
      attachments: input.attachments ?? [],
    })
    linkAttachmentsToMessage(store, task.id, msg.id, msg.attachments)
    messageId = msg.id
  }

  let finalStage: string = task.stage
  let finalSpecVersion = task.specVersion

  store.writeControlTx((db, emit, now) => {
    const ts = now()
    db.prepare(
      'UPDATE tasks SET must_preserve_item_ids_json = ?, acceptance_items_json = ?, updated_at = ? WHERE id = ?;',
    ).run(JSON.stringify(nextPreserveIds), JSON.stringify(nextItems), ts, task.id)
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?;').run(ts, task.projectId)
    emit({
      type: 'task.testing_verdict',
      projectId: task.projectId,
      taskId: task.id,
      specVersion: task.specVersion,
      payload: {
        verdict: input.verdict,
        issueCount: issueItems.length,
        passedCount: passedItems.length,
        mustPreserveItemIds: nextPreserveIds,
        messageId,
      },
    })
  })

  let signoffId: number | null = null
  if (verifiedSignoffBundleSha) {
    const signoff = recordDeliverySignoff(store, {
      taskId: task.id,
      specVersion: task.specVersion,
      bundleRootSha256: verifiedSignoffBundleSha,
      verdict: isApproval ? 'approved' : 'rejected',
      actor: input.actor?.trim() || 'owner',
      device: input.device ?? null,
      viewport: input.viewport ?? null,
      notes: input.note?.trim() || null,
    })
    signoffId = signoff.id
  }

  if (input.verdict === 'partial_pass' || input.verdict === 'reject_impl') {
    const moved = store.transitionStage({
      taskId: task.id,
      toStage: 'developing',
      reason: `testing_${input.verdict}`,
    })
    finalStage = moved.stage
    finalSpecVersion = moved.specVersion
  } else if (input.verdict === 'reject_spec') {
    const bumped = store.bumpSpecVersion({
      taskId: task.id,
      reason: input.note?.trim() || 'testing_reject_spec',
      returnToConfirm: true,
    })
    finalStage = bumped.task.stage
    finalSpecVersion = bumped.task.specVersion
  }

  return {
    taskId: task.id,
    verdict: input.verdict,
    stage: finalStage,
    specVersion: finalSpecVersion,
    mustPreserveItemIds: nextPreserveIds,
    messageId,
    signoffId,
  }
}
