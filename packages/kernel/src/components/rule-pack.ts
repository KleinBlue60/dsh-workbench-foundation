import yaml from 'js-yaml'
import { Context, Service } from 'cordis'
import type { DeclarativeFlowStep, DeclarativeStepFlow, ExecutionPermission, HandoffPolicy } from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    rulePack: RulePackService
  }
}

export interface RulePackError {
  path: string
  message: string
}

export type RulePackParseResult =
  | { ok: true; flow: DeclarativeStepFlow }
  | { ok: false; errors: RulePackError[] }

const VALID_PERMISSIONS = new Set<ExecutionPermission>(['readonly', 'ask', 'auto'])
const VALID_ISOLATIONS = new Set<DeclarativeFlowStep['isolation']>([
  'readonly-session',
  'git-worktree',
  'temp-sandbox',
])
const VALID_FAILURES = new Set(['abort', 'pause', 'continue'])

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function validateHandoffPolicy(
  raw: unknown,
  pathPrefix: string,
  errors: RulePackError[],
): HandoffPolicy | undefined {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    errors.push({ path: pathPrefix, message: 'handoffPolicy must be an object' })
    return undefined
  }
  const obj = raw as Record<string, unknown>
  if (obj.mode !== 'inline-summary' && obj.mode !== 'readonly-dir') {
    errors.push({
      path: `${pathPrefix}.mode`,
      message: 'handoffPolicy.mode must be "inline-summary" or "readonly-dir"',
    })
  }
  if (obj.maxBytes !== undefined && (!Number.isInteger(obj.maxBytes) || Number(obj.maxBytes) <= 0)) {
    errors.push({
      path: `${pathPrefix}.maxBytes`,
      message: 'handoffPolicy.maxBytes must be a positive integer',
    })
  }
  if (obj.allowGlobs !== undefined) {
    if (!Array.isArray(obj.allowGlobs) || obj.allowGlobs.some((g) => !isNonEmptyString(g) || g.includes('..'))) {
      errors.push({
        path: `${pathPrefix}.allowGlobs`,
        message: 'handoffPolicy.allowGlobs must be an array of safe glob strings without ".."',
      })
    }
  }
  return errors.length === 0 ? (obj as unknown as HandoffPolicy) : undefined
}

function detectStepCycles(steps: DeclarativeFlowStep[], errors: RulePackError[]): void {
  const byId = new Map(steps.map((s) => [s.stepId, s]))
  const state = new Map<string, 'visiting' | 'visited'>()

  const visit = (stepId: string, stack: string[]) => {
    const cur = state.get(stepId)
    if (cur === 'visited') return
    if (cur === 'visiting') {
      const start = stack.indexOf(stepId)
      errors.push({
        path: `steps.${stepId}.handoffFromStepIds`,
        message: `Cycle detected in handoff dependencies: ${[...stack.slice(start), stepId].join(' -> ')}`,
      })
      return
    }
    state.set(stepId, 'visiting')
    stack.push(stepId)
    const step = byId.get(stepId)
    for (const depId of step?.handoffFromStepIds ?? []) {
      if (!byId.has(depId)) {
        errors.push({
          path: `steps.${stepId}.handoffFromStepIds`,
          message: `References unknown upstream stepId "${depId}"`,
        })
        continue
      }
      if (depId === stepId) {
        errors.push({
          path: `steps.${stepId}.handoffFromStepIds`,
          message: `Step "${stepId}" cannot depend on itself`,
        })
        continue
      }
      visit(depId, stack)
    }
    stack.pop()
    state.set(stepId, 'visited')
  }

  for (const s of steps) {
    visit(s.stepId, [])
  }
}

/**
 * `comp-rule-pack` — Declarative YAML/JSON rule & step-flow schema validator and store.
 */
export class RulePackService extends Service {
  private packs = new Map<string, DeclarativeStepFlow>()

  constructor(ctx: Context) {
    super(ctx, 'rulePack')
  }

