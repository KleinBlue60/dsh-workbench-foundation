<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { Command, CornerDownLeft, Search } from 'lucide-vue-next'
import { useWorkbench } from '@workbench/client-sdk'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  (e: 'update:open', value: boolean): void
}>()

const workbench = useWorkbench()
const query = ref('')
const activeIdx = ref(0)
const inputRef = ref<HTMLInputElement | null>(null)

const filtered = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = workbench.commands.value
  if (!q) return list
  return list.filter(
    (c) =>
      c.title.toLowerCase().includes(q) ||
      (c.category ?? '').toLowerCase().includes(q) ||
      c.pluginId.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q),
  )
})

watch(
  () => props.open,
  async (val) => {
    if (val) {
      query.value = ''
      activeIdx.value = 0
      await nextTick()
      inputRef.value?.focus()
    }
  },
)

watch(filtered, (list) => {
  if (activeIdx.value >= list.length) {
    activeIdx.value = Math.max(0, list.length - 1)
  }
})

const close = () => emit('update:open', false)

const runItem = async (id: string) => {
  close()
  try {
    await workbench.executeCommand(id)
  } catch (err) {
    workbench.notify.error(err instanceof Error ? err.message : String(err))
  }
}

const onKeyDown = (e: KeyboardEvent) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault()
    emit('update:open', !props.open)
    return
  }
  if (!props.open) return
  if (e.key === 'Escape') {
    e.preventDefault()
    close()
  } else if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (filtered.value.length) {
      activeIdx.value = (activeIdx.value + 1) % filtered.value.length
    }
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (filtered.value.length) {
      activeIdx.value = (activeIdx.value - 1 + filtered.value.length) % filtered.value.length
    }
  } else if (e.key === 'Enter') {
    e.preventDefault()
    const item = filtered.value[activeIdx.value]
    if (item) void runItem(item.id)
  }
}

onMounted(() => window.addEventListener('keydown', onKeyDown))
onUnmounted(() => window.removeEventListener('keydown', onKeyDown))
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="palette-backdrop" @click.self="close">
      <div class="palette-dialog dsh-card" role="dialog" aria-label="命令面板">
        <div class="palette-search-row">
          <Search :size="15" class="palette-search-icon" />
          <input
            ref="inputRef"
            v-model="query"
            class="palette-input"
            type="text"
            placeholder="输入命令、插件名称或页面路径..."
          />
          <span class="dsh-kbd">ESC</span>
        </div>

        <div class="palette-list">
          <div v-if="!filtered.length" class="palette-empty">未找到匹配的命令</div>
          <button
            v-for="(cmd, idx) in filtered"
            :key="cmd.id"
            class="palette-item"
            :data-active="idx === activeIdx"
            @mouseenter="activeIdx = idx"
            @click="runItem(cmd.id)"
          >
            <div class="palette-item-left">
              <Command :size="13" class="palette-item-icon" />
              <span class="palette-item-title">{{ cmd.title }}</span>
              <span v-if="cmd.category" class="dsh-badge">{{ cmd.category }}</span>
            </div>
            <div class="palette-item-right">
              <span class="palette-plugin-tag">
                {{ cmd.pluginId === '__core__' ? '内核' : cmd.pluginId }}
              </span>
              <span v-if="cmd.shortcut" class="dsh-kbd">{{ cmd.shortcut }}</span>
              <CornerDownLeft v-if="idx === activeIdx" :size="13" class="palette-enter" />
            </div>
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
.palette-backdrop {
  position: fixed;
  inset: 0;
  z-index: 1100;
  background: rgba(0, 0, 0, 0.45);
  backdrop-filter: blur(4px);
  display: flex;
  justify-content: center;
  align-items: flex-start;
  padding-top: 13vh;
}

.palette-dialog {
  width: min(580px, calc(100vw - 32px));
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-strong);
  box-shadow: var(--dsw-alias-shadow-lg);
}

.palette-search-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 12px 14px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
}

.palette-search-icon {
  color: var(--dsw-alias-text-muted);
  flex-shrink: 0;
}

.palette-input {
  flex: 1;
  border: none;
  background: transparent;
  outline: none;
  font-size: 13.5px;
  color: var(--dsw-alias-text-primary);
}

.palette-list {
  max-height: 360px;
  overflow-y: auto;
  padding: 6px;
}

.palette-empty {
  padding: 28px 12px;
  text-align: center;
  color: var(--dsw-alias-text-muted);
  font-size: 12.5px;
}

.palette-item {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 9px 10px;
  border: none;
  border-radius: var(--dsw-radius-md);
  background: transparent;
  cursor: pointer;
  text-align: left;
}

.palette-item[data-active='true'] {
  background: var(--dsw-alias-bg-active);
}

.palette-item-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.palette-item-icon {
  color: var(--dsw-alias-text-secondary);
  flex-shrink: 0;
}

.palette-item-title {
  font-size: 13px;
  font-weight: 500;
  color: var(--dsw-alias-text-primary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.palette-item-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.palette-plugin-tag {
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
}

.palette-enter {
  color: var(--dsw-alias-text-primary);
}
</style>
