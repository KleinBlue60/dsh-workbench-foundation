<script setup lang="ts">
import { computed, nextTick, onBeforeUpdate, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import { useWorkbench } from '@workbench/client-sdk'
import { AlertTriangle } from 'lucide-vue-next'
import CompareColumn from './components/CompareColumn.vue'
import CompareComposer from './components/CompareComposer.vue'
import CompareTopBar from './components/CompareTopBar.vue'
import DiffModal from './components/DiffModal.vue'
import ExperimentControlPanel from './components/ExperimentControlPanel.vue'
import HistoryPresetsDrawer from './components/HistoryPresetsDrawer.vue'
import ProviderManagerModal from './components/ProviderManagerModal.vue'
import StatsDrawer from './components/StatsDrawer.vue'
import { useArenaController } from './composables/useArenaController.js'
import type { StepFilterMode } from './types.js'

const workbench = useWorkbench()
const route = useRoute()

const isEmbedded = computed(() => {
  const params = new URLSearchParams(window.location.search)
  return params.get('embed') === '1' || window.self !== window.top
})

const stepFilter = ref<StepFilterMode>('all')
const syncScroll = ref(true)
const viewportWidth = ref(typeof window !== 'undefined' ? window.innerWidth : 1280)
const isStatsOverlay = computed(() => isEmbedded.value || viewportWidth.value <= 1120)
const statsOpen = ref(!isEmbedded.value && viewportWidth.value >= 1280)
const statsManuallyToggled = ref(false)
const experimentOpen = ref(false)
const historyOpen = ref(false)
const providersOpen = ref(false)
const diffModalState = ref<{ open: boolean; tab: 'text' | 'workspace'; columnId?: string }>({
  open: false,
  tab: 'text',
})

const topBarRef = ref<InstanceType<typeof CompareTopBar> | null>(null)
const columnRefs = ref<Array<InstanceType<typeof CompareColumn> | null>>([])
const composerRef = ref<InstanceType<typeof CompareComposer> | null>(null)
const experimentPanelRef = ref<InstanceType<typeof ExperimentControlPanel> | null>(null)
const confirmCancelBtnRef = ref<HTMLButtonElement | null>(null)
let isSyncingScroll = false
let focusReturnBeforeDrawer: HTMLElement | null = null
let focusReturnBeforeModal: HTMLElement | null = null
let focusReturnBeforeConfirm: HTMLElement | null = null

const captureActiveEl = (): HTMLElement | null =>
  document.activeElement instanceof HTMLElement ? document.activeElement : null

const restoreFocus = (el: HTMLElement | null) => {
  if (el && el.isConnected && typeof el.focus === 'function') {
    void nextTick(() => el.focus())
  }
}

const onViewportResize = () => {
  viewportWidth.value = window.innerWidth
  if (!statsManuallyToggled.value) {
    if (isEmbedded.value || window.innerWidth < 1280) {
      statsOpen.value = false
    } else {
      statsOpen.value = true
    }
  }
}

const closeExperimentDrawer = (restore = true) => {
  if (!experimentOpen.value) return
  experimentPanelRef.value?.flushPendingEdits()
  experimentOpen.value = false
  const target = focusReturnBeforeDrawer
  focusReturnBeforeDrawer = null
  if (restore) restoreFocus(target)
}

const openExperimentDrawer = () => {
  topBarRef.value?.closeMoreIfOpen(false)
  historyOpen.value = false
  statsOpen.value = false
  focusReturnBeforeDrawer = captureActiveEl()
  experimentOpen.value = true
}

const toggleExperimentDrawer = () => {
  if (experimentOpen.value) closeExperimentDrawer(true)
  else openExperimentDrawer()
}

const openHistoryDrawer = () => {
  topBarRef.value?.closeMoreIfOpen(false)
  if (experimentOpen.value) closeExperimentDrawer(false)
  statsOpen.value = false
  focusReturnBeforeDrawer = captureActiveEl()
  historyOpen.value = true
}

const closeHistoryDrawer = (restore = true) => {
  if (!historyOpen.value) return
  historyOpen.value = false
  const target = focusReturnBeforeDrawer
  focusReturnBeforeDrawer = null
  if (restore) restoreFocus(target)
}

const closeStatsDrawer = (restore = true) => {
  if (!statsOpen.value) return
  statsOpen.value = false
  const target = focusReturnBeforeDrawer
  focusReturnBeforeDrawer = null
  if (restore) restoreFocus(target)
}

const toggleStatsDrawer = () => {
  topBarRef.value?.closeMoreIfOpen(false)
  statsManuallyToggled.value = true
  if (statsOpen.value) {
    closeStatsDrawer(true)
  } else {
    if (experimentOpen.value) closeExperimentDrawer(false)
    historyOpen.value = false
    if (isStatsOverlay.value) {
      focusReturnBeforeDrawer = captureActiveEl()
    }
    statsOpen.value = true
  }
}

const openProvidersModal = () => {
  experimentPanelRef.value?.flushPendingEdits()
  const active = captureActiveEl()
  const morePop = document.getElementById('hc-more-popover')
  focusReturnBeforeModal =
    active && morePop?.contains(active)
      ? (document.querySelector('[data-testid="hc-btn-more"]') as HTMLElement | null)
      : active
  topBarRef.value?.closeMoreIfOpen(false)
  providersOpen.value = true
}

const closeProvidersModal = (restore = true) => {
  providersOpen.value = false
  const target = focusReturnBeforeModal
  focusReturnBeforeModal = null
  if (restore) restoreFocus(target)
}

const openDiffModal = (nextState: { open: boolean; tab: 'text' | 'workspace'; columnId?: string }) => {
  focusReturnBeforeModal = captureActiveEl()
  diffModalState.value = nextState
}

const closeDiffModal = (restore = true) => {
  diffModalState.value = { open: false, tab: 'text' }
  const target = focusReturnBeforeModal
  focusReturnBeforeModal = null
  if (restore) restoreFocus(target)
}

const flushAllPendingEdits = () => {
  experimentPanelRef.value?.flushPendingEdits()
  columnRefs.value.forEach((colRef) => colRef?.flushPendingEdits?.())
}

const {
  liveStatus,
  providers,
  sessions,
  presets,
  leaderboard,
  dshDetail,
  maxColumns,
  activeSession,
  bootstrapLoading,
  bootstrapError,
  turns,
  runs,
  stepsByRun,
  verdicts,
  confirmApplyState,
  applyingWinner,
  isRunning,
  duplicateModelIds,
  latestTurnRuns,
  latestIsolationRuns,
  runsByTurnForColumn,
  initBootstrap,
  selectSessionSafe,
  createNewSession,
  updateSession,
  persistTemporary,
  addColumn,
  updateColumn,
  removeColumn,
  handleSendTurn,
  handleAbortRun,
  handleAbortAll,
  handleRetryRun,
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
} = useArenaController({
  workbench,
  route,
  flushAllPendingEdits,
  onApplyPresetPrompt: (promptText) => composerRef.value?.setDraftPrompt(promptText),
  onViewportResize,
})

const onColumnScroll = (
  sourceIdx: number,
  scrollTop: number,
  scrollHeight: number,
  clientHeight: number,
) => {
  if (!syncScroll.value || isSyncingScroll) return
  const maxScroll = Math.max(0, scrollHeight - clientHeight)
  const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, scrollTop / maxScroll)) : 0
  isSyncingScroll = true
  columnRefs.value.forEach((colRef, idx) => {
    if (idx !== sourceIdx && colRef) {
      colRef.setScrollRatio(ratio)
    }
  })
  requestAnimationFrame(() => {
    isSyncingScroll = false
  })
}

