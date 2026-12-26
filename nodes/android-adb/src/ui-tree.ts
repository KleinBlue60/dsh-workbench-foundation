import { randomBytes } from 'node:crypto'
import type { AdbRunner } from './adb.js'
import type { AdbSocketClient, AdbTransportTarget } from './adb-socket.js'

export interface UiNodeBounds {
  left: number
  top: number
  right: number
  bottom: number
  centerX: number
  centerY: number
}

export interface UiTreeNode {
  className?: string
  resourceId?: string
  text?: string
  contentDesc?: string
  packageName?: string
  clickable?: boolean
  enabled?: boolean
  focused?: boolean
  scrollable?: boolean
  checked?: boolean
  selected?: boolean
  bounds?: UiNodeBounds
}

export interface UiTreeParseResult {
  nodes: UiTreeNode[]
  nodeCount: number
  truncated: boolean
  bytes: number
}

export interface UiTreeCaptureResult {
  serial: string
  degraded: boolean
  reason?: 'uiautomator_timeout' | 'uiautomator_not_idle' | 'uiautomator_failed'
  foregroundActivity?: string | null
  windows?: string[]
  hint?: string
  nodes: UiTreeNode[]
  nodeCount: number
  truncated: boolean
}

export interface CaptureUiTreeOptions {
  target: AdbTransportTarget
  socketClient?: AdbSocketClient
  runner?: AdbRunner
  timeoutMs?: number
  maxNodes?: number
  maxBytes?: number
}

export const DEFAULT_UI_TREE_TIMEOUT_MS = 4_000
export const DEFAULT_UI_TREE_MAX_NODES = 200
export const DEFAULT_UI_TREE_MAX_BYTES = 32 * 1024
export const MAX_UI_XML_INPUT_BYTES = 2 * 1024 * 1024

const PREDEFINED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
}

/**
 * Strips XML DOCTYPE / ENTITY / processing declarations without expanding any custom entities
 * (defends against XXE and Billion-Laughs entity expansion bombs).
 */
export function stripDangerousXmlDeclarations(xml: string): string {
  let out = xml
  // Remove DOCTYPE blocks including internal [...] subsets
  out = out.replace(/<!DOCTYPE\b[^[>]*(?:\[[\s\S]*?\])?\s*>/gi, '')
  // Remove any standalone ENTITY declarations
  out = out.replace(/<!ENTITY\b[^>]*>/gi, '')
  return out
}

/**
 * Single-pass decode of strictly predefined XML entities and numeric char refs.
 * Unknown custom entities (e.g. &lol;) are intentionally left unexpanded.
 */
function decodeSafeXmlEntities(raw: string): string {
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z]+));/g, (full, hex, dec, name) => {
    if (name) {
      return PREDEFINED_ENTITIES[name] ?? full
    }
    const codePoint = hex ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10)
    if (!Number.isFinite(codePoint) || codePoint <= 0 || codePoint > 0x10ffff) {
      return ''
    }
    return String.fromCodePoint(codePoint)
  })
}

const BOUNDS_RE = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/

function parseBounds(raw?: string): UiNodeBounds | undefined {
  if (!raw) return undefined
  const m = BOUNDS_RE.exec(raw.trim())
  if (!m) return undefined
  const left = Number(m[1])
  const top = Number(m[2])
  const right = Number(m[3])
  const bottom = Number(m[4])
  return {
    left,
    top,
    right,
    bottom,
    centerX: Math.round((left + right) / 2),
    centerY: Math.round((top + bottom) / 2),
  }
}

