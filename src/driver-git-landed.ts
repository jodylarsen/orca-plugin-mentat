/**
 * Whether the work of a branch is on the base or on the integration branch although its tip is not
 * (docs/session-driver.md section 3): it went in through another pull request, as a squash, a cherry-pick or a
 * rebase, or the repository integrates on `develop` and not on the base the driver resolved. Read by content, never
 * by a pull request's number, and only from the trees as they are now: a patch that was once applied and then
 * reverted is not landed, so `git cherry` is not used. Read-only git between commits (no worktree file is read, so
 * no filter program runs); every failure or bound leaves the answer out, which reads as "not shown". A submodule pointer is compared like a file.
 */

/** The part of a git runner this needs. */
export type GitCall = (...args: string[]) => Promise<{ code: number | null; stdout: string }>

/** Files of a branch that are compared by content; a larger branch is not compared. */
export const MAX_COMPARED_FILES = 300
/** Branches a repository may integrate on, besides the base the driver resolved. */
const INTEGRATION_BRANCHES: readonly string[] = ['develop', 'development']
const REMOTE_PREFIX = 'refs/remotes/origin/'

export interface LandedFacts {
  /** The base has the tip's version of every file the branch changed: the changes are in it. Absent when not shown. */
  contentInBase?: true
  /** The branch the repository integrates on, when the work is on its history. Absent when none. */
  integrationBranch?: string
  /** The tip is in that branch, or it has the tip's version of every file the branch changed. Absent when not shown. */
  contentInIntegration?: true
  /** The tip is the integration branch's own tip: a pull request at it went in by another route, and a branch that was only cut there has no work of its own. */
}

/** Whether `target` has, for every file the branch changed since `mergeBase`, the version the tip has. */
async function sameFiles(git: GitCall, target: string, tip: string, mergeBase: string): Promise<boolean> {
  const names = await git('diff', '--name-only', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', mergeBase, tip)
  if (names.code !== 0) return false
  const files = names.stdout.split('\0').filter(Boolean)
  // A name that did not survive decoding would match no path, and a diff of no path is equal.
  if (files.length === 0 || files.length > MAX_COMPARED_FILES || files.some((f) => f.includes('\uFFFD'))) return false
  const same = await git('diff', '--quiet', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', target, tip, '--', ...files.map((f) => `:(top,literal)${f}`))
  return same.code === 0
}

/** `true` or `false` only when git said so (exit 0 or 1); any other answer is unknown, and unknown is never a reason to name a branch. */
async function isAncestor(git: GitCall, older: string, newer: string): Promise<boolean | null> {
  const res = await git('merge-base', '--is-ancestor', older, newer)
  return res.code === 0 ? true : res.code === 1 ? false : null
}

async function mergeBaseOf(git: GitCall, a: string, b: string): Promise<string | null> {
  const res = await git('merge-base', a, b)
  return res.code === 0 ? res.stdout.trim() || null : null
}

/**
 * The branch the repository integrates on, when the work was cut from it: `origin/<name>` exists, differs from the
 * base, and the tip's common commit with it is not already in the base (a hotfix cut from the base is no work of the
 * integration branch, and must not be excused for going into it). After a release that puts the whole of it in the
 * base, a branch cut from it reads as cut from the base: the driver then asks, and the owner answers. A tip that is
 * already in the integration branch gives no answer: its history cannot tell a branch cut from there from a hotfix
 * cut from the base that was merged there, so nothing is excused.
 */
async function integrationOf(git: GitCall, baseRef: string, tip: string): Promise<{ name: string; mergeBase: string; tip: string } | undefined> {
  const listed = await git('for-each-ref', '--format=%(refname)', ...INTEGRATION_BRANCHES.map((name) => `${REMOTE_PREFIX}${name}`))
  const there = listed.code === 0 ? new Set(listed.stdout.split(/\r?\n/).filter(Boolean)) : new Set<string>()
  for (const name of INTEGRATION_BRANCHES) {
    const ref = `${REMOTE_PREFIX}${name}`
    if (baseRef === ref || !there.has(ref)) continue
    const [fromIntegration, head] = await Promise.all([mergeBaseOf(git, tip, ref), git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`)])
    if (fromIntegration && head.code === 0 && fromIntegration !== tip && (await isAncestor(git, fromIntegration, baseRef)) === false) return { name, mergeBase: fromIntegration, tip: head.stdout.trim() }
  }
  return undefined
}

/**
 * What is known of where the work of a tip went, read now. `mergedIntoBase` says whether the tip is in the base
 * already, in which case only the integration branch is looked for. Never throws.
 */
export async function landedFacts(git: GitCall, baseRef: string, tip: string, mergeBase: string | null, mergedIntoBase: boolean): Promise<LandedFacts> {
  try {
    const integration = await integrationOf(git, baseRef, tip)
    const contentInBase = !mergedIntoBase && mergeBase !== null && (await sameFiles(git, baseRef, tip, mergeBase))
    const integrationRef = integration ? `${REMOTE_PREFIX}${integration.name}` : null
    // The files are those the branch changed since it was cut from the integration branch (not the unreleased work
    // that was there already), read in the integration branch as it is now, so that a merge that was reverted there is not landed.
    const contentInIntegration = integration !== undefined && integrationRef !== null && (await sameFiles(git, integrationRef, tip, integration.mergeBase))
    return { ...(contentInBase ? { contentInBase: true as const } : {}), ...(integration ? { integrationBranch: integration.name } : {}), ...(contentInIntegration ? { contentInIntegration: true as const } : {}) }
  } catch {
    return {}
  }
}
