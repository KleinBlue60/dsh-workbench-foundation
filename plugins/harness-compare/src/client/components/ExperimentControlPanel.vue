<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { FileJson, Lock, Scale, SlidersHorizontal, Wrench } from 'lucide-vue-next'
import {
  EXPERIMENT_TOOL_GROUPS,
  useExperimentPanelState,
} from '../composables/useExperimentPanelState.js'
import {
  STRUCTURED_OUTPUT_PRESETS,
  type ColumnConfig,
  type ExperimentConfig,
  type IsolationMode,
  type RunnerEngine,
  type StructuredOutputMode,
} from '../types.js'

const props = defineProps<{
  open: boolean
  experiment: ExperimentConfig
  isRunning: boolean
  defaultEngine: RunnerEngine
  isolationMode: IsolationMode
  cwd: string
  dshAvailable?: boolean
  columns?: ColumnConfig[]
}>()

const emit = defineEmits<{
  (e: 'update:experiment', next: ExperimentConfig): void
  (e: 'update:default-engine', engine: RunnerEngine): void
  (e: 'update:isolation-mode', mode: IsolationMode): void
  (e: 'update:cwd', cwd: string): void
  (e: 'close'): void
}>()

const closeBtnRef = ref<HTMLButtonElement | null>(null)

const {
  draftCwd,
  draftJsonSchema,
  draftMarkdownTemplate,
  draftSharedSystemPrompt,
  flushPendingEdits,
  patchTools,
  applyToolPreset,
  patchStructured,
  onPresetSelect,
  patchFairness,
  hasApiHarness,
  allApiHarness,
  isGroupUnsupported,
  chipBadgeText,
  chipTitle,
  supportedGroups,
  enabledGroupsCount,
} = useExperimentPanelState({
  getExperiment: () => props.experiment,
  getDefaultEngine: () => props.defaultEngine,
  getCwd: () => props.cwd,
  getColumns: () => props.columns,
  onEmitExperiment: (next) => emit('update:experiment', next),
  onEmitCwd: (nextCwd) => emit('update:cwd', nextCwd),
})

watch(
  () => props.open,
  async (isOpen, wasOpen) => {
    if (isOpen && !wasOpen) {
      await nextTick()
      closeBtnRef.value?.focus()
    } else if (!isOpen && wasOpen) {
      // Belt-and-suspenders flush when parent toggles v-show directly.
      flushPendingEdits()
    }
  },
)

onBeforeUnmount(() => {
  flushPendingEdits()
})

defineExpose({ flushPendingEdits })

const handleClose = () => {
  flushPendingEdits()
  emit('close')
}

const onEngineChange = (ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value as RunnerEngine
  emit('update:default-engine', val)
}

const onIsolationChange = (ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value as IsolationMode
  emit('update:isolation-mode', val)
}

const onCwdEnter = (ev: KeyboardEvent) => {
  if (ev.isComposing || ev.keyCode === 229) return
  flushPendingEdits()
  ;(ev.target as HTMLInputElement).blur()
}
</script>

