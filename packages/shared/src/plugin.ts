import type { SerializedSchema } from './schema.js'

export type PluginStatus =
  | 'active'
  | 'pending'
  | 'disabled'
  | 'failed'
  | 'loading'

export interface PluginManifestMeta {
  displayName?: string
  description?: string
  category?: string
  icon?: string
}

export interface PluginNodeInfo {
  id: string
  name: string
  packageName: string
  enabled: boolean
  status: PluginStatus
  config: Record<string, unknown>
  schema?: SerializedSchema
  meta: PluginManifestMeta
  inject: string[]
  missingDeps: string[]
  error?: string
  errorStack?: string
  entriesCount: number
  rpcMethods: string[]
  stateKeys: string[]
  httpRoutes: string[]
  loadedAt?: number
}

export interface ClientEntryDescriptor {
  id: string
  pluginId: string
  pluginName: string
  url: string
  version: number
}

export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface LogEntry {
  id: number
  ts: number
  level: LogLevel
  scope: string
  message: string
  data?: unknown
}

export interface SystemOverviewState {
  mode: 'dev' | 'prod'
  host: string
  port: number
  startedAt: number
  uptimeSec: number
  nodeVersion: string
  platform: string
  pid: number
  wsClients: number
  pluginsTotal: number
  pluginsActive: number
  pluginsFailed: number
  pluginsDisabled: number
  servicesRegistered: string[]
}

export interface StorageEntryItem {
  key: string
  value: unknown
  updatedAt: number
}

export interface StorageNamespaceSnapshot {
  namespace: string
  entries: StorageEntryItem[]
}
