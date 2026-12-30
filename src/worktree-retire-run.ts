/**
 * One run of the worktree retirement tool: read the facts (Orca's lists, git, the open asks, the
 * holds), judge with `src/worktree-retire.ts`, and only with `apply` act. All outside effects are in
 * `RetireDeps`, so tests run with fixtures. The acts are exactly three kinds of command and nothing
 * else: `orca terminal close --terminal <handle>`, `orca worktree rm --worktree id:<id> --delete-branch`
 * (never `--force`) and one appended line in the backlog.
 */
import path from 'node:path'
import type { GitRunner } from './driver-git'
import type { CliRunner } from './supervisor-state'
import {
  backlogLine,
  judgeWorktree,
  parseTerminals,
  parseWorktrees,
  planRetirement,
  renderPlan,
  type GitView,
  type Plan,
  type RetireFacts,
  type TerminalRow,
  type WorktreeRow
} from './worktree-retire'

export interface RetireRequest {
  callerPath: string
  apply: boolean
  finished: string[]
  holds: string[]
  allowProtected: string[]
}

export interface RetireDeps {
  cli: CliRunner
  git: GitRunner
  /** Reads one worktree's git facts; the real one is in `src/worktree-retire-git.ts`. */
  gitView: (git: GitRunner, worktreePath: string) => Promise<GitView | { error: string }>
  /** The holds stored on this machine (`repo/name` entries and paused projects). Throws when unreadable. */
  readHolds: () => string[]
  /** Appends one line to the backlog file. */
  appendBacklog: (line: string) => void
  now: () => Date
}

export interface Applied {
  worktree: string
  ok: boolean
  closed: string[]
  error?: string
}

export interface RetireOutcome {
  apply: boolean
  report: string
  plan: Plan
  applied: Applied[]
}

const REQUEST_KEYS = ['callerPath', 'apply', 'finished', 'holds', 'allowProtected']
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x)

function stringList(value: unknown, key: string): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== 'string' || v === '' || v.length > 500)) throw new Error(`${key} must be a list of at most 200 non-empty strings`)
  return value as string[]
}

/** Checks what the command line sent. Throws with the reason; there is no argument that forces anything. */
export function checkRequest(input: unknown): RetireRequest {
  if (!isRecord(input)) throw new Error('the request must be an object')
  const extra = Object.keys(input).find((k) => !REQUEST_KEYS.includes(k))
  if (extra !== undefined) throw new Error(`no argument ${JSON.stringify(extra.slice(0, 40))}; it takes ${REQUEST_KEYS.join(', ')}`)
  const { callerPath, apply } = input
  if (typeof callerPath !== 'string' || callerPath === '') throw new Error('callerPath is required: the absolute path of your own worktree, which is never retired')
  if (!path.isAbsolute(callerPath)) throw new Error('callerPath must be absolute')
  if (apply !== undefined && typeof apply !== 'boolean') throw new Error('apply must be true or false')
  return { callerPath, apply: apply === true, finished: stringList(input.finished, 'finished'), holds: stringList(input.holds, 'holds'), allowProtected: stringList(input.allowProtected, 'allowProtected') }
}

/** Handles named in any open owner question; over-matching only keeps more worktrees. */
function pendingHandles(inbox: unknown, known: readonly TerminalRow[]): Set<string> {
  const text = JSON.stringify(inbox)
  return new Set(known.map((t) => t.handle).filter((h) => text.includes(h)))
}

async function readAsks(deps: RetireDeps, terminals: readonly TerminalRow[]): Promise<{ read: boolean; handles: Set<string> }> {
  try {
    const inbox = await deps.cli(['orchestration', 'inbox', '--pending-questions', '--limit', '500'])
    return { read: true, handles: pendingHandles(inbox, terminals) }
  } catch {
    return { read: false, handles: new Set() }
  }
}

function readHolds(deps: RetireDeps, request: RetireRequest): string[] {
  // A stored hold list that cannot be read is no list: nothing may be retired.
  return [...deps.readHolds(), ...request.holds]
}

