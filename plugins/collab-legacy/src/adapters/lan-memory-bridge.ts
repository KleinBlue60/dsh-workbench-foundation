import { randomBytes } from 'node:crypto'
import type { Context } from 'cordis'
import '@workbench/kernel'
import '../services/collab.js'
import type {
  MemoryBridgeProvider,
  MemoryCommitInput,
  MemoryCommitResult,
  MemorySearchItem,
} from '@workbench/shared'

export interface LanMemoryBridgeConfig {
  endpointUrl?: string
  timeoutMs?: number
}

/**
 * Bridges to the existing `lan-memory` MCP/memd service without duplicating
 * long-term memory storage or context paging inside the workbench kernel.
 */
export class LanMemoryBridge implements MemoryBridgeProvider {
  readonly id = 'lan-memory'
  readonly name = 'lan-memory (memd / NAS)'

  private readonly endpointUrl?: string
  private readonly timeoutMs: number

  constructor(config: LanMemoryBridgeConfig = {}) {
    const rawUrl =
      config.endpointUrl ||
      process.env.LAN_MEMORY_MCP_URL ||
      process.env.LAN_MEMORY_URL ||
      ''
    this.endpointUrl = rawUrl.trim() ? rawUrl.trim().replace(/\/+$/, '') : undefined
    this.timeoutMs = Math.max(500, Number(config.timeoutMs) || 5000)
  }

  private async callMcpTool(name: string, args: Record<string, unknown>): Promise<any> {
    if (!this.endpointUrl) {
      throw new Error('LAN_MEMORY_URL is not configured')
    }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    try {
      const res = await fetch(this.endpointUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: `lm_${Date.now()}`,
          method: 'tools/call',
          params: { name, arguments: args },
        }),
        signal: controller.signal,
      })
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`)
      }
      const data = (await res.json()) as any
      if (data?.error) {
        throw new Error(data.error.message || 'lan-memory MCP error')
      }
      const result = data?.result
      if (result?.structuredContent !== undefined) return result.structuredContent
      const firstText = result?.content?.[0]?.text
      if (typeof firstText === 'string') {
        try {
          return JSON.parse(firstText)
        } catch {
          return { text: firstText }
        }
      }
      return result
    } finally {
      clearTimeout(timer)
    }
  }

  async checkHealth(): Promise<{ online: boolean; detail?: string }> {
    if (!this.endpointUrl) {
      return {
        online: false,
        detail: '未配置 LAN_MEMORY_URL / LAN_MEMORY_MCP_URL（离线降级，仅使用实时白板）',
      }
    }
    try {
      await this.callMcpTool('memory_list_anchors', {})
      return { online: true, detail: `Connected to ${this.endpointUrl}` }
    } catch (err) {
      return {
        online: false,
        detail: `lan-memory 不可达 (${err instanceof Error ? err.message : String(err)})`,
      }
    }
  }

  async search(query: {
    text: string
    workspaceId?: string
    limit?: number
  }): Promise<MemorySearchItem[]> {
    if (!this.endpointUrl) return []
    const limit = Math.max(1, Math.min(30, Number(query.limit) || 10))
    const q = query.text.trim().toLowerCase()

    try {
      // L2 progressive retrieval via memory_scan_summaries
      const [timelineRes, topicsRes] = await Promise.allSettled([
        this.callMcpTool('memory_scan_summaries', { scope: 'timeline', maxChars: 6000 }),
        this.callMcpTool('memory_scan_summaries', { scope: 'topics', maxChars: 6000 }),
      ])

      const candidates: MemorySearchItem[] = []
      const ingest = (raw: any, defaultSource: string) => {
        if (!raw) return
        const list = Array.isArray(raw)
          ? raw
          : Array.isArray(raw.items)
            ? raw.items
            : Array.isArray(raw.summaries)
              ? raw.summaries
              : Array.isArray(raw.entries)
                ? raw.entries
                : []
        for (const entry of list) {
          if (!entry || typeof entry !== 'object') continue
          const title = String(entry.title || entry.topic || entry.date || entry.id || 'Memory Entry')
          const summary = String(entry.summary || entry.text || entry.content || '')
          const hay = `${title} ${summary} ${(entry.tags || []).join(' ')}`.toLowerCase()
          if (q && !hay.includes(q)) continue
          candidates.push({
            id: String(entry.id || `lm_${candidates.length}`),
            source: String(entry.source || defaultSource),
            title,
            summary,
            ...(entry.path ? { path: String(entry.path) } : {}),
            ...(entry.pageRef ? { pageRef: String(entry.pageRef) } : {}),
            ...(Array.isArray(entry.tags) ? { tags: entry.tags.map(String) } : {}),
          })
        }
      }

      if (timelineRes.status === 'fulfilled') ingest(timelineRes.value, 'lan-memory:timeline')
      if (topicsRes.status === 'fulfilled') ingest(topicsRes.value, 'lan-memory:topics')
      return candidates.slice(0, limit)
    } catch {
      return []
    }
  }

  async readDetail(ref: string): Promise<string | null> {
    if (!this.endpointUrl || !ref.trim()) return null
    try {
      if (ref.startsWith('mem://page/')) {
        const pageId = ref.slice('mem://page/'.length)
        const res = await this.callMcpTool('memory_read_page', {
          sessionId: 'workbench',
          pageId,
          maxChars: 12000,
        })
        if (typeof res === 'string') return res
        return String(res?.content ?? res?.text ?? JSON.stringify(res, null, 2))
      }
      const res = await this.callMcpTool('memory_load_curated', { path: ref })
      if (typeof res === 'string') return res
      return String(res?.content ?? res?.text ?? JSON.stringify(res, null, 2))
    } catch {
      return null
    }
  }

  async commit(input: MemoryCommitInput): Promise<MemoryCommitResult> {
    if (!this.endpointUrl) {
      return {
        id: `offline_${randomBytes(4).toString('hex')}`,
        status: 'offline',
      }
    }
    try {
      const res = await this.callMcpTool('memory_propose_learning', {
        kind: input.kind === 'summary' ? 'verified' : input.kind,
        title: input.title,
        content: input.content,
        tags: input.tags ?? [],
        workspaceId: input.workspaceId,
      })
      return {
        id: String(res?.proposalId || res?.id || `prop_${randomBytes(4).toString('hex')}`),
        status: res?.status === 'published' ? 'published' : 'pending',
        ...(res?.reviewUrl ? { reviewUrl: String(res.reviewUrl) } : {}),
      }
    } catch {
      return {
        id: `offline_${randomBytes(4).toString('hex')}`,
        status: 'offline',
      }
    }
  }
}

export const LanMemoryBridgePlugin = {
  name: 'bridge-lan-memory',
  inject: ['collab'] as const,
  apply(ctx: Context, config?: LanMemoryBridgeConfig) {
    const bridge = new LanMemoryBridge(config)
    ctx.collab.registerMemoryBridge(bridge)
  },
}
