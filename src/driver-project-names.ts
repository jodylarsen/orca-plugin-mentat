/**
 * Whether the projects named in the setting and in the approved rules are projects Orca has
 * (docs/session-driver.md section 8), and which repositories have one name in common. A misspelled name
 * stops nothing, so without a word nobody would see that it does nothing.
 */
import { readList } from './driver-facts'
import { cleanText } from './driver-scrub'
import { entryMeaning, onlyOneLeft, sharingName, splitExclusions, type ActSettings, type RepoNames } from './driver-shared-names'
import type { DriverPolicyConfig, DriverSettings } from './driver-types'
import { findProjectName, slugProject, writableName } from './project-name'
import { isObserved } from './session-driver-guards'
import { isProjectExcluded, type CliRunner } from './supervisor-state'
import { oneLine, quoteName } from './work-item'

const MAX_SHOWN = 40

interface ProjectNameInput {
  settings: Pick<DriverSettings, 'actProjects'> & RepoNames
  rules: DriverPolicyConfig
  repos: RepoNamesRead
}

export type RepoNamesRead = { ok: true; names: string[] } | { ok: false; reason: string }

/** The names of Orca's repositories in lower case, one for each repository. `seen`: the projects of the sessions, of which one may be missing in the list. */
export async function readRepoNames(cli: CliRunner, seen: readonly string[], host = 'local'): Promise<RepoNamesRead> {
  const read = await readList(cli, ['repo', 'list', '--environment', host], 'repos')
  if (!read.ok) return { ok: false, reason: cleanText(read.reason) }
  const listed = new Map(read.items.flatMap((repo, i): Array<[unknown, string]> => {
    const { id, name } = repoOf(repo)
    return name === undefined ? [] : [[id ?? i, name.toLowerCase()]]
  }))
  const names = [...listed.values()]
  return { ok: true, names: [...names, ...new Set(seen.map((p) => p.toLowerCase()).filter((p) => p !== '' && !names.includes(p)))] }
}

/** Whether a repository is excluded, under any spelling of its name or, of a group with one left, by its own name. */
export function isRepoExcluded(project: string, repos: RepoNames): boolean {
  const { wide, exact } = splitExclusions(repos)
  return exact.has(project.toLowerCase()) || [project, slugProject(project)].some((name) => isProjectExcluded(name, wide))
}

/** The names from Orca as the owner can write them, redacted and capped. */
function namesThere(names: Iterable<string>): string {
  const all = [...new Set([...names].filter(Boolean).map((name) => oneLine(cleanText(writableName(name) ?? name), 80)))].sort()
  const more = all.length - MAX_SHOWN
  return `${all.slice(0, MAX_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

/** As Orca has them, so that repositories with the very same name are each named. */
function groupNames(members: readonly string[]): string {
  const all = members.map((name) => oneLine(cleanText(name), 80)).sort()
  const more = all.length - MAX_SHOWN
  return `${all.slice(0, MAX_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

const quoted = (names: readonly string[]): string => names.map((name) => quoteName(name, 80)).join(', ')

/** A name that several repositories have: what is set for it holds for none of them. */
function sharedNames(lists: ReadonlyArray<[where: string, names: string[]]>, repos: RepoNames): string[] {
  return lists.flatMap(([where, names]) => names.flatMap((name) => {
    const members = sharingName(repos, name)
    if (members.length === 0) return []
    const left = onlyOneLeft(members, repos.excludedProjects)
    if (left === undefined) {
      const canonical = slugProject(name)
      const hint = members.includes(canonical) ? ` (excluding ${quoteName(canonical, 80)} excludes all of them)` : ''
      return [`these repositories have the same name for the driver: ${groupNames(members)}; none of them is driven until one is renamed or the others are excluded${hint}`]
    }
    return entryMeaning([name], left, repos) === undefined ? [`${where}: ${quoteName(name, 80)} is the name of an excluded repository; write "${namesThere([left])}" for the one that is left`] : []
  }))
}

/** What the tab says beside a session of a repository that is driven only because the others of its name are excluded, or undefined. */
export function nameNote(settings: ActSettings, project: string): string | undefined {
  const others = sharingName(settings, project).filter((name) => name !== project.toLowerCase())
  if (others.length === 0 || isObserved(settings, project)) return undefined
  return `Driven under a name that another repository has too: ${groupNames(others)}, which is excluded.`
}

/** One line for each list with a name Orca does not know, and for each name several repositories have. */
export function projectNameProblems({ settings, rules, repos }: ProjectNameInput): string[] {
  const lists: Array<[where: string, names: string[]]> = [['driverActProjects', [...settings.actProjects]], ['project rules', Object.keys(rules.projects)]]
  const there = repos.ok ? repos.names : []
  const missing = lists.map(([where, names]): [string, string[]] => [where, names.filter((name) => findProjectName(there, name) === undefined)]).filter(([, names]) => names.length > 0)
  // What could not be read is not "no such project".
  if (!repos.ok) return missing.map(([where, names]) => `${where}: whether Orca has a project of this name could not be checked: ${quoted(names)} (${repos.reason})`)
  return [
    ...missing.map(([where, names]) => `${where}: no project of this name in Orca: ${quoted(names)}; ${there.length > 0 ? `the names there are ${namesThere(there)}` : 'Orca lists no project'}`),
    ...new Set(sharedNames(lists, { ...settings, repoNames: there }))
  ]
}

function repoOf(repo: unknown): { id?: string; name?: string } {
  const { id, displayName } = (typeof repo === 'object' && repo !== null ? repo : {}) as { id?: unknown; displayName?: unknown }
  return { ...(typeof id === 'string' ? { id } : {}), ...(typeof displayName === 'string' && displayName !== '' ? { name: displayName } : {}) }
}
