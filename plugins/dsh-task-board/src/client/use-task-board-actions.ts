import { useCallback, type Dispatch, type SetStateAction } from 'react'
import { ApiClientError, type TaskBoardApi } from './api-client.js'
import {
  canPauseTask,
  canResumeTask,
  detectClientPauseIntent,
  detectSpecChangeIntent,
  isMutationBlockedOffline,
} from './domain-helpers.js'
import type {
  BoardToast,
  ConnectionState,
  DeviceTestTarget,
  GateStatusSnapshot,
  HarnessNodeRecord,
  PendingSpecChangePrompt,
  PreflightBaselineChoice,
  ProjectRecord,
  QueuedOfflineMessage,
  TaskAcceptanceItem,
  TaskAttachmentRecord,
  TaskMessageRecord,
  TaskRecord,
  TaskStage,
  TestingVerdictKind,
} from './types-client.js'

export interface ActionHookDeps {
  api: TaskBoardApi
  clientSessionId: string
  connectionState: ConnectionState
  tasks: TaskRecord[]
  specPromptsByTask: Record<string, PendingSpecChangePrompt[]>
  setNodes: Dispatch<SetStateAction<HarnessNodeRecord[]>>
  setProjects: Dispatch<SetStateAction<ProjectRecord[]>>
  setTasks: Dispatch<SetStateAction<TaskRecord[]>>
  setMessagesByTask: Dispatch<SetStateAction<Record<string, TaskMessageRecord[]>>>
  setAttachmentsByTask: Dispatch<SetStateAction<Record<string, TaskAttachmentRecord[]>>>
  setGatesByTask: Dispatch<SetStateAction<Record<string, GateStatusSnapshot | undefined>>>
  setOfflineQueue: Dispatch<SetStateAction<QueuedOfflineMessage[]>>
  setSpecPromptsByTask: Dispatch<SetStateAction<Record<string, PendingSpecChangePrompt[]>>>
  showToast: (text: string, tone?: BoardToast['tone']) => void
  reportError: (err: unknown, fallback: string) => void
  triggerCelebrate: () => void
  triggerArrive: (taskId: string) => void
  triggerShake: (taskId: string) => void
  refreshAll: () => Promise<void>
  refreshAux: () => Promise<void>
  loadTaskDetail: (taskId: string) => Promise<void>
}

