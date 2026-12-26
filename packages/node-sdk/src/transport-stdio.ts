import type { Readable, Writable } from 'node:stream'
import {
  validateWireFrame,
  type TransportChannel,
  type TransportSendOptions,
  type WireFrame,
} from '@workbench/protocol'

export interface StdioTransportOptions {
  input?: Readable
  output?: Writable
  errorOutput?: Writable
  maxLineBytes?: number
}

const DEFAULT_MAX_LINE_BYTES = 4 * 1024 * 1024

/**
 * Line-delimited JSON (NDJSON) TransportChannel over stdin/stdout (or paired streams).
 * Diagnostics are written exclusively to stderr / errorOutput so stdout remains pure protocol frames.
 * Accumulates incoming Buffer[] slices and only concatenates on 0x0a newline (O(M) framing).
 */
export class StdioTransport implements TransportChannel {
  readonly kind = 'stdio'

  private readonly input: Readable
  private readonly output: Writable
  private readonly errorOutput: Writable
  private readonly maxLineBytes: number
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private chunks: Buffer[] = []
  private bufferedBytes = 0
  private discardingOversizedLine = false
  private closed = false

  constructor(options: StdioTransportOptions = {}) {
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.errorOutput = options.errorOutput ?? process.stderr
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES

    this.input.on('data', this.onData)
    this.input.on('end', this.onEnd)
    this.input.on('close', this.onEnd)
    this.input.on('error', this.onError)
  }

  private logError(msg: string) {
    try {
      this.errorOutput.write(`[StdioTransport] ${msg}\n`)
    } catch {
      // Ignore stderr write errors during teardown
    }
  }

  private resetPendingLine() {
    this.chunks = []
    this.bufferedBytes = 0
  }

  private onData = (chunk: Buffer | string) => {
    if (this.closed) return
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    if (incoming.length === 0) return

    let offset = 0
    while (offset < incoming.length && !this.closed) {
      const nlIdx = incoming.indexOf(0x0a, offset)

      if (this.discardingOversizedLine) {
        if (nlIdx === -1) return
        this.discardingOversizedLine = false
        offset = nlIdx + 1
        continue
      }

      if (nlIdx === -1) {
        const tail = offset === 0 ? incoming : incoming.subarray(offset)
        if (this.bufferedBytes + tail.length > this.maxLineBytes) {
          this.logError(`frame exceeds maxLineBytes (${this.maxLineBytes}); dropping line`)
          this.resetPendingLine()
          this.discardingOversizedLine = true
          return
        }
        this.chunks.push(tail)
        this.bufferedBytes += tail.length
        return
      }

      const segment = incoming.subarray(offset, nlIdx)
      const totalLen = this.bufferedBytes + segment.length

      if (totalLen > this.maxLineBytes) {
        this.logError(`line exceeds maxLineBytes (${this.maxLineBytes}); skipped`)
        this.resetPendingLine()
      } else {
        let lineBuf: Buffer
        if (this.chunks.length === 0) {
          lineBuf = segment
        } else {
          if (segment.length > 0) {
            this.chunks.push(segment)
          }
          lineBuf = Buffer.concat(this.chunks, totalLen)
          this.resetPendingLine()
        }
        const line = lineBuf.toString('utf8').trim()
        if (line.length > 0) {
          this.handleLine(line)
        }
      }

      offset = nlIdx + 1
    }
  }

  private handleLine(line: string) {
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (err) {
      this.logError(`invalid JSON frame: ${err instanceof Error ? err.message : String(err)}`)
      return
    }

    const res = validateWireFrame(parsed)
    if (!res.ok || !res.value) {
      this.logError(`invalid wire frame: ${res.error ?? 'unknown'}`)
      return
    }

    for (const handler of this.frameHandlers) {
      try {
        handler(res.value)
      } catch (err) {
        this.logError(`frame handler error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }

  private onEnd = () => {
    this.emitClose('eof')
  }

  private onError = (err: unknown) => {
    this.logError(`input error: ${err instanceof Error ? err.message : String(err)}`)
    this.emitClose('input-error')
  }

  private emitClose(reason?: string) {
    if (this.closed) return
    this.closed = true
    this.resetPendingLine()
    this.discardingOversizedLine = false
    this.input.off('data', this.onData)
    this.input.off('end', this.onEnd)
    this.input.off('close', this.onEnd)
    this.input.off('error', this.onError)
    for (const handler of this.closeHandlers) {
      try {
        handler(reason)
      } catch {
        // Ignore close listener errors
      }
    }
  }

  async send(frame: WireFrame, _opts?: TransportSendOptions): Promise<void> {
    if (this.closed) {
      throw new Error('StdioTransport is closed')
    }
    const line = `${JSON.stringify(frame)}\n`
    if (Buffer.byteLength(line, 'utf8') > this.maxLineBytes) {
      throw new Error(`Outgoing frame exceeds maxLineBytes (${this.maxLineBytes})`)
    }
    await new Promise<void>((resolve, reject) => {
      this.output.write(line, 'utf8', (err) => {
        if (err) reject(err)
        else resolve()
      })
    })
  }

  onFrame(handler: (frame: WireFrame) => void): () => void {
    this.frameHandlers.add(handler)
    return () => {
      this.frameHandlers.delete(handler)
    }
  }

  onClose(handler: (reason?: string) => void): () => void {
    this.closeHandlers.add(handler)
    return () => {
      this.closeHandlers.delete(handler)
    }
  }

  async close(): Promise<void> {
    this.emitClose('closed')
  }
}
