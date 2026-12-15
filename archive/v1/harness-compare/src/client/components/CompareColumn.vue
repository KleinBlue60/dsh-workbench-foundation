<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  AlertTriangle,
  Cpu,
  Sliders,
  Square,
  Trash2,
} from 'lucide-vue-next'
import type {
  ColumnConfig,
  ColumnRun,
  CompareTurn,
  ParamAdaptation,
  PublicProviderProfile,
  RunnerEngine,
  StepFilterMode,
  TimelineStep,
} from '../types.js'
import { handleMarkdownActionClick, renderSafeMarkdown } from '../utils/markdown.js'
import ColumnOverrideBox from './ColumnOverrideBox.vue'
import ColumnTurnResponse from './ColumnTurnResponse.vue'

const props = defineProps<{
  column: ColumnConfig
  columnIndex: number
  totalColumns: number
  duplicateModel?: boolean
  blindMode: boolean
  defaultEngine: RunnerEngine
  sessionMemoryEnabled: boolean
  fairnessLocked: boolean
  sharedReasoningEffort?: string
  sessionRunning?: boolean
  providers: PublicProviderProfile[]
  turns: CompareTurn[]
  runsByTurn: Record<string, ColumnRun | undefined>
  stepsByRun: Record<string, TimelineStep[] | undefined>
  stepFilter: StepFilterMode
}>()

const emit = defineEmits<{
  (e: 'update-column', patch: Partial<ColumnConfig>): void
  (e: 'remove-column'): void
  (e: 'abort-run', runId: string): void
  (e: 'retry-run', runId: string): void
  (e: 'scroll', scrollTop: number, scrollHeight: number, clientHeight: number): void
}>()

const scrollBoxRef = ref<HTMLElement | null>(null)
const overrideBoxRef = ref<InstanceType<typeof ColumnOverrideBox> | null>(null)
const overrideBtnRef = ref<HTMLButtonElement | null>(null)
const overrideOpen = ref(false)

const modelOptions = computed(() => {
  const out: Array<{ key: string; providerId: string; modelId: string; label: string }> = []
  for (const p of props.providers) {
    for (const m of p.models) {
      out.push({
        key: `${p.id}::${m.id}`,
        providerId: p.id,
        modelId: m.id,
        label: `${m.name || m.id} · ${p.name}`,
      })
    }
  }
  return out
})

const selectedModelKey = computed(() => `${props.column.providerId}::${props.column.modelId}`)

const currentProvider = computed(() =>
  props.providers.find((p) => p.id === props.column.providerId),
)
const currentModelMeta = computed(() =>
  currentProvider.value?.models.find((m) => m.id === props.column.modelId),
)

const effectiveEngineBadge = computed(() => {
  if (props.fairnessLocked || props.blindMode) return props.defaultEngine
  return props.column.engineOverride || props.defaultEngine
})

const effectiveReasoningBadge = computed(() => {
  if (props.fairnessLocked) {
    return props.sharedReasoningEffort || ''
  }
  if (props.blindMode) {
    return ''
  }
  return props.column.reasoningEffort || props.sharedReasoningEffort || ''
})

const availableReasoningEfforts = computed(() => {
  if (props.blindMode) return []
  if (currentModelMeta.value?.reasoningEfforts !== undefined) {
    return currentModelMeta.value.reasoningEfforts
  }
  if (currentProvider.value?.protocol === 'dsh-builtin') {
    return ['off', 'low', 'high', 'max']
  }
  return ['off', 'low', 'medium', 'high', 'max']
})

watch(
  () => props.blindMode,
  (isBlind) => {
    if (isBlind && overrideOpen.value) {
      flushPendingEdits()
      overrideOpen.value = false
    }
  },
)

const columnLetter = computed(() => String.fromCharCode(65 + props.columnIndex))

const displayColumnName = computed(() => {
  if (props.blindMode) {
    return `盲测候选 ${columnLetter.value}`
  }
  const base = props.column.modelId || props.column.label
  return props.duplicateModel ? `${base} (栏 ${columnLetter.value})` : base
})

const flushPendingEdits = () => {
  overrideBoxRef.value?.flushPendingEdits()
}

const closeOverrideIfOpen = (restoreFocus = true): boolean => {
  if (!overrideOpen.value) return false
  flushPendingEdits()
  overrideOpen.value = false
  if (restoreFocus) {
    overrideBtnRef.value?.focus()
  }
  return true
}

const hasColumnOverride = computed(() =>
  !props.blindMode &&
  !props.fairnessLocked &&
  Boolean(
    props.column.engineOverride ||
      props.column.reasoningEffort ||
      props.column.temperature !== undefined ||
      props.column.memoryEnabledOverride !== undefined ||
      props.column.systemPrompt?.trim(),
  ),
)

