#!/usr/bin/env node
import { resolve } from 'node:path'
import { createWorkbench } from './bootstrap.js'
import { runCliSubcommand } from './cli-commands.js'

function parseStartArgs(argv: string[]) {
  const result: {
    mode?: 'dev' | 'prod'
    port?: number
    host?: string
    configPath?: string
    dbPath?: string
    allowedOrigins?: string[]
  } = {}

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--mode' && argv[i + 1]) {
      const m = argv[++i]
      if (m === 'dev' || m === 'prod') result.mode = m
    } else if (arg === '--port' && argv[i + 1]) {
      result.port = Number(argv[++i])
    } else if (arg === '--host' && argv[i + 1]) {
      result.host = argv[++i]
    } else if (arg === '--config' && argv[i + 1]) {
      result.configPath = resolve(argv[++i]!)
    } else if (arg === '--db' && argv[i + 1]) {
      result.dbPath = resolve(argv[++i]!)
    } else if (arg === '--allow-origin' && argv[i + 1]) {
      result.allowedOrigins = result.allowedOrigins ?? []
      result.allowedOrigins.push(argv[++i]!)
    }
  }
  return result
}

async function startServer(argv: string[]) {
  const args = parseStartArgs(argv)
  const instance = await createWorkbench(args)

  // Handshake launch token over IPC to host bridge (NEVER print token to stdout or put in URL)
  if (typeof process.send === 'function') {
    try {
      process.send({
        type: 'workbench:ready',
        host: instance.host,
        port: instance.port,
        token: instance.launchToken,
      })
    } catch {
      // Ignore closed IPC channel
    }
  }

  console.log('')
  console.log(`  DSH Workbench Foundation (Thin Kernel · Cordis v4)`)
  console.log(`  Mode:   ${args.mode ?? (process.env.NODE_ENV === 'production' ? 'prod' : 'dev')}`)
  console.log(`  URL:    ${instance.baseUrl}`)
  console.log(`  WS:     ${instance.wsUrl}`)
  console.log('')

  let stopping = false
  const shutdown = async (signal: string) => {
    if (stopping) return
    stopping = true
    const forceTimer = setTimeout(() => {
      console.error(`Graceful shutdown timed out after ${signal}, forcing exit.`)
      process.exit(1)
    }, 6000)
    forceTimer.unref?.()
    console.log(`\nReceived ${signal}, gracefully disposing Cordis fibers...`)
    try {
      await instance.stop()
      clearTimeout(forceTimer)
      process.exit(0)
    } catch (err) {
      clearTimeout(forceTimer)
      console.error('Error during graceful shutdown:', err)
      process.exit(1)
    }
  }

  process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? reason.stack || reason.message : String(reason)
    console.error('[workbench-kernel] Unhandled promise rejection (isolated to keep kernel alive):', detail)
  })
  process.on('uncaughtExceptionMonitor', (err) => {
    console.error('[workbench-kernel] Uncaught exception observed:', err?.stack || err?.message || err)
  })

  process.on('SIGINT', () => void shutdown('SIGINT'))
  process.on('SIGTERM', () => void shutdown('SIGTERM'))
  process.on('message', (msg: unknown) => {
    if (
      msg &&
      typeof msg === 'object' &&
      (msg as { type?: unknown }).type === 'workbench:shutdown'
    ) {
      void shutdown('IPC:workbench:shutdown')
    }
  })
}

async function main() {
  const argv = process.argv.slice(2)
  const first = argv[0]

  if (!first || first.startsWith('-')) {
    await startServer(argv)
    return
  }

  if (first === 'start') {
    await startServer(argv.slice(1))
    return
  }

  const exitCode = await runCliSubcommand(argv)
  process.exit(exitCode)
}

main().catch((err) => {
  console.error('Workbench CLI error:', err)
  process.exit(1)
})
