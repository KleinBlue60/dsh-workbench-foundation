import { randomUUID } from 'node:crypto'
import { createReadStream, existsSync, readFileSync } from 'node:fs'
import type { DshModelDiscovery } from './dsh-model-discovery.js'
import {
  extractAssistantTextFromWaitOutput,
  type AssistantRecordLike,
} from './dsh-orchestrator-helpers.js'
import { listTaskAttachments, resolveAttachmentDiskPath } from './store-attachments.js'
import type { TaskBoardStore } from './store.js'
import type { TaskAttachmentRecord, TaskRecord } from './types.js'

const MAX_PROMOTED_ATTACHMENTS = 10
const MAX_INLINE_IMAGE_BYTES = 4 * 1024 * 1024
const MAX_INLINE_TEXT_BYTES = 16 * 1024

export type PromptContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'file'; receiptId: string; name?: string; mimeType?: string }

export interface DshFileUploadsLike {
  uploadImageStream?: (
    input: {
      sessionId: string
      stream: NodeJS.ReadableStream
      filename: string
      mimeType: string
      sizeBytes?: number
    },
    signal?: AbortSignal,
  ) => Promise<{ receiptId: string } | string>
  uploadStream?: (
    input: {
      sessionId: string
      stream: NodeJS.ReadableStream
      filename: string
      mimeType: string
      sizeBytes?: number
    },
    signal?: AbortSignal,
  ) => Promise<{ receiptId: string } | string>
}

export interface DshSessionControllerLike {
  create: (
    request: { cwd?: string; workspaceId?: string; agentPreset?: string; sessionId?: string },
    signal?: AbortSignal,
  ) => Promise<{ sessionId: string; agentPreset?: string }>
  rename?: (request: { sessionId: string; title: string }, signal?: AbortSignal) => Promise<unknown>
  selectModel?: (
    request: { sessionId: string; provider: string; model: string },
    signal?: AbortSignal,
  ) => Promise<unknown>
  prompt: (
    request: {
      sessionId: string
      requestId: string
      content: PromptContentPart[]
      mode?: 'queue' | 'steer'
    },
    signal?: AbortSignal,
  ) => Promise<{ accepted: boolean }>
  wait: (
    request: {
      sessionId: string
      afterSeq?: number
      timeoutMs?: number
      maxMessages?: number
    },
    signal?: AbortSignal,
  ) => Promise<{
    reason: string
    state?: { cursor?: number; running?: boolean; pendingInput?: unknown }
    output?: { records?: AssistantRecordLike[]; truncated?: boolean }
  }>
  cancel?: (request: { sessionId: string }, signal?: AbortSignal) => Promise<unknown> | unknown
}

export interface DshWorkspaceRegistryLike {
  findByMainDirectory?: (dirPath: string) => Promise<Array<{ id: string }>>
  create?: (dirPath: string, title?: string) => Promise<{ id: string }>
}

export function safeCancelOrchestratorSession(
  sc: DshSessionControllerLike,
  sessionId: string,
): void {
  if (!sessionId || typeof sc.cancel !== 'function') return
  void Promise.resolve()
    .then(() => sc.cancel?.({ sessionId }))
    .catch(() => {})
}

export async function pickOrchestratorNodeId(deps: {
  store: TaskBoardStore
  discovery: DshModelDiscovery | null
  task: TaskRecord
  role: 'explore' | 'implement' | 'review'
  forbidNodeId?: string
}): Promise<string | null> {
  const { store, discovery, task, role, forbidNodeId } = deps
  if (role === 'review') {
    if (task.reviewerNodeId && task.reviewerNodeId !== forbidNodeId) {
      const node = store.getNode(task.reviewerNodeId)
      if (node && node.connState === 'active_online') return node.id
    }
    if (discovery) {
      return discovery.getDistinctReviewerNodeId(forbidNodeId ?? '')
    }
  }
  if (task.assignedNodeId && task.assignedNodeId !== forbidNodeId) {
    const assigned = store.getNode(task.assignedNodeId)
    if (assigned && assigned.connState === 'active_online') return assigned.id
  }
  if (discovery) {
    const def = discovery.getDefaultNodeId()
    if (def) return def
    await discovery.syncModels().catch(() => {})
    return discovery.getDefaultNodeId()
  }
  const online = store
    .listNodes()
    .find((n) => n.kind === 'dsh_local' && n.connState === 'active_online')
  return online?.id ?? null
}

export async function ensureSessionModelAndTitle(deps: {
  sc: DshSessionControllerLike
  discovery: DshModelDiscovery | null
  sessionId: string
  nodeId: string
  title: string
  signal: AbortSignal
  logger?: { warn?: (...args: unknown[]) => void }
}): Promise<void> {
  if (deps.nodeId !== 'dsh:default') {
    const binding = deps.discovery?.getModelBinding(deps.nodeId)
    if (binding && typeof deps.sc.selectModel === 'function') {
      try {
        await deps.sc.selectModel(
          { sessionId: deps.sessionId, provider: binding.provider, model: binding.model },
          deps.signal,
        )
      } catch (err) {
        deps.logger?.warn?.(`dsh-task-board: selectModel failed for ${deps.nodeId}:`, err)
      }
    }
  }
  if (typeof deps.sc.rename === 'function') {
    try {
      await deps.sc.rename({ sessionId: deps.sessionId, title: deps.title }, deps.signal)
    } catch {
      // Non-fatal
    }
  }
}

