import { execFileSync } from 'node:child_process'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import WebSocket from 'ws'
import type { ServerToClientFrame } from '@workbench/shared'

export class FakeDshCordisCtx {
  private services = new Map<string, any>()
  private listeners = new Map<string, Set<(...args: any[]) => any>>()
  private disposers: Array<() => any> = []

  provide(name: string, impl: any) {
    this.services.set(name, impl)
  }

  get(name: string) {
    return this.services.get(name)
  }

  effect(fn: () => any) {
    const cleanup = fn()
    if (typeof cleanup === 'function') this.disposers.push(cleanup)
    return () => {}
  }

  inject(deps: string[], fn: (scoped: any) => any) {
    for (const d of deps) {
      if (!this.services.has(d)) return () => {}
    }
    const scoped: any = {
      effect: (inner: () => any) => this.effect(inner),
      on: (event: string, handler: (...args: any[]) => any) => this.on(event, handler),
    }
    for (const d of deps) scoped[d] = this.services.get(d)
    const res = fn(scoped)
    if (typeof res === 'function') this.disposers.push(res)
    return () => {}
  }

  on(event: string, handler: (...args: any[]) => any) {
    let set = this.listeners.get(event)
    if (!set) {
      set = new Set()
      this.listeners.set(event, set)
    }
    set.add(handler)
    return () => {
      set?.delete(handler)
    }
  }

  emit(event: string, ...args: any[]) {
    const errors: unknown[] = []
    for (const fn of [...(this.listeners.get(event) ?? [])]) {
      try {
        fn(...args)
      } catch (err) {
        errors.push(err)
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, `Listener errors on ${event}`)
    }
  }

  async waterfall(event: string, req: any, terminal: () => Promise<any>) {
    const handlers = [...(this.listeners.get(event) ?? [])]
    let idx = 0
    const next = async (): Promise<any> => {
      if (idx < handlers.length) {
        const h = handlers[idx++]!
        return await h(req, next)
      }
      return await terminal()
    }
    return await next()
  }

  async dispose() {
    for (const d of this.disposers.reverse()) {
      await d()
    }
    this.disposers = []
  }
}

export class WsRecorder {
  private ws: WebSocket
  public frames: ServerToClientFrame[] = []
  private waiters: Array<() => void> = []

  constructor(url: string, token: string) {
    this.ws = new WebSocket(url, ['workbench.v1', `wb-token.${token}`])
    this.ws.on('message', (raw) => {
      const f = JSON.parse(raw.toString()) as ServerToClientFrame
      this.frames.push(f)
      for (const w of this.waiters) w()
    })
  }

  async open(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return
    await new Promise<void>((res, rej) => {
      this.ws.once('open', () => res())
      this.ws.once('error', rej)
    })
  }

  async waitForCount(predicate: (f: ServerToClientFrame) => boolean, count: number, timeoutMs = 3000) {
    if (this.frames.filter(predicate).length >= count) return
    await new Promise<void>((res, rej) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== check)
        rej(new Error(`Timed out waiting for ${count} matching WS frames`))
      }, timeoutMs)
      const check = () => {
        if (this.frames.filter(predicate).length >= count) {
          clearTimeout(timer)
          this.waiters = this.waiters.filter((x) => x !== check)
          res()
        }
      }
      this.waiters.push(check)
    })
  }

  close() {
    this.ws.close()
  }
}

