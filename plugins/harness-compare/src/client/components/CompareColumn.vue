<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Cpu,
  RotateCcw,
  Sliders,
  Square,
  Trash2,
  Wrench,
  XCircle,
} from 'lucide-vue-next'
import { FAILURE_LABELS } from '../types.js'
import type {
  ColumnConfig,
  ColumnRun,
  CompareTurn,
  PublicProviderProfile,
  RunnerEngine,
  StepFilterMode,
  TimelineStep,
} from '../types.js'
import { handleMarkdownActionClick, renderSafeMarkdown } from '../utils/markdown.js'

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
const overrideOpen = ref(false)
const expandedThoughts = ref<Record<string, boolean>>({})
const expandedTools = ref<Record<string, boolean>>({})
const expandedStruct = ref<Record<string, boolean>>({})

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
  if (currentModelMeta.value?.reasoningEfforts !== undefined) {
    return currentModelMeta.value.reasoningEfforts
  }
  if (currentProvider.value?.protocol === 'dsh-builtin') {
    return ['off', 'low', 'high', 'max']
  }
  return ['off', 'low', 'medium', 'high', 'max']
})

const columnLetter = computed(() => String.fromCharCode(65 + props.columnIndex))

const displayColumnName = computed(() => {
  if (props.blindMode) {
    return `盲测候选 ${columnLetter.value}`
  }
  const base = props.column.modelId || props.column.label
  return props.duplicateModel ? `${base} (栏 ${columnLetter.value})` : base
})

const draftSystemPrompt = ref(props.column.systemPrompt ?? '')

watch(
  () => props.column.systemPrompt,
  (val) => {
    draftSystemPrompt.value = val ?? ''
  },
)

const flushPendingEdits = () => {
  if (draftSystemPrompt.value !== (props.column.systemPrompt ?? '')) {
    emit('update-column', { systemPrompt: draftSystemPrompt.value })
  }
}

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
  // Touch selectionTick so collapsing selection re-evaluates during active streaming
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

const onModelChange = (ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value
  const [providerId, ...rest] = val.split('::')
  const modelId = rest.join('::')
  if (providerId && modelId) {
    emit('update-column', { providerId, modelId, externalSessionId: undefined })
  }
}

const toggleThought = (runId: string) => {
  expandedThoughts.value[runId] = !expandedThoughts.value[runId]
}

