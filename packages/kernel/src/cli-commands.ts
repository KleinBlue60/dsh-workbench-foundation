export const EXIT_OK = 0
export const EXIT_ERR = 1
export const EXIT_UNREACHABLE = 2

function parseFlags(argv: string[]) {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
      } else {
        const key = token.slice(2)
        const next = argv[i + 1]
        if (next !== undefined && !next.startsWith('--')) {
          flags[key] = next
          i++
        } else {
          flags[key] = true
        }
      }
    } else {
      positionals.push(token)
    }
  }
  return { flags, positionals }
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name]
  return typeof v === 'string' ? v : undefined
}

function boolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] === true || flags[name] === 'true' || flags[name] === '1'
}

function baseUrlFrom(flags: Record<string, string | boolean>): string {
  const raw = strFlag(flags, 'url') || process.env.WORKBENCH_URL || 'http://127.0.0.1:3090'
  return raw.replace(/\/+$/, '')
}

function tokenFrom(flags: Record<string, string | boolean>): string | undefined {
  return strFlag(flags, 'token') || process.env.WORKBENCH_LAUNCH_TOKEN || undefined
}

async function apiFetch<T = any>(
  baseUrl: string,
  path: string,
  token?: string,
  init?: RequestInit,
): Promise<{ ok: true; data: T } | { ok: false; code: number; message: string }> {
  let res: Response
  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(init?.headers as Record<string, string> | undefined),
    }
    if (token) {
      headers.Authorization = `Bearer ${token}`
    }
    res = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers,
    })
  } catch (err) {
    return {
      ok: false,
      code: EXIT_UNREACHABLE,
      message: `Unable to reach Workbench kernel at ${baseUrl}: ${err instanceof Error ? err.message : String(err)}`,
    }
  }

  let body: any
  try {
    body = await res.json()
  } catch {
    return {
      ok: false,
      code: EXIT_ERR,
      message: `Unexpected non-JSON response (HTTP ${res.status})`,
    }
  }

  if (!res.ok || (body && typeof body === 'object' && body.ok === false)) {
    const msg = body?.error?.message || body?.error || `HTTP ${res.status}`
    return { ok: false, code: EXIT_ERR, message: String(msg) }
  }
  return { ok: true, data: body as T }
}

function printOutput(jsonMode: boolean, data: unknown, humanText?: string) {
  if (jsonMode) {
    console.log(JSON.stringify({ ok: true, data }, null, 2))
  } else if (humanText !== undefined) {
    console.log(humanText)
  } else {
    console.log(JSON.stringify(data, null, 2))
  }
}

function printError(jsonMode: boolean, message: string, code: number): never {
  if (jsonMode) {
    console.log(JSON.stringify({ ok: false, code, error: message }))
  } else {
    console.error(`Error: ${message}`)
  }
  process.exit(code)
}

export async function runCliSubcommand(argv: string[]): Promise<number> {
  const { flags, positionals } = parseFlags(argv)
  const jsonMode = boolFlag(flags, 'json')
  const baseUrl = baseUrlFrom(flags)
  const token = tokenFrom(flags)
  const [group, sub] = positionals

  if (group === 'status') {
    const res = await apiFetch(baseUrl, '/api/health', token)
    if (!res.ok) printError(jsonMode, res.message, res.code)
    printOutput(
      jsonMode,
      res.data,
      `Kernel online at ${baseUrl} (mode=${res.data.mode}, port=${res.data.port})`,
    )
    return EXIT_OK
  }

  if (group === 'sync' && sub === 'resume') {
    const channelId = strFlag(flags, 'channel')
    if (!channelId) {
      printError(jsonMode, 'Usage: workbench sync resume --channel <id> [--after <seq>]', EXIT_ERR)
    }
    const after = strFlag(flags, 'after') || '0'
    const res = await apiFetch(
      baseUrl,
      `/api/sync/resume?channelId=${encodeURIComponent(channelId)}&afterChannelSeq=${encodeURIComponent(after)}`,
      token,
    )
    if (!res.ok) printError(jsonMode, res.message, res.code)
    printOutput(jsonMode, res.data)
    return EXIT_OK
  }

  printError(
    jsonMode,
    `Unknown command: ${positionals.join(' ') || '(empty)'}. Supported: start, status, sync resume`,
    EXIT_ERR,
  )
}
