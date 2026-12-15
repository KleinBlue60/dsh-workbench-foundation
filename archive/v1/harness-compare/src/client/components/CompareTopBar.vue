<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import {
  BarChart3,
  ChevronDown,
  Columns3,
  Database,
  Download,
  EyeOff,
  FileJson,
  History,
  Link2,
  MoreHorizontal,
  Plus,
  Scale,
  Server,
  Sparkles,
} from 'lucide-vue-next'
import type { CompareSession, CompareStatusSnapshot, StepFilterMode } from '../types.js'

const props = defineProps<{
  session: CompareSession
  status: CompareStatusSnapshot | undefined
  stepFilter: StepFilterMode
  syncScroll: boolean
  statsOpen: boolean
  experimentOpen: boolean
  historyOpen?: boolean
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
const moreBtnRef = ref<HTMLButtonElement | null>(null)

const onDocOutsideEvent = (ev: MouseEvent) => {
  if (!moreOpen.value) return
  const target = ev.target as Node | null
  if (moreWrapRef.value && target && !moreWrapRef.value.contains(target)) {
    moreOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocOutsideEvent)
  document.addEventListener('click', onDocOutsideEvent)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocOutsideEvent)
  document.removeEventListener('click', onDocOutsideEvent)
})

const closeMoreIfOpen = (restoreFocus = true): boolean => {
  if (!moreOpen.value) return false
  moreOpen.value = false
  if (restoreFocus) moreBtnRef.value?.focus()
  return true
}

const experimentSummary = computed(() => {
  const parts: string[] = [
    props.session.defaultEngine === 'dsh-headless' ? 'DSH' : 'API',
    props.session.isolationMode === 'read-only'
      ? '只读'
      : props.session.isolationMode === 'isolated-worktree'
        ? '隔离'
        : '共享',
    props.session.experiment?.tools?.enabled ? '工具开' : '纯对话',
  ]
  if (props.session.experiment?.structuredOutput?.enabled) parts.push('结构化')
  if (props.session.experiment?.fairness?.lockUniformParams) parts.push('公平锁')
  return parts.join(' · ')
})

defineExpose({ closeMoreIfOpen })
</script>

