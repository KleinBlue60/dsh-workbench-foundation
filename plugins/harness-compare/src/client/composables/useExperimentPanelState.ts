import { computed, ref, watch } from 'vue'
import {
  STRUCTURED_OUTPUT_PRESETS,
  type ColumnConfig,
  type ExperimentConfig,
  type RunnerEngine,
  type ToolLayerConfig,
} from '../types.js'

export const EXPERIMENT_TOOL_GROUPS: Array<{
  key: keyof Omit<ToolLayerConfig, 'enabled'>
  label: string
  tip: string
}> = [
  { key: 'fs', label: '文件读写 fs', tip: '读取/列目录/编辑文件 (tool-fs)' },
  { key: 'search', label: '代码搜索 search', tip: 'Glob / Grep 文本检索 (tool-fs-search)' },
  { key: 'shell', label: '终端执行 shell', tip: 'PowerShell / Bash 命令执行' },
  { key: 'web', label: '联网检索 web', tip: 'Web Search 与网页抓取' },
  { key: 'subagent', label: '子代理 subagent', tip: '子代理派生与 Workflow 编排' },
  { key: 'planning', label: '规划 todo/skill', tip: 'Todo / Goal / Skill 工具' },
  { key: 'mcp', label: 'MCP / 记忆', tip: 'MCP 资源与 lan-memory 检索工具' },
]

/**
 * Manages draft buffers, flush-on-close/blur synchronization, and cross-engine
 * capability flags for the ExperimentControlPanel drawer.
 */
