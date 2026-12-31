/**
 * `make release`: bump the version on a copy of origin/main, open a pull request for it, wait for its check, ask the
 * owner, and only on a yes merge it and tag the merge commit. Run by a person with their own git and gh logins, so
 * the pull request is theirs and its check runs normally. No agent review and no LLM: the bump is fixed code and
 * the owner's answer is the approval. Node builtins and `.ts` suffixes only, like the `pr-review*` files.
 */
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'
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
  // gh is told the repository that origin names, so that its own default can never point somewhere else.
  // The addresses git really uses (url rewrites included): one to fetch from, and every one it pushes to, all the same repository.
  const fetchUrls = need(git(root, 'remote', 'get-url', '--all', 'origin'), 'reading the address of origin').split('\n').filter(Boolean)
  if (fetchUrls.length !== 1) throw new ReleaseError(`origin has ${fetchUrls.length} addresses: make release needs exactly one, so that git and gh name one repository`)
  const name = repositoryOf(fetchUrls[0])
  for (const pushUrl of need(git(root, 'remote', 'get-url', '--push', '--all', 'origin'), 'reading the push address of origin').split('\n').filter(Boolean)) {
    if (repositoryOf(pushUrl).toLowerCase() !== name.toLowerCase()) throw new ReleaseError(`git pushes origin to another repository than ${name}: make release pushes and merges in one repository only`)
  }
  // With the host, so that GH_HOST can never send gh to another server than git talks to.
  const repo = `github.com/${name}`
  const gh = (cwd: string, ...args: string[]) => io.run('gh', [...args, '--repo', repo], cwd)

  need(git(root, 'fetch', '--quiet', 'origin', `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`), `git fetch origin ${BASE}`)
  const base = need(git(root, 'rev-parse', `refs/remotes/origin/${BASE}^{commit}`), 'reading origin/main')
  const work = io.tempPath()
  try {
    need(git(root, '-c', 'core.autocrlf=false', 'worktree', 'add', '--quiet', '--detach', work, base), 'making a work copy of origin/main')
    const plan = applyBump(work, part)
    const tag = `v${plan.to}`
    const branch = `release/${tag}`
    if (tagExists(io, root, tag)) {
      throw new ReleaseError(`${tag} exists already (on origin or in this repository): nothing to release, or main carries a version that was tagged without being bumped`)
    }
    if (await tagThePreviousRelease(io, root, plan.from, base)) return { version: plan.from, pr: 0, merged: true, tagged: true }
    io.say(`origin/main is at ${plan.from}; releasing ${plan.to}`)

    let pr = findPr(gh(root, 'pr', 'list', '--head', branch, '--base', BASE, '--state', 'open', '--json', PR_FIELDS))
    if (pr) {
      io.say(`${branch} has an open pull request already: checking it, then continuing with #${pr.number}`)
    } else {
      if (need(git(root, 'ls-remote', '--heads', 'origin', `refs/heads/${branch}`), 'listing the branches of origin') !== '') {
        throw new ReleaseError(`origin has ${branch} but no open pull request for it: look at it, then remove it with git push origin --delete ${branch} and run again`)
      }
      need(git(work, '-c', 'core.autocrlf=false', 'add', '--', ...VERSION_FILES), 'staging the manifests')
      need(git(work, 'commit', '--quiet', '-m', `chore: release ${tag}`, '-m', `Raises the version from ${plan.from} to ${plan.to} in the four manifests that carry it.`), 'committing the bump')
      // The commit stays on the detached head: no local branch is left behind for the next run to trip on.
      // Pushed from the checked-out repository, whose addresses were judged above, never from the work copy (its own config could differ).
      const commit = need(git(work, 'rev-parse', 'HEAD'), 'reading the release commit')
      need(git(root, 'push', '--quiet', '--no-follow-tags', 'origin', `${commit}:refs/heads/${branch}`), `pushing ${branch}`)
      const created = gh(root, 'pr', 'create', '--base', BASE, '--head', branch, '--title', `chore: release ${tag}`, '--body', bodyOf(plan.from, plan.to))
      if (created.code !== 0) throw new ReleaseError(`opening the pull request failed: ${(created.stderr || created.stdout).trim().slice(0, 500)}\nThe branch ${branch} is on origin now, and make release will not reuse it without a pull request: open the pull request for it by hand, or remove it with git push origin --delete ${branch} and run again.`)
      pr = findPr(gh(root, 'pr', 'list', '--head', branch, '--base', BASE, '--state', 'open', '--json', PR_FIELDS))
      if (!pr) throw new ReleaseError('the pull request was opened but could not be found again')
    }
    // Whoever can push the branch can change it: only exactly this bump of these four files is offered for a yes.
    verifyHead(io, root, branch, pr.headRefOid, plan.files)

    await waitForChecks(io, root, repo, pr.number)
    {
      const still = parseJson(need(gh(root, 'pr', 'view', String(pr.number), '--json', 'headRefOid'), `reading #${pr.number}`), 'gh pr view') as { headRefOid?: string }
      if (still.headRefOid !== pr.headRefOid) throw new ReleaseError(`#${pr.number} changed while its check was watched (head ${still.headRefOid}): nothing was merged; run make release again`)
    }
    io.say(`Pull request #${pr.number}: ${pr.url}\nIt carries exactly the bump of ${VERSION_FILES.length} manifests from ${plan.from} to ${plan.to}, at ${pr.headRefOid}.`)
    if (!(await io.ask(`Its check passed. Merge #${pr.number} (${pr.headRefOid.slice(0, 12)}) and tag ${tag}?`))) {
      io.say(`Left open. Run make release again to finish it, or close #${pr.number} and remove the branch with git push origin --delete ${branch}.`)
      return { version: plan.to, pr: pr.number, merged: false, tagged: false }
    }

    // The base or the head may have been changed while the owner was reading: look again right before merging.
    const now = parseJson(need(gh(root, 'pr', 'view', String(pr.number), '--json', 'state,baseRefName,headRefOid'), `reading #${pr.number}`), 'gh pr view') as { state?: string; baseRefName?: string; headRefOid?: string }
    if (now.state !== 'OPEN' || now.baseRefName !== BASE || now.headRefOid !== pr.headRefOid) throw new ReleaseError(`#${pr.number} changed while it was shown (state ${now.state}, base ${now.baseRefName}, head ${now.headRefOid}): nothing was merged`)
    const merge = gh(root, 'pr', 'merge', String(pr.number), '--merge', '--match-head-commit', pr.headRefOid)
    if (merge.code !== 0) {
      // A merge can land and its answer be lost: ask the forge what is true before calling it a failure.
      const after = gh(root, 'pr', 'view', String(pr.number), '--json', 'state')
      let state: string | undefined
      try {
        state = after.code === 0 ? (JSON.parse(after.stdout) as { state?: string }).state : undefined
      } catch {
        state = undefined
      }
      if (state === 'CLOSED') throw new ReleaseError(`#${pr.number} was closed before it could be merged: nothing was merged or tagged. ${(merge.stderr || merge.stdout).trim().slice(0, 300)}`)
      if (state === 'MERGED') io.say(`gh reported an error, but #${pr.number} is merged: ${(merge.stderr || merge.stdout).trim().slice(0, 200)}`)
      else if (state === 'OPEN') throw new ReleaseError(`merging #${pr.number} failed: ${(merge.stderr || merge.stdout).trim().slice(0, 600)}`)
      else throw new ReleaseError(`merging #${pr.number} gave an error and its state could not be read, so it is not known whether it was merged: look at ${pr.url}. ${(merge.stderr || merge.stdout).trim().slice(0, 300)}`)
    }
    return await tagMerged(io, root, repo, pr.number, branch, pr.headRefOid, tag, plan.to)
  } finally {
    const removed = git(root, 'worktree', 'remove', '--force', work)
    // A folder that never became a work copy is only a folder.
    if (removed.code !== 0 && existsSync(work) && !existsSync(join(work, '.git'))) rmSync(work, { recursive: true, force: true })
    else if (removed.code !== 0 && existsSync(work)) io.say(`Could not remove the work copy ${work}: remove it with git worktree remove --force ${work}`)
  }
}

