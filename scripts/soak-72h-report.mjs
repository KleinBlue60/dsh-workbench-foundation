#!/usr/bin/env node
/**
 * 72h Soak Report Generator.
 * Reads metrics.jsonl, events.jsonl, and summary.json from a soak run directory
 * and writes a redacted Markdown report (default: <runDir>/report.md).
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluateSoakSlo, redactSensitiveText } from './soak-72h-runner.mjs'

function readJsonSafe(filePath) {
  if (!fs.existsSync(filePath)) return null
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function readJsonlSafe(filePath) {
  if (!fs.existsSync(filePath)) return []
  const raw = fs.readFileSync(filePath, 'utf8')
  const items = []
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      items.push(JSON.parse(trimmed))
    } catch {}
  }
  return items
}

function fmtMb(bytes) {
  return (Number(bytes || 0) / (1024 * 1024)).toFixed(2)
}

function fmtKb(bytes) {
  return (Number(bytes || 0) / 1024).toFixed(1)
}

function fmtDuration(ms) {
  const sec = Math.max(0, Math.round(Number(ms || 0) / 1000))
  const h = Math.floor(sec / 3600)
  const m = Math.floor((sec % 3600) / 60)
  const s = sec % 60
  return `${h}h ${m}m ${s}s`
}

function percentile(values, p) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)
  return sorted[idx]
}

function pickNearestSample(samples, targetMs) {
  if (!samples.length) return null
  let best = samples[0]
  let bestDiff = Math.abs(Number(samples[0].elapsedMs || 0) - targetMs)
  for (const s of samples) {
    const diff = Math.abs(Number(s.elapsedMs || 0) - targetMs)
    if (diff < bestDiff) {
      best = s
      bestDiff = diff
    }
  }
  return best
}

function buildTrendRows(samples) {
  if (!samples.length) return []
  const maxElapsed = Math.max(...samples.map((s) => Number(s.elapsedMs || 0)))
  const checkpoints =
    maxElapsed >= 24 * 3600_000
      ? [
          { label: '0h', targetMs: 0 },
          { label: '24h', targetMs: 24 * 3600_000 },
          { label: '48h', targetMs: 48 * 3600_000 },
          { label: '72h', targetMs: 72 * 3600_000 },
        ]
      : [
          { label: 'Q0 (0%)', targetMs: 0 },
          { label: 'Q1 (25%)', targetMs: maxElapsed * 0.25 },
          { label: 'Q2 (50%)', targetMs: maxElapsed * 0.5 },
          { label: 'Q3 (75%)', targetMs: maxElapsed * 0.75 },
          { label: 'Q4 (100%)', targetMs: maxElapsed },
        ]
  return checkpoints
    .map((cp) => {
      const s = pickNearestSample(samples, cp.targetMs)
      return s ? { label: cp.label, sample: s } : null
    })
    .filter(Boolean)
}

function escapeMdCell(val) {
  return String(val ?? '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

export function buildSoakReport(runDir, options = {}) {
  const absRunDir = path.resolve(runDir)
  const outPath = options.outPath ? path.resolve(options.outPath) : path.join(absRunDir, 'report.md')
  const summary = readJsonSafe(path.join(absRunDir, 'summary.json')) || {}
  const metrics = readJsonlSafe(path.join(absRunDir, 'metrics.jsonl'))
  const events = readJsonlSafe(path.join(absRunDir, 'events.jsonl'))

  const samples = metrics.filter((m) => m.type === 'sample' || (!m.type && m.rssBytes !== undefined))
  const probes = metrics.filter((m) => m.type === 'probe')
  const probeLatencies = probes.map((p) => Number(p.latencyMs)).filter((n) => Number.isFinite(n) && n >= 0)
  const p50Latency = probeLatencies.length ? percentile(probeLatencies, 0.5) : 0
  const p95Latency = probeLatencies.length ? percentile(probeLatencies, 0.95) : Number(summary.probe?.p95LatencyMs || 0)
  const maxLatency = probeLatencies.length ? Math.max(...probeLatencies) : 0

  const firstSample = samples[0] || summary.baseline || {}
  const lastSample = samples[samples.length - 1] || summary.latest || {}
  const baseRss = Number(summary.baseline?.rssBytes ?? firstSample.rssBytes ?? 0)
  const latestRss = Number(summary.latest?.rssBytes ?? lastSample.rssBytes ?? 0)
  const rssDelta = latestRss - baseRss
  const baseHandles = Number(summary.baseline?.handleCount ?? firstSample.handleCount ?? 0)
  const latestHandles = Number(summary.latest?.handleCount ?? lastSample.handleCount ?? 0)
  const handleDelta = latestHandles - baseHandles

  const slo = summary.status && Array.isArray(summary.alerts)
    ? { status: summary.status, alerts: summary.alerts }
    : evaluateSoakSlo({
        ...summary,
        baseline: { rssBytes: baseRss, handleCount: baseHandles },
        latest: { rssBytes: latestRss, handleCount: latestHandles },
      })

  const headlessEvents = events.filter((e) => e.type === 'headless')
  const canaryEvents = events.filter((e) => e.type === 'canary')
  const chaosEvents = events.filter((e) => e.type === 'chaos')
  const trendRows = buildTrendRows(samples)

  const lines = []
  lines.push(`# DSH Workbench 72h Soak Report — ${summary.runId || path.basename(absRunDir)}`)
  lines.push('')
  lines.push(`- **SLO Verdict**: **${slo.status}**`)
  lines.push(`- **Origin / Port**: \`${summary.origin || 'n/a'}\` (bridge port \`${summary.port ?? 'n/a'}\`, embedPort \`${summary.embedPort ?? 'n/a'}\`)`)
  lines.push(`- **Elapsed / Duration**: ${fmtDuration(summary.elapsedMs)} / ${fmtDuration(summary.durationMs)} (completed: ${Boolean(summary.completed)})`)
  lines.push(`- **Samples / Probes / Unexpected 5xx+403**: ${samples.length} / ${probes.length || summary.probe?.count || 0} / ${summary.unexpectedErrorCount ?? 0}`)
  lines.push(`- **P50 / P95 / Max Probe Latency**: ${p50Latency} ms / ${p95Latency} ms / ${maxLatency} ms`)
  lines.push(`- **SSE Frames / Heartbeats / Cycles / Errors**: ${summary.sse?.frames ?? 0} / ${summary.sse?.heartbeats ?? 0} / ${summary.sse?.cycles ?? 0} / ${summary.sse?.unexpectedErrors ?? 0}`)
  lines.push('')

  lines.push('## SLO Alerts')
  if (!slo.alerts.length) {
    lines.push('- None (all SLO thresholds satisfied).')
  } else {
    for (const a of slo.alerts) {
      lines.push(`- **[${a.severity}] ${a.code}**: ${a.message}`)
    }
  }
  lines.push('')

  lines.push('## Resource Deltas')
  lines.push('| Metric | Baseline | Latest | Delta |')
  lines.push('| --- | ---: | ---: | ---: |')
  lines.push(`| RSS Memory (MB) | ${fmtMb(baseRss)} | ${fmtMb(latestRss)} | ${rssDelta >= 0 ? '+' : ''}${fmtMb(rssDelta)} |`)
  lines.push(`| Handle Count | ${baseHandles} | ${latestHandles} | ${handleDelta >= 0 ? '+' : ''}${handleDelta} |`)
  lines.push(`| workbench.db (KB) | ${fmtKb(summary.baseline?.dbBytes ?? firstSample.dbBytes)} | ${fmtKb(summary.latest?.dbBytes ?? lastSample.dbBytes)} | ${fmtKb(Number(summary.latest?.dbBytes ?? lastSample.dbBytes ?? 0) - Number(summary.baseline?.dbBytes ?? firstSample.dbBytes ?? 0))} |`)
  lines.push(`| workbench.db-wal (KB) | ${fmtKb(summary.baseline?.walBytes ?? firstSample.walBytes)} | ${fmtKb(summary.latest?.walBytes ?? lastSample.walBytes)} | ${fmtKb(Number(summary.latest?.walBytes ?? lastSample.walBytes ?? 0) - Number(summary.baseline?.walBytes ?? firstSample.walBytes ?? 0))} |`)
  lines.push(`| Temp hc-dsh-patch Delta | 0 | ${summary.deltas?.tempPatchCount ?? lastSample.tempPatchDelta ?? 0} | ${summary.deltas?.tempPatchCount ?? lastSample.tempPatchDelta ?? 0} |`)
  lines.push('')

  lines.push('## Process Trend Table')
  if (!trendRows.length) {
    lines.push('_No sample records found in metrics.jsonl._')
  } else {
    lines.push('| Checkpoint | Elapsed | RSS (MB) | Handles | Procs | DB (KB) | WAL (KB) | Temp Patch Delta |')
    lines.push('| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const { label, sample } of trendRows) {
      lines.push(`| ${label} | ${fmtDuration(sample.elapsedMs)} | ${fmtMb(sample.rssBytes)} | ${sample.handleCount ?? 0} | ${sample.processCount ?? 0} | ${fmtKb(sample.dbBytes)} | ${fmtKb(sample.walBytes)} | ${sample.tempPatchDelta ?? 0} |`)
    }
  }
  lines.push('')

  const renderEventTable = (title, evs, columns) => {
    lines.push(`## ${title}`)
    if (!evs.length) {
      lines.push('_No events recorded._')
      lines.push('')
      return
    }
    lines.push(`| ${columns.map((c) => c.header).join(' | ')} |`)
    lines.push(`| ${columns.map(() => '---').join(' | ')} |`)
    for (const ev of evs) {
      lines.push(`| ${columns.map((c) => escapeMdCell(c.get(ev))).join(' | ')} |`)
    }
    lines.push('')
  }

  renderEventTable('Headless Mock Runs', headlessEvents, [
    { header: 'Timestamp', get: (e) => e.ts },
    { header: 'Result', get: (e) => (e.ok ? 'PASS' : 'FAIL') },
    { header: 'Exit Code', get: (e) => e.exitCode ?? '-' },
    { header: 'Latency (ms)', get: (e) => e.latencyMs ?? '-' },
    { header: 'Error', get: (e) => e.error || '-' },
  ])

  renderEventTable('Canary Runs', canaryEvents, [
    { header: 'Timestamp', get: (e) => e.ts },
    { header: 'Result', get: (e) => (e.ok ? 'PASS' : 'FAIL') },
    { header: 'Exit Code', get: (e) => e.exitCode ?? '-' },
    { header: 'Latency (ms)', get: (e) => e.latencyMs ?? '-' },
    { header: 'Error', get: (e) => e.error || '-' },
  ])

  renderEventTable('Chaos Recovery Runs', chaosEvents, [
    { header: 'Timestamp', get: (e) => e.ts },
    { header: 'Result', get: (e) => (e.ok ? 'PASS' : 'FAIL') },
    { header: 'SLO (<15s)', get: (e) => (e.sloPass === false ? 'FAIL' : e.ok ? 'PASS' : 'FAIL') },
    { header: 'Old PID -> New PID', get: (e) => `${e.oldPid ?? '-'} -> ${e.newPid ?? '-'}` },
    { header: 'Recovery (ms)', get: (e) => e.recoveryMs ?? '-' },
    { header: 'Error', get: (e) => e.error || '-' },
  ])

  const markdown = redactSensitiveText(`${lines.join('\n')}\n`)
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, markdown, 'utf8')
  return { markdown, reportPath: outPath, summary: { ...summary, status: slo.status, alerts: slo.alerts } }
}

function parseReportArgs(argv = []) {
  let runDir = ''
  let outPath = ''
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--run-dir' && argv[i + 1]) runDir = argv[++i]
    else if (arg.startsWith('--run-dir=')) runDir = arg.slice(10)
    else if (arg === '--out' && argv[i + 1]) outPath = argv[++i]
    else if (arg.startsWith('--out=')) outPath = arg.slice(6)
  }
  if (!runDir) throw new Error('Missing required --run-dir <dir>')
  return { runDir, outPath }
}

const isDirectRun = Boolean(process.argv[1]) && (
  process.platform === 'win32'
    ? path.resolve(process.argv[1] || '').toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()
    : path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)
)

if (isDirectRun) {
  try {
    const args = parseReportArgs(process.argv.slice(2))
    const res = buildSoakReport(args.runDir, args.outPath ? { outPath: args.outPath } : {})
    console.log(`Report generated: ${res.reportPath} (status=${res.summary.status})`)
  } catch (err) {
    console.error(`[soak-report] ${err.message}`)
    process.exit(1)
  }
}
