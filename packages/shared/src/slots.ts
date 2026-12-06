export type ThemeMode = 'light' | 'dark' | 'system'

export type WorkbenchSlotName =
  | 'sidebar.header'
  | 'sidebar.top'
  | 'sidebar.footer'
  | 'topbar.left'
  | 'topbar.right'
  | 'dashboard.widgets'
  | 'statusbar.left'
  | 'statusbar.right'
  | 'settings.section'
  | 'workspace.widgets'
  | 'workspace.header.actions'
  | 'channel.message.footer'
  | (string & {})

export interface PageMeta {
  id: string
  pluginId: string
  path: string
  name: string
  title: string
  icon?: string
  order: number
}

export interface CommandMeta {
  id: string
  pluginId: string
  title: string
  category?: string
  shortcut?: string
}

export interface SlotMeta {
  id: string
  pluginId: string
  slot: WorkbenchSlotName
  order: number
}
