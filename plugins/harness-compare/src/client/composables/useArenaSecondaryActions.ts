import type { ComputedRef, Ref } from 'vue'
import type { useWorkbench } from '@workbench/client-sdk'
import type {
  AttachmentItem,
  ColumnRun,
  CompareSession,
  CompareVerdict,
  FileDiffSummary,
  LeaderboardRow,
  PromptPreset,
  ProviderSaveInput,
  PublicProviderProfile,
  RunnerEngine,
  SkippedLargeFileNotice,
  TextDiffResult,
} from '../types.js'

export interface WorkspaceDiffResponse {
  kind: string
  files: FileDiffSummary[]
  skippedLargeFiles?: SkippedLargeFileNotice[]
}

export function useArenaSecondaryActions(opts: {
  workbench: ReturnType<typeof useWorkbench>
  activeSession: Ref<CompareSession | null>
  sessions: Ref<CompareSession[]>
  providers: Ref<PublicProviderProfile[]>
  presets: Ref<PromptPreset[]>
  leaderboard: Ref<LeaderboardRow[]>
  verdicts: Ref<CompareVerdict[]>
  defaultCwd: Ref<string>
  latestTurnRuns: ComputedRef<ColumnRun[]>
  latestIsolationRuns: ComputedRef<ColumnRun[]>
  confirmApplyState: Ref<{
    columnId: string
    label: string
    fileCount: number
    largeFileWarnings: string[]
  } | null>
  applyingWinner: Ref<boolean>
  loadSessionDetail: (id: string) => Promise<void>
  createNewSession: (
    temporary: boolean,
    createOpts?: { workspaceId?: string; cwd?: string; reuseEmpty?: boolean },
  ) => Promise<void>
  onApplyPresetPrompt: (prompt: string) => void
}) {
  const {
    workbench,
    activeSession,
    sessions,
    providers,
    presets,
    leaderboard,
    verdicts,
    defaultCwd,
    latestTurnRuns,
    latestIsolationRuns,
    confirmApplyState,
    applyingWinner,
    loadSessionDetail,
    createNewSession,
    onApplyPresetPrompt,
  } = opts

  const refreshLeaderboard = async (filter: { engine?: RunnerEngine; tag?: string }) => {
    try {
      leaderboard.value = (await workbench.rpc('hc:stats.leaderboard', filter)) as LeaderboardRow[]
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const saveVerdict = async (payload: {
    turnId: string
    winnerColumnId?: string
    ratings: Record<string, number>
    notes: string
  }) => {
    if (!activeSession.value) return
    try {
      const saved = (await workbench.rpc('hc:verdict.save', {
        sessionId: activeSession.value.id,
        ...payload,
      })) as CompareVerdict
      verdicts.value = [saved, ...verdicts.value.filter((v) => v.turnId !== saved.turnId)]
      workbench.notify.success('裁决与评分已保存')
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const loadMemoryDraft = async (turnId?: string) => {
    if (!activeSession.value) {
      return { kind: 'decision' as const, title: '', content: '', tags: [] }
    }
    try {
      return (await workbench.rpc('hc:memory.draft', {
        sessionId: activeSession.value.id,
        turnId,
      })) as {
        kind: 'decision' | 'pitfall' | 'verified'
        title: string
        content: string
        tags: string[]
      }
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
      return { kind: 'decision' as const, title: '', content: '', tags: [] }
    }
  }

  const commitMemory = async (payload: {
    turnId?: string
    kind: 'decision' | 'pitfall' | 'verified'
    title: string
    content: string
    tags: string[]
  }) => {
    if (!activeSession.value) return
    try {
      const res = (await workbench.rpc('hc:memory.commitSummary', {
        sessionId: activeSession.value.id,
        ...payload,
      })) as CompareVerdict & { status?: string; draftOnly?: boolean; note?: string }
      if (res.draftOnly) {
        workbench.notify.warn(res.note || '当前会话暂无轮次记录，无法沉淀至远程记忆')
        return
      }
      if (res.id) {
        verdicts.value = [res, ...verdicts.value.filter((v) => v.turnId !== res.turnId)]
      }
      const st = res.memoryCommitStatus || res.status
      if (st === 'published') workbench.notify.success('已自动发布沉淀至 lan-memory')
      else if (st === 'pending') workbench.notify.info('已提交至 lan-memory 待审队列')
      else workbench.notify.warn('lan-memory 当前离线或未绑定工作区，仅保存本地裁决')
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const readAttachmentFile = async (relPath: string): Promise<AttachmentItem> => {
    try {
      const res = (await workbench.rpc('hc:fs.readContextFile', {
        cwd: activeSession.value?.cwd || defaultCwd.value,
        relPath,
      })) as { path: string; textContent: string; truncated: boolean }
      return {
        id: `file_${Date.now()}`,
        kind: 'file',
        name: res.path,
        path: res.path,
        textContent: res.textContent,
        truncated: res.truncated,
      }
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  const searchMemoryHits = async (query: string) => {
    try {
      const res = (await workbench.rpc('hc:memory.search', {
        query,
        workspaceId: activeSession.value?.workspaceId,
        limit: 6,
      })) as { items: Array<{ id: string; title: string; summary: string }> }
      return res.items ?? []
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
      return []
    }
  }

  const savePromptPreset = async (promptText: string) => {
    if (!activeSession.value) return
    try {
      const title = promptText.replace(/\s+/g, ' ').slice(0, 28)
      const saved = (await workbench.rpc('hc:presets.save', {
        name: title,
        description: `来自 ${activeSession.value.title}`,
        prompt: promptText,
        tags: activeSession.value.tags,
        isolationMode: activeSession.value.isolationMode,
        memoryEnabled: activeSession.value.memoryEnabled,
      })) as PromptPreset
      presets.value = [saved, ...presets.value.filter((p) => p.id !== saved.id)]
      workbench.notify.success('已保存为复测模板')
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const applyPreset = (p: PromptPreset) => {
    onApplyPresetPrompt(p.prompt)
  }

  const deletePreset = async (id: string) => {
    try {
      await workbench.rpc('hc:presets.delete', { id })
      presets.value = presets.value.filter((p) => p.id !== id)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const deleteSession = async (id: string) => {
    try {
      await workbench.rpc('hc:sessions.delete', { id })
      sessions.value = sessions.value.filter((s) => s.id !== id)
      if (activeSession.value?.id === id) {
        if (sessions.value.length) {
          await loadSessionDetail(sessions.value[0]!.id)
        } else {
          await createNewSession(false)
        }
      }
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const saveProvider = async (input: ProviderSaveInput) => {
    await workbench.rpc('hc:providers.save', input)
    providers.value = (await workbench.rpc('hc:providers.list')) as PublicProviderProfile[]
    workbench.notify.success('渠道配置已保存')
  }

  const deleteProvider = async (id: string) => {
    try {
      await workbench.rpc('hc:providers.delete', { id })
      providers.value = (await workbench.rpc('hc:providers.list')) as PublicProviderProfile[]
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const testProvider = async (id: string) => {
    return (await workbench.rpc('hc:providers.test', { id })) as { ok: boolean; detail: string }
  }

  const fetchProviderModelsRpc = async (id: string) => {
    try {
      const res = (await workbench.rpc('hc:providers.fetchModels', { id })) as {
        models: Array<{ id: string }>
      }
      providers.value = (await workbench.rpc('hc:providers.list')) as PublicProviderProfile[]
      workbench.notify.success(`成功同步 ${res.models.length} 个模型`)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const computeTextDiffRpc = async (leftRunId: string, rightRunId: string): Promise<TextDiffResult> => {
    try {
      return (await workbench.rpc('hc:diff.text', {
        leftRunId,
        rightRunId,
      })) as TextDiffResult
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  const loadWorkspaceDiffRpc = async (columnId: string): Promise<WorkspaceDiffResponse> => {
    try {
      return (await workbench.rpc('hc:diff.workspace', {
        sessionId: activeSession.value!.id,
        columnId,
      })) as WorkspaceDiffResponse
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
      throw err
    }
  }

  const requestApplyWinnerIsolation = async (columnId: string) => {
    const session = activeSession.value
    if (!session) return
    const colIdx = session.columns.findIndex((c) => c.id === columnId)
    const col = colIdx >= 0 ? session.columns[colIdx] : undefined
    const label = session.blindMode
      ? colIdx >= 0
        ? `候选 ${String.fromCharCode(65 + colIdx)}`
        : '候选 ?'
      : col
        ? `${col.modelId} (栏 ${String.fromCharCode(65 + colIdx)})`
        : columnId
    const latestRunForCol =
      latestIsolationRuns.value.find((r) => r.columnId === columnId) ??
      latestTurnRuns.value.find((r) => r.columnId === columnId)
    const initialWarnings = (latestRunForCol?.diffSummary ?? [])
      .filter((f) => f.largeFileWarning)
      .map((f) => `${f.path} (${((f.sizeBytes ?? 0) / (1024 * 1024)).toFixed(2)}MB)`)

    confirmApplyState.value = {
      columnId,
      label,
      fileCount: latestRunForCol?.diffSummary.length ?? 0,
      largeFileWarnings: initialWarnings,
    }

    if (session.isolationMode === 'isolated-worktree') {
      void workbench
        .rpc('hc:diff.workspace', { sessionId: session.id, columnId })
        .then((raw) => {
          const live = raw as WorkspaceDiffResponse
          const current = confirmApplyState.value
          if (!current || current.columnId !== columnId) return
          const merged = new Set<string>(current.largeFileWarnings)
          for (const f of live.files ?? []) {
            if (f.largeFileWarning) {
              merged.add(`${f.path} (${((f.sizeBytes ?? 0) / (1024 * 1024)).toFixed(2)}MB)`)
            }
          }
          for (const s of live.skippedLargeFiles ?? []) {
            merged.add(`${s.path} (${(s.sizeBytes / (1024 * 1024)).toFixed(2)}MB · 基线未复制)`)
          }
          confirmApplyState.value = {
            ...current,
            fileCount: live.files?.length ? live.files.length : current.fileCount,
            largeFileWarnings: [...merged],
          }
        })
        .catch(() => {})
    }
  }

  const confirmApplyWinnerIsolation = async () => {
    const pending = confirmApplyState.value
    if (!pending || !activeSession.value || applyingWinner.value) return
    applyingWinner.value = true
    try {
      const res = (await workbench.rpc('hc:isolation.applyWinner', {
        sessionId: activeSession.value.id,
        columnId: pending.columnId,
      })) as { appliedFiles: string[] }
      confirmApplyState.value = null
      workbench.notify.success(`已将 ${res.appliedFiles.length} 个文件改动应用回原目录`)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    } finally {
      applyingWinner.value = false
    }
  }

  const cleanupIsolation = async () => {
    if (!activeSession.value) return
    try {
      const res = (await workbench.rpc('hc:isolation.cleanup', {
        sessionId: activeSession.value.id,
      })) as { cleaned: number }
      if (res.cleaned > 0 && activeSession.value) {
        activeSession.value = {
          ...activeSession.value,
          columns: activeSession.value.columns.map((c) => ({ ...c, externalSessionId: undefined })),
        }
      }
      workbench.notify.info(`已清理 ${res.cleaned} 个隔离工作区`)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  const exportReport = async (format: 'md' | 'json') => {
    if (!activeSession.value) return
    try {
      const sessionId = activeSession.value.id
      const safeFileId = sessionId.replace(/[^a-zA-Z0-9._-]/g, '_') || 'session'
      const res = await fetch(
        `/api/plugins/harness-compare/export/${encodeURIComponent(sessionId)}?format=${format}`,
      )
      if (!res.ok) {
        throw new Error(`导出报告失败 (HTTP ${res.status})`)
      }
      const blob = await res.blob()
      const blobUrl = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = blobUrl
      link.download = `harness-compare-${safeFileId}.${format}`
      link.style.display = 'none'
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      setTimeout(() => {
        URL.revokeObjectURL(blobUrl)
      }, 5000)
      workbench.notify.success(`已下载 ${format.toUpperCase()} 报告`)
    } catch (err) {
      workbench.notify.error(err instanceof Error ? err.message : String(err))
    }
  }

  return {
    refreshLeaderboard,
    saveVerdict,
    loadMemoryDraft,
    commitMemory,
    readAttachmentFile,
    searchMemoryHits,
    savePromptPreset,
    applyPreset,
    deletePreset,
    deleteSession,
    saveProvider,
    deleteProvider,
    testProvider,
    fetchProviderModelsRpc,
    computeTextDiffRpc,
    loadWorkspaceDiffRpc,
    requestApplyWinnerIsolation,
    confirmApplyWinnerIsolation,
    cleanupIsolation,
    exportReport,
  }
}
