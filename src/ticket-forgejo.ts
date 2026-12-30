/** Tickets as issues of a Forgejo (or Gitea) forge, through its REST API (forge-api.ts). Node runs this without Orca's loader. */
import { forgeFailure, forgeProblem, madeNothing, readPages, type ForgeOutcome } from './forge-api.ts'
import { requireAccount, type ForgejoTarget } from './forge-origin.ts'
import { repoPath } from './pr-review.ts'
import { isIssueNumber } from './ticket-record.ts'
import { LOOKUP_LIMIT, type IssueRef, type IssueTracker, type TrackerFailure } from './ticket-tracker.ts'

/** Enough for the search and for every blocker a ticket can have, also when the forge gives short pages. */
const MAX_PAGES = 10

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const rec = (x: unknown): Record<string, unknown> => (isRecord(x) ? x : {})

const failed = (o: ForgeOutcome): TrackerFailure => ({ ok: false, kind: forgeFailure(o), status: o.status, problem: forgeProblem(o), madeNothing: madeNothing(o) })

export function forgejoTracker(target: ForgejoTarget): IssueTracker {
  const { repo, api, host, webUrl } = target
  const at = repoPath(repo)
  // The address is built from the settings: the one in an answer follows the forge's own idea of its name.
  const refOf = (number: number): IssueRef => ({ number, url: `${webUrl}${repo}/issues/${number}` })
  /** Whether an issue in an answer is one of this repository, and no pull request. */
  const isHere = (issue: Record<string, unknown>): boolean => String(rec(issue.repository).full_name).toLowerCase() === repo.toLowerCase() && !isRecord(issue.pull_request)

  return {
    name: 'the forge',
    repo,
    recordRepo: `${host}/${repo}`,
    requireAccount: (turn) => requireAccount(target, () => api.call('GET', 'user', turn()), 'nothing was published'),
    readRepository: async (turn) => {
      const answer = await api.call('GET', at, turn())
      if (!isRecord(answer.json)) return failed(answer)
      const { full_name: fullName, has_issues: hasIssues, archived } = answer.json
      return { ok: true, value: { fullName: String(fullName), takesIssues: hasIssues === true && archived === false } }
    },
    findIssue: async (marker, turn) => {
      let seen = 0
      let found: IssueRef | null = null
      const read = await readPages((page) => api.call('GET', `${at}/issues?state=all&type=issues&${page}`, turn()), MAX_PAGES, (entries) => {
        const issue = entries.map(rec).find((i) => typeof i.body === 'string' && i.body.includes(marker) && isIssueNumber(i.number) && isHere(i))
        if (issue) found = refOf(issue.number as number)
        seen += entries.length
        return found !== null || seen >= LOOKUP_LIMIT
      })
      return read.ok ? { ok: true, value: found } : failed(read.outcome)
    },
    createIssue: async (title, body, limitMs) => {
      const answer = await api.call('POST', `${at}/issues`, limitMs, { title, body })
      if (answer.problem) return failed(answer)
      const { number } = rec(answer.json)
      return { ok: true, value: isIssueNumber(number) ? refOf(number) : null }
    },
    readIssue: async (number, turn) => {
      const answer = await api.call('GET', `${at}/issues/${number}`, turn())
      const issue = rec(answer.json)
      if (!isIssueNumber(issue.id)) return failed(answer)
      return { ok: true, value: { id: issue.id, isHere: issue.number === number && isHere(issue), body: typeof issue.body === 'string' ? issue.body : '' } }
    },
    readBlockers: async (number, wanted, turn) => {
      const blockers = new Set<number>()
      const read = await readPages((page) => api.call('GET', `${at}/issues/${number}/dependencies?${page}`, turn()), MAX_PAGES, (entries) => {
        for (const issue of entries.map(rec)) if (isIssueNumber(issue.number) && isHere(issue)) blockers.add(issue.number)
        return wanted.every((n) => blockers.has(n))
      })
      return read.ok ? { ok: true, value: blockers } : failed(read.outcome)
    },
    addBlocker: async (number, blocker, repositoryName, turn) => {
      // Forgejo compares these names letter by letter, and takes another spelling for another repository.
      const [owner, name] = repositoryName.split('/')
      const answer = await api.call('POST', `${at}/issues/${number}/dependencies`, turn(), { owner, repo: name, index: blocker.number })
      return answer.problem ? failed(answer) : { ok: true, value: null }
    }
  }
}
