import os from 'node:os'
import path from 'node:path'
import { StdioTransport, WsClientTransport } from '@workbench/node-sdk'
import { DEFAULT_ALLOWED_PHONE_ROOTS, resolveAdbBinary } from './adb.js'
import { createAndroidAdbNode } from './node.js'

interface CliArgs {
  adbPath?: string
  screenshotDir?: string
  wsUrl?: string
  token?: string
}

function parseCliArgs(argv: string[]): CliArgs {
  const out: CliArgs = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--adb' && argv[i + 1]) out.adbPath = argv[++i]
    else if (a === '--screenshot-dir' && argv[i + 1]) out.screenshotDir = argv[++i]
    else if (a === '--ws' && argv[i + 1]) out.wsUrl = argv[++i]
    else if (a === '--token' && argv[i + 1]) out.token = argv[++i]
  }
  return out
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2))
  const adbPath = resolveAdbBinary(args.adbPath)
  const screenshotDir =
    args.screenshotDir ?? path.join(os.tmpdir(), 'workbench-android-shots')

  const node = createAndroidAdbNode({
    adbPath,
    screenshotDir,
    trustTier: args.wsUrl ? 'remote-node' : 'isolated-proc',
    authToken: args.token,
  })

  if (args.wsUrl) {
    const wsTransport = new WsClientTransport({
      url: args.wsUrl,
      authToken: args.token,
    })
    await wsTransport.open()
    await node.connect(wsTransport)
  } else {
    const stdioTransport = new StdioTransport()
    await node.connect(stdioTransport)
  }

  await node.publishState('phone.state', {
    ready: true,
    adbPath,
    screenshotDir,
    allowedRoots: DEFAULT_ALLOWED_PHONE_ROOTS,
  })
}

main().catch((err) => {
  process.stderr.write(
    `[android-adb] fatal: ${err instanceof Error ? err.message : String(err)}\n`,
  )
  process.exit(1)
})
