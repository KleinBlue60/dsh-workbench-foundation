<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { AlertTriangle, FileDiff, GitCompare, X } from 'lucide-vue-next'
import type {
  ColumnConfig,
  ColumnRun,
  FileDiffSummary,
  SkippedLargeFileNotice,
  TextDiffResult,
} from '../types.js'

const props = defineProps<{
  initialTab: 'text' | 'workspace'
  runs: ColumnRun[]
  isolationRuns?: ColumnRun[]
  allRuns?: ColumnRun[]
  columns: ColumnConfig[]
  blindMode?: boolean
  initialColumnId?: string
  onComputeTextDiff: (leftRunId: string, rightRunId: string) => Promise<TextDiffResult>
  onLoadWorkspaceDiff: (
    columnId: string,
  ) => Promise<{ kind: string; files: FileDiffSummary[]; skippedLargeFiles?: SkippedLargeFileNotice[] }>
  onApplyWinner: (columnId: string) => Promise<void>
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const workspaceRuns = computed(() =>
  props.isolationRuns?.length ? props.isolationRuns : props.runs,
)

const tab = ref<'text' | 'workspace'>(props.initialTab)
const leftRunId = ref(props.runs[0]?.id ?? '')
const rightRunId = ref(props.runs[1]?.id ?? props.runs[0]?.id ?? '')
const textDiff = ref<TextDiffResult | null>(null)
const activeColId = ref(props.initialColumnId || workspaceRuns.value[0]?.columnId || '')
const wsDiff = ref<{
  kind: string
  files: FileDiffSummary[]
  skippedLargeFiles?: SkippedLargeFileNotice[]
} | null>(null)
const diffError = ref('')
const closeBtnRef = ref<HTMLButtonElement | null>(null)

onMounted(() => {
  void nextTick(() => closeBtnRef.value?.focus())
})

const removedColumnIndexMap = computed(() => {
  const activeIds = new Set(props.columns.map((c) => c.id))
  const map = new Map<string, number>()
  let offset = 0
  for (const r of props.allRuns ?? props.runs) {
    if (!activeIds.has(r.columnId) && !map.has(r.columnId)) {
      map.set(r.columnId, props.columns.length + offset)
      offset += 1
    }
  }
  return map
})

const formatRunOptionLabel = (r: ColumnRun) => {
  const colIdx = props.columns.findIndex((c) => c.id === r.columnId)
  if (props.blindMode) {
    if (colIdx >= 0) {
      return `候选 ${String.fromCharCode(65 + colIdx)}`
    }
    const remIdx = removedColumnIndexMap.value.get(r.columnId)
    return remIdx !== undefined
      ? `候选 ${String.fromCharCode(65 + remIdx)} (已移除)`
      : '候选 ? (已移除)'
  }
  const prefix = colIdx >= 0 ? `栏 ${String.fromCharCode(65 + colIdx)}` : r.columnLabel
  return `${prefix} · ${r.modelId}`
}

watch(
  [() => props.runs, workspaceRuns],
  ([nextRuns, nextWsRuns]) => {
    if (!nextRuns.some((r) => r.id === leftRunId.value)) {
      leftRunId.value = nextRuns[0]?.id ?? ''
    }
    if (!nextRuns.some((r) => r.id === rightRunId.value)) {
      rightRunId.value = nextRuns[1]?.id ?? nextRuns[0]?.id ?? ''
    }
    if (!nextWsRuns.some((r) => r.columnId === activeColId.value)) {
      activeColId.value = nextWsRuns[0]?.columnId ?? ''
    }
  },
)

const loadTextDiff = async () => {
  if (!leftRunId.value || !rightRunId.value) return
  diffError.value = ''
  try {
    textDiff.value = await props.onComputeTextDiff(leftRunId.value, rightRunId.value)
  } catch (err) {
    diffError.value = err instanceof Error ? err.message : String(err)
  }
}

const loadWsDiff = async () => {
  if (!activeColId.value) return
  diffError.value = ''
  try {
    wsDiff.value = await props.onLoadWorkspaceDiff(activeColId.value)
  } catch (err) {
    diffError.value = err instanceof Error ? err.message : String(err)
  }
}

watch(
  [tab, leftRunId, rightRunId, activeColId],
  () => {
    if (tab.value === 'text') void loadTextDiff()
    else void loadWsDiff()
  },
  { immediate: true },
)
</script>

<template>
  <div
    class="hc-modal-backdrop"
    data-testid="hc-diff-backdrop"
    @click.self="emit('close')"
  >
    <div
      class="hc-modal dsh-card"
      role="dialog"
      aria-modal="true"
      aria-label="对比 Diff 查看器"
      tabindex="-1"
      data-testid="hc-diff-modal"
    >
      <header class="hc-modal-head">
        <div class="hc-modal-tabs">
          <button type="button" class="dsh-btn dsh-btn-sm" :class="{ 'dsh-btn-primary': tab === 'text' }" @click="tab = 'text'">
            <GitCompare :size="13" />
            <span>最终输出文本 Diff</span>
          </button>
          <button
            type="button"
            class="dsh-btn dsh-btn-sm"
            :class="{ 'dsh-btn-primary': tab === 'workspace' }"
            @click="tab = 'workspace'"
          >
            <FileDiff :size="13" />
            <span>隔离工作区文件 Diff</span>
          </button>
        </div>
        <button
          ref="closeBtnRef"
          type="button"
          class="icon-btn"
          data-testid="hc-diff-close"
          aria-label="关闭 Diff 弹窗"
          title="关闭 (Esc)"
          @click="emit('close')"
        >
          <X :size="15" />
        </button>
      </header>

      <div class="hc-modal-body">
        <div v-if="diffError" class="hc-empty-tip dsh-mono">{{ diffError }}</div>

        <template v-if="tab === 'text'">
          <div class="hc-diff-controls">
            <select v-model="leftRunId" class="dsh-select">
              <option v-for="r in runs" :key="r.id" :value="r.id">
                {{ formatRunOptionLabel(r) }}
              </option>
            </select>
            <span>vs</span>
            <select v-model="rightRunId" class="dsh-select">
              <option v-for="r in runs" :key="r.id" :value="r.id">
                {{ formatRunOptionLabel(r) }}
              </option>
            </select>
          </div>

          <div v-if="textDiff" class="hc-diff-box dsh-mono">
            <div class="hc-diff-stats">
              <span class="dsh-badge dsh-badge-success">+{{ textDiff.additions }}</span>
              <span class="dsh-badge dsh-badge-danger">-{{ textDiff.deletions }}</span>
              <span class="dsh-badge">未变 {{ textDiff.unchanged }} 行</span>
            </div>
            <div class="hc-diff-lines">
              <div
                v-for="(line, i) in textDiff.lines"
                :key="i"
                class="hc-diff-line"
                :data-type="line.type"
              >
                <span class="hc-ln">{{ line.leftLine ?? '' }}</span>
                <span class="hc-ln">{{ line.rightLine ?? '' }}</span>
                <span class="hc-sign">{{ line.type === 'add' ? '+' : line.type === 'del' ? '-' : ' ' }}</span>
                <span class="hc-line-text">{{ line.text }}</span>
              </div>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="hc-diff-controls">
            <select v-model="activeColId" class="dsh-select" data-testid="hc-diff-ws-col-select">
              <option v-for="r in workspaceRuns" :key="r.columnId" :value="r.columnId">
                {{ formatRunOptionLabel(r) }}
              </option>
            </select>
            <button
              v-if="wsDiff?.files.length"
              class="dsh-btn dsh-btn-sm dsh-btn-primary"
              @click="props.onApplyWinner(activeColId)"
            >
              应用此栏改动回原目录
            </button>
          </div>

          <div
            v-if="wsDiff?.skippedLargeFiles?.length || wsDiff?.files.some((f) => f.largeFileWarning)"
            class="hc-large-warn"
            data-testid="hc-diff-large-file-warning"
          >
            <AlertTriangle :size="14" class="hc-large-warn-icon" />
            <div>
              <div><strong>大文件 (>2MB) 隔离提示：</strong>以下文件超过 2MB，隔离阶段仅记录 SHA-256 基线并跳过逐行文本 Diff，请仔细核对后再确认覆盖写盘：</div>
              <ul v-if="wsDiff?.skippedLargeFiles?.length" class="hc-large-warn-list dsh-mono">
                <li v-for="s in wsDiff.skippedLargeFiles" :key="s.path">
                  {{ s.path }} ({{ (s.sizeBytes / (1024 * 1024)).toFixed(2) }}MB · {{ s.reason }})
                </li>
              </ul>
            </div>
          </div>

          <div v-if="!wsDiff || !wsDiff.files.length" class="hc-empty-tip">
            该对比栏暂无隔离工作区文件改动（仅在「独立隔离 Worktree」模式下记录文件变更）。
          </div>

          <div v-else class="hc-file-diffs">
            <div v-for="f in wsDiff.files" :key="f.path" class="hc-file-card">
              <div class="hc-file-head">
                <span class="dsh-mono"><strong>{{ f.path }}</strong></span>
                <div class="hc-file-badges">
                  <span v-if="f.largeFileWarning" class="dsh-badge dsh-badge-warn">&gt;2MB SHA-256</span>
                  <span class="dsh-badge">{{ f.status }}</span>
                  <span class="dsh-badge dsh-badge-success">+{{ f.additions }}</span>
                  <span class="dsh-badge dsh-badge-danger">-{{ f.deletions }}</span>
                </div>
              </div>
              <pre class="hc-file-patch dsh-mono">{{ f.patch }}</pre>
            </div>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hc-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.hc-modal {
  width: min(920px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  box-shadow: var(--dsw-alias-shadow-lg);
}

.hc-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
}

.hc-modal-tabs {
  display: flex;
  gap: 8px;
}

.icon-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-text-secondary);
}

