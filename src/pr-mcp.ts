/**
 * The pull request tools of the `mentat` MCP server (docs/tickets-and-prs.md). The agent writes the prose;
 * code reads the facts (commits, changed files, tasks, review verdict), builds the body, decides whether a
 * pull request may be opened, and opens it. Nothing here pushes, merges or edits a pull request.
 * Node runs this without Orca's loader: `node:` builtins only and `.ts` suffixes.
 */
import { publishTarget, type ForgeIo, type PublishTarget } from './forge-origin.ts'
import path from 'node:path'
import { fastFolder, fastWorkKey, publishMediums, refusedWrite } from './pr-review-fast.ts'
import { readReviewProcessFile } from './pr-review-process.ts'
import { githubTracker } from './ticket-github.ts'
import { forgejoTracker } from './ticket-forgejo.ts'
import { ghApi, httpStatus, reachedNobody, refuseOutward, type GhRunner } from './github-cli.ts'
import { DOORS, MAX_CRITERIA, MAX_DECISIONS, MAX_LINE_CHARS, MAX_OUTPUT_CHARS, MAX_PROSE_CHARS, MAX_PR_BODY_CHARS, MAX_SUMMARY_CHARS, checkPrBody, parseNameStatus, renderPrBody, type FileChange } from './pr-body.ts'
import { readBody, storeBody, type StoredBody } from './pr-body-store.ts'
import type { OpenPr, PullForge, PullWork } from './pr-forge.ts'
import { forgejoPulls } from './pr-forgejo.ts'
import { githubPulls } from './pr-github.ts'
import { GitError } from './pr-review-git.ts'
import { WorkError, continuesReview, isAncestor, mergeBaseOf, readWorkHead, originRepository, resolveWorkBase, type GitRunner } from './pr-review-work-git.ts'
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
  /** The forge in the owner's settings, for an `origin` that is not on github.com. */
  forge: ForgeIo
  /** Secrets of this machine that must not be sent out. Throws `TaskRefused` when one is configured and cannot be read. */
  knownSecrets: () => readonly string[]
  /** Why this session may send nothing out, or null (`outwardProblem` of task-mcp.ts). */
  outwardProblem: () => Promise<string | null>
}

const MAX_PR_TITLE_CHARS = 200
const NOT_OPENED = 'no pull request was opened'
const ORIGIN_REF = 'refs/remotes/origin/'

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
      'Opens a pull request for the commit you have checked out, on github.com or on the Forgejo forge the owner has set, with the body pr_body built last for it. Refuses unless that commit has a clean review_work verdict made for this repository, the body was built for this repository and names that verdict, the branch on the forge is at that commit (push first, this tool never pushes) and the base there leaves the reviewed changes as they are. ' +
      'Publishes any queued phase 1 Medium findings as issues and links them in a PR comment. Never merges. A pull request that is open already at that commit, with the same changes, is returned without editing its body. Returns { url, number, already_open }.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: { type: 'object', additionalProperties: false, required: ['title'], properties: { title: { type: 'string', maxLength: MAX_PR_TITLE_CHARS }, base: baseSchema, draft: { type: 'boolean', default: false } } }
  }
]

interface Work extends PullWork {
  /** What `origin` names, with its forge (`repositoryIdOf`): the body and its review are for this repository and no other. */
  repository: string | null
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
    return { root, repository: await originRepository(io.git, root, () => io.forge.settings().apiUrl), head, branch, base: base.name, mergeBase: await mergeBaseOf(io.git, root, base, head) }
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
    if (body.length > MAX_PR_BODY_CHARS) throw new TaskRefused(`the body has ${body.length} characters, and at most ${MAX_PR_BODY_CHARS} are taken: shorten the outputs to the lines that show the result`)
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
    const target = await publishTarget(io.git, read.root, 'pr_open', io.forge)
    // The repository that is asked and written to is the one the body and the review must be for.
    const work = { ...read, repository: target.repository }
    const stored = await approvedBody(work)
    refuseSecrets(`${title}\n${stored.body}`, 'The pull request', io.knownSecrets())

