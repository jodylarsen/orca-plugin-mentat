/**
 * `pr_open` on a Forgejo (or Gitea) forge, through its REST API (forge-api.ts). Nothing here decides whether
 * a pull request may be opened, but for the two settings of the owner that hold for this forge only: the
 * account and the number of open pull requests. Node runs this without Orca's loader.
 */
import { FORGE_TIMEOUT_MS, forgeProblem, readLogin, readPages, type ForgeOutcome } from './forge-api.ts'
import { requireAccount, type ForgejoTarget } from './forge-origin.ts'
import { COMMIT_RE, type OpenPr, type PullForge, type PullWork } from './pr-forge.ts'
import { inOpenTurn } from './pr-open-lock.ts'
import { repoPath } from './pr-review.ts'
import { TaskRefused } from './task-store.ts'

/** All a call of `pr_open` may take: an agent tool gives up on a call after about a minute. */
export const OPEN_BUDGET_MS = 45_000
/** The call that opens the pull request is not started with less: one cut off in the middle may or may not have opened it. */
const MIN_OPEN_MS = 15_000
/** Kept back from that call, to read back what it made. */
const READ_BACK_MS = 5_000
/** 1000 pull requests at the usual page size. A longer list counts as unread. */
const MAX_PAGES = 20
/** Forgejo has no field for a draft: a title that starts like this is one, unless the forge is set up with other words. */
const DRAFT_PREFIX = 'WIP: '
const NOT_OPENED = 'no pull request was opened'

export interface ForgejoPullsIo {
  stateDir: string
  now: () => number
  /** The commits that HEAD has and the reviewed merge base lacks, by the git of the work tree; null when git cannot say. */
  reviewedCommits: (work: PullWork) => Promise<ReadonlySet<string> | null>
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const isNumber = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) > 0
const rec = (x: unknown): Record<string, unknown> => (isRecord(x) ? x : {})