watch(confirmApplyState, async (nextVal, prevVal) => {
  if (nextVal && !prevVal) {
    focusReturnBeforeConfirm = captureActiveEl()
    await nextTick()
    confirmCancelBtnRef.value?.focus()
  } else if (!nextVal && prevVal) {
    const target = focusReturnBeforeConfirm
    focusReturnBeforeConfirm = null
    restoreFocus(target)
  }
})

const closeColumnOverrideIfOpen = (): boolean => {
  const activeEl = document.activeElement
  const activeIdx = columnRefs.value.findIndex(
    (colRef, idx) =>
      colRef &&
      activeEl instanceof Node &&
      document.querySelector(`[data-testid="hc-col-${idx}"]`)?.contains(activeEl),
  )
  if (activeIdx >= 0 && columnRefs.value[activeIdx]?.closeOverrideIfOpen?.(true)) {
    return true
  }
  for (const colRef of columnRefs.value) {
    if (colRef?.closeOverrideIfOpen?.(true)) {
      return true
    }
  }
  return false
}

const onDocKeyDown = (ev: KeyboardEvent) => {
  if (ev.key !== 'Escape') return
  if (document.querySelector('.palette-backdrop')) return

  if (confirmApplyState.value) {
    if (!applyingWinner.value) {
      confirmApplyState.value = null
    }
    ev.preventDefault()
    return
  }
  if (diffModalState.value.open) {
    closeDiffModal(true)
    ev.preventDefault()
    return
  }
  if (providersOpen.value) {
    closeProvidersModal(true)
    ev.preventDefault()
    return
  }
  if (composerRef.value?.closePopoverIfOpen?.()) {
    ev.preventDefault()
    return
  }
  if (topBarRef.value?.closeMoreIfOpen?.()) {
    ev.preventDefault()
    return
  }
  if (experimentOpen.value) {
    closeExperimentDrawer(true)
    ev.preventDefault()
    return
  }
  if (historyOpen.value) {
    closeHistoryDrawer(true)
    ev.preventDefault()
    return
  }
  if (statsOpen.value && isStatsOverlay.value) {
    statsManuallyToggled.value = true
    closeStatsDrawer(true)
    ev.preventDefault()
    return
  }
  if (closeColumnOverrideIfOpen()) {
    ev.preventDefault()
    return
  }
  if (statsOpen.value) {
    statsManuallyToggled.value = true
    closeStatsDrawer(true)
    ev.preventDefault()
  }
}

