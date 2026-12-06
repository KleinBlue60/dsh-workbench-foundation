<script setup lang="ts">
import { onUnmounted, provide, ref, watch } from 'vue'
import { useRouter } from 'vue-router'
import { provideWorkbench, type WorkbenchHostClient } from '@workbench/client-sdk'
import AppShell from './components/AppShell.vue'
import CommandPalette from './components/CommandPalette.vue'
import ToastHost from './components/ToastHost.vue'
import { syncPluginRoutes } from './router.js'

const props = defineProps<{
  client: WorkbenchHostClient
}>()

const router = useRouter()
const paletteOpen = ref(false)

provideWorkbench(props.client)
provide('workbench:open-palette', () => {
  paletteOpen.value = true
})

props.client.setNavigator((path) => {
  void router.push(path)
})

const disposers = [
  props.client.registerBuiltinCommand({
    id: 'core.nav.home',
    title: '前往 工作台视图入口',
    category: '导航',
    run: () => router.push('/'),
  }),
]

watch(
  () => props.client.pages.value,
  (list) => {
    syncPluginRoutes(router, list)
  },
  { immediate: true },
)

onUnmounted(() => {
  disposers.forEach((d) => d())
})
</script>

<template>
  <AppShell @open-palette="paletteOpen = true">
    <router-view />
  </AppShell>
  <CommandPalette v-model:open="paletteOpen" />
  <ToastHost />
</template>
