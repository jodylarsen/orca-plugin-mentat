// Draws a state machine as inline SVG, with one state marked as the current one.
//
// The machine comes from the worker's snapshot (`snapshot.sessionStateMachine`, built from
// src/session-states.ts), so the drawing and the status logic share one definition. Nothing here
// knows the session states by name: any machine of the same shape can be drawn.
// Pure functions that return strings; no DOM access.

const SESSION_KINDS = ['agent', 'supervisor']

const BOX_W = 66
const BOX_H = 32
const PAD = 4
// Room between two neighbours on the ring when the caller asks for wider boxes.
const WIDE_BOX_GAP = 10
const MIN_WIDTH = 288
const RING_STATES = 8
const WIDTH_PER_EXTRA_STATE = 30
const RADIUS_Y_PER_STATE = 19
const EDGE_GAP = 3
// Emphasised arrows sit beside the plain one for the same pair, so both directions stay visible.
const EMPHASIS_OFFSET = 3.5
const LABEL_CHAR_W = 5.5
const LABEL_PAD_X = 4
const LABEL_H = 13
// Room kept clear around a placed label, so two labels side by side do not read as one.
const LABEL_GAP = 4
// Where a label may sit: a fraction of the way along its arrow, and a distance to one side of it
// (for arrows too short to carry their label between two states).
const LABEL_SPOTS = [0.64, 0.74, 0.54, 0.84, 0.44, 0.34, 0.24]
const LABEL_SIDES = [0, 12, -12, 16, -16, 20, -20, 24, -24, 28, -28, 32, -32, 40, -40]

export function isSessionNode(node) {
  return Boolean(node) && SESSION_KINDS.includes(node.kind)
}

/** The word the session list shows for a state. Anything that is not a state of the machine is shown as it is. */
export function stateLabel(machine, state) {
  // A snapshot from an older worker has no definition: keep the one label that differed from its state.
  if (!machine?.states?.length) return state === 'done' ? 'idle' : String(state ?? '')
  const found = machine.states.find((s) => s.id === state)
  return found ? found.label : String(state ?? '')
}

/** One edge for each pair of states a transition joins; a transition from any state fans out to all the others. */
export function expandTransitions(machine) {
  const ids = (machine?.states || []).map((s) => s.id)
  const seen = new Set()
  const edges = []
  for (const t of machine?.transitions || []) {
    const sources = t.from === machine.anyState ? ids : [t.from]
    for (const from of sources) {
      const key = `${from}>${t.to}`
      if (from === t.to || seen.has(key) || !ids.includes(from) || !ids.includes(t.to)) continue
      seen.add(key)
      edges.push({ from, to: t.to, label: t.label })
    }
  }
  return edges
}

export function isAllowedTransition(machine, from, to) {
  return expandTransitions(machine).some((e) => e.from === from && e.to === to)
}

