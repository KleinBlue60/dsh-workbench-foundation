import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  canPauseTask,
  canResumeTask,
  detectClientPauseIntent,
  detectSpecChangeIntent,
  filterTasksByProjectAndQuery,
  getDragBlockReason,
  isDragTransitionAllowed,
  isMutationBlockedOffline,
  isTaskGateBlocked,
  mapSessionAvatar,
  splitMessageSummary,
  summarizePool,
} from '../src/client/domain-helpers.js'
import type { HarnessNodeRecord, ProjectRecord, TaskRecord } from '../src/types.js'

const PKG_ROOT = resolve(import.meta.dirname, '..')
const CLIENT_BUNDLE_PATH = resolve(PKG_ROOT, 'lib', 'client.js')
const PKG_JSON_PATH = resolve(PKG_ROOT, 'package.json')

function makeTask(overrides: Partial<TaskRecord> = {}): TaskRecord {
  return {
    id: 'task_1',
    projectId: 'proj_mem',
    title: '记忆页分页导出',
    summary: '支持导出已确认记忆页',
    stage: 'developing',
    specVersion: 1,
    lockedSpecText: 'Spec v1',
    lockedSpecHash: 'abc123',
    paused: false,
    pausedAt: null,
    stoppedReason: null,
    stoppedNodeId: null,
    claimedByNodeId: 'dsh',
    assignedNodeId: 'dsh',
    reviewerNodeId: 'ag',
    deviceTestTarget: 'both',
    mustPreserveItemIds: [],
    acceptanceItems: [],
    reworkCount: 0,
    sameRootCauseStreak: 0,
    lastFailureFingerprint: null,
    fingerprintHistory: [],
    circuitBreakerReason: null,
    stoppedHeadSha: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function makeProject(overrides: Partial<ProjectRecord> = {}): ProjectRecord {
  return {
    id: 'proj_mem',
    name: '记忆项目',
    rootPath: 'D:\\项目文件\\antigravity\\记忆',
    isGitRepo: true,
    defaultBranch: 'main',
    status: 'active',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

function makeNode(overrides: Partial<HarnessNodeRecord> = {}): HarnessNodeRecord {
  return {
    id: 'dsh',
    displayName: '本机 DSH',
    kind: 'dsh_local',
    connState: 'active_online',
    loadState: 'idle',
    declaredCapabilities: ['改代码'],
    verifiedCapabilities: ['改代码'],
    maxConcurrency: 2,
    errorReason: null,
    lastHeartbeatAt: 2000,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  }
}

describe('Slice 4: DSH 0.3.x client bundle (node:vm contract)', () => {
  it('loads via window.__ModuleLoader__.load with externalized React 19 and reversible slots/styles', () => {
    const code = readFileSync(CLIENT_BUNDLE_PATH, 'utf8')
    const pkg = JSON.parse(readFileSync(PKG_JSON_PATH, 'utf8')) as {
      exports: Record<string, string>
      dependencies: Record<string, string>
      dsh?: { client?: { platform?: string; inject?: string[] } }
    }

    expect(pkg.exports['./client']).toBe('./lib/client.js')
    expect(Object.keys(pkg.dependencies)).toHaveLength(0)
    expect(pkg.dsh?.client?.platform).toBe('web')

    // Red-line static assertions on built client bundle
    expect(code).not.toMatch(/@deepseek-ai\/dsh-client-ui-primitives/i)
    expect(code).not.toMatch(/<iframe\b/i)
    expect(code).not.toMatch(/MOCK-ONLY/i)
    expect(code).not.toMatch(/\bnode:[a-z0-9_-]+/i)
    expect(code).not.toMatch(/@ts-(ignore|expect-error|nocheck)\b/)

    const requiredIds: string[] = []
    const headChildren: Array<{ id: string; textContent: string; parentNode: unknown }> = []
    const registeredSlots: Array<{ slotName: string; options: Record<string, unknown> }> = []
    const disposedSlots: string[] = []
    const effectDisposers: Array<() => void> = []

    const fakeHead = {
      appendChild(el: { id: string; textContent: string; parentNode: unknown }) {
        el.parentNode = fakeHead
        headChildren.push(el)
      },
      removeChild(el: { id: string }) {
        const idx = headChildren.findIndex((c) => c.id === el.id)
        if (idx >= 0) headChildren.splice(idx, 1)
      },
    }

    const fakeDocument = {
      hidden: false,
      head: fakeHead,
      body: { appendChild() {}, removeChild() {} },
      documentElement: { setAttribute() {}, removeAttribute() {} },
      getElementById(id: string) {
        return headChildren.find((c) => c.id === id) ?? null
      },
      createElement(tag: string) {
        return { tagName: tag.toUpperCase(), id: '', textContent: '', parentNode: null }
      },
      addEventListener() {},
      removeEventListener() {},
    }

    let loadedId = ''
    let loadedExports: { name?: string; apply?: (ctx: unknown) => void } | null = null

    const reactStub = {
      Fragment: Symbol('Fragment'),
      createElement: (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) => ({
        type,
        props: props ?? {},
        children,
      }),
      useState: (init: unknown) => [typeof init === 'function' ? (init as () => unknown)() : init, () => {}],
      useEffect: () => {},
      useLayoutEffect: () => {},
      useMemo: (fn: () => unknown) => fn(),
      useCallback: (fn: unknown) => fn,
      useRef: (init: unknown) => ({ current: init }),
    }
    const reactDomStub = {
      createPortal: (children: unknown, container: unknown) => ({ portal: true, children, container }),
    }

    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: { id: string; factory: (req: (id: string) => unknown) => { name?: string; apply?: (ctx: unknown) => void } }) {
            loadedId = entry.id
            loadedExports = entry.factory((spec: string) => {
              requiredIds.push(spec)
              if (spec === 'react') return reactStub
              if (spec === 'react-dom') return reactDomStub
              throw new Error(`Unexpected external require: ${spec}`)
            })
          },
        },
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener() {},
        removeEventListener() {},
        localStorage: { getItem: () => null, setItem() {} },
      },
      document: fakeDocument,
      navigator: { onLine: true },
      URL,
      console,
      setTimeout,
      clearTimeout,
    }

    vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })

    expect(loadedId).toBe('@workbench/dsh-task-board')
    expect(requiredIds).toContain('react')
    expect(requiredIds).toContain('react-dom')
    expect(loadedExports?.name).toBe('dsh-task-board-client')
    expect(typeof loadedExports?.apply).toBe('function')

    const fakeSlots = {
      inject(slotName: string, factory: () => () => void) {
        const dispose = factory()
        return () => {
          dispose?.()
          disposedSlots.push(`inject:${slotName}`)
        }
      },
      register(options: Record<string, unknown>) {
        const slotName = String(options.name ?? '')
        registeredSlots.push({ slotName, options })
        return () => disposedSlots.push(`reg:${slotName}`)
      },
    }

    const fakeCtx = {
      effect(factory: () => () => void) {
        effectDisposers.push(factory())
      },
      inject(_deps: string[], cb: (subCtx: unknown) => void) {
        cb({
          slots: fakeSlots,
          effect(factory: () => () => void) {
            effectDisposers.push(factory())
          },
        })
      },
    }

    loadedExports?.apply?.(fakeCtx)

    // Style injected & mapped to real DSH 0.3.x tokens
    expect(headChildren).toHaveLength(1)
    const css = headChildren[0]?.textContent ?? ''
    expect(css).toContain('.tb-root')
    expect(css).toContain('--dsw-alias-bg-base')
    expect(css).toContain('--dsw-specific-sidebar-fill')
    expect(css).toContain('body[data-ds-dark-theme]')
    expect(css).toContain('--dsh-frame-top-clearance')
    expect(css).toContain('--dsh-frame-chrome-top')
    expect(css).toContain('[data-platform="darwin"]')

    // Registered both sidebar.panellist and main slots
    expect(registeredSlots.map((s) => s.slotName)).toEqual(['sidebar.panellist', 'main'])
    expect(registeredSlots[0]?.options.id).toBe('dsh-task-board')
    expect(registeredSlots[1]?.options.key).toBe('dsh-task-board')

    // Hot-reload cleanup leaves zero residue
    for (const d of effectDisposers.reverse()) d()
    expect(headChildren).toHaveLength(0)
    expect(disposedSlots).toContain('reg:sidebar.panellist')
    expect(disposedSlots).toContain('reg:main')
  })
})

