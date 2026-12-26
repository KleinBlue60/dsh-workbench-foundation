import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DshSessionOrchestrator,
  HarnessPool,
  PreviewManager,
  TaskBoardEventBus,
  TaskBoardStore,
  cleanupCancelledTaskAttachments,
  cleanupExpiredStagedAttachments,
  createTaskBoardHttpHandler,
  listTaskAttachments,
  resolveAttachmentDiskPath,
  resolveMessageAttachments,
  resolveTaskAttachmentsDir,
  sniffAndValidateAttachment,
  type DshAttachmentsLike,
  type DshFileUploadsLike,
  type DshSessionControllerLike,
  type PromptContentPart,
} from '../src/index.js'

const cleanupFns: Array<() => Promise<void> | void> = []
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const typeBuf = Buffer.from(type, 'latin1')
  const crc = Buffer.alloc(4) // Structural check validates lengths, types & IEND boundary
  return Buffer.concat([len, typeBuf, data, crc])
}

function makeValidPng(
  width = 2,
  height = 2,
  options: { extraChunks?: Array<{ type: string; data: Buffer }>; trailing?: Buffer } = {},
): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const idatPayload = deflateSync(Buffer.alloc(Math.min(16, width * 3 + 1)))
  const chunks: Buffer[] = [sig, makePngChunk('IHDR', ihdr)]
  for (const extra of options.extraChunks ?? []) {
    chunks.push(makePngChunk(extra.type, extra.data))
  }
  chunks.push(makePngChunk('IDAT', idatPayload))
  chunks.push(makePngChunk('IEND', Buffer.alloc(0)))
  if (options.trailing) chunks.push(options.trailing)
  return Buffer.concat(chunks)
}

function makeValidJpeg(width = 64, height = 48, trailing?: Buffer): Buffer {
  const sof0 = Buffer.alloc(13)
  sof0[0] = 0xff
  sof0[1] = 0xc0
  sof0.writeUInt16BE(11, 2)
  sof0[4] = 8
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0[9] = 1
  const sos = Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x11, 0x22])
  const eoi = Buffer.from([0xff, 0xd9])
  return Buffer.concat([Buffer.from([0xff, 0xd8]), sof0, sos, eoi, ...(trailing ? [trailing] : [])])
}

function makeValidGif(width = 16, height = 16): Buffer {
  const buf = Buffer.alloc(14)
  buf.write('GIF89a', 0, 'latin1')
  buf.writeUInt16LE(width, 6)
  buf.writeUInt16LE(height, 8)
  buf[13] = 0x3b
  return buf
}

function makeValidWebpVp8l(width = 32, height = 24): Buffer {
  const body = Buffer.alloc(17)
  body.write('WEBP', 0, 'latin1')
  body.write('VP8L', 4, 'latin1')
  body.writeUInt32LE(5, 8)
  body[12] = 0x2f
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14)
  body.writeUInt32LE(bits >>> 0, 13)
  const header = Buffer.alloc(8)
  header.write('RIFF', 0, 'latin1')
  header.writeUInt32LE(body.length, 4)
  return Buffer.concat([header, body])
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; port: number }> {
  return new Promise((resolveSrv) => {
    const server = http.createServer(handler)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolveSrv({ server, port: typeof addr === 'object' && addr ? addr.port : 0 })
    })
  })
}

function rawHttp(
  port: number,
  path: string,
  options: { method?: string; headers?: Record<string, string>; body?: Buffer | string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer; json: Record<string, unknown> }> {
  return new Promise((resolveReq, rejectReq) => {
    const payload =
      options.body === undefined
        ? undefined
        : Buffer.isBuffer(options.body)
          ? options.body
          : Buffer.from(options.body, 'utf8')
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: {
          ...(payload ? { 'Content-Length': String(payload.byteLength) } : {}),
          ...options.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () => {
          const body = Buffer.concat(chunks)
          let json: Record<string, unknown> = {}
          try {
            json = body.length > 0 ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {}
          } catch {
            json = {}
          }
          resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body, json })
        })
      },
    )
    req.on('error', rejectReq)
    if (payload) req.write(payload)
    req.end()
  })
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitForCondition timed out')
    await new Promise((r) => setTimeout(r, 20))
  }
}

