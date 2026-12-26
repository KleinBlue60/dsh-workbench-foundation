#!/usr/bin/env node
/**
 * Tier 3 Reproducible Performance Gate (`scripts/bench/run-perf-gate.mjs`).
 *
 * Modular suite registry (`--suite=r0|all`, `--json`) so R1/R2/R3 suites plug in cleanly.
 * Never touches real `~/.dsh/task-board/board.sqlite`; all SQLite benches use isolated tmpdir.
 */

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { encodeQrMatrix, renderQrPng, renderQrSvg } from '../mobile-qr.mjs'

function percentile(sorted, p) {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Number(sorted[idx].toFixed(3))
}

function summarizeSamples(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  return {
    count: sorted.length,
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: Number((sorted[sorted.length - 1] ?? 0).toFixed(3)),
  }
}

function measureIterations(fn, warmup = 10, iterations = 100) {
  for (let i = 0; i < warmup; i++) fn(i)
  const samples = new Array(iterations)
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now()
    fn(i)
    samples[i] = performance.now() - t0
  }
  return summarizeSamples(samples)
}

function runR0StartupBench() {
  const isCi = process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true'
  const qrBudgetP99Ms = isCi ? 10 : 5
  const sqliteBudgetP99Ms = isCi ? 25 : 12

  const payload76 = 'http://192.168.1.108:3080/?code=0123456789abcdef0123456789abcdef0123456789ab'
  const payload550 = `workbench-iroh-ticket:${'A'.repeat(550 - 'workbench-iroh-ticket:'.length)}`

  const qr76 = measureIterations(() => {
    const m = encodeQrMatrix(payload76)
    renderQrSvg(m, { quietZone: 4 })
    renderQrPng(m, { quietZone: 4, scale: 2 })
  }, 15, 100)

  const qr550 = measureIterations(() => {
    const m = encodeQrMatrix(payload550)
    renderQrSvg(m, { quietZone: 4 })
    renderQrPng(m, { quietZone: 4, scale: 2 })
  }, 15, 100)

  // Isolated temp SQLite WAL + synchronous=FULL write latency benchmark
  const workDir = mkdtempSync(join(tmpdir(), 'wb-perf-r0-'))
  let sqliteWrite
  try {
    const db = new DatabaseSync(join(workDir, 'bench.sqlite'))
    try {
      db.exec('PRAGMA foreign_keys = ON;')
      db.exec('PRAGMA journal_mode = WAL;')
      db.exec('PRAGMA synchronous = FULL;')
      db.exec('PRAGMA temp_store = MEMORY;')
      if (process.platform === 'win32') db.exec('PRAGMA mmap_size = 0;')
      db.exec(
        'CREATE TABLE bench_events (id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;',
      )
      const insertStmt = db.prepare(
        'INSERT INTO bench_events (kind, payload, created_at) VALUES (?, ?, ?)',
      )
      sqliteWrite = measureIterations(
        (i) => {
          db.exec('BEGIN IMMEDIATE')
          try {
            insertStmt.run('task.updated', `{"seq":${i},"stage":"developing"}`, Date.now())
            db.exec('COMMIT')
          } catch (err) {
            db.exec('ROLLBACK')
            throw err
          }
        },
        10,
        100,
      )
    } finally {
      db.close()
    }
  } finally {
    rmSync(workDir, { recursive: true, force: true })
  }

  const metrics = [
    {
      id: 'qr_76b_svg_png',
      ...qr76,
      budgetP99Ms: qrBudgetP99Ms,
      passed: qr76.p99Ms <= qrBudgetP99Ms,
    },
    {
      id: 'qr_550b_svg_png',
      ...qr550,
      budgetP99Ms: qrBudgetP99Ms,
      passed: qr550.p99Ms <= qrBudgetP99Ms,
    },
    {
      id: 'sqlite_wal_full_write',
      ...sqliteWrite,
      budgetP99Ms: sqliteBudgetP99Ms,
      passed: sqliteWrite.p99Ms <= sqliteBudgetP99Ms,
    },
  ]

  return {
    suite: 'bench:r0-startup',
    passed: metrics.every((m) => m.passed),
    metrics,
  }
}

/** Modular suite registry: plug future R1/R2/R3 suites here. */
export const BENCH_SUITES = {
  r0: runR0StartupBench,
}

export function runPerfSuites(suiteName = 'all') {
  const keys =
    suiteName === 'all'
      ? Object.keys(BENCH_SUITES)
      : suiteName in BENCH_SUITES
        ? [suiteName]
        : null
  if (!keys) {
    throw new Error(
      `Unknown benchmark suite "${suiteName}". Available: ${Object.keys(BENCH_SUITES).join(', ')}, all`,
    )
  }
  const results = keys.map((k) => BENCH_SUITES[k]())
  return {
    ok: results.every((r) => r.passed),
    ci: process.env.CI === 'true' || process.env.GITHUB_ACTIONS === 'true',
    platform: `${process.platform}-${process.arch}`,
    nodeVersion: process.version,
    generatedAt: new Date().toISOString(),
    suites: results,
  }
}

function main() {
  const argv = process.argv.slice(2)
  const asJson = argv.includes('--json')
  let suite = 'all'
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--suite' && argv[i + 1]) suite = argv[++i]
    else if (argv[i].startsWith('--suite=')) suite = argv[i].slice('--suite='.length)
  }
  const report = runPerfSuites(suite)
  if (asJson) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    console.log(`Workbench Perf Gate (${report.platform}, ci=${report.ci})`)
    for (const s of report.suites) {
      console.log(`  [${s.passed ? 'PASS' : 'FAIL'}] ${s.suite}`)
      for (const m of s.metrics) {
        console.log(
          `    - ${m.id.padEnd(24)} p50=${m.p50Ms}ms p95=${m.p95Ms}ms p99=${m.p99Ms}ms (budget <= ${m.budgetP99Ms}ms) ${m.passed ? 'OK' : 'FAIL'}`,
        )
      }
    }
  }
  if (!report.ok) process.exitCode = 1
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  try {
    main()
  } catch (err) {
    console.error(`[bench:perf] ${err?.message || err}`)
    process.exit(1)
  }
}
