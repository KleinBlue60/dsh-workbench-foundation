<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { FileJson, Lock, Scale, Wrench, X } from 'lucide-vue-next'
import {
  STRUCTURED_OUTPUT_PRESETS,
  type ExperimentConfig,
  type StructuredOutputMode,
  type ToolLayerConfig,
} from '../types.js'

const props = defineProps<{
  experiment: ExperimentConfig
  isRunning: boolean
}>()

const emit = defineEmits<{
  (e: 'update:experiment', next: ExperimentConfig): void
  (e: 'close'): void
}>()

const TOOL_GROUPS: Array<{ key: keyof Omit<ToolLayerConfig, 'enabled'>; label: string; tip: string }> = [
  { key: 'fs', label: '文件读写 fs', tip: '读取/列目录/编辑文件 (tool-fs)' },
  { key: 'search', label: '代码搜索 search', tip: 'Glob / Grep 文本检索 (tool-fs-search)' },
  { key: 'shell', label: '终端执行 shell', tip: 'PowerShell / Bash 命令执行' },
  { key: 'web', label: '联网检索 web', tip: 'Web Search 与网页抓取' },
  { key: 'subagent', label: '子代理 subagent', tip: '子代理派生与 Workflow 编排' },
  { key: 'planning', label: '规划 todo/skill', tip: 'Todo / Goal / Skill 工具' },
  { key: 'mcp', label: 'MCP / 记忆', tip: 'MCP 资源与 lan-memory 检索工具' },
]

const draftJsonSchema = ref(props.experiment.structuredOutput.jsonSchema)
const draftMarkdownTemplate = ref(props.experiment.structuredOutput.markdownTemplate)
const draftSharedSystemPrompt = ref(props.experiment.fairness.sharedSystemPrompt)

// Tracks the latest emitted ExperimentConfig within the same tick before Vue flushes props back down,
// preventing rapid button clicks + immediate flushPendingEdits() from cloning stale props.experiment.
let latestEmittedExperiment: ExperimentConfig | null = null

const emitExperiment = (next: ExperimentConfig) => {
  latestEmittedExperiment = next
  emit('update:experiment', next)
}

watch(
  () => props.experiment,
  () => {
    latestEmittedExperiment = null
  },
)

watch(
  () => props.experiment.structuredOutput.jsonSchema,
  (val) => {
    draftJsonSchema.value = val
  },
)

watch(
  () => props.experiment.structuredOutput.markdownTemplate,
  (val) => {
    draftMarkdownTemplate.value = val
  },
)

watch(
  () => props.experiment.fairness.sharedSystemPrompt,
  (val) => {
    draftSharedSystemPrompt.value = val
  },
)

const buildBaseWithDrafts = (opts?: {
  ignoreJsonSchemaDraft?: boolean
  ignoreMarkdownDraft?: boolean
  ignoreSharedSysDraft?: boolean
}): { next: ExperimentConfig; changed: boolean } => {
  const base = latestEmittedExperiment ?? props.experiment
  const next: ExperimentConfig = JSON.parse(JSON.stringify(base))
  let changed = false

  if (
    !opts?.ignoreJsonSchemaDraft &&
    draftJsonSchema.value !== base.structuredOutput.jsonSchema
  ) {
    const activePreset = STRUCTURED_OUTPUT_PRESETS.find(
      (p) => p.id === next.structuredOutput.presetId,
    )
    next.structuredOutput.jsonSchema = draftJsonSchema.value
    if (!activePreset || activePreset.jsonSchema !== draftJsonSchema.value) {
      next.structuredOutput.presetId = 'custom'
    }
    changed = true
  }

  if (
    !opts?.ignoreMarkdownDraft &&
    draftMarkdownTemplate.value !== base.structuredOutput.markdownTemplate
  ) {
    const activePreset = STRUCTURED_OUTPUT_PRESETS.find(
      (p) => p.id === next.structuredOutput.presetId,
    )
    next.structuredOutput.markdownTemplate = draftMarkdownTemplate.value
    if (!activePreset || activePreset.markdownTemplate !== draftMarkdownTemplate.value) {
      next.structuredOutput.presetId = 'custom'
    }
    changed = true
  }

  if (
    !opts?.ignoreSharedSysDraft &&
    draftSharedSystemPrompt.value !== base.fairness.sharedSystemPrompt
  ) {
    next.fairness.sharedSystemPrompt = draftSharedSystemPrompt.value
    changed = true
  }

  return { next, changed }
}

const flushPendingEdits = (): boolean => {
  const { next, changed } = buildBaseWithDrafts()
  if (changed) {
    emitExperiment(next)
  }
  return changed
}

