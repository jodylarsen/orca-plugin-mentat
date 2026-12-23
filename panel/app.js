import { esc, renderMindMap } from './mindmap.js'
import { reportError } from './report-error.js'
import { reloadLaunchCard } from './launch.js'
import { renderBriefingsView, renderCoverageView, renderSupervisorView, renderTicketsView } from './views.js'

const api = globalThis.orca
const $ = (id) => document.getElementById(id)

const STORAGE_STATE = 'supervisor.uiState'

let snapshot = null
let activeTab = 'mindmap'
let initializedExpansion = false
let activeTickMode = null

const mmState = {
  expanded: new Set(),
  selectedId: null,
  search: '',
  showActive: true,
  showRelationships: true,
  layoutMode: 'auto', // 'auto' | 'graph' | 'outline'
  zoom: 1
}

let toastTimer = null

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
    { id: 'mindmap', label: 'Agents', count: s.totalAgents },
    { id: 'tickets', label: 'Tickets', count: (snap.tickets || []).length },
    { id: 'briefings', label: 'Briefings', count: s.pendingDecisions + s.activeBlockers, warn: s.activeBlockers > 0 },
    { id: 'coverage', label: 'Coverage', count: `${s.projectsCovered}/${s.projectsTotal}` }
  ]
  $('tabs').innerHTML = tabs
    .map(
      (t) =>
        `<button type="button" role="tab" aria-selected="${activeTab === t.id}" class="${t.warn ? 'amb' : ''}" data-tab="${t.id}">${esc(t.label)}${t.count !== null ? `<span class="conta">${esc(t.count)}</span>` : ''}</button>`
    )
    .join('')
}

function renderGlance(snap) {
  const s = snap.summary
  $('glance').innerHTML = `
    <span class="tab-n c-working"><b>${s.working}</b> working</span>
    <span class="tab-sep">·</span>
    <span class="tab-n c-waiting"><b>${s.waiting}</b> waiting</span>
    <span class="tab-sep">·</span>
    <span class="tab-n c-done"><b>${s.idle}</b> idle</span>
    <span class="tab-sep">·</span>
    <span class="tab-n c-error"><b>${s.errors}</b> err</span>
    <span class="tab-sep">|</span>
    <span class="tab-n"><b>${s.projectsCovered}/${s.projectsTotal}</b> projects</span>
    <span class="tab-sep">|</span>
    <span class="tab-n c-waiting"><b>${s.activeBlockers}</b> blockers · <b>${s.pendingDecisions}</b> drafts</span>
  `
}

