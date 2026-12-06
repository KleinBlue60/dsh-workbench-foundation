import { randomBytes } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { commandExists, killProcessTree } from '@workbench/kernel'
import {
  DEEPSEEK_BUILTIN_REASONING_EFFORTS,
  extractModelReasoningEfforts,
  inspectDshUserPatchLayers,
} from '../dsh-discovery.js'
import { buildStructuredOutputInstruction } from '../telemetry.js'
import type { ExperimentConfig } from '../types.js'
import { ensureDshHookPluginUrl } from './dsh-hook-plugin.js'
import { spawnSafeCli } from './proc-spawn.js'
import type { CompareHarnessRunner, RunnerEventHooks, RunnerExecuteInput, RunnerExecuteResult } from './types.js'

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

const DSH_TOOL_GROUPS = {
  fs: ['tool-fs', 'tool-working-directory'],
  search: ['tool-fs-search'],
  shell: ['tool-bash', 'tool-pwsh', 'tool-jobs'],
  web: ['tool-web'],
  subagent: ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-agent-team', 'tool-workflow'],
  planning: ['tool-todo', 'tool-goal', 'tool-skill', 'plan-mode', 'skill', 'skill-filesystem', 'goal', 'goal-round-driver'],
  mcp: ['mcp-resources'],
} as const

const CUSTOM_PI_AI_REASONING_EFFORTS_MAP = {
  off: null,
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
} as const

export function buildDshArgs(input: {
  patchFile: string
  permissionMode: 'read-only' | 'workspace-write'
  externalSessionId?: string
}): string[] {
  // Launcher flags (--profile, --patch) MUST appear before headless app flags (--json, --permission-mode, ...)
  const args = [
    '--profile',
    'headless',
    '--patch',
    input.patchFile,
    '--json',
    '--permission-mode',
    input.permissionMode,
    '--approval-policy',
    'never',
  ]
  if (input.externalSessionId) {
    args.push('--session-id', input.externalSessionId)
  }
  args.push('-')
  return args
}

function normalizeReasoningEffortForRoute(input: {
  rawEffort?: string
  isBuiltin: boolean
  isDiscoveredDsh: boolean
  supportedEfforts?: string[]
}): string | undefined {
  const eff = input.rawEffort?.trim()
  if (!eff) return undefined

  if (input.isBuiltin) {
    if ((DEEPSEEK_BUILTIN_REASONING_EFFORTS as readonly string[]).includes(eff)) {
      return eff
    }
    if (eff === 'medium') return 'high'
    if (eff === 'minimal') return 'low'
    if (eff === 'xhigh') return 'max'
    return undefined
  }

  if (input.isDiscoveredDsh && input.supportedEfforts !== undefined) {
    if (input.supportedEfforts.length === 0) return undefined
    if (input.supportedEfforts.includes(eff)) return eff
    if (eff === 'medium' && input.supportedEfforts.includes('high')) return 'high'
    if (eff === 'max' && input.supportedEfforts.includes('high')) return 'high'
    if (eff === 'off' && input.supportedEfforts.includes('low')) return undefined
    return undefined
  }

  return eff
}

