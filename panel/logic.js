// Pure helpers shared by app.js / views.js / mindmap.js and the node:test suite.

export const TABS = ['supervisor', 'driver', 'mindmap', 'tickets', 'briefings', 'review', 'coverage', 'settings']
export const LAYOUT_MODES = ['auto', 'graph', 'outline']
export const ZOOM_MIN = 0.5
export const ZOOM_MAX = 1.5
export const ANSWER_ACTIONS = ['proceed', 'hold', 'close', 'custom']

/**
 * Whether the Agents tab's Show Active filter leaves a project out: one excluded from supervision,
 * or one hidden from Orca's sidebar. Activity does not bring it back. A missing flag means the
 * project is not hidden. With the filter off nothing is left out.
 */
export function hiddenByActiveFilter(node, showActive) {
  if (!showActive || !node || node.kind !== 'project') return false
  return node.excluded === true || node.hiddenInOrca === true
}

const MAX_TREE_DEPTH = 20

/**
 * The project a session belongs to: the one the collector recorded in `projectId`, whatever the
 * session is nested under (a worker sits under its coordinator, which may be in another project).
 * A node without `projectId` belongs to the nearest project above it.
 */
function ownProjectOf(node, nodes) {
  if (node.projectId && nodes[node.projectId]) return nodes[node.projectId]
  let cur = node.parentId ? nodes[node.parentId] : null
  for (let depth = 0; cur && depth <= MAX_TREE_DEPTH; depth++) {
    if (cur.kind === 'project') return cur
    cur = cur.parentId ? nodes[cur.parentId] : null
  }
  return null
}

/**
 * Whether Show Active leaves this node out: a project by its own flags, a session by the flags of
 * the project it belongs to, never by where it sits in the tree.
 */
export function leftOutByActiveFilter(node, nodes, showActive) {
  if (!showActive || !node) return false
  if (node.kind === 'project') return hiddenByActiveFilter(node, true)
  if (node.kind === 'root' || node.kind === 'supervisor') return false
  return hiddenByActiveFilter(ownProjectOf(node, nodes || {}), true)
}

/**
 * The snapshot the Agents tab draws while Show Active is on: the nodes the filter leaves out are
 * gone, and a session whose parent went (a worker whose coordinator is in a left-out project) is
 * moved under its own project. Returns the same snapshot when nothing is left out; never changes it.
 */
export function applyActiveFilter(snapshot, showActive) {
  const nodes = snapshot?.nodes
  if (!showActive || !nodes) return snapshot
  const leftOut = new Set(Object.keys(nodes).filter((id) => leftOutByActiveFilter(nodes[id], nodes, true)))
  if (leftOut.size === 0) return snapshot

  const kept = {}
  const rehomed = new Map() // project id -> sessions moved under it
  for (const [id, node] of Object.entries(nodes)) {
    if (leftOut.has(id)) continue
    let parentId = node.parentId
    if (parentId && leftOut.has(parentId)) {
      const home = ownProjectOf(node, nodes)
      parentId = home ? home.id : null
      if (home) rehomed.set(home.id, [...(rehomed.get(home.id) || []), id])
    }
    kept[id] = { ...node, parentId, childrenIds: (node.childrenIds || []).filter((cid) => !leftOut.has(cid)) }
  }
  for (const [projectId, ids] of rehomed) {
    const project = kept[projectId]
    if (!project) continue
    const added = ids.filter((id) => !project.childrenIds.includes(id))
    kept[projectId] = { ...project, childrenIds: [...project.childrenIds, ...added] }
  }
  return { ...snapshot, nodes: kept }
}

/**
 * The selection to keep once the Show Active filter is applied: null when the selected node is
 * left out, so no detail view stays open for something that is not shown.
 */
export function selectionAfterActiveFilter(selectedId, nodes, showActive) {
  if (!selectedId || !showActive) return selectedId
  return leftOutByActiveFilter(nodes?.[selectedId], nodes, showActive) ? null : selectedId
}

/** Return only the valid fields of a restored UI state object. */
export function sanitizeUiState(saved) {
  const out = {}
  if (!saved || typeof saved !== 'object') return out
  if (TABS.includes(saved.activeTab)) out.activeTab = saved.activeTab
  if (typeof saved.showActive === 'boolean') out.showActive = saved.showActive
  if (typeof saved.showRelationships === 'boolean') out.showRelationships = saved.showRelationships
  if (LAYOUT_MODES.includes(saved.layoutMode)) out.layoutMode = saved.layoutMode
  if (typeof saved.zoom === 'number' && Number.isFinite(saved.zoom)) {
    out.zoom = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, saved.zoom))
  }
  if (Array.isArray(saved.expanded)) out.expanded = saved.expanded.filter((id) => typeof id === 'string').slice(0, 5000)
  return out
}

