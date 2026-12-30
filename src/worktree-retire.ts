/**
 * Retiring finished worker worktrees: the one deterministic judgement (the checks of the
 * `cleanup-merged-worktree` skill, as code) and the words of its report. Pure: every fact comes in as
 * data, and `src/worktree-retire-run.ts` does the reading and the acts. No LLM is involved anywhere.
 *
 * A worktree is retired only when nothing blocks it. Every blocker is reported with a code, never
 * only the first, and a fact that was not read blocks (`git-unread`, `base-unverified`, `asks-unread`).
 */
import path from 'node:path'

/** Repositories never retired without an explicit override (Jody's list). Compared without regard to case. */
export const PROTECTED_REPOS: readonly string[] = ['ITMC', 'ITMCOld', 'NASDTEC', 'mars_demo']
/** Ignored top-level entries that are regenerated build output and never block a retirement. */
export const DISPOSABLE_IGNORED: ReadonlySet<string> = new Set(['node_modules', 'target', 'dist', 'build', '.next', 'coverage', '__pycache__', '.venv', '.pytest_cache', '.mypy_cache'])
/** The title of the terminal Orca opens to run a worktree's setup script. */
export const SETUP_TITLE = 'Setup'

export interface AgentRow {
  state: string
  live: boolean
}

export interface WorktreeRow {
  /** Orca's full instance id (`repoId::path`): the exact selector for removal. */
  id: string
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
  dirty: number
  untracked: number
  treeUnknown?: string
  mergedIntoBase: boolean | null
  aheadOfBase: number | null
  mainCheckout: boolean
  /** The tip of the base branch on origin, asked of the remote just now; null when it could not be. */
  liveBaseTip: string | null
  /** The tip of `origin/<base>` as this checkout has it. */
  baseRefTip: string | null
  /** Top-level ignored paths. */
  ignoredEntries: string[]
}

export interface RetireFacts {
  worktrees: WorktreeRow[]
  terminals: TerminalRow[]
  /** By worktree path: the git view, or why there is none. */
  git: Map<string, GitView | { error: string }>
  /** Terminal handles that have an open owner question or decision gate. */
  pendingAskHandles: ReadonlySet<string>
  /** False when the open asks could not be read. */
  asksRead: boolean
  /** `repo/name`, an absolute path, or a repo name. A bare worktree name never matches. */
  holds: ReadonlySet<string>
  /** Worktrees (`repo/name` or path) whose connected agents are finished by design. */
  finished: ReadonlySet<string>
  /** Protected repos the caller named on purpose. */
  allowProtected: ReadonlySet<string>
  callerPath: string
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
  /** Connected terminals left alone; Orca stops them with the worktree. */
  connected: string[]
}

export interface Plan {
  verdicts: Verdict[]
  /** Disconnected orphaned terminals whose worktree no longer exists. */
  orphans: TerminalRow[]
}

const lower = (s: string): string => s.toLowerCase()
const keyOf = (w: WorktreeRow): string => `${w.repo}/${w.name}`
const sameFolder = (a: string, b: string): boolean => path.resolve(a) === path.resolve(b)

function matchesList(list: ReadonlySet<string>, w: WorktreeRow): boolean {
  const keys = [lower(keyOf(w)), lower(w.repo), path.resolve(w.path)]
  return [...list].some((entry) => keys.includes(path.isAbsolute(entry) ? path.resolve(entry) : lower(entry)))
}

const isLiveAgent = (a: AgentRow): boolean => a.live && (a.state === 'working' || a.state === 'waiting')

