#!/usr/bin/env node
/**
 * R0-B LAN Mobile Quickstart Launcher for DeepSeek Harness (`dsh web`).
 * Supports DI `PlatformOps` (Windows & Linux tests), per-NIC Public guard,
 * parallel `HNetCfg.FwPolicy2` check, `--tailscale-serve`, in-memory QR server,
 * `--diagnose`, and clean SIGINT/SIGTERM/SIGHUP process-tree teardown.
 */

import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { homedir, networkInterfaces } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { encodeQrMatrix, renderQrPng, renderQrSvg, renderTerminalQr } from './mobile-qr.mjs'

const VIRTUAL_NIC_RE =
  /(?:^|[\s_-])(wsl|hyper-v|vethernet|docker|vmware|vmnet|virtualbox|vbox|loopback|tailscale|wireguard|zerotier|hamachi|bluetooth|npcap|tap-windows|wintun|utun|tun\d*|virbr\d*|veth|br-[0-9a-f]+)(?:$|[\s_-])/i
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/
const MAGIC_DNS_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
const LOOPBACK_HOST_RE = /^127\.0\.0\.1:\d+$/
const READY_URL_RE = /https?:\/\/[^\s"'<>]+/gi
const DSH_APP_RE = /(?:^|[\\/])(node\.exe|deepseek harness\.exe)$/i

/**
 * @typedef {{ address: string; family: string | number; internal: boolean; mac?: string }} NicEntry
 * @typedef {{ category: string; interfaceAlias?: string; interfaceIndex?: number }} NicProfile
 * @typedef {{ allowed: boolean; reason: string; blockedByRule?: string; matchedRule?: string; firewallEnabled?: boolean; ruleCount?: number; error?: string }} FirewallVerdict
 * @typedef {{ hasConflict: boolean; code?: string; message?: string; pid?: number }} ConflictResult
 * @typedef {{ pid?: number; stdout?: NodeJS.EventEmitter | null; stderr?: NodeJS.EventEmitter | null; once: (ev: string, fn: (...args: unknown[]) => void) => unknown }} SpawnedChild
 * @typedef {{
 *   listNetworkInterfaces: () => Record<string, ReadonlyArray<NicEntry> | undefined>;
 *   queryNicProfile: (ip: string, ifaceName?: string) => Promise<NicProfile>;
 *   queryFirewallRules: (port: number, profile?: string) => Promise<FirewallVerdict>;
 *   detectConflictingDsh: (opts: { dshHome: string; port: number; host?: string }) => Promise<ConflictResult>;
 *   spawnDsh: (opts: { host: string; port: number; tailscaleServe?: string; dshHome?: string }) => { child: SpawnedChild; args: string[] };
 *   killProcessTree: (pid: number | undefined) => Promise<void>;
 *   killProcessTreeSync: (pid: number | undefined) => void;
 *   openBrowser: (url: string) => void;
 *   getUserSid: () => Promise<string | null>;
 * }} PlatformOps
 */

function parseIpv4(ip) {
  const m = IPV4_RE.exec(ip)
  if (!m) return null
  const oct = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])]
  return oct.every((n) => n >= 0 && n <= 255) ? oct : null
}

/** @param {string} name */
export const isVirtualAdapterName = (name) => Boolean(name && (VIRTUAL_NIC_RE.test(name) || /vEthernet/i.test(name)))