const toggleTool = (stepId: string) => {
  expandedTools.value[stepId] = !expandedTools.value[stepId]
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

defineExpose({ setScrollTop, setScrollRatio, flushPendingEdits })

const statusLabel = (status?: ColumnRun['status']) => {
  if (status === 'running') return '运行中'
  if (status === 'completed') return '完成'
  if (status === 'failed') return '失败'
  if (status === 'aborted') return '已中止'
  return '待命'
}
</script>

<template>
  <section class="hc-column">
    <!-- Sticky Column Header -->
    <div class="hc-col-header">
      <div class="hc-col-top">
        <div class="hc-col-title-wrap">
          <span class="hc-status-dot" :data-status="latestRun?.status ?? 'idle'" />
          <select
            v-if="!blindMode"
            class="dsh-select hc-model-select"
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
          <span v-else class="hc-blind-badge dsh-badge">
            <Cpu :size="12" />
            {{ displayColumnName }}
          </span>
        </div>

        <div class="hc-col-actions">
          <button
            v-if="latestRun?.status === 'running'"
            class="icon-btn hc-stop-btn"
            title="中止本栏运行"
            @click="emit('abort-run', latestRun.id)"
          >
            <Square :size="12" />
          </button>
          <button
            class="icon-btn"
            :data-active="overrideOpen"
            title="单栏参数覆写 (引擎 / System Prompt / 推理强度 / 记忆 A/B)"
            @click="overrideOpen = !overrideOpen"
          >
            <Sliders :size="13" />
          </button>
          <button
            v-if="totalColumns > 1"
            class="icon-btn"
            :disabled="latestRun?.status === 'running'"
            title="移除对比栏"
            @click="emit('remove-column')"
          >
            <Trash2 :size="13" />
          </button>
        </div>
      </div>

      <!-- Metrics Strip -->
      <div class="hc-col-meta">
        <span v-if="!blindMode && duplicateModel" class="dsh-badge">栏 {{ columnLetter }}</span>
        <span class="dsh-badge">{{ effectiveEngineBadge }}</span>
        <span v-if="effectiveReasoningBadge" class="dsh-badge dsh-mono">
          effort:{{ effectiveReasoningBadge }}
        </span>
        <span class="dsh-badge" :data-status="latestRun?.status">{{ statusLabel(latestRun?.status) }}</span>
        <span v-if="latestRun" class="hc-meta-num dsh-mono">
          {{ latestRun.metrics.totalTokens }} tok · {{ (latestRun.metrics.durationMs / 1000).toFixed(1) }}s
        </span>
        <span
          v-if="latestRun && latestRun.metrics.toolCallsTotal > 0"
          class="dsh-badge"
          :class="
            latestRun.metrics.toolFailureRate > 0 ? 'dsh-badge-danger' : 'dsh-badge-success'
          "
          :title="`工具调用 ${latestRun.metrics.toolCallsTotal} 次，失败 ${latestRun.metrics.toolCallsFailed} 次`"
        >
          <Wrench :size="10" />
          {{ latestRun.metrics.toolCallsTotal }} · 失败 {{ latestRun.metrics.toolFailureRate }}%
        </span>
        <span
          v-if="latestRun?.metrics.structureCheck?.checked"
          class="dsh-badge"
          :class="
            latestRun.metrics.structureCheck.valid ? 'dsh-badge-success' : 'dsh-badge-danger'
          "
          :title="latestRun.metrics.structureCheck.errors.join('; ') || '结构化输出校验通过'"
        >
          {{ latestRun.metrics.structureCheck.valid ? '结构合规 ✓' : '结构违约 ✗' }}
        </span>
      </div>

      <!-- Per-Column Override Panel -->
      <div v-if="overrideOpen" class="hc-override-box">
        <div v-if="fairnessLocked" class="hc-fair-lock-banner">
          已开启「全栏公平锁定」，本轮执行将强制使用「实验控制」里的统一参数（下方单栏覆写暂被忽略）。
        </div>
        <div class="hc-ov-grid">
          <label class="hc-ov-field">
            <span>引擎覆写</span>
            <select
              class="dsh-select hc-ov-ctrl"
              :value="column.engineOverride ?? ''"
              @change="
                emit('update-column', {
                  engineOverride: (($event.target as HTMLSelectElement).value || undefined) as
                    | RunnerEngine
                    | undefined,
                  externalSessionId: undefined,
                })
              "
            >
              <option value="">跟随全局 ({{ defaultEngine }})</option>
              <option value="dsh-headless">dsh-headless</option>
              <option value="api-harness">api-harness</option>
            </select>
          </label>

          <label class="hc-ov-field">
            <span>Reasoning Effort</span>
            <select
              class="dsh-select hc-ov-ctrl"
              :value="column.reasoningEffort ?? ''"
              @change="
                emit('update-column', {
                  reasoningEffort: ($event.target as HTMLSelectElement).value || undefined,
                })
              "
            >
              <option value="">默认</option>
              <option
                v-for="eff in availableReasoningEfforts"
                :key="eff"
                :value="eff"
              >
                {{ eff }}
              </option>
            </select>
          </label>

          <label class="hc-ov-field">
            <span>记忆 A/B 覆写</span>
            <select
              class="dsh-select hc-ov-ctrl"
              :value="
                column.memoryEnabledOverride === undefined
                  ? ''
                  : column.memoryEnabledOverride
                    ? 'on'
                    : 'off'
              "
              @change="
                emit('update-column', {
                  memoryEnabledOverride:
                    ($event.target as HTMLSelectElement).value === ''
                      ? undefined
                      : ($event.target as HTMLSelectElement).value === 'on',
                })
              "
            >
              <option value="">跟随全局 ({{ sessionMemoryEnabled ? '开' : '关' }})</option>
              <option value="on">强制开启记忆</option>
              <option value="off">强制关闭记忆</option>
            </select>
          </label>

          <label class="hc-ov-field">
            <span>Temperature</span>
            <input
              class="dsh-input hc-ov-ctrl"
              type="number"
              step="0.1"
              min="0"
              max="2"
              placeholder="默认"
              :value="column.temperature ?? ''"
              @change="
                emit('update-column', {
                  temperature: ($event.target as HTMLInputElement).value
                    ? Number(($event.target as HTMLInputElement).value)
                    : undefined,
                })
              "
            />
          </label>
        </div>

        <label class="hc-ov-field" style="margin-top: 6px">
          <span>System Prompt 覆写</span>
          <textarea
            v-model="draftSystemPrompt"
            class="dsh-textarea hc-ov-sys"
            rows="2"
            placeholder="留空则使用默认 Harness 系统提示词..."
            @blur="flushPendingEdits"
          />
        </label>
      </div>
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
        <div v-if="entry.run" class="hc-model-resp">
          <div class="hc-msg-meta">
            <span>{{ displayColumnName }}</span>
            <span class="dsh-mono">
              {{ entry.run.metrics.ttftMs != null ? `TTFT ${entry.run.metrics.ttftMs}ms · ` : '' }}
              {{ (entry.run.metrics.durationMs / 1000).toFixed(2) }}s
            </span>
          </div>

          <!-- Thoughts Collapsible -->
          <div
            v-if="stepFilter === 'all' && entry.run.thinkingText"
            class="hc-thoughts-box"
          >
            <button class="hc-thoughts-toggle" @click="toggleThought(entry.run.id)">
              <ChevronDown v-if="expandedThoughts[entry.run.id]" :size="13" />
              <ChevronRight v-else :size="13" />
              <span>Thoughts ({{ entry.run.thinkingText.length }} chars)</span>
            </button>
            <pre v-if="expandedThoughts[entry.run.id]" class="hc-thoughts-content dsh-mono">{{
              entry.run.thinkingText
            }}</pre>
          </div>

          <!-- Tool Call Steps -->
          <div
            v-if="stepFilter !== 'output-only'"
            class="hc-steps-list"
          >
            <div
              v-for="step in (stepsByRun[entry.run.id] ?? []).filter(
                (s) => s.kind === 'tool_call',
              )"
              :key="step.id"
              class="hc-tool-card"
              :data-ok="step.ok"
            >
              <button class="hc-tool-head" @click="toggleTool(step.id)">
                <div class="hc-tool-head-left">
                  <CheckCircle2 v-if="step.ok" :size="13" class="hc-ic-ok" />
                  <XCircle v-else :size="13" class="hc-ic-err" />
                  <span class="dsh-mono hc-tool-name">{{ step.toolName || 'tool' }}</span>
                  <span v-if="!step.ok" class="dsh-badge dsh-badge-danger">
                    {{ FAILURE_LABELS[step.failureCategory] || step.failureCategory }}
                  </span>
                </div>
                <div class="hc-tool-head-right dsh-mono">
                  <Clock :size="11" />
                  <span>{{ step.durationMs }}ms</span>
                  <ChevronDown v-if="expandedTools[step.id]" :size="12" />
                  <ChevronRight v-else :size="12" />
                </div>
              </button>

              <div v-if="expandedTools[step.id]" class="hc-tool-detail">
                <div v-if="step.argsJson" class="hc-tool-section">
                  <div class="hc-tool-sec-label">Arguments</div>
                  <pre class="dsh-mono hc-tool-pre">{{ step.argsJson }}</pre>
                </div>
                <div v-if="step.resultText" class="hc-tool-section">
                  <div class="hc-tool-sec-label">{{ step.ok ? 'Result' : 'Error / Output' }}</div>
                  <pre class="dsh-mono hc-tool-pre">{{ step.resultText }}</pre>
                </div>
              </div>
            </div>
          </div>

          <!-- Output Markdown -->
          <div
            v-if="entry.run.outputText"
            class="hc-md-body"
            v-html="renderRunMarkdown(entry.run)"
          />

          <!-- Structure Check Card -->
          <div
            v-if="entry.run.metrics.structureCheck?.checked"
            class="hc-struct-box"
            :data-valid="entry.run.metrics.structureCheck.valid"
          >
            <button
              class="hc-struct-head"
              @click="expandedStruct[entry.run.id] = !expandedStruct[entry.run.id]"
            >
              <span>
                {{
                  entry.run.metrics.structureCheck.valid
                    ? `结构合规 ✓ (${entry.run.metrics.structureCheck.mode})`
                    : `结构违约 ✗ (${entry.run.metrics.structureCheck.errors.length} 项错误)`
                }}
              </span>
              <ChevronDown v-if="expandedStruct[entry.run.id]" :size="12" />
              <ChevronRight v-else :size="12" />
            </button>
            <div v-if="expandedStruct[entry.run.id]" class="hc-struct-detail">
              <div
                v-for="(err, ei) in entry.run.metrics.structureCheck.errors"
                :key="ei"
                class="hc-struct-err dsh-mono"
              >
                • {{ err }}
              </div>
              <pre
                v-if="entry.run.metrics.structureCheck.parsedPreview"
                class="hc-tool-pre dsh-mono"
              >{{ entry.run.metrics.structureCheck.parsedPreview }}</pre>
            </div>
          </div>

          <!-- Streaming Indicator -->
          <div v-if="entry.run.status === 'running'" class="hc-streaming-hint">
            <span class="hc-pulse" />
            <span>正在同构执行与流式生成...</span>
          </div>

          <!-- Error Banner -->
          <div v-if="entry.run.errorText" class="hc-error-card">
            <div class="hc-error-head">
              <AlertTriangle :size="14" />
              <span>{{ entry.run.status === 'aborted' ? '已中止' : '执行失败' }}</span>
            </div>
            <div class="hc-error-msg dsh-mono">{{ entry.run.errorText }}</div>
            <button
              class="dsh-btn dsh-btn-sm"
              style="margin-top: 6px"
              :disabled="Boolean(sessionRunning || entry.run.status === 'running')"
              @click="emit('retry-run', entry.run.id)"
            >
              <RotateCcw :size="12" />
              <span>重试本栏</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hc-column {
  flex: 1 1 0;
  min-width: 280px;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-canvas);
  min-height: 0;
}

