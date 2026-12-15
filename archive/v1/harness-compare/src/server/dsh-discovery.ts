import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { commandExists } from '@workbench/kernel'
import type { ModelDescriptor, ProviderProfile } from './types.js'

export interface DshDiscoveryResult {
  dshAvailable: boolean
  dshCommand: string
  detail: string
  builtinProviders: Array<Omit<ProviderProfile, 'updatedAt'>>
}

export interface DshUserPatchInspection {
  allPiAiProviders: Record<string, Record<string, any>>
  headlessPiAiProviders: Record<string, Record<string, any>>
  mcpPluginIds: string[]
  memoryPluginIds: string[]
}

export const DEEPSEEK_BUILTIN_REASONING_EFFORTS = ['off', 'low', 'high', 'max'] as const

export const DEFAULT_DEEPSEEK_MODELS: ModelDescriptor[] = [
  {
    id: 'deepseek-flash',
    name: 'DeepSeek-V4.1-Flash',
    contextWindow: 1048576,
    maxTokens: 256000,
    reasoningEfforts: [...DEEPSEEK_BUILTIN_REASONING_EFFORTS],
    supportsVision: true,
  },
  {
    id: 'deepseek-v4-pro',
    name: 'DeepSeek-V4-Pro',
    contextWindow: 1048576,
    maxTokens: 256000,
    reasoningEfforts: [...DEEPSEEK_BUILTIN_REASONING_EFFORTS],
  },
]

/**
 * Custom YAML schema tolerating DSH `!!js` tags as inert metadata strings
 * without ever evaluating arbitrary JS expressions.
 */
const SAFE_DSH_YAML_SCHEMA = yaml.DEFAULT_SCHEMA.extend([
  new yaml.Type('tag:yaml.org,2002:js', {
    kind: 'scalar',
    construct: (data: unknown) => (typeof data === 'string' ? `__dsh_js__:${data}` : ''),
  }),
  new yaml.Type('tag:yaml.org,2002:js/function', {
    kind: 'scalar',
    construct: (data: unknown) => (typeof data === 'string' ? `__dsh_js__:${data}` : ''),
  }),
])

function stripJsExpressionsDeep(val: unknown): unknown {
  if (typeof val === 'string') {
    return val.startsWith('__dsh_js__:') ? undefined : val
  }
  if (Array.isArray(val)) {
    return val.map(stripJsExpressionsDeep).filter((x) => x !== undefined)
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(val)) {
      const cleaned = stripJsExpressionsDeep(v)
      if (cleaned !== undefined) out[k] = cleaned
    }
    return out
  }
  return val
}

const SECRET_PROVIDER_KEYS = new Set([
  'apikey',
  'secret',
  'secretkey',
  'accesstoken',
  'refreshtoken',
  'password',
  'token',
])

function sanitizeDshProviderConfig(raw: unknown): Record<string, any> | null {
  const cleaned = stripJsExpressionsDeep(raw)
  if (!cleaned || typeof cleaned !== 'object' || Array.isArray(cleaned)) return null
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(cleaned)) {
    if (SECRET_PROVIDER_KEYS.has(k.toLowerCase())) continue
    out[k] = structuredClone(v)
  }
  return out
}

export function tryReadYamlPatch(filePath: string): Array<Record<string, any>> {
  try {
    if (!existsSync(filePath)) return []
    const raw = readFileSync(filePath, 'utf8')
    const parsed = yaml.load(raw, { schema: SAFE_DSH_YAML_SCHEMA })
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x === 'object') : []
  } catch {
    return []
  }
}

function tryReadSettingsYamlProviders(filePath: string): Record<string, Record<string, any>> {
  try {
    if (!existsSync(filePath)) return {}
    const raw = readFileSync(filePath, 'utf8')
    const parsed = yaml.load(raw, { schema: SAFE_DSH_YAML_SCHEMA })
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const piAi = (parsed as Record<string, any>)['llm-pi-ai']
    const providers = piAi?.providers
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return {}
    const out: Record<string, Record<string, any>> = {}
    for (const [provId, provCfg] of Object.entries(providers)) {
      const safeCfg = sanitizeDshProviderConfig(provCfg)
      if (safeCfg) out[provId] = safeCfg
    }
    return out
  } catch {
    return {}
  }
}