/** Filters loopback, link-local (169.254/16), TUN/VPN (198.18/15), CGNAT (100.64/10), unspecified. @param {string} ip */
export function isFilteredIpv4(ip) {
  const oct = parseIpv4(ip)
  if (!oct) return true
  const [a, b] = oct
  return (
    a === 0 || a === 127 ||
    (a === 169 && b === 254) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

function nicScore(name, ip) {
  const oct = parseIpv4(ip)
  let score = 0
  if (ip.startsWith('192.168.')) score += 40
  else if (oct && (oct[0] === 10 || (oct[0] === 172 && oct[1] >= 16 && oct[1] <= 31))) score += 25
  if (/wi-?fi|wlan|wireless/i.test(name)) score += 15
  if (/ethernet|以太网|en0|eth0/i.test(name)) score += 12
  return score
}

/** @param {Record<string, ReadonlyArray<NicEntry> | undefined>} interfaces @param {string} [preferredHost] */
export function selectLanInterface(interfaces, preferredHost) {
  const candidates = []
  for (const [name, list] of Object.entries(interfaces || {})) {
    if (!Array.isArray(list)) continue
    for (const info of list) {
      if ((info.family !== 'IPv4' && info.family !== 4) || !info.address) continue
      if (preferredHost && info.address === preferredHost) return { name, address: info.address, mac: info.mac || '' }
      const mac = (info.mac || '').trim().toLowerCase()
      if (info.internal || !mac || mac === '00:00:00:00:00:00') continue
      if (isVirtualAdapterName(name) || isFilteredIpv4(info.address)) continue
      candidates.push({ name, address: info.address, mac, score: nicScore(name, info.address) })
    }
  }
  if (candidates.length === 0) return null
  candidates.sort((a, b) => b.score - a.score || a.address.localeCompare(b.address))
  const { name, address, mac } = candidates[0]
  return { name, address, mac }
}

function portMatchesSpec(localPorts, targetPort) {
  if (!localPorts || localPorts === '*') return true
  for (const raw of String(localPorts).split(',')) {
    const part = raw.trim()
    if (!part) continue
    if (part === '*') return true
    if (part.includes('-')) {
      const [lo, hi] = part.split('-').map((n) => Number(n.trim()))
      if (Number.isInteger(lo) && Number.isInteger(hi) && targetPort >= lo && targetPort <= hi) return true
    } else if (Number(part) === targetPort) return true
  }
  return false
}

/**
 * Evaluates Windows `HNetCfg.FwPolicy2` inbound TCP rules; explicit Block overrides Allow.
 * Rules scoped to unrelated applications or services are ignored.
 * @param {Array<{ name?: string; enabled?: boolean; direction?: number; protocol?: number; profiles?: number; localPorts?: string; action?: number; applicationName?: string; serviceName?: string; localAppPackageId?: string }>} rules
 * @param {number} port
 * @param {number} [profileMask]
 * @param {{ firewallEnabled?: boolean; defaultInboundAction?: number }} [policy]
 * @returns {FirewallVerdict}
 */
export function evaluateFirewallRules(rules, port, profileMask = 2, policy = {}) {
  const matching = []
  for (const r of rules || []) {
    if (r.enabled === false) continue
    if (r.direction !== undefined && r.direction !== 1) continue
    if (r.protocol !== undefined && r.protocol !== 6 && r.protocol !== 256) continue
    if (r.profiles !== undefined && (r.profiles & profileMask) === 0) continue
    if (r.serviceName && r.serviceName !== '*') continue
    if (r.localAppPackageId && r.localAppPackageId !== '*') continue
    if (r.name && r.name.startsWith('@{')) continue
    const appScoped = Boolean(r.applicationName && r.applicationName !== '*')
    if (appScoped && !DSH_APP_RE.test(r.applicationName.trim())) continue
    if (!portMatchesSpec(r.localPorts, port)) continue
    if (r.action === 1 && !appScoped && (!r.localPorts || r.localPorts === '*')) continue
    matching.push(r)
  }
  const blockRule = matching.find((r) => r.action === 0)
  if (blockRule) return { allowed: false, reason: 'explicit_block', blockedByRule: blockRule.name || 'unnamed-block-rule' }
  if (policy.firewallEnabled === false) return { allowed: true, reason: 'firewall_disabled' }
  const allowRule = matching.find((r) => r.action === 1)
  if (allowRule) return { allowed: true, reason: 'explicit_allow', matchedRule: allowRule.name || 'unnamed-allow-rule' }
  if (policy.defaultInboundAction === 1) return { allowed: true, reason: 'default_allow' }
  return { allowed: false, reason: 'no_allow_rule' }
}

/** @param {number} port */
export const buildFirewallAllowCommand = (port) =>
  `New-NetFirewallRule -DisplayName "Workbench DSH Mobile Web (TCP ${port})" ` +
  `-Direction Inbound -Protocol TCP -LocalPort ${port} -Profile Private -RemoteAddress LocalSubnet -Action Allow`

/** @param {string} cmdContent @param {string} cmdDir */
export function parseDshCmdShim(cmdContent, cmdDir) {
  const expand = (raw) => resolve(raw.replace(/%~dp0/gi, `${cmdDir.replace(/[\\/]+$/, '')}\\`))
  const env = /ELECTRON_RUN_AS_NODE=1/i.test(cmdContent) ? { ELECTRON_RUN_AS_NODE: '1' } : undefined
  const mExpose = cmdContent.match(/"([^"]+\.exe)"\s+--expose-internals\s+"([^"]+\.js)"/i)
  if (mExpose?.[1] && mExpose[2]) return { command: expand(mExpose[1]), argsPrefix: ['--expose-internals', expand(mExpose[2])], env }
  const mPlain = cmdContent.match(/"([^"]+\.exe)"\s+"([^"]+\.js)"/i)
  if (mPlain?.[1] && mPlain[2]) return { command: expand(mPlain[1]), argsPrefix: [expand(mPlain[2])], env }
  throw new Error('DSH_SHIM_PARSE_FAILED: unable to locate executable in dsh.cmd')
}

function resolveDshCli() {
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean)
  const names = process.platform === 'win32' ? ['dsh.cmd', 'dsh.bat', 'dsh'] : ['dsh']
  for (const dir of dirs) {
    for (const file of names) {
      const full = resolve(dir, file)
      if (!existsSync(full)) continue
      return process.platform === 'win32' && /\.(cmd|bat)$/i.test(file)
        ? parseDshCmdShim(readFileSync(full, 'utf8'), dirname(full))
        : { command: full, argsPrefix: [] }
    }
  }
  throw new Error('DSH_CLI_NOT_FOUND: could not locate dsh executable on PATH')
}

const execFileUtf8 = (file, args, timeout = 4000) =>
  new Promise((ok, fail) => {
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) =>
      err ? fail(Object.assign(err, { stdout, stderr })) : ok({ stdout: String(stdout), stderr: String(stderr) }),
    )
  })

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') }
}