.hc-column:last-child {
  border-right: none;
}

.hc-col-header {
  position: sticky;
  top: 0;
  z-index: 4;
  padding: 8px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
}

.hc-col-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.hc-col-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
  flex: 1;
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
  height: 28px;
  font-weight: 600;
  font-size: 12.5px;
  padding: 0 8px;
}

.hc-blind-badge {
  font-weight: 600;
}

.hc-col-actions {
  display: flex;
  align-items: center;
  gap: 4px;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid transparent;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
}

.icon-btn:hover:not(:disabled) {
  background: var(--dsw-alias-bg-hover);
  color: var(--dsw-alias-text-primary);
}

.icon-btn[data-active='true'] {
  background: var(--dsw-alias-bg-active);
  border-color: var(--dsw-alias-border-subtle);
}

.hc-stop-btn {
  color: var(--dsw-alias-danger);
}

.hc-col-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 6px;
  flex-wrap: wrap;
}

.hc-meta-num {
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
}

.hc-override-box {
  margin-top: 8px;
  padding: 8px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
}

.hc-ov-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.hc-ov-field {
  display: flex;
  flex-direction: column;
  gap: 3px;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
}

.hc-ov-ctrl {
  height: 25px;
  padding: 2px 6px;
  font-size: 11.5px;
}

