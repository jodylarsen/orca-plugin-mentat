/** Counts for the Agents tab only. Never create a worker, a terminal or a coverage row here. */
import { normalizeAgentState } from './session-states'
import type { MindMapNode } from './protocol'

type Row = Record<string, unknown>
const rows = (value: unknown): Row[] => Array.isArray(value) ? value.filter((r) => r && typeof r === 'object') : []
const named = (id: unknown): id is string => typeof id === 'string' && id.trim().length > 0

/** New hosts publish child work (including non-agents). The legacy roster may describe the very same children. */
function runningChildren(row: Row): number | undefined {
  if (row.subagentObservation !== 'live') return undefined
  const current = row.children !== undefined
  const children = current ? row.children : row.subagents
  if (!Array.isArray(children)) return undefined
  const ids = new Set<string>()
  for (const child of children) {
    if (!child || typeof child !== 'object') return undefined
    if (child.kind === 'command' || child.membership === 'settled') continue
    if ((current || child.kind !== undefined) && child.kind !== 'agent') return undefined
    if ((current || child.membership !== undefined) && child.membership !== 'live') return undefined
    if (!named(child.id) || !named(child.state)) return undefined
    const state = normalizeAgentState(child.state)
    if (state === 'unknown') return undefined
    if (state === 'working') ids.add(child.id)
  }
  return ids.size
}

/** Join within one host. A recycled pane, a repeated session or an incomplete list cannot establish a roster. */
export function subagentsBySession(agents: readonly unknown[], report: unknown) {
  const counts = new Map<string, number>()
  if (!report || typeof report !== 'object' || !('worktrees' in report) || !Array.isArray(report.worktrees) || ('truncated' in report && report.truncated)) {
    return { counts, incomplete: true }
  }
  const panes = new Map<string, unknown>()
  // Ordinary sessions do not advertise a roster. A folded working state or an
  // advertised observation does require a verifiable match, including zero.
  const expected = new Set<unknown>()
  const unknownLead = new Set<string>()
  const unidentifiedPanes = new Set<string>()
  let missingBothIds = false
  let incomplete = false
  for (const { orcaSessionId: id, paneKey, state, mainAgentState } of rows(agents)) {
    const working = named(state) && normalizeAgentState(state) === 'working'
    if (!named(id)) {
      if (working) {
        if (mainAgentState !== undefined && (!named(mainAgentState) || normalizeAgentState(mainAgentState) !== 'working')) incomplete = true
        if (named(paneKey)) unidentifiedPanes.add(paneKey)
        else missingBothIds = true
      }
      continue
    }
    if (working) {
      const lead = normalizeAgentState(named(mainAgentState) ? mainAgentState : undefined)
      if (lead !== 'working' && mainAgentState !== undefined) expected.add(id)
      if (lead === 'unknown') unknownLead.add(id)
    }
    panes.set(id, panes.has(id) ? undefined : paneKey)
  }
  const seen = new Set<string>()
  for (const tree of report.worktrees) {
    if (!tree || !Array.isArray(tree.agents)) {
      incomplete = true
      continue
    }
    for (const row of tree.agents) {
      if (!row || typeof row !== 'object') {
        incomplete = true
        continue
      }
      const id = row.orcaSessionId
      const advertised = row.subagentObservation !== undefined || row.children !== undefined || row.subagents !== undefined
      if (!named(id)) {
        if (advertised) incomplete = true
        continue
      }
      // The roster can include sessions that closed between the two reads.
      if (!panes.has(id)) {
        const possibleMatch = missingBothIds || (named(row.paneKey) ? unidentifiedPanes.has(row.paneKey) : unidentifiedPanes.size > 0)
        if (advertised && possibleMatch) incomplete = true
        continue
      }
      if (advertised) expected.add(id)
      if (seen.has(id)) {
        counts.delete(id)
        continue
      }
      seen.add(id)
      if (!named(row.paneKey) || panes.get(id) !== row.paneKey) continue
      const count = runningChildren(row)
      // A working aggregate may represent only a child. Without a parent state, keep the
      // original session count and warn, including when the observed roster just emptied.
      if (count !== undefined && !unknownLead.has(id)) counts.set(id, count)
    }
  }
  return { counts, incomplete: incomplete || [...expected].some(id => !named(id) || !counts.has(id)) }
}

/** Orca folds child activity into the session state. Count an idle lead only once, in the idle column. */
export function agentCounts(nodes: readonly MindMapNode[]) {
  let working = 0
  let idle = 0
  let waiting = 0
  let errors = 0
  let runningSubagents = 0
  for (const n of nodes) {
    runningSubagents += n.runningSubagents ?? 0
    const state = n.leadState ?? n.state
    if (state === 'idle' || state === 'done') idle++
    else if (state === 'working') working++
    else if (state === 'waiting') waiting++
    else if (state === 'error') errors++
  }
  return { totalAgents: nodes.length + runningSubagents, working: working + runningSubagents, idle, waiting, errors, runningSubagents }
}

/** Counts of the agents of one host. */
export interface HostAgentCounts extends ReturnType<typeof agentCounts> {
  host: string
}

const LOCAL_HOST_NAME = 'local'

/** `agentCounts` for each host, this machine first and then the paired hosts in the order they were first seen. A node without a host is this machine's. */
export function agentCountsByHost(nodes: readonly MindMapNode[]): HostAgentCounts[] {
  const groups = new Map<string, MindMapNode[]>()
  for (const n of nodes) {
    const host = n.host || LOCAL_HOST_NAME
    const group = groups.get(host)
    if (group) group.push(n)
    else groups.set(host, [n])
  }
  const hosts = [...groups.keys()].sort((a, b) => Number(b === LOCAL_HOST_NAME) - Number(a === LOCAL_HOST_NAME))
  return hosts.map((host) => ({ host, ...agentCounts(groups.get(host) ?? []) }))
}

/** What the summary carries for each host: nothing unless an agent of a paired host is listed, so a machine with no paired host shows the totals only. */
export function hostCountsForSummary(nodes: readonly MindMapNode[]): HostAgentCounts[] {
  return nodes.some((n) => n.host && n.host !== LOCAL_HOST_NAME) ? agentCountsByHost(nodes) : []
}

/** Project nodes are counted before the map groups workers under coordinators in other projects. */
export function includeSubagents(project: MindMapNode, nodes: Record<string, MindMapNode>, prefix: string): void {
  const sessions = project.childrenIds.map((id) => nodes[id])
  if (!sessions.some(n => n.runningSubagents || n.leadState)) return
  const stats = agentCounts(sessions)
  const blocked = sessions.filter(n => (n.leadState ?? n.state) === 'blocked').length
  project.metrics = { ...project.metrics, workingChildren: stats.working, waitingChildren: stats.waiting + blocked, doneChildren: stats.idle, totalChildren: stats.totalAgents }
  if (!stats.runningSubagents) return
  project.runningSubagents = stats.runningSubagents
  project.subtitle = prefix + stats.totalAgents + ' agents · ' + subagentLabel(stats.runningSubagents)
}

export const subagentLabel = (count: number): string => count + (count === 1 ? ' subagent' : ' subagents')
