/**
 * Repositories Orca lists that have one canonical name (`app.web`, `app-web`). A name in the setting or
 * the rules could mean any of them, so for acting it means none; a pause or an exclusion under it holds
 * all. Only when the owner excluded all but one by their own names does it mean the one that is left
 * (docs/session-driver.md section 8). Pure.
 */
import type { DriverSettings } from './driver-types'
import { findProjectName, slugProject } from './project-name'

/** What tells which repository a name means. */
export interface RepoNames {
  /** The names of the repositories, lower case, one entry for each. Null: not known, so no name is told. Absent: not asked. */
  repoNames?: readonly string[] | null
  /** The `excludedProjects` setting. */
  excludedProjects?: string
}

/** What decides whether the driver acts in a project. */
export type ActSettings = Pick<DriverSettings, 'mode' | 'actProjects' | 'actHosts'> & RepoNames

/** The repositories that share this name; empty when at most one has it. */
export function sharingName({ repoNames }: RepoNames, name: string): string[] {
  const members = (repoNames ?? []).filter((repo) => slugProject(repo) === slugProject(name))
  return members.length > 1 ? members : []
}

const entriesOf = (excluded = ''): string[] => excluded.split(',').map((entry) => entry.trim().toLowerCase()).filter(Boolean)

/** The one of a group that is left when the others are excluded, each by its own name. The canonical name, and any spelling that is nobody's, excludes all. */
export function onlyOneLeft(members: readonly string[], excluded?: string): string | undefined {
  if (members.length === 0) return undefined
  const canonical = slugProject(members[0])
  const entries = entriesOf(excluded).filter((entry) => slugProject(entry) === canonical)
  if (entries.some((entry) => entry === canonical || !members.includes(entry))) return undefined
  const left = members.filter((member) => !entries.includes(member))
  return left.length === 1 ? left[0] : undefined
}

/** The exclusions without those that mean only the others of a group with one left, and the names left out. */
export function splitExclusions({ repoNames, excludedProjects }: RepoNames): { wide: string; exact: ReadonlySet<string> } {
  const entries = entriesOf(excludedProjects)
  const isExact = (entry: string): boolean => onlyOneLeft(sharingName({ repoNames }, entry), excludedProjects) !== undefined
  return { wide: entries.filter((entry) => !isExact(entry)).join(','), exact: new Set(entries.filter(isExact)) }
}

/** The entry of `names` that means this repository and no other, or undefined. */
export function entryMeaning(names: Iterable<string>, project: string, repos: RepoNames): string | undefined {
  const entry = findProjectName(names, project)
  const members = sharingName(repos, project)
  if (entry === undefined || members.length === 0) return entry
  const own = project.toLowerCase()
  if (onlyOneLeft(members, repos.excludedProjects) !== own) return undefined
  // The very name of an excluded one means that one.
  return entry === own || !members.includes(entry) ? entry : undefined
}

/** Those of the setting's projects the driver acts in, as far as their names tell. */
export function drivenNames({ actProjects, ...repos }: ActSettings): string[] {
  if (repos.repoNames === null) return []
  return [...actProjects].filter((name) => {
    const members = sharingName(repos, name)
    const left = onlyOneLeft(members, repos.excludedProjects)
    return members.length === 0 || (left !== undefined && entryMeaning([name], left, repos) !== undefined)
  })
}