.hc-ov-sys {
  font-size: 11.5px;
  padding: 4px 6px;
}

.hc-col-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 14px 14px 120px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.hc-empty-col {
  margin: auto;
  max-width: 340px;
  text-align: center;
  color: var(--dsw-alias-text-muted);
  font-size: 12.5px;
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
  background: var(--dsw-alias-bg-surface);
}

.hc-msg-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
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

.hc-model-resp {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hc-thoughts-box {
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-elevated);
  overflow: hidden;
}

.hc-thoughts-toggle {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  text-align: left;
}

.hc-thoughts-toggle:hover {
  background: var(--dsw-alias-bg-hover);
}

.hc-thoughts-content {
  margin: 0;
  padding: 8px 10px;
  border-top: 1px solid var(--dsw-alias-border-subtle);
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 240px;
  overflow-y: auto;
  font-size: 11.5px;
  color: var(--dsw-alias-text-secondary);
}

.hc-steps-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hc-tool-card {
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-surface);
  overflow: hidden;
}

.hc-tool-card[data-ok='false'] {
  border-color: var(--dsw-alias-danger);
}

.hc-tool-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border: none;
  background: transparent;
  cursor: pointer;
  text-align: left;
}

.hc-tool-head:hover {
  background: var(--dsw-alias-bg-hover);
}

.hc-tool-head-left,
.hc-tool-head-right {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.hc-tool-head-right {
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
  flex-shrink: 0;
}

.hc-tool-name {
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
}

.hc-ic-ok {
  color: var(--dsw-alias-success);
  flex-shrink: 0;
}

.hc-ic-err {
  color: var(--dsw-alias-danger);
  flex-shrink: 0;
}

.hc-tool-detail {
  border-top: 1px solid var(--dsw-alias-border-subtle);
  padding: 8px 10px;
  background: var(--dsw-alias-bg-terminal);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hc-tool-sec-label {
  font-size: 10.5px;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--dsw-alias-text-muted);
  margin-bottom: 2px;
}

.hc-tool-pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 180px;
  overflow-y: auto;
  color: var(--dsw-alias-text-terminal);
}

