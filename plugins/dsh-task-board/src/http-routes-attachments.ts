import { createHash, randomUUID } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  MAX_ATTACHMENT_BYTES,
  buildAttachmentContentDisposition,
  sanitizeAttachmentFilename,
  sniffAndValidateAttachment,
} from './attachment-security.js'
import {
  buildAttachmentRelPath,
  deleteStagedAttachment,
  ensureTaskAttachmentsDir,
  getTaskAttachment,
  listTaskAttachments,
  reserveAndInsertAttachment,
  resolveAttachmentDiskPath,
} from './store-attachments.js'
import type { TaskBoardStore } from './store.js'
import { BoardDomainError } from './types.js'
import { assertInsideRoot, sanitizePathSegment } from './worktree-manager.js'

const MAX_THUMBNAIL_BYTES = 256 * 1024
const SMALL_IMAGE_THUMB_FALLBACK_BYTES = 200 * 1024
const MAX_MULTIPART_HEADER_BYTES = 64 * 1024

export interface DshAttachmentsLike {
  createThumbnail?: (input: {
    buffer: Buffer
    mimeType: string
    maxDimension: number
  }) =>
    | Promise<{ buffer: Buffer; mimeType?: string } | Buffer | null>
    | { buffer: Buffer; mimeType?: string }
    | Buffer
    | null
  normalizeImage?: (input: {
    buffer: Buffer
    mimeType: string
    maxDimension?: number
  }) =>
    | Promise<{ buffer: Buffer; mimeType?: string } | Buffer | null>
    | { buffer: Buffer; mimeType?: string }
    | Buffer
    | null
}

export interface AttachmentRouteDeps {
  store: TaskBoardStore
  dshHome?: string
  getAttachmentsService?: () => DshAttachmentsLike | undefined
  safeDecodeParam: (raw: string) => string
  sendJson: (res: ServerResponse, status: number, body: unknown) => void
}

function safeUnlink(path: string | null): void {
  if (!path) return
  try {
    if (existsSync(path)) unlinkSync(path)
  } catch {
    // Best-effort temp cleanup
  }
}

function decodeHeaderFilename(rawHeader: string | string[] | undefined): string {
  const raw = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader
  if (!raw) return 'attachment'
  try {
    return sanitizeAttachmentFilename(decodeURIComponent(raw))
  } catch {
    return sanitizeAttachmentFilename(raw)
  }
}

function readSingleHeader(req: IncomingMessage, name: string): string {
  const v = req.headers[name]
  if (typeof v === 'string') return v.trim()
  if (Array.isArray(v) && typeof v[0] === 'string') return v[0].trim()
  return ''
}

function extractMultipartBoundary(contentType: string): string | null {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)
  const boundary = (m?.[1] ?? m?.[2] ?? '').trim()
  if (!boundary || boundary.length > 128) return null
  return boundary
}

function parsePartHeaderMeta(headerBlock: string): {
  filename: string | null
  mimeType: string
} {
  let filename: string | null = null
  let mimeType = ''
  for (const line of headerBlock.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon < 0) continue
    const k = line.slice(0, colon).trim().toLowerCase()
    const v = line.slice(colon + 1).trim()
    if (k === 'content-disposition') {
      const extMatch = /filename\*=(?:UTF-8''|utf-8'')([^;\r\n]+)/i.exec(v)
      if (extMatch?.[1]) {
        try {
          filename = sanitizeAttachmentFilename(decodeURIComponent(extMatch[1].trim()))
        } catch {
          filename = sanitizeAttachmentFilename(extMatch[1].trim())
        }
      } else {
        const plainMatch = /filename="([^"]*)"|filename=([^;\s]+)/i.exec(v)
        const rawName = plainMatch?.[1] ?? plainMatch?.[2]
        if (rawName !== undefined) filename = sanitizeAttachmentFilename(rawName)
      }
    } else if (k === 'content-type') {
      mimeType = v.split(';', 1)[0]?.trim().toLowerCase() ?? ''
    }
  }
  return { filename, mimeType }
}

interface StreamUploadResult {
  tempPath: string
  sizeBytes: number
  sha256: string
  originalName: string
  declaredMime: string
}

