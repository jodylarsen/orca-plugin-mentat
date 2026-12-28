import fs from 'node:fs'
import pathMod from 'node:path'
import type { SupervisorSnapshot } from './protocol'
import { errorMessage, type CliRunner } from './supervisor-state'

/** Hosts every link may open, besides tracker hosts and the owner's `allowedLinkHosts`. */
export const BUILTIN_LINK_HOSTS = ['github.com']
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1'])
const URL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const WORKTREE_LIST_LIMIT = '2000'
/** How long a resolved (or unresolvable) home workspace id is reused before `worktree list` runs again. */
export const HOME_WORKSPACE_TTL_MS = 5 * 60_000
export const HOME_WORKSPACE_MISS_TTL_MS = 60_000

export function looksLikeUrl(target: string): boolean {
  return URL_SCHEME_RE.test(target) && !/^[a-z]:[\\/]/i.test(target)
}

/** `host`, or `host:port` when the URL names a non-default port. */
function hostKey(url: URL): string {
  const host = url.hostname.toLowerCase()
  return url.port ? `${host}:${url.port}` : host
}

function hostOf(raw: string): string {
  try {
    return hostKey(new URL(raw))
  } catch {
    return ''
  }
}

/**
 * Allow-list: tracker ticket hosts, the OpenProject host, github.com and the owner's extra hosts.
 * An entry is `host` (default port only) or `host:port`.
 */
export function buildAllowedHosts(input: {
  ticketUrls: Array<string | null | undefined>
  openprojectUrl: string
  extraHosts: string
}): Set<string> {
  const hosts = new Set<string>(BUILTIN_LINK_HOSTS)
  for (const url of [...input.ticketUrls, input.openprojectUrl]) {
    const host = url ? hostOf(url) : ''
    if (host) hosts.add(host)
  }
  for (const raw of input.extraHosts.split(',')) {
    const host = raw.trim().toLowerCase()
    if (host) hosts.add(host)
  }
  return hosts
}