export function buildPatchYaml(input: {
  provider: RunnerExecuteInput['provider']
  modelId: string
  reasoningEffort?: string
  temperature?: number
  memoryEnabled?: boolean
  systemPrompt?: string
  memoryContext?: string
  structuredOutputInstruction?: string
  hookPluginUrl?: string
  dshHome?: string
  experiment?: ExperimentConfig
}): string {
  const patches: Array<Record<string, any>> = []
  const isBuiltin = input.provider.protocol === 'dsh-builtin'
  const isDiscoveredDsh = input.provider.id.startsWith('dsh:')
  const inspection = inspectDshUserPatchLayers(input.dshHome)

  // Prevent DSH headless from firing an extra background LLM request to title Turn 1
  patches.push({
    id: 'session-title-llm',
    disabled: true,
  })

  let dshProviderId = input.provider.id
  if (isDiscoveredDsh) {
    dshProviderId = input.provider.id.slice('dsh:'.length)
  } else if (!isBuiltin) {
    dshProviderId = `hc_${input.provider.id.replace(/[^a-zA-Z0-9_-]/g, '_')}`
  }

  if (input.provider.authMode === 'dsh-managed' || isBuiltin || isDiscoveredDsh) {
    // @deepseek-ai/dsh-headless disables `credentials` by default, causing MISSING_CREDENTIAL
    // when users store API keys through DSH Models UI instead of process env vars.
    patches.push({ id: 'credentials', disabled: false })
    if (dshProviderId === 'deepseek-account') {
      patches.push({ id: 'authorization', disabled: false })
      patches.push({ id: 'deepseek-account', disabled: false })
    }
  }

  let discoveredSupportedEfforts: string[] | undefined

  if (isDiscoveredDsh) {
    const rawFromDsh = inspection.allPiAiProviders[dshProviderId]
    const mergedProviders: Record<string, Record<string, any>> = {
      ...structuredClone(inspection.headlessPiAiProviders),
    }

    if (rawFromDsh) {
      const cloned = structuredClone(rawFromDsh)
      if (Array.isArray(cloned.models) && cloned.models.length > 0) {
        const hit = cloned.models.find((m: any) => m && m.id === input.modelId)
        if (hit) {
          discoveredSupportedEfforts = extractModelReasoningEfforts(hit.reasoningEfforts) ?? []
        } else {
          cloned.models.push({ id: input.modelId, name: input.modelId })
          discoveredSupportedEfforts = []
        }
      } else if (
        cloned.modelOverrides &&
        typeof cloned.modelOverrides === 'object' &&
        !Array.isArray(cloned.modelOverrides)
      ) {
        const ov = cloned.modelOverrides[input.modelId]
        if (ov && typeof ov === 'object') {
          discoveredSupportedEfforts = extractModelReasoningEfforts(ov.reasoningEfforts)
        }
      }
      mergedProviders[dshProviderId] = cloned
    } else {
      const modelMeta = input.provider.models.find((m) => m.id === input.modelId)
      discoveredSupportedEfforts = modelMeta?.reasoningEfforts
      mergedProviders[dshProviderId] = {
        displayName: input.provider.name,
        api: input.provider.protocol,
        ...(input.provider.baseUrl ? { baseURL: input.provider.baseUrl } : {}),
        ...(input.provider.envVar ? { apiKeyEnv: input.provider.envVar } : {}),
        models: [
          {
            id: input.modelId,
            name: modelMeta?.name || input.modelId,
            ...(typeof modelMeta?.contextWindow === 'number' ? { contextWindow: modelMeta.contextWindow } : {}),
            ...(typeof modelMeta?.maxTokens === 'number' ? { maxTokens: modelMeta.maxTokens } : {}),
            ...(input.reasoningEffort ? { reasoningEfforts: { ...CUSTOM_PI_AI_REASONING_EFFORTS_MAP } } : {}),
          },
        ],
      }
    }

    patches.push({
      id: 'llm-pi-ai',
      config: {
        providers: mergedProviders,
      },
    })
  } else if (!isBuiltin) {
    // Note: authMode === 'none' MUST still retain apiKeyEnv: HC_RUN_API_KEY
    // (with placeholder value 'hc-no-key' in childEnv) so pi-ai does not throw No API key error.
    const envVarName =
      input.provider.authMode === 'env-var' && input.provider.envVar
        ? input.provider.envVar
        : 'HC_RUN_API_KEY'

    const modelMeta = input.provider.models.find((m) => m.id === input.modelId)
    const mergedProviders: Record<string, Record<string, any>> = {
      ...structuredClone(inspection.headlessPiAiProviders),
      [dshProviderId]: {
        displayName: input.provider.name,
        api: input.provider.protocol,
        ...(input.provider.baseUrl ? { baseURL: input.provider.baseUrl } : {}),
        apiKeyEnv: envVarName,
        ...(input.provider.protocol === 'openai-completions'
          ? {
              compat: {
                maxTokensField: 'max_tokens',
                supportsStore: false,
                supportsDeveloperRole: false,
              },
            }
          : {}),
        models: [
          {
            id: input.modelId,
            name: modelMeta?.name || input.modelId,
            contextWindow: modelMeta?.contextWindow ?? 128000,
            maxTokens: modelMeta?.maxTokens ?? 8192,
            ...(input.reasoningEffort
              ? { reasoningEfforts: { ...CUSTOM_PI_AI_REASONING_EFFORTS_MAP } }
              : {}),
          },
        ],
      },
    }

    patches.push({
      id: 'llm-pi-ai',
      config: {
        providers: mergedProviders,
      },
    })
  }

  const normalizedEffort = normalizeReasoningEffortForRoute({
    rawEffort: input.reasoningEffort,
    isBuiltin,
    isDiscoveredDsh,
    supportedEfforts: discoveredSupportedEfforts,
  })

  const defaultModelCfg: Record<string, unknown> = {
    provider: dshProviderId,
    model: input.modelId,
  }
  if (normalizedEffort) {
    defaultModelCfg.reasoningEffort = normalizedEffort
  }

  patches.push({
    id: 'agent-default-model',
    config: defaultModelCfg,
  })

  const disabledPluginIds = new Set<string>()

  if (input.memoryEnabled === false) {
    disabledPluginIds.add('lan-memory-dsh')
    for (const memId of inspection.memoryPluginIds) {
      disabledPluginIds.add(memId)
    }
  }

  if (input.experiment) {
    const tools = input.experiment.tools
    if (!tools.enabled) {
      for (const ids of Object.values(DSH_TOOL_GROUPS)) {
        for (const id of ids) disabledPluginIds.add(id)
      }
      // Prevent AGENTS.md, skills, user MCP servers, and lan-memory from polluting pure-chat controls
      disabledPluginIds.add('agent-instructions')
      disabledPluginIds.add('lan-memory-dsh')
      for (const mcpId of inspection.mcpPluginIds) disabledPluginIds.add(mcpId)
      for (const memId of inspection.memoryPluginIds) disabledPluginIds.add(memId)
    } else {
      for (const [group, ids] of Object.entries(DSH_TOOL_GROUPS)) {
        if (!tools[group as keyof typeof DSH_TOOL_GROUPS]) {
          for (const id of ids) disabledPluginIds.add(id)
        }
      }
      if (!tools.mcp) {
        disabledPluginIds.add('lan-memory-dsh')
        for (const mcpId of inspection.mcpPluginIds) disabledPluginIds.add(mcpId)
        for (const memId of inspection.memoryPluginIds) disabledPluginIds.add(memId)
      }
    }

    const hasCustomSys = Boolean(input.systemPrompt?.trim())
    const neutralPersona = Boolean(input.experiment.fairness.neutralPersona)
    const toolsEnabled = Boolean(input.experiment.tools.enabled)
    if (neutralPersona || hasCustomSys || !toolsEnabled) {
      patches.push({
        id: 'system-prompt',
        config: {
          includeHarnessIdentity: !neutralPersona,
          includeRuntimeContext: toolsEnabled,
          personaPrefix: hasCustomSys
            ? ''
            : neutralPersona
              ? 'You are a coding agent.'
              : 'You are a coding agent powered by the {{model}} model.',
        },
      })
    }
  } else if (input.systemPrompt?.trim()) {
    patches.push({
      id: 'system-prompt',
      config: {
        includeHarnessIdentity: true,
        includeRuntimeContext: true,
        personaPrefix: '',
      },
    })
  }

  for (const id of disabledPluginIds) {
    patches.push({ id, disabled: true })
  }

  if (input.hookPluginUrl) {
    patches.push({
      insert: [
        {
          id: 'hc-compare-hook',
          name: input.hookPluginUrl,
          config: {
            jsonOutput: true,
            ...(typeof input.temperature === 'number' && Number.isFinite(input.temperature)
              ? { temperature: input.temperature }
              : {}),
            ...(input.experiment?.fairness?.maxToolSteps
              ? { maxToolSteps: input.experiment.fairness.maxToolSteps }
              : {}),
            restrictAllTools: input.experiment ? !input.experiment.tools.enabled : false,
            memoryEnabled: input.memoryEnabled ?? true,
            mcpEnabled: input.experiment
              ? Boolean(input.experiment.tools.enabled && input.experiment.tools.mcp)
              : true,
            ...(input.systemPrompt?.trim() ? { systemPromptText: input.systemPrompt.trim() } : {}),
            ...(input.memoryContext?.trim()
              ? { memoryContextText: `[Shared Memory Context (lan-memory)]\n${input.memoryContext.trim()}` }
              : {}),
            ...(input.structuredOutputInstruction?.trim()
              ? { structuredOutputText: input.structuredOutputInstruction.trim() }
              : {}),
          },
        },
      ],
    })
  }

  return yaml.dump(patches, { indent: 2, noRefs: true })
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
    // Ignore non-JSON stdout noise (warnings, plugin console logs) in --json mode
    return null
  }

  if (!obj || typeof obj !== 'object') return null

  // Handle sideband events emitted by our local hc-compare-hook ESM plugin
  if (typeof obj.__hc === 'string') {
    if (obj.__hc === 'hook_ready') {
      return { hcHookReady: true }
    }
    if (obj.__hc === 'max_steps_reached') {
      return { hcMaxStepsReached: true }
    }
    if (obj.__hc === 'attempt_discarded') {
      return { hcAttemptDiscarded: String(obj.attemptId || '') }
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
  if (typeof extId === 'string' && extId) {
    out.sessionId = extId
  }

  // Normalized TokenUsage extraction (DSH reports exclusive uncached inputTokens + cacheReadTokens + cacheWriteTokens)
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

  // Check tool_call and tool_result BEFORE global error extraction because
  // real DSH `tool_result` failures include a nested `obj.error` object.

  // Tool call start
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

  // Tool call end / result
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

  // Global / turn / final error extraction (after tool events)
  const reasonError = obj.reason?.kind === 'error' ? (obj.reason.error ?? obj.reason) : obj.reason?.error
  if (eventType === 'error' || eventType === 'run_error' || reasonError || obj.error) {
    const rawErr = reasonError ?? obj.error ?? obj.message ?? obj
    const formatted = formatErrorObject(rawErr)
    out.errorText = formatted || String(obj.message || 'Unknown error')
    return out
  }

  // Thinking / reasoning events & deltas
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

  // Text events & deltas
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

  // Final / assistant message (only when not an error reason)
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

function composeDshUserPrompt(input: RunnerExecuteInput, includeHistory: boolean): string {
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

function isUnadoptableDshSessionError(errText?: string): boolean {
  if (!errText) return false
  return (
    /does not exist;\s*omit --session-id/i.test(errText) ||
    /was recorded in\s+".*",\s*not\s+"/i.test(errText) ||
    /recorded no working directory/i.test(errText)
  )
}

export class DshHeadlessRunner implements CompareHarnessRunner {
  readonly engine = 'dsh-headless' as const

  async run(input: RunnerExecuteInput, hooks: RunnerEventHooks): Promise<RunnerExecuteResult> {
    if (!commandExists(input.dshCommand)) {
      return {
        ok: false,
        outputText: '',
        thinkingText: '',
        errorText: `未在 PATH 中找到 "${input.dshCommand}" 可执行文件，无法启动 DSH Headless 引擎。`,
      }
    }

    const firstAttempt = await this.runSingleAttempt(input, hooks, input.externalSessionId)
    if (
      input.externalSessionId &&
      !firstAttempt.ok &&
      !firstAttempt.aborted &&
      !input.signal.aborted &&
      isUnadoptableDshSessionError(firstAttempt.errorText)
    ) {
      return await this.runSingleAttempt(input, hooks, undefined)
    }
    return firstAttempt
  }

  private async runSingleAttempt(
    input: RunnerExecuteInput,
    hooks: RunnerEventHooks,
    requestedSessionId: string | undefined,
  ): Promise<RunnerExecuteResult> {
    const hookPluginUrl = ensureDshHookPluginUrl()
    const structInst = buildStructuredOutputInstruction(input.experiment.structuredOutput)
    const patchFile = join(tmpdir(), `hc-dsh-patch-${Date.now()}-${randomBytes(4).toString('hex')}.yml`)
    const patchContent = buildPatchYaml({
      provider: input.provider,
      modelId: input.modelId,
      reasoningEffort: input.reasoningEffort,
      temperature: input.temperature,
      memoryEnabled: input.memoryEnabled,
      systemPrompt: input.systemPrompt,
      memoryContext: input.memoryContext,
      structuredOutputInstruction: structInst || undefined,
      hookPluginUrl,
      experiment: input.experiment,
    })
    writeFileSync(patchFile, patchContent, 'utf8')

    const permissionMode = input.isolationMode === 'read-only' ? 'read-only' : 'workspace-write'
    const args = buildDshArgs({
      patchFile,
      permissionMode,
      externalSessionId: requestedSessionId,
    })

    const childEnv: NodeJS.ProcessEnv = { ...process.env }
    if (input.provider.authMode === 'local-secret' && input.provider.localSecret) {
      childEnv.HC_RUN_API_KEY = input.provider.localSecret
    } else if (input.provider.authMode === 'none') {
      childEnv.HC_RUN_API_KEY = 'hc-no-key'
    }

    const fullPrompt = composeDshUserPrompt(input, !requestedSessionId)
    let thinkingText = ''
    let outputText = ''
    let externalSessionId = requestedSessionId
    let lineBuf = ''
    let stderrBuf = ''
    let lastErrorText: string | undefined

    try {
      return await new Promise<RunnerExecuteResult>((resolveRun) => {
        let settled = false
        const toolStartTimes = new Map<string, number>()
        const toolNameByCallId = new Map<string, string>()
        let accInput = 0
        let accOutput = 0
        let accReasoning = 0
        let accCacheRead = 0
        let accTotal = 0
        let needThinkingSep = false
        let needTextSep = false

        let hookActive = false
        let maxStepsReached = false
        let turnBlocked = false
        let stepStreamedThinkingChars = 0
        let stepStreamedTextChars = 0
        const committedSteps: Array<{ thinking: string; text: string }> = []

        const resolveAuthoritativeTexts = () => {
          if (committedSteps.length === 0) {
            return {
              authoritative: false,
              finalOutput: outputText,
              finalThinking: thinkingText,
            }
          }
          const finalThinking = committedSteps
            .map((s) => s.thinking)
            .filter((t) => t.length > 0)
            .join('\n')
          const finalOutput = committedSteps
            .map((s) => s.text)
            .filter((t) => t.length > 0)
            .join('\n\n')
          return {
            authoritative: true,
            finalOutput,
            finalThinking,
          }
        }

        const finish = (res: RunnerExecuteResult) => {
          if (settled) return
          settled = true
          clearTimeout(timeoutTimer)
          input.signal.removeEventListener('abort', onAbort)
          resolveRun(res)
        }

        const proc = spawnSafeCli(input.dshCommand, args, {
          cwd: input.cwd || process.cwd(),
          windowsHide: true,
          stdio: ['pipe', 'pipe', 'pipe'],
          env: childEnv,
        })

        const timeoutTimer = setTimeout(() => {
          killProcessTree(proc)
          const { authoritative, finalOutput, finalThinking } = resolveAuthoritativeTexts()
          finish({
            ok: false,
            outputText: finalOutput,
            thinkingText: finalThinking,
            authoritative,
            externalSessionId,
            errorText: `DSH Headless 执行超时 (${Math.round(input.timeoutMs / 1000)}s)`,
          })
        }, input.timeoutMs)

        const onAbort = () => {
          killProcessTree(proc)
          const { authoritative, finalOutput, finalThinking } = resolveAuthoritativeTexts()
          finish({
            ok: false,
            outputText: finalOutput,
            thinkingText: finalThinking,
            authoritative,
            externalSessionId,
            errorText: 'Aborted by user',
            aborted: true,
          })
        }

        if (input.signal.aborted) {
          onAbort()
          return
        }
        input.signal.addEventListener('abort', onAbort, { once: true })

        if (proc.stdin) {
          proc.stdin.on('error', () => {
            // Prevent unhandled EPIPE crash if DSH exits early while writing large prompt/attachments
          })
          proc.stdin.write(fullPrompt)
          proc.stdin.end()
        }

        const appendThinkingChunk = (rawChunk: string) => {
          const chunk =
            needThinkingSep && thinkingText && !thinkingText.endsWith('\n')
              ? `\n${rawChunk}`
              : rawChunk
          needThinkingSep = false
          thinkingText += chunk
          hooks.onThinkingDelta(chunk)
        }

        const appendTextChunk = (rawChunk: string) => {
          const chunk =
            needTextSep && outputText && !outputText.endsWith('\n')
              ? `\n\n${rawChunk}`
              : rawChunk
          needTextSep = false
          outputText += chunk
          hooks.onTextDelta(chunk)
        }

        const handleLine = (rawLine: string) => {
          const ev = parseDshNdjsonLine(rawLine)
          if (!ev) return

          if (ev.hcHookReady) {
            hookActive = true
            return
          }
          if (ev.hcMaxStepsReached) {
            maxStepsReached = true
            return
          }
          if (ev.hcAttemptDiscarded) {
            stepStreamedThinkingChars = 0
            stepStreamedTextChars = 0
            return
          }
          if (ev.hcStreamDelta) {
            hookActive = true
            if (ev.hcStreamDelta.thinkingDelta) {
              stepStreamedThinkingChars += ev.hcStreamDelta.thinkingDelta.length
              appendThinkingChunk(ev.hcStreamDelta.thinkingDelta)
            }
            if (ev.hcStreamDelta.textDelta) {
              stepStreamedTextChars += ev.hcStreamDelta.textDelta.length
              appendTextChunk(ev.hcStreamDelta.textDelta)
            }
            return
          }
          if (ev.hcStepMessage) {
            hookActive = true
            committedSteps.push({
              thinking: ev.hcStepMessage.thinking,
              text: ev.hcStepMessage.text,
            })
            if (ev.hcStepMessage.thinking && stepStreamedThinkingChars === 0) {
              appendThinkingChunk(ev.hcStepMessage.thinking)
            } else if (
              ev.hcStepMessage.thinking &&
              ev.hcStepMessage.thinking.length > stepStreamedThinkingChars
            ) {
              appendThinkingChunk(ev.hcStepMessage.thinking.slice(stepStreamedThinkingChars))
            }
            if (ev.hcStepMessage.text && stepStreamedTextChars === 0) {
              appendTextChunk(ev.hcStepMessage.text)
            } else if (ev.hcStepMessage.text && ev.hcStepMessage.text.length > stepStreamedTextChars) {
              appendTextChunk(ev.hcStepMessage.text.slice(stepStreamedTextChars))
            }
            stepStreamedThinkingChars = 0
            stepStreamedTextChars = 0
            return
          }

          if (ev.turnBlocked) {
            turnBlocked = true
          }
          if (ev.sessionId) {
            externalSessionId = ev.sessionId
            hooks.onExternalSessionId(ev.sessionId)
          }
          if (ev.usage) {
            accInput += ev.usage.inputTokens ?? 0
            accOutput += ev.usage.outputTokens ?? 0
            accReasoning += ev.usage.reasoningTokens ?? 0
            accCacheRead += ev.usage.cacheReadTokens ?? 0
            accTotal += ev.usage.totalTokens ?? (ev.usage.inputTokens ?? 0) + (ev.usage.outputTokens ?? 0)
            hooks.onUsage({
              inputTokens: accInput,
              outputTokens: accOutput,
              reasoningTokens: accReasoning,
              cacheReadTokens: accCacheRead,
              totalTokens: accTotal,
            })
          }
          if (!hookActive) {
            if (ev.thinkingDelta) {
              appendThinkingChunk(ev.thinkingDelta)
            }
            if (ev.textDelta) {
              appendTextChunk(ev.textDelta)
            }
            if (ev.finalOutput && !outputText) {
              outputText = ev.finalOutput
              hooks.onTextDelta(ev.finalOutput)
            }
          }
          if (ev.toolStart) {
            toolStartTimes.set(ev.toolStart.callId, Date.now())
            toolNameByCallId.set(ev.toolStart.callId, ev.toolStart.toolName)
            hooks.onToolStart(ev.toolStart)
          }
          if (ev.toolEnd) {
            const started = toolStartTimes.get(ev.toolEnd.callId)
            const durationMs = ev.toolEnd.durationMs ?? (started ? Date.now() - started : 0)
            toolStartTimes.delete(ev.toolEnd.callId)
            const resolvedToolName =
              (!ev.toolEnd.toolName || ev.toolEnd.toolName === 'tool'
                ? toolNameByCallId.get(ev.toolEnd.callId)
                : ev.toolEnd.toolName) ||
              ev.toolEnd.toolName ||
              'tool'
            toolNameByCallId.delete(ev.toolEnd.callId)
            if (thinkingText || committedSteps.some((s) => s.thinking)) needThinkingSep = true
            if (outputText || committedSteps.some((s) => s.text)) needTextSep = true
            hooks.onToolEnd({
              callId: ev.toolEnd.callId,
              toolName: resolvedToolName,
              ok: ev.toolEnd.ok,
              resultText: ev.toolEnd.resultText,
              errorText: ev.toolEnd.errorText,
              durationMs,
              exitCode: ev.toolEnd.exitCode,
            })
          }
          if (ev.errorText) {
            lastErrorText = ev.errorText
          }
        }

        proc.stdout?.setEncoding('utf8')
        proc.stdout?.on('data', (chunk: string) => {
          lineBuf += chunk
          let idx = lineBuf.indexOf('\n')
          while (idx !== -1) {
            handleLine(lineBuf.slice(0, idx))
            lineBuf = lineBuf.slice(idx + 1)
            idx = lineBuf.indexOf('\n')
          }
        })

        proc.stderr?.setEncoding('utf8')
        proc.stderr?.on('data', (chunk: string) => {
          if (stderrBuf.length < 8192) stderrBuf += chunk
        })

        proc.on('error', (err) => {
          const { authoritative, finalOutput, finalThinking } = resolveAuthoritativeTexts()
          finish({
            ok: false,
            outputText: finalOutput,
            thinkingText: finalThinking,
            authoritative,
            externalSessionId,
            errorText: err.message,
          })
        })

        proc.on('close', (code) => {
          if (lineBuf.trim()) {
            handleLine(lineBuf)
          }
          const { authoritative, finalOutput, finalThinking } = resolveAuthoritativeTexts()
          const stoppedCleanlyByMaxSteps = maxStepsReached && turnBlocked && !lastErrorText
          if ((code === 0 && !lastErrorText) || stoppedCleanlyByMaxSteps) {
            finish({
              ok: true,
              outputText: finalOutput,
              thinkingText: finalThinking,
              authoritative,
              externalSessionId,
            })
          } else {
            finish({
              ok: false,
              outputText: finalOutput,
              thinkingText: finalThinking,
              authoritative,
              externalSessionId,
              errorText: lastErrorText || stderrBuf.trim() || `DSH exited with code ${code}`,
            })
          }
        })
      })
    } finally {
      try {
        unlinkSync(patchFile)
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}
