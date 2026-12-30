/**
 * The pull request tools of the `mentat` MCP server (docs/tickets-and-prs.md). The agent writes the prose;
 * code reads the facts (commits, changed files, tasks, review verdict), builds the body, decides whether a
 * pull request may be opened, and opens it. Nothing here pushes, merges or edits a pull request.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import { ghApi, ghJson, ghProblem, githubOrigin, httpStatus, refuseOutward, withTextFile, type GhOutcome, type GhRunner } from './github-cli.ts'
import { DOORS, MAX_CRITERIA, MAX_DECISIONS, MAX_LINE_CHARS, MAX_OUTPUT_CHARS, MAX_PROSE_CHARS, MAX_PR_BODY_CHARS, MAX_SUMMARY_CHARS, checkPrBody, parseNameStatus, renderPrBody, type FileChange } from './pr-body.ts'
import { readBody, storeBody, type StoredBody } from './pr-body-store.ts'
import { GitError } from './pr-review-git.ts'
import { WorkError, isAncestor, mergeBaseOf, readWorkHead, originRepository, resolveWorkBase, type GitRunner } from './pr-review-work-git.ts'
import { WORK_DETACHED_BRANCH, workBaseProblem } from './pr-review.ts'
import { publicText, refuseSecrets } from './public-text.ts'
import { reviewOfHead } from './review-of-head.ts'
import { TaskRefused, listTasks, readTaskFile, taskFilePath, type TaskScope } from './task-store.ts'
import { textProblem } from './ticket-graph.ts'
import type { ToolDefinition, ToolGroup } from './tool-group.ts'

export interface PrToolsIo {
  stateDir: string
  /** Where the calling session works. Worked out by the server, never taken from the call. */
  scope: () => Promise<TaskScope>
  now: () => number
  git: GitRunner
  gh: GhRunner
  /** Secrets of this machine that must not be sent out. Throws `TaskRefused` when one is configured and cannot be read. */
  knownSecrets: () => readonly string[]
  /** Why this session may send nothing out, or null (`outwardProblem` of task-mcp.ts). */
  outwardProblem: () => Promise<string | null>
}

const MAX_PR_TITLE_CHARS = 200
const NOT_OPENED = 'no pull request was opened'
const ORIGIN_REF = 'refs/remotes/origin/'
const COMMIT_RE = /^[0-9a-f]{40,64}$/

const line = { type: 'string', maxLength: MAX_LINE_CHARS }
const output = { type: 'string', maxLength: MAX_OUTPUT_CHARS }
const prose = { type: 'string', maxLength: MAX_PROSE_CHARS }
const baseSchema = { type: 'string', description: 'The branch on origin the pull request goes into. Left out: the default branch of origin.' }

export const PR_TOOL_DEFINITIONS: readonly ToolDefinition[] = [
  {
    name: 'pr_body',
    title: 'Build a pull request body',
    description:
      'Builds the pull request body for the commit you have checked out, from your prose and the facts Mentat reads itself: the changed files, your task list and the review verdict for exactly this commit. ' +
      'Without a clean review_work verdict for it the body says "review owed". Refuses a body with a required section missing. ' +
      'Returns { head, base, review, body_file, body }. It opens nothing; call it again after every new commit and after the review.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'criteria', 'decisions', 'mergeDanger'],
      properties: {
        base: baseSchema,
        summary: { type: 'string', maxLength: MAX_SUMMARY_CHARS, description: 'Markdown with at least one visual: a diagram, diff-sketch or tree in a code block, or an image. The tree of changed files is added for you.' },
        evidence: { type: 'object', additionalProperties: false, required: ['before', 'after'], properties: { before: output, after: output }, description: 'What a run printed before and after the change, or one markdown image each.' },
        criteria: { type: 'array', minItems: 1, maxItems: MAX_CRITERIA, items: { type: 'object', additionalProperties: false, required: ['criterion', 'output'], properties: { criterion: line, output } }, description: 'Each completion criterion with the output that shows it passing.' },
        decisions: { type: 'array', maxItems: MAX_DECISIONS, items: { type: 'object', additionalProperties: false, required: ['decision', 'reason'], properties: { decision: line, reason: line } }, description: 'Each choice you made without asking, with its reason; an empty list when there was none.' },
        mergeDanger: {
          type: 'object',
          additionalProperties: false,
          required: ['door', 'blastRadius'],
          properties: { door: { type: 'string', enum: [...DOORS] }, blastRadius: { type: 'string', maxLength: 40, description: 'One word.' }, doorDescription: prose, ramifications: prose }
        }
      }
    }
  },
  {
    name: 'pr_open',
    title: 'Open the pull request',
    description:
      'Opens a pull request on github.com for the commit you have checked out, with the body pr_body built last for it. Refuses unless that commit has a clean review_work verdict made for this repository, the body was built for this repository and names that verdict, the branch on GitHub is at that commit (push first, this tool never pushes) and the base on GitHub leaves the reviewed changes as they are. ' +
      'Never merges. A pull request that is open already at that commit, with the same changes, is returned and not changed. Returns { url, number, already_open }.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string', maxLength: MAX_PR_TITLE_CHARS }, base: baseSchema, draft: { type: 'boolean', default: false } } }
  }
]

