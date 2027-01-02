import { includeSubagents, subagentLabel, subagentsBySession } from './subagent-counts'
import { pairedHost } from './agent-pause'
import type {
  AgentState,
  CoverageRow,
  MindMapNode,
  OrchestrationMessageSummary,
  PluginSettings,
  ProjectBriefingStatus,
  RelationshipEdge,
  UnmappedAgent
} from './protocol'
import {
  coordinatorLinks,
  FOLDER_AGENTS_LABEL,
  HIDDEN_FOLDER_AGENTS_LABEL,
  LIST_EXTRA_PAGES,
  readPages,
  RUN_LIST_ARGS,
  WORKER_LIST_ARGS,
  workerHandle,
  type CoordinatorLinks
} from './coordinator-links'
import { deriveSessionState, isExplicitAgentBlocker, normalizeAgentState } from './session-states'
import { parseSupervisorTarget, supervisorTargetProjects, type SupervisorTargetProject } from './supervisor-target'
import { defaultCliRunner, mergeExcludedProjects, type CliRunner } from './supervisor-state'

const TERMINAL_LIST_LIMIT = '2000'

// Kept as exports of this module for its existing importers; the definition lives in session-states.
export { isExplicitAgentBlocker, normalizeAgentState }

function safeArray(val: any): any[] {
  return Array.isArray(val) ? val : []
}

function capText(val: unknown, max = 300): string | undefined {
  if (typeof val !== 'string' || !val) return undefined
  return val.length <= max ? val : val.slice(0, max - 1) + '…'
}

/** Whether a row of `orca repo list` is hidden from the sidebar: Orca sets `hiddenAt` (epoch ms) on it. */
function isRepoHidden(repo: any): boolean {
  return typeof repo?.hiddenAt === 'number' && repo.hiddenAt > 0
}

const RECENT_WINDOW_MS = 30 * 60 * 1000

type EdgeUnit = 'gate' | 'completed' | 'pending_dispatch' | 'recent_dispatch'

function parseHandle(raw: string, defaultHost: string): { handle: string; host: string } {
  const match = /^(\S+)\s+on\s+(\S+)$/.exec(raw.trim())
  return match ? { handle: match[1], host: match[2] } : { handle: raw, host: defaultHost }
}

// Which relationship edge (if any) a message contributes to
function edgeUnit(msgType: string, m: any, isRecent: boolean): EdgeUnit | null {
  if (msgType === 'decision_gate') return 'gate'
  if (msgType === 'worker_done') return isRecent ? 'completed' : null
  if (msgType !== 'dispatch') return null
  const delivered = Boolean(m.delivered_at) || m.read === 1 || m.handled === true
  if (!delivered) return 'pending_dispatch'
  return isRecent ? 'recent_dispatch' : null
}

function edgeLabel(unit: EdgeUnit, count: number): string {
  const plural = count > 1
  if (unit === 'gate') return `${count} decision gate${plural ? 's' : ''}`
  if (unit === 'completed') return `${count} task${plural ? 's' : ''} completed`
  if (unit === 'recent_dispatch') return `${count} recent dispatch${plural ? 'es' : ''}`
  return `${count} unreceived dispatch${plural ? 'es' : ''}`
}

function addEdge(
  agg: Map<string, RelationshipEdge>,
  fromId: string,
  toId: string,
  unit: EdgeUnit,
  at: number,
  subject: string,
  isRecent: boolean
): void {
  const kind: RelationshipEdge['kind'] = unit === 'gate' ? 'gate' : 'dispatch'
  const key = `${fromId}->${toId}:${kind}:${unit}`
  const existing = agg.get(key)
  if (!existing) {
    agg.set(key, {
      id: `rel:${key}`,
      fromId,
      toId,
      kind,
      label: edgeLabel(unit, 1),
      count: 1,
      active: isRecent,
      lastAt: at,
      subject
    })
    return
  }
  existing.count += 1
  existing.active = existing.active || isRecent
  if (at > (existing.lastAt || 0)) {
    existing.lastAt = at
    existing.subject = subject
  }
  existing.label = edgeLabel(unit, existing.count)
}

const LINKED_WORKTREE_RE = /\/\.?worktrees?\//

function worktreePathOf(a: any, term: any): string | undefined {
  if (typeof term?.worktreePath === 'string' && term.worktreePath) return term.worktreePath
  const wtId = String(a?.worktreeId || '')
  const idx = wtId.indexOf('::')
  const tail = idx >= 0 ? wtId.slice(idx + 2) : ''
  return tail.startsWith('/') ? tail : undefined
}

// Prefer a main checkout over a linked worktree when picking a project's path
function pickProjectPath(paths: Array<string | undefined>): string | undefined {
  const known = paths.filter((p): p is string => Boolean(p))
  return known.find((p) => !LINKED_WORKTREE_RE.test(p)) || known[0]
}