onBeforeUnmount(() => {
  flushPendingEdits()
})

defineExpose({ flushPendingEdits })

const handleClose = () => {
  flushPendingEdits()
  emit('close')
}

const patchTools = (patch: Partial<ToolLayerConfig>) => {
  const { next } = buildBaseWithDrafts()
  next.tools = { ...next.tools, ...patch }
  emitExperiment(next)
}

const applyToolPreset = (preset: 'none' | 'readonly-explore' | 'full') => {
  const { next } = buildBaseWithDrafts()
  if (preset === 'none') {
    next.tools = {
      enabled: false,
      fs: false,
      search: false,
      shell: false,
      web: false,
      subagent: false,
      planning: false,
      mcp: false,
    }
  } else if (preset === 'readonly-explore') {
    next.tools = {
      enabled: true,
      fs: true,
      search: true,
      shell: false,
      web: false,
      subagent: false,
      planning: false,
      mcp: true,
    }
  } else {
    next.tools = {
      enabled: true,
      fs: true,
      search: true,
      shell: true,
      web: true,
      subagent: true,
      planning: true,
      mcp: true,
    }
  }
  emitExperiment(next)
}

const patchStructured = (patch: Partial<ExperimentConfig['structuredOutput']>) => {
  const { next } = buildBaseWithDrafts({
    ignoreJsonSchemaDraft: 'jsonSchema' in patch,
    ignoreMarkdownDraft: 'markdownTemplate' in patch,
  })
  next.structuredOutput = { ...next.structuredOutput, ...patch }
  draftJsonSchema.value = next.structuredOutput.jsonSchema
  draftMarkdownTemplate.value = next.structuredOutput.markdownTemplate
  emitExperiment(next)
}

const onPresetSelect = (ev: Event) => {
  const id = (ev.target as HTMLSelectElement).value
  const preset = STRUCTURED_OUTPUT_PRESETS.find((p) => p.id === id)
  if (!preset) {
    const base = latestEmittedExperiment ?? props.experiment
    if (base.structuredOutput.presetId !== 'custom') {
      patchStructured({ presetId: 'custom' })
    }
    return
  }
  patchStructured({
    presetId: preset.id,
    mode: preset.mode,
    jsonSchema: preset.jsonSchema,
    markdownTemplate: preset.markdownTemplate,
  })
}

const patchFairness = (patch: Partial<ExperimentConfig['fairness']>) => {
  const { next } = buildBaseWithDrafts({
    ignoreSharedSysDraft: 'sharedSystemPrompt' in patch,
  })
  next.fairness = { ...next.fairness, ...patch }
  draftSharedSystemPrompt.value = next.fairness.sharedSystemPrompt
  emitExperiment(next)
}

const enabledGroupsCount = computed(() =>
  TOOL_GROUPS.filter((g) => props.experiment.tools[g.key]).length,
)
</script>