const isTcpPortOpen = (host, port, ms = 250) =>
  new Promise((done) => {
    const s = createConnection({ host, port })
    let fin = false
    const end = (open) => { if (!fin) { fin = true; s.destroy(); done(open) } }
    s.setTimeout(ms, () => end(false))
    s.once('connect', () => end(true))
    s.once('error', () => end(false))
  })

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/**
 * Pure in-memory loopback HTTP QR server (`127.0.0.1:0/qr/<128-bit>`).
 * Strict Host header, `Cache-Control: no-store`, nonce CSP, 120s TTL, zero disk writes.
 * @param {{ targetUrl: string; ttlMs?: number; onDestroy?: (reason: string) => void }} opts
 */
export async function createMemoryQrServer(opts) {
  const token = randomBytes(16).toString('hex')
  const nonce = randomBytes(16).toString('base64')
  const ttlMs = Math.max(100, Math.min(300_000, Math.floor(opts.ttlMs ?? 120_000)))
  const matrix = encodeQrMatrix(opts.targetUrl)
  let currentUrl = /** @type {string | null} */ (opts.targetUrl)
  let svgMarkup = /** @type {string | null} */ (renderQrSvg(matrix, { quietZone: 4, moduleSize: 6 }))
  let pngBuf = /** @type {Buffer | null} */ (renderQrPng(matrix, { quietZone: 4, scale: 6 }))
  let destroyed = false
  let ttlTimer = null
  const csp =
    `default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; ` +
    `script-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`
  const sendHead = (res, status, ct) =>
    res.writeHead(status, {
      'Content-Type': ct,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': csp,
    })

  const server = createServer((req, res) => {
    const remote = req.socket?.remoteAddress || ''
    const loopback = remote === '127.0.0.1' || remote === '::ffff:127.0.0.1' || remote === '::1'
    if (!LOOPBACK_HOST_RE.test(String(req.headers.host || '')) || !loopback) {
      sendHead(res, 403, 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: false, code: 'ACCESS_DENIED', message: 'Loopback Host header required' }))
      return
    }
    if (destroyed || !currentUrl || !svgMarkup || !pngBuf) {
      sendHead(res, 410, 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: false, code: 'QR_DESTROYED', message: 'QR code destroyed' }))
      return
    }
    const reqPath = (req.url || '/').split('?')[0]
    if (req.method === 'GET' && reqPath === `/qr/${token}`) {
      const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Workbench Mobile QR</title><style>body{font-family:system-ui,sans-serif;max-width:460px;margin:24px auto;padding:16px;color:#111;background:#fafafa}main{background:#fff;border:1px solid #e5e7eb;border-radius:10px;padding:20px;text-align:center}.qr svg{max-width:280px;height:auto;border:1px solid #e5e7eb}textarea{width:100%;height:56px;font-family:monospace;font-size:12px;margin:12px 0;padding:8px;box-sizing:border-box}.row{display:flex;gap:8px;justify-content:center}button{padding:8px 14px;border-radius:6px;border:1px solid #d1d5db;background:#fff;cursor:pointer}button.danger{background:#dc2626;color:#fff;border-color:#dc2626}.hint{font-size:12px;color:#6b7280;margin-top:10px}</style></head><body><main><h2>手机扫码接入工作台</h2><div class="qr">${svgMarkup}</div><textarea id="urlBox" readonly>${escapeHtml(currentUrl)}</textarea><div class="row"><button type="button" id="copyBtn">复制链接</button><button type="button" class="danger" id="destroyBtn">立即销毁二维码</button></div><p class="hint" id="status">二维码仅存内存，${Math.ceil(ttlMs / 1000)} 秒后自动销毁。</p></main><script nonce="${nonce}">const box=document.getElementById('urlBox'),st=document.getElementById('status');document.getElementById('copyBtn').addEventListener('click',async()=>{try{if(navigator.clipboard&&window.isSecureContext){await navigator.clipboard.writeText(box.value)}else{box.focus();box.select();document.execCommand('copy')}st.textContent='链接已复制'}catch{box.focus();box.select();document.execCommand('copy');st.textContent='请手动复制选中链接'}});document.getElementById('destroyBtn').addEventListener('click',async()=>{await fetch('/qr/${token}/destroy',{method:'POST'});document.body.innerHTML='<main><h2>二维码已立即销毁</h2></main>'});</script></body></html>`
      sendHead(res, 200, 'text/html; charset=utf-8')
      res.end(html)
      return
    }
    if (req.method === 'GET' && reqPath === `/qr/${token}/qr.png`) { sendHead(res, 200, 'image/png'); res.end(pngBuf); return }
    if (req.method === 'POST' && reqPath === `/qr/${token}/destroy`) {
      sendHead(res, 200, 'application/json; charset=utf-8')
      res.end(JSON.stringify({ ok: true, destroyed: true }))
      void destroy('manual')
      return
    }
    sendHead(res, 404, 'application/json; charset=utf-8')
    res.end(JSON.stringify({ ok: false, code: 'NOT_FOUND', message: 'Not found' }))
  })

  const destroy = async (reason = 'manual') => {
    if (destroyed) return
    destroyed = true
    currentUrl = svgMarkup = pngBuf = null
    if (ttlTimer) { clearTimeout(ttlTimer); ttlTimer = null }
    opts.onDestroy?.(reason)
    await new Promise((done) => { server.closeAllConnections?.(); server.close(() => done()) })
  }

  await new Promise((ok, fail) => {
    server.once('error', fail)
    server.listen(0, '127.0.0.1', () => { server.off('error', fail); ok() })
  })
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  ttlTimer = setTimeout(() => { void destroy('ttl_expired') }, ttlMs)
  ttlTimer.unref?.()
  return {
    port, token,
    url: `http://127.0.0.1:${port}/qr/${token}`,
    pngUrl: `http://127.0.0.1:${port}/qr/${token}/qr.png`,
    destroyUrl: `http://127.0.0.1:${port}/qr/${token}/destroy`,
    isDestroyed: () => destroyed,
    destroy,
  }
}

