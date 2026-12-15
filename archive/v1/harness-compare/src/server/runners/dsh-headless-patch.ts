import yaml from 'js-yaml'
import {
  DEEPSEEK_BUILTIN_REASONING_EFFORTS,
  extractModelReasoningEfforts,
  inspectDshUserPatchLayers,
} from '../dsh-discovery.js'
import type { ExperimentConfig, ParamAdaptation } from '../types.js'
import type { RunnerExecuteInput } from './types.js'

export const DSH_TOOL_GROUPS = {
  fs: ['tool-fs', 'working-directory-context'],
  search: ['tool-fs-search'],
  shell: ['tool-bash', 'tool-pwsh', 'tool-jobs'],
  web: ['tool-web'],
  subagent: ['tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'tool-agent-team', 'tool-workflow'],
  planning: ['tool-todo', 'tool-goal', 'tool-skill', 'plan-mode', 'skill', 'skill-filesystem', 'goal', 'goal-round-driver'],
  mcp: ['mcp-resources'],
} as const

export const CUSTOM_PI_AI_REASONING_EFFORTS_MAP: Record<string, string | null> = {
  off: null,
  minimal: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  xhigh: 'high',
  max: 'high',
}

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

export function normalizeReasoningEffortForRoute(input: {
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

export interface DshPatchBuildResult {
  yaml: string
  adaptations: ParamAdaptation[]
  effectiveReasoningEffort?: string
}

export function buildPatchYamlWithMeta(input: {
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
}): DshPatchBuildResult {
  const patches: Array<Record<string, any>> = []
  const adaptations: ParamAdaptation[] = []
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
  let discoveredEffortMap: Record<string, unknown> | undefined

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
          if (hit.reasoningEfforts && typeof hit.reasoningEfforts === 'object' && !Array.isArray(hit.reasoningEfforts)) {
            discoveredEffortMap = hit.reasoningEfforts as Record<string, unknown>
          }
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
          if (ov.reasoningEfforts && typeof ov.reasoningEfforts === 'object' && !Array.isArray(ov.reasoningEfforts)) {
            discoveredEffortMap = ov.reasoningEfforts as Record<string, unknown>
          }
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

  const rawEffort = input.reasoningEffort?.trim()
  const normalizedEffort = normalizeReasoningEffortForRoute({
    rawEffort,
    isBuiltin,
    isDiscoveredDsh,
    supportedEfforts: discoveredSupportedEfforts,
  })

  let effectiveEffortForDisclosure = normalizedEffort
  if (rawEffort) {
    if (isBuiltin) {
      if (!normalizedEffort) {
        adaptations.push({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: rawEffort,
          effective: 'default',
          reason: `模型 supportedEfforts 不支持 reasoningEffort "${rawEffort}"，已移除按默认运行`,
        })
      } else if (normalizedEffort !== rawEffort) {
        adaptations.push({
          param: 'reasoningEffort',
          action: 'mapped',
          requested: rawEffort,
          effective: normalizedEffort,
          reason: `模型 supportedEfforts 将 reasoningEffort "${rawEffort}" 映射为 "${normalizedEffort}"`,
        })
      }
    } else if (isDiscoveredDsh && discoveredSupportedEfforts !== undefined) {
      if (!normalizedEffort) {
        adaptations.push({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: rawEffort,
          effective: 'default',
          reason: `模型 supportedEfforts [${discoveredSupportedEfforts.join(', ')}] 不支持 reasoningEffort "${rawEffort}"，已移除`,
        })
      } else if (normalizedEffort !== rawEffort) {
        adaptations.push({
          param: 'reasoningEffort',
          action: 'mapped',
          requested: rawEffort,
          effective: normalizedEffort,
          reason: `模型 supportedEfforts 将 reasoningEffort "${rawEffort}" 改写为 "${normalizedEffort}"`,
        })
      } else if (discoveredEffortMap && normalizedEffort in discoveredEffortMap) {
        const mappedVal = discoveredEffortMap[normalizedEffort]
        if (mappedVal === null && rawEffort !== 'off') {
          effectiveEffortForDisclosure = undefined
          adaptations.push({
            param: 'reasoningEffort',
            action: 'dropped',
            requested: rawEffort,
            effective: 'default',
            reason: `模型 supportedEfforts 将 "${rawEffort}" 映射为关闭，已按默认运行`,
          })
        } else if (typeof mappedVal === 'string' && mappedVal !== rawEffort) {
          effectiveEffortForDisclosure = mappedVal
          adaptations.push({
            param: 'reasoningEffort',
            action: 'mapped',
            requested: rawEffort,
            effective: mappedVal,
            reason: `模型 supportedEfforts 将 reasoningEffort "${rawEffort}" 改写为 "${mappedVal}"`,
          })
        }
      }
    } else if (!isBuiltin && !isDiscoveredDsh) {
      if (!(rawEffort in CUSTOM_PI_AI_REASONING_EFFORTS_MAP)) {
        adaptations.push({
          param: 'reasoningEffort',
          action: 'dropped',
          requested: rawEffort,
          effective: 'default',
          reason: `模型推理强度配置不支持 "${rawEffort}"，已按默认运行`,
        })
      } else {
        const mappedCustom = CUSTOM_PI_AI_REASONING_EFFORTS_MAP[rawEffort]
        if (mappedCustom !== null && mappedCustom !== rawEffort) {
          effectiveEffortForDisclosure = mappedCustom
          adaptations.push({
            param: 'reasoningEffort',
            action: 'mapped',
            requested: rawEffort,
            effective: mappedCustom,
            reason: `模型 supportedEfforts 将 reasoningEffort "${rawEffort}" 映射为 "${mappedCustom}"`,
          })
        }
      }
    }
  }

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
      if (!input.experiment.fairness.injectWorkspaceInstructions) {
        disabledPluginIds.add('agent-instructions')
      }
      if (!tools.mcp) {
        disabledPluginIds.add('lan-memory-dsh')
        for (const mcpId of inspection.mcpPluginIds) disabledPluginIds.add(mcpId)
        for (const memId of inspection.memoryPluginIds) disabledPluginIds.add(memId)
      }
    }

    const so = input.experiment.structuredOutput
    if (so.enabled && (so.mode === 'json-schema' || so.mode === 'json-object')) {
      adaptations.push({
        param: 'structuredOutput',
        action: 'downgraded',
        requested: so.mode,
        effective: 'prompt-only',
        reason: '当前执行引擎无原生结构化输出参数，已降级为系统提示词约束',
      })
    }

    const hasCustomSys = Boolean(input.systemPrompt?.trim())
    const neutralPersona = Boolean(input.experiment.fairness.neutralPersona)
    const toolsEnabled = Boolean(input.experiment.tools.enabled)
    const includeRuntimeContext = Boolean(toolsEnabled && input.experiment.fairness.injectRuntimeContext)
    if (neutralPersona || hasCustomSys || !toolsEnabled || !includeRuntimeContext) {
      patches.push({
        id: 'system-prompt',
        config: {
          includeHarnessIdentity: !neutralPersona,
          includeRuntimeContext,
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

  return {
    yaml: yaml.dump(patches, { indent: 2, noRefs: true }),
    adaptations,
    effectiveReasoningEffort: effectiveEffortForDisclosure,
  }
}

export function buildPatchYaml(input: Parameters<typeof buildPatchYamlWithMeta>[0]): string {
  return buildPatchYamlWithMeta(input).yaml
}
