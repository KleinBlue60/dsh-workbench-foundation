#!/usr/bin/env node
/**
 * R0-B Fast Read-Only Diagnostics Tool (`scripts/doctor.mjs`).
 * Redacted `< 10s` triage: DSH runtime, port 3080, LAN NIC, Windows firewall,
 * read-only `board.sqlite` (schema/quick_check/WAL/backup API), USB ADB/HyperOS, iroh native addon.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { buildFirewallAllowCommand, createDefaultPlatformOps, selectLanInterface } from './start-mobile-web.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WIRELESS_OR_EMU_RE = /:|_adb-tls-connect|_adb\._tcp|^emulator-/i

const execShort = (cmd, args, timeout = 3000) =>
  new Promise((done) => {
    execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) =>
      done({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || ''), error: err?.message }),
    )
  })

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true } catch (err) { return Boolean(err && typeof err === 'object' && 'code' in err && err.code === 'EPERM') }
}

const probePort = (host, port, ms = 250) =>
  new Promise((done) => {
    const s = createConnection({ host, port })
    let fin = false
    const end = (open) => { if (!fin) { fin = true; s.destroy(); done(open) } }
    s.setTimeout(ms, () => end(false))
    s.once('connect', () => end(true))
    s.once('error', () => end(false))
  })

function checkRuntimeJson(dshHome) {
  const rtPath = join(dshHome, 'task-board', 'runtime.json')
  if (!existsSync(rtPath)) return { id: 'dsh_runtime', status: 'warn', summary: 'runtime.json not found (DSH not running)' }
  try {
    const raw = JSON.parse(readFileSync(rtPath, 'utf8'))
    const alive = typeof raw.pid === 'number' && isPidAlive(raw.pid)
    return {
      id: 'dsh_runtime',
      status: alive ? 'pass' : 'warn',
      summary: alive ? `DSH runtime active (pid=${raw.pid}, port=${raw.port})` : `Stale runtime.json (pid=${raw.pid} not alive)`,
      details: { pid: raw.pid, alive, host: raw.host, port: raw.port, apiPrefix: raw.apiPrefix, tokenPresent: typeof raw.agentToken === 'string' && raw.agentToken.length >= 16 },
    }
  } catch (err) {
    return { id: 'dsh_runtime', status: 'fail', summary: `Unreadable runtime.json: ${err?.message || err}` }
  }
}

async function checkPortOwner(port) {
  if (!(await probePort('127.0.0.1', port))) {
    return { id: 'port_owner', status: 'pass', summary: `Port ${port} is free on 127.0.0.1`, details: { port, listening: false } }
  }
  let ownerPid = null
  if (process.platform === 'win32') {
    const res = await execShort('netstat', ['-ano', '-p', 'TCP'], 2500)
    const m = res.stdout.match(new RegExp(`:${port}\\s+\\S+\\s+LISTENING\\s+(\\d+)`, 'i'))
    if (m) ownerPid = Number(m[1])
  }
  return {
    id: 'port_owner',
    status: 'warn',
    summary: ownerPid ? `Port ${port} listening (pid=${ownerPid})` : `Port ${port} is listening`,
    details: { port, listening: true, ownerPid },
  }
}

function checkBoardSqliteReadOnly(dshHome) {
  const dbPath = join(dshHome, 'task-board', 'board.sqlite')
  if (!existsSync(dbPath)) {
    return { id: 'board_sqlite', status: 'skip', summary: 'board.sqlite not found under this DSH_HOME', details: { exists: false, backupApiAvailable: typeof sqliteBackup === 'function' } }
  }
  const walBytes = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0
  let db = null
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
    const hasMig = Boolean(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get())
    const schemaVersion = hasMig ? Number(db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get()?.v ?? 0) : 0
    const quickCheck = String(db.prepare('PRAGMA quick_check;').get()?.quick_check ?? 'unknown')
    return {
      id: 'board_sqlite',
      status: quickCheck === 'ok' ? 'pass' : 'fail',
      summary: `schema v${schemaVersion}, quick_check=${quickCheck}, wal=${walBytes}B`,
      details: { exists: true, schemaVersion, quickCheck, walBytes, backupApiAvailable: typeof sqliteBackup === 'function' },
    }
  } catch (err) {
    return { id: 'board_sqlite', status: 'fail', summary: `Read-only inspect failed: ${err?.message || err}` }
  } finally {
    try { db?.close() } catch {}
  }
}

async function checkUsbAdb() {
  const res = await execShort('adb', ['devices', '-l'], 3000)
  if (!res.ok) return { id: 'usb_adb', status: 'skip', summary: 'adb CLI not available on PATH' }
  const devices = res.stdout.split(/\r?\n/).slice(1).map((l) => l.trim()).filter(Boolean).map((line) => {
    const [serial, state, ...rest] = line.split(/\s+/)
    return { serial, state, wirelessOrEmulator: WIRELESS_OR_EMU_RE.test(serial), meta: rest.join(' ') }
  })
  const usbOnline = devices.filter((d) => d.state === 'device' && !d.wirelessOrEmulator)
  const wireless = devices.filter((d) => d.wirelessOrEmulator)
  const isXiaomi = devices.some((d) => /xiaomi|redmi|poco|2304fpn6dc|miui|hyperos/i.test(d.meta))
  return {
    id: 'usb_adb',
    status: wireless.length > 0 ? 'warn' : 'pass',
    summary: `USB online: ${usbOnline.length}, wireless/emulator: ${wireless.length}`,
    details: { devices, hyperOsDetected: isXiaomi },
    hint: usbOnline.length > 0 || isXiaomi ? 'HyperOS/MIUI requires enabling "USB debugging (Security settings)" for input injection.' : undefined,
  }
}

function checkIrohNativeAddon() {
  const fileName = `workbench-transport-iroh.${process.platform}-${process.arch}.node`
  const addonPath = resolve(ROOT, 'packages', 'transport-iroh', 'dist', fileName)
  if (!existsSync(addonPath)) return { id: 'iroh_native', status: 'warn', summary: `Native addon not built (${fileName})`, details: { exists: false, fileName } }
  try {
    const mod = createRequire(import.meta.url)(addonPath)
    const ok = Boolean(mod && typeof mod.NativeIrohServer === 'function')
    return { id: 'iroh_native', status: ok ? 'pass' : 'fail', summary: ok ? `Loaded ${fileName}` : 'Addon missing NativeIrohServer', details: { exists: true, loaded: ok, fileName } }
  } catch (err) {
    return { id: 'iroh_native', status: 'fail', summary: `Addon load failed: ${err?.message || err}` }
  }
}

/**
 * Runs all read-only diagnostic checks and returns a redacted report.
 * @param {{ port?: number; dshHome?: string; platformOps?: Pick<import('./start-mobile-web.mjs').PlatformOps, 'listNetworkInterfaces' | 'queryNicProfile' | 'queryFirewallRules'> }} [opts]
 */
