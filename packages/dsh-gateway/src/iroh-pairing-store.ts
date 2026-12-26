import { execFileSync } from 'node:child_process'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const HEX_64_RE = /^[0-9a-f]{64}$/i
const DEFAULT_TICKET_TTL_MS = 60_000
const MIN_TICKET_TTL_MS = 1_000
const MAX_TICKET_TTL_MS = 300_000
const MAX_PENDING_PAIRINGS = 64
const MAX_CONSUMED_TOKENS = 256

let cachedWinSid: string | null | undefined

/**
 * Resolves current Windows user SID via locale-independent `whoami /user /fo csv /nh`,
 * cached per process. Returns `null` on POSIX or if lookup fails.
 */
export function resolvePairingWinSid(): string | null {
  if (process.platform !== 'win32') return null
  if (cachedWinSid !== undefined) return cachedWinSid
  try {
    const out = execFileSync('whoami', ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 5_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    const match = /"(S-\d-\d+(?:-\d+)+)"/.exec(out) ?? /(S-\d-\d+(?:-\d+)+)/.exec(out)
    cachedWinSid = match?.[1] ?? null
  } catch {
    cachedWinSid = null
  }
  return cachedWinSid
}

/**
 * Restricts sensitive pairing files and directories to owner-only permissions:
 * - POSIX: `0o700` (dir) / `0o600` (file)
 * - Windows: `icacls <path> /inheritance:r /grant:r "*<SID>:(OI)(CI)(F)"` (dir) or `:(F)` (file)
 */
export function applyPairingOwnerAcl(targetPath: string, isDirectory: boolean): void {
  if (process.platform === 'win32') {
    const sid = resolvePairingWinSid()
    if (!sid) return
    const grant = isDirectory ? `*${sid}:(OI)(CI)(F)` : `*${sid}:(F)`
    try {
      execFileSync('icacls', [targetPath, '/inheritance:r', '/grant:r', grant], {
        windowsHide: true,
        timeout: 5_000,
        stdio: ['ignore', 'ignore', 'ignore'],
      })
    } catch {
      // Best-effort under restricted test/CI shells
    }
    return
  }
  try {
    chmodSync(targetPath, isDirectory ? 0o700 : 0o600)
  } catch {
    // Ignore on filesystems without POSIX mode support
  }
}

function writeFileAtomicOwnerOnly(filePath: string, content: string): void {
  const dir = dirname(filePath)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  applyPairingOwnerAcl(dir, true)

  const tmpPath = `${filePath}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL
  const fd = openSync(tmpPath, flags, 0o600)
  try {
    writeSync(fd, content, 0, 'utf8')
  } finally {
    closeSync(fd)
  }
  applyPairingOwnerAcl(tmpPath, false)
  renameSync(tmpPath, filePath)
  applyPairingOwnerAcl(filePath, false)
}

function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function normalizePairingEndpointId(endpointId: string): string {
  const norm = endpointId.trim().toLowerCase()
  if (!HEX_64_RE.test(norm)) {
    throw new Error('INVALID_ENDPOINT_ID: endpointId must be 64 hex chars (Ed25519 public key)')
  }
  return norm
}

export interface PersistedPeerRecord {
  endpointId: string
  label?: string
  tenantId?: string
  allowedNodeIds?: string[]
  tunnelTargetPort?: number
  approvedAtMs: number
  approvedBy?: string
}

export interface RevokedPeerTombstone {
  endpointId: string
  revokedAtMs: number
  revokedBy?: string
  reason?: string
}

export interface PendingPairingEntry {
  endpointId: string
  label?: string
  receivedAtMs: number
  ticketId: string
}

export interface PairingTicketSession {
  ticketId: string
  token: string
  createdAtMs: number
  expiresAtMs: number
  ttlMs: number
  ticketFilePath: string
}

export type PairingTicketConsumeResult =
  | { ok: true; ticketId: string; expiresAtMs: number }
  | {
      ok: false
      code: 'TICKET_EXPIRED' | 'TICKET_REPLAYED' | 'INVALID_PAIRING_TOKEN'
      message: string
    }

interface PersistedPeersFile {
  schemaVersion: 1
  updatedAtMs: number
  peers: Record<string, PersistedPeerRecord>
  revocations: Record<string, RevokedPeerTombstone>
}

interface TicketFilePayload {
  v: 1
  ticketId: string
  token: string
  createdAtMs: number
  expiresAtMs: number
}

export interface IrohPairingStoreOptions {
  /** Override DSH home directory; defaults to `process.env.DSH_HOME ?? ~/.dsh`. */
  dshHome?: string
  /** Override full directory containing `peers.json` and `pairing-ticket.json`. */
  storeDir?: string
  /** Clock function for deterministic testing. */
  now?: () => number
}

export class IrohPairingStore {
  readonly storeDir: string
  readonly peersFilePath: string
  readonly ticketFilePath: string

  private readonly now: () => number
  private readonly peers = new Map<string, PersistedPeerRecord>()
  private readonly revocations = new Map<string, RevokedPeerTombstone>()
  private readonly pending = new Map<string, PendingPairingEntry>()
  private readonly consumedTokens = new Set<string>()
  private readonly consumedOrder: string[] = []
  private activeTicket?: PairingTicketSession

  constructor(options: IrohPairingStoreOptions = {}) {
    const baseHome = options.dshHome ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
    this.storeDir = resolve(options.storeDir ?? join(baseHome, 'workbench-gateway'))
    this.peersFilePath = join(this.storeDir, 'peers.json')
    this.ticketFilePath = join(this.storeDir, 'pairing-ticket.json')
    this.now = options.now ?? (() => Date.now())
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (!existsSync(this.peersFilePath)) return
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(this.peersFilePath, 'utf8'))
    } catch (err) {
      throw new Error(
        `PAIRING_STORE_CORRUPT: failed to parse ${this.peersFilePath}: ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    if (!raw || typeof raw !== 'object' || (raw as { schemaVersion?: unknown }).schemaVersion !== 1) {
      throw new Error(`PAIRING_STORE_CORRUPT: unsupported schema in ${this.peersFilePath}`)
    }
    const data = raw as Partial<PersistedPeersFile>
    if (data.revocations && typeof data.revocations === 'object') {
      for (const [id, rec] of Object.entries(data.revocations)) {
        if (!HEX_64_RE.test(id) || !rec || typeof rec !== 'object') continue
        const norm = id.toLowerCase()
        this.revocations.set(norm, {
          endpointId: norm,
          revokedAtMs: typeof rec.revokedAtMs === 'number' ? rec.revokedAtMs : 0,
          revokedBy: typeof rec.revokedBy === 'string' ? rec.revokedBy : undefined,
          reason: typeof rec.reason === 'string' ? rec.reason : undefined,
        })
      }
    }
    if (data.peers && typeof data.peers === 'object') {
      for (const [id, rec] of Object.entries(data.peers)) {
        if (!HEX_64_RE.test(id) || !rec || typeof rec !== 'object') continue
        const norm = id.toLowerCase()
        // Tombstone always wins fail-closed over stale peer entries
        if (this.revocations.has(norm)) continue
        this.peers.set(norm, {
          endpointId: norm,
          label: typeof rec.label === 'string' ? rec.label : undefined,
          tenantId: typeof rec.tenantId === 'string' ? rec.tenantId : undefined,
          allowedNodeIds: Array.isArray(rec.allowedNodeIds)
            ? rec.allowedNodeIds.filter((x): x is string => typeof x === 'string')
            : undefined,
          tunnelTargetPort:
            typeof rec.tunnelTargetPort === 'number' && Number.isInteger(rec.tunnelTargetPort)
              ? rec.tunnelTargetPort
              : undefined,
          approvedAtMs: typeof rec.approvedAtMs === 'number' ? rec.approvedAtMs : 0,
          approvedBy: typeof rec.approvedBy === 'string' ? rec.approvedBy : undefined,
        })
      }
    }
  }

  private persist(): void {
    const payload: PersistedPeersFile = {
      schemaVersion: 1,
      updatedAtMs: this.now(),
      peers: Object.fromEntries(this.peers.entries()),
      revocations: Object.fromEntries(this.revocations.entries()),
    }
    writeFileAtomicOwnerOnly(this.peersFilePath, `${JSON.stringify(payload, null, 2)}\n`)
  }

  private recordConsumedToken(token: string): void {
    if (this.consumedTokens.has(token)) return
    this.consumedTokens.add(token)
    this.consumedOrder.push(token)
    while (this.consumedOrder.length > MAX_CONSUMED_TOKENS) {
      const oldest = this.consumedOrder.shift()
      if (oldest) this.consumedTokens.delete(oldest)
    }
  }

  private unlinkTicketFileSafe(): void {
    try {
      if (existsSync(this.ticketFilePath)) {
        unlinkSync(this.ticketFilePath)
      }
    } catch {
      // Ignore already-unlinked file
    }
  }

  listPeers(): PersistedPeerRecord[] {
    return Array.from(this.peers.values())
      .map((p) => ({ ...p, allowedNodeIds: p.allowedNodeIds ? [...p.allowedNodeIds] : undefined }))
      .sort((a, b) => a.endpointId.localeCompare(b.endpointId))
  }

  listRevocations(): RevokedPeerTombstone[] {
    return Array.from(this.revocations.values())
      .map((r) => ({ ...r }))
      .sort((a, b) => b.revokedAtMs - a.revokedAtMs)
  }

  listPendingPairings(): PendingPairingEntry[] {
    return Array.from(this.pending.values())
      .map((p) => ({ ...p }))
      .sort((a, b) => b.receivedAtMs - a.receivedAtMs)
  }

  getPeer(endpointId: string): PersistedPeerRecord | undefined {
    const norm = endpointId.trim().toLowerCase()
    if (!HEX_64_RE.test(norm) || this.revocations.has(norm)) return undefined
    const found = this.peers.get(norm)
    return found ? { ...found } : undefined
  }

  isPeerAllowed(endpointId: string): boolean {
    const norm = endpointId.trim().toLowerCase()
    return HEX_64_RE.test(norm) && this.peers.has(norm) && !this.revocations.has(norm)
  }

  isPeerRevoked(endpointId: string): boolean {
    const norm = endpointId.trim().toLowerCase()
    return HEX_64_RE.test(norm) && this.revocations.has(norm)
  }

  isPairingWindowOpen(): boolean {
    if (!this.activeTicket) return false
    if (this.now() >= this.activeTicket.expiresAtMs) {
      this.closePairingWindow()
      return false
    }
    return true
  }

  openPairingWindow(opts: { ttlMs?: number } = {}): PairingTicketSession {
    const rawTtl = opts.ttlMs ?? DEFAULT_TICKET_TTL_MS
    const ttlMs = Math.min(MAX_TICKET_TTL_MS, Math.max(MIN_TICKET_TTL_MS, Math.trunc(rawTtl)))
    const createdAtMs = this.now()
    const expiresAtMs = createdAtMs + ttlMs
    const ticketId = randomBytes(12).toString('hex')
    const token = randomBytes(24).toString('base64url')

    const fileRecord: TicketFilePayload = {
      v: 1,
      ticketId,
      token,
      createdAtMs,
      expiresAtMs,
    }
    writeFileAtomicOwnerOnly(this.ticketFilePath, `${JSON.stringify(fileRecord)}\n`)

    const session: PairingTicketSession = {
      ticketId,
      token,
      createdAtMs,
      expiresAtMs,
      ttlMs,
      ticketFilePath: this.ticketFilePath,
    }
    this.activeTicket = session
    return { ...session }
  }

  closePairingWindow(): void {
    this.activeTicket = undefined
    this.unlinkTicketFileSafe()
  }

  /**
   * Reads the persisted single-use pairing ticket file and unlinks it immediately on first read.
   */
  readTicketFileOnce(): { ticketId: string; token: string; createdAtMs: number; expiresAtMs: number } | null {
    if (!existsSync(this.ticketFilePath)) return null
    let raw: string
    try {
      raw = readFileSync(this.ticketFilePath, 'utf8')
    } finally {
      this.unlinkTicketFileSafe()
    }
    try {
      const parsed = JSON.parse(raw) as Partial<TicketFilePayload>
      if (
        parsed.v === 1 &&
        typeof parsed.ticketId === 'string' &&
        typeof parsed.token === 'string' &&
        typeof parsed.createdAtMs === 'number' &&
        typeof parsed.expiresAtMs === 'number'
      ) {
        return {
          ticketId: parsed.ticketId,
          token: parsed.token,
          createdAtMs: parsed.createdAtMs,
          expiresAtMs: parsed.expiresAtMs,
        }
      }
      return null
    } catch {
      return null
    }
  }

  consumePairingTicket(providedToken: string): PairingTicketConsumeResult {
    const trimmed = providedToken.trim()
    if (!trimmed) {
      return { ok: false, code: 'INVALID_PAIRING_TOKEN', message: 'Pairing token must not be empty' }
    }
    if (this.consumedTokens.has(trimmed)) {
      return { ok: false, code: 'TICKET_REPLAYED', message: 'Pairing ticket has already been used' }
    }

    const diskRecord = this.readTicketFileOnce()
    const candidate = diskRecord ?? this.activeTicket
    if (!candidate) {
      return { ok: false, code: 'TICKET_EXPIRED', message: 'No active pairing window' }
    }

    const nowMs = this.now()
    if (nowMs >= candidate.expiresAtMs) {
      this.activeTicket = undefined
      return { ok: false, code: 'TICKET_EXPIRED', message: 'Pairing ticket has expired' }
    }

    if (!safeTokenEqual(candidate.token, trimmed)) {
      // Restore ticket file if a bad token tried to probe while window is still valid
      if (diskRecord && this.activeTicket && this.activeTicket.ticketId === diskRecord.ticketId) {
        writeFileAtomicOwnerOnly(
          this.ticketFilePath,
          `${JSON.stringify({ v: 1, ...diskRecord })}\n`,
        )
      }
      return { ok: false, code: 'INVALID_PAIRING_TOKEN', message: 'Invalid pairing token' }
    }

    // Valid single-use consumption: record replay guard and clear active window
    this.activeTicket = undefined
    this.unlinkTicketFileSafe()
    this.recordConsumedToken(trimmed)
    return { ok: true, ticketId: candidate.ticketId, expiresAtMs: candidate.expiresAtMs }
  }

  recordPendingPairing(
    endpointId: string,
    token: string,
    label?: string,
  ):
    | { ok: true; pending: PendingPairingEntry }
    | {
        ok: false
        code:
          | 'INVALID_ENDPOINT_ID'
          | 'PEER_REVOKED'
          | 'TICKET_EXPIRED'
          | 'TICKET_REPLAYED'
          | 'INVALID_PAIRING_TOKEN'
        message: string
      } {
    let norm: string
    try {
      norm = normalizePairingEndpointId(endpointId)
    } catch (err) {
      return {
        ok: false,
        code: 'INVALID_ENDPOINT_ID',
        message: err instanceof Error ? err.message : String(err),
      }
    }
    if (this.revocations.has(norm)) {
      return {
        ok: false,
        code: 'PEER_REVOKED',
        message: 'Peer is revoked by tombstone and cannot pair silently',
      }
    }

    const consumed = this.consumePairingTicket(token)
    if (!consumed.ok) return consumed

    const cleanedLabel = label?.trim().slice(0, 64) || undefined
    const entry: PendingPairingEntry = {
      endpointId: norm,
      label: cleanedLabel,
      receivedAtMs: this.now(),
      ticketId: consumed.ticketId,
    }
    if (this.pending.size >= MAX_PENDING_PAIRINGS && !this.pending.has(norm)) {
      const oldestKey = this.pending.keys().next().value
      if (oldestKey) this.pending.delete(oldestKey)
    }
    this.pending.set(norm, entry)
    return { ok: true, pending: { ...entry } }
  }

  approvePeer(
    endpointId: string,
    opts: {
      label?: string
      tenantId?: string
      allowedNodeIds?: string[]
      tunnelTargetPort?: number
      approvedBy?: string
      allowReapproveRevoked?: boolean
    } = {},
  ): PersistedPeerRecord {
    const norm = normalizePairingEndpointId(endpointId)
    if (this.revocations.has(norm) && !opts.allowReapproveRevoked) {
      throw new Error(
        `PEER_REVOKED: peer ${norm} is blocked by revocation tombstone (pass allowReapproveRevoked: true to override explicitly)`,
      )
    }
    if (
      opts.tunnelTargetPort !== undefined &&
      (!Number.isInteger(opts.tunnelTargetPort) ||
        opts.tunnelTargetPort < 1 ||
        opts.tunnelTargetPort > 65535)
    ) {
      throw new Error(`INVALID_TUNNEL_PORT: invalid port ${String(opts.tunnelTargetPort)}`)
    }

    const pendingEntry = this.pending.get(norm)
    this.revocations.delete(norm)
    this.pending.delete(norm)

    const record: PersistedPeerRecord = {
      endpointId: norm,
      label: opts.label?.trim().slice(0, 64) || pendingEntry?.label,
      tenantId: opts.tenantId?.trim() || undefined,
      allowedNodeIds: opts.allowedNodeIds ? [...opts.allowedNodeIds] : undefined,
      tunnelTargetPort: opts.tunnelTargetPort,
      approvedAtMs: this.now(),
      approvedBy: opts.approvedBy ?? 'owner',
    }
    this.peers.set(norm, record)
    this.persist()
    return { ...record }
  }

  revokePeer(
    endpointId: string,
    opts: { revokedBy?: string; reason?: string } = {},
  ): RevokedPeerTombstone {
    const norm = normalizePairingEndpointId(endpointId)
    this.peers.delete(norm)
    this.pending.delete(norm)
    const tombstone: RevokedPeerTombstone = {
      endpointId: norm,
      revokedAtMs: this.now(),
      revokedBy: opts.revokedBy ?? 'owner',
      reason: opts.reason?.trim().slice(0, 120) || 'revoked-by-owner',
    }
    this.revocations.set(norm, tombstone)
    this.persist()
    return { ...tombstone }
  }
}