export interface CollectedOrcaData {
  hosts: string[]
  nodes: Record<string, MindMapNode>
  rootId: string
  relationships: RelationshipEdge[]
  unlinkedMessageCount: number
  messages: OrchestrationMessageSummary[]
  coverage: CoverageRow[]
  unmappedAgents: UnmappedAgent[]
  ignoredFolderAgents: number
  /** The handles, node IDs and session IDs of every listed session, shown in the tree or not; null when a list is missing or incomplete. */
  listedSessions: ReadonlySet<string> | null
  /** Whose workers there are; null when Orca did not say. */
  coordinators: CoordinatorLinks | null
  terminalConnected: boolean
  terminalWritable: boolean
  supervisorHandle: string
  supervisorAgentState: string
  discoveredSupervisorTerminal?: string
  /** Every local project with its connected sessions, for the supervisor session picker. */
  supervisorTargets: SupervisorTargetProject[]
  activeSupervisors: string[]
  automationEnabled: boolean
  automationLastRunAt: number | null
  missingSubagentHosts: string[]
  errors: string[]
}

const GATE_RUN_LIMIT = 5
/** How long a `gate-list --from <handle>` that Orca fenced is not tried again for that handle. */
export const GATE_FROM_FENCED_TTL_MS = 10 * 60_000
const FINISHED_RUN_RE = /^(?:completed?|done|failed|cancell?ed|closed|aborted)$/i
const fencedGateFrom = new Map<string, number>()

/** Tests only: forget which handles were fenced. */
export function resetGateFromCache(): void {
  fencedGateFrom.clear()
}

