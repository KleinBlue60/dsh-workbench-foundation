<script setup lang="ts">
import { useRouter } from 'vue-router'
import { useWorkbench } from '@workbench/client-sdk'
import type { SystemOverviewState } from '@workbench/shared'
import IconRender from '../components/IconRender.vue'

const router = useRouter()
const workbench = useWorkbench()
const { data: overview } = workbench.useState<SystemOverviewState>('sys:overview')

const openPage = (path: string) => {
  void router.push(path)
}
</script>

<template>
  <div class="dsh-standby-home">
    <div class="standby-card dsh-card">
      <div class="standby-header">
        <div class="standby-title">DSH Workbench Foundation</div>
        <div class="standby-meta">
          <span class="standby-dot" :data-online="workbench.connected.value" />
          <span>{{ workbench.connected.value ? '内核已连接' : '正在连接内核…' }}</span>
          <span v-if="overview" class="dsh-mono">:{{ overview.port }}</span>
        </div>
      </div>

      <p class="standby-desc">
        当前页面为工作台按需独立视图容器（日常多会话接力已收敛至 DSH 原生对话槽位）。请选择下方已挂载的独立扩展视图：
      </p>

      <div v-if="workbench.pages.value.length" class="standby-views">
        <button
          v-for="page in workbench.pages.value"
          :key="page.id"
          class="standby-view-item"
          @click="openPage(page.path)"
        >
          <IconRender :name="page.icon" :size="16" />
          <span class="standby-view-title">{{ page.title }}</span>
          <span class="standby-view-path dsh-mono">{{ page.path }}</span>
        </button>
      </div>
      <div v-else class="standby-empty">
        暂无已挂载的独立扩展视图。
      </div>
    </div>
  </div>
</template>

<style scoped>
.dsh-standby-home {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 100%;
  padding: 24px;
}

.standby-card {
  width: 100%;
  max-width: 520px;
  padding: 20px 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.standby-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.standby-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--dsw-alias-text-primary);
}

.standby-meta {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--dsw-alias-text-secondary);
}

.standby-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--dsw-alias-warn);
}

.standby-dot[data-online='true'] {
  background: var(--dsw-alias-success);
}

.standby-desc {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.6;
  color: var(--dsw-alias-text-secondary);
}

.standby-views {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.standby-view-item {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 12px;
  border: 1px solid var(--dsw-alias-border-subtle);
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-surface);
  color: var(--dsw-alias-text-primary);
  cursor: pointer;
  text-align: left;
  transition: background var(--dsw-transition-fast), border-color var(--dsw-transition-fast);
}

.standby-view-item:hover {
  background: var(--dsw-alias-bg-hover);
  border-color: var(--dsw-alias-border-strong);
}

.standby-view-title {
  font-size: 13px;
  font-weight: 500;
}

.standby-view-path {
  margin-left: auto;
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
}

.standby-empty {
  font-size: 12px;
  color: var(--dsw-alias-text-muted);
}
</style>
