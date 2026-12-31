/**
 * `make release`: bump the version on a copy of origin/main, open a pull request for it, wait for its check, ask the
 * owner, and only on a yes merge it and tag the merge commit. Run by a person with their own git and gh logins, so
 * the pull request is theirs and its check runs normally. No agent review and no LLM: the bump is fixed code and
 * the owner's answer is the approval. Node builtins and `.ts` suffixes only, like the `pr-review*` files.
 */
import { existsSync } from 'node:fs'
import { BUMP_PART, VERSION_FILES, applyBump, type BumpPart } from './version-bump.ts'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Everything the release touches outside this file, so that a test can stand in for the forge and the owner. */
export interface ReleaseIo {
  /** Runs `git` or `gh` with an argument list (no shell) in a folder. */
  run(command: 'git' | 'gh', args: readonly string[], cwd: string, timeoutMs?: number): RunResult
  /** Asks the owner a yes/no question. Anything but a clear yes, including no terminal, is no. */
  ask(question: string): Promise<boolean>
  say(line: string): void
  sleep(ms: number): Promise<void>
  /** A new empty folder for the work copy: created here, removed with the work copy. */
  tempPath(): string
}

export class ReleaseError extends Error {}

export const BASE = 'main'
const CHECK_WAIT_TRIES = 12
const CHECK_WAIT_MS = 10_000
/** One watch of the check is given this long; a check that is still pending after it is an error, not a hang. */
const CHECK_TIMEOUT_MS = 30 * 60_000
const MERGE_READ_TRIES = 6
const MERGE_READ_MS = 5_000

export interface ReleaseResult {
  readonly version: string
  readonly pr: number
  readonly merged: boolean
  readonly tagged: boolean
}

interface OpenPr {
  number: number
  url: string
  headRefOid: string
}

function need(result: RunResult, what: string): string {
  if (result.code !== 0) throw new ReleaseError(`${what} failed: ${(result.stderr || result.stdout).trim().slice(0, 600)}`)
  return result.stdout.trim()
}

function parseJson(text: string, what: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    throw new ReleaseError(`${what} gave an answer that is not JSON`)
  }
}

export async function release(io: ReleaseIo, root: string, part: BumpPart = BUMP_PART): Promise<ReleaseResult> {
  const git = (cwd: string, ...args: string[]) => io.run('git', args, cwd)
  const gh = (cwd: string, ...args: string[]) => io.run('gh', args, cwd)

  need(git(root, 'fetch', '--quiet', 'origin', BASE), `git fetch origin ${BASE}`)
  const base = need(git(root, 'rev-parse', `refs/remotes/origin/${BASE}^{commit}`), 'reading origin/main')
  const work = io.tempPath()
  try {
    need(git(root, 'worktree', 'add', '--quiet', '--detach', work, base), 'making a work copy of origin/main')
    const plan = applyBump(work, part)
    const tag = `v${plan.to}`
    const branch = `release/${tag}`
    if (tagExists(io, root, tag)) {
      throw new ReleaseError(`${tag} exists already (on origin or in this repository): nothing to release, or main carries a version that was tagged without being bumped`)
    }
    await tagThePreviousRelease(io, root, plan.from, base)
    io.say(`origin/main is at ${plan.from}; releasing ${plan.to}`)

    let pr = findPr(gh(root, 'pr', 'list', '--head', branch, '--base', BASE, '--state', 'open', '--json', PR_FIELDS))
    if (pr) {
      io.say(`${branch} has an open pull request already: checking it, then continuing with #${pr.number}`)
    } else {
      if (need(git(root, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`), 'listing the branches of origin') !== '') {
        throw new ReleaseError(`origin has ${branch} but no open pull request for it: look at it, then remove it with git push origin --delete ${branch} and run again`)
      }
      need(git(work, 'add', '--', ...VERSION_FILES), 'staging the manifests')
      need(git(work, 'commit', '--quiet', '-m', `chore: release ${tag}`, '-m', `Raises the version from ${plan.from} to ${plan.to} in the four manifests that carry it.`), 'committing the bump')
      // The commit stays on the detached head: no local branch is left behind for the next run to trip on.
      need(git(work, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`), `pushing ${branch}`)
      need(gh(root, 'pr', 'create', '--base', BASE, '--head', branch, '--title', `chore: release ${tag}`, '--body', bodyOf(plan.from, plan.to)), 'opening the pull request')
      pr = findPr(gh(root, 'pr', 'list', '--head', branch, '--base', BASE, '--state', 'open', '--json', PR_FIELDS))
      if (!pr) throw new ReleaseError('the pull request was opened but could not be found again')
    }
    // Whoever can push the branch can change it: only exactly this bump of these four files is offered for a yes.
    verifyHead(io, root, branch, pr.headRefOid, plan.files)

    await waitForChecks(io, root, pr.number)
    io.say(`Pull request #${pr.number}: ${pr.url}\nIt carries exactly the bump of ${VERSION_FILES.length} manifests from ${plan.from} to ${plan.to}, at ${pr.headRefOid}.`)
    if (!(await io.ask(`Its check passed. Merge #${pr.number} (${pr.headRefOid.slice(0, 12)}) and tag ${tag}?`))) {
      io.say(`Left open. Run make release again to finish it, or close #${pr.number} and remove the branch with git push origin --delete ${branch}.`)
      return { version: plan.to, pr: pr.number, merged: false, tagged: false }
    }

    // The base or the head may have been changed while the owner was reading: look again right before merging.
    const now = parseJson(need(gh(root, 'pr', 'view', String(pr.number), '--json', 'state,baseRefName,headRefOid'), `reading #${pr.number}`), 'gh pr view') as { state?: string; baseRefName?: string; headRefOid?: string }
    if (now.state !== 'OPEN' || now.baseRefName !== BASE || now.headRefOid !== pr.headRefOid) throw new ReleaseError(`#${pr.number} changed while it was shown (state ${now.state}, base ${now.baseRefName}, head ${now.headRefOid}): nothing was merged`)
    need(gh(root, 'pr', 'merge', String(pr.number), '--merge', '--match-head-commit', pr.headRefOid), `merging #${pr.number}`)
    return await tagMerged(io, root, pr.number, branch, tag, plan.to)
  } finally {
    const removed = git(root, 'worktree', 'remove', '--force', work)
    if (removed.code !== 0 && existsSync(work)) io.say(`Could not remove the work copy ${work}: remove it with git worktree remove --force ${work}`)
  }
}

const PR_FIELDS = 'number,url,headRefOid,isCrossRepository,baseRefName'

function tagExists(io: ReleaseIo, root: string, tag: string): boolean {
  const remote = need(io.run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], root), 'listing the tags of origin')
  return remote !== '' || io.run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], root).code === 0
}

