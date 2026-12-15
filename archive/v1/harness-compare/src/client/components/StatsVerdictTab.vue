<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Database, Eye, FileDiff, FolderCheck, GitCompare, Star, Trash2 } from 'lucide-vue-next'
import type { ColumnRun, CompareSession, CompareTurn, CompareVerdict } from '../types.js'

const props = defineProps<{
  session: CompareSession
  latestTurn?: CompareTurn
  latestRuns: ColumnRun[]
  isolationRuns?: ColumnRun[]
  latestVerdict?: CompareVerdict
  memoryOnline: boolean
  displayRunName: (run: ColumnRun) => string
  onSaveVerdict: (payload: {
    turnId: string
    winnerColumnId?: string
    ratings: Record<string, number>
    notes: string
  }) => Promise<void>
  onOpenTextDiff: () => void
  onOpenWorkspaceDiff: (columnId: string) => void
  onApplyWinner: (columnId: string) => Promise<void>
  onCleanupIsolation: () => Promise<void>
  onLoadMemoryDraft: (turnId?: string) => Promise<{
    kind: 'decision' | 'pitfall' | 'verified'
    title: string
    content: string
    tags: string[]
  }>
  onCommitMemory: (payload: {
    turnId?: string
    kind: 'decision' | 'pitfall' | 'verified'
    title: string
    content: string
    tags: string[]
  }) => Promise<void>
  onRevealBlind: () => void
}>()

const effectiveIsolationRuns = computed(() =>
  props.isolationRuns?.length ? props.isolationRuns : props.latestRuns,
)

const winnerColumnId = ref<string>('')
const ratings = ref<Record<string, number>>({})
const notes = ref('')

const memKind = ref<'decision' | 'pitfall' | 'verified'>('decision')
const memTitle = ref('')
const memContent = ref('')
const memTags = ref('')
const committingMem = ref(false)

const resetMemoryDraftFields = () => {
  memKind.value = 'decision'
  memTitle.value = ''
  memContent.value = ''
  memTags.value = ''
}

watch(
  () => [
    props.session.id,
    props.session.blindMode,
    props.latestTurn?.id ?? '',
    props.session.columns.map((c) => `${c.id}:${c.providerId}:${c.modelId}`).join('|'),
  ],
  (nextKey, prevKey) => {
    if (prevKey !== undefined && JSON.stringify(nextKey) !== JSON.stringify(prevKey)) {
      resetMemoryDraftFields()
    }
  },
)

watch(
  () => [props.latestTurn, props.latestVerdict],
  () => {
    winnerColumnId.value = props.latestVerdict?.winnerColumnId ?? ''
    ratings.value = { ...(props.latestVerdict?.ratings ?? {}) }
    notes.value = props.latestVerdict?.notes ?? ''
  },
  { immediate: true },
)

watch(
  () => props.session.columns.map((c) => c.id).join(','),
  () => {
    if (
      winnerColumnId.value &&
      !props.latestVerdict?.winnerColumnId &&
      !props.session.columns.some((c) => c.id === winnerColumnId.value)
    ) {
      winnerColumnId.value = ''
    }
  },
)

const setRating = (colId: string, stars: number) => {
  ratings.value = { ...ratings.value, [colId]: stars }
}

const submitVerdict = async () => {
  if (!props.latestTurn) return
  await props.onSaveVerdict({
    turnId: props.latestTurn.id,
    winnerColumnId: winnerColumnId.value || undefined,
    ratings: ratings.value,
    notes: notes.value,
  })
}

const generateDraft = async () => {
  const d = await props.onLoadMemoryDraft(props.latestTurn?.id)
  memKind.value = d.kind
  memTitle.value = d.title
  memContent.value = d.content
  memTags.value = d.tags.join(', ')
}

const commitMemory = async () => {
  if (!memTitle.value.trim() || !memContent.value.trim()) return
  committingMem.value = true
  try {
    await props.onCommitMemory({
      turnId: props.latestTurn?.id,
      kind: memKind.value,
      title: memTitle.value.trim(),
      content: memContent.value.trim(),
      tags: memTags.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    })
  } finally {
    committingMem.value = false
  }
}
</script>

