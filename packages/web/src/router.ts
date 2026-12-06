import { createRouter, createWebHistory, type Router } from 'vue-router'
import type { RegisteredPageItem } from '@workbench/client-sdk'
import StandbyHomeView from './views/StandbyHomeView.vue'
import PluginPendingView from './views/PluginPendingView.vue'

function normalizeRoutePath(path: string): string {
  if (!path || path === '/') return '/'
  return path.replace(/\/+$/, '') || '/'
}

function matchesPagePath(pagePath: string, currentPath: string): boolean {
  const normPage = normalizeRoutePath(pagePath)
  const normCurrent = normalizeRoutePath(currentPath)
  return normCurrent === normPage || normCurrent.startsWith(`${normPage}/`)
}

export function createAppRouter(): Router {
  return createRouter({
    history: createWebHistory(),
    routes: [
      { path: '/', name: 'home', component: StandbyHomeView },
      // Keep /plugins/* URLs (and query params like ?embed=1&workspaceId=...) intact while WS registers or hot-reloads plugin pages
      { path: '/plugins/:pluginPath+', name: 'plugin-pending', component: PluginPendingView },
      { path: '/:pathMatch(.*)*', redirect: '/' },
    ],
  })
}

export function syncPluginRoutes(router: Router, pages: RegisteredPageItem[]): void {
  const prefix = 'plugin-page:'
  const activeRouteNames = new Set(pages.map((p) => `${prefix}${p.id}`))
  const currentFullPath = router.currentRoute.value.fullPath
  let removedCurrent = false

  for (const route of router.getRoutes()) {
    if (typeof route.name === 'string' && route.name.startsWith(prefix)) {
      if (!activeRouteNames.has(route.name)) {
        if (router.currentRoute.value.name === route.name) {
          removedCurrent = true
        }
        router.removeRoute(route.name)
      }
    }
  }

  for (const page of pages) {
    const routeName = `${prefix}${page.id}`
    if (!router.hasRoute(routeName)) {
      router.addRoute({
        path: page.path,
        name: routeName,
        component: page.component,
      })
    }
  }

  const currentPath = router.currentRoute.value.path
  const matched = pages.find((p) => matchesPagePath(p.path, currentPath))

  if (matched) {
    const targetName = `${prefix}${matched.id}`
    if (router.currentRoute.value.name !== targetName || removedCurrent) {
      void router.replace(currentFullPath)
    }
    return
  }

  // RT-12: During hot-reload removal, stay on the current fullPath (handed to PluginPendingView)
  // instead of kicking the user back to '/' and losing query params.
  if (removedCurrent) {
    void router.replace(currentFullPath)
  }
}
