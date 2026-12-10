<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { useWorkbench } from '@workbench/client-sdk'
import { BookmarkPlus, Database, FileText, Image, Paperclip, Send, Square, X } from 'lucide-vue-next'
import type { AttachmentItem, ColumnConfig, PromptPreset } from '../types.js'

const MAX_IMAGE_BYTES = 5 * 1024 * 1024 // 5MB cap to prevent base64 SQLite bloat

const props = defineProps<{
  sessionId?: string
  columns: ColumnConfig[]
  blindMode: boolean
  isRunning: boolean
  presets: PromptPreset[]
  cwd: string
  memoryOnline: boolean
  onReadFile: (relPath: string) => Promise<AttachmentItem>
  onSearchMemory: (query: string) => Promise<Array<{ id: string; title: string; summary: string }>>
  onSavePreset: (prompt: string) => void
}>()

const workbench = useWorkbench()

const emit = defineEmits<{
  (e: 'send', payload: { prompt: string; attachments: AttachmentItem[]; targetColumnId?: string }): void
  (e: 'abort-all'): void
}>()

const prompt = ref('')
const targetColumnId = ref('')
const attachments = ref<AttachmentItem[]>([])
const addMenuOpen = ref(false)
const fileRelPath = ref('')
const memQuery = ref('')
const memHits = ref<Array<{ id: string; title: string; summary: string }>>([])
const imageInputRef = ref<HTMLInputElement | null>(null)
const addWrapRef = ref<HTMLElement | null>(null)
const addBtnRef = ref<HTMLButtonElement | null>(null)
const isComposing = ref(false)

const onDocPointerDown = (ev: MouseEvent) => {
  if (!addMenuOpen.value) return
  const target = ev.target as Node | null
  if (addWrapRef.value && target && !addWrapRef.value.contains(target)) {
    addMenuOpen.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocPointerDown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocPointerDown)
})

const closePopoverIfOpen = (): boolean => {
  if (!addMenuOpen.value) return false
  addMenuOpen.value = false
  addBtnRef.value?.focus()
  return true
}

const duplicateModelIds = computed(() => {
  const counts = new Map<string, number>()
  for (const c of props.columns) {
    counts.set(c.modelId, (counts.get(c.modelId) ?? 0) + 1)
  }
  const dup = new Set<string>()
  for (const [m, cnt] of counts.entries()) {
    if (cnt > 1) dup.add(m)
  }
  return dup
})

const formatTargetOptionLabel = (col: ColumnConfig, idx: number) => {
  const letter = String.fromCharCode(65 + idx)
  if (props.blindMode) {
    return `候选 ${letter}`
  }
  if (duplicateModelIds.value.has(col.modelId)) {
    return `${col.modelId} (栏 ${letter})`
  }
  return col.modelId
}

watch(
  () => props.sessionId,
  (nextId, prevId) => {
    if (prevId !== undefined && nextId !== prevId) {
      targetColumnId.value = ''
      memHits.value = []
      addMenuOpen.value = false
    }
  },
)

watch(
  () => props.columns.map((c) => c.id).join(','),
  () => {
    if (targetColumnId.value && !props.columns.some((c) => c.id === targetColumnId.value)) {
      targetColumnId.value = ''
    }
  },
)

const handleSend = () => {
  const text = prompt.value.trim()
  if (!text || props.isRunning) return
  emit('send', {
    prompt: text,
    attachments: [...attachments.value],
    targetColumnId: targetColumnId.value || undefined,
  })
  prompt.value = ''
  attachments.value = []
}

const onKeydown = (e: KeyboardEvent) => {
  if (e.isComposing || isComposing.value || e.keyCode === 229) return
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    handleSend()
  }
}

const addWorkspaceFile = async () => {
  const rel = fileRelPath.value.trim()
  if (!rel) return
  try {
    const item = await props.onReadFile(rel)
    attachments.value.push(item)
    fileRelPath.value = ''
    addMenuOpen.value = false
  } catch {
    // Error handled by parent notify
  }
}

