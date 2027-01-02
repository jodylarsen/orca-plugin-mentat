import { applyActiveFilter, formatOptionLines } from './logic.js'
import { DETAIL_PANEL_ID } from './session-detail.js'
import { renderStateSection, stateLabel } from './state-diagram.js'

// Use the parent's own state for the Agents tab only. Keep the aggregate on the original snapshot.
const displayNode = (n) => n?.leadState ? { ...n, state: n.leadState } : n

export const subagentText = (count) => esc(count + (count === 1 ? ' subagent' : ' subagents'))

export function esc(val) {
  return String(val ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

// Outcome picker for inspector answer forms: the worker closes tickets only for 'close'.
const ACTION_SELECT_HTML = `<select name="action" class="theme-select" aria-label="Outcome of this answer">
  <option value="custom" selected>Other / note only</option>
  <option value="proceed">Proceed</option>
  <option value="hold">Keep on hold</option>
  <option value="close">Close the ticket(s)</option>
</select>`

const STATE_ORDER = { blocked: 0, waiting: 1, error: 2, working: 3, unknown: 4, done: 5, idle: 6 }

/**
 * Determine if a node is visible given expanded state, search filter, and showActive toggle.
 */
export function buildVisibleTree(snapshot, state) {
  const showActive = state.showActive !== false
  // Excluded and Orca-hidden projects go first, with their sessions; a no-op on a snapshot already filtered.
  const nodes = applyActiveFilter(snapshot, showActive).nodes || {}
  const rootId = snapshot.rootId
  if (!rootId || !nodes[rootId]) return { visibleIds: new Set(), collapsedAncestors: new Map() }

  const search = (state.search || '').trim().toLowerCase()

  const matchesSearch = (n) => {
    if (!search) return true
    return (
      (n.label || '').toLowerCase().includes(search) ||
      (n.subtitle || '').toLowerCase().includes(search) ||
      (n.branch || '').toLowerCase().includes(search) ||
      (n.host || '').toLowerCase().includes(search) ||
      (n.agentType || '').toLowerCase().includes(search)
    )
  }

  const isActiveNode = (n) => {
    if (n.kind === 'root' || n.kind === 'supervisor') return true
    if (n.kind === 'project') {
      // An excluded project has no activity to report; with the filter off it is shown all the same.
      if (n.excluded) return true
      const m = n.metrics || {}
      return (m.workingChildren || 0) > 0 || (m.waitingChildren || 0) > 0 || (m.openDrafts || 0) > 0 || (m.blockers || 0) > 0
    }
    return n.runningSubagents > 0 || ['working', 'waiting', 'blocked', 'error'].includes(n.leadState ?? n.state)
  }

  // Precompute which nodes have matching descendants when searching or filtering
  const keepSubtree = new Map()
  const visitKeep = (id, depth = 0) => {
    if (depth > 20 || keepSubtree.has(id)) return keepSubtree.get(id) || false
    const n = nodes[id]
    if (!n) return false
    let keep = matchesSearch(n) && (!showActive || isActiveNode(n))
    for (const cid of n.childrenIds || []) {
      if (visitKeep(cid, depth + 1)) keep = true
    }
    keepSubtree.set(id, keep)
    return keep
  }
  visitKeep(rootId)

  const visibleIds = new Set()
  const collapsedAncestors = new Map() // hiddenNodeId -> nearest visible ancestorId

  const walk = (id, nearestVisible, isVisible, depth = 0) => {
    if (depth > 20) return
    const n = nodes[id]
    if (!n) return
    const shouldShow = isVisible && (keepSubtree.get(id) || id === rootId)
    if (shouldShow) {
      visibleIds.add(id)
    } else if (nearestVisible) {
      collapsedAncestors.set(id, nearestVisible)
    }
    const expanded = state.expanded.has(id) || Boolean((state.search || '').trim()) || Boolean(search)
    const nextVisibleParent = shouldShow ? id : nearestVisible
    for (const cid of n.childrenIds || []) {
      walk(cid, nextVisibleParent, shouldShow && expanded, depth + 1)
    }
  }
  walk(rootId, null, true)

  return { visibleIds, collapsedAncestors }
}

/**
 * Aggregate relationships so edges pointing to collapsed descendants bubble up
 * to their nearest visible ancestor.
 */
export function resolveVisibleRelationships(relationships, visibleIds, collapsedAncestors) {
  const agg = new Map()
  for (const r of relationships || []) {
    const fromId = visibleIds.has(r.fromId) ? r.fromId : collapsedAncestors.get(r.fromId)
    const toId = visibleIds.has(r.toId) ? r.toId : collapsedAncestors.get(r.toId)
    if (!fromId || !toId || fromId === toId) continue
    const key = `${fromId}->${toId}:${r.kind}`
    const prev = agg.get(key)
    if (prev) {
      prev.count += r.count
      prev.active = prev.active || r.active
      prev.label = `${prev.count} ${r.kind}${prev.count > 1 ? 's' : ''}`
    } else {
      agg.set(key, { ...r, fromId, toId })
    }
  }
  return Array.from(agg.values())
}

/**
 * Compute tidy top-down vertical graph coordinates with grid-wrapping for large leaf groups.
 */
export function layoutVerticalGraph(snapshot, visibleIds) {
  const nodes = snapshot.nodes || {}
  const rootId = snapshot.rootId
  const NODE_W = 196
  const NODE_H = 68
  const GAP_X = 22
  const GAP_Y = 44
  const MAX_COLS = 4

  const visibleChildren = (id) => {
    const n = nodes[id]
    if (!n) return []
    return (n.childrenIds || [])
      .filter((cid) => visibleIds.has(cid))
      .sort((a, b) => {
        const sa = STATE_ORDER[nodes[a]?.state] ?? 9
        const sb = STATE_ORDER[nodes[b]?.state] ?? 9
        if (sa !== sb) return sa - sb
        return (nodes[a]?.label || '').localeCompare(nodes[b]?.label || '')
      })
  }

  // Determine subtree bounding box sizes
  const sizes = new Map()
  const measure = (id, depth = 0) => {
    if (depth > 20 || sizes.has(id)) return sizes.get(id) || { w: NODE_W, h: NODE_H }
    const children = visibleChildren(id)
    if (children.length === 0) {
      const s = { w: NODE_W, h: NODE_H, grid: false }
      sizes.set(id, s)
      return s
    }
    // If all children are leaves and > MAX_COLS, lay them out in a compact grid. Grid children are
    // leaves by construction (no visible children), so there are no grandchildren left to place.
    const allLeaves = children.every((cid) => visibleChildren(cid).length === 0)
    if (allLeaves && children.length > MAX_COLS) {
      const cols = Math.min(MAX_COLS, children.length)
      const rows = Math.ceil(children.length / cols)
      const w = cols * NODE_W + (cols - 1) * GAP_X
      const h = NODE_H + GAP_Y + rows * NODE_H + (rows - 1) * 20
      const s = { w, h, grid: true, cols }
      sizes.set(id, s)
      return s
    }
    let totalW = 0
    let maxChildH = 0
    for (let i = 0; i < children.length; i++) {
      const cs = measure(children[i], depth + 1)
      totalW += cs.w + (i > 0 ? GAP_X : 0)
      if (cs.h > maxChildH) maxChildH = cs.h
    }
    const s = { w: Math.max(NODE_W, totalW), h: NODE_H + GAP_Y + maxChildH, grid: false }
    sizes.set(id, s)
    return s
  }

  if (!visibleIds.has(rootId)) return { positions: {}, width: 600, height: 400, treeEdges: [] }
  const rootSize = measure(rootId)

  const positions = {}
  const treeEdges = []

  const place = (id, leftX, topY, depth = 0) => {
    if (depth > 20) return
    const s = sizes.get(id) || { w: NODE_W, h: NODE_H, grid: false }
    const x = Math.round(leftX + (s.w - NODE_W) / 2)
    const y = Math.round(topY)
    positions[id] = { x, y, w: NODE_W, h: NODE_H }

    const children = visibleChildren(id)
    if (children.length === 0) return

    if (s.grid) {
      const cols = s.cols
      const gridW = cols * NODE_W + (cols - 1) * GAP_X
      const startX = leftX + (s.w - gridW) / 2
      const baseY = y + NODE_H + GAP_Y
      children.forEach((cid, idx) => {
        const col = idx % cols
        const row = Math.floor(idx / cols)
        const cx = Math.round(startX + col * (NODE_W + GAP_X))
        const cy = Math.round(baseY + row * (NODE_H + 20))
        positions[cid] = { x: cx, y: cy, w: NODE_W, h: NODE_H }
        treeEdges.push({ fromId: id, toId: cid, state: nodes[cid]?.state || 'idle' })
      })
      return
    }

    let curX = leftX
    const totalChildrenW = children.reduce((sum, cid, i) => sum + (sizes.get(cid)?.w || NODE_W) + (i > 0 ? GAP_X : 0), 0)
    if (totalChildrenW < s.w) curX = leftX + (s.w - totalChildrenW) / 2

    for (const cid of children) {
      const cs = sizes.get(cid) || { w: NODE_W, h: NODE_H }
      place(cid, curX, y + NODE_H + GAP_Y, depth + 1)
      treeEdges.push({ fromId: id, toId: cid, state: nodes[cid]?.state || 'idle' })
      curX += cs.w + GAP_X
    }
  }

  const PAD = 24
  place(rootId, PAD, PAD)

  return {
    positions,
    width: Math.max(640, Math.round(rootSize.w + PAD * 2)),
    height: Math.max(440, Math.round(rootSize.h + PAD * 2)),
    treeEdges
  }
}

function buildEdgePath(x1, y1, x2, y2) {
  const midY = Math.round((y1 + y2) / 2)
  return `M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}`
}

function buildRelArc(p1, p2, idx) {
  const x1 = p1.x + p1.w / 2
  const y1 = p1.y + p1.h / 2
  const x2 = p2.x + p2.w / 2
  const y2 = p2.y + p2.h / 2
  const dx = x2 - x1
  const dy = y2 - y1
  const dist = Math.hypot(dx, dy) || 1
  const offset = ((idx % 3) + 1) * 28
  const nx = (-dy / dist) * offset
  const ny = (dx / dist) * offset
  const cx = Math.round((x1 + x2) / 2 + nx)
  const cy = Math.round((y1 + y2) / 2 + ny)
  return {
    d: `M ${Math.round(x1)} ${Math.round(y1)} Q ${cx} ${cy}, ${Math.round(x2)} ${Math.round(y2)}`,
    lx: Math.round((x1 + 2 * cx + x2) / 4),
    ly: Math.round((y1 + 2 * cy + y2) / 4)
  }
}

function remoteHostPills(node) {
  if (node.kind !== 'project' || !node.host) return ''
  return node.host
    .split(',')
    .map((h) => h.trim())
    .filter((h) => h && h !== 'local')
    .map((h) => `<span class="mm-badge">${esc(h)}</span>`)
    .join('')
}

// Pausing is independent of the supervisor clock (an external clock may be running). The worker says what
// a session is paused with, by the rule the driver holds it by; the tree alone does not decide it.
const PAUSED_BY = { project: 'Paused by parent project', coordinator: 'Paused with its coordinator' }

// Text marking for a project in the excludedProjects setting, so the state is not shown by styling alone.
function excludedBadgeHtml(n) {
  return n.excluded
    ? '<span class="mm-badge mm-excluded-badge" title="Excluded from supervision (excludedProjects setting)">excluded</span>'
    : ''
}

// Says why a project appears only with Show Active off. The text is fixed, so there is nothing to escape.
function hiddenInOrcaBadgeHtml(n) {
  return n.hiddenInOrca
    ? '<span class="mm-badge mm-excluded-badge" title="Hidden from Orca\'s sidebar (orca repo hide). Shown here only while Show Active is off.">hidden in Orca</span>'
    : ''
}

export function pauseButtonHtml(n, snapshot) {
  // An excluded project is not supervised, so there is nothing to pause or resume.
  if (n.excluded) return ''
  if (n.kind === 'supervisor') {
    const running = Boolean(snapshot?.clock?.builtInClockRunning)
    const iconSvg = !running
      ? '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><polygon points="2,1 9,5 2,9" fill="currentColor"/></svg>'
      : '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="1.5" y="1" width="2.5" height="8" fill="currentColor"/><rect x="6" y="1" width="2.5" height="8" fill="currentColor"/></svg>'
    const title = running ? 'Pause supervisor clock' : 'Start supervisor clock'
    return `<button type="button" class="mm-pause-btn ${!running ? 'is-paused' : ''}" data-supervisor-clock="true" title="${title}">${iconSvg}</button>`
  }
  if (n.kind !== 'project' && n.kind !== 'agent') return ''
  const targetId =
    n.kind === 'project'
      ? (n.label || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')
      : n.pauseKey || n.terminalHandle || n.id
  const inheritedReason = PAUSED_BY[n.pausedBy] || ''
  const isPaused = Boolean(n.paused) || Boolean(inheritedReason)
  // While the stored pauses cannot be read the worker refuses a click, and "Pause" would say that it is not paused.
  const unknownReason = snapshot?.paused?.error ? 'Whether this is paused is not known: the stored pauses could not be read' : ''
  const disabledAttr = inheritedReason || unknownReason ? 'disabled' : ''
  const iconSvg = isPaused
    ? '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><polygon points="2,1 9,5 2,9" fill="currentColor"/></svg>'
    : '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><rect x="1.5" y="1" width="2.5" height="8" fill="currentColor"/><rect x="6" y="1" width="2.5" height="8" fill="currentColor"/></svg>'
  const title = unknownReason || inheritedReason || (isPaused ? 'Resume supervision' : 'Pause supervision')
  return `<button type="button" class="mm-pause-btn ${isPaused ? 'is-paused' : ''}" data-pause-kind="${esc(n.kind)}" data-pause-id="${esc(targetId)}" data-pause-to="${isPaused ? 'resumed' : 'paused'}"${n.kind === 'agent' && n.sessionId ? ` data-pause-session="${esc(n.sessionId)}"` : ''} title="${esc(title)}" ${disabledAttr}>${iconSvg}</button>`
}

/** What a click on a pause button came to. */
export function pauseToast(res, id) {
  if (res?.notListed) return `Stored the pause for ${id}, but Orca no longer lists that session: it holds the session once it is back, and you can lift it under "Other paused sessions".`
  return `${res?.paused ? 'Paused' : 'Resumed'} supervision for ${id}`
}

// Without this the tree would show nothing as paused, which is not what is known.
export function pausesUnreadHtml(paused) {
  if (!paused?.error) return ''
  return `<section class="card" role="alert"><div class="card-title"><span>Pauses not known</span></div><p>The stored pauses could not be read, so the tree does not show what is paused, and nothing can be paused or resumed until the file is repaired: ${esc(paused.error)}</p></section>`
}

// Pauses of sessions the tree has no node for: without this list nobody could see or lift them.
export function unseenPausesHtml(pauses = []) {
  if (!pauses.length) return ''
  const row = (p) => `
      <div class="ins-actions">
        <span>${esc(p.label)}</span>
        <span class="mm-badge">${p.gone ? 'terminal gone' : 'not shown in the tree'}</span>
        <button type="button" class="mm-btn" data-pause-kind="agent" data-pause-id="${esc(p.id)}" data-pause-to="resumed" aria-label="Resume supervision of ${esc(p.label)}">Resume</button>
      </div>`
  return `<section class="card" aria-label="Other paused sessions"><div class="card-title"><span>Other paused sessions</span></div>${pauses.map(row).join('')}</section>`
}

export function renderMindMap(container, fullSnapshot, state) {
  // Everything below draws the filtered tree: a node Show Active leaves out is not in it, so it has
  // no card, no row, no link and no detail view, and a worker whose coordinator went sits under its project.
  const snapshot = applyActiveFilter(fullSnapshot, state.showActive !== false)
  const nodes = snapshot.nodes || {}
  const { visibleIds, collapsedAncestors } = buildVisibleTree(snapshot, state)
  const rels = state.showRelationships
    ? resolveVisibleRelationships(snapshot.relationships, visibleIds, collapsedAncestors)
    : []

  const isNarrow = container.clientWidth > 0 && container.clientWidth < 640
  const mode = state.layoutMode === 'auto' ? (isNarrow ? 'outline' : 'graph') : state.layoutMode

  const expandableIds = Object.values(nodes)
    .filter((n) => (n.childrenIds || []).length > 0)
    .map((n) => n.id)
  const allExpanded = expandableIds.length > 0 && expandableIds.every((id) => state.expanded.has(id))

  const toolbarHtml = `
    ${pausesUnreadHtml(fullSnapshot.paused)}
    ${unseenPausesHtml(fullSnapshot.unseenPauses)}
    <div class="mm-toolbar">
      <button type="button" class="mm-btn ${allExpanded ? 'active' : ''}" data-action="toggle-expand-all">${allExpanded ? 'Contract all' : 'Expand all'}</button>
      <button type="button" class="mm-btn ${state.showActive !== false ? 'active' : ''}" data-action="toggle-show-active" aria-pressed="${state.showActive !== false}" title="On: only projects and sessions that need attention or are working, without excluded projects and projects hidden in Orca's sidebar. Off: everything.">Show Active</button>
      <button type="button" class="mm-btn ${state.showRelationships ? 'active' : ''}" data-action="toggle-rels">Links (${rels.length})</button>
      <button type="button" class="mm-btn" data-action="toggle-layout">${mode === 'outline' ? 'Graph view' : 'Outline view'}</button>
      <input type="search" class="mm-search" id="mm-search" placeholder="Filter agents / projects…" value="${esc(state.search)}" />
      ${
        mode === 'graph'
          ? `<button type="button" class="mm-btn" data-action="zoom-out">−</button>
             <span class="ins-k">${Math.round(state.zoom * 100)}%</span>
             <button type="button" class="mm-btn" data-action="zoom-in">+</button>`
          : ''
      }
    </div>
  `

  const selectedNode = state.selectedId && nodes[state.selectedId] ? nodes[state.selectedId] : nodes[snapshot.rootId]
  const inspectorHtml = state.selectedId && nodes[state.selectedId] ? renderInspector(displayNode(selectedNode), snapshot, state) : ''

  if (mode === 'outline') {
    const outlineHtml = renderOutlineTree(snapshot, visibleIds, rels, state)
    container.innerHTML = `${toolbarHtml}<div class="mm-layout"><div class="mm-viewport outline-mode" role="tree">${outlineHtml}</div>${inspectorHtml}</div>`
    return
  }

  const layout = layoutVerticalGraph(snapshot, visibleIds)
  const treePaths = layout.treeEdges
    .map((e) => {
      const p1 = layout.positions[e.fromId]
      const p2 = layout.positions[e.toId]
      if (!p1 || !p2) return ''
      const cls = e.state === 'working' ? 'active' : e.state === 'waiting' || e.state === 'blocked' ? 'waiting' : ''
      return `<path class="mm-edge-tree ${cls}" d="${buildEdgePath(p1.x + p1.w / 2, p1.y + p1.h, p2.x + p2.w / 2, p2.y)}" />`
    })
    .join('')

  const relPaths = rels
    .map((r, idx) => {
      const p1 = layout.positions[r.fromId]
      const p2 = layout.positions[r.toId]
      if (!p1 || !p2) return ''
      const arc = buildRelArc(p1, p2, idx)
      const cls = `mm-edge-rel ${esc(r.kind)} ${r.active ? 'active' : ''}`
      return `<g><path class="${cls}" d="${arc.d}"><title>${esc(r.subject || r.label)}</title></path><text class="mm-edge-label ${esc(r.kind)}" x="${arc.lx}" y="${arc.ly}" text-anchor="middle">${esc(r.label)}</text></g>`
    })
    .join('')

  const nodeCardsHtml = Array.from(visibleIds)
    .map((id) => {
      const n = displayNode(nodes[id])
      const pos = layout.positions[id]
      if (!n || !pos) return ''
      const hasChildren = (n.childrenIds || []).length > 0
      const expanded = state.expanded.has(id) || Boolean((state.search || '').trim())
      const selected = selectedNode && selectedNode.id === id
      const pulse = !n.paused && (n.state === 'working' || n.state === 'waiting' || n.state === 'blocked') ? 'pulse' : ''
      const toggleLabel = expanded ? '−' : `+ ${n.childrenIds.length}`
      return `
        <div class="mm-node c-${esc(n.state)} kind-${esc(n.kind)} ${selected ? 'selected' : ''} ${n.excluded ? 'excluded' : n.paused ? 'paused' : ''}" data-node-id="${esc(id)}" tabindex="0" aria-controls="${DETAIL_PANEL_ID}">
          <div class="mm-node-head">
            <span class="mm-dot ${pulse}"></span>
            <span class="mm-title" title="${esc(n.label)}">${esc(n.label)}</span>
            ${remoteHostPills(n)}
            ${excludedBadgeHtml(n)}
            ${hiddenInOrcaBadgeHtml(n)}
            ${n.badge && !n.excluded ? `<span class="mm-badge">${esc(n.badge)}</span>` : ''}
            ${pauseButtonHtml(n, snapshot)}
          </div>
          <div class="mm-sub" title="${esc(n.subtitle)}">${esc(n.subtitle)}</div>
          <div class="mm-meta">
            <span class="mm-state-pill">${esc(stateLabel(snapshot.sessionStateMachine, n.state))}</span>
            <span>${esc(n.host)}</span>
          </div>
          ${hasChildren ? `<button type="button" class="mm-toggle" data-toggle-id="${esc(id)}" aria-expanded="${expanded}">${esc(toggleLabel)}</button>` : ''}
        </div>
      `
    })
    .join('')

  container.innerHTML = `
    ${toolbarHtml}
    <div class="mm-layout">
      <div class="mm-viewport" id="mm-viewport">
        <div class="mm-stage" id="mm-stage">
          <svg class="mm-svg" width="${layout.width}" height="${layout.height}" viewBox="0 0 ${layout.width} ${layout.height}">
            ${treePaths}
            ${relPaths}
          </svg>
          ${nodeCardsHtml}
        </div>
      </div>
      ${inspectorHtml}
    </div>
  `

  // Position nodes & size stage via DOM properties. (Inline style attributes are also permitted by the
  // frame CSP, which allows style-src 'unsafe-inline'; setting el.style keeps the markup free of them.)
  const stage = container.querySelector('#mm-stage')
  if (stage) {
    stage.style.width = `${layout.width}px`
    stage.style.height = `${layout.height}px`
    stage.style.transform = `scale(${state.zoom})`
    for (const el of stage.querySelectorAll('.mm-node')) {
      const pos = layout.positions[el.dataset.nodeId]
      if (pos) {
        el.style.left = `${pos.x}px`
        el.style.top = `${pos.y}px`
        el.style.width = `${pos.w}px`
        el.style.minHeight = `${pos.h}px`
      }
    }
  }
}

function renderOutlineTree(snapshot, visibleIds, rels, state) {
  const nodes = snapshot.nodes || {}
  const relsByNode = new Map()
  for (const r of rels) {
    if (!relsByNode.has(r.fromId)) relsByNode.set(r.fromId, [])
    relsByNode.get(r.fromId).push(r)
  }

  const renderBranch = (id, depth = 0) => {
    if (depth > 20 || !visibleIds.has(id)) return ''
    const n = displayNode(nodes[id])
    if (!n) return ''
    const children = (n.childrenIds || []).filter((cid) => visibleIds.has(cid))
    const hasChildren = (n.childrenIds || []).length > 0
    const expanded = state.expanded.has(id) || Boolean((state.search || '').trim())
    const selected = state.selectedId === id
    const nodeRels = relsByNode.get(id) || []
    const relPills = nodeRels
      .slice(0, 3)
      .map((r) => `<span class="mm-badge c-${r.kind === 'blocker' ? 'waiting' : 'working'}" title="${esc(r.subject || '')}">→ ${esc(nodes[r.toId]?.label || r.toId)}: ${esc(r.label)}</span>`)
      .join('')

    return `
      <div class="ol-item" role="treeitem" aria-selected="${selected}" aria-expanded="${hasChildren ? expanded : 'false'}">
        <div class="ol-row c-${esc(n.state)} ${selected ? 'selected' : ''} ${n.excluded ? 'excluded' : n.paused ? 'paused' : ''}" data-node-id="${esc(id)}" tabindex="0" aria-controls="${DETAIL_PANEL_ID}">
          ${
            hasChildren
              ? `<button type="button" class="ol-toggle" data-toggle-id="${esc(id)}">${expanded ? '▾' : '▸'}</button>`
              : `<span class="ol-spacer">•</span>`
          }
          <span class="mm-dot ${!n.paused && (n.state === 'working' || n.state === 'waiting') ? 'pulse' : ''}"></span>
          <span class="mm-title">${esc(n.label)}</span>
          ${remoteHostPills(n)}
          ${excludedBadgeHtml(n)}
          ${hiddenInOrcaBadgeHtml(n)}
          ${n.badge && !n.excluded ? `<span class="mm-badge">${esc(n.badge)}</span>` : ''}
          ${n.runningSubagents ? `<span class="mm-badge">${subagentText(n.runningSubagents)}</span>` : ''}
          <span class="mm-state-pill">${esc(stateLabel(snapshot.sessionStateMachine, n.state))}</span>
          ${pauseButtonHtml(n, snapshot)}
          ${relPills}
        </div>
        ${expanded && children.length > 0 ? `<div class="ol-children">${children.map((cid) => renderBranch(cid, depth + 1)).join('')}</div>` : ''}
      </div>
    `
  }

  return `<div class="ol-tree">${renderBranch(snapshot.rootId)}</div>`
}

function renderInspector(node, snapshot, state) {
  if (!node) return '<aside class="mm-inspector"><p class="ins-k">Select a node to inspect.</p></aside>'
  const relatedMsgs = (snapshot.messages || [])
    .filter((m) => m.from === node.terminalHandle || m.to === node.terminalHandle)
    .slice(0, 6)

  const canOpen = !node.excluded && Boolean(node.terminalHandle || node.workspaceId)
  const canMail = !node.excluded && Boolean(node.terminalHandle)

  let projectSection = ''
  if (node.excluded) {
    projectSection =
      '<div class="ins-k">Excluded from supervision. This project is listed in the excludedProjects setting: Mentat does not supervise it, and its agents are not shown. It appears here only while Show Active is off.</div>'
  } else if (node.kind === 'project') {
    const projSlug = (node.label || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')
    const brief = (snapshot.briefings || []).find(
      (b) => b.project === projSlug || b.project === (node.label || '').toLowerCase()
    )
    const childAgents = (node.childrenIds || []).map((id) => snapshot.nodes?.[id]).filter(Boolean)
    const attentionAgents = childAgents.filter(
      (a) => a.state === 'blocked' || a.state === 'waiting' || a.state === 'error'
    )

    if (brief?.activeBlockers?.length) {
      const blockerDetails = brief.activeBlockers
        .map((bid) => {
          const ev = (brief.recentEvents || []).find((e) => e.kind === 'block' && (e.ids || []).includes(bid))
          return `
            <div class="brief-draft c-waiting">
              <div><b>Blocker: ${esc(bid)}</b></div>
              <div class="ins-v">${esc(ev?.detail || 'No detail recorded in ledger.')}</div>
              <form class="ins-form brief-form" data-brief-project="${esc(brief.project)}">
                <input type="hidden" name="cmd" value="answer" />
                <input type="hidden" name="ids" value="${esc(bid)}" />
                <input type="hidden" name="scope" value="${esc(ev?.detail || '')}" />
                ${ACTION_SELECT_HTML}
                <input type="text" name="detail" class="ins-input" placeholder="Resolution / decision to unblock…" required />
                <button type="submit" class="mm-btn">Resolve Blocker (${esc(bid)})</button>
                <div class="confirm-msg" role="status" aria-live="polite"></div>
              </form>
            </div>`
        })
        .join('')
      projectSection += `<div><div class="ins-k c-waiting">Active Blockers (${brief.activeBlockers.length})</div>${blockerDetails}</div>`
    }

    if (brief?.pendingDrafts?.length) {
      const draftCards = brief.pendingDrafts
        .map((d) => {
          const opts = formatOptionLines(d.options)
            .map((line) => `• ${esc(line)}`)
            .join('\n')
          return `
            <div class="brief-draft">
              <div><b>[${esc(d.id)}]</b> ${esc(d.question)}</div>
              <div class="ins-k">Rec: <b>${esc(d.recommendation)}</b> · Impact: ${esc(d.impact)}</div>
              <div class="ins-msg">${opts}</div>
              <form class="ins-form brief-form" data-brief-project="${esc(brief.project)}">
                <input type="hidden" name="cmd" value="answer" />
                <input type="hidden" name="ids" value="${esc(d.id)}" />
                <input type="hidden" name="scope" value="${esc(d.question || '')}" />
                ${ACTION_SELECT_HTML}
                <input type="text" name="detail" class="ins-input" value="${esc(d.recommendation)}" required />
                <button type="submit" class="mm-btn">Record Decision (${esc(d.id)})</button>
                <div class="confirm-msg" role="status" aria-live="polite"></div>
              </form>
            </div>`
        })
        .join('')
      projectSection += `<div><div class="ins-k">Pending Decisions (${brief.pendingDrafts.length})</div>${draftCards}</div>`
    }

    if (attentionAgents.length) {
      const btns = attentionAgents
        .map(
          (a) =>
            `<button type="button" class="mm-btn c-${esc(a.state)}" data-open-node="${esc(a.id)}">Focus: ${esc(a.label)} (${esc(a.state)})</button>`
        )
        .join('')
      projectSection += `<div><div class="ins-k c-waiting">Agents Needing Attention (${attentionAgents.length})</div><div class="ins-actions">${btns}</div></div>`
    }

    if (!projectSection) {
      const m = node.metrics || {}
      projectSection = `<div class="ins-k">No active blockers or pending decisions (${m.workingChildren || 0} working, ${m.doneChildren || 0} done).</div>`
    } else if (brief) {
      projectSection =
        `<div class="ins-actions"><button type="button" class="mm-btn active" data-open-blockers="${esc(brief.project)}">Open Blockers in Editor Pane</button></div>` +
        projectSection
    }
  }

  return `
    <aside class="mm-inspector c-${esc(node.state)}" id="${DETAIL_PANEL_ID}" tabindex="-1" role="region" aria-label="Details for ${esc(node.label)}" data-detail-for="${esc(node.id)}">
      <div class="ins-head">
        <span class="ins-title" title="${esc(node.label)}">${esc(node.label)}</span>
        <span class="mm-badge">${esc(node.excluded ? 'excluded' : node.state)}</span>
        <button type="button" class="mm-btn ins-close" data-action="close-inspector" data-focus-key="close" aria-label="Close details" title="Close (Esc)">×</button>
      </div>
      <div class="ins-kv">
        <span class="ins-k">Kind</span><span class="ins-v">${esc(node.kind)}${node.role ? ` (${esc(node.role)})` : ''}</span>
        <span class="ins-k">Host</span><span class="ins-v">${esc(node.host)}</span>
        ${node.runningSubagents || node.leadState ? `<span class="ins-k">Running subagents</span><span class="ins-v">${esc(node.runningSubagents ?? 0)}${node.leadState ? ' · parent ' + esc(stateLabel(snapshot.sessionStateMachine, node.leadState)) : ''}</span>` : ''}
        ${node.agentType ? `<span class="ins-k">Agent</span><span class="ins-v">${esc(node.agentType)}</span>` : ''}
        ${node.workspaceName ? `<span class="ins-k">Workspace</span><span class="ins-v">${esc(node.workspaceName)}</span>` : ''}
        ${node.branch ? `<span class="ins-k">Branch</span><span class="ins-v">${esc(node.branch)}</span>` : ''}
        ${node.terminalHandle ? `<span class="ins-k">Terminal</span><span class="ins-v">${esc(node.terminalHandle)}</span>` : ''}
      </div>
      ${renderStateSection(node, snapshot.sessionStateMachine, { esc, statesOpen: Boolean(state?.statesOpen) })}
      ${projectSection}
      ${
        canOpen
          ? `<div class="ins-actions">
               <button type="button" class="mm-btn" data-open-node="${esc(node.id)}">Focus in Orca</button>
             </div>`
          : ''
      }
      ${node.lastMessage ? `<div><div class="ins-k">Latest output</div><div class="ins-msg">${esc(node.lastMessage)}</div></div>` : ''}
      ${
        relatedMsgs.length > 0
          ? `<div>
               <div class="ins-k">Recent orchestration mail (${relatedMsgs.length})</div>
               <div class="ins-msg">${relatedMsgs.map((m) => `[${esc(m.type)}] ${esc(m.subject)}`).join('\n')}</div>
             </div>`
          : ''
      }
      ${
        canMail
          ? `<form class="ins-form" data-mail-to="${esc(node.terminalHandle)}" data-mail-host="${esc(node.host)}">
               <div class="ins-k">Send dispatch / mail</div>
               <input type="text" name="subject" class="ins-input" placeholder="Subject" value="Supervisor check-in" required />
               <textarea name="body" class="ins-input" rows="2" placeholder="Message body…" required></textarea>
               <button type="submit" class="mm-btn">Send to ${esc(node.agentType || 'agent')}</button>
               <div class="confirm-msg" role="status" aria-live="polite"></div>
             </form>`
          : ''
      }
    </aside>
  `
}
