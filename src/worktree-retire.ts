/**
 * Retiring finished worker worktrees: the one deterministic judgement (the checks of the
 * `cleanup-merged-worktree` skill, as code) and the words of its report. Pure: every fact comes in as
 * data, and `src/worktree-retire-run.ts` does the reading and the acts.
 *
 * A worktree is retired only when nothing blocks it. Every blocker is reported with a code, never
 * only the first, and a fact that was not read blocks (`git-unread`, `base-unverified`, `asks-unread`).
 */
import { createHash } from 'node:crypto'
import path from 'node:path'
import { holdFact, holdReason, sessionIdentity, type HoldsRead } from './driver-facts'
import { LOCAL_HOST } from './driver-place'
import { cleanText } from './driver-scrub'
import type { SessionIdentity } from './driver-types'
import { isIntegrationBranch } from './integration-branch'
import { quoteName } from './work-item'
import { BUILD_OUTPUT_NAMES, keptIgnoredEntries, keptNotBuildOutput } from './worktree-ignored'

/** Repositories never retired without an explicit override (Jody's list). Compared without regard to case. */
export const PROTECTED_REPOS: readonly string[] = ['ITMC', 'ITMCOld', 'NASDTEC', 'mars_demo']
/** Ignored directory names that are regenerated build output and never block a retirement (see `src/worktree-ignored.ts`). */
export const DISPOSABLE_IGNORED: ReadonlySet<string> = BUILD_OUTPUT_NAMES
/** The title of the terminal Orca opens to run a worktree's setup script. */
export const SETUP_TITLE = 'Setup'
/** How long a review worktree must be unchanged before it is retired, unless the setting says otherwise. */
export const DEFAULT_QUIET_MS = 24 * 3600 * 1000

export interface AgentRow {
  state: string
  live: boolean | undefined
  address?: string
  sessionId?: string
  paneKey?: string
}

/** The session asked to run cleanup-merged-worktree. A terminal handle alone can be reused. */
export interface CleanupSession {
  address: string
  sessionId: string
  paneKey?: string
}

export interface WorktreeRow {
  /** Orca's full instance id (`repoId::path`): the exact selector for removal. */
  id: string
  instanceId?: string
  path: string
  repo: string
  name: string
  /** Short branch name; empty when detached. */
  branch: string
  isMain: boolean
  isArchived: boolean
  kind: string
  agents: AgentRow[]
}

export interface TerminalRow {
  handle: string
  worktreePath: string
  title: string
  connected: boolean
  orphaned: boolean
}

export interface GitView {
  tip: string
  branch: string
  base: string | null
  /** The repository's default branch, which `base` need not be; it is never retired either. */
  defaultBranch?: string | null
  dirty: number
  untracked: number
  treeUnknown?: string
  mergedIntoBase: boolean | null
  /** Why the forge or a pull request keeps this from counting as merged. */
  mergeBlocked?: string
  /** The merged pull request into `base` whose head is the tip: a squash or rebase merge, which ancestry does not show. */
  mergedPr?: number
  aheadOfBase: number | null
  mainCheckout: boolean
  /** The tip of the base branch on origin, asked of the remote just now; null when it could not be. */
  liveBaseTip: string | null
  /** The tip of `origin/<base>` as this checkout has it. */
  baseRefTip: string | null
  /** Ignored paths, the files of a wholly ignored folder named one by one. */
  ignoredEntries: string[]
  /** The ignored paths the repository declares regenerable at this commit (`.mentat-regenerable`). */
  regenerable?: string[]
  /** Ignored folders of a branch worktree that could not be judged (another checkout, a link, too many paths, unreadable), each with why. They keep it. */
  ignoredOpaque?: string[]
  /** The branch's own log records a commit, merge or rebase of the worker's; null when the log could not say. A new, unused worktree has none. */
  hasOwnWork: boolean | null
  /** Read only for a detached HEAD. HEAD is reachable from a ref of origin (a branch or a pull request head), asked of the remote just now; null when it could not be told. */
  headOnOrigin?: boolean | null
  /** The untracked files, as git lists them (a folder with a trailing slash). Read only for a detached HEAD. */
  untrackedEntries?: string[]
  /** The newest change in the worktree (its HEAD file, an untracked or ignored file), in ms; null when it could not be read. */
  lastChangeMs?: number | null
  /** Why the untracked and ignored files cannot be moved safely (a link, a special file, a path out of the folder); null when they can. */
  moveProblem?: string | null
  /** The worktree's own git folder (`rev-parse --absolute-git-dir`): what a record is bound to, so a replaced checkout is not the one recorded. */
  gitDir?: string | null
  /** The id stored inside the worktree's git folder when it was recorded (`mentat-review-id`); it goes with the worktree, so a checkout made later has none. */
  marker?: string | null
  /** Whether HEAD's reflog holds a commit that no ref and not HEAD reaches (work done on the detached HEAD and left); null when it could not be told. */
  unpreservedWork?: boolean | null
}