/**
 * A release whose merge went through but whose tag did not (a lost connection) would be skipped by the next bump.
 * So when the version main carries has no tag, the commit that brought it is shown and the owner is asked to tag it.
 */
async function tagThePreviousRelease(io: ReleaseIo, root: string, current: string, base: string): Promise<void> {
  const tag = `v${current}`
  if (tagExists(io, root, tag)) return
  const found = io.run('git', ['log', base, '--first-parent', '-1', '--format=%H %s', `-S"version": "${current}"`, '--', 'orca-plugin.json'], root)
  const [commit, ...subject] = found.stdout.trim().split(' ')
  if (found.code !== 0 || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
    io.say(`${tag} has no tag, and the commit that brought it could not be found: tag it by hand if it was released.`)
    return
  }
  if (!(await io.ask(`${tag} (the version of main) has no tag. Tag ${commit.slice(0, 12)} "${subject.join(' ')}" as ${tag} first?`))) return
  need(io.run('git', ['tag', '-a', tag, '-m', `Release ${tag}`, commit], root), `tagging ${tag}`)
  need(io.run('git', ['push', '--quiet', 'origin', `refs/tags/${tag}`], root), `pushing ${tag}`)
  io.say(`Tagged ${tag} at ${commit}.`)
}

/** Everything after the merge says that it was merged, and what to do by hand when a step fails. */
async function tagMerged(io: ReleaseIo, root: string, number: number, branch: string, tag: string, version: string): Promise<ReleaseResult> {
  let merged = ''
  try {
    merged = await mergeCommitOf(io, root, number)
    need(io.run('git', ['fetch', '--quiet', 'origin', BASE], root), 'fetching the merged main')
    need(io.run('git', ['merge-base', '--is-ancestor', merged, `refs/remotes/origin/${BASE}`], root), `checking that ${merged} is on origin/main`)
    need(io.run('git', ['tag', '-a', tag, '-m', `Release ${tag}`, merged], root), `tagging ${tag}`)
    need(io.run('git', ['push', '--quiet', 'origin', `refs/tags/${tag}`], root), `pushing ${tag}`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new ReleaseError(`#${number} is MERGED${merged ? ` at ${merged}` : ''}, but the tag is not made: ${message}\nFinish by hand: git tag -a ${tag} -m "Release ${tag}" ${merged || '<the merge commit>'} && git push origin refs/tags/${tag} (running make release again offers to tag it).`)
  }
  const deleted = io.run('git', ['push', '--quiet', 'origin', '--delete', branch], root)
  if (deleted.code !== 0) io.say(`Could not remove the branch ${branch} from origin: git push origin --delete ${branch}`)
  io.say(`Merged #${number} and tagged ${tag} at ${merged}. Update your checkout of ${BASE} with git pull --ff-only.`)
  return { version, pr: number, merged: true, tagged: true }
}

/** The pull request head must be one commit tree that differs from the base of main only in the four manifests, with exactly the planned texts. */
function verifyHead(io: ReleaseIo, root: string, branch: string, head: string, planned: readonly { path: string; text: string }[]): void {
  need(io.run('git', ['fetch', '--quiet', 'origin', `refs/heads/${branch}`], root), `fetching ${branch}`)
  const fetched = need(io.run('git', ['rev-parse', 'FETCH_HEAD^{commit}'], root), `reading ${branch}`)
  if (fetched !== head) throw new ReleaseError(`${branch} moved while it was read (${fetched}, the pull request says ${head}): run make release again`)
  const mergeBase = need(io.run('git', ['merge-base', `refs/remotes/origin/${BASE}`, head], root), 'finding where the pull request starts')
  const changed = need(io.run('git', ['diff', '--name-only', '--no-ext-diff', mergeBase, head, '--'], root), 'listing what the pull request changes').split('\n').filter(Boolean).sort()
  const wanted = [...VERSION_FILES].sort()
  if (JSON.stringify(changed) !== JSON.stringify(wanted)) throw new ReleaseError(`${branch} at ${head} is not the bump: it changes ${changed.join(', ') || 'nothing'}, and a release changes only ${wanted.join(', ')}. Nothing was merged; look at ${branch}.`)
  for (const file of planned) {
    const text = io.run('git', ['show', `${head}:${file.path}`], root)
    if (text.code !== 0 || text.stdout !== file.text) throw new ReleaseError(`${file.path} at ${head} is not the planned bump (a version other than the next one, or other edits). Nothing was merged; look at ${branch}.`)
  }
}

function bodyOf(from: string, to: string): string {
  return `Release ${to}: raises the version from ${from} to ${to} in the four manifests that carry it (\`make release\`). The owner merges this and the tag is made on the merge commit.`
}

/** The open pull request for the release branch of this repository into main: a pull request from a fork is none of ours. */
function findPr(result: RunResult): OpenPr | null {
  const list = parseJson(need(result, 'listing pull requests'), 'gh pr list')
  if (!Array.isArray(list)) throw new ReleaseError('gh pr list gave no list')
  const ours = list.filter((entry: Partial<OpenPr> & { isCrossRepository?: boolean; baseRefName?: string }) => entry.isCrossRepository === false && entry.baseRefName === BASE)
  if (ours.length > 1) throw new ReleaseError('more than one open pull request is from this branch: close the extra ones')
  if (ours.length === 0) return null
  const first = ours[0] as Partial<OpenPr>
  if (typeof first.number !== 'number' || typeof first.url !== 'string' || typeof first.headRefOid !== 'string' || !/^[0-9a-f]{40}$/.test(first.headRefOid)) throw new ReleaseError('gh pr list gave a pull request without number, url or head')
  return { number: first.number, url: first.url, headRefOid: first.headRefOid }
}

/** The check of a new pull request may not be registered yet: "no checks reported" is waited out, a failed check is not. */
async function waitForChecks(io: ReleaseIo, root: string, number: number): Promise<void> {
  for (let i = 0; i < CHECK_WAIT_TRIES; i++) {
    const r = io.run('gh', ['pr', 'checks', String(number), '--watch', '--interval', '10'], root, CHECK_TIMEOUT_MS)
    if (r.code === 0) return
    const text = `${r.stdout}\n${r.stderr}`
    if (!/no checks reported/i.test(text)) throw new ReleaseError(`the check of #${number} did not pass:\n${text.trim().slice(0, 800)}`)
    await io.sleep(CHECK_WAIT_MS)
  }
  throw new ReleaseError(`#${number} has no check after ${(CHECK_WAIT_TRIES * CHECK_WAIT_MS) / 1000} seconds: look at it on GitHub`)
}

/** The merge commit, once the forge reports the pull request as merged. */
async function mergeCommitOf(io: ReleaseIo, root: string, number: number): Promise<string> {
  for (let i = 0; i < MERGE_READ_TRIES; i++) {
    const r = io.run('gh', ['pr', 'view', String(number), '--json', 'state,mergeCommit'], root)
    if (r.code === 0) {
      const view = parseJson(r.stdout, 'gh pr view') as { state?: string; mergeCommit?: { oid?: string } | null }
      const oid = view.mergeCommit?.oid
      if (view.state === 'MERGED' && typeof oid === 'string' && /^[0-9a-f]{40}$/.test(oid)) return oid
    }
    await io.sleep(MERGE_READ_MS)
  }
  throw new ReleaseError(`#${number} was merged, but its merge commit could not be read: tag it by hand`)
}
