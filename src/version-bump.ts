/**
 * The version bump of `make release` (`release.ts`): which number goes up, and the four manifests that carry it.
 * Pure planning (`planBump`) plus an all-or-nothing writer (`applyBump`). Node builtins only
 * and `.ts` suffixes, because Node runs it directly, without Orca's loader.
 */
import { randomBytes } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type BumpPart = 'major' | 'minor' | 'patch'

/** The manifests that carry the plugin's version, relative to the repository root. They must always agree. */
export const VERSION_FILES: readonly string[] = [
  'orca-plugin.json',
  'agent-plugin/mentat/plugin.json',
  'agent-plugin/mentat/.claude-plugin/plugin.json',
  'agent-plugin/mentat/.codex-plugin/plugin.json'
]

/** The part that goes up in a release (Jody, 2026-12-30: minor, so 0.1.7 -> 0.2.0 -> 0.3.0). The one place that names it. */
export const BUMP_PART: BumpPart = 'minor'

export class BumpError extends Error {}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/
const VERSION_FIELD = /^(\s*"version"\s*:\s*")([^"]*)(")/gm

export function isBumpPart(value: string): value is BumpPart {
  return value === 'major' || value === 'minor' || value === 'patch'
}

/** The most steps one bump may take: a guard against a count gone wrong, not a limit of the release flow. */
export const MAX_STEPS = 1000

/** The version after `steps` bumps of one part: a higher part resets the lower ones. Exact for any digits. */
export function nextVersion(version: string, part: BumpPart, steps = 1): string {
  const match = VERSION.exec(version)
  if (!match) throw new BumpError(`not a plain x.y.z version: ${JSON.stringify(version)}`)
  if (!Number.isInteger(steps) || steps < 1 || steps > MAX_STEPS) throw new BumpError(`steps must be a whole number from 1 to ${MAX_STEPS}, not ${steps}`)
  const [major, minor, patch] = [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])]
  const by = BigInt(steps)
  if (part === 'major') return `${major + by}.0.0`
  if (part === 'minor') return `${major}.${minor + by}.0`
  return `${major}.${minor}.${patch + by}`
}

function versionOf(path: string, text: string): string {
  const found = [...text.matchAll(VERSION_FIELD)]
  if (found.length !== 1) throw new BumpError(`${path}: expected exactly one "version" field, found ${found.length}`)
  // The line found must be the top-level field, not one nested in an object or one of a compact file.
  if (topLevelVersion(path, text) !== found[0][2]) throw new BumpError(`${path}: the "version" field found is not the top-level one`)
  return found[0][2]
}

function topLevelVersion(path: string, text: string): unknown {
  try {
    return (JSON.parse(text) as { version?: unknown }).version
  } catch {
    throw new BumpError(`${path}: not valid JSON`)
  }
}

export interface BumpPlan {
  readonly from: string
  readonly to: string
  /** The new text of every file, in the order given. */
  readonly files: readonly { readonly path: string; readonly text: string }[]
}

/** Plans one bump over the given files. Refuses, never repairs, when the files disagree or carry no clean version. */
export function planBump(files: readonly { path: string; text: string }[], part: BumpPart, steps = 1): BumpPlan {
  if (files.length === 0) throw new BumpError('no files to bump')
  const versions = files.map((file) => versionOf(file.path, file.text))
  if (new Set(versions).size !== 1) {
    throw new BumpError(`the manifests disagree: ${files.map((file, i) => `${file.path} ${versions[i]}`).join(', ')}`)
  }
  const to = nextVersion(versions[0], part, steps)
  const bumped = files.map((file) => ({ path: file.path, text: file.text.replace(VERSION_FIELD, (_all, pre, _old, post) => `${pre}${to}${post}`) }))
  for (const file of bumped) {
    if (topLevelVersion(file.path, file.text) !== to) throw new BumpError(`${file.path}: the bump did not reach the top-level version`)
  }
  return { from: versions[0], to, files: bumped }
}

/** The file operations of `applyBump`, so that a test can make one of them fail. */
export interface BumpIo {
  read(path: string): string
  /** Creates an empty file, and refuses to replace one that exists. */
  create(path: string): void
  /** Replaces a file with the given text. */
  overwrite(path: string, text: string): void
  rename(from: string, to: string): void
  remove(path: string): void
}

export const nodeBumpIo: BumpIo = {
  read: (path) => readFileSync(path, 'utf8'),
  create: (path) => writeFileSync(path, '', { flag: 'wx' }),
  overwrite: (path, text) => writeFileSync(path, text),
  rename: (from, to) => renameSync(from, to),
  remove: (path) => rmSync(path, { force: true })
}

/**
 * Bumps every manifest under `root`, all or none: every new text is written to a temporary file
 * of its own first, so a failure there changes nothing; a failed rename puts back every file
 * already renamed. Each undo step is tried on its own, so one that fails neither stops the others
 * nor hides the first error, and only a temporary file this call created is ever removed.
 */
export function applyBump(root: string, part: BumpPart, files: readonly string[] = VERSION_FILES, io: BumpIo = nodeBumpIo, steps = 1): BumpPlan {
  const before = files.map((path) => ({ path, text: io.read(join(root, path)) }))
  const plan = planBump(before, part, steps)
  const suffix = `.bump-${randomBytes(6).toString('hex')}.tmp`
  const temps = plan.files.map((file) => `${join(root, file.path)}${suffix}`)
  const created: string[] = []
  const renamed: number[] = []
  try {
    plan.files.forEach((file, i) => {
      io.create(temps[i])
      created.push(temps[i])
      io.overwrite(temps[i], file.text)
    })
    plan.files.forEach((file, i) => {
      io.rename(temps[i], join(root, file.path))
      renamed.push(i)
    })
  } catch (error) {
    const problems: string[] = []
    for (const i of renamed) attempt(problems, `restore ${before[i].path}`, () => io.overwrite(join(root, before[i].path), before[i].text))
    for (const temp of created) attempt(problems, `remove ${temp}`, () => io.remove(temp))
    const first = error instanceof Error ? error.message : String(error)
    throw new BumpError(problems.length === 0 ? first : `${first}; and the undo failed: ${problems.join('; ')}`)
  }
  return plan
}

function attempt(problems: string[], what: string, act: () => void): void {
  try {
    act()
  } catch (error) {
    problems.push(`${what}: ${error instanceof Error ? error.message : String(error)}`)
  }
}
