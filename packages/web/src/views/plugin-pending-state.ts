import type { PluginNodeInfo } from '@workbench/shared'
import type { RegisteredPageItem } from '@workbench/client-sdk'

function normalizeRoutePath(path: string): string {
  if (!path || path === '/') return '/'
  return path.replace(/\/+$/, '') || '/'
}

export function matchesPagePath(pagePath: string, currentPath: string): boolean {
  const normPage = normalizeRoutePath(pagePath)
  const normCurrent = normalizeRoutePath(currentPath)
  return normCurrent === normPage || normCurrent.startsWith(`${normPage}/`)
}

export type PluginPendingPhase = 'error' | 'connecting' | 'loading' | 'not-found'

export interface PluginPendingInput {
  routePath: string
  connected: boolean
  entrySyncReady: boolean
  mountingEntries: readonly string[]
  pluginsLoading: boolean
  plugins?: readonly PluginNodeInfo[]
  pages: readonly RegisteredPageItem[]
  entryErrors: Readonly<Record<string, string>>
}

export interface PluginPendingResolution {
  phase: PluginPendingPhase
  slug: string
  matchedPlugin?: PluginNodeInfo
  failureReason: string | null
}

export function extractPluginSlug(routePath: string): string {
  const m = /^\/plugins\/([^/?#]+)/.exec(routePath)
  return m?.[1]?.toLowerCase() ?? ''
}

export function resolvePluginPendingState(input: PluginPendingInput): PluginPendingResolution {
  const slug = extractPluginSlug(input.routePath)

  let matchedEntryError: string | undefined
  if (slug) {
    for (const [entryId, msg] of Object.entries(input.entryErrors)) {
      if (entryId.toLowerCase().includes(slug)) {
        matchedEntryError = msg
        break
      }
    }
  }

  const matchedPlugin =
    slug && input.plugins?.length
      ? input.plugins.find((p) => {
          const idLower = p.id.toLowerCase()
          const nameLower = p.name.toLowerCase()
          const pkgShort = p.packageName.replace(/^@workbench\/plugin-/, '').toLowerCase()
          return idLower === slug || nameLower === slug || pkgShort === slug
        })
      : undefined

  let failureReason: string | null = null
  if (matchedEntryError) {
    failureReason = `前端入口加载失败：${matchedEntryError}`
  } else if (matchedPlugin) {
    if (!matchedPlugin.enabled || matchedPlugin.status === 'disabled') {
      failureReason = `插件 "${matchedPlugin.id}" 当前已禁用。`
    } else if (matchedPlugin.status === 'failed') {
      failureReason = `插件 "${matchedPlugin.id}" 启动失败：${matchedPlugin.error || '未知错误'}`
    }
  }

  if (failureReason) {
    return { phase: 'error', slug, matchedPlugin, failureReason }
  }
  if (!input.connected) {
    return { phase: 'connecting', slug, matchedPlugin, failureReason: null }
  }
  const hasMatchedPage = input.pages.some((p) => matchesPagePath(p.path, input.routePath))
  if (
    !input.entrySyncReady ||
    input.mountingEntries.length > 0 ||
    input.pluginsLoading ||
    matchedPlugin?.status === 'loading' ||
    hasMatchedPage
  ) {
    return { phase: 'loading', slug, matchedPlugin, failureReason: null }
  }
  return { phase: 'not-found', slug, matchedPlugin, failureReason: null }
}
