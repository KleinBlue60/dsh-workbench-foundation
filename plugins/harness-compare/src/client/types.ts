import type { FailureCategory } from '../shared/types.js'
import '../shared/rpc.js'

export * from '../shared/types.js'
export * from '../shared/rpc.js'

export type StepFilterMode = 'all' | 'tools-errors' | 'output-only'

export const FAILURE_LABELS: Record<FailureCategory, string> = {
  none: '正常',
  schema_error: '参数格式错',
  permission_denied: '权限/只读拦截',
  timeout: '执行超时',
  repeat_loop: '重复死循环',
  exec_error: '执行报错',
  provider_error: '上游 API 异常',
  aborted: '已中止',
}