/** Creates default OS-backed `PlatformOps` (DI-friendly for Windows & Linux CI tests). @returns {PlatformOps} */
export function createDefaultPlatformOps() {
  return {
    listNetworkInterfaces: () => networkInterfaces(),
    async queryNicProfile(ip) {
      if (process.platform !== 'win32') return { category: 'Private', interfaceAlias: 'posix' }
      if (!parseIpv4(ip)) return { category: 'Unknown' }
      const ps = [
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
        `$ip = Get-NetIPAddress -IPAddress '${ip}' -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1;`,
        `if (-not $ip) { '{"category":"Unknown"}'; exit 0 }`,
        '$p = Get-NetConnectionProfile -InterfaceIndex $ip.InterfaceIndex -ErrorAction SilentlyContinue | Select-Object -First 1;',
        `if (-not $p) { '{"category":"Unknown"}'; exit 0 }`,
        '[PSCustomObject]@{interfaceAlias=$p.InterfaceAlias;interfaceIndex=$p.InterfaceIndex;category=[string]$p.NetworkCategory} | ConvertTo-Json -Compress',
      ].join(' ')
      try {
        const { stdout } = await execFileUtf8('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 4000)
        const parsed = JSON.parse(stdout.trim() || '{}')
        return { category: parsed.category || 'Unknown', interfaceAlias: parsed.interfaceAlias, interfaceIndex: parsed.interfaceIndex }
      } catch { return { category: 'Unknown' } }
    },
    async queryFirewallRules(port, profile = 'Private') {
      if (process.platform !== 'win32') return { allowed: true, reason: 'non_windows' }
      const mask = profile === 'DomainAuthenticated' ? 1 : profile === 'Public' ? 4 : 2
      const ps = [
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);',
        `$fw = New-Object -ComObject HNetCfg.FwPolicy2; $mask = ${mask};`,
        '$enabled = [bool]$fw.FirewallEnabled($mask); $defIn = [int]$fw.DefaultInboundAction($mask); $rules = @();',
        'foreach ($r in $fw.Rules) {',
        '  if (-not $r.Enabled -or $r.Direction -ne 1 -or ($r.Protocol -ne 6 -and $r.Protocol -ne 256) -or (($r.Profiles -band $mask) -eq 0)) { continue }',
        '  $rules += [PSCustomObject]@{name=[string]$r.Name;action=[int]$r.Action;direction=[int]$r.Direction;enabled=[bool]$r.Enabled;protocol=[int]$r.Protocol;profiles=[int]$r.Profiles;localPorts=[string]$r.LocalPorts;applicationName=[string]$r.ApplicationName;serviceName=[string]$r.ServiceName;localAppPackageId=[string]$r.LocalAppPackageId}',
        '}',
        '[PSCustomObject]@{firewallEnabled=$enabled;defaultInboundAction=$defIn;rules=$rules} | ConvertTo-Json -Compress -Depth 4',
      ].join(' ')
      try {
        const { stdout } = await execFileUtf8('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], 6000)
        const data = JSON.parse(stdout.trim() || '{}')
        const rules = Array.isArray(data.rules) ? data.rules : data.rules ? [data.rules] : []
        const verdict = evaluateFirewallRules(rules, port, mask, { firewallEnabled: data.firewallEnabled, defaultInboundAction: data.defaultInboundAction })
        return { ...verdict, firewallEnabled: data.firewallEnabled, ruleCount: rules.length }
      } catch (err) { return { allowed: false, reason: 'query_failed', error: String(err?.message || err) } }
    },
    async detectConflictingDsh({ dshHome, port, host }) {
      const rtPath = join(dshHome, 'task-board', 'runtime.json')
      if (existsSync(rtPath)) {
        try {
          const rt = JSON.parse(readFileSync(rtPath, 'utf8'))
          if (typeof rt.pid === 'number' && isPidAlive(rt.pid)) {
            return { hasConflict: true, code: 'DSH_INSTANCE_CONFLICT', message: `Active DSH runtime.json found (pid=${rt.pid})`, pid: rt.pid }
          }
        } catch {}
      }
      if (process.platform === 'win32') {
        try {
          const { stdout } = await execFileUtf8('tasklist', ['/FI', 'IMAGENAME eq DeepSeek Harness.exe', '/FO', 'CSV', '/NH'], 2500)
          if (/DeepSeek Harness\.exe/i.test(stdout)) {
            return { hasConflict: true, code: 'DSH_INSTANCE_CONFLICT', message: 'DeepSeek Harness.exe is running; quit it before LAN quickstart' }
          }
        } catch {}
      }
      if (await isTcpPortOpen('127.0.0.1', port) || (host && host !== '127.0.0.1' && await isTcpPortOpen(host, port))) {
        return { hasConflict: true, code: 'PORT_IN_USE', message: `TCP port ${port} is already in use` }
      }
      return { hasConflict: false }
    },
    spawnDsh({ host, port, tailscaleServe, dshHome }) {
      const spec = resolveDshCli()
      const webArgs = tailscaleServe
        ? ['web', '--host', '127.0.0.1', '--port', String(port), '--no-open', '--trusted-host', tailscaleServe, '--public-url', `https://${tailscaleServe}/`]
        : ['web', '--host', host, '--port', String(port), '--no-open']
      const child = spawn(spec.command, [...spec.argsPrefix, ...webArgs], {
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
        env: { ...process.env, ...(spec.env || {}), ...(dshHome ? { DSH_HOME: dshHome } : {}) },
      })
      return { child, args: webArgs }
    },
    async killProcessTree(pid) {
      if (!pid || pid <= 0) return
      if (process.platform === 'win32') { await execFileUtf8('taskkill', ['/PID', String(pid), '/T', '/F'], 3000).catch(() => {}); return }
      try { process.kill(-pid, 'SIGTERM') } catch { try { process.kill(pid, 'SIGTERM') } catch {} }
    },
    killProcessTreeSync(pid) {
      if (!pid || pid <= 0) return
      if (process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000 }); return }
      try { process.kill(-pid, 'SIGKILL') } catch { try { process.kill(pid, 'SIGKILL') } catch {} }
    },
    openBrowser(url) {
      if (process.platform === 'win32') execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], { windowsHide: true }, () => {})
      else execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => {})
    },
    async getUserSid() {
      if (process.platform !== 'win32') return String(process.getuid?.() ?? '')
      try {
        const { stdout } = await execFileUtf8('whoami', ['/user', '/fo', 'csv', '/nh'], 3000)
        return stdout.match(/S-\d+-\d+(?:-\d+)+/)?.[0] ?? null
      } catch { return null }
    },
  }
}