/** What a launcher records when it makes a worktree for a review: the only thing that makes a detached worktree a review worktree. */
export interface ReviewRecord {
  purpose: 'review'
  repo: string
  pr: string
  /** The commit the review looked at; the record counts only while the worktree is still at it. */
  head: string
  outDir: string
  /** The worktree's git folder when it was recorded. */
  gitDir: string
  /** The id written into that git folder when it was recorded. */
  marker: string
  recordedAtMs: number
}

export interface RetireFacts {
  /** Worktrees with a command-line handoff already sent or of unknown delivery at this tip. */
  cleanupRequested?: ReadonlySet<string>
  /** The driver's pauses and owner questions, including those bound to an earlier handle. */
  sessionHolds?: HoldsRead & {
    problem?: (who: SessionIdentity, branch: string, tip: string, disconnected?: boolean) => string | null
    requested?: (folder: string, branch: string, tip: string) => boolean
    sessionlessProblem?: (folder: string) => string | null
  }
  drafts?: ReadonlySet<string>
  worktrees: WorktreeRow[]
  terminals: TerminalRow[]
  /** By worktree path: the git view, or why there is none. */
  git: Map<string, GitView | { error: string }>
  /** Terminal handles that have an open owner question or decision gate. */
  pendingAskHandles: ReadonlySet<string>
  /** False when the open asks could not be read. */
  asksRead: boolean
  /** `repo/name`, an absolute path, or a repository (a name or paused-project slug). A bare worktree name never matches. */
  holds: ReadonlySet<string>
  /** Worktrees, by `repo/name` or path only (never a repository), whose connected agents are finished by design. */
  finished: ReadonlySet<string>
  /** Protected repos the caller named on purpose. */
  allowProtected: ReadonlySet<string>
  callerPath: string
  /** Review records by the real path of the worktree they were written for. */
  reviewRecords?: ReadonlyMap<string, ReviewRecord>
  nowMs?: number
  /** How long a review worktree must have been unchanged. */
  quietMs?: number
  /** Retire only a worktree with a review record (the scheduled run); a named one is not enough. */
  reviewOnly?: boolean
  /** Where a review worktree's files are moved to. A worktree that holds it cannot be retired: the move would put them back into it. */
  queueRoot?: string
}

export interface Reason {
  code: string
  text: string
}

export interface Verdict {
  path: string
  repo: string
  name: string
  branch: string
  verdict: 'retire' | 'keep'
  reasons: Reason[]
  /** Terminals this tool may close: disconnected, orphaned, or a finished Setup shell. Empty for a keep. */
  closeTerminals: string[]
  /** The part of `closeTerminals` that is connected (a finished Setup shell): bound to the plan like the rest. */
  closeConnected: string[]
  /** Connected terminals left alone; Orca stops them with the worktree. */
  connected: string[]
  /** The skill owns the whole cleanup in this case. Mentat sends one message and removes nothing. */
  cleanup?: CleanupSession
  /** Keep this terminal as evidence through the last read. Orca removes it with the worktree. */
  disconnectedOwner?: CleanupSession
  /** How a detached worktree counts as finished review work: by its record, or because the request names it. Null for any other. */
  review: 'record' | 'named' | null
  /** Untracked and ignored paths to move out before removal (a review worktree only); empty for a keep. */
  moveEntries: string[]
  /** A direct retirement: the one session whose worktree it is, as it was found. Nothing is handed to it. */
  directSession?: CleanupSession
}

export interface Plan {
  verdicts: Verdict[]
  /** Disconnected orphaned terminals whose worktree no longer exists. */
  orphans: TerminalRow[]
}

const lower = (s: string): string => s.toLowerCase()
const keyOf = (w: WorktreeRow): string => `${w.repo}/${w.name}`
const sameFolder = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b)
const slug = (s: string): string => lower(s).replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')

/** `repo/name` or an absolute path: the only spellings that name one worktree. */
export const namesOneWorktree = (entry: string): boolean => path.isAbsolute(entry) || /^[^/]+\/[^/]+$/.test(entry)

/** Whether `entry` names this worktree exactly: `repo/name`, or its path. */
function namesWorktree(entry: string, w: WorktreeRow): boolean {
  return path.isAbsolute(entry) ? path.resolve(entry) === path.resolve(w.path) : lower(entry) === lower(keyOf(w))
}

/** Holds also take a whole repository, by its name or by the slug a paused project has. */
function holdsWorktree(entry: string, w: WorktreeRow): boolean {
  if (namesWorktree(entry, w)) return true
  // A hold must not stop matching when Orca's display name and the folder's name differ.
  if (!path.isAbsolute(entry) && lower(entry) === lower(`${w.repo}/${path.basename(w.path)}`)) return true
  return !entry.includes('/') && !path.isAbsolute(entry) && (lower(entry) === lower(w.repo) || slug(entry) === slug(w.repo))
}

