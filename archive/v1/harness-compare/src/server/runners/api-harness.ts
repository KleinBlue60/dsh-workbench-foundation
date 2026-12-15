import { closeSync, existsSync, lstatSync, openSync, readSync } from 'node:fs'
import { commandExists } from '@workbench/kernel'
import { safeJoin } from '../isolation-paths.js'
import { buildStructuredOutputInstruction } from '../telemetry.js'
import type { ModelDescriptor, ParamAdaptation, ProviderProfile } from '../types.js'
import { callAnthropicMessages, callGoogleGemini } from './api-harness-anthropic-gemini.js'
import { callOpenAiCompletions, callOpenAiResponses } from './api-harness-openai.js'
import { toGeminiResponseSchema, toOpenAiStrictSchema } from './api-harness-schema.js'
import {
  API_HARNESS_MCP_CONTROLLED_TOOLS,
  API_HARNESS_UNSUPPORTED_TOOL_GROUPS,
  buildToolDefinitions,
  executeHarnessTool,
  isToolAllowedByExperiment,
} from './api-harness-tools.js'
import {
  type AdaptationReporter,
  type ImageAttachment,
  type LoopMessage,
  normalizeBaseUrl,
  resolveApiKey,
  type ToolDef,
  type TurnModelResponse,
} from './api-harness-types.js'
import type {
  CompareHarnessRunner,
  RunnerEventHooks,
  RunnerExecuteInput,
  RunnerExecuteResult,
} from './types.js'

export {
  API_HARNESS_MCP_CONTROLLED_TOOLS,
  API_HARNESS_UNSUPPORTED_TOOL_GROUPS,
  buildToolDefinitions,
  executeHarnessTool,
  isToolAllowedByExperiment,
  toGeminiResponseSchema,
  toOpenAiStrictSchema,
}

const MAX_AGENTS_MD_BYTES = 64 * 1024

function readWorkspaceAgentsMd(cwd?: string): string | undefined {
  if (!cwd) return undefined
  const target = safeJoin(cwd, 'AGENTS.md')
  if (!target || !existsSync(target)) return undefined
  try {
    const st = lstatSync(target)
    if (!st.isFile() || st.size <= 0) return undefined
    const readLen = Math.min(st.size, MAX_AGENTS_MD_BYTES)
    const fd = openSync(target, 'r')
    try {
      const buf = Buffer.alloc(readLen)
      const n = readSync(fd, buf, 0, readLen, 0)
      const text = buf.subarray(0, n).toString('utf8').trim()
      if (!text) return undefined
      return st.size > MAX_AGENTS_MD_BYTES
        ? `${text}\n... [AGENTS.md truncated at 64KB]`
        : text
    } finally {
      closeSync(fd)
    }
  } catch {
    return undefined
  }
}

async function dispatchModelProtocol(
  provider: ProviderProfile,
  modelId: string,
  messages: LoopMessage[],
  tools: ToolDef[],
  input: RunnerExecuteInput,
  hooks: RunnerEventHooks,
  onAdaptation: AdaptationReporter,
): Promise<TurnModelResponse> {
  if (provider.protocol === 'openai-responses') {
    return await callOpenAiResponses(provider, modelId, messages, tools, input, hooks, onAdaptation)
  }
  if (provider.protocol === 'anthropic-messages') {
    return await callAnthropicMessages(provider, modelId, messages, tools, input, hooks, onAdaptation)
  }
  if (provider.protocol === 'google-generative-ai') {
    return await callGoogleGemini(provider, modelId, messages, tools, input, hooks, onAdaptation)
  }
  return await callOpenAiCompletions(provider, modelId, messages, tools, input, hooks, onAdaptation)
}

