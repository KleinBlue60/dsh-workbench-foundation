<script setup lang="ts">
import { computed, ref } from 'vue'
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  Loader2,
  RotateCcw,
  XCircle,
} from 'lucide-vue-next'
import { FAILURE_LABELS, type ColumnRun, type ParamAdaptation, type StepFilterMode, type TimelineStep } from '../types.js'

const props = defineProps<{
  run: ColumnRun
  displayColumnName: string
  steps: TimelineStep[]
  stepFilter: StepFilterMode
  sessionRunning?: boolean
  renderedMarkdownHtml: string
}>()

const emit = defineEmits<{
  (e: 'retry-run', runId: string): void
}>()

const expandedThought = ref(false)
const capsuleExpanded = ref(false)
const expandedStruct = ref(false)

const toolSteps = computed(() => props.steps.filter((s) => s.kind === 'tool_call'))

const toolSummary = computed(() => {
  const list = toolSteps.value
  if (!list.length) return null
  const totalMs = list.reduce((sum, s) => sum + (s.durationMs || 0), 0)
  const failedCount = list.filter((s) => !s.ok).length
  const last = list[list.length - 1]
  const isInFlight =
    props.run.status === 'running' &&
    last != null &&
    last.resultText === undefined &&
    last.durationMs === 0
  const durText =
    totalMs > 0 && totalMs < 1000 ? `${totalMs}ms` : `${(totalMs / 1000).toFixed(1)}s`
  const text = isInFlight
    ? `正在调用工具 ${last.toolName || 'tool'} (第 ${list.length} 步)`
    : failedCount > 0
      ? `已完成 ${list.length} 步工具调用（${failedCount} 步失败）· ${durText}`
      : `已完成 ${list.length} 步工具调用 · ${durText}`
  return {
    total: list.length,
    failedCount,
    isInFlight,
    text,
  }
})

const PARAM_LABELS: Record<ParamAdaptation['param'], string> = {
  temperature: 'Temperature',
  reasoningEffort: 'Reasoning Effort',
  structuredOutput: '结构化输出',
}

const ACTION_LABELS: Record<ParamAdaptation['action'], string> = {
  dropped: '已移除',
  mapped: '已改写',
  downgraded: '已降级',
}
</script>

