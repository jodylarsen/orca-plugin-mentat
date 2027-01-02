import { esc, pauseToast, renderMindMap, subagentText } from './mindmap.js'
import { reportError } from './report-error.js'
import { reloadLaunchCard } from './launch.js'
import { confirmStep, createConfirmGate, describeConfirm, CONFIRM_TTL_MS } from './confirm.js'
import {
  buildBriefingRequest,
  focusToRestore,
  promptApplyBlocker,
  promptApplyRequest,
  promptPickerModel,
  promptShortName,
  promptVersionLabel,
  sanitizeUiState,
  selectionAfterActiveFilter,
  ZOOM_MAX,
  ZOOM_MIN
} from './logic.js'
import { liveCommitFooter } from './live-commit.js'
import { createDriverController } from './driver-actions.js'
import { driverTabHtml } from './driver-tab.js'
import { createOwnerBriefingController } from './owner-briefing-actions.js'
import { proposalActionKey } from './prompt-proposals.js'
import { createReviewProcessController } from './review-process-actions.js'
import { reviewProcessHtml } from './review-process.js'
import { createAgentPluginsController } from './agent-plugins-actions.js'
import { agentPluginsHtml } from './agent-plugins.js'
import { createSettingsController } from './settings-tab-actions.js'
import { settingsTabHtml } from './settings-tab.js'
import { createDetailController } from './session-detail.js'
import { renderBriefingsView, renderCoverageView, renderSupervisorView, renderTicketsView } from './views.js'

const api = globalThis.orca
const $ = (id) => document.getElementById(id)

const STORAGE_STATE = 'supervisor.uiState'

let snapshot = null
let activeTab = 'mindmap'
let initializedExpansion = false
let activeWakeMode = null

const mmState = {
  expanded: new Set(),
  selectedId: null,
  search: '',
  showActive: true,
  showRelationships: true,
  layoutMode: 'auto', // 'auto' | 'graph' | 'outline'
  zoom: 1,
  // Whether the table of states in a session's detail view is open (kept across re-renders).
  statesOpen: false
}

// Detail view of the Agents tab: Enter or Space on a row opens it, Escape closes it, focus returns to the row.
const detail = createDetailController({
  getSelectedId: () => (activeTab === 'mindmap' ? mmState.selectedId : null),
  setSelectedId: (id) => {
    mmState.selectedId = id
  },
  render: () => renderAll(true),
  root: () => $('main-view'),
  getActiveElement: () => document.activeElement,
  hasFocus: () => document.hasFocus()
})

let toastTimer = null
// Prompt approval on the Supervisor tab. The picker's state (see promptPickerModel in logic.js):
// `selected` is the version picked, `viewed` the versions opened in the Orca editor in this panel
// session, `apply` what the worker read for the first press of Apply. The rest: the opened
// proposal, the review of what current.txt has now, and the action waiting for its second press.
const promptUi = { selected: '', viewed: [], apply: null, view: null, currentView: null, armedKey: '' }
let promptBusy = false
const proposalGate = createConfirmGate()
let proposalArmTimer = null

// The owner briefing card at the top of the Briefings tab: its state and its own listeners.
const ownerBriefing = createOwnerBriefingController({
  api,
  getSnapshot: () => snapshot,
  setSnapshot: (snap) => {
    snapshot = snap
  },
  render: (force) => renderAll(force),
  reload: () => loadSnapshot(true),
  showToast
})
ownerBriefing.init(document)

// The Review tab: the review process form, its draft and its own listeners.
const reviewProcess = createReviewProcessController({
  api,
  getSnapshot: () => snapshot,
  setSnapshot: (snap) => {
    snapshot = snap
  },
  render: (force) => renderAll(force),
  showToast
})
reviewProcess.init(document)

// The Review tab's Agent plugins card: which request runs and which Remove waits for its second press.
const agentPlugins = createAgentPluginsController({
  api,
  getSnapshot: () => snapshot,
  setSnapshot: (snap) => {
    snapshot = snap
  },
  render: (force) => renderAll(force),
  showToast
})
agentPlugins.init(document)

// The Settings tab: the worker's view of the settings, the edits not saved yet and its own listeners.
const settings = createSettingsController({
  api,
  render: (force) => renderAll(force),
  showToast
})
settings.init(document)

// The Driver tab: its state (open criteria editor, confirmation waiting) and its own listeners.
const driver = createDriverController({
  api,
  getSnapshot: () => snapshot,
  setSnapshot: (snap) => {
    snapshot = snap
  },
  render: (force) => renderAll(force),
  reload: () => loadSnapshot(true),
  showToast,
  root: () => $('main-view'),
  getActiveElement: () => document.activeElement,
  hasFocus: () => document.hasFocus()
})
driver.init(document)

function showToast(msg, isError = false) {
  const el = $('toast')
  if (!el || !msg) return
  el.textContent = msg
  el.hidden = false
  el.classList.toggle('c-error', Boolean(isError))
  if (toastTimer) clearTimeout(toastTimer)
  toastTimer = setTimeout(() => {
    if (el.textContent === msg) el.hidden = true
    toastTimer = null
  }, 5000)
}

