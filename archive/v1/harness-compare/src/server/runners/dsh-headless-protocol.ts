import type { RunnerExecuteInput } from './types.js'

export {
  DSH_TOOL_GROUPS,
  CUSTOM_PI_AI_REASONING_EFFORTS_MAP,
  buildDshArgs,
  normalizeReasoningEffortForRoute,
  buildPatchYamlWithMeta,
  buildPatchYaml,
} from './dsh-headless-patch.js'
export type { DshPatchBuildResult } from './dsh-headless-patch.js'

export interface NormalizedNdjsonEvent {
  sessionId?: string
  thinkingDelta?: string
  textDelta?: string
  finalOutput?: string
  toolStart?: {
    callId: string
    toolName: string
    argsJson?: string
  }
  toolEnd?: {
    callId: string
    toolName: string
    ok: boolean
    resultText: string
    errorText?: string
    durationMs?: number
    exitCode?: number
  }
  usage?: {
    inputTokens?: number
    outputTokens?: number
    reasoningTokens?: number
    cacheReadTokens?: number
    totalTokens?: number
  }
  errorText?: string
  turnBlocked?: boolean
  hcHookReady?: boolean
  hcMaxStepsReached?: boolean
  hcAttemptDiscarded?: string
  hcRequestParams?: {
    temperature: number | null
    reasoningEffort: string | null
  }
  hcStreamDelta?: {
    attemptId?: string
    step?: number
    thinkingDelta?: string
    textDelta?: string
  }
  hcStepMessage?: {
    turn?: number
    step?: number
    thinking: string
    text: string
  }
}

function toJsonString(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined
  if (typeof val === 'string') return val
  try {
    return JSON.stringify(val, null, 2)
  } catch {
    return String(val)
  }
}

function formatErrorObject(err: unknown): string {
  if (err === undefined || err === null) return ''
  if (typeof err === 'string') return err
  if (typeof err === 'object') {
    const e = err as Record<string, unknown>
    const code = typeof e.code === 'string' || typeof e.code === 'number' ? String(e.code) : ''
    const msg = typeof e.message === 'string' ? e.message : ''
    const name = typeof e.name === 'string' ? e.name : ''
    if (code && msg) return `[${code}] ${msg}`
    if (msg) return msg
    if (code && name) return `${name} (${code})`
    if (code || name) return code || name
    try {
      return JSON.stringify(err)
    } catch {
      return String(err)
    }
  }
  return String(err)
}

