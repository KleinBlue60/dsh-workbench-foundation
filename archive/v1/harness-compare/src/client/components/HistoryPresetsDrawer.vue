<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { Bookmark, EyeOff, History, Play, Trash2, X } from 'lucide-vue-next'
import type { CompareSession, PromptPreset } from '../types.js'

const props = defineProps<{
  sessions: CompareSession[]
  activeSessionId: string
  presets: PromptPreset[]
  onSelectSession: (id: string) => void
  onDeleteSession: (id: string) => void
  onPersistTemp: (id: string) => void
  onApplyPreset: (preset: PromptPreset) => void
  onDeletePreset: (id: string) => void
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const tab = ref<'sessions' | 'presets'>('sessions')
const query = ref('')
const closeBtnRef = ref<HTMLButtonElement | null>(null)

onMounted(() => {
  void nextTick(() => closeBtnRef.value?.focus())
})

const filteredSessions = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return props.sessions
  return props.sessions.filter(
    (s) => s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q),
  )
})
</script>

<template>
  <div
    id="hc-history-backdrop"
    class="hc-left-backdrop"
    data-testid="hc-history-backdrop"
    @click.self="emit('close')"
  >
    <aside
      class="hc-left-drawer dsh-card"
      role="dialog"
      aria-modal="true"
      aria-label="会话历史与复测模板"
      tabindex="-1"
      data-testid="hc-history-drawer"
    >
      <header class="hc-drawer-head">
        <div class="hc-tabs">
          <button type="button" class="hc-tab" :data-active="tab === 'sessions'" @click="tab = 'sessions'">
            <History :size="13" />
            <span>对比会话 ({{ sessions.length }})</span>
          </button>
          <button type="button" class="hc-tab" :data-active="tab === 'presets'" @click="tab = 'presets'">
            <Bookmark :size="13" />
            <span>复测模板 ({{ presets.length }})</span>
          </button>
        </div>
        <button
          ref="closeBtnRef"
          type="button"
          class="icon-btn"
          data-testid="hc-history-close"
          aria-label="关闭历史抽屉"
          title="关闭历史抽屉 (Esc)"
          @click="emit('close')"
        >
          <X :size="14" />
        </button>
      </header>

      <div v-if="tab === 'sessions'" class="hc-drawer-body">
        <input v-model="query" class="dsh-input" placeholder="搜索会话标题或目录..." />
        <div class="hc-list">
          <div
            v-for="s in filteredSessions"
            :key="s.id"
            class="hc-item"
            :data-active="s.id === activeSessionId"
            @click="props.onSelectSession(s.id); emit('close')"
          >
            <div class="hc-item-top">
              <strong>{{ s.title }}</strong>
              <span v-if="s.temporary" class="dsh-badge"><EyeOff :size="10" /> 无痕</span>
            </div>
            <div class="hc-item-meta dsh-mono">
              {{ s.defaultEngine }} · {{ s.columns.length }} 栏 ·
              {{ new Date(s.updatedAt).toLocaleString() }}
            </div>
            <div class="hc-item-actions" @click.stop>
              <button
                v-if="s.temporary"
                class="dsh-btn dsh-btn-sm"
                @click="props.onPersistTemp(s.id)"
              >
                转存永久
              </button>
              <button
                class="dsh-btn dsh-btn-sm dsh-btn-danger"
                @click="props.onDeleteSession(s.id)"
              >
                <Trash2 :size="11" />
              </button>
            </div>
          </div>
        </div>
      </div>

      <div v-else class="hc-drawer-body">
        <div v-if="!presets.length" class="hc-empty-tip">
          可在底部输入框点击「存模板」，将常用评测问题沉淀为一键复测模板。
        </div>
        <div class="hc-list">
          <div v-for="p in presets" :key="p.id" class="hc-item">
            <div class="hc-item-top">
              <strong>{{ p.name }}</strong>
              <span class="dsh-badge">{{ p.isolationMode }}</span>
            </div>
            <div class="hc-item-meta">{{ p.prompt.slice(0, 120) }}</div>
            <div class="hc-item-actions">
              <button
                class="dsh-btn dsh-btn-sm dsh-btn-primary"
                @click="props.onApplyPreset(p); emit('close')"
              >
                <Play :size="11" />
                <span>填入对比</span>
              </button>
              <button class="dsh-btn dsh-btn-sm dsh-btn-danger" @click="props.onDeletePreset(p.id)">
                <Trash2 :size="11" />
              </button>
            </div>
          </div>
        </div>
      </div>
    </aside>
  </div>
</template>

<style scoped>
.hc-left-backdrop {
  position: fixed;
  inset: 0;
  z-index: 60;
  background: rgba(15, 23, 42, 0.38);
  display: flex;
}

.hc-left-drawer {
  width: min(360px, 92vw);
  height: 100%;
  border-radius: 0;
  border-left: none;
  display: flex;
  flex-direction: column;
}

.hc-drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 12px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
}

.hc-tabs {
  display: flex;
  gap: 4px;
}

.hc-tab {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 9px;
  border-radius: var(--dsw-radius-sm);
  border: none;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  font-size: 12px;
  cursor: pointer;
}

.hc-tab[data-active='true'] {
  background: var(--dsw-alias-bg-active);
  color: var(--dsw-alias-text-primary);
  font-weight: 600;
}

.icon-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-text-secondary);
}

.hc-drawer-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 10px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hc-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.hc-item {
  padding: 9px 10px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.hc-item[data-active='true'] {
  border-color: var(--dsw-alias-accent-solid);
}

.hc-item-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.hc-item-meta {
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
  word-break: break-word;
}

.hc-item-actions {
  display: flex;
  gap: 6px;
  margin-top: 4px;
}

.hc-empty-tip {
  padding: 20px;
  text-align: center;
  color: var(--dsw-alias-text-muted);
}
</style>