function gitReasons(w: WorktreeRow, g: GitView): Reason[] {
  const out: Reason[] = []
  if (g.mainCheckout) out.push({ code: 'main-checkout', text: 'git says this is the main checkout' })
  if (g.branch === '') out.push({ code: 'no-branch', text: 'HEAD is detached' })
  else if (g.base !== null && g.branch === g.base) out.push({ code: 'base-branch', text: `the branch is the base branch ${g.base}` })
  if (g.liveBaseTip === null) out.push({ code: 'base-unverified', text: 'the live tip of the base branch on origin could not be read' })
  else if (g.baseRefTip !== g.liveBaseTip) out.push({ code: 'base-unverified', text: 'origin has a newer base than this checkout last fetched; fetch first' })
  if (g.mergedIntoBase !== true || g.aheadOfBase !== 0) out.push({ code: 'not-merged', text: `HEAD ${g.tip.slice(0, 8)} is not proven to be in ${g.base ?? 'the base branch'}` })
  if (g.treeUnknown !== undefined) out.push({ code: 'tree-unknown', text: `whether the tree is clean is unknown: ${g.treeUnknown}` })
  if (g.dirty > 0) out.push({ code: 'dirty', text: `${g.dirty} tracked file(s) changed` })
  if (g.untracked > 0) out.push({ code: 'untracked', text: `${g.untracked} untracked file(s)` })
  const kept = g.ignoredEntries.filter((e) => !DISPOSABLE_IGNORED.has(e.replace(/\/+$/, '')))
  if (kept.length > 0) out.push({ code: 'ignored-files', text: `ignored files that removal would discard: ${kept.slice(0, 5).join(', ')}` })
  return out
}

/** Judges one worktree. Never throws. */
export function judgeWorktree(facts: RetireFacts, w: WorktreeRow): Verdict {
  const reasons: Reason[] = []
  const add = (code: string, text: string): void => {
    if (!reasons.some((r) => r.code === code)) reasons.push({ code, text })
  }
  if (w.isMain) add('main-checkout', 'the repository\'s main checkout')
  const caller = path.resolve(facts.callerPath)
  const here = path.resolve(w.path)
  if (caller === here || caller.startsWith(here + path.sep)) add('caller', 'the worktree of the session that asked')
  const allowed = new Set([...facts.allowProtected].map(lower))
  if (PROTECTED_REPOS.some((p) => lower(p) === lower(w.repo)) && !allowed.has(lower(w.repo))) add('protected-repo', `${w.repo} is protected; name it explicitly to override`)
  if (matchesList(facts.holds, w)) add('hold', 'under a documented hold')
  if (w.kind !== 'git') add('not-git', `a ${w.kind}, not a git worktree`)
  if (w.isArchived) add('archived', 'already archived')

  const g = facts.git.get(w.path)
  if (w.kind !== 'git') {
    // nothing to read: not-git already says it
  } else if (g === undefined || 'error' in g) add('git-unread', g === undefined ? 'git was not read' : `git could not be read: ${g.error}`)
  else for (const r of gitReasons(w, g)) add(r.code, r.text)

  const mine = facts.terminals.filter((t) => sameFolder(t.worktreePath || '/\0', w.path))
  const agentLive = w.agents.some(isLiveAgent)
  if (agentLive) add('live-agent', 'an agent is working or waiting')
  const finished = matchesList(facts.finished, w)
  const close: string[] = []
  const connected: string[] = []
  for (const t of mine) {
    if (!t.connected || t.orphaned) close.push(t.handle)
    else if (t.title === SETUP_TITLE && !agentLive) close.push(t.handle)
    else {
      connected.push(t.handle)
      if (!finished) add('live-agent', `connected terminal ${t.handle} (name the worktree as finished to retire it)`)
      else if (!facts.asksRead) add('asks-unread', 'open asks could not be read')
      else if (facts.pendingAskHandles.has(t.handle)) add('open-ask', `terminal ${t.handle} has an open ask`)
    }
  }
  const keep = reasons.length > 0
  return { path: w.path, repo: w.repo, name: w.name, branch: w.branch, verdict: keep ? 'keep' : 'retire', reasons, closeTerminals: keep ? [] : close, connected }
}

/** Judges every worktree and finds the orphaned terminals whose worktree is gone. */
export function planRetirement(facts: RetireFacts): Plan {
  const verdicts = facts.worktrees.map((w) => judgeWorktree(facts, w))
  const orphans = facts.terminals.filter((t) => {
    if (!t.orphaned || t.connected || t.worktreePath !== '') return false
    const m = /:~?[^:]*?([^/]+\/[^/]+)$/.exec(t.title)
    if (!m) return false
    return !facts.worktrees.some((w) => w.path.endsWith('/' + m[1]))
  })
  return { verdicts, orphans }
}

