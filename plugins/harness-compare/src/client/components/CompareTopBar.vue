<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  BarChart3,
  Columns3,
  Database,
  Download,
  EyeOff,
  FileJson,
  Folder,
  History,
  Link2,
  MoreHorizontal,
  Plus,
  Scale,
  Server,
  Shield,
  SlidersHorizontal,
  Sparkles,
} from 'lucide-vue-next'
import type {
  CompareSession,
  CompareStatusSnapshot,
  IsolationMode,
  RunnerEngine,
  StepFilterMode,
} from '../types.js'

const props = defineProps<{
  session: CompareSession
  status: CompareStatusSnapshot | undefined
  stepFilter: StepFilterMode
  syncScroll: boolean
  statsOpen: boolean
  experimentOpen: boolean
  isRunning: boolean
  maxColumns: number
}>()

const emit = defineEmits<{
  (e: 'open-history'): void
  (e: 'new-session', temporary: boolean): void
  (e: 'persist-temp'): void
  (e: 'update-session', patch: Partial<CompareSession>): void
  (e: 'add-column'): void
  (e: 'update:stepFilter', mode: StepFilterMode): void
  (e: 'update:syncScroll', val: boolean): void
  (e: 'toggle-stats'): void
  (e: 'toggle-experiment'): void
  (e: 'open-providers'): void
  (e: 'export-report', format: 'md' | 'json'): void
}>()

const moreOpen = ref(false)
const moreWrapRef = ref<HTMLElement | null>(null)

const onDocPointerDown = (ev: MouseEvent) => {
  if (!moreOpen.value) return
  const target = ev.target as Node | null
  if (moreWrapRef.value && target && !moreWrapRef.value.contains(target)) {
    moreOpen.value = false
  }
}

const onDocKeyDown = (ev: KeyboardEvent) => {
  if (ev.key === 'Escape' && moreOpen.value) {
    moreOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocPointerDown)
  document.addEventListener('keydown', onDocKeyDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocPointerDown)
  document.removeEventListener('keydown', onDocKeyDown)
})

const experimentSummary = computed(() => {
  const parts: string[] = []
  parts.push(props.session.experiment?.tools?.enabled ? '工具开' : '纯对话')
  if (props.session.experiment?.structuredOutput?.enabled) parts.push('结构化')
  if (props.session.experiment?.fairness?.lockUniformParams) parts.push('公平锁')
  return parts.join(' · ')
})

const onEngineChange = (ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value as RunnerEngine
  emit('update-session', { defaultEngine: val })
}

const onIsolationChange = (ev: Event) => {
  const val = (ev.target as HTMLSelectElement).value as IsolationMode
  emit('update-session', { isolationMode: val })
}

const cwdInputRef = ref<HTMLInputElement | null>(null)

const flushPendingEdits = () => {
  const val = cwdInputRef.value?.value.trim()
  if (val && val !== props.session.cwd) {
    emit('update-session', { cwd: val })
  }
}

const onCwdBlur = (ev: FocusEvent) => {
  const val = (ev.target as HTMLInputElement).value.trim()
  if (val && val !== props.session.cwd) {
    emit('update-session', { cwd: val })
  }
}

defineExpose({ flushPendingEdits })
</script>

