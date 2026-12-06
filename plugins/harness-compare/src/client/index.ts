import { defineClientPlugin } from '@workbench/client-sdk'
import CompareArenaPage from './CompareArenaPage.vue'
import CompareDashboardWidget from './components/CompareDashboardWidget.vue'
import CompareStatusBadge from './components/CompareStatusBadge.vue'
import WorkspaceCompareAction from './components/WorkspaceCompareAction.vue'

function ensurePluginStyleMounted() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return
  const css = (window as unknown as { __HC_PLUGIN_STYLE_CSS__?: string }).__HC_PLUGIN_STYLE_CSS__
  if (!css) return
  const existing = document.querySelectorAll('style[data-plugin-style="harness-compare"]')
  const styleEl = existing[0] ?? document.createElement('style')
  for (let i = 1; i < existing.length; i += 1) {
    existing[i]?.remove()
  }
  styleEl.setAttribute('data-plugin-style', 'harness-compare')
  if (styleEl.textContent !== css) {
    styleEl.textContent = css
  }
  if (!styleEl.parentNode) {
    document.head.appendChild(styleEl)
  }
}

export default defineClientPlugin((client) => {
  ensurePluginStyleMounted()

  client.addPage({
    path: '/plugins/harness-compare',
    name: 'harness-compare',
    title: '模型对比台',
    icon: 'cpu',
    order: 15,
    component: CompareArenaPage,
  })

  client.addSlot({
    slot: 'workspace.header.actions',
    order: 20,
    component: WorkspaceCompareAction,
  })

  client.addSlot({
    slot: 'dashboard.widgets',
    order: 25,
    component: CompareDashboardWidget,
  })

  client.addSlot({
    slot: 'statusbar.right',
    order: 20,
    component: CompareStatusBadge,
  })

  client.addCommand({
    id: 'harness-compare.open',
    title: '打开多模型 Harness 对比台',
    category: '评测对比',
    run: () => {
      client.navigate('/plugins/harness-compare')
    },
  })

  client.addCommand({
    id: 'harness-compare.abortAll',
    title: '停止所有运行中的模型对比任务',
    category: '评测对比',
    run: async () => {
      try {
        const res = (await client.rpc('hc:run.abort', {})) as { abortedCount: number }
        client.notify.info(`已中止 ${res.abortedCount} 个运行任务`)
      } catch (err) {
        client.notify.error(err instanceof Error ? err.message : String(err))
      }
    },
  })

  return () => {
    if (typeof document !== 'undefined') {
      document
        .querySelectorAll('style[data-plugin-style="harness-compare"]')
        .forEach((el) => el.remove())
    }
  }
})
