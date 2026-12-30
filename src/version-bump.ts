/**
 * The automatic version bump: which number goes up, and the four manifests that carry it.
 * Pure planning (`planBump`) plus an all-or-nothing writer (`applyBump`). Node builtins only
 * and `.ts` suffixes, because the version-bump workflow runs `version-bump-cli.ts` with Node
 * directly, without Orca's loader.
 */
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

export class BumpError extends Error {}

const VERSION = /^(\d+)\.(\d+)\.(\d+)$/
const VERSION_FIELD = /^(\s*"version"\s*:\s*")([^"]*)(")/gm

export function isBumpPart(value: string): value is BumpPart {
  return value === 'major' || value === 'minor' || value === 'patch'
}

/** The version after one bump: a higher part resets the lower ones. */
export function nextVersion(version: string, part: BumpPart): string {
  const match = VERSION.exec(version)
  if (!match) throw new BumpError(`not a plain x.y.z version: ${JSON.stringify(version)}`)
  const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])]
  if (part === 'major') return `${major + 1}.0.0`
  if (part === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

function versionOf(path: string, text: string): string {
  const found = [...text.matchAll(VERSION_FIELD)]
  if (found.length !== 1) throw new BumpError(`${path}: expected exactly one "version" field, found ${found.length}`)
  return found[0][2]
}

export interface BumpPlan {
  readonly from: string
  readonly to: string
  /** The new text of every file, in the order given. */
  readonly files: readonly { readonly path: string; readonly text: string }[]
}

/** Plans one bump over the given files. Refuses, never repairs, when the files disagree or carry no clean version. */
export function planBump(files: readonly { path: string; text: string }[], part: BumpPart): BumpPlan {
  if (files.length === 0) throw new BumpError('no files to bump')
  const versions = files.map((file) => versionOf(file.path, file.text))
  if (new Set(versions).size !== 1) {
    throw new BumpError(`the manifests disagree: ${files.map((file, i) => `${file.path} ${versions[i]}`).join(', ')}`)
  }
  const to = nextVersion(versions[0], part)
  return {
    from: versions[0],
    to,
    files: files.map((file) => ({ path: file.path, text: file.text.replace(VERSION_FIELD, (_all, pre, _old, post) => `${pre}${to}${post}`) }))
  }
}

/**
 * Bumps every manifest under `root`, all or none: every new text is written to a temporary file
 * first, so a failure there changes nothing; a failed rename puts back the files already renamed.
 */
export function applyBump(root: string, part: BumpPart, files: readonly string[] = VERSION_FILES): BumpPlan {
  const before = files.map((path) => ({ path, text: readFileSync(join(root, path), 'utf8') }))
  const plan = planBump(before, part)
  const temps = plan.files.map((file) => `${join(root, file.path)}.bump-tmp`)
  const renamed: number[] = []
  try {
    plan.files.forEach((file, i) => writeFileSync(temps[i], file.text, { flag: 'wx' }))
    plan.files.forEach((file, i) => {
      renameSync(temps[i], join(root, file.path))
      renamed.push(i)
    })
  } catch (error) {
    for (const i of renamed) writeFileSync(join(root, before[i].path), before[i].text)
    for (const temp of temps) rmSync(temp, { force: true })
    throw error
  }
  return plan
}