/** Whether `entry` of the request matches anything at all; an entry that matches nothing is refused, never ignored. */
export const entryMatches = (kind: 'holds' | 'finished', entry: string, worktrees: readonly WorktreeRow[]): boolean =>
  worktrees.some((w) => (kind === 'holds' ? holdsWorktree(entry, w) : namesWorktree(entry, w)))

/** Any state but `done` may be a worker at work or at a prompt: blocked, working, waiting or one not known yet. */
const isLiveAgent = (a: AgentRow): boolean => a.state !== 'done'

/** The ignored paths that are not regenerable: what removal would discard, and so what is moved aside first. */
const keptIgnored = (g: GitView): string[] => (g.branch === '' ? keptNotBuildOutput(g.ignoredEntries) : keptIgnoredEntries(g.ignoredEntries, g.regenerable ?? []))

/** A detached worktree is review work when its record still fits its HEAD, or the request names it. */
export function reviewKind(facts: RetireFacts, w: WorktreeRow, g: GitView, finished: boolean): 'record' | 'named' | null {
  if (g.branch !== '' || w.branch !== '') return null
  const record = facts.reviewRecords?.get(w.path)
  if (record !== undefined && record.head === g.tip && typeof g.gitDir === 'string' && record.gitDir === g.gitDir && typeof g.marker === 'string' && g.marker !== '' && record.marker === g.marker) return 'record'
  return finished && facts.reviewOnly !== true ? 'named' : null
}

/** The files a review worktree leaves behind, which are moved out before it is removed. */
export const moveEntriesOf = (g: GitView): string[] => outermost([...(g.untrackedEntries ?? []), ...keptIgnored(g)])

/** Without an entry that lies under a folder entry, and without a repeat: moving the folder moves what is in it. Linear in the list. */
export function outermost(entries: readonly string[]): string[] {
  const bare = (e: string): string => e.replace(/\/+$/, '')
  const folders = new Set(entries.filter((e) => e.endsWith('/')).map(bare))
  const seen = new Set<string>()
  const out: string[] = []
  for (const e of entries) {
    const b = bare(e)
    if (seen.has(b)) continue
    seen.add(b)
    // Any folder above it, however deep: look at each parent once.
    let under = false
    for (let at = b.lastIndexOf('/'); at > 0 && !under; at = b.lastIndexOf('/', at - 1)) under = folders.has(b.slice(0, at))
    if (!under) out.push(e)
  }
  return out
}

/** A queue inside the worktree or its private git folder is lost with the removal, whether or not there are files to move now. */
function queueInsideReasons(facts: RetireFacts, w: WorktreeRow, g: GitView): Reason[] {
  if (facts.queueRoot === undefined) return []
  const queue = path.resolve(facts.queueRoot)
  const within = (outer: string): boolean => queue === path.resolve(outer) || queue.startsWith(path.resolve(outer) + path.sep)
  const out: Reason[] = []
  if (within(w.path)) out.push({ code: 'unmovable', text: 'the review queue lies inside this worktree' })
  // Without the private git folder the queue cannot be placed against it: the worktree is kept.
  if (typeof g.gitDir !== 'string' || g.gitDir === '') out.push({ code: 'unmovable', text: 'the private git folder of this worktree is not known' })
  else if (within(g.gitDir)) out.push({ code: 'unmovable', text: 'the review queue lies inside the private git folder of this worktree' })
  return out
}

/** Why the files to move aside cannot go to the review queue: no queue, a queue inside the worktree or its private git folder, or a path that is unsafe to move. */
function queueReasons(facts: RetireFacts, w: WorktreeRow, g: GitView): Reason[] {
  const out: Reason[] = []
  if (facts.queueRoot === undefined) out.push({ code: 'unmovable', text: 'there is no review queue to move its files to' })
  else if (path.resolve(facts.queueRoot) === path.resolve(w.path) || path.resolve(facts.queueRoot).startsWith(path.resolve(w.path) + path.sep)) out.push({ code: 'unmovable', text: 'the review queue lies inside this worktree' })
  // The private git folder goes with the worktree: a queue in it is lost with the removal, with files to move or without.
  const gitFolder = typeof g.gitDir === 'string' ? g.gitDir : ''
  if (gitFolder === '') out.push({ code: 'unmovable', text: 'the private git folder of this worktree is not known' })
  else if (facts.queueRoot !== undefined && (path.resolve(facts.queueRoot) === path.resolve(gitFolder) || path.resolve(facts.queueRoot).startsWith(path.resolve(gitFolder) + path.sep))) out.push({ code: 'unmovable', text: 'the review queue lies inside the private git folder of this worktree' })
  if (g.moveProblem) out.push({ code: 'unmovable', text: g.moveProblem })
  return out
}