const isPointerSelecting = ref(false)
const selectionTick = ref(0)
const frozenStreamHtmlByRun = new Map<string, string>()

const clearPointerSelecting = () => {
  if (isPointerSelecting.value) {
    isPointerSelecting.value = false
    selectionTick.value += 1
  }
}

const onGlobalSelectionChange = () => {
  if (typeof window === 'undefined') return
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed) {
    selectionTick.value += 1
  }
}

onMounted(() => {
  window.addEventListener('pointerup', clearPointerSelecting)
  document.addEventListener('selectionchange', onGlobalSelectionChange)
})

onBeforeUnmount(() => {
  window.removeEventListener('pointerup', clearPointerSelecting)
  document.removeEventListener('selectionchange', onGlobalSelectionChange)
  frozenStreamHtmlByRun.clear()
  flushPendingEdits()
})

const hasActiveSelectionInColumn = (): boolean => {
  if (isPointerSelecting.value) return true
  if (typeof window === 'undefined' || !scrollBoxRef.value) return false
  const sel = window.getSelection()
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false
  return scrollBoxRef.value.contains(sel.anchorNode)
}

const renderRunMarkdown = (run: ColumnRun): string => {
  void selectionTick.value
  if (run.status === 'running' && hasActiveSelectionInColumn()) {
    const frozen = frozenStreamHtmlByRun.get(run.id)
    if (frozen !== undefined) return frozen
  }
  const html = renderSafeMarkdown(run.outputText)
  if (run.status === 'running') {
    frozenStreamHtmlByRun.set(run.id, html)
  } else {
    frozenStreamHtmlByRun.delete(run.id)
  }
  return html
}

const turnEntries = computed(() => {
  return props.turns
    .filter((t) => !t.targetColumnId || t.targetColumnId === props.column.id)
    .map((t) => ({
      turn: t,
      run: props.runsByTurn[t.id],
    }))
})

const latestRun = computed(() => {
  const list = turnEntries.value.map((x) => x.run).filter((r): r is ColumnRun => Boolean(r))
  return list[list.length - 1]
})

const formatAdaptationsTooltip = (list: ParamAdaptation[]): string =>
  list.map((a) => `${a.param}: ${a.requested} → ${a.effective} (${a.reason})`).join('\n')

const onModelChange = (ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value
  const [providerId, ...rest] = val.split('::')
  const modelId = rest.join('::')
  if (providerId && modelId) {
    emit('update-column', { providerId, modelId, externalSessionId: undefined })
  }
}

let programmaticScrollUntil = 0
let lastProgrammaticScrollTop = -1

const onScroll = () => {
  const el = scrollBoxRef.value
  if (!el) return
  if (
    performance.now() < programmaticScrollUntil &&
    Math.abs(el.scrollTop - lastProgrammaticScrollTop) <= 2
  ) {
    return
  }
  emit('scroll', el.scrollTop, el.scrollHeight, el.clientHeight)
}

const setScrollTop = (top: number) => {
  const el = scrollBoxRef.value
  if (el) {
    lastProgrammaticScrollTop = top
    programmaticScrollUntil = performance.now() + 80
    el.scrollTop = top
  }
}

const setScrollRatio = (ratio: number) => {
  const el = scrollBoxRef.value
  if (!el) return
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight)
  if (maxScroll <= 0) {
    lastProgrammaticScrollTop = 0
    programmaticScrollUntil = performance.now() + 80
    el.scrollTop = 0
    return
  }
  const clamped = Math.max(0, Math.min(1, ratio))
  const targetTop = Math.round(clamped * maxScroll)
  lastProgrammaticScrollTop = targetTop
  programmaticScrollUntil = performance.now() + 80
  el.scrollTop = targetTop
}

defineExpose({ setScrollTop, setScrollRatio, flushPendingEdits, closeOverrideIfOpen })

const statusLabel = (status?: ColumnRun['status']) => {
  if (status === 'running') return '运行中'
  if (status === 'queued') return '排队中'
  if (status === 'completed') return '完成'
  if (status === 'failed') return '失败'
  if (status === 'aborted') return '已中止'
  return '待命'
}

const statusBadgeText = computed(() => {
  const run = latestRun.value
  if (!run) return '待命'
  if (run.status === 'running') return '运行中'
  if (run.status === 'queued') return '排队中'
  if (run.status === 'failed') return '失败'
  if (run.status === 'aborted') return '已中止'
  return `${run.metrics.totalTokens} tok · ${(run.metrics.durationMs / 1000).toFixed(1)}s`
})

const statusBadgeClass = computed(() => {
  const s = latestRun.value?.status
  if (s === 'failed') return 'dsh-badge-danger'
  if (s === 'aborted') return 'dsh-badge-warn'
  return ''
})