<template>
  <div
    id="hc-exp-backdrop"
    class="hc-exp-backdrop"
    data-testid="hc-exp-backdrop"
    @click.self="handleClose"
  >
    <aside
      class="hc-exp-drawer"
      role="dialog"
      aria-modal="true"
      aria-labelledby="hc-exp-drawer-title"
      tabindex="-1"
      data-testid="hc-experiment-drawer"
    >
      <div class="hc-exp-drawer-head">
        <div class="hc-exp-drawer-title-wrap">
          <Scale :size="14" />
          <span id="hc-exp-drawer-title">实验设置与公平控制</span>
          <span
            v-if="isRunning"
            class="dsh-badge dsh-badge-warn"
            data-testid="hc-exp-running-lock"
          >
            运行中只读锁定
          </span>
        </div>
        <button
          ref="closeBtnRef"
          type="button"
          class="dsh-btn dsh-btn-sm"
          data-testid="hc-exp-close"
          title="收起实验设置抽屉 (Esc)"
          @click="handleClose"
        >
          完成
        </button>
      </div>

      <div class="hc-exp-drawer-body">
        <!-- 1. Execution Engine, Isolation & Working Directory -->
        <section class="dsh-card hc-exp-card">
          <div class="hc-card-head">
            <div class="hc-card-title">
              <SlidersHorizontal :size="13" />
              <span>执行环境与隔离</span>
            </div>
            <span class="dsh-badge">即时同步</span>
          </div>

          <div class="hc-field-grid">
            <label class="hc-field">
              <span>执行引擎</span>
              <select
                class="dsh-select"
                data-testid="hc-select-engine"
                :value="defaultEngine"
                :disabled="isRunning"
                @change="onEngineChange"
              >
                <option value="dsh-headless">
                  DSH Headless{{ dshAvailable ? '' : ' (未检测到CLI)' }}
                </option>
                <option value="api-harness">内置 API Harness</option>
              </select>
            </label>

            <label class="hc-field">
              <span>目录隔离</span>
              <select
                class="dsh-select"
                data-testid="hc-select-isolation"
                :value="isolationMode"
                :disabled="isRunning"
                @change="onIsolationChange"
              >
                <option value="read-only">只读沙箱（默认）</option>
                <option value="isolated-worktree">独立隔离 (Worktree)</option>
                <option value="shared-cwd">共享目录</option>
              </select>
            </label>
          </div>

          <label class="hc-field">
            <span>工作目录 (cwd)</span>
            <input
              v-model="draftCwd"
              class="dsh-input dsh-mono"
              data-testid="hc-input-cwd"
              :disabled="isRunning"
              placeholder="工作目录 cwd..."
              @blur="flushPendingEdits"
              @keydown.enter="onCwdEnter"
            />
          </label>
        </section>

        <!-- 2. Tool Layer Controls -->
        <section class="dsh-card hc-exp-card">
          <div class="hc-card-head">
            <div class="hc-card-title">
              <Wrench :size="13" />
              <span>工具层开关</span>
              <span class="dsh-badge">
                {{
                  experiment.tools.enabled
                    ? `${enabledGroupsCount}/${supportedGroups.length} 组开启`
                    : '全部关闭（纯对话）'
                }}
              </span>
            </div>
            <button
              type="button"
              class="dsh-switch"
              data-testid="hc-switch-tools"
              aria-label="启用工具"
              :data-checked="experiment.tools.enabled"
              :disabled="isRunning"
              title="启用或彻底关闭工具层"
              @click="patchTools({ enabled: !experiment.tools.enabled })"
            >
              <span class="dsh-switch-thumb" />
            </button>
          </div>

          <div class="hc-preset-row">
            <button
              type="button"
              class="dsh-btn dsh-btn-sm"
              :disabled="isRunning"
              @click="applyToolPreset('none')"
            >
              纯对话无工具
            </button>
            <button
              type="button"
              class="dsh-btn dsh-btn-sm"
              :disabled="isRunning"
              @click="applyToolPreset('readonly-explore')"
            >
              只读代码探索
            </button>
            <button
              type="button"
              class="dsh-btn dsh-btn-sm"
              :disabled="isRunning"
              @click="applyToolPreset('full')"
            >
              全能编码
            </button>
          </div>

          <div class="hc-chip-grid" :data-disabled="!experiment.tools.enabled">
            <button
              v-for="g in EXPERIMENT_TOOL_GROUPS"
              :key="g.key"
              type="button"
              class="hc-tool-chip"
              :data-tool-key="g.key"
              :data-on="
                experiment.tools.enabled && experiment.tools[g.key] && !isGroupUnsupported(g.key)
              "
              :data-unsupported="isGroupUnsupported(g.key) || undefined"
              :disabled="!experiment.tools.enabled || isRunning || isGroupUnsupported(g.key)"
              :title="chipTitle(g)"
              @click="!isGroupUnsupported(g.key) && patchTools({ [g.key]: !experiment.tools[g.key] })"
            >
              <span class="hc-chip-dot" />
              <span>{{ g.label }}</span>
              <span v-if="chipBadgeText(g.key)" class="hc-chip-tag">{{ chipBadgeText(g.key) }}</span>
            </button>
          </div>

          <div v-if="hasApiHarness" class="hc-tool-engine-note" data-testid="hc-api-tools-note">
            <template v-if="allApiHarness">
              当前引擎为 <code>api-harness</code>：<code>web</code> / <code>subagent</code> /
              <code>planning</code> 仅 <code>dsh-headless</code> 支持（已禁用）；<code>mcp</code>
              仅控制 <code>memory_search</code> / <code>memory_read_detail</code>。
            </template>
            <template v-else>
              混合引擎模式：<code>web</code> / <code>subagent</code> / <code>planning</code> 仅对
              <code>dsh-headless</code> 栏生效；<code>api-harness</code> 下 <code>mcp</code> 仅控制
              <code>memory_search</code> / <code>memory_read_detail</code>。
            </template>
          </div>
        </section>

        <!-- 3. Structured Output Controls -->
        <section class="dsh-card hc-exp-card">
          <div class="hc-card-head">
            <div class="hc-card-title">
              <FileJson :size="13" />
              <span>结构化输出控制</span>
              <span class="dsh-badge">
                {{ experiment.structuredOutput.enabled ? experiment.structuredOutput.mode : '自由输出' }}
              </span>
            </div>
            <button
              type="button"
              class="dsh-switch"
              data-testid="hc-switch-structured"
              aria-label="启用约束"
              :data-checked="experiment.structuredOutput.enabled"
              :disabled="isRunning"
              title="启用统一结构化输出约束与合规校验"
              @click="patchStructured({ enabled: !experiment.structuredOutput.enabled })"
            >
              <span class="dsh-switch-thumb" />
            </button>
          </div>

          <div class="hc-field-grid">
            <label class="hc-field">
              <span>输出格式</span>
              <select
                class="dsh-select"
                data-testid="hc-select-so-mode"
                :value="experiment.structuredOutput.mode"
                :disabled="!experiment.structuredOutput.enabled || isRunning"
                @change="
                  patchStructured({
                    mode: ($event.target as HTMLSelectElement).value as StructuredOutputMode,
                  })
                "
              >
                <option value="json-schema">JSON Schema（严格校验）</option>
                <option value="json-object">JSON Object（仅合法 JSON）</option>
                <option value="markdown-template">固定分段 Markdown 模板</option>
              </select>
            </label>

            <label class="hc-field">
              <span>模板预设</span>
              <select
                class="dsh-select"
                data-testid="hc-select-so-preset"
                :value="experiment.structuredOutput.presetId"
                :disabled="!experiment.structuredOutput.enabled || isRunning"
                @change="onPresetSelect"
              >
                <option v-for="p in STRUCTURED_OUTPUT_PRESETS" :key="p.id" :value="p.id">
                  预设: {{ p.name }}
                </option>
                <option value="custom">自定义</option>
              </select>
            </label>
          </div>

          <textarea
            v-if="
              experiment.structuredOutput.enabled &&
              experiment.structuredOutput.mode === 'json-schema'
            "
            v-model="draftJsonSchema"
            class="dsh-textarea hc-so-editor dsh-mono"
            data-testid="hc-textarea-json-schema"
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
            data-testid="hc-textarea-markdown-template"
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
              @change="
                patchStructured({ validateOutput: ($event.target as HTMLInputElement).checked })
              "
            />
            <span>运行完成后自动校验输出结构并统计合规率</span>
          </label>
        </section>

        <!-- 4. Fairness Lock Controls -->
        <section class="dsh-card hc-exp-card">
          <div class="hc-card-head">
            <div class="hc-card-title">
              <Lock :size="13" />
              <span>实验公平性锁定</span>
            </div>
            <button
              type="button"
              class="dsh-switch"
              data-testid="hc-switch-fairness"
              aria-label="锁定全栏一致"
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
              @change="
                patchFairness({ neutralPersona: ($event.target as HTMLInputElement).checked })
              "
            />
            <span>中性化 DSH 人设（隐藏 &#123;&#123;model&#125;&#125; 名称消除自我暗示）</span>
          </label>

          <label class="hc-check-row">
            <input
              type="checkbox"
              data-testid="hc-check-workspace-instructions"
              :checked="experiment.fairness.injectWorkspaceInstructions"
              :disabled="isRunning || !experiment.tools.enabled"
              :title="!experiment.tools.enabled ? '工具层已关闭（纯对话模式下双引擎均不注入）' : undefined"
              @change="
                patchFairness({
                  injectWorkspaceInstructions: ($event.target as HTMLInputElement).checked,
                })
              "
            />
            <span>注入工作区 AGENTS.md（开启工具时双引擎对齐加载）</span>
          </label>

          <label class="hc-check-row">
            <input
              type="checkbox"
              data-testid="hc-check-runtime-context"
              :checked="experiment.fairness.injectRuntimeContext"
              :disabled="isRunning || !experiment.tools.enabled"
              :title="!experiment.tools.enabled ? '工具层已关闭（纯对话模式下双引擎均不注入）' : undefined"
              @change="
                patchFairness({
                  injectRuntimeContext: ($event.target as HTMLInputElement).checked,
                })
              "
            />
            <span>注入运行时上下文（cwd 与只读/隔离策略说明，开启工具时生效）</span>
          </label>

          <div class="hc-field-grid">
            <div class="hc-field">
              <span>统一 Temperature</span>
              <div class="hc-temp-row" data-testid="hc-temp-row">
                <button
                  type="button"
                  class="dsh-btn dsh-btn-sm"
                  data-testid="hc-temp-btn-0"
                  :class="{ 'dsh-btn-primary': experiment.fairness.sharedTemperature === 0 }"
                  :disabled="isRunning"
                  @click="patchFairness({ sharedTemperature: 0 })"
                >
                  0
                </button>
                <button
                  type="button"
                  class="dsh-btn dsh-btn-sm"
                  data-testid="hc-temp-btn-0.2"
                  :class="{ 'dsh-btn-primary': experiment.fairness.sharedTemperature === 0.2 }"
                  :disabled="isRunning"
                  @click="patchFairness({ sharedTemperature: 0.2 })"
                >
                  0.2
                </button>
                <button
                  type="button"
                  class="dsh-btn dsh-btn-sm"
                  data-testid="hc-temp-btn-default"
                  :class="{ 'dsh-btn-primary': experiment.fairness.sharedTemperature === null }"
                  :disabled="isRunning"
                  @click="patchFairness({ sharedTemperature: null })"
                >
                  默认
                </button>
              </div>
            </div>

            <label class="hc-field">
              <span>统一 Reasoning Effort</span>
              <select
                class="dsh-select"
                data-testid="hc-select-reasoning-effort"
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
                class="dsh-input dsh-mono"
                data-testid="hc-input-max-steps"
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
              data-testid="hc-textarea-shared-system-prompt"
              rows="2"
              :disabled="isRunning"
              placeholder="留空则采用各引擎标准基础人设..."
              @blur="flushPendingEdits"
            />
          </label>
        </section>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.hc-exp-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(15, 23, 42, 0.38);
  display: flex;
  justify-content: flex-end;
}

