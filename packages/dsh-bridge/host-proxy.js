/**
 * `comp-dsh-host-proxy` — Host-side execution proxy running strictly inside DSH Host process.
 *
 * Injects 4 required DSH Cordis services (`sessionController`, `sessions`, `workspaceRegistry`, `tools`)
 * and 3+ optional services (`permissionPresets`, `worktrees`, `approval`, `sessionData`),
 * while enforcing all DSH host call invariants:
 * - Never calls deprecated `Session.create()` or `selectModel()`
 * - `dsh.sessions.create` enforces strict `workspaceId` XOR `cwd` mutual exclusivity
 * - `dsh.sessions.prompt` forces `mode: 'queue'` and supplies `AbortSignal`
 * - `agent/assistant-stream` extracts ONLY `text-delta` and detects end ONLY at `frame.type === 'end'`
 * - `approval/request` and `user-questions/request` unconditionally call `await next()`
 * - Cordis 4.2 listener error boundaries prevent `AggregateError` propagation
 */

import { createHostBridgeTunnel } from './host-proxy-ws.js'

/** @type {import('@workbench/shared').ComponentManifest} */
export const HOST_PROXY_MANIFEST = {
  id: 'comp-dsh-host-proxy',
  name: 'DSH Host Proxy',
  version: '0.1.0',
  kind: 'code',
  layer: 'host-bridge',
  runtime: 'dsh-host',
  provides: ['hostBridgeProxy'],
  requires: ['sessionController', 'sessions', 'workspaceRegistry', 'tools'],
  optionalRequires: ['permissionPresets', 'worktrees', 'approval', 'sessionData'],
}

const DEFAULT_SLOTS = [
  'conversation.input.dock',
  'conversation.chat.turnTail',
  'sidebar.right.pane.tab',
  'shell.overlay',
  'settings.section',
]

function makeCodedError(code, message) {
  const err = /** @type {Error & { code?: string }} */ (new Error(message))
  err.code = code
  return err
}

function mapPermissionToPresetCandidates(permission) {
  if (permission === 'readonly') return ['readonly', 'read-only']
  if (permission === 'ask') return ['workspace-write', 'ask']
  if (permission === 'auto') return ['auto', 'danger-full-access']
  return []
}

function normalizePermissionFromPreset(presetName) {
  if (!presetName) return 'ask'
  const lower = String(presetName).toLowerCase()
  if (lower.includes('read')) return 'readonly'
  if (lower === 'auto' || lower === 'danger-full-access') return 'auto'
  return 'ask'
}

