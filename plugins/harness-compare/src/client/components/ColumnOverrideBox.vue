<script setup lang="ts">
import { onBeforeUnmount, ref, watch } from 'vue'
import type { ColumnConfig, RunnerEngine } from '../types.js'

const props = defineProps<{
  column: ColumnConfig
  defaultEngine: RunnerEngine
  sessionMemoryEnabled: boolean
  fairnessLocked: boolean
  availableReasoningEfforts: string[]
}>()

const emit = defineEmits<{
  (e: 'update-column', patch: Partial<ColumnConfig>): void
}>()

const draftSystemPrompt = ref(props.column.systemPrompt ?? '')
let lastCommittedSystemPrompt = props.column.systemPrompt ?? ''

watch(
  () => props.column.systemPrompt,
  (val) => {
    const normalized = val ?? ''
    draftSystemPrompt.value = normalized
    lastCommittedSystemPrompt = normalized
  },
)

const flushPendingEdits = () => {
  if (draftSystemPrompt.value !== lastCommittedSystemPrompt) {
    lastCommittedSystemPrompt = draftSystemPrompt.value
    emit('update-column', { systemPrompt: draftSystemPrompt.value })
  }
}

onBeforeUnmount(() => {
  flushPendingEdits()
})

defineExpose({ flushPendingEdits })
</script>

<template>
  <div class="hc-override-box" data-testid="hc-col-override-box">
    <div v-if="fairnessLocked" class="hc-fair-lock-banner">
      已开启「全栏公平锁定」，本轮执行将强制使用「实验控制」里的统一参数（下方单栏覆写暂被忽略）。
    </div>
    <div class="hc-ov-grid">
      <label class="hc-ov-field">
        <span>引擎覆写</span>
        <select
          class="dsh-select hc-ov-ctrl"
          data-testid="hc-ov-engine"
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
          data-testid="hc-ov-effort"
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
          data-testid="hc-ov-memory"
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
          data-testid="hc-ov-temperature"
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
        data-testid="hc-ov-system-prompt"
        rows="2"
        placeholder="留空则使用默认 Harness 系统提示词..."
        @blur="flushPendingEdits"
      />
    </label>
  </div>
</template>

<style scoped>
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
  min-width: 0;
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

.hc-fair-lock-banner {
  padding: 5px 8px;
  margin-bottom: 6px;
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-warn-subtle);
  color: var(--dsw-alias-warn);
  font-size: 11px;
}
</style>