.hc-exp-drawer {
  width: min(420px, 92vw);
  height: 100%;
  background: var(--dsw-alias-bg-canvas);
  color: var(--dsw-alias-text-primary);
  border-left: 1px solid var(--dsw-alias-border-subtle);
  box-shadow: var(--dsw-alias-shadow-lg);
  display: flex;
  flex-direction: column;
}

.hc-exp-drawer-head {
  height: 44px;
  padding: 0 14px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-sidebar);
  color: var(--dsw-alias-text-primary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 13px;
  font-weight: 600;
  flex-shrink: 0;
}

.hc-exp-drawer-title-wrap {
  display: flex;
  align-items: center;
  gap: 7px;
  min-width: 0;
}

.hc-exp-drawer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 12px 14px 20px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.hc-exp-card {
  min-width: 0;
  padding: 10px 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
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
  flex-wrap: wrap;
  gap: 6px;
  min-width: 0;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
}

.hc-field-grid {
  display: grid;
  grid-template-columns: 1fr;
  gap: 8px;
}

.hc-field {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 11.5px;
  color: var(--dsw-alias-text-secondary);
}

.hc-field select,
.hc-field input,
.hc-field textarea {
  width: 100%;
  min-width: 0;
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
  padding: 3px 9px;
  border-radius: var(--dsw-radius-pill);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-surface);
  color: var(--dsw-alias-text-secondary);
  font-size: 11.5px;
  cursor: pointer;
  transition: background var(--dsw-transition-fast), border-color var(--dsw-transition-fast);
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

.hc-tool-chip:disabled {
  cursor: not-allowed;
}

.hc-tool-chip[data-unsupported='true'] {
  opacity: 0.55;
  border-style: dashed;
}

.hc-chip-tag {
  font-size: 10px;
  padding: 0 4px;
  border-radius: var(--dsw-radius-xs);
  background: var(--dsw-alias-warn-subtle);
  color: var(--dsw-alias-warn);
}

.hc-tool-engine-note {
  font-size: 11.5px;
  line-height: 1.45;
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-warn-subtle);
  color: var(--dsw-alias-text-secondary);
}

.hc-tool-engine-note code {
  font-family: var(--dsw-font-mono);
  font-size: 11px;
  color: var(--dsw-alias-text-primary);
}

.hc-so-editor {
  min-width: 0;
  resize: vertical;
  line-height: 1.45;
}

.hc-check-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12px;
  line-height: 1.45;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
}

.hc-check-row input[type='checkbox'] {
  margin-top: 2px;
  flex-shrink: 0;
}

.hc-temp-row {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}

.hc-temp-row .dsh-btn-sm {
  min-width: 36px;
}
</style>