interface Work {
  root: string
  /** What `origin` names, with its forge (`repositoryIdOf`): the body and its review are for this repository and no other. */
  repository: string | null
  head: string
  branch: string
  /** The branch of origin the work goes into. */
  base: string
  mergeBase: string
}

interface OpenPr {
  number: number
  url: string
  head: string
}

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

/** Terminal codes and the home folder out of every text, before the body is built around them. */
function cleaned<T>(value: T): T {
  if (typeof value === 'string') return publicText(value) as T
  if (Array.isArray(value)) return value.map(cleaned) as T
  return isRecord(value) ? (Object.fromEntries(Object.entries(value).map(([key, v]) => [key, cleaned(v)])) as T) : value
}

/** The name of a branch of origin, given as `main` or `origin/main`. */
function branchName(base: unknown): string {
  const name = typeof base === 'string' ? base.replace(/^origin\//, '') : ''
  const problem = workBaseProblem(name)
  if (problem) throw new TaskRefused(`base must be the name of a branch of origin, such as "main": ${problem}`)
  return name
}

/** The pull request of `repo` that a printed URL names, or null. */
function prUrlIn(text: string, repo: string): { url: string; number: number } | null {
  const found = /https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/(\d+)/.exec(text)
  return found && found[1].toLowerCase() === repo.toLowerCase() ? { url: found[0], number: Number(found[2]) } : null
}

type Gh = (args: readonly string[]) => Promise<GhOutcome>

export function createPrTools(io: PrToolsIo): ToolGroup {
  async function baseOf(root: string, named: unknown): Promise<{ name: string; ref: string; sha: string }> {
    if (named === undefined) {
      const found = await resolveWorkBase(io.git, root, undefined)
      if (found.ref === 'origin/HEAD') throw new TaskRefused('the default branch of origin has a name that cannot be used here: name the base')
      return { ...found, name: branchName(found.ref) }
    }
    const name = branchName(named)
    try {
      return { ...(await resolveWorkBase(io.git, root, `${ORIGIN_REF}${name}`)), name }
    } catch (err) {
      if (err instanceof WorkError) throw new TaskRefused(`this work tree knows no branch ${name} of origin: fetch it, or name another base`)
      throw err
    }
  }

  async function readWork(scope: TaskScope, named: unknown): Promise<Work> {
    if (scope.project === '(none)') throw new TaskRefused('this session works in no git work tree, so there is nothing to open a pull request for')
    const root = scope.worktreePath
    const { head, branch } = await readWorkHead(io.git, root)
    if (branch === WORK_DETACHED_BRANCH) throw new TaskRefused('no branch is checked out: a pull request needs one')
    const base = await baseOf(root, named)
    if (branch === base.name) throw new TaskRefused(`the checked-out branch is ${branch}, the base itself: commit the work on a branch of its own`)
    return { root, repository: await originRepository(io.git, root), head, branch, base: base.name, mergeBase: await mergeBaseOf(io.git, root, base, head) }
  }

  const reviewOf = ({ root, repository, head, mergeBase }: Work) =>
    reviewOfHead(io.stateDir, repository, head, {
      isAncestor: (earlier, later) => isAncestor(io.git, root, earlier, later),
      covers: async (base) => {
        if (base === mergeBase) return true
        // A review of an open pull request is measured from the tip of its base branch.
        try {
          return (await mergeBaseOf(io.git, root, { ref: base, sha: base }, head)) === mergeBase
        } catch {
          return false
        }
      }
    }, io.now())

  async function changesOf({ root, mergeBase, head }: Work): Promise<FileChange[]> {
    const r = await io.git(root, ['diff', '--name-status', '-z', '--no-ext-diff', '--no-textconv', '--no-color', '--no-relative', '--ignore-submodules=none', '-O/dev/null', '-M', mergeBase, head, '--'])
    if (r.code !== 0) throw new TaskRefused(`git could not list the changed files: ${publicText(r.stderr)}`)
    return parseNameStatus(r.stdout)
  }

  async function build({ base, ...sections }: Record<string, unknown>): Promise<unknown> {
    const check = checkPrBody(cleaned(sections))
    if (!check.ok) throw new TaskRefused(`No body was built:\n- ${check.problems.join('\n- ')}`)
    const scope = await io.scope()
    const work = await readWork(scope, base)
    const changes = await changesOf(work)
    if (changes.length === 0) throw new TaskRefused(`HEAD changes nothing that ${work.base} lacks: commit the work first`)
    const now = io.now()
    const tasks = listTasks(readTaskFile(taskFilePath(io.stateDir, scope.project), scope.project), { owner: scope })
    const review = await reviewOf(work)
    const body = renderPrBody(check.input, { ...work, changes, tasks: tasks.map(({ subject, status }) => ({ subject: publicText(subject), status })), review })
    refuseSecrets(body, 'The body', io.knownSecrets())
    if (body.length > MAX_PR_BODY_CHARS) throw new TaskRefused(`the body has ${body.length} characters, and GitHub takes ${MAX_PR_BODY_CHARS}: shorten the outputs to the lines that show the result`)
    const file = storeBody(io.stateDir, { repository: work.repository, worktree: work.root, branch: work.branch, head: work.head, base: work.base, mergeBase: work.mergeBase, reviewRun: review.state === 'clean' ? review.runId : null, body, createdAt: now })
    return { head: work.head, base: work.base, review: review.state === 'clean' ? 'clean' : `owed: ${review.reason}`, body_file: file, body }
  }

  /** The body to open the pull request with, when everything known here allows it. */
  async function approvedBody(work: Work): Promise<StoredBody> {
    const stored = readBody(io.stateDir, work.root, work.head, io.now())
    if (stored && stored.repository !== work.repository) throw new TaskRefused(`no pull request was opened: the body was built for ${stored.repository ?? 'a repository that could not be told'}, and origin is ${work.repository} now. Nothing built for one repository is published to another: set origin right, or run review_work and pr_body for this one.`)
    const review = await reviewOf(work)
    if (review.state !== 'clean') throw new TaskRefused(`no pull request was opened: the review of ${work.head} is owed (${review.reason}). Run review_work, then pr_body, then this.`)
    if (!stored) throw new TaskRefused(`no pull request was opened: pr_body has built no body for ${work.head} in the last 30 days. Call pr_body first.`)
    if (stored.branch !== work.branch || stored.base !== work.base || stored.mergeBase !== work.mergeBase) throw new TaskRefused(`no pull request was opened: the body was built for ${stored.branch} into ${stored.base}, and this would be ${work.branch} into ${work.base}, or that branch has moved. Call pr_body again with this base.`)
    if (stored.reviewRun !== review.runId) throw new TaskRefused('no pull request was opened: the body does not name the newest review of this commit. Call pr_body again.')
    return stored
  }

  async function open(args: Record<string, unknown>): Promise<unknown> {
    const extra = Object.keys(args).find((k) => !['title', 'base', 'draft'].includes(k))
    if (extra !== undefined) throw new TaskRefused(`pr_open has no argument ${JSON.stringify(extra.slice(0, 60))}; it takes title, base, draft. The body comes from pr_body.`)
    const { base, draft = false } = args
    const problem = textProblem(args.title, 'title', MAX_PR_TITLE_CHARS, true)
    if (problem) throw new TaskRefused(problem)
    if (typeof draft !== 'boolean') throw new TaskRefused('draft must be true or false')
    const title = publicText(args.title as string).trim()
    await refuseOutward(io.outwardProblem, 'pr_open')
    const scope = await io.scope()
    const read = await readWork(scope, base)
    const repo = await githubOrigin(io.git, read.root, 'pr_open')
    // The repository that gh is sent to is the one the body and the review must be for.
    const work = { ...read, repository: `github.com/${repo}`.toLowerCase() }
    const stored = await approvedBody(work)
    refuseSecrets(`${title}\n${stored.body}`, 'The pull request', io.knownSecrets())

    const gh: Gh = (more) => io.gh(more, work.root)
    const answer = (pr: OpenPr, isOld: boolean): unknown => ({
      url: pr.url,
      number: pr.number,
      base: work.base,
      head: pr.head,
      already_open: isOld,
      ...(isOld ? { next: 'It was open already and was not changed. To give it the new body, edit it with the body_file pr_body returned.' } : {})
    })
    const before = await findOpen(gh, repo, work)
    if (before.pr) {
      checkHead(before.pr, work)
      // It shows what GitHub's base lacks now, which may be less than the review and the body cover.
      await checkTarget(gh, repo, work, `pull request #${before.pr.number} (${before.pr.url}) is open already and was not changed. Leave its body as it is`)
      return answer(before.pr, true)
    }
    if (before.problem) throw new TaskRefused(`${NOT_OPENED}: the open ones could not be listed: ${before.problem}`)
    await checkPushed(gh, repo, work)
    await checkTarget(gh, repo, work, NOT_OPENED)

    const made = await withTextFile(stored.body, (file) => gh(['pr', 'create', '-R', `github.com/${repo}`, `--head=${work.branch}`, `--base=${work.base}`, `--title=${title}`, `--body-file=${file}`, ...(draft ? ['--draft'] : [])]))
    const printed = made.code === 0 ? prUrlIn(made.stdout, repo) : null
    // What GitHub has says at which commit it was opened, and whether a call without a usable answer opened it.
    const opened = (printed && (await readPr(gh, repo, work, printed.number))) ?? (await findOpen(gh, repo, work)).pr
    if (opened) {
      checkHead(opened, work)
      return answer(opened, false)
    }
    if (printed) throw new TaskRefused(`pull request #${printed.number} (${printed.url}) was opened, but it could not be read back, so it is not known whether it shows the reviewed commit ${work.head}. Do not report it as done. Call pr_open again with the same arguments: it looks for the open one first and opens no second one.`)
    if (made.code === 0) throw new TaskRefused('gh says the pull request was opened, but it could not be found in the list. Call pr_open again with the same arguments: it looks first and opens no second one.')
    throw new TaskRefused(`the pull request was not found after the call to open it: ${ghProblem(made)}. Call pr_open again when that is settled: it looks for an open one first.`)
  }

  async function findOpen(gh: Gh, repo: string, work: Work): Promise<{ pr: OpenPr | null; problem?: string }> {
    const answer = await gh(['pr', 'list', '-R', `github.com/${repo}`, `--head=${work.branch}`, `--base=${work.base}`, '--state', 'open', '--limit', '50', '--json', 'number,url,headRefName,baseRefName,headRefOid,isCrossRepository'])
    const listed = ghJson(answer)
    if (!Array.isArray(listed)) return { pr: null, problem: ghProblem(answer) }
    // A pull request from a fork can have a branch of the same name.
    const found = listed.find((p) => isRecord(p) && p.isCrossRepository === false && p.headRefName === work.branch && p.baseRefName === work.base)
    return { pr: isRecord(found) ? { number: Number(found.number), url: String(found.url), head: String(found.headRefOid) } : null }
  }

  /** The pull request with this number as GitHub has it, or null when it cannot be read or is not the open one of this work. */
  async function readPr(gh: Gh, repo: string, work: Work, number: number): Promise<OpenPr | null> {
    const pr = ghJson(await gh(ghApi(`repos/${repo}/pulls/${number}`)))
    if (!isRecord(pr) || !isRecord(pr.head) || !isRecord(pr.base) || !isRecord(pr.head.repo)) return null
    const isOurs = pr.number === number && pr.state === 'open' && pr.head.ref === work.branch && pr.base.ref === work.base && String(pr.head.repo.full_name).toLowerCase() === repo.toLowerCase()
    return isOurs && typeof pr.head.sha === 'string' ? { number, url: String(pr.html_url), head: pr.head.sha } : null
  }

  /** A pull request that shows other commits than the reviewed one is no success, and must not get the evidence of this one. */
  function checkHead(pr: OpenPr, work: Work): void {
    if (pr.head === work.head) return
    throw new TaskRefused(
      `pull request #${pr.number} (${pr.url}) is open for ${work.branch} into ${work.base}, but GitHub has it at commit ${pr.head} and the reviewed commit is ${work.head}. Leave its body as it is: the new one describes other commits. ` +
        'Push the reviewed commit, or check out and review the one GitHub has, then call pr_open again.'
    )
  }

  /** The commit a branch has on GitHub, or null when there is no such branch. `lead` starts a refusal. */
  async function branchOnGithub(gh: Gh, repo: string, branch: string, lead: string): Promise<string | null> {
    const answer = await gh(ghApi(`repos/${repo}/git/ref/heads/${branch.split('/').map(encodeURIComponent).join('/')}`))
    const ref = ghJson(answer)
    // Where only longer names start like this one, GitHub answers with the list of those.
    if (Array.isArray(ref) || httpStatus(answer) === 404) return null
    if (isRecord(ref) && ref.ref === `refs/heads/${branch}` && isRecord(ref.object) && typeof ref.object.sha === 'string') return ref.object.sha
    throw new TaskRefused(`${lead}: the branch ${branch} could not be read on GitHub: ${answer.code === 0 ? 'the answer has an unknown form' : ghProblem(answer)}`)
  }

  async function checkPushed(gh: Gh, repo: string, work: Work): Promise<void> {
    const sha = await branchOnGithub(gh, repo, work.branch, NOT_OPENED)
    if (sha === null) throw new TaskRefused(`no pull request was opened: ${repo} has no branch ${work.branch}. Push it first; this tool never pushes.`)
    if (sha !== work.head) throw new TaskRefused(`no pull request was opened: ${work.branch} on GitHub is at another commit than your HEAD (${work.head}). Push it first; this tool never pushes.`)
  }

  /** The pull request shows the changes since the merge base with the branch as GitHub has it now, which the local copy of that branch may not know. */
  async function checkTarget(gh: Gh, repo: string, work: Work, lead: string): Promise<void> {
    const tip = await branchOnGithub(gh, repo, work.base, lead)
    if (tip === null) throw new TaskRefused(`${lead}: ${repo} has no branch ${work.base} to open it into.`)
    const answer = await gh(ghApi(`repos/${repo}/compare/${tip}...${work.head}?per_page=1`, '--jq', '.merge_base_commit.sha'))
    const mergeBase = answer.stdout.trim()
    if (answer.code !== 0 || !COMMIT_RE.test(mergeBase)) throw new TaskRefused(`${lead}: GitHub could not compare ${work.base} with ${work.head}: ${ghProblem(answer)}`)
    if (mergeBase === work.mergeBase) return
    throw new TaskRefused(
      `${lead}: ${work.base} has moved on GitHub, so a pull request shows the changes since ${mergeBase}. The review and the body cover those since ${work.mergeBase}. ` +
        `Fetch origin, then run review_work, pr_body and this again.`
    )
  }

  async function call(name: string, args: Record<string, unknown>): Promise<unknown> {
    try {
      if (name === 'pr_body') return await build(args)
      if (name === 'pr_open') return await open(args)
    } catch (err) {
      if (err instanceof WorkError || err instanceof GitError) throw new TaskRefused(publicText(err.message))
      throw err
    }
    throw new TaskRefused(`there is no pull request tool ${name.slice(0, 60)}`)
  }

  return {
    definitions: PR_TOOL_DEFINITIONS,
    instructions: 'Build a pull request body with pr_body, and open a pull request on github.com with pr_open, as the pr skill says.',
    call
  }
}