describe('Slice 4: §5.4 core interaction rules & domain helpers', () => {
  it('Rule 2: enforces strict pause state machine boundary and negation-aware intent', () => {
    expect(canPauseTask(makeTask({ stage: 'developing', claimedByNodeId: 'dsh' }))).toBe(true)
    expect(canPauseTask(makeTask({ stage: 'verifying', claimedByNodeId: 'ag' }))).toBe(true)

    expect(canPauseTask(makeTask({ stage: 'confirm', claimedByNodeId: null }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'queued', claimedByNodeId: null }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'developing', claimedByNodeId: null }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'testing', claimedByNodeId: 'dsh' }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'pr_open', claimedByNodeId: 'dsh' }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'done', claimedByNodeId: 'dsh' }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'cancelled', claimedByNodeId: 'dsh' }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'developing', stoppedReason: 'offline' }))).toBe(false)
    expect(canPauseTask(makeTask({ stage: 'developing', paused: true }))).toBe(false)

    expect(canResumeTask(makeTask({ paused: true }))).toBe(true)
    expect(canResumeTask(makeTask({ paused: true, stoppedReason: 'offline' }))).toBe(false)
    expect(canResumeTask(makeTask({ paused: false }))).toBe(false)

    expect(detectClientPauseIntent('暂停')).toBe(true)
    expect(detectClientPauseIntent('先暂停一下')).toBe(true)
    expect(detectClientPauseIntent('先别暂停')).toBe(false)
    expect(detectClientPauseIntent('不要暂停任务')).toBe(false)
    expect(detectClientPauseIntent("don't pause now")).toBe(false)
  })

  it('Rule 3: blocks mutations uniformly while offline or reconnecting', () => {
    expect(isMutationBlockedOffline('connected')).toBe(false)
    expect(isMutationBlockedOffline('reconnecting')).toBe(true)
    expect(isMutationBlockedOffline('offline')).toBe(true)
  })

  it('Rule 4: excludes orphan tasks from removed/archived projects and filters Chinese query', () => {
    const projectsById: Record<string, ProjectRecord | undefined> = {
      proj_mem: makeProject(),
      proj_arch: makeProject({ id: 'proj_arch', name: '旧项目', status: 'archived' }),
    }
    const tasks = [
      makeTask({ id: 't1', projectId: 'proj_mem', title: '支持中文检索分页' }),
      makeTask({ id: 't2', projectId: 'proj_arch', title: '归档项目任务' }),
      makeTask({ id: 't3', projectId: 'proj_missing', title: '孤儿任务' }),
    ]

    expect(filterTasksByProjectAndQuery(tasks, projectsById, 'all', '').map((t) => t.id)).toEqual([
      't1',
    ])
    expect(
      filterTasksByProjectAndQuery(tasks, projectsById, 'all', '中文检索').map((t) => t.id),
    ).toEqual(['t1'])
  })

  it('Rule 1 & controlled drag matrix + exact session avatar mapping', () => {
    expect(isTaskGateBlocked(makeTask({ circuitBreakerReason: 'oscillation' }), {})).toBe(true)
    expect(
      isTaskGateBlocked(makeTask(), {
        task_1: {
          passed: false,
          pathPolicyStatus: 'blocked',
          violationCount: 1,
          artifactHash: null,
          violations: ['hard_blocked'],
          updatedAt: 1,
        },
      }),
    ).toBe(true)

    expect(isDragTransitionAllowed(makeTask(), 'confirm', 'developing')).toBe(true)
    expect(isDragTransitionAllowed(makeTask(), 'testing', 'developing')).toBe(true)
    expect(isDragTransitionAllowed(makeTask(), 'verifying', 'confirm')).toBe(true)
    expect(isDragTransitionAllowed(makeTask(), 'confirm', 'testing')).toBe(false)
    expect(isDragTransitionAllowed(makeTask(), 'developing', 'testing')).toBe(false)
    expect(isDragTransitionAllowed(makeTask({ stoppedReason: 'offline' }), 'confirm', 'developing')).toBe(false)
    expect(getDragBlockReason(makeTask(), 'confirm', 'testing')).toContain('自动检查')

    const nodesById = {
      dsh: makeNode(),
      ag: makeNode({ id: 'ag', displayName: '反重力', kind: 'external_agent' }),
      cl: makeNode({ id: 'cl', displayName: 'Claude', kind: 'external_agent' }),
    }
    const av1 = mapSessionAvatar('ai', 'ag', 'sess_alpha_001', nodesById)
    const av2 = mapSessionAvatar('ai', 'cl', 'sess_beta_002', nodesById)
    expect(av1.sessionKey).toBe('sess_alpha_001')
    expect(av1.toneCls).toBe('is-ag')
    expect(av2.sessionKey).toBe('sess_beta_002')
    expect(av2.toneCls).toBe('is-cl')
    expect(mapSessionAvatar('human', 'owner', null, nodesById).toneCls).toBe('is-me')
    expect(detectSpecChangeIntent('改成支持多选导出', makeTask({ stage: 'developing' }))).toBe(true)
    expect(detectSpecChangeIntent('只是补充一句说明', makeTask({ stage: 'developing' }))).toBe(false)
    expect(splitMessageSummary('第一行摘要\n第二行\n第三行\n第四行\n第五行\n第六行').isLong).toBe(true)
    expect(summarizePool([nodesById.dsh, nodesById.ag]).ready).toBe(2)
  })
})
