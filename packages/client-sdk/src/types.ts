import type { Component, Ref } from 'vue'
import type {
  BuiltinRpcContracts,
  ClientEntryDescriptor,
  CommandMeta,
  PageMeta,
  SlotMeta,
  ThemeMode,
  WorkbenchSlotName,
} from '@workbench/shared'
import type { ClientDisposer } from './scope.js'

export interface ClientPageRegistration {
  path: string
  name: string
  title: string
  icon?: string
  order?: number
  component: Component
}

export interface ClientSlotRegistration {
  slot: WorkbenchSlotName
  order?: number
  component: Component
}

export interface ClientCommandRegistration {
  id: string
  title: string
  category?: string
  shortcut?: string
  run: () => unknown | Promise<unknown>
}

export interface RegisteredPageItem extends PageMeta {
  component: Component
}

export interface RegisteredSlotItem extends SlotMeta {
  component: Component
}

export interface RegisteredCommandItem extends CommandMeta {
  run: () => unknown | Promise<unknown>
}

export interface ToastItem {
  id: number
  type: 'info' | 'success' | 'warn' | 'error'
  message: string
  ts: number
}

export interface NotifyApi {
  info: (message: string) => void
  success: (message: string) => void
  warn: (message: string) => void
  error: (message: string) => void
}

export interface ThemeController {
  mode: Ref<ThemeMode>
  resolved: Ref<'light' | 'dark'>
  codeFontSize: Ref<number>
  setMode: (mode: ThemeMode) => void
  setCodeFontSize: (size: number) => void
}

export interface ScopedClient {
  readonly pluginId: string
  addPage: (page: ClientPageRegistration) => ClientDisposer
  addSlot: (slot: ClientSlotRegistration) => ClientDisposer
  addCommand: (cmd: ClientCommandRegistration) => ClientDisposer
  effect: (disposer: ClientDisposer) => ClientDisposer
  rpc: <M extends string>(
    method: M,
    params?: M extends keyof BuiltinRpcContracts ? BuiltinRpcContracts[M]['params'] : unknown,
  ) => Promise<M extends keyof BuiltinRpcContracts ? BuiltinRpcContracts[M]['result'] : any>
  useState: <T = unknown>(key: string, initialValue?: T) => {
    data: Ref<T | undefined>
    loading: Ref<boolean>
    version: Ref<number>
  }
  useResource: <T = unknown>(key: string, initialValue?: T) => {
    data: Ref<T | undefined>
    loading: Ref<boolean>
    version: Ref<number>
  }
  onEvent: (event: string, listener: (payload: unknown) => void) => ClientDisposer
  notify: NotifyApi
  theme: ThemeController
  navigate: (path: string) => void
}

export interface ClientPluginDefinition {
  __workbenchClientPlugin: true
  setup: (client: ScopedClient) => void | (() => void)
}

export type ClientPluginSetup = (client: ScopedClient) => void | (() => void)

export interface WorkbenchHostClient {
  connected: Ref<boolean>
  connecting: Ref<boolean>
  pages: Ref<RegisteredPageItem[]>
  slots: Ref<Record<string, RegisteredSlotItem[]>>
  commands: Ref<RegisteredCommandItem[]>
  entries: Ref<ClientEntryDescriptor[]>
  entryErrors: Ref<Record<string, string>>
  toasts: Ref<ToastItem[]>
  notify: NotifyApi
  theme: ThemeController
  setNavigator: (fn: (path: string) => void) => void
  navigate: (path: string) => void
  dismissToast: (id: number) => void
  connect: () => void
  disconnect: () => void
  rpc: <M extends string>(
    method: M,
    params?: M extends keyof BuiltinRpcContracts ? BuiltinRpcContracts[M]['params'] : unknown,
  ) => Promise<M extends keyof BuiltinRpcContracts ? BuiltinRpcContracts[M]['result'] : any>
  useState: <T = unknown>(key: string, initialValue?: T) => {
    data: Ref<T | undefined>
    loading: Ref<boolean>
    version: Ref<number>
  }
  useResource: <T = unknown>(key: string, initialValue?: T) => {
    data: Ref<T | undefined>
    loading: Ref<boolean>
    version: Ref<number>
  }
  onEvent: (event: string, listener: (payload: unknown) => void) => ClientDisposer
  registerBuiltinCommand: (cmd: Omit<RegisteredCommandItem, 'pluginId'>) => ClientDisposer
  executeCommand: (id: string) => Promise<void>
}
