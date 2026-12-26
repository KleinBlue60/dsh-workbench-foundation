#!/usr/bin/env node
/**
 * Tier 4 Isolated Shadow E2E Harness (`scripts/e2e/shadow-dsh-e2e.mjs`).
 *
 * Uses an isolated temp `DSH_HOME` to verify:
 * 1. In-memory QR server Host validation, CSP, no-store, SVG/PNG, manual destroy & TTL auto-destroy
 * 2. `doctor.mjs` read-only SQLite triage and zero secret-token leakage
 * 3. Real `~/.dsh/task-board/board.sqlite` SHA-256 byte-for-byte non-modification
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { runDoctor } from '../doctor.mjs'
import { createMemoryQrServer } from '../start-mobile-web.mjs'

function sha256IfExists(filePath) {
  if (!existsSync(filePath)) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

function rawHttp(port, path, method = 'GET', headers = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, method, headers },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          resolvePromise({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    req.on('error', rejectPromise)
    req.end()
  })
}

async function verifyQrServerFlow() {
  const targetUrl = 'http://192.168.1.50:3080/'
  const qr = await createMemoryQrServer({ targetUrl, ttlMs: 30_000 })
  try {
    // 1. Reject spoofed Host header (DNS rebinding guard)
    const badHost = await rawHttp(qr.port, `/qr/${qr.token}`, 'GET', { Host: 'evil.example:3080' })
    assert.equal(badHost.status, 403, 'Expected 403 on non-loopback Host header')

    // 2. Valid Host returns HTML with SVG QR, strict CSP, no-store, and textarea copy fallback
    const okHtml = await rawHttp(qr.port, `/qr/${qr.token}`, 'GET', { Host: `127.0.0.1:${qr.port}` })
    assert.equal(okHtml.status, 200)
    assert.equal(okHtml.headers['cache-control'], 'no-store')
    assert.match(String(okHtml.headers['content-security-policy'] || ''), /default-src 'none'/)
    const htmlText = okHtml.body.toString('utf8')
    assert.ok(htmlText.includes('<svg '), 'Expected inline SVG QR')
    assert.ok(htmlText.includes("execCommand('copy')"), 'Expected non-Secure-Context copy fallback')

    // 3. Valid PNG endpoint starts with PNG signature
    const okPng = await rawHttp(qr.port, `/qr/${qr.token}/qr.png`, 'GET', { Host: `127.0.0.1:${qr.port}` })
    assert.equal(okPng.status, 200)
    assert.equal(okPng.body.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')

    // 4. Unknown token returns 404
    const notFound = await rawHttp(qr.port, '/qr/00000000000000000000000000000000', 'GET', {
      Host: `127.0.0.1:${qr.port}`,
    })
    assert.equal(notFound.status, 404)

    // 5. One-click destroy tears down server immediately
    const destroyed = await rawHttp(qr.port, `/qr/${qr.token}/destroy`, 'POST', {
      Host: `127.0.0.1:${qr.port}`,
    })
    assert.equal(destroyed.status, 200)
    assert.equal(qr.isDestroyed(), true)
  } finally {
    await qr.destroy('cleanup')
  }

  // 6. Short TTL auto-destroy verification
  let destroyReason = null
  const shortQr = await createMemoryQrServer({
    targetUrl,
    ttlMs: 120,
    onDestroy: (reason) => {
      destroyReason = reason
    },
  })
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(shortQr.isDestroyed(), true, 'QR server must auto-destroy on TTL expiry')
  assert.equal(destroyReason, 'ttl_expired')
}

async function verifyShadowDoctor(tempDshHome) {
  const tbDir = join(tempDshHome, 'task-board')
  mkdirSync(tbDir, { recursive: true })
  const sentinelToken = 'SHADOW_SENTINEL_TOKEN_NEVER_LEAK_9f8e7d6c5b4a'
  writeFileSync(
    join(tbDir, 'runtime.json'),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      host: '127.0.0.1',
      port: 3080,
      apiPrefix: '/api/task-board',
      agentToken: sentinelToken,
      dshHome: tempDshHome,
      startedAt: Date.now(),
    }),
    'utf8',
  )

  const dbPath = join(tbDir, 'board.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);')
    db.exec('INSERT INTO schema_migrations (version, applied_at) VALUES (5, 1700000000000);')
  } finally {
    db.close()
  }

  const report = await runDoctor({
    dshHome: tempDshHome,
    port: 3080,
    platformOps: {
      listNetworkInterfaces: () => ({
        Ethernet: [{ address: '192.168.10.22', family: 'IPv4', internal: false, mac: 'aa:bb:cc:dd:ee:ff' }],
      }),
      queryNicProfile: async () => ({ category: 'Private', interfaceAlias: 'Ethernet', interfaceIndex: 12 }),
      queryFirewallRules: async () => ({ allowed: true, reason: 'explicit_allow', matchedRule: 'ShadowAllow' }),
    },
  })

  const serialized = JSON.stringify(report)
  assert.ok(!serialized.includes(sentinelToken), 'Doctor report leaked agentToken!')
  assert.ok(report.durationMs < 10_000, `Doctor took too long: ${report.durationMs}ms`)
  const sqliteCheck = report.checks.find((c) => c.id === 'board_sqlite')
  assert.equal(sqliteCheck?.status, 'pass')
  assert.equal(sqliteCheck?.details?.schemaVersion, 5)
  assert.equal(sqliteCheck?.details?.quickCheck, 'ok')
  return report
}

export async function runShadowE2e() {
  const realDbPath = join(homedir(), '.dsh', 'task-board', 'board.sqlite')
  const beforeHash = sha256IfExists(realDbPath)
  const tempDshHome = mkdtempSync(join(tmpdir(), 'wb-shadow-e2e-'))
  try {
    await verifyQrServerFlow()
    const doctorReport = await verifyShadowDoctor(tempDshHome)
    const afterHash = sha256IfExists(realDbPath)
    assert.equal(afterHash, beforeHash, 'Real board.sqlite hash changed during shadow E2E!')
    return {
      ok: true,
      realDbUnchanged: true,
      doctorDurationMs: doctorReport.durationMs,
      checksRun: doctorReport.checks.length,
    }
  } finally {
    rmSync(tempDshHome, { recursive: true, force: true })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  runShadowE2e()
    .then((res) => {
      console.log(JSON.stringify(res, null, 2))
    })
    .catch((err) => {
      console.error(`[shadow-e2e] FAILED: ${err?.stack || err}`)
      process.exit(1)
    })
}
