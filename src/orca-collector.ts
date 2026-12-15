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
import { defaultCliRunner, mergeExcludedProjects, type CliRunner } from './supervisor-state'

const WAIT_RE = /\b(?:waiting for|awaiting|needs?|requires?|pending)\s+(?:your |user |manual )?(?:approval|permission|confirmation)\b/i
const EXPLICIT_BLOCKER_RE =
  /\b(?:blocked on|blocker:|cannot proceed|unable to proceed|missing (?:credentials?|token|access|permission)|awaiting your decision)\b/i
const NO_BLOCKER_RE = /\b(?:nothing (?:was |is )?blocked|not blocked|no blockers?)\b/i

export function isExplicitAgentBlocker(lastMsg?: string | null): boolean {
  if (!lastMsg) return false
  return EXPLICIT_BLOCKER_RE.test(lastMsg) && !NO_BLOCKER_RE.test(lastMsg)
}

export function normalizeAgentState(rawState: string | undefined, lastMsg?: string | null): AgentState {
  const s = String(rawState || '').toLowerCase()
  if (s === 'done') return 'done'
  if (s === 'idle' || s === 'completed') return 'idle'
  if (s === 'blocked') return 'blocked'
  if (s === 'waiting' || s === 'approval' || s === 'waiting_for_approval' || s === 'awaiting_approval') return 'waiting'
  if (s === 'error' || s === 'failed') return 'error'
  if (lastMsg && WAIT_RE.test(lastMsg)) return 'waiting'
  if (s === 'working' || s === 'running') return 'working'
  return 'unknown'
}

function safeArray(val: any): any[] {
  return Array.isArray(val) ? val : []
}

function capText(val: unknown, max = 300): string | undefined {
  if (typeof val !== 'string' || !val) return undefined
  return val.length <= max ? val : val.slice(0, max - 1) + '…'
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
  terminalConnected: boolean
  terminalWritable: boolean
  supervisorAgentState: string
  discoveredSupervisorTerminal?: string
  activeSupervisors: string[]
  automationEnabled: boolean
  automationLastRunAt: number | null
  errors: string[]
}