export async function fetchProviderModels(provider: ProviderProfile): Promise<ModelDescriptor[]> {
  const baseUrl = normalizeBaseUrl(provider.baseUrl)
  if (!baseUrl) return provider.models

  const apiKey = resolveApiKey(provider)
  const headers: Record<string, string> = {}
  if (provider.protocol === 'anthropic-messages') {
    if (apiKey) headers['x-api-key'] = apiKey
    headers['anthropic-version'] = '2023-06-01'
  } else if (provider.protocol === 'google-generative-ai') {
    if (apiKey) headers['x-goog-api-key'] = apiKey
  } else if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  const res = await fetch(`${baseUrl}/models`, {
    method: 'GET',
    headers,
    signal: AbortSignal.timeout(10000),
  })
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching /models`)
  }
  const json = (await res.json()) as any
  const list = Array.isArray(json?.data) ? json.data : Array.isArray(json?.models) ? json.models : []
  return list
    .filter((m: any) => m && (m.id || m.name))
    .map((m: any) => {
      const rawId = String(m.id || m.name).replace(/^models\//, '')
      return {
        id: rawId,
        name: String(m.displayName || m.name || rawId),
      }
    })
}

export async function testProviderConnection(
  provider: ProviderProfile,
  dshCommand = 'dsh',
): Promise<{ ok: boolean; detail: string; modelCount?: number }> {
  if (provider.protocol === 'dsh-builtin') {
    const cmd = dshCommand.trim() || 'dsh'
    const ok = commandExists(cmd)
    return {
      ok,
      detail: ok
        ? `DSH CLI 就绪（${provider.models.length} 个内建模型）`
        : `未在 PATH 中找到 ${cmd} 命令，DSH 内建渠道不可用`,
      modelCount: provider.models.length,
    }
  }
  if (!provider.baseUrl) {
    return { ok: false, detail: '未配置 Base URL' }
  }
  try {
    const models = await fetchProviderModels(provider)
    return {
      ok: true,
      detail: `连接成功，发现 ${models.length} 个模型`,
      modelCount: models.length,
    }
  } catch (err) {
    return {
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    }
  }
}

export class ApiHarnessRunner implements CompareHarnessRunner {
  readonly engine = 'api-harness' as const

  async run(input: RunnerExecuteInput, hooks: RunnerEventHooks): Promise<RunnerExecuteResult> {
    if (input.provider.id === 'deepseek-account') {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText:
          'DeepSeek Account (DSH 账号登录) 依赖 DSH 客户端 OAuth 授权，仅支持 DSH Headless 引擎；请将引擎切换为 dsh-headless，或在「渠道」中配置 API Key。',
      }
    }
    if (input.provider.id === 'deepseek-official' && !process.env.DEEPSEEK_API_KEY) {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText:
          '内置 API Harness 运行 deepseek-official 需要环境变量 DEEPSEEK_API_KEY；请切换引擎为 dsh-headless（自动复用 DSH 凭据），或在「渠道」中添加自定义 API Key 渠道。',
      }
    }
    if (
      input.provider.authMode === 'dsh-managed' &&
      input.provider.id.startsWith('dsh:') &&
      input.provider.envVar &&
      !process.env[input.provider.envVar]
    ) {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText: `DSH 配置渠道 "${input.provider.name}" 的密钥托管于 DSH 凭据库 (${input.provider.envVar})，当前进程环境变量未导出该 Key；请切换引擎为 dsh-headless，或在「渠道」中配置自定义 API Key。`,
      }
    }
    if (!input.provider.baseUrl && input.provider.protocol !== 'dsh-builtin') {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText: `渠道 "${input.provider.name}" 缺少 Base URL，无法运行内置 API Harness。`,
      }
    }

    const baseUrl =
      normalizeBaseUrl(input.provider.baseUrl) || 'https://api.deepseek.com/v1'
    const effectiveProvider: ProviderProfile =
      input.provider.protocol === 'dsh-builtin'
        ? {
            ...input.provider,
            protocol: 'openai-completions',
            baseUrl,
            authMode: 'env-var',
            envVar: 'DEEPSEEK_API_KEY',
          }
        : input.provider

    const tools = buildToolDefinitions(input.experiment.tools, input.memoryEnabled)
    const defaultPersona = input.experiment.fairness.neutralPersona
      ? 'You are a coding agent.'
      : 'You are an engineering assistant running inside the DSH Workbench Harness.'
    const toolsEnabled = Boolean(input.experiment.tools.enabled)
    const includeRuntimeContext = Boolean(toolsEnabled && input.experiment.fairness.injectRuntimeContext)
    const includeAgentsMd = Boolean(toolsEnabled && input.experiment.fairness.injectWorkspaceInstructions)
    const agentsMdText = includeAgentsMd ? readWorkspaceAgentsMd(input.cwd) : undefined
    const systemLines = [
      input.systemPrompt?.trim() || defaultPersona,
      ...(includeRuntimeContext
        ? [
            `Workspace cwd: ${input.cwd}`,
            `Isolation mode: ${input.isolationMode}${input.isolationMode === 'read-only' ? ' (write_file and run_command are blocked by policy)' : ''}`,
            `Approval policy: disabled (max tool steps: ${input.experiment.fairness.maxToolSteps})`,
          ]
        : []),
      ...(agentsMdText ? [`\n[Workspace Instructions (AGENTS.md)]\n${agentsMdText}`] : []),
    ]
    const structInst = buildStructuredOutputInstruction(input.experiment.structuredOutput)
    if (structInst) {
      systemLines.push(`\n${structInst}`)
    }
    if (input.memoryContext?.trim()) {
      systemLines.push(`\n[Shared Memory Context]\n${input.memoryContext.trim()}`)
    }

    const userParts: string[] = [input.prompt]
    const images: ImageAttachment[] = []
    for (const att of input.attachments) {
      if (att.kind === 'image' && att.dataUrl) {
        images.push({
          mimeType: att.mimeType || 'image/png',
          dataUrl: att.dataUrl,
        })
      } else if (att.textContent) {
        userParts.push(`\n[Attachment: ${att.name}${att.path ? ` (${att.path})` : ''}]\n${att.textContent}`)
      }
    }

    const messages: LoopMessage[] = [
      { role: 'system', content: systemLines.join('\n') },
      ...input.history.map((h) => ({ role: h.role, content: h.content })),
      {
        role: 'user',
        content: userParts.join('\n'),
        ...(images.length ? { images } : {}),
      },
    ]

    let allThinking = ''
    let allText = ''
    let baseInput = 0
    let baseOutput = 0
    let baseReasoning = 0
    let baseCacheRead = 0
    let baseTotal = 0

    const adaptations: ParamAdaptation[] = []
    const seenAdapt = new Set<string>()
    const recordAdaptation: AdaptationReporter = (a) => {
      const key = `${a.param}:${a.action}:${a.requested}:${a.effective}`
      if (seenAdapt.has(key)) return
      seenAdapt.add(key)
      adaptations.push(a)
      hooks.onParamAdaptation?.(a)
    }

    const runController = new AbortController()
    let timedOut = false
    const onParentAbort = () => runController.abort()
    if (input.signal.aborted) {
      runController.abort()
    } else {
      input.signal.addEventListener('abort', onParentAbort, { once: true })
    }
    const effectiveTimeoutMs = Math.max(1000, Number(input.timeoutMs) || 240000)
    const timeoutTimer = setTimeout(() => {
      timedOut = true
      runController.abort()
    }, effectiveTimeoutMs)

    const scopedInput: RunnerExecuteInput = {
      ...input,
      signal: runController.signal,
    }

    const maxSteps = Math.max(1, Math.min(25, Number(input.experiment.fairness.maxToolSteps) || 10))

    const runOneModelStep = async (stepTools: ToolDef[]): Promise<TurnModelResponse> => {
      let stepInput = 0
      let stepOutput = 0
      let stepReasoning = 0
      let stepCacheRead = 0
      let stepTotal = 0
      let emittedThinkSep = false
      let emittedTextSep = false

      const stepHooks: RunnerEventHooks = {
        ...hooks,
        onThinkingDelta: (d) => {
          if (!emittedThinkSep && allThinking && !allThinking.endsWith('\n')) {
            emittedThinkSep = true
            hooks.onThinkingDelta(`\n${d}`)
          } else {
            emittedThinkSep = true
            hooks.onThinkingDelta(d)
          }
        },
        onTextDelta: (d) => {
          if (!emittedTextSep && allText && !allText.endsWith('\n')) {
            emittedTextSep = true
            hooks.onTextDelta(`\n\n${d}`)
          } else {
            emittedTextSep = true
            hooks.onTextDelta(d)
          }
        },
        onUsage: (u) => {
          if (typeof u.inputTokens === 'number') stepInput = Math.max(stepInput, u.inputTokens)
          if (typeof u.outputTokens === 'number') stepOutput = Math.max(stepOutput, u.outputTokens)
          if (typeof u.reasoningTokens === 'number') stepReasoning = Math.max(stepReasoning, u.reasoningTokens)
          if (typeof u.cacheReadTokens === 'number') stepCacheRead = Math.max(stepCacheRead, u.cacheReadTokens)
          if (typeof u.totalTokens === 'number') stepTotal = Math.max(stepTotal, u.totalTokens)
          const effStepTotal = stepTotal > 0 ? stepTotal : stepInput + stepOutput
          hooks.onUsage({
            inputTokens: baseInput + stepInput,
            outputTokens: baseOutput + stepOutput,
            reasoningTokens: baseReasoning + stepReasoning,
            cacheReadTokens: baseCacheRead + stepCacheRead,
            totalTokens: baseTotal + effStepTotal,
          })
        },
      }

      const resp = await dispatchModelProtocol(
        effectiveProvider,
        scopedInput.modelId,
        messages,
        stepTools,
        scopedInput,
        stepHooks,
        recordAdaptation,
      )

      baseInput += stepInput
      baseOutput += stepOutput
      baseReasoning += stepReasoning
      baseCacheRead += stepCacheRead
      baseTotal += stepTotal > 0 ? stepTotal : stepInput + stepOutput

      if (resp.thinkingText) {
        allThinking =
          allThinking && !allThinking.endsWith('\n')
            ? `${allThinking}\n${resp.thinkingText}`
            : allThinking + resp.thinkingText
      }
      if (resp.text) {
        allText =
          allText && !allText.endsWith('\n')
            ? `${allText}\n\n${resp.text}`
            : allText + resp.text
      }
      return resp
    }

    const withAdapt = (base: RunnerExecuteResult): RunnerExecuteResult =>
      adaptations.length ? { ...base, paramAdaptations: adaptations } : base

    try {
      for (let iter = 0; iter < maxSteps; iter += 1) {
        if (scopedInput.signal.aborted) {
          if (timedOut) {
            return withAdapt({
              ok: false,
              outputText: allText,
              thinkingText: allThinking,
              errorText: `API Harness 执行超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`,
              aborted: false,
            })
          }
          return withAdapt({
            ok: false,
            outputText: allText,
            thinkingText: allThinking,
            errorText: 'Aborted by user',
            aborted: true,
          })
        }

        const resp = await runOneModelStep(tools)

        if (!resp.toolCalls.length) {
          return withAdapt({
            ok: true,
            outputText: allText,
            thinkingText: allThinking,
          })
        }

        messages.push({
          role: 'assistant',
          content: resp.text,
          thinkingText: resp.thinkingText || undefined,
          thinkingSignature: resp.thinkingSignature,
          textSignature: resp.textSignature,
          toolCalls: resp.toolCalls,
        })

        for (const tc of resp.toolCalls) {
          hooks.onToolStart({
            callId: tc.callId,
            toolName: tc.name,
            argsJson: tc.argsText,
          })
          const started = Date.now()
          const res = await executeHarnessTool(tc.name, tc.argsText, scopedInput)
          const durationMs = Date.now() - started

          hooks.onToolEnd({
            callId: tc.callId,
            toolName: tc.name,
            ok: res.ok,
            resultText: res.resultText,
            errorText: res.errorText,
            durationMs,
            exitCode: res.exitCode,
          })

          messages.push({
            role: 'tool',
            toolCallId: tc.callId,
            toolName: tc.name,
            content: res.ok ? res.resultText : `ERROR: ${res.errorText ?? 'Tool execution failed'}`,
          })
        }
      }

      if (!scopedInput.signal.aborted) {
        messages.push({
          role: 'user',
          content:
            '[System Notice] Maximum tool steps reached. Provide your complete final response now based on the tool outputs above without calling further tools.',
        })
        await runOneModelStep([])
      }

      return withAdapt({
        ok: true,
        outputText: allText,
        thinkingText: allThinking,
      })
    } catch (err) {
      if (timedOut) {
        return withAdapt({
          ok: false,
          outputText: allText,
          thinkingText: allThinking,
          errorText: `API Harness 执行超时 (${Math.round(effectiveTimeoutMs / 1000)}s)`,
          aborted: false,
        })
      }
      const userAborted =
        input.signal.aborted ||
        (!timedOut && err instanceof Error && err.name === 'AbortError')
      return withAdapt({
        ok: false,
        outputText: allText,
        thinkingText: allThinking,
        errorText: userAborted ? 'Aborted by user' : err instanceof Error ? err.message : String(err),
        aborted: userAborted,
      })
    } finally {
      clearTimeout(timeoutTimer)
      input.signal.removeEventListener('abort', onParentAbort)
    }
  }
}