/** `owner/name` of a github.com address, in the https, ssh or scp forms. Anything else is refused: gh must not guess. */
export function repositoryOf(url: string): string {
  const match = /^(?:https:\/\/(?:[^@/]+@)?github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(url.trim())
  if (!match) throw new ReleaseError(`origin is not a github.com address (its host is not shown here, because an address can carry a token): make release works with GitHub only`)
  return `${match[1]}/${match[2]}`
}

const PR_FIELDS = 'number,url,headRefOid,isCrossRepository,baseRefName'

function remoteTagExists(io: ReleaseIo, root: string, tag: string): boolean {
  return need(io.run('git', ['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], root), 'listing the tags of origin') !== ''
}

function tagExists(io: ReleaseIo, root: string, tag: string): boolean {
  return remoteTagExists(io, root, tag) || io.run('git', ['rev-parse', '-q', '--verify', `refs/tags/${tag}`], root).code === 0
}

/**
 * A release whose merge went through but whose tag did not (a lost connection) would be skipped by the next bump.
 * So when the version main carries has no tag, the commit that brought it is shown and the owner is asked to tag it.
 */
/** True when it tagged the previous release: then the run stops, so that recovering a tag never starts the next release. */
async function tagThePreviousRelease(io: ReleaseIo, root: string, current: string, base: string): Promise<boolean> {
  const tag = `v${current}`
  if (remoteTagExists(io, root, tag)) {
    const read = io.run('git', ['ls-remote', 'origin', `refs/tags/${tag}^{}`, `refs/tags/${tag}`], root)
    const peeled = read.code === 0 ? read.stdout.trim().split('\n').pop()?.split('\t')[0] : undefined
    const onMain = peeled !== undefined && /^[0-9a-f]{40}$/.test(peeled) && io.run('git', ['merge-base', '--is-ancestor', peeled, base], root).code === 0
    if (!onMain) io.say(`Warning: ${tag} is on origin, but ${peeled ? `at ${peeled}, which is not a commit of ${BASE} (or is not known here)` : 'its commit could not be read'}: look at it before you rely on it.`)
    return false
  }
  const found = io.run('git', ['log', base, '--no-show-signature', '--first-parent', '-1', '--format=%H %s', `-S"version": "${current}"`, '--', 'orca-plugin.json'], root)
  const [commit, ...subject] = found.stdout.trim().split(' ')
  if (found.code !== 0 || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
    io.say(`${tag} has no tag on origin, and the commit that brought it could not be found: tag it by hand if it was released.`)
    return false
  }
  const versionAt = (rev: string): string | undefined => {
    const r = io.run('git', ['show', `${rev}:orca-plugin.json`], root)
    try {
      return r.code === 0 ? (JSON.parse(r.stdout) as { version?: string }).version : undefined
    } catch {
      return undefined
    }
  }
  // The commit that brought the version: it carries it and its first parent does not (a reformatting is no release).
  const before = versionAt(`${commit}^1`)
  if (versionAt(commit) !== current || before === undefined || before === current) {
    io.say(`${tag} has no tag on origin, and the commit that brought it could not be told: tag it by hand if it was released.`)
    return false
  }
  if (!(await io.ask(`${tag} (the version of main) has no tag on origin. Tag ${commit.slice(0, 12)} "${subject.join(' ')}" as ${tag} first?`))) return false
  const local = io.run('git', ['rev-list', '-n1', `refs/tags/${tag}`], root)
  if (local.code === 0 && io.run('git', ['cat-file', '-t', `refs/tags/${tag}`], root).stdout.trim() !== 'tag') throw new ReleaseError(`${tag} exists in this repository as a lightweight tag: remove it with git tag -d ${tag} and run again, so that an annotated tag is made`)
  if (local.code === 0 && local.stdout.trim() !== commit) throw new ReleaseError(`${tag} exists in this repository at ${local.stdout.trim()}, not at ${commit}: remove it with git tag -d ${tag} and run again`)
  if (local.code !== 0) need(io.run('git', ['tag', '-a', tag, '-m', `Release ${tag}`, commit], root), `tagging ${tag}`)
  const pushed = io.run('git', ['push', '--quiet', '--no-follow-tags', 'origin', `refs/tags/${tag}`], root)
  if (pushed.code !== 0 && !remoteTagPeelsTo(io, root, tag, commit)) need(pushed, `pushing ${tag} (the tag stays in this repository; run make release again to push it)`)
  io.say(`Tagged ${tag} at ${commit}. Run make release again for the next version.`)
  return true
}

/** True when origin has the tag and it peels to this commit (an answer that was lost after the push landed). */
function remoteTagPeelsTo(io: ReleaseIo, root: string, tag: string, commit: string): boolean {
  const r = io.run('git', ['ls-remote', 'origin', `refs/tags/${tag}^{}`], root)
  return r.code === 0 && r.stdout.trim().split('\t')[0] === commit
}

/** Everything after the merge says that it was merged, and what to do by hand when a step fails. */
async function tagMerged(io: ReleaseIo, root: string, repo: string, number: number, branch: string, head: string, tag: string, version: string): Promise<ReleaseResult> {
  let merged = ''
  let wrongMerge = false
  let verified = false
  try {
    merged = await mergeCommitOf(io, root, repo, number)
    need(io.run('git', ['fetch', '--quiet', 'origin', `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`], root), 'fetching the merged main')
    const onMain = io.run('git', ['merge-base', '--is-ancestor', merged, `refs/remotes/origin/${BASE}`], root)
    const second = io.run('git', ['rev-parse', `${merged}^2`], root)
    if (onMain.code !== 0 || second.code !== 0 || second.stdout.trim() !== head) {
      wrongMerge = true
      throw new ReleaseError(`#${number} is MERGED at ${merged}, but that is not the merge of the head shown on ${BASE} (it is not on origin/${BASE}, or its second parent is not ${head}). Do not tag it: look at ${merged} and the pull request.`)
    }
    verified = true
    need(io.run('git', ['tag', '-a', tag, '-m', `Release ${tag}`, merged], root), `tagging ${tag}`)
    const pushed = io.run('git', ['push', '--quiet', '--no-follow-tags', 'origin', `refs/tags/${tag}`], root)
    if (pushed.code !== 0 && remoteTagPeelsTo(io, root, tag, merged)) {
      io.say(`The tag push reported an error, but ${tag} is on origin at ${merged}.`)
    } else if (pushed.code !== 0) {
      // Not left behind: a local tag would make the recovery below, and the next run, think the tag was published.
      io.run('git', ['tag', '-d', tag], root)
      need(pushed, `pushing ${tag}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (wrongMerge) throw error
    if (!verified) throw new ReleaseError(`#${number} is MERGED${merged ? ` at ${merged}` : ''}, but it could not be checked that this is the merge of the head shown on ${BASE}, so nothing was tagged: ${message}\nRun make release again (it offers to tag the version main carries) once git and the network work.`)
    throw new ReleaseError(`#${number} is MERGED${merged ? ` at ${merged}` : ''}, but the tag is not made: ${message}\nFinish by hand: git tag -a ${tag} -m "Release ${tag}" ${merged || '<the merge commit>'} && git push origin refs/tags/${tag} (running make release again offers to tag it).`)
  }
  const deleted = io.run('git', ['push', '--quiet', `--force-with-lease=refs/heads/${branch}:${head}`, 'origin', `:refs/heads/${branch}`], root)
  const lookup = deleted.code !== 0 ? io.run('git', ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], root) : null
  // A lookup that failed proves nothing: only a clean, empty answer says the branch is gone.
  const stillThere = lookup !== null && (lookup.code !== 0 || lookup.stdout.trim() !== '')
  if (stillThere) io.say(`Could not remove the branch ${branch} from origin (it may have moved since the merge): look at it, then git push origin --delete ${branch}`)
  io.say(`Merged #${number} and tagged ${tag} at ${merged}. Update your checkout of ${BASE} with git pull --ff-only.`)
  return { version, pr: number, merged: true, tagged: true }
}

/** The pull request head must be one commit tree that differs from the base of main only in the four manifests, with exactly the planned texts. */
function verifyHead(io: ReleaseIo, root: string, branch: string, head: string, planned: readonly { path: string; text: string }[]): void {
  need(io.run('git', ['fetch', '--quiet', 'origin', `refs/heads/${branch}`], root), `fetching ${branch}`)
  const fetched = need(io.run('git', ['rev-parse', 'FETCH_HEAD^{commit}'], root), `reading ${branch}`)
  if (fetched !== head) throw new ReleaseError(`${branch} moved while it was read (${fetched}, the pull request says ${head}): run make release again`)
  const mergeBase = need(io.run('git', ['merge-base', `refs/remotes/origin/${BASE}`, head], root), 'finding where the pull request starts')
  // One commit directly on a commit of main: no merge, no commits in between that the merge would bring into main.
  const parents = need(io.run('git', ['rev-list', '--parents', '-n', '1', head], root), 'reading the parents of the head').split(' ')
  if (parents.length !== 2 || parents[1] !== mergeBase) throw new ReleaseError(`${branch} at ${head} is not the bump: it is not one commit directly on a commit of ${BASE} (parents: ${parents.slice(1).join(' ') || 'none'}). Nothing was merged; look at ${branch}.`)
  const raw = need(io.run('git', ['diff', '--raw', '--no-abbrev', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', mergeBase, head, '--'], root), 'listing what the pull request changes').split('\n').filter(Boolean)
  const odd = raw.filter((line) => !line.startsWith(':100644 100644 ') || !/ M\t/.test(line))
  if (odd.length > 0) throw new ReleaseError(`${branch} at ${head} is not the bump: it adds, removes or changes the mode of a file (${odd[0].slice(0, 120)}). Nothing was merged; look at ${branch}.`)
  const changed = raw.map((line) => line.split('\t')[1]).sort()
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
async function waitForChecks(io: ReleaseIo, root: string, repo: string, number: number): Promise<void> {
  for (let i = 0; i < CHECK_WAIT_TRIES; i++) {
    const r = io.run('gh', ['pr', 'checks', String(number), '--watch', '--interval', '10', '--repo', repo], root, CHECK_TIMEOUT_MS)
    if (r.code === 0) return
    const text = `${r.stdout}\n${r.stderr}`
    if (/ETIMEDOUT/i.test(text)) throw new ReleaseError(`the check of #${number} was still not finished after ${CHECK_TIMEOUT_MS / 60_000} minutes: look at it on GitHub, then run make release again`)
    if (!/no checks reported/i.test(text)) throw new ReleaseError(`the check of #${number} did not pass:\n${text.trim().slice(-800)}`)
    await io.sleep(CHECK_WAIT_MS)
  }
  throw new ReleaseError(`#${number} has no check after ${(CHECK_WAIT_TRIES * CHECK_WAIT_MS) / 1000} seconds: look at it on GitHub`)
}

/** The merge commit, once the forge reports the pull request as merged. */
async function mergeCommitOf(io: ReleaseIo, root: string, repo: string, number: number): Promise<string> {
  for (let i = 0; i < MERGE_READ_TRIES; i++) {
    const r = io.run('gh', ['pr', 'view', String(number), '--json', 'state,mergeCommit', '--repo', repo], root)
    if (r.code === 0) {
      const view = parseJson(r.stdout, 'gh pr view') as { state?: string; mergeCommit?: { oid?: string } | null }
      const oid = view.mergeCommit?.oid
      if (view.state === 'MERGED' && typeof oid === 'string' && /^[0-9a-f]{40}$/.test(oid)) return oid
    }
    await io.sleep(MERGE_READ_MS)
  }
  throw new ReleaseError(`#${number} was merged, but its merge commit could not be read: tag it by hand`)
}