    const forge = forgeOf(target, work.root)
    // Work reviews never contact a forge. Only pr_open, after verifying the PR and
    // the account, has a destination for follow-ups from this repository and base.
    const answer = async (pr: OpenPr, isOld: boolean) => {
      const dir = fastFolder(path.join(io.stateDir, 'pr-review'), fastWorkKey(target.repository, work.branch, work.mergeBase))
      const tracker = target.forge === 'github' ? githubTracker(target.repo, (args, ms) => io.gh(args, work.root, ms)) : forgejoTracker(target)
      let issues: number[]
      try {
        const process = readReviewProcessFile(io.stateDir)
        if (process.errors.length) throw new Error('Check the Review tab before publishing follow-ups')
        issues = !process.process.fastRounds ? [] : await publishMediums(dir, pr.number, io.knownSecrets(), {
          covers: head => continuesReview(io.git, work.root, head, work.head),
          create: async (title, body) => {
            const posted = await tracker.createIssue(title, body, 45000)
            if (!posted.ok) return refusedWrite(posted.status, posted.madeNothing) ? 'refused' : 'unknown'
            return posted.value?.number ?? 'unknown'
          },
          link: async (body) => {
            const endpoint = 'repos/' + target.repo + '/issues/' + pr.number + '/comments'
            if (target.forge === 'github') {
              const res = await io.gh(ghApi(endpoint, '--method', 'POST', '-f', 'body=' + body), work.root, 45000)
              return res.code === 0 ? 'linked' : refusedWrite(httpStatus(res), reachedNobody(res)) ? 'refused' : 'unknown'
            }
            const res = await target.api.call('POST', endpoint, 45000, { body })
            return !res.problem ? 'linked' : refusedWrite(res.status, !res.sent) ? 'refused' : 'unknown'
          }
        })
      } catch (err) {
        throw new TaskRefused('PR #' + pr.number + ' is open. Phase 1 follow-ups are incomplete. ' + publicText((err as Error).message))
      }
      return {
        ...(issues.length ? { medium_issues: issues } : {}),
        url: pr.url,
        number: pr.number,
        base: work.base,
        head: pr.head,
        already_open: isOld,
        ...(isOld ? { next: 'It was open already and was not changed. To give it the new body, edit it with the body_file pr_body returned.' } : {}),
        ...(!isOld && draft && pr.isDraft === false ? { next: 'It is open, but the forge does not show it as a draft: it marks drafts by other words in the title than "WIP:". Change the title there.' } : {})
      }
    }
    await forge.requireAccount()
    const before = await forge.findOpen(work)
    if (!before.ok) throw new TaskRefused(`${NOT_OPENED}: the open ones could not be listed: ${before.problem}`)
    if (before.value) {
      checkHead(forge, before.value, work)
      // It shows what the forge's base lacks now, which may be less than the review and the body cover.
      await checkTarget(forge, work, `pull request #${before.value.number} (${before.value.url}) is open already and was not changed. Leave its body as it is`)
      return answer(before.value, true)
    }
    await checkPushed(forge, work)
    await checkTarget(forge, work, NOT_OPENED)