function renderAll(force = false) {
  if (!snapshot) return
  renderTabs(snapshot)
  renderGlance(snapshot)

  const main = $('main-view')
  const activeEl = document.activeElement
  const isTyping =
    !force &&
    activeEl &&
    main.contains(activeEl) &&
    (activeEl.tagName === 'INPUT' || activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'SELECT')

  if (!isTyping) {
    const vp = main.querySelector('.mm-viewport')
    const prevScroll = vp ? { top: vp.scrollTop, left: vp.scrollLeft } : null

    if (activeTab === 'mindmap') renderMindMap(main, snapshot, mmState)
    else if (activeTab === 'supervisor') renderSupervisorView(main, snapshot)
    else if (activeTab === 'tickets') renderTicketsView(main, snapshot)
    else if (activeTab === 'briefings') renderBriefingsView(main, snapshot)
    else if (activeTab === 'coverage') renderCoverageView(main, snapshot)

    if (activeTickMode) {
      const tickBtn = main.querySelector(`button[data-tick="${CSS.escape(activeTickMode)}"]`)
      if (tickBtn) {
        tickBtn.disabled = true
        tickBtn.innerHTML = '<span class="mm-spinner" aria-label="Running"></span>'
      }
    }

    const nextVp = main.querySelector('.mm-viewport')
    if (nextVp && prevScroll) {
      nextVp.scrollTop = prevScroll.top
      nextVp.scrollLeft = prevScroll.left
    }
  }

  $('footer-status').textContent = snapshot.errors?.length
    ? `${snapshot.errors.length} warning(s): ${snapshot.errors[0]}`
    : `${snapshot.hosts.join('+')} · cycle #${snapshot.clock.requested} · ${snapshot.clock.lastTickMessage}`
  $('footer-clock').textContent = new Date(snapshot.generatedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

async function loadSnapshot(refresh = false) {
  try {
    const method = refresh ? 'supervisor.refresh' : 'supervisor.snapshot'
    snapshot = await api.plugin.request(method)
    initDefaultExpansion(snapshot)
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
    return
  }

  if (target.dataset.supervisorClock) {
    ev.stopPropagation()
    const next = !snapshot?.clock?.builtInClockRunning
    try {
      snapshot = await api.plugin.request('supervisor.toggleClock', { enabled: next })
      const running = Boolean(snapshot?.clock?.builtInClockRunning)
      if (next && !running) {
        showToast(snapshot?.clock?.lastTickMessage || 'Could not start clock (lock held externally)', true)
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

  if (target.dataset.pauseId) {
    ev.stopPropagation()
    try {
      const res = await api.plugin.request('supervisor.togglePause', {
        kind: target.dataset.pauseKind,
        id: target.dataset.pauseId
      })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(`${res?.paused ? 'Paused' : 'Resumed'} supervision for ${target.dataset.pauseId}`)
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

  if (target.dataset.tick) {
    const mode = target.dataset.tick
    const origHtml = target.innerHTML
    activeTickMode = mode
    target.disabled = true
    target.innerHTML = '<span class="mm-spinner" aria-label="Running"></span>'
    try {
      const res = await api.plugin.request('supervisor.tick', { mode })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(res?.message || 'Tick completed')
    } catch (err) {
      reportError('panel:tick', err)
      showToast(`Tick failed: ${err?.message || err}`, true)
    } finally {
      activeTickMode = null
      target.disabled = false
      target.innerHTML = origHtml
      renderAll(true)
    }
    return
  }

  const action = target.dataset.action
  if (!action) return

  if (action === 'toggle-expand-all' && snapshot?.nodes) {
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
    mmState.zoom = Math.min(1.5, Math.round((mmState.zoom + 0.1) * 10) / 10)
    saveUiState()
    renderAll(true)
  } else if (action === 'zoom-out') {
    mmState.zoom = Math.max(0.5, Math.round((mmState.zoom - 0.1) * 10) / 10)
    saveUiState()
    renderAll(true)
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
  } else if (action === 'apply-prompt-version') {
    const sel = $('prompt-version-select')
    const editor = $('prompt-editor')
    const version = sel ? sel.value : ''
    if (!version) return
    try {
      snapshot = await api.plugin.request('supervisor.setPromptVersion', {
        version,
        text: editor ? editor.value : ''
      })
      showToast(`Active prompt set to ${(snapshot?.clock?.activePromptVersion || version.replace(/\.txt$/i, '')).replace(/^supervisor-prompt-/i, '')}`)
      renderAll(true)
    } catch (err) {
      reportError('panel:prompt-version', err)
      showToast(`Failed to switch prompt: ${err?.message || err}`, true)
    }
  }
})

document.addEventListener('input', (ev) => {
  if (ev.target.id === 'mm-search') {
    mmState.search = ev.target.value
    renderAll(true)
    const input = $('mm-search')
    if (input) {
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    }
  } else if (ev.target.id === 'prompt-editor') {
    const applyBtn = $('btn-apply-prompt')
    if (applyBtn) {
      applyBtn.disabled = !ev.target.value.trim()
    }
  }
})

document.addEventListener('change', async (ev) => {
  if (ev.target.id === 'supervisor-project-select') {
    const project = ev.target.value
    try {
      snapshot = await api.plugin.request('supervisor.setSupervisorProject', { project })
      showToast(`Supervisor project set to ${project || 'default'}`)
      renderAll(true)
    } catch (err) {
      reportError('panel:set-project', err)
      showToast(`Failed to set project: ${err?.message || err}`, true)
    }
    return
  }
  if (ev.target.id === 'prompt-version-select') {
    const val = ev.target.value
    const editor = $('prompt-editor')
    const applyBtn = $('btn-apply-prompt')
    if (val === '__custom__') {
      if (editor) {
        editor.readOnly = false
        editor.value = ''
        editor.focus()
      }
      if (applyBtn) {
        applyBtn.disabled = true
      }
    } else {
      const found = (snapshot?.clock?.promptVersions || []).find((v) => v.name === val)
      const text = found ? found.text || '' : snapshot?.clock?.activePromptText || ''
      if (editor) {
        editor.readOnly = true
        editor.value = text
      }
      if (applyBtn) {
        applyBtn.disabled = !text.trim()
      }
    }
  }
})

function confirmSubmitButton(form, label) {
  const btn = form.querySelector('button[type="submit"]')
  if (!btn) return true
  if (btn.dataset.confirmed === '1') {
    delete btn.dataset.confirmed
    return true
  }
  const orig = btn.textContent
  btn.dataset.confirmed = '1'
  btn.textContent = label
  setTimeout(() => {
    if (btn.dataset.confirmed === '1') {
      delete btn.dataset.confirmed
      btn.textContent = orig
    }
  }, 4000)
  return false
}

document.addEventListener('submit', async (ev) => {
  const form = ev.target
  if (form.matches('.ins-form[data-mail-to]')) {
    ev.preventDefault()
    if (!confirmSubmitButton(form, 'Confirm Send')) return
    const to = form.dataset.mailTo
    const host = form.dataset.mailHost || 'local'
    const subject = form.querySelector('[name="subject"]').value
    const body = form.querySelector('[name="body"]').value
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
    if ((cmd === 'answer' || cmd === 'block') && !confirmSubmitButton(form, `Confirm ${cmd}`)) return
    try {
      const res = await api.plugin.request('supervisor.briefingAction', { project, cmd, ids, detail })
      if (res?.snapshot) snapshot = res.snapshot
      showToast(res?.message || `Recorded ${cmd}`)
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
    if (savedUi && typeof savedUi === 'object') {
      if (typeof savedUi.activeTab === 'string') activeTab = savedUi.activeTab
      if (typeof savedUi.showActive === 'boolean') mmState.showActive = savedUi.showActive
      if (typeof savedUi.showRelationships === 'boolean') mmState.showRelationships = savedUi.showRelationships
      if (typeof savedUi.layoutMode === 'string') mmState.layoutMode = savedUi.layoutMode
      if (typeof savedUi.zoom === 'number') mmState.zoom = savedUi.zoom
      if (Array.isArray(savedUi.expanded)) {
        mmState.expanded = new Set(savedUi.expanded)
        initializedExpansion = true
      }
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
