/** `pr_open` on github.com, through `gh` (github-cli.ts). Node runs this without Orca's loader. */
import { ghApi, ghJson, ghProblem, httpStatus, withTextFile, type GhOutcome } from './github-cli.ts'
import { COMMIT_RE, type OpenPr, type PullForge, type PullWork } from './pr-forge.ts'

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

/** The pull request of `repo` that a printed URL names, or null. */
function prUrlIn(text: string, repo: string): { url: string; number: number } | null {
  const found = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/.exec(text)
  return found && found[1].toLowerCase() === repo.toLowerCase() ? { url: found[0], number: Number(found[2]) } : null
}

export function githubPulls(repo: string, gh: (args: readonly string[]) => Promise<GhOutcome>): PullForge {
  const nothing = async (): Promise<void> => undefined

  async function findOpen(work: PullWork): ReturnType<PullForge['findOpen']> {
    const answer = await gh(['pr', 'list', '-R', `github.com/${repo}`, `--head=${work.branch}`, `--base=${work.base}`, '--state', 'open', '--limit', '50', '--json', 'number,url,headRefName,baseRefName,headRefOid,isCrossRepository'])
    const listed = ghJson(answer)
    if (!Array.isArray(listed)) return { ok: false, problem: ghProblem(answer) }
    // A pull request from a fork can have a branch of the same name.
    const found = listed.find((p) => isRecord(p) && p.isCrossRepository === false && p.headRefName === work.branch && p.baseRefName === work.base)
    return { ok: true, value: isRecord(found) ? { number: Number(found.number), url: String(found.url), head: String(found.headRefOid) } : null }
  }

  async function read(work: PullWork, number: number): Promise<OpenPr | null> {
    const pr = ghJson(await gh(ghApi(`repos/${repo}/pulls/${number}`)))
    if (!isRecord(pr) || !isRecord(pr.head) || !isRecord(pr.base) || !isRecord(pr.head.repo)) return null
    const isOurs = pr.number === number && pr.state === 'open' && pr.head.ref === work.branch && pr.base.ref === work.base && String(pr.head.repo.full_name).toLowerCase() === repo.toLowerCase()
    return isOurs && typeof pr.head.sha === 'string' ? { number, url: String(pr.html_url), head: pr.head.sha } : null
  }

  async function branchTip(branch: string): ReturnType<PullForge['branchTip']> {
    const answer = await gh(ghApi(`repos/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`))
    const ref = ghJson(answer)
    // Where only longer names start like this one, GitHub answers with the list of those.
    if (Array.isArray(ref) || httpStatus(answer) === 404) return { ok: true, value: null }
    if (isRecord(ref) && ref.ref === `refs/heads/${branch}` && isRecord(ref.object) && typeof ref.object.sha === 'string') return { ok: true, value: ref.object.sha }
    return { ok: false, problem: answer.code === 0 ? 'the answer has an unknown form' : ghProblem(answer) }
  }

  async function compare(work: PullWork, tip: string): ReturnType<PullForge['compare']> {
    const answer = await gh(ghApi(`repos/${repo}/compare/${tip}...${work.head}?per_page=1`, '--jq', '.merge_base_commit.sha'))
    const mergeBase = answer.stdout.trim()
    if (answer.code !== 0 || !COMMIT_RE.test(mergeBase)) return { ok: false, problem: ghProblem(answer) }
    return { ok: true, value: mergeBase === work.mergeBase ? { isReviewed: true } : { isReviewed: false, since: mergeBase } }
  }

  async function open(work: PullWork, { title, body, draft }: Parameters<PullForge['open']>[1]): ReturnType<PullForge['open']> {
    const made = await withTextFile(body, (file) => gh(['pr', 'create', '-R', `github.com/${repo}`, `--head=${work.branch}`, `--base=${work.base}`, `--title=${title}`, `--body-file=${file}`, ...(draft ? ['--draft'] : [])]))
    const ended = made.code === 0
    return { opened: ended ? prUrlIn(made.stdout, repo) : null, ended, problem: ended ? '' : ghProblem(made) }
  }

  // The settings about the account and the number of open pull requests are for the Forgejo forge only.
  return { name: 'GitHub', repo, requireAccount: nothing, requireRoom: nothing, findOpen, read, branchTip, compare, open }
}