/**
 * A review worktree has no branch to merge. It is done when its HEAD is on a ref of origin (so no commit is
 * only here), nothing tracked changed, it has been quiet, and what it holds besides can be moved out safely.
 */
function reviewReasons(facts: RetireFacts, w: WorktreeRow, g: GitView, record: ReviewRecord | undefined): Reason[] {
  const out: Reason[] = queueReasons(facts, w, g)
  if (g.mainCheckout) out.push({ code: 'main-checkout', text: 'git says this is the main checkout' })
  if (g.headOnOrigin === false) out.push({ code: 'not-on-origin', text: `HEAD ${g.tip.slice(0, 8)} is not on any branch or pull request head of origin` })
  else if (g.headOnOrigin !== true) out.push({ code: 'origin-unknown', text: `whether HEAD ${g.tip.slice(0, 8)} is on origin could not be told (origin did not answer, or no commit of it is known here)` })
  if (g.unpreservedWork === true) out.push({ code: 'unpreserved-work', text: 'its HEAD reflog, private refs or pseudorefs hold work that no branch, tag or HEAD reaches; removal would lose it' })
  else if (g.unpreservedWork !== false) out.push({ code: 'unpreserved-unknown', text: 'whether the worktree holds work nothing else keeps could not be told' })
  if (g.treeUnknown !== undefined) out.push({ code: 'tree-unknown', text: `whether the tree is clean is unknown: ${g.treeUnknown}` })
  if (g.dirty > 0) out.push({ code: 'dirty', text: `${g.dirty} tracked file(s) changed` })
  if (g.untracked > 0 && (g.untrackedEntries === undefined || g.untrackedEntries.length === 0)) out.push({ code: 'unmovable', text: 'untracked files could not be listed, so they cannot be moved out' })
  if (record !== undefined) {
    const quietMs = facts.quietMs ?? DEFAULT_QUIET_MS
    const last = g.lastChangeMs === undefined || g.lastChangeMs === null ? null : Math.max(g.lastChangeMs, record.recordedAtMs)
    if (last === null || facts.nowMs === undefined) out.push({ code: 'quiet-unknown', text: 'when the worktree last changed could not be read' })
    else if (facts.nowMs - last < quietMs) out.push({ code: 'not-quiet', text: `changed ${Math.round((facts.nowMs - last) / 60000)} minute(s) ago; it must be quiet for ${Math.round(quietMs / 3600000)} hour(s)` })
  }
  return out
}

function gitReasons(facts: RetireFacts, w: WorktreeRow, g: GitView, finished: boolean): Reason[] {
  const out: Reason[] = []
  if (g.mainCheckout) out.push({ code: 'main-checkout', text: 'git says this is the main checkout' })
  if (g.branch === '') out.push({ code: 'no-branch', text: 'HEAD is detached' })
  else if (isIntegrationBranch(g.branch, g.base) || g.branch === g.defaultBranch) out.push({ code: 'base-branch', text: `the branch is the base or an integration branch: ${g.branch}` })
  if (g.branch !== w.branch) out.push({ code: 'branch-mismatch', text: `Orca says branch "${w.branch}", git says "${g.branch}"` })
  if (g.liveBaseTip === null) out.push({ code: 'base-unverified', text: 'the live tip of the base branch on origin could not be read' })
  else if (g.baseRefTip !== g.liveBaseTip) out.push({ code: 'base-unverified', text: 'origin has a newer base than this checkout last fetched; fetch first' })
  if (g.mergedIntoBase !== true || g.aheadOfBase !== 0) out.push({ code: 'not-merged', text: `HEAD ${g.tip.slice(0, 8)} is not proven to be in ${g.base ?? 'the base branch'}${g.mergeBlocked ? ` (${g.mergeBlocked})` : ''}` })
  if (!finished && (g.hasOwnWork !== true || (g.liveBaseTip !== null && g.tip === g.liveBaseTip))) out.push({ code: 'no-own-work', text: 'no commit of its own is on record (or HEAD is the base tip): a new, unused worktree looks the same as a finished one; name it in finished to retire it' })
  if (g.treeUnknown !== undefined) out.push({ code: 'tree-unknown', text: `whether the tree is clean is unknown: ${g.treeUnknown}` })
  if (g.dirty > 0) out.push({ code: 'dirty', text: `${g.dirty} tracked file(s) changed` })
  if (g.untracked > 0) out.push({ code: 'untracked', text: `${g.untracked} untracked file(s)` })
  // Ignored files are no reason to keep a merged worktree: regenerable ones go with it, the rest are moved aside first.
  if (g.ignoredOpaque !== undefined && g.ignoredOpaque.length > 0) out.push({ code: 'ignored-unread', text: `ignored folders that could not be looked through: ${g.ignoredOpaque.slice(0, 3).join('; ')}` })
  if (keptIgnored(g).length > 0) out.push(...queueReasons(facts, w, g))
  else out.push(...queueInsideReasons(facts, w, g))
  return out
}