function boxesOverlap(a, b) {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** Where a line from the centre of a box towards (dx, dy) leaves the box, `gap` outside its border. */
function boxExit(box, dx, dy, gap) {
  const hw = box.w / 2 + gap
  const hh = box.h / 2 + gap
  const scale = Math.min(dx === 0 ? Infinity : hw / Math.abs(dx), dy === 0 ? Infinity : hh / Math.abs(dy))
  return { x: box.x + box.w / 2 + dx * scale, y: box.y + box.h / 2 + dy * scale }
}

function round(n) {
  return Math.round(n * 10) / 10
}

function placeLabel(text, line, frame, taken) {
  const w = Math.ceil(text.length * LABEL_CHAR_W + LABEL_PAD_X * 2)
  const length = Math.hypot(line.x2 - line.x1, line.y2 - line.y1) || 1
  const nx = -(line.y2 - line.y1) / length
  const ny = (line.x2 - line.x1) / length
  const spotBox = (t, side) => {
    const cx = line.x1 + (line.x2 - line.x1) * t + nx * side
    const cy = line.y1 + (line.y2 - line.y1) * t + ny * side
    const x = Math.min(Math.max(cx - w / 2, 1), frame.width - 1 - w)
    return { x: round(x), y: round(cy - LABEL_H / 2), w, h: LABEL_H, text }
  }
  const fits = (box) => box.y >= 1 && box.y + box.h <= frame.height - 1 && !taken.some((other) => boxesOverlap(box, other))
  for (const side of LABEL_SIDES) {
    for (const t of LABEL_SPOTS) {
      const box = spotBox(t, side)
      if (fits(box)) return box
    }
  }
  return spotBox(LABEL_SPOTS[0], 0)
}

/**
 * Positions for the states (on a ring, in the order the machine lists them) and for every allowed
 * transition. `current` and `previous` are state ids; either may be missing or unknown to the machine.
 * `boxWidth`: for a machine with longer state names; the ring grows so that neighbours do not touch.
 */
export function buildDiagramModel(machine, { current, previous, boxWidth = BOX_W } = {}) {
  const states = machine?.states || []
  const count = states.length
  const ids = states.map((s) => s.id)
  const currentKnown = ids.includes(current)
  const ringWidth =
    boxWidth > BOX_W && count > 4 ? Math.ceil((2 * (boxWidth + WIDE_BOX_GAP)) / Math.sin((2 * Math.PI) / count) + boxWidth + 2 * PAD) : 0
  const width = Math.max(MIN_WIDTH + Math.max(0, count - RING_STATES) * WIDTH_PER_EXTRA_STATE, ringWidth)
  const radiusX = width / 2 - boxWidth / 2 - PAD
  const radiusY = Math.max(60, count * RADIUS_Y_PER_STATE)
  const height = Math.round(radiusY * 2 + BOX_H + PAD * 2)
  const centreX = width / 2
  const centreY = height / 2

  const nodes = states.map((s, i) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, count)
    const isCurrent = currentKnown && s.id === current
    const isPrevious = currentKnown && !isCurrent && s.id === previous
    return {
      id: s.id,
      label: s.label,
      meaning: s.meaning,
      x: round(centreX + radiusX * Math.cos(angle) - boxWidth / 2),
      y: round(centreY + radiusY * Math.sin(angle) - BOX_H / 2),
      w: boxWidth,
      h: BOX_H,
      current: isCurrent,
      previous: isPrevious
    }
  })
  const byId = new Map(nodes.map((n) => [n.id, n]))

  const takenByLabels = nodes.map((n) => ({ x: n.x - 1, y: n.y - 1, w: n.w + 2, h: n.h + 2 }))
  const edges = expandTransitions(machine).map((t) => {
    const a = byId.get(t.from)
    const b = byId.get(t.to)
    const kind =
      currentKnown && t.from === current ? 'next' : currentKnown && t.to === current && t.from === previous ? 'last' : 'other'
    const dx = b.x - a.x
    const dy = b.y - a.y
    const length = Math.hypot(dx, dy) || 1
    // Shift an emphasised arrow to the right of its own direction.
    const shift = kind === 'other' ? 0 : EMPHASIS_OFFSET
    const sx = (-dy / length) * shift
    const sy = (dx / length) * shift
    const start = boxExit(a, dx, dy, EDGE_GAP)
    const end = boxExit(b, -dx, -dy, EDGE_GAP)
    const line = { x1: round(start.x + sx), y1: round(start.y + sy), x2: round(end.x + sx), y2: round(end.y + sy) }
    return { from: t.from, to: t.to, label: t.label, kind, ...line }
  })

  // Label the arrows out of the current state, shortest arrow first: it has the fewest places to put one.
  const span = (e) => Math.hypot(e.x2 - e.x1, e.y2 - e.y1)
  const labelBoxes = new Map()
  for (const e of edges.filter((edge) => edge.kind === 'next').sort((a, b) => span(a) - span(b))) {
    const box = placeLabel(e.label, e, { width, height }, takenByLabels)
    takenByLabels.push({ x: box.x - LABEL_GAP, y: box.y - LABEL_GAP, w: box.w + 2 * LABEL_GAP, h: box.h + 2 * LABEL_GAP })
    labelBoxes.set(e, box)
  }
  const labelledEdges = edges.map((e) => (labelBoxes.has(e) ? { ...e, labelBox: labelBoxes.get(e) } : e))

  return {
    id: machine?.id || '',
    title: machine?.title || '',
    width,
    height,
    nodes,
    edges: labelledEdges,
    current: currentKnown ? current : null,
    currentKnown
  }
}

