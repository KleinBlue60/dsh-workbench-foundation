import type { ProviderProfile } from '../types.js'
import { toOpenAiStrictSchema, tryParseJsonSchema } from './api-harness-schema.js'
import {
  type AdaptationReporter,
  type LoopMessage,
  normalizeBaseUrl,
  type PendingToolCall,
  resolveApiKey,
  type ToolDef,
  type TurnModelResponse,
} from './api-harness-types.js'
import type { RunnerEventHooks, RunnerExecuteInput } from './types.js'

export async function* iterateSseLines(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ event?: string; data: string }> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let currentEvent: string | undefined
  let dataLines: string[] = []

  const flush = () => {
    if (!dataLines.length) return null
    const evt = { event: currentEvent, data: dataLines.join('\n') }
    currentEvent = undefined
    dataLines = []
    return evt
  }

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let idx = buffer.indexOf('\n')
    while (idx !== -1) {
      const line = buffer.slice(0, idx).replace(/\r$/, '')
      buffer = buffer.slice(idx + 1)
      if (line === '') {
        const evt = flush()
        if (evt) yield evt
      } else if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
      idx = buffer.indexOf('\n')
    }
  }
  const rest = flush()
  if (rest) yield rest
}

export async function callOpenAiCompletions(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
  onAdaptation: AdaptationReporter,
): Promise<TurnModelResponse> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const apiMessages = messages.map((m) => {
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        // Preserve reasoning_content for DeepSeek Reasoner / reasoning-enabled multi-step tool calls
        ...(m.thinkingText ? { reasoning_content: m.thinkingText } : {}),
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.callId,
          type: 'function',
          function: { name: tc.name, arguments: tc.argsText || '{}' },
        })),
      }
    }
    if (m.role === 'tool') {
      return {
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: m.content,
      }
    }
    if (m.role === 'user' && m.images?.length) {
      return {
        role: 'user',
        content: [
          { type: 'text', text: m.content },
          ...m.images.map((img) => ({
            type: 'image_url',
            image_url: { url: img.dataUrl },
          })),
        ],
      }
    }
    return { role: m.role, content: m.content }
  })

  const body: Record<string, unknown> = {
    model: modelId,
    messages: apiMessages,
    stream: true,
    stream_options: { include_usage: true },
  }
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }))
  }
  const so = input.experiment.structuredOutput
  if (so.enabled && (so.mode === 'json-object' || so.mode === 'json-schema')) {
    const parsedSchema = tryParseJsonSchema(so)
    if (so.mode === 'json-schema' && !parsedSchema) {
      onAdaptation({
        param: 'structuredOutput',
        action: 'downgraded',
        requested: 'json-schema',
        effective: 'json-object (native)',
        reason: 'JSON Schema 解析无效，已降级为 json_object + 提示词约束',
      })
    }
    body.response_format = parsedSchema
      ? {
          type: 'json_schema',
          json_schema: {
            name: 'harness_compare_output',
            strict: true,
            schema: toOpenAiStrictSchema(parsedSchema),
          },
        }
      : { type: 'json_object' }
  }
  if (typeof input.temperature === 'number') body.temperature = input.temperature
  if (input.reasoningEffort && input.reasoningEffort !== 'off') {
    body.reasoning_effort = input.reasoningEffort
  }

  let res = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
  })
  let errBody = ''
  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    for (let attempt = 0; attempt < 3 && (res.status === 400 || res.status === 422); attempt += 1) {
      let mutated = false
      const rf = body.response_format as { type?: string } | undefined
      if (rf?.type === 'json_schema' && /response_format|json_schema|schema/i.test(errBody)) {
        body.response_format = { type: 'json_object' }
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'json-object (native)',
          reason: '上游返回 HTTP 400/422 不支持 json_schema，已降级为 json_object 并依赖提示词约束',
        })
      } else if (rf?.type === 'json_object' && /response_format/i.test(errBody)) {
        delete body.response_format
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: so.mode,
          effective: 'prompt-only',
          reason: '上游返回 HTTP 400/422 不支持 response_format，已降级为系统提示词约束',
        })
      }
      if ('reasoning_effort' in body && /reasoning_effort|reasoning/i.test(errBody)) {
        delete body.reasoning_effort
        mutated = true
        onAdaptation({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: input.reasoningEffort!,
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持 reasoning_effort，已移除并重试',
        })
      }
      if ('temperature' in body && /temperature/i.test(errBody)) {
        delete body.temperature
        mutated = true
        onAdaptation({
          param: 'temperature',
          action: 'dropped',
          requested: String(input.temperature),
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持 temperature，已移除并重试',
        })
      }
      if ('stream_options' in body && /stream_options/i.test(errBody)) {
        delete body.stream_options
        mutated = true
      }
      if (!mutated) break
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: input.signal,
      })
      if (res.ok) break
      errBody = await res.text().catch(() => '')
    }
  }

  if (!res.ok || !res.body) {
    throw new Error(`Provider HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  let thinkingText = ''
  let text = ''
  const toolMap = new Map<number, PendingToolCall>()
  let usage: TurnModelResponse['usage']

  for await (const sse of iterateSseLines(res.body)) {
    if (sse.data === '[DONE]') break
    let chunk: any
    try {
      chunk = JSON.parse(sse.data)
    } catch {
      continue
    }

    if (chunk.error) {
      const msg =
        typeof chunk.error === 'string'
          ? chunk.error
          : chunk.error.message || JSON.stringify(chunk.error)
      throw new Error(`Provider stream error: ${msg}`)
    }

    if (chunk.usage && typeof chunk.usage === 'object') {
      const inTok = Number(chunk.usage.prompt_tokens ?? chunk.usage.input_tokens ?? 0)
      const outTok = Number(chunk.usage.completion_tokens ?? chunk.usage.output_tokens ?? 0)
      const totTok = Number(chunk.usage.total_tokens ?? 0)
      usage = {
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: Number(
          chunk.usage.completion_tokens_details?.reasoning_tokens ?? chunk.usage.reasoning_tokens ?? 0,
        ),
        cacheReadTokens: Number(
          chunk.usage.prompt_tokens_details?.cached_tokens ??
            chunk.usage.prompt_cache_hit_tokens ??
            0,
        ),
        totalTokens: totTok > 0 ? totTok : inTok + outTok,
      }
      hooks.onUsage(usage)
    }

    const choice = chunk.choices?.[0]
    const delta = choice?.delta
    if (!delta) continue

    const rDelta = delta.reasoning_content ?? delta.reasoning ?? delta.thinking
    if (typeof rDelta === 'string' && rDelta) {
      thinkingText += rDelta
      hooks.onThinkingDelta(rDelta)
    }

    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content
      hooks.onTextDelta(delta.content)
    }

    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls) {
        const idx = Number(tc.index ?? 0)
        const existing = toolMap.get(idx) ?? {
          callId: tc.id || `call_${idx}_${Date.now()}`,
          name: '',
          argsText: '',
        }
        if (tc.id) existing.callId = String(tc.id)
        if (tc.function?.name) existing.name += String(tc.function.name)
        if (tc.function?.arguments) existing.argsText += String(tc.function.arguments)
        toolMap.set(idx, existing)
      }
    }
  }

  const toolCalls = [...toolMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => tc)

  return { thinkingText, text, toolCalls, usage }
}

export async function callOpenAiResponses(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
  onAdaptation: AdaptationReporter,
): Promise<TurnModelResponse> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`

  const systemParts: string[] = []
  const inputItems: Array<Record<string, any>> = []
  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content)
    } else if (m.role === 'assistant') {
      if (m.content) {
        inputItems.push({ role: 'assistant', content: m.content })
      }
      for (const tc of m.toolCalls ?? []) {
        inputItems.push({
          type: 'function_call',
          call_id: tc.callId,
          name: tc.name,
          arguments: tc.argsText || '{}',
        })
      }
    } else if (m.role === 'tool') {
      inputItems.push({
        type: 'function_call_output',
        call_id: m.toolCallId,
        output: m.content,
      })
    } else if (m.images?.length) {
      inputItems.push({
        role: 'user',
        content: [
          { type: 'input_text', text: m.content },
          ...m.images.map((img) => ({
            type: 'input_image',
            image_url: img.dataUrl,
          })),
        ],
      })
    } else {
      inputItems.push({ role: 'user', content: m.content })
    }
  }

  const body: Record<string, unknown> = {
    model: modelId,
    input: inputItems,
    stream: true,
    ...(systemParts.length ? { instructions: systemParts.join('\n\n') } : {}),
  }
  if (tools.length) {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }))
  }
  const so = input.experiment.structuredOutput
  if (so.enabled && (so.mode === 'json-object' || so.mode === 'json-schema')) {
    const parsedSchema = tryParseJsonSchema(so)
    if (so.mode === 'json-schema' && !parsedSchema) {
      onAdaptation({
        param: 'structuredOutput',
        action: 'downgraded',
        requested: 'json-schema',
        effective: 'json-object (native)',
        reason: 'JSON Schema 解析无效，已降级为 json_object + 提示词约束',
      })
    }
    body.text = {
      format: parsedSchema
        ? {
            type: 'json_schema',
            name: 'harness_compare_output',
            strict: true,
            schema: toOpenAiStrictSchema(parsedSchema),
          }
        : { type: 'json_object' },
    }
  }
  if (typeof input.temperature === 'number') body.temperature = input.temperature
  if (input.reasoningEffort && input.reasoningEffort !== 'off') {
    body.reasoning = { effort: input.reasoningEffort }
  }

  let res = await fetch(`${baseUrl}/responses`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: input.signal,
  })
  let errBody = ''
  if (!res.ok) {
    errBody = await res.text().catch(() => '')
    for (let attempt = 0; attempt < 3 && (res.status === 400 || res.status === 422); attempt += 1) {
      let mutated = false
      if ('temperature' in body && /temperature/i.test(errBody)) {
        delete body.temperature
        mutated = true
        onAdaptation({
          param: 'temperature',
          action: 'dropped',
          requested: String(input.temperature),
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持 temperature，已移除并重试',
        })
      }
      if ('reasoning' in body && /reasoning/i.test(errBody)) {
        delete body.reasoning
        mutated = true
        onAdaptation({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: input.reasoningEffort!,
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持 reasoning 参数，已移除并重试',
        })
      }
      const txtFmt = (body.text as any)?.format
      if (txtFmt?.type === 'json_schema' && /schema|format/i.test(errBody)) {
        body.text = { format: { type: 'json_object' } }
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'json-object (native)',
          reason: '上游返回 HTTP 400/422 不支持 json_schema，已降级为 json_object 并依赖提示词约束',
        })
      } else if (txtFmt?.type === 'json_object' && /format|text/i.test(errBody)) {
        delete body.text
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: so.mode,
          effective: 'prompt-only',
          reason: '上游返回 HTTP 400/422 不支持 text.format，已降级为系统提示词约束',
        })
      }
      if (!mutated) break
      res = await fetch(`${baseUrl}/responses`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: input.signal,
      })
      if (res.ok) break
      errBody = await res.text().catch(() => '')
    }
  }
  if (!res.ok || !res.body) {
    throw new Error(`OpenAI Responses HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  let thinkingText = ''
  let text = ''
  const orderedToolCalls: PendingToolCall[] = []
  const toolByItemId = new Map<string, PendingToolCall>()
  const toolByOutputIdx = new Map<number, PendingToolCall>()
  let usage: TurnModelResponse['usage']

  const resolveToolEntry = (itemId?: unknown, outputIdx?: unknown): PendingToolCall | undefined => {
    if (typeof itemId === 'string' && itemId && toolByItemId.has(itemId)) {
      return toolByItemId.get(itemId)
    }
    if (typeof outputIdx === 'number' && toolByOutputIdx.has(outputIdx)) {
      return toolByOutputIdx.get(outputIdx)
    }
    return undefined
  }

  for await (const sse of iterateSseLines(res.body)) {
    if (sse.data === '[DONE]') break
    let evt: any
    try {
      evt = JSON.parse(sse.data)
    } catch {
      continue
    }

    const evtType = String(evt.type || sse.event || '')
    if (evtType === 'error' || evtType === 'response.failed' || evt.error) {
      const errObj = evt.error ?? evt.response?.error ?? evt
      const msg = typeof errObj === 'string' ? errObj : errObj?.message || JSON.stringify(errObj)
      throw new Error(`OpenAI Responses stream error: ${msg}`)
    }

    if (
      (evtType === 'response.reasoning_summary_text.delta' ||
        evtType === 'response.reasoning_text.delta') &&
      typeof evt.delta === 'string'
    ) {
      thinkingText += evt.delta
      hooks.onThinkingDelta(evt.delta)
    } else if (evtType === 'response.output_text.delta' && typeof evt.delta === 'string') {
      text += evt.delta
      hooks.onTextDelta(evt.delta)
    } else if (evtType === 'response.output_item.added' && evt.item?.type === 'function_call') {
      const tc: PendingToolCall = {
        callId: String(evt.item.call_id || evt.item.id || `call_${Date.now()}_${orderedToolCalls.length}`),
        name: String(evt.item.name || ''),
        argsText: String(evt.item.arguments || ''),
      }
      orderedToolCalls.push(tc)
      if (evt.item.id) toolByItemId.set(String(evt.item.id), tc)
      if (typeof evt.output_index === 'number') toolByOutputIdx.set(evt.output_index, tc)
    } else if (evtType === 'response.function_call_arguments.delta' && typeof evt.delta === 'string') {
      const tc = resolveToolEntry(evt.item_id, evt.output_index)
      if (tc) tc.argsText += evt.delta
    } else if (evtType === 'response.function_call_arguments.done' && typeof evt.arguments === 'string') {
      const tc = resolveToolEntry(evt.item_id, evt.output_index)
      if (tc && evt.arguments) tc.argsText = evt.arguments
    } else if (evtType === 'response.output_item.done' && evt.item?.type === 'function_call') {
      let tc = resolveToolEntry(evt.item.id, evt.output_index)
      if (!tc) {
        tc = {
          callId: String(evt.item.call_id || evt.item.id || `call_${Date.now()}_${orderedToolCalls.length}`),
          name: String(evt.item.name || ''),
          argsText: String(evt.item.arguments || ''),
        }
        orderedToolCalls.push(tc)
        if (evt.item.id) toolByItemId.set(String(evt.item.id), tc)
      } else {
        if (!tc.name && evt.item.name) tc.name = String(evt.item.name)
        if (!tc.argsText && typeof evt.item.arguments === 'string') tc.argsText = evt.item.arguments
      }
    } else if (evtType === 'response.completed' && evt.response?.usage) {
      const u = evt.response.usage
      const inTok = Number(u.input_tokens ?? 0)
      const outTok = Number(u.output_tokens ?? 0)
      const totTok = Number(u.total_tokens ?? 0)
      usage = {
        inputTokens: inTok,
        outputTokens: outTok,
        reasoningTokens: Number(u.output_tokens_details?.reasoning_tokens ?? 0),
        cacheReadTokens: Number(u.input_tokens_details?.cached_tokens ?? 0),
        totalTokens: totTok > 0 ? totTok : inTok + outTok,
      }
      hooks.onUsage(usage)
    }
  }

  return {
    thinkingText,
    text,
    toolCalls: orderedToolCalls,
    usage,
  }
}