<template>
  <header class="hc-topbar">
    <div class="hc-topbar-row">
      <div class="hc-topbar-left">
        <button class="dsh-btn dsh-btn-sm" title="会话历史与复测模板" @click="emit('open-history')">
          <History :size="13" />
          <span>历史</span>
        </button>

        <button class="dsh-btn dsh-btn-sm" title="新建对比会话" @click="emit('new-session', false)">
          <Plus :size="13" />
          <span>新对比</span>
        </button>

        <button
          v-if="session.temporary"
          class="dsh-btn dsh-btn-sm hc-pill-active"
          title="当前为无痕临时对比，点击转存落库"
          @click="emit('persist-temp')"
        >
          <EyeOff :size="13" />
          <span>无痕中</span>
        </button>

        <div class="hc-divider" />

        <label class="hc-inline-field" title="同一 Harness 执行引擎">
          <SlidersHorizontal :size="12" />
          <select
            class="dsh-select hc-compact-select"
            :value="session.defaultEngine"
            :disabled="isRunning"
            @change="onEngineChange"
          >
            <option value="dsh-headless">
              DSH Headless{{ status?.dshAvailable ? '' : ' (未检测到CLI)' }}
            </option>
            <option value="api-harness">内置 API Harness</option>
          </select>
        </label>

        <label class="hc-inline-field" title="并行执行时工作目录与写盘隔离级别">
          <Shield :size="12" />
          <select
            class="dsh-select hc-compact-select"
            :value="session.isolationMode"
            :disabled="isRunning"
            @change="onIsolationChange"
          >
            <option value="read-only">只读沙箱</option>
            <option value="isolated-worktree">独立隔离 (Worktree)</option>
            <option value="shared-cwd">共享目录</option>
          </select>
        </label>
      </div>

      <div class="hc-topbar-right">
        <button
          class="dsh-btn dsh-btn-sm"
          :class="{ 'hc-pill-active': experimentOpen }"
          :title="`展开/收起实验公平控制面板（当前：${experimentSummary}）`"
          @click="emit('toggle-experiment')"
        >
          <Scale :size="12" />
          <span>实验控制</span>
          <span class="hc-exp-tag">{{ experimentSummary }}</span>
        </button>

        <button
          class="dsh-btn dsh-btn-sm"
          :class="{ 'hc-pill-active': session.blindMode }"
          title="盲测模式：隐藏各栏模型名称直到人工揭晓"
          @click="emit('update-session', { blindMode: !session.blindMode })"
        >
          <Sparkles :size="12" />
          <span>{{ session.blindMode ? '盲测中' : '盲测' }}</span>
        </button>

        <button
          class="dsh-btn dsh-btn-sm"
          :disabled="session.columns.length >= maxColumns || isRunning"
          :title="`新增对比栏 (最多 ${maxColumns} 栏)`"
          @click="emit('add-column')"
        >
          <Columns3 :size="12" />
          <span>+ 栏 ({{ session.columns.length }})</span>
        </button>

        <button class="dsh-btn dsh-btn-sm" title="模型渠道与密钥管理" @click="emit('open-providers')">
          <Server :size="12" />
          <span>渠道</span>
        </button>

        <button
          class="dsh-btn dsh-btn-sm"
          :class="{ 'dsh-btn-primary': statsOpen }"
          title="展开/折叠右侧统计抽屉"
          @click="emit('toggle-stats')"
        >
          <BarChart3 :size="13" />
          <span>统计</span>
        </button>

        <div ref="moreWrapRef" class="hc-more-wrap">
          <button
            class="dsh-btn dsh-btn-sm"
            :class="{ 'hc-pill-active': moreOpen }"
            title="更多选项（工作目录、无痕、记忆、过滤与导出）"
            @click="moreOpen = !moreOpen"
          >
            <MoreHorizontal :size="13" />
            <span>更多</span>
          </button>

          <div v-show="moreOpen" class="hc-more-popover dsh-card">
            <label class="hc-pop-field">
              <span class="hc-pop-label">
                <Folder :size="12" />
                工作目录 (cwd)
              </span>
              <input
                ref="cwdInputRef"
                class="dsh-input hc-cwd-input dsh-mono"
                :value="session.cwd"
                :disabled="isRunning"
                placeholder="工作目录 cwd..."
                @blur="onCwdBlur"
                @keydown.enter="
                  (ev) => {
                    if (ev.isComposing || ev.keyCode === 229) return
                    ;(ev.target as HTMLInputElement).blur()
                  }
                "
              />
            </label>

            <label class="hc-pop-field">
              <span class="hc-pop-label">时间线步骤过滤</span>
              <select
                class="dsh-select hc-pop-select"
                :value="stepFilter"
                @change="
                  emit('update:stepFilter', ($event.target as HTMLSelectElement).value as StepFilterMode)
                "
              >
                <option value="all">全部步骤</option>
                <option value="tools-errors">工具与报错</option>
                <option value="output-only">仅最终输出</option>
              </select>
            </label>

            <div class="hc-pop-divider" />

            <div class="hc-pop-toggles">
              <button
                class="dsh-btn dsh-btn-sm hc-pop-btn"
                :class="{ 'hc-pill-active': session.temporary }"
                @click="
                  session.temporary ? emit('persist-temp') : emit('new-session', true);
                  moreOpen = false
                "
              >
                <EyeOff :size="12" />
                <span>{{ session.temporary ? '转存当前无痕会话' : '开启无痕对比' }}</span>
              </button>

              <button
                class="dsh-btn dsh-btn-sm hc-pop-btn"
                :class="{ 'hc-pill-active': session.memoryEnabled }"
                :title="status?.memoryDetail || '挂载 lan-memory 记忆'"
                @click="emit('update-session', { memoryEnabled: !session.memoryEnabled })"
              >
                <Database :size="12" />
                <span>记忆 {{ session.memoryEnabled ? '开' : '关' }}</span>
                <span class="hc-dot" :data-online="Boolean(status?.memoryOnline)" />
              </button>

              <button
                class="dsh-btn dsh-btn-sm hc-pop-btn"
                :class="{ 'hc-pill-active': syncScroll }"
                @click="emit('update:syncScroll', !syncScroll)"
              >
                <Link2 :size="12" />
                <span>同步滚动 {{ syncScroll ? '开' : '关' }}</span>
              </button>
            </div>

            <div class="hc-pop-divider" />

            <div class="hc-pop-export" role="group" aria-label="导出报告">
              <button
                class="dsh-btn dsh-btn-sm hc-export-btn"
                data-export-format="md"
                title="导出 Markdown 评测报告 (.md)"
                @click="
                  emit('export-report', 'md');
                  moreOpen = false
                "
              >
                <Download :size="12" />
                <span>导出 MD</span>
              </button>
              <button
                class="dsh-btn dsh-btn-sm hc-export-btn"
                data-export-format="json"
                title="导出 JSON 评测数据 (.json)"
                @click="
                  emit('export-report', 'json');
                  moreOpen = false
                "
              >
                <FileJson :size="12" />
                <span>导出 JSON</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  </header>