onBeforeUpdate(() => {
  columnRefs.value = []
})

onMounted(() => {
  document.addEventListener('keydown', onDocKeyDown)
})

onUnmounted(() => {
  document.removeEventListener('keydown', onDocKeyDown)
})
</script>

<template>
  <div v-if="activeSession" class="hc-arena-root" :data-embed="isEmbedded">
    <CompareTopBar
      ref="topBarRef"
      :session="activeSession"
      :status="liveStatus"
      :step-filter="stepFilter"
      :sync-scroll="syncScroll"
      :stats-open="statsOpen"
      :experiment-open="experimentOpen"
      :history-open="historyOpen"
      :is-running="isRunning"
      :max-columns="maxColumns"
      @open-history="openHistoryDrawer"
      @new-session="createNewSession"
      @persist-temp="persistTemporary(activeSession.id)"
      @update-session="updateSession"
      @add-column="addColumn"
      @update:step-filter="stepFilter = $event"
      @update:sync-scroll="syncScroll = $event"
      @toggle-stats="toggleStatsDrawer"
      @toggle-experiment="toggleExperimentDrawer"
      @open-providers="openProvidersModal"
      @export-report="exportReport"
    />

    <ExperimentControlPanel
      v-show="experimentOpen"
      ref="experimentPanelRef"
      :open="experimentOpen"
      :experiment="activeSession.experiment"
      :is-running="isRunning"
      :default-engine="activeSession.defaultEngine"
      :isolation-mode="activeSession.isolationMode"
      :cwd="activeSession.cwd"
      :dsh-available="Boolean(liveStatus?.dshAvailable)"
      :columns="activeSession.columns"
      @update:experiment="updateSession({ experiment: $event })"
      @update:default-engine="updateSession({ defaultEngine: $event })"
      @update:isolation-mode="updateSession({ isolationMode: $event })"
      @update:cwd="updateSession({ cwd: $event })"
      @close="closeExperimentDrawer(true)"
    />

    <div class="hc-main-split">
      <!-- Left: Multi-Column Arena + Floating Composer -->
      <div class="hc-arena-stage">
        <div class="hc-columns-grid">
          <CompareColumn
            v-for="(col, idx) in activeSession.columns"
            :key="col.id"
            :ref="(el) => (columnRefs[idx] = el as any)"
            :column="col"
            :column-index="idx"
            :total-columns="activeSession.columns.length"
            :duplicate-model="duplicateModelIds.has(col.modelId)"
            :blind-mode="activeSession.blindMode"
            :default-engine="activeSession.defaultEngine"
            :session-memory-enabled="activeSession.memoryEnabled"
            :fairness-locked="Boolean(activeSession.experiment?.fairness?.lockUniformParams)"
            :shared-reasoning-effort="activeSession.experiment?.fairness?.sharedReasoningEffort"
            :session-running="isRunning"
            :providers="providers"
            :turns="turns"
            :runs-by-turn="runsByTurnForColumn(col.id)"
            :steps-by-run="stepsByRun"
            :step-filter="stepFilter"
            @update-column="updateColumn(col.id, $event)"
            @remove-column="removeColumn(col.id)"
            @abort-run="handleAbortRun"
            @retry-run="handleRetryRun"
            @scroll="(top, sh, ch) => onColumnScroll(idx, top, sh, ch)"
          />
        </div>

        <CompareComposer
          ref="composerRef"
          :session-id="activeSession.id"
          :columns="activeSession.columns"
          :blind-mode="activeSession.blindMode"
          :is-running="isRunning"
          :presets="presets"
          :cwd="activeSession.cwd"
          :memory-online="Boolean(liveStatus?.memoryOnline)"
          :on-read-file="readAttachmentFile"
          :on-search-memory="searchMemoryHits"
          :on-save-preset="savePromptPreset"
          @send="handleSendTurn"
          @abort-all="handleAbortAll"
        />
      </div>

      <!-- Right: Collapsible 3-Tab Stats & Memory Drawer -->
      <StatsDrawer
        v-if="statsOpen"
        :overlay="isStatsOverlay"
        :session="activeSession"
        :turns="turns"
        :runs="runs"
        :verdicts="verdicts"
        :leaderboard="leaderboard"
        :memory-online="Boolean(liveStatus?.memoryOnline)"
        :on-refresh-leaderboard="refreshLeaderboard"
        :on-save-verdict="saveVerdict"
        :on-open-text-diff="() => openDiffModal({ open: true, tab: 'text' })"
        :on-open-workspace-diff="
          (colId) => openDiffModal({ open: true, tab: 'workspace', columnId: colId })
        "
        :on-apply-winner="requestApplyWinnerIsolation"
        :on-cleanup-isolation="cleanupIsolation"
        :on-load-memory-draft="loadMemoryDraft"
        :on-commit-memory="commitMemory"
        :on-reveal-blind="() => updateSession({ blindMode: false })"
        @close="
          statsManuallyToggled = true;
          closeStatsDrawer(true)
        "
      />
    </div>

    <HistoryPresetsDrawer
      v-if="historyOpen"
      :sessions="sessions"
      :active-session-id="activeSession.id"
      :presets="presets"
      :on-select-session="selectSessionSafe"
      :on-delete-session="deleteSession"
      :on-persist-temp="persistTemporary"
      :on-apply-preset="applyPreset"
      :on-delete-preset="deletePreset"
      @close="closeHistoryDrawer(true)"
    />

    <ProviderManagerModal
      v-if="providersOpen"
      :providers="providers"
      :dsh-detail="dshDetail"
      :on-save-provider="saveProvider"
      :on-delete-provider="deleteProvider"
      :on-test-provider="testProvider"
      :on-fetch-models="fetchProviderModelsRpc"
      @close="closeProvidersModal(true)"
    />

    <DiffModal
      v-if="diffModalState.open"
      :initial-tab="diffModalState.tab"
      :runs="latestTurnRuns"
      :isolation-runs="latestIsolationRuns"
      :all-runs="runs"
      :columns="activeSession.columns"
      :blind-mode="activeSession.blindMode"
      :initial-column-id="diffModalState.columnId"
      :on-compute-text-diff="computeTextDiffRpc"
      :on-load-workspace-diff="loadWorkspaceDiffRpc"
      :on-apply-winner="requestApplyWinnerIsolation"
      @close="closeDiffModal(true)"
    />

    <!-- Confirmation Dialog before overwriting source directory with isolated changes -->
    <div
      v-if="confirmApplyState"
      class="hc-confirm-backdrop"
      data-testid="hc-confirm-backdrop"
      @click.self="!applyingWinner && (confirmApplyState = null)"
    >
      <div
        class="hc-confirm-card dsh-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="hc-confirm-title"
        data-testid="hc-confirm-modal"
      >
        <div class="hc-confirm-head">
          <AlertTriangle :size="16" class="hc-confirm-warn" />
          <span id="hc-confirm-title">确认将隔离改动应用回原目录？</span>
        </div>
        <p class="hc-confirm-desc">
          即将把 <strong>{{ confirmApplyState.label }}</strong>
          <template v-if="confirmApplyState.fileCount > 0">
            的 <strong>{{ confirmApplyState.fileCount }}</strong> 个文件变更
          </template>
          写入（新增 / 覆盖 / 删除）原项目目录：
        </p>
        <div class="hc-confirm-cwd dsh-mono">{{ activeSession.cwd }}</div>
        <div
          v-if="confirmApplyState.largeFileWarnings.length"
          class="hc-confirm-large-warn"
          data-testid="hc-confirm-large-warning"
        >
          <div><strong>大文件 (>2MB) 覆盖警示：</strong>以下文件超过 2MB（仅通过 SHA-256 基线校验，未展示逐行 Diff）：</div>
          <ul class="hc-confirm-large-list dsh-mono">
            <li v-for="w in confirmApplyState.largeFileWarnings" :key="w">{{ w }}</li>
          </ul>
        </div>
        <div class="hc-confirm-actions">
          <button
            ref="confirmCancelBtnRef"
            type="button"
            class="dsh-btn dsh-btn-sm"
            data-testid="hc-confirm-cancel"
            :disabled="applyingWinner"
            @click="confirmApplyState = null"
          >
            取消
          </button>
          <button
            type="button"
            class="dsh-btn dsh-btn-sm dsh-btn-primary hc-confirm-ok"
            data-testid="hc-confirm-ok"
            :disabled="applyingWinner"
            @click="confirmApplyWinnerIsolation"
          >
            {{ applyingWinner ? '应用中...' : '确认覆盖原目录' }}
          </button>
        </div>
      </div>
    </div>
  </div>
  <div v-else-if="bootstrapError" class="hc-arena-fallback" :data-embed="isEmbedded">
    <div class="hc-fallback-card">
      <div class="hc-fallback-title">多模型对比台初始化失败</div>
      <div class="hc-fallback-msg dsh-mono">{{ bootstrapError }}</div>
      <button class="dsh-btn dsh-btn-primary dsh-btn-sm" @click="initBootstrap">重试加载</button>
    </div>
  </div>
  <div v-else class="hc-arena-fallback" :data-embed="isEmbedded">
    <div class="hc-fallback-card">
      <div class="hc-fallback-msg">
        {{
          !workbench.connected.value
            ? '正在连接工作台内核...'
            : bootstrapLoading
              ? '正在初始化多模型对比台...'
              : '正在准备会话...'
        }}
      </div>
    </div>
  </div>
