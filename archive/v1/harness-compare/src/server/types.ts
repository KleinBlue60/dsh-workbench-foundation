import {
  STRUCTURED_OUTPUT_PRESETS,
  type AuthMode,
  type ExperimentConfig,
  type FairnessConfig,
  type ModelDescriptor,
  type ProviderProtocol,
  type StructuredOutputConfig,
  type ToolLayerConfig,
} from '../shared/types.js'
import '../shared/rpc.js'

export * from '../shared/types.js'
export * from '../shared/rpc.js'

/** Server-only provider profile (includes unredacted `localSecret`). */
export interface ProviderProfile {
  id: string
  name: string
  protocol: ProviderProtocol
  baseUrl?: string
  authMode: AuthMode
  envVar?: string
  localSecret?: string
  models: ModelDescriptor[]
  isBuiltin: boolean
  updatedAt: number
}

export function createDefaultExperimentConfig(): ExperimentConfig {
  return {
    tools: {
      enabled: true,
      fs: true,
      search: true,
      shell: true,
      web: true,
      subagent: true,
      planning: true,
      mcp: true,
    },
    structuredOutput: {
      enabled: false,
      mode: 'json-schema',
      presetId: 'generic-analysis',
      jsonSchema: STRUCTURED_OUTPUT_PRESETS[0]!.jsonSchema,
      markdownTemplate: STRUCTURED_OUTPUT_PRESETS[3]!.markdownTemplate,
      validateOutput: true,
    },
    fairness: {
      lockUniformParams: true,
      neutralPersona: true,
      injectWorkspaceInstructions: true,
      injectRuntimeContext: true,
      sharedSystemPrompt: '',
      sharedTemperature: null,
      sharedReasoningEffort: '',
      maxToolSteps: 10,
    },
  }
}

export function normalizeExperimentConfig(raw?: Partial<ExperimentConfig> | null): ExperimentConfig {
  const def = createDefaultExperimentConfig()
  if (!raw || typeof raw !== 'object') return def
  const t = raw.tools && typeof raw.tools === 'object' ? raw.tools : ({} as Partial<ToolLayerConfig>)
  const s =
    raw.structuredOutput && typeof raw.structuredOutput === 'object'
      ? raw.structuredOutput
      : ({} as Partial<StructuredOutputConfig>)
  const f = raw.fairness && typeof raw.fairness === 'object' ? raw.fairness : ({} as Partial<FairnessConfig>)

  return {
    tools: {
      enabled: t.enabled ?? def.tools.enabled,
      fs: t.fs ?? def.tools.fs,
      search: t.search ?? def.tools.search,
      shell: t.shell ?? def.tools.shell,
      web: t.web ?? def.tools.web,
      subagent: t.subagent ?? def.tools.subagent,
      planning: t.planning ?? def.tools.planning,
      mcp: t.mcp ?? def.tools.mcp,
    },
    structuredOutput: {
      enabled: s.enabled ?? def.structuredOutput.enabled,
      mode:
        s.mode === 'json-object' || s.mode === 'json-schema' || s.mode === 'markdown-template'
          ? s.mode
          : def.structuredOutput.mode,
      presetId: typeof s.presetId === 'string' && s.presetId ? s.presetId : def.structuredOutput.presetId,
      jsonSchema: typeof s.jsonSchema === 'string' ? s.jsonSchema : def.structuredOutput.jsonSchema,
      markdownTemplate:
        typeof s.markdownTemplate === 'string' ? s.markdownTemplate : def.structuredOutput.markdownTemplate,
      validateOutput: s.validateOutput ?? def.structuredOutput.validateOutput,
    },
    fairness: {
      lockUniformParams: f.lockUniformParams ?? def.fairness.lockUniformParams,
      neutralPersona: f.neutralPersona ?? def.fairness.neutralPersona,
      injectWorkspaceInstructions:
        f.injectWorkspaceInstructions ?? def.fairness.injectWorkspaceInstructions,
      injectRuntimeContext: f.injectRuntimeContext ?? def.fairness.injectRuntimeContext,
      sharedSystemPrompt:
        typeof f.sharedSystemPrompt === 'string' ? f.sharedSystemPrompt : def.fairness.sharedSystemPrompt,
      sharedTemperature:
        typeof f.sharedTemperature === 'number' && Number.isFinite(f.sharedTemperature)
          ? f.sharedTemperature
          : null,
      sharedReasoningEffort:
        typeof f.sharedReasoningEffort === 'string' ? f.sharedReasoningEffort : def.fairness.sharedReasoningEffort,
      maxToolSteps:
        typeof f.maxToolSteps === 'number' && Number.isFinite(f.maxToolSteps)
          ? Math.max(1, Math.min(25, Math.round(f.maxToolSteps)))
          : def.fairness.maxToolSteps,
    },
  }
}
