import { execFileSync } from 'node:child_process'
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isPathInSubdir,
  parsePorcelainZ,
  safeJoin,
  WorkspaceIsolationManager,
} from '../src/server/isolation.js'
import {
  ApiHarnessRunner,
  buildToolDefinitions,
  executeHarnessTool,
} from '../src/server/runners/api-harness.js'
import { buildPatchYamlWithMeta } from '../src/server/runners/dsh-headless.js'
import { createDefaultExperimentConfig, type ProviderProfile } from '../src/server/types.js'

const noopHooks = {
  onThinkingDelta: () => {},
  onTextDelta: () => {},
  onToolStart: () => {},
  onToolEnd: () => {},
  onUsage: () => {},
  onExternalSessionId: () => {},
}

describe('Phase A P0 Regressions — RT-04 Isolation Fencing', () => {
  it('blocks symlink / junction / dangling-symlink escapes in safeJoin and executeHarnessTool', async () => {
    const rootDir = mkdtempSync(join(tmpdir(), 'hc-rt04-jail-'))
    const outsideDir = mkdtempSync(join(tmpdir(), 'hc-rt04-out-'))
    try {
      const workDir = join(rootDir, 'workspace')
      mkdirSync(workDir, { recursive: true })
      writeFileSync(join(workDir, 'safe.txt'), 'safe content', 'utf8')
      writeFileSync(join(outsideDir, 'secret.txt'), 'TOP_SECRET_OUTSIDE', 'utf8')

      const linkDirType = process.platform === 'win32' ? 'junction' : 'dir'
      symlinkSync(outsideDir, join(workDir, 'linked_outside_dir'), linkDirType)

      expect(safeJoin(workDir, 'safe.txt')).toBe(resolve(workDir, 'safe.txt'))
      expect(safeJoin(workDir, 'linked_outside_dir')).toBeNull()
      expect(safeJoin(workDir, 'linked_outside_dir/secret.txt')).toBeNull()
      expect(safeJoin(workDir, 'linked_outside_dir/new_escape_file.txt')).toBeNull()

      let fileSymlinkSupported = false
      try {
        symlinkSync(join(outsideDir, 'secret.txt'), join(workDir, 'linked_secret.txt'), 'file')
        symlinkSync(
          join(outsideDir, 'nonexistent_target.txt'),
          join(workDir, 'dangling_escape.txt'),
          'file',
        )
        fileSymlinkSupported = true
      } catch (err: any) {
        if (err?.code !== 'EPERM') throw err
      }
      if (fileSymlinkSupported) {
        expect(safeJoin(workDir, 'linked_secret.txt')).toBeNull()
        expect(safeJoin(workDir, 'dangling_escape.txt')).toBeNull()
      }

      const exp = createDefaultExperimentConfig()
      const dummyInput: any = {
        cwd: workDir,
        isolationMode: 'shared-cwd',
        experiment: exp,
        signal: new AbortController().signal,
      }
      const readEscape = await executeHarnessTool(
        'read_file',
        JSON.stringify({ path: 'linked_outside_dir/secret.txt' }),
        dummyInput,
      )
      expect(readEscape.ok).toBe(false)
      expect(readEscape.errorText).toContain('outside workspace')

      const writeEscape = await executeHarnessTool(
        'write_file',
        JSON.stringify({ path: 'linked_outside_dir/evil.txt', content: 'pwned' }),
        dummyInput,
      )
      expect(writeEscape.ok).toBe(false)
      expect(existsSync(join(outsideDir, 'evil.txt'))).toBe(false)
    } finally {
      rmSync(rootDir, { recursive: true, force: true })
      rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('strictly confines git-worktree subdirectory diffs and applyToSource within repoSubdir', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'hc-rt04-sub-'))
    const mgr = new WorkspaceIsolationManager()
    try {
      const subDir = join(repoRoot, 'apps', 'web')
      const otherPkg = join(repoRoot, 'other_pkg')
      mkdirSync(subDir, { recursive: true })
      mkdirSync(otherPkg, { recursive: true })

      writeFileSync(join(repoRoot, 'root_secret.txt'), 'ROOT_ORIGINAL\n', 'utf8')
      writeFileSync(join(otherPkg, 'lib.ts'), 'export const lib = 1\n', 'utf8')
      writeFileSync(join(otherPkg, 'move_in.ts'), 'export const movedIn = 1\n', 'utf8')
      writeFileSync(join(subDir, 'app.ts'), 'export const app = 1\n', 'utf8')
      writeFileSync(join(subDir, 'stay.ts'), 'export const stay = 1\n', 'utf8')

      execFileSync('git', ['init'], { cwd: repoRoot, stdio: 'ignore' })
      execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoRoot })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoRoot })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoRoot })
      execFileSync('git', ['add', '.'], { cwd: repoRoot })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoRoot, stdio: 'ignore' })

      // Make an uncommitted dirty edit outside repoSubdir BEFORE prepare()
      writeFileSync(join(repoRoot, 'root_secret.txt'), 'ROOT_USER_WIP\n', 'utf8')

      const handle = await mgr.prepare('ses_rt04', 'col_a', subDir, 'isolated-worktree')
      expect(handle.kind).toBe('git-worktree')
      expect(handle.repoSubdir).toBe('apps/web')

      const wtRoot = handle.worktreeRoot!
      expect(handle.dirtyBaseline?.has('root_secret.txt')).toBeFalsy()

      // Simulate changes OUTSIDE repoSubdir inside the worktree
      writeFileSync(join(wtRoot, 'root_secret.txt'), 'MODEL_TAMPERED_ROOT\n', 'utf8')
      rmSync(join(wtRoot, 'other_pkg', 'lib.ts'))
      writeFileSync(join(wtRoot, 'outside_new.txt'), 'SHOULD_NEVER_APPLY\n', 'utf8')

      // Rename from OUTSIDE -> INSIDE repoSubdir (must NOT unlink other_pkg/move_in.ts in source!)
      renameSync(join(wtRoot, 'other_pkg', 'move_in.ts'), join(wtRoot, 'apps', 'web', 'moved_in.ts'))
      // Rename from INSIDE -> OUTSIDE repoSubdir (must treat apps/web/stay.ts as deleted without creating outside_moved.ts!)
      renameSync(join(wtRoot, 'apps', 'web', 'stay.ts'), join(wtRoot, 'outside_moved.ts'))
      execFileSync('git', ['add', '-A'], { cwd: wtRoot, stdio: 'ignore' })

      // Legitimate edit inside repoSubdir
      writeFileSync(join(handle.effectiveCwd, 'app.ts'), 'export const app = 2\n', 'utf8')

      // Intra-repo junction inside apps/web pointing outside apps/web (to other_pkg)
      const linkDirType = process.platform === 'win32' ? 'junction' : 'dir'
      symlinkSync(join(wtRoot, 'other_pkg'), join(handle.effectiveCwd, 'escape_dir'), linkDirType)

      expect(isPathInSubdir('apps/web/app.ts', 'apps/web')).toBe(true)
      expect(isPathInSubdir('root_secret.txt', 'apps/web')).toBe(false)
      expect(isPathInSubdir('../root_secret.txt', 'apps/web')).toBe(false)
      const rawPorcelain = ' M root_secret.txt\0 M apps/web/app.ts\0'
      expect(parsePorcelainZ(rawPorcelain, 'apps/web').map((x) => x.displayPath)).toEqual(['app.ts'])

      const diffs = await mgr.computeFileDiff(handle)
      const diffPaths = diffs.map((d) => d.path).sort()
      expect(diffPaths).toEqual(['app.ts', 'moved_in.ts', 'stay.ts'])
      expect(diffs.some((d) => d.path.includes('..') || d.path.includes('root_secret'))).toBe(false)

      const applied = await mgr.applyToSource(handle)
      expect(applied.appliedFiles.sort()).toEqual(['app.ts', 'moved_in.ts', 'stay.ts'])

      // Source changes inside repoSubdir applied
      expect(readFileSync(join(subDir, 'app.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
        'export const app = 2\n',
      )
      expect(readFileSync(join(subDir, 'moved_in.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe(
        'export const movedIn = 1\n',
      )
      expect(existsSync(join(subDir, 'stay.ts'))).toBe(false)

      // Files outside repoSubdir in source repo MUST remain completely untouched!
      expect(readFileSync(join(repoRoot, 'root_secret.txt'), 'utf8')).toBe('ROOT_USER_WIP\n')
      expect(existsSync(join(otherPkg, 'lib.ts'))).toBe(true)
      expect(existsSync(join(otherPkg, 'move_in.ts'))).toBe(true)
      expect(existsSync(join(repoRoot, 'outside_new.txt'))).toBe(false)
      expect(existsSync(join(repoRoot, 'outside_moved.ts'))).toBe(false)
    } finally {
      await mgr.cleanupAll()
      rmSync(repoRoot, { recursive: true, force: true })
    }
  })
})