const statusBadgeTooltip = computed(() => {
  const run = latestRun.value
  const parts = [statusLabel(run?.status), `引擎: ${effectiveEngineBadge.value}`]
  if (effectiveReasoningBadge.value) {
    parts.push(`effort: ${effectiveReasoningBadge.value}`)
  }
  if (run) {
    parts.push(`${run.metrics.totalTokens} tok`, `${(run.metrics.durationMs / 1000).toFixed(2)}s`)
    if (run.metrics.toolCallsTotal > 0) {
      parts.push(`工具 ${run.metrics.toolCallsTotal} 次 (失败 ${run.metrics.toolCallsFailed} 次)`)
    }
    if (run.metrics.structureCheck?.checked) {
      parts.push(run.metrics.structureCheck.valid ? '结构合规 ✓' : '结构违约 ✗')
    }
  }
  return parts.join(' · ')
})
</script>

<template>
  <section class="hc-column" :data-testid="`hc-col-${columnIndex}`">
    <!-- Minimalist 1-Line Sticky Column Header -->
    <div class="hc-col-header">
      <div class="hc-col-top">
        <div class="hc-col-title-wrap">
          <span class="hc-status-dot" :data-status="latestRun?.status ?? 'idle'" />
          <select
            v-if="!blindMode"
            class="dsh-select hc-model-select"
            data-testid="hc-col-model-select"
            :value="selectedModelKey"
            :disabled="latestRun?.status === 'running'"
            @change="onModelChange"
          >
            <option v-for="opt in modelOptions" :key="opt.key" :value="opt.key">
              {{ opt.label }}
            </option>
            <option
              v-if="!modelOptions.some((o) => o.key === selectedModelKey)"
              :value="selectedModelKey"
            >
              {{ column.modelId }} ({{ column.providerId }})
            </option>
          </select>
          <span v-else class="hc-blind-badge dsh-badge" data-testid="hc-col-blind-badge">
            <Cpu :size="12" />
            <span>{{ displayColumnName }}</span>
          </span>
          <span
            v-if="!blindMode && duplicateModel"
            class="dsh-badge hc-col-dup-badge"
            data-testid="hc-col-dup-badge"
          >
            栏 {{ columnLetter }}
          </span>
        </div>

        <div class="hc-col-actions">
          <span
            class="dsh-badge dsh-mono hc-col-status-badge"
            :class="statusBadgeClass"
            data-testid="hc-col-status-badge"
            :data-status="latestRun?.status ?? 'idle'"
            :title="statusBadgeTooltip"
          >
            {{ statusBadgeText }}
          </span>
          <span
            v-if="latestRun?.metrics.paramAdaptations?.length"
            class="dsh-badge dsh-badge-warn hc-adapt-badge"
            data-testid="hc-col-param-adapt-badge"
            :title="formatAdaptationsTooltip(latestRun.metrics.paramAdaptations)"
          >
            <AlertTriangle :size="10" />
            <span>降级 ({{ latestRun.metrics.paramAdaptations.length }})</span>
          </span>
          <button
            v-if="latestRun?.status === 'running'"
            type="button"
            class="dsh-btn dsh-btn-sm dsh-btn-danger hc-col-icon-btn hc-stop-btn"
            data-testid="hc-col-abort"
            title="中止本栏运行"
            aria-label="中止本栏运行"
            @click="emit('abort-run', latestRun.id)"
          >
            <Square :size="12" />
          </button>
          <button
            ref="overrideBtnRef"
            type="button"
            class="dsh-btn dsh-btn-sm hc-col-icon-btn"
            :class="{ 'hc-col-btn-active': !blindMode && (overrideOpen || hasColumnOverride) }"
            data-testid="hc-col-override-btn"
            :aria-expanded="!blindMode && overrideOpen"
            :data-active="!blindMode && overrideOpen"
            :disabled="blindMode"
            :title="
              blindMode
                ? '盲测模式下禁用单栏参数覆写，防止泄露模型能力特征'
                : '单栏参数覆写 (引擎 / System Prompt / 推理强度 / 记忆 A/B)'
            "
            aria-label="单栏参数覆写"
            @click="!blindMode && (overrideOpen = !overrideOpen)"
          >
            <Sliders :size="13" />
          </button>
          <button
            v-if="totalColumns > 1"
            type="button"
            class="dsh-btn dsh-btn-sm hc-col-icon-btn"
            data-testid="hc-col-remove-btn"
            :disabled="latestRun?.status === 'running'"
            title="移除对比栏"
            aria-label="移除对比栏"
            @click="emit('remove-column')"
          >
            <Trash2 :size="13" />
          </button>
        </div>
      </div>

      <!-- Per-Column Override Panel -->
      <ColumnOverrideBox
        v-if="overrideOpen && !blindMode"
        ref="overrideBoxRef"
        :column="column"
        :default-engine="defaultEngine"
        :session-memory-enabled="sessionMemoryEnabled"
        :fairness-locked="fairnessLocked"
        :available-reasoning-efforts="availableReasoningEfforts"
        @update-column="emit('update-column', $event)"
      />
    </div>

    <!-- Scrollable Timeline Stream -->
    <div
      ref="scrollBoxRef"
      class="hc-col-body"
      @pointerdown="isPointerSelecting = true"
      @scroll="onScroll"
      @click="handleMarkdownActionClick"
    >
      <div v-if="!turnEntries.length" class="hc-empty-col">
        <p>在下方输入问题，将在同一 Harness 下并发评测 <strong>{{ displayColumnName }}</strong> 的思考、工具步骤与输出。</p>
        <span class="dsh-badge">{{ effectiveEngineBadge }} · {{ fairnessLocked ? '公平锁开' : '自由参数' }}</span>
      </div>

      <div v-for="entry in turnEntries" :key="entry.turn.id" class="hc-turn-block">
        <!-- User Turn Bubble -->
        <div class="hc-user-msg">
          <div class="hc-msg-meta">
            <span>User · Turn {{ entry.turn.turnIndex }}</span>
            <span class="dsh-mono">{{ new Date(entry.turn.createdAt).toLocaleTimeString() }}</span>
          </div>
          <div class="hc-user-text">{{ entry.turn.prompt }}</div>
          <div v-if="entry.turn.attachments.length" class="hc-att-pills">
            <span v-for="att in entry.turn.attachments" :key="att.id" class="dsh-badge">
              {{ att.name }}
            </span>
          </div>
        </div>

        <!-- Model Response Card -->
        <ColumnTurnResponse
          v-if="entry.run"
          :run="entry.run"
          :display-column-name="displayColumnName"
          :steps="stepsByRun[entry.run.id] ?? []"
          :step-filter="stepFilter"
          :session-running="sessionRunning"
          :rendered-markdown-html="renderRunMarkdown(entry.run)"
          @retry-run="emit('retry-run', $event)"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.hc-column {
  flex: 1 0 340px;
  min-width: min(340px, 100%);
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-canvas);
  color: var(--dsw-alias-text-primary);
  min-height: 0;
}