/** Reads every fact; `only` limits the git reads to one worktree (the re-read before an act). Throws when Orca's lists cannot be read. */
async function collect(deps: RetireDeps, request: RetireRequest, only?: string): Promise<RetireFacts> {
  const worktrees = parseWorktrees(await deps.cli(['worktree', 'ps', '--limit', '2000']))
  const terminals = parseTerminals(await deps.cli(['terminal', 'list', '--limit', '2000']))
  const asks = await readAsks(deps, terminals)
  const git = new Map<string, GitView | { error: string }>()
  const wanted = worktrees.filter((w) => w.kind === 'git' && (only === undefined || w.path === only))
  const views = await Promise.all(wanted.map(async (w) => [w.path, await deps.gitView(deps.git, w.path).catch((e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }))] as const))
  for (const [p, v] of views) git.set(p, v)
  return {
    worktrees,
    terminals,
    git,
    pendingAskHandles: asks.handles,
    asksRead: asks.read,
    holds: new Set(readHolds(deps, request)),
    finished: new Set(request.finished),
    allowProtected: new Set(request.allowProtected),
    callerPath: request.callerPath
  }
}

const rmCommand = (row: WorktreeRow): string[] => ['worktree', 'rm', '--worktree', `id:${row.id}`, '--delete-branch']

async function retireOne(deps: RetireDeps, request: RetireRequest, planned: { row: WorktreeRow; tip: string }): Promise<Applied> {
  const label = planned.row.path
  try {
    // Read again, right before acting: the plan may be minutes old.
    const facts = await collect(deps, request, planned.row.path)
    const row = facts.worktrees.find((w) => w.path === planned.row.path)
    const view = facts.git.get(planned.row.path)
    if (!row || !view || 'error' in view) return { worktree: label, ok: false, closed: [], error: 'changed since the plan: the worktree or its git state could not be read again' }
    const verdict = judgeWorktree(facts, row)
    if (verdict.verdict !== 'retire' || view.tip !== planned.tip) {
      return { worktree: label, ok: false, closed: [], error: `changed since the plan: ${verdict.verdict === 'retire' ? 'the tip moved' : verdict.reasons.map((r) => r.code).join(', ')}` }
    }
    const closed: string[] = []
    for (const handle of verdict.closeTerminals) {
      await deps.cli(['terminal', 'close', '--terminal', handle])
      closed.push(handle)
    }
    await deps.cli(rmCommand(row))
    deps.appendBacklog(backlogLine({ at: deps.now(), verdict, row, git: view, closed, command: `orca ${rmCommand(row).join(' ')}` }))
    return { worktree: label, ok: true, closed }
  } catch (err: unknown) {
    return { worktree: label, ok: false, closed: [], error: err instanceof Error ? err.message : String(err) }
  }
}

/** Plans, and with `request.apply` retires. Throws only when the facts could not be read at all. */
export async function runRetirement(deps: RetireDeps, request: RetireRequest): Promise<RetireOutcome> {
  const facts = await collect(deps, request)
  const plan = planRetirement(facts)
  const applied: Applied[] = []
  if (request.apply) {
    for (const v of plan.verdicts) {
      if (v.verdict !== 'retire') continue
      const row = facts.worktrees.find((w) => w.path === v.path)!
      const view = facts.git.get(v.path)
      applied.push(await retireOne(deps, request, { row, tip: view && !('error' in view) ? view.tip : '' }))
    }
    for (const o of plan.orphans) {
      try {
        await deps.cli(['terminal', 'close', '--terminal', o.handle])
        applied.push({ worktree: `orphan ${o.handle}`, ok: true, closed: [o.handle] })
      } catch (err: unknown) {
        applied.push({ worktree: `orphan ${o.handle}`, ok: false, closed: [], error: err instanceof Error ? err.message : String(err) })
      }
    }
  }
  const results = applied.map((a) => `${a.ok ? 'DONE  ' : 'FAILED'} ${a.worktree}${a.error ? ` — ${a.error}` : ''}`)
  return { apply: request.apply, plan, applied, report: [renderPlan(plan, { apply: request.apply }), ...results].join('\n') }
}