export function extractModelReasoningEfforts(rawEfforts: unknown): string[] | undefined {
  if (Array.isArray(rawEfforts)) {
    return rawEfforts.map(String).filter(Boolean)
  }
  if (rawEfforts === false) {
    return []
  }
  if (rawEfforts && typeof rawEfforts === 'object') {
    return Object.keys(rawEfforts as Record<string, unknown>).filter(Boolean)
  }
  return undefined
}

function collectDynamicPluginIds(
  entries: Array<Record<string, any>>,
  mcpSet: Set<string>,
  memSet: Set<string>,
) {
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue
    if (Array.isArray(entry.insert)) {
      collectDynamicPluginIds(entry.insert, mcpSet, memSet)
      continue
    }
    if (entry.group && Array.isArray(entry.config)) {
      collectDynamicPluginIds(entry.config, mcpSet, memSet)
    }
    const id = typeof entry.id === 'string' ? entry.id.trim() : ''
    const pkgName = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (!id) continue
    const idLower = id.toLowerCase()
    const nameLower = pkgName.toLowerCase()

    if (
      idLower === 'lan-memory-dsh' ||
      idLower.includes('lan-memory') ||
      nameLower.includes('lan-memory')
    ) {
      memSet.add(id)
    }
    if (
      nameLower === '@deepseek-ai/dsh-mcp-client' ||
      nameLower.includes('mcp-client') ||
      idLower.startsWith('magpie-mcp-') ||
      idLower.startsWith('mcp-')
    ) {
      mcpSet.add(id)
    }
  }
}

/**
 * Inspects non-secret DSH settings & `cordis.patch.yml` layers in DSH's true override priority order:
 * `$DSH_HOME/settings.yaml` (base/fallback) -> `profiles/desktop` -> `profiles/web` -> `profiles/headless` -> `$DSH_HOME/cordis.patch.yml`.
 * Never reads `.env` or `.credentials.yaml`, and never copies plaintext secrets.
 */
export function inspectDshUserPatchLayers(customDshHome?: string): DshUserPatchInspection {
  const allPiAiProviders: Record<string, Record<string, any>> = {}
  const headlessPiAiProviders: Record<string, Record<string, any>> = {}
  const mcpSet = new Set<string>()
  const memSet = new Set<string>()

  try {
    const dshHome = customDshHome || process.env.DSH_HOME || join(homedir(), '.dsh')

    // Base/fallback layer: legacy/unimported $DSH_HOME/settings.yaml (overridden by cordis.patch.yml layers below)
    const settingsProviders = tryReadSettingsYamlProviders(join(dshHome, 'settings.yaml'))
    for (const [provId, provCfg] of Object.entries(settingsProviders)) {
      allPiAiProviders[provId] = structuredClone(provCfg)
      headlessPiAiProviders[provId] = structuredClone(provCfg)
    }

    // Ascending priority order: later entries override earlier ones (matching DSH applyPatches)
    const orderedFiles: Array<{ path: string; appliesToHeadless: boolean }> = [
      { path: join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), appliesToHeadless: false },
      { path: join(dshHome, 'profiles', 'web', 'cordis.patch.yml'), appliesToHeadless: false },
      { path: join(dshHome, 'profiles', 'headless', 'cordis.patch.yml'), appliesToHeadless: true },
      { path: join(dshHome, 'cordis.patch.yml'), appliesToHeadless: true },
    ]

    for (const item of orderedFiles) {
      const patches = tryReadYamlPatch(item.path)
      if (!patches.length) continue

      if (item.appliesToHeadless) {
        collectDynamicPluginIds(patches, mcpSet, memSet)
      }

      for (const entry of patches) {
        const targetEntries = Array.isArray(entry.insert) ? entry.insert : [entry]
        for (const row of targetEntries) {
          if (
            row &&
            row.id === 'llm-pi-ai' &&
            row.config?.providers &&
            typeof row.config.providers === 'object' &&
            !Array.isArray(row.config.providers)
          ) {
            for (const [provId, provCfg] of Object.entries(row.config.providers)) {
              const safeCfg = sanitizeDshProviderConfig(provCfg)
              if (!safeCfg) continue
              allPiAiProviders[provId] = structuredClone(safeCfg)
              if (item.appliesToHeadless) {
                headlessPiAiProviders[provId] = structuredClone(safeCfg)
              }
            }
          }
        }
      }
    }
  } catch {
    // Ignore missing or unreadable profile directories
  }

  return {
    allPiAiProviders,
    headlessPiAiProviders,
    mcpPluginIds: [...mcpSet],
    memoryPluginIds: [...memSet],
  }
}

