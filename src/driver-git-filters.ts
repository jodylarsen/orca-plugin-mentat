/**
 * Keeps git from running filter programs for the driver (docs/session-driver.md section 10).
 *
 * `git status` runs a file's filter program (git-lfs is the usual one) when the index is out of date
 * about the file, and such a program may write into the repository. So every filter any configuration
 * names is switched off for the driver's calls. Git then compares the file as it is on disk with
 * what is stored, which differ although nothing changed: a change git reports for such a file is not
 * known to be one.
 */
import { cleanText } from './driver-scrub'
import type { GitRunner } from './driver-git'
import { quoteName } from './work-item'

/** Lists the configuration of every scope: a key, a line break and the value, each entry ended by a NUL. */
export const CONFIG_LIST: readonly string[] = ['config', '--list', '-z']
/** Asks for the filter of the paths on standard input, with a NUL after each path. */
export const FILTER_QUESTION: readonly string[] = ['check-attr', '--stdin', '-z', 'filter']
/** More changed files than this are not asked about: whether they changed is then not known. */
export const MAX_ASKED_PATHS = 10_000

/** What names a filter: a key with a part between `filter.` and the last dot. That part may hold dots. */
const FILTER_KEY_RE = /^filter\.([^]*)\.[^.]*$/i
/** `-c` ends a key at the first `=`. U+FFFD stands for bytes that are no text, so the name is not known. */
const UNSAFE_NAME_RE = /[=\uFFFD\p{Cc}]/u
/** Room for the other arguments below the shortest limit of a command line, the one of Windows. */
const MAX_OPTION_CHARS = 16_000
const MAX_KEY_CHARS = 80
const MAX_PATH_CHARS = 120
const UNKNOWN_CHAR = '\uFFFD'

export interface FiltersOff {
  /** The filters the configuration defines. */
  names: ReadonlySet<string>
  /** Options for git, before the subcommand. They win over every configuration file. */
  options: readonly string[]
}

const optionsFor = (name: string): string[] => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((setting) => ['-c', `filter.${name}.${setting}`])

/** A configuration key as it may be shown: secrets redacted first, then on one line and cut to length. */
const shownKey = (key: string): string => cleanText(key).replace(/[\p{C}\p{Z}]+/gu, ' ').slice(0, MAX_KEY_CHARS)

/** What switches off every filter in the output of `CONFIG_LIST`, or why that cannot be done. Never quotes a value. */
export function filtersOff(configList: string): FiltersOff | { problem: string } {
  const keys = configList.split('\0').map((entry) => entry.split('\n', 1)[0])
  const filters = keys.flatMap((key) => {
    const name = FILTER_KEY_RE.exec(key)?.[1]
    return name === undefined ? [] : [{ key, name }]
  })
  const unsafe = filters.find(({ name }) => UNSAFE_NAME_RE.test(name))
  if (unsafe) return { problem: `the git configuration defines a filter program under a name the driver cannot switch off (${shownKey(unsafe.key)})` }
  const names = new Set(filters.map(({ name }) => name))
  const options = [...names].flatMap(optionsFor)
  if (options.join(' ').length > MAX_OPTION_CHARS) return { problem: `the git configuration defines too many filter programs to switch off (${names.size})` }
  return { names, options }
}

/** Whether both listings define the same filters. One with a filter that cannot be switched off is never the same. */
export function isSameFilters(before: FiltersOff, after: FiltersOff | { problem: string }): boolean {
  return 'names' in after && after.names.size === before.names.size && [...after.names].every((name) => before.names.has(name))
}

/** The same runner with `options` before every command. */
export function withGitOptions(git: GitRunner, options: readonly string[]): GitRunner {
  return options.length === 0 ? git : (cwd, args, opts) => git(cwd, [...options, ...args], opts)
}

/**
 * Why it is not known whether the files at `paths`, which git reports as changed on disk, did change;
 * null when it is known. `ask` runs `FILTER_QUESTION` with this input. A filter nobody defines has no
 * program that could tell more than git did, so a change under one is a change.
 */
export async function uncertainChange(paths: readonly string[], names: ReadonlySet<string>, ask: (input: string) => Promise<string>): Promise<string | null> {
  if (paths.length === 0 || names.size === 0) return null
  if (paths.length > MAX_ASKED_PATHS) return `more than ${MAX_ASKED_PATHS} files look changed, too many to ask which are under a git filter`
  if (paths.some((p) => p.includes(UNKNOWN_CHAR))) return 'a file that looks changed has a name that cannot be read, so its git filter is not known'
  const answer = (await ask(paths.map((p) => `${p}\0`).join(''))).split('\0')
  const isAnswered = answer.length === 3 * paths.length + 1 && paths.every((p, i) => answer[3 * i] === p && answer[3 * i + 1] === 'filter')
  if (!isAnswered) return 'git did not say which of the changed files are under a git filter'
  const filterOf = (i: number): string => answer[3 * i + 2]
  const under = paths.flatMap((p, i) => (names.has(filterOf(i)) ? [{ path: p, filter: filterOf(i) }] : []))
  if (under.length === 0) return null
  const [{ path: file, filter }] = under
  const more = under.length > 1 ? ` and ${under.length - 1} more` : ''
  return `${quoteName(cleanText(file), MAX_PATH_CHARS)}${more} may have changed; only the git filter ${quoteName(cleanText(filter))} can tell, and the driver runs no filter program; commit or restore the file`
}
