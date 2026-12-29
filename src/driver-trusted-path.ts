/**
 * Which folders of PATH may supply a program (docs/session-driver.md sections 5.2 and 10). A coding
 * agent can put a file called `git` or `cargo` in its worktree, so whatever the driver starts there, a
 * gate or git, gets a PATH without the entries that lead into it. The one place that decides this.
 */
import * as path from 'node:path'
import { fileIdentity, leadsInto, readLink, realPath, type PathView } from './driver-worktree-paths'

export type Environment = Readonly<Record<string, string | undefined>>

/** PATH as it is on one machine, and the worktree that must not supply a program. */
export interface PathLookup {
  platform: NodeJS.Platform
  /** The PATH the process would get; undefined when it has none. */
  pathEnv: string | undefined
  /** The worktree, absolute; null when the question is not about one worktree. */
  worktree: string | null
  pathApi: path.PlatformPath
  /** Resolves links in a PATH entry before it is compared with the worktree. Default: the entry itself. */
  realPath?: (dir: string) => string
  /** Where a link leads. Default: nothing is a link. */
  readLink?: (place: string) => string | null
  /** Knows a folder that has two names. Default: no folder is known. */
  identity?: (place: string) => string | null
}

/** Windows looks in the current folder before PATH, unless this is set. */
const NO_CURRENT_FOLDER = 'NoDefaultCurrentDirectoryInExePath'

/** A variable's value; Windows names are matched without regard to case. */
export function envValue(env: Environment, name: string, platform: NodeJS.Platform): string | undefined {
  const key = platform === 'win32' ? Object.keys(env).find((k) => k.toUpperCase() === name) : name
  return key === undefined ? undefined : env[key]
}

/** What `PathLookup` needs to know of this machine. */
export const machinePaths = (env: Environment, platform: NodeJS.Platform): Omit<PathLookup, 'worktree'> => ({
  platform,
  pathEnv: envValue(env, 'PATH', platform),
  pathApi: path,
  realPath,
  readLink,
  identity: fileIdentity
})

export const pathView = ({ pathApi, realPath: resolved = (p) => p, readLink: linkOf = () => null, identity = () => null }: PathLookup): PathView => ({ pathApi, realPath: resolved, readLink: linkOf, identity })

/**
 * The folders of PATH that may supply a command: absolute and outside the worktree. On Windows with a
 * drive or a share, and not `\\?\` or `\\.\`, which go round the rules by which paths are compared.
 * Each is given as the folder it leads to now, so that a link changed later leads nowhere else. One
 * that cannot be read is left out: an agent can put a missing folder of its worktree back during the run.
 */
export function trustedPathEntries(how: PathLookup): { trusted: string[]; allTrusted: boolean } {
  const { pathApi, platform } = how
  const entries = (how.pathEnv ?? '').split(pathApi.delimiter).map((e) => (platform === 'win32' ? e.replace(/^"(.*)"$/, '$1') : e))
  const isAbsolute = (dir: string): boolean => (platform === 'win32' ? /^(?:[A-Za-z]:[\\/]|[\\/]{2}(?![?.][\\/]))/.test(dir) : pathApi.isAbsolute(dir))
  const { worktree } = how
  const view = pathView(how)
  const folderOf = (dir: string): string[] => {
    if (!isAbsolute(dir)) return []
    try {
      const folder = view.realPath(dir)
      const isUsable = isAbsolute(folder) && !folder.includes(pathApi.delimiter)
      return isUsable && (worktree === null || !leadsInto(worktree, dir, view)) ? [folder] : []
    } catch {
      return []
    }
  }
  const trusted = entries.flatMap(folderOf)
  return { trusted, allTrusted: trusted.length === entries.length }
}

/** Whether PATH is set and leaves nothing to look in. Without a PATH the system uses its own folders, which is no danger. */
export const hasNoTrustedFolder = (how: PathLookup): boolean => how.pathEnv !== undefined && trustedPathEntries(how).trusted.length === 0

/** Why `who` is not started. */
export const noTrustedFolder = (who: string): string => `PATH has no folder ${who} may take programs from: every entry is relative, empty, missing or inside the worktree`

/**
 * The environment with a PATH of the trusted folders only, so that what the process starts by name
 * cannot come from the worktree either. Null when none is left: it must not run then, because an empty
 * PATH means the current folder.
 */
export function trustedEnvironment(env: Environment, how: PathLookup): Environment | null {
  const folders = how.pathEnv === undefined ? undefined : trustedPathEntries(how).trusted
  if (folders?.length === 0) return null
  const isWindows = how.platform === 'win32'
  const isPath = (name: string): boolean => (isWindows ? name.toUpperCase() === 'PATH' : name === 'PATH')
  const key = Object.keys(env).find(isPath)
  const others = Object.fromEntries(Object.entries(env).filter(([name]) => !isPath(name)))
  const pathEnv = folders?.join(how.pathApi.delimiter)
  return { ...others, ...(key === undefined ? {} : { [key]: pathEnv }), ...(isWindows ? { [NO_CURRENT_FOLDER]: '1' } : {}) }
}
