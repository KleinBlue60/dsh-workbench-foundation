<script setup lang="ts">
import { useRouter } from 'vue-router'
import { useWorkbench } from '@workbench/client-sdk'
import { Columns3, Cpu, Database } from 'lucide-vue-next'
import type { CompareStatusSnapshot } from '../types.js'

const workbench = useWorkbench()
const router = useRouter()
const { data: status } = workbench.useState<CompareStatusSnapshot>('hc:status')
</script>

<template>
  <div class="dsh-card hc-dash-card">
    <div class="hc-dash-head">
      <div class="hc-dash-title">
        <Cpu :size="15" />
        <span>多模型 Harness 对比台</span>
      </div>
      <span class="dsh-badge" :class="status?.dshAvailable ? 'dsh-badge-success' : ''">
        {{ status?.dshAvailable ? 'DSH 就绪' : 'API 模式' }}
      </span>
    </div>

    <div class="hc-dash-stats dsh-mono">
      <span>会话: {{ status?.sessionCount ?? 0 }}</span>
      <span>渠道: {{ status?.providerCount ?? 0 }}</span>
      <span>运行中: {{ status?.activeRuns ?? 0 }}</span>
      <span class="hc-mem-tag">
        <Database :size="11" />
        {{ status?.memoryOnline ? '记忆在线' : '记忆离线' }}
      </span>
    </div>

    <button
      class="dsh-btn dsh-btn-sm dsh-btn-primary"
      @click="router.push('/plugins/harness-compare')"
    >
      <Columns3 :size="12" />
      <span>打开对比工作台</span>
    </button>
  </div>
</template>

<style scoped>
.hc-dash-card {
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hc-dash-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.hc-dash-title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-weight: 600;
}

.hc-dash-stats {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 11.5px;
  color: var(--dsw-alias-text-secondary);
}

.hc-mem-tag {
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>