export function createFakeDshHostServices(
  fakeCtx: FakeDshCordisCtx,
  options?: { withWorktrees?: boolean },
) {
  let seq = 0
  let deprecatedCreateCalled = false
  let selectModelCalled = false
  const sessionMap = new Map<string, any>()
  const workspaces = new Map<string, { id: string; path: string; title: string }>([
    ['ws_main', { id: 'ws_main', path: join(tmpdir(), 'ws-main-placeholder'), title: 'Main' }],
  ])
  const presetStore = new Map<string, string>()
  const promptCalls: Array<{ request: any; hasSignal: boolean }> = []
  const worktreeCalls: Array<{ op: string; args: any }> = []
  const responderRef: {
    onPrompt?: (request: any, session: any) => void | Promise<void>
  } = {}

  const sessions = {
    create() {
      deprecatedCreateCalled = true
      throw new Error('Deprecated Session.create() must never be called')
    },
    get(id: string) {
      return sessionMap.get(id)
    },
    list() {
      return [...sessionMap.values()]
    },
  }

  const sessionController = {
    async list(signal?: AbortSignal) {
      signal?.throwIfAborted()
      return [...sessionMap.values()].map((s) => ({
        sessionId: s.id,
        cwd: s.header.cwd,
        title: s.title,
        updatedAt: s.header.updatedAt,
        running: s.running,
      }))
    },
    async create(req: any) {
      if (req.workspaceId !== undefined && req.cwd !== undefined) {
        throw new Error('session.create accepts workspaceId or cwd, not both')
      }
      const id = `dsh_s_${++seq}`
      const cwd = req.workspaceId ? workspaces.get(req.workspaceId)?.path : req.cwd
      const record = {
        id,
        title: req.title,
        header: { id, cwd, updatedAt: Date.now() },
        running: false,
      }
      sessionMap.set(id, record)
      return { sessionId: id, cwd }
    },
    async prompt(req: any, signal: AbortSignal) {
      signal.throwIfAborted()
      promptCalls.push({ request: req, hasSignal: Boolean(signal) })
      const session = sessionMap.get(req.sessionId)
      if (!session) throw new Error(`Session ${req.sessionId} not found`)
      session.running = true
      if (responderRef.onPrompt) {
        queueMicrotask(() => {
          void responderRef.onPrompt?.(req, session)
        })
      }
      return { accepted: true }
    },
    async cancel({ sessionId }: { sessionId: string }) {
      const s = sessionMap.get(sessionId)
      if (s) s.running = false
      return { accepted: true }
    },
    selectModel() {
      selectModelCalled = true
      throw new Error('selectModel must never be called')
    },
  }

  const workspaceRegistry = {
    list: () => [...workspaces.values()],
    get: (id: string) => workspaces.get(id),
  }

  const tools = { list: () => ['read_file', 'apply_patch'] }

  const permissionPresets = {
    names: ['read-only', 'workspace-write', 'auto'],
    current: (session: any) => presetStore.get(session.id) ?? 'workspace-write',
    set: (session: any, name: string) => {
      if (!permissionPresets.names.includes(name)) throw new Error(`Unknown preset ${name}`)
      presetStore.set(session.id, name)
    },
  }

  const approval = {
    async requestApproval(req: any) {
      return await fakeCtx.waterfall('approval/request', req, async () => 'approved')
    },
    async requestQuestion(req: any) {
      return await fakeCtx.waterfall('user-questions/request', req, async () => ({ answer: 'yes' }))
    },
  }

  fakeCtx.provide('sessionController', sessionController)
  fakeCtx.provide('sessions', sessions)
  fakeCtx.provide('workspaceRegistry', workspaceRegistry)
  fakeCtx.provide('tools', tools)
  fakeCtx.provide('permissionPresets', permissionPresets)
  fakeCtx.provide('approval', approval)

  if (options?.withWorktrees) {
    fakeCtx.provide('worktrees', {
      async create(target: any, req: any) {
        worktreeCalls.push({ op: 'create', args: { target, req } })
        return { path: join(tmpdir(), 'dsh-wt-mock'), branch: req?.name || 'dsh-mock', baseCommit: 'HEAD' }
      },
      async enter(agent: any) {
        worktreeCalls.push({ op: 'enter', args: agent })
      },
      async exit(agent: any) {
        worktreeCalls.push({ op: 'exit', args: agent })
      },
      async restore(agent: any, req: any) {
        worktreeCalls.push({ op: 'restore', args: { agent, req } })
        return { path: req.path, recreated: false }
      },
      async cleanupOf(session: any) {
        worktreeCalls.push({ op: 'cleanupOf', args: session.id })
        return { status: 'done' }
      },
    })
  }

  return {
    sessionMap,
    presetStore,
    promptCalls,
    worktreeCalls,
    approval,
    responderRef,
    wasDeprecatedCreateCalled: () => deprecatedCreateCalled,
    wasSelectModelCalled: () => selectModelCalled,
  }
}

export function gitSync(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
  }).trim()
}

export function initTempGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  gitSync(dir, ['init'])
  gitSync(dir, ['config', 'user.email', 'test@workbench.local'])
  gitSync(dir, ['config', 'user.name', 'Workbench Test'])
  writeFileSync(join(dir, 'README.md'), '# Sample Repo\n', 'utf8')
  mkdirSync(join(dir, 'src'), { recursive: true })
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const v = 1\n', 'utf8')
  gitSync(dir, ['add', '.'])
  gitSync(dir, ['commit', '-m', 'init'])
}

export function collectFilesRecursive(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectFilesRecursive(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}