export async function createRealOrchestratorSession(deps: {
  sc: DshSessionControllerLike
  workspaceRegistry?: DshWorkspaceRegistryLike
  discovery: DshModelDiscovery | null
  cwd: string
  title: string
  nodeId: string
  signal: AbortSignal
  attachWorkspaceName?: string
  logger?: { warn?: (...args: unknown[]) => void }
}): Promise<string> {
  let workspaceId: string | undefined
  if (deps.attachWorkspaceName) {
    if (typeof deps.workspaceRegistry?.findByMainDirectory === 'function') {
      try {
        const existing = await deps.workspaceRegistry.findByMainDirectory(deps.cwd)
        workspaceId = existing?.[0]?.id
      } catch {
        workspaceId = undefined
      }
    }
    if (!workspaceId && typeof deps.workspaceRegistry?.create === 'function') {
      try {
        const ws = await deps.workspaceRegistry.create(deps.cwd, deps.attachWorkspaceName)
        workspaceId = ws?.id
      } catch {
        workspaceId = undefined
      }
    }
  }
  const created = await deps.sc.create(
    workspaceId ? { workspaceId } : { cwd: deps.cwd },
    deps.signal,
  )
  await ensureSessionModelAndTitle({
    sc: deps.sc,
    discovery: deps.discovery,
    sessionId: created.sessionId,
    nodeId: deps.nodeId,
    title: deps.title,
    signal: deps.signal,
    logger: deps.logger,
  })
  return created.sessionId
}

function extractReceiptId(raw: { receiptId: string } | string | null | undefined): string | null {
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (raw && typeof raw === 'object' && typeof raw.receiptId === 'string' && raw.receiptId.trim()) {
    return raw.receiptId.trim()
  }
  return null
}

function formatReadOnlyImageFallback(att: TaskAttachmentRecord, diskPath: string): string {
  const dims = att.width && att.height ? `, ${att.width}x${att.height}` : ''
  return `[只读附件句柄] ${att.originalName} (id=${att.id}, mime=${att.mimeType}${dims}, size=${att.sizeBytes}B, path=${diskPath}) — 当前模型不支持图像输入，已自动降级为只读文件说明。`
}

export interface PromotedAttachmentsResult {
  parts: PromptContentPart[]
  degradedParts: PromptContentPart[]
  hasImageParts: boolean
}

/**
 * Promotes active task attachments into `PromptContentPart[]` after DSH session creation:
 * - Prefers `ctx.fileUploads.uploadImageStream` / `uploadStream` (`{ type: 'file', receiptId }`)
 * - Falls back to inline `{ type: 'image' }` base64 (<= 4 MiB) or bounded UTF-8 text block (<= 16 KiB)
 * - Always precomputes pure-text `degradedParts` for clean `MODEL_DOES_NOT_SUPPORT_IMAGES` fallback
 */
