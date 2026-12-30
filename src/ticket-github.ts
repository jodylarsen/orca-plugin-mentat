/** Tickets as GitHub issues, through `gh` (github-cli.ts). Node runs this without Orca's loader. */
import { ghApi, ghFailure, ghJson, ghProblem, httpStatus, reachedNobody, withTextFile, type GhOutcome } from './github-cli.ts'
import { isIssueNumber, issueOf } from './ticket-record.ts'
import { LOOKUP_LIMIT, type IssueTracker, type TrackerFailure } from './ticket-tracker.ts'

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

const failed = (o: GhOutcome): TrackerFailure => ({ ok: false, kind: ghFailure(o), status: httpStatus(o), problem: o.code === 0 ? 'the answer has an unknown form' : ghProblem(o), madeNothing: reachedNobody(o) })

/** `gh` runs one call for at most `timeoutMs`. */
export function githubTracker(repo: string, gh: (args: readonly string[], timeoutMs: number) => Promise<GhOutcome>): IssueTracker {
  const target = ['-R', `github.com/${repo}`]
  const blockersOf = (number: number): string => `repos/${repo}/issues/${number}/dependencies/blocked_by`
  return {
    name: 'GitHub',
    repo,
    recordRepo: repo,
    // The setting about the account is for the Forgejo forge only.
    requireAccount: async () => undefined,
    readRepository: async (turn) => {
      const answer = await gh(ghApi(`repos/${repo}`), turn())
      const facts = ghJson(answer)
      if (!isRecord(facts)) return failed(answer)
      return { ok: true, value: { fullName: String(facts.full_name), takesIssues: facts.has_issues === true && facts.archived === false } }
    },
    findIssue: async (marker, turn) => {
      const answer = await gh(['issue', 'list', ...target, '--state', 'all', '--limit', String(LOOKUP_LIMIT), '--json', 'number,url,body'], turn())
      const listed = ghJson(answer)
      if (!Array.isArray(listed)) return failed(answer)
      const found: unknown = listed.find((i) => isRecord(i) && typeof i.body === 'string' && i.body.includes(marker))
      return { ok: true, value: isRecord(found) ? issueOf(String(found.url), repo) : null }
    },
    createIssue: async (title, body, limitMs) => {
      const answer = await withTextFile(body, (file) => gh(['issue', 'create', ...target, `--title=${title}`, `--body-file=${file}`], limitMs))
      const issue = issueOf(answer.stdout, repo)
      return issue || answer.code === 0 ? { ok: true, value: issue } : failed(answer)
    },
    readIssue: async (number, turn) => {
      const answer = await gh(ghApi(`repos/${repo}/issues/${number}`), turn())
      const issue = ghJson(answer)
      if (!isRecord(issue) || !isIssueNumber(issue.id)) return failed(answer)
      // GitHub answers for an issue that was moved to another repository from there.
      return { ok: true, value: { id: issue.id, isHere: issueOf(String(issue.html_url), repo)?.number === number, body: typeof issue.body === 'string' ? issue.body : '' } }
    },
    readBlockers: async (number, _wanted, turn) => {
      const answer = await gh(ghApi(`${blockersOf(number)}?per_page=100`), turn())
      const listed = ghJson(answer)
      if (!Array.isArray(listed)) return failed(answer)
      return { ok: true, value: new Set(listed.flatMap((i) => (isRecord(i) && isIssueNumber(i.number) ? [i.number] : []))) }
    },
    addBlocker: async (number, blocker, _name, turn) => {
      const answer = await gh(ghApi(blockersOf(number), '--method', 'POST', '-F', `issue_id=${blocker.id}`), turn())
      return answer.code === 0 ? { ok: true, value: null } : failed(answer)
    }
  }
}