// --- Two-step confirmation (window.confirm() is dead: Orca disables dialogs) ---
const gate = createConfirmGate()
let armedForm = null
let armTimer = null
let renderPending = false

function resetArmedVisuals(form) {
  if (!form || !form.isConnected) return
  const btn = form.querySelector('button[type="submit"]')
  if (btn && btn.dataset.idleLabel !== undefined) {
    btn.textContent = btn.dataset.idleLabel
    delete btn.dataset.idleLabel
    btn.classList.remove('is-armed')
  }
  const msg = form.querySelector('.confirm-msg')
  if (msg) {
    msg.textContent = ''
    msg.classList.remove('is-armed')
  }
}

function disarm(rerender = true) {
  gate.reset()
  if (armTimer) {
    clearTimeout(armTimer)
    armTimer = null
  }
  const form = armedForm
  armedForm = null
  resetArmedVisuals(form)
  if (rerender && renderPending) {
    renderPending = false
    renderAll(false)
  }
}

/** Returns true when this submit is the confirming (second) press. */
function confirmTwice(form, key, desc) {
  if (armedForm && armedForm !== form) disarm()
  const step = confirmStep(gate, key)
  if (step === 'confirm') {
    disarm(false)
    return true
  }
  if (step === 'ignore') return false
  armedForm = form
  const btn = form.querySelector('button[type="submit"]')
  if (btn) {
    if (btn.dataset.idleLabel === undefined) btn.dataset.idleLabel = btn.textContent
    btn.textContent = desc.button
    btn.classList.add('is-armed')
  }
  let msg = form.querySelector('.confirm-msg')
  if (!msg) {
    msg = document.createElement('div')
    msg.className = 'confirm-msg'
    msg.setAttribute('role', 'status')
    msg.setAttribute('aria-live', 'polite')
    form.appendChild(msg)
  }
  msg.textContent = desc.message
  msg.classList.add('is-armed')
  if (armTimer) clearTimeout(armTimer)
  armTimer = setTimeout(() => {
    armTimer = null
    disarm()
  }, CONFIRM_TTL_MS)
  return false
}

function formKey(form) {
  return JSON.stringify(Array.from(new FormData(form).entries()))
}

function disarmOnEdit(ev) {
  if (armedForm && armedForm.contains(ev.target)) disarm()
}
document.addEventListener('input', disarmOnEdit)
document.addEventListener('change', disarmOnEdit)

document.addEventListener('mentat:status', (ev) => {
  const detail = ev.detail || {}
  if (detail.msg) showToast(detail.msg, detail.isError)
})

function saveUiState() {
  void api?.storage
    ?.set(STORAGE_STATE, {
      activeTab,
      showActive: mmState.showActive,
      showRelationships: mmState.showRelationships,
      layoutMode: mmState.layoutMode,
      zoom: mmState.zoom,
      expanded: Array.from(mmState.expanded)
    })
    .catch((err) => reportError('panel:save-ui-state', err))
}

function initDefaultExpansion(snap) {
  if (initializedExpansion || !snap?.nodes) return
  initializedExpansion = true
  mmState.expanded.add(snap.rootId)
  mmState.expanded.add('supervisor:main')
  for (const n of Object.values(snap.nodes)) {
    if (n.kind === 'project') {
      const m = n.metrics || {}
      if ((m.workingChildren || 0) > 0 || (m.waitingChildren || 0) > 0 || (m.openDrafts || 0) > 0 || (m.blockers || 0) > 0) {
        mmState.expanded.add(n.id)
      }
    }
  }
}

function renderTabs(snap) {
  const s = snap.summary
  const tabs = [
    { id: 'supervisor', label: 'Mentat', count: null },
    { id: 'driver', label: 'Driver', count: snap.driver ? (snap.driver.escalationTotal ?? snap.driver.escalations.length) : null, warn: Boolean(snap.driver?.escalations.length) },
    { id: 'mindmap', label: 'Agents', count: s.totalAgents },
    { id: 'tickets', label: 'Tickets', count: (snap.tickets || []).length },
    { id: 'briefings', label: 'Briefings', count: s.pendingDecisions + s.activeBlockers, warn: s.activeBlockers > 0 },
    { id: 'review', label: 'Review', count: null, warn: Boolean(snap.review?.errors?.length) },
    { id: 'coverage', label: 'Coverage', count: `${s.projectsCovered}/${s.projectsTotal}` },
    { id: 'settings', label: 'Settings', count: null }
  ]
  $('tabs').innerHTML = tabs
    .map(
      (t) =>
        `<button type="button" role="tab" aria-selected="${activeTab === t.id}" class="${t.warn ? 'amb' : ''}" data-tab="${t.id}">${esc(t.label)}${t.count !== null ? `<span class="conta">${esc(t.count)}</span>` : ''}</button>`
    )
    .join('')
}