async function destroyWriteStreamAndUnlink(
  ws: ReturnType<typeof createWriteStream>,
  tempPath: string,
): Promise<void> {
  ws.on('error', () => {})
  if (!ws.closed) {
    await new Promise<void>((resolveClose) => {
      const done = () => resolveClose()
      ws.once('close', done)
      ws.destroy()
      if (ws.closed) resolveClose()
    })
  }
  safeUnlink(tempPath)
}

async function closeWriteStream(ws: ReturnType<typeof createWriteStream>): Promise<void> {
  if (ws.closed || ws.destroyed) return
  await new Promise<void>((resolveEnd, rejectEnd) => {
    ws.once('finish', resolveEnd)
    ws.once('error', rejectEnd)
    ws.end()
  })
}

async function streamOctetBodyToTemp(
  req: IncomingMessage,
  tempPath: string,
  originalName: string,
  declaredMime: string,
): Promise<StreamUploadResult> {
  const rawContentLen = Number(readSingleHeader(req, 'content-length'))
  if (Number.isFinite(rawContentLen) && rawContentLen > MAX_ATTACHMENT_BYTES) {
    throw new BoardDomainError(
      'ATTACHMENT_TOO_LARGE',
      `Attachment exceeds ${MAX_ATTACHMENT_BYTES} B limit`,
      413,
      { contentLength: rawContentLen, maxBytes: MAX_ATTACHMENT_BYTES },
    )
  }

  const ws = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
  const hash = createHash('sha256')
  let totalBytes = 0

  try {
    await new Promise<void>((resolveRead, rejectRead) => {
      let settled = false
      const cleanup = () => {
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onErr)
        ws.off('error', onErr)
      }
      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        rejectRead(err)
      }
      const onErr = (err: Error) => fail(err)
      const onEnd = () => {
        if (settled) return
        settled = true
        cleanup()
        resolveRead()
      }
      const onData = (rawChunk: Buffer | string) => {
        if (settled) return
        const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        totalBytes += buf.byteLength
        if (totalBytes > MAX_ATTACHMENT_BYTES) {
          req.pause()
          fail(
            new BoardDomainError(
              'ATTACHMENT_TOO_LARGE',
              `Attachment upload aborted past ${MAX_ATTACHMENT_BYTES} B limit`,
              413,
              { sizeBytes: totalBytes, maxBytes: MAX_ATTACHMENT_BYTES },
            ),
          )
          return
        }
        hash.update(buf)
        if (!ws.write(buf)) {
          req.pause()
          ws.once('drain', () => {
            if (!settled) req.resume()
          })
        }
      }
      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onErr)
      ws.once('error', onErr)
    })

    await closeWriteStream(ws)
    return {
      tempPath,
      sizeBytes: totalBytes,
      sha256: hash.digest('hex'),
      originalName,
      declaredMime,
    }
  } catch (err) {
    await destroyWriteStreamAndUnlink(ws, tempPath)
    throw err
  }
}

