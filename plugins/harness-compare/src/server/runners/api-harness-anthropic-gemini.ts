import type { ProviderProfile } from '../types.js'
import { iterateSseLines } from './api-harness-openai.js'
import {
  toGeminiResponseSchema,
  toOpenAiStrictSchema,
  tryParseJsonSchema,
} from './api-harness-schema.js'
import {
  type AdaptationReporter,
  type LoopMessage,
  normalizeBaseUrl,
  parseDataUrl,
  type PendingToolCall,
  resolveApiKey,
  type ToolDef,
  type TurnModelResponse,
} from './api-harness-types.js'
import type { RunnerEventHooks, RunnerExecuteInput } from './types.js'

const ANTHROPIC_THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 12288,
  max: 16384,
}

const GEMINI_THINKING_BUDGETS: Record<string, number> = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
  xhigh: 24576,
  max: 24576,
}

const GEMINI3_LEVEL_MAP: Record<string, string> = {
  off: 'MINIMAL',
  minimal: 'MINIMAL',
  low: 'LOW',
  medium: 'MEDIUM',
  high: 'HIGH',
  xhigh: 'HIGH',
  max: 'HIGH',
}

function toAnthropicBlocks(content: unknown): any[] {
  if (Array.isArray(content)) return content
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  return []
}

