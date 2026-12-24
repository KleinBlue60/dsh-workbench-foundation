import { spawn } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  IrohTunnelClient,
  deriveEndpointIdFromSecretKeyHex,
  loadOrCreateSecretKeyHex,
} from '@workbench/transport-iroh'
import {
  DeviceCapabilityBus,
  IrohGatewayBridge,
  TenantWebManager,
  cleanupDirectorySafe,
  killProcessTree,
  parseDshCmdShim,
  validateTenantIdSegment,
} from '../src/index.js'

const MOCK_DSH_WEB_SCRIPT = `
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';

const args = process.argv.slice(2);
const getArg = (flag) => {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
};
const host = getArg('--host') ?? '127.0.0.1';
const port = Number(getArg('--port') ?? '0');
const dshHome = process.env.DSH_HOME ?? '';
const tenantName = basename(dshHome);

// Spawn a grandchild process to verify Windows taskkill /T /F reaps the entire tree
const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
  stdio: 'ignore',
  windowsHide: true,
});
if (dshHome) {
  writeFileSync(resolve(dshHome, 'grandchild.pid'), String(grandchild.pid ?? ''), 'utf8');
}

const token = 'secret-tok-' + tenantName;
const server = createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({
    tenant: tenantName,
    dshHome,
    url: req.url,
    host: req.headers.host,
    pid: process.pid,
    grandchildPid: grandchild.pid,
    leakCheck: process.env.TENANT_SECRET ?? null,
  }));
});
server.listen(port, host, () => {
  const addr = server.address();
  console.log('dsh web ready at http://' + host + ':' + addr.port + '/?token=' + token);
});
`

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('@workbench/dsh-gateway multi-tenant dsh web & tunnel routing', () => {
  const tempDirs: string[] = []
  const bridges: IrohGatewayBridge[] = []
  const buses: DeviceCapabilityBus[] = []
  const managers: TenantWebManager[] = []
  const clients: IrohTunnelClient[] = []

  afterEach(async () => {
    await Promise.all(clients.map((c) => c.stop()))
    await Promise.all(bridges.map((b) => b.stop()))
    await Promise.all(managers.map((m) => m.stopAll()))
    await Promise.all(buses.map((b) => b.dispose()))
    clients.length = 0
    bridges.length = 0
    managers.length = 0
    buses.length = 0
    for (const dir of tempDirs.splice(0)) {
      cleanupDirectorySafe(dir)
    }
  })

  it('validates tenant IDs, parses Windows dsh.cmd shims, rejects unsafe host overrides, and safely unlinks symlinks', async () => {
    expect(validateTenantIdSegment('alice_01.prod')).toBe('alice_01.prod')
    expect(() => validateTenantIdSegment('../escape')).toThrow(/INVALID_TENANT_ID/)
    expect(() => validateTenantIdSegment('a/b')).toThrow(/INVALID_TENANT_ID/)
    expect(() => validateTenantIdSegment('')).toThrow(/INVALID_TENANT_ID/)

    const shim = [
      '@echo off',
      'set "ELECTRON_RUN_AS_NODE=1"',
      '"%~dp0..\\..\\..\\DeepSeek Harness.exe" --expose-internals "%~dp0..\\cli.js" %*',
    ].join('\r\n')
    const parsed = parseDshCmdShim(shim, 'D:\\DSH\\resources\\runtime\\cli\\bin')
    expect(parsed.env?.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(parsed.command.toLowerCase()).toContain('deepseek harness.exe')
    expect(parsed.argsPrefix[0]).toBe('--expose-internals')
    expect(parsed.argsPrefix[1].toLowerCase()).toContain('cli.js')

    // cleanupDirectorySafe must unlink junction/symlink WITHOUT deleting target contents
    const root = mkdtempSync(resolve(tmpdir(), 'dsh-safe-rm-'))
    const targetDir = mkdtempSync(resolve(tmpdir(), 'dsh-keep-target-'))
    tempDirs.push(root, targetDir)
    const sentinel = resolve(targetDir, 'keep-me.txt')
    writeFileSync(sentinel, 'intact', 'utf8')
    const linkPath = resolve(root, 'linked-sub')
    symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    cleanupDirectorySafe(root)
    expect(existsSync(root)).toBe(false)
    expect(existsSync(sentinel)).toBe(true)

    // TenantWebManager rejects --host override and pins DSH_HOME against env spoofing
    const baseDir = mkdtempSync(resolve(tmpdir(), 'dsh-twm-'))
    tempDirs.push(baseDir)
    const mockScript = resolve(baseDir, 'mock-dsh.mjs')
    writeFileSync(mockScript, MOCK_DSH_WEB_SCRIPT, 'utf8')

    const mgr = new TenantWebManager({
      baseHomeDir: baseDir,
      dshCommand: { command: process.execPath, argsPrefix: [mockScript] },
    })
    managers.push(mgr)

    await expect(
      mgr.startTenant({ tenantId: 'alice', extraArgs: ['--host', '0.0.0.0'] }),
    ).rejects.toThrow(/UNSAFE_TENANT_WEB_ARG/)

    const status = await mgr.startTenant({
      tenantId: 'alice',
      env: { DSH_HOME: resolve(baseDir, 'spoofed-bob'), TENANT_SECRET: 'alice-only' },
    })
    expect(status.state).toBe('running')
    expect(status.port).toBeGreaterThan(0)
    expect(status.token).toBe('secret-tok-alice')

    // Public status never leaks token or URL query string
    const pub = mgr.listPublicStatuses()[0]
    expect(pub).toEqual({
      tenantId: 'alice',
      host: '127.0.0.1',
      port: status.port,
      pid: status.pid,
      state: 'running',
    })

    const res = await fetch(`http://127.0.0.1:${status.port}/check`)
    const body = (await res.json()) as {
      tenant: string
      grandchildPid: number
      leakCheck: string
    }
    expect(body.tenant).toBe('alice')
    expect(body.leakCheck).toBe('alice-only')

    // Stopping tenant terminates BOTH parent and grandchild process tree
    await mgr.stopTenant('alice')
    await new Promise((r) => setTimeout(r, 150))
    expect(isPidAlive(status.pid!)).toBe(false)
    expect(isPidAlive(body.grandchildPid)).toBe(false)

    // Sanity check killProcessTree helper directly
    const dummy = spawn(process.execPath, ['-e', 'setInterval(() => {}, 10000)'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    await killProcessTree(dummy.pid, dummy)
    expect(isPidAlive(dummy.pid!)).toBe(false)
  })

  it('orchestrates dual-tenant isolated dsh web processes and prevents cross-tenant tunnel penetration', async () => {
    const baseDir = mkdtempSync(resolve(tmpdir(), 'dsh-dual-tenant-'))
    tempDirs.push(baseDir)
    const mockScript = resolve(baseDir, 'mock-dsh.mjs')
    writeFileSync(mockScript, MOCK_DSH_WEB_SCRIPT, 'utf8')

    const aliceKey = loadOrCreateSecretKeyHex()
    const aliceId = deriveEndpointIdFromSecretKeyHex(aliceKey)
    const bobKey = loadOrCreateSecretKeyHex()
    const bobId = deriveEndpointIdFromSecretKeyHex(bobKey)
    const evilKey = loadOrCreateSecretKeyHex()

    const bus = new DeviceCapabilityBus()
    buses.push(bus)

    // Cross-tenant port collision must fail closed at construction time
    expect(
      () =>
        new IrohGatewayBridge(bus, {
          enabled: true,
          peerTenants: {
            [aliceId]: { tenantId: 'alice', tunnelTargetPort: 45123 },
            [bobId]: { tenantId: 'bob', tunnelTargetPort: 45123 },
          },
        }),
    ).toThrow(/DUPLICATE_TENANT_TUNNEL_PORT/)

    const bridge = new IrohGatewayBridge(bus, {
      enabled: true,
      relayMode: 'disabled',
      peerTenants: {
        [aliceId]: { tenantId: 'alice', allowedNodeIds: ['alice-phone'] },
        [bobId]: { tenantId: 'bob', allowedNodeIds: ['bob-phone'] },
      },
      tunnel: {
        enabled: true,
      },
      tenantWeb: {
        enabled: true,
        baseHomeDir: resolve(baseDir, 'homes'),
        dshCommand: { command: process.execPath, argsPrefix: [mockScript] },
        tenants: {
          alice: { env: { TENANT_SECRET: 'ALICE-VAL' } },
          bob: { env: { TENANT_SECRET: 'BOB-VAL' } },
        },
      },
    })
    bridges.push(bridge)

    const status = await bridge.start()
    expect(status.tunnelTicket).toBeTruthy()
    expect(status.tenantWeb).toHaveLength(2)
    // Status payload must never leak launch tokens
    expect(JSON.stringify(status)).not.toContain('secret-tok-')

    const alicePort = bridge.getPeerTunnelTargetPort(aliceId)!
    const bobPort = bridge.getPeerTunnelTargetPort(bobId)!
    expect(alicePort).toBeGreaterThan(0)
    expect(bobPort).toBeGreaterThan(0)
    expect(alicePort).not.toBe(bobPort)

    // 1. Alice and Bob open real QUIC tunnels
    const aliceTunnel = new IrohTunnelClient({
      ticket: status.tunnelTicket!,
      secretKeyHex: aliceKey,
      relayMode: 'disabled',
    })
    const bobTunnel = new IrohTunnelClient({
      ticket: status.tunnelTicket!,
      secretKeyHex: bobKey,
      relayMode: 'disabled',
    })
    clients.push(aliceTunnel, bobTunnel)
    await Promise.all([aliceTunnel.start(), bobTunnel.start()])

    // 2. Alice strictly hits Alice's isolated dsh web process
    const aliceRes = await fetch(`http://127.0.0.1:${aliceTunnel.localPort}/session`)
    const aliceData = (await aliceRes.json()) as {
      tenant: string
      leakCheck: string
      pid: number
      grandchildPid: number
    }
    expect(aliceData.tenant).toBe('alice')
    expect(aliceData.leakCheck).toBe('ALICE-VAL')

    // 3. Even if Alice spoofs Bob's port in HTTP Host/URL, traffic stays pinned to Alice
    const spoofRes = await fetch(`http://127.0.0.1:${aliceTunnel.localPort}/steal`, {
      headers: { Host: `127.0.0.1:${bobPort}` },
    })
    const spoofData = (await spoofRes.json()) as { tenant: string; leakCheck: string }
    expect(spoofData.tenant).toBe('alice')
    expect(spoofData.leakCheck).toBe('ALICE-VAL')

    // 4. Bob strictly hits Bob's isolated dsh web process (different PID & DSH_HOME)
    const bobRes = await fetch(`http://127.0.0.1:${bobTunnel.localPort}/session`)
    const bobData = (await bobRes.json()) as {
      tenant: string
      leakCheck: string
      pid: number
      grandchildPid: number
    }
    expect(bobData.tenant).toBe('bob')
    expect(bobData.leakCheck).toBe('BOB-VAL')
    expect(bobData.pid).not.toBe(aliceData.pid)

    // 5. Unlisted third peer is rejected fail-closed on the tunnel
    const evilTunnel = new IrohTunnelClient({
      ticket: status.tunnelTicket!,
      secretKeyHex: evilKey,
      relayMode: 'disabled',
      reconnect: false,
    })
    clients.push(evilTunnel)
    const evilEvents: string[] = []
    evilTunnel.onEvent((e) => evilEvents.push(`${e.kind}:${e.reason ?? ''}`))
    await evilTunnel.start()
    const deadline = Date.now() + 5000
    while (Date.now() < deadline && !evilEvents.some((e) => e.startsWith('stopped:'))) {
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(evilEvents.join('|')).toContain('PEER_NOT_ALLOWED')

    // 6. Revoking Alice cuts Alice's tunnel ONLY; Bob stays live and responsive
    await bridge.revokePeer(aliceId)
    await expect(
      fetch(`http://127.0.0.1:${aliceTunnel.localPort}/after-revoke`, {
        signal: AbortSignal.timeout(1500),
      }),
    ).rejects.toThrow()

    const bobStillOk = await fetch(`http://127.0.0.1:${bobTunnel.localPort}/still-ok`)
    const bobStillData = (await bobStillOk.json()) as { tenant: string }
    expect(bobStillData.tenant).toBe('bob')

    // 7. Stopping bridge reaps BOTH tenant process trees cleanly
    await bridge.stop()
    await new Promise((r) => setTimeout(r, 150))
    expect(isPidAlive(aliceData.pid)).toBe(false)
    expect(isPidAlive(aliceData.grandchildPid)).toBe(false)
    expect(isPidAlive(bobData.pid)).toBe(false)
    expect(isPidAlive(bobData.grandchildPid)).toBe(false)
  })
})
