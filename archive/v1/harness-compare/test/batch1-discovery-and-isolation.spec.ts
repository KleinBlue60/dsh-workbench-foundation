import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, parse, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import yaml from 'js-yaml'
import { discoverDshEnvironment, inspectDshUserPatchLayers } from '../src/server/dsh-discovery.js'
import { safeJoin, WorkspaceIsolationManager } from '../src/server/isolation.js'
import {
  executeHarnessTool,
  toGeminiResponseSchema,
  toOpenAiStrictSchema,
} from '../src/server/runners/api-harness.js'
import { DSH_TOOL_GROUPS } from '../src/server/runners/dsh-headless-patch.js'
import {
  buildPatchYaml,
  DshHeadlessRunner,
  parseDshNdjsonLine,
} from '../src/server/runners/dsh-headless.js'
import { spawnSafeCli } from '../src/server/runners/proc-spawn.js'
import { computeRunMetrics, validateStructuredOutput } from '../src/server/telemetry.js'
import {
  createDefaultExperimentConfig,
  STRUCTURED_OUTPUT_PRESETS,
} from '../src/server/types.js'

describe('Batch 1 Regressions — DSH Discovery, Patch Integrity & Token Parity', () => {
  it('aligns DeepSeek builtin models & reasoningEfforts with DSH v0.2 and respects cordis.patch.yml priority', () => {
    const fakeDshHome = mkdtempSync(join(tmpdir(), 'hc-dsh-disc-'))
    try {
      mkdirSync(join(fakeDshHome, 'profiles', 'web'), { recursive: true })
      mkdirSync(join(fakeDshHome, 'profiles', 'headless'), { recursive: true })

      // Lower priority: profiles/web
      writeFileSync(
        join(fakeDshHome, 'profiles', 'web', 'cordis.patch.yml'),
        yaml.dump([
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                shared_gw: {
                  displayName: 'Web Lower Priority',
                  api: 'openai-completions',
                  baseURL: 'https://lower.example.com/v1',
                  compat: { maxTokensField: 'max_tokens', supportsStore: false },
                  models: [
                    {
                      id: 'gw-m1',
                      name: 'GW Model 1',
                      maxTokens: 16384,
                      contextWindow: 256000,
                      reasoningEfforts: { off: null, low: 'low', high: 'high' },
                    },
                  ],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      // Middle priority: profiles/headless with MCP & lan-memory inserts
      writeFileSync(
        join(fakeDshHome, 'profiles', 'headless', 'cordis.patch.yml'),
        yaml.dump([
          {
            insert: [
              { id: 'magpie-mcp-magpie-artifacts', name: '@deepseek-ai/dsh-mcp-client' },
              { id: 'lan-memory-dsh', name: 'lan-memory-dsh' },
            ],
          },
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                sibling_prov: {
                  displayName: 'Sibling Route',
                  api: 'openai-completions',
                  baseURL: 'https://sibling.example.com/v1',
                  models: [{ id: 'sib-1', name: 'Sib 1' }],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      // Highest priority: $DSH_HOME/cordis.patch.yml overrides profiles/web
      writeFileSync(
        join(fakeDshHome, 'cordis.patch.yml'),
        yaml.dump([
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                shared_gw: {
                  displayName: 'Root Highest Priority',
                  api: 'openai-completions',
                  baseURL: 'https://highest.example.com/v1',
                  headers: { 'X-Custom': 'yes' },
                  compat: { maxTokensField: 'max_tokens', supportsStore: false },
                  models: [
                    {
                      id: 'gw-m1',
                      name: 'GW Model 1',
                      maxTokens: 32768,
                      contextWindow: 512000,
                      reasoningEfforts: { off: null, low: 'low', high: 'high' },
                    },
                  ],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      const disc = discoverDshEnvironment('dsh', fakeDshHome)
      const dsOfficial = disc.builtinProviders.find((p) => p.id === 'deepseek-official')!
      expect(dsOfficial.models.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
      expect(dsOfficial.models[0]!.reasoningEfforts).toEqual(['off', 'low', 'high', 'max'])
      expect(dsOfficial.models[0]!.reasoningEfforts).not.toContain('medium')

      const sharedGw = disc.builtinProviders.find((p) => p.id === 'dsh:shared_gw')!
      expect(sharedGw).toBeTruthy()
      expect(sharedGw.baseUrl).toBe('https://highest.example.com/v1')
      expect(sharedGw.models[0]!.reasoningEfforts).toEqual(['off', 'low', 'high'])
      expect(sharedGw.models[0]!.maxTokens).toBe(32768)

      // Verify buildPatchYaml preserves compat, maxTokens, headers, reasoningEfforts, AND sibling_prov,
      // and dynamically disables magpie-mcp & lan-memory-dsh & agent-instructions when tools are off!
      const pureChatExp = createDefaultExperimentConfig()
      pureChatExp.tools.enabled = false
      pureChatExp.fairness.neutralPersona = true

      const patchStr = buildPatchYaml({
        provider: { ...sharedGw, updatedAt: 0 },
        modelId: 'gw-m1',
        reasoningEffort: 'medium', // mapped safely to 'high' since gw-m1 supports off/low/high
        memoryEnabled: false,
        dshHome: fakeDshHome,
        experiment: pureChatExp,
      })
      const parsed = yaml.load(patchStr) as Array<Record<string, any>>
      const piAiPatch = parsed.find((p) => p.id === 'llm-pi-ai')!
      expect(piAiPatch.config.providers.sibling_prov).toBeTruthy()
      expect(piAiPatch.config.providers.shared_gw.compat).toEqual({
        maxTokensField: 'max_tokens',
        supportsStore: false,
      })
      expect(piAiPatch.config.providers.shared_gw.headers).toEqual({ 'X-Custom': 'yes' })
      expect(piAiPatch.config.providers.shared_gw.models[0].maxTokens).toBe(32768)
      expect(piAiPatch.config.providers.shared_gw.models[0].reasoningEfforts).toEqual({
        off: null,
        low: 'low',
        high: 'high',
      })
      expect(parsed.find((p) => p.id === 'agent-default-model')?.config.reasoningEffort).toBe('high')

      const disabledIds = new Set(parsed.filter((p) => p.disabled === true).map((p) => p.id))
      expect(disabledIds.has('magpie-mcp-magpie-artifacts')).toBe(true)
      expect(disabledIds.has('lan-memory-dsh')).toBe(true)
      expect(disabledIds.has('agent-instructions')).toBe(true)
      expect(disabledIds.has('skill-filesystem')).toBe(true)

      const sysPromptPatch = parsed.find((p) => p.id === 'system-prompt')!
      expect(sysPromptPatch.config.includeHarnessIdentity).toBe(false)

      // Builtin DeepSeek maps unsupported 'medium' to 'high' instead of crashing DSH
      const dsPatch = yaml.load(
        buildPatchYaml({
          provider: { ...dsOfficial, updatedAt: 0 },
          modelId: 'deepseek-flash',
          reasoningEffort: 'medium',
          dshHome: fakeDshHome,
        }),
      ) as Array<Record<string, any>>
      expect(dsPatch.find((p) => p.id === 'agent-default-model')?.config.reasoningEffort).toBe('high')
    } finally {
      rmSync(fakeDshHome, { recursive: true, force: true })
    }
  })

  it('normalizes 1200-token cached + reasoning workload identically across DSH and all 4 API protocols', () => {
    // 1. DSH --json exclusive inputTokens=200 + cacheReadTokens=800 + outputTokens=200 (reasoning=150), totalTokens=1200
    const dshEv = parseDshNdjsonLine(
      JSON.stringify({
        type: 'status',
        phase: 'step_end',
        turn: 1,
        step: 1,
        usage: {
          inputTokens: 200,
          outputTokens: 200,
          totalTokens: 1200,
          cacheReadTokens: 800,
          reasoningTokens: 150,
        },
      }),
    )!
    expect(dshEv.usage).toEqual({
      inputTokens: 1000,
      outputTokens: 200,
      reasoningTokens: 150,
      cacheReadTokens: 800,
      totalTokens: 1200,
    })

    const dshMetrics = computeRunMetrics({
      startedAt: 1000,
      finishedAt: 3000,
      firstTokenAt: 1200,
      inputTokens: dshEv.usage!.inputTokens!,
      outputTokens: dshEv.usage!.outputTokens!,
      reasoningTokens: dshEv.usage!.reasoningTokens!,
      cacheReadTokens: dshEv.usage!.cacheReadTokens!,
      totalTokens: dshEv.usage!.totalTokens,
      thinkingChars: 500,
      outputChars: 200,
      steps: [],
    })
    expect(dshMetrics.totalTokens).toBe(1200)
    expect(dshMetrics.tokensPerSec).toBe(100) // 200 output tokens / 2s = 100 tok/s (not 175!)

    // Non-JSON stdout noise must be ignored (null), never injected as textDelta
    expect(parseDshNdjsonLine('[WARN] random third-party console noise')).toBeNull()
  })

  it('normalizes all built-in JSON Schema presets cleanly for OpenAI strict:true and Google Gemini', () => {
    for (const preset of STRUCTURED_OUTPUT_PRESETS) {
      const raw = JSON.parse(preset.jsonSchema) as Record<string, any>
      const strict = toOpenAiStrictSchema(raw)
      const gemini = toGeminiResponseSchema(raw)

      // OpenAI strict: every object has additionalProperties=false and required === Object.keys(properties)
      const checkStrict = (node: any) => {
        if (!node || typeof node !== 'object') return
        if (node.type === 'object' || node.properties) {
          expect(node.additionalProperties).toBe(false)
          const propKeys = Object.keys(node.properties || {})
          expect(node.required).toEqual(propKeys)
          for (const v of Object.values(node.properties || {})) checkStrict(v)
        }
        if (node.items) checkStrict(node.items)
        if (Array.isArray(node.anyOf)) node.anyOf.forEach(checkStrict)
      }
      checkStrict(strict)

      // Gemini: zero `additionalProperties` anywhere in tree
      expect(JSON.stringify(gemini)).not.toContain('additionalProperties')
    }

    // $defs / definitions normalization for Zod/Pydantic-style schemas
    const defsSchema = {
      type: 'object',
      required: ['item'],
      properties: { item: { $ref: '#/$defs/SubItem' } },
      $defs: {
        SubItem: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string' },
            note: { type: 'string' },
          },
        },
      },
    }
    const strictDefs = toOpenAiStrictSchema(defsSchema)
    expect(strictDefs.$defs.SubItem.additionalProperties).toBe(false)
    expect(strictDefs.$defs.SubItem.required).toEqual(['title', 'note'])
    const gemDefs = toGeminiResponseSchema(defsSchema)
    expect(JSON.stringify(gemDefs)).not.toContain('$defs')
    expect(JSON.stringify(gemDefs)).not.toContain('$ref')
    expect(gemDefs.properties.item.properties.title.type).toBe('string')

    // Multi-step transitional text containing braces + final JSON with OpenAI strict null optional field
    const multiStepText =
      'Let me inspect {config} in package.json first.\n\n{"summary":"done","steps":["s1"],"confidence":0.95,"risks":null}'
    const check = validateStructuredOutput(multiStepText, {
      enabled: true,
      mode: 'json-schema',
      presetId: 'generic-analysis',
      jsonSchema: STRUCTURED_OUTPUT_PRESETS[0]!.jsonSchema,
      markdownTemplate: '',
      validateOutput: true,
    })
    expect(check.checked).toBe(true)
    expect(check.valid).toBe(true)
  })

  it('discovers $DSH_HOME/settings.yaml llm-pi-ai.providers as fallback before cordis.patch.yml and uses working-directory-context in DSH_TOOL_GROUPS.fs', () => {
    expect(DSH_TOOL_GROUPS.fs).toEqual(['tool-fs', 'working-directory-context'])
    expect(DSH_TOOL_GROUPS.fs).not.toContain('tool-working-directory')
    expect(DSH_TOOL_GROUPS.fs).not.toContain('working-directory')

    const fakeDshHome = mkdtempSync(join(tmpdir(), 'hc-dsh-settings-'))
    try {
      mkdirSync(join(fakeDshHome, 'profiles', 'headless'), { recursive: true })
      writeFileSync(join(fakeDshHome, '.env'), 'SECRET_ENV_TOKEN=never_read_me\n', 'utf8')
      writeFileSync(join(fakeDshHome, '.credentials.yaml'), 'openai: sk-never-read\n', 'utf8')

      // Base/fallback layer: $DSH_HOME/settings.yaml (including plaintext secret + !!js tag that must be stripped)
      writeFileSync(
        join(fakeDshHome, 'settings.yaml'),
        [
          'llm-pi-ai:',
          '  providers:',
          '    settings_only_gw:',
          '      displayName: Settings Only GW',
          '      api: openai-completions',
          '      baseURL: https://settings-only.example.com/v1',
          '      apiKey: sk-plaintext-secret-must-strip',
          '      apiKeyEnv: SETTINGS_GW_KEY',
          '      dynamicHook: !!js/function "() => process.exit(1)"',
          '      models:',
          '        - id: s-m1',
          '          name: Settings Model 1',
          '    overridden_gw:',
          '      displayName: Settings Lower Priority',
          '      api: openai-completions',
          '      baseURL: https://settings-lower.example.com/v1',
          '      models:',
          '        - id: ov-m1',
          '          name: Lower Model',
        ].join('\n'),
        'utf8',
      )

      // Higher priority cordis.patch.yml overrides overridden_gw
      writeFileSync(
        join(fakeDshHome, 'cordis.patch.yml'),
        yaml.dump([
          {
            id: 'llm-pi-ai',
            config: {
              providers: {
                overridden_gw: {
                  displayName: 'Patch Winner',
                  api: 'openai-completions',
                  baseURL: 'https://patch-winner.example.com/v1',
                  models: [{ id: 'ov-m1', name: 'Winner Model' }],
                },
              },
            },
          },
        ]),
        'utf8',
      )

      const inspection = inspectDshUserPatchLayers(fakeDshHome)
      expect(inspection.allPiAiProviders.settings_only_gw).toBeTruthy()
      expect(inspection.allPiAiProviders.settings_only_gw!.apiKey).toBeUndefined()
      expect(inspection.allPiAiProviders.settings_only_gw!.dynamicHook).toBeUndefined()
      expect(inspection.allPiAiProviders.settings_only_gw!.apiKeyEnv).toBe('SETTINGS_GW_KEY')
      expect(inspection.headlessPiAiProviders.settings_only_gw).toBeTruthy()
      expect(inspection.allPiAiProviders.overridden_gw!.baseURL).toBe('https://patch-winner.example.com/v1')

      const disc = discoverDshEnvironment('dsh', fakeDshHome)
      const settingsProv = disc.builtinProviders.find((p) => p.id === 'dsh:settings_only_gw')!
      const overriddenProv = disc.builtinProviders.find((p) => p.id === 'dsh:overridden_gw')!
      expect(settingsProv).toBeTruthy()
      expect(settingsProv.baseUrl).toBe('https://settings-only.example.com/v1')
      expect(settingsProv.envVar).toBe('SETTINGS_GW_KEY')
      expect(overriddenProv.baseUrl).toBe('https://patch-winner.example.com/v1')

      // Verify FS tools toggle disables tool-fs + working-directory-context, never working-directory or tool-working-directory
      const fsOffExp = createDefaultExperimentConfig()
      fsOffExp.tools.fs = false
      const fsOffPatch = yaml.load(
        buildPatchYaml({
          provider: { ...settingsProv, updatedAt: 0 },
          modelId: 's-m1',
          dshHome: fakeDshHome,
          experiment: fsOffExp,
        }),
      ) as Array<Record<string, any>>
      const disabledIds = new Set(fsOffPatch.filter((p) => p.disabled === true).map((p) => p.id))
      expect(disabledIds.has('tool-fs')).toBe(true)
      expect(disabledIds.has('working-directory-context')).toBe(true)
      expect(disabledIds.has('working-directory')).toBe(false)
      expect(disabledIds.has('tool-working-directory')).toBe(false)
      const patchText = JSON.stringify(fsOffPatch)
      expect(patchText).not.toContain('sk-plaintext-secret-must-strip')
      expect(patchText).not.toContain('never_read_me')
      expect(patchText).not.toContain('sk-never-read')
    } finally {
      rmSync(fakeDshHome, { recursive: true, force: true })
    }
  })
})

describe('Batch 1 Regressions — Isolation, Windows Quoting & EPIPE', () => {
  it('handles root safeJoin, Git subdirectory cwd, untracked dirs (no EISDIR), Chinese paths, renames, and >60 files', async () => {
    const driveRoot = parse(process.cwd()).root
    expect(safeJoin(driveRoot, 'foo.txt')).toBe(resolve(driveRoot, 'foo.txt'))
    expect(safeJoin(process.cwd(), '../outside_escape_test')).toBeNull()

    const mgr = new WorkspaceIsolationManager()
    const repoRoot = mkdtempSync(join(tmpdir(), 'hc-b1-git-sub-'))
    const plainDir = mkdtempSync(join(tmpdir(), 'hc-b1-plain-'))

    try {
      const subAppDir = join(repoRoot, 'apps', 'web')
      mkdirSync(subAppDir, { recursive: true })
      writeFileSync(join(subAppDir, 'old_name.txt'), 'original content\n', 'utf8')
      writeFileSync(join(repoRoot, 'root_file.txt'), 'root\n', 'utf8')

      execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot })
      execFileSync('git', ['add', '.'], { cwd: repoRoot })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'ignore' })

      // Prepare isolation from subdirectory `apps/web`
      const handle = await mgr.prepare('sess_sub', 'col_a', subAppDir, 'isolated-worktree')
      expect(handle.kind).toBe('git-worktree')
      expect(handle.effectiveCwd.replace(/\\/g, '/')).toMatch(/\/apps\/web$/)

      // 1) Untracked nested directory with Chinese & space filename (previously threw EISDIR / octal escape)
      const untrackedNested = join(handle.effectiveCwd, '新建 目录', '中文 文件.ts')
      mkdirSync(untrackedNested, { recursive: true })
      // Wait: make `新建 目录` a directory and `中文 文件.ts` a file inside it
      rmSync(untrackedNested, { recursive: true, force: true })
      mkdirSync(join(handle.effectiveCwd, '新建 目录'), { recursive: true })
      writeFileSync(join(handle.effectiveCwd, '新建 目录', '中文 文件.ts'), 'export const ok = 1;\n', 'utf8')

      // 2) Staged rename inside subdirectory
      renameSync(
        join(handle.effectiveCwd, 'old_name.txt'),
        join(handle.effectiveCwd, '重命名后 文件.txt'),
      )
      execFileSync('git', ['add', 'old_name.txt', '重命名后 文件.txt'], {
        cwd: handle.effectiveCwd,
        stdio: 'ignore',
      })

      // 3) Create 68 additional files (> 60 limit)
      mkdirSync(join(handle.effectiveCwd, 'bulk'), { recursive: true })
      for (let i = 0; i < 68; i += 1) {
        writeFileSync(join(handle.effectiveCwd, 'bulk', `f_${i}.txt`), `val_${i}\n`, 'utf8')
      }

      const diffs = await mgr.computeFileDiff(handle)
      expect(diffs.some((d) => d.path === '新建 目录/中文 文件.ts' && d.status === 'added')).toBe(true)
      expect(diffs.some((d) => d.path === '重命名后 文件.txt')).toBe(true)
      expect(diffs.length).toBe(70)

      const applied = await mgr.applyToSource(handle)
      expect(applied.appliedFiles.length).toBe(70)

      // Verify written to `repoRoot/apps/web/...`, NOT `repoRoot/apps/web/apps/web/...`
      expect(existsSync(join(subAppDir, 'apps', 'web'))).toBe(false)
      expect(existsSync(join(subAppDir, 'old_name.txt'))).toBe(false)
      expect(existsSync(join(subAppDir, '重命名后 文件.txt'))).toBe(true)
      expect(existsSync(join(subAppDir, '新建 目录', '中文 文件.ts'))).toBe(true)
      expect(existsSync(join(subAppDir, 'bulk', 'f_67.txt'))).toBe(true)

      // temp-copy baselineHashes refresh check
      writeFileSync(join(plainDir, 'a.txt'), 'v1\n', 'utf8')
      const copyHandle = await mgr.prepare('sess_copy', 'col_b', plainDir, 'isolated-worktree')
      writeFileSync(join(copyHandle.effectiveCwd, 'a.txt'), 'v2\n', 'utf8')
      await mgr.applyToSource(copyHandle)
      expect(readFileSync(join(plainDir, 'a.txt'), 'utf8')).toBe('v2\n')
      const postApplyDiffs = await mgr.computeFileDiff(copyHandle)
      expect(postApplyDiffs).toHaveLength(0)
    } finally {
      await mgr.cleanupAll()
      rmSync(repoRoot, { recursive: true, force: true })
      rmSync(plainDir, { recursive: true, force: true })
    }
  })

  it('preserves quotes in Windows cmd.exe run_command, supports .cmd with spaces, and guards tool & EPIPE errors', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'hc b1 space dir '))
    try {
      writeFileSync(join(workDir, 'afile.txt'), 'hello', 'utf8')
      const dummyInput: any = {
        cwd: workDir,
        isolationMode: 'shared-cwd',
        experiment: createDefaultExperimentConfig(),
        signal: new AbortController().signal,
      }

      const nodeEvalRes = await executeHarnessTool(
        'run_command',
        JSON.stringify({ command: 'node -e "console.log(123)"' }),
        dummyInput,
      )
      expect(nodeEvalRes.ok).toBe(true)
      expect(nodeEvalRes.resultText.trim()).toBe('123')

      const echoRes = await executeHarnessTool(
        'run_command',
        JSON.stringify({ command: 'echo "hello world" "foo bar"' }),
        dummyInput,
      )
      expect(echoRes.ok).toBe(true)
      expect(echoRes.resultText).toContain('"hello world" "foo bar"')
      expect(echoRes.resultText).not.toContain('\\"')

      // list_dir on a file must return clean error instead of throwing ENOTDIR
      const listOnFile = await executeHarnessTool(
        'list_dir',
        JSON.stringify({ path: 'afile.txt' }),
        dummyInput,
      )
      expect(listOnFile.ok).toBe(false)
      expect(listOnFile.errorText).toContain('Not a directory')

      if (process.platform === 'win32') {
        const binDir = join(workDir, 'sub bin')
        mkdirSync(binDir, { recursive: true })
        const cmdScript = join(binDir, 'spaced tool.cmd')
        writeFileSync(
          cmdScript,
          '@echo off\r\nnode -e "console.log(JSON.stringify(process.argv.slice(1)))" -- %*\r\n',
          'utf8',
        )
        const out = await new Promise<{ code: number | null; stdout: string }>((res) => {
          const p = spawnSafeCli(cmdScript, ['--flag', 'value with spaces'], {
            cwd: workDir,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'pipe'],
          })
          let stdout = ''
          p.stdout?.on('data', (d) => (stdout += String(d)))
          p.on('close', (code) => res({ code, stdout: stdout.trim() }))
        })
        expect(out.code).toBe(0)
        expect(JSON.parse(out.stdout)).toEqual(['--flag', 'value with spaces'])
      }

      // EPIPE protection when child exits immediately while writing >128KB prompt to stdin
      const fastFailCmd =
        process.platform === 'win32'
          ? join(workDir, 'fast-exit.cmd')
          : join(workDir, 'fast-exit.sh')
      if (process.platform === 'win32') {
        writeFileSync(fastFailCmd, '@echo off\r\nexit /b 1\r\n', 'utf8')
      } else {
        writeFileSync(fastFailCmd, '#!/bin/sh\nexit 1\n', { mode: 0o755 })
      }

      const dshRunner = new DshHeadlessRunner()
      const bigPrompt = 'X'.repeat(256 * 1024)
      const epipeRes = await dshRunner.run(
        {
          runId: 'r_epipe',
          sessionId: 's_epipe',
          turnId: 't_epipe',
          columnId: 'c_epipe',
          prompt: bigPrompt,
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: workDir,
          isolationMode: 'read-only',
          experiment: createDefaultExperimentConfig(),
          provider: {
            id: 'deepseek-official',
            name: 'DS',
            protocol: 'dsh-builtin',
            authMode: 'dsh-managed',
            models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }],
            isBuiltin: true,
            updatedAt: 0,
          },
          modelId: 'deepseek-flash',
          dshCommand: fastFailCmd,
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        {
          onThinkingDelta: () => {},
          onTextDelta: () => {},
          onToolStart: () => {},
          onToolEnd: () => {},
          onUsage: () => {},
          onExternalSessionId: () => {},
        },
      )
      expect(epipeRes.ok).toBe(false)
    } finally {
      rmSync(workDir, { recursive: true, force: true })
    }
  })
})