const EDGE_ORDER = { other: 0, last: 1, next: 2 }

/**
 * The drawing. `esc` escapes text for HTML; ids inside the SVG start with `idPrefix`. `label` names the
 * drawing for a machine shown without a current state.
 */
export function renderStateDiagramSvg(model, { esc, idPrefix = 'sd', label = '' }) {
  const marker = (kind) =>
    `<marker id="${esc(idPrefix)}-head-${kind}" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse" markerUnits="userSpaceOnUse"><path class="sd-head ${kind}" d="M 0 0.5 L 8 4 L 0 7.5 z" /></marker>`

  const edgesHtml = [...model.edges]
    .sort((a, b) => EDGE_ORDER[a.kind] - EDGE_ORDER[b.kind])
    .map((e) => {
      const what = e.kind === 'next' ? 'possible next change' : e.kind === 'last' ? 'last change' : 'allowed change'
      const label = e.labelBox
        ? `<text class="sd-edge-label" x="${round(e.labelBox.x + e.labelBox.w / 2)}" y="${round(e.labelBox.y + e.labelBox.h - 3.5)}" text-anchor="middle">${esc(e.label)}</text>`
        : ''
      return `<g class="sd-edge-group ${e.kind}"><line class="sd-edge ${e.kind}" x1="${e.x1}" y1="${e.y1}" x2="${e.x2}" y2="${e.y2}" marker-end="url(#${esc(idPrefix)}-head-${e.kind})"><title>${esc(e.from)} → ${esc(e.to)}: ${esc(e.label)} (${what})</title></line>${label}</g>`
    })
    .join('')

  const nodesHtml = model.nodes
    .map((n) => {
      const tag = n.current ? 'current' : n.previous ? 'previous' : n.label !== n.id ? `list: ${n.label}` : ''
      const cx = round(n.x + n.w / 2)
      return `<g class="sd-state c-${esc(n.id).replace(/\s+/g, '-')}${n.current ? ' is-current' : ''}${n.previous ? ' is-previous' : ''}" data-state="${esc(n.id)}"${n.current ? ' aria-current="true"' : ''}>
        <title>${esc(n.id)}${n.current ? ' (current state)' : ''}: ${esc(n.meaning)}</title>
        <rect class="sd-box" x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="4" />
        ${n.current ? `<rect class="sd-box-inner" x="${n.x + 2.5}" y="${n.y + 2.5}" width="${n.w - 5}" height="${n.h - 5}" rx="2.5" />` : ''}
        <rect class="sd-stripe" x="${n.x}" y="${n.y}" width="3" height="${n.h}" />
        <text class="sd-name" x="${cx}" y="${round(n.y + (tag ? 13.5 : 20))}" text-anchor="middle">${esc(n.id)}</text>
        ${tag ? `<text class="sd-tag" x="${cx}" y="${round(n.y + 25.5)}" text-anchor="middle">${esc(tag)}</text>` : ''}
      </g>`
    })
    .join('')

  const summary = label
    ? label
    : model.currentKnown
    ? `${model.title} state machine. Current state: ${model.current}.`
    : `${model.title} state machine. The current state is not one of its states.`

  return `<svg class="sd-svg" viewBox="0 0 ${model.width} ${model.height}" width="${model.width}" height="${model.height}" role="img" aria-label="${esc(summary)}">
    <title>${esc(summary)}</title>
    <defs>${marker('other')}${marker('last')}${marker('next')}</defs>
    <g class="sd-edges">${edgesHtml}</g>
    <g class="sd-states">${nodesHtml}</g>
  </svg>`
}