</template>

<style scoped>
.hc-topbar {
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-sidebar);
  padding: 6px 10px;
  flex-shrink: 0;
  position: relative;
  z-index: 25;
}

.hc-topbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.hc-topbar-left,
.hc-topbar-right {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
  min-width: 0;
}

.hc-divider {
  width: 1px;
  height: 15px;
  background: var(--dsw-alias-border-subtle);
  margin: 0 2px;
}

.hc-inline-field {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  color: var(--dsw-alias-text-secondary);
}

.hc-compact-select {
  width: auto;
  max-width: 148px;
  height: 26px;
  padding: 0 7px;
  font-size: 12px;
  border-radius: var(--dsw-radius-sm);
}

.hc-exp-tag {
  font-size: 10.5px;
  color: var(--dsw-alias-text-muted);
  margin-left: 2px;
}

@media (max-width: 1180px) {
  .hc-exp-tag {
    display: none;
  }
}

.hc-more-wrap {
  position: relative;
}

.hc-more-popover {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  width: 272px;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  z-index: 40;
  box-shadow: var(--dsw-alias-shadow-lg);
}

.hc-pop-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.hc-pop-label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
}

.hc-cwd-input,
.hc-pop-select {
  width: 100%;
  height: 28px;
  padding: 2px 8px;
  font-size: 11.5px;
  border-radius: var(--dsw-radius-sm);
}

.hc-pop-divider {
  height: 1px;
  background: var(--dsw-alias-border-subtle);
}

.hc-pop-toggles {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.hc-pop-btn {
  justify-content: flex-start;
  width: 100%;
}

.hc-pop-export {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
}

.hc-export-btn {
  justify-content: center;
  font-size: 11.5px;
}

@media (max-width: 1080px) {
  .hc-topbar {
    padding: 5px 8px;
  }
  .hc-topbar :deep(.dsh-btn-sm) {
    height: 25px;
    padding: 0 7px;
    font-size: 11.5px;
  }
  .hc-compact-select {
    height: 25px;
    padding: 0 6px;
    font-size: 11.5px;
    max-width: 126px;
  }
}

.hc-pill-active {
  background: var(--dsw-alias-bg-active);
  border-color: var(--dsw-alias-border-strong);
  font-weight: 600;
}

.hc-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-text-muted);
  margin-left: auto;
}

.hc-dot[data-online='true'] {
  background: var(--dsw-alias-success);
}
</style>