/** Per-host numbers next to the totals, only when a paired host has agents. */
function hostCountsHtml(byHost) {
  if (!byHost?.length) return ''
  const chips = byHost.map((h) => `<span class="tab-n" title="${esc(`${h.host}: ${h.totalAgents} agents, ${h.working} working, ${h.waiting} waiting, ${h.idle} idle, ${h.errors} errors`)}">${esc(h.host)} <b>${esc(h.working)}</b>/<b>${esc(h.waiting)}</b>/<b>${esc(h.idle)}</b>/<b>${esc(h.errors)}</b></span>`)
  return `<span class="tab-sep">|</span>${chips.join('<span class="tab-sep">·</span>')} <span class="tab-n" title="working / waiting / idle / errors">(w/wt/i/e)</span>`
}

function renderGlance(snap) {
  const s = snap.summary
  $('glance').innerHTML = `
    <span class="tab-n c-working"><b>${esc(s.working)}</b> working${s.runningSubagents ? ` (${subagentText(s.runningSubagents)})` : ''}</span>
    <span class="tab-sep">·</span>
    ${s.missingSubagentHosts?.length ? `<span class="tab-n c-waiting" title="${esc(s.missingSubagentHosts.join(', '))}">Subagent counts incomplete</span><span class="tab-sep">·</span>` : ''}
    <span class="tab-n c-waiting"><b>${s.waiting}</b> waiting</span>
    <span class="tab-sep">·</span>
    <span class="tab-n c-done"><b>${s.idle}</b> idle</span>
    <span class="tab-sep">·</span>
    <span class="tab-n c-error"><b>${s.errors}</b> err</span>
    ${hostCountsHtml(s.byHost)}
    <span class="tab-sep">|</span>
    <span class="tab-n"><b>${s.projectsCovered}/${s.projectsTotal}</b> projects</span>
    <span class="tab-sep">|</span>
    <span class="tab-n c-waiting"><b>${s.activeBlockers}</b> blockers · <b>${s.pendingDecisions}</b> drafts</span>
  `
}

