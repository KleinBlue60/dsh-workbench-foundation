import { randomBytes } from 'node:crypto'
import { unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { commandExists, killProcessTree } from '@workbench/kernel'
import { buildStructuredOutputInstruction } from '../telemetry.js'
import type { ParamAdaptation } from '../types.js'
import {
  buildDshArgs,
  buildPatchYaml,
  buildPatchYamlWithMeta,
  composeDshUserPrompt,
  type NormalizedNdjsonEvent,
  parseDshNdjsonLine,
} from './dsh-headless-protocol.js'
import { ensureDshHookPluginUrl } from './dsh-hook-plugin.js'
import { spawnSafeCli } from './proc-spawn.js'
import type { CompareHarnessRunner, RunnerEventHooks, RunnerExecuteInput, RunnerExecuteResult } from './types.js'

export { buildDshArgs, buildPatchYaml, buildPatchYamlWithMeta, type NormalizedNdjsonEvent, parseDshNdjsonLine }

export function isUnadoptableDshSessionError(errText?: string): boolean {
  if (!errText) return false
  return (
    /does not exist;\s*omit --session-id/i.test(errText) ||
    /was recorded in\s+".*",\s*not\s+"/i.test(errText) ||
    /recorded no working directory/i.test(errText) ||
    /runs under agent preset\s+"[^"]*"/i.test(errText) ||
    /is a subagent session and cannot be driven directly/i.test(errText)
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
    const patchBuild = buildPatchYamlWithMeta({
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
    writeFileSync(patchFile, patchBuild.yaml, 'utf8')

    const adaptations: ParamAdaptation[] = []
    const seenAdapt = new Set<string>()
    const recordAdaptation = (a: ParamAdaptation) => {
      const key = `${a.param}:${a.action}:${a.requested}:${a.effective}`
      if (seenAdapt.has(key)) return
      seenAdapt.add(key)
      adaptations.push(a)
      hooks.onParamAdaptation?.(a)
    }
    for (const a of patchBuild.adaptations) {
      recordAdaptation(a)
    }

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
          resolveRun({
            ...res,
            ...(adaptations.length ? { paramAdaptations: adaptations } : {}),
          })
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
          if (ev.hcRequestParams) {
            const rp = ev.hcRequestParams
            if (
              typeof input.temperature === 'number' &&
              rp.temperature !== null &&
              Math.abs(rp.temperature - input.temperature) > 1e-6
            ) {
              recordAdaptation({
                param: 'temperature',
                action: 'mapped',
                requested: String(input.temperature),
                effective: String(rp.temperature),
                reason: `运行时请求将 temperature=${input.temperature} 改写为 ${rp.temperature}`,
              })
            }
            const reqEff = input.reasoningEffort?.trim()
            if (
              reqEff &&
              rp.reasoningEffort &&
              rp.reasoningEffort !== reqEff &&
              rp.reasoningEffort !== patchBuild.effectiveReasoningEffort
            ) {
              recordAdaptation({
                param: 'reasoningEffort',
                action: 'mapped',
                requested: reqEff,
                effective: rp.reasoningEffort,
                reason: `运行时请求将 reasoningEffort="${reqEff}" 改写为 "${rp.reasoningEffort}"`,
              })
            }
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