  validateFlow(raw: unknown): RulePackParseResult {
    const errors: RulePackError[] = []
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, errors: [{ path: '', message: 'Flow definition must be a YAML/JSON object' }] }
    }
    const obj = raw as Record<string, unknown>

    if (!isNonEmptyString(obj.flowId)) {
      errors.push({ path: 'flowId', message: 'flowId must be a non-empty string' })
    }
    if (!isNonEmptyString(obj.name)) {
      errors.push({ path: 'name', message: 'name must be a non-empty string' })
    }
    if (!Array.isArray(obj.steps) || obj.steps.length === 0) {
      errors.push({ path: 'steps', message: 'steps must be a non-empty array' })
      return { ok: false, errors }
    }

    const seenIds = new Set<string>()
    const normalizedSteps: DeclarativeFlowStep[] = []

    obj.steps.forEach((rawStep, idx) => {
      const prefix = `steps[${idx}]`
      if (!rawStep || typeof rawStep !== 'object' || Array.isArray(rawStep)) {
        errors.push({ path: prefix, message: 'Step must be an object' })
        return
      }
      const s = rawStep as Record<string, unknown>
      if (!isNonEmptyString(s.stepId)) {
        errors.push({ path: `${prefix}.stepId`, message: 'stepId must be a non-empty string' })
      } else if (seenIds.has(s.stepId)) {
        errors.push({ path: `${prefix}.stepId`, message: `Duplicate stepId "${s.stepId}"` })
      } else {
        seenIds.add(s.stepId)
      }
      if (!isNonEmptyString(s.title)) {
        errors.push({ path: `${prefix}.title`, message: 'title must be a non-empty string' })
      }
      if (!isNonEmptyString(s.harnessId)) {
        errors.push({ path: `${prefix}.harnessId`, message: 'harnessId must be a non-empty string' })
      }
      if (!isNonEmptyString(s.instruction)) {
        errors.push({ path: `${prefix}.instruction`, message: 'instruction must be a non-empty string' })
      }
      if (!VALID_PERMISSIONS.has(s.permission as ExecutionPermission)) {
        errors.push({
          path: `${prefix}.permission`,
          message: 'permission must be one of "readonly" | "ask" | "auto"',
        })
      }
      if (!VALID_ISOLATIONS.has(s.isolation as DeclarativeFlowStep['isolation'])) {
        errors.push({
          path: `${prefix}.isolation`,
          message: 'isolation must be one of "readonly-session" | "git-worktree" | "temp-sandbox"',
        })
      }
      if (s.handoffFromStepIds !== undefined) {
        if (!Array.isArray(s.handoffFromStepIds) || s.handoffFromStepIds.some((x) => !isNonEmptyString(x))) {
          errors.push({
            path: `${prefix}.handoffFromStepIds`,
            message: 'handoffFromStepIds must be an array of non-empty stepIds',
          })
        }
      }
      if (s.timeoutSec !== undefined && (typeof s.timeoutSec !== 'number' || s.timeoutSec <= 0)) {
        errors.push({ path: `${prefix}.timeoutSec`, message: 'timeoutSec must be a positive number' })
      }
      if (s.onFailure !== undefined && !VALID_FAILURES.has(String(s.onFailure))) {
        errors.push({ path: `${prefix}.onFailure`, message: 'onFailure must be abort | pause | continue' })
      }
      validateHandoffPolicy(s.handoffPolicy, `${prefix}.handoffPolicy`, errors)

      if (errors.length === 0) {
        normalizedSteps.push({
          stepId: String(s.stepId).trim(),
          title: String(s.title).trim(),
          harnessId: String(s.harnessId).trim(),
          instruction: String(s.instruction),
          permission: s.permission as ExecutionPermission,
          isolation: s.isolation as DeclarativeFlowStep['isolation'],
          ...(Array.isArray(s.handoffFromStepIds) ? { handoffFromStepIds: [...s.handoffFromStepIds] } : {}),
          ...(s.handoffPolicy ? { handoffPolicy: s.handoffPolicy as HandoffPolicy } : {}),
          ...(Array.isArray(s.rulePackIds) ? { rulePackIds: s.rulePackIds.map(String) } : {}),
          ...(typeof s.timeoutSec === 'number' ? { timeoutSec: s.timeoutSec } : {}),
          ...(s.onFailure ? { onFailure: s.onFailure as DeclarativeFlowStep['onFailure'] } : {}),
          ...(typeof s.requiresMergeReview === 'boolean' ? { requiresMergeReview: s.requiresMergeReview } : {}),
        })
      }
    })

    if (errors.length === 0) {
      detectStepCycles(normalizedSteps, errors)
    }

    if (errors.length > 0) {
      return { ok: false, errors }
    }

    return {
      ok: true,
      flow: {
        flowId: String(obj.flowId).trim(),
        name: String(obj.name).trim(),
        steps: normalizedSteps,
      },
    }
  }

  parseYaml(yamlText: string): RulePackParseResult {
    try {
      const parsed = yaml.load(yamlText)
      return this.validateFlow(parsed)
    } catch (err) {
      return {
        ok: false,
        errors: [
          {
            path: '',
            message: `YAML parse error: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      }
    }
  }

  registerFlow(flow: DeclarativeStepFlow): DeclarativeStepFlow {
    const checked = this.validateFlow(flow)
    if (!checked.ok) {
      throw new Error(`Invalid DeclarativeStepFlow: ${checked.errors.map((e) => `${e.path}: ${e.message}`).join('; ')}`)
    }
    this.packs.set(checked.flow.flowId, checked.flow)
    return checked.flow
  }

  getFlow(flowId: string): DeclarativeStepFlow | undefined {
    return this.packs.get(flowId)
  }

  listFlows(): DeclarativeStepFlow[] {
    return [...this.packs.values()]
  }
}