/** Only a session Orca identifies as an agent can receive the skill. A shell title is no evidence. */
function cleanupSession(facts: RetireFacts, w: WorktreeRow, tip: string, disconnected: boolean, add: (code: string, text: string) => void): CleanupSession | undefined {
  const candidates = w.agents
  if (!candidates.length) return
  const { address, sessionId, paneKey, live } = candidates[0]
  if (candidates.length !== 1 || !address || !sessionId || !/^[\w-]+$/.test(sessionId)) {
    add('cleanup-session', 'cannot identify exactly one session to run cleanup-merged-worktree')
    return
  }
  const terminals = facts.terminals.filter((t) => t.handle === address)
  const terminal = terminals.length === 1 ? terminals[0] : undefined
  const valid = address === `orca_session_id:${sessionId}`
    ? !live
    : /^term_[\w-]+$/.test(address) && terminal && (disconnected ? !terminal.connected : live && terminal.connected) && !terminal.orphaned && sameFolder(terminal.worktreePath, w.path)
  if (!valid || facts.worktrees.some((other) => other !== w && other.agents.some((a) => a.address === address || a.sessionId === sessionId))) {
    add('cleanup-session', 'the session address cannot be verified for this worktree')
    return
  }
  if (!facts.asksRead) add('asks-unread', 'open asks could not be read')
  else if (facts.pendingAskHandles.has(address)) add('open-ask', 'the cleanup session has an open ask')
  if (facts.drafts?.has(address)) add('draft', 'owner draft present or unreadable')
  if (facts.sessionHolds) {
    const identity = sessionIdentity({ kind: address.startsWith('term_') ? 'terminal' : 'chat', orcaSessionId: sessionId, paneKey, repo: w.repo }, { handle: address, worktreePath: w.path }, LOCAL_HOST)
    const problem = !identity || 'error' in facts.sessionHolds ? 'session holds could not be read'
      : holdReason(holdFact(identity, facts.sessionHolds.sources)) ?? facts.sessionHolds.problem?.(identity, w.branch, tip, disconnected)
    if (problem) add('hold', problem)
  }
  return { address, sessionId, paneKey }
}