export async function promoteTaskAttachmentsToPromptParts(input: {
  store: TaskBoardStore
  taskId: string
  sessionId: string
  dshHome?: string
  fileUploads?: DshFileUploadsLike
  signal?: AbortSignal
  logger?: { warn?: (...args: unknown[]) => void }
}): Promise<PromotedAttachmentsResult> {
  const attachments = listTaskAttachments(input.store, input.taskId).slice(0, MAX_PROMOTED_ATTACHMENTS)
  if (attachments.length === 0) {
    return { parts: [], degradedParts: [], hasImageParts: false }
  }

  const parts: PromptContentPart[] = []
  const degradedParts: PromptContentPart[] = []
  let hasImageParts = false

  for (const att of attachments) {
    let diskPath: string
    try {
      diskPath = resolveAttachmentDiskPath(att.storedRelPath, input.dshHome)
    } catch {
      continue
    }
    if (!existsSync(diskPath)) continue

    if (att.mimeType.startsWith('image/')) {
      const fallbackNote: PromptContentPart = {
        type: 'text',
        text: formatReadOnlyImageFallback(att, diskPath),
      }
      let promoted = false
      if (typeof input.fileUploads?.uploadImageStream === 'function') {
        try {
          const uploaded = await input.fileUploads.uploadImageStream(
            {
              sessionId: input.sessionId,
              stream: createReadStream(diskPath),
              filename: att.originalName,
              mimeType: att.mimeType,
              sizeBytes: att.sizeBytes,
            },
            input.signal,
          )
          const receiptId = extractReceiptId(uploaded)
          if (receiptId) {
            parts.push({
              type: 'file',
              receiptId,
              name: att.originalName,
              mimeType: att.mimeType,
            })
            hasImageParts = true
            promoted = true
          }
        } catch (err) {
          input.logger?.warn?.('dsh-task-board: uploadImageStream failed, falling back inline:', err)
        }
      }

      if (!promoted) {
        if (att.sizeBytes <= MAX_INLINE_IMAGE_BYTES) {
          const data = readFileSync(diskPath).toString('base64')
          parts.push({ type: 'image', data, mimeType: att.mimeType })
          hasImageParts = true
        } else {
          parts.push(fallbackNote)
        }
      }
      degradedParts.push(fallbackNote)
      continue
    }

    if (att.mimeType === 'text/plain') {
      let promoted = false
      if (typeof input.fileUploads?.uploadStream === 'function') {
        try {
          const uploaded = await input.fileUploads.uploadStream(
            {
              sessionId: input.sessionId,
              stream: createReadStream(diskPath),
              filename: att.originalName,
              mimeType: att.mimeType,
              sizeBytes: att.sizeBytes,
            },
            input.signal,
          )
          const receiptId = extractReceiptId(uploaded)
          if (receiptId) {
            const filePart: PromptContentPart = {
              type: 'file',
              receiptId,
              name: att.originalName,
              mimeType: att.mimeType,
            }
            parts.push(filePart)
            degradedParts.push(filePart)
            promoted = true
          }
        } catch (err) {
          input.logger?.warn?.('dsh-task-board: uploadStream failed, falling back inline text:', err)
        }
      }
      if (!promoted) {
        const raw = readFileSync(diskPath)
        const truncated = raw.length > MAX_INLINE_TEXT_BYTES
        const body = raw.subarray(0, MAX_INLINE_TEXT_BYTES).toString('utf8')
        const textPart: PromptContentPart = {
          type: 'text',
          text: `[附件: ${att.originalName} (${att.sizeBytes} B${truncated ? ', 已截断至 16 KiB' : ''})]\n${body}`,
        }
        parts.push(textPart)
        degradedParts.push(textPart)
      }
    }
  }

  return { parts, degradedParts, hasImageParts }
}

export function isModelImagesUnsupportedError(err: unknown): boolean {
  if (!err) return false
  if (typeof err === 'object' && 'code' in err && String((err as { code?: unknown }).code) === 'MODEL_DOES_NOT_SUPPORT_IMAGES') {
    return true
  }
  const msg = err instanceof Error ? err.message : String(err)
  return /MODEL_DOES_NOT_SUPPORT_IMAGES/i.test(msg)
}

export async function runOrchestratorTurn(deps: {
  sc: DshSessionControllerLike
  turnTimeoutMs: number
  sessionId: string
  promptText: string
  afterSeq: number
  signal: AbortSignal
  promoted?: PromotedAttachmentsResult
  logger?: { warn?: (...args: unknown[]) => void }
}): Promise<{ text: string; cursor: number; reason: string; imageDegraded: boolean }> {
  const baseTextPart: PromptContentPart = { type: 'text', text: deps.promptText }
  const initialContent: PromptContentPart[] =
    deps.promoted && deps.promoted.parts.length > 0
      ? [baseTextPart, ...deps.promoted.parts]
      : [baseTextPart]

  let imageDegraded = false
  let promptRes: { accepted: boolean }
  try {
    promptRes = await deps.sc.prompt(
      {
        sessionId: deps.sessionId,
        requestId: `tb_${randomUUID().slice(0, 12)}`,
        content: initialContent,
        mode: 'queue',
      },
      deps.signal,
    )
  } catch (err) {
    if (deps.promoted?.hasImageParts && isModelImagesUnsupportedError(err)) {
      deps.logger?.warn?.(
        'dsh-task-board: model rejected images (MODEL_DOES_NOT_SUPPORT_IMAGES), retrying with read-only file handles',
      )
      imageDegraded = true
      const fallbackContent: PromptContentPart[] = [baseTextPart, ...deps.promoted.degradedParts]
      promptRes = await deps.sc.prompt(
        {
          sessionId: deps.sessionId,
          requestId: `tb_${randomUUID().slice(0, 12)}`,
          content: fallbackContent,
          mode: 'queue',
        },
        deps.signal,
      )
    } else {
      throw err
    }
  }

  if (promptRes && promptRes.accepted === false) {
    throw new Error('DSH session rejected prompt')
  }

  const waited = await deps.sc.wait(
    {
      sessionId: deps.sessionId,
      afterSeq: deps.afterSeq,
      timeoutMs: deps.turnTimeoutMs,
      maxMessages: 24,
    },
    deps.signal,
  )
  if (waited.reason === 'timeout' || waited.state?.running === true) {
    throw new Error(`DSH turn incomplete: reason=${waited.reason}`)
  }
  const text = extractAssistantTextFromWaitOutput(waited.output?.records)
  const cursor = typeof waited.state?.cursor === 'number' ? waited.state.cursor : deps.afterSeq
  return { text, cursor, reason: waited.reason, imageDegraded }
}