async function streamMultipartFileToTemp(
  req: IncomingMessage,
  tempPath: string,
  boundary: string,
  fallbackName: string,
  fallbackMime: string,
): Promise<StreamUploadResult> {
  const openMarker = Buffer.from(`--${boundary}`)
  const bodyBoundary = Buffer.from(`\r\n--${boundary}`)
  const headerSep = Buffer.from('\r\n\r\n')

  const ws = createWriteStream(tempPath, { flags: 'wx', mode: 0o600 })
  const hash = createHash('sha256')
  let state: 'FIND_PART' | 'SKIP_FIELD' | 'STREAM_FILE' | 'DONE' = 'FIND_PART'
  let carry: Buffer = Buffer.alloc(0)
  let totalFileBytes = 0
  let fileName = fallbackName
  let partMime = fallbackMime

  try {
    await new Promise<void>((resolveRead, rejectRead) => {
      let settled = false
      const cleanup = () => {
        req.off('data', onData)
        req.off('end', onEnd)
        req.off('error', onErr)
        ws.off('error', onErr)
      }
      const fail = (err: unknown) => {
        if (settled) return
        settled = true
        cleanup()
        rejectRead(err)
      }
      const done = () => {
        if (settled) return
        settled = true
        cleanup()
        resolveRead()
      }
      const onErr = (err: Error) => fail(err)
      const onEnd = () => {
        if (state !== 'DONE') {
          fail(new BoardDomainError('INVALID_INPUT', 'Truncated or missing multipart file boundary', 400))
          return
        }
        done()
      }
      const appendFileBytes = (slice: Buffer): boolean => {
        if (slice.length === 0) return true
        totalFileBytes += slice.length
        if (totalFileBytes > MAX_ATTACHMENT_BYTES) {
          req.pause()
          fail(
            new BoardDomainError(
              'ATTACHMENT_TOO_LARGE',
              `Multipart attachment aborted past ${MAX_ATTACHMENT_BYTES} B limit`,
              413,
              { sizeBytes: totalFileBytes, maxBytes: MAX_ATTACHMENT_BYTES },
            ),
          )
          return false
        }
        hash.update(slice)
        if (!ws.write(slice)) {
          req.pause()
          ws.once('drain', () => {
            if (!settled) req.resume()
          })
        }
        return true
      }

      const onData = (rawChunk: Buffer | string) => {
        if (settled || state === 'DONE') return
        const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk)
        carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk

        while (state === 'FIND_PART' || state === 'SKIP_FIELD') {
          if (state === 'SKIP_FIELD') {
            const nextIdx = carry.indexOf(bodyBoundary)
            if (nextIdx < 0) {
              if (carry.length > MAX_MULTIPART_HEADER_BYTES) {
                fail(new BoardDomainError('INVALID_INPUT', 'Multipart text field exceeds 64 KiB', 400))
              }
              return
            }
            carry = carry.subarray(nextIdx + 2)
            state = 'FIND_PART'
            continue
          }

          const bIdx = carry.indexOf(openMarker)
          if (bIdx < 0) {
            if (carry.length > MAX_MULTIPART_HEADER_BYTES) {
              fail(new BoardDomainError('INVALID_INPUT', 'Malformed multipart upload boundary', 400))
            }
            return
          }
          const afterBoundary = bIdx + openMarker.length
          if (carry.length < afterBoundary + 2) return
          if (carry[afterBoundary] === 0x2d && carry[afterBoundary + 1] === 0x2d) {
            fail(new BoardDomainError('INVALID_INPUT', 'Multipart form contains no file part', 400))
            return
          }
          const headerStart =
            carry[afterBoundary] === 0x0d && carry[afterBoundary + 1] === 0x0a
              ? afterBoundary + 2
              : afterBoundary
          const sepIdx = carry.indexOf(headerSep, headerStart)
          if (sepIdx < 0) {
            if (carry.length - headerStart > MAX_MULTIPART_HEADER_BYTES) {
              fail(new BoardDomainError('INVALID_INPUT', 'Multipart part headers exceed 64 KiB', 400))
            }
            return
          }
          const headerText = carry.subarray(headerStart, sepIdx).toString('utf8')
          const meta = parsePartHeaderMeta(headerText)
          carry = carry.subarray(sepIdx + headerSep.length)
          if (meta.filename !== null) {
            fileName = meta.filename
            partMime = meta.mimeType || partMime
            state = 'STREAM_FILE'
            break
          }
          state = 'SKIP_FIELD'
        }

        if (state === 'STREAM_FILE') {
          const endIdx = carry.indexOf(bodyBoundary)
          if (endIdx >= 0) {
            if (!appendFileBytes(carry.subarray(0, endIdx))) return
            state = 'DONE'
            carry = Buffer.alloc(0)
            req.resume()
            done()
            return
          }
          const safeFlushLen = Math.max(0, carry.length - bodyBoundary.length)
          if (safeFlushLen > 0) {
            if (!appendFileBytes(carry.subarray(0, safeFlushLen))) return
            carry = carry.subarray(safeFlushLen)
          }
        }
      }

      req.on('data', onData)
      req.once('end', onEnd)
      req.once('error', onErr)
      ws.once('error', onErr)
    })

    await closeWriteStream(ws)
    return {
      tempPath,
      sizeBytes: totalFileBytes,
      sha256: hash.digest('hex'),
      originalName: fileName,
      declaredMime: partMime,
    }
  } catch (err) {
    await destroyWriteStreamAndUnlink(ws, tempPath)
    throw err
  }
}