/** The driver can attest to one finished session only. It grants none of the owner's other overrides. `direct`: the driver retires the worktree itself, with no cleanup handed to the session. */
export function judgeWorktree(facts: RetireFacts, w: WorktreeRow, finishedAddress?: string, direct = false): Verdict {
  const reasons: Reason[] = []
  const add = (code: string, text: string): void => {
    if (!reasons.some((r) => r.code === code)) reasons.push({ code, text })
  }
  if (w.isMain) add('main-checkout', 'the repository\'s main checkout')
  const caller = path.resolve(facts.callerPath)
  const here = path.resolve(w.path)
  if (facts.callerPath !== '' && (caller === here || caller.startsWith(here + path.sep))) add('caller', 'the worktree of the session that asked')
  const allowed = new Set([...facts.allowProtected].map(lower))
  if (PROTECTED_REPOS.some((p) => lower(p) === lower(w.repo)) && !allowed.has(lower(w.repo))) add('protected-repo', `${w.repo} is protected; name it explicitly to override`)
  if ([...facts.holds].some((h) => holdsWorktree(h, w))) add('hold', 'under a documented hold')
  if (w.kind !== 'git') add('not-git', `a ${w.kind}, not a git worktree`)
  if (w.isArchived) add('archived', 'already archived')
  if (facts.worktrees.some((o) => o !== w && path.resolve(o.path).startsWith(path.resolve(w.path) + path.sep))) add('contains-worktree', 'another worktree lies inside this folder; removing it would destroy that one')

  // A run that takes review records only has no owner's list: a name in `finished` changes nothing in it.
  const finished = facts.reviewOnly !== true && [...facts.finished].some((f) => namesWorktree(f, w))
  const g = facts.git.get(w.path)
  let review: 'record' | 'named' | null = null
  let reviewGit: GitView | null = null
  if (w.kind !== 'git') {
    // nothing to read: not-git already says it
  } else if (g === undefined || 'error' in g) add('git-unread', g === undefined ? 'git was not read' : `git could not be read: ${g.error}`)
  else {
    review = reviewKind(facts, w, g, finished)
    if (review === null) {
      // A fast-forward to a verified owner's commit can put the branch exactly at the base tip.
      const fastForward = !!finishedAddress && w.agents.length === 1 && w.agents[0].address === finishedAddress &&
        g.hasOwnWork === true && g.tip === g.liveBaseTip
      for (const r of gitReasons(facts, w, g, finished || fastForward)) add(r.code, r.text)
      reviewGit = g
    } else {
      // A recorded worktree the request names too is the owner's decision: no quiet time.
      const quiet = review === 'record' && !finished
      for (const r of reviewReasons(facts, w, g, quiet ? facts.reviewRecords?.get(w.path) : undefined)) add(r.code, r.text)
      reviewGit = g
    }
  }
  if (facts.reviewOnly === true && review !== 'record') add('not-review', 'this run retires only worktrees with a review record')

  const mine = facts.terminals.filter((t) => sameFolder(t.worktreePath || '/\0', w.path))
  if (w.agents.some(isLiveAgent)) add('live-agent', 'an agent that is not done (working, waiting, blocked or unknown)')
  const close: string[] = []
  const closeConnected: string[] = []
  const connected: string[] = []
  for (const t of mine) {
    if (!t.connected) {
      close.push(t.handle)
      continue
    }
    const mayClose = finished || (review === null && t.handle === finishedAddress) || (review === 'record' && t.title === SETUP_TITLE)
    if (!mayClose) add('live-agent', `connected terminal ${t.handle} (name the worktree in finished to retire it)`)
    else if (!facts.asksRead) add('asks-unread', 'open asks could not be read')
    else if (facts.pendingAskHandles.has(t.handle)) add('open-ask', `terminal ${t.handle} has an open ask`)
    // A finished Setup shell is closed here; a connected agent is only reported, and Orca stops it with the worktree.
    if (t.title === SETUP_TITLE && mayClose && !w.agents.some(isLiveAgent)) {
      close.push(t.handle)
      closeConnected.push(t.handle)
    }
    else connected.push(t.handle)
  }
  // Only the owner can explicitly retire a dead terminal. Its matching row must also prove the disconnect.
  const disconnected = finished && !mine.some((t) => t.connected) && w.agents.length === 1 &&
    w.agents[0].live === false && w.agents[0].address?.startsWith('term_') === true
  if (review === null && w.branch) {
    if (facts.sessionHolds && 'error' in facts.sessionHolds) add('hold', `session holds could not be read: ${facts.sessionHolds.error}`)
    if (!w.agents.length) {
      const problem = facts.sessionHolds?.sessionlessProblem?.(w.path)
      if (problem) add('hold', problem)
    }
    // Only an explicit, fresh plan for a now sessionless worktree can retire it after a handoff.
    if (facts.cleanupRequested?.has(w.path) && !disconnected && !direct && !(finished && !w.agents.length && !mine.some((t) => t.connected))) {
      add('cleanup-requested', 'cleanup already requested for this tip')
    }
  }
  const owner = review === null && !reasons.length && g && !('error' in g) ? cleanupSession(facts, w, g.tip, disconnected, add) : undefined
  // The driver's own retirement of a worktree whose session no longer acts: every check above and in `cleanupSession` stands, but nothing is handed to the session.
  const cleanup = disconnected || direct ? undefined : owner
  const disconnectedOwner = disconnected ? owner : undefined
  const keep = reasons.length > 0
  return { path: w.path, repo: w.repo, name: w.name, branch: w.branch, verdict: keep ? 'keep' : 'retire', reasons, closeTerminals: keep ? [] : close.filter((h) => h !== disconnectedOwner?.address), closeConnected: keep ? [] : closeConnected, connected, review, moveEntries: keep || reviewGit === null ? [] : moveEntriesOf(reviewGit), ...(!keep && cleanup ? { cleanup } : {}), ...(!keep && disconnectedOwner ? { disconnectedOwner } : {}), ...(!keep && direct && owner ? { directSession: owner } : {}) }
}

/** The folder a terminal title names when it is a workspace folder (`user@host:~/…/workspaces/<repo>/<name>`), as `<repo>/<name>`; null for any other title. */
export function titleWorkspace(title: string): string | null {
  const m = /^[^@\s]+@[^:\s]+:(?:~|\/)[^\s]*\/workspaces\/([^/\s]+)\/([^/\s]+)(?:\/[^\s]*)?$/.exec(title)
  return m ? `${m[1]}/${m[2]}` : null
}

/** Disconnected orphaned terminals whose title names a workspace folder that no worktree of Orca's is. */
export function orphanTerminals(worktrees: readonly WorktreeRow[], terminals: readonly TerminalRow[], skip: (repoAndName: string) => boolean = () => false): TerminalRow[] {
  return terminals.filter((t) => {
    if (!t.orphaned || t.connected || t.worktreePath !== '') return false
    const folder = titleWorkspace(t.title)
    return folder !== null && !skip(folder) && !worktrees.some((w) => w.path.endsWith(`/${folder}`))
  })
}

