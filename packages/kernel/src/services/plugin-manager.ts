import { existsSync, readFileSync, watch, writeFileSync, type FSWatcher } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import yaml from 'js-yaml'
import { Context, Fiber, Service } from 'cordis'

const FIBER_STATE = {
  PENDING: 0,
  LOADING: 1,
  ACTIVE: 2,
  FAILED: 3,
  DISPOSED: 4,
  UNLOADING: 5,
} as const
import {
  extractSchemaDefaults,
  serializeSchema,
  type PluginManifestMeta,
  type PluginNodeInfo,
  type PluginStatus,
  type SerializedSchema,
} from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    pluginManager: PluginManagerService
  }
}

export interface YamlPluginEntry {
  id: string
  package: string
  enabled?: boolean
  config?: Record<string, unknown>
}

export interface WorkbenchYamlConfig {
  plugins: YamlPluginEntry[]
}

export interface PluginManagerConfig {
  configPath: string
  workspaceRoot: string
  mode: 'dev' | 'prod'
  watchServerFiles?: boolean
}

interface ManagedPluginRecord {
  id: string
  packageName: string
  enabled: boolean
  config: Record<string, unknown>
  pluginName: string
  meta: PluginManifestMeta
  inject: string[]
  schema?: SerializedSchema
  fiber?: Fiber
  watcher?: FSWatcher
  error?: string
  errorStack?: string
  loadedAt?: number
  resolvedModulePath?: string
}

function normalizeInjectList(rawInject: unknown): string[] {
  if (!rawInject) return []
  if (Array.isArray(rawInject)) return rawInject.map(String)
  if (typeof rawInject === 'object') return Object.keys(rawInject)
  return []
}

export class PluginManagerService extends Service {
  static inject = ['workbench', 'workbenchLogger', 'server']

  readonly config: PluginManagerConfig
  private records = new Map<string, ManagedPluginRecord>()
  private order: string[] = []
  private reloadSeq = 0

  constructor(ctx: Context, config: PluginManagerConfig) {
    super(ctx, 'pluginManager')
    this.config = config

    ctx.on('internal/status', (fiber) => {
      for (const rec of this.records.values()) {
        if (rec.fiber === fiber) {
          if (fiber.state === FIBER_STATE.FAILED) {
            const err = (fiber as unknown as { _error?: unknown })._error
            rec.error = err instanceof Error ? err.message : err ? String(err) : 'Plugin failed'
            rec.errorStack = err instanceof Error ? err.stack : undefined
          } else if (fiber.state === FIBER_STATE.ACTIVE) {
            rec.error = undefined
            rec.errorStack = undefined
            rec.loadedAt = Date.now()
          }
          this.notifyChanged()
          break
        }
      }
    })

    ctx.on('internal/service', () => {
      this.notifyChanged()
    })

    ctx.effect(() => () => {
      for (const rec of this.records.values()) {
        rec.watcher?.close()
        rec.watcher = undefined
      }
    }, 'pluginManager.watchers.close()')
  }

  private notifyChanged() {
    this.ctx.workbench.refreshState('sys:plugins')
    this.ctx.workbench.refreshState('sys:overview')
  }

  async loadFromConfig(): Promise<void> {
    const parsed = this.readYaml()
    for (const entry of parsed.plugins) {
      await this.registerEntry(entry)
    }
    this.notifyChanged()
  }

  private readYaml(): WorkbenchYamlConfig {
    if (!existsSync(this.config.configPath)) {
      return { plugins: [] }
    }
    const raw = readFileSync(this.config.configPath, 'utf-8')
    const data = yaml.load(raw) as Partial<WorkbenchYamlConfig> | undefined
    const plugins = Array.isArray(data?.plugins) ? data.plugins : []
    return {
      plugins: plugins
        .filter((p): p is YamlPluginEntry => Boolean(p && typeof p.package === 'string'))
        .map((p) => ({
          id: p.id || p.package,
          package: p.package,
          enabled: p.enabled !== false,
          config: p.config && typeof p.config === 'object' ? { ...p.config } : {},
        })),
    }
  }

  private writeYaml(): void {
    const doc: WorkbenchYamlConfig = {
      plugins: this.order
        .map((id) => this.records.get(id))
        .filter((r): r is ManagedPluginRecord => Boolean(r))
        .map((r) => ({
          id: r.id,
          package: r.packageName,
          enabled: r.enabled,
          config: r.config,
        })),
    }
    const dumped = yaml.dump(doc, {
      indent: 2,
      lineWidth: 100,
      noRefs: true,
    })
    writeFileSync(this.config.configPath, dumped, 'utf-8')
  }