<template>
  <div class="hc-model-resp">
    <div class="hc-msg-meta">
      <span>{{ displayColumnName }}</span>
      <span class="dsh-mono">
        {{ run.metrics.ttftMs != null ? `TTFT ${run.metrics.ttftMs}ms · ` : '' }}
        {{ (run.metrics.durationMs / 1000).toFixed(2) }}s
      </span>
    </div>

    <!-- Thoughts Collapsible -->
    <div
      v-if="stepFilter === 'all' && run.thinkingText"
      class="hc-thoughts-box"
    >
      <button
        type="button"
        class="hc-thoughts-toggle"
        :aria-expanded="expandedThought"
        @click="expandedThought = !expandedThought"
      >
        <ChevronDown v-if="expandedThought" :size="13" />
        <ChevronRight v-else :size="13" />
        <span>Thoughts ({{ run.thinkingText.length }} chars)</span>
      </button>
      <pre v-if="expandedThought" class="hc-thoughts-content dsh-mono">{{
        run.thinkingText
      }}</pre>
    </div>

    <!-- Collapsible Tool Call Summary Capsule -->
    <div
      v-if="stepFilter !== 'output-only' && toolSummary"
      class="hc-tool-capsule"
      data-testid="hc-tool-capsule"
      :data-expanded="capsuleExpanded"
      :data-has-error="toolSummary.failedCount > 0"
    >
      <button
        type="button"
        class="hc-tool-capsule-head"
        data-testid="hc-tool-capsule-toggle"
        :aria-expanded="capsuleExpanded"
        @click="capsuleExpanded = !capsuleExpanded"
      >
        <span class="hc-tool-capsule-left">
          <Loader2 v-if="toolSummary.isInFlight" :size="12" class="hc-ic-spin" />
          <XCircle v-else-if="toolSummary.failedCount > 0" :size="12" class="hc-ic-err" />
          <CheckCircle2 v-else :size="12" class="hc-ic-ok" />
          <span class="hc-tool-capsule-summary">{{ toolSummary.text }}</span>
        </span>
        <span class="hc-tool-capsule-right">
          <span>{{ capsuleExpanded ? '收起详情' : '展开详情' }}</span>
          <ChevronDown v-if="capsuleExpanded" :size="12" />
          <ChevronRight v-else :size="12" />
        </span>
      </button>

      <div
        v-if="capsuleExpanded"
        class="hc-tool-capsule-body"
        data-testid="hc-tool-capsule-body"
      >
        <div
          v-for="step in toolSteps"
          :key="step.id"
          class="hc-tool-step-item"
          :data-ok="step.ok"
        >
          <div class="hc-tool-step-head">
            <div class="hc-tool-head-left">
              <CheckCircle2 v-if="step.ok" :size="12" class="hc-ic-ok" />
              <XCircle v-else :size="12" class="hc-ic-err" />
              <span class="dsh-mono hc-tool-name">{{ step.toolName || 'tool' }}</span>
              <span v-if="!step.ok" class="dsh-badge dsh-badge-danger">
                {{ FAILURE_LABELS[step.failureCategory] || step.failureCategory }}
              </span>
            </div>
            <div class="hc-tool-head-right dsh-mono">
              <Clock :size="11" />
              <span>{{ step.durationMs }}ms</span>
            </div>
          </div>

          <div v-if="step.argsJson || step.resultText" class="hc-tool-detail">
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
    </div>

    <!-- Output Markdown -->
    <div
      v-if="run.outputText"
      class="hc-md-body"
      v-html="renderedMarkdownHtml"
    />

    <!-- Structure Check Card -->
    <div
      v-if="run.metrics.structureCheck?.checked"
      class="hc-struct-box"
      :data-valid="run.metrics.structureCheck.valid"
    >
      <button
        class="hc-struct-head"
        @click="expandedStruct = !expandedStruct"
      >
        <span>
          {{
            run.metrics.structureCheck.valid
              ? `结构合规 ✓ (${run.metrics.structureCheck.mode})`
              : `结构违约 ✗ (${run.metrics.structureCheck.errors.length} 项错误)`
          }}
        </span>
        <ChevronDown v-if="expandedStruct" :size="12" />
        <ChevronRight v-else :size="12" />
      </button>
      <div v-if="expandedStruct" class="hc-struct-detail">
        <div
          v-for="(err, ei) in run.metrics.structureCheck.errors"
          :key="ei"
          class="hc-struct-err dsh-mono"
        >
          • {{ err }}
        </div>
        <pre
          v-if="run.metrics.structureCheck.parsedPreview"
          class="hc-tool-pre dsh-mono"
        >{{ run.metrics.structureCheck.parsedPreview }}</pre>
      </div>
    </div>

    <!-- Parameter Adaptation / Degradation Disclosure (RT-06) -->
    <div
      v-if="run.metrics.paramAdaptations?.length"
      class="hc-adapt-box"
      data-testid="hc-run-param-adapt-box"
    >
      <div class="hc-adapt-head">
        <AlertTriangle :size="12" />
        <span>公平参数改写 / 降级披露 ({{ run.metrics.paramAdaptations.length }})</span>
      </div>
      <div
        v-for="(ad, ai) in run.metrics.paramAdaptations"
        :key="ai"
        class="hc-adapt-item"
      >
        <div class="hc-adapt-item-top">
          <span class="dsh-badge dsh-badge-warn">{{ PARAM_LABELS[ad.param] }} · {{ ACTION_LABELS[ad.action] }}</span>
          <span class="dsh-mono hc-adapt-diff">{{ ad.requested }} → {{ ad.effective }}</span>
        </div>
        <div class="hc-adapt-reason">{{ ad.reason }}</div>
      </div>
    </div>

    <!-- Streaming Indicator -->
    <div v-if="run.status === 'running'" class="hc-streaming-hint" data-testid="hc-streaming-hint">
      <span class="hc-pulse" />
      <span>正在同构执行与流式生成...</span>
    </div>

    <!-- Error Banner -->
    <div v-if="run.errorText || run.status === 'failed' || run.status === 'aborted'" class="hc-error-card">
      <div class="hc-error-head">
        <AlertTriangle :size="14" />
        <span>{{ run.status === 'aborted' ? '已中止' : '执行失败' }}</span>
      </div>
      <div v-if="run.errorText" class="hc-error-msg dsh-mono">{{ run.errorText }}</div>
      <button
        type="button"
        class="dsh-btn dsh-btn-sm"
        data-testid="hc-col-retry"
        style="margin-top: 6px"
        :disabled="Boolean(sessionRunning || run.status === 'running')"
        @click="emit('retry-run', run.id)"
      >
        <RotateCcw :size="12" />
        <span>重试本栏</span>
      </button>
    </div>
    <div v-else-if="run.status === 'completed'" class="hc-turn-foot">
      <button
        type="button"
        class="dsh-btn dsh-btn-sm hc-retry-btn"
        data-testid="hc-col-retry"
        :disabled="Boolean(sessionRunning)"
        title="重新生成本栏此轮回答"
        @click="emit('retry-run', run.id)"
      >
        <RotateCcw :size="11" />
        <span>重试</span>
      </button>
    </div>
  </div>
