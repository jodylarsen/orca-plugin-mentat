/**
 * Whether the work of a branch is on the integration branch although its tip is not (docs/session-driver.md
 * section 3): it went in through another pull request, as a squash, a cherry-pick or a rebase, or the repository
 * integrates on `develop` and not on the base the driver resolved. Read by content, never by a pull request's number.
 * Read-only git between commits only (no worktree file is read, so no filter program runs); every failure or bound
 * leaves the answer out, which reads as "not shown".
 */

/** The part of a git runner this needs. */
export type GitCall = (...args: string[]) => Promise<{ code: number | null; stdout: string }>

/** Files of a branch that are compared by content; a larger branch is not compared. */
export const MAX_COMPARED_FILES = 300
/** Branches a repository may integrate on, besides the base the driver resolved. */
const INTEGRATION_BRANCHES: readonly string[] = ['develop', 'development']
const REMOTE_PREFIX = 'refs/remotes/origin/'

export interface LandedFacts {
  /** The branch's changes are in the base: every commit has an equal patch there, or the base has the tip's version of every file the branch changed. Absent when not shown. */
  contentInBase?: true
  /** The branch the repository integrates on instead of the base, when the work came from it. */
  integrationBranch?: string
}

async function sameFiles(git: GitCall, baseRef: string, tip: string, mergeBase: string): Promise<boolean> {
  const names = await git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', mergeBase, tip)
  if (names.code !== 0) return false
  const files = names.stdout.split('\0').filter(Boolean)
  if (files.length === 0 || files.length > MAX_COMPARED_FILES) return false
  const same = await git('diff', '--quiet', '--no-ext-diff', '--no-textconv', baseRef, tip, '--', ...files.map((f) => `:(literal)${f}`))
  return same.code === 0
}

/** `git cherry` marks a commit whose patch the base has with `-` and one it lacks with `+`. */
async function allPatchesThere(git: GitCall, baseRef: string, tip: string): Promise<boolean> {
  const res = await git('cherry', baseRef, tip)
  const lines = res.stdout.split(/\r?\n/).filter(Boolean)
  return res.code === 0 && lines.length > 0 && lines.every((l) => l.startsWith('- '))
}

async function isAncestor(git: GitCall, older: string, newer: string): Promise<boolean> {
  return (await git('merge-base', '--is-ancestor', older, newer)).code === 0
}

async function mergeBaseOf(git: GitCall, a: string, b: string): Promise<string | null> {
  const res = await git('merge-base', a, b)
  return res.code === 0 ? res.stdout.trim() || null : null
}

/**
 * The branch the repository integrates on, when the work was cut from it: `origin/<name>` exists, has the base in
 * its history, and the tip shares a strictly more recent commit with it than with the base.
 */
async function integrationOf(git: GitCall, baseRef: string, tip: string): Promise<string | undefined> {
  const listed = await git('for-each-ref', '--format=%(refname)', ...INTEGRATION_BRANCHES.map((name) => `${REMOTE_PREFIX}${name}`))
  const there = listed.code === 0 ? new Set(listed.stdout.split(/\r?\n/).filter(Boolean)) : new Set<string>()
  for (const name of INTEGRATION_BRANCHES) {
    const ref = `${REMOTE_PREFIX}${name}`
    if (baseRef === ref || !there.has(ref)) continue
    if (!(await isAncestor(git, baseRef, ref))) continue
    const [fromBase, fromIntegration] = await Promise.all([mergeBaseOf(git, tip, baseRef), mergeBaseOf(git, tip, ref)])
    if (fromBase && fromIntegration && fromBase !== fromIntegration && (await isAncestor(git, fromBase, fromIntegration))) return name
  }
  return undefined
}

/** For a tip that is not in the base: whether its content is, and which branch the work was cut from. Never throws. */
export async function landedFacts(git: GitCall, baseRef: string, tip: string, mergeBase: string | null): Promise<LandedFacts> {
  try {
    const [content, integrationBranch] = await Promise.all([
      mergeBase ? sameFiles(git, baseRef, tip, mergeBase).then((same) => same || allPatchesThere(git, baseRef, tip)) : allPatchesThere(git, baseRef, tip),
      integrationOf(git, baseRef, tip)
    ])
    // Work that is already in the branch the repository integrates on is landed too, whatever the base the driver resolved.
    const inIntegration = integrationBranch !== undefined && (await isAncestor(git, tip, `${REMOTE_PREFIX}${integrationBranch}`))
    return { ...(content || inIntegration ? { contentInBase: true as const } : {}), ...(integrationBranch ? { integrationBranch } : {}) }
  } catch {
    return {}
  }
}
