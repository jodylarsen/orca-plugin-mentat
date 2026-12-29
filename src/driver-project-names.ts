/**
 * Whether the projects named in the setting and in the approved rules are projects Orca has
 * (docs/session-driver.md section 8). A misspelled name stops nothing, so without a word nobody would
 * see that it does nothing.
 */
import { readList } from './driver-facts'
import { cleanText } from './driver-scrub'
import type { DriverPolicyConfig, DriverSettings } from './driver-types'
import { findProjectName, slugProject, writableName } from './project-name'
import type { CliRunner } from './supervisor-state'
import { oneLine, quoteName } from './work-item'

const MAX_SHOWN = 40

interface ProjectNameInput {
  cli: CliRunner
  settings: Pick<DriverSettings, 'actProjects'>
  rules: DriverPolicyConfig
  /** The projects of the sessions Orca lists. */
  seen: readonly string[]
}

/** The names from Orca as the owner can write them, redacted and capped. */
function namesThere(names: Iterable<string>): string {
  const all = [...new Set([...names].filter(Boolean).map((name) => oneLine(cleanText(writableName(name) ?? name), 80)))].sort()
  const more = all.length - MAX_SHOWN
  return `${all.slice(0, MAX_SHOWN).join(', ')}${more > 0 ? ` and ${more} more` : ''}`
}

const quoted = (names: readonly string[]): string => names.map((name) => quoteName(name, 80)).join(', ')

/** One name that means several projects: what is set for one holds for all of them. */
function sharedNames(written: readonly string[], there: ReadonlySet<string>): string[] {
  return written.flatMap((name) => {
    const meant = new Set([...there].filter((p) => slugProject(p) === slugProject(name)).map((p) => p.toLowerCase()))
    return meant.size > 1 ? [`${quoteName(name, 80)} stands for more than one project in Orca: ${namesThere(meant)}`] : []
  })
}

/** One line for each list with a name Orca does not know. `repo list` has the names that sessions carry. */
export async function projectNameProblems({ cli, settings, rules, seen }: ProjectNameInput): Promise<string[]> {
  const lists: Array<[where: string, names: string[]]> = [['driverActProjects', [...settings.actProjects]], ['project rules', Object.keys(rules.projects)]]
  const written = lists.flatMap(([, names]) => names)
  if (written.length === 0) return []
  const read = await readList(cli, ['repo', 'list', '--environment', 'local'], 'repos')
  const listed = read.ok ? read.items.flatMap((repo) => nameOf(repo) ?? []) : []
  const there = new Set([...listed, ...seen].filter(Boolean))
  const missing = lists.map(([where, names]): [string, string[]] => [where, names.filter((name) => findProjectName(there, name) === undefined)]).filter(([, names]) => names.length > 0)
  // What could not be read is not "no such project".
  if (!read.ok) return missing.map(([where, names]) => `${where}: whether Orca has a project of this name could not be checked: ${quoted(names)} (${cleanText(read.reason)})`)
  return [
    ...missing.map(([where, names]) => `${where}: no project of this name in Orca: ${quoted(names)}; ${there.size > 0 ? `the names there are ${namesThere(there)}` : 'Orca lists no project'}`),
    ...new Set(sharedNames(written, there))
  ]
}

function nameOf(repo: unknown): string | undefined {
  const { displayName } = (typeof repo === 'object' && repo !== null ? repo : {}) as { displayName?: unknown }
  return typeof displayName === 'string' && displayName !== '' ? displayName : undefined
}