<template>
  <section class="hc-exp-panel">
    <div class="hc-exp-head">
      <div class="hc-exp-title">
        <Scale :size="14" />
        <span>实验公平性与控制变量面板</span>
        <span class="dsh-badge">即时同步会话</span>
      </div>
      <button class="icon-btn" title="收起控制面板" @click="handleClose">
        <X :size="14" />
      </button>
    </div>

    <div class="hc-exp-grid">
      <!-- 1. Tool Layer Controls -->
      <div class="hc-exp-card">
        <div class="hc-card-head">
          <div class="hc-card-title">
            <Wrench :size="13" />
            <span>工具层开关</span>
            <span class="dsh-badge">
              {{ experiment.tools.enabled ? `${enabledGroupsCount}/${TOOL_GROUPS.length} 组开启` : '全部关闭（纯对话）' }}
            </span>
          </div>
          <button
            class="dsh-switch"
            :data-checked="experiment.tools.enabled"
            :disabled="isRunning"
            title="启用或彻底关闭工具层"
            @click="patchTools({ enabled: !experiment.tools.enabled })"
          >
            <span class="dsh-switch-thumb" />
          </button>
        </div>

        <div class="hc-preset-row">
          <button class="dsh-btn dsh-btn-sm" :disabled="isRunning" @click="applyToolPreset('none')">
            纯对话无工具
          </button>
          <button
            class="dsh-btn dsh-btn-sm"
            :disabled="isRunning"
            @click="applyToolPreset('readonly-explore')"
          >
            只读代码探索
          </button>
          <button class="dsh-btn dsh-btn-sm" :disabled="isRunning" @click="applyToolPreset('full')">
            全能编码
          </button>
        </div>

        <div class="hc-chip-grid" :data-disabled="!experiment.tools.enabled">
          <button
            v-for="g in TOOL_GROUPS"
            :key="g.key"
            class="hc-tool-chip"
            :data-on="experiment.tools.enabled && experiment.tools[g.key]"
            :disabled="!experiment.tools.enabled || isRunning"
            :title="g.tip"
            @click="patchTools({ [g.key]: !experiment.tools[g.key] })"
          >
            <span class="hc-chip-dot" />
            <span>{{ g.label }}</span>
          </button>
        </div>
      </div>

      <!-- 2. Structured Output Controls -->
      <div class="hc-exp-card">
        <div class="hc-card-head">
          <div class="hc-card-title">
            <FileJson :size="13" />
            <span>结构化输出控制</span>
            <span class="dsh-badge">
              {{ experiment.structuredOutput.enabled ? experiment.structuredOutput.mode : '自由输出' }}
            </span>
          </div>
          <button
            class="dsh-switch"
            :data-checked="experiment.structuredOutput.enabled"
            :disabled="isRunning"
            title="启用统一结构化输出约束与合规校验"
            @click="patchStructured({ enabled: !experiment.structuredOutput.enabled })"
          >
            <span class="dsh-switch-thumb" />
          </button>
        </div>

        <div class="hc-so-controls">
          <select
            class="dsh-select hc-ctrl-sm"
            :value="experiment.structuredOutput.mode"
            :disabled="!experiment.structuredOutput.enabled || isRunning"
            @change="
              patchStructured({
                mode: ($event.target as HTMLSelectElement).value as StructuredOutputMode,
              })
            "
          >
            <option value="json-schema">JSON Schema (严格校验)</option>
            <option value="json-object">JSON Object (仅合法 JSON)</option>
            <option value="markdown-template">固定分段 Markdown 模板</option>
          </select>

          <select
            class="dsh-select hc-ctrl-sm"
            :value="experiment.structuredOutput.presetId"
            :disabled="!experiment.structuredOutput.enabled || isRunning"
            @change="onPresetSelect"
          >
            <option v-for="p in STRUCTURED_OUTPUT_PRESETS" :key="p.id" :value="p.id">
              预设: {{ p.name }}
            </option>
            <option value="custom">自定义</option>
          </select>
        </div>

        <textarea
          v-if="experiment.structuredOutput.enabled && experiment.structuredOutput.mode === 'json-schema'"
          v-model="draftJsonSchema"
          class="dsh-textarea hc-so-editor dsh-mono"
          rows="3"
          :disabled="isRunning"
          placeholder="输入 JSON Schema..."
          @blur="flushPendingEdits"
        />

        <textarea
          v-else-if="
            experiment.structuredOutput.enabled &&
            experiment.structuredOutput.mode === 'markdown-template'
          "
          v-model="draftMarkdownTemplate"
          class="dsh-textarea hc-so-editor dsh-mono"
          rows="3"
          :disabled="isRunning"
          placeholder="每行一个必需分段标题，例如:&#10;## 核心结论&#10;## 修复方案"
          @blur="flushPendingEdits"
        />

        <label v-if="experiment.structuredOutput.enabled" class="hc-check-row">
          <input
            type="checkbox"
            :checked="experiment.structuredOutput.validateOutput"
            :disabled="isRunning"
            @change="patchStructured({ validateOutput: ($event.target as HTMLInputElement).checked })"
          />
          <span>运行完成后自动校验输出结构并统计合规率</span>
        </label>
      </div>

      <!-- 3. Fairness Lock Controls -->
      <div class="hc-exp-card">
        <div class="hc-card-head">
          <div class="hc-card-title">
            <Lock :size="13" />
            <span>实验公平性锁定</span>
          </div>
          <button
            class="dsh-switch"
            :data-checked="experiment.fairness.lockUniformParams"
            :disabled="isRunning"
            title="锁定全栏统一引擎、Temperature、推理强度、系统提示词与记忆状态"
            @click="patchFairness({ lockUniformParams: !experiment.fairness.lockUniformParams })"
          >
            <span class="dsh-switch-thumb" />
          </button>
        </div>

        <label class="hc-check-row">
          <input
            type="checkbox"
            :checked="experiment.fairness.neutralPersona"
            :disabled="isRunning"
            @change="patchFairness({ neutralPersona: ($event.target as HTMLInputElement).checked })"
          />
          <span>中性化 DSH 人设（隐藏 &#123;&#123;model&#125;&#125; 名称消除自我暗示）</span>
        </label>

        <div class="hc-fair-grid">
          <label class="hc-field">
            <span>统一 Temperature</span>
            <div class="hc-temp-row">
              <button
                class="dsh-btn dsh-btn-sm"
                :class="{ 'dsh-btn-primary': experiment.fairness.sharedTemperature === 0 }"
                :disabled="isRunning"
                @click="patchFairness({ sharedTemperature: 0 })"
              >
                0
              </button>
              <button
                class="dsh-btn dsh-btn-sm"
                :class="{ 'dsh-btn-primary': experiment.fairness.sharedTemperature === 0.2 }"
                :disabled="isRunning"
                @click="patchFairness({ sharedTemperature: 0.2 })"
              >
                0.2
              </button>
              <button
                class="dsh-btn dsh-btn-sm"
                :class="{ 'dsh-btn-primary': experiment.fairness.sharedTemperature === null }"
                :disabled="isRunning"
                @click="patchFairness({ sharedTemperature: null })"
              >
                默认
              </button>
            </div>
          </label>

          <label class="hc-field">
            <span>统一 Reasoning Effort</span>
            <select
              class="dsh-select hc-ctrl-sm"
              :value="experiment.fairness.sharedReasoningEffort"
              :disabled="isRunning"
              @change="
                patchFairness({
                  sharedReasoningEffort: ($event.target as HTMLSelectElement).value,
                })
              "
            >
              <option value="">模型默认</option>
              <option value="off">off (关闭思考)</option>
              <option value="low">low</option>
              <option value="medium">medium (OpenAI/兼容)</option>
              <option value="high">high</option>
              <option value="max">max (深度思考)</option>
            </select>
          </label>

          <label class="hc-field">
            <span>最大工具步数</span>
            <input
              class="dsh-input hc-ctrl-sm dsh-mono"
              type="number"
              min="1"
              max="25"
              :disabled="isRunning"
              :value="experiment.fairness.maxToolSteps"
              @change="
                patchFairness({
                  maxToolSteps: Number(($event.target as HTMLInputElement).value) || 10,
                })
              "
            />
          </label>
        </div>

        <label class="hc-field">
          <span>全栏共享 System Prompt（公平锁定下生效）</span>
          <textarea
            v-model="draftSharedSystemPrompt"
            class="dsh-textarea hc-so-editor"
            rows="2"
            :disabled="isRunning"
            placeholder="留空则采用各引擎标准基础人设..."
            @blur="flushPendingEdits"
          />
        </label>
      </div>
    </div>
  </section>