</template>

<style scoped>
.hc-msg-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
  margin-bottom: 5px;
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

.hc-tool-capsule {
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-elevated);
  overflow: hidden;
}

.hc-tool-capsule[data-has-error='true'] {
  border-color: var(--dsw-alias-danger);
}

.hc-tool-capsule-head {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  font-size: 11.5px;
  cursor: pointer;
  text-align: left;
}

.hc-tool-capsule-head:hover {
  background: var(--dsw-alias-bg-hover);
  color: var(--dsw-alias-text-primary);
}

.hc-tool-capsule-left,
.hc-tool-capsule-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.hc-tool-capsule-left {
  min-width: 0;
  flex: 1;
}

.hc-tool-capsule-summary {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hc-tool-capsule-right {
  flex-shrink: 0;
  white-space: nowrap;
  font-size: 11px;
}

.hc-tool-capsule-body {
  border-top: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  display: flex;
  flex-direction: column;
}

.hc-tool-step-item {
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
}

.hc-tool-step-item:last-child {
  border-bottom: none;
}

.hc-tool-step-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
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
  color: var(--dsw-alias-text-secondary);
  flex-shrink: 0;
}

.hc-tool-name {
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.hc-ic-ok {
  color: var(--dsw-alias-success);
  flex-shrink: 0;
}

.hc-ic-err {
  color: var(--dsw-alias-danger);
  flex-shrink: 0;
}

.hc-ic-spin {
  color: var(--dsw-alias-info);
  flex-shrink: 0;
  animation: hcSpin 1s linear infinite;
}

@keyframes hcSpin {
  to {
    transform: rotate(360deg);
  }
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
  color: var(--dsw-alias-text-secondary);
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
  color: var(--dsw-alias-text-secondary);
}

.hc-turn-foot {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
}

.hc-retry-btn {
  height: 22px;
  padding: 0 7px;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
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
  color: var(--dsw-alias-text-secondary);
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

.hc-adapt-box {
  border: 1px solid var(--dsw-alias-warn);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-warn-subtle);
  padding: 7px 9px;
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.hc-adapt-head {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-warn);
}

.hc-adapt-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 11px;
}

.hc-adapt-item-top {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.hc-adapt-diff {
  color: var(--dsw-alias-text-primary);
  font-size: 11px;
}

.hc-adapt-reason {
  color: var(--dsw-alias-text-secondary);
  line-height: 1.4;
}
</style>