  private resolvePackageInfo(specifier: string): {
    entryFile: string
    pkgDir?: string
    meta: PluginManifestMeta
  } {
    // 1. Direct relative or absolute file/folder path
    if (specifier.startsWith('.') || isAbsolute(specifier)) {
      const absTarget = resolve(dirname(this.config.configPath), specifier)
      const pkgJsonPath = join(absTarget, 'package.json')
      if (existsSync(pkgJsonPath)) {
        const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as {
          main?: string
          workbench?: PluginManifestMeta
        }
        const devEntry = join(absTarget, 'src', 'server', 'index.ts')
        const prodEntry = pkg.main ? resolve(absTarget, pkg.main) : join(absTarget, 'dist', 'server', 'index.js')
        const entryFile = this.config.mode === 'dev' && existsSync(devEntry) ? devEntry : prodEntry
        return {
          entryFile,
          pkgDir: absTarget,
          meta: pkg.workbench ?? {},
        }
      }
      return { entryFile: absTarget, meta: {} }
    }

    // 2. Node module resolution from workspace root / config dir
    const req = createRequire(join(this.config.workspaceRoot, 'package.json'))
    let pkgJsonPath: string | undefined
    try {
      pkgJsonPath = req.resolve(`${specifier}/package.json`)
    } catch {
      // Fall back to direct workspace plugins/<short> lookup
      const shortName = specifier.replace(/^@workbench\/plugin-/, '').replace(/^@[^/]+\//, '')
      const candidateDir = join(this.config.workspaceRoot, 'plugins', shortName)
      if (existsSync(join(candidateDir, 'package.json'))) {
        pkgJsonPath = join(candidateDir, 'package.json')
      }
    }

    if (pkgJsonPath && existsSync(pkgJsonPath)) {
      const pkgDir = dirname(pkgJsonPath)
      const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as {
        main?: string
        workbench?: PluginManifestMeta
      }
      const devEntry = join(pkgDir, 'src', 'server', 'index.ts')
      const prodEntry = pkg.main ? resolve(pkgDir, pkg.main) : join(pkgDir, 'dist', 'server', 'index.js')
      const entryFile = this.config.mode === 'dev' && existsSync(devEntry) ? devEntry : prodEntry
      return {
        entryFile,
        pkgDir,
        meta: pkg.workbench ?? {},
      }
    }

    const resolved = req.resolve(specifier)
    return { entryFile: resolved, meta: {} }
  }

  private async registerEntry(entry: YamlPluginEntry): Promise<ManagedPluginRecord> {
    const record: ManagedPluginRecord = {
      id: entry.id,
      packageName: entry.package,
      enabled: entry.enabled !== false,
      config: entry.config ?? {},
      pluginName: entry.id,
      meta: {},
      inject: [],
    }
    if (!this.records.has(record.id)) {
      this.order.push(record.id)
    }
    this.records.set(record.id, record)

    await this.inspectAndMaybeMount(record)
    return record
  }

  private async inspectAndMaybeMount(record: ManagedPluginRecord): Promise<void> {
    // Dispose any existing fiber first
    if (record.fiber) {
      try {
        await record.fiber.dispose()
      } catch (err) {
        this.ctx.workbenchLogger.warn('plugin-manager', `Error disposing plugin "${record.id}"`, {
          error: err instanceof Error ? err.message : String(err),
        })
      }
      record.fiber = undefined
    }

    record.error = undefined
    record.errorStack = undefined

    let resolvedInfo: ReturnType<PluginManagerService['resolvePackageInfo']>
    try {
      resolvedInfo = this.resolvePackageInfo(record.packageName)
      record.meta = resolvedInfo.meta
      record.resolvedModulePath = resolvedInfo.entryFile
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err)
      record.errorStack = err instanceof Error ? err.stack : undefined
      this.ctx.workbenchLogger.error('plugin-manager', `Failed to resolve plugin "${record.packageName}": ${record.error}`)
      return
    }

    this.ensureDevWatcher(record, resolvedInfo.pkgDir)

    let mod: Record<string, any>
    try {
      const importUrl = `${pathToFileURL(resolvedInfo.entryFile).href}?v=${++this.reloadSeq}`
      mod = (await import(importUrl)) as Record<string, any>
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err)
      record.errorStack = err instanceof Error ? err.stack : undefined
      this.ctx.workbenchLogger.error('plugin-manager', `Failed to import plugin "${record.packageName}": ${record.error}`)
      return
    }