/** @param {string[]} argv */
export function parseCliArgs(argv) {
  const opts = {
    port: 3080, host: undefined, forcePublicLan: false, tailscaleServe: undefined,
    diagnose: false, noBrowser: false, qrTtlMs: 120_000,
    dshHome: process.env.DSH_HOME || join(homedir(), '.dsh'), help: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--port' && argv[i + 1]) opts.port = Number(argv[++i])
    else if (arg === '--host' && argv[i + 1]) opts.host = argv[++i]
    else if (arg === '--force-public-lan') opts.forcePublicLan = true
    else if (arg === '--tailscale-serve' && argv[i + 1]) opts.tailscaleServe = argv[++i]
    else if (arg === '--diagnose') opts.diagnose = true
    else if (arg === '--no-browser') opts.noBrowser = true
    else if (arg === '--qr-ttl-ms' && argv[i + 1]) opts.qrTtlMs = Number(argv[++i])
    else if (arg === '--dsh-home' && argv[i + 1]) opts.dshHome = argv[++i]
    else if (arg === '-h' || arg === '--help') opts.help = true
  }
  return opts
}

function unlinkOwnedRuntimeJsonSync(rtPath, expectedPid) {
  if (!existsSync(rtPath)) return
  try {
    const parsed = JSON.parse(readFileSync(rtPath, 'utf8'))
    if (!expectedPid || parsed.pid === expectedPid) unlinkSync(rtPath)
  } catch {}
}

