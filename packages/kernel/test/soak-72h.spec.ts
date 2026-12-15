import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const WORKSPACE_ROOT = resolve(import.meta.dirname, '../../..')
const RUNNER_PATH = join(WORKSPACE_ROOT, 'scripts', 'soak-72h-runner.mjs')
const REPORT_PATH = join(WORKSPACE_ROOT, 'scripts', 'soak-72h-report.mjs')

const runnerMod = await import(pathToFileURL(RUNNER_PATH).href)
const reportMod = await import(pathToFileURL(REPORT_PATH).href)

const { parseSoakArgs, evaluateSoakSlo, redactSensitiveText } = runnerMod
const { buildSoakReport } = reportMod

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {}
  }
})

describe('soak-72h runner & report helpers', () => {
  it('parseSoakArgs applies defaults, overrides hours with --duration-minutes, and enforces isolated port != 3090', () => {
    const def = parseSoakArgs([])
    expect(def.durationHours).toBe(72)
    expect(def.durationMinutes).toBeNull()
    expect(def.durationMs).toBe(72 * 3_600_000)
    expect(def.port).toBe(13090)
    expect(def.sampleIntervalMin).toBe(1)
    expect(def.probeIntervalMin).toBe(2)
    expect(def.sseCycleMin).toBe(10)
    expect(def.headlessIntervalMin).toBe(15)
    expect(def.canaryIntervalMin).toBe(360)
    expect(def.chaosIntervalMin).toBe(720)
    expect(def.canaryEnabled).toBe(true)
    expect(def.chaosEnabled).toBe(true)
    expect(def.runDir).toContain('.soak-runs')

    const custom = parseSoakArgs([
      '--duration-minutes',
      '5',
      '--port=14090',
      '--run-id',
      'smoke-1',
      '--run-dir',
      join(tmpdir(), 'custom-soak'),
      '--sample-interval-min',
      '0.5',
      '--probe-interval-min',
      '1',
      '--sse-cycle-min',
      '3',
      '--headless-interval-min',
      '2',
      '--canary-interval-min',
      '120',
      '--chaos-interval-min',
      '240',
      '--no-canary',
      '--no-chaos',
    ])
    expect(custom.durationMinutes).toBe(5)
    expect(custom.durationMs).toBe(300_000)
    expect(custom.port).toBe(14090)
    expect(custom.runId).toBe('smoke-1')
    expect(custom.runDir).toBe(resolve(tmpdir(), 'custom-soak'))
    expect(custom.sampleIntervalMin).toBe(0.5)
    expect(custom.canaryEnabled).toBe(false)
    expect(custom.chaosEnabled).toBe(false)

    expect(() => parseSoakArgs(['--port', '3090'])).toThrow(/3090/)
    expect(() => parseSoakArgs(['--unknown-flag'])).toThrow(/Unknown argument/)
  })

  it('redactSensitiveText scrubs tokens, cookies, bearer headers, and API keys', () => {
    const raw = [
      'dsh web: http://127.0.0.1:54321/?token=abc123SECRETtoken&foo=bar',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'Set-Cookie: dsh_sid=supersecretcookie; HttpOnly; Path=/',
      'Cookie: dsh_sid=supersecretcookie',
      'X-Workbench-Token: deadbeef123456',
      'key=sk-proj1234567890abcdef',
    ].join('\n')

    const redacted = redactSensitiveText(raw, ['extraRawSecret99'])
    expect(redacted).not.toContain('abc123SECRETtoken')
    expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(redacted).not.toContain('supersecretcookie')
    expect(redacted).not.toContain('deadbeef123456')
    expect(redacted).not.toContain('sk-proj1234567890abcdef')
    expect(redacted).toContain('http://127.0.0.1:54321/?token=[REDACTED]&foo=bar')
    expect(redacted).toContain('Bearer [REDACTED]')
    expect(redacted).toContain('Set-Cookie: [REDACTED]')
    expect(redacted).toContain('Cookie: [REDACTED]')
    expect(redacted).toContain('X-Workbench-Token: [REDACTED]')
    expect(redacted).toContain('sk-[REDACTED]')
  })

  it('evaluateSoakSlo returns PASS on healthy metrics and triggers ALERT on 5xx, RSS spike, handle leak, and chaos >15s', () => {
    const healthy = evaluateSoakSlo({
      unexpectedErrorCount: 0,
      probe: { failures: 0 },
      sse: { unexpectedErrors: 0 },
      baseline: { rssBytes: 150 * 1024 * 1024, handleCount: 600 },
      latest: { rssBytes: 190 * 1024 * 1024, handleCount: 680 },
      deltas: { tempPatchCount: 0 },
      headless: { failures: 0 },
      canary: { failures: 0 },
      chaos: { failures: 0, maxRecoveryMs: 3200 },
    })
    expect(healthy.status).toBe('PASS')
    expect(healthy.alerts).toEqual([])

    const err5xx = evaluateSoakSlo({
      unexpectedErrorCount: 2,
      baseline: { rssBytes: 150 * 1024 * 1024, handleCount: 500 },
      latest: { rssBytes: 155 * 1024 * 1024, handleCount: 510 },
    })
    expect(err5xx.status).toBe('ALERT')
    expect(err5xx.alerts.some((a: any) => a.code === 'UNEXPECTED_HTTP_ERROR' && a.severity === 'ALERT')).toBe(true)

    const rssSpike = evaluateSoakSlo({
      baseline: { rssBytes: 120 * 1024 * 1024, handleCount: 500 },
      latest: { rssBytes: 700 * 1024 * 1024, handleCount: 520 },
    })
    expect(rssSpike.status).toBe('ALERT')
    expect(rssSpike.alerts.some((a: any) => a.code === 'RSS_SPIKE' && a.severity === 'ALERT')).toBe(true)

    const handleLeak = evaluateSoakSlo({
      baseline: { rssBytes: 120 * 1024 * 1024, handleCount: 400 },
      latest: { rssBytes: 140 * 1024 * 1024, handleCount: 3000 },
    })
    expect(handleLeak.status).toBe('ALERT')
    expect(handleLeak.alerts.some((a: any) => a.code === 'HANDLE_LEAK' && a.severity === 'ALERT')).toBe(true)

    const slowChaos = evaluateSoakSlo({
      baseline: { rssBytes: 120 * 1024 * 1024, handleCount: 400 },
      latest: { rssBytes: 130 * 1024 * 1024, handleCount: 420 },
      chaos: { failures: 0, maxRecoveryMs: 16500 },
    })
    expect(slowChaos.status).toBe('ALERT')
    expect(slowChaos.alerts.some((a: any) => a.code === 'CHAOS_RECOVERY_SLOW' && a.severity === 'ALERT')).toBe(true)
  })

  it('buildSoakReport generates redacted report.md with trend table, deltas, P95 latency, and event tables', () => {
    const runDir = makeTempDir('wb-soak-report-')
    const hr = 3_600_000

    writeFileSync(
      join(runDir, 'summary.json'),
      JSON.stringify({
        runId: 'soak-fixture-72h',
        status: 'PASS',
        alerts: [],
        origin: 'http://127.0.0.1:55111',
        port: 13090,
        embedPort: 13091,
        managedPid: 4242,
        dshPid: 4100,
        durationMs: 72 * hr,
        elapsedMs: 72 * hr,
        completed: true,
        baseline: { rssBytes: 140 * 1024 * 1024, handleCount: 500, dbBytes: 65536, walBytes: 4096 },
        latest: { rssBytes: 175 * 1024 * 1024, handleCount: 560, dbBytes: 131072, walBytes: 8192 },
        deltas: { tempPatchCount: 0 },
        sse: { frames: 240, heartbeats: 1800, cycles: 432, unexpectedErrors: 0 },
        unexpectedErrorCount: 0,
      }),
      'utf8',
    )

    const metricsRows = [
      { ts: '2026-12-10T00:00:00Z', type: 'sample', elapsedMs: 0, rssBytes: 140 * 1024 * 1024, handleCount: 500, processCount: 3, dbBytes: 65536, walBytes: 4096, tempPatchDelta: 0 },
      { ts: '2026-12-11T00:00:00Z', type: 'sample', elapsedMs: 24 * hr, rssBytes: 155 * 1024 * 1024, handleCount: 520, processCount: 3, dbBytes: 98304, walBytes: 4096, tempPatchDelta: 0 },
      { ts: '2026-12-12T00:00:00Z', type: 'sample', elapsedMs: 48 * hr, rssBytes: 168 * 1024 * 1024, handleCount: 545, processCount: 3, dbBytes: 114688, walBytes: 8192, tempPatchDelta: 0 },
      { ts: '2026-12-13T00:00:00Z', type: 'sample', elapsedMs: 72 * hr, rssBytes: 175 * 1024 * 1024, handleCount: 560, processCount: 3, dbBytes: 131072, walBytes: 8192, tempPatchDelta: 0 },
      { ts: '2026-12-10T00:02:00Z', type: 'probe', elapsedMs: 120_000, statusCode: 200, slotsStateCode: 200, latencyMs: 12 },
      { ts: '2026-12-10T00:04:00Z', type: 'probe', elapsedMs: 240_000, statusCode: 200, slotsStateCode: 200, latencyMs: 45 },
      { ts: '2026-12-10T00:06:00Z', type: 'probe', elapsedMs: 360_000, statusCode: 200, slotsStateCode: 200, latencyMs: 19 },
    ]
    writeFileSync(join(runDir, 'metrics.jsonl'), metricsRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

    const eventRows = [
      { ts: '2026-12-10T00:15:00Z', type: 'headless', ok: true, exitCode: 0, latencyMs: 1420 },
      { ts: '2026-12-10T06:00:00Z', type: 'canary', ok: true, exitCode: 0, latencyMs: 2100 },
      { ts: '2026-12-10T12:00:00Z', type: 'chaos', ok: true, sloPass: true, oldPid: 4242, newPid: 5353, recoveryMs: 2800, error: 'http://127.0.0.1:55111/?token=SECRET_SHOULD_BE_REDACTED' },
    ]
    writeFileSync(join(runDir, 'events.jsonl'), eventRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')

    const res = buildSoakReport(runDir)
    expect(existsSync(res.reportPath)).toBe(true)
    const md = readFileSync(res.reportPath, 'utf8')

    expect(md).toContain('SLO Verdict**: **PASS**')
    expect(md).toContain('| 0h |')
    expect(md).toContain('| 24h |')
    expect(md).toContain('| 48h |')
    expect(md).toContain('| 72h |')
    expect(md).toContain('RSS Memory (MB)')
    expect(md).toContain('Handle Count')
    expect(md).toContain('45 ms')
    expect(md).toContain('Headless Mock Runs')
    expect(md).toContain('Canary Runs')
    expect(md).toContain('Chaos Recovery Runs')
    expect(md).toContain('4242 -> 5353')
    expect(md).not.toContain('SECRET_SHOULD_BE_REDACTED')
    expect(md).toContain('?token=[REDACTED]')
  })
})