export function parseDshNdjsonLine(line: string): NormalizedNdjsonEvent | null {
  const trimmed = line.trim()
  if (!trimmed) return null

  let obj: any
  try {
    obj = JSON.parse(trimmed)
  } catch {
    return null
  }

  if (!obj || typeof obj !== 'object') return null

  if (typeof obj.__hc === 'string') {
    if (obj.__hc === 'hook_ready') return { hcHookReady: true }
    if (obj.__hc === 'max_steps_reached') return { hcMaxStepsReached: true }
    if (obj.__hc === 'attempt_discarded') return { hcAttemptDiscarded: String(obj.attemptId || '') }
    if (obj.__hc === 'request_params') {
      return {
        hcRequestParams: {
          temperature: typeof obj.temperature === 'number' ? obj.temperature : null,
          reasoningEffort: typeof obj.reasoningEffort === 'string' ? obj.reasoningEffort : null,
        },
      }
    }
    if (obj.__hc === 'stream_delta') {
      return {
        hcStreamDelta: {
          attemptId: typeof obj.attemptId === 'string' ? obj.attemptId : undefined,
          step: typeof obj.step === 'number' ? obj.step : undefined,
          thinkingDelta: typeof obj.thinkingDelta === 'string' ? obj.thinkingDelta : undefined,
          textDelta: typeof obj.textDelta === 'string' ? obj.textDelta : undefined,
        },
      }
    }
    if (obj.__hc === 'step_message') {
      return {
        hcStepMessage: {
          turn: typeof obj.turn === 'number' ? obj.turn : undefined,
          step: typeof obj.step === 'number' ? obj.step : undefined,
          thinking: typeof obj.thinking === 'string' ? obj.thinking : '',
          text: typeof obj.text === 'string' ? obj.text : '',
        },
      }
    }
    return null
  }

  const out: NormalizedNdjsonEvent = {}
  const eventType = String(obj.type || obj.event || obj.kind || '').toLowerCase()

  const extId = obj.session_id ?? obj.sessionId ?? obj.data?.sessionId ?? obj.data?.session_id
  if (typeof extId === 'string' && extId) out.sessionId = extId

  const usage = obj.usage ?? obj.tokenUsage ?? obj.data?.usage ?? obj.message?.usage
  if (usage && typeof usage === 'object') {
    const rawInput = Number(usage.inputTokens ?? usage.input_tokens ?? usage.prompt_tokens)
    const rawOutput = Number(usage.outputTokens ?? usage.output_tokens ?? usage.completion_tokens)
    const rawReasoning = Number(
      usage.reasoningTokens ??
        usage.reasoning_tokens ??
        usage.thinking_tokens ??
        usage.output_tokens_details?.reasoning_tokens ??
        usage.completion_tokens_details?.reasoning_tokens,
    )
    const rawCacheRead = Number(
      usage.cacheReadTokens ??
        usage.cache_read_input_tokens ??
        usage.cached_tokens ??
        usage.prompt_tokens_details?.cached_tokens,
    )
    const rawCacheWrite = Number(usage.cacheWriteTokens ?? usage.cache_creation_input_tokens)
    const rawTotal = Number(usage.totalTokens ?? usage.total_tokens)

    const cRead = Number.isFinite(rawCacheRead) ? rawCacheRead : 0
    const cWrite = Number.isFinite(rawCacheWrite) ? rawCacheWrite : 0

    let normalizedInput: number | undefined
    if (Number.isFinite(rawInput)) {
      const isAlreadyInclusive =
        Number.isFinite(rawTotal) &&
        rawTotal > 0 &&
        Number.isFinite(rawOutput) &&
        rawInput + rawOutput === rawTotal &&
        (cRead > 0 || cWrite > 0)
      const isExclusiveFormat =
        ('inputTokens' in usage ||
          'cache_read_input_tokens' in usage ||
          'cache_creation_input_tokens' in usage) &&
        !isAlreadyInclusive
      normalizedInput = isExclusiveFormat ? rawInput + cRead + cWrite : rawInput
    }

    const normalizedTotal =
      Number.isFinite(rawTotal) && rawTotal > 0
        ? rawTotal
        : normalizedInput !== undefined && Number.isFinite(rawOutput)
          ? normalizedInput + rawOutput
          : undefined

    out.usage = {
      ...(normalizedInput !== undefined ? { inputTokens: normalizedInput } : {}),
      ...(Number.isFinite(rawOutput) ? { outputTokens: rawOutput } : {}),
      ...(Number.isFinite(rawReasoning) ? { reasoningTokens: rawReasoning } : {}),
      ...(Number.isFinite(rawCacheRead) ? { cacheReadTokens: rawCacheRead } : {}),
      ...(normalizedTotal !== undefined ? { totalTokens: normalizedTotal } : {}),
    }
  }

  const toolStartObj =
    obj.toolCall ??
    obj.tool_call ??
    (eventType.includes('tool_call') || eventType.includes('tool_use') || eventType === 'tool_start' ? obj : null)
  if (
    toolStartObj &&
    (eventType === 'tool_start' ||
      eventType === 'tool_call' ||
      eventType === 'tool_use' ||
      eventType === 'tool_call_start' ||
      (obj.toolCall && !eventType.includes('end') && !eventType.includes('result')))
  ) {
    const toolName = String(
      toolStartObj.tool ??
        toolStartObj.toolName ??
        toolStartObj.tool_name ??
        toolStartObj.name ??
        obj.tool ??
        obj.name ??
        'tool',
    )
    const callId = String(
      toolStartObj.callId ??
        toolStartObj.call_id ??
        toolStartObj.id ??
        obj.callId ??
        obj.id ??
        `tc_${Date.now()}`,
    )
    const argsJson = toJsonString(
      toolStartObj.arguments ?? toolStartObj.args ?? toolStartObj.input ?? obj.input,
    )
    out.toolStart = { callId, toolName, argsJson }
    return out
  }

  const toolEndObj =
    obj.toolResult ??
    obj.tool_result ??
    (eventType === 'tool_result' || eventType === 'tool_end' || eventType === 'tool_call_end' || eventType === 'tool_output'
      ? obj
      : null)
  if (toolEndObj) {
    const rawToolName =
      toolEndObj.tool ??
      toolEndObj.toolName ??
      toolEndObj.tool_name ??
      toolEndObj.name ??
      obj.tool ??
      obj.toolName ??
      obj.name ??
      ''
    const toolName = typeof rawToolName === 'string' ? rawToolName : String(rawToolName || '')
    const callId = String(
      toolEndObj.callId ??
        toolEndObj.call_id ??
        toolEndObj.tool_use_id ??
        toolEndObj.id ??
        obj.callId ??
        `tc_${Date.now()}`,
    )
    const exitCode =
      typeof toolEndObj.exitCode === 'number'
        ? toolEndObj.exitCode
        : typeof toolEndObj.exit_code === 'number'
          ? toolEndObj.exit_code
          : undefined
    const statusLower = String(toolEndObj.status ?? obj.status ?? '').toLowerCase()
    const isError =
      statusLower === 'error' ||
      statusLower === 'failed' ||
      Boolean(toolEndObj.isError ?? toolEndObj.is_error ?? toolEndObj.error) ||
      toolEndObj.ok === false ||
      (typeof exitCode === 'number' && exitCode !== 0)
    const resultText =
      toJsonString(toolEndObj.output ?? toolEndObj.result ?? toolEndObj.content ?? toolEndObj.stdout ?? '') ?? ''

    let errorText: string | undefined
    if (isError) {
      const errObj = toolEndObj.error
      const errFormatted = formatErrorObject(errObj)
      const stderrText = typeof toolEndObj.stderr === 'string' ? toolEndObj.stderr : ''
      if (errObj && typeof errObj === 'object' && !errObj.message && resultText) {
        const tag = errObj.code || errObj.name
        errorText = tag && !resultText.includes(String(tag)) ? `${resultText} (${tag})` : resultText
      } else {
        errorText = errFormatted || stderrText || resultText || 'Tool execution failed'
      }
    }

    out.toolEnd = {
      callId,
      toolName,
      ok: !isError,
      resultText,
      errorText,
      durationMs: typeof toolEndObj.durationMs === 'number' ? toolEndObj.durationMs : undefined,
      exitCode,
    }
    return out
  }

  if (obj.reason?.kind === 'blocked') {
    out.turnBlocked = true
  }

  const reasonError = obj.reason?.kind === 'error' ? (obj.reason.error ?? obj.reason) : obj.reason?.error
  if (eventType === 'error' || eventType === 'run_error' || reasonError || obj.error) {
    const rawErr = reasonError ?? obj.error ?? obj.message ?? obj
    const formatted = formatErrorObject(rawErr)
    out.errorText = formatted || String(obj.message || 'Unknown error')
    return out
  }

  const thinkingDelta =
    obj.thinkingDelta ??
    obj.delta?.thinking ??
    obj.delta?.reasoning_content ??
    obj.delta?.reasoning ??
    (eventType === 'thinking' && typeof obj.text === 'string' ? obj.text : undefined) ??
    (eventType.includes('thinking') || eventType.includes('reasoning')
      ? obj.delta?.text ?? obj.text ?? obj.content ?? obj.delta
      : undefined)
  if (typeof thinkingDelta === 'string' && thinkingDelta) {
    out.thinkingDelta = thinkingDelta
    return out
  }

  const textDelta =
    obj.textDelta ??
    obj.delta?.text ??
    (typeof obj.delta === 'string' && !eventType.includes('thinking') ? obj.delta : undefined) ??
    (eventType === 'text' && typeof obj.text === 'string' ? obj.text : undefined) ??
    (eventType === 'text' && typeof obj.content === 'string' ? obj.content : undefined) ??
    (eventType.includes('delta') && typeof obj.text === 'string' ? obj.text : undefined)
  if (typeof textDelta === 'string' && textDelta) {
    out.textDelta = textDelta
    return out
  }

  if (
    (eventType === 'final' ||
      eventType === 'result' ||
      eventType === 'done' ||
      eventType === 'message' ||
      eventType === 'assistant_message') &&
    obj.reason?.kind !== 'error'
  ) {
    const finalText =
      typeof obj.output === 'string'
        ? obj.output
        : typeof obj.text === 'string'
          ? obj.text
          : typeof obj.content === 'string'
            ? obj.content
            : typeof obj.message?.content === 'string'
              ? obj.message.content
              : Array.isArray(obj.content)
                ? obj.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('')
                : undefined
    if (finalText) {
      out.finalOutput = finalText
    }
  }

  return Object.keys(out).length ? out : null
}

export function composeDshUserPrompt(input: RunnerExecuteInput, includeHistory: boolean): string {
  const parts: string[] = []
  if (includeHistory && input.history.length > 0) {
    const histLines = input.history.map(
      (h) => `${h.role === 'user' ? 'User' : 'Assistant'}: ${h.content}`,
    )
    parts.push(`[Conversation History]\n${histLines.join('\n\n')}`)
  }
  for (const att of input.attachments) {
    if (att.kind === 'image') {
      parts.push(
        `[Image Attachment: ${att.name}${att.mimeType ? ` (${att.mimeType})` : ''} — DSH Headless CLI stdin mode receives text only; switch engine to api-harness for native multimodal image input]`,
      )
    } else if (att.textContent) {
      parts.push(`[Attachment: ${att.name}${att.path ? ` (${att.path})` : ''}]\n${att.textContent}`)
    }
  }
  parts.push(input.prompt)
  return parts.join('\n\n')
}