/** @param {string} line @param {number} port */
function matchReadyUrlInLine(line, port) {
  const portStr = String(port)
  const portToken = `:${portStr}`
  for (const m of line.matchAll(READY_URL_RE)) {
    const candidate = m[0].replace(/[),.;]+$/, '')
    if (!candidate.includes(portToken)) continue
    try {
      const parsed = new URL(candidate)
      const effectivePort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
      if (effectivePort === portStr) return candidate
    } catch {}
  }
  return null
}

/** @param {ReturnType<typeof parseCliArgs>} opts @param {PlatformOps} [ops] */
export async function startMobileWeb(opts, ops = createDefaultPlatformOps()) {
  if (!Number.isInteger(opts.port) || opts.port < 1 || opts.port > 65535) {
    throw Object.assign(new Error(`Invalid --port value: ${opts.port}`), { code: 'INVALID_PORT' })
  }
  if (opts.tailscaleServe && !MAGIC_DNS_RE.test(opts.tailscaleServe)) {
    throw Object.assign(new Error(`Invalid --tailscale-serve hostname: ${opts.tailscaleServe}`), { code: 'INVALID_HOSTNAME' })
  }
  let selectedNic = null
  let profile = { category: 'Private' }
  if (!opts.tailscaleServe) {
    selectedNic = selectLanInterface(ops.listNetworkInterfaces(), opts.host)
    if (!selectedNic) throw Object.assign(new Error('NO_LAN_INTERFACE: no eligible IPv4 LAN interface'), { code: 'NO_LAN_INTERFACE' })
    profile = await ops.queryNicProfile(selectedNic.address, selectedNic.name)
    if (profile.category === 'Public' && !opts.forcePublicLan) {
      const idxHint = profile.interfaceIndex ? `-InterfaceIndex ${profile.interfaceIndex}` : `-InterfaceAlias "${selectedNic.name}"`
      throw Object.assign(
        new Error(`FIREWALL_BLOCKED: NIC "${selectedNic.name}" (${selectedNic.address}) is Public. Run: Set-NetConnectionProfile ${idxHint} -NetworkCategory Private (or pass --force-public-lan).`),
        { code: 'FIREWALL_BLOCKED', category: 'Public', nic: selectedNic },
      )
    }
  }
  const conflict = await ops.detectConflictingDsh({ dshHome: opts.dshHome, port: opts.port, host: opts.tailscaleServe ? '127.0.0.1' : selectedNic?.address })
  if (conflict.hasConflict) throw Object.assign(new Error(`${conflict.code}: ${conflict.message}`), { code: conflict.code, details: conflict })

  const firewallPromise = opts.tailscaleServe
    ? Promise.resolve({ allowed: true, reason: 'tailscale_loopback' })
    : ops.queryFirewallRules(opts.port, profile.category || 'Private')
  const bindHost = opts.tailscaleServe ? '127.0.0.1' : selectedNic.address
  const { child, args } = ops.spawnDsh({ host: bindHost, port: opts.port, tailscaleServe: opts.tailscaleServe, dshHome: opts.dshHome })

  const readyUrl = await new Promise((resolveUrl, rejectUrl) => {
    let settled = false
    let recentLog = ''
    let stdoutPending = ''
    let stderrPending = ''
    const fallbackUrl = opts.tailscaleServe ? `https://${opts.tailscaleServe}/` : `http://${bindHost}:${opts.port}/`
    const cleanup = () => {
      clearTimeout(timer)
      child.stdout?.off?.('data', onStdout)
      child.stderr?.off?.('data', onStderr)
    }
    const finish = (url) => {
      if (settled) return
      settled = true
      cleanup()
      resolveUrl(url)
    }
    const timer = setTimeout(() => {
      const pendingMatch =
        matchReadyUrlInLine(stdoutPending, opts.port) || matchReadyUrlInLine(stderrPending, opts.port)
      finish(pendingMatch || fallbackUrl)
    }, 10_000)
    timer.unref?.()
    const handleChunk = (stream, chunk) => {
      if (settled) return
      const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
      recentLog = (recentLog + text).slice(-8192)
      const combined = (stream === 'stdout' ? stdoutPending : stderrPending) + text
      const lines = combined.split(/\r?\n/)
      const remainder = (lines.pop() ?? '').slice(-8192)
      if (stream === 'stdout') stdoutPending = remainder
      else stderrPending = remainder
      for (const line of lines) {
        const matched = matchReadyUrlInLine(line, opts.port)
        if (matched) { finish(matched); return }
      }
    }
    const onStdout = (chunk) => handleChunk('stdout', chunk)
    const onStderr = (chunk) => handleChunk('stderr', chunk)
    child.stdout?.on('data', onStdout)
    child.stderr?.on('data', onStderr)
    child.once('exit', (code) => {
      if (!settled) {
        settled = true
        cleanup()
        rejectUrl(Object.assign(new Error(`DSH_EXITED_EARLY (code=${code}): ${recentLog.trim()}`), { code: 'DSH_EXITED_EARLY' }))
      }
    })
  })

  const targetUrl = opts.tailscaleServe ? `https://${opts.tailscaleServe}/` : readyUrl
  const qrServer = await createMemoryQrServer({ targetUrl, ttlMs: opts.qrTtlMs })
  const firewall = await firewallPromise
  const rtPath = join(opts.dshHome, 'task-board', 'runtime.json')
  return {
    selectedNic, profile, firewall, targetUrl, qrServer, child, args,
    firewallHint: firewall.allowed ? null : buildFirewallAllowCommand(opts.port),
    teardownAsync: async () => { await qrServer.destroy('shutdown'); await ops.killProcessTree(child.pid); unlinkOwnedRuntimeJsonSync(rtPath, child.pid) },
    teardownSighupSync: () => { void qrServer.destroy('sighup'); ops.killProcessTreeSync(child.pid); unlinkOwnedRuntimeJsonSync(rtPath, child.pid) },
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  if (opts.help) {
    console.log('Usage: node scripts/start-mobile-web.mjs [--port 3080] [--host <ip>] [--force-public-lan] [--tailscale-serve <magicdns>] [--no-browser] [--diagnose]')
    return
  }
  if (opts.diagnose) {
    const { runDoctor, formatDoctorTable } = await import('./doctor.mjs')
    const report = await runDoctor({ port: opts.port, dshHome: opts.dshHome })
    console.log(formatDoctorTable(report))
    process.exitCode = report.ok ? 0 : 1
    return
  }
  const ops = createDefaultPlatformOps()
  const session = await startMobileWeb(opts, ops)
  console.log(`\nWorkbench LAN Mobile URL: ${session.targetUrl}\nIn-memory QR page (120s TTL): ${session.qrServer.url}\n`)
  console.log(renderTerminalQr(encodeQrMatrix(session.targetUrl), { quietZone: 2 }))
  if (session.firewallHint) console.warn(`\n[WARNING] Inbound firewall may block phone access (run in admin PowerShell):\n  ${session.firewallHint}\n`)
  if (!opts.noBrowser) ops.openBrowser(session.qrServer.url)
  let stopping = false
  const onStop = () => { if (!stopping) { stopping = true; void session.teardownAsync().finally(() => process.exit(0)) } }
  process.once('SIGINT', onStop)
  process.once('SIGTERM', onStop)
  process.once('SIGHUP', () => { session.teardownSighupSync(); process.exit(0) })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`[start-mobile-web] ${err?.message || err}`); process.exit(1) })
}