async function generateOptionalThumbnail(
  svc: DshAttachmentsLike | undefined,
  buf: Buffer,
  mimeType: string,
): Promise<{ buffer: Buffer; ext: string } | null> {
  if (!svc || !mimeType.startsWith('image/')) return null
  try {
    const raw =
      typeof svc.createThumbnail === 'function'
        ? await svc.createThumbnail({ buffer: buf, mimeType, maxDimension: 320 })
        : typeof svc.normalizeImage === 'function'
          ? await svc.normalizeImage({ buffer: buf, mimeType, maxDimension: 320 })
          : null
    if (!raw) return null
    const thumbBuf = Buffer.isBuffer(raw) ? raw : raw.buffer
    if (!Buffer.isBuffer(thumbBuf) || thumbBuf.length === 0 || thumbBuf.length > MAX_THUMBNAIL_BYTES) {
      return null
    }
    const thumbMime = (!Buffer.isBuffer(raw) && raw.mimeType) || mimeType
    const ext =
      thumbMime === 'image/webp'
        ? 'webp'
        : thumbMime === 'image/jpeg'
          ? 'jpg'
          : thumbMime === 'image/gif'
            ? 'gif'
            : 'png'
    return { buffer: thumbBuf, ext }
  } catch {
    return null
  }
}

function parseByteRange(
  rangeHeader: string,
  totalSize: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim())
  if (!m) return null
  const [, rawStart, rawEnd] = m
  if (!rawStart && !rawEnd) return 'unsatisfiable'
  let start: number
  let end: number
  if (!rawStart) {
    const suffix = Number(rawEnd)
    if (!Number.isInteger(suffix) || suffix <= 0) return 'unsatisfiable'
    start = Math.max(0, totalSize - suffix)
    end = totalSize - 1
  } else {
    start = Number(rawStart)
    end = rawEnd ? Number(rawEnd) : totalSize - 1
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= totalSize || end < start) {
      return 'unsatisfiable'
    }
    end = Math.min(end, totalSize - 1)
  }
  return { start, end }
}

function resolveThumbContentTypeFromRelPath(relPath: string, fallbackMime: string): string {
  const lower = relPath.toLowerCase()
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.gif')) return 'image/gif'
  return fallbackMime
}

async function pipeFileToResponse(
  diskPath: string,
  res: ServerResponse,
  range?: { start: number; end: number },
): Promise<void> {
  await new Promise<void>((resolveStream, rejectStream) => {
    const rs = range
      ? createReadStream(diskPath, { start: range.start, end: range.end })
      : createReadStream(diskPath)
    let settled = false
    const onClose = () => {
      if (!rs.destroyed) rs.destroy()
      if (!settled) {
        settled = true
        resolveStream()
      }
    }
    const onFinish = () => {
      if (!settled) {
        settled = true
        resolveStream()
      }
    }
    const onError = (err: Error) => {
      if (!settled) {
        settled = true
        rejectStream(err)
      }
    }
    rs.once('error', onError)
    res.once('close', onClose)
    res.once('finish', onFinish)
    rs.pipe(res)
  })
}

function assertCleanPathSegment(raw: string, label: string): string {
  if (raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\x00')) {
    throw new BoardDomainError('WORKTREE_BOUNDARY_VIOLATION', `Invalid ${label} path segment`, 403)
  }
  return sanitizePathSegment(raw, label)
}

/**
 * Handles R1 real binary attachment routes:
 * - `GET /tasks/:id/attachments`
 * - `POST /tasks/:id/attachments` (streaming octet-stream & multipart/form-data, bypasses 256 KiB JSON cap)
 * - `GET /tasks/:id/attachments/:attId?variant=thumb|raw` (owner-authenticated, nosniff, sandbox CSP, Range, 304)
 * - `DELETE /tasks/:id/attachments/:attId` (staged only)
 */