export async function runDoctor(opts = {}) {
  const started = Date.now()
  const port = Number.isInteger(opts.port) ? opts.port : 3080
  const dshHome = opts.dshHome || process.env.DSH_HOME || join(homedir(), '.dsh')
  const ops = opts.platformOps || createDefaultPlatformOps()
  const nic = selectLanInterface(ops.listNetworkInterfaces())
  const [portCheck, nicProfile, fw, adbCheck] = await Promise.all([
    checkPortOwner(port),
    nic ? ops.queryNicProfile(nic.address, nic.name) : Promise.resolve({ category: 'Unknown' }),
    ops.queryFirewallRules(port, 'Private'),
    checkUsbAdb(),
  ])
  const nicCheck = nic
    ? {
        id: 'lan_nic',
        status: nicProfile.category === 'Public' ? 'warn' : 'pass',
        summary: `${nic.name} (${nic.address}, profile=${nicProfile.category})`,
        details: { ...nic, profile: nicProfile.category },
        hint: nicProfile.category === 'Public' ? 'Switch NIC profile to Private before LAN sharing.' : undefined,
      }
    : { id: 'lan_nic', status: 'warn', summary: 'No eligible non-virtual IPv4 LAN interface found' }
  const firewallCheck = {
    id: 'windows_firewall',
    status: fw.reason === 'non_windows' ? 'skip' : fw.allowed ? 'pass' : 'warn',
    summary: fw.reason === 'non_windows' ? 'Skipped on non-Windows host' : fw.allowed ? `Inbound TCP ${port} allowed (${fw.reason})` : `Inbound TCP ${port} not allowed (${fw.reason})`,
    details: fw,
    hint: !fw.allowed && fw.reason !== 'non_windows' ? buildFirewallAllowCommand(port) : undefined,
  }
  const checks = [checkRuntimeJson(dshHome), portCheck, nicCheck, firewallCheck, checkBoardSqliteReadOnly(dshHome), adbCheck, checkIrohNativeAddon()]
  return {
    ok: checks.every((c) => c.status !== 'fail'),
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    platform: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    checks,
  }
}

/** @param {Awaited<ReturnType<typeof runDoctor>>} report */
export function formatDoctorTable(report) {
  const rows = [`Workbench Doctor (${report.platform}, Node ${report.nodeVersion}, ${report.durationMs}ms)`]
  for (const c of report.checks) {
    rows.push(`  [${c.status.toUpperCase().padEnd(4)}] ${c.id.padEnd(18)} ${c.summary}`)
    if (c.hint) rows.push(`         hint: ${c.hint}`)
  }
  return rows.join('\n')
}

async function main() {
  const argv = process.argv.slice(2)
  const asJson = argv.includes('--json')
  let port = 3080
  let dshHome = process.env.DSH_HOME || join(homedir(), '.dsh')
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--port' && argv[i + 1]) port = Number(argv[++i])
    else if (argv[i] === '--dsh-home' && argv[i + 1]) dshHome = argv[++i]
  }
  const report = await runDoctor({ port, dshHome })
  console.log(asJson ? JSON.stringify(report, null, 2) : formatDoctorTable(report))
  if (!report.ok) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => { console.error(`[doctor] ${err?.message || err}`); process.exit(1) })
}
