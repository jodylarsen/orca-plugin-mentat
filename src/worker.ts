import fs from 'node:fs'
import pathMod from 'node:path'
import { fileURLToPath } from 'node:url'
import { models, readSelection, saveSelection, tools } from './launch'
import type { ChildProcess } from 'node:child_process'
import type { OrcaWorkerApi } from 'orca/worker'
import { computeBlockerState } from './blocker-state'
import { collectOrcaMindMap } from './orca-collector'
import { writePrReviewConfig } from './pr-review'
import {
  blockerCountLine,
  describeBlocker,
  droppedSince,
  reconcileMentatFile,
  topBlockedLine,
  type MentatPayload
} from './reconcile'
import type { PluginSettings, SupervisorSnapshot } from './protocol'
import {
  acquireClockLock,
  defaultCliRunner,
  createCustomPromptVersion,
  defaultPaths,
  executeSupervisorTick,
  getBriefingStatuses,
  getLatestReviewLog,
  getPlanCoverage,
  isCompactionDue,
  isSelfReviewDue,
  opScopeMatchesProject,
  probeClockLock,
  readClockState,
  readLedger,
  readPausedState,
  recordBriefingAction,
  refreshOpenProjectIndex,
  releaseClockLock,
  switchPromptVersion,
  togglePausedItem,
  updateOpenProjectTicketsOnAnswer,
  type CliRunner,
  type SupervisorPaths
} from './supervisor-state'

const DEFAULT_SETTINGS: PluginSettings = {
  supervisorTerminal: '',
  automationId: '',
  clockEnabled: false,
  intervalSeconds: 600,
  includePairedHosts: true,
  refreshSeconds: 15,
  excludedProjects: '',
  supervisorProject: ''
}

const HANDLE_RE = /^[\w:.-]{1,120}$/
const HOST_RE = /^[\w:.-]{1,80}$/
const VALID_MAIL_TYPES = new Set(['dispatch', 'handoff', 'question'])
const NOTIFIED_STORAGE_KEY = 'supervisor.notifiedBlockers'

export interface WorkerDeps {
  paths?: SupervisorPaths
  cli?: CliRunner
  probeLock?: (paths: SupervisorPaths) => Promise<boolean>
  acquireLock?: (paths: SupervisorPaths) => Promise<ChildProcess>
  releaseLock?: (holder: ChildProcess | null) => void
  disableTimers?: boolean
}

/** Absolute path of the PR review CLI next to this file, or null when Orca loads the worker from a non-file URL. */
export function prReviewCliPath(): string | null {
  try {
    const url = new URL('./pr-review-cli.ts', import.meta.url)
    return url.protocol === 'file:' ? fileURLToPath(url) : null
  } catch {
    return null
  }
}

let activeCleanup: (() => void) | null = null

export function deactivate(): void {
  activeCleanup?.()
  activeCleanup = null
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.trunc(val) : fallback
  return Math.max(min, Math.min(max, n))
}