.hc-modal-body {
  padding: 14px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-diff-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.hc-diff-stats {
  display: flex;
  gap: 6px;
  margin-bottom: 8px;
}

.hc-diff-lines {
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-terminal);
  max-height: 55vh;
  overflow: auto;
}

.hc-diff-line {
  display: grid;
  grid-template-columns: 38px 38px 16px 1fr;
  padding: 1px 8px;
  white-space: pre-wrap;
  word-break: break-word;
}

.hc-diff-line[data-type='add'] {
  background: var(--dsw-alias-success-subtle);
}

.hc-diff-line[data-type='del'] {
  background: var(--dsw-alias-danger-subtle);
}

.hc-ln {
  color: var(--dsw-alias-text-muted);
  user-select: none;
}

.hc-empty-tip {
  padding: 24px;
  text-align: center;
  color: var(--dsw-alias-text-muted);
}

.hc-file-diffs {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-file-card {
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
  overflow: hidden;
}

.hc-file-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 6px 10px;
  background: var(--dsw-alias-bg-elevated);
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
}

.hc-file-badges {
  display: flex;
  align-items: center;
  gap: 5px;
}

.hc-large-warn {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-warn);
  background: var(--dsw-alias-warn-subtle);
  color: var(--dsw-alias-text-primary);
  font-size: 12px;
  line-height: 1.45;
}

.hc-large-warn-icon {
  color: var(--dsw-alias-warn);
  flex-shrink: 0;
  margin-top: 2px;
}

.hc-large-warn-list {
  margin: 4px 0 0;
  padding-left: 16px;
  font-size: 11px;
}

.hc-file-patch {
  margin: 0;
  padding: 10px;
  overflow-x: auto;
  background: var(--dsw-alias-bg-terminal);
  color: var(--dsw-alias-text-terminal);
}
</style>
