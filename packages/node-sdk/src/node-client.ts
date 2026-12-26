import { randomUUID } from 'node:crypto'
import type {
  NodeManifest,
  StreamEncoding,
  TransportChannel,
  WireFrame,
} from '@workbench/protocol'

export type CommandHandler = (params: unknown) => unknown | Promise<unknown>

export interface DeviceNodeOptions {
  manifest: NodeManifest
  authToken?: string
  handshakeTimeoutMs?: number
}

interface PendingRpc {
  resolve: (data: unknown) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export class DeviceNode {
  readonly manifest: NodeManifest
  private readonly authToken?: string
  private readonly handshakeTimeoutMs: number
  private readonly commands = new Map<string, CommandHandler>()
  private readonly stateVersions = new Map<string, number>()
  private readonly stateValues = new Map<string, unknown>()
  private readonly eventSeqs = new Map<string, number>()
  private readonly streamSeqs = new Map<string, number>()
  private readonly pendingRpcs = new Map<string, PendingRpc>()
  private transport?: TransportChannel
  private unsubFrame?: () => void
  private unsubClose?: () => void

  constructor(options: DeviceNodeOptions) {
    this.manifest = options.manifest
    this.authToken = options.authToken
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 10_000
  }

  handleCommand(method: string, handler: CommandHandler): this {
    this.commands.set(method, handler)
    return this
  }

  async connect(transport: TransportChannel): Promise<() => Promise<void>> {
    if (this.transport) {
      throw new Error('DeviceNode is already connected')
    }
    this.transport = transport

    let ackResolve!: (granted: string[]) => void
    let ackReject!: (err: Error) => void
    const ackPromise = new Promise<string[]>((resolve, reject) => {
      ackResolve = resolve
      ackReject = reject
    })
    let settled = false

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        ackReject(new Error('Handshake timed out waiting for hello:ack'))
      }
    }, this.handshakeTimeoutMs)

    this.unsubFrame = transport.onFrame((frame) => {
      if (frame.type === 'hello:ack' && !settled) {
        settled = true
        clearTimeout(timer)
        if (frame.ok) {
          ackResolve(frame.grantedCapabilities ?? [])
        } else {
          ackReject(new Error(frame.error?.message ?? 'Handshake rejected'))
        }
        return
      }
      void this.handleIncomingFrame(frame).catch(() => {
        // Prevent unhandled promise rejections when transport closes mid-handler
      })
    })

    this.unsubClose = transport.onClose((reason) => {
      if (!settled) {
        settled = true
        clearTimeout(timer)
        ackReject(new Error(`Transport closed during handshake: ${reason ?? 'unknown'}`))
      }
      this.rejectAllPending(new Error(`Transport closed: ${reason ?? 'unknown'}`))
    })

    try {
      await transport.send(
        {
          type: 'hello',
          manifest: this.manifest,
          authToken: this.authToken,
        },
        { priority: 'control' },
      )
      await ackPromise
    } catch (err) {
      if (!settled) {
        settled = true
        clearTimeout(timer)
      }
      ackPromise.catch(() => {})
      this.unsubFrame?.()
      this.unsubClose?.()
      this.unsubFrame = undefined
      this.unsubClose = undefined
      this.transport = undefined
      throw err
    }

    return () => this.disconnect()
  }

  private async handleIncomingFrame(frame: WireFrame): Promise<void> {
    const transport = this.transport
    if (!transport) return

    switch (frame.type) {
      case 'ping': {
        await transport.send({ type: 'pong', ts: frame.ts }, { priority: 'control' })
        break
      }
      case 'rpc:req': {
        const handler = this.commands.get(frame.method)
        if (!handler) {
          await transport.send(
            {
              type: 'rpc:res',
              id: frame.id,
              ok: false,
              error: { code: 'METHOD_NOT_FOUND', message: `Unknown command: ${frame.method}` },
            },
            { priority: 'control' },
          )
          return
        }
        try {
          const data = await handler(frame.params)
          await transport.send(
            { type: 'rpc:res', id: frame.id, ok: true, data },
            { priority: 'control' },
          )
        } catch (err) {
          await transport.send(
            {
              type: 'rpc:res',
              id: frame.id,
              ok: false,
              error: {
                code: 'EXECUTION_ERROR',
                message: err instanceof Error ? err.message : String(err),
              },
            },
            { priority: 'control' },
          )
        }
        break
      }
      case 'rpc:res': {
        const pending = this.pendingRpcs.get(frame.id)
        if (!pending) return
        this.pendingRpcs.delete(frame.id)
        clearTimeout(pending.timer)
        if (frame.ok) {
          pending.resolve(frame.data)
        } else {
          pending.reject(
            new Error(`${frame.error?.code ?? 'RPC_ERROR'}: ${frame.error?.message ?? 'failed'}`),
          )
        }
        break
      }
      case 'state:sub': {
        if (frame.nodeId !== this.manifest.nodeId) return
        if (this.stateValues.has(frame.key)) {
          await transport.send(
            {
              type: 'state:snapshot',
              nodeId: this.manifest.nodeId,
              key: frame.key,
              version: this.stateVersions.get(frame.key) ?? 0,
              data: this.stateValues.get(frame.key),
            },
            { priority: 'control' },
          )
        }
        break
      }
      default:
        break
    }
  }

  async publishState(key: string, data: unknown): Promise<number> {
    if (!this.transport) throw new Error('DeviceNode is not connected')
    const nextVersion = (this.stateVersions.get(key) ?? 0) + 1
    this.stateVersions.set(key, nextVersion)
    this.stateValues.set(key, data)
    await this.transport.send(
      {
        type: nextVersion === 1 ? 'state:snapshot' : 'state:patch',
        nodeId: this.manifest.nodeId,
        key,
        version: nextVersion,
        data,
      },
      { priority: 'control' },
    )
    return nextVersion
  }

  async publishEvent(
    channelId: string,
    topic: string,
    payload?: unknown,
    idempotencyKey = randomUUID(),
  ): Promise<number> {
    if (!this.transport) throw new Error('DeviceNode is not connected')
    const nextSeq = (this.eventSeqs.get(channelId) ?? 0) + 1
    this.eventSeqs.set(channelId, nextSeq)
    await this.transport.send(
      {
        type: 'event:pub',
        envelope: {
          channelId,
          seq: nextSeq,
          idempotencyKey,
          topic,
          sourceNodeId: this.manifest.nodeId,
          ts: Date.now(),
          payload,
        },
      },
      { priority: 'control' },
    )
    return nextSeq
  }

  async sendStream(
    channelId: string,
    streamId: string,
    payload: unknown,
    encoding: StreamEncoding = 'json',
  ): Promise<number> {
    if (!this.transport) throw new Error('DeviceNode is not connected')
    const key = `${channelId}:${streamId}`
    const nextSeq = (this.streamSeqs.get(key) ?? 0) + 1
    this.streamSeqs.set(key, nextSeq)
    await this.transport.send(
      {
        type: 'stream:data',
        channelId,
        streamId,
        seq: nextSeq,
        encoding,
        payload,
      },
      { priority: 'telemetry' },
    )
    return nextSeq
  }

  async invoke(
    targetNodeId: string,
    method: string,
    params?: unknown,
    timeoutMs = 10_000,
  ): Promise<unknown> {
    if (!this.transport) throw new Error('DeviceNode is not connected')
    const id = randomUUID()
    let timer!: ReturnType<typeof setTimeout>
    const promise = new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => {
        this.pendingRpcs.delete(id)
        reject(new Error(`RPC timeout calling ${targetNodeId}.${method}`))
      }, timeoutMs)
      this.pendingRpcs.set(id, { resolve, reject, timer })
    })

    try {
      await this.transport.send(
        {
          type: 'rpc:req',
          id,
          targetNodeId,
          method,
          params,
        },
        { priority: 'control' },
      )
    } catch (err) {
      clearTimeout(timer)
      this.pendingRpcs.delete(id)
      promise.catch(() => {})
      throw err
    }

    return promise
  }

  private rejectAllPending(err: Error) {
    for (const [id, pending] of this.pendingRpcs) {
      clearTimeout(pending.timer)
      pending.reject(err)
      this.pendingRpcs.delete(id)
    }
  }

  async disconnect(): Promise<void> {
    this.unsubFrame?.()
    this.unsubClose?.()
    this.unsubFrame = undefined
    this.unsubClose = undefined
    this.rejectAllPending(new Error('DeviceNode disconnected'))
    if (this.transport) {
      const t = this.transport
      this.transport = undefined
      await t.close()
    }
  }
}