    const { made, opened } = await forge.withRoom(async () => {
      const made = await forge.open(work, { title, body: stored.body, draft })
      // What the forge has says at which commit it was opened, and whether a call without a usable answer opened it.
      return { made, opened: (made.opened && (await forge.read(work, made.opened.number))) ?? (await listed(forge, work)) }
    })
    if (opened) {
      checkHead(forge, opened, work)
      // The base can have moved since it was compared, and then this one shows other changes than the reviewed ones.
      await checkTarget(
        forge,
        work,
        `pull request #${opened.number} (${opened.url}) was opened, but it is not confirmed that it shows the reviewed changes. Do not report it as done; pr_open called again looks at it again and opens no second one`,
        'The reviewed range changed while it was opened: the owner closes this pull request or puts its base right. Report that with its address.'
      )
      return answer(opened, false)
    }
    if (made.opened) throw new TaskRefused(`pull request #${made.opened.number} (${made.opened.url}) was opened, but it could not be read back, so it is not known whether it shows the reviewed commit ${work.head}. Do not report it as done. Call pr_open again with the same arguments: it looks for the open one first and opens no second one.`)
    if (made.ended) throw new TaskRefused('the call to open the pull request succeeded, but it could not be found in the list. Call pr_open again with the same arguments: it looks first and opens no second one.')
    throw new TaskRefused(`the pull request was not found after the call to open it: ${made.problem}. Call pr_open again when that is settled: it looks for an open one first.`)
  }

  const forgeOf = (target: PublishTarget, root: string): PullForge =>
    target.forge === 'github' ? githubPulls(target.repo, (args) => io.gh(args, root)) : forgejoPulls(target, { stateDir: io.stateDir, now: io.now, reviewedCommits })

  async function reviewedCommits({ root, mergeBase, head }: PullWork): Promise<ReadonlySet<string> | null> {
    const r = await io.git(root, ['rev-list', `${mergeBase}..${head}`, '--'])
    return r.code === 0 ? new Set(r.stdout.split('\n').filter(Boolean)) : null
  }

  async function listed(forge: PullForge, work: Work): Promise<OpenPr | null> {
    const found = await forge.findOpen(work)
    return found.ok ? found.value : null
  }

  /** A pull request that shows other commits than the reviewed one is no success, and must not get the evidence of this one. */
  function checkHead(forge: PullForge, pr: OpenPr, work: Work): void {
    if (pr.head === work.head) return
    throw new TaskRefused(
      `pull request #${pr.number} (${pr.url}) is open for ${work.branch} into ${work.base}, but ${forge.name} has it at commit ${pr.head} and the reviewed commit is ${work.head}. Leave its body as it is: the new one describes other commits. ` +
        `Push the reviewed commit, or check out and review the one ${forge.name} has, then call pr_open again.`
    )
  }

  /** The commit a branch has on the forge, or null when there is no such branch. `lead` starts a refusal. */
  async function tipOf(forge: PullForge, branch: string, lead: string): Promise<string | null> {
    const tip = await forge.branchTip(branch)
    if (tip.ok) return tip.value
    throw new TaskRefused(`${lead}: the branch ${branch} could not be read on ${forge.name}: ${tip.problem}`)
  }

  async function checkPushed(forge: PullForge, work: Work): Promise<void> {
    const sha = await tipOf(forge, work.branch, NOT_OPENED)
    if (sha === null) throw new TaskRefused(`no pull request was opened: ${forge.repo} has no branch ${work.branch}. Push it first; this tool never pushes.`)
    if (sha !== work.head) throw new TaskRefused(`no pull request was opened: ${work.branch} on ${forge.name} is at another commit than your HEAD (${work.head}). Push it first; this tool never pushes.`)
  }

  /** The pull request shows the changes since the merge base with the branch as the forge has it now, which the local copy of that branch may not know. `whenMoved` ends the refusal when that is not the reviewed one. */
  async function checkTarget(forge: PullForge, work: Work, lead: string, whenMoved = 'Fetch origin, then run review_work, pr_body and this again.'): Promise<void> {
    const tip = await tipOf(forge, work.base, lead)
    if (tip === null) throw new TaskRefused(`${lead}: ${forge.repo} has no branch ${work.base} to open it into.`)
    const compared = await forge.compare(work, tip)
    if (!compared.ok) throw new TaskRefused(`${lead}: ${forge.name} could not compare ${work.base} with ${work.head}: ${compared.problem}`)
    if (compared.value.isReviewed) return
    throw new TaskRefused(
      `${lead}: ${work.base} has moved on ${forge.name}, so a pull request shows the changes since ${compared.value.since}. The review and the body cover those since ${work.mergeBase}. ` +
        whenMoved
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
    instructions: 'Build a pull request body with pr_body, and open the pull request with pr_open, as the pr skill says.',
    call
  }
}