function renderAll(force = false) {
  if (!snapshot) return
  if (force && armedForm) disarm(false)
  renderTabs(snapshot)
  renderGlance(snapshot)

  const main = $('main-view')
  const activeEl = document.activeElement
  const isTyping =
    !force &&
    activeEl &&
    main.contains(activeEl) &&
    (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')

  const armed = !force && Boolean(armedForm && armedForm.isConnected)
  if (armed) renderPending = true

  if (!isTyping && !armed) {
    const vp = main.querySelector('.mm-viewport')
    const prevScroll = vp ? { top: vp.scrollTop, left: vp.scrollLeft } : null
    const prevDetail = detail.capture()
    const prevDriverFocus = activeTab === 'driver' ? driver.captureFocus() : ''
    // Boxes the owner scrolls while reading (a proposal and its diff) keep their place across a refresh.
    const keptScroll = new Map(
      Array.from(main.querySelectorAll('[data-keep-scroll]'), (el) => [el.dataset.keepScroll, el.scrollTop])
    )

    if (activeTab === 'mindmap') {
      // A project the filter leaves out takes its detail view with it.
      mmState.selectedId = selectionAfterActiveFilter(mmState.selectedId, snapshot?.nodes, mmState.showActive)
      renderMindMap(main, snapshot, mmState)
    }
    else if (activeTab === 'supervisor') renderSupervisorView(main, snapshot, promptUi)
    else if (activeTab === 'driver') main.innerHTML = driverTabHtml(snapshot.driver, driver.ui, { machine: snapshot.workStateMachine })
    else if (activeTab === 'tickets') renderTicketsView(main, snapshot)
    else if (activeTab === 'briefings') renderBriefingsView(main, snapshot, ownerBriefing.ui)
    else if (activeTab === 'review') main.innerHTML = reviewProcessHtml(snapshot.review, reviewProcess.ui) + agentPluginsHtml(snapshot.agentPlugins, agentPlugins.ui)
    else if (activeTab === 'coverage') renderCoverageView(main, snapshot)
    else if (activeTab === 'settings') main.innerHTML = settingsTabHtml(settings.ui)

    if (activeWakeMode) {
      const wakeBtn = main.querySelector(`button[data-wake="${CSS.escape(activeWakeMode)}"]`)
      if (wakeBtn) {
        wakeBtn.disabled = true
        wakeBtn.innerHTML = '<span class="mm-spinner" aria-label="Running"></span>'
      }
    }

    const nextVp = main.querySelector('.mm-viewport')
    if (nextVp && prevScroll) {
      nextVp.scrollTop = prevScroll.top
      nextVp.scrollLeft = prevScroll.left
    }
    detail.restore(prevDetail)
    driver.restoreFocus(prevDriverFocus)
    for (const el of main.querySelectorAll('[data-keep-scroll]')) {
      const top = keptScroll.get(el.dataset.keepScroll)
      if (top) el.scrollTop = top
    }
  }

  $('footer-status').textContent = snapshot.errors?.length
    ? `${snapshot.errors.length} warning(s): ${snapshot.errors[0]}`
    : `${snapshot.hosts.join('+')} · check #${snapshot.clock.requested} · ${snapshot.clock.lastWakeMessage}`
  const code = liveCommitFooter(snapshot.liveCommit)
  $('footer-code').textContent = code.text
  $('footer-code').title = code.text
  $('footer-code').classList.toggle('avverte', code.warn)
  $('footer-clock').textContent = new Date(snapshot.generatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

async function loadSnapshot(refresh = false) {
  try {
    const method = refresh ? 'supervisor.refresh' : 'supervisor.snapshot'
    snapshot = await api.plugin.request(method)
    initDefaultExpansion(snapshot)
    ownerBriefing.onSnapshot()
    driver.onSnapshot()
    renderAll(refresh)
  } catch (err) {
    reportError('panel:snapshot', err)
    showToast(`Failed to load snapshot: ${err?.message || err}`, true)
  }
}

// Event delegation
document.addEventListener('click', async (ev) => {
  const target = ev.target.closest('button, [data-node-id]')
  if (!target) return

  if (target.id === 'btn-refresh') {
    await Promise.all([loadSnapshot(true), reloadLaunchCard()])
    return
  }

  if (target.dataset.tab) {
    activeTab = target.dataset.tab
    saveUiState()
    renderAll(true)
    if (activeTab === 'settings') void settings.load()
    return
  }

  if (target.dataset.supervisorClock) {
    ev.stopPropagation()
    const next = !snapshot?.clock?.builtInClockRunning
    try {
      snapshot = await api.plugin.request('supervisor.toggleClock', { enabled: next })
      const running = Boolean(snapshot?.clock?.builtInClockRunning)
      if (next && !running) {
        showToast(snapshot?.clock?.lastWakeMessage || 'Could not start clock (lock held externally)', true)
      } else {
        showToast(`Supervisor clock ${running ? 'started' : 'paused'}`)
      }
      renderAll(true)
    } catch (err) {
      reportError('panel:clock-toggle', err)
      showToast(`Clock toggle failed: ${err?.message || err}`, true)
    }
    return
  }

  if (target.dataset.proposalAction) {
    await handleProposalAction(target.dataset.proposalAction, target.dataset.proposalFile || '')
    return
  }

  if (target.dataset.pauseId) {
    ev.stopPropagation()
    try {
      const res = await api.plugin.request('supervisor.togglePause', {
        kind: target.dataset.pauseKind,
        id: target.dataset.pauseId,
        // What the button said, so that an old page never does the opposite.
        paused: target.dataset.pauseTo === 'paused',
        // Its terminal handle may be another by now; the session is the one that was clicked.
        ...(target.dataset.pauseSession ? { sessionId: target.dataset.pauseSession } : {})
      })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(pauseToast(res, target.dataset.pauseId), Boolean(res?.notListed))
      renderAll(true)
    } catch (err) {
      reportError('panel:toggle-pause', err)
      showToast(`Could not toggle pause: ${err?.message || err}`, true)
    }
    return
  }

  if (target.dataset.toggleId) {
    ev.stopPropagation()
    const id = target.dataset.toggleId
    if (mmState.expanded.has(id)) mmState.expanded.delete(id)
    else mmState.expanded.add(id)
    saveUiState()
    renderAll(true)
    return
  }

  if (target.dataset.openBlockers) {
    try {
      await api.plugin.request('supervisor.openBlockerEditor', { project: target.dataset.openBlockers, open: true })
    } catch (err) {
      reportError('panel:open-blocker-editor', err)
      showToast(`Could not open blocker editor: ${err?.message || err}`, true)
    }
    return
  }

  if (target.dataset.nodeId) {
    const nodeId = target.dataset.nodeId
    const n = snapshot?.nodes?.[nodeId]
    mmState.selectedId = nodeId
    renderAll(true)
    detail.noteOpened(nodeId)
    // An excluded project is not supervised: selecting it shows its details but opens no briefing.
    if (n && n.kind === 'project' && n.excluded) return
    if (n && n.kind === 'project') {
      const slug = (n.label || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')
      void api.plugin
        .request('supervisor.openBlockerEditor', { project: slug, open: true })
        .catch((err) => {
          reportError('panel:open-project-editor', err)
          showToast(`Could not open project editor: ${err?.message || err}`, true)
        })
      return
    }
    if (n && (n.kind === 'agent' || n.kind === 'supervisor') && (n.terminalHandle || n.workspaceId)) {
      const payload = { host: n.host || 'local' }
      if (n.workspaceId) payload.workspaceId = n.workspaceId
      if (n.terminalHandle) payload.terminalHandle = n.terminalHandle
      void api.plugin
        .request('supervisor.openWorkspace', payload)
        .catch((err) => {
          reportError('panel:switch-tab', err)
          showToast(`Could not switch to tab: ${err?.message || err}`, true)
        })
    }
    return
  }

  if (target.dataset.openUrl) {
    ev.preventDefault()
    void api.plugin
      .request('supervisor.openFile', { target: target.dataset.openUrl, project: '' })
      .catch((err) => {
        reportError('panel:open-ticket', err)
        showToast(`Could not open ticket link: ${err?.message || err}`, true)
      })
    return
  }

  if (target.dataset.openNode) {
    const n = snapshot?.nodes?.[target.dataset.openNode]
    if (!n) return
    const payload = { host: n.host || 'local' }
    if (n.workspaceId) payload.workspaceId = n.workspaceId
    if (n.terminalHandle) payload.terminalHandle = n.terminalHandle
    try {
      await api.plugin.request('supervisor.openWorkspace', payload)
    } catch (err) {
      reportError('panel:focus', err)
      showToast(`Could not focus in Orca: ${err?.message || err}`, true)
    }
    return
  }

  if (target.dataset.wake) {
    const mode = target.dataset.wake
    const origHtml = target.innerHTML
    activeWakeMode = mode
    target.disabled = true
    target.innerHTML = '<span class="mm-spinner" aria-label="Running"></span>'
    try {
      const res = await api.plugin.request('mentat.wake', { mode })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(res?.message || 'Wake finished')
    } catch (err) {
      reportError('panel:wake', err)
      showToast(`Wake failed: ${err?.message || err}`, true)
    } finally {
      activeWakeMode = null
      target.disabled = false
      target.innerHTML = origHtml
      renderAll(true)
    }
    return
  }

  const action = target.dataset.action
  if (!action) return

  if (action === 'close-inspector') {
    detail.close()
  } else if (action === 'toggle-expand-all' && snapshot?.nodes) {
    const expandableIds = Object.values(snapshot.nodes)
      .filter((n) => (n.childrenIds || []).length > 0)
      .map((n) => n.id)
    const allExpanded = expandableIds.length > 0 && expandableIds.every((id) => mmState.expanded.has(id))
    mmState.expanded.clear()
    if (!allExpanded) {
      for (const id of Object.keys(snapshot.nodes)) mmState.expanded.add(id)
    } else {
      mmState.expanded.add(snapshot.rootId)
      mmState.expanded.add('supervisor:main')
    }
    saveUiState()
    renderAll(true)
  } else if (action === 'toggle-show-active') {
    mmState.showActive = !mmState.showActive
    saveUiState()
    renderAll(true)
  } else if (action === 'toggle-rels') {
    mmState.showRelationships = !mmState.showRelationships
    saveUiState()
    renderAll(true)
  } else if (action === 'toggle-layout') {
    const vp = $('main-view')
    const isNarrow = vp && vp.clientWidth < 640
    const cur = mmState.layoutMode === 'auto' ? (isNarrow ? 'outline' : 'graph') : mmState.layoutMode
    mmState.layoutMode = cur === 'outline' ? 'graph' : 'outline'
    saveUiState()
    renderAll(true)
  } else if (action === 'zoom-in') {
    mmState.zoom = Math.min(ZOOM_MAX, Math.round((mmState.zoom + 0.1) * 10) / 10)
    saveUiState()
    renderAll(true)
  } else if (action === 'zoom-out') {
    mmState.zoom = Math.max(ZOOM_MIN, Math.round((mmState.zoom - 0.1) * 10) / 10)
    saveUiState()
    renderAll(true)
  } else if (action === 'save-self-review-every') {
    const input = $('self-review-every')
    const every = Number(input?.value)
    if (!Number.isInteger(every) || every < 1 || every > 10000) {
      showToast('Self-review interval must be a whole number of wakes from 1 to 10000.', true)
      return
    }
    try {
      snapshot = await api.plugin.request('supervisor.setSelfReviewEvery', { every })
      showToast(`Self-review every ${every} wake${every === 1 ? '' : 's'}`)
      renderAll(true)
    } catch (err) {
      reportError('panel:set-self-review-every', err)
      showToast(`Could not save the self-review interval: ${err?.message || err}`, true)
    }
  } else if (action === 'refresh-op') {
    try {
      showToast('Refreshing issue index…')
      const res = await api.plugin.request('supervisor.refreshOpenProject', undefined, { timeoutMs: 120000 })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(`Issues refreshed (${res?.count ?? 0} items)`)
      renderAll(true)
    } catch (err) {
      reportError('panel:issue-refresh', err)
      showToast(`Issue refresh failed: ${err?.message || err}`, true)
    }
  } else if (action === 'view-prompt-version') {
    await viewPromptVersion()
  } else if (action === 'new-prompt-version') {
    await newPromptVersion()
  } else if (action === 'apply-prompt-version') {
    await reviewPromptApply()
  } else if (action === 'confirm-apply-prompt') {
    await confirmPromptApply()
  } else if (action === 'cancel-apply-prompt') {
    promptUi.apply = null
    renderAll(true)
    $('btn-apply-prompt')?.focus({ preventScroll: true })
  }
})

const SEARCH_DEBOUNCE_MS = 150
let searchTimer = null

function applySearch(selStart, selEnd) {
  searchTimer = null
  renderAll(true)
  const input = $('mm-search')
  if (input) {
    input.focus()
    input.setSelectionRange(selStart, selEnd)
  }
}

/** Notes the worker attached to its reply (a size warning, a file moved aside); read once. */
function takePromptWarnings() {
  const warnings = Array.isArray(snapshot?.promptWarnings) ? snapshot.promptWarnings : []
  if (snapshot) delete snapshot.promptWarnings
  return warnings
}

/** Give focus back to the control (by id) that a re-render replaced, without scrolling; not if the owner moved focus. */
function restoreFocus(focusId) {
  const active = document.activeElement
  const id = focusToRestore(focusId, active ? { tag: active.tagName, id: active.id } : null)
  if (id) $(id)?.focus({ preventScroll: true })
}

/** Run one prompt picker request at a time: a second press while one is running does nothing. */
async function withPromptBusy(run) {
  if (promptBusy) return
  promptBusy = true
  try {
    await run()
  } finally {
    promptBusy = false
  }
}

function markPromptViewed(version) {
  if (!promptUi.viewed.includes(version)) promptUi.viewed = [...promptUi.viewed, version]
}

/** View: the worker opens the selected version in an Orca editor tab. No prompt text comes back. */
async function viewPromptVersion() {
  const version = $('prompt-version-select')?.value || ''
  if (!version) return
  await withPromptBusy(async () => {
    try {
      const res = await api.plugin.request('supervisor.openPromptVersion', { version })
      promptUi.selected = version
      markPromptViewed(version)
      showToast(
        res?.readOnlyCopy
          ? 'Opened a read-only copy of the built-in default. Edits to it have no effect; use New version to change the prompt.'
          : 'Opened in the Orca editor'
      )
    } catch (err) {
      reportError('panel:prompt-open', err)
      showToast(`Could not open the prompt version: ${err?.message || err}`, true)
    }
    renderAll(true)
    restoreFocus('btn-view-prompt')
  })
}

/** New version: a copy of the active prompt is stored (not active, not approved), selected and opened. */
async function newPromptVersion() {
  await withPromptBusy(async () => {
    try {
      const res = await api.plugin.request('supervisor.newPromptVersion', {})
      if (res?.snapshot) snapshot = res.snapshot
      const version = typeof res?.version === 'string' ? res.version : ''
      if (!version) throw new Error('The worker did not name the new version')
      promptUi.selected = version
      promptUi.apply = null
      const name = promptShortName(version)
      if (res.openError) {
        showToast(`Stored ${name}, but it could not be opened: ${res.openError}. Press View to try again.`, true)
      } else {
        markPromptViewed(version)
        showToast(`Stored ${name} as a copy of the active prompt and opened it. It is not used until you apply it.`)
      }
    } catch (err) {
      reportError('panel:prompt-new', err)
      showToast(`Could not create a prompt version: ${err?.message || err}`, true)
    }
    renderAll(true)
    restoreFocus('btn-new-prompt')
  })
}

/** The picker model for what is on screen, or a toast saying why Apply cannot go on. */
function promptModelForApply() {
  const model = promptPickerModel(snapshot?.clock, promptUi)
  const why = promptApplyBlocker(model, $('prompt-version-select')?.value)
  if (!why) return model
  // Never a silent no-op: say why nothing was sent, and show the state again.
  reportError('panel:prompt-apply', why)
  promptUi.apply = null
  renderAll(true)
  showToast(why, true)
  return null
}

/** First press of Apply: the worker reads the file as it is now; its size and changes are shown to confirm. */
async function reviewPromptApply() {
  const model = promptModelForApply()
  if (!model) return
  const version = model.selected
  await withPromptBusy(async () => {
    try {
      const res = await api.plugin.request('supervisor.reviewPromptVersion', { version })
      promptUi.apply = { ...res, version }
    } catch (err) {
      reportError('panel:prompt-review', err)
      promptUi.apply = null
      showToast(`Could not read the prompt version: ${err?.message || err}`, true)
    }
    renderAll(true)
    // Focus lands on the card, not on Confirm: a held Enter must not confirm before the changes are read.
    document.querySelector('[data-action="cancel-apply-prompt"]')?.focus({ preventScroll: true })
  })
}

/** Second press: the hash of what the confirmation showed goes back; the worker refuses a file changed since. */
async function confirmPromptApply() {
  const model = promptModelForApply()
  if (!model) return
  const request = promptApplyRequest(model, model.selected)
  if (!request) {
    reportError('panel:prompt-apply', 'Apply was confirmed without a usable review')
    promptUi.apply = null
    renderAll(true)
    showToast('Nothing was applied. Press Apply again.', true)
    return
  }
  const chars = Number(model.review.chars) || 0
  await withPromptBusy(async () => {
    try {
      snapshot = await api.plugin.request('supervisor.setPromptVersion', request)
      const warnings = takePromptWarnings()
      promptUi.selected = ''
      const applied = promptShortName(snapshot?.clock?.activePromptVersion || request.version)
      const done = `Active prompt set to ${applied} (${chars} characters)`
      showToast(warnings.length ? `${done}. ${warnings.join('; ')}` : done, warnings.length > 0)
    } catch (err) {
      reportError('panel:prompt-version', err)
      showToast(`Failed to switch prompt: ${err?.message || err}`, true)
    }
    // Applied or refused (the file changed since), the confirmation is over: Apply reads the file again.
    promptUi.apply = null
    renderAll(true)
  })
}

function disarmProposal() {
  proposalGate.reset()
  promptUi.armedKey = ''
  if (proposalArmTimer) {
    clearTimeout(proposalArmTimer)
    proposalArmTimer = null
  }
}

/** Approve, reject and approve-current need a second press; returns true on that press. */
function confirmProposalAction(key) {
  const step = confirmStep(proposalGate, key)
  if (step === 'ignore') return false
  if (step === 'confirm') {
    disarmProposal()
    return true
  }
  promptUi.armedKey = key
  if (proposalArmTimer) clearTimeout(proposalArmTimer)
  proposalArmTimer = setTimeout(() => {
    proposalArmTimer = null
    disarmProposal()
    renderAll(true)
  }, CONFIRM_TTL_MS)
  renderAll(true)
  return false
}

/** Run one confirmed owner action: request, take the new snapshot, toast, re-render. */
async function runPromptAction(source, request, data, done, failed) {
  try {
    snapshot = await api.plugin.request(request, data)
    const notes = takePromptWarnings()
    showToast(notes.length ? `${done}. ${notes.join('; ')}` : done)
    return true
  } catch (err) {
    reportError(source, err)
    showToast(`${failed}: ${err?.message || err}`, true)
    return false
  } finally {
    renderAll(true)
  }
}

async function handleProposalAction(action, fileName) {
  if (action === 'close' || action === 'close-current') {
    if (action === 'close') promptUi.view = null
    else promptUi.currentView = null
    disarmProposal()
    renderAll(true)
    return
  }
  if (action === 'view' || action === 'review-current') {
    disarmProposal()
    try {
      if (action === 'view') promptUi.view = await api.plugin.request('supervisor.promptProposal', { fileName })
      else promptUi.currentView = await api.plugin.request('supervisor.currentPrompt', {})
    } catch (err) {
      reportError(`panel:${action}`, err)
      showToast(`Could not load the text: ${err?.message || err}`, true)
    }
    renderAll(true)
    return
  }
  if (action === 'approve') {
    // Only the proposal that is open can be approved, and only as the text that was shown (its hash).
    const view = promptUi.view
    if (view?.fileName !== fileName || !view.sha256) return
    if (!confirmProposalAction(proposalActionKey(action, fileName, view.sha256))) return
    const ok = await runPromptAction(
      'panel:proposal-approve',
      'supervisor.approvePromptProposal',
      { fileName, sha256: view.sha256 },
      `Proposal ${promptVersionLabel(fileName)} approved`,
      'Could not approve the proposal'
    )
    if (ok && promptUi.view?.fileName === fileName) promptUi.view = null
    if (ok) renderAll(true)
    return
  }
  if (action === 'approve-current') {
    const view = promptUi.currentView
    if (!view?.sha256) return
    if (!confirmProposalAction(proposalActionKey(action, '', view.sha256))) return
    const ok = await runPromptAction(
      'panel:approve-current-prompt',
      'supervisor.approveCurrentPrompt',
      { sha256: view.sha256 },
      'Approved the text current.txt has now',
      'Could not approve what current.txt has now'
    )
    if (ok) {
      promptUi.currentView = null
      renderAll(true)
    }
    return
  }
  if (action === 'restore-current') {
    if (!confirmProposalAction(proposalActionKey(action))) return
    await runPromptAction(
      'panel:restore-current-prompt',
      'supervisor.restoreCurrentPrompt',
      {},
      'current.txt points to the approved version again',
      'Could not restore current.txt'
    )
    return
  }
  if (action === 'reject') {
    if (!confirmProposalAction(proposalActionKey(action, fileName))) return
    const ok = await runPromptAction(
      'panel:proposal-reject',
      'supervisor.rejectPromptProposal',
      { fileName },
      `Proposal ${promptVersionLabel(fileName)} moved to proposals/rejected`,
      'Could not reject the proposal'
    )
    if (ok && promptUi.view?.fileName === fileName) {
      promptUi.view = null
      renderAll(true)
    }
  }
}

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'mm-search') {
    mmState.search = ev.target.value
    const { selectionStart, selectionEnd } = ev.target
    if (searchTimer) clearTimeout(searchTimer)
    searchTimer = setTimeout(() => applySearch(selectionStart, selectionEnd), SEARCH_DEBOUNCE_MS)
  }
})

document.addEventListener('change', async (ev) => {
  if (ev.target.name === 'cmd' && ev.target.closest('.brief-form')) {
    const holder = ev.target.closest('.brief-form').querySelector('.brief-action')
    if (holder) holder.hidden = ev.target.value !== 'answer'
    return
  }
  if (ev.target.id === 'supervisor-target-select') {
    const target = ev.target.value
    const picked = ev.target.selectedOptions[0]?.textContent || 'the supervisor home'
    try {
      snapshot = await api.plugin.request('supervisor.setSupervisorTarget', { target })
      showToast(`Wakes now use ${picked}`)
    } catch (err) {
      reportError('panel:set-supervisor-target', err)
      showToast(`Failed to set the supervisor session: ${err?.message || err}`, true)
    }
    // Also after a refusal, so the picker shows the choice that is still in force.
    renderAll(true)
    return
  }
  if (ev.target.id === 'prompt-version-select') {
    // Picking a version only selects it: View opens it, and a confirmation shown for another one is dropped.
    promptUi.selected = ev.target.value
    promptUi.apply = null
    renderAll(true)
    restoreFocus('prompt-version-select')
  }
})

document.addEventListener('keydown', (ev) => {
  if (activeTab === 'mindmap') detail.handleKeydown(ev)
  if (ev.key === 'Enter' && !ev.repeat && ev.target?.id === 'self-review-every') {
    ev.preventDefault()
    document.querySelector('[data-action="save-self-review-every"]')?.click()
  }
})

// `toggle` does not bubble, so it is caught on the way down. Remember whether the table of states is open.
document.addEventListener(
  'toggle',
  (ev) => {
    if (ev.target?.dataset?.detailsKey === 'states') mmState.statesOpen = Boolean(ev.target.open)
  },
  true
)

// Key auto-repeat on Enter must not submit (and so confirm) a form again.
document.addEventListener('keydown', (ev) => {
  if (ev.repeat && ev.key === 'Enter' && ev.target?.tagName !== 'TEXTAREA' && ev.target?.closest?.('form')) ev.preventDefault()
})

document.addEventListener('submit', async (ev) => {
  const form = ev.target
  if (form.matches('.ins-form[data-mail-to]')) {
    ev.preventDefault()
    const to = form.dataset.mailTo
    const host = form.dataset.mailHost || 'local'
    const subject = form.querySelector('[name="subject"]').value
    const body = form.querySelector('[name="body"]').value
    if (!confirmTwice(form, formKey(form), describeConfirm('mail', { to, host }))) return
    try {
      const res = await api.plugin.request('supervisor.sendMail', { to, host, subject, body, type: 'dispatch' })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(`Sent dispatch to ${to}`)
      renderAll(true)
    } catch (err) {
      reportError('panel:send-mail', err)
      showToast(`Send failed: ${err?.message || err}`, true)
    }
  } else if (form.matches('.brief-form[data-brief-project]')) {
    ev.preventDefault()
    const project = form.dataset.briefProject
    const cmd = form.querySelector('[name="cmd"]').value
    const ids = form.querySelector('[name="ids"]').value
    const detail = form.querySelector('[name="detail"]').value
    const action = form.querySelector('[name="action"]')?.value
    const scope = form.querySelector('[name="scope"]')?.value
    if (cmd === 'answer' || cmd === 'block') {
      const desc = describeConfirm('brief', { project, cmd, ids, action })
      if (!confirmTwice(form, formKey(form), desc)) return
    }
    try {
      const res = await api.plugin.request('supervisor.briefingAction', buildBriefingRequest({ project, cmd, ids, detail, action, scope }))
      if (res?.snapshot) snapshot = res.snapshot
      const trackerErrors = Array.isArray(res?.trackerErrors) ? res.trackerErrors : []
      if (trackerErrors.length) showToast(`${res?.message || `Recorded ${cmd}`} (tracker errors: ${trackerErrors.join('; ')})`, true)
      else showToast(res?.message || `Recorded ${cmd}`)
      renderAll(true)
    } catch (err) {
      reportError('panel:briefing-action', err)
      showToast(`Briefing action failed: ${err?.message || err}`, true)
    }
  }
})

async function boot() {
  try {
    const savedUi = await api?.storage?.get(STORAGE_STATE)
    const ui = sanitizeUiState(savedUi)
    if (ui.activeTab) activeTab = ui.activeTab
    if (activeTab === 'settings') void settings.load()
    if (ui.showActive !== undefined) mmState.showActive = ui.showActive
    if (ui.showRelationships !== undefined) mmState.showRelationships = ui.showRelationships
    if (ui.layoutMode) mmState.layoutMode = ui.layoutMode
    if (ui.zoom !== undefined) mmState.zoom = ui.zoom
    if (ui.expanded) {
      mmState.expanded = new Set(ui.expanded)
      initializedExpansion = true
    }
  } catch (err) {
    // the panel still works with default view state
    reportError('panel:load-ui-state', err)
  }

  api?.plugin?.on?.('supervisor.changed', () => {
    void loadSnapshot(false)
  })

  await loadSnapshot(false)
}

void boot()
