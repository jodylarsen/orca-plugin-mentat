/**
 * The git facts `worktree-retire.ts` judges, read with the session driver's hardened git (no filter or
 * hook program of the repository is run). On top of `collectGitFact` it asks the remote, just now, for the
 * base branch's tip, because `origin/<base>` in the checkout is only as new as the last fetch.
 */
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { CachedPrLookup } from './driver-forge'
import type { GitFact, PrFact } from './driver-types'
import { collectGitFact, gitEnvironment, type GitRunner } from './driver-git'
import { INTEGRATION_BRANCHES, isIntegrationBranch } from './integration-branch'
import { outermost, type GitView } from './worktree-retire'
import { expandIgnored, keptIgnoredEntries, keptNotBuildOutput, MAX_REGENERABLE_BYTES, parseRegenerable, REGENERABLE_FILE } from './worktree-ignored'
import { moveProblem, newestChangeMs } from './worktree-review-move'
import { MARKER_FILE } from './worktree-review-record'
import { readRegularText } from './worktree-safe-read'

export const SHA_RE = /^[0-9a-f]{40}$/

async function out(git: GitRunner, cwd: string, args: string[]): Promise<string | null> {
  const r = await git(cwd, args, { timeoutMs: 30_000 })
  return r.code === 0 ? r.stdout : null
}

/** Asks `url` for one branch: the text `ls-remote` printed, or null. */
export type RemoteAsk = (worktreePath: string, url: string, ref: string) => Promise<string | null>

/**
 * The real ask. The driver's git forbids the network (`GIT_ALLOW_PROTOCOL` empty, no SSH agent), so
 * this one call has its own environment: the driver's trusted PATH, the user's home and SSH agent, and
 * only the protocols a user may use (the user's own credential helper stays). It runs in the temp folder, outside any repository, so no
 * configuration of the worktree applies, and it names the URL, never the remote. Nothing is fetched or written.
 */