const onPickImage = (ev: Event) => {
  const inputEl = ev.target as HTMLInputElement
  const file = inputEl.files?.[0]
  // Always reset input value immediately so re-selecting the same file fires @change
  inputEl.value = ''
  if (!file) return

  if (file.size > MAX_IMAGE_BYTES) {
    const sizeMb = (file.size / (1024 * 1024)).toFixed(1)
    workbench.notify.warn(`图片 "${file.name}" (${sizeMb}MB) 超过 5MB 上限，请压缩后再附加`)
    return
  }

  const reader = new FileReader()
  reader.onload = () => {
    attachments.value.push({
      id: `img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      kind: 'image',
      name: file.name,
      mimeType: file.type,
      dataUrl: typeof reader.result === 'string' ? reader.result : undefined,
      textContent: `[Image attached: ${file.name} (${file.type || 'image'})]`,
    })
    addMenuOpen.value = false
  }
  reader.onerror = () => {
    workbench.notify.error(`读取图片 "${file.name}" 失败`)
  }
  reader.readAsDataURL(file)
}

const searchMem = async () => {
  memHits.value = await props.onSearchMemory(memQuery.value.trim())
}

const attachMemoryHit = (hit: { id: string; title: string; summary: string }) => {
  attachments.value.push({
    id: `mem_${hit.id}`,
    kind: 'memory',
    name: `记忆: ${hit.title}`,
    textContent: `[lan-memory: ${hit.title}]\n${hit.summary}`,
  })
  addMenuOpen.value = false
}

const applyPreset = (p: PromptPreset) => {
  prompt.value = p.prompt
  addMenuOpen.value = false
}

const removeAttachment = (id: string) => {
  attachments.value = attachments.value.filter((a) => a.id !== id)
}

const setDraftPrompt = (text: string) => {
  prompt.value = text
}

defineExpose({ setDraftPrompt, closePopoverIfOpen })
</script>

<template>
  <div class="hc-composer-float">
    <div class="hc-composer-card dsh-card">
      <!-- Attachment Chips -->
      <div v-if="attachments.length" class="hc-att-bar">
        <span v-for="att in attachments" :key="att.id" class="dsh-badge dsh-badge-brand">
          <Paperclip :size="10" />
          <span>{{ att.name }}</span>
          <button class="hc-chip-x" @click="removeAttachment(att.id)">
            <X :size="10" />
          </button>
        </span>
      </div>

      <textarea
        v-model="prompt"
        class="hc-composer-input"
        rows="2"
        placeholder="输入评测任务或追问（Enter 发送全部栏，Shift+Enter 换行）..."
        @compositionstart="isComposing = true"
        @compositionend="isComposing = false"
        @keydown="onKeydown"
      />

      <div class="hc-composer-foot">
        <div class="hc-composer-left">
          <select v-model="targetColumnId" class="dsh-select hc-target-select" title="发送目标">
            <option value="">群发全部 {{ columns.length }} 栏</option>
            <option v-for="(col, idx) in columns" :key="col.id" :value="col.id">
              仅发送: {{ formatTargetOptionLabel(col, idx) }}
            </option>
          </select>

          <div ref="addWrapRef" class="hc-add-wrap">
            <button
              ref="addBtnRef"
              type="button"
              class="dsh-btn dsh-btn-sm"
              data-testid="hc-composer-add-btn"
              :aria-expanded="addMenuOpen"
              aria-controls="hc-add-popover"
              @click="addMenuOpen = !addMenuOpen"
            >
              <Paperclip :size="12" />
              <span>Add +</span>
            </button>

            <div
              v-if="addMenuOpen"
              id="hc-add-popover"
              class="hc-add-popover dsh-card"
              data-testid="hc-add-popover"
            >
              <div class="hc-pop-section">
                <div class="hc-pop-title"><FileText :size="12" /> 附加项目文件 ({{ cwd }})</div>
                <div class="hc-pop-row">
                  <input
                    v-model="fileRelPath"
                    class="dsh-input hc-pop-input dsh-mono"
                    placeholder="如 package.json 或 src/index.ts"
                    @keydown.enter="
                      (ev) => {
                        if (ev.isComposing || ev.keyCode === 229) return
                        ev.preventDefault()
                        addWorkspaceFile()
                      }
                    "
                  />
                  <button class="dsh-btn dsh-btn-sm" @click="addWorkspaceFile">附加</button>
                </div>
              </div>

              <div class="hc-pop-section">
                <div class="hc-pop-title"><Image :size="12" /> 附加图片上下文</div>
                <input
                  ref="imageInputRef"
                  type="file"
                  accept="image/*"
                  data-testid="hc-composer-file-input"
                  style="display: none"
                  @change="onPickImage"
                />
                <button class="dsh-btn dsh-btn-sm" @click="imageInputRef?.click()">
                  选择本地图片...
                </button>
              </div>

              <div class="hc-pop-section">
                <div class="hc-pop-title">
                  <Database :size="12" /> 注入 lan-memory 记忆片段
                  <span v-if="!memoryOnline" class="dsh-badge">离线</span>
                </div>
                <div class="hc-pop-row">
                  <input
                    v-model="memQuery"
                    class="dsh-input hc-pop-input"
                    placeholder="关键词搜索记忆..."
                    @keydown.enter="
                      (ev) => {
                        if (ev.isComposing || ev.keyCode === 229) return
                        ev.preventDefault()
                        searchMem()
                      }
                    "
                  />
                  <button class="dsh-btn dsh-btn-sm" @click="searchMem">搜索</button>
                </div>
                <div v-if="memHits.length" class="hc-mem-hits">
                  <button
                    v-for="hit in memHits"
                    :key="hit.id"
                    class="hc-mem-hit"
                    @click="attachMemoryHit(hit)"
                  >
                    <strong>{{ hit.title }}</strong>
                    <span>{{ hit.summary.slice(0, 70) }}</span>
                  </button>
                </div>
              </div>

              <div v-if="presets.length" class="hc-pop-section">
                <div class="hc-pop-title">快速填入复测模板</div>
                <div class="hc-preset-chips">
                  <button
                    v-for="p in presets.slice(0, 6)"
                    :key="p.id"
                    class="dsh-btn dsh-btn-sm"
                    @click="applyPreset(p)"
                  >
                    {{ p.name }}
                  </button>
                </div>
              </div>
            </div>
          </div>

          <button
            v-if="prompt.trim()"
            class="dsh-btn dsh-btn-sm"
            title="保存当前提示词为复测模板"
            @click="onSavePreset(prompt.trim())"
          >
            <BookmarkPlus :size="12" />
            <span>存模板</span>
          </button>
        </div>

        <div class="hc-composer-right">
          <button
            v-if="isRunning"
            class="dsh-btn dsh-btn-sm dsh-btn-danger"
            @click="emit('abort-all')"
          >
            <Square :size="12" />
            <span>全部停止</span>
          </button>
          <button
            class="dsh-btn dsh-btn-sm dsh-btn-primary"
            :disabled="!prompt.trim() || isRunning"
            @click="handleSend"
          >
            <Send :size="12" />
            <span>并发评测</span>
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hc-composer-float {
  flex-shrink: 0;
  position: relative;
  z-index: 6;
  display: flex;
  justify-content: center;
  padding: 6px 16px 12px;
  pointer-events: none;
}

.hc-composer-card {
  width: min(780px, 100%);
  padding: 10px 12px;
  box-shadow: var(--dsw-alias-shadow-md);
  pointer-events: auto;
}

.hc-att-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
  margin-bottom: 6px;
}

.hc-chip-x {
  border: none;
  background: transparent;
  cursor: pointer;
  padding: 0;
  display: inline-flex;
  color: inherit;
}

.hc-composer-input {
  width: 100%;
  border: none;
  outline: none;
  resize: none;
  background: transparent;
  color: var(--dsw-alias-text-primary);
  font-size: 13px;
  line-height: 1.5;
}

.hc-composer-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 6px;
  padding-top: 6px;
  border-top: 1px solid var(--dsw-alias-border-subtle);
  flex-wrap: wrap;
}

.hc-composer-left,
.hc-composer-right {
  display: flex;
  align-items: center;
  gap: 6px;
}

.hc-target-select {
  width: auto;
  height: 26px;
  padding: 0 8px;
  font-size: 11.5px;
}

.hc-add-wrap {
  position: relative;
}

.hc-add-popover {
  position: absolute;
  bottom: 32px;
  left: 0;
  width: 340px;
  max-width: 85vw;
  padding: 10px;
  box-shadow: var(--dsw-alias-shadow-lg);
  z-index: 20;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-pop-section {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.hc-pop-title {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  font-weight: 600;
  color: var(--dsw-alias-text-secondary);
}

.hc-pop-row {
  display: flex;
  gap: 6px;
}

.hc-pop-input {
  height: 26px;
  padding: 2px 8px;
  font-size: 12px;
}

.hc-mem-hits {
  display: flex;
  flex-direction: column;
  gap: 4px;
  max-height: 130px;
  overflow-y: auto;
}

.hc-mem-hit {
  display: flex;
  flex-direction: column;
  text-align: left;
  padding: 5px 7px;
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-sm);
  background: var(--dsw-alias-bg-elevated);
  cursor: pointer;
  font-size: 11.5px;
}

.hc-mem-hit:hover {
  border-color: var(--dsw-alias-border-strong);
}

.hc-preset-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}
</style>
