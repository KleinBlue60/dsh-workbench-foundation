<script setup lang="ts">
import { useRouter } from 'vue-router'
import { Columns3 } from 'lucide-vue-next'

const props = defineProps<{
  workspaceId?: string
  workspace?: { id: string; name: string; cwd?: string }
}>()

const router = useRouter()

const openCompare = () => {
  void router.push({
    path: '/plugins/harness-compare',
    query: {
      ...(props.workspaceId ? { workspaceId: props.workspaceId } : {}),
      ...(props.workspace?.cwd ? { cwd: props.workspace.cwd } : {}),
    },
  })
}
</script>

<template>
  <button
    class="dsh-btn dsh-btn-sm"
    title="在同 Harness 下并发对比多个模型输出、工具调用与失败率"
    @click="openCompare"
  >
    <Columns3 :size="12" />
    <span>模型对比</span>
  </button>
</template>