const NODE_TAG_RE = /<node\b((?:"[^"]*"|'[^']*'|[^>"'])*?)\/?\s*>/gi
const ATTR_RE = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g

/**
 * Parses Android uiautomator XML without entity expansion and prunes output to
 * `maxNodes` (default 200) and `maxBytes` (default 32 KiB JSON budget).
 */
export function parseUiTreeXml(
  rawXml: string,
  options?: { maxNodes?: number; maxBytes?: number },
): UiTreeParseResult {
  const maxNodes = Math.max(1, Math.min(1000, Math.floor(options?.maxNodes ?? DEFAULT_UI_TREE_MAX_NODES)))
  const maxBytes = Math.max(512, Math.min(256 * 1024, Math.floor(options?.maxBytes ?? DEFAULT_UI_TREE_MAX_BYTES)))

  const safeXml = stripDangerousXmlDeclarations(rawXml)
  const nodes: UiTreeNode[] = []
  let truncated = false
  let runningBytes = 2 // "[]"

  NODE_TAG_RE.lastIndex = 0
  let tagMatch: RegExpExecArray | null
  while ((tagMatch = NODE_TAG_RE.exec(safeXml)) !== null) {
    if (nodes.length >= maxNodes) {
      truncated = true
      break
    }

    const attrsRaw = tagMatch[1]
    const attrs: Record<string, string> = {}
    ATTR_RE.lastIndex = 0
    let attrMatch: RegExpExecArray | null
    while ((attrMatch = ATTR_RE.exec(attrsRaw)) !== null) {
      const val = attrMatch[2] ?? attrMatch[3] ?? ''
      attrs[attrMatch[1]] = decodeSafeXmlEntities(val)
    }

    const node: UiTreeNode = {}
    if (attrs['class']) node.className = attrs['class']
    if (attrs['resource-id']) node.resourceId = attrs['resource-id']
    if (attrs['password'] === 'true' && attrs['text']) {
      node.text = '[REDACTED]'
    } else if (attrs['text']) {
      node.text = attrs['text'].length > 256 ? `${attrs['text'].slice(0, 256)}…` : attrs['text']
    }
    if (attrs['content-desc']) {
      node.contentDesc =
        attrs['content-desc'].length > 256
          ? `${attrs['content-desc'].slice(0, 256)}…`
          : attrs['content-desc']
    }
    if (attrs['package']) node.packageName = attrs['package']
    if (attrs['clickable'] === 'true') node.clickable = true
    if (attrs['enabled'] === 'true') node.enabled = true
    if (attrs['focused'] === 'true') node.focused = true
    if (attrs['scrollable'] === 'true') node.scrollable = true
    if (attrs['checked'] === 'true') node.checked = true
    if (attrs['selected'] === 'true') node.selected = true
    const bounds = parseBounds(attrs['bounds'])
    if (bounds) node.bounds = bounds

    const serializedLen = Buffer.byteLength(JSON.stringify(node), 'utf8') + (nodes.length > 0 ? 1 : 0)
    if (runningBytes + serializedLen > maxBytes) {
      truncated = true
      break
    }

    nodes.push(node)
    runningBytes += serializedLen
  }

  return {
    nodes,
    nodeCount: nodes.length,
    truncated,
    bytes: runningBytes,
  }
}

export function extractHierarchyXml(rawOutput: string): string | null {
  const start = rawOutput.indexOf('<hierarchy')
  if (start < 0) return null
  const end = rawOutput.lastIndexOf('</hierarchy>')
  if (end < start) return null
  return rawOutput.slice(start, end + '</hierarchy>'.length)
}

export function parseDumpsysActivityTop(output: string): {
  foregroundActivity: string | null
  windows: string[]
} {
  let foregroundActivity: string | null = null
  const windows: string[] = []
  const seenWindows = new Set<string>()

  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!foregroundActivity) {
      const mAct = /^ACTIVITY\s+([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)/.exec(line)
      if (mAct) foregroundActivity = mAct[1]
    }
    if (!foregroundActivity) {
      const mResumed = /mResumedActivity:.*\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)/.exec(line)
      if (mResumed) foregroundActivity = mResumed[1]
    }
    const mWin = /Window\{[0-9a-fA-F]+\s+u\d+\s+([^}]+)\}/.exec(line)
    if (mWin && windows.length < 10) {
      const title = mWin[1].trim()
      if (title && !seenWindows.has(title)) {
        seenWindows.add(title)
        windows.push(title)
      }
    }
  }

  return { foregroundActivity, windows }
}

function isNotIdleError(text: string): boolean {
  return /could not get idle state/i.test(text)
}

function isTimeoutError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /ADB_TIMEOUT|ETIMEDOUT|timed out/i.test(msg)
}

async function fetchActivityTopDegraded(
  opts: CaptureUiTreeOptions,
  reason: 'uiautomator_timeout' | 'uiautomator_not_idle' | 'uiautomator_failed',
): Promise<UiTreeCaptureResult> {
  let topOut = ''
  try {
    if (opts.socketClient) {
      const res = await opts.socketClient.shellV2Text(
        opts.target,
        'dumpsys activity top | head -n 120',
        3_000,
        512 * 1024,
      )
      topOut = res.stdout
    } else if (opts.runner) {
      topOut = await opts.runner.execText(
        ['-s', opts.target.serial, 'shell', 'dumpsys', 'activity', 'top'],
        3_000,
      )
    }
  } catch {
    // Best-effort degraded summary
  }
  const parsed = parseDumpsysActivityTop(topOut)
  return {
    serial: opts.target.serial,
    degraded: true,
    reason,
    foregroundActivity: parsed.foregroundActivity,
    windows: parsed.windows,
    nodes: [],
    nodeCount: 0,
    truncated: false,
    hint: 'UI animation or non-standard hierarchy (e.g. Flutter/Compose/WebView) prevented uiautomator dump; use phone.screenshot for visual coordinate targeting.',
  }
}

