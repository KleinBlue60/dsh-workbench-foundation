import { createPrivateKey, createPublicKey, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const DEFAULT_IROH_ALPN = 'workbench/v2'
export const TCP_TUNNEL_ALPN = 'workbench/tcp-tunnel/v1'
export const PAIRING_ALPN = 'workbench/pair/v1'

export interface IrohTicketPayload {
  v: 1
  endpointId: string
  alpn: string
  relayUrls: string[]
  addrs: string[]
}

const HEX_64_RE = /^[0-9a-f]{64}$/i
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex')

/**
 * Derives the 64-char lowercase hex iroh EndpointId (Ed25519 public key)
 * deterministically from a 32-byte hex secret key without opening any socket.
 */
export function deriveEndpointIdFromSecretKeyHex(secretKeyHex: string): string {
  const normalized = secretKeyHex.trim().toLowerCase()
  if (!HEX_64_RE.test(normalized)) {
    throw new Error('INVALID_SECRET_KEY: secretKeyHex must be 64 hex chars (32 bytes)')
  }
  const privKey = createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(normalized, 'hex')]),
    format: 'der',
    type: 'pkcs8',
  })
  const spki = createPublicKey(privKey).export({ format: 'der', type: 'spki' })
  return spki.subarray(spki.length - 32).toString('hex').toLowerCase()
}

export function encodeIrohTicket(payload: IrohTicketPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

export function withTicketAlpn(ticket: string, alpn: string): string {
  const trimmedAlpn = alpn.trim()
  if (!trimmedAlpn) {
    throw new Error('INVALID_ALPN: alpn must not be empty')
  }
  const decoded = decodeIrohTicket(ticket)
  return encodeIrohTicket({ ...decoded, alpn: trimmedAlpn })
}

export function decodeIrohTicket(ticket: string): IrohTicketPayload {
  const trimmed = ticket.trim()
  if (!trimmed) {
    throw new Error('INVALID_TICKET: ticket must not be empty')
  }
  let parsed: unknown
  try {
    const json = Buffer.from(trimmed, 'base64url').toString('utf8')
    parsed = JSON.parse(json)
  } catch (err) {
    throw new Error(
      `INVALID_TICKET: failed to decode base64url JSON (${err instanceof Error ? err.message : String(err)})`,
    )
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('INVALID_TICKET: payload must be an object')
  }
  const obj = parsed as Record<string, unknown>
  if (obj.v !== 1) {
    throw new Error(`INVALID_TICKET: unsupported version ${String(obj.v)}`)
  }
  if (typeof obj.endpointId !== 'string' || obj.endpointId.trim().length === 0) {
    throw new Error('INVALID_TICKET: missing endpointId')
  }
  if (typeof obj.alpn !== 'string' || obj.alpn.trim().length === 0) {
    throw new Error('INVALID_TICKET: missing alpn')
  }
  const relayUrls = Array.isArray(obj.relayUrls)
    ? obj.relayUrls.filter((x): x is string => typeof x === 'string')
    : []
  const addrs = Array.isArray(obj.addrs)
    ? obj.addrs.filter((x): x is string => typeof x === 'string')
    : []

  return {
    v: 1,
    endpointId: obj.endpointId.trim().toLowerCase(),
    alpn: obj.alpn,
    relayUrls,
    addrs,
  }
}

export function normalizeEndpointId(endpointId: string): string {
  return endpointId.trim().toLowerCase()
}

export function loadOrCreateSecretKeyHex(secretKeyPath?: string): string {
  if (!secretKeyPath) {
    return randomBytes(32).toString('hex')
  }
  if (existsSync(secretKeyPath)) {
    const raw = readFileSync(secretKeyPath, 'utf8').trim()
    if (!HEX_64_RE.test(raw)) {
      throw new Error(`INVALID_SECRET_KEY: ${secretKeyPath} must contain 64 hex chars (32 bytes)`)
    }
    return raw.toLowerCase()
  }
  const generated = randomBytes(32).toString('hex')
  mkdirSync(dirname(secretKeyPath), { recursive: true })
  writeFileSync(secretKeyPath, `${generated}\n`, { encoding: 'utf8', mode: 0o600 })
  return generated
}
