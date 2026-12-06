<script setup lang="ts">
import { computed } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { ExternalLink, RefreshCw, RotateCcw, Search } from 'lucide-vue-next'
import { WorkbenchSlot, useWorkbench } from '@workbench/client-sdk'
import type { SystemOverviewState } from '@workbench/shared'
import IconRender from './IconRender.vue'

const emit = defineEmits<{
  (e: 'open-palette'): void
}>()

const route = useRoute()
const router = useRouter()
const workbench = useWorkbench()
const { data: overview } = workbench.useState<SystemOverviewState>('sys:overview')

const isInIframe = computed(() => {
  try {
    return window.self !== window.top
  } catch {
    return true
  }
})

const isEmbedded = computed(() => {
  const params = new URLSearchParams(window.location.search)
  return params.get('embed') === '1' || isInIframe.value
})

const currentTitle = computed(() => {
  const page = workbench.pages.value.find((p) => p.path === route.path)
  return page?.title ?? 'DSH Workbench'
})

const navigateTo = (path: string) => {
  void router.push(path)
}

const reloadApp = () => {
  window.location.reload()
}

function resolveParentTargetOrigin(): string {
  try {
    if (document.referrer) {
      const refOrigin = new URL(document.referrer).origin
      if (refOrigin && refOrigin !== 'null') return refOrigin
    }
  } catch {
    // Ignore malformed referrer
  }
  return window.location.origin
}

const restartWorkbench = () => {
  if (!isInIframe.value) return
  window.parent.postMessage({ type: 'dsh-workbench:restart' }, resolveParentTargetOrigin())
}

const openStandalone = () => {
  const url = new URL(window.location.href)
  if (overview.value?.port && String(overview.value.port) !== url.port) {
    url.port = String(overview.value.port)
  }
  url.searchParams.delete('embed')
  url.searchParams.delete('reload')
  window.open(url.toString(), '_blank', 'noopener,noreferrer')
}
</script>

<template>
  <div class="dsh-shell" :data-embed="isEmbedded">
    <div class="dsh-main">
      <header class="dsh-view-bar">
        <div class="view-bar-left">
          <button
            class="view-tab"
            :data-active="route.path === '/'"
            @click="navigateTo('/')"
          >
            <span>工作台视图</span>
          </button>

          <template v-if="workbench.pages.value.length">
            <span class="view-divider" />
            <button
              v-for="page in workbench.pages.value"
              :key="page.id"
              class="view-tab"
              :data-active="route.path === page.path"
              @click="navigateTo(page.path)"
            >
              <IconRender :name="page.icon" :size="14" />
              <span>{{ page.title }}</span>
            </button>
          </template>
          <span v-else class="view-title">{{ currentTitle }}</span>
        </div>

        <div class="view-bar-right">
          <WorkbenchSlot name="topbar.right" />
          <div class="status-pill" :title="workbench.connected.value ? '内核已连接' : '重连中'">
            <span class="status-dot" :data-online="workbench.connected.value" />
            <span v-if="overview" class="dsh-mono">:{{ overview.port }}</span>
          </div>
          <button class="dsh-btn dsh-btn-sm cmd-btn" title="命令面板 (Ctrl+K)" @click="emit('open-palette')">
            <Search :size="12" />
            <span class="dsh-kbd">Ctrl K</span>
          </button>
          <!-- RT-13: Only render kernel restart control inside real DSH host iframe -->
          <button
            v-if="isInIframe"
            class="dsh-btn dsh-btn-sm action-btn"
            title="重启工作台基座内核"
            @click="restartWorkbench"
          >
            <RotateCcw :size="12" />
            <span>重启</span>
          </button>
          <button
            v-if="isEmbedded"
            class="dsh-btn dsh-btn-sm action-btn"
            title="在浏览器新窗口打开（独立视图）"
            @click="openStandalone"
          >
            <ExternalLink :size="12" />
            <span>新窗口</span>
          </button>
          <button class="icon-btn" title="刷新当前页面" @click="reloadApp">
            <RefreshCw :size="14" />
          </button>
        </div>
      </header>

      <main class="dsh-content" :data-embed="isEmbedded">
        <slot />
      </main>
    </div>
  </div>
</template>

<style scoped>
.dsh-shell {
  display: flex;
  height: 100%;
  width: 100%;
  overflow: hidden;
  background: var(--dsw-alias-bg-canvas);
}

.dsh-main {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.dsh-view-bar {
  height: 40px;
  flex-shrink: 0;
  padding: 0 14px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-canvas);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.view-bar-left {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow-x: auto;
  scrollbar-width: none;
}

.view-bar-left::-webkit-scrollbar {
  display: none;
}

.view-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 26px;
  padding: 0 9px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}

.view-tab:hover {
  background: var(--dsw-alias-bg-hover);
  color: var(--dsw-alias-text-primary);
}

.view-tab[data-active='true'] {
  background: var(--dsw-alias-bg-active);
  color: var(--dsw-alias-text-primary);
  font-weight: 600;
}

.view-divider {
  width: 1px;
  height: 14px;
  background: var(--dsw-alias-border-subtle);
  margin: 0 4px;
  flex-shrink: 0;
}

.view-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dsw-alias-text-secondary);
}

.view-bar-right {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.status-pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 7px;
  border-radius: var(--dsw-radius-pill);
  border: 1px solid var(--dsw-alias-border-subtle);
  font-size: 11px;
  color: var(--dsw-alias-text-secondary);
}

.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-warn);
  flex-shrink: 0;
}

.status-dot[data-online='true'] {
  background: var(--dsw-alias-success);
}

.action-btn {
  padding: 0 8px;
  height: 26px;
  font-size: 11.5px;
  white-space: nowrap;
}

.icon-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
}

.icon-btn:hover {
  background: var(--dsw-alias-bg-hover);
  color: var(--dsw-alias-text-primary);
}

.dsh-content {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

@media (max-width: 780px) {
  .cmd-btn .dsh-kbd {
    display: none;
  }
}
</style>