.hc-streaming-hint {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--dsw-alias-text-muted);
}

.hc-pulse {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--dsw-alias-info);
  animation: hcPulse 1.1s infinite ease-in-out;
}

@keyframes hcPulse {
  0%,
  100% {
    opacity: 0.35;
  }
  50% {
    opacity: 1;
  }
}

.hc-error-card {
  padding: 10px 12px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-danger);
  background: var(--dsw-alias-danger-subtle);
}

.hc-error-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-weight: 600;
  color: var(--dsw-alias-danger);
  margin-bottom: 4px;
}

.hc-error-msg {
  font-size: 11.5px;
  color: var(--dsw-alias-text-primary);
  white-space: pre-wrap;
  word-break: break-word;
}

/* Markdown rendered content */
.hc-md-body {
  color: var(--dsw-alias-text-primary);
  word-break: break-word;
  line-height: 1.6;
}

.hc-md-body :deep(.hc-md-h) {
  margin: 10px 0 4px;
  font-weight: 600;
}

.hc-md-body :deep(.hc-md-p) {
  margin: 4px 0;
}

.hc-md-body :deep(.hc-md-list) {
  margin: 4px 0;
  padding-left: 18px;
}

.hc-md-body :deep(.hc-md-quote) {
  margin: 6px 0;
  padding: 4px 10px;
  border-left: 2px solid var(--dsw-alias-border-strong);
  color: var(--dsw-alias-text-secondary);
}

.hc-md-body :deep(.hc-inline-code) {
  font-family: var(--dsw-font-mono);
  font-size: 11.5px;
  padding: 1px 4px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-bg-elevated);
  border: 1px solid var(--dsw-alias-border-subtle);
}

.hc-md-body :deep(.hc-code-block) {
  margin: 8px 0;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-terminal);
  overflow: hidden;
}

.hc-md-body :deep(.hc-code-block[data-collapsed='true'] .hc-code-pre) {
  display: none;
}

.hc-md-body :deep(.hc-code-head) {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 10px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
}

.hc-md-body :deep(.hc-code-actions) {
  display: flex;
  gap: 6px;
}

.hc-md-body :deep(.hc-code-btn) {
  border: none;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
  font-size: 11px;
  padding: 1px 4px;
}

.hc-md-body :deep(.hc-code-btn:hover) {
  color: var(--dsw-alias-text-primary);
}

.hc-md-body :deep(.hc-code-pre) {
  margin: 0;
  padding: 10px;
  overflow-x: auto;
  font-family: var(--dsw-font-mono);
  font-size: var(--dsw-code-font-size);
  color: var(--dsw-alias-text-terminal);
}

.hc-md-body :deep(.hc-table-wrap) {
  overflow-x: auto;
  margin: 8px 0;
}

.hc-md-body :deep(.hc-md-table) {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.hc-md-body :deep(.hc-md-table th),
.hc-md-body :deep(.hc-md-table td) {
  padding: 5px 8px;
  border: 1px solid var(--dsw-alias-border-subtle);
  text-align: left;
}

.hc-md-body :deep(.hc-md-table th) {
  background: var(--dsw-alias-bg-elevated);
}

.hc-fair-lock-banner {
  padding: 5px 8px;
  margin-bottom: 6px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-warn-subtle);
  color: var(--dsw-alias-warn);
  font-size: 11px;
}

.hc-struct-box {
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-elevated);
  overflow: hidden;
}

.hc-struct-box[data-valid='false'] {
  border-color: var(--dsw-alias-danger);
}

.hc-struct-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px 9px;
  border: none;
  background: transparent;
  font-size: 11.5px;
  font-weight: 600;
  cursor: pointer;
  color: var(--dsw-alias-text-secondary);
}

.hc-struct-box[data-valid='true'] .hc-struct-head {
  color: var(--dsw-alias-success);
}

.hc-struct-box[data-valid='false'] .hc-struct-head {
  color: var(--dsw-alias-danger);
}

.hc-struct-detail {
  padding: 6px 9px;
  border-top: 1px solid var(--dsw-alias-border-subtle);
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.hc-struct-err {
  font-size: 11px;
  color: var(--dsw-alias-danger);
}
</style>
