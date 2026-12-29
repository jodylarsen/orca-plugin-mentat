/**
 * Whether a file or folder is in a session's worktree, whatever name it goes by
 * (docs/session-driver.md section 5.2). An agent can write there, so nothing the driver trusts may
 * come from it. A path is compared as it is written, with its links resolved, and by the identity the
 * file system gives, which also knows a folder that is mounted twice.
 */
import * as fs from 'node:fs'
import type { PlatformPath } from 'node:path'

export interface PathView {
  pathApi: PlatformPath
  /** The path with its links resolved, as the system spells it. Throws when it cannot be read. */
  realPath: (place: string) => string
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

export function fileIdentity(place: string): string | null {
  const { dev, ino } = fs.statSync(place, { bigint: true })
  return ino === 0n ? null : `${dev}:${ino}` // some file systems of Windows number nothing
}

function withParents(place: string, pathApi: PlatformPath): string[] {
  const parent = pathApi.dirname(place)
  return parent === place ? [place] : [place, ...withParents(parent, pathApi)]
}

/**
 * Whether a place, or what it links to, is in the worktree. Throws when that cannot be told: what is
 * missing now can be there a moment later, so the caller must not trust it.
 */
export function leadsInto(worktree: string, place: string, { pathApi, realPath: resolved, identity }: PathView): boolean {
  const roots = [worktree, resolved(worktree)]
  const real = resolved(place)
  // The middle one is a link that is in the worktree itself and leads out of it again.
  const places = [place, pathApi.join(resolved(pathApi.dirname(place)), pathApi.basename(place)), real]
  if (roots.some((root) => places.some((p) => isInside(root, p, pathApi)))) return true
  const id = identity(worktree)
  return id !== null && withParents(real, pathApi).some((p) => identity(p) === id)
}
