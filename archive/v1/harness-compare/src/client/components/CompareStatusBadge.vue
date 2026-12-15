<script setup lang="ts">
import { useRouter } from 'vue-router'
import { useWorkbench } from '@workbench/client-sdk'
import { Cpu } from 'lucide-vue-next'
import type { CompareStatusSnapshot } from '../types.js'

const workbench = useWorkbench()
const router = useRouter()
const { data: status } = workbench.useState<CompareStatusSnapshot>('hc:status')
</script>

<template>
  <button
    class="hc-status-badge"
    :title="status?.dshDetail || '打开多模型 Harness 对比台'"
    @click="router.push('/plugins/harness-compare')"
  >
    <Cpu :size="11" />
    <span>对比台</span>
    <span v-if="status?.activeRuns" class="hc-active-count dsh-mono">
      {{ status.activeRuns }} 运行中
    </span>
  </button>
</template>

<style scoped>
.hc-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  background: transparent;
  color: var(--dsw-alias-text-secondary);
  font-size: 11px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: var(--dsw-radius-xs);
}

.hc-status-badge:hover {
  background: var(--dsw-alias-bg-hover);
  color: var(--dsw-alias-text-primary);
}

.hc-active-count {
  color: var(--dsw-alias-info);
  font-weight: 600;
}
</style>