/** An orphan of a held or protected repository's folder is left alone, like its worktrees. */
export function orphanSkip(facts: Pick<RetireFacts, 'holds' | 'allowProtected'>): (repoAndName: string) => boolean {
  const allowed = new Set([...facts.allowProtected].map(lower))
  return (folder) => {
    const [repo, name] = folder.split('/')
    const stub = { repo, name, path: `/${folder}` } as WorktreeRow
    // An absolute hold names the full folder; the title shows the same folder under a home or workspaces root.
    const heldByPath = (h: string): boolean => path.isAbsolute(h) && lower(path.resolve(h).split(path.sep).join('/')).endsWith(lower(`/${folder}`))
    return [...facts.holds].some((h) => holdsWorktree(h, stub) || heldByPath(h)) || (PROTECTED_REPOS.some((p) => lower(p) === lower(repo)) && !allowed.has(lower(repo)))
  }
}

/** Judges every worktree and finds the orphaned terminals whose worktree is gone. */
export function planRetirement(facts: RetireFacts): Plan {
  // A run that takes review records only closes no terminal of anything else.
  return { verdicts: facts.worktrees.map((w) => judgeWorktree(facts, w)), orphans: facts.reviewOnly === true ? [] : orphanTerminals(facts.worktrees, facts.terminals, orphanSkip(facts)) }
}

/** What a retirement is bound to besides the verdict: the exact worktree, its branch and the commit. */
export interface PlannedIdentity {
  id: string
  instanceId?: string
  branch: string
  tip: string
}

/** A short fingerprint of what a plan would do, so that an apply acts only on the plan the owner saw. */
export function planFingerprint(plan: Plan, who: ReadonlyMap<string, PlannedIdentity>): string {
  const lines = [
    ...plan.verdicts
      .filter((v) => v.verdict === 'retire')
      .map((v) => {
        const i = who.get(v.path)
        return JSON.stringify(['retire', v.path, i?.id, i?.instanceId, i?.branch, i?.tip, [...v.closeTerminals].sort(), [...v.closeConnected].sort(), [...v.connected].sort(), v.review, [...v.moveEntries].sort(), v.cleanup, v.disconnectedOwner])
      }),
    ...plan.orphans.map((o) => `orphan ${o.handle}`)
  ].sort()
  return createHash('sha256').update(lines.join('\n')).digest('hex').slice(0, 16)
}