/** A prompt version's or proposal's name without its `.md` or `.txt` extension. */
export function promptVersionLabel(fileName) {
  return String(fileName || '').replace(/\.(?:md|txt)$/i, '')
}

/** The short name shown for a prompt version or proposal: no `supervisor-prompt-` prefix, no extension. */
export function promptShortName(fileName) {
  return promptVersionLabel(fileName).replace(/^supervisor-prompt-/i, '')
}

/**
 * The Active Prompt card's picker and buttons, from the snapshot's clock and the panel's state.
 * `ui.selected` is the version picked in the list ('' for none: the active one is shown),
 * `ui.viewed` the versions opened in the Orca editor with View or New version in this panel
 * session, and `ui.apply` what the worker read for the first press of Apply (see `promptApplyRequest`).
 *
 * No prompt text is held or shown here: the owner reads and edits a version in the Orca editor.
 */
export function promptPickerModel(clock, ui) {
  const versions = Array.isArray(clock?.promptVersions) ? clock.promptVersions : []
  // The picked version; else the active prompt's own entry; else the first one, which is what a
  // picker shows when nothing is marked selected (a current.txt that is a file of its own).
  const shown =
    versions.find((v) => v.name === ui?.selected) ||
    (clock?.activePromptFile && versions.find((v) => v.name === clock.activePromptFile)) ||
    versions.find((v) => v.label === clock?.activePromptVersion) ||
    versions[0]
  const selected = shown ? shown.name : ''
  const viewed = Boolean(selected) && Array.isArray(ui?.viewed) && ui.viewed.includes(selected)
  let hint = ''
  if (selected) {
    hint = viewed
      ? 'Opened in the Orca editor. Save your edits there; nothing is used until you press Apply and confirm.'
      : 'View opens the selected version in an Orca editor tab. Apply is available once you have opened it.'
  }
  return {
    selected,
    label: shown ? shown.label : '',
    canView: Boolean(selected),
    canApply: viewed,
    review: selected && ui?.apply?.version === selected ? ui.apply : null,
    hint
  }
}

/**
 * Why Apply must not go on; '' when it may. `shownVersion` is the picker's value on screen now:
 * it must be the model's selection, and that version must have been opened with View, so the
 * owner is never asked to confirm a file other than the one they were shown.
 */
export function promptApplyBlocker(model, shownVersion) {
  if (!model?.selected) return 'No prompt version is selected.'
  if (shownVersion !== model.selected) return 'Nothing was applied: another version is selected than the one shown. Try again.'
  if (!model.canApply) return 'Press View to open the selected version first; Apply approves the file you opened.'
  return ''
}

/**
 * What the confirming press of Apply sends, or null when it must not send. The hash is the one
 * the worker gave with the size and changes on screen (`model.review`); the worker refuses if the
 * file has changed since.
 */
export function promptApplyRequest(model, shownVersion) {
  if (promptApplyBlocker(model, shownVersion)) return null
  const review = model.review
  if (!review || typeof review.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(review.sha256)) return null
  if (Array.isArray(review.problems) && review.problems.length > 0) return null
  return { version: model.selected, sha256: review.sha256 }
}

/**
 * The id to give focus back to after a re-render started from that control, or '' to leave focus
 * alone: only when focus was lost (it sits on the body or nowhere), not when the owner moved it.
 */
export function focusToRestore(focusId, active) {
  if (!focusId) return ''
  return !active || active.tag === 'BODY' ? focusId : ''
}

export function normalizeAnswerAction(action) {
  return ANSWER_ACTIONS.includes(action) ? action : 'custom'
}

/** Build the briefingAction input. `action` is only sent for `answer`; never inferred. */
export function buildBriefingRequest({ project, cmd, ids, detail, action, scope }) {
  const req = { project, cmd, ids, detail }
  if (cmd === 'answer') req.action = normalizeAnswerAction(action)
  if (typeof scope === 'string' && scope.trim()) req.scope = scope
  return req
}

/** Option list (array of strings/objects, or a record) as plain-text lines (escape before inserting into HTML). */
export function formatOptionLines(options) {
  const one = (o) => {
    if (o === null || o === undefined) return ''
    if (typeof o === 'string') return o
    if (typeof o === 'number' || typeof o === 'boolean') return String(o)
    if (typeof o === 'object') {
      const label = o.label ?? o.title ?? o.key
      if (label !== undefined) return o.key && o.key !== label ? `${label} (${o.key})` : String(label)
      return JSON.stringify(o)
    }
    return String(o)
  }
  if (Array.isArray(options)) return options.map(one).filter(Boolean)
  if (options && typeof options === 'object') {
    return Object.entries(options).map(([k, v]) => {
      const text = one(v)
      return text && text !== k ? `${k}: ${text}` : k
    })
  }
  return options ? [String(options)] : []
}