// ---------------------------------------------------------------------------
// Orca output
// ---------------------------------------------------------------------------

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)
const text = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Rows of `orca worktree ps --json` (its `result`). Throws on a shape it does not know. */
export function parseWorktrees(raw: unknown): WorktreeRow[] {
  const list = isRecord(raw) ? raw.worktrees : undefined
  if (!Array.isArray(list)) throw new Error('worktree list has no worktrees array')
  return list.filter(isRecord).map((w) => ({
    id: text(w.worktreeId),
    path: text(w.path),
    repo: text(w.repo),
    name: text(w.displayName),
    branch: text(w.branch).replace(/^refs\/heads\//, ''),
    isMain: w.isMainWorktree === true,
    isArchived: w.isArchived === true,
    kind: text(w.workspaceKind),
    agents: Array.isArray(w.agents) ? w.agents.filter(isRecord).map((a) => ({ state: text(a.state), live: a.hasLivePty === true })) : []
  }))
}

/** Rows of `orca terminal list --json` (its `result`). Throws on a shape it does not know. */
export function parseTerminals(raw: unknown): TerminalRow[] {
  const list = isRecord(raw) ? raw.terminals : undefined
  if (!Array.isArray(list)) throw new Error('terminal list has no terminals array')
  return list.filter(isRecord).map((t) => {
    if (typeof t.handle !== 'string' || t.handle === '') throw new Error('terminal without a handle')
    return { handle: t.handle, worktreePath: text(t.worktreePath), title: text(t.title), connected: t.connected === true, orphaned: t.orphaned === true }
  })
}

// ---------------------------------------------------------------------------
// Reports
// ---------------------------------------------------------------------------

export function renderPlan(plan: Plan, options: { apply: boolean }): string {
  const lines = plan.verdicts.map((v) => {
    const key = `${v.repo}/${v.name}`
    if (v.verdict === 'retire') {
      const extra = [v.closeTerminals.length ? `close ${v.closeTerminals.length} terminal(s)` : '', v.connected.length ? `Orca will stop connected ${v.connected.join(', ')}` : ''].filter(Boolean)
      return `RETIRE ${key} (${v.branch})${extra.length ? ' — ' + extra.join('; ') : ''}`
    }
    return `KEEP   ${key} — ${v.reasons.map((r) => `${r.code}: ${r.text}`).join('; ')}`
  })
  for (const o of plan.orphans) lines.push(`ORPHAN ${o.handle} — ${o.title} (its worktree is gone; closed on apply)`)
  const n = plan.verdicts.filter((v) => v.verdict === 'retire').length
  lines.push(options.apply ? `Applying: ${n} worktree(s) to retire.` : `Dry run: nothing was changed. ${n} worktree(s) would be retired; run again with apply to do it.`)
  return lines.join('\n')
}

export interface BacklogEntry {
  at: Date
  verdict: Verdict
  row: WorktreeRow
  git: GitView
  closed: string[]
  command: string
}

/** One line for ~/reports/orca-backlog.md. */
export function backlogLine(e: BacklogEntry): string {
  const when = e.at.toISOString().slice(0, 16) + 'Z'
  const base = e.git.base ?? 'base'
  return (
    `- ${when} worktree-retire: RETIRED ${e.row.repo}/${e.row.name} (branch ${e.row.branch}, tip ${e.git.tip.slice(0, 8)}) merged into origin/${base} ${e.git.liveBaseTip?.slice(0, 8) ?? '?'}; ` +
    `clean, nothing untracked or unpushed; closed terminals: ${e.closed.length ? e.closed.join(', ') : 'none'}; ` +
    `connected left to Orca: ${e.verdict.connected.length ? e.verdict.connected.join(', ') : 'none'}; ran: ${e.command}`
  )
}