/**
 * Safely discovers DSH CLI availability and configured provider/model IDs.
 * Never reads or exposes `.env` or `.credentials.yaml` secrets.
 */
export function discoverDshEnvironment(dshCommand = 'dsh', customDshHome?: string): DshDiscoveryResult {
  const cmd = dshCommand.trim() || 'dsh'
  const available = commandExists(cmd)

  const builtinProviders: Array<Omit<ProviderProfile, 'updatedAt'>> = [
    {
      id: 'deepseek-official',
      name: 'DeepSeek Official (DSH 内建)',
      protocol: 'dsh-builtin',
      authMode: 'dsh-managed',
      models: DEFAULT_DEEPSEEK_MODELS.map((m) => ({ ...m })),
      isBuiltin: true,
    },
    {
      id: 'deepseek-account',
      name: 'DeepSeek Account (DSH 账号登录)',
      protocol: 'dsh-builtin',
      authMode: 'dsh-managed',
      models: DEFAULT_DEEPSEEK_MODELS.map((m) => ({ ...m })),
      isBuiltin: true,
    },
  ]

  const inspection = inspectDshUserPatchLayers(customDshHome)
  for (const [provId, provCfg] of Object.entries(inspection.allPiAiProviders)) {
    const rawModels = Array.isArray(provCfg.models) ? provCfg.models : []
    const overrideEntries =
      !rawModels.length &&
      provCfg.modelOverrides &&
      typeof provCfg.modelOverrides === 'object' &&
      !Array.isArray(provCfg.modelOverrides)
        ? Object.entries<any>(provCfg.modelOverrides).map(([id, m]) => ({
            ...(m && typeof m === 'object' ? m : {}),
            id,
          }))
        : []
    const sourceModels = rawModels.length ? rawModels : overrideEntries
    const models: ModelDescriptor[] = sourceModels
      .filter((m: any) => m && typeof m.id === 'string' && m.id.trim())
      .map((m: any) => {
        const efforts = extractModelReasoningEfforts(m.reasoningEfforts)
        const supportsVision = Array.isArray(m.input) ? m.input.includes('image') : undefined
        return {
          id: String(m.id),
          name: String(m.name || m.id),
          ...(typeof m.contextWindow === 'number' ? { contextWindow: m.contextWindow } : {}),
          ...(typeof m.maxTokens === 'number' ? { maxTokens: m.maxTokens } : {}),
          ...(efforts !== undefined ? { reasoningEfforts: efforts } : {}),
          ...(supportsVision !== undefined ? { supportsVision } : {}),
        }
      })
    if (!models.length) continue
    builtinProviders.push({
      id: `dsh:${provId}`,
      name: `${provCfg.displayName || provId} (DSH 配置)`,
      protocol: (provCfg.api || 'openai-completions') as ProviderProfile['protocol'],
      baseUrl: typeof provCfg.baseURL === 'string' ? provCfg.baseURL : undefined,
      authMode: 'dsh-managed',
      envVar: typeof provCfg.apiKeyEnv === 'string' ? provCfg.apiKeyEnv : undefined,
      models,
      isBuiltin: true,
    })
  }

  return {
    dshAvailable: available,
    dshCommand: cmd,
    detail: available
      ? `DSH CLI (${cmd}) 已就绪，支持 headless --json 同构评测`
      : `未在 PATH 中找到 "${cmd}"，DSH Headless 不可用（可使用内置 API Harness 对比）`,
    builtinProviders,
  }
}
