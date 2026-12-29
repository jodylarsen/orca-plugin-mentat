/**
 * The names of a project. Orca, the settings, the project rules and Mentat's own files may each spell
 * one differently (`My_Service`, `my-service`), so names are only ever compared by `slugProject`. What
 * is stored keeps its spelling. Pure, and without imports, so that every module can use it.
 */

/** The canonical name of a project: lower case, and one `-` for each run of other characters than letters, digits and `-`. */
export function slugProject(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
}

/** What a project may be called in the driver's setting and in the rules file. One without a letter or digit would stand for others like it. */
const WRITABLE_RE = /^(?=.*[a-z0-9])[a-z0-9._-]{1,80}$/

export const isWritableName = (name: string): boolean => WRITABLE_RE.test(name)

/** How a project is to be written there, or null when it cannot be named there at all. */
export function writableName(name: string): string | null {
  return [name.toLowerCase(), slugProject(name)].find(isWritableName) ?? null
}

/** The entry of `names` that means this project, or undefined. */
export function findProjectName(names: Iterable<string>, project: string): string | undefined {
  const wanted = slugProject(project)
  return [...names].find((name) => slugProject(name) === wanted)
}

/** The groups of different entries of one list that mean the same project. */
export function clashingNames(names: Iterable<string>): string[][] {
  const groups = new Map<string, string[]>()
  for (const name of new Set(names)) groups.set(slugProject(name), [...(groups.get(slugProject(name)) ?? []), name])
  return [...groups.values()].filter((group) => group.length > 1)
}
