import { describe, expect, it } from 'vitest'
import type { PluginNodeInfo } from '@workbench/shared'
import type { RegisteredPageItem } from '@workbench/client-sdk'
import { resolvePluginPendingState } from '../src/views/plugin-pending-state.js'

function makePlugin(overrides: Partial<PluginNodeInfo> = {}): PluginNodeInfo {
  return {
    id: 'harness-compare',
    name: 'harness-compare',
    packageName: '@workbench/plugin-harness-compare',
    enabled: true,
    status: 'active',
    config: {},
    inject: [],
    entryCount: 1,
    routes: [],
    rpcMethods: [],
    stateKeys: [],
    ...overrides,
  }
}

function makePage(path: string): RegisteredPageItem {
  return {
    id: 'page_1',
    pluginId: 'harness-compare',
    path,
    name: 'harness-compare',
    title: 'Compare',
    order: 10,
    component: {},
  }
}

describe('PluginPendingView deterministic ready state machine', () => {
  it('stays in connecting state while WS is disconnected without timing out to 404', () => {
    const res = resolvePluginPendingState({
      routePath: '/plugins/harness-compare',
      connected: false,
      entrySyncReady: false,
      mountingEntries: [],
      pluginsLoading: true,
      plugins: undefined,
      pages: [],
      entryErrors: {},
    })
    expect(res.phase).toBe('connecting')
    expect(res.failureReason).toBeNull()
  })

  it('stays in loading state until entry:sync snapshot, mountingEntries, and sys:plugins all settle', () => {
    // 1. Connected but entry:sync snapshot not yet received
    expect(
      resolvePluginPendingState({
        routePath: '/plugins/harness-compare',
        connected: true,
        entrySyncReady: false,
        mountingEntries: [],
        pluginsLoading: false,
        plugins: [makePlugin()],
        pages: [],
        entryErrors: {},
      }).phase,
    ).toBe('loading')

    // 2. Snapshot received, async ESM import still in-flight
    expect(
      resolvePluginPendingState({
        routePath: '/plugins/harness-compare',
        connected: true,
        entrySyncReady: true,
        mountingEntries: ['harness-compare-1'],
        pluginsLoading: false,
        plugins: [makePlugin()],
        pages: [],
        entryErrors: {},
      }).phase,
    ).toBe('loading')

    // 3. sys:plugins still loading or target plugin status is loading
    expect(
      resolvePluginPendingState({
        routePath: '/plugins/harness-compare',
        connected: true,
        entrySyncReady: true,
        mountingEntries: [],
        pluginsLoading: false,
        plugins: [makePlugin({ status: 'loading' })],
        pages: [],
        entryErrors: {},
      }).phase,
    ).toBe('loading')

    // 4. Page already registered while router.replace() is flushing asynchronously -> never flash 404
    expect(
      resolvePluginPendingState({
        routePath: '/plugins/harness-compare',
        connected: true,
        entrySyncReady: true,
        mountingEntries: [],
        pluginsLoading: false,
        plugins: [makePlugin()],
        pages: [makePage('/plugins/harness-compare')],
        entryErrors: {},
      }).phase,
    ).toBe('loading')
  })

  it('resolves immediately to not-found once synced and settled with no matching route', () => {
    const res = resolvePluginPendingState({
      routePath: '/plugins/non-existent-plugin-xyz',
      connected: true,
      entrySyncReady: true,
      mountingEntries: [],
      pluginsLoading: false,
      plugins: [makePlugin()],
      pages: [makePage('/plugins/harness-compare')],
      entryErrors: {},
    })
    expect(res.phase).toBe('not-found')
    expect(res.failureReason).toBeNull()
  })

  it('surfaces disabled, failed, or entryErrors immediately as error', () => {
    const errEntry = resolvePluginPendingState({
      routePath: '/plugins/harness-compare',
      connected: true,
      entrySyncReady: true,
      mountingEntries: [],
      pluginsLoading: false,
      plugins: [makePlugin()],
      pages: [],
      entryErrors: { 'harness-compare-1': 'SyntaxError' },
    })
    expect(errEntry.phase).toBe('error')
    expect(errEntry.failureReason).toContain('SyntaxError')

    const disabledPlugin = resolvePluginPendingState({
      routePath: '/plugins/harness-compare',
      connected: true,
      entrySyncReady: false,
      mountingEntries: [],
      pluginsLoading: false,
      plugins: [makePlugin({ enabled: false, status: 'disabled' })],
      pages: [],
      entryErrors: {},
    })
    expect(disabledPlugin.phase).toBe('error')
    expect(disabledPlugin.failureReason).toContain('已禁用')

    const failedPlugin = resolvePluginPendingState({
      routePath: '/plugins/harness-compare',
      connected: true,
      entrySyncReady: false,
      mountingEntries: [],
      pluginsLoading: false,
      plugins: [makePlugin({ status: 'failed', error: 'Port conflict' })],
      pages: [],
      entryErrors: {},
    })
    expect(failedPlugin.phase).toBe('error')
    expect(failedPlugin.failureReason).toContain('Port conflict')
  })
})