</template>

<style scoped>
:global(.dsh-content:has(> .hc-arena-root)),
:global(.dsh-content:has(> .hc-arena-fallback)) {
  padding: 0 !important;
  overflow: hidden !important;
}

.hc-arena-root {
  width: 100%;
  height: 100%;
  margin: 0;
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-canvas);
}

.hc-main-split {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
  position: relative;
}

.hc-arena-stage {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
}

.hc-columns-grid {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: row;
  flex-wrap: nowrap;
  overflow-x: auto;
  overflow-y: hidden;
}

.hc-arena-fallback {
  width: 100%;
  height: 100%;
  margin: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  background: var(--dsw-alias-bg-canvas);
}

.hc-fallback-card {
  max-width: 460px;
  padding: 18px 22px;
  border-radius: var(--dsw-radius-lg);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 10px;
}

.hc-fallback-title {
  font-size: 13.5px;
  font-weight: 600;
  color: var(--dsw-alias-danger);
}

.hc-fallback-msg {
  font-size: 12px;
  color: var(--dsw-alias-text-secondary);
  word-break: break-word;
}

.hc-confirm-backdrop {
  position: fixed;
  inset: 0;
  z-index: 80;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.hc-confirm-card {
  width: min(440px, 100%);
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  box-shadow: var(--dsw-alias-shadow-lg);
}

.hc-confirm-head {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
}

.hc-confirm-warn {
  color: var(--dsw-alias-warn);
  flex-shrink: 0;
}

.hc-confirm-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--dsw-alias-text-secondary);
}

.hc-confirm-cwd {
  padding: 6px 10px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
  font-size: 11.5px;
  word-break: break-all;
}

.hc-confirm-large-warn {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-warn);
  background: var(--dsw-alias-warn-subtle);
  color: var(--dsw-alias-text-primary);
  font-size: 11.5px;
  line-height: 1.45;
}

.hc-confirm-large-list {
  margin: 4px 0 0;
  padding-left: 16px;
  font-size: 11px;
}

.hc-confirm-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}
</style>
