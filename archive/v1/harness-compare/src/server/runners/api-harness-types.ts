import type { ParamAdaptation, ProviderProfile } from '../types.js'

export interface ToolDef {
  name: string
  description: string
  parameters: Record<string, any>
}

export interface PendingToolCall {
  callId: string
  name: string
  argsText: string
  thoughtSignature?: string
}

export interface TurnModelResponse {
  thinkingText: string
  thinkingSignature?: string
  text: string
  textSignature?: string
  toolCalls: PendingToolCall[]
  usage?: {
    inputTokens?: number
    outputTokens?: number
    reasoningTokens?: number
    cacheReadTokens?: number
    totalTokens?: number
  }
}

export interface ImageAttachment {
  mimeType: string
  dataUrl: string
}

export interface LoopMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string
  thinkingText?: string
  thinkingSignature?: string
  textSignature?: string
  images?: ImageAttachment[]
  toolCalls?: PendingToolCall[]
  toolCallId?: string
  toolName?: string
}

export type AdaptationReporter = (adaptation: ParamAdaptation) => void

export function parseDataUrl(
  dataUrl: string,
  fallbackMime = 'image/png',
): { mediaType: string; base64: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/i.exec(dataUrl.trim())
  if (!match) return null
  return {
    mediaType: match[1] || fallbackMime,
    base64: match[2]!,
  }
}

export function resolveApiKey(provider: ProviderProfile): string {
  if (provider.authMode === 'local-secret' && provider.localSecret) {
    return provider.localSecret
  }
  if ((provider.authMode === 'env-var' || provider.authMode === 'dsh-managed') && provider.envVar) {
    return process.env[provider.envVar] ?? ''
  }
  return ''
}

export function normalizeBaseUrl(url?: string): string {
  return (url || '').trim().replace(/\/+$/, '')
}