<template>
  <div class="hc-tab-pane">
    <div v-if="session.blindMode" class="hc-sub-card">
      <div class="hc-sub-title">盲测模式已开启</div>
      <p class="hc-muted" style="margin: 4px 0 8px">
        先完成选优评分后再揭晓各栏真实模型，避免品牌偏见。
      </p>
      <button class="dsh-btn dsh-btn-sm dsh-btn-primary" @click="props.onRevealBlind()">
        <Eye :size="12" />
        <span>立即揭晓真实模型</span>
      </button>
    </div>

    <div class="hc-sec-title">结果对比与隔离改动</div>
    <div class="hc-diff-actions">
      <button
        class="dsh-btn dsh-btn-sm"
        :disabled="latestRuns.length < 2"
        @click="props.onOpenTextDiff()"
      >
        <GitCompare :size="12" />
        <span>输出文本 Diff</span>
      </button>
      <button
        v-if="session.isolationMode === 'isolated-worktree'"
        class="dsh-btn dsh-btn-sm"
        @click="props.onCleanupIsolation()"
      >
        <Trash2 :size="12" />
        <span>清理隔离目录</span>
      </button>
    </div>

    <div
      v-if="session.isolationMode === 'isolated-worktree' && effectiveIsolationRuns.length"
      class="hc-iso-list"
      data-testid="hc-iso-list"
    >
      <div
        v-for="r in effectiveIsolationRuns"
        :key="r.id"
        class="hc-iso-row"
        :data-testid="`hc-iso-row-${r.columnId}`"
      >
        <span>
          {{ displayRunName(r) }} ({{ r.diffSummary.length }} 文件改动)
          <span
            v-if="r.diffSummary.some((f) => f.largeFileWarning)"
            class="dsh-badge dsh-badge-warn"
            title="包含超过 2MB 的大文件变更或基线跳过提示"
          >
            &gt;2MB
          </span>
        </span>
        <div class="hc-iso-btns">
          <button
            class="dsh-btn dsh-btn-sm"
            :data-testid="`hc-iso-diff-${r.columnId}`"
            @click="props.onOpenWorkspaceDiff(r.columnId)"
          >
            <FileDiff :size="12" />
            <span>Diff</span>
          </button>
          <button
            class="dsh-btn dsh-btn-sm dsh-btn-primary"
            :data-testid="`hc-iso-apply-${r.columnId}`"
            :disabled="!r.diffSummary.length"
            @click="props.onApplyWinner(r.columnId)"
          >
            <FolderCheck :size="12" />
            <span>应用</span>
          </button>
        </div>
      </div>
    </div>

    <div class="hc-sec-title">人工裁决与打分</div>
    <div v-if="latestTurn" class="hc-verdict-box">
      <label class="hc-field">
        <span>本轮胜出栏</span>
        <select v-model="winnerColumnId" class="dsh-select">
          <option value="">未选定</option>
          <option v-for="r in latestRuns" :key="r.id" :value="r.columnId">
            {{ displayRunName(r) }}
          </option>
        </select>
      </label>

      <div v-for="r in latestRuns" :key="r.id" class="hc-rating-row">
        <span>{{ displayRunName(r) }}</span>
        <div class="hc-stars">
          <button
            v-for="s in 5"
            :key="s"
            class="hc-star-btn"
            :data-filled="(ratings[r.columnId] ?? 0) >= s"
            @click="setRating(r.columnId, s)"
          >
            <Star :size="13" />
          </button>
        </div>
      </div>

      <textarea
        v-model="notes"
        class="dsh-textarea"
        rows="2"
        placeholder="记录选优原因、幻觉或工具踩坑备注..."
      />

      <button class="dsh-btn dsh-btn-sm dsh-btn-primary" @click="submitVerdict">
        保存裁决
      </button>
    </div>

    <div class="hc-sec-title">
      沉淀结论到 lan-memory
      <span class="dsh-badge" :class="memoryOnline ? 'dsh-badge-success' : ''">
        {{ memoryOnline ? '在线' : '离线降级' }}
      </span>
    </div>
    <div class="hc-mem-commit-box">
      <button class="dsh-btn dsh-btn-sm" @click="generateDraft">
        <Database :size="12" />
        <span>从本轮统计自动生成草稿</span>
      </button>

      <select v-model="memKind" class="dsh-select">
        <option value="decision">架构/选型决策 (decision)</option>
        <option value="pitfall">工具/模型避坑 (pitfall)</option>
        <option value="verified">已验证结论 (verified)</option>
      </select>

      <input v-model="memTitle" class="dsh-input" placeholder="记忆标题..." />
      <textarea v-model="memContent" class="dsh-textarea" rows="5" placeholder="Markdown 结论正文..." />
      <input v-model="memTags" class="dsh-input" placeholder="标签（逗号分隔）..." />

      <button
        class="dsh-btn dsh-btn-sm dsh-btn-primary"
        :disabled="committingMem || !memTitle.trim() || !memContent.trim()"
        @click="commitMemory"
      >
        {{ committingMem ? '提交中...' : '提交沉淀至 lan-memory' }}
      </button>

      <div v-if="latestVerdict?.memoryCommitStatus" class="hc-muted dsh-mono">
        上次提交状态: {{ latestVerdict.memoryCommitStatus }}
        <span v-if="latestVerdict.memoryCommitId">({{ latestVerdict.memoryCommitId }})</span>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hc-tab-pane {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-sec-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 12px;
  font-weight: 600;
  color: var(--dsw-alias-text-secondary);
  margin-top: 4px;
}

.hc-sub-card {
  padding: 8px 10px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
}

.hc-sub-title {
  font-size: 12px;
  font-weight: 600;
  margin-bottom: 4px;
}

.hc-muted {
  font-size: 11.5px;
  color: var(--dsw-alias-text-muted);
}

.hc-iso-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hc-iso-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 11.5px;
  padding: 2px 0;
}

.hc-diff-actions,
.hc-iso-btns {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
}

.hc-verdict-box,
.hc-mem-commit-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.hc-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  min-width: 0;
}

.hc-field select,
.hc-field input,
.hc-field textarea {
  width: 100%;
  min-width: 0;
}

.hc-rating-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 12px;
}

.hc-stars {
  display: flex;
  gap: 3px;
}

.hc-star-btn {
  border: none;
  background: transparent;
  padding: 2px;
  cursor: pointer;
  color: var(--dsw-alias-border-strong);
}

.hc-star-btn[data-filled='true'] {
  color: var(--dsw-alias-warn);
}
</style>
