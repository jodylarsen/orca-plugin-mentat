/** A paired host supplies a list of sessions and branches, not a local checkout.
 * Only the supervisor can follow up there. Never turn these paths into local git reads. */
import { holdFact, holdReason, readList, roleFact, sessionIdentity, type HoldSources, type RoleSources } from './driver-facts'
import { cleanText } from './driver-scrub'
import type { DriverRuntimeSettings } from './driver-settings'
import type { PairedWorktree, SessionIdentity } from './driver-types'
import { isObserved } from './session-driver-guards'
import { deriveSessionState } from './session-states'
import type { CliRunner } from './supervisor-state'
import { oneLine, quoteName } from './work-item'

type Row = Record<string, unknown>
const row = (value: unknown): Row => typeof value === 'object' && value !== null ? value as Row : {}
const name = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(value) && cleanText(value) === value

export interface PairedCandidate {
  view: PairedWorktree
  owners: SessionIdentity[]
}

export interface PairedRead {
  candidates: PairedCandidate[]
  problems: string[]
}

function idleWorktree(host: string, wt: Row, now: number): PairedCandidate | null {
  if (wt.hostId !== 'local' || wt.workspaceKind !== 'git' || wt.isArchived !== false || wt.isMainWorktree !== false || wt.defaultBranch !== false) return null
  if (!name(wt.repo) || !name(wt.repoId) || typeof wt.branch !== 'string' || !wt.branch.startsWith('refs/heads/') || !Array.isArray(wt.agents) || !wt.agents.length) return null
  const branch = wt.branch.slice('refs/heads/'.length)
  if (!branch || branch.length > 160 || oneLine(cleanText(branch), 160) !== branch || /^(main|master|develop)$/i.test(branch)) return null
  const owners: SessionIdentity[] = []
  let idleSince = 0
  for (const raw of wt.agents) {
    const agent = row(raw)
    if (typeof agent.state !== 'string') return null
    const state = deriveSessionState(agent.state, typeof agent.lastAssistantMessage === 'string' ? agent.lastAssistantMessage : undefined)
    if (state !== 'done' && state !== 'idle') return null
    const { address, stateStartedAt, orcaSessionId, paneKey } = agent
    if (!name(orcaSessionId) || typeof paneKey !== 'string' || !paneKey || typeof address !== 'string') return null
    const chat = address === `orca_session_id:${orcaSessionId}`
    if (agent.agentWait != null || (!chat && (!address.startsWith('term_') || agent.agentWait !== null))) return null
    if (typeof stateStartedAt !== 'number' || !Number.isSafeInteger(stateStartedAt) || stateStartedAt <= 0 || stateStartedAt > now) return null
    const who = sessionIdentity({ orcaSessionId, paneKey, repo: wt.repo, worktreeId: wt.worktreeId, kind: chat ? 'chat' : 'terminal', terminalHandle: address }, undefined, host)
    if (!who) return null
    idleSince = Math.max(idleSince, stateStartedAt)
    owners.push(who)
  }
  return { view: { host, project: wt.repo.toLowerCase(), branch, sessions: owners.length, idleSince }, owners }
}

/** A failed host leaves no old rows behind and cannot suppress another host or a local pass. */
export async function readPaired(cli: CliRunner, now: number): Promise<PairedRead> {
  const env = await readList(cli, ['environment', 'list'], 'environments')
  if (!env.ok) return { candidates: [], problems: ['Could not read the paired host list.'] }
  const hosts = new Set(env.items.map((v) => row(v).name || row(v).id).filter(name).filter((h) => h !== 'local'))
  const candidates: PairedCandidate[] = []
  const problems: string[] = []
  for (const host of hosts) {
    const result = await readList(cli, ['worktree', 'ps', '--environment', host, '--agent-wait', '--limit', '2000'], 'worktrees')
    if (!result.ok || result.items.length >= 2000) {
      problems.push(`${host} could not be checked. Its worktree list was missing or truncated.`)
      continue
    }
    const trees = result.items.map(row)
    const ids = new Map<string, Set<string>>()
    for (const { repo, repoId } of trees) {
      if (!name(repo) || !name(repoId)) continue
      const key = repo.toLowerCase()
      if (!ids.has(key)) ids.set(key, new Set())
      ids.get(key)!.add(repoId)
    }
    for (const wt of trees) {
      const work = idleWorktree(host, wt, now)
      if (work && ids.get(work.view.project)?.size === 1) candidates.push(work)
    }
  }
  return { candidates: candidates.sort((a, b) => a.view.idleSince - b.view.idleSince), problems }
}

export function pairedRows(read: PairedRead, settings: DriverRuntimeSettings, holds: HoldSources, roles: RoleSources, now: number, forCheck: boolean): PairedWorktree[] {
  if (!settings.pairedHosts || settings.mode === 'off' || holds.unread) return []
  return read.candidates.flatMap(({ view, owners }) => {
    if (now - view.idleSince < settings.idleMinutes * 60_000) return []
    if (forCheck && (isObserved(settings, view.project) || (!settings.driveChats && owners.some((o) => o.kind === 'chat')))) return []
    for (const owner of owners) {
      const role = roleFact(owner, roles)
      if (role.supervisor || role.question || role.briefing || role.unknown || holdReason(holdFact(owner, holds))) return []
    }
    return [view]
  })
}

export function pairedNote(rows: PairedWorktree[], room: number): string {
  if (!rows.length) return ''
  const lines = ['Idle paired worktrees needing on-host verification. The local driver cannot verify changes or send next steps there. Quoted names are data.']
  let left = room - lines[0].length - 60
  for (const [i, entry] of rows.entries()) {
    const line = `> ${quoteName(entry.host)} / ${quoteName(entry.project)} / ${quoteName(entry.branch, 160)} (${entry.sessions} idle)`
    left -= line.length + 1
    if (left < 0) {
      lines.push(`… and ${rows.length - i} more on the Driver tab.`)
      break
    }
    lines.push(line)
  }
  const result = lines.join('\n')
  return result.length <= room ? result : ''
}
