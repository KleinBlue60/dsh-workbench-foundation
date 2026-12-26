import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import type { DshCordisContext } from '../src/index.js'

const PKG_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..')

function makeMockRes() {
  let statusCode = 0
  let body = ''
  const res = {
    writeHead(status: number) {
      statusCode = status
      return res
    },
    end(chunk?: string) {
      if (chunk) body += chunk
    },
  }
  return {
    res: res as unknown as ServerResponse,
    getStatus: () => statusCode,
    getBody: () => JSON.parse(body || '{}') as Record<string, unknown>,
  }
}

describe('@workbench/dsh-gateway DSH 0.3.0 plugin contract', () => {
  it('satisfies DSH 0.3.0 package.json manifest & built lib/index.js export', async () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')) as {
      engines: { dsh: string }
      dependencies: Record<string, string>
      exports: Record<string, string>
    }

    expect(pkg.engines.dsh.startsWith('^0.3.0-rc.1')).toBe(true)
    expect(Object.keys(pkg.dependencies)).toHaveLength(0)
    expect(pkg.exports['.']).toBe('./lib/index.js')
    expect(pkg.exports['./cordis.patch.yml']).toBe('./cordis.patch.yml')
    expect(pkg.exports['./icon']).toBe('./icon.svg')
    expect(pkg.exports['./icon.svg']).toBe('./icon.svg')

    const builtPath = resolve(PKG_ROOT, 'lib', 'index.js')
    expect(existsSync(builtPath)).toBe(true)

    const mod = (await import(pathToFileURL(builtPath).href)) as {
      name: string
      apply: (ctx: DshCordisContext, cfg?: unknown) => void
      inject?: unknown
    }
    expect(mod.name).toBe('workbench-device-gateway')
    // Top-level inject MUST be absent so optional host services never starve headless/CLI profiles
    expect(mod.inject).toBeUndefined()
  })

  it('uses lazy ctx.inject, ctx.effect cleanup, and Fail-Closed connection.admit (truthy rejection trap)', async () => {
    const builtPath = resolve(PKG_ROOT, 'lib', 'index.js')
    const mod = (await import(pathToFileURL(builtPath).href)) as {
      apply: (ctx: DshCordisContext, cfg?: unknown) => void
    }

    const cleanups: Array<() => void> = []
    const toolDisposed: string[] = []
    let registeredRouteHandler:
      | ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void)
      | undefined
    let registeredRouteAuth: string | undefined
    let routeDisposed = false
    let admitReturn: unknown = { rejection: 401 }

    const mockCtx: DshCordisContext = {
      effect(factory) {
        cleanups.push(factory())
      },
      inject(deps, cb) {
        if (deps.includes('tools')) {
          cb({
            inject: mockCtx.inject,
            effect: mockCtx.effect,
            tools: {
              register(def) {
                expect(def.parameters).toBeTypeOf('object')
                expect(def.parameters).not.toBeNull()
                expect(def.output).toBeTypeOf('object')
                expect(def.output.schema).toBeTypeOf('object')
                expect(def.output.render).toBeTypeOf('function')
                expect(def.output.render({}, { ok: true })).toEqual([
                  { type: 'text', text: '{"ok":true}' },
                ])
                return () => toolDisposed.push(def.name)
              },
            },
          })
        }
        if (deps.includes('webServer')) {
          cb({
            inject: mockCtx.inject,
            effect: mockCtx.effect,
            connection: {
              admit: async () => admitReturn,
            },
            webServer: {
              register(opts) {
                registeredRouteHandler = opts.handler
                registeredRouteAuth = opts.auth
                return () => {
                  routeDisposed = true
                }
              },
            },
          })
        }
      },
    }

    mod.apply(mockCtx, { wsEnabled: false })
    expect(registeredRouteHandler).toBeDefined()
    expect(registeredRouteAuth).toBe('required')

    const fakeReq = { headers: {} } as IncomingMessage

    // 1. Truthy { rejection: 401 } MUST be rejected (never treated as admitted!)
    admitReturn = { rejection: 401 }
    const r401 = makeMockRes()
    await registeredRouteHandler!(fakeReq, r401.res)
    expect(r401.getStatus()).toBe(401)

    // 2. Truthy { rejection: 403 } MUST be rejected
    admitReturn = { rejection: 403 }
    const r403 = makeMockRes()
    await registeredRouteHandler!(fakeReq, r403.res)
    expect(r403.getStatus()).toBe(403)

    // 3. false / null MUST be rejected
    admitReturn = false
    const rFalse = makeMockRes()
    await registeredRouteHandler!(fakeReq, rFalse.res)
    expect(rFalse.getStatus()).toBe(403)

    admitReturn = null
    const rNull = makeMockRes()
    await registeredRouteHandler!(fakeReq, rNull.res)
    expect(rNull.getStatus()).toBe(403)

    // 4. Valid { peer } from connection.admit succeeds
    admitReturn = { peer: { id: 'owner' } }
    const rOk = makeMockRes()
    await registeredRouteHandler!(fakeReq, rOk.res)
    expect(rOk.getStatus()).toBe(200)
    expect(rOk.getBody()).toMatchObject({ ok: true, nodes: [] })

    // 4b. Pre-verified PeerScope from DSH 0.3.0 webServer (auth: 'required') succeeds directly
    admitReturn = { rejection: 401 }
    const rPeerOk = makeMockRes()
    await registeredRouteHandler!(fakeReq, rPeerOk.res, { principal: { kind: 'owner' } })
    expect(rPeerOk.getStatus()).toBe(200)
    expect(rPeerOk.getBody()).toMatchObject({ ok: true, nodes: [] })

    // 5. Missing admit -> 503 Fail-Closed
    const { admitDshRequest } = await import(pathToFileURL(builtPath).href)
    const r503 = makeMockRes()
    const ok503 = await admitDshRequest(undefined, fakeReq, r503.res)
    expect(ok503).toBe(false)
    expect(r503.getStatus()).toBe(503)

    // 6. Cleanups dispose registered tools & routes
    for (const fn of cleanups) fn()
    expect(routeDisposed).toBe(true)
    expect(toolDisposed).toContain('device__list_capabilities')
    expect(toolDisposed).toContain('device__invoke')
  })

  it('supports DSH 0.4.0-alpha.1 engine range and rejects non-owner principals (403)', async () => {
    const pkg = JSON.parse(readFileSync(resolve(PKG_ROOT, 'package.json'), 'utf8')) as {
      engines: { dsh: string }
    }
    expect(pkg.engines.dsh).toContain('^0.4.0-alpha.1')

    const builtPath = resolve(PKG_ROOT, 'lib', 'index.js')
    const mod = (await import(pathToFileURL(builtPath).href)) as {
      apply: (ctx: DshCordisContext, cfg?: unknown) => void
    }

    let handler:
      | ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void)
      | undefined
    const seenInjectDeps: string[][] = []
    let capturedTransport: string | undefined

    const mockCtx: DshCordisContext = {
      inject(deps, cb) {
        seenInjectDeps.push(deps)
        if (deps.includes('webServer')) {
          cb({
            inject: mockCtx.inject,
            connection: {
              admit: async (req) => {
                capturedTransport = req.transport
                return { peer: { principal: { kind: 'guest' } } }
              },
            },
            webServer: {
              register(opts) {
                handler = opts.handler
                return () => {}
              },
            },
          })
        }
      },
    }

    mod.apply(mockCtx, { wsEnabled: false })
    expect(seenInjectDeps.some((d) => d.includes('webServer') && d.includes('connection') && d.includes('connection.authentication'))).toBe(true)
    expect(handler).toBeDefined()

    const fakeReq = { headers: {} } as IncomingMessage

    // Direct non-owner peer passed by DSH 0.4.x webServer MUST be denied with 403
    const rGuest = makeMockRes()
    await handler!(fakeReq, rGuest.res, { principal: { kind: 'guest' } })
    expect(rGuest.getStatus()).toBe(403)

    // Non-owner peer returned via connection.admit MUST also be denied with 403 and receive transport: 'http'
    const rAdmitGuest = makeMockRes()
    await handler!(fakeReq, rAdmitGuest.res)
    expect(capturedTransport).toBe('http')
    expect(rAdmitGuest.getStatus()).toBe(403)
  })
})