    const pluginTarget = mod.apply || mod.default || mod
    const rawName = (mod.name as string | undefined) || (pluginTarget?.name as string | undefined) || record.id
    record.pluginName = rawName === 'apply' ? record.id : rawName

    const rawInject = mod.inject ?? pluginTarget?.inject
    record.inject = normalizeInjectList(rawInject)

    const rawConfigSchema = mod.Config ?? pluginTarget?.Config
    if (rawConfigSchema) {
      record.schema = serializeSchema(rawConfigSchema)
      const defaults = extractSchemaDefaults(record.schema)
      record.config = { ...defaults, ...record.config }
    } else {
      record.schema = undefined
    }

    if (!record.enabled) {
      return
    }

    try {
      // Build a clean Cordis plugin component preserving name, inject, Config, and apply
      const component =
        typeof pluginTarget === 'function' && !mod.apply
          ? pluginTarget
          : {
              name: record.pluginName,
              inject: rawInject,
              Config: rawConfigSchema,
              apply: mod.apply ?? pluginTarget.apply ?? pluginTarget,
            }

      const fiberPromise = this.ctx.use(component, record.config)
      record.fiber = fiberPromise
      await fiberPromise

      if (record.fiber.state === FIBER_STATE.FAILED) {
        const err = (record.fiber as unknown as { _error?: unknown })._error
        record.error = err instanceof Error ? err.message : err ? String(err) : 'Plugin initialization failed'
        record.errorStack = err instanceof Error ? err.stack : undefined
      } else if (record.fiber.state === FIBER_STATE.ACTIVE) {
        record.loadedAt = Date.now()
        this.ctx.workbenchLogger.info('plugin-manager', `Plugin "${record.pluginName}" (${record.id}) activated`)
      }
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err)
      record.errorStack = err instanceof Error ? err.stack : undefined
      this.ctx.workbenchLogger.error('plugin-manager', `Plugin "${record.id}" failed: ${record.error}`)
    }
  }

  private ensureDevWatcher(record: ManagedPluginRecord, pkgDir?: string) {
    if (this.config.mode !== 'dev' || this.config.watchServerFiles === false) return
    if (record.watcher || !pkgDir) return
    const serverSrcDir = join(pkgDir, 'src', 'server')
    if (!existsSync(serverSrcDir)) return

    let debounceTimer: NodeJS.Timeout | undefined
    try {
      record.watcher = watch(serverSrcDir, { recursive: true }, (_event, filename) => {
        if (!filename || !/\.(ts|js|mjs)$/.test(filename)) return
        clearTimeout(debounceTimer)
        debounceTimer = setTimeout(() => {
          this.ctx.workbenchLogger.info(
            'hmr',
            `Server file changed in "${record.id}" (${filename}), hot-reloading fiber...`,
          )
          void this.reloadPlugin(record.id)
        }, 150)
      })
    } catch {
      // Recursive fs.watch may be unsupported in rare environments; non-fatal
    }
  }

  private computeStatus(record: ManagedPluginRecord): PluginStatus {
    if (!record.enabled) return 'disabled'
    if (record.error) return 'failed'
    if (!record.fiber) return 'failed'
    switch (record.fiber.state) {
      case FIBER_STATE.ACTIVE:
        return 'active'
      case FIBER_STATE.LOADING:
        return 'loading'
      case FIBER_STATE.PENDING:
        return 'pending'
      case FIBER_STATE.FAILED:
        return 'failed'
      default:
        return 'disabled'
    }
  }

  private computeMissingDeps(record: ManagedPluginRecord): string[] {
    if (!record.inject.length) return []
    const missing: string[] = []
    for (const dep of record.inject) {
      if (!this.ctx.reflect._getImpl(dep, true)) {
        missing.push(dep)
      }
    }
    return missing
  }

  private toNodeInfo(record: ManagedPluginRecord): PluginNodeInfo {
    const name = record.pluginName
    return {
      id: record.id,
      name,
      packageName: record.packageName,
      enabled: record.enabled,
      status: this.computeStatus(record),
      config: { ...record.config },
      schema: record.schema,
      meta: record.meta,
      inject: [...record.inject],
      missingDeps: this.computeMissingDeps(record),
      error: record.error,
      errorStack: record.errorStack,
      entriesCount: this.ctx.workbench.getEntriesByPlugin(name),
      rpcMethods: this.ctx.workbench.getRpcMethodsByPlugin(name),
      stateKeys: this.ctx.workbench.getStateKeysByPlugin(name),
      httpRoutes: this.ctx.server.getRoutesByPlugin(name),
      loadedAt: record.loadedAt,
    }
  }

  listPlugins(): PluginNodeInfo[] {
    return this.order
      .map((id) => this.records.get(id))
      .filter((r): r is ManagedPluginRecord => Boolean(r))
      .map((r) => this.toNodeInfo(r))
  }

  getPlugin(id: string): PluginNodeInfo | undefined {
    const rec = this.records.get(id)
    return rec ? this.toNodeInfo(rec) : undefined
  }

  async togglePlugin(id: string, enabled: boolean): Promise<PluginNodeInfo> {
    const rec = this.records.get(id)
    if (!rec) throw new Error(`Plugin "${id}" not found`)
    rec.enabled = enabled
    this.writeYaml()
    await this.inspectAndMaybeMount(rec)
    this.notifyChanged()
    this.ctx.workbenchLogger.info('plugin-manager', `Plugin "${id}" ${enabled ? 'enabled' : 'disabled'}`)
    return this.toNodeInfo(rec)
  }

  async updatePluginConfig(id: string, config: Record<string, unknown>): Promise<PluginNodeInfo> {
    const rec = this.records.get(id)
    if (!rec) throw new Error(`Plugin "${id}" not found`)
    rec.config = { ...config }
    this.writeYaml()
    await this.inspectAndMaybeMount(rec)
    this.notifyChanged()
    this.ctx.workbenchLogger.info('plugin-manager', `Plugin "${id}" configuration updated and applied`)
    return this.toNodeInfo(rec)
  }

  async reloadPlugin(id: string): Promise<PluginNodeInfo> {
    const rec = this.records.get(id)
    if (!rec) throw new Error(`Plugin "${id}" not found`)
    await this.inspectAndMaybeMount(rec)
    this.notifyChanged()
    return this.toNodeInfo(rec)
  }

  async addPlugin(
    packageName: string,
    config: Record<string, unknown> = {},
    enabled = true,
  ): Promise<PluginNodeInfo> {
    const baseId = packageName.replace(/^@workbench\/plugin-/, '').replace(/^@/, '').replace(/\//g, '-')
    let id = baseId
    let idx = 2
    while (this.records.has(id)) {
      id = `${baseId}-${idx++}`
    }
    const rec = await this.registerEntry({
      id,
      package: packageName,
      enabled,
      config,
    })
    this.writeYaml()
    this.notifyChanged()
    return this.toNodeInfo(rec)
  }

  async removePlugin(id: string): Promise<boolean> {
    const rec = this.records.get(id)
    if (!rec) return false
    rec.watcher?.close()
    if (rec.fiber) {
      await rec.fiber.dispose()
    }
    this.records.delete(id)
    this.order = this.order.filter((x) => x !== id)
    this.writeYaml()
    this.notifyChanged()
    this.ctx.workbenchLogger.info('plugin-manager', `Plugin "${id}" removed`)
    return true
  }

  /**
   * Programmatically mount an inline Cordis component for diagnostics or testing.
   */
  async mountInlinePlugin(
    id: string,
    component: Parameters<Context['use']>[0],
    config: Record<string, unknown> = {},
  ): Promise<PluginNodeInfo> {
    const record: ManagedPluginRecord = {
      id,
      packageName: `inline:${id}`,
      enabled: true,
      config,
      pluginName: (component as { name?: string }).name || id,
      meta: { displayName: id, description: 'Inline plugin' },
      inject: normalizeInjectList((component as { inject?: unknown }).inject),
    }
    if (!this.records.has(id)) {
      this.order.push(id)
    }
    this.records.set(id, record)

    try {
      const fiber = this.ctx.use(component, config)
      record.fiber = fiber
      await fiber
      if (fiber.state === FIBER_STATE.FAILED) {
        const err = (fiber as unknown as { _error?: unknown })._error
        record.error = err instanceof Error ? err.message : String(err)
        record.errorStack = err instanceof Error ? err.stack : undefined
      } else if (fiber.state === FIBER_STATE.ACTIVE) {
        record.loadedAt = Date.now()
      }
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err)
      record.errorStack = err instanceof Error ? err.stack : undefined
    }
    this.notifyChanged()
    return this.toNodeInfo(record)
  }
}
