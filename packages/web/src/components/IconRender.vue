<script setup lang="ts">
import { computed, type Component } from 'vue'
import {
  Activity,
  Box,
  Cpu,
  Database,
  Folder,
  Globe,
  LayoutDashboard,
  Puzzle,
  Settings,
  Shield,
  Sparkles,
  Terminal,
  Wrench,
  Zap,
} from 'lucide-vue-next'

const props = withDefaults(
  defineProps<{
    name?: string
    size?: number
  }>(),
  {
    name: 'puzzle',
    size: 16,
  },
)

const ICON_MAP: Record<string, Component> = {
  'layout-dashboard': LayoutDashboard,
  dashboard: LayoutDashboard,
  puzzle: Puzzle,
  terminal: Terminal,
  logs: Terminal,
  database: Database,
  storage: Database,
  settings: Settings,
  activity: Activity,
  monitor: Activity,
  sparkles: Sparkles,
  cpu: Cpu,
  box: Box,
  zap: Zap,
  shield: Shield,
  globe: Globe,
  folder: Folder,
  wrench: Wrench,
}

const iconComponent = computed(() => {
  const clean = (props.name || 'puzzle').replace(/^lucide:/, '').toLowerCase()
  return ICON_MAP[clean] ?? Puzzle
})
</script>

<template>
  <component :is="iconComponent" :size="size" :stroke-width="1.8" />
</template>
