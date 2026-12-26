import { existsSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  admitCuaOwnerRequest,
  apply,
  type CuaTrajectoryStep,
  type DshCordisContextLike,
  type DshCuaServiceLike,
} from '../src/index.js'

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')

function makeMockRes() {
  let status = 0
  let headers: Record<string, string> = {}
  let raw = ''
  const res = {
    writeHead(code: number, hdrs?: Record<string, string>) {
      status = code
      headers = hdrs ?? {}
      return res
    },
    end(chunk?: string) {
      if (chunk) raw += chunk
    },
  }
  return {
    res: res as unknown as ServerResponse,
    getStatus: () => status,
    getHeaders: () => headers,
    getRaw: () => raw,
    getJson: () => JSON.parse(raw || '{}') as Record<string, unknown>,
  }
}

describe('@workbench/dsh-cua-mobile-view plugin', () => {
  it('complies with DSH 0.3.x/0.4.x manifest rules and has no top-level export const inject', () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')) as {
      name: string
      engines?: { dsh?: string }
      dependencies?: Record<string, string>
      scripts?: { build?: string; typecheck?: string }
    }
    expect(pkg.name).toBe('@workbench/dsh-cua-mobile-view')
    expect(pkg.engines?.dsh).toBe('^0.3.0-rc.1 || ^0.4.0-alpha.1')
    expect(pkg.dependencies).toEqual({})
    expect(pkg.scripts?.build).toBeTruthy()
    expect(pkg.scripts?.typecheck).toBeTruthy()

    const src = readFileSync(resolve(PKG_ROOT, 'src', 'index.ts'), 'utf8')
    expect(/^\s*export\s+const\s+inject\b/m.test(src)).toBe(false)
  })

  it('enforces fail-closed Owner-only admission (rejects ?token=, non-owner, missing admit, truthy rejection)', async () => {
    const req = { headers: {}, method: 'GET', url: '/api/cua-mobile/status' } as IncomingMessage

    for (const leakyUrl of [
      '/api/cua-mobile/status?token=leak',
      '/api/cua-mobile/status?TOKEN=leak',
      '/api/cua-mobile/status?Token=leak',
      '/api/cua-mobile/status?foo=1&ToKeN=leak',
    ]) {
      const qRes = makeMockRes()
      expect(
        await admitCuaOwnerRequest(
          { admit: async () => ({ peer: { principal: { kind: 'owner' } } }) },
          { ...req, url: leakyUrl } as IncomingMessage,
          qRes.res,
        ),
      ).toBe(false)
      expect(qRes.getStatus()).toBe(400)
      expect(qRes.getJson().code).toBe('TOKEN_IN_QUERY_FORBIDDEN')
    }

    for (const badPeer of [null, {}, { foo: 1 }, { principal: { kind: 'share-viewer' } }]) {
      const r = makeMockRes()
      expect(await admitCuaOwnerRequest(undefined, req, r.res, badPeer)).toBe(false)
      expect(r.getStatus()).toBe(403)
    }

    const noAdmitRes = makeMockRes()
    expect(await admitCuaOwnerRequest(undefined, req, noAdmitRes.res)).toBe(false)
    expect(noAdmitRes.getStatus()).toBe(503)

    const truthyRejRes = makeMockRes()
    expect(
      await admitCuaOwnerRequest({ admit: async () => ({ rejection: 401 }) }, req, truthyRejRes.res),
    ).toBe(false)
    expect(truthyRejRes.getStatus()).toBe(401)

    const okOwnerRes = makeMockRes()
    expect(
      await admitCuaOwnerRequest(
        { admit: async () => ({ peer: { principal: { kind: 'owner' } } }) },
        req,
        okOwnerRes.res,
      ),
    ).toBe(true)
  })

  it('serves low-FPS cached snapshots, blocks disallowed MIME types, bounds trajectory, and renders mobile HTML', async () => {
    let clock = 1_700_000_000_000
    let captureCount = 0
    let mimeToReturn = 'image/png'
    const trajectoryListeners = new Set<(step: CuaTrajectoryStep) => void>()

    const fakeCua: DshCuaServiceLike = {
      async captureSnapshot() {
        captureCount += 1
        return {
          mimeType: mimeToReturn,
          data: Buffer.from(`png-frame-${captureCount}`),
          width: 1280,
          height: 720,
          windowTitle: 'VS Code <unsafe>',
          capturedAtMs: clock,
        }
      },
      onTrajectory(fn) {
        trajectoryListeners.add(fn)
        return () => trajectoryListeners.delete(fn)
      },
    }

    const routes = new Map<
      string,
      {
        auth?: string
        handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
      }
    >()
    const cleanups: Array<() => void> = []

    const ctx: DshCordisContextLike = {
      effect(fn) {
        cleanups.push(fn())
      },
      inject(deps, cb) {
        if (deps.includes('cua')) {
          cb({
            cua: fakeCua,
            inject: ctx.inject,
            effect: ctx.effect,
          })
        } else if (deps.includes('webServer')) {
          cb({
            inject: ctx.inject,
            effect: ctx.effect,
            webServer: {
              register(opts) {
                routes.set(opts.path, { auth: opts.auth, handler: opts.handler })
                return () => routes.delete(opts.path)
              },
            },
          })
        }
      },
    }

    apply(ctx, { maxFps: 2, maxTrajectoryItems: 3, now: () => clock })

    const owner = { principal: { kind: 'owner' } }
    const statusRoute = routes.get('/api/cua-mobile/status')!
    const snapRoute = routes.get('/api/cua-mobile/snapshot')!
    const trajRoute = routes.get('/api/cua-mobile/trajectory')!
    const viewRoute = routes.get('/cua-mobile')!

    expect(statusRoute.auth).toBe('required')
    expect(snapRoute.auth).toBe('required')
    expect(trajRoute.auth).toBe('required')
    expect(viewRoute.auth).toBe('required')

    // 1. First snapshot captures live frame
    const s1 = makeMockRes()
    await snapRoute.handler({ headers: {}, url: '/api/cua-mobile/snapshot' } as IncomingMessage, s1.res, owner)
    expect(s1.getStatus()).toBe(200)
    expect(s1.getJson()).toMatchObject({
      ok: true,
      cached: false,
      seq: 1,
      mimeType: 'image/png',
      width: 1280,
      height: 720,
      windowTitle: 'VS Code unsafe',
    })
    expect(captureCount).toBe(1)

    // 2. Immediate second call within 500ms (2 FPS) serves cached frame without re-capturing
    clock += 100
    const s2 = makeMockRes()
    await snapRoute.handler({ headers: {}, url: '/api/cua-mobile/snapshot' } as IncomingMessage, s2.res, owner)
    expect(s2.getStatus()).toBe(200)
    expect(s2.getJson().cached).toBe(true)
    expect(captureCount).toBe(1)

    // 3. After >= 500ms, disallowed MIME (SVG) is rejected fail-closed with 415
    clock += 600
    mimeToReturn = 'image/svg+xml'
    const s3 = makeMockRes()
    await snapRoute.handler({ headers: {}, url: '/api/cua-mobile/snapshot' } as IncomingMessage, s3.res, owner)
    expect(s3.getStatus()).toBe(415)
    expect(s3.getJson().code).toBe('CUA_UNSUPPORTED_MIME')

    // 4. Trajectory ring buffer is bounded to maxTrajectoryItems=3 and sanitizes angle brackets
    for (let i = 1; i <= 5; i += 1) {
      for (const fn of trajectoryListeners) {
        fn({ id: `s-${i}`, tsMs: clock + i, action: 'click', status: 'ok', summary: `<tag>${i}</tag>` })
      }
    }
    const tRes = makeMockRes()
    await trajRoute.handler({ headers: {}, url: '/api/cua-mobile/trajectory?limit=10' } as IncomingMessage, tRes.res, owner)
    expect(tRes.getStatus()).toBe(200)
    const items = tRes.getJson().items as CuaTrajectoryStep[]
    expect(items.map((x) => x.id)).toEqual(['s-3', 's-4', 's-5'])
    expect(items[0]?.summary).not.toContain('<tag>')

    // 5. Mobile HTML view returns strict CSP & no-store headers
    const vRes = makeMockRes()
    await viewRoute.handler({ headers: {}, url: '/cua-mobile' } as IncomingMessage, vRes.res, owner)
    expect(vRes.getStatus()).toBe(200)
    expect(vRes.getHeaders()['Content-Security-Policy']).toContain("default-src 'none'")
    expect(vRes.getHeaders()['Cache-Control']).toBe('no-store')
    expect(vRes.getRaw()).toContain('CUA 移动视图')

    // Cleanup disposes all routes and trajectory subscriptions
    for (const fn of cleanups) fn()
    expect(routes.size).toBe(0)
    expect(trajectoryListeners.size).toBe(0)
  })

  it('returns 503 CUA_UNAVAILABLE when host dsh-cua is not active and verifies built bundle loads', async () => {
    const routes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
    >()
    const bundlePath = resolve(PKG_ROOT, 'lib', 'index.js')
    expect(existsSync(bundlePath)).toBe(true)

    const mod = (await import(`${pathToFileURL(bundlePath).href}?t=${Date.now()}`)) as {
      apply: typeof apply
    }
    const ctx: DshCordisContextLike = {
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            inject: ctx.inject,
            webServer: {
              register(opts) {
                routes.set(opts.path, opts.handler)
                return () => routes.delete(opts.path)
              },
            },
          })
        }
      },
    }
    mod.apply(ctx)

    const res = makeMockRes()
    await routes.get('/api/cua-mobile/snapshot')!(
      { headers: {}, url: '/api/cua-mobile/snapshot' } as IncomingMessage,
      res.res,
      { principal: { kind: 'owner' } },
    )
    expect(res.getStatus()).toBe(503)
    expect(res.getJson().code).toBe('CUA_UNAVAILABLE')
  })

  it('prevents double onTrajectory subscription when cua exists on both root ctx and ctx.inject, and unsubscribes prior listener on swap', async () => {
    const listenersA = new Set<(step: CuaTrajectoryStep) => void>()
    let subCallsA = 0
    const cuaA: DshCuaServiceLike = {
      onTrajectory(fn) {
        subCallsA += 1
        listenersA.add(fn)
        return () => listenersA.delete(fn)
      },
    }

    const listenersB = new Set<(step: CuaTrajectoryStep) => void>()
    let subCallsB = 0
    const cuaB: DshCuaServiceLike = {
      onTrajectory(fn) {
        subCallsB += 1
        listenersB.add(fn)
        return () => listenersB.delete(fn)
      },
    }

    const routes = new Map<
      string,
      (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void
    >()
    let triggerCuaInject: ((svc: DshCuaServiceLike) => void) | undefined
    const cleanups: Array<() => void> = []

    const ctx: DshCordisContextLike = {
      cua: cuaA,
      effect(fn) {
        cleanups.push(fn())
      },
      inject(deps, cb) {
        if (deps.includes('cua')) {
          // Immediately invoke with the exact same root cua instance
          cb({ cua: cuaA, inject: ctx.inject, effect: ctx.effect })
          triggerCuaInject = (svc) => cb({ cua: svc, inject: ctx.inject, effect: ctx.effect })
        } else if (deps.includes('webServer')) {
          cb({
            inject: ctx.inject,
            effect: ctx.effect,
            webServer: {
              register(opts) {
                routes.set(opts.path, opts.handler)
                return () => routes.delete(opts.path)
              },
            },
          })
        }
      },
    }

    apply(ctx)

    // Exact same cua object on root + inject MUST only subscribe once
    expect(subCallsA).toBe(1)
    expect(listenersA.size).toBe(1)

    for (const fn of listenersA) {
      fn({ id: 'only-once', tsMs: 1_700_000_000_000, action: 'click', status: 'ok' })
    }

    const owner = { principal: { kind: 'owner' } }
    const tRes1 = makeMockRes()
    await routes.get('/api/cua-mobile/trajectory')!(
      { headers: {}, url: '/api/cua-mobile/trajectory' } as IncomingMessage,
      tRes1.res,
      owner,
    )
    expect((tRes1.getJson().items as CuaTrajectoryStep[]).map((x) => x.id)).toEqual(['only-once'])

    // Injecting a new cua instance MUST unsubscribe prior cuaA listener before subscribing to cuaB
    triggerCuaInject?.(cuaB)
    expect(listenersA.size).toBe(0)
    expect(subCallsB).toBe(1)
    expect(listenersB.size).toBe(1)

    for (const fn of listenersB) {
      fn({ id: 'from-b', tsMs: 1_700_000_000_001, action: 'type', status: 'ok' })
    }
    const tRes2 = makeMockRes()
    await routes.get('/api/cua-mobile/trajectory')!(
      { headers: {}, url: '/api/cua-mobile/trajectory' } as IncomingMessage,
      tRes2.res,
      owner,
    )
    expect((tRes2.getJson().items as CuaTrajectoryStep[]).map((x) => x.id)).toEqual(['only-once', 'from-b'])

    for (const fn of cleanups) fn()
    expect(listenersA.size).toBe(0)
    expect(listenersB.size).toBe(0)
  })
})
