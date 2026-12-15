import type { Context } from 'cordis'
import type { DeclarativeFlowStep, ExecutionPermission } from '@workbench/shared'
import type { SlotGatewayService } from './slot-gateway.js'

export function registerSlotGatewayRoutes(ctx: Context, gateway: SlotGatewayService): void {
  ctx.workbench.provideState('slots:state', () => gateway.getStateSnapshot())
  ctx.workbench.rpc('slots:state', () => gateway.getStateSnapshot())
  ctx.workbench.rpc('slots:settings.scan', () => gateway.refreshHarnessScan())
  ctx.workbench.rpc('slots:compare.status', () => gateway.getCompareDescriptor())

  const app = ctx.get('server')?.app
  if (!app) return

  const encoder = new TextEncoder()
  const activeSseClosers = new Set<() => void>()
  ctx.effect(() => () => {
    for (const close of [...activeSseClosers]) {
      close()
    }
    activeSseClosers.clear()
  }, 'slotGateway.sse.dispose()')

  app.get('/api/slots/state', (c) => c.json({ ok: true, ...gateway.getStateSnapshot() }))

  app.get('/api/slots/events', (c) => {
    let cleanup = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false
        let keepalive: ReturnType<typeof setInterval> | null = null
        let unsubscribe = () => {}

        const close = () => {
          if (closed) return
          closed = true
          activeSseClosers.delete(close)
          if (keepalive) {
            clearInterval(keepalive)
            keepalive = null
          }
          unsubscribe()
          c.req.raw.signal?.removeEventListener?.('abort', close)
          try {
            controller.close()
          } catch {
            // Stream already closed
          }
        }
        cleanup = close
        activeSseClosers.add(close)

        const writeRaw = (chunk: string) => {
          if (closed) return
          try {
            controller.enqueue(encoder.encode(chunk))
          } catch {
            close()
          }
        }

        const sendState = (snapshot: ReturnType<SlotGatewayService['getStateSnapshot']>) => {
          writeRaw(`event: state\ndata: ${JSON.stringify({ ok: true, ...snapshot })}\n\n`)
        }

        sendState(gateway.getStateSnapshot())
        unsubscribe = gateway.subscribeState(sendState)

        keepalive = setInterval(() => {
          writeRaw(': ping\n\n')
        }, 20000)
        keepalive.unref?.()

        if (c.req.raw.signal?.aborted) {
          close()
        } else {
          c.req.raw.signal?.addEventListener?.('abort', close, { once: true })
        }
      },
      cancel() {
        cleanup()
      },
    })

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    })
  })

  app.post('/api/slots/permission/grant', async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { sessionId?: string; harnessId?: string; level?: ExecutionPermission; grantedByHuman?: boolean }
      | null
    if (!body?.sessionId || !body.level) {
      return c.json({ ok: false, error: 'sessionId and level are required' }, 400)
    }
    try {
      const res = await gateway.setSessionPermission({
        sessionId: body.sessionId,
        harnessId: body.harnessId,
        level: body.level,
        grantedByHuman: body.grantedByHuman,
      })
      return c.json({ ok: true, ...res })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return c.json({ ok: false, error: msg }, /forbidden|escalation/i.test(msg) ? 403 : 400)
    }
  })

  app.post('/api/slots/flow/draft', async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | {
          flowId?: string
          name?: string
          steps?: DeclarativeFlowStep[]
          sourceCwd?: string
          workspaceId?: string
          dshSessionId?: string
          dshTurn?: number
        }
      | null
    if (!body || !Array.isArray(body.steps)) {
      return c.json({ ok: false, error: 'steps array is required' }, 400)
    }
    try {
      const flow = gateway.upsertDraftFlow({
        flowId: body.flowId,
        name: body.name || '多步接力',
        steps: body.steps,
        sourceCwd: body.sourceCwd,
        workspaceId: body.workspaceId,
        dshSessionId: body.dshSessionId,
        dshTurn: body.dshTurn,
      })
      return c.json({ ok: true, flow })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/slots/flow/run', async (c) => {
    const body = (await c.req.json().catch(() => null)) as Parameters<SlotGatewayService['runFlow']>[0] | null
    if (!body || (!body.flowId && !body.flow)) {
      return c.json({ ok: false, error: 'flowId or flow definition is required' }, 400)
    }
    try {
      const flow = await gateway.runFlow(body)
      return c.json({ ok: true, flow })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/slots/session/followup', async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { sessionId?: string; text?: string; wait?: boolean }
      | null
    if (!body?.sessionId || !body.text) {
      return c.json({ ok: false, error: 'sessionId and text are required' }, 400)
    }
    try {
      const res = await gateway.sendIsolatedFollowup({
        sessionId: body.sessionId,
        text: body.text,
        wait: body.wait,
      })
      return c.json({ ok: true, ...res })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/slots/approval/decide', async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { requestId?: string; decision?: 'allow_once' | 'allow_session' | 'deny'; reason?: string }
      | null
    if (!body?.requestId || !body.decision) {
      return c.json({ ok: false, error: 'requestId and decision are required' }, 400)
    }
    try {
      const res = await ctx.approvalGate.resolveApproval({
        requestId: body.requestId,
        decision: body.decision,
        reason: body.reason,
        actorId: 'human:dsh-slot',
      })
      gateway.notifyStateChanged(0)
      return c.json({ ok: true, ...res })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/slots/merge/decide', async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | { reviewId?: string; decision?: 'merge' | 'reject'; reason?: string; cleanupSandbox?: boolean }
      | null
    if (!body?.reviewId || !body.decision) {
      return c.json({ ok: false, error: 'reviewId and decision are required' }, 400)
    }
    try {
      const res = await ctx.approvalGate.decideMergeReview({
        reviewId: body.reviewId,
        decision: body.decision,
        reason: body.reason,
        cleanupSandbox: body.cleanupSandbox,
        actorId: 'human:dsh-slot',
      })
      gateway.notifyStateChanged(0)
      return c.json({ ok: true, ...res })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/slots/settings/harnesses', async (c) => {
    const body = (await c.req.json().catch(() => null)) as
      | Parameters<SlotGatewayService['updateHarnessSettings']>[0]
      | null
    if (!body?.harnessId) {
      return c.json({ ok: false, error: 'harnessId is required' }, 400)
    }
    try {
      const entry = await gateway.updateHarnessSettings(body)
      return c.json({ ok: true, harness: entry, harnesses: gateway.listHarnessSettings() })
    } catch (err) {
      return c.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400)
    }
  })

  app.post('/api/slots/settings/scan', (c) => {
    return c.json({ ok: true, harnesses: gateway.refreshHarnessScan() })
  })
}