.hc-column:last-child {
  border-right: none;
}

.hc-col-header {
  flex-shrink: 0;
  padding: 6px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
}

.hc-col-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-height: 28px;
  flex-wrap: nowrap;
}

.hc-col-title-wrap {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1;
  overflow: hidden;
}

.hc-status-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--dsw-alias-text-muted);
}

.hc-status-dot[data-status='running'] {
  background: var(--dsw-alias-info);
  box-shadow: 0 0 0 3px var(--dsw-alias-info-subtle);
}

.hc-status-dot[data-status='completed'] {
  background: var(--dsw-alias-success);
}

.hc-status-dot[data-status='failed'] {
  background: var(--dsw-alias-danger);
}

.hc-model-select {
  flex: 1 1 0;
  width: 0;
  min-width: 68px;
  max-width: 210px;
  height: 26px;
  font-weight: 600;
  font-size: 12px;
  padding: 0 6px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hc-blind-badge {
  font-weight: 600;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hc-col-dup-badge,
.hc-col-status-badge,
.hc-adapt-badge {
  flex-shrink: 0;
  white-space: nowrap;
  padding: 2px 6px;
  font-size: 11px;
}

.hc-col-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.hc-col-icon-btn {
  width: 26px;
  padding: 0;
  border-color: transparent;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
}

.hc-col-icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-hover);
  border-color: var(--dsw-alias-border-subtle);
  color: var(--dsw-alias-text-primary);
}

.hc-col-btn-active {
  background: var(--dsw-alias-bg-active);
  border-color: var(--dsw-alias-border-subtle);
  color: var(--dsw-alias-text-primary);
}

.hc-stop-btn {
  color: var(--dsw-alias-danger);
}

.hc-col-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 14px 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.hc-empty-col {
  margin: auto;
  max-width: 320px;
  text-align: center;
  color: var(--dsw-alias-text-secondary);
  font-size: 12.5px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.hc-empty-col p {
  margin: 0;
}

.hc-turn-block {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-user-msg {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-lg);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
}

.hc-msg-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
  margin-bottom: 5px;
}

.hc-user-text {
  white-space: pre-wrap;
  word-break: break-word;
  color: var(--dsw-alias-text-primary);
}

.hc-att-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 6px;
}
</style>