export function useExperimentPanelState(opts: {
  getExperiment: () => ExperimentConfig
  getDefaultEngine: () => RunnerEngine
  getCwd: () => string
  getColumns: () => ColumnConfig[] | undefined
  onEmitExperiment: (next: ExperimentConfig) => void
  onEmitCwd: (nextCwd: string) => void
}) {
  const draftCwd = ref(opts.getCwd())
  const draftJsonSchema = ref(opts.getExperiment().structuredOutput.jsonSchema)
  const draftMarkdownTemplate = ref(opts.getExperiment().structuredOutput.markdownTemplate)
  const draftSharedSystemPrompt = ref(opts.getExperiment().fairness.sharedSystemPrompt)

  // Track latest synchronous emits before Vue flushes updated props back down.
  let latestEmittedExperiment: ExperimentConfig | null = null
  let latestEmittedCwd: string | null = null

  const emitExperiment = (next: ExperimentConfig) => {
    latestEmittedExperiment = next
    opts.onEmitExperiment(next)
  }

  watch(opts.getExperiment, () => {
    latestEmittedExperiment = null
  })

  watch(opts.getCwd, (val) => {
    latestEmittedCwd = null
    draftCwd.value = val
  })

  watch(
    () => opts.getExperiment().structuredOutput.jsonSchema,
    (val) => {
      draftJsonSchema.value = val
    },
  )

  watch(
    () => opts.getExperiment().structuredOutput.markdownTemplate,
    (val) => {
      draftMarkdownTemplate.value = val
    },
  )

  watch(
    () => opts.getExperiment().fairness.sharedSystemPrompt,
    (val) => {
      draftSharedSystemPrompt.value = val
    },
  )

  const buildBaseWithDrafts = (buildOpts?: {
    ignoreJsonSchemaDraft?: boolean
    ignoreMarkdownDraft?: boolean
    ignoreSharedSysDraft?: boolean
  }): { next: ExperimentConfig; changed: boolean } => {
    const base = latestEmittedExperiment ?? opts.getExperiment()
    const next: ExperimentConfig = JSON.parse(JSON.stringify(base))
    let changed = false

    if (
      !buildOpts?.ignoreJsonSchemaDraft &&
      draftJsonSchema.value !== base.structuredOutput.jsonSchema
    ) {
      const activePreset = STRUCTURED_OUTPUT_PRESETS.find(
        (p) => p.id === next.structuredOutput.presetId,
      )
      next.structuredOutput.jsonSchema = draftJsonSchema.value
      if (!activePreset || activePreset.jsonSchema !== draftJsonSchema.value) {
        next.structuredOutput.presetId = 'custom'
      }
      changed = true
    }

    if (
      !buildOpts?.ignoreMarkdownDraft &&
      draftMarkdownTemplate.value !== base.structuredOutput.markdownTemplate
    ) {
      const activePreset = STRUCTURED_OUTPUT_PRESETS.find(
        (p) => p.id === next.structuredOutput.presetId,
      )
      next.structuredOutput.markdownTemplate = draftMarkdownTemplate.value
      if (!activePreset || activePreset.markdownTemplate !== draftMarkdownTemplate.value) {
        next.structuredOutput.presetId = 'custom'
      }
      changed = true
    }

    if (
      !buildOpts?.ignoreSharedSysDraft &&
      draftSharedSystemPrompt.value !== base.fairness.sharedSystemPrompt
    ) {
      next.fairness.sharedSystemPrompt = draftSharedSystemPrompt.value
      changed = true
    }

    return { next, changed }
  }

  const flushPendingEdits = (): boolean => {
    let anyChanged = false

    const baseCwd = latestEmittedCwd ?? opts.getCwd()
    const trimmedCwd = draftCwd.value.trim()
    if (!trimmedCwd) {
      draftCwd.value = baseCwd
    } else if (trimmedCwd !== baseCwd) {
      latestEmittedCwd = trimmedCwd
      draftCwd.value = trimmedCwd
      opts.onEmitCwd(trimmedCwd)
      anyChanged = true
    }

    const { next, changed } = buildBaseWithDrafts()
    if (changed) {
      emitExperiment(next)
      anyChanged = true
    }
    return anyChanged
  }

  const patchTools = (patch: Partial<ToolLayerConfig>) => {
    const { next } = buildBaseWithDrafts()
    next.tools = { ...next.tools, ...patch }
    emitExperiment(next)
  }

  const applyToolPreset = (preset: 'none' | 'readonly-explore' | 'full') => {
    const { next } = buildBaseWithDrafts()
    if (preset === 'none') {
      next.tools = {
        enabled: false,
        fs: false,
        search: false,
        shell: false,
        web: false,
        subagent: false,
        planning: false,
        mcp: false,
      }
    } else if (preset === 'readonly-explore') {
      next.tools = {
        enabled: true,
        fs: true,
        search: true,
        shell: false,
        web: false,
        subagent: false,
        planning: false,
        mcp: true,
      }
    } else {
      next.tools = {
        enabled: true,
        fs: true,
        search: true,
        shell: true,
        web: true,
        subagent: true,
        planning: true,
        mcp: true,
      }
    }
    emitExperiment(next)
  }

  const patchStructured = (patch: Partial<ExperimentConfig['structuredOutput']>) => {
    const { next } = buildBaseWithDrafts({
      ignoreJsonSchemaDraft: 'jsonSchema' in patch,
      ignoreMarkdownDraft: 'markdownTemplate' in patch,
    })
    next.structuredOutput = { ...next.structuredOutput, ...patch }
    draftJsonSchema.value = next.structuredOutput.jsonSchema
    draftMarkdownTemplate.value = next.structuredOutput.markdownTemplate
    emitExperiment(next)
  }

  const onPresetSelect = (ev: Event) => {
    const id = (ev.target as HTMLSelectElement).value
    const preset = STRUCTURED_OUTPUT_PRESETS.find((p) => p.id === id)
    if (!preset) {
      const base = latestEmittedExperiment ?? opts.getExperiment()
      if (base.structuredOutput.presetId !== 'custom') {
        patchStructured({ presetId: 'custom' })
      }
      return
    }
    patchStructured({
      presetId: preset.id,
      mode: preset.mode,
      jsonSchema: preset.jsonSchema,
      markdownTemplate: preset.markdownTemplate,
    })
  }

  const patchFairness = (patch: Partial<ExperimentConfig['fairness']>) => {
    const { next } = buildBaseWithDrafts({
      ignoreSharedSysDraft: 'sharedSystemPrompt' in patch,
    })
    next.fairness = { ...next.fairness, ...patch }
    draftSharedSystemPrompt.value = next.fairness.sharedSystemPrompt
    emitExperiment(next)
  }

  const activeEngines = computed<RunnerEngine[]>(() => {
    const def: RunnerEngine = opts.getDefaultEngine() ?? 'dsh-headless'
    const cols = opts.getColumns()
    if (!cols?.length) return [def]
    const locked = opts.getExperiment().fairness.lockUniformParams
    return cols.map((c) => (locked ? def : (c.engineOverride ?? def)))
  })

  const hasApiHarness = computed(() => activeEngines.value.includes('api-harness'))
  const hasDshHeadless = computed(() => activeEngines.value.includes('dsh-headless'))
  const allApiHarness = computed(() => hasApiHarness.value && !hasDshHeadless.value)
  const mixedEngines = computed(() => hasApiHarness.value && hasDshHeadless.value)

  const isGroupUnsupported = (key: keyof Omit<ToolLayerConfig, 'enabled'>): boolean =>
    allApiHarness.value && (key === 'web' || key === 'subagent' || key === 'planning')

  const chipBadgeText = (key: keyof Omit<ToolLayerConfig, 'enabled'>): string => {
    if (isGroupUnsupported(key)) return '仅 dsh-headless 支持'
    if (hasApiHarness.value && key === 'mcp') return '仅控 memory_*'
    if (mixedEngines.value && (key === 'web' || key === 'subagent' || key === 'planning')) {
      return '仅 dsh-headless 栏'
    }
    return ''
  }

  const chipTitle = (g: { key: keyof Omit<ToolLayerConfig, 'enabled'>; tip: string }): string => {
    if (isGroupUnsupported(g.key)) {
      return `${g.tip} — 仅 dsh-headless 支持（当前 api-harness 已禁用）`
    }
    if (hasApiHarness.value && g.key === 'mcp') {
      return `${g.tip} — api-harness 仅控制 memory_search / memory_read_detail`
    }
    if (mixedEngines.value && (g.key === 'web' || g.key === 'subagent' || g.key === 'planning')) {
      return `${g.tip} — 仅 dsh-headless 栏生效（api-harness 栏不支持）`
    }
    return g.tip
  }

  const supportedGroups = computed(() =>
    EXPERIMENT_TOOL_GROUPS.filter((g) => !isGroupUnsupported(g.key)),
  )
  const enabledGroupsCount = computed(() =>
    supportedGroups.value.filter((g) => opts.getExperiment().tools[g.key]).length,
  )

  return {
    draftCwd,
    draftJsonSchema,
    draftMarkdownTemplate,
    draftSharedSystemPrompt,
    flushPendingEdits,
    patchTools,
    applyToolPreset,
    patchStructured,
    onPresetSelect,
    patchFairness,
    hasApiHarness,
    allApiHarness,
    isGroupUnsupported,
    chipBadgeText,
    chipTitle,
    supportedGroups,
    enabledGroupsCount,
  }
}