export function createDshHostProxy(ctx, options = {}) {
  const log = options.log || console
  /** @type {{ sessionController: any, sessions: any, workspaceRegistry: any, tools: any }} */
  const required = {
    sessionController: null,
    sessions: null,
    workspaceRegistry: null,
    tools: null,
  }
  /** @type {{ permissionPresets: any, worktrees: any, approval: any, sessionData: any }} */
  const optional = {
    permissionPresets: null,
    worktrees: null,
    approval: null,
    sessionData: null,
  }

  let activeTarget = null
  let active = false
  let turnCounter = 0

  /** Per-session tracked permission (`ExecutionPermission`) */
  const sessionPermissions = new Map()
  /** Per-session tracked state (`SessionRunState`) */
  const sessionStates = new Map()
  /** Per-session FIFO streaming turn queue for accurate turnId correlation */
  const turnQueues = new Map()
  /** Optional local event subscribers (useful for in-process testing & diagnostics) */
  const localListeners = new Set()

  function peekTurn(sessionId) {
    const q = turnQueues.get(sessionId)
    return q && q.length > 0 ? q[0] : null
  }

  const tunnel = createHostBridgeTunnel({
    getTarget: () => activeTarget,
    getCapabilities: () => getCapabilities(),
    onRequest: (method, params) => handleRpc(method, params),
    log,
    WebSocketImpl: options.WebSocketImpl,
  })

  /**
   * @param {import('@workbench/shared').HostBridgeEventTopic} event
   * @param {unknown} payload
   */
  function emitEvent(event, payload) {
    for (const fn of localListeners) {
      try {
        fn(event, payload)
      } catch {}
    }
    tunnel.emitEvent(event, payload)
  }

  /**
   * @param {string} sessionId
   * @param {import('@workbench/shared').SessionRunState} state
   * @param {string} [error]
   */
  function setSessionState(sessionId, state, error) {
    if (!sessionId) return
    sessionStates.set(sessionId, state)
    emitEvent('session.state', {
      sessionId,
      state,
      ...(error ? { error } : {}),
    })
  }

  /** @returns {import('@workbench/shared').HostBridgeCapabilities} */
  function getCapabilities() {
    const slotsAvailable = Array.isArray(options.availableSlots)
      ? options.availableSlots
      : ctx.get?.('slots')
        ? DEFAULT_SLOTS
        : []
    const hasVoiceInput = Boolean(
      options.hasVoiceInput ?? (ctx.get?.('speechToText') || ctx.get?.('voiceInput')),
    )
    return {
      hasPermissionPresets: Boolean(optional.permissionPresets),
      hasWorktrees: Boolean(optional.worktrees),
      hasVoiceInput,
      availableSlots: slotsAvailable,
      hasSessionData: Boolean(optional.sessionData),
      ...(options.dshVersion ? { dshVersion: String(options.dshVersion) } : {}),
    }
  }

  function resolveSessionRecord(sessionId) {
    try {
      return required.sessions?.get?.(sessionId) ?? null
    } catch {
      return null
    }
  }

  /**
   * @param {string} sessionId
   * @param {import('@workbench/shared').ExecutionPermission} permission
   */
  function applySessionPermission(sessionId, permission) {
    if (!['readonly', 'ask', 'auto'].includes(permission)) {
      throw makeCodedError('INVALID_PARAMS', `Unsupported permission "${permission}"`)
    }
    sessionPermissions.set(sessionId, permission)
    const session = resolveSessionRecord(sessionId)
    const presets = optional.permissionPresets
    if (session && presets && typeof presets.set === 'function') {
      const availableNames = Array.isArray(presets.names)
        ? presets.names
        : presets.presets && typeof presets.presets === 'object'
          ? Object.keys(presets.presets)
          : []
      const candidates = mapPermissionToPresetCandidates(permission)
      const matched = candidates.find((c) => availableNames.includes(c))
      if (matched) {
        presets.set(session, matched)
      }
    }
  }

  function resolveEffectivePermission(sessionId) {
    if (sessionPermissions.has(sessionId)) {
      return sessionPermissions.get(sessionId)
    }
    const session = resolveSessionRecord(sessionId)
    const presets = optional.permissionPresets
    if (session && presets && typeof presets.current === 'function') {
      try {
        return normalizePermissionFromPreset(presets.current(session))
      } catch {}
    }
    return 'ask'
  }

  function beginTurn(sessionId, explicitTurnId, requestId) {
    const turnId = explicitTurnId || `dsh_turn_${++turnCounter}_${Date.now()}`
    const entry = {
      turnId,
      requestId,
      seq: 0,
      fullText: '',
    }
    let q = turnQueues.get(sessionId)
    if (!q) {
      q = []
      turnQueues.set(sessionId, q)
    }
    q.push(entry)
    return entry
  }

  function shiftTurn(sessionId) {
    const q = turnQueues.get(sessionId)
    if (!q || q.length === 0) return null
    const finished = q.shift()
    if (q.length === 0) turnQueues.delete(sessionId)
    return finished
  }

  function extractSessionIdFromSubject(subject) {
    return subject?.session?.id ?? subject?.id ?? subject?.sessionId ?? ''
  }

  function handleAssistantStream(payload) {
    // Cordis 4.2 error boundary: never throw out of listener into ctx.emit()
    try {
      if (!payload || typeof payload !== 'object') return
      const frame = payload.frame
      if (!frame || typeof frame !== 'object') return
      const sessionId =
        extractSessionIdFromSubject(payload.agent) || String(payload.sessionId || frame.sessionId || '')
      if (!sessionId) return

      let turn = peekTurn(sessionId)
      if (!turn) {
        turn = beginTurn(sessionId, frame.turnId)
      }

      if (frame.type === 'chunk' && frame.chunk && typeof frame.chunk === 'object') {
        // Strictly extract ONLY text-delta (ignore reasoning-delta, usage, etc.)
        if (frame.chunk.type === 'text-delta' && typeof frame.chunk.text === 'string') {
          turn.seq += 1
          turn.fullText += frame.chunk.text
          emitEvent('assistant.text', {
            sessionId,
            turnId: turn.turnId,
            ...(turn.requestId ? { requestId: turn.requestId } : {}),
            seq: turn.seq,
            delta: frame.chunk.text,
            completed: false,
          })
        }
        return
      }

      if (frame.type === 'end') {
        // Strictly detect completion ONLY when frame.type === 'end'
        turn.seq += 1
        const completedText = turn.fullText
        const completedTurnId = turn.turnId
        const completedReqId = turn.requestId
        shiftTurn(sessionId)
        emitEvent('assistant.text', {
          sessionId,
          turnId: completedTurnId,
          ...(completedReqId ? { requestId: completedReqId } : {}),
          seq: turn.seq,
          completed: true,
          fullText: completedText,
        })
        setSessionState(sessionId, peekTurn(sessionId) ? 'busy' : 'idle')
      }
    } catch (err) {
      log?.warn?.('dsh-host-proxy assistant-stream listener error', err?.message || err)
    }
  }

  function handleSessionEvent(session, event) {
    try {
      const sessionId = session?.id ?? session?.sessionId ?? event?.sessionId ?? ''
      if (!sessionId || !event || typeof event !== 'object') return
      if (event.type === 'turn/start') {
        setSessionState(sessionId, 'busy')
      } else if (event.type === 'turn/end') {
        if (!peekTurn(sessionId)) {
          setSessionState(sessionId, 'idle')
        }
      }
    } catch (err) {
      log?.warn?.('dsh-host-proxy session/event listener error', err?.message || err)
    }
  }

  function extractQuestionPrompt(req) {
    const direct = req?.prompt ?? req?.question ?? req?.title
    if (direct !== undefined && direct !== null && String(direct).trim()) return String(direct)
    if (Array.isArray(req?.questions) && req.questions.length > 0) {
      const first = req.questions[0]
      if (typeof first === 'string' && first.trim()) return first
      if (first && typeof first === 'object') {
        const text = first.question ?? first.header ?? first.title ?? first.prompt
        if (text !== undefined && text !== null && String(text).trim()) return String(text)
      }
    }
    return 'User input requested'
  }

  async function handleApprovalMiddleware(req, next) {
    const sessionId =
      req?.agent?.session?.id ?? req?.agent?.id ?? req?.session?.id ?? req?.sessionId ?? ''
    const requestId = String(req?.callId ?? req?.id ?? req?.requestId ?? `apr_${Date.now()}`)
    const prevState = sessionStates.get(sessionId) || 'busy'
    try {
      if (sessionId) {
        setSessionState(sessionId, 'waiting_approval')
        emitEvent('approval.request', {
          sessionId,
          requestId,
          ...(peekTurn(sessionId)?.turnId ? { turnId: peekTurn(sessionId).turnId } : {}),
          toolName: String(req?.toolName ?? req?.tool ?? 'unknown'),
          summary: String(
            req?.displayReason ?? req?.summary ?? req?.title ?? req?.reason ?? 'Approval requested',
          ),
          ...(Array.isArray(req?.targetPaths) ? { targetPaths: req.targetPaths } : {}),
          ...(typeof req?.command === 'string' ? { command: req.command } : {}),
        })
      }
    } catch {}
    // MUST unconditionally call await next() so DSH native approval modal executes untouched
    const outcome = await next()
    try {
      if (sessionId && sessionStates.get(sessionId) === 'waiting_approval') {
        setSessionState(sessionId, peekTurn(sessionId) ? 'busy' : prevState)
      }
    } catch {}
    return outcome
  }

  async function handleUserQuestionMiddleware(req, next) {
    const sessionId =
      req?.agent?.session?.id ?? req?.agent?.id ?? req?.session?.id ?? req?.sessionId ?? ''
    const requestId = String(req?.callId ?? req?.id ?? req?.requestId ?? `uq_${Date.now()}`)
    const prevState = sessionStates.get(sessionId) || 'busy'
    try {
      if (sessionId) {
        setSessionState(sessionId, 'waiting_user_question')
        emitEvent('user.question', {
          sessionId,
          requestId,
          prompt: extractQuestionPrompt(req),
          ...(peekTurn(sessionId)?.turnId ? { turnId: peekTurn(sessionId).turnId } : {}),
        })
      }
    } catch {}
    // MUST unconditionally call await next() so DSH native question prompt resolves untouched
    const outcome = await next()
    try {
      if (sessionId && sessionStates.get(sessionId) === 'waiting_user_question') {
        setSessionState(sessionId, peekTurn(sessionId) ? 'busy' : prevState)
      }
    } catch {}
    return outcome
  }

  async function handleRpc(method, params) {
    if (!active || !required.sessionController || !required.sessions) {
      throw makeCodedError('HOST_SERVICES_UNAVAILABLE', 'DSH required host services are not ready')
    }

    switch (method) {
      case 'dsh.sessions.list': {
        const ac = new AbortController()
        const rawList =
          typeof required.sessionController.list === 'function'
            ? await required.sessionController.list(ac.signal)
            : typeof required.sessions.list === 'function'
              ? await required.sessions.list()
              : []
        const list = Array.isArray(rawList) ? rawList : []
        return list.map((item) => {
          const sid = String(item?.sessionId ?? item?.id ?? item?.header?.id ?? '')
          const live = resolveSessionRecord(sid)
          const workspacePath =
            item?.workspacePath ?? item?.cwd ?? live?.header?.cwd ?? item?.header?.cwd
          const trackedState = sessionStates.get(sid)
          const runState = trackedState ?? (item?.running ? 'busy' : 'idle')
          return {
            harnessId: 'dsh',
            sessionId: sid,
            ...(item?.title ? { title: String(item.title) } : {}),
            ...(workspacePath ? { workspacePath: String(workspacePath) } : {}),
            effectivePermission: resolveEffectivePermission(sid),
            runState,
            updatedAt: Number(item?.updatedAt ?? live?.header?.updatedAt ?? Date.now()),
          }
        })
      }

      case 'dsh.sessions.create': {
        const p = params && typeof params === 'object' ? params : {}
        const hasWorkspaceId = p.workspaceId !== undefined && p.workspaceId !== null && p.workspaceId !== ''
        const hasCwd = p.cwd !== undefined && p.cwd !== null && p.cwd !== ''
        if (hasWorkspaceId && hasCwd) {
          throw makeCodedError(
            'INVALID_PARAMS',
            'dsh.sessions.create enforces mutual exclusivity: provide workspaceId or cwd, never both',
          )
        }
        if (!hasWorkspaceId && !hasCwd) {
          throw makeCodedError('INVALID_PARAMS', 'dsh.sessions.create requires workspaceId or cwd')
        }

        const createReq = hasWorkspaceId
          ? { workspaceId: String(p.workspaceId) }
          : { cwd: String(p.cwd) }
        if (typeof p.title === 'string' && p.title) createReq.title = p.title

        const created = await required.sessionController.create(createReq)
        const sessionId = String(created?.sessionId ?? created?.id ?? '')
        if (!sessionId) {
          throw makeCodedError('CREATE_FAILED', 'DSH sessionController.create returned empty sessionId')
        }

        const permission = p.permission || 'ask'
        applySessionPermission(sessionId, permission)
        setSessionState(sessionId, 'idle')

        let workspacePath = hasCwd ? String(p.cwd) : undefined
        if (!workspacePath && hasWorkspaceId) {
          try {
            const ws = required.workspaceRegistry?.get?.(String(p.workspaceId))
            if (ws?.path) workspacePath = String(ws.path)
          } catch {}
        }

        return {
          harnessId: 'dsh',
          sessionId,
          ...(typeof p.title === 'string' ? { title: p.title } : {}),
          ...(workspacePath ? { workspacePath } : {}),
          effectivePermission: resolveEffectivePermission(sessionId),
          runState: 'idle',
          updatedAt: Date.now(),
        }
      }

      case 'dsh.sessions.prompt': {
        const p = params && typeof params === 'object' ? params : {}
        const sessionId = String(p.sessionId || '')
        const text = String(p.text ?? '')
        if (!sessionId) throw makeCodedError('INVALID_PARAMS', 'sessionId is required')
        if (!text.trim()) throw makeCodedError('INVALID_PARAMS', 'prompt text is required')

        const requestId = String(p.requestId || `req_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`)
        const turn = beginTurn(sessionId, typeof p.turnId === 'string' ? p.turnId : undefined, requestId)
        setSessionState(sessionId, 'busy')

        const ac = new AbortController()
        // Strictly force `mode: 'queue'` and provide non-null AbortSignal (DSH 0.2.2+ requirement)
        let res
        try {
          res = await required.sessionController.prompt(
            {
              sessionId,
              requestId,
              mode: 'queue',
              content: [{ type: 'text', text }],
            },
            ac.signal,
          )
        } catch (err) {
          const q = turnQueues.get(sessionId)
          if (q) {
            const idx = q.indexOf(turn)
            if (idx >= 0) q.splice(idx, 1)
            if (q.length === 0) turnQueues.delete(sessionId)
          }
          if (!peekTurn(sessionId)) {
            setSessionState(sessionId, 'idle')
          }
          throw err
        }
        return {
          accepted: res?.accepted !== false,
          turnId: turn.turnId,
        }
      }

      case 'dsh.sessions.cancel': {
        const p = params && typeof params === 'object' ? params : {}
        const sessionId = String(p.sessionId || '')
        if (!sessionId) throw makeCodedError('INVALID_PARAMS', 'sessionId is required')
        await required.sessionController.cancel({ sessionId })
        turnQueues.delete(sessionId)
        setSessionState(sessionId, 'idle')
        return { ok: true }
      }

      case 'dsh.sessions.dispose': {
        const p = params && typeof params === 'object' ? params : {}
        const sessionId = String(p.sessionId || '')
        if (!sessionId) throw makeCodedError('INVALID_PARAMS', 'sessionId is required')
        if (peekTurn(sessionId) || sessionStates.get(sessionId) === 'busy') {
          try {
            await required.sessionController.cancel({ sessionId })
          } catch {}
        }
        turnQueues.delete(sessionId)
        sessionPermissions.delete(sessionId)
        sessionStates.delete(sessionId)
        if (typeof required.sessionController.dispose === 'function') {
          await required.sessionController.dispose({ sessionId })
        }
        return { disposed: true }
      }

      case 'dsh.sessions.setPermission': {
        const p = params && typeof params === 'object' ? params : {}
        const sessionId = String(p.sessionId || '')
        if (!sessionId || !p.permission) {
          throw makeCodedError('INVALID_PARAMS', 'sessionId and permission are required')
        }
        applySessionPermission(sessionId, p.permission)
        return { ok: true, effectivePermission: resolveEffectivePermission(sessionId) }
      }

      case 'dsh.worktrees.create': {
        const wt = optional.worktrees
        if (!wt || typeof wt.create !== 'function') {
          return {
            ok: false,
            code: 'WORKTREES_UNAVAILABLE',
            message: 'DSH optional worktrees service is not available',
          }
        }
        const p = params && typeof params === 'object' ? params : {}
        const session = p.sessionId ? resolveSessionRecord(String(p.sessionId)) : null
        const target = session || { session: { id: String(p.sessionId || '') }, cwd: p.cwd }
        const created = await wt.create(target, {
          ...(p.name ? { name: String(p.name) } : {}),
        })
        return {
          ok: true,
          path: created?.path,
          branch: created?.branch,
          baseCommit: created?.baseCommit,
        }
      }

      case 'dsh.worktrees.cleanup': {
        const wt = optional.worktrees
        if (!wt) {
          return {
            ok: false,
            code: 'WORKTREES_UNAVAILABLE',
            message: 'DSH optional worktrees service is not available',
          }
        }
        const p = params && typeof params === 'object' ? params : {}
        const session = p.sessionId ? resolveSessionRecord(String(p.sessionId)) : null
        const sid = String(session?.id ?? session?.sessionId ?? p.sessionId ?? '')
        if (typeof wt.cleanupOf === 'function' && sid) {
          await wt.cleanupOf(sid, null)
        } else if (typeof wt.exit === 'function' && session) {
          await wt.exit({ session })
        }
        return { ok: true }
      }

      default:
        throw makeCodedError('METHOD_NOT_FOUND', `Unsupported HostBridge RPC method: ${method}`)
    }
  }

  function registerCordisHooks() {
    if (typeof ctx.inject !== 'function') return

    // Lazy required 4-service injection (Pitfall #2: never put optional services in top-level inject)
    ctx.inject(['sessionController', 'sessions', 'workspaceRegistry', 'tools'], (scoped) => {
      // Guard against partial test mocks (e.g., batch3-host.spec.ts fakeCtx)
      if (
        !scoped?.sessionController ||
        !scoped?.sessions ||
        !scoped?.workspaceRegistry ||
        !scoped?.tools
      ) {
        return
      }

      required.sessionController = scoped.sessionController
      required.sessions = scoped.sessions
      required.workspaceRegistry = scoped.workspaceRegistry
      required.tools = scoped.tools
      active = true

      if (typeof scoped.on === 'function') {
        const offStream = scoped.on('agent/assistant-stream', handleAssistantStream)
        const offSession = scoped.on('session/event', handleSessionEvent)
        const offApproval = scoped.on('approval/request', handleApprovalMiddleware)
        const offQuestion = scoped.on('user-questions/request', handleUserQuestionMiddleware)
        scoped.effect?.(() => () => {
          for (const off of [offStream, offSession, offApproval, offQuestion]) {
            try {
              if (typeof off === 'function') off()
              else off?.dispose?.()
            } catch {}
          }
        })
      }

      if (activeTarget) {
        tunnel.connect()
      }

      return () => {
        active = false
        required.sessionController = null
        required.sessions = null
        required.workspaceRegistry = null
        required.tools = null
        tunnel.disconnect()
      }
    })

    // Lazy optional 3+1 services (permissionPresets / worktrees / approval / sessionData)
    for (const key of ['permissionPresets', 'worktrees', 'approval', 'sessionData']) {
      ctx.inject([key], (scoped) => {
        if (!scoped || !scoped[key]) return
        optional[key] = scoped[key]
        return () => {
          if (optional[key] === scoped[key]) {
            optional[key] = null
          }
        }
      })
    }
  }

  registerCordisHooks()

  ctx.effect?.(() => () => {
    tunnel.dispose()
    localListeners.clear()
    turnQueues.clear()
    sessionPermissions.clear()
    sessionStates.clear()
  }, 'comp-dsh-host-proxy.dispose')

  return {
    manifest: HOST_PROXY_MANIFEST,
    setTarget(target) {
      activeTarget = target && target.token ? target : null
      if (activeTarget && active) {
        tunnel.connect()
      } else {
        tunnel.disconnect()
      }
    },
    isActive: () => active,
    isTunnelAuthenticated: () => tunnel.isAuthenticated(),
    getCapabilities,
    handleRpc,
    onLocalEvent(fn) {
      localListeners.add(fn)
      return () => localListeners.delete(fn)
    },
    dispose: () => tunnel.dispose(),
  }
}

export function registerDshHostProxy(ctx, options) {
  return createDshHostProxy(ctx, options)
}