export async function handleAttachmentRoute(
  deps: AttachmentRouteDeps,
  method: string,
  subPath: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  // Reject any path traversal attempt targeting /tasks/.../attachments/...
  if (
    subPath.includes('/attachments') &&
    (/(?:^|\/)\.\.(?:\/|$)/.test(subPath) || /%2e%2e/i.test(req.url ?? ''))
  ) {
    deps.sendJson(res, 403, {
      ok: false,
      code: 'WORKTREE_BOUNDARY_VIOLATION',
      error: 'Path traversal in attachment route is forbidden',
    })
    return true
  }

  const listOrUploadMatch = /^\/tasks\/([^/]+)\/attachments$/.exec(subPath)
  if (listOrUploadMatch?.[1]) {
    const taskId = assertCleanPathSegment(deps.safeDecodeParam(listOrUploadMatch[1]), 'taskId')

    if (method === 'GET') {
      const task = deps.store.getTask(taskId)
      if (!task) {
        deps.sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
        return true
      }
      deps.sendJson(res, 200, { ok: true, attachments: listTaskAttachments(deps.store, taskId) })
      return true
    }

    if (method === 'POST') {
      const task = deps.store.getTask(taskId)
      if (!task) {
        deps.sendJson(res, 404, { ok: false, code: 'NOT_FOUND', error: `Task "${taskId}" not found` })
        return true
      }
      if (task.stage === 'cancelled') {
        deps.sendJson(res, 409, {
          ok: false,
          code: 'CONFLICT',
          error: `Cannot upload attachment to cancelled task "${taskId}"`,
        })
        return true
      }

      const taskDir = ensureTaskAttachmentsDir(taskId, deps.dshHome)
      const uuid = randomUUID()
      const tempPath = assertInsideRoot(join(taskDir, `.tmp-${uuid}`), taskDir, 'tempAttachment')
      const contentType = readSingleHeader(req, 'content-type')
      const headerName = decodeHeaderFilename(req.headers['x-file-name'])
      const headerMime = readSingleHeader(req, 'x-file-mime') || contentType.split(';', 1)[0]?.trim() || ''

      let finalPath: string | null = null
      let thumbPath: string | null = null
      try {
        const boundary = contentType.toLowerCase().startsWith('multipart/form-data')
          ? extractMultipartBoundary(contentType)
          : null
        if (contentType.toLowerCase().startsWith('multipart/form-data') && !boundary) {
          throw new BoardDomainError('INVALID_INPUT', 'Missing multipart/form-data boundary', 400)
        }

        const streamed = boundary
          ? await streamMultipartFileToTemp(req, tempPath, boundary, headerName, readSingleHeader(req, 'x-file-mime'))
          : await streamOctetBodyToTemp(req, tempPath, headerName, headerMime)

        // Pre-DSH strict magic-bytes, pixel-bomb, PNG metadata & polyglot validation
        const rawBuf = readFileSync(streamed.tempPath)
        const meta = sniffAndValidateAttachment(rawBuf, {
          declaredMime: streamed.declaredMime,
          originalName: streamed.originalName,
        })

        const storedFileName = `${uuid}.${meta.extension}`
        const storedRelPath = buildAttachmentRelPath(taskId, storedFileName)
        finalPath = resolveAttachmentDiskPath(storedRelPath, deps.dshHome)
        renameSync(streamed.tempPath, finalPath)

        // Optional post-validation 320px thumbnail generation + safe fallback
        let thumbRelPath: string | null = null
        if (meta.mimeType.startsWith('image/')) {
          const generated = await generateOptionalThumbnail(
            deps.getAttachmentsService?.(),
            rawBuf,
            meta.mimeType,
          )
          if (generated) {
            const thumbFileName = `${uuid}.thumb.${generated.ext}`
            thumbRelPath = buildAttachmentRelPath(taskId, thumbFileName)
            thumbPath = resolveAttachmentDiskPath(thumbRelPath, deps.dshHome)
            writeFileSync(thumbPath, generated.buffer, { mode: 0o600 })
          } else if (meta.sizeBytes <= SMALL_IMAGE_THUMB_FALLBACK_BYTES) {
            thumbRelPath = storedRelPath
          }
        }

        const attachment = reserveAndInsertAttachment(deps.store, {
          taskId,
          originalName: sanitizeAttachmentFilename(streamed.originalName),
          storedRelPath,
          thumbRelPath,
          mimeType: meta.mimeType,
          sizeBytes: meta.sizeBytes,
          width: meta.width,
          height: meta.height,
          sha256: streamed.sha256,
        })
        deps.sendJson(res, 201, { ok: true, attachment })
        return true
      } catch (err) {
        safeUnlink(tempPath)
        safeUnlink(finalPath)
        safeUnlink(thumbPath)
        if (err instanceof BoardDomainError && err.httpStatus === 413) {
          const payload = Buffer.from(
            JSON.stringify({
              ok: false,
              code: err.code,
              error: err.message,
              details: err.details,
            }),
            'utf8',
          )
          // Discard unread body bytes in O(1) memory without triggering premature Windows TCP RST
          // while the client flushes its send buffer; hard-destroy infinite streams after 2s.
          if (!req.complete) {
            const drainCap = setTimeout(() => {
              if (!req.complete) req.socket?.destroy()
            }, 2_000)
            drainCap.unref?.()
            req.once('end', () => clearTimeout(drainCap))
            req.once('close', () => clearTimeout(drainCap))
            req.resume()
          }
          res.writeHead(413, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Length': String(payload.byteLength),
          })
          res.end(payload)
          return true
        }
        throw err
      }
    }
  }

  const itemMatch = /^\/tasks\/([^/]+)\/attachments\/([^/]+)$/.exec(subPath)
  if (itemMatch?.[1] && itemMatch?.[2]) {
    const taskId = assertCleanPathSegment(deps.safeDecodeParam(itemMatch[1]), 'taskId')
    const attId = assertCleanPathSegment(deps.safeDecodeParam(itemMatch[2]), 'attId')

    if (method === 'DELETE') {
      const deleted = deleteStagedAttachment(deps.store, taskId, attId, deps.dshHome)
      deps.sendJson(res, 200, { ok: true, deleted })
      return true
    }

    if (method === 'GET' || method === 'HEAD') {
      const att = getTaskAttachment(deps.store, taskId, attId)
      if (!att) {
        deps.sendJson(res, 404, {
          ok: false,
          code: 'ATTACHMENT_NOT_FOUND',
          error: `Attachment "${attId}" not found`,
        })
        return true
      }

      const rawVariant = url.searchParams.get('variant')
      const variant: 'thumb' | 'raw' = rawVariant === 'thumb' ? 'thumb' : 'raw'
      const chosenRel =
        variant === 'thumb' && att.thumbRelPath ? att.thumbRelPath : att.storedRelPath
      const diskPath = resolveAttachmentDiskPath(chosenRel, deps.dshHome)
      if (!existsSync(diskPath)) {
        deps.sendJson(res, 404, {
          ok: false,
          code: 'ATTACHMENT_NOT_FOUND',
          error: `Attachment binary for "${attId}" is missing`,
        })
        return true
      }

      const st = statSync(diskPath)
      const isTranscodedThumb = Boolean(
        att.thumbRelPath &&
          chosenRel === att.thumbRelPath &&
          att.thumbRelPath !== att.storedRelPath,
      )
      const baseMime = isTranscodedThumb
        ? resolveThumbContentTypeFromRelPath(chosenRel, att.mimeType)
        : att.mimeType
      const contentType =
        baseMime === 'text/plain' ? 'text/plain; charset=utf-8' : baseMime
      const commonHeaders: Record<string, string> = {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Accept-Ranges': 'bytes',
      }

      if (variant === 'raw') {
        commonHeaders['Cache-Control'] = 'private, no-store'
        commonHeaders['Content-Disposition'] = buildAttachmentContentDisposition(
          att.originalName,
          'attachment',
        )
      } else {
        const etag = `"${att.sha256.slice(0, 24)}-thumb"`
        commonHeaders['Cache-Control'] = 'private, no-cache'
        commonHeaders.ETag = etag
        commonHeaders['Content-Disposition'] = buildAttachmentContentDisposition(
          att.originalName,
          'inline',
        )
        const inm = readSingleHeader(req, 'if-none-match')
        if (inm === etag || inm === `W/${etag}`) {
          res.writeHead(304, commonHeaders)
          res.end()
          return true
        }
      }

      const rangeHeader = readSingleHeader(req, 'range')
      if (rangeHeader) {
        const parsed = parseByteRange(rangeHeader, st.size)
        if (parsed === 'unsatisfiable') {
          res.writeHead(416, { ...commonHeaders, 'Content-Range': `bytes */${st.size}` })
          res.end()
          return true
        }
        if (parsed) {
          const chunkLen = parsed.end - parsed.start + 1
          res.writeHead(206, {
            ...commonHeaders,
            'Content-Range': `bytes ${parsed.start}-${parsed.end}/${st.size}`,
            'Content-Length': String(chunkLen),
          })
          if (method === 'HEAD') {
            res.end()
            return true
          }
          await pipeFileToResponse(diskPath, res, parsed)
          return true
        }
      }

      res.writeHead(200, { ...commonHeaders, 'Content-Length': String(st.size) })
      if (method === 'HEAD') {
        res.end()
        return true
      }
      await pipeFileToResponse(diskPath, res)
      return true
    }
  }

  return false
}