</template>

<style scoped>
.hc-exp-panel {
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  padding: 10px 12px;
  flex-shrink: 0;
  max-height: min(46vh, 340px);
  overflow-y: auto;
}

.hc-exp-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.hc-exp-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12.5px;
  font-weight: 600;
}

.icon-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-text-secondary);
}

.hc-exp-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(290px, 1fr));
  gap: 10px;
  align-items: start;
}

@media (max-width: 1080px) {
  .hc-exp-panel {
    padding: 6px 10px;
    max-height: min(32vh, 220px);
  }
}

.hc-exp-card {
  min-width: 0;
  overflow: hidden;
  padding: 10px 11px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hc-card-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hc-card-title {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  font-weight: 600;
}

.hc-preset-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.hc-chip-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.hc-chip-grid[data-disabled='true'] {
  opacity: 0.48;
}

.hc-tool-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 8px;
  border-radius: var(--dsw-radius-pill);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  color: var(--dsw-alias-text-secondary);
  font-size: 11.5px;
  cursor: pointer;
}

.hc-tool-chip[data-on='true'] {
  border-color: var(--dsw-alias-border-strong);
  background: var(--dsw-alias-bg-active);
  color: var(--dsw-alias-text-primary);
  font-weight: 500;
}

.hc-chip-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-text-muted);
}

.hc-tool-chip[data-on='true'] .hc-chip-dot {
  background: var(--dsw-alias-success);
}

.hc-so-controls {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(130px, 1fr));
  gap: 6px;
}

.hc-so-controls select {
  width: 100%;
  min-width: 0;
}

.hc-ctrl-sm {
  height: 26px;
  padding: 2px 7px;
  font-size: 11.5px;
  min-width: 0;
}

.hc-so-editor {
  font-size: 11.5px;
  padding: 6px 8px;
  width: 100%;
  min-width: 0;
}

.hc-check-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 11.5px;
  line-height: 1.4;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
}

.hc-check-row input[type='checkbox'] {
  margin-top: 2px;
  flex-shrink: 0;
}

.hc-fair-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(128px, 1fr));
  gap: 8px;
  align-items: start;
}

.hc-field {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
}

.hc-field select,
.hc-field input {
  width: 100%;
  min-width: 0;
}

.hc-temp-row {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.hc-temp-row .dsh-btn-sm {
  padding: 0 7px;
  min-width: 30px;
}
</style>