export function useTaskBoardActions(d: ActionHookDeps) {
  const { api, clientSessionId, connectionState, showToast, reportError } = d

  const guardOnline = useCallback((): boolean => {
    if (isMutationBlockedOffline(connectionState)) {
      showToast('当前断网/重连中，已阻止修改操作（可暂存留言）', 'warn')
      return false
    }
    return true
  }, [connectionState, showToast])

  const createTask = useCallback(
    async (input: {
      projectId: string
      title: string
      summary?: string
      deviceTestTarget?: DeviceTestTarget
      assignedNodeId?: string | null
      reviewerNodeId?: string | null
    }) => {
      if (!guardOnline()) return null
      try {
        const res = await api.createTask(input)
        d.setTasks((prev) => [res.task, ...prev.filter((t) => t.id !== res.task.id)])
        d.triggerArrive(res.task.id)
        showToast('已创建任务，等待 AI 摸底确认', 'ok')
        return res.task
      } catch (err) {
        reportError(err, '创建任务失败')
        return null
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const bindProject = useCallback(
    async (input: { name: string; rootPath: string; createIfMissing?: boolean }) => {
      if (!guardOnline()) return null
      try {
        const res = await api.bindProject(input)
        d.setProjects((prev) => [res.project, ...prev.filter((p) => p.id !== res.project.id)])
        showToast(`已绑定项目「${res.project.name}」`, 'ok')
        return res.project
      } catch (err) {
        reportError(err, '绑定项目失败')
        return null
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const removeProject = useCallback(
    async (projectId: string, cascadeAction?: 'cancel_active') => {
      if (!guardOnline()) return false
      try {
        const res = await api.removeProject(projectId, cascadeAction)
        d.setProjects((prev) => prev.map((p) => (p.id === projectId ? res.project : p)))
        if (res.cancelledTaskIds.length > 0) {
          const cancelled = new Set(res.cancelledTaskIds)
          d.setTasks((prev) =>
            prev.map((t) => (cancelled.has(t.id) ? { ...t, stage: 'cancelled' } : t)),
          )
        }
        showToast(
          res.cancelledTaskIds.length > 0
            ? `已移除项目并移入 ${res.cancelledTaskIds.length} 项任务至已取消`
            : '已移除项目绑定',
          'ok',
        )
        return true
      } catch (err) {
        reportError(err, '移除项目失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const lockSpec = useCallback(
    async (taskId: string, specText: string, autoQueue: boolean) => {
      if (!guardOnline()) return false
      try {
        const res = await api.lockSpec(taskId, { specText, autoQueue })
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        d.triggerArrive(taskId)
        showToast(`已锁定需求 v${res.task.specVersion}${autoQueue ? ' 并入队开工' : ''}`, 'ok')
        return true
      } catch (err) {
        reportError(err, '锁定需求失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const bumpSpec = useCallback(
    async (taskId: string, reason: string, newSpecText?: string, returnToConfirm?: boolean) => {
      if (!guardOnline()) return false
      try {
        const res = await api.bumpSpec(taskId, { reason, newSpecText, returnToConfirm })
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        d.triggerArrive(taskId)
        showToast(
          `已升版至 v${res.task.specVersion}${res.fencedRunIds.length > 0 ? `，已作废 ${res.fencedRunIds.length} 个旧运行` : ''}`,
          'ok',
        )
        return true
      } catch (err) {
        reportError(err, '改需求升版失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const dispatchTask = useCallback(
    async (taskId: string, nodeId: string, expectedSpecVersion: number) => {
      if (!guardOnline()) return false
      try {
        const res = await api.dispatchTask(taskId, { nodeId, expectedSpecVersion })
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        d.triggerArrive(taskId)
        showToast('已派发执行', 'ok')
        return true
      } catch (err) {
        reportError(err, '派发失败')
        d.triggerShake(taskId)
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const transitionStage = useCallback(
    async (taskId: string, toStage: TaskStage, reason?: string) => {
      if (!guardOnline()) return false
      try {
        const res = await api.transitionStage(taskId, { toStage, reason })
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        if (toStage === 'developing') {
          d.setGatesByTask((prev) => (prev[taskId] ? { ...prev, [taskId]: undefined } : prev))
        }
        d.triggerArrive(taskId)
        showToast(
          toStage === 'developing' && reason === 'gate_rejected_rework'
            ? '已退回重新修改'
            : '状态已更新',
          'ok',
        )
        return true
      } catch (err) {
        reportError(err, '状态流转失败')
        d.triggerShake(taskId)
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const pauseTask = useCallback(
    async (taskId: string, reason?: string) => {
      if (!guardOnline()) return false
      const target = d.tasks.find((t) => t.id === taskId)
      if (!target || !canPauseTask(target)) {
        showToast('仅进行中且已领走的任务可暂停', 'warn')
        return false
      }
      try {
        const res = await api.pauseTask(taskId, reason)
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        showToast('已暂停执行，随时可点「继续执行」恢复', 'ok')
        return true
      } catch (err) {
        reportError(err, '暂停失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const resumeTask = useCallback(
    async (taskId: string) => {
      if (!guardOnline()) return false
      const target = d.tasks.find((t) => t.id === taskId)
      if (!target || !canResumeTask(target)) {
        showToast('当前任务不在可恢复暂停状态', 'warn')
        return false
      }
      try {
        const res = await api.resumeTask(taskId)
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        d.triggerArrive(taskId)
        showToast('已继续执行', 'ok')
        return true
      } catch (err) {
        reportError(err, '恢复执行失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const reassignTask = useCallback(
    async (taskId: string, newNodeId: string, forbidNodeIds: string[]) => {
      if (!guardOnline()) return false
      try {
        const res = await api.reassignTask(taskId, { newNodeId, forbidNodeIds })
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        d.triggerArrive(taskId)
        showToast('已手动改派节点并恢复', 'ok')
        return true
      } catch (err) {
        reportError(err, '改派节点失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const cancelTask = useCallback(
    async (taskId: string, reason?: string) => {
      if (!guardOnline()) return false
      try {
        const res = await api.cancelTask(taskId, reason)
        d.setTasks((prev) => prev.map((t) => (t.id === taskId ? res.task : t)))
        showToast('已取消并归档至「已取消」', 'ok')
        return true
      } catch (err) {
        reportError(err, '取消任务失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const sendTaskMessage = useCallback(
    async (
      task: TaskRecord,
      content: string,
      opts?: { targetRecipients?: string[]; replyToMessageId?: string | null; attachments?: string[] },
    ) => {
      const clean = content.trim()
      if (!clean) return false
      // §5.4 Rule 3: Offline message staging (NO fake AI reply!)
      if (isMutationBlockedOffline(connectionState)) {
        const queued: QueuedOfflineMessage = {
          localId: `q_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          taskId: task.id,
          content: clean,
          targetRecipients: opts?.targetRecipients ?? [],
          replyToMessageId: opts?.replyToMessageId ?? null,
          attachments: opts?.attachments ?? [],
          createdAt: Date.now(),
        }
        d.setOfflineQueue((prev) => [...prev, queued])
        showToast('断网已暂存本地留言，重连后自动发送', 'warn')
        return true
      }
      try {
        const res = await api.appendMessage(task.id, {
          senderKind: 'human',
          senderId: 'owner',
          senderSessionId: clientSessionId,
          targetRecipients: opts?.targetRecipients ?? [],
          replyToMessageId: opts?.replyToMessageId ?? null,
          content: clean,
          attachments: opts?.attachments ?? [],
        })
        d.setMessagesByTask((prev) => {
          const cur = prev[task.id] ?? []
          if (cur.some((m) => m.id === res.message.id)) return prev
          return { ...prev, [task.id]: [...cur, res.message] }
        })
        // §5.4 Rule 2: Pause intent excludes negated phrases like "先别暂停".
        if (detectClientPauseIntent(clean)) {
          if (canPauseTask(task)) {
            await pauseTask(task.id, 'chat_pause_intent')
          } else {
            showToast('仅进行中且已领走的任务可暂停', 'info')
          }
        } else if (detectSpecChangeIntent(clean, task)) {
          const prompt: PendingSpecChangePrompt = {
            localId: `sp_${Date.now()}`,
            taskId: task.id,
            originalText: clean,
            createdAt: Date.now(),
          }
          d.setSpecPromptsByTask((prev) => ({
            ...prev,
            [task.id]: [...(prev[task.id] ?? []), prompt],
          }))
        }
        return true
      } catch (err) {
        reportError(err, '发送消息失败')
        return false
      }
    },
    [api, clientSessionId, connectionState, d, pauseTask, reportError, showToast],
  )

  const resolveSpecPrompt = useCallback(
    async (taskId: string, localId: string, action: 'bump' | 'supplement') => {
      const target = (d.specPromptsByTask[taskId] ?? []).find((p) => p.localId === localId)
      if (!target) return
      if (action === 'bump') {
        const ok = await bumpSpec(taskId, target.originalText, target.originalText, true)
        if (!ok) return
      }
      d.setSpecPromptsByTask((prev) => ({
        ...prev,
        [taskId]: (prev[taskId] ?? []).map((p) =>
          p.localId === localId ? { ...p, resolved: action === 'bump' ? 'bumped' : 'supplement' } : p,
        ),
      }))
    },
    [bumpSpec, d],
  )

  const submitTestingVerdict = useCallback(
    async (input: {
      task: TaskRecord
      verdict: TestingVerdictKind
      items: TaskAcceptanceItem[]
      note?: string
      attachments?: string[]
    }) => {
      if (!guardOnline()) return false
      const isMobileViewport = typeof window !== 'undefined' && window.innerWidth <= 768
      const viewport =
        typeof window !== 'undefined' ? `${window.innerWidth}x${window.innerHeight}` : 'unknown'
      try {
        const res = await api.submitTestingVerdict(input.task.id, {
          verdict: input.verdict,
          items: input.items,
          note: input.note,
          attachments: input.attachments,
          device: isMobileViewport ? 'mobile' : 'pc',
          viewport,
        })
        await d.loadTaskDetail(input.task.id)
        if (input.verdict === 'approve_local_merge' || input.verdict === 'approve_pr') {
          d.triggerCelebrate()
          showToast('验收已通过，可进行 Pre-flight 收尾', 'ok')
        } else {
          showToast(
            res.verdict === 'reject_spec'
              ? `已退回重定需求 v${res.specVersion}，反馈已写入对话流`
              : '已退回重改，问题备注与附件已完整写入对话流',
            'ok',
          )
        }
        return true
      } catch (err) {
        reportError(err, '提交实测结论失败')
        d.triggerShake(input.task.id)
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const finalizeTask = useCallback(
    async (
      taskId: string,
      mode: 'local_merge' | 'pr_open' | 'cancelled',
      chosenBaseline?: PreflightBaselineChoice,
    ) => {
      if (!guardOnline()) return false
      try {
        const res = await api.finalizeTask(taskId, { mode, chosenBaseline })
        await d.refreshAll()
        await d.refreshAux()
        if (mode !== 'cancelled') d.triggerCelebrate()
        showToast(
          mode === 'pr_open'
            ? '已归档 · 已创建 PR 并保留副本'
            : mode === 'local_merge'
              ? `已归档 · 已合并${res.rollbackCommand ? '（含回滚命令）' : ''}`
              : '已取消并清理',
          'ok',
        )
        return true
      } catch (err) {
        reportError(err, '收尾归档失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const setNodeConcurrency = useCallback(
    async (nodeId: string, nextValue: number) => {
      if (!guardOnline()) return false
      const clamped = Math.max(1, Math.min(64, Math.round(nextValue)))
      try {
        const res = await api.updateNodeHeartbeat(nodeId, clamped)
        d.setNodes((prev) => prev.map((n) => (n.id === nodeId ? res.node : n)))
        return true
      } catch (err) {
        reportError(err, '更新并发上限失败')
        return false
      }
    },
    [api, d, guardOnline, reportError],
  )

  const probeNode = useCallback(
    async (nodeId: string) => {
      if (!guardOnline()) return false
      try {
        const res = await api.probeNode(nodeId)
        d.setNodes((prev) => prev.map((n) => (n.id === nodeId ? res.node : n)))
        showToast(`已刷新「${res.node.displayName}」状态`, 'ok')
        return true
      } catch (err) {
        reportError(err, '检测节点失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const togglePreviewSleepOrStop = useCallback(
    async (previewId: string, action: 'sleep' | 'stop') => {
      if (!guardOnline()) return false
      try {
        if (action === 'sleep') await api.sleepPreview(previewId)
        else await api.stopPreview(previewId)
        await d.refreshAux()
        showToast(action === 'sleep' ? '预览已休眠' : '预览进程树已停止', 'ok')
        return true
      } catch (err) {
        reportError(err, '操作预览失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const flushOutbox = useCallback(async () => {
    if (!guardOnline()) return false
    try {
      const res = await api.flushOutbox()
      await d.refreshAux()
      showToast(`记忆库推送完成：成功 ${res.report.sent} / 失败 ${res.report.failed}`, 'ok')
      return true
    } catch (err) {
      reportError(err, '推送记忆库失败')
      return false
    }
  }, [api, d, guardOnline, reportError, showToast])

  const requeueOutbox = useCallback(
    async (id?: number) => {
      if (!guardOnline()) return false
      try {
        const res = await api.requeueOutbox(id)
        await d.refreshAux()
        showToast(`已重排 ${res.requeued} 条记忆库归档`, 'ok')
        return true
      } catch (err) {
        reportError(err, '重排记忆库失败')
        return false
      }
    },
    [api, d, guardOnline, reportError, showToast],
  )

  const reclaimCleanups = useCallback(async () => {
    if (!guardOnline()) return false
    try {
      const res = await api.reclaimCleanups()
      await d.refreshAux()
      const suffix = res.stillPendingIds.length > 0 ? `，仍有 ${res.stillPendingIds.length} 个待清理` : ''
      showToast(`已回收 ${res.reclaimedIds.length} 个残留副本${suffix}`, 'ok')
      return true
    } catch (err) {
      reportError(err, '回收残留失败')
      return false
    }
  }, [api, d, guardOnline, reportError, showToast])

  const uploadTaskAttachment = useCallback(
    async (
      taskId: string,
      file: File,
    ): Promise<{ attachment?: TaskAttachmentRecord; error?: string; code?: string }> => {
      if (!guardOnline()) return { error: '当前断网，无法上传附件', code: 'OFFLINE' }
      try {
        const res = await api.uploadAttachment(taskId, file)
        d.setAttachmentsByTask((prev) => {
          const cur = prev[taskId] ?? []
          if (cur.some((a) => a.id === res.attachment.id)) return prev
          return { ...prev, [taskId]: [...cur, res.attachment] }
        })
        return { attachment: res.attachment }
      } catch (err) {
        const msg = err instanceof ApiClientError ? err.message : '附件上传失败'
        const code = err instanceof ApiClientError ? err.code : undefined
        showToast(code ? `${code}: ${msg}` : msg, 'danger')
        return { error: msg, code }
      }
    },
    [api, d, guardOnline, showToast],
  )

  const deleteTaskAttachment = useCallback(
    async (taskId: string, attId: string): Promise<boolean> => {
      if (!guardOnline()) return false
      try {
        await api.deleteAttachment(taskId, attId)
        d.setAttachmentsByTask((prev) => ({
          ...prev,
          [taskId]: (prev[taskId] ?? []).filter((a) => a.id !== attId),
        }))
        return true
      } catch (err) {
        reportError(err, '删除附件失败')
        return false
      }
    },
    [api, d, guardOnline, reportError],
  )

  return {
    createTask,
    bindProject,
    removeProject,
    lockSpec,
    bumpSpec,
    dispatchTask,
    transitionStage,
    pauseTask,
    resumeTask,
    reassignTask,
    cancelTask,
    sendTaskMessage,
    uploadTaskAttachment,
    deleteTaskAttachment,
    resolveSpecPrompt,
    submitTestingVerdict,
    finalizeTask,
    setNodeConcurrency,
    probeNode,
    togglePreviewSleepOrStop,
    flushOutbox,
    requeueOutbox,
    reclaimCleanups,
  }
}
