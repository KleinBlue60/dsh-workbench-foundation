import { lstatSync, realpathSync, type Stats } from 'node:fs'
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'

function errCode(err: unknown): string | undefined {
  return err && typeof err === 'object' && 'code' in err
    ? String((err as { code?: unknown }).code)
    : undefined
}

/**
 * Canonical lexical containment check (always resolves both paths before comparison).
 */
export function isWithinPath(targetPath: string, rootPath: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p)
  const t = norm(resolve(targetPath))
  const r = norm(resolve(rootPath))
  const prefix = r.endsWith(sep) ? r : r + sep
  return t === r || t.startsWith(prefix)
}

/**
 * Resolves the physical root path via `realpathSync`, walking up to the deepest
 * existing ancestor if `absRoot` does not exist yet while rejecting dangling symlinks.
 */
export function resolveRealRoot(absRoot: string): string | null {
  try {
    lstatSync(absRoot)
    return realpathSync(absRoot)
  } catch (err: unknown) {
    if (errCode(err) !== 'ENOENT') return null
    try {
      lstatSync(absRoot)
      // lstatSync succeeded while realpathSync threw ENOENT -> dangling symlink at root
      return null
    } catch {
      // Directory doesn't exist yet; resolve deepest existing ancestor
    }
    const parts: string[] = []
    let cur = absRoot
    while (true) {
      const parent = dirname(cur)
      if (parent === cur) return absRoot
      parts.unshift(basename(cur))
      cur = parent
      try {
        lstatSync(cur)
        const realParent = realpathSync(cur)
        return join(realParent, ...parts)
      } catch (e: unknown) {
        if (errCode(e) !== 'ENOENT') return null
        try {
          lstatSync(cur)
          return null
        } catch {
          // Walk up further
        }
      }
    }
  }
}

/**
 * Canonical path-fencing primitive (`comp-sandbox` & plugin server isolation SSOT).
 *
 * Resolves `relPath` strictly inside `rootDir` with both lexical prefix checking
 * and segment-by-segment `lstatSync` + `realpathSync` symlink containment
 * (blocking valid, chained, and dangling symlink/junction escapes).
 */
export function safeJoin(rootDir: string, relPath: string): string | null {
  if (!rootDir || typeof relPath !== 'string') return null
  if (relPath.includes('\0') || /^[a-zA-Z]:/.test(relPath) || /^[/\\]{2}/.test(relPath)) {
    return null
  }
  const absRoot = resolve(rootDir)
  const cleanRel = normalize(relPath).replace(/^([/\\])+/, '')
  const lexicalTarget = resolve(absRoot, cleanRel)
  if (!isWithinPath(lexicalTarget, absRoot)) {
    return null
  }

  const realRoot = resolveRealRoot(absRoot)
  if (!realRoot) return null

  const relSegments = relative(absRoot, lexicalTarget)
    .split(sep)
    .filter((s) => s.length > 0 && s !== '.')

  let cur = absRoot
  for (const seg of relSegments) {
    cur = join(cur, seg)
    let lst: Stats
    try {
      lst = lstatSync(cur)
    } catch (err: unknown) {
      if (errCode(err) === 'ENOENT') break
      return null
    }
    if (!lst) return null
    try {
      const realCur = realpathSync(cur)
      if (!isWithinPath(realCur, realRoot)) {
        return null
      }
    } catch {
      return null
    }
  }

  return lexicalTarget
}

/**
 * Checks whether `candidatePath` (relative to `rootDir` or absolute) stays safely within `rootDir`.
 */
export function checkPathWithinRoot(
  rootDir: string,
  candidatePath: string,
): { allowed: boolean; resolvedPath?: string; reason?: string } {
  if (!candidatePath || candidatePath.includes('\0')) {
    return { allowed: false, reason: 'Invalid path' }
  }
  const absRoot = resolve(rootDir)
  const rel = isAbsolute(candidatePath) ? relative(absRoot, resolve(candidatePath)) : candidatePath
  if (rel.startsWith('..') || isAbsolute(rel)) {
    return { allowed: false, reason: `Path "${candidatePath}" escapes sandbox root "${absRoot}"` }
  }
  const joined = safeJoin(absRoot, rel || '.')
  if (!joined) {
    return { allowed: false, reason: `Symlink or traversal blocked for "${candidatePath}"` }
  }
  return { allowed: true, resolvedPath: joined }
}