function defaultFormatTime(ms) {
  try {
    const d = new Date(ms)
    const sameDay = d.toDateString() === new Date().toDateString()
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    return sameDay ? time : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${time}`
  } catch {
    // not an error: an unformattable time shows as a dash
    return '—'
  }
}

function keyLine(kind, text) {
  return `<span class="sd-key"><svg class="sd-key-line" viewBox="0 0 22 8" width="22" height="8" aria-hidden="true"><line class="sd-edge ${kind}" x1="1" y1="4" x2="21" y2="4" /></svg>${text}</span>`
}

/**
 * The "State machine" part of a session's detail view: the current state in words, where it came
 * from, the drawing, and a table of every state. Empty for nodes that are not sessions.
 */
export function renderStateSection(node, machine, { esc, formatTime = defaultFormatTime, statesOpen = false } = {}) {
  if (!isSessionNode(node) || !machine?.states?.length) return ''
  const model = buildDiagramModel(machine, { current: node.state, previous: node.previousState })
  const def = machine.states.find((s) => s.id === node.state)
  const listed = def && def.label !== def.id ? ` (listed as ${esc(def.label)})` : ''

  const currentHtml = def
    ? `<div class="sd-now">Current state: <b>${esc(def.id)}</b>${listed}</div><div class="sd-meaning">${esc(def.meaning)}</div>`
    : `<div class="sd-now">Current state: <b>${esc(node.state)}</b></div><div class="sd-meaning">This is not one of the states below.</div>`

  const lastEdge = model.edges.find((e) => e.kind === 'last')
  let sinceHtml = ''
  if (node.previousState && node.stateSince) {
    sinceHtml = `Changed from <b>${esc(node.previousState)}</b> at ${esc(formatTime(node.stateSince))}${lastEdge ? ` (${esc(lastEdge.label)})` : ''}. The time is when Mentat saw the change.`
  } else if (node.stateSince) {
    sinceHtml = `No change seen since Mentat started watching this session at ${esc(formatTime(node.stateSince))}.`
  }

  const rows = machine.states
    .map((s) => {
      const here = s.id === node.state
      return `<tr${here ? ' aria-current="true" class="sd-row-current"' : ''}>
        <td><b>${esc(s.id)}</b>${here ? ' <span class="sd-here">current</span>' : ''}${s.label !== s.id ? `<div class="ins-k">listed as ${esc(s.label)}</div>` : ''}</td>
        <td>${esc(s.meaning)}<div class="ins-k">${esc(s.enterWhen)}</div></td>
      </tr>`
    })
    .join('')

  return `
    <section class="sd-section" aria-label="State machine">
      <div class="ins-k">State machine · ${esc(machine.title)}</div>
      ${currentHtml}
      ${sinceHtml ? `<div class="sd-since ins-k">${sinceHtml}</div>` : ''}
      <div class="sd-frame">${renderStateDiagramSvg(model, { esc })}</div>
      <div class="sd-keys ins-k">
        ${keyLine('next', 'can happen next')}
        ${keyLine('last', 'last change')}
        ${keyLine('other', 'other allowed changes')}
      </div>
      ${machine.note ? `<div class="sd-note ins-k">${esc(machine.note)} An arrow's label is what moves a session into the state it points to.</div>` : ''}
      <details class="sd-details" data-details-key="states"${statesOpen ? ' open' : ''}>
        <summary data-focus-key="states">All ${machine.states.length} states and what puts a session in each</summary>
        <table class="tbl sd-table"><tbody>${rows}</tbody></table>
      </details>
    </section>
  `
}
