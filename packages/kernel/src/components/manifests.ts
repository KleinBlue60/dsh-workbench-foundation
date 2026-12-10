import { Context, Service } from 'cordis'
import type { ComponentManifest } from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    componentRegistry: ComponentRegistryService
  }
}

export const STAGE1A_COMPONENT_MANIFESTS: readonly ComponentManifest[] = [
  {
    id: 'comp-transport',
    name: 'Transport Service',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['server', 'workbench'],
    requires: ['authPairing', 'storage', 'workbenchLogger'],
  },
  {
    id: 'comp-sync-log',
    name: 'Sync Log Service',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['syncLog'],
    requires: ['storage', 'server', 'workbench'],
  },
  {
    id: 'comp-auth-pairing',
    name: 'Auth & Pairing Service',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['authPairing'],
    requires: [],
  },
  {
    id: 'comp-storage',
    name: 'SQLite Storage Service',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['storage'],
    requires: [],
  },
  {
    id: 'comp-logger',
    name: 'Workbench Logger',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['workbenchLogger'],
    requires: [],
  },
  {
    id: 'comp-proc-runner',
    name: 'Process Runner',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['procRunner'],
    requires: [],
  },
  {
    id: 'comp-host-bridge',
    name: 'Host Bridge Protocol Endpoint',
    version: '0.1.0',
    kind: 'code',
    layer: 'kernel',
    runtime: 'kernel',
    provides: ['hostBridge'],
    requires: ['server', 'authPairing', 'workbenchLogger'],
  },
  {
    id: 'comp-sandbox',
    name: 'Workspace Isolation Sandbox',
    version: '0.1.0',
    kind: 'code',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['sandbox'],
    requires: ['procRunner'],
    optionalRequires: ['hostBridge'],
  },
  {
    id: 'comp-permission',
    name: 'Three-Layer Permission Engine',
    version: '0.1.0',
    kind: 'code',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['permission'],
    requires: ['storage'],
  },
  {
    id: 'comp-harness-profile',
    name: 'Declarative Harness Profiles',
    version: '0.1.0',
    kind: 'declarative',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['harnessProfile'],
    requires: ['storage'],
  },
  {
    id: 'comp-handoff',
    name: 'Artifact Handoff & Diff Bridge',
    version: '0.1.0',
    kind: 'code',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['handoff'],
    requires: [],
  },
  {
    id: 'comp-rule-pack',
    name: 'Declarative Rule Pack & Flow Validator',
    version: '0.1.0',
    kind: 'declarative',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['rulePack'],
    requires: [],
  },
  {
    id: 'comp-session-router',
    name: 'Multi-Session Router & Debounce Queue',
    version: '0.1.0',
    kind: 'code',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['sessionRouter'],
    requires: ['workbench', 'syncLog', 'permission', 'sandbox', 'handoff'],
    optionalRequires: ['rulePack'],
  },
  {
    id: 'comp-adapter-dsh',
    name: 'DSH Kernel Adapter',
    version: '0.1.0',
    kind: 'code',
    layer: 'adapter',
    runtime: 'kernel',
    provides: ['dshAdapter'],
    requires: ['hostBridge'],
    optionalRequires: ['sessionRouter'],
  },
]

export const STAGE1B_COMPONENT_MANIFESTS: readonly ComponentManifest[] = [
  {
    id: 'comp-approval-gate',
    name: 'Synchronous Approval & Merge Gate',
    version: '0.1.0',
    kind: 'code',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['approvalGate'],
    requires: ['workbench', 'syncLog', 'sandbox', 'sessionRouter'],
  },
  {
    id: 'comp-adapter-claude',
    name: 'Claude Code CLI Adapter',
    version: '0.1.0',
    kind: 'code',
    layer: 'adapter',
    runtime: 'kernel',
    provides: ['claudeAdapter'],
    requires: ['procRunner', 'sandbox', 'workbenchLogger'],
    optionalRequires: ['sessionRouter', 'approvalGate', 'harnessProfile'],
  },
]