/** The URL to open, or a clear error: https only (http for loopback), no userinfo, allow-listed host. */
export function validateLinkUrl(raw: string, allowedHosts: Set<string>): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Not a valid URL: ${raw}`)
  }
  const host = url.hostname.toLowerCase()
  const key = hostKey(url)
  const httpAllowed = url.protocol === 'http:' && LOOPBACK_HOSTS.has(host)
  if (url.protocol !== 'https:' && !httpAllowed) {
    throw new Error(`Only https links can be opened (http only for localhost): ${raw}`)
  }
  if (url.username || url.password) {
    throw new Error('Links with a user name or password cannot be opened')
  }
  if (!allowedHosts.has(key)) {
    throw new Error(`Link host ${key} is not allowed; add it to the allowedLinkHosts setting to open it`)
  }
  return url.href
}

/** True when `child` is `root` or inside it. */
export function isWithin(root: string, child: string): boolean {
  const rel = pathMod.relative(root, child)
  if (rel === '') return true
  return rel !== '..' && !rel.startsWith(`..${pathMod.sep}`) && !pathMod.isAbsolute(rel)
}

export function realpathOrNull(p: string): string | null {
  try {
    return fs.realpathSync(p)
  } catch {
    return null
  }
}

/** Most links followed in a row before a path is called unresolvable. */
const MAX_LINK_DEPTH = 40

/** Where a path leads (`real`), or why that cannot be told (`unresolvable`). */
export type LinkResolution = { real: string } | { unresolvable: string }

const errorCode = (err: unknown): string => String((err as NodeJS.ErrnoException)?.code ?? 'error')
const isMissing = (code: string) => code === 'ENOENT' || code === 'ENOTDIR'

/**
 * Where `p` leads once links are followed, also when its last folders do not exist yet: the nearest
 * existing ancestor's real path with the missing names put back. A link that points nowhere is
 * followed once (relative to the folder holding it) and what it points to is judged the same way,
 * up to 40 links in a row. A loop, a folder that may not be read, and a chain that is too long are
 * `unresolvable`, never treated as missing.
 */
export function resolveThroughLinks(p: string, depth = 0): LinkResolution {
  if (depth > MAX_LINK_DEPTH) return { unresolvable: `too many links in a row at ${p}` }
  const missing: string[] = []
  let current = pathMod.resolve(p)
  for (;;) {
    const below = [...missing].reverse()
    try {
      return { real: pathMod.join(fs.realpathSync(current), ...below) }
    } catch (err: unknown) {
      const code = errorCode(err)
      if (!isMissing(code)) return { unresolvable: `${code} at ${current}` }
    }
    let stat: fs.Stats | null = null
    try {
      stat = fs.lstatSync(current)
    } catch (err: unknown) {
      const code = errorCode(err)
      if (!isMissing(code)) return { unresolvable: `${code} at ${current}` }
    }
    if (stat?.isSymbolicLink()) {
      let target: string
      try {
        target = fs.readlinkSync(current)
      } catch (err: unknown) {
        return { unresolvable: `${errorCode(err)} reading the link ${current}` }
      }
      // `..` in the target counts from the real folder that holds the link, which may itself be reached through a link.
      let holder = pathMod.dirname(current)
      try {
        holder = fs.realpathSync(holder)
      } catch (err: unknown) {
        if (!isMissing(errorCode(err))) return { unresolvable: `${errorCode(err)} at ${holder}` }
      }
      return resolveThroughLinks(pathMod.join(pathMod.resolve(holder, target), ...below), depth + 1)
    }
    if (stat) return { unresolvable: `${current} exists but cannot be resolved` }
    const parent = pathMod.dirname(current)
    if (parent === current) return { unresolvable: `no part of ${p} exists` }
    missing.push(pathMod.basename(current))
    current = parent
  }
}

export interface WorkspaceRoot {
  workspaceId?: string
  root: string
}

/**
 * Local workspace roots known from the snapshot: node `worktreePath`s and the path part of
 * `workspaceId`s. Nodes on paired hosts are skipped: their paths name folders on another machine.
 */
export function snapshotWorkspaceRoots(snapshot: Pick<SupervisorSnapshot, 'nodes'> | null): WorkspaceRoot[] {
  if (!snapshot) return []
  const roots: WorkspaceRoot[] = []
  for (const node of Object.values(snapshot.nodes)) {
    if (node.host && node.host !== 'local') continue
    const sepAt = node.workspaceId ? node.workspaceId.indexOf('::') : -1
    if (node.workspaceId && sepAt > 0) {
      roots.push({ workspaceId: node.workspaceId, root: node.workspaceId.slice(sepAt + 2) })
    }
    if (node.worktreePath) roots.push({ root: node.worktreePath })
  }
  return roots.filter((r) => pathMod.isAbsolute(r.root))
}

/**
 * Real roots a file may be opened from. A root that is the home folder or one of its parents is
 * dropped: an agent running in the home folder must not make all of ~ (and ~/.ssh) openable.
 */
export function realAllowedRoots(candidates: string[], home: string): string[] {
  const realHome = realpathOrNull(home) ?? pathMod.resolve(home)
  const out = new Set<string>()
  for (const candidate of candidates) {
    const real = candidate ? realpathOrNull(candidate) : null
    if (!real || isWithin(real, realHome)) continue
    out.add(real)
  }
  return [...out]
}

/** Resolve a requested file to its real path and require it inside one of `roots`. */
export function resolveContainedFile(absPath: string, roots: string[]): string {
  const real = realpathOrNull(absPath)
  if (!real) throw new Error(`File not found: ${absPath}`)
  if (!roots.some((root) => isWithin(root, real))) {
    throw new Error(`Refusing to open ${absPath}: it is outside the project, plan, report and prompt folders`)
  }
  return real
}

/** The workspace with the longest root containing `realPath`, with the path relative to it. */
export function pickWorkspace(
  realPath: string,
  workspaces: Array<{ workspaceId: string; root: string }>
): { workspaceId: string; relPath: string } | null {
  let best: { workspaceId: string; root: string } | null = null
  for (const ws of workspaces) {
    const root = realpathOrNull(ws.root) ?? ws.root
    if (!isWithin(root, realPath) || root === realPath) continue
    if (!best || root.length > best.root.length) best = { workspaceId: ws.workspaceId, root }
  }
  return best ? { workspaceId: best.workspaceId, relPath: pathMod.relative(best.root, realPath) } : null
}

/** Resolves the Orca workspace id of the home folder from `worktree list`, cached with a TTL. */
export function createHomeWorkspaceResolver(
  cli: CliRunner,
  home: string,
  log: (message: string) => void,
  now: () => number = Date.now
): () => Promise<string | null> {
  let cached: { id: string | null; until: number } | null = null
  return async () => {
    if (cached && cached.until > now()) return cached.id
    let id: string | null = null
    try {
      const res = await cli(['worktree', 'list', '--environment', 'local', '--limit', WORKTREE_LIST_LIMIT])
      const rows: unknown[] = Array.isArray(res?.worktrees) ? res.worktrees : []
      const row = rows.find((w) => (w as { path?: unknown })?.path === home) as { id?: unknown } | undefined
      id = typeof row?.id === 'string' && row.id ? row.id : null
      if (!id) log(`Home workspace not found in worktree list (${home}); files open with "orca file open"`)
    } catch (err: unknown) {
      log(`worktree list failed while resolving the home workspace: ${errorMessage(err)}`)
    }
    cached = { id, until: now() + (id ? HOME_WORKSPACE_TTL_MS : HOME_WORKSPACE_MISS_TTL_MS) }
    return id
  }
}
