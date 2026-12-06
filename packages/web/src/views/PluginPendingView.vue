<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { useWorkbench } from '@workbench/client-sdk'
import type { PluginNodeInfo } from '@workbench/shared'

const route = useRoute()
const router = useRouter()
const workbench = useWorkbench()
const { data: plugins } = workbench.useState<PluginNodeInfo[]>('sys:plugins')

const timedOut = ref(false)
let graceTimer: ReturnType<typeof setTimeout> | null = null

const clearGrace = () => {
  if (graceTimer) {
    clearTimeout(graceTimer)
    graceTimer = null
  }
}

const routePluginSlug = computed(() => {
  const m = /^\/plugins\/([^/?#]+)/.exec(route.path)
  return m?.[1]?.toLowerCase() ?? ''
})

const matchedPlugin = computed(() => {
  const slug = routePluginSlug.value
  if (!slug || !plugins.value?.length) return undefined
  return plugins.value.find((p) => {
    const idLower = p.id.toLowerCase()
    const nameLower = p.name.toLowerCase()
    const pkgShort = p.packageName.replace(/^@workbench\/plugin-/, '').toLowerCase()
    return idLower === slug || nameLower === slug || pkgShort === slug
  })
})

const matchedEntryError = computed(() => {
  const slug = routePluginSlug.value
  if (!slug) return undefined
  for (const [entryId, msg] of Object.entries(workbench.entryErrors.value)) {
    if (entryId.toLowerCase().includes(slug)) {
      return msg
    }
  }
  return undefined
})

const immediateFailureReason = computed(() => {
  if (matchedEntryError.value) {
    return `前端入口加载失败：${matchedEntryError.value}`
  }
  const plugin = matchedPlugin.value
  if (!plugin) return null
  if (!plugin.enabled || plugin.status === 'disabled') {
    return `插件 "${plugin.id}" 当前已禁用。`
  }
  if (plugin.status === 'failed') {
    return `插件 "${plugin.id}" 启动失败：${plugin.error || '未知错误'}`
  }
  return null
})

const showNotFound = computed(() => Boolean(immediateFailureReason.value) || timedOut.value)

const armGraceTimer = () => {
  clearGrace()
  timedOut.value = false
  if (immediateFailureReason.value) return
  // RT-11: Arm fallback timer in BOTH connected and disconnected states so offline WS never hangs forever.
  const delayMs = workbench.connected.value ? 1800 : 4000
  graceTimer = setTimeout(() => {
    timedOut.value = true
  }, delayMs)
}

watch(
  [
    () => workbench.connected.value,
    () => workbench.entries.value.length,
    () => route.path,
    () => immediateFailureReason.value,
  ],
  () => {
    armGraceTimer()
  },
  { immediate: true },
)

onUnmounted(() => {
  clearGrace()
})

const goHome = () => {
  void router.replace('/')
}

const reloadPage = () => {
  window.location.reload()
}
</script>

<template>
  <div class="dsh-plugin-pending">
    <div class="dsh-plugin-pending-card dsh-card">
      <template v-if="!showNotFound">
        <div class="dsh-plugin-pending-title">
          {{ workbench.connected.value ? '正在加载插件页面…' : '正在等待内核连接…' }}
        </div>
        <div class="dsh-plugin-pending-sub dsh-mono">{{ route.path }}</div>
      </template>
      <template v-else>
        <div class="dsh-plugin-pending-title">未找到插件页面</div>
        <div class="dsh-plugin-pending-sub">
          <template v-if="immediateFailureReason">
            {{ immediateFailureReason }}
          </template>
          <template v-else-if="!workbench.connected.value">
            与工作台内核 WebSocket 连接已断开，无法加载路径 <code class="dsh-mono">{{ route.path }}</code>。
          </template>
          <template v-else>
            路径 <code class="dsh-mono">{{ route.path }}</code> 对应的插件可能未安装、已禁用或加载失败。
          </template>
        </div>
        <div class="dsh-plugin-pending-actions">
          <button class="dsh-btn dsh-btn-primary dsh-btn-sm" @click="goHome">返回视图入口</button>
          <button class="dsh-btn dsh-btn-sm" @click="reloadPage">刷新重试</button>
        </div>
      </template>
    </div>
  </div>
</template>

<style scoped>
.dsh-plugin-pending {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 280px;
  padding: 24px;
}

.dsh-plugin-pending-card {
  max-width: 440px;
  width: 100%;
  padding: 20px 22px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.dsh-plugin-pending-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
}

.dsh-plugin-pending-sub {
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--dsw-alias-text-secondary);
  word-break: break-all;
}

.dsh-plugin-pending-actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
}
</style>
