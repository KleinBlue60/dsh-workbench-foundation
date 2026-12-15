interface DshModuleLoaderPayload {
  id: string
  factory: (require: <T = any>(id: string) => T) => unknown
}

interface DshLayoutService {
  selectPanel?(panelId: string | null): void
  openPanel?(panelId: string): void
}

interface DshSidebarRightTabDefinition {
  id: string
  kind: string
  title?: () => string
}

interface DshSidebarRightTabsService {
  register?(definition: DshSidebarRightTabDefinition): (() => void) | { dispose?(): void }
}

interface Window {
  __ModuleLoader__: {
    load(payload: DshModuleLoaderPayload): void
  }
  __DSH_BRIDGE_DARK__?: boolean
  __dshBridgeTheme?: (mode: string) => void
}

declare module 'react' {
  export function createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown
  export function useState(initial?: null | undefined): [any, (next: any) => void]
  export function useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void]
  export function useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  export function useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  export function useCallback<T extends (...args: any[]) => any>(fn: T, deps: readonly unknown[]): T
  export function useRef(initial?: null | undefined): { current: any }
  export function useRef<T>(initial: T): { current: T }
}