function lsRemote(worktreePath: string, url: string, refs: string[], exitCode: boolean): Promise<string | null> {
  return new Promise((resolve) => {
    const env = gitEnvironment(worktreePath)
    if (!env) return resolve(null)
    const extra: Record<string, string | undefined> = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK }
    const merged: Record<string, string> = { GIT_ALLOW_PROTOCOL: 'file:https:ssh:git' }
    for (const [k, v] of Object.entries({ ...env, ...extra })) if (typeof v === 'string' && k !== 'GIT_ALLOW_PROTOCOL') merged[k] = v
    execFile('git', ['-c', 'core.sshCommand=ssh', 'ls-remote', ...(exitCode ? ['--exit-code'] : []), '--refs', '--', url, ...refs], { cwd: os.tmpdir(), env: merged, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8', windowsHide: true }, (err, stdout) => resolve(err ? null : stdout))
  })
}

export const askRemote: RemoteAsk = (worktreePath, url, ref) => lsRemote(worktreePath, url, [ref], true)

/** Asks `url` for every ref matching `patterns`: the text `ls-remote` printed, or null. */
export type RemoteListAsk = (worktreePath: string, url: string, patterns: string[]) => Promise<string | null>
export const askRemoteRefs: RemoteListAsk = (worktreePath, url, patterns) => lsRemote(worktreePath, url, patterns, false)

/** The refs a review's HEAD may be on: branches, and the heads of pull requests (GitHub and Forgejo both keep `refs/pull/<n>/head`). */
export const ORIGIN_REF_PATTERNS: readonly string[] = ['refs/heads/*', 'refs/pull/*/head']
const MAX_ORIGIN_REFS = 6000
const REACH_CHUNK = 300

/** The base tip on origin; null when it cannot be asked or does not answer with one clear tip. */
async function originUrl(git: GitRunner, cwd: string): Promise<string | null> {
  const url = ((await out(git, cwd, ['remote', 'get-url', 'origin'])) ?? '').trim()
  if (url === '' || url.startsWith('-') || /^ext:/i.test(url)) return null
  // A relative path is relative to the checkout, and the ask runs elsewhere.
  const isUrl = /^[a-z][a-z0-9+.-]*:/i.test(url) // https://, ssh://, file:// and also host:path (scp style)
  return !isUrl && !/^[^/\s]+:/.test(url) && !path.isAbsolute(url) ? path.resolve(cwd, url) : url
}

export async function liveTip(git: GitRunner, ask: RemoteAsk, cwd: string, base: string): Promise<string | null> {
  const where = await originUrl(git, cwd)
  if (where === null) return null
  const lines = ((await ask(cwd, where, `refs/heads/${base}`)) ?? '').split('\n').filter(Boolean)
  if (lines.length !== 1) return null
  const [sha, ref] = lines[0].split('\t')
  return SHA_RE.test(sha) && ref === `refs/heads/${base}` ? sha : null
}

/**
 * Whether `tip` is reachable from a branch or a pull request head that origin has now (asked just now,
 * as the base tip is). True only when a ref origin has leads to it and this checkout has that commit;
 * null when it could not be told (no answer, no refs, too many refs, an old git); false when none does.
 */
export async function headOnOrigin(git: GitRunner, list: RemoteListAsk, cwd: string, tip: string): Promise<boolean | null> {
  const where = await originUrl(git, cwd)
  if (where === null) return null
  const text = await list(cwd, where, [...ORIGIN_REF_PATTERNS])
  if (text === null) return null
  const shas = new Set<string>()
  const lines = text.split('\n').filter(Boolean)
  if (lines.length > MAX_ORIGIN_REFS) return null
  for (const line of lines) {
    const [sha, ref] = line.split('\t')
    if (!SHA_RE.test(sha ?? '') || ref === undefined) return null
    // Patterns match the end of a name, so only a branch or a pull request head counts.
    if (/^refs\/heads\/.+$/.test(ref) || /^refs\/pull\/\d+\/head$/.test(ref)) shas.add(sha)
  }
  if (shas.size === 0) return null
  if (shas.has(tip)) return true
  const all = [...shas]
  for (let i = 0; i < all.length; i += REACH_CHUNK) {
    // `tip` is reachable from one of these when nothing of it is left after taking away everything they reach.
    const r = await git(cwd, ['rev-list', '-n', '1', '--ignore-missing', tip, '--not', ...all.slice(i, i + REACH_CHUNK)], { timeoutMs: 30_000 })
    if (r.code !== 0) return null
    if (r.stdout.trim() === '') return true
  }
  return false
}

const MAX_REFLOG = 300
/** The refs git keeps for one worktree alone (gitrepository-layout, "Per-worktree refs"); they go when it does. */
const PRIVATE_REF_NAMESPACES: readonly string[] = ['refs/worktree/', 'refs/bisect/', 'refs/rewritten/']

const MAX_REFLOG_BYTES = 4 * 1024 * 1024

/**
 * Whether refs and their reflogs are plain files here (the `files` backend); anything else is read by no code of ours. Git is asked
 * what it uses (`rev-parse --show-ref-format`), not what a configuration file says: a worktree's own configuration can say anything.
 * A git too old to know the question has no other backend, and then the extension must not be set at all.
 */
async function filesBackend(git: GitRunner, cwd: string): Promise<boolean> {
  const asked = await git(cwd, ['rev-parse', '--show-ref-format'], { timeoutMs: 30_000 })
  // Any failure is no answer. A git that does not know the option prints it back and succeeds: that is the old-git case.
  if (asked.code !== 0) return false
  const answer = asked.stdout.trim()
  if (answer !== '--show-ref-format') return answer === 'files'
  const r = await git(cwd, ['config', '--local', '--get', 'extensions.refStorage'], { timeoutMs: 30_000 })
  return r.code === 1 && r.stdout.trim() === ''
}

/**
 * Every commit a ref's own reflog names, as the old value or the new one of an entry (`git reflog show` gives the new ones only,
 * and an entry made when logging started late has an old value no other entry shows). Read from the log file, so only for the
 * files backend. Null when it cannot be read whole, is too large, or names more than `MAX_REFLOG` commits.
 */
// FETCH_HEAD counts: the remote it came from may be gone. An annotated tag in it is peeled to its commit, and a commit that a branch,
// tag or remote ref already reaches keeps nothing here.
const PSEUDO_REFS = ['ORIG_HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'AUTO_MERGE', 'MERGE_AUTOSTASH', 'BISECT_HEAD', 'FETCH_HEAD']
const MAX_PSEUDO_OBJECTS = 3000
const REV_LIST_CHUNK = 300
const MAX_PSEUDO_REF_BYTES = 512 * 1024

/** The objects the worktree's own pseudorefs (ORIG_HEAD and the like, one set for each worktree) name; null when one cannot be read. */
async function pseudoRefObjects(git: GitRunner, cwd: string): Promise<{ all: Set<string>; fetchedOnly: Set<string> } | null> {
  const found = new Set<string>()
  const fetched = new Set<string>()
  const others = new Set<string>()
  for (const name of PSEUDO_REFS) {
    const printed = await out(git, cwd, ['rev-parse', '--git-path', name])
    if (printed === null || printed.replace(/\r?\n$/, '') === '') return null
    const text = readRegularText(path.resolve(cwd, printed.replace(/\r?\n$/, '')), MAX_PSEUDO_REF_BYTES)
    if (text === null) return null
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      const sha = /^[0-9a-f]{40,64}(?=$|[\s\t])/.exec(line)?.[0]
      if (sha === undefined) return null
      found.add(sha)
      ;(name === 'FETCH_HEAD' ? fetched : others).add(sha)
      if (found.size > MAX_PSEUDO_OBJECTS) return null
    }
  }
  return { all: found, fetchedOnly: new Set([...fetched].filter((x) => !others.has(x))) }
}

async function refLogCommits(git: GitRunner, cwd: string, ref: string): Promise<Set<string> | null> {
  const printed = (await out(git, cwd, ['rev-parse', '--git-path', `logs/${ref}`])) ?? ''
  // Only git's line end comes off: a ref name may end in a space.
  const rel = printed.replace(/\r?\n$/, '')
  if (rel === '') return null
  const found = new Set<string>()
  const text = readRegularText(path.resolve(cwd, rel), MAX_REFLOG_BYTES)
  if (text === null) return null
  for (const line of text.split('\n')) {
    if (line === '') continue
    const [oldSha, newSha] = line.split(' ')
    if (!SHA_RE.test(oldSha ?? '') || !SHA_RE.test(newSha ?? '')) return null
    for (const sha of [oldSha, newSha]) if (!/^0+$/.test(sha)) found.add(sha)
    if (found.size > MAX_REFLOG) return null
  }
  return found
}

/**
 * Whether the HEAD reflog of this worktree (what a reviewer did on the detached HEAD) holds a commit that no ref reaches and
 * HEAD does not either: removing the worktree deletes the reflog, and the commit would be lost. Null when it cannot be told.
 */
export async function unpreservedWork(git: GitRunner, cwd: string, tip: string): Promise<boolean | null> {
  if (!(await filesBackend(git, cwd))) return null
  const head = await refLogCommits(git, cwd, 'HEAD')
  if (head === null) return null
  // What this worktree alone keeps goes with it: its HEAD reflog, the commits its private refs point to (made without ever being
  // checked out) and the reflogs of those refs. Git's per-worktree namespaces are refs/worktree/, refs/bisect/ and refs/rewritten/.
  const own = await out(git, cwd, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(objecttype)', ...PRIVATE_REF_NAMESPACES])
  if (own === null) return null
  const privateRefs = own.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => l.split('\t'))
  if (privateRefs.some(([name, sha, kind]) => !name || !SHA_RE.test(sha ?? '') || !kind) || privateRefs.length > MAX_REFLOG) return null
  // A private ref to a blob, a tree or a tag holds something that nothing else keeps and that no commit walk would show.
  if (privateRefs.some(([, , kind]) => kind !== 'commit')) return true
  const all = new Set<string>(head)
  const fromPrivateLogs = new Set<string>()
  const pseudo = await pseudoRefObjects(git, cwd)
  if (pseudo === null) return null
  for (const sha of pseudo.all) all.add(sha)
  for (const [, sha] of privateRefs) all.add(sha)
  for (const [name] of privateRefs) {
    const rl = await refLogCommits(git, cwd, name)
    if (rl === null) return null
    for (const sha of rl) {
      all.add(sha)
      fromPrivateLogs.add(sha)
    }
  }
  const shas = [...all]
  if (shas.some((x) => !SHA_RE.test(x)) || shas.length > MAX_PSEUDO_OBJECTS + MAX_REFLOG) return null
  // What a private ref or its reflog names may be a blob or a tree: a commit walk would not show it, and the worktree's removal loses it.
  // (HEAD's own log names commits only.) An object that is not there needs no keeping.
  for (const sha of new Set([...privateRefs.map(([, x]) => x), ...fromPrivateLogs])) {
    const there = await git(cwd, ['cat-file', '-e', sha], { timeoutMs: 30_000 })
    // Exit 1 is git's answer "no such object"; any other failure (a timeout, an error) tells nothing.
    if (there.code === 1) continue
    if (there.code !== 0) return null
    const kind = await git(cwd, ['cat-file', '-t', sha], { timeoutMs: 30_000 })
    if (kind.code !== 0) return null
    if (kind.stdout.trim() !== 'commit') return true
  }
  // An annotated tag in a pseudoref (a fetch writes them) counts through the commit it points to; any other non-commit there is unkept.
  const walk = new Set<string>(shas)
  for (const sha of pseudo.all) {
    const there = await git(cwd, ['cat-file', '-e', sha], { timeoutMs: 30_000 })
    if (there.code === 1) continue
    if (there.code !== 0) return null
    const kind = await git(cwd, ['cat-file', '-t', sha], { timeoutMs: 30_000 })
    if (kind.code !== 0) return null
    const type = kind.stdout.trim()
    if (type === 'commit') continue
    // Only what a fetch wrote, and nothing else names, may count through its commit: another pseudoref holding a tag keeps the tag itself.
    if (type !== 'tag' || !pseudo.fetchedOnly.has(sha)) return true
    const target = await git(cwd, ['rev-parse', '--verify', '--quiet', `${sha}^{}`], { timeoutMs: 30_000 })
    if (target.code !== 0 || !SHA_RE.test(target.stdout.trim())) return null
    const targetType = await git(cwd, ['cat-file', '-t', target.stdout.trim()], { timeoutMs: 30_000 })
    if (targetType.code !== 0) return null
    if (targetType.stdout.trim() !== 'commit') return true
    walk.add(target.stdout.trim())
    walk.delete(sha)
  }
  if (walk.size === 0) return false
  // Only what outlives this worktree keeps a commit: branches, tags, remote-tracking refs, and HEAD's own commit (on origin). Not `--all`,
  // which also takes this worktree's private refs (`refs/worktree/*`, bisect) and goes away with it.
  const list = [...walk]
  for (let at = 0; at < list.length; at += REV_LIST_CHUNK) {
    const r = await git(cwd, ['rev-list', '-n', '1', '--ignore-missing', ...list.slice(at, at + REV_LIST_CHUNK), '--not', '--branches', '--tags', '--remotes', tip], { timeoutMs: 30_000 })
    if (r.code !== 0) return null
    if (r.stdout.trim() !== '') return true
  }
  return false
}

async function reviewFacts(git: GitRunner, list: RemoteListAsk, worktreePath: string, tip: string, ignored: string[]): Promise<Pick<GitView, 'gitDir' | 'marker' | 'unpreservedWork' | 'headOnOrigin' | 'untrackedEntries' | 'lastChangeMs' | 'moveProblem'>> {
  const untracked = await out(git, worktreePath, ['ls-files', '-z', '--others', '--exclude-standard', '--directory', '--no-empty-directory'])
  const untrackedEntries = untracked === null ? undefined : untracked.split('\0').filter(Boolean)
  const gitHead = ((await out(git, worktreePath, ['rev-parse', '--git-path', 'HEAD'])) ?? '').trim()
  const entries = outermost([...(untrackedEntries ?? []), ...ignored])
  const headFile = gitHead === '' ? null : path.resolve(worktreePath, gitHead)
  const gitDir = ((await out(git, worktreePath, ['rev-parse', '--absolute-git-dir'])) ?? '').trim()
  let marker: string | null = null
  // Never recorded, or not a plain file: no marker.
  if (gitDir !== '') marker = readRegularText(path.join(gitDir, MARKER_FILE), 200, { singleLink: true })?.trim() || null
  return {
    gitDir: gitDir === '' ? null : gitDir,
    marker,
    unpreservedWork: await unpreservedWork(git, worktreePath, tip),
    headOnOrigin: await headOnOrigin(git, list, worktreePath, tip),
    ...(untrackedEntries !== undefined ? { untrackedEntries } : {}),
    lastChangeMs: headFile === null ? null : newestChangeMs(worktreePath, entries, headFile),
    moveProblem: untrackedEntries === undefined ? 'the untracked files could not be listed' : moveProblem(worktreePath, entries)
  }
}

/** The repository's declaration at `tip`, only when it is a regular file of that commit (a link's target text is no declaration). */
async function readDeclaration(git: GitRunner, worktreePath: string, tip: string): Promise<string[]> {
  const entry = await out(git, worktreePath, ['ls-tree', tip, '--', REGENERABLE_FILE])
  if (entry === null || !/^100(644|755) blob [0-9a-f]{40,64}\t/.test(entry)) return []
  // Its size first: a large blob is never read into memory.
  const sized = ((await out(git, worktreePath, ['cat-file', '-s', `${tip}:${REGENERABLE_FILE}`])) ?? '').trim()
  if (!/^[0-9]{1,9}$/.test(sized) || Number(sized) > MAX_REGENERABLE_BYTES) return []
  return parseRegenerable((await out(git, worktreePath, ['cat-file', 'blob', `${tip}:${REGENERABLE_FILE}`])) ?? '')
}

/** A branch worktree that holds ignored files to move aside: where its private git folder is, and whether they can be moved safely. */
async function branchMoveFacts(git: GitRunner, worktreePath: string, kept: readonly string[]): Promise<Pick<GitView, 'gitDir' | 'moveProblem'>> {
  // The private git folder is always read: a review queue inside it is lost with the removal, with files to move or without.
  const gitDir = ((await out(git, worktreePath, ['rev-parse', '--absolute-git-dir'])) ?? '').trim()
  return { gitDir: gitDir === '' ? null : gitDir, ...(kept.length > 0 ? { moveProblem: moveProblem(worktreePath, outermost(kept)) } : {}) }
}

interface Target {
  base: string | null
  /** The merged pull request whose head is the tip, when ancestry does not show the merge (squash or rebase), and what it left on the base. */
  mergedPr?: number
  mergeCommit?: string
  /** The forge says, or cannot rule out, that the work is not merged: ancestry elsewhere does not count. */
  unmerged?: boolean
  /** Why, for the report, when it is the forge or a pull request that says so. */
  mergeBlocked?: string
}


/** Whether the tracking ref of `base` has `commit`; false without such a ref, null when git cannot tell. */
async function inTrackingRef(git: GitRunner, cwd: string, commit: string, base: string): Promise<boolean | null> {
  const ref = `refs/remotes/origin/${base}`
  const there = await git(cwd, ['show-ref', '--verify', '--quiet', ref], { timeoutMs: 30_000 })
  if (there.code !== 0) return there.code === 1 ? false : null
  const anc = await git(cwd, ['merge-base', '--is-ancestor', commit, ref], { timeoutMs: 30_000 })
  return anc.code === 0 ? true : anc.code === 1 ? false : null
}

const blockedBy = (base: string | null, mergeBlocked: string): Target => ({ base, unmerged: true, mergeBlocked })
const UNREAD = 'the pull request could not be read from the forge'
const UNCOMPARED = 'git could not compare the tip with the integration branches'

/**
 * The branch the work was to reach. A base the project rules name is the only one. Else the default
 * branch when it has the tip, else the base of the branch's merged pull request, and without a forge
 * or a pull request, an integration branch that has the tip. `required` null: the rules cannot be read.
 */
async function mergeTarget(git: GitRunner, cwd: string, fact: GitFact, lookup: CachedPrLookup | undefined, required: string | null | undefined): Promise<Target> {
  const { tip, branch } = fact
  if (required === null) return blockedBy(fact.base, 'the approved project rules could not be read')
  const first = required ?? fact.base
  if (required !== undefined && !isIntegrationBranch(required, fact.base)) {
    return blockedBy(fact.base, `the project rules name the base ${required}, which the cleanup skill cannot verify`)
  }
  // Without a known default branch none can be told apart from it, so no other target is looked for.
  if (branch === '' || first === null) return { base: first }
  const found = lookup ? await lookup(fact.remoteHost ?? '', fact.remoteRepo ?? '', branch, tip).catch(() => null) : undefined
  if (found === null || found?.source === 'error') return blockedBy(first, UNREAD)
  const pr = found?.pr
  const inFirst = await inTrackingRef(git, cwd, tip, first)
  if (inFirst === null) return blockedBy(first, UNCOMPARED)
  // A forge that gave no answer at all may have an open pull request: then only the default branch counts.
  const silent = lookup !== undefined && !pr && !!fact.remoteHost
  const noAccess = 'there is no forge access to tell whether a pull request is open'
  // Whatever the first look found: a fetch may bring the tip in before the caller compares.
  if (silent && first !== fact.base) return blockedBy(first, noAccess)
  if (inFirst) {
    // A merge into a stack parent does not count against it: the branch has the work.
    if (!pr || pr === 'none' || pr.merged) return { base: first }
    const state = !pr.closed ? 'open' : pr.head === tip ? 'closed without a merge' : null
    return state === null ? { base: first } : blockedBy(first, `pull request #${pr.number} is ${state}`)
  }
  if (pr && pr !== 'none') {
    const counts = required === undefined ? isIntegrationBranch(pr.base, first) : pr.base === required
    // Open, closed unmerged, or merged elsewhere: the work has not reached the project.
    if (!pr.merged || !counts) return blockedBy(first, `pull request #${pr.number} is not merged into an integration branch`)
    const landed = await inTrackingRef(git, cwd, tip, pr.base)
    if (landed === null) return blockedBy(pr.base, UNCOMPARED)
    if (landed) return { base: pr.base }
    return pr.head === tip && pr.mergeCommit !== undefined ? { base: pr.base, mergedPr: pr.number, mergeCommit: pr.mergeCommit } : { base: pr.base, unmerged: true }
  }
  if (silent) return blockedBy(first, noAccess)
  if (required !== undefined) return { base: first }
  for (const name of INTEGRATION_BRANCHES) {
    if (name === first) continue
    const has = await inTrackingRef(git, cwd, tip, name)
    if (has === null) return blockedBy(first, UNCOMPARED)
    if (has) return { base: name }
  }
  return { base: first }
}

export async function readGitView(git: GitRunner, worktreePath: string, ask: RemoteAsk = askRemote, list: RemoteListAsk = askRemoteRefs, lookup?: CachedPrLookup, required?: string | null): Promise<GitView | { error: string }> {
  const found = await collectGitFact(git, worktreePath, '')
  if (found === null) return { error: 'the worktree could not be read (not a work tree, no commit, or a git filter that cannot be switched off)' }
  const f = found.fact
  const { base, mergedPr, mergeCommit, unmerged, mergeBlocked } = await mergeTarget(git, worktreePath, f, lookup, required)
  const refTip = async (): Promise<string | null> => {
    if (base === null) return null
    const sha = ((await out(git, worktreePath, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`])) ?? '').trim()
    return SHA_RE.test(sha) ? sha : null
  }
  // The tracking ref is read before and after; if a fetch moved it in between, nothing below is trusted.
  const before = await refTip()
  const ignored = await out(git, worktreePath, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])
  if (ignored === null) return { error: 'the ignored files could not be listed' }
  const listed = ignored.split('\0').filter(Boolean)
  // A detached worktree is a review of a pull request head, which the author controls: it declares nothing, its folders are not walked,
  // and only build output goes with it. A branch worktree is merged work: a wholly ignored folder is walked so that each file is
  // judged by itself, and the declaration is read from the commit under judgement (never the work tree, where an ignored file could stand in for it).
  const review = f.branch === ''
  const expanded = review ? { entries: listed, opaque: [] } : expandIgnored(worktreePath, listed)
  const regenerable = review ? [] : await readDeclaration(git, worktreePath, f.tip)
  const kept = review ? keptNotBuildOutput(listed) : keptIgnoredEntries(expanded.entries, regenerable)
  // Merge evidence is computed here against that one commit, never taken from a name that can move.
  let merged: boolean | null = null
  let ahead: number | null = null
  if (before !== null) {
    // A squash or rebase merge counts only while the base still has what it left there (it may have been reset).
    const anc = await git(worktreePath, ['merge-base', '--is-ancestor', mergeCommit ?? f.tip, before])
    merged = anc.code === 0 ? !unmerged : anc.code === 1 ? false : null
    const count = Number((await out(git, worktreePath, ['rev-list', '--count', `${before}..${f.tip}`]))?.trim())
    ahead = mergeCommit !== undefined && merged === true ? 0 : Number.isInteger(count) && count >= 0 ? count : null
  }
  // The branch's own log: a worker's commit, merge or rebase. A branch only created has none.
  const log = f.branch === '' ? null : await out(git, worktreePath, ['reflog', 'show', '--format=%gs', `refs/heads/${f.branch}`, '--'])
  // Only entries that make work count: a commit, a cherry-pick, a revert, a patch, a merge that is not a fast-forward.
  // Bringing a branch up to date (fast-forward, pull, rebase) is no work: the worker's own commits are in the log already.
  const ownWork = log === null ? null : log.split('\n').some((l) => /^(commit|cherry-pick|revert|am)\b/.test(l) || (/^merge\b/.test(l) && !/: fast-forward\b/i.test(l)))
  const live = base === null ? null : await liveTip(git, ask, worktreePath, base)
  const after = await refTip()
  return {
    tip: f.tip,
    branch: f.branch,
    base,
    defaultBranch: f.base,
    dirty: f.dirty,
    untracked: f.untracked,
    ...(f.treeUnknown !== undefined ? { treeUnknown: f.treeUnknown } : {}),
    mergedIntoBase: merged,
    ...(mergeBlocked !== undefined ? { mergeBlocked } : {}),
    ...(mergedPr !== undefined && merged === true ? { mergedPr } : {}),
    aheadOfBase: ahead,
    mainCheckout: f.mainCheckout,
    liveBaseTip: live,
    baseRefTip: before !== null && before === after ? before : null,
    ignoredEntries: expanded.entries,
    regenerable,
    ...(expanded.opaque.length > 0 ? { ignoredOpaque: expanded.opaque.map((o) => `${o.entry}: ${o.why}`) } : {}),
    hasOwnWork: ownWork,
    // A review worktree is detached; only its facts are read for it, and the move is judged on the paths the plan would move.
    ...(review ? await reviewFacts(git, list, worktreePath, f.tip, kept) : await branchMoveFacts(git, worktreePath, kept))
  }
}