export async function collectOrcaMindMap(
  settings: PluginSettings,
  briefings: ProjectBriefingStatus[],
  completedCycle: number,
  cli: CliRunner = defaultCliRunner
): Promise<CollectedOrcaData> {
  const errors: string[] = []
  const excluded = mergeExcludedProjects(settings.excludedProjects)

  /** Like tryCall, but returns the failure to the caller instead of recording it. */
  const tryCallOrError = async (args: string[], label: string): Promise<{ res: any | null; error?: string }> => {
    try {
      const res = await cli(args, { timeoutMs: 15000 })
      if (res && res.truncated) {
        errors.push(`${label} snapshot was truncated`)
      }
      return { res }
    } catch (err: any) {
      return { res: null, error: `${label}: ${err?.message || err}` }
    }
  }
  const tryCall = async (args: string[], label: string): Promise<any | null> => {
    const { res, error } = await tryCallOrError(args, label)
    if (error) errors.push(error)
    return res
  }

  const hosts = ['local']
  const holdHosts = new Map<string, string>()
  // Whether every host that could hold a copy of a project was read. A project is called hidden
  // only then: a host whose list failed may hold a copy that is still shown in its sidebar.
  let projectCopiesComplete = true
  if (settings.includePairedHosts) {
    const envRes = await tryCall(['environment', 'list'], 'environment list')
    if (!Array.isArray(envRes?.environments)) projectCopiesComplete = false
    for (const env of safeArray(envRes?.environments)) {
      const id = pairedHost(env ?? {})
      if (id === 'local') continue
      const name = env?.name || env?.id
      if (name && id) holdHosts.set(name, id)
      if (name && !hosts.includes(name)) hosts.push(name)
    }
  }

  const allProjects: any[] = []
  const allAgents: any[] = []
  const allTerminals: any[] = []
  const rawMessages: any[] = []
  let sessionsComplete = true
  const missingSubagentHosts: string[] = []
  // `${host}:${repoId}` of every repo hidden from that host's Orca sidebar (`orca repo hide`).
  const hiddenRepoKeys = new Set<string>()

  await Promise.all(
    hosts.map(async (host) => {
      const [projRes, repoRes, agentRes, termRes, inboxRes, psRes] = await Promise.all([
        tryCall(['project', 'list', '--environment', host], `${host} project list`),
        // `project list` does not say whether a project is hidden; `repo list` does, per repo, in `hiddenAt`.
        tryCall(['repo', 'list', '--environment', host], `${host} repo list`),
        tryCall(['agent', 'list', '--environment', host], `${host} agent list`),
        tryCall(['terminal', 'list', '--environment', host, '--limit', TERMINAL_LIST_LIMIT], `${host} terminal list`),
        tryCall(['orchestration', 'inbox', '--environment', host, '--limit', '80', '--full'], `${host} inbox`),
        tryCall(['worktree', 'ps', '--environment', host, '--limit', '2000'], `${host} worktree ps`)
      ])
      if (!Array.isArray(projRes?.projects) || projRes.truncated) projectCopiesComplete = false
      if ([agentRes?.agents, termRes?.terminals].some((l) => !Array.isArray(l)) || agentRes.truncated || termRes.truncated) sessionsComplete = false
      for (const p of safeArray(projRes?.projects)) allProjects.push({ ...p, _host: host })
      for (const r of safeArray(repoRes?.repos)) {
        if (r?.id && isRepoHidden(r)) hiddenRepoKeys.add(`${host}:${r.id}`)
      }
      if (!Array.isArray(psRes?.worktrees) || psRes.truncated || !Array.isArray(agentRes?.agents) || agentRes.truncated) {
        missingSubagentHosts.push(host)
      }
      const agents = safeArray(agentRes?.agents)
      const counts = subagentsBySession(agents, agentRes?.truncated ? null : psRes)
      for (const a of agents) allAgents.push({ ...a, _host: host, _runningSubagents: counts.get(a?.orcaSessionId) })
      for (const t of safeArray(termRes?.terminals)) allTerminals.push({ ...t, _host: host })
      for (const m of safeArray(inboxRes?.messages)) rawMessages.push({ ...m, _host: host })
    })
  )

  // Resolve the supervisor terminal first so gate-list can be scoped to it
  let supTerm = settings.supervisorTerminal
    ? allTerminals.find((t) => t.handle === settings.supervisorTerminal && t._host === 'local')
    : undefined
  // The title fallback is only for the default; a picked session or project is never swapped for another.
  if (!supTerm && parseSupervisorTarget(settings.supervisorTarget).kind === 'home') {
    const fallbackSup = allAgents.find(
      (a) =>
        a._host === 'local' &&
        /\b(?:orca backlog supervisor|supervise existing orca agents)\b/i.test(String(a.title || ''))
    )
    if (fallbackSup?.paneKey) {
      supTerm = allTerminals.find((t) => t._host === 'local' && `${t.tabId}:${t.leafId}` === fallbackSup.paneKey)
    }
  }
  const terminalConnected = Boolean(supTerm?.connected)
  const terminalWritable = Boolean(supTerm?.writable)
  const supPane = supTerm ? `${supTerm.tabId}:${supTerm.leafId}` : null
  const supAgent = supPane ? allAgents.find((a) => a.paneKey === supPane && a._host === 'local') : null
  const supervisorAgentState = supAgent?.state || (supTerm ? 'shell' : 'offline')
  const supervisorHandle = String(supTerm?.handle || '')

  /**
   * Pending gates. `--from <supervisor handle>` is tried first, but Orca rejects it (consumer_fenced)
   * from a terminal attested as another handle; then each of the latest runs is asked with `--run`,
   * which needs no binding. One error is recorded only when every attempt failed.
   */
  const collectGates = async (runList: any[], handle: string): Promise<any[]> => {
    const base = ['orchestration', 'gate-list', '--environment', 'local', '--full']
    if (handle && (fencedGateFrom.get(handle) ?? 0) <= Date.now()) {
      const first = await tryCallOrError([...base, '--from', handle], 'gate-list')
      if (!first.error) {
        fencedGateFrom.delete(handle)
        return safeArray(first.res?.gates)
      }
      // A fenced handle stays fenced: skip the call for a while instead of repeating it every snapshot.
      if (/consumer_fenced/i.test(first.error)) fencedGateFrom.set(handle, Date.now() + GATE_FROM_FENCED_TTL_MS)
    }
    // Unfinished runs first (they are the ones that can have pending gates), then the most recent.
    const recent = runList
      .filter((r) => r?.id)
      .map((r, order) => ({
        id: String(r.id),
        order,
        finished: FINISHED_RUN_RE.test(String(r.status ?? r.state ?? '')),
        at: Date.parse(String(r.updatedAt ?? r.updated_at ?? r.createdAt ?? r.created_at ?? ''))
      }))
      .sort(
        (a, b) =>
          Number(a.finished) - Number(b.finished) ||
          (Number.isFinite(b.at) ? b.at : 0) - (Number.isFinite(a.at) ? a.at : 0) ||
          a.order - b.order
      )
      .slice(0, GATE_RUN_LIMIT)
    if (recent.length === 0) return []
    const results = await Promise.all(recent.map((r) => tryCallOrError([...base, '--run', r.id], `gate-list --run ${r.id}`)))
    const failures = results.filter((r) => r.error)
    if (failures.length === results.length) {
      errors.push(failures[0].error as string)
      return []
    }
    const byId = new Map<string, any>()
    for (const g of results.flatMap((r) => safeArray(r.res?.gates))) {
      byId.set(g?.id ? String(g.id) : `anon-${byId.size}`, g)
    }
    return [...byId.values()]
  }

  const [runsRead, workersRead, autoRes, runsRes] = await Promise.all([
    readPages((args) => tryCall(args, 'run-list'), RUN_LIST_ARGS, 'runs'),
    readPages((args) => tryCall(args, 'worker-list'), WORKER_LIST_ARGS, 'workers'),
    settings.automationId
      ? tryCall(['automations', 'list', '--environment', 'local'], 'automations list')
      : Promise.resolve(null),
    settings.automationId
      ? tryCall(['automations', 'runs', '--id', settings.automationId, '--environment', 'local'], 'automations runs')
      : Promise.resolve(null)
  ])

  const runs: any[] = runsRead.rows
  const workers: any[] = workersRead.rows
  for (const [label, { hasMore }] of [['run-list', runsRead], ['worker-list', workersRead]] as const) {
    if (hasMore) errors.push(`${label} has more pages; showing the first ${LIST_EXTRA_PAGES + 1} only`)
  }
  const gates = await collectGates(runs, supervisorHandle)
  const automations = safeArray(autoRes?.automations)
  const autoRuns = safeArray(runsRes?.runs)

  const supervisorAuto = automations.find((a) => a.id === settings.automationId)
  const automationEnabled = Boolean(supervisorAuto?.enabled)
  const automationLastRunAt = typeof supervisorAuto?.lastRunAt === 'number' ? supervisorAuto.lastRunAt : null

  const runPanes = new Set(autoRuns.map((r) => r.terminalPaneKey).filter(Boolean))

  const activeSupervisors = allAgents
    .filter(
      (a) =>
        a._host === 'local' &&
        (a.state === 'working' || a.state === 'running') &&
        ((supPane && a.paneKey === supPane) ||
          runPanes.has(a.paneKey) ||
          String(a.title || '')
            .toLowerCase()
            .startsWith('orca backlog supervisor run '))
    )
    .map((a) => String(a.title || a.paneKey || 'supervisor'))

  // Build project index matching orca_coverage.py
  const projectMeta = new Map<
    string,
    {
      key: string
      name: string
      slug: string
      hosts: Set<string>
      repoIds: Set<string>
      /** `${host}:${repoId}` of each copy of the project, one per host it is set up on. */
      repoKeys: Set<string>
      excluded: boolean
      agents: any[]
    }
  >()
  const repoToProjectKeys = new Map<string, Set<string>>()
  const folderRepos = new Set<string>()

  for (const p of allProjects) {
    const pid = String(p.id || p.projectId || '')
    const name = String(p.displayName || p.name || pid)
    if (!pid) continue
    const ids = safeArray(p.sourceRepoIds).map(String)
    if (p.kind === 'folder') {
      for (const rid of ids) folderRepos.add(`${p._host}:${rid}`)
      continue
    }
    const remoteKey = p.gitRemoteIdentity?.canonicalKey
    const key = remoteKey ? `git:${String(remoteKey).toLowerCase()}` : `proj:${p._host}:${pid}`
    const slug = name.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
    const isExcluded = excluded.has(slug) || excluded.has(name.toLowerCase())
    let entry = projectMeta.get(key)
    if (!entry) {
      entry = {
        key,
        name,
        slug,
        hosts: new Set<string>(),
        repoIds: new Set<string>(),
        repoKeys: new Set<string>(),
        excluded: isExcluded,
        agents: []
      }
      projectMeta.set(key, entry)
    }
    entry.hosts.add(p._host)
    for (const rid of ids) {
      entry.repoIds.add(rid)
      const rk = `${p._host}:${rid}`
      entry.repoKeys.add(rk)
      let set = repoToProjectKeys.get(rk)
      if (!set) {
        set = new Set<string>()
        repoToProjectKeys.set(rk, set)
      }
      set.add(key)
    }
  }

  // Index terminals by (host, paneKey)
  const terminalByPane = new Map<string, any>()
  for (const t of allTerminals) {
    if (t.tabId && t.leafId) terminalByPane.set(`${t._host}:${t.tabId}:${t.leafId}`, t)
  }

  const agentTerminal = (a: any): any => (a.paneKey ? terminalByPane.get(`${a._host}:${a.paneKey}`) : undefined)
  const agentHandle = (a: any): string => String(agentTerminal(a)?.handle || a.terminalHandle || '')
  const isSupervisorHandle = (handle: string): boolean =>
    Boolean(handle) && Boolean(supervisorHandle) && handle === supervisorHandle
  const isSupervisorAgent = (a: any): boolean =>
    a.role === 'supervisor' ||
    isSupervisorHandle(agentHandle(a)) ||
    Boolean(supPane && a._host === 'local' && a.paneKey === supPane)

  // Index workers by terminal handle & dispatchId
  const workerByTerminal = new Map<string, any>()
  const terminalByDispatch = new Map<string, string>()
  for (const w of workers) {
    const termHandle = workerHandle(w)
    const dispatchId = String(w.dispatchId || w.projection?.dispatchId || '')
    if (termHandle && !workerByTerminal.has(termHandle)) workerByTerminal.set(termHandle, { ...w, _termHandle: termHandle })
    if (dispatchId && termHandle) terminalByDispatch.set(dispatchId, termHandle)
  }

  const links = coordinatorLinks(runs, workers, new Set(supervisorHandle ? [supervisorHandle] : []))
  const coordinatorByRun = new Map<string, string>()
  for (const r of runs) {
    if (r.id && r.coordinator_handle) {
      coordinatorByRun.set(String(r.id), String(r.coordinator_handle))
    }
  }

  // Map agents to projects, folder agents, or unmappedAgents
  const folderAgents: any[] = []
  const hiddenFolderAgents: any[] = []
  const unmappedAgents: UnmappedAgent[] = []
  let ignoredFolderAgents = 0

  for (const a of allAgents) {
    if (isSupervisorAgent(a)) continue

    const wtId = String(a.worktreeId || '')
    const repoId = wtId.includes('::') ? wtId.split('::')[0] : ''
    const rk = `${a._host}:${repoId}`

    if (folderRepos.has(rk) || wtId.startsWith('folder:')) {
      ignoredFolderAgents += 1
      // A folder repo can be hidden like a git one (same `hiddenAt`). Only an agent whose worktree id
      // names the repo can be matched; a `folder:<id>` id names a workspace, so it stays with the shown ones.
      if (projectCopiesComplete && folderRepos.has(rk) && hiddenRepoKeys.has(rk)) hiddenFolderAgents.push(a)
      else folderAgents.push(a)
      continue
    }

    const keys = repoToProjectKeys.get(rk)
    if (keys && keys.size === 1) {
      const onlyKey = keys.values().next().value!
      projectMeta.get(onlyKey)!.agents.push(a)
    } else {
      unmappedAgents.push({
        host: a._host,
        session: a.orcaSessionId || null,
        repo: a.repo || null,
        repoId: repoId || null,
        state: String(a.state || 'unknown')
      })
    }
  }

  // Build MindMap Nodes (Orca Backlog Supervisor is the root)
  const nodes: Record<string, MindMapNode> = {}
  const supNodeId = 'supervisor:main'
  const rootId = supNodeId

  const totalPendingDecisions = briefings.reduce((acc, b) => acc + b.pendingDrafts.length, 0)
  const totalBlockers = briefings.reduce((acc, b) => acc + b.activeBlockers.length, 0)

  nodes[supNodeId] = {
    id: supNodeId,
    parentId: null,
    kind: 'supervisor',
    label: 'Mentat',
    subtitle: `Check #${completedCycle} · ${hosts.join(', ')}`,
    state: normalizeAgentState(supervisorAgentState),
    host: 'local',
    agentType: supAgent?.agent || undefined,
    terminalHandle: supervisorHandle || undefined,
    paneKey: supPane || undefined,
    lastMessage: capText(supAgent?.lastAssistantMessage, 320),
    updatedAt: supAgent?.updatedAt,
    role: 'supervisor',
    metrics: { openDrafts: totalPendingDecisions, blockers: totalBlockers },
    childrenIds: []
  }

  const agentNodeByHostTerminal = new Map<string, string>()
  const agentNodeByTerminal = new Map<string, string>()
  const agentNodeByHostSession = new Map<string, string>()
  const agentNodeByHostPane = new Map<string, string>()
  const pendingParentLinks: Array<{ nodeId: string; projNodeId: string; parentTermHandle: string }> = []

  const addAgentNode = (projNodeId: string, a: any, index: number): string => {
    const term = agentTerminal(a)
    const handle = agentHandle(a)
    // Use host:paneKey for stable identity across /clear; fallback to sessionId or index
    const stableKey = a.paneKey || a.orcaSessionId || String(index)
    let nodeId = `agent:${a._host}:${stableKey}`
    if (nodes[nodeId]) nodeId = `${nodeId}:${index}`

    const state = deriveSessionState(a.state, a.lastAssistantMessage)
    const running = a._runningSubagents
    const lead = normalizeAgentState(a.mainAgentState)
    // The main agent can be idle or waiting while the aggregate is working, even if
    // its last child finished between agent list and worktree ps (a verified zero).
    const leadKnown = running !== undefined && state === 'working' && lead !== 'unknown' && lead !== state
    const wInfo = handle ? workerByTerminal.get(handle) : null
    const role = a.role || wInfo?.projection?.role || (wInfo ? 'worker' : 'agent')
    const branch = term?.branch || a.branch || undefined

    nodes[nodeId] = {
      id: nodeId,
      parentId: projNodeId,
      // Stays the session's own project when the post-pass moves it under a coordinator elsewhere.
      projectId: projNodeId,
      kind: 'agent',
      label: a.title || a.workspace || a.agent || 'Agent',
      ...(running ? { runningSubagents: running } : {}),
      ...(leadKnown ? { leadState: lead } : {}),
      subtitle: `${running ? subagentLabel(running) + ' · ' : ''}${a.agent || 'agent'} · ${a.workspace || a.repo || a._host}${branch ? ` (${branch})` : ''}`,
      state,
      host: a._host,
      ...(holdHosts.has(a._host) ? { holdHost: holdHosts.get(a._host) } : {}),
      agentType: a.agent || undefined,
      workspaceId: a.worktreeId || undefined,
      workspaceName: a.workspace || undefined,
      worktreePath: worktreePathOf(a, term),
      branch,
      terminalHandle: handle || undefined,
      paneKey: a.paneKey || undefined,
      sessionId: a.orcaSessionId || undefined,
      role,
      lastMessage: capText(a.lastAssistantMessage, 320),
      updatedAt: a.updatedAt,
      badge: a._host !== 'local' ? a._host : role === 'worker' ? 'worker' : undefined,
      childrenIds: []
    }
    if (handle) {
      agentNodeByHostTerminal.set(`${a._host}:${handle}`, nodeId)
      if (!agentNodeByTerminal.has(handle)) agentNodeByTerminal.set(handle, nodeId)
    }
    if (a.orcaSessionId) agentNodeByHostSession.set(`${a._host}:${a.orcaSessionId}`, nodeId)
    if (a.paneKey) agentNodeByHostPane.set(`${a._host}:${a.paneKey}`, nodeId)

    const coordHandle = links.get(handle)
    if (coordHandle) pendingParentLinks.push({ nodeId, projNodeId, parentTermHandle: coordHandle })

    return nodeId
  }

  const briefingByProject = new Map<string, ProjectBriefingStatus>()
  for (const b of briefings) briefingByProject.set(b.project.toLowerCase(), b)

  const coverage: CoverageRow[] = []
  const projectEntries = Array.from(projectMeta.values())
  projectEntries.sort((a, b) => {
    const aActive = a.agents.some((ag) => normalizeAgentState(ag.state) === 'working') ? 0 : 1
    const bActive = b.agents.some((ag) => normalizeAgentState(ag.state) === 'working') ? 0 : 1
    if (aActive !== bActive) return aActive - bActive
    return a.name.localeCompare(b.name)
  })

  const projectNodeBySlug = new Map<string, string>()

  for (const proj of projectEntries) {
    const brief = briefingByProject.get(proj.slug) || briefingByProject.get(proj.name.toLowerCase())
    const projectAgents = proj.agents.filter((a) => !isSupervisorAgent(a))

    const states = projectAgents.map((a) => normalizeAgentState(a.state, a.lastAssistantMessage))
    const workingCount = states.filter((s) => s === 'working').length
    const waitingCount = states.filter((s) => s === 'waiting' || s === 'blocked').length
    const idleCount = states.filter((s) => s === 'done' || s === 'idle').length
    const unknownCount = states.filter((s) => s === 'unknown').length

    const status: CoverageRow['status'] =
      workingCount > 0
        ? 'working'
        : waitingCount > 0
          ? 'likely approval wait'
          : unknownCount > 0
            ? 'unknown'
            : 'idle'

    coverage.push({
      project: proj.name,
      identity: proj.key,
      hosts: Array.from(proj.hosts).sort(),
      status,
      working: workingCount,
      waiting: waitingCount,
      idle: idleCount,
      unknown: unknownCount,
      duplicate: workingCount > 1,
      excluded: proj.excluded
    })

    const projNodeId = `project:${proj.key}`
    // Hiding is per host copy: the project counts as hidden only when no copy is left in a sidebar,
    // and only when every host was read, so an unread copy is never taken for a hidden one.
    const hiddenInOrca =
      projectCopiesComplete && proj.repoKeys.size > 0 && Array.from(proj.repoKeys).every((rk) => hiddenRepoKeys.has(rk))
        ? true
        : undefined

    // An excluded project stays on the mind-map as a marked leaf: no agents, no counters, no actions.
    if (proj.excluded) {
      nodes[projNodeId] = {
        id: projNodeId,
        parentId: supNodeId,
        kind: 'project',
        label: proj.name,
        subtitle: `${Array.from(proj.hosts).join('+')} · excluded from supervision`,
        state: 'idle',
        host: Array.from(proj.hosts).join(', '),
        excluded: true,
        hiddenInOrca,
        childrenIds: []
      }
      nodes[supNodeId].childrenIds.push(projNodeId)
      continue
    }
    if (projectAgents.length === 0 && !brief?.pendingDrafts.length && !brief?.activeBlockers.length) {
      continue
    }

    projectNodeBySlug.set(proj.slug, projNodeId)
    const blockedCount = states.filter((s) => s === 'blocked').length
    const projState: AgentState =
      (brief?.activeBlockers.length || 0) > 0 || blockedCount > 0
        ? 'blocked'
        : waitingCount > 0
          ? 'waiting'
          : workingCount > 0
            ? 'working'
            : states.some((s) => s === 'error')
              ? 'error'
              : 'idle'

    nodes[projNodeId] = {
      id: projNodeId,
      parentId: supNodeId,
      kind: 'project',
      label: proj.name,
      subtitle: `${Array.from(proj.hosts).join('+')} · ${projectAgents.length} agent${projectAgents.length === 1 ? '' : 's'}`,
      state: projState,
      host: Array.from(proj.hosts).join(', '),
      hiddenInOrca,
      worktreePath: pickProjectPath(projectAgents.map((a) => worktreePathOf(a, agentTerminal(a)))),
      badge: brief?.activeBlockers.length
        ? `${brief.activeBlockers.length} blocker${brief.activeBlockers.length === 1 ? '' : 's'}`
        : brief?.pendingDrafts.length
          ? `${brief.pendingDrafts.length} draft`
          : undefined,
      metrics: {
        openDrafts: brief?.pendingDrafts.length || 0,
        blockers: brief?.activeBlockers.length || 0,
        workingChildren: workingCount,
        waitingChildren: waitingCount,
        doneChildren: idleCount,
        totalChildren: projectAgents.length
      },
      childrenIds: []
    }
    nodes[supNodeId].childrenIds.push(projNodeId)

    projectAgents.forEach((a, idx) => {
      const nid = addAgentNode(projNodeId, a, idx)
      nodes[projNodeId].childrenIds.push(nid)
    })
    includeSubagents(nodes[projNodeId], nodes, Array.from(proj.hosts).join('+') + ' · ')
  }

  // Folder / Workspace agents: one synthetic project for the shown ones, one for those in folders
  // hidden from Orca's sidebar, so the hidden ones go as a group while Show Active is on.
  const addFolderNode = (folderId: string, label: string, agents: any[], hiddenInOrca?: true): void => {
    if (agents.length === 0) return
    const workingCount = agents.filter((a) => normalizeAgentState(a.state) === 'working').length
    const waitingCount = agents.filter((a) => {
      const s = normalizeAgentState(a.state, a.lastAssistantMessage)
      return s === 'waiting' || s === 'blocked'
    }).length
    const doneCount = agents.filter((a) => {
      const s = normalizeAgentState(a.state, a.lastAssistantMessage)
      return s === 'done' || s === 'idle'
    }).length

    nodes[folderId] = {
      id: folderId,
      parentId: supNodeId,
      kind: 'project',
      label,
      subtitle: `${agents.length} agent${agents.length === 1 ? '' : 's'}`,
      state: waitingCount > 0 ? 'waiting' : workingCount > 0 ? 'working' : 'idle',
      host: 'local',
      hiddenInOrca,
      metrics: {
        workingChildren: workingCount,
        waitingChildren: waitingCount,
        doneChildren: doneCount,
        totalChildren: agents.length
      },
      childrenIds: []
    }
    nodes[supNodeId].childrenIds.push(folderId)
    agents.forEach((a, idx) => {
      const nid = addAgentNode(folderId, a, idx)
      nodes[folderId].childrenIds.push(nid)
    })
    includeSubagents(nodes[folderId], nodes, '')
  }
  addFolderNode('project:folder-agents', FOLDER_AGENTS_LABEL, folderAgents)
  addFolderNode('project:hidden-folder-agents', HIDDEN_FOLDER_AGENTS_LABEL, hiddenFolderAgents, true)

  // Post-pass: nest supervised workers under their coordinator with cycle guard
  const createsCycle = (childId: string, candidateParentId: string): boolean => {
    let cur: string | null = candidateParentId
    const seen = new Set<string>([childId])
    while (cur) {
      if (seen.has(cur)) return true
      seen.add(cur)
      cur = nodes[cur]?.parentId ?? null
    }
    return false
  }

  for (const link of pendingParentLinks) {
    const child = nodes[link.nodeId]
    if (!child) continue
    const parentNodeId =
      agentNodeByHostTerminal.get(`${child.host}:${link.parentTermHandle}`) ||
      agentNodeByTerminal.get(link.parentTermHandle)
    if (parentNodeId && parentNodeId !== link.nodeId && nodes[parentNodeId] && !createsCycle(link.nodeId, parentNodeId)) {
      const oldParent = nodes[link.projNodeId]
      if (oldParent) {
        oldParent.childrenIds = oldParent.childrenIds.filter((id) => id !== link.nodeId)
      }
      child.parentId = parentNodeId
      if (!nodes[parentNodeId].childrenIds.includes(link.nodeId)) {
        nodes[parentNodeId].childrenIds.push(link.nodeId)
      }
    }
  }

  // Resolve handles in orchestration inbox (--full schema)
  const resolveNodeId = (rawHandle: string, host: string, paneKey?: string): string | undefined => {
    if (!rawHandle && !paneKey) return undefined
    if (isSupervisorHandle(rawHandle)) return supNodeId
    const clean = rawHandle.startsWith('dispatch:') ? terminalByDispatch.get(rawHandle.slice(9)) || rawHandle : rawHandle
    if (isSupervisorHandle(clean)) return supNodeId
    if (paneKey && supPane && host === 'local' && paneKey === supPane) return supNodeId
    return (
      agentNodeByHostTerminal.get(`${host}:${clean}`) ||
      agentNodeByTerminal.get(clean) ||
      (paneKey ? agentNodeByHostPane.get(`${host}:${paneKey}`) : undefined) ||
      agentNodeByHostSession.get(`${host}:${clean}`)
    )
  }

  const relationships: RelationshipEdge[] = []
  const edgeAgg = new Map<string, RelationshipEdge>()
  const messages: OrchestrationMessageSummary[] = []
  let unlinkedMessageCount = 0

  for (const m of rawMessages) {
    const fromRaw = String(m.from_handle ?? m.from ?? '')
    const toRaw = String(m.to_handle ?? m.to ?? '')
    const parsedAt = m.created_at ? Date.parse(String(m.created_at)) : Number(m.createdAt || m.at || 0)
    const at = Number.isFinite(parsedAt) && parsedAt > 0 ? parsedAt : 0
    const msgType = String(m.type || 'mail')
    const subject = capText(m.subject || msgType, 400) || 'message'

    messages.push({
      id: String(m.id || `msg-${messages.length}`),
      from: fromRaw,
      to: toRaw,
      type: msgType,
      subject,
      body: capText(m.body, 220) || '',
      at,
      runId: m.run_id || m.runId
    })

    const from = parseHandle(fromRaw, m._host || 'local')
    const to = parseHandle(toRaw, m._host || 'local')
    const fromId = resolveNodeId(from.handle, from.host, m.sender_pane_key)
    let toId = resolveNodeId(to.handle, to.host)
    if (!toId && to.handle.startsWith('run:')) {
      const coord = coordinatorByRun.get(to.handle.slice(4))
      if (coord) toId = resolveNodeId(coord, to.host)
    }

    if (fromId && toId && fromId !== toId) {
      const isRecent = at > 0 && Date.now() - at < RECENT_WINDOW_MS
      const unit = edgeUnit(msgType, m, isRecent)
      if (!unit) continue
      addEdge(edgeAgg, fromId, toId, unit, at, subject, isRecent)
    } else if (!(fromId && toId) && !(fromRaw && fromRaw === toRaw)) {
      unlinkedMessageCount += 1
    }
  }
  relationships.push(...edgeAgg.values())

  // Add pending decision gates
  for (const g of gates) {
    if (String(g.status || '').toLowerCase() !== 'pending') continue
    const target = g.taskId ? `gate:${g.id}` : undefined
    if (target) {
      const fromId = g.requestedBy ? resolveNodeId(String(g.requestedBy), 'local') : undefined
      // A gate requested by the supervisor itself would be a self-edge; skip it
      if (fromId && fromId !== rootId) {
        relationships.push({
          id: target,
          fromId,
          toId: rootId,
          kind: 'gate',
          label: 'gate',
          count: 1,
          active: true,
          subject: capText(g.question || g.title || 'Decision gate', 100)
        })
      }
    }
  }

  // Add blocker escalation edges
  for (const b of briefings) {
    if (b.activeBlockers.length > 0) {
      const projNodeId = projectNodeBySlug.get(b.project) || supNodeId
      if (projNodeId === rootId) continue
      relationships.push({
        id: `blocker:${b.project}`,
        fromId: projNodeId,
        toId: rootId,
        kind: 'blocker',
        label: `${b.activeBlockers.length} blocker${b.activeBlockers.length > 1 ? 's' : ''}`,
        count: b.activeBlockers.length,
        active: true,
        subject: b.activeBlockers.join(', ')
      })
    }
  }

  messages.sort((a, b) => b.at - a.at)

  return {
    hosts,
    nodes,
    rootId,
    relationships,
    unlinkedMessageCount,
    messages: messages.slice(0, 40),
    coverage,
    unmappedAgents,
    ignoredFolderAgents,
    missingSubagentHosts: missingSubagentHosts.sort(),
    listedSessions: sessionsComplete
      ? new Set([...allTerminals.map((t) => t.handle), ...allAgents.flatMap((a) => [a.terminalHandle, a.orcaSessionId, `agent:${a._host}:${a.paneKey || a.orcaSessionId}`])].filter(Boolean).map(String))
      : null,
    coordinators: runsRead.failed || workersRead.failed ? null : links,
    terminalConnected,
    terminalWritable,
    supervisorHandle,
    supervisorAgentState,
    discoveredSupervisorTerminal: supTerm?.handle || undefined,
    supervisorTargets: supervisorTargetProjects(
      allProjects.filter((p) => p._host === 'local'),
      allTerminals.filter((t) => t._host === 'local'),
      allAgents.filter((a) => a._host === 'local')
    ),
    activeSupervisors,
    automationEnabled,
    automationLastRunAt,
    errors
  }
}
