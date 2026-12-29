/**
 * Whether a file or folder is in a session's worktree, whatever name it goes by
 * (docs/session-driver.md section 5.2). An agent can write there, so nothing the driver trusts may
 * come from it. A path is compared as it is written, at every link on its way, with its links resolved, and
 * by the identity the file system gives.
 */
import * as fs from 'node:fs'
import type { PlatformPath } from 'node:path'

/** As many as Linux follows for one path. */
const MAX_LINKS = 40

export interface PathView {
  pathApi: PlatformPath
  /** The path with its links resolved, as the system spells it. Throws when it cannot be read. */
  realPath: (place: string) => string
  /** Where a link leads, as it is written; null for what is no link. Throws when it cannot be read. */
  readLink: (place: string) => string | null
  /** The same text for the same file under any name; null when the file system gives none. Throws when it cannot be read. */
  identity: (place: string) => string | null
}

/** By spelling alone. */
export function isInside(root: string, target: string, pathApi: PlatformPath): boolean {
  const relative = pathApi.relative(root, target)
  return relative !== '..' && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative)
}

/** The native call, because only it gives the real case of a name on macOS and Windows. */
export const realPath = (place: string): string => fs.realpathSync.native(place)

/** Symbolic links, and on Windows junctions. */
export const readLink = (place: string): string | null => (fs.lstatSync(place).isSymbolicLink() ? fs.readlinkSync(place) : null)

export function fileIdentity(place: string): string | null {
  const { dev, ino } = fs.statSync(place, { bigint: true })
  return ino === 0n ? null : `${dev}:${ino}` // some file systems of Windows number nothing
}

function withParents(place: string, pathApi: PlatformPath): string[] {
  const parent = pathApi.dirname(place)
  return parent === place ? [place] : [place, ...withParents(parent, pathApi)]
}

/** A link's target without the prefix Windows may put before a drive or a share. */
const plainTarget = (target: string, pathApi: PlatformPath): string =>
  pathApi.sep === '\\' ? target.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '') : target

const partsOf = (place: string, pathApi: PlatformPath): string[] => place.split(pathApi.sep === '\\' ? /[\\/]+/ : /\/+/).filter((part) => part !== '' && part !== '.')

/**
 * Every place on the way to a file: each folder and each link, one link at a time. The end alone does
 * not tell of a link that is in the worktree and leads out of it again, which the agent can change.
 * Throws for a loop, for more links than a system follows and for a place that cannot be read.
 */
function placesOnTheWay(place: string, { pathApi, readLink: linkOf }: PathView): string[] {
  const places: string[] = []
  let at = pathApi.parse(place).root
  let rest = partsOf(place.slice(at.length), pathApi)
  let links = 0
  while (rest.length > 0) {
    const [part, ...after] = rest
    rest = after
    if (part === '..') {
      at = pathApi.dirname(at)
      continue
    }
    const next = pathApi.join(at, part)
    places.push(next)
    const target = linkOf(next)
    if (target === null) {
      at = next
      continue
    }
    if (++links > MAX_LINKS) throw new Error(`${place} leads over more than ${MAX_LINKS} links`)
    const plain = plainTarget(target, pathApi)
    const { root } = pathApi.parse(plain)
    if (pathApi.isAbsolute(plain)) at = pathApi.resolve(at, root) // on Windows a root can be without its drive
    rest = [...partsOf(pathApi.isAbsolute(plain) ? plain.slice(root.length) : plain, pathApi), ...rest]
  }
  return places
}

/**
 * Whether a place, what it links to or any place on the way there is in the worktree. Throws when that
 * cannot be told: what is missing now can be there a moment later, so the caller must not trust it.
 */
export function leadsInto(worktree: string, place: string, view: PathView): boolean {
  const { pathApi, realPath: resolved, identity } = view
  const roots = [worktree, resolved(worktree)]
  const real = resolved(place)
  const places = [...placesOnTheWay(place, view), ...withParents(real, pathApi)]
  if (roots.some((root) => places.some((p) => isInside(root, p, pathApi)))) return true
  const id = identity(worktree)
  return id !== null && places.some((p) => identity(p) === id)
}