export function forgejoPulls(target: ForgejoTarget, io: ForgejoPullsIo): PullForge {
  const { repo, repository, api, limits, webUrl } = target
  const at = repoPath(repo)
  const deadline = io.now() + OPEN_BUDGET_MS
  const left = (): number => deadline - io.now()
  const get = (path: string): Promise<ForgeOutcome> => api.call('GET', path, left())
  const readUser = (): Promise<ForgeOutcome> => get('user')

  /** `pull` when it is the open one of this work, from this repository. */
  function ours(raw: unknown, work: PullWork): OpenPr | null {
    const pull = rec(raw)
    const [head, base] = [rec(pull.head), rec(pull.base)]
    // `ref` is the branch, or a ref of the forge's own once the branch is gone; `label` stays the branch.
    const isBranch = head.label === work.branch || head.ref === work.branch
    // One made by pushing to a special ref (AGit) has a topic in the place of a branch.
    const isFromBranch = pull.flow === undefined || pull.flow === 0
    const isHere = isNumber(base.repo_id) && head.repo_id === base.repo_id && String(rec(base.repo).full_name).toLowerCase() === repo.toLowerCase()
    if (pull.state !== 'open' || !isBranch || !isFromBranch || !isHere || base.ref !== work.base) return null
    if (!isNumber(pull.number) || typeof head.sha !== 'string' || !COMMIT_RE.test(head.sha)) return null
    return { number: pull.number, url: `${webUrl}${repo}/pulls/${pull.number}`, head: head.sha, isDraft: pull.draft === true }
  }

  /** Whether an entry of the list could be the one, though it has no usable form. */
  const isUnreadable = (raw: unknown): boolean => !isRecord(raw) || !isRecord(raw.head) || !isRecord(raw.base) || !isNumber(raw.number)

  async function findOpen(work: PullWork): ReturnType<PullForge['findOpen']> {
    let found: OpenPr | null = null
    let unreadable = false
    // Older versions (15 is one) ignore `head` and `base` and list every open one, so each entry is looked at here.
    const query = `state=open&sort=oldest&head=${encodeURIComponent(work.branch)}&base=${encodeURIComponent(work.base)}`
    const read = await readPages((page) => get(`${at}/pulls?${query}&${page}`), MAX_PAGES, (entries) => {
      unreadable = unreadable || entries.some(isUnreadable)
      found = entries.map((p) => ours(p, work)).find((p) => p !== null) ?? null
      return found !== null
    })
    if (found) return { ok: true, value: found }
    if (!read.ok) return { ok: false, problem: forgeProblem(read.outcome) }
    return unreadable ? { ok: false, problem: 'the list has an entry that cannot be read' } : { ok: true, value: null }
  }

  async function read(work: PullWork, number: number): Promise<OpenPr | null> {
    const pull = ours((await get(`${at}/pulls/${number}`)).json, work)
    return pull?.number === number ? pull : null
  }

  async function branchTip(branch: string): ReturnType<PullForge['branchTip']> {
    const outcome = await get(`${at}/branches/${branch.split('/').map(encodeURIComponent).join('/')}`)
    if (outcome.status === 404) return { ok: true, value: null }
    const { name, commit } = rec(outcome.json)
    const { id } = rec(commit)
    if (name === branch && typeof id === 'string' && COMMIT_RE.test(id)) return { ok: true, value: id }
    return { ok: false, problem: forgeProblem(outcome) }
  }

  /**
   * Forgejo's comparison names no merge base. It lists the commits of the head since the merge base, and that
   * list is the same as the one of the reviewed merge base only when the two are the same commit: what is left
   * of the head's history is then the same, and its newest commit is the merge base.
   */
  async function compare(work: PullWork, tip: string): ReturnType<PullForge['compare']> {
    const reviewed = await io.reviewedCommits(work)
    if (!reviewed) return { ok: false, problem: 'git could not list the reviewed commits of this work tree' }
    const outcome = await get(`${at}/compare/${tip}...${work.head}?verification=false&files=false`)
    const { commits, total_commits: total } = rec(outcome.json)
    const shown = Array.isArray(commits) ? commits.map((c) => rec(c).sha) : null
    if (!shown || total !== shown.length || !shown.every((sha) => typeof sha === 'string' && COMMIT_RE.test(sha))) return { ok: false, problem: forgeProblem(outcome) }
    const isSame = new Set(shown).size === reviewed.size && shown.every((sha) => reviewed.has(sha as string))
    return { ok: true, value: isSame ? { isReviewed: true } : { isReviewed: false, since: 'another merge base' } }
  }

  /** Forgejo has no cap of its own: other clients, and this tool on another machine, can still go over the number. */
  async function withRoom<T>(open: () => Promise<T>): Promise<T> {
    if (limits.maxOpenPrs === 0) return open()
    const account = await readLogin(readUser, `${NOT_OPENED}, because the open ones cannot be counted`)
    return inOpenTurn({ stateDir: io.stateDir, repository, account, mayWait: () => left() > MIN_OPEN_MS }, () => requireRoom(account), open)
  }

  async function requireRoom(login: string): Promise<void> {
    let count = 0
    let unreadable = false
    const read = await readPages((page) => get(`${at}/pulls?state=open&sort=oldest&poster=${encodeURIComponent(login)}&${page}`), MAX_PAGES, (entries) => {
      const authors = entries.map((p) => rec(rec(p).user).login)
      unreadable = unreadable || authors.some((author) => typeof author !== 'string' || author === '')
      count += authors.filter((author) => author === login).length
      return count >= limits.maxOpenPrs
    })
    if (count >= limits.maxOpenPrs) throw new TaskRefused(`${NOT_OPENED}: the account has ${count} or more open ones in ${repo}, and the setting prOpenMaxOpenPrs allows ${limits.maxOpenPrs}. Merge or close some first; drafts count too.`)
    if (!read.ok || unreadable) throw new TaskRefused(`${NOT_OPENED}: the open ones of the account in ${repo} could not be counted, and the setting prOpenMaxOpenPrs allows ${limits.maxOpenPrs}: ${read.ok ? 'the list has an entry without an author' : forgeProblem(read.outcome)}`)
  }

  async function open(work: PullWork, { title, body, draft }: Parameters<PullForge['open']>[1]): ReturnType<PullForge['open']> {
    if (left() < MIN_OPEN_MS) throw new TaskRefused(`${NOT_OPENED}: the forge answered so slowly that no time was left to open it safely. Call pr_open again with the same arguments.`)
    const made = await api.call('POST', `${at}/pulls`, Math.min(FORGE_TIMEOUT_MS, left() - READ_BACK_MS), { title: draft ? `${DRAFT_PREFIX}${title}` : title, body, head: work.branch, base: work.base })
    const { number } = rec(made.json)
    const ended = made.problem === ''
    return { opened: ended && isNumber(number) ? { number, url: `${webUrl}${repo}/pulls/${number}` } : null, ended, problem: ended ? '' : forgeProblem(made) }
  }

  return { name: 'the forge', repo, requireAccount: () => requireAccount(target, readUser, NOT_OPENED), withRoom, findOpen, read, branchTip, compare, open }
}