afterEach(async () => {
  while (cleanupFns.length > 0) await cleanupFns.pop()!()
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('R1 Pre-DSH Attachment Security Sniffing', () => {
  it('accepts valid PNG/JPEG/WebP/GIF/UTF-8 text and rejects SVG/HTML/JS, NUL bytes, pixel bombs, PNG metadata bombs & polyglots', () => {
    expect(sniffAndValidateAttachment(makeValidPng(64, 32), { declaredMime: 'image/png', originalName: 'a.png' })).toMatchObject({
      mimeType: 'image/png',
      width: 64,
      height: 32,
    })
    expect(sniffAndValidateAttachment(makeValidJpeg(120, 80), { declaredMime: 'image/jpeg', originalName: 'b.jpg' })).toMatchObject({
      mimeType: 'image/jpeg',
      width: 120,
      height: 80,
    })
    expect(sniffAndValidateAttachment(makeValidWebpVp8l(320, 240), { declaredMime: 'image/webp' })).toMatchObject({
      mimeType: 'image/webp',
      width: 320,
      height: 240,
    })
    expect(sniffAndValidateAttachment(makeValidGif(128, 64), { declaredMime: 'image/gif' })).toMatchObject({
      mimeType: 'image/gif',
      width: 128,
      height: 64,
    })
    expect(sniffAndValidateAttachment(Buffer.from('Hello 任务看板 UTF-8 日志\n', 'utf8'), { originalName: 'log.txt' })).toMatchObject({
      mimeType: 'text/plain',
      width: null,
      height: null,
    })

    // SVG / HTML / JS disguised as .png -> 415 ATTACHMENT_MIME_MISMATCH
    for (const bad of [
      { buf: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), name: 'fake.png', mime: 'image/png' },
      { buf: Buffer.from('<!doctype html><html><body><script>x()</script></body></html>'), name: 'page.png', mime: 'image/png' },
      { buf: Buffer.from('console.log(1)'), name: 'evil.js', mime: 'application/javascript' },
      { buf: Buffer.from([0x68, 0x69, 0x00, 0x21]), name: 'nul.txt', mime: 'text/plain' },
    ]) {
      expect(() =>
        sniffAndValidateAttachment(bad.buf, { declaredMime: bad.mime, originalName: bad.name }),
      ).toThrow(/ATTACHMENT_MIME_MISMATCH|Forbidden|NUL|markup/i)
    }

    // Pixel bombs: >8192 dim, >33.5M px, GIF >4096
    expect(() => sniffAndValidateAttachment(makeValidPng(20_000, 20_000))).toThrow(/8192|limit/i)
    expect(() => sniffAndValidateAttachment(makeValidPng(8000, 5000))).toThrow(/33500000|pixel/i)
    expect(() => sniffAndValidateAttachment(makeValidGif(4097, 100))).toThrow(/4096|limit/i)

    // PNG zTXt / iCCP cumulative metadata cap (> 256 KiB rejected, <= 256 KiB allowed)
    const okMetaPng = makeValidPng(16, 16, {
      extraChunks: [{ type: 'zTXt', data: Buffer.alloc(100 * 1024, 0x41) }],
    })
    expect(sniffAndValidateAttachment(okMetaPng).mimeType).toBe('image/png')

    const bombMetaPng = makeValidPng(16, 16, {
      extraChunks: [
        { type: 'zTXt', data: Buffer.alloc(150 * 1024, 0x41) },
        { type: 'iCCP', data: Buffer.alloc(120 * 1024, 0x42) },
      ],
    })
    expect(() => sniffAndValidateAttachment(bombMetaPng)).toThrow(/metadata chunks/i)

    // PNG IEND & JPEG EOI trailing-byte (Polyglot) rejection
    const pngPolyglot = makeValidPng(16, 16, { trailing: Buffer.from('<html>polyglot</html>') })
    expect(() => sniffAndValidateAttachment(pngPolyglot)).toThrow(/IEND.*polyglot/i)

    const jpegPolyglot = makeValidJpeg(32, 32, Buffer.from('PK\x03\x04zip-polyglot'))
    expect(() => sniffAndValidateAttachment(jpegPolyglot)).toThrow(/EOI.*polyglot/i)

    // GIF structural validation: real frame + extension + trailer passes, while <0x3b><payload>; polyglot rejected
    const structuredGif = Buffer.concat([
      Buffer.from('GIF89a', 'latin1'),
      Buffer.from([0x01, 0x00, 0x01, 0x00, 0x80, 0x00, 0x00]), // 1x1 + 2-color GCT (6 bytes)
      Buffer.from([0x00, 0x00, 0x00, 0xff, 0xff, 0xff]), // GCT
      Buffer.from([0x21, 0xf9, 0x04, 0x00, 0x00, 0x00, 0x00, 0x00]), // GCE
      Buffer.from([0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]), // Image descriptor
      Buffer.from([0x02, 0x02, 0x4c, 0x01, 0x00]), // LZW min code size + 2-byte sub-block + terminator
      Buffer.from([0x3b]), // Trailer
    ])
    expect(sniffAndValidateAttachment(structuredGif, { declaredMime: 'image/gif' })).toMatchObject({
      mimeType: 'image/gif',
      width: 1,
      height: 1,
    })
    const gifPolyglotEndingSemicolon = Buffer.concat([
      structuredGif,
      Buffer.from('<script>alert(1)</script>;', 'utf8'),
    ])
    expect(() => sniffAndValidateAttachment(gifPolyglotEndingSemicolon)).toThrow(/GIF trailer.*polyglot/i)
  })
})

describe('R1 Streaming Upload, 10.1 MiB Abort, 20-Way Quota Race, Auth Download & Cleanup', () => {
  it('streams octet-stream & multipart >256 KiB, aborts 10.1 MiB with 413, enforces 20-file atomic quota, and serves auth raw/thumb/304/Range', async () => {
    const dshHome = makeTempDir('tb-att-http-')
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store)
    let authMode: 'owner' | 'unauth' | 'viewer' = 'owner'
    const fakeThumbBytes = makeValidWebpVp8l(4, 4)
    const thumbSvc: DshAttachmentsLike = {
      async createThumbnail() {
        return { buffer: fakeThumbBytes, mimeType: 'image/webp' }
      },
    }
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      dshHome,
      getAttachmentsService: () => thumbSvc,
      connection: {
        admit: () => {
          if (authMode === 'unauth') return { rejection: 401 }
          if (authMode === 'viewer') return { peer: { principal: { kind: 'share-viewer' } } }
          return { peer: { principal: { kind: 'owner' } } }
        },
      },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => {
      void handler(req, res)
    })
    cleanupFns.push(async () => {
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    const proj = store.createProject({ name: 'AttProj', rootPath: dshHome, isGitRepo: false })
    const task = store.createTask({ projectId: proj.id, title: 'Attachment Upload Task' })

    // 1. Streaming octet-stream upload > 256 KiB (bypasses MAX_JSON_BODY_BYTES!)
    const bigText = Buffer.from('A'.repeat(320 * 1024), 'utf8')
    const upTxt = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent('中文日志.txt'),
        'X-File-Mime': 'text/plain',
      },
      body: bigText,
    })
    expect(upTxt.status).toBe(201)
    const txtAtt = upTxt.json.attachment as { id: string; sha256: string; storedRelPath: string; sizeBytes: number }
    expect(txtAtt.sizeBytes).toBe(bigText.length)
    expect(txtAtt.sha256).toBe(sha256Hex(bigText))
    expect(txtAtt.storedRelPath).not.toContain('中文日志') // UUID filename on disk

    // 2. Streaming multipart/form-data upload with preceding non-file field + PNG image
    const pngBytes = makeValidPng(640, 480)
    const boundary = '----WbTestBoundary98765'
    const mpBody = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello-field\r\n`),
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="screen.png"\r\nContent-Type: image/png\r\n\r\n`,
      ),
      pngBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ])
    const upMp = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      body: mpBody,
    })
    expect(upMp.status).toBe(201)
    const pngAtt = upMp.json.attachment as { id: string; sha256: string; width: number; height: number; thumbRelPath: string | null }
    expect(pngAtt.width).toBe(640)
    expect(pngAtt.height).toBe(480)
    expect(pngAtt.sha256).toBe(sha256Hex(pngBytes))
    expect(pngAtt.thumbRelPath).toContain('.thumb.webp')

    // 3. Reject disguised SVG (415) and 10.1 MiB upload (413) with zero orphan disk files
    const taskDir = resolveTaskAttachmentsDir(task.id, dshHome)
    const filesBeforeReject = readdirSync(taskDir).length
    const badSvg = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': 'evil.png',
        'X-File-Mime': 'image/png',
      },
      body: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    })
    expect(badSvg.status).toBe(415)
    expect(badSvg.json.code).toBe('ATTACHMENT_MIME_MISMATCH')

    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 128 * 1024, 0x41)
    const bigRes = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': 'huge.txt',
        'X-File-Mime': 'text/plain',
      },
      body: tooBig,
    })
    expect(bigRes.status).toBe(413)
    expect(bigRes.json.code).toBe('ATTACHMENT_TOO_LARGE')

    // Also test chunked streaming abort (without Content-Length) past 10 MiB
    const chunked413 = await new Promise<{ status: number; json: Record<string, unknown> }>((resolveReq, rejectReq) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: `/api/task-board/tasks/${task.id}/attachments`,
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Transfer-Encoding': 'chunked',
            'X-File-Name': 'stream-huge.txt',
            'X-File-Mime': 'text/plain',
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            resolveReq({ status: res.statusCode ?? 0, json: JSON.parse(text) as Record<string, unknown> })
          })
        },
      )
      req.on('error', rejectReq)
      const oneMb = Buffer.alloc(1024 * 1024, 0x42)
      for (let i = 0; i < 11; i += 1) req.write(oneMb)
      req.end()
    })
    expect(chunked413.status).toBe(413)
    expect(chunked413.json.code).toBe('ATTACHMENT_TOO_LARGE')
    expect(readdirSync(taskDir).length).toBe(filesBeforeReject)

    // 4. Path traversal protection
    const trav = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/..%2F..%2Fetc`)
    expect(trav.status).toBe(403)
    expect(() => resolveAttachmentDiskPath('../outside.png', dshHome)).toThrow(/escapes/i)

    // 5. Auth download: 401/403 blocked, owner raw -> no-store + attachment + nosniff + sandbox, thumb -> 304, Range -> 206
    authMode = 'unauth'
    expect((await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/${pngAtt.id}?variant=raw`)).status).toBe(401)
    authMode = 'viewer'
    expect((await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/${pngAtt.id}?variant=raw`)).status).toBe(403)
    authMode = 'owner'

    const rawDl = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/${pngAtt.id}?variant=raw`)
    expect(rawDl.status).toBe(200)
    expect(sha256Hex(rawDl.body)).toBe(sha256Hex(pngBytes))
    expect(rawDl.headers['cache-control']).toBe('private, no-store')
    expect(rawDl.headers['x-content-type-options']).toBe('nosniff')
    expect(rawDl.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(String(rawDl.headers['content-disposition'])).toContain('attachment;')

    const rangeDl = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/${pngAtt.id}?variant=raw`, {
      headers: { Range: 'bytes=0-7' },
    })
    expect(rangeDl.status).toBe(206)
    expect(rangeDl.body.length).toBe(8)
    expect(rangeDl.headers['content-range']).toBe(`bytes 0-7/${pngBytes.length}`)

    const thumbDl = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/${pngAtt.id}?variant=thumb`)
    expect(thumbDl.status).toBe(200)
    expect(thumbDl.body.equals(fakeThumbBytes)).toBe(true)
    expect(thumbDl.headers['content-type']).toBe('image/webp')
    expect(rawDl.headers['content-type']).toBe('image/png')
    expect(thumbDl.headers['cache-control']).toBe('private, no-cache')
    expect(typeof thumbDl.headers.etag).toBe('string')

    const thumb304 = await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments/${pngAtt.id}?variant=thumb`, {
      headers: { 'If-None-Match': String(thumbDl.headers.etag) },
    })
    expect(thumb304.status).toBe(304)
    expect(thumb304.body.length).toBe(0)

    // 6. Dual-read backward compat: link real attachment + preserve legacy string[] entry
    const msgRes = await rawHttp(port, `/api/task-board/tasks/${task.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        senderKind: 'human',
        senderId: 'owner',
        content: 'See attached screenshot',
        attachments: [pngAtt.id, 'legacy-pre-r1.png'],
      }),
    })
    expect(msgRes.status).toBe(201)
    const resolved = resolveMessageAttachments(store, task.id, [pngAtt.id, 'legacy-pre-r1.png'])
    expect(resolved[0]).toMatchObject({ kind: 'attachment', id: pngAtt.id })
    expect(resolved[0]?.kind === 'attachment' && resolved[0].attachment.state).toBe('linked')
    expect(resolved[1]).toEqual({ kind: 'legacy', name: 'legacy-pre-r1.png' })

    // 7. 20-way concurrent quota race on a fresh task (25 concurrent -> exactly 20 succeed, 5 get 507, 0 orphans!)
    const raceTask = store.createTask({ projectId: proj.id, title: 'Quota Race Task' })
    const smallPng = makeValidPng(8, 8)
    const raceResults = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        rawHttp(port, `/api/task-board/tasks/${raceTask.id}/attachments`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-File-Name': `race-${i}.png`,
            'X-File-Mime': 'image/png',
          },
          body: smallPng,
        }),
      ),
    )
    const okCount = raceResults.filter((r) => r.status === 201).length
    const quotaCount = raceResults.filter((r) => r.status === 507 && r.json.code === 'ATTACHMENT_QUOTA_EXCEEDED').length
    expect(okCount).toBe(20)
    expect(quotaCount).toBe(5)
    expect(listTaskAttachments(store, raceTask.id).length).toBe(20)
    // Each accepted image has 1 main file + 1 thumb file = 40 files; zero leftover files from rejected 5
    expect(readdirSync(resolveTaskAttachmentsDir(raceTask.id, dshHome)).length).toBe(40)
  })

  it('cleans up attachments ONLY on cancelled tasks (preserving junction targets) or 24h expired staged rows, NEVER on completed tasks', async () => {
    let clock = 1_000_000
    const dshHome = makeTempDir('tb-att-clean-')
    const externalTarget = makeTempDir('tb-att-junc-target-')
    writeFileSync(join(externalTarget, 'keep-me.txt'), 'IMPORTANT', 'utf8')

    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome, now: () => clock })
    const bus = new TaskBoardEventBus(store)
    const handler = createTaskBoardHttpHandler({
      store,
      bus,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => void handler(req, res))
    cleanupFns.push(async () => {
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    const proj = store.createProject({ name: 'CleanProj', rootPath: dshHome, isGitRepo: false })
    const doneTask = store.createTask({ projectId: proj.id, title: 'Completed Task' })
    const cancelTask = store.createTask({ projectId: proj.id, title: 'Cancelled Task' })
    const ttlTask = store.createTask({ projectId: proj.id, title: 'Orphan Staged Task' })

    const png = makeValidPng(16, 16)
    const uploadFor = async (tid: string, name: string) => {
      const r = await rawHttp(port, `/api/task-board/tasks/${tid}/attachments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': name, 'X-File-Mime': 'image/png' },
        body: png,
      })
      expect(r.status).toBe(201)
      return r.json.attachment as { id: string; storedRelPath: string }
    }

    const doneAtt = await uploadFor(doneTask.id, 'done.png')
    const cancelAtt = await uploadFor(cancelTask.id, 'cancel.png')
    const stagedOrphan = await uploadFor(ttlTask.id, 'orphan.png')
    const linkedKeep = await uploadFor(ttlTask.id, 'linked.png')

    // Link linkedKeep via message so 24h expiry skips it
    await rawHttp(port, `/api/task-board/tasks/${ttlTask.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ senderKind: 'human', senderId: 'owner', content: 'keep', attachments: [linkedKeep.id] }),
    })

    // Move doneTask -> done; completed task history MUST NEVER be deleted
    store.lockSpec({ taskId: doneTask.id, specText: 'done spec', autoQueue: true })
    store.claimTask({ taskId: doneTask.id, nodeId: 'n1', expectedSpecVersion: 1 })
    store.transitionStage({ taskId: doneTask.id, toStage: 'verifying' })
    store.transitionStage({ taskId: doneTask.id, toStage: 'testing' })
    store.transitionStage({ taskId: doneTask.id, toStage: 'done' })

    const skipDone = cleanupCancelledTaskAttachments(store, doneTask.id, dshHome)
    expect(skipDone.skipped).toBe(true)
    expect(existsSync(resolveAttachmentDiskPath(doneAtt.storedRelPath, dshHome))).toBe(true)

    // Place a directory junction/symlink inside cancelTask's attachments dir to verify detachNtfsJunctions safety
    const cancelDir = resolveTaskAttachmentsDir(cancelTask.id, dshHome)
    const junctionLink = join(cancelDir, 'linked-outside')
    try {
      symlinkSync(externalTarget, junctionLink, process.platform === 'win32' ? 'junction' : 'dir')
    } catch {
      // Ignore if environment disallows symlink
    }

    const cancelRes = await rawHttp(port, `/api/task-board/tasks/${cancelTask.id}/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'user_cancelled' }),
    })
    expect(cancelRes.status).toBe(200)
    expect(existsSync(cancelDir)).toBe(false)
    expect(existsSync(join(externalTarget, 'keep-me.txt'))).toBe(true) // Target untouched!
    expect(listTaskAttachments(store, cancelTask.id)).toHaveLength(0)
    expect(cancelAtt.id).toBeTruthy()

    // Advance clock past 24h -> orphan staged row cleaned, linked & done rows untouched
    clock += 25 * 60 * 60 * 1000
    const exp = cleanupExpiredStagedAttachments(store, { dshHome, nowMs: clock })
    expect(exp.deletedIds).toEqual([stagedOrphan.id])
    expect(existsSync(resolveAttachmentDiskPath(stagedOrphan.storedRelPath, dshHome))).toBe(false)
    expect(existsSync(resolveAttachmentDiskPath(linkedKeep.storedRelPath, dshHome))).toBe(true)
    expect(existsSync(resolveAttachmentDiskPath(doneAtt.storedRelPath, dshHome))).toBe(true)
  })
})

describe('R1 Orchestrator Multi-Modal Attachment Promotion & MODEL_DOES_NOT_SUPPORT_IMAGES Fallback', () => {
  it('promotes attachments via fileUploads receiptId and degrades cleanly on MODEL_DOES_NOT_SUPPORT_IMAGES', async () => {
    const dshHome = makeTempDir('tb-mm-home-')
    const projDir = makeTempDir('tb-mm-proj-')
    mkdirSync(projDir, { recursive: true })
    const store = new TaskBoardStore({ dbPath: ':memory:', dshHome })
    const bus = new TaskBoardEventBus(store, { heartbeatMs: 60_000 })
    const harnessPool = new HarnessPool(store)
    const previewManager = new PreviewManager(store, { dshHome })

    const promptCalls: PromptContentPart[][] = []
    let rejectImagesOnce = true
    const uploadedReceipts: string[] = []

    const fakeFileUploads: DshFileUploadsLike = {
      async uploadImageStream(input) {
        for await (const _chunk of input.stream) {
          // drain stream
        }
        const id = `rcpt_img_${uploadedReceipts.length + 1}`
        uploadedReceipts.push(`${input.sessionId}:${id}`)
        return { receiptId: id }
      },
      async uploadStream(input) {
        for await (const _chunk of input.stream) {
          // drain stream
        }
        const id = `rcpt_txt_${uploadedReceipts.length + 1}`
        uploadedReceipts.push(`${input.sessionId}:${id}`)
        return { receiptId: id }
      },
    }

    const fakeSc: DshSessionControllerLike = {
      async create() {
        return { sessionId: 'sess_mm_1' }
      },
      async prompt(req) {
        promptCalls.push(req.content)
        if (rejectImagesOnce && req.content.some((p) => p.type === 'file' && p.mimeType?.startsWith('image/'))) {
          rejectImagesOnce = false
          const err = new Error('MODEL_DOES_NOT_SUPPORT_IMAGES: text-only model') as Error & { code?: string }
          err.code = 'MODEL_DOES_NOT_SUPPORT_IMAGES'
          throw err
        }
        return { accepted: true }
      },
      async wait() {
        return {
          reason: 'idle',
          state: { cursor: 1, running: false },
          output: {
            records: [
              {
                type: 'event',
                event: {
                  type: 'assistant/message',
                  data: { message: { content: [{ type: 'text', text: '已读取只读附件句柄并完成分析。' }] } },
                },
              },
            ],
          },
        }
      },
    }

    const apiHandler = createTaskBoardHttpHandler({
      store,
      bus,
      harnessPool,
      previewManager,
      dshHome,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      apiPrefix: '/api/task-board',
    })
    const { server, port } = await startServer((req, res) => void apiHandler(req, res))

    store.upsertNode({ id: 'dsh:default', displayName: 'Local', kind: 'dsh_local', connState: 'active_online' })
    const proj = store.createProject({ name: 'MM', rootPath: projDir, isGitRepo: false })
    const task = store.createTask({ projectId: proj.id, title: 'Inspect screenshot' })

    // Upload an image and a text log BEFORE starting orchestrator
    await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'ui-bug.png', 'X-File-Mime': 'image/png' },
      body: makeValidPng(32, 32),
    })
    await rawHttp(port, `/api/task-board/tasks/${task.id}/attachments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': 'stack.txt', 'X-File-Mime': 'text/plain' },
      body: Buffer.from('TypeError: boom\n', 'utf8'),
    })

    const orchestrator = new DshSessionOrchestrator({
      store,
      bus,
      harnessPool,
      previewManager,
      sessionController: fakeSc,
      fileUploads: fakeFileUploads,
      dshHome,
    })
    orchestrator.start()
    cleanupFns.push(async () => {
      orchestrator.stop()
      harnessPool.stop()
      await previewManager.stop()
      bus.disposeAll()
      await new Promise<void>((r) => server.close(() => r()))
      store.close()
    })

    orchestrator.retryTask(task.id)
    await waitForCondition(() => store.listMessages(task.id).some((m) => m.senderKind === 'ai'))

    // First attempt carried promoted file receipts; second attempt degraded image to read-only text handle!
    expect(uploadedReceipts).toEqual(['sess_mm_1:rcpt_img_1', 'sess_mm_1:rcpt_txt_2'])
    expect(promptCalls.length).toBe(2)
    expect(promptCalls[0]!.some((p) => p.type === 'file' && p.receiptId === 'rcpt_img_1')).toBe(true)
    expect(promptCalls[0]!.some((p) => p.type === 'file' && p.receiptId === 'rcpt_txt_2')).toBe(true)
    expect(promptCalls[1]!.some((p) => p.type === 'image')).toBe(false)
    expect(promptCalls[1]!.some((p) => p.type === 'text' && p.text.includes('只读附件句柄') && p.text.includes('ui-bug.png'))).toBe(true)
    expect(promptCalls[1]!.some((p) => p.type === 'file' && p.receiptId === 'rcpt_txt_2')).toBe(true)
  })
})
