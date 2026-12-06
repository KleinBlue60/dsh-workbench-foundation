<script setup lang="ts">
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-vue-next'
import { useWorkbench } from '@workbench/client-sdk'

const workbench = useWorkbench()
</script>

<template>
  <div class="toast-host" aria-live="polite">
    <TransitionGroup name="toast">
      <div
        v-for="item in workbench.toasts.value"
        :key="item.id"
        class="toast-item dsh-card"
        :data-type="item.type"
      >
        <span class="toast-icon">
          <CheckCircle2 v-if="item.type === 'success'" :size="15" />
          <AlertTriangle v-else-if="item.type === 'warn'" :size="15" />
          <AlertCircle v-else-if="item.type === 'error'" :size="15" />
          <Info v-else :size="15" />
        </span>
        <span class="toast-msg">{{ item.message }}</span>
        <button class="toast-close" title="关闭" @click="workbench.dismissToast(item.id)">
          <X :size="13" />
        </button>
      </div>
    </TransitionGroup>
  </div>
</template>

<style scoped>
.toast-host {
  position: fixed;
  right: 18px;
  bottom: 38px;
  z-index: 1200;
  display: flex;
  flex-direction: column;
  gap: 8px;
  max-width: 380px;
  pointer-events: none;
}

.toast-item {
  pointer-events: auto;
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px 12px;
  background: var(--dsw-alias-bg-surface);
  border: 1px solid var(--dsw-alias-border-strong);
  box-shadow: var(--dsw-alias-shadow-md);
}

.toast-icon {
  display: flex;
  align-items: center;
  margin-top: 2px;
  color: var(--dsw-alias-info);
}

.toast-item[data-type='success'] .toast-icon {
  color: var(--dsw-alias-success);
}
.toast-item[data-type='warn'] .toast-icon {
  color: var(--dsw-alias-warn);
}
.toast-item[data-type='error'] .toast-icon {
  color: var(--dsw-alias-danger);
}

.toast-msg {
  flex: 1;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--dsw-alias-text-primary);
  word-break: break-word;
}

.toast-close {
  border: none;
  background: transparent;
  padding: 2px;
  border-radius: var(--dsw-radius-xs);
  color: var(--dsw-alias-text-muted);
  cursor: pointer;
}

.toast-close:hover {
  color: var(--dsw-alias-text-primary);
  background: var(--dsw-alias-bg-hover);
}

.toast-enter-active,
.toast-leave-active {
  transition: all 180ms ease;
}

.toast-enter-from,
.toast-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.97);
}
</style>