describe('Phase A P0 Regressions — RT-05 & RT-06 Protocols & Disclosure', () => {
  it('verifies RT-05 api-harness tool boundaries and RT-06 Anthropic/Gemini/OpenAI/DSH parameter adaptations', async () => {
    const fullTools = createDefaultExperimentConfig().tools
    const defs = buildToolDefinitions(fullTools, true).map((d) => d.name)
    expect(defs).toEqual([
      'list_dir',
      'read_file',
      'write_file',
      'search_text',
      'run_command',
      'memory_search',
      'memory_read_detail',
    ])
    const noMcpDefs = buildToolDefinitions({ ...fullTools, mcp: false }, true).map((d) => d.name)
    expect(noMcpDefs).not.toContain('memory_search')
    expect(noMcpDefs).not.toContain('memory_read_detail')

    const dshExp = createDefaultExperimentConfig()
    dshExp.structuredOutput.enabled = true
    dshExp.structuredOutput.mode = 'json-schema'
    const builtinProv: ProviderProfile = {
      id: 'deepseek-official',
      name: 'DeepSeek',
      protocol: 'dsh-builtin',
      authMode: 'dsh-managed',
      models: [{ id: 'deepseek-flash', name: 'Flash', reasoningEfforts: ['off', 'low', 'high', 'max'] }],
      isBuiltin: true,
      updatedAt: 0,
    }
    const patchMeta = buildPatchYamlWithMeta({
      provider: builtinProv,
      modelId: 'deepseek-flash',
      reasoningEffort: 'medium',
      experiment: dshExp,
    })
    expect(patchMeta.effectiveReasoningEffort).toBe('high')
    expect(patchMeta.adaptations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          param: 'reasoningEffort',
          action: 'mapped',
          requested: 'medium',
          effective: 'high',
        }),
        expect.objectContaining({
          param: 'structuredOutput',
          action: 'downgraded',
          requested: 'json-schema',
          effective: 'prompt-only',
        }),
      ]),
    )

    const capturedAnthropic: any[] = []
    const capturedGemini: any[] = []
    let anthropicFallbackMode = false
    let geminiFallbackMode = false

    const srv: HttpServer = createHttpServer((req, res) => {
      let raw = ''
      req.on('data', (c) => (raw += c))
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {}
        const url = req.url || ''

        if (url === '/v1/messages') {
          capturedAnthropic.push(body)
          if (anthropicFallbackMode) {
            if ('output_config' in body) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Unsupported output_config format' } }))
              return
            }
            if ('thinking' in body) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Unsupported thinking budget_tokens' } }))
              return
            }
            if ('temperature' in body) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Unsupported temperature' } }))
              return
            }
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 10 } } })}\n\n`)
          res.write(
            `data: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"summary":"ok","steps":["a"],"confidence":1}' } })}\n\n`,
          )
          res.write(`data: ${JSON.stringify({ type: 'message_delta', usage: { output_tokens: 12 } })}\n\n`)
          res.end()
          return
        }

        if (url.startsWith('/v1beta/models/')) {
          capturedGemini.push(body)
          const gc = body.generationConfig || {}
          if (geminiFallbackMode) {
            if ('thinkingConfig' in gc) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Invalid thinkingConfig' } }))
              return
            }
            if ('responseSchema' in gc) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Invalid responseSchema' } }))
              return
            }
            if ('temperature' in gc) {
              res.writeHead(400, { 'Content-Type': 'application/json' })
              res.end(JSON.stringify({ error: { message: 'Unsupported temperature' } }))
              return
            }
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(
            `data: ${JSON.stringify({
              candidates: [{ content: { parts: [{ text: '{"summary":"gem","steps":["1"],"confidence":0.9}' }] } }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 15, totalTokenCount: 25 },
            })}\n\n`,
          )
          res.end()
          return
        }

        if (url === '/v1/responses') {
          if ('temperature' in body || 'reasoning' in body) {
            res.writeHead(422, { 'Content-Type': 'application/json' })
            res.end(JSON.stringify({ error: { message: 'Unsupported temperature and reasoning parameters' } }))
            return
          }
          res.writeHead(200, { 'Content-Type': 'text/event-stream' })
          res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'RESP_OK' })}\n\n`)
          res.write(
            `data: ${JSON.stringify({ type: 'response.completed', response: { usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } })}\n\n`,
          )
          res.write('data: [DONE]\n\n')
          res.end()
          return
        }

        res.writeHead(404)
        res.end()
      })
    })

    let port = 0
    await new Promise<void>((r) => {
      srv.listen(0, '127.0.0.1', () => {
        port = (srv.address() as { port: number }).port
        r()
      })
    })

    try {
      const runner = new ApiHarnessRunner()

      const antExp = createDefaultExperimentConfig()
      antExp.structuredOutput.enabled = true
      antExp.structuredOutput.mode = 'json-schema'
      const antProv: ProviderProfile = {
        id: 'p_ant_rt06',
        name: 'Ant',
        protocol: 'anthropic-messages',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        authMode: 'local-secret',
        localSecret: 'sk-ant',
        models: [{ id: 'claude-sonnet-4-5', name: 'Claude' }],
        isBuiltin: false,
        updatedAt: 0,
      }
      const antAligned = await runner.run(
        {
          runId: 'r_ant_aligned',
          sessionId: 's_rt06',
          turnId: 't1',
          columnId: 'c1',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: antExp,
          provider: antProv,
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          temperature: 0.2,
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(antAligned.ok).toBe(true)
      expect(capturedAnthropic[0].thinking).toEqual({ type: 'enabled', budget_tokens: 8192 })
      expect(capturedAnthropic[0].output_config?.format?.type).toBe('json_schema')
      expect(capturedAnthropic[0].temperature).toBeUndefined()
      expect(antAligned.paramAdaptations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ param: 'temperature', action: 'dropped', requested: '0.2' }),
        ]),
      )

      // Anthropic json-object mode explicitly records prompt-only downgrade
      const antObjExp = createDefaultExperimentConfig()
      antObjExp.structuredOutput.enabled = true
      antObjExp.structuredOutput.mode = 'json-object'
      const antObjRes = await runner.run(
        {
          runId: 'r_ant_obj',
          sessionId: 's_rt06',
          turnId: 't1b',
          columnId: 'c1',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: antObjExp,
          provider: antProv,
          modelId: 'claude-sonnet-4-5',
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(antObjRes.paramAdaptations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            param: 'structuredOutput',
            action: 'downgraded',
            requested: 'json-object',
            effective: 'prompt-only',
          }),
        ]),
      )

      anthropicFallbackMode = true
      const antFallback = await runner.run(
        {
          runId: 'r_ant_fb',
          sessionId: 's_rt06',
          turnId: 't2',
          columnId: 'c1',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: antExp,
          provider: antProv,
          modelId: 'claude-sonnet-4-5',
          reasoningEffort: 'high',
          temperature: 0.3,
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(antFallback.ok).toBe(true)
      expect(antFallback.paramAdaptations?.map((a) => a.param).sort()).toEqual([
        'reasoningEffort',
        'structuredOutput',
        'temperature',
      ])

      const gemProv: ProviderProfile = {
        id: 'p_gem_rt06',
        name: 'Gem',
        protocol: 'google-generative-ai',
        baseUrl: `http://127.0.0.1:${port}/v1beta`,
        authMode: 'local-secret',
        localSecret: 'sk-gem',
        models: [
          { id: 'gemini-2.5-pro', name: 'Gem 2.5' },
          { id: 'gemini-3-flash', name: 'Gem 3' },
        ],
        isBuiltin: false,
        updatedAt: 0,
      }
      const gem25 = await runner.run(
        {
          runId: 'r_gem25',
          sessionId: 's_rt06',
          turnId: 't3',
          columnId: 'c2',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: antExp,
          provider: gemProv,
          modelId: 'gemini-2.5-pro',
          reasoningEffort: 'medium',
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(gem25.ok).toBe(true)
      expect(capturedGemini[0].generationConfig.thinkingConfig).toEqual({
        thinkingBudget: 8192,
        includeThoughts: true,
      })

      const gem3 = await runner.run(
        {
          runId: 'r_gem3',
          sessionId: 's_rt06',
          turnId: 't4',
          columnId: 'c2',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: createDefaultExperimentConfig(),
          provider: gemProv,
          modelId: 'gemini-3-flash',
          reasoningEffort: 'max',
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(gem3.ok).toBe(true)
      expect(capturedGemini[1].generationConfig.thinkingConfig).toEqual({
        thinkingLevel: 'HIGH',
        includeThoughts: true,
      })
      expect(gem3.paramAdaptations).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            param: 'reasoningEffort',
            action: 'mapped',
            requested: 'max',
            effective: 'HIGH',
          }),
        ]),
      )

      geminiFallbackMode = true
      const gemFb = await runner.run(
        {
          runId: 'r_gem_fb',
          sessionId: 's_rt06',
          turnId: 't5',
          columnId: 'c2',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: antExp,
          provider: gemProv,
          modelId: 'gemini-2.5-pro',
          reasoningEffort: 'high',
          temperature: 0.4,
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(gemFb.ok).toBe(true)
      expect(gemFb.paramAdaptations?.map((a) => a.param).sort()).toEqual([
        'reasoningEffort',
        'structuredOutput',
        'temperature',
      ])

      const respProv: ProviderProfile = {
        id: 'p_oai_resp',
        name: 'Resp',
        protocol: 'openai-responses',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        authMode: 'none',
        models: [{ id: 'gpt-resp', name: 'GPT Resp' }],
        isBuiltin: false,
        updatedAt: 0,
      }
      const respRes = await runner.run(
        {
          runId: 'r_resp_fb',
          sessionId: 's_rt06',
          turnId: 't6',
          columnId: 'c3',
          prompt: 'Hi',
          attachments: [],
          memoryEnabled: false,
          history: [],
          cwd: process.cwd(),
          isolationMode: 'read-only',
          experiment: createDefaultExperimentConfig(),
          provider: respProv,
          modelId: 'gpt-resp',
          reasoningEffort: 'high',
          temperature: 0.2,
          dshCommand: 'dsh',
          timeoutMs: 10000,
          signal: new AbortController().signal,
        },
        noopHooks,
      )
      expect(respRes.ok).toBe(true)
      expect(respRes.paramAdaptations?.map((a) => a.param).sort()).toEqual([
        'reasoningEffort',
        'temperature',
      ])
    } finally {
      await new Promise<void>((r) => srv.close(() => r()))
    }
  })
})
