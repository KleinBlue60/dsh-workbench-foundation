import { Context, Logger, Service } from 'cordis'
import type { LogEntry, LogLevel } from '@workbench/shared'

declare module 'cordis' {
  interface Context {
    workbenchLogger: WorkbenchLoggerService
  }
}

export type LogListener = (entry: LogEntry) => void

export class WorkbenchLoggerService extends Service {
  private entries: LogEntry[] = []
  private listeners = new Set<LogListener>()
  private seq = 0
  private readonly maxEntries: number

  constructor(ctx: Context, maxEntries = 500) {
    super(ctx, 'workbenchLogger')
    this.maxEntries = maxEntries

    // Capture all Cordis internal & plugin logs into the workbench ring buffer
    ctx.logger.exporter({
      colors: 0,
      export: (message) => {
        const level = this.mapCordisLevel(message.type)
        const text = Logger.format({ colors: 0, maxLength: 4096, export: () => {} }, message)
        this.pushEntry(level, message.name || 'cordis', text)
      },
    })
  }

  private mapCordisLevel(type: string): LogLevel {
    if (type === 'error' || type === 'warn' || type === 'debug') return type
    return 'info'
  }

  private pushEntry(level: LogLevel, scope: string, message: string, data?: unknown): LogEntry {
    const entry: LogEntry = {
      id: ++this.seq,
      ts: Date.now(),
      level,
      scope,
      message,
      ...(data !== undefined ? { data } : {}),
    }
    this.entries.push(entry)
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries)
    }
    for (const listener of this.listeners) {
      try {
        listener(entry)
      } catch {
        // Ignore subscriber errors to keep logging safe
      }
    }
    return entry
  }

  log(level: LogLevel, scope: string, message: string, data?: unknown): LogEntry {
    const entry = this.pushEntry(level, scope, message, data)
    const time = new Date(entry.ts).toISOString().slice(11, 23)
    const tag = level.toUpperCase().padEnd(5)
    const line = `[${time}] ${tag} [${scope}] ${message}`
    if (level === 'error') {
      console.error(line, data ?? '')
    } else if (level === 'warn') {
      console.warn(line, data ?? '')
    } else if (level === 'debug') {
      if (process.env.DEBUG) console.debug(line, data ?? '')
    } else {
      console.log(line, data !== undefined ? data : '')
    }
    return entry
  }

  info(scope: string, message: string, data?: unknown): LogEntry {
    return this.log('info', scope, message, data)
  }

  warn(scope: string, message: string, data?: unknown): LogEntry {
    return this.log('warn', scope, message, data)
  }

  error(scope: string, message: string, data?: unknown): LogEntry {
    return this.log('error', scope, message, data)
  }

  debug(scope: string, message: string, data?: unknown): LogEntry {
    return this.log('debug', scope, message, data)
  }

  scoped(scope: string) {
    return {
      info: (msg: string, data?: unknown) => this.info(scope, msg, data),
      warn: (msg: string, data?: unknown) => this.warn(scope, msg, data),
      error: (msg: string, data?: unknown) => this.error(scope, msg, data),
      debug: (msg: string, data?: unknown) => this.debug(scope, msg, data),
    }
  }

  getEntries(): LogEntry[] {
    return [...this.entries]
  }

  clear(): void {
    this.entries = []
  }

  onEntry(listener: LogListener): () => void {
    return this.ctx.effect(() => {
      this.listeners.add(listener)
      return () => {
        this.listeners.delete(listener)
      }
    }, 'workbenchLogger.onEntry()')
  }
}
