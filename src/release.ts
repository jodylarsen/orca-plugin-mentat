/**
 * `make release`: bump the version on a copy of origin/main, open a pull request for it, wait for its check, ask the
 * owner, and only on a yes merge it and tag the merge commit. Run by a person with their own git and gh logins, so
 * the pull request is theirs and its check runs normally. No agent review and no LLM: the bump is fixed code and
 * the owner's answer is the approval. Node builtins and `.ts` suffixes only, like the `pr-review*` files.
 */
import { BUMP_PART, VERSION_FILES, applyBump, type BumpPart } from './version-bump.ts'

export interface RunResult {
  code: number
  stdout: string
  stderr: string
}

/** Everything the release touches outside this file, so that a test can stand in for the forge and the owner. */
export interface ReleaseIo {
  /** Runs `git` or `gh` with an argument list (no shell) in a folder. */
  run(command: 'git' | 'gh', args: readonly string[], cwd: string): RunResult
  /** Asks the owner a yes/no question. Anything but a clear yes, including no terminal, is no. */
  ask(question: string): Promise<boolean>
  say(line: string): void
  sleep(ms: number): Promise<void>
  /** A new folder name that does not exist yet. */
  tempPath(): string
}

export class ReleaseError extends Error {}

export const BASE = 'main'
const CHECK_WAIT_TRIES = 12
const CHECK_WAIT_MS = 10_000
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
  need(git(root, 'worktree', 'add', '--quiet', '--detach', work, base), 'making a work copy of origin/main')
  try {
    const plan = applyBump(work, part)
    const tag = `v${plan.to}`
    const branch = `release/${tag}`
    if (need(git(root, 'ls-remote', '--tags', 'origin', `refs/tags/${tag}`), 'listing the tags of origin') !== '') {
      throw new ReleaseError(`${tag} is on origin already: nothing to release, or main carries a version that was tagged without being bumped`)
    }
    io.say(`origin/main is at ${plan.from}; releasing ${plan.to}`)

    let pr = openPr(gh(root, 'pr', 'list', '--head', branch, '--base', BASE, '--state', 'open', '--json', 'number,url,headRefOid'))
    if (pr) {
      io.say(`${branch} has an open pull request already: continuing with #${pr.number}`)
    } else {
      need(git(work, 'switch', '--quiet', '-c', branch), `making the branch ${branch}`)
      need(git(work, 'add', '--', ...VERSION_FILES), 'staging the manifests')
      need(git(work, 'commit', '--quiet', '-m', `chore: release ${tag}`, '-m', `Raises the version from ${plan.from} to ${plan.to} in the four manifests that carry it.`), 'committing the bump')
      need(git(work, 'push', '--quiet', '-u', 'origin', branch), `pushing ${branch}`)
      need(gh(root, 'pr', 'create', '--base', BASE, '--head', branch, '--title', `chore: release ${tag}`, '--body', bodyOf(plan.from, plan.to)), 'opening the pull request')
      pr = openPr(gh(root, 'pr', 'list', '--head', branch, '--base', BASE, '--state', 'open', '--json', 'number,url,headRefOid'))
      if (!pr) throw new ReleaseError('the pull request was opened but could not be found again')
    }

    await waitForChecks(io, root, pr.number)
    io.say(`Pull request #${pr.number}: ${pr.url}`)
    if (!(await io.ask(`Its check passed. Merge #${pr.number} and tag ${tag}?`))) {
      io.say(`Left open. Run make release again to finish it, or close #${pr.number}.`)
      return { version: plan.to, pr: pr.number, merged: false, tagged: false }
    }

    need(gh(root, 'pr', 'merge', String(pr.number), '--merge', '--match-head-commit', pr.headRefOid), `merging #${pr.number}`)
    const merged = await mergeCommitOf(io, root, pr.number)
    need(git(root, 'fetch', '--quiet', 'origin', BASE), 'fetching the merged main')
    need(git(root, 'merge-base', '--is-ancestor', merged, `refs/remotes/origin/${BASE}`), `checking that ${merged} is on origin/main`)
    need(git(root, 'tag', '-a', tag, '-m', `Release ${tag}`, merged), `tagging ${tag}`)
    need(git(root, 'push', '--quiet', 'origin', `refs/tags/${tag}`), `pushing ${tag}`)
    git(root, 'push', '--quiet', 'origin', '--delete', branch)
    io.say(`Merged #${pr.number} and tagged ${tag} at ${merged}. Update your checkout of ${BASE} with git pull --ff-only.`)
    return { version: plan.to, pr: pr.number, merged: true, tagged: true }
  } finally {
    git(root, 'worktree', 'remove', '--force', work)
  }
}

function bodyOf(from: string, to: string): string {
  return `Release ${to}: raises the version from ${from} to ${to} in the four manifests that carry it (\`make release\`). The owner merges this and the tag is made on the merge commit.`
}

function openPr(result: RunResult): OpenPr | null {
  const list = parseJson(need(result, 'listing pull requests'), 'gh pr list')
  if (!Array.isArray(list) || list.length === 0) return null
  const first = list[0] as Partial<OpenPr>
  if (typeof first.number !== 'number' || typeof first.url !== 'string' || typeof first.headRefOid !== 'string') throw new ReleaseError('gh pr list gave a pull request without number, url or head')
  return { number: first.number, url: first.url, headRefOid: first.headRefOid }
}

/** The check of a new pull request may not be registered yet: "no checks reported" is waited out, a failed check is not. */
async function waitForChecks(io: ReleaseIo, root: string, number: number): Promise<void> {
  for (let i = 0; i < CHECK_WAIT_TRIES; i++) {
    const r = io.run('gh', ['pr', 'checks', String(number), '--watch', '--interval', '10'], root)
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