<template>
  <header class="hc-topbar">
    <div class="hc-topbar-row">
      <div class="hc-topbar-left">
        <button
          type="button"
          class="dsh-btn dsh-btn-sm"
          data-testid="hc-btn-history"
          :aria-expanded="Boolean(historyOpen)"
          aria-controls="hc-history-backdrop"
          title="会话历史与复测模板"
          @click="emit('open-history')"
        >
          <History :size="13" />
          <span>历史</span>
        </button>

        <button
          type="button"
          class="dsh-btn dsh-btn-sm"
          data-testid="hc-btn-new-session"
          title="新建对比会话"
          @click="emit('new-session', false)"
        >
          <Plus :size="13" />
          <span>新对比</span>
        </button>

        <button
          v-if="session.temporary"
          type="button"
          class="dsh-badge hc-status-pill hc-temp-pill"
          data-testid="hc-btn-persist-temp"
          title="当前为无痕临时对比，点击转存落库"
          @click="emit('persist-temp')"
        >
          <EyeOff :size="11" />
          <span>无痕中</span>
        </button>

        <span
          v-if="session.blindMode"
          class="dsh-badge hc-status-pill hc-blind-pill"
          data-testid="hc-blind-pill"
          title="盲测模式已开启：已隐藏各栏模型名称"
        >
          <Sparkles :size="11" />
          <span>盲测中</span>
        </span>
      </div>

      <div class="hc-topbar-right">
        <button
          type="button"
          class="dsh-btn dsh-btn-sm"
          :class="{ 'hc-pill-active': experimentOpen }"
          data-testid="hc-btn-experiment"
          :aria-expanded="experimentOpen"
          aria-controls="hc-exp-backdrop"
          :title="`展开/收起实验设置抽屉（当前：${experimentSummary}）`"
          @click="emit('toggle-experiment')"
        >
          <Scale :size="12" />
          <span>实验设置</span>
          <span class="hc-exp-tag">{{ experimentSummary }}</span>
        </button>

        <button
          type="button"
          class="dsh-btn dsh-btn-sm"
          data-testid="hc-btn-add-col"
          :disabled="session.columns.length >= maxColumns || isRunning"
          :title="`新增对比栏 (最多 ${maxColumns} 栏)`"
          @click="emit('add-column')"
        >
          <Columns3 :size="12" />
          <span>+ 栏 ({{ session.columns.length }})</span>
        </button>

        <button
          type="button"
          class="dsh-btn dsh-btn-sm"
          :class="{ 'dsh-btn-primary': statsOpen }"
          data-testid="hc-btn-stats"
          :aria-expanded="statsOpen"
          aria-controls="hc-stats-backdrop"
          title="展开/折叠右侧统计抽屉"
          @click="emit('toggle-stats')"
        >
          <BarChart3 :size="13" />
          <span>统计</span>
        </button>

        <div ref="moreWrapRef" class="hc-more-wrap">
          <button
            ref="moreBtnRef"
            type="button"
            class="dsh-btn dsh-btn-sm"
            :class="{ 'hc-pill-active': moreOpen }"
            data-testid="hc-btn-more"
            :aria-expanded="moreOpen"
            aria-controls="hc-more-popover"
            title="更多选项（盲测、渠道、无痕、记忆、过滤与导出）"
            @click="moreOpen = !moreOpen"
          >
            <MoreHorizontal :size="13" />
            <span>更多</span>
            <ChevronDown :size="11" />
          </button>

          <div
            v-show="moreOpen"
            id="hc-more-popover"
            class="hc-more-popover dsh-card"
            data-testid="hc-more-popover"
          >
            <button
              type="button"
              class="dsh-btn dsh-btn-sm hc-pop-btn"
              :class="{ 'hc-pill-active': session.blindMode }"
              data-testid="hc-btn-blind"
              title="盲测模式：隐藏各栏模型名称直到人工揭晓"
              @click="
                emit('update-session', { blindMode: !session.blindMode });
                moreOpen = false
              "
            >
              <span class="hc-pop-btn-left">
                <Sparkles :size="12" />
                <span>盲测模式</span>
              </span>
              <span class="hc-pop-state">{{ session.blindMode ? '开' : '关' }}</span>
            </button>

            <button
              type="button"
              class="dsh-btn dsh-btn-sm hc-pop-btn"
              data-testid="hc-btn-providers"
              title="模型渠道与密钥管理"
              @click="
                moreOpen = false;
                emit('open-providers')
              "
            >
              <span class="hc-pop-btn-left">
                <Server :size="12" />
                <span>渠道与密钥管理</span>
              </span>
              <span v-if="status?.providerCount !== undefined" class="dsh-badge">
                {{ status.providerCount }} 渠道
              </span>
            </button>

            <div class="hc-pop-divider" />

            <div class="hc-pop-toggles">
              <button
                type="button"
                class="dsh-btn dsh-btn-sm hc-pop-btn"
                :class="{ 'hc-pill-active': session.temporary }"
                data-testid="hc-btn-temp-toggle"
                @click="
                  session.temporary ? emit('persist-temp') : emit('new-session', true);
                  moreOpen = false
                "
              >
                <span class="hc-pop-btn-left">
                  <EyeOff :size="12" />
                  <span>{{ session.temporary ? '转存当前无痕会话' : '开启无痕对比' }}</span>
                </span>
                <span class="hc-pop-state">{{ session.temporary ? '转存' : '关' }}</span>
              </button>

              <button
                type="button"
                class="dsh-btn dsh-btn-sm hc-pop-btn"
                :class="{ 'hc-pill-active': session.memoryEnabled }"
                data-testid="hc-btn-memory"
                :title="status?.memoryDetail || '挂载 lan-memory 记忆'"
                @click="emit('update-session', { memoryEnabled: !session.memoryEnabled })"
              >
                <span class="hc-pop-btn-left">
                  <Database :size="12" />
                  <span>记忆挂载 (lan-memory)</span>
                </span>
                <span class="hc-pop-btn-right">
                  <span class="hc-pop-state">{{ session.memoryEnabled ? '开' : '关' }}</span>
                  <span class="hc-dot" :data-online="Boolean(status?.memoryOnline)" />
                </span>
              </button>

              <button
                type="button"
                class="dsh-btn dsh-btn-sm hc-pop-btn"
                :class="{ 'hc-pill-active': syncScroll }"
                data-testid="hc-btn-sync-scroll"
                @click="emit('update:syncScroll', !syncScroll)"
              >
                <span class="hc-pop-btn-left">
                  <Link2 :size="12" />
                  <span>多栏同步滚动</span>
                </span>
                <span class="hc-pop-state">{{ syncScroll ? '开' : '关' }}</span>
              </button>
            </div>

            <label class="hc-pop-field">
              <span class="hc-pop-label">时间线步骤过滤</span>
              <select
                class="dsh-select hc-pop-select"
                data-testid="hc-select-step-filter"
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

            <div class="hc-pop-export" role="group" aria-label="导出报告">
              <button
                type="button"
                class="dsh-btn dsh-btn-sm hc-export-btn"
                data-export-format="md"
                data-testid="hc-export-md"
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
                type="button"
                class="dsh-btn dsh-btn-sm hc-export-btn"
                data-export-format="json"
                data-testid="hc-export-json"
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

.hc-exp-tag {
  font-size: 10.5px;
  color: var(--dsw-alias-text-secondary);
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
  width: 268px;
  max-width: calc(100vw - 20px);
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

.hc-status-pill {
  border: 1px solid var(--dsw-alias-border-subtle);
}

.hc-temp-pill {
  cursor: pointer;
}

.hc-temp-pill:hover {
  border-color: var(--dsw-alias-border-strong);
  background: var(--dsw-alias-bg-active);
  color: var(--dsw-alias-text-primary);
}

.hc-blind-pill {
  background: var(--dsw-alias-bg-active);
  border-color: var(--dsw-alias-border-strong);
  color: var(--dsw-alias-text-primary);
}

.hc-pop-btn {
  justify-content: space-between;
  width: 100%;
}

.hc-pop-btn-left,
.hc-pop-btn-right {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.hc-pop-state {
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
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
