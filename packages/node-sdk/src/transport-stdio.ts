import type { Readable, Writable } from 'node:stream'
import { validateWireFrame, type TransportChannel, type WireFrame } from '@workbench/protocol'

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
 */
export class StdioTransport implements TransportChannel {
  readonly kind = 'stdio'

  private readonly input: Readable
  private readonly output: Writable
  private readonly errorOutput: Writable
  private readonly maxLineBytes: number
  private readonly frameHandlers = new Set<(frame: WireFrame) => void>()
  private readonly closeHandlers = new Set<(reason?: string) => void>()
  private buffer = Buffer.alloc(0)
  private closed = false

  constructor(options: StdioTransportOptions = {}) {
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.errorOutput = options.errorOutput ?? process.stderr
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES

    this.input.on('data', this.onData)
    this.input.on('end', this.onEnd)
    this.input.on('close', this.onEnd)
    this.input.on('error', (err) => {
      this.logError(`input error: ${err instanceof Error ? err.message : String(err)}`)
      this.emitClose('input-error')
    })
  }

  private logError(msg: string) {
    try {
      this.errorOutput.write(`[StdioTransport] ${msg}\n`)
    } catch {
      // Ignore stderr write errors during teardown
    }
  }

  private onData = (chunk: Buffer | string) => {
    if (this.closed) return
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')
    this.buffer = Buffer.concat([this.buffer, incoming])

    if (this.buffer.length > this.maxLineBytes && !this.buffer.includes(0x0a)) {
      this.logError(`frame exceeds maxLineBytes (${this.maxLineBytes}); dropping buffer`)
      this.buffer = Buffer.alloc(0)
      return
    }

    let nlIdx = this.buffer.indexOf(0x0a)
    while (nlIdx !== -1) {
      const lineBuf = this.buffer.subarray(0, nlIdx)
      this.buffer = this.buffer.subarray(nlIdx + 1)

      if (lineBuf.length > this.maxLineBytes) {
        this.logError(`line exceeds maxLineBytes (${this.maxLineBytes}); skipped`)
      } else {
        const line = lineBuf.toString('utf8').trim()
        if (line.length > 0) {
          this.handleLine(line)
        }
      }
      nlIdx = this.buffer.indexOf(0x0a)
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

  private emitClose(reason?: string) {
    if (this.closed) return
    this.closed = true
    this.input.off('data', this.onData)
    this.input.off('end', this.onEnd)
    this.input.off('close', this.onEnd)
    for (const handler of this.closeHandlers) {
      try {
        handler(reason)
      } catch {
        // Ignore close listener errors
      }
    }
  }

  async send(frame: WireFrame): Promise<void> {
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