export async function captureUiTree(opts: CaptureUiTreeOptions): Promise<UiTreeCaptureResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_UI_TREE_TIMEOUT_MS
  const maxNodes = opts.maxNodes ?? DEFAULT_UI_TREE_MAX_NODES
  const maxBytes = opts.maxBytes ?? DEFAULT_UI_TREE_MAX_BYTES

  // 1. Primary fast path: exec:uiautomator dump --compressed /dev/stdout (4s timeout)
  let primaryOut = ''
  try {
    if (opts.socketClient) {
      const buf = await opts.socketClient.exec(
        opts.target,
        'uiautomator dump --compressed /dev/stdout',
        timeoutMs,
        MAX_UI_XML_INPUT_BYTES,
      )
      primaryOut = buf.toString('utf8')
    } else if (opts.runner) {
      const buf = await opts.runner.execBuffer(
        ['-s', opts.target.serial, 'exec-out', 'uiautomator', 'dump', '--compressed', '/dev/stdout'],
        timeoutMs,
      )
      primaryOut = buf.toString('utf8')
    } else {
      throw new Error('ADB_RUNNER_UNAVAILABLE: neither socketClient nor runner provided')
    }
  } catch (err) {
    if (isTimeoutError(err)) {
      return fetchActivityTopDegraded(opts, 'uiautomator_timeout')
    }
    const msg = err instanceof Error ? err.message : String(err)
    if (isNotIdleError(msg)) {
      return fetchActivityTopDegraded(opts, 'uiautomator_not_idle')
    }
    primaryOut = msg
  }

  if (isNotIdleError(primaryOut)) {
    return fetchActivityTopDegraded(opts, 'uiautomator_not_idle')
  }

  const primaryXml = extractHierarchyXml(primaryOut)
  if (primaryXml) {
    const parsed = parseUiTreeXml(primaryXml, { maxNodes, maxBytes })
    return {
      serial: opts.target.serial,
      degraded: false,
      nodes: parsed.nodes,
      nodeCount: parsed.nodeCount,
      truncated: parsed.truncated,
    }
  }

  // 2. Fallback for ROMs rejecting /dev/stdout: temp file + guaranteed rm -f cleanup
  const tmpPath = `/data/local/tmp/wb_ui_${randomBytes(8).toString('hex')}.xml`
  let fallbackOut = ''
  try {
    if (opts.socketClient) {
      const dumpRes = await opts.socketClient.shellV2Text(
        opts.target,
        `uiautomator dump --compressed ${tmpPath}`,
        timeoutMs,
        64 * 1024,
      )
      const combined = `${dumpRes.stdout}\n${dumpRes.stderr}`
      if (isNotIdleError(combined)) {
        return fetchActivityTopDegraded(opts, 'uiautomator_not_idle')
      }
      if (dumpRes.exitCode === 0) {
        const xmlBuf = await opts.socketClient.exec(
          opts.target,
          `cat ${tmpPath}`,
          timeoutMs,
          MAX_UI_XML_INPUT_BYTES,
        )
        fallbackOut = xmlBuf.toString('utf8')
      }
    } else if (opts.runner) {
      const dumpText = await opts.runner.execText(
        ['-s', opts.target.serial, 'shell', 'uiautomator', 'dump', '--compressed', tmpPath],
        timeoutMs,
      )
      if (isNotIdleError(dumpText)) {
        return fetchActivityTopDegraded(opts, 'uiautomator_not_idle')
      }
      fallbackOut = await opts.runner.execText(
        ['-s', opts.target.serial, 'exec-out', 'cat', tmpPath],
        timeoutMs,
      )
    }
  } catch (err) {
    if (isTimeoutError(err)) {
      return fetchActivityTopDegraded(opts, 'uiautomator_timeout')
    }
    const msg = err instanceof Error ? err.message : String(err)
    if (isNotIdleError(msg)) {
      return fetchActivityTopDegraded(opts, 'uiautomator_not_idle')
    }
  } finally {
    try {
      if (opts.socketClient) {
        await opts.socketClient.shellV2Text(opts.target, `rm -f ${tmpPath}`, 3_000, 4096)
      } else if (opts.runner) {
        await opts.runner.execText(['-s', opts.target.serial, 'shell', 'rm', '-f', tmpPath], 3_000)
      }
    } catch {
      // Best-effort temp file cleanup
    }
  }

  const fallbackXml = extractHierarchyXml(fallbackOut)
  if (fallbackXml) {
    const parsed = parseUiTreeXml(fallbackXml, { maxNodes, maxBytes })
    return {
      serial: opts.target.serial,
      degraded: false,
      nodes: parsed.nodes,
      nodeCount: parsed.nodeCount,
      truncated: parsed.truncated,
    }
  }

  return fetchActivityTopDegraded(opts, 'uiautomator_failed')
}
