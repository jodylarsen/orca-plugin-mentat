/**
 * Work mode, part 1: what a work review reads from the repository besides the diff. The
 * repository is written by the agent whose work is under review, so every call goes through
 * `runGit` of pr-review-git.ts (no filter, hook, text conversion, external diff, file system
 * monitor or pager, and no configuration that redirects it), and a ref the caller names is
 * checked with `workBaseProblem` before git sees it.
 *
 * Rules of the pr-review files: erasable TypeScript, `.ts` relative imports, `node:` imports otherwise.
 */
import fs from 'node:fs'
import path from 'node:path'
import { runGit, type GitResult } from './pr-review-git.ts'
import { WORK_DETACHED_BRANCH, branchNameProblem, workBaseProblem } from './pr-review.ts'

export type GitRunner = typeof runGit

const COMMIT_RE = /^[0-9a-f]{40,64}$/
const STDERR_CHARS = 300
const MAX_CONFIG_BYTES = 1024 * 1024

/** A reason the review cannot run that is the caller's to fix. Its message is printed as it is. */
export class WorkError extends Error {}

const lastLines = (r: GitResult) => r.stderr.trim().split('\n').slice(-3).join(' ').slice(0, STDERR_CHARS)

/** The commit `rev` names, or null. `rev` is a ref name checked by the caller, or a fixed one. */
async function commitOf(run: GitRunner, root: string, rev: string): Promise<string | null> {
  const r = await run(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`])
  const sha = r.stdout.trim()
  return r.code === 0 && COMMIT_RE.test(sha) ? sha : null
}

export interface WorkHead {
  head: string
  /** The checked-out branch, or `WORK_DETACHED_BRANCH` when HEAD is detached. */
  branch: string
}

/** The commit that is checked out, and the branch it is on. */
export async function readWorkHead(run: GitRunner, root: string): Promise<WorkHead> {
  const head = await commitOf(run, root, 'HEAD')
  if (!head) throw new WorkError(`${root} has no commit checked out, so there is no work to review`)
  const r = await run(root, ['rev-parse', '--symbolic-full-name', 'HEAD'])
  const full = r.stdout.trim()
  if (r.code !== 0 || !full) throw new WorkError(`git could not name the branch of ${root}${lastLines(r) ? `: ${lastLines(r)}` : ''}`)
  if (full === 'HEAD') return { head, branch: WORK_DETACHED_BRANCH }
  const prefix = 'refs/heads/'
  if (!full.startsWith(prefix)) throw new WorkError(`HEAD of ${root} is ${JSON.stringify(full.slice(0, 80))}, which is not a branch`)
  const branch = full.slice(prefix.length)
  const problem = branchNameProblem(branch)
  if (problem) throw new WorkError(`the checked-out branch cannot be reviewed under its name (${problem}); rename it`)
  return { head, branch }
}

export interface WorkBase {
  /** The ref the work is measured against, as it is recorded: what the caller named, or `origin/<branch>`. */
  ref: string
  sha: string
}

const ORIGIN = 'refs/remotes/origin/'

/**
 * The base of the review. A base the caller names must pass `workBaseProblem` and name a commit.
 * Without one: the default branch of `origin` (`origin/HEAD`), else `origin/main`, else `origin/master`.
 */
export async function resolveWorkBase(run: GitRunner, root: string, named: string | undefined): Promise<WorkBase> {
  if (named !== undefined) {
    const problem = workBaseProblem(named)
    if (problem) throw new WorkError(`--base ${JSON.stringify(String(named).slice(0, 80))}: ${problem}`)
    const sha = await commitOf(run, root, named)
    if (!sha) throw new WorkError(`--base ${named} names no commit in ${root}; fetch it, or name another branch, tag or commit`)
    return { ref: named, sha }
  }
  const head = await commitOf(run, root, `${ORIGIN}HEAD`)
  if (head) {
    const target = (await run(root, ['rev-parse', '--symbolic-full-name', `${ORIGIN}HEAD`])).stdout.trim()
    const name = target.startsWith(ORIGIN) ? `origin/${target.slice(ORIGIN.length)}` : 'origin/HEAD'
    return { ref: workBaseProblem(name) ? 'origin/HEAD' : name, sha: head }
  }
  for (const name of ['main', 'master']) {
    const sha = await commitOf(run, root, `${ORIGIN}${name}`)
    if (sha) return { ref: `origin/${name}`, sha }
  }
  throw new WorkError(`${root} has no default branch of origin (no origin/HEAD, origin/main or origin/master), so the base of the work is not known: name it with --base REF`)
}

/** The commit the work left the base at. */
export async function mergeBaseOf(run: GitRunner, root: string, base: WorkBase, head: string): Promise<string> {
  const r = await run(root, ['merge-base', base.sha, head])
  const sha = r.stdout.trim().split('\n')[0] ?? ''
  if (r.code === 0 && COMMIT_RE.test(sha)) return sha
  if (r.code === 1) throw new WorkError(`${base.ref} and HEAD have no commit in common, so there is no diff to review; name another base with --base REF`)
  throw new WorkError(`git merge-base failed (exit ${r.code})${lastLines(r) ? `: ${lastLines(r)}` : ''}`)
}

/** Screening history can also follow amended commits. This never establishes phase-two coverage. */
export async function continuesReview(run: GitRunner, root: string, earlier: string, head: string): Promise<boolean> {
  if (earlier === head || await isAncestor(run, root, earlier, head)) return true
  // A branch reflog also spans time spent on another checkout. Verify each
  // first-parent step (including merges), or equal parent lists for an amend.
  const branch = (await readWorkHead(run, root)).branch
  const ref = branch === WORK_DETACHED_BRANCH ? 'HEAD' : 'refs/heads/' + branch
  const log = await run(root, ['log', '-g', '-n', '64', '--format=%H%x09%P%x09%gs', ref, '--'])
  if (log.code !== 0) return false
  const entries = log.stdout.trimEnd().split('\n').map(line => line.split('\t'))
  if (entries[0]?.[0] !== head) return false
  for (let i = 0; i + 1 < entries.length; i++) {
    const [, parents, action] = entries[i]
    const [prior, priorParents] = entries[i + 1]
    if (!action || !parents || !COMMIT_RE.test(prior)) return false
    if (action.startsWith('commit (amend):')) {
      if (parents !== priorParents) return false
    } else if (parents.split(' ')[0] !== prior) return false
    if (prior === earlier) return true
  }
  return false
}

export async function isAncestor(run: GitRunner, root: string, earlier: string, head: string): Promise<boolean> {
  if (!COMMIT_RE.test(earlier) || !COMMIT_RE.test(head)) return false
  try {
    if (!(await commitOf(run, root, earlier)) || !(await commitOf(run, root, head))) return false
    return (await run(root, ['merge-base', '--is-ancestor', earlier, head])).code === 0
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// The repository key
// ---------------------------------------------------------------------------

const KEY_PART = '[A-Za-z0-9_.-]{1,100}'
const SCP_URL_RE = new RegExp(`^(?:[^@/\\s]+@)?[A-Za-z0-9][A-Za-z0-9.-]+:(${KEY_PART})/(${KEY_PART})$`)
const PATH_RE = new RegExp(`^/(${KEY_PART})/(${KEY_PART})$`)
const URL_PROTOCOLS: ReadonlySet<string> = new Set(['https:', 'http:', 'ssh:', 'git:'])

/** `OWNER/REPO` when a remote URL is a host followed by exactly those two names, else null. */
export function ownerRepoOf(url: string): string | null {
  const clean = url.trim().replace(/\/+$/, '').replace(/\.git$/, '')
  let parts: RegExpExecArray | null = null
  if (clean.includes('://')) {
    try {
      const parsed = new URL(clean)
      if (URL_PROTOCOLS.has(parsed.protocol) && parsed.hostname) parts = PATH_RE.exec(parsed.pathname)
    } catch {
      return null
    }
  } else {
    parts = SCP_URL_RE.exec(clean)
  }
  if (!parts) return null
  const [, owner, repo] = parts
  return [owner, repo].some((p) => p === '.' || p === '..') ? null : `${owner}/${repo}`
}

/** The host a remote URL names, in small letters, or null. */
export function hostOf(url: string): string | null {
  if (!url.includes('://')) return /^(?:[^@/\s]+@)?([A-Za-z0-9][A-Za-z0-9.-]+):/.exec(url.trim())?.[1].toLowerCase() ?? null
  try {
    return new URL(url.trim()).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** Hosts that are another name of one forge. */
const HOST_ALIASES: Readonly<Record<string, string>> = { 'ssh.github.com': 'github.com' }

const GITHUB = 'github.com'
const WEB_PORTS: Readonly<Record<string, string>> = { 'http:': '80', 'https:': '443' }

/** `host:port` of a web address, in small letters, with the port also where the address leaves it out; null for any other address. */
export function webHostOf(address: string): string | null {
  if (!URL.canParse(address)) return null
  const { protocol, hostname, port } = new URL(address)
  const usual = WEB_PORTS[protocol]
  return usual ? `${hostname}:${port || usual}`.toLowerCase() : null
}

/**
 * The host of a remote URL with the port of the forge's pages and API, because two forges can share a host. An
 * SSH address does not name that port, so it is the one of `apiUrl` when that is on the same host. Without a
 * port the text is one that no forge has (`forgeRepositoryId`).
 */
function forgeHostOf(url: string, host: string, apiUrl: () => string): string {
  const isWebOrGit = url.includes('://') && new URL(url.trim()).protocol !== 'ssh:'
  if (isWebOrGit) return webHostOf(url.trim()) ?? host
  const api = webHostOf(apiUrl())
  return api?.replace(/:\d+$/, '') === host ? api : host
}

/**
 * One text for every spelling of a repository's URL, in small letters, or null when the URL has no such shape:
 * `github.com/owner/repo`, and `host:port/owner/repo` for every other forge. `apiUrl` gives the API address in the
 * owner's settings, '' when there is none; it is asked only for an SSH address that is not on GitHub.
 */
export function repositoryIdOf(url: string, apiUrl: () => string): string | null {
  const [named, name] = [hostOf(url), ownerRepoOf(url)]
  if (!named || !name) return null
  const host = HOST_ALIASES[named] ?? named
  return `${host === GITHUB ? host : forgeHostOf(url, host, apiUrl)}/${name}`.toLowerCase()
}

/** Where the API of a forge starts below its host (Forgejo, Gitea, GitHub Enterprise). */
const API_PATH_RE = /^\/api\/v\d+\/$/

/**
 * The repository `OWNER/REPO` a forge's API answers for, in the words of `repositoryIdOf`. For an API address
 * that does not say which forge it serves, that whole address: a text no `origin` gives.
 */
export function forgeRepositoryId(apiUrl: string, repo: string): string {
  const { hostname, pathname } = new URL(apiUrl)
  const isGithub = (hostname === 'api.github.com' && pathname === '/') || (hostname === GITHUB && API_PATH_RE.test(pathname))
  const host = isGithub ? GITHUB : API_PATH_RE.test(pathname) ? webHostOf(apiUrl) : null
  return `${host === null ? apiUrl : `${host}/`}${repo}`.toLowerCase()
}

/** The `url` of `[remote "origin"]` in the text of a git config file, or null. Reads no include. */
export function originUrlIn(configText: string): string | null {
  let inOrigin = false
  let url: string | null = null
  for (const raw of configText.split(/\r?\n/)) {
    const line = raw.trim()
    const section = /^\[\s*([A-Za-z0-9.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\s*\]/.exec(line)
    if (section) {
      inOrigin = section[1].toLowerCase() === 'remote' && section[2] === 'origin'
      continue
    }
    const entry = inOrigin ? /^url\s*=\s*(.*)$/i.exec(line) : null
    if (entry) url = entry[1].replace(/^"(.*)"$/, '$1').trim()
  }
  return url
}

/** A folder name as the second half of a repository key. */
export function localKey(folder: string): string {
  const name = path.basename(folder).replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^[.-]+/, '').slice(0, 100)
  return `local/${name || 'repository'}`
}

/**
 * The URL of `origin` as the configuration of the repository gives it, or null. The file is read as
 * text, so nothing in it is followed or run. The URL may carry a password: never show it.
 */
export async function originUrl(run: GitRunner, root: string): Promise<string | null> {
  try {
    const r = await run(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
    const file = path.join(r.stdout.trim(), 'config')
    if (r.code === 0 && r.stdout.trim() && fs.statSync(file).size <= MAX_CONFIG_BYTES) return originUrlIn(fs.readFileSync(file, 'utf8'))
  } catch {
    // No readable configuration.
  }
  return null
}

/** `OWNER/REPO` from the URL of `origin`, when it has that shape, else null. */
export async function originKey(run: GitRunner, root: string): Promise<string | null> {
  return ownerRepoOf((await originUrl(run, root)) ?? '')
}

/** The repository `origin` names, as `repositoryIdOf` writes it, or null. */
export async function originRepository(run: GitRunner, root: string, apiUrl: () => string): Promise<string | null> {
  return repositoryIdOf((await originUrl(run, root)) ?? '', apiUrl)
}

/** The key a work review's rounds are counted under: `originKey`, else `local/<folder name>`. */
export async function repositoryKey(run: GitRunner, root: string): Promise<string> {
  return (await originKey(run, root)) ?? localKey(root)
}

// ---------------------------------------------------------------------------
// Uncommitted changes
// ---------------------------------------------------------------------------

/** A filter is named by a key with a part between `filter.` and the last dot. */
const FILTER_KEY_RE = /^filter\.([^]*)\.[^.]*$/i
/** `-c` ends a key at the first `=`; U+FFFD stands for bytes that are no text. Such a filter cannot be switched off. */
const UNSAFE_FILTER_NAME_RE = /[=\uFFFD\p{Cc}]/u
const MAX_FILTER_OPTION_CHARS = 16_000

/** The options that switch off every filter program the listed configuration names, or null when one cannot be. */
export function filterOffOptions(configList: string): { names: string[]; options: string[] } | null {
  const names = new Set<string>()
  for (const entry of configList.split('\0')) {
    const name = FILTER_KEY_RE.exec(entry.split('\n', 1)[0])?.[1]
    if (name === undefined) continue
    if (UNSAFE_FILTER_NAME_RE.test(name)) return null
    names.add(name)
  }
  const options = [...names].flatMap((name) => ['clean=', 'smudge=', 'process=', 'required=false'].flatMap((setting) => ['-c', `filter.${name}.${setting}`]))
  return options.join(' ').length > MAX_FILTER_OPTION_CHARS ? null : { names: [...names].sort(), options }
}

export type TreeState = 'clean' | 'dirty' | 'maybe-dirty' | 'unknown'

/**
 * Whether the work tree holds changes that are not committed. `git status` reads files of the
 * work tree and would run a filter program the repository names, so every filter the
 * configuration lists is switched off for the call, and the configuration is listed again
 * afterwards: other filters than before, or one that cannot be switched off, give `unknown`. A
 * file under a switched-off filter can look changed when it is not, hence `maybe-dirty`.
 * Submodules are not entered. Never throws.
 */
export async function readTreeState(run: GitRunner, root: string): Promise<TreeState> {
  try {
    const list = async () => {
      const r = await run(root, ['config', '--list', '-z'], { allowUnsafeSubcommand: true })
      return r.code === 0 ? filterOffOptions(r.stdout) : null
    }
    const off = await list()
    if (!off) return 'unknown'
    const status = await run(root, [...off.options, '-c', 'status.submoduleSummary=false', 'status', '--porcelain=v2', '-z', '--untracked-files=normal', '--ignore-submodules=all'], { allowUnsafeSubcommand: true })
    const after = await list()
    if (status.code !== 0 || !after || after.names.join('\0') !== off.names.join('\0')) return 'unknown'
    if (!status.stdout.split('\0').some((entry) => /^[12u?] /.test(entry))) return 'clean'
    return off.names.length ? 'maybe-dirty' : 'dirty'
  } catch {
    return 'unknown'
  }
}