export async function collectOrcaMindMap(
  settings: PluginSettings,
  briefings: ProjectBriefingStatus[],
  completedCycle: number,
  cli: CliRunner = defaultCliRunner
): Promise<CollectedOrcaData> {
  const errors: string[] = []
  const excluded = mergeExcludedProjects(settings.excludedProjects)

  const tryCall = async (args: string[], label: string): Promise<any | null> => {
    try {
      const res = await cli(args, { timeoutMs: 15000 })
      if (res && res.truncated) {
        errors.push(`${label} snapshot was truncated`)
      }
      return res
    } catch (err: any) {
      errors.push(`${label}: ${err?.message || err}`)
      return null
    }
  }

  const hosts = ['local']
  if (settings.includePairedHosts) {
    const envRes = await tryCall(['environment', 'list'], 'environment list')
    for (const env of safeArray(envRes?.environments)) {
      const name = env?.name || env?.id
      if (name && !hosts.includes(name)) hosts.push(name)
    }
  }

  const allProjects: any[] = []
  const allAgents: any[] = []
  const allTerminals: any[] = []
  const rawMessages: any[] = []

  await Promise.all(
    hosts.map(async (host) => {
      const [projRes, agentRes, termRes, inboxRes] = await Promise.all([
        tryCall(['project', 'list', '--environment', host], `${host} project list`),
        tryCall(['agent', 'list', '--environment', host], `${host} agent list`),
        tryCall(['terminal', 'list', '--environment', host, '--limit', '2000'], `${host} terminal list`),
        tryCall(['orchestration', 'inbox', '--environment', host, '--limit', '80', '--full'], `${host} inbox`)
      ])
      for (const p of safeArray(projRes?.projects)) allProjects.push({ ...p, _host: host })
      for (const a of safeArray(agentRes?.agents)) allAgents.push({ ...a, _host: host })
      for (const t of safeArray(termRes?.terminals)) allTerminals.push({ ...t, _host: host })
      for (const m of safeArray(inboxRes?.messages)) rawMessages.push({ ...m, _host: host })
    })
  )

  const [runRes, workerRes, autoRes, runsRes] = await Promise.all([
    tryCall(['orchestration', 'run-list', '--environment', 'local', '--full'], 'run-list'),
    tryCall(['orchestration', 'worker-list', '--environment', 'local', '--include-remote', '--full'], 'worker-list'),
    settings.automationId
      ? tryCall(['automations', 'list', '--environment', 'local'], 'automations list')
      : Promise.resolve(null),
    settings.automationId
      ? tryCall(['automations', 'runs', '--id', settings.automationId, '--environment', 'local'], 'automations runs')
      : Promise.resolve(null)
  ])

  const runs = [...safeArray(runRes?.runs)]
  let runCursor = runRes?.nextCursor
  for (let page = 0; page < 4 && runCursor; page++) {
    const nextRunRes = await tryCall(
      ['orchestration', 'run-list', '--environment', 'local', '--full', '--cursor', String(runCursor)],
      'run-list'
    )
    runs.push(...safeArray(nextRunRes?.runs))
    runCursor = nextRunRes?.nextCursor
  }

  const workers = [...safeArray(workerRes?.workers)]
  let workerPage = 2
  while (workerPage <= 5 && workerRes?.hasMore && workers.length < Number(workerRes?.total || 0)) {
    const nextWorkerRes = await tryCall(
      ['orchestration', 'worker-list', '--environment', 'local', '--include-remote', '--full', '--page', String(workerPage)],
      'worker-list'
    )
    const batch = safeArray(nextWorkerRes?.workers)
    if (batch.length === 0) break
    workers.push(...batch)
    if (!nextWorkerRes?.hasMore) break
    workerPage += 1
  }

  const automations = safeArray(autoRes?.automations)
  const autoRuns = safeArray(runsRes?.runs)

  const supervisorAuto = automations.find((a) => a.id === settings.automationId)
  const automationEnabled = Boolean(supervisorAuto?.enabled)
  const automationLastRunAt = typeof supervisorAuto?.lastRunAt === 'number' ? supervisorAuto.lastRunAt : null

  const runPanes = new Set(autoRuns.map((r) => r.terminalPaneKey).filter(Boolean))
  let supTerm = settings.supervisorTerminal
    ? allTerminals.find((t) => t.handle === settings.supervisorTerminal && t._host === 'local')
    : undefined
  if (!supTerm) {
    const fallbackSup = allAgents.find(
      (a) =>
        a._host === 'local' &&
        /\b(?:orca backlog supervisor|supervise existing orca agents)\b/i.test(String(a.title || ''))
    )
    if (fallbackSup?.paneKey) {
      supTerm = allTerminals.find((t) => t._host === 'local' && `${t.tabId}:${t.leafId}` === fallbackSup.paneKey)
    }
  }
  const resolvedSupHandle = String(supTerm?.handle || settings.supervisorTerminal || '')
  const isSupervisorHandle = (h?: string) => Boolean(h && resolvedSupHandle && h === resolvedSupHandle)

  const gateRes = resolvedSupHandle
    ? await tryCall(['orchestration', 'gate-list', '--environment', 'local', '--from', resolvedSupHandle, '--full'], 'gate-list')
    : runs[0]?.id
      ? await tryCall(['orchestration', 'gate-list', '--environment', 'local', '--run', String(runs[0].id), '--full'], 'gate-list')
      : null
  const gates = safeArray(gateRes?.gates)
  const terminalConnected = Boolean(supTerm?.connected)
  const terminalWritable = Boolean(supTerm?.writable)
  const supPane = supTerm ? `${supTerm.tabId}:${supTerm.leafId}` : null
  const supAgent = supPane ? allAgents.find((a) => a.paneKey === supPane && a._host === 'local') : null
  const supervisorAgentState = supAgent?.state || (supTerm ? 'shell' : 'offline')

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
        excluded: isExcluded,
        agents: []
      }
      projectMeta.set(key, entry)
    }
    entry.hosts.add(p._host)
    for (const rid of ids) {
      entry.repoIds.add(rid)
      const rk = `${p._host}:${rid}`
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

  // Index workers by terminal handle & dispatchId
  const workerByTerminal = new Map<string, any>()
  const terminalByDispatch = new Map<string, string>()
  for (const w of workers) {
    const termHandle = String(w.terminal || w.agentTerminalHandle || w.resource?.terminalHandle || '')
    const dispatchId = String(w.dispatchId || w.projection?.dispatchId || '')
    if (termHandle) workerByTerminal.set(termHandle, { ...w, _termHandle: termHandle })
    if (dispatchId && termHandle) terminalByDispatch.set(dispatchId, termHandle)
  }

  const coordinatorByRun = new Map<string, string>()
  for (const r of runs) {
    if (r.id && r.coordinator_handle) {
      coordinatorByRun.set(String(r.id), String(r.coordinator_handle))
    }
  }

  // Map agents to projects, folder agents, or unmappedAgents
  const folderAgents: any[] = []
  const unmappedAgents: UnmappedAgent[] = []
  let ignoredFolderAgents = 0

  for (const a of allAgents) {
    const term = a.paneKey ? terminalByPane.get(`${a._host}:${a.paneKey}`) : null
    const handle = String(term?.handle || a.terminalHandle || '')
    if (isSupervisorHandle(handle) || a.role === 'supervisor') continue

    const wtId = String(a.worktreeId || '')
    const repoId = wtId.includes('::') ? wtId.split('::')[0] : ''
    const rk = `${a._host}:${repoId}`

    if (folderRepos.has(rk) || wtId.startsWith('folder:')) {
      ignoredFolderAgents += 1
      folderAgents.push(a)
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
    subtitle: `Cycle #${completedCycle} · ${hosts.join(', ')}`,
    state: normalizeAgentState(supervisorAgentState),
    host: 'local',
    agentType: supAgent?.agent || undefined,
    terminalHandle: resolvedSupHandle || undefined,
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
    const term = a.paneKey ? terminalByPane.get(`${a._host}:${a.paneKey}`) : null
    const handle = String(term?.handle || a.terminalHandle || '')
    // Use host:paneKey for stable identity across /clear; fallback to sessionId or index
    const stableKey = a.paneKey || a.orcaSessionId || String(index)
    let nodeId = `agent:${a._host}:${stableKey}`
    if (nodes[nodeId]) nodeId = `${nodeId}:${index}`

    let state = normalizeAgentState(a.state, a.lastAssistantMessage)
    if ((state === 'done' || state === 'idle') && isExplicitAgentBlocker(a.lastAssistantMessage)) {
      state = 'blocked'
    }
    const wInfo = handle ? workerByTerminal.get(handle) : null
    const role = a.role || wInfo?.projection?.role || (wInfo ? 'worker' : 'agent')
    const branch = term?.branch || a.branch || undefined

    nodes[nodeId] = {
      id: nodeId,
      parentId: projNodeId,
      kind: 'agent',
      label: a.title || a.workspace || a.agent || 'Agent',
      subtitle: `${a.agent || 'agent'} · ${a.workspace || a.repo || a._host}${branch ? ` (${branch})` : ''}`,
      state,
      host: a._host,
      agentType: a.agent || undefined,
      workspaceId: a.worktreeId || undefined,
      workspaceName: a.workspace || undefined,
      worktreePath: term?.worktreePath || a.worktreePath || a.path || undefined,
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

    const coordHandle =
      wInfo?.coordinatedFrom ||
      wInfo?.projection?.parent ||
      (wInfo?.runId ? coordinatorByRun.get(String(wInfo.runId)) : undefined)
    if (coordHandle) {
      pendingParentLinks.push({ nodeId, projNodeId, parentTermHandle: String(coordHandle) })
    }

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
    const projectAgents = proj.agents.filter((a) => {
      const term = a.paneKey ? terminalByPane.get(`${a._host}:${a.paneKey}`) : null
      const h = String(term?.handle || a.terminalHandle || '')
      return !isSupervisorHandle(h) && a.role !== 'supervisor'
    })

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

    // Omit excluded projects from mind-map
    if (proj.excluded) continue
    if (projectAgents.length === 0 && !brief?.pendingDrafts.length && !brief?.activeBlockers.length) {
      continue
    }

    const projNodeId = `project:${proj.key}`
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
  }

  // Folder / Workspace agents
  if (folderAgents.length > 0) {
    const folderId = 'project:folder-agents'
    const workingCount = folderAgents.filter((a) => normalizeAgentState(a.state) === 'working').length
    const waitingCount = folderAgents.filter((a) => {
      const s = normalizeAgentState(a.state, a.lastAssistantMessage)
      return s === 'waiting' || s === 'blocked'
    }).length
    const doneCount = folderAgents.filter((a) => {
      const s = normalizeAgentState(a.state, a.lastAssistantMessage)
      return s === 'done' || s === 'idle'
    }).length

    nodes[folderId] = {
      id: folderId,
      parentId: supNodeId,
      kind: 'project',
      label: 'Workspace & Folder Agents',
      subtitle: `${folderAgents.length} agent${folderAgents.length === 1 ? '' : 's'}`,
      state: waitingCount > 0 ? 'waiting' : workingCount > 0 ? 'working' : 'idle',
      host: 'local',
      metrics: {
        workingChildren: workingCount,
        waitingChildren: waitingCount,
        doneChildren: doneCount,
        totalChildren: folderAgents.length
      },
      childrenIds: []
    }
    nodes[supNodeId].childrenIds.push(folderId)
    folderAgents.forEach((a, idx) => {
      const nid = addAgentNode(folderId, a, idx)
      nodes[folderId].childrenIds.push(nid)
    })
  }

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
    const stripped = String(rawHandle || '').replace(/\s+on\s+[\w.-]+$/i, '').trim()
    if (!stripped && !paneKey) return undefined
    if (isSupervisorHandle(stripped)) return supNodeId
    const clean = stripped.startsWith('dispatch:') ? terminalByDispatch.get(stripped.slice(9)) || stripped : stripped
    if (isSupervisorHandle(clean)) return supNodeId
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

    const fromId = resolveNodeId(fromRaw, m._host || 'local', m.sender_pane_key)
    let toId = resolveNodeId(toRaw, m._host || 'local')
    if (!toId && toRaw.startsWith('run:')) {
      const coord = coordinatorByRun.get(toRaw.slice(4))
      if (coord) toId = resolveNodeId(coord, m._host || 'local')
    }

    if (fromId && toId && fromId !== toId) {
      if (msgType !== 'dispatch' && msgType !== 'decision_gate' && msgType !== 'worker_done') {
        continue
      }
      // Only show dispatches that were sent but not yet received/delivered
      if (msgType === 'dispatch' && (m.delivered_at || m.read === 1 || m.handled === true)) {
        continue
      }
      const edgeKind: RelationshipEdge['kind'] =
        msgType === 'decision_gate' ? 'gate' : 'dispatch'
      const labelUnit =
        msgType === 'decision_gate' ? 'gate' : msgType === 'worker_done' ? 'completed' : 'pending_dispatch'
      const key = `${fromId}->${toId}:${edgeKind}:${labelUnit}`
      const isRecent = at > 0 && Date.now() - at < 30 * 60 * 1000
      const existing = edgeAgg.get(key)
      if (existing) {
        existing.count += 1
        existing.active = existing.active || isRecent
        if (at > (existing.lastAt || 0)) {
          existing.lastAt = at
          existing.subject = subject
        }
        existing.label =
          labelUnit === 'gate'
            ? `${existing.count} decision gate${existing.count > 1 ? 's' : ''}`
            : labelUnit === 'completed'
              ? `${existing.count} task${existing.count > 1 ? 's' : ''} completed`
              : `${existing.count} unreceived dispatch${existing.count > 1 ? 'es' : ''}`
      } else {
        edgeAgg.set(key, {
          id: `rel:${key}`,
          fromId,
          toId,
          kind: edgeKind,
          label:
            labelUnit === 'gate'
              ? '1 decision gate'
              : labelUnit === 'completed'
                ? '1 task completed'
                : '1 unreceived dispatch',
          count: 1,
          active: isRecent,
          lastAt: at,
          subject
        })
      }
    } else {
      unlinkedMessageCount += 1
    }
  }
  relationships.push(...edgeAgg.values())

  // Add pending decision gates
  for (const g of gates) {
    if (String(g.status || '').toLowerCase() !== 'pending') continue
    const target = g.taskId ? `gate:${g.id}` : undefined
    if (target) {
      const fromId = g.requestedBy ? resolveNodeId(String(g.requestedBy), 'local') : supNodeId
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
    terminalConnected,
    terminalWritable,
    supervisorAgentState,
    discoveredSupervisorTerminal: supTerm?.handle || undefined,
    activeSupervisors,
    automationEnabled,
    automationLastRunAt,
    errors
  }
}