export default function activate(orca: OrcaWorkerApi, deps: WorkerDeps = {}): void {
  deactivate()

  const paths = deps.paths ?? defaultPaths()
  const cli = deps.cli ?? defaultCliRunner
  const probeLock = deps.probeLock ?? probeClockLock
  const acquireLock = deps.acquireLock ?? acquireClockLock
  const releaseLock = deps.releaseLock ?? releaseClockLock

  let settings: PluginSettings = { ...DEFAULT_SETTINGS }
  let latestSnapshot: SupervisorSnapshot | null = null
  let inFlight: Promise<SupervisorSnapshot> | null = null
  let rebuildQueued = false
  let lastPanelPing = 0
  let lastTickAt: number | null = null
  let lastTickMessage = 'Ready'
  const lastReviewFile = pathMod.join(paths.stateDir, 'last-review-at')
  let lastReviewSentAtMs = (() => {
    try {
      const n = Number(fs.readFileSync(lastReviewFile, 'utf8').trim())
      return Number.isFinite(n) && n > 0 ? n : 0
    } catch {
      return 0
    }
  })()
  let lastNotifiedKey: string | null = null
  let tickInFlight = false
  let opIndexInFlight = false

  let refreshTimer: ReturnType<typeof setTimeout> | null = null
  let clockTimer: ReturnType<typeof setInterval> | null = null
  let maintenanceTimer: ReturnType<typeof setInterval> | null = null
  let eventDebounce: ReturnType<typeof setTimeout> | null = null
  let clockLockHolder: ChildProcess | null = null
  let disposed = false

  const cleanup = () => {
    disposed = true
    if (refreshTimer) {
      clearTimeout(refreshTimer)
      refreshTimer = null
    }
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer)
      maintenanceTimer = null
    }
    if (eventDebounce) {
      clearTimeout(eventDebounce)
      eventDebounce = null
    }
    releaseLock(clockLockHolder)
    clockLockHolder = null
  }
  activeCleanup = cleanup

  const loadSettings = async () => {
    try {
      const res = await orca.settings.get()
      const raw =
        res?.settings && typeof res.settings === 'object' && !Array.isArray(res.settings)
          ? res.settings
          : res && typeof res === 'object' && !Array.isArray(res)
            ? res
            : {}
      const storedProject = await orca.storage.get('supervisor.project').catch(() => undefined)
      const nextSupervisorProject =
        typeof raw.supervisorProject === 'string' && raw.supervisorProject
          ? raw.supervisorProject
          : typeof storedProject === 'string'
            ? storedProject
            : settings.supervisorProject || DEFAULT_SETTINGS.supervisorProject
      settings = {
        supervisorTerminal:
          typeof raw.supervisorTerminal === 'string' && HANDLE_RE.test(raw.supervisorTerminal)
            ? raw.supervisorTerminal
            : DEFAULT_SETTINGS.supervisorTerminal,
        automationId:
          typeof raw.automationId === 'string' && HANDLE_RE.test(raw.automationId)
            ? raw.automationId
            : DEFAULT_SETTINGS.automationId,
        clockEnabled: typeof raw.clockEnabled === 'boolean' ? raw.clockEnabled : DEFAULT_SETTINGS.clockEnabled,
        intervalSeconds: clampInt(raw.intervalSeconds, DEFAULT_SETTINGS.intervalSeconds, 60, 3600),
        includePairedHosts:
          typeof raw.includePairedHosts === 'boolean' ? raw.includePairedHosts : DEFAULT_SETTINGS.includePairedHosts,
        refreshSeconds: clampInt(raw.refreshSeconds, DEFAULT_SETTINGS.refreshSeconds, 5, 120),
        excludedProjects:
          typeof raw.excludedProjects === 'string' ? raw.excludedProjects : DEFAULT_SETTINGS.excludedProjects,
        supervisorProject: nextSupervisorProject
      }
      syncPrReviewConfig(raw)
    } catch {
      // keep defaults
    }
  }

  const syncPrReviewConfig = (raw: Record<string, unknown>) => {
    try {
      const res = writePrReviewConfig(paths.stateDir, raw, prReviewCliPath())
      for (const e of res.errors) orca.log(`PR review setting: ${e}`)
      if (!res.shimPath) orca.log('PR review: worker location unknown; run src/pr-review-cli.ts from the plugin folder with --config')
    } catch (err: any) {
      orca.log(`PR review config write failed: ${err?.message || err}`)
    }
  }

  const updateStatusBar = async (snap: SupervisorSnapshot) => {
    const { working, waiting, activeBlockers, pendingDecisions } = snap.summary
    const attention = waiting + activeBlockers
    const parts: string[] = ['Mentat']
    if (working > 0) parts.push(`${working} working`)
    if (attention > 0) parts.push(`${attention} waiting`)
    else if (pendingDecisions > 0) parts.push(`${pendingDecisions} drafts`)

    const tone = activeBlockers > 0 || waiting > 0 ? 'warning' : working > 0 ? 'accent' : 'neutral'

    try {
      await orca.host.call('statusBar.update', {
        id: 'status',
        text: parts.join(' · '),
        icon: 'layers',
        tone,
        tooltip: `Mentat Cycle #${snap.clock.requested} — ${working} working, ${waiting} waiting, ${activeBlockers} blockers, ${pendingDecisions} pending decisions`
      })
    } catch {
      // ignore in headless/test hosts
    }

    const notifyKey = snap.briefings
      .flatMap((b) => b.activeBlockers.map((id) => `${b.project}:${id}`))
      .sort()
      .join(',')

    if (lastNotifiedKey === null) {
      try {
        const stored = await orca.storage.get(NOTIFIED_STORAGE_KEY)
        lastNotifiedKey = typeof stored === 'string' ? stored : ''
      } catch {
        lastNotifiedKey = ''
      }
    }

    if (notifyKey && notifyKey !== lastNotifiedKey) {
      lastNotifiedKey = notifyKey
      void orca.storage.set(NOTIFIED_STORAGE_KEY, notifyKey).catch(() => {})
      try {
        await orca.host.call('notifications.show' as any, {
          title: 'Mentat: Blocker Detected',
          body: `Active blockers: ${notifyKey}`
        })
      } catch {
        // ignore if unsupported
      }
    } else if (!notifyKey && lastNotifiedKey) {
      lastNotifiedKey = ''
      void orca.storage.set(NOTIFIED_STORAGE_KEY, '').catch(() => {})
    }
  }

  const buildSnapshotOnce = async (): Promise<SupervisorSnapshot> => {
    await loadSettings()
    const snapshotErrors: string[] = []

    let briefings: ReturnType<typeof getBriefingStatuses> = []
    try {
      briefings = getBriefingStatuses(settings.excludedProjects, paths)
    } catch (err: any) {
      snapshotErrors.push(`Briefings unavailable: ${err?.message || err}`)
    }

    const planCoverage = getPlanCoverage(settings.excludedProjects, paths)
    const latestReview = getLatestReviewLog(paths)
    const externalLockActive = !clockLockHolder && (await probeLock(paths))
    const preClock = readClockState(
      settings,
      {
        builtInClockRunning: Boolean(clockLockHolder),
        externalLockActive,
        activeSupervisors: [],
        terminalConnected: false,
        terminalWritable: false,
        supervisorAgentState: 'unknown',
        lastTickAt,
        lastTickMessage,
        automationEnabled: false,
        automationLastRunAt: null
      },
      paths
    )

    const collected = await collectOrcaMindMap(settings, briefings, preClock.requested, cli)
    if (!settings.supervisorTerminal && collected.discoveredSupervisorTerminal) {
      settings.supervisorTerminal = collected.discoveredSupervisorTerminal
      void orca.settings.set('supervisorTerminal', collected.discoveredSupervisorTerminal).catch(() => {})
    }
    const clock = readClockState(
      settings,
      {
        builtInClockRunning: Boolean(clockLockHolder),
        externalLockActive,
        activeSupervisors: collected.activeSupervisors,
        terminalConnected: collected.terminalConnected,
        terminalWritable: collected.terminalWritable,
        supervisorAgentState: collected.supervisorAgentState,
        lastTickAt,
        lastTickMessage,
        automationEnabled: collected.automationEnabled,
        automationLastRunAt: collected.automationLastRunAt
      },
      paths
    )
    clock.cycleRunning = Boolean(
      tickInFlight ||
        clock.requested > clock.completed ||
        collected.activeSupervisors.length > 0 ||
        clock.supervisorAgentState === 'working' ||
        clock.supervisorAgentState === 'running'
    )

    const activeCoverage = collected.coverage.filter((c) => !c.excluded)
    const selectedSupervisorProject =
      settings.supervisorProject && activeCoverage.some((c) => c.project === settings.supervisorProject)
        ? settings.supervisorProject
        : ''
    clock.supervisorProject = selectedSupervisorProject

    const agentNodes = Object.values(collected.nodes).filter((n) => n.kind === 'agent')
    const working = agentNodes.filter((n) => n.state === 'working').length
    const waiting = agentNodes.filter((n) => n.state === 'waiting' || n.state === 'blocked').length
    const idle = agentNodes.filter((n) => n.state === 'done' || n.state === 'idle').length
    const errors = agentNodes.filter((n) => n.state === 'error').length
    const projectsCovered = activeCoverage.filter((c) => c.working > 0).length
    const pendingDecisions = briefings.reduce((acc, b) => acc + b.pendingDrafts.length, 0)
    const activeBlockers = briefings.reduce((acc, b) => acc + b.activeBlockers.length, 0)

    const nowMs = Date.now()
    const hourAgoMs = nowMs - 3600_000
    const recentMsgs = collected.messages.filter((m) => m.at >= hourAgoMs)
    const recentAgents = agentNodes.filter((n) => (n.updatedAt || 0) >= hourAgoMs)
    let recentLedgerCount = 0
    const ledgerHighlights: string[] = []
    const kindIcon = (k: string) =>
      k === 'answer'
        ? '✓'
        : k === 'sent'
          ? '↗'
          : k === 'block'
            ? '⚠'
            : k === 'reported'
              ? '✔'
              : k === 'dispatch'
                ? '▶'
                : k === 'handoff'
                  ? '⇄'
                  : k === 'worker_done'
                    ? '★'
                    : '•'

    try {
      const ledgerEvents = readLedger(paths).filter((e) => e.at >= hourAgoMs)
      recentLedgerCount = ledgerEvents.length
      for (const ev of ledgerEvents.slice(-5).reverse()) {
        ledgerHighlights.push(`${kindIcon(ev.kind)} ${ev.project} (${ev.ids.join(', ')})`)
      }
    } catch {
      // already surfaced via briefings error if corrupt
    }

    const msgHighlights = recentMsgs
      .filter((m) => m.type === 'handoff' || m.type === 'worker_done' || m.type === 'dispatch')
      .slice(0, 5)
      .map((m) => `${kindIcon(m.type)} ${m.subject}`)

    const lastHourHighlights = [...ledgerHighlights, ...msgHighlights].slice(0, 6)

    const workingNodes = agentNodes.filter((n) => n.state === 'working')
    const pausedState = readPausedState(paths)
    const pausedProjectSet = new Set(pausedState.projects)
    const pausedAgentSet = new Set(pausedState.agents)

    const markDescendantsPaused = (nodeId: string, visited = new Set<string>()) => {
      if (visited.has(nodeId)) return
      visited.add(nodeId)
      const node = collected.nodes[nodeId]
      if (!node) return
      node.paused = true
      node.badge = 'paused'
      for (const cid of node.childrenIds || []) {
        markDescendantsPaused(cid, visited)
      }
    }

    for (const node of Object.values(collected.nodes)) {
      if (node.kind === 'project') {
        const slug = node.label.toLowerCase().replace(/[^a-z0-9-]+/g, '-')
        if (pausedProjectSet.has(slug)) {
          markDescendantsPaused(node.id)
        }
      } else if (node.kind === 'agent') {
        const pauseKey = node.terminalHandle || node.id
        if (pausedAgentSet.has(pauseKey) || pausedAgentSet.has(node.id)) {
          markDescendantsPaused(node.id)
        }
      }
    }

    const eligibleBriefingProjects = briefings.filter(
      (b) => !pausedProjectSet.has(b.project) && b.eligible && (b.pendingDrafts.length > 0 || b.unreportedAudits.length > 0)
    )
    const uncoveredProjects = activeCoverage
      .filter((c) => !pausedProjectSet.has(c.project.toLowerCase().replace(/[^a-z0-9-]+/g, '-')) && c.working === 0 && c.waiting === 0)
      .map((c) => c.project)

    const nextHighlights: string[] = []
    for (const wn of workingNodes.slice(0, 4)) {
      nextHighlights.push(`▶ ${wn.workspaceName || wn.host}: ${wn.label}`)
    }
    for (const eb of eligibleBriefingProjects.slice(0, 3)) {
      nextHighlights.push(
        `💬 ${eb.project}: ${eb.pendingDrafts.length} draft(s), ${eb.unreportedAudits.length} audit(s)`
      )
    }
    for (const b of briefings.filter((x) => x.activeBlockers.length > 0).slice(0, 3)) {
      nextHighlights.push(`⚠ ${b.project}: ${b.activeBlockers.join(', ')}`)
    }

    let tickets: NonNullable<SupervisorSnapshot['tickets']> = []
    try {
      const fsMod = await import('node:fs')
      const pathMod = await import('node:path')
      let opBaseUrl = (process.env.OPENPROJECT_URL || '').trim().replace(/\/+$/, '').replace(/\/api\/v3$/i, '')
      if (!opBaseUrl) {
        const envPath = pathMod.join(paths.home, '.env')
        if (fsMod.existsSync(envPath)) {
          const m = fsMod.readFileSync(envPath, 'utf8').match(/^(?:export\s+)?OPENPROJECT_URL=(.+)$/m)
          if (m) opBaseUrl = m[1].trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').replace(/\/api\/v3$/i, '')
        }
      }
      if (fsMod.existsSync(paths.openprojectIndexPath)) {
        const rawIdx = JSON.parse(fsMod.readFileSync(paths.openprojectIndexPath, 'utf8')) as Record<string, any[]>
        const covSlugs = activeCoverage.map((c) => c.project)
        const statusRank = (st: string) => (/hold|block/i.test(st) ? 0 : /progress|scheduled|active/i.test(st) ? 1 : 2)
        tickets = Object.entries(rawIdx)
          .filter(([, row]) => Array.isArray(row) && row[1])
          .map(([rawId, row]) => {
            const rawScope = String(row[0] || 'unassigned')
            const matchedProj = covSlugs.find((slug) => opScopeMatchesProject(rawScope, slug)) || rawScope
            const isNum = /^\d+$/.test(rawId)
            const id = isNum ? `OP${rawId}` : rawId
            const explicitUrl = typeof row[5] === 'string' && row[5] ? row[5] : null
            const url = explicitUrl || (isNum && opBaseUrl ? `${opBaseUrl}/work_packages/${rawId}` : null)
            const src = (row[6] as any) || (isNum ? 'openproject' : 'other')
            return {
              id,
              project: matchedProj,
              rawScope,
              title: String(row[1] || ''),
              status: String(row[2] || 'Open'),
              owner: String(row[3] || 'Unassigned'),
              updatedAt: typeof row[4] === 'string' ? row[4] : null,
              url,
              source: src
            }
          })
          .sort((a, b) => statusRank(a.status) - statusRank(b.status) || a.id.localeCompare(b.id, undefined, { numeric: true }))
      }
    } catch {
      // ignore ticket index read errors
    }

    const snapshot: SupervisorSnapshot = {
      generatedAt: nowMs,
      hosts: collected.hosts,
      nodes: collected.nodes,
      rootId: collected.rootId,
      relationships: collected.relationships,
      unlinkedMessageCount: collected.unlinkedMessageCount,
      messages: collected.messages,
      clock,
      paused: pausedState,
      briefings,
      hourlySummary: {
        lastHour: {
          activeAgents: recentAgents.filter((n) => n.state === 'working').length,
          completedAgents: recentAgents.filter((n) => n.state === 'done' || n.state === 'idle').length,
          messageCount: recentMsgs.length,
          ledgerEvents: recentLedgerCount,
          highlights: lastHourHighlights
        },
        nextHour: {
          inFlightCount: workingNodes.length,
          eligibleBriefings: eligibleBriefingProjects.length,
          pendingDecisions,
          activeBlockers,
          uncoveredProjects: uncoveredProjects.slice(0, 10),
          highlights: nextHighlights.slice(0, 6)
        }
      },
      coverage: collected.coverage,
      unmappedAgents: collected.unmappedAgents,
      ignoredFolderAgents: collected.ignoredFolderAgents,
      planCoverage,
      latestReview,
      tickets,
      summary: {
        totalAgents: agentNodes.length,
        working,
        waiting,
        idle,
        errors,
        projectsCovered,
        projectsTotal: activeCoverage.length,
        pendingDecisions,
        activeBlockers
      },
      errors: [...snapshotErrors, ...collected.errors]
    }

    const cleanSnapshot: SupervisorSnapshot = JSON.parse(JSON.stringify(snapshot))
    latestSnapshot = cleanSnapshot
    await updateStatusBar(cleanSnapshot)
    try {
      // Post small signal only (stay well below 256 KiB post limit)
      orca.panels.post('supervisor.changed', { generatedAt: cleanSnapshot.generatedAt })
    } catch {
      // ignore if no panels open
    }
    return cleanSnapshot
  }

  let buildSeq = 0
  const buildSnapshot = async (forceFresh = false): Promise<SupervisorSnapshot> => {
    const targetSeq = forceFresh ? ++buildSeq : buildSeq
    if (inFlight) {
      if (forceFresh) rebuildQueued = true
      const first = await inFlight
      if (!forceFresh) return first
    }
    while ((inFlight || rebuildQueued || buildSeq >= targetSeq) && !disposed) {
      if (inFlight) {
        await inFlight
        continue
      }
      rebuildQueued = false
      const currentSeq = ++buildSeq
      inFlight = buildSnapshotOnce()
      try {
        latestSnapshot = await inFlight
      } finally {
        inFlight = null
      }
      if (!rebuildQueued && currentSeq >= targetSeq) break
    }
    return latestSnapshot!
  }

  const scheduleRefresh = () => {
    if (disposed || deps.disableTimers) return
    if (refreshTimer) clearTimeout(refreshTimer)
    const panelActive = Date.now() - lastPanelPing < 30_000
    const delayMs = panelActive ? settings.refreshSeconds * 1000 : 60_000
    refreshTimer = setTimeout(() => {
      if (disposed) return
      void buildSnapshot(false)
        .catch((err) => orca.log(`Refresh failed: ${err?.message || err}`))
        .finally(() => scheduleRefresh())
    }, delayMs)
    refreshTimer.unref?.()
  }

  const runSafeTick = async (mode: 'auto' | 'tick' | 'self-review' | 'compact', skipLockCheck = false) => {
    if (tickInFlight) {
      return { action: 'skipped', message: 'A supervisor tick is already in progress.' }
    }
    tickInFlight = true
    if (latestSnapshot?.clock) {
      latestSnapshot.clock.cycleRunning = true
      try {
        orca.panels.post('supervisor.changed', { generatedAt: Date.now() })
      } catch {
        // ignore if no panels open
      }
    }
    let tempLock: ChildProcess | null = null
    try {
      if (!skipLockCheck && !clockLockHolder) {
        try {
          tempLock = await acquireLock(paths)
        } catch (err: any) {
          return { action: 'skipped', message: err?.message || 'External clock holds clock.lock; skipping.' }
        }
      }
      const res = await executeSupervisorTick(settings, mode, {
        paths,
        cli,
        lastReviewSentAtMs,
        skipLockCheck: true
      })
      if (res.reviewSentAtMs) {
        lastReviewSentAtMs = res.reviewSentAtMs
        try {
          fs.mkdirSync(paths.stateDir, { recursive: true })
          fs.writeFileSync(lastReviewFile, String(lastReviewSentAtMs), 'utf8')
        } catch {
          // ignore
        }
      }
      if (res.launchedHandle) {
        settings.supervisorTerminal = res.launchedHandle
        void orca.settings.set('supervisorTerminal', res.launchedHandle).catch(() => {})
      }
      if (!((mode === 'self-review' || mode === 'compact') && res.action === 'skipped')) {
        lastTickAt = Date.now()
        lastTickMessage = res.message
      }
      return res
    } finally {
      releaseLock(tempLock)
      tickInFlight = false
    }
  }

  const stopClockLoop = () => {
    if (clockTimer) {
      clearInterval(clockTimer)
      clockTimer = null
    }
    if (maintenanceTimer) {
      clearInterval(maintenanceTimer)
      maintenanceTimer = null
    }
    releaseLock(clockLockHolder)
    clockLockHolder = null
  }

  let clockSyncQueue: Promise<void> = Promise.resolve()
  const syncClockLoop = () => {
    clockSyncQueue = clockSyncQueue.then(async () => {
      if (disposed || deps.disableTimers) return
      if (!settings.clockEnabled) {
        stopClockLoop()
        return
      }
      if (!clockLockHolder) {
        let acquired: ChildProcess
        try {
          acquired = await acquireLock(paths)
        } catch (err: any) {
          lastTickAt = Date.now()
          lastTickMessage = err?.message || 'clock.lock held externally'
          orca.log(`Cannot start built-in clock: ${lastTickMessage}`)
          settings.clockEnabled = false
          void orca.settings.set('clockEnabled', false).catch(() => {})
          return
        }
        if (disposed || !settings.clockEnabled) {
          releaseLock(acquired)
          stopClockLoop()
          return
        }
        clockLockHolder = acquired
      }

      if (!clockTimer) {
        const ms = settings.intervalSeconds * 1000
        clockTimer = setInterval(() => {
          if (disposed || !settings.clockEnabled) return
          void runSafeTick('auto', true)
            .then((res) => {
              orca.log(`Clock tick (${res.action}): ${res.message}`)
              return buildSnapshot(true)
            })
            .catch((err) => {
              lastTickAt = Date.now()
              lastTickMessage = `Error: ${err?.message || err}`
              orca.log(`Clock tick error: ${err?.message || err}`)
            })
        }, ms)
        clockTimer.unref?.()
      }

      let maintenanceSkipCount = 0
      let maintenanceNextAt = 0
      if (!maintenanceTimer) {
        // 5s maintenance poll matching orca-supervisor-tick.py for 6th-cycle review -> 30s grace -> /compact
        maintenanceTimer = setInterval(() => {
          if (disposed || !settings.clockEnabled || tickInFlight || Date.now() < maintenanceNextAt) return
          try {
            const dueMode = isSelfReviewDue(paths)
              ? 'self-review'
              : isCompactionDue(paths, lastReviewSentAtMs)
                ? 'compact'
                : null
            if (!dueMode) {
              maintenanceSkipCount = 0
              maintenanceNextAt = 0
              return
            }
            void runSafeTick(dueMode, true)
              .then((res) => {
                if (res.action === 'skipped') {
                  maintenanceSkipCount = Math.min(maintenanceSkipCount + 1, 3)
                  const backoffMs = maintenanceSkipCount === 1 ? 15_000 : maintenanceSkipCount === 2 ? 30_000 : 60_000
                  maintenanceNextAt = Date.now() + backoffMs
                  return
                }
                maintenanceSkipCount = 0
                maintenanceNextAt = 0
                return buildSnapshot(true)
              })
              .catch(() => {})
          } catch {
            // ignore read errors in maintenance poll
          }
        }, 5000)
        maintenanceTimer.unref?.()
      }
    })
    return clockSyncQueue
  }

  // Panel Request Handlers
  orca.panels.handle('supervisor.launchSettings', async () => ({
    selection: readSelection(paths), agents: await tools(cli)
  }))
  orca.panels.handle('supervisor.models', async (input: any) => models(cli, String(input?.agent || '')))
  orca.panels.handle('supervisor.saveLaunch', async (input: any) =>
    saveSelection(paths, cli, {
      agent: String(input?.agent || ''),
      model: String(input?.model || ''),
      effort: String(input?.effort || '')
    })
  )

  const settingsReady = deps.disableTimers ? Promise.resolve() : loadSettings()

  orca.panels.handle('supervisor.snapshot', async () => {
    lastPanelPing = Date.now()
    await settingsReady
    if (latestSnapshot) return latestSnapshot as any
    return (await buildSnapshot(false)) as any
  })

  orca.panels.handle('supervisor.refresh', async () => {
    lastPanelPing = Date.now()
    await settingsReady
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.tick', async (input: any) => {
    lastPanelPing = Date.now()
    const mode = String(input?.mode || 'auto')
    if (!['auto', 'tick', 'self-review', 'compact'].includes(mode)) {
      throw new Error(`Invalid tick mode: ${mode}`)
    }
    const res = await runSafeTick(mode as any, Boolean(clockLockHolder))
    const snap = await buildSnapshot(true)
    if (res.action === 'tick' && !deps.disableTimers && !disposed) {
      const followUp = setTimeout(() => {
        if (!disposed) void buildSnapshot(true).catch(() => {})
      }, 2000)
      followUp.unref?.()
    }
    return { ...res, snapshot: snap } as any
  })

  orca.panels.handle('supervisor.togglePause', async (input: any) => {
    lastPanelPing = Date.now()
    const kind = input?.kind === 'project' ? 'project' : input?.kind === 'agent' ? 'agent' : null
    const id = String(input?.id || '').trim()
    if (!kind || !id) throw new Error('Valid kind (project|agent) and id are required')
    const res = togglePausedItem(kind, id, paths)
    const snap = await buildSnapshot(true)
    return { ...res, snapshot: snap } as any
  })

  orca.panels.handle('supervisor.toggleClock', async (input: any) => {
    lastPanelPing = Date.now()
    const next = typeof input?.enabled === 'boolean' ? input.enabled : !settings.clockEnabled
    await orca.settings.set('clockEnabled', next)
    settings.clockEnabled = next
    await syncClockLoop()
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.setSupervisorProject', async (input: any) => {
    lastPanelPing = Date.now()
    const project = String(input?.project || '').trim()
    settings.supervisorProject = project
    await orca.storage.set('supervisor.project', project).catch(() => {})
    await orca.settings.set('supervisorProject', project).catch(() => {})
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.setPromptVersion', async (input: any) => {
    lastPanelPing = Date.now()
    const version = String(input?.version || '')
    if (version === '__custom__') {
      createCustomPromptVersion(String(input?.text || ''), paths)
    } else {
      switchPromptVersion(version, paths)
    }
    return (await buildSnapshot(true)) as any
  })

  orca.panels.handle('supervisor.briefingAction', async (input: any) => {
    lastPanelPing = Date.now()
    const cmd = String(input?.cmd || '')
    if (!['sent', 'answer', 'block', 'reported'].includes(cmd)) {
      throw new Error(`Invalid briefing command: ${cmd}`)
    }
    const ids = Array.isArray(input?.ids)
      ? input.ids.map(String)
      : String(input?.ids || '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
    const action = typeof input?.action === 'string' ? input.action : undefined
    const res = await recordBriefingAction(
      {
        cmd: cmd as any,
        project: String(input?.project || ''),
        ids,
        detail: String(input?.detail || ''),
        action,
        excludedProjects: settings.excludedProjects,
        supervisorTerminal: settings.supervisorTerminal
      },
      paths,
      cli
    )
    if (cmd === 'answer' && action !== 'hold') {
      const opUpdated = await updateOpenProjectTicketsOnAnswer(ids, String(input?.detail || ''), paths, cli, action)
      if (opUpdated.length > 0) {
        res.message = `${res.message ? res.message + ' · ' : ''}Issues updated: ${opUpdated.join(', ')}`
      }
    }
    const snap = await buildSnapshot(true)
    return { ...res, snapshot: snap } as any
  })

  orca.panels.handle('supervisor.refreshOpenProject', async () => {
    lastPanelPing = Date.now()
    if (opIndexInFlight) {
      throw new Error('Issue index refresh is already running')
    }
    opIndexInFlight = true
    try {
      const res = await refreshOpenProjectIndex(paths, cli)
      const snap = await buildSnapshot(true)
      return { ...res, snapshot: snap } as any
    } finally {
      opIndexInFlight = false
    }
  })

  let cachedHomeWsId = ''
  const resolveHomeWorkspaceId = async (): Promise<string> => {
    if (cachedHomeWsId) return cachedHomeWsId
    try {
      const wtRes = await cli(['worktree', 'list', '--environment', 'local', '--limit', '2000'])
      const homeWt = (wtRes?.worktrees || []).find((w: any) => w.path === paths.home && w.id)
      if (homeWt?.id) {
        cachedHomeWsId = String(homeWt.id)
        return cachedHomeWsId
      }
    } catch {
      // ignore
    }
    try {
      const res = await cli(['project', 'list', '--environment', 'local'])
      const folderProj = (res?.projects || []).find(
        (p: any) =>
          p.kind === 'folder' && (p.folderPath === paths.home || p.displayName === '~' || p.name === '~')
      )
      if (folderProj) {
        const repoId = Array.isArray(folderProj.sourceRepoIds) && folderProj.sourceRepoIds[0]
          ? String(folderProj.sourceRepoIds[0])
          : String(folderProj.id || '').replace(/^repo:/, '')
        if (repoId) {
          cachedHomeWsId = `${repoId}::${paths.home}`
          return cachedHomeWsId
        }
      }
    } catch {
      // ignore
    }
    return `folder:${paths.home}`
  }

  orca.panels.handle('supervisor.openBlockerEditor', async (input: any) => {
    lastPanelPing = Date.now()
    const project = String(input?.project || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
    if (!project) throw new Error('Project name is required')
    const snap = latestSnapshot ?? (await buildSnapshot(false))
    // Re-read briefing state from disk: the cached snapshot can predate the latest ledger answers.
    const brief = getBriefingStatuses(settings.excludedProjects, paths).find((b) => b.project === project)
    const ledgerEvents = readLedger(paths).filter((e) => e.project === project)

    const fs = await import('node:fs')
    const pathMod = await import('node:path')
    const { execFile } = await import('node:child_process')

    let opIndex: Record<string, any[]> = {}
    try {
      if (fs.existsSync(paths.openprojectIndexPath)) {
        opIndex = JSON.parse(fs.readFileSync(paths.openprojectIndexPath, 'utf8'))
      }
    } catch {
      // ignore
    }

    const blockers = (brief?.activeBlockers || []).map((bid) => describeBlocker(bid, ledgerEvents, opIndex))

    const projNode = Object.values(snap.nodes).find(
      (n) => n.kind === 'project' && n.label.toLowerCase().replace(/[^a-z0-9-]+/g, '-') === project
    )
    const recentAgents = (projNode?.childrenIds || [])
      .map((id) => snap.nodes[id])
      .filter(Boolean)
      .map((a) => ({ label: a.label, state: a.state, branch: a.branch || null }))

    const termHandles = new Set(
      (projNode?.childrenIds || []).map((id) => snap.nodes[id]?.terminalHandle).filter(Boolean)
    )
    const recentMessages = snap.messages
      .filter((m) => termHandles.has(m.from) || termHandles.has(m.to) || m.subject.toLowerCase().includes(project))
      .slice(0, 8)

    // Resolve task/reference IDs, commit hashes, section refs, and acronyms to plain-English explanations
    const taskDescriptions: Record<string, string> = {}
    const planPath = pathMod.join(paths.plansDir, `${project}.md`)
    const planLines = fs.existsSync(planPath) ? fs.readFileSync(planPath, 'utf8').split(/\r?\n/) : []
    const worktreeDir =
      projNode?.worktreePath ||
      (projNode?.childrenIds || []).map((id) => snap.nodes[id]?.worktreePath).find(Boolean) ||
      ''
    const repoDir = worktreeDir || pathMod.join(paths.home, 'Developer', project)

    const BUILTIN_TERMS: Record<string, string> = {
      'NO-GO': 'Stop / do not proceed: safety or verification gates have not been cleared.',
      etcd: 'Distributed key-value store used by Kubernetes for cluster state.',
      PXE: 'Preboot Execution Environment (network-boot provisioning for bare-metal servers).',
      PBS: 'Proxmox Backup Server (encrypted incremental VM/host backups).',
      CRDB: 'CockroachDB (distributed SQL database).',
      ET: 'Eastern Time (America/New_York timezone).',
      VM: 'Virtual Machine.',
      QA: 'Quality Assurance / verification testing.',
      UI: 'User Interface.',
      DB: 'Database.',
      WIP: 'Work in progress (active branch or pull request not yet ready to merge).',
      CI: 'Continuous Integration automated build and test checks.'
    }

    const idsToResolve = new Set<string>()
    const hexCommits = new Set<string>()
    const extractRefsFromText = (text: string) => {
      for (const m of text.matchAll(/\b(?:OP|WP)[ #:-]*(\d+(?:\/\d+)*)\b/gi)) {
        const prefix = m[0].slice(0, 2).toUpperCase()
        for (const num of m[1].split('/')) idsToResolve.add(`${prefix}${num}`)
      }
      for (const m of text.matchAll(/\bPR[ #:-]*(\d+)\b/gi)) idsToResolve.add(`PR${m[1]}`)
      for (const m of text.matchAll(/\b(?:G\d+|B\d+|T\d+|[A-Z]{2,}-[A-Z0-9-]+)\b/g)) idsToResolve.add(m[0])
      for (const m of text.matchAll(/\b([0-9a-f]{7,12})\b/gi)) {
        if (/[a-f]/i.test(m[1]) && /\d/.test(m[1])) hexCommits.add(m[1])
      }
      for (const term of Object.keys(BUILTIN_TERMS)) {
        if (new RegExp(`\\b${term}\\b`, 'i').test(text)) {
          taskDescriptions[term] = BUILTIN_TERMS[term]
        }
      }
      for (const m of text.matchAll(/§\s*(\d+)/g)) {
        taskDescriptions[`§${m[1]}`] = `Section ${m[1]} of the ${project} implementation plan.`
      }
    }

    for (const b of blockers) {
      idsToResolve.add(b.id)
      extractRefsFromText(b.detail)
    }
    for (const d of brief?.pendingDrafts || []) {
      idsToResolve.add(String(d.id))
      const tList = Array.isArray(d.tasks) ? d.tasks : String(d.tasks || '').split(/[,\s]+/)
      for (const t of tList) {
        const clean = t.trim()
        if (clean) idsToResolve.add(clean)
      }
      extractRefsFromText(`${d.evidence || ''} ${d.question || ''} ${d.recommendation || ''} ${d.impact || ''} ${d.parallel || ''}`)
    }
    for (const ev of ledgerEvents.slice(-8)) {
      extractRefsFromText(`${(ev.ids || []).join(' ')} ${ev.detail}`)
    }
    for (const m of recentMessages) extractRefsFromText(`${m.subject} ${m.body}`)
    for (const a of recentAgents) extractRefsFromText(a.label)

    const findPlanNote = (refId: string): string => {
      const numOnly = refId.replace(/^OP/i, '')
      const escaped = refId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const alt = /^\d+$/.test(numOnly) ? `(?:${escaped}|OP-?${numOnly})` : escaped
      const re = new RegExp(`(?:^|\\b|\\[|\\*|\\|\\s*)${alt}(?:\\b|\\]|\\*|:|\\s*·)`, 'i')
      const hits = planLines.filter((line) => re.test(line) && line.trim().length > refId.length + 6)
      if (hits.length === 0) return ''
      const best =
        hits.find((l) => l.trim().startsWith('|') && /hold|block|await|require|leave|verify|reopen/i.test(l)) ||
        hits.find((l) => /hold|block|await|require|leave|verify|reopen/i.test(l)) ||
        hits.find((l) => new RegExp(`\\b${alt}\\s+(?:requires|is|means|expects|blocks|—|:)`, 'i').test(l)) ||
        hits[0]
      const trimmed = best.trim()
      if (trimmed.startsWith('|')) {
        const cols = trimmed.split('|').map((c) => c.trim()).filter(Boolean)
        return cols.length > 0 ? cols[cols.length - 1] : trimmed
      }
      return trimmed.replace(/^[-*]\s+/, '')
    }

    for (const refId of idsToResolve) {
      const opMatch = refId.match(/^(?:OP|WP)[ #:-]*(\d+)$/i)
      if (opMatch && opIndex[opMatch[1]]) {
        const row = opIndex[opMatch[1]]
        const assignee = row[3] ? `, Assignee: ${row[3]}` : ''
        const planNote = findPlanNote(refId)
        taskDescriptions[refId] = `OpenProject ticket #${opMatch[1]}: "${row[1]}" (Status: ${row[2]}${assignee})${planNote ? ` — ${planNote}` : ''}`
        continue
      }
      const escaped = refId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`(?:^|\\b|\\[|\\*)${escaped}(?:\\b|\\]|\\*|:)`, 'i')
      const hits = planLines.filter((line) => re.test(line) && line.trim().length > refId.length + 6)
      if (hits.length > 0) {
        const best =
          hits.find((l) => new RegExp(`\\b${escaped}\\s+(?:requires|is|means|expects|blocks|—|:)`, 'i').test(l)) ||
          hits[0]
        taskDescriptions[refId] = best.replace(/^[\s#*-]+/, '').trim().slice(0, 360)
      } else {
        const dashNum = refId.match(/^[A-Z]+-(\d+)$/)?.[1]
        if (dashNum && opIndex[dashNum]) {
          const row = opIndex[dashNum]
          const assignee = row[3] ? `, Assignee: ${row[3]}` : ''
          taskDescriptions[refId] = `OpenProject ticket #${dashNum}: "${row[1]}" (Status: ${row[2]}${assignee})`
        } else if (refId.includes('-')) {
          const parts = refId.split('-').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).filter(Boolean)
          const kwHit = parts.length
            ? planLines.find((line) => parts.every((p) => new RegExp(`\\b${p}\\b`, 'i').test(line)))
            : undefined
          if (kwHit) {
            taskDescriptions[refId] = kwHit.replace(/^[\s#*-]+/, '').trim().slice(0, 360)
          }
        }
      }
    }

    if (hexCommits.size > 0 && fs.existsSync(repoDir)) {
      const hashes = Array.from(hexCommits)
      await Promise.all(
        hashes.map(
          (hash) =>
            new Promise<void>((resolve) => {
              execFile(
                'git',
                ['-C', repoDir, 'log', '-1', '--format=%h: %s (%ar)', hash],
                { timeout: 1500, encoding: 'utf8' },
                (err, stdout) => {
                  const out = !err && stdout ? stdout.trim() : ''
                  taskDescriptions[hash] = out
                    ? `Git commit ${out}`
                    : `Short identifier ${hash} (agent session or commit reference).`
                  resolve()
                }
              )
            })
        )
      )
    }
    for (const hash of hexCommits) {
      if (!taskDescriptions[hash]) {
        taskDescriptions[hash] = `Short identifier ${hash} (agent session or commit reference).`
      }
    }

    // Build a plain business-language summary for each blocker (no commit hashes, markdown, or code jargon)
    const stripTech = (s: string) =>
      s
        .replace(/[*`|]/g, '')
        .replace(/\b[0-9a-f]{7,12}\b/gi, '')
        .replace(/§\s*\d+/g, '')
        .replace(/\s{2,}/g, ' ')
        .trim()

    const enrichedBlockers = blockers.map((b) => {
      const ticketNums = new Set<string>()
      if (/^OP\d+$/i.test(b.id)) ticketNums.add(b.id.slice(2))
      for (const m of b.detail.matchAll(/\b(?:OP|WP|OpenProject)[ #:-]*(\d+(?:\/\d+)*)\b/gi)) {
        const rawNums = m[1] || ''
        for (const n of rawNums.split('/')) {
          if (n) ticketNums.add(n)
        }
      }

      const ticketDetails: string[] = []
      const assignees = new Set<string>()
      for (const n of ticketNums) {
        if (opIndex[n]?.[1]) {
          const title = String(opIndex[n][1])
          const status = opIndex[n][2] ? ` (${opIndex[n][2]})` : ''
          ticketDetails.push(`${title}${status}`)
          if (opIndex[n][3]) assignees.add(String(opIndex[n][3]))
        }
      }

      const humanizeTech = (text: string): string =>
        stripTech(text)
          .replace(/\bPRs?\b/g, 'change request')
          .replace(/\bCI\b/g, 'automated build checks')
          .replace(/\bfmt,\s*clippy\b/gi, 'formatting and code-quality checks')
          .replace(/\bdisposition\b/gi, 'final decision')
          .replace(/\bmain\b/g, 'the main codebase')
          .replace(/\s*\(OpenProject #\d+.*?\)/gi, '')
          .replace(/\s*\(On hold\)/gi, '')
          .trim()

      const planReasonRaw = findPlanNote(b.id)
      const combined = `${b.detail} ${planReasonRaw}`.toLowerCase()
      const sentences: string[] = []
      let businessTitle = b.id
      let confidence = 75
      let recommendation = ''
      let options: Array<{ label: string; pros: string; cons: string }> = []

      const stripDecisionPrefix = (text: string): string =>
        text.replace(/^\s*decision\s*(?:\([^)]*\))?\s*:\s*/i, '').trim()

      const makeShortBusinessTitle = (text: string): string => {
        const cleaned = stripDecisionPrefix(humanizeTech(text))
          .replace(/^backlog:\s*/i, '')
          .replace(/^\[[^\]]+\]\s*/g, '')
          .replace(/['’]s\b/gi, '')
          .replace(/[()?:;"'.,/\\]+/g, ' ')
          .trim()
        const stop = new Set([
          'the', 'a', 'an', 'and', 'or', 'for', 'of', 'to', 'in', 'on', 'at', 'by',
          'from', 'with', 'is', 'are', 'was', 'were', 'be', 'been', 'does', 'do',
          'did', 'should', 'would', 'could', 'can', 'will', 'also', 'after', 'before',
          'into', 'under', 'over', 'about', 'that', 'this', 'these', 'those', 'its', 'it'
        ])
        const words = cleaned.split(/\s+/).filter(Boolean)
        const meaningful = words.filter((w) => !stop.has(w.toLowerCase()))
        const chosen = (meaningful.length >= 3 ? meaningful : words).slice(0, 5)
        if (chosen.length === 0) return 'Blocked Item'
        return chosen
          .map((w) => (w.length <= 3 && /^[A-Z0-9-]+$/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
          .join(' ')
      }

      const ownerLabel = assignees.size > 0 ? Array.from(assignees).join(', ') : 'the assigned engineer'
      const rawTopic = stripDecisionPrefix(
        ticketDetails.length > 0
          ? humanizeTech(ticketDetails[0])
          : planReasonRaw
            ? humanizeTech(planReasonRaw).slice(0, 140)
            : humanizeTech(b.detail).slice(0, 140)
      )
      const shortTopic = rawTopic.length > 100 ? `${rawTopic.slice(0, 97)}...` : rawTopic
      const shortTitle = makeShortBusinessTitle(rawTopic)
      const itemSummary = stripDecisionPrefix(
        ticketDetails.length > 0
          ? humanizeTech(ticketDetails.slice(0, 3).join('; '))
          : planReasonRaw
            ? humanizeTech(planReasonRaw).slice(0, 240)
            : taskDescriptions[b.id]
              ? humanizeTech(taskDescriptions[b.id]).slice(0, 220)
              : shortTopic
      )
      const isDecisionQuestion = /\bdecision\s*(?:\([^)]*\))?\s*:/i.test(b.detail) || /\?\s*$/.test(rawTopic)

      const triageRaw = typeof (b as any).triageComment === 'string' ? (b as any).triageComment.trim() : ''
      const triageClean = triageRaw ? humanizeTech(triageRaw.replace(/\*\*/g, '')) : ''
      const isTriageInfoRequest =
        Boolean(triageClean) &&
        /\b(?:must answer|still has to decide|need(?:s)? (?:your|human|owner|an?) (?:answer|decision|input|confirmation)|provide|specify|clarify|\(a\)|\(1\)|\?)\b/i.test(
          triageRaw
        )

      if (isTriageInfoRequest) {
        businessTitle = shortTitle
        confidence = 80
        sentences.push(`Task: ${itemSummary}.`)
        sentences.push(`Triage information requested: ${triageClean}`)
        recommendation = `Provide the requested information in the response field below so ${ownerLabel} can proceed.`
        options = [
          {
            label: `Keep "${shortTopic}" on hold until the requested information is provided`,
            pros: 'Prevents guessing or acting on incomplete requirements.',
            cons: `Leaves "${shortTopic}" paused until you supply the requested details.`
          }
        ]
      } else if (/archive access|closed .*pr|late findings|cursor/.test(combined)) {
        businessTitle = 'Archive Access for Past Reviews'
        confidence = 80
        sentences.push(
          'An automated code-review tool left late comments on a previously closed change, and the team needs to check whether any of those issues still affect the live product.'
        )
        sentences.push(
          'Work is blocked because the team does not currently have access to the historical archive where those review comments are stored.'
        )
        sentences.push(
          'Decide whether to grant archive access so an engineer can complete the check, or close this follow-up as no longer needed.'
        )
        recommendation = `Grant archive access (or export the review comments) so ${ownerLabel} can verify whether any late findings still affect the live product.`
        options = [
          {
            label: 'Grant archive access and audit the past review comments',
            pros: 'Confirms whether any unreviewed comments found bugs still present in the live product.',
            cons: 'Requires granting or exporting archive access before work can resume.'
          },
          {
            label: 'Close this follow-up without checking the historical archive',
            pros: 'Clears the blocker immediately with no extra access setup.',
            cons: 'Leaves any unverified comments from the closed change unchecked.'
          }
        ]
      } else if (/ci job fails|pass locally|reopen diagnosis|leave disposition/.test(combined)) {
        businessTitle = 'Verify Merged Server Build Failure'
        confidence = 80
        sentences.push(
          'A code change passed all checks on the developer’s machine and was merged, but an automated server build check failed and the tracking item is still on hold.'
        )
        sentences.push(
          'Decide whether the team should re-open an investigation into the server build failure or close this item as resolved.'
        )
        recommendation = `Close this item as resolved if the merged code is working, or re-open the investigation if you want ${ownerLabel} to verify why the server build check failed.`
        options = [
          {
            label: 'Close as resolved (keep the merged change, skip re-investigation)',
            pros: 'Clears the hold immediately since the fix passed local checks and is already merged.',
            cons: 'Does not investigate why the automated server build check failed.'
          },
          {
            label: 'Re-open investigation into the server build check failure',
            pros: 'Identifies and fixes any underlying build or environment issue on the server.',
            cons: 'Spends engineering time investigating an already-merged change.'
          }
        ]
      } else if (isDecisionQuestion) {
        businessTitle = shortTitle
        confidence = 75
        const cleanQ = rawTopic.replace(/\?+$/, '').trim()
        const capQ = cleanQ.charAt(0).toUpperCase() + cleanQ.slice(1)
        sentences.push(`Question for you: ${capQ}?`)
        if (planReasonRaw) {
          sentences.push(`Context: ${humanizeTech(planReasonRaw).slice(0, 220)}.`)
        }
        if (/\bcover\b|\bapply\b|\binclude\b/i.test(cleanQ)) {
          recommendation = `Yes — apply the rule consistently unless you want an explicit exception for ${ownerLabel}.`
          options = [
            {
              label: `Yes — ${cleanQ} (enforce the rule)`,
              pros: 'Keeps policy enforcement consistent and avoids unapproved exceptions.',
              cons: 'May require extra setup (such as mirroring images internally) before work resumes.'
            },
            {
              label: `No — exempt this case (${cleanQ} does not apply)`,
              pros: `Unblocks ${ownerLabel} to proceed directly without extra mirroring or workarounds.`,
              cons: 'Leaves this case outside the restriction.'
            },
            {
              label: `Keep "${shortTopic}" on hold for now`,
              pros: 'Defers the policy call until you have more context.',
              cons: `Leaves ${ownerLabel} paused on this item.`
            }
          ]
        } else {
          recommendation = `Approve "${cleanQ}" if you want ${ownerLabel} to proceed, or choose No to close it without making the change.`
          options = [
            {
              label: `Yes — ${cleanQ}`,
              pros: `Authorizes the change and unblocks ${ownerLabel} to execute it.`,
              cons: 'Applies the change as proposed.'
            },
            {
              label: `No — do not ${cleanQ} (close without changing)`,
              pros: 'Leaves the current environment untouched and clears the ticket.',
              cons: 'Skips the proposed change.'
            },
            {
              label: `Keep "${shortTopic}" on hold for now`,
              pros: 'Defers the decision while other independent work continues.',
              cons: `Leaves ${ownerLabel} paused on this item.`
            }
          ]
        }
      } else if (/\b(?:conflict|disagree)\b.*\b(?:order|identity)\b/i.test(combined)) {
        businessTitle = shortTitle || 'Order & Identity Conflict'
        confidence = 75
        sentences.push(`Task: ${itemSummary}.`)
        sentences.push(
          'Two plans disagree on the order of changes or whether existing identities should be preserved. Choose which approach to follow so work can resume safely.'
        )
        recommendation = `Preserve existing identities unless you explicitly want a clean rebuild.`
        options = [
          {
            label: `Preserve existing identities and follow the incremental plan`,
            pros: 'Avoids breaking services that depend on current identities.',
            cons: 'Carries forward existing state rather than starting fresh.'
          },
          {
            label: `Rebuild from scratch with fresh identities`,
            pros: 'Produces a uniform setup with no legacy identity baggage.',
            cons: 'Risks disrupting dependent services unless they are updated together.'
          }
        ]
      } else if (/\bhold until\b|\bwait(?:ing)? (?:for|on|until)\b|\buntil\b.*\bpasses?\b/i.test(b.detail)) {
        businessTitle = shortTitle
        confidence = 75
        sentences.push(`Task: ${itemSummary}.`)
        if (planReasonRaw) {
          sentences.push(`Blocker status: ${humanizeTech(planReasonRaw).slice(0, 220)}.`)
        } else {
          sentences.push('This item is waiting on the stated prerequisite or verification run to pass before proceeding.')
        }
        recommendation = `Keep "${shortTopic}" on hold until the required check passes, or release the hold if you have already verified it.`
        options = [
          {
            label: `Keep "${shortTopic}" on hold until the prerequisite passes`,
            pros: 'Prevents premature changes while waiting on the required verification run.',
            cons: `Leaves "${shortTopic}" paused until the check completes.`
          },
          {
            label: `Release hold and proceed with "${shortTopic}" now`,
            pros: `Unblocks ${ownerLabel} to continue immediately.`,
            cons: 'Proceeds without waiting for the prerequisite check to complete.'
          }
        ]
      } else if (/deploy|deployment|release|publish|rollout/.test(combined) && !/\b(?:fail|failed|error|broken|do not|don't|never|block|hold|pending|incomplete)\b/.test(combined)) {
        businessTitle = shortTitle || 'Deployment Gate'
        confidence = 65
        sentences.push(`Task: ${itemSummary}. Work is paused at a deployment or release gate; review the technical note before proceeding.`)
        recommendation = `Review the readiness of "${shortTopic}" before approving deployment, or keep it on hold.`
        options = [
          {
            label: `Hold deployment of "${shortTopic}" until verified`,
            action: 'hold',
            pros: 'Prevents premature changes to live systems.',
            cons: `Delays release of "${shortTopic}".`
          },
          {
            label: `Approve deployment of "${shortTopic}" to live systems`,
            action: 'proceed',
            pros: `Releases "${shortTopic}" immediately.`,
            cons: 'Applies changes directly to live infrastructure.'
          }
        ]
      } else if (/approval|approve|permission|credential|secret|access/.test(combined)) {
        businessTitle = shortTitle || 'Authorization Required'
        confidence = 75
        sentences.push(`Task: ${itemSummary}. Work is paused pending your permission, credential approval, or policy sign-off.`)
        if (planReasonRaw && ticketDetails.length > 0) {
          sentences.push(`Next step once unblocked: ${humanizeTech(planReasonRaw).slice(0, 220)}.`)
        }
        recommendation = `Approve "${shortTopic}" (permission, access, or sign-off) so ${ownerLabel} can continue.`
        options = [
          {
            label: `Approve "${shortTopic}" and resume work`,
            pros: `Unblocks ${ownerLabel} to complete "${shortTopic}".`,
            cons: 'Grants the requested permission, access, or credential scope.'
          },
          {
            label: `Keep "${shortTopic}" on hold and continue other independent work`,
            pros: 'Maintains strict access boundaries until reviewed.',
            cons: `Leaves "${shortTopic}" paused.`
          }
        ]
      } else {
        businessTitle = shortTitle
        if (ticketDetails.length > 0) {
          sentences.push(`This item is on hold: ${humanizeTech(ticketDetails.slice(0, 3).join('; '))}.`)
        } else if (planReasonRaw) {
          sentences.push(`This item is on hold: ${humanizeTech(planReasonRaw).slice(0, 240)}.`)
        } else if (taskDescriptions[b.id]) {
          sentences.push(`This item is on hold: ${humanizeTech(taskDescriptions[b.id]).slice(0, 220)}.`)
        } else {
          sentences.push('This item is paused and awaiting your decision.')
        }
        if (planReasonRaw && ticketDetails.length > 0) {
          sentences.push(`Next step once unblocked: ${humanizeTech(planReasonRaw).slice(0, 220)}.`)
        }
        recommendation = `Approve "${shortTopic}" to unblock ${ownerLabel}, or keep it on hold while other work continues.`
        options = [
          {
            label: `Proceed with "${shortTopic}"`,
            pros: `Unblocks ${ownerLabel} to execute "${shortTopic}".`,
            cons: 'Proceeds under the current plan scope without further changes.'
          },
          {
            label: `Keep "${shortTopic}" on hold and focus on other work`,
            pros: 'Keeps parallel work moving while deferring this item.',
            cons: `Leaves "${shortTopic}" paused until you revisit it.`
          }
        ]
      }

      if (assignees.size > 0) {
        sentences.push(`Assigned to: ${Array.from(assignees).join(', ')}.`)
      }

      return {
        ...b,
        businessTitle,
        confidence,
        recommendation,
        options,
        plainSummary: sentences.join(' '),
        summaryTitle: stripTech(
          businessTitle === 'Decision Required' ? b.detail.replace(/\s*\(OpenProject #\d+.*?\)/i, '') : businessTitle
        )
      }
    })

    // Build Roadmap (In-Flight & Backlog) from live agents + OpenProject index for this project
    const roadmapInFlight: Array<{ id: string; title: string; status: string; owner: string }> = []
    const roadmapBacklog: Array<{ id: string; title: string; status: string; owner: string }> = []

    for (const a of (projNode?.childrenIds || []).map((id) => snap.nodes[id]).filter(Boolean)) {
      if (a.state === 'working' || a.state === 'waiting' || a.state === 'blocked') {
        roadmapInFlight.push({
          id: a.branch || a.agentType || 'agent',
          title: a.label,
          status: a.state,
          owner: a.agentType || 'agent'
        })
      }
    }

    for (const [opId, row] of Object.entries(opIndex)) {
      const scope = String(row[0] || '')
      if (!opScopeMatchesProject(scope, project)) continue
      const title = String(row[1] || '')
      const status = String(row[2] || 'Backlog')
      const owner = String(row[3] || 'Unassigned')
      const lowerStatus = status.toLowerCase()
      if (/closed|done|rejected|resolved/.test(lowerStatus)) continue
      const entry = {
        id: /^\d+$/.test(opId) ? `OP${opId}` : opId,
        title,
        status,
        owner,
        url: typeof row[5] === 'string' ? row[5] : undefined
      }
      if (/progress|review|scheduled|active/.test(lowerStatus)) {
        roadmapInFlight.push(entry)
      } else {
        roadmapBacklog.push(entry)
      }
    }

    const workingAgents = recentAgents.filter((a) => a.state === 'working')
    const waitingAgents = recentAgents.filter((a) => a.state === 'waiting' || a.state === 'blocked')
    const completedAgents = recentAgents.filter((a) => a.state === 'done' || a.state === 'idle')
    const businessLines: string[] = []
    businessLines.push(
      `${project} currently has ${workingAgents.length} active workstream${workingAgents.length === 1 ? '' : 's'}, ` +
        `${waitingAgents.length} waiting for input, and ${completedAgents.length} completed session${completedAgents.length === 1 ? '' : 's'}.`
    )
    businessLines.push(blockerCountLine(enrichedBlockers.length, brief?.pendingDrafts.length || 0))
    if (roadmapInFlight.length > 0) {
      const topInFlight = roadmapInFlight.slice(0, 3).map((r) => stripTech(r.title)).filter(Boolean)
      if (topInFlight.length > 0) {
        businessLines.push(`Active priorities underway: ${topInFlight.join('; ')}.`)
      }
    }
    const topBlocked = topBlockedLine(enrichedBlockers.map((b) => b.summaryTitle))
    if (topBlocked) businessLines.push(topBlocked)

    let openprojectUrl = (process.env.OPENPROJECT_URL || '').trim().replace(/\/+$/, '').replace(/\/api\/v3$/i, '')
    if (!openprojectUrl) {
      try {
        const envPath = pathMod.join(paths.home, '.env')
        if (fs.existsSync(envPath)) {
          const m = fs.readFileSync(envPath, 'utf8').match(/^(?:export\s+)?OPENPROJECT_URL=(.+)$/m)
          if (m) {
            openprojectUrl = m[1].trim().replace(/^["']|["']$/g, '').replace(/\/+$/, '').replace(/\/api\/v3$/i, '')
          }
        }
      } catch {
        // ignore
      }
    }

    fs.mkdirSync(paths.briefingsDir, { recursive: true })
    const filePath = pathMod.join(paths.briefingsDir, `${project}.mentat`)
    // Evidence for anything the previous briefing listed that this one no longer does.
    let resolvedSinceLastBriefing: ReturnType<typeof droppedSince> = []
    try {
      if (fs.existsSync(filePath)) {
        const prev = JSON.parse(fs.readFileSync(filePath, 'utf8')) as MentatPayload
        resolvedSinceLastBriefing = droppedSince(
          prev,
          {
            blockerIds: new Set(enrichedBlockers.map((b) => b.id)),
            decisionIds: new Set((brief?.pendingDrafts || []).map((d) => String(d.id)))
          },
          ledgerEvents,
          computeBlockerState(ledgerEvents, opIndex, project),
          Date.now()
        )
      }
    } catch (err: any) {
      orca.log(`openBlockerEditor: previous ${project}.mentat unreadable, no resolved list: ${err?.message || err}`)
    }

    const payload = {
      project,
      hasPlan: brief?.hasPlan ?? false,
      openprojectUrl,
      projectSummary: businessLines,
      blockers: enrichedBlockers,
      decisions: brief?.pendingDrafts || [],
      roadmap: {
        inFlight: roadmapInFlight,
        backlog: roadmapBacklog
      },
      taskDescriptions,
      recentAgents,
      recentMessages,
      recentLedger: ledgerEvents.slice(-8).reverse(),
      resolvedSinceLastBriefing,
      reconciledAt: Date.now()
    }

    const tmpMentat = `${filePath}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmpMentat, JSON.stringify(payload, null, 2), 'utf8')
    fs.renameSync(tmpMentat, filePath)

    // Open in Orca's editor pane if requested (path must be relative to the target workspace)
    if (input?.open !== false) {
      const homeWs = await resolveHomeWorkspaceId()
      const relPath = pathMod.relative(paths.home, filePath)
      await orca.host.call('editor.open', { workspaceId: homeWs, path: relPath })
    }
    return JSON.parse(JSON.stringify({ ok: true, path: filePath, data: payload })) as any
  })

  // Called by the .mentat editor whenever it loads a document: never show a stale briefing as current.
  orca.panels.handle('supervisor.reconcileBriefing', async (input: any) => {
    lastPanelPing = Date.now()
    const project = String(input?.project || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
    try {
      const res = await reconcileMentatFile(project, paths, input?.payload)
      return JSON.parse(JSON.stringify({ ok: true, changed: res.changed, written: res.written, data: res.data })) as any
    } catch (err: any) {
      const reason = String(err?.message || err)
      orca.log(`reconcileBriefing(${project}) failed: ${reason}`)
      return { ok: false, reason } as any
    }
  })

  orca.panels.handle('supervisor.openFile', async (input: any) => {
    lastPanelPing = Date.now()
    const rawTarget = String(input?.target || '').trim()
    const project = String(input?.project || '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
    if (!rawTarget) throw new Error('Target path or URL is required')

    if (/^https?:\/\//i.test(rawTarget)) {
      await cli(['tab', 'create', '--url', rawTarget])
      return { ok: true, kind: 'url' }
    }

    if (rawTarget.includes('..')) throw new Error('Invalid relative path')

    let absPath = rawTarget
    if (absPath.startsWith('~/')) {
      absPath = pathMod.join(paths.home, absPath.slice(2))
    } else if (!pathMod.isAbsolute(absPath)) {
      const candidates = [
        project ? pathMod.join(paths.home, 'Developer', project, absPath) : '',
        pathMod.join(paths.plansDir, absPath),
        pathMod.join(paths.home, absPath)
      ].filter(Boolean)
      absPath = candidates.find((c) => fs.existsSync(c)) || candidates[0]
    }
    absPath = pathMod.resolve(absPath)

    if (!fs.existsSync(absPath)) {
      throw new Error(`File not found: ${absPath}`)
    }

    const snap = latestSnapshot ?? (await buildSnapshot(false))
    const allowedRoots = [
      paths.plansDir,
      paths.briefingsDir,
      pathMod.join(paths.home, 'reports'),
      pathMod.join(paths.home, 'Developer')
    ]
    for (const n of Object.values(snap.nodes)) {
      if (n.worktreePath) allowedRoots.push(n.worktreePath)
      if (n.workspaceId && n.workspaceId.includes('::')) allowedRoots.push(n.workspaceId.split('::')[1])
    }
    const realAbs = fs.realpathSync(absPath)
    const isAllowed = allowedRoots.some((root) => {
      try {
        const realRoot = fs.realpathSync(root)
        return realAbs === realRoot || realAbs.startsWith(realRoot + pathMod.sep)
      } catch {
        return false
      }
    })
    if (!isAllowed) {
      throw new Error(`Path outside allowed workspaces/reports: ${rawTarget}`)
    }

    // Find the longest matching Orca workspace containing absPath, or fall back to home workspace
    let workspaceId = ''
    let relPath = ''
    let bestPrefixLen = -1

    for (const n of Object.values(snap.nodes)) {
      if (n.workspaceId && n.workspaceId.includes('::')) {
        const wsPath = pathMod.resolve(n.workspaceId.split('::')[1])
        if ((absPath === wsPath || absPath.startsWith(wsPath + pathMod.sep)) && wsPath.length > bestPrefixLen) {
          bestPrefixLen = wsPath.length
          workspaceId = n.workspaceId
          relPath = pathMod.relative(wsPath, absPath)
        }
      }
    }
    if (!workspaceId) {
      workspaceId = await resolveHomeWorkspaceId()
      relPath = pathMod.relative(paths.home, absPath)
    }

    if (!relPath.startsWith('..') && !pathMod.isAbsolute(relPath)) {
      await orca.host.call('editor.open', { workspaceId, path: relPath })
      return { ok: true, kind: 'editor', path: relPath }
    }

    await cli(['file', 'open', absPath])
    return { ok: true, kind: 'cli', path: absPath }
  })

  orca.panels.handle('supervisor.openWorkspace', async (input: any) => {
    lastPanelPing = Date.now()
    const host = typeof input?.host === 'string' && HOST_RE.test(input.host) ? input.host : 'local'
    const terminalHandle =
      typeof input?.terminalHandle === 'string' && HANDLE_RE.test(input.terminalHandle) ? input.terminalHandle : null
    const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId : null

    if (host === 'local') {
      if (terminalHandle) {
        try {
          const res = await orca.host.call('terminal.focus', { terminalId: terminalHandle })
          orca.log(`openWorkspace terminal.focus(${terminalHandle}) -> focused=${res?.focused}`)
          if (res?.focused) return { ok: true }
        } catch (err: any) {
          orca.log(`openWorkspace terminal.focus(${terminalHandle}) error: ${err?.message || err}`)
        }
        try {
          await cli(['terminal', 'switch', '--terminal', terminalHandle, '--environment', host])
          orca.log(`openWorkspace terminal switch(${terminalHandle}) -> ok`)
          return { ok: true }
        } catch (err: any) {
          orca.log(`openWorkspace terminal switch(${terminalHandle}) error: ${err?.message || err}`)
        }
      }
      if (workspaceId) {
        try {
          await orca.host.call('workspace.open', { workspaceId })
          orca.log(`openWorkspace workspace.open(${workspaceId}) -> ok`)
          return { ok: true }
        } catch (err: any) {
          orca.log(`openWorkspace workspace.open(${workspaceId}) error: ${err?.message || err}`)
        }
      }
      return { ok: false }
    }
    if (terminalHandle) {
      await cli(['terminal', 'switch', '--terminal', terminalHandle, '--environment', host])
      return { ok: true }
    }
    return { ok: false }
  })

  orca.panels.handle('supervisor.sendMail', async (input: any) => {
    lastPanelPing = Date.now()
    const to = String(input?.to || '')
    const type = String(input?.type || 'dispatch')
    const subject = String(input?.subject || 'Supervisor dispatch').slice(0, 140)
    const body = String(input?.body || '')
    const host = typeof input?.host === 'string' && HOST_RE.test(input.host) ? input.host : 'local'

    if (!HANDLE_RE.test(to)) throw new Error('Invalid recipient handle')
    if (!VALID_MAIL_TYPES.has(type)) throw new Error(`Invalid mail type: ${type}`)
    if (!body.trim()) throw new Error('Message body is required')

    // Verify recipient exists in current snapshot on the target host
    const knownHandles = new Set<string>([`local:${settings.supervisorTerminal}`])
    if (latestSnapshot) {
      for (const n of Object.values(latestSnapshot.nodes)) {
        if (n.terminalHandle) knownHandles.add(`${n.host || 'local'}:${n.terminalHandle}`)
      }
    }
    if (!knownHandles.has(`${host}:${to}`)) {
      throw new Error(`Unknown recipient handle on ${host}: ${to}`)
    }

    const args = [
      'orchestration',
      'send',
      ...(host !== 'local' ? ['--on', host] : ['--environment', 'local']),
      '--from',
      settings.supervisorTerminal,
      '--to',
      to,
      '--type',
      type,
      '--subject',
      subject,
      '--body-file',
      '-'
    ]
    const res = await cli(args, { stdin: body.trim() })
    const snap = await buildSnapshot(true)
    return { result: res, snapshot: snap } as any
  })

  // Events
  const onOrcaEvent = () => {
    if (disposed || deps.disableTimers) return
    if (eventDebounce) clearTimeout(eventDebounce)
    eventDebounce = setTimeout(() => {
      if (!disposed) void buildSnapshot(true).catch(() => {})
    }, 1500)
    eventDebounce.unref?.()
  }
  orca.events.on('agent.status.changed', onOrcaEvent)
  orca.events.on('workspace.changed', onOrcaEvent)
  orca.events.on('workspace.created', onOrcaEvent)
  orca.events.on('workspace.removed', onOrcaEvent)

  orca.settings.onDidChange(() => {
    const prevInterval = settings.intervalSeconds
    const prevClock = settings.clockEnabled
    void loadSettings().then(async () => {
      if (settings.clockEnabled !== prevClock || settings.intervalSeconds !== prevInterval) {
        if (settings.clockEnabled !== prevClock || !clockTimer) {
          await syncClockLoop()
        } else {
          // Restart interval only when intervalSeconds actually changed
          if (clockTimer) {
            clearInterval(clockTimer)
            clockTimer = null
          }
          await syncClockLoop()
        }
      }
      void buildSnapshot(true).catch(() => {})
    })
  })

  orca.commands.register('show', async () => {
    try {
      await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
    } catch {
      // ignore in headless/test hosts
    }
    return 'Supervisor panel toggled.'
  })

  if (!deps.disableTimers) {
    void settingsReady.then(async () => {
      await syncClockLoop()
      void buildSnapshot(false).catch((err) => orca.log(`Initial snapshot error: ${err?.message || err}`))
      scheduleRefresh()
    })
  }
}