// ---------------------------------------------------------------------------
// Orca output
// ---------------------------------------------------------------------------

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Rows of `orca worktree ps --json` (its `result`). Throws on a shape it does not know or a list it did not get whole. */
export function parseWorktrees(raw: unknown): WorktreeRow[] {
  const list = isRecord(raw) ? raw.worktrees : undefined
  if (!Array.isArray(list)) throw new Error('worktree list has no worktrees array')
  if (isRecord(raw) && raw.truncated === true) throw new Error('the worktree list is truncated: nothing is judged on part of it')
  return list.map((w, i) => {
    if (!isRecord(w) || typeof w.path !== 'string' || w.path === '' || typeof w.worktreeId !== 'string' || w.worktreeId === '') throw new Error(`worktree ${i + 1} has no path or id`)
    if (typeof w.repo !== 'string' || w.repo === '' || typeof w.displayName !== 'string' || typeof w.branch !== 'string' || typeof w.workspaceKind !== 'string') throw new Error(`worktree ${w.path}: repository, name, branch or kind is missing`)
    if (typeof w.isArchived !== 'boolean' || typeof w.isMainWorktree !== 'boolean') throw new Error(`worktree ${w.path}: isArchived or isMainWorktree is missing`)
    if (!Array.isArray(w.agents) || w.agents.some((a) => !isRecord(a) || typeof a.state !== 'string')) throw new Error(`worktree ${w.path}: agents are missing or have no state`)
    return {
      id: w.worktreeId,
      instanceId: text(w.worktreeInstanceId) || undefined,
      path: w.path,
      repo: w.repo,
      name: w.displayName,
      branch: w.branch.replace(/^refs\/heads\//, ''),
      isMain: w.isMainWorktree,
      isArchived: w.isArchived,
      kind: w.workspaceKind,
      agents: (w.agents as Record<string, unknown>[]).map((a) => ({
        state: a.state as string, live: typeof a.hasLivePty === 'boolean' ? a.hasLivePty : undefined,
        ...(a.address != null ? { address: text(a.address) } : {}),
        ...(a.orcaSessionId != null ? { sessionId: text(a.orcaSessionId) } : {}),
        ...(text(a.paneKey).trim() ? { paneKey: text(a.paneKey) } : {})
      }))
    }
  })
}

/** Rows of `orca terminal list --json` (its `result`). Throws on a shape it does not know; a missing flag is no evidence of anything. */
export function parseTerminals(raw: unknown): TerminalRow[] {
  const list = isRecord(raw) ? raw.terminals : undefined
  if (!Array.isArray(list)) throw new Error('terminal list has no terminals array')
  if (isRecord(raw) && raw.truncated === true) throw new Error('the terminal list is truncated: nothing is judged on part of it')
  return list.map((t, i) => {
    if (!isRecord(t) || typeof t.handle !== 'string' || t.handle === '') throw new Error(`terminal ${i + 1} has no handle`)
    if (typeof t.connected !== 'boolean' || typeof t.orphaned !== 'boolean') throw new Error(`terminal ${t.handle} has no connected or orphaned flag`)
    // Only an orphan may have no worktree; for any other terminal a missing path would hide it from every check.
    if (typeof t.worktreePath !== 'string' || (t.worktreePath === '' && !t.orphaned)) throw new Error(`terminal ${t.handle} has no worktree path and is not an orphan`)
    return { handle: t.handle, worktreePath: t.worktreePath, title: text(t.title), connected: t.connected, orphaned: t.orphaned }
  })
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

function disconnectedLabel(owner: CleanupSession): string {
  const pane = owner.paneKey ? `, pane ${quoteName(cleanText(owner.paneKey), 200)}` : ''
  return `disconnected ${cleanText(owner.address)} (session ${cleanText(owner.sessionId)}${pane})`
}

export function renderPlan(plan: Plan, options: { apply: boolean }): string {
  const lines = plan.verdicts.map((v) => {
    const key = `${v.repo}/${v.name}`
    if (v.verdict === 'retire') {
      if (v.cleanup) return `SEND   ${key} (${v.branch}) — run cleanup-merged-worktree in ${v.cleanup.address}`
      const extra = [v.closeTerminals.length ? `close ${v.closeTerminals.length} terminal(s)` : '', v.connected.length ? `Orca will stop connected ${v.connected.join(', ')}` : ''].filter(Boolean)
      if (v.disconnectedOwner) extra.push(`Orca will remove ${disconnectedLabel(v.disconnectedOwner)} with the worktree`)
      if (v.moveEntries.length) extra.push(`move ${v.moveEntries.length} untracked/ignored path(s) to the review queue first`)
      return `RETIRE ${key} (${v.branch || (v.review === 'record' ? 'detached, review record' : 'detached, named')})${extra.length ? ' — ' + extra.join('; ') : ''}`
    }
    return `KEEP   ${key} — ${v.reasons.map((r) => `${r.code}: ${r.text}`).join('; ')}`
  })
  for (const o of plan.orphans) lines.push(`ORPHAN ${o.handle} — ${o.title} (its worktree is gone; closed on apply)`)
  const n = plan.verdicts.filter((v) => v.verdict === 'retire' && !v.cleanup).length
  const sends = plan.verdicts.filter((v) => v.cleanup).length
  const actions = `${n} worktree(s) to retire directly, ${sends} cleanup request(s) to send`
  lines.push(options.apply ? `Applying: ${actions}.` : `Dry run: nothing was changed. ${actions}. Run again with apply to proceed.`)
  return lines.join('\n')
}

export interface BacklogEntry {
  at: Date
  verdict: Verdict
  row: WorktreeRow
  git: GitView
  closed: string[]
  command: string
  /** Where the files of a review worktree were moved to. */
  moved?: { queueDir: string; moved: number }
}

/** One line for ~/reports/orca-backlog.md. */
export function backlogLine(e: BacklogEntry): string {
  const when = e.at.toISOString().slice(0, 16) + 'Z'
  const base = e.git.base ?? 'base'
  if (e.verdict.review !== null) {
    return (
      `- ${when} worktree-retire: RETIRED ${e.row.repo}/${e.row.name} (detached review worktree, ${e.verdict.review === 'record' ? 'by its review record' : 'named in the request'}, HEAD ${e.git.tip.slice(0, 8)} is on origin); ` +
      `no tracked changes; ${e.moved ? `${e.moved.moved} untracked or ignored path(s) moved to ${e.moved.queueDir}` : 'nothing untracked or ignored to move'}; closed terminals: ${e.closed.length ? e.closed.join(', ') : 'none'}; ` +
      `connected left to Orca: ${e.verdict.connected.length ? e.verdict.connected.join(', ') : 'none'}; ran: ${e.command}`
    )
  }
  return (
    `- ${when} worktree-retire: RETIRED ${e.row.repo}/${e.row.name} (branch ${e.row.branch}, tip ${e.git.tip.slice(0, 8)}) merged into origin/${base} ${e.git.liveBaseTip?.slice(0, 8) ?? '?'}; ` +
    `clean, nothing untracked or unpushed; closed terminals: ${e.closed.length ? e.closed.join(', ') : 'none'}; ` +
    (e.verdict.disconnectedOwner ? `left to Orca: ${disconnectedLabel(e.verdict.disconnectedOwner)}; ` : '') +
    `connected left to Orca: ${e.verdict.connected.length ? e.verdict.connected.join(', ') : 'none'}; ran: ${e.command}`
  )
}