export const STAGE1C_COMPONENT_MANIFESTS: readonly ComponentManifest[] = [
  {
    id: 'comp-slot-gateway',
    name: 'Native Slots State & Action Gateway',
    version: '0.1.0',
    kind: 'code',
    layer: 'capability',
    runtime: 'kernel',
    provides: ['slotGateway'],
    requires: [
      'workbench',
      'server',
      'sessionRouter',
      'permission',
      'harnessProfile',
      'approvalGate',
      'rulePack',
      'handoff',
      'sandbox',
      'syncLog',
    ],
    optionalRequires: ['hostBridge', 'pluginManager'],
  },
  {
    id: 'comp-step-chain',
    name: 'Vertical Step Chain Slot',
    version: '0.1.0',
    kind: 'code',
    layer: 'ui',
    runtime: 'renderer',
    provides: ['ui:stepChain'],
    requires: ['slotGateway'],
  },
  {
    id: 'comp-session-drawer',
    name: 'Isolated Session Drawer Slot',
    version: '0.1.0',
    kind: 'code',
    layer: 'ui',
    runtime: 'renderer',
    provides: ['ui:sessionDrawer'],
    requires: ['slotGateway'],
  },
  {
    id: 'comp-compare',
    name: 'On-Demand Harness Compare View',
    version: '0.1.0',
    kind: 'code',
    layer: 'ui',
    runtime: 'renderer',
    provides: ['ui:compareView'],
    requires: ['workbench', 'server'],
    optionalRequires: ['slotGateway'],
  },
]

export const STAGE1_COMPONENT_MANIFESTS: readonly ComponentManifest[] = [
  ...STAGE1A_COMPONENT_MANIFESTS,
  ...STAGE1B_COMPONENT_MANIFESTS,
  ...STAGE1C_COMPONENT_MANIFESTS,
]

export class ManifestValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ManifestValidationError'
  }
}

export function validateComponentGraph(manifests: readonly ComponentManifest[]): ComponentManifest[] {
  const byId = new Map<string, ComponentManifest>()
  const providerToId = new Map<string, string>()

  for (const m of manifests) {
    if (!m.id || !m.name || !m.version) {
      throw new ManifestValidationError(`Invalid ComponentManifest: missing id, name, or version`)
    }
    if (byId.has(m.id)) {
      throw new ManifestValidationError(`Duplicate ComponentManifest id "${m.id}"`)
    }
    byId.set(m.id, m)
    for (const cap of m.provides) {
      providerToId.set(cap, m.id)
    }
  }

  const state = new Map<string, 'visiting' | 'visited'>()
  const ordered: ComponentManifest[] = []

  const visit = (id: string, stack: string[]) => {
    const curState = state.get(id)
    if (curState === 'visited') return
    if (curState === 'visiting') {
      const cycleStart = stack.indexOf(id)
      const cycle = [...stack.slice(cycleStart), id].join(' -> ')
      throw new ManifestValidationError(`Circular component dependency detected: ${cycle}`)
    }
    const manifest = byId.get(id)!
    state.set(id, 'visiting')
    stack.push(id)

    for (const req of manifest.requires) {
      const depId = byId.has(req) ? req : providerToId.get(req)
      if (!depId) {
        throw new ManifestValidationError(
          `Component "${manifest.id}" requires missing capability "${req}"`,
        )
      }
      visit(depId, stack)
    }

    stack.pop()
    state.set(id, 'visited')
    ordered.push(manifest)
  }

  for (const m of manifests) {
    visit(m.id, [])
  }

  return ordered
}

/**
 * `comp-loader` manifest registry validating ComponentManifest graphs (DAG + runtime boundary).
 */
export class ComponentRegistryService extends Service {
  private manifests = new Map<string, ComponentManifest>()

  constructor(ctx: Context) {
    super(ctx, 'componentRegistry')
    for (const m of STAGE1_COMPONENT_MANIFESTS) {
      this.manifests.set(m.id, m)
    }
  }

  register(manifest: ComponentManifest): () => void {
    const candidate = [...this.manifests.values()].filter((x) => x.id !== manifest.id).concat(manifest)
    validateComponentGraph(candidate)
    return this.ctx.effect(() => {
      this.manifests.set(manifest.id, manifest)
      return () => {
        if (this.manifests.get(manifest.id) === manifest) {
          this.manifests.delete(manifest.id)
        }
      }
    }, `componentRegistry.register(${manifest.id})`)
  }

  get(id: string): ComponentManifest | undefined {
    return this.manifests.get(id)
  }

  list(): ComponentManifest[] {
    return validateComponentGraph([...this.manifests.values()])
  }
}