export async function callAnthropicMessages(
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
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
  }
  if (apiKey) headers['x-api-key'] = apiKey

  const systemParts: string[] = []
  const apiMessages: Array<{ role: 'user' | 'assistant'; content: any[] }> = []

  const pushMergedMessage = (role: 'user' | 'assistant', blocks: any[]) => {
    if (blocks.length === 0) return
    const prev = apiMessages[apiMessages.length - 1]
    if (prev && prev.role === role) {
      if (role === 'user') {
        const combined = [...prev.content, ...blocks]
        const toolResults = combined.filter((b) => b.type === 'tool_result')
        const others = combined.filter((b) => b.type !== 'tool_result')
        prev.content = [...toolResults, ...others]
      } else {
        prev.content = [...prev.content, ...blocks]
      }
      return
    }
    apiMessages.push({ role, content: [...blocks] })
  }

  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content)
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: any[] = []
      if (m.thinkingText && m.thinkingSignature) {
        blocks.push({ type: 'thinking', thinking: m.thinkingText, signature: m.thinkingSignature })
      }
      if (m.content) blocks.push({ type: 'text', text: m.content })
      for (const tc of m.toolCalls) {
        let parsedInput: any = {}
        try {
          parsedInput = tc.argsText ? JSON.parse(tc.argsText) : {}
        } catch {
          parsedInput = {}
        }
        blocks.push({ type: 'tool_use', id: tc.callId, name: tc.name, input: parsedInput })
      }
      pushMergedMessage('assistant', blocks)
    } else if (m.role === 'tool') {
      pushMergedMessage('user', [
        { type: 'tool_result', tool_use_id: m.toolCallId, content: m.content || '(empty)' },
      ])
    } else if (m.role === 'user' && m.images?.length) {
      const blocks: any[] = [{ type: 'text', text: m.content || ' ' }]
      for (const img of m.images) {
        const parsed = parseDataUrl(img.dataUrl, img.mimeType)
        if (parsed) {
          blocks.push({
            type: 'image',
            source: { type: 'base64', media_type: parsed.mediaType, data: parsed.base64 },
          })
        }
      }
      pushMergedMessage('user', blocks)
    } else if (m.role === 'assistant') {
      const blocks = toAnthropicBlocks(m.content)
      if (blocks.length > 0) {
        pushMergedMessage('assistant', blocks)
      }
    } else {
      pushMergedMessage('user', [{ type: 'text', text: m.content || ' ' }])
    }
  }

  const modelMeta = provider.models.find((m) => m.id === modelId)
  const rawEffort = input.reasoningEffort?.trim()
  const requestedBudget = rawEffort ? ANTHROPIC_THINKING_BUDGETS[rawEffort] : undefined

  let maxTokens = modelMeta?.maxTokens ? Math.min(modelMeta.maxTokens, 16384) : 8192
  let thinkingCfg: Record<string, unknown> | undefined
  let clampedBudget: number | undefined
  let withheldTempForThinking: number | undefined

  if (rawEffort === 'off') {
    thinkingCfg = { type: 'disabled' }
  } else if (typeof requestedBudget === 'number') {
    maxTokens = modelMeta?.maxTokens
      ? Math.min(modelMeta.maxTokens, 32768)
      : Math.max(8192, requestedBudget + 4096)
    if (maxTokens <= 1024) {
      onAdaptation({
        param: 'reasoningEffort',
        action: 'dropped',
        requested: rawEffort!,
        effective: 'default',
        reason: `模型 maxTokens=${maxTokens} 不足扩展思考最小预算 (>1024)，已按默认运行`,
      })
    } else {
      const effectiveBudget = Math.min(requestedBudget, maxTokens - 1024)
      if (effectiveBudget < requestedBudget) {
        clampedBudget = effectiveBudget
      }
      thinkingCfg = { type: 'enabled', budget_tokens: effectiveBudget }
      if (typeof input.temperature === 'number' && input.temperature !== 1) {
        withheldTempForThinking = input.temperature
      }
    }
  } else if (rawEffort) {
    onAdaptation({
      param: 'reasoningEffort',
      action: 'dropped',
      requested: rawEffort,
      effective: 'default',
      reason: `未识别的 reasoningEffort "${rawEffort}"，已按默认运行`,
    })
  }

  const body: Record<string, unknown> = {
    model: modelId,
    max_tokens: maxTokens,
    stream: true,
    ...(typeof input.temperature === 'number' && withheldTempForThinking === undefined
      ? { temperature: input.temperature }
      : {}),
    ...(thinkingCfg ? { thinking: thinkingCfg } : {}),
    ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}),
    messages: apiMessages,
    ...(tools.length
      ? {
          tools: tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters,
          })),
        }
      : {}),
  }

  const so = input.experiment.structuredOutput
  if (so.enabled) {
    if (so.mode === 'json-schema') {
      const parsedSchema = tryParseJsonSchema(so)
      if (parsedSchema) {
        body.output_config = {
          format: {
            type: 'json_schema',
            schema: toOpenAiStrictSchema(parsedSchema),
          },
        }
      } else {
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'prompt-only',
          reason: 'JSON Schema 解析无效，已降级为系统提示词约束',
        })
      }
    } else if (so.mode === 'json-object') {
      onAdaptation({
        param: 'structuredOutput',
        action: 'downgraded',
        requested: 'json-object',
        effective: 'prompt-only',
        reason: '当前协议无原生无模式 json_object 参数，已显式降级为系统提示词约束',
      })
    }
  }

  let res = await fetch(`${baseUrl}/messages`, {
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
      if ('output_config' in body && /output_config|format|schema/i.test(errBody)) {
        delete body.output_config
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'prompt-only',
          reason: '上游返回 HTTP 400/422 不支持原生 Schema 参数，已降级为系统提示词约束',
        })
      }
      if ('thinking' in body && /thinking|budget_tokens/i.test(errBody)) {
        delete body.thinking
        if (withheldTempForThinking !== undefined) {
          body.temperature = withheldTempForThinking
          withheldTempForThinking = undefined
        }
        clampedBudget = undefined
        mutated = true
        onAdaptation({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: rawEffort!,
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持原生思考参数，已移除并重试',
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
      if (!mutated) break
      res = await fetch(`${baseUrl}/messages`, {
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
    throw new Error(`Anthropic HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  if (withheldTempForThinking !== undefined) {
    onAdaptation({
      param: 'temperature',
      action: 'dropped',
      requested: String(withheldTempForThinking),
      effective: 'default',
      reason: '扩展思考模式不支持自定义 temperature，已自动移除',
    })
  }
  if (clampedBudget !== undefined && 'thinking' in body) {
    onAdaptation({
      param: 'reasoningEffort',
      action: 'mapped',
      requested: rawEffort!,
      effective: `budget:${clampedBudget}`,
      reason: `受限于模型 maxTokens=${maxTokens}，思考预算调整为 ${clampedBudget} tokens`,
    })
  }

  let thinkingText = ''
  let thinkingSignature: string | undefined
  let text = ''
  const toolByIndex = new Map<number, PendingToolCall>()
  const usage: NonNullable<TurnModelResponse['usage']> = {}

  for await (const sse of iterateSseLines(res.body)) {
    let evt: any
    try {
      evt = JSON.parse(sse.data)
    } catch {
      continue
    }

    if (evt.type === 'error' || evt.error) {
      const msg = evt.error?.message || JSON.stringify(evt.error ?? evt)
      throw new Error(`Anthropic stream error: ${msg}`)
    }

    if (evt.type === 'message_start' && evt.message?.usage) {
      const uncachedIn = Number(evt.message.usage.input_tokens ?? 0)
      const cacheRead = Number(evt.message.usage.cache_read_input_tokens ?? 0)
      const cacheCreate = Number(evt.message.usage.cache_creation_input_tokens ?? 0)
      usage.inputTokens = uncachedIn + cacheRead + cacheCreate
      usage.cacheReadTokens = cacheRead
      usage.totalTokens = (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
      hooks.onUsage({ ...usage })
    } else if (evt.type === 'content_block_start' && evt.content_block?.type === 'tool_use') {
      toolByIndex.set(Number(evt.index ?? 0), {
        callId: String(evt.content_block.id || `tc_${Date.now()}`),
        name: String(evt.content_block.name || ''),
        argsText: '',
      })
    } else if (evt.type === 'content_block_delta') {
      const d = evt.delta
      if (d?.type === 'thinking_delta' && typeof d.thinking === 'string') {
        thinkingText += d.thinking
        hooks.onThinkingDelta(d.thinking)
      } else if (d?.type === 'signature_delta' && typeof d.signature === 'string') {
        thinkingSignature = (thinkingSignature ?? '') + d.signature
      } else if (d?.type === 'text_delta' && typeof d.text === 'string') {
        text += d.text
        hooks.onTextDelta(d.text)
      } else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
        const tc = toolByIndex.get(Number(evt.index ?? 0))
        if (tc) tc.argsText += d.partial_json
      }
    } else if (evt.type === 'message_delta' && evt.usage) {
      usage.outputTokens = Number(evt.usage.output_tokens ?? 0)
      usage.totalTokens = (usage.inputTokens ?? 0) + usage.outputTokens
      hooks.onUsage({ ...usage })
    }
  }

  return {
    thinkingText,
    ...(thinkingSignature ? { thinkingSignature } : {}),
    text,
    toolCalls: [...toolByIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, t]) => t),
    usage,
  }
}

export async function callGoogleGemini(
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
  if (apiKey) headers['x-goog-api-key'] = apiKey

  const systemParts: string[] = []
  const contents: Array<{ role: 'user' | 'model'; parts: any[] }> = []

  const pushMergedContent = (role: 'user' | 'model', parts: any[]) => {
    if (parts.length === 0) return
    const prev = contents[contents.length - 1]
    if (prev && prev.role === role) {
      prev.parts.push(...parts)
      return
    }
    contents.push({ role, parts: [...parts] })
  }

  for (const m of messages) {
    if (m.role === 'system') {
      systemParts.push(m.content)
    } else if (m.role === 'assistant') {
      const parts: any[] = []
      if (m.thinkingText || m.thinkingSignature) {
        parts.push({
          thought: true,
          text: m.thinkingText ?? '',
          ...(m.thinkingSignature ? { thoughtSignature: m.thinkingSignature } : {}),
        })
      }
      if (m.content || m.textSignature) {
        parts.push({
          text: m.content ?? '',
          ...(m.textSignature ? { thoughtSignature: m.textSignature } : {}),
        })
      }
      for (const tc of m.toolCalls ?? []) {
        let args: any = {}
        try {
          args = tc.argsText ? JSON.parse(tc.argsText) : {}
        } catch {
          args = {}
        }
        parts.push({
          functionCall: { name: tc.name, args },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        })
      }
      pushMergedContent('model', parts)
    } else if (m.role === 'tool') {
      pushMergedContent('user', [
        {
          functionResponse: {
            name: m.toolName || 'tool',
            response: { result: m.content },
          },
        },
      ])
    } else if (m.role === 'user' && m.images?.length) {
      const parts: any[] = [{ text: m.content }]
      for (const img of m.images) {
        const parsed = parseDataUrl(img.dataUrl, img.mimeType)
        if (parsed) {
          parts.push({
            inlineData: { mimeType: parsed.mediaType, data: parsed.base64 },
          })
        }
      }
      pushMergedContent('user', parts)
    } else {
      pushMergedContent('user', [{ text: m.content }])
    }
  }

  const sanitizedTools = tools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: toGeminiResponseSchema(t.parameters),
  }))

  const body: Record<string, unknown> = {
    contents,
    ...(systemParts.length ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } } : {}),
    ...(sanitizedTools.length ? { tools: [{ functionDeclarations: sanitizedTools }] } : {}),
  }
  const so = input.experiment.structuredOutput
  const generationConfig: Record<string, unknown> = {
    ...(typeof input.temperature === 'number' ? { temperature: input.temperature } : {}),
  }

  const rawEffort = input.reasoningEffort?.trim()
  const isGemini3 = /gemini-3/i.test(modelId)
  let pendingGemini3Mapping: { requested: string; effective: string; reason: string } | undefined

  if (rawEffort) {
    if (isGemini3) {
      const level = GEMINI3_LEVEL_MAP[rawEffort]
      if (level) {
        generationConfig.thinkingConfig = {
          thinkingLevel: level,
          includeThoughts: rawEffort !== 'off',
        }
        if (rawEffort === 'off' || rawEffort === 'xhigh' || rawEffort === 'max') {
          pendingGemini3Mapping = {
            requested: rawEffort,
            effective: level,
            reason:
              rawEffort === 'off'
                ? '该模型不支持完全关闭思考，已映射为 MINIMAL'
                : `该模型最高支持 HIGH 思考档位，已将 "${rawEffort}" 映射为 "HIGH"`,
          }
        }
      } else {
        onAdaptation({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: rawEffort,
          effective: 'default',
          reason: `未识别的 reasoningEffort "${rawEffort}"，已按默认运行`,
        })
      }
    } else if (rawEffort === 'off') {
      generationConfig.thinkingConfig = {
        thinkingBudget: 0,
        includeThoughts: false,
      }
    } else if (typeof GEMINI_THINKING_BUDGETS[rawEffort] === 'number') {
      generationConfig.thinkingConfig = {
        thinkingBudget: GEMINI_THINKING_BUDGETS[rawEffort],
        includeThoughts: true,
      }
    } else {
      onAdaptation({
        param: 'reasoningEffort',
        action: 'dropped',
        requested: rawEffort,
        effective: 'default',
        reason: `未识别的 reasoningEffort "${rawEffort}"，已按默认运行`,
      })
    }
  }

  if (so.enabled && (so.mode === 'json-object' || so.mode === 'json-schema')) {
    const parsedSchema = tryParseJsonSchema(so)
    generationConfig.responseMimeType = 'application/json'
    if (parsedSchema) {
      generationConfig.responseSchema = toGeminiResponseSchema(parsedSchema)
    } else if (so.mode === 'json-schema') {
      onAdaptation({
        param: 'structuredOutput',
        action: 'downgraded',
        requested: 'json-schema',
        effective: 'json-object (native)',
        reason: 'JSON Schema 解析无效，已降级为 responseMimeType:application/json + 提示词约束',
      })
    }
  }
  if (Object.keys(generationConfig).length) {
    body.generationConfig = generationConfig
  }

  const geminiUrl = `${baseUrl}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse`
  let res = await fetch(geminiUrl, {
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
      if ('thinkingConfig' in generationConfig && /thinking|budget|thinkingLevel/i.test(errBody)) {
        delete generationConfig.thinkingConfig
        pendingGemini3Mapping = undefined
        mutated = true
        onAdaptation({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: rawEffort!,
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持 thinkingConfig，已移除并重试',
        })
      }
      if ('responseSchema' in generationConfig && /schema|responseSchema/i.test(errBody)) {
        delete generationConfig.responseSchema
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'json-object (native)',
          reason: '上游返回 HTTP 400/422 不支持 responseSchema，已降级为 json_object + 提示词约束',
        })
      } else if ('responseMimeType' in generationConfig && /responseMimeType|mime/i.test(errBody)) {
        delete generationConfig.responseMimeType
        mutated = true
        onAdaptation({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: so.mode,
          effective: 'prompt-only',
          reason: '上游返回 HTTP 400/422 不支持 responseMimeType，已降级为系统提示词约束',
        })
      }
      if ('temperature' in generationConfig && /temperature/i.test(errBody)) {
        delete generationConfig.temperature
        mutated = true
        onAdaptation({
          param: 'temperature',
          action: 'dropped',
          requested: String(input.temperature),
          effective: 'default',
          reason: '上游返回 HTTP 400/422 不支持 temperature，已移除并重试',
        })
      }
      if (!mutated) break
      if (Object.keys(generationConfig).length) {
        body.generationConfig = generationConfig
      } else {
        delete body.generationConfig
      }
      res = await fetch(geminiUrl, {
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
    throw new Error(`Gemini HTTP ${res.status}: ${errBody.slice(0, 400)}`)
  }

  if (pendingGemini3Mapping && 'thinkingConfig' in generationConfig) {
    onAdaptation({
      param: 'reasoningEffort',
      action: 'mapped',
      requested: pendingGemini3Mapping.requested,
      effective: pendingGemini3Mapping.effective,
      reason: pendingGemini3Mapping.reason,
    })
  }

  let thinkingText = ''
  let thinkingSignature: string | undefined
  let text = ''
  let textSignature: string | undefined
  const toolCalls: PendingToolCall[] = []
  let usage: TurnModelResponse['usage']

  for await (const sse of iterateSseLines(res.body)) {
    let chunk: any
    try {
      chunk = JSON.parse(sse.data)
    } catch {
      continue
    }
    if (chunk.error) {
      const msg = chunk.error.message || JSON.stringify(chunk.error)
      throw new Error(`Gemini stream error: ${msg}`)
    }
    const parts = chunk.candidates?.[0]?.content?.parts
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const sig =
          typeof part.thoughtSignature === 'string'
            ? part.thoughtSignature
            : typeof part.thought_signature === 'string'
              ? part.thought_signature
              : undefined

        if (part.thought) {
          if (sig) thinkingSignature = sig
          if (typeof part.text === 'string' && part.text) {
            thinkingText += part.text
            hooks.onThinkingDelta(part.text)
          }
        } else if (part.functionCall) {
          toolCalls.push({
            callId: `gem_${Date.now()}_${toolCalls.length}`,
            name: String(part.functionCall.name || ''),
            argsText: JSON.stringify(part.functionCall.args ?? {}),
            ...(sig ? { thoughtSignature: sig } : {}),
          })
        } else if (typeof part.text === 'string' || sig) {
          if (sig) textSignature = sig
          if (typeof part.text === 'string' && part.text) {
            text += part.text
            hooks.onTextDelta(part.text)
          }
        }
      }
    }
    if (chunk.usageMetadata) {
      const promptTok = Number(chunk.usageMetadata.promptTokenCount ?? 0)
      const candidatesTok = Number(chunk.usageMetadata.candidatesTokenCount ?? 0)
      const thoughtsTok = Number(chunk.usageMetadata.thoughtsTokenCount ?? 0)
      const cachedTok = Number(chunk.usageMetadata.cachedContentTokenCount ?? 0)
      const reportedTotal = Number(chunk.usageMetadata.totalTokenCount ?? 0)
      const normalizedOutput = candidatesTok + thoughtsTok
      usage = {
        inputTokens: promptTok,
        outputTokens: normalizedOutput,
        reasoningTokens: thoughtsTok,
        cacheReadTokens: cachedTok,
        totalTokens: reportedTotal > 0 ? reportedTotal : promptTok + normalizedOutput,
      }
      hooks.onUsage(usage)
    }
  }

  return {
    thinkingText,
    thinkingSignature,
    text,
    ...(textSignature ? { textSignature } : {}),
    toolCalls,
    usage,
  }
}
