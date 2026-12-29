// The Driver tab as HTML strings (pure: no DOM, no requests). `view` is the snapshot's `driver`;
// `ui` is the panel's own state for the tab (see driver-actions.js); `machine` is the snapshot's
// `workStateMachine`, which carries the words for every state. The project rules card is in
// driver-rules.js.
import { confirmHtml, driverButton, plural, problemsHtml } from './driver-html.js'
import { projectRulesHtml } from './driver-rules.js'
import { esc } from './mindmap.js'
import { buildDiagramModel, renderStateDiagramSvg } from './state-diagram.js'

export { canApproveRules } from './driver-rules.js'

/** Every work state in the order of `workStateUrgency` (src/work-states.ts); a test compares the two. */
export const STATE_ORDER = [
  'blocked', 'session_lost', 'unknown', 'needs_owner',
  'interrupted', 'merge_ready', 'gates_failed', 'ci_failed', 'conflict', 'review_findings', 'review_due',
  'pr_draft', 'needs_pr', 'needs_push', 'needs_commit', 'unfinished',
  'gates_due', 'gates_running', 'ci_pending', 'working', 'paused', 'merged', 'done', 'unmanaged'
]

/** The completion criteria in the owner's words; a test checks that every kind is here. */
export const CRITERION_LABELS = {
  committed: 'everything is committed',
  pushed: 'the branch is pushed',
  'gates-pass': 'the quality gates pass',
  'pr-open': 'a pull request exists',
  'ci-green': 'CI succeeded',
  'review-clean': 'the review is clean',
  'pr-merged': 'the pull request is merged',
  'merged-to-base': 'the work is in the base branch',
  'file-exists': 'the file it has to deliver exists',
  'owner-accepted': 'you accepted the work'
}
/** What the criteria editor offers: `file-exists` needs a path, which this tab cannot ask for. */
export const EDITABLE_CRITERIA = Object.keys(CRITERION_LABELS).filter((k) => k !== 'file-exists')

const MODES = [
  { id: 'off', label: 'Off', text: 'The driver does not run.' },
  { id: 'observe', label: 'Observe', text: 'The driver reads every session and records what it would do. It sends nothing.' },
  { id: 'act', label: 'Act', text: 'The driver sends the next step to idle sessions, only in the projects listed below.' }
]
const STATE_TONES = {
  blocked: 'c-error', session_lost: 'c-error', unknown: 'c-unknown', paused: 'c-unknown', unmanaged: 'c-unknown',
  working: 'c-working', gates_due: 'c-working', gates_running: 'c-working', ci_pending: 'c-working', merged: 'c-done', done: 'c-done'
}
const STATUS_MARKS = {
  met: { icon: '✓', text: 'met', tone: 'c-done' },
  unmet: { icon: '✗', text: 'not met', tone: 'c-waiting' },
  unknown: { icon: '?', text: 'not known', tone: 'c-unknown' }
}
/** Used when the view does not say how often the driver runs: the default of `driverIntervalSeconds`. */
const DEFAULT_INTERVAL_SECONDS = 120
const LATE_AFTER_INTERVALS = 3
/** Wide enough for the longest state name on the forward path. */
const DIAGRAM_BOX_WIDTH = 124

// Own-property lookup: a value from the worker can never pick something this file did not define.
const own = (table, key, fallback) => (Object.hasOwn(table, key) ? table[key] : fallback)

export function criterionLabel(kind) {
  return own(CRITERION_LABELS, kind, String(kind))
}

/** The words for a state; plain text, escape before inserting. */
export function workStateText(machine, state) {
  const found = machine?.states?.find((s) => s.id === state)
  return found ? found.label : String(state ?? '').replace(/_/g, ' ')
}

function fmtWhen(ms) {
  if (!Number.isFinite(ms)) return '—'
  try {
    return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    // not an error: an unformattable time shows as a dash
    return '—'
  }
}

function fmtAge(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`
  return plural(Math.floor(seconds / 86_400), 'day') + ' ago'
}

/** When the last pass ran, and what is wrong with that, if anything (plain text). */
export function heartbeat(view, nowMs) {
  const intervalMs = (view.intervalSeconds > 0 ? view.intervalSeconds : DEFAULT_INTERVAL_SECONDS) * 1000
  const ran = Number.isFinite(view.lastPassAt)
  const took = ran && Number.isFinite(view.lastPassMs) ? `, took ${(view.lastPassMs / 1000).toFixed(1)} s` : ''
  const text = ran ? `last pass ${fmtAge(nowMs - view.lastPassAt)}${took}` : 'has not run yet'
  if (view.error) return { text, warning: `The last pass failed: ${view.error}` }
  if (view.mode === 'off') return { text, warning: '' }
  if (ran && nowMs - view.lastPassAt > LATE_AFTER_INTERVALS * intervalMs) return { text, warning: 'The last pass is older than it should be.' }
  return { text, warning: view.running ? '' : 'The driver is switched on, but its loop is not running.' }
}

function statePill(machine, state) {
  return `<span class="pill ${own(STATE_TONES, state, 'c-waiting')}">${esc(workStateText(machine, state))}</span>`
}

function actConfirmHtml(ui) {
  if (ui.confirm?.kind !== 'act') return ''
  const projects = ui.confirm.projects
  const where = projects.length
    ? `The driver will send messages to idle sessions in: ${projects.join(', ')}. If the setting "run quality gates" is on, it will also run the commands you approved in their worktrees.`
    : 'No project is listed, so the driver will act nowhere until you add one to the setting "projects it may act in". Then it will send messages to idle sessions there.'
  return confirmHtml({ message: where, action: 'confirm', label: 'Switch to Act', busy: ui.busy })
}

function headerHtml(view, ui, nowMs) {
  const mode = MODES.find((m) => m.id === view.mode)
  const beat = heartbeat(view, nowMs)
  const buttons = MODES.map((m) =>
    driverButton({ action: 'set-mode', label: m.label, focus: `mode-${m.id}`, title: m.text, pressed: m.id === view.mode, disabled: ui.busy, data: { mode: m.id } })
  ).join('')
  const projects = view.actProjects.length ? view.actProjects.join(', ') : 'none: it acts nowhere'
  const passTitle = view.mode === 'off' ? 'The driver is off' : 'Look at every session now instead of waiting for the next pass'
  const passLabel = ui.busy === 'pass' ? 'Running…' : 'Run a pass now'
  return `
    <section class="card" aria-label="Session driver">
      <div class="card-title"><span>Session Driver</span></div>
      ${ui.error ? `<div class="avviso driver-note c-error" role="alert">${esc(ui.error)}</div>` : ''}
      <div class="ins-actions" role="group" aria-label="Driver mode">${buttons}</div>
      <div>${esc(mode ? mode.text : 'The mode is not known.')}</div>
      ${actConfirmHtml(ui)}
      <div class="ins-kv">
        <span class="ins-k">Heartbeat</span><span class="ins-v">${esc(beat.text)}</span>
        <span class="ins-k">May act in</span><span class="ins-v">${esc(projects)}</span>
      </div>
      ${beat.warning ? `<div class="avviso driver-note" role="status">Warning: ${esc(beat.warning)}</div>` : ''}
      ${problemsHtml('Problems in the settings', view.settingsProblems)}
      <div class="ins-actions">${driverButton({ action: 'pass-now', label: passLabel, focus: 'pass-now', title: passTitle, disabled: ui.busy || view.mode === 'off' })}</div>
    </section>`
}

function countsHtml(view, machine) {
  const chips = STATE_ORDER.filter((s) => view.counts[s] > 0).map(
    (s) => `<span class="pill ${own(STATE_TONES, s, 'c-waiting')}">${esc(workStateText(machine, s))} <b>${esc(view.counts[s])}</b></span>`
  )
  const n = view.withoutCriteria
  const without = n > 0 ? `<div class="ins-k">${esc(plural(n, 'session'))} with unfinished-looking work and no completion criteria</div>` : ''
  return `
    <section class="card" aria-label="Sessions by state">
      <div class="card-title"><span>Sessions by State</span></div>
      ${chips.length ? `<div class="driver-chips">${chips.join('')}</div>` : '<div class="ins-k">No sessions counted yet.</div>'}
      ${without}
    </section>`
}

function sessionHeadHtml(s, machine) {
  const where = [s.project, s.branch, s.host && s.host !== 'local' ? s.host : '', s.agent].filter(Boolean).join(' · ')
  return `
    <div class="driver-head"><b>${esc(s.label || s.key)}</b> ${statePill(machine, s.state)}</div>
    <div class="ins-k" title="${esc(s.worktreePath)}">${esc(where)} · since ${esc(fmtWhen(s.since))}</div>
    <div>${esc(s.reason)}</div>
    <div><span class="ins-k">Next step:</span> ${esc(s.next || 'none')}</div>`
}

function escalationsHtml(view, machine) {
  const items = view.escalations.map((s) => `<div class="brief-draft driver-item">${sessionHeadHtml(s, machine)}</div>`).join('')
  return `
    <section class="card" aria-label="Needs a decision">
      <div class="card-title"><span>Needs a Decision</span><span class="pill ${view.escalations.length ? 'c-waiting' : 'c-done'}">${view.escalations.length}</span></div>
      ${items ? `<div class="ins-k">The driver has no further step for this work.</div>${items}` : '<div class="ins-k">Nothing needs a decision.</div>'}
    </section>`
}

function criteriaHtml(s) {
  if (!s.criteria.length) return '<div class="ins-k">No completion criteria.</div>'
  const rows = s.criteria
    .map((c) => {
      const mark = own(STATUS_MARKS, c.status, STATUS_MARKS.unknown)
      return `<li><span class="driver-mark ${mark.tone}"><span aria-hidden="true">${mark.icon}</span> ${mark.text}</span> ${esc(criterionLabel(c.kind))} <span class="ins-k">· ${esc(c.evidence)}</span></li>`
    })
    .join('')
  const source = s.criteriaSource === 'owner' ? ' (set by you)' : s.criteriaSource === 'default' ? ' (the default)' : ''
  return `<div class="ins-k">Finished when${source}:</div><ul class="driver-list">${rows}</ul>`
}

function criteriaEditorHtml(s, ui) {
  if (ui.editor?.key !== s.key) return ''
  const boxes = EDITABLE_CRITERIA.map(
    (kind) =>
      `<label class="driver-check"><input type="checkbox" data-driver-criterion="${esc(kind)}" data-driver-focus="criterion-${esc(kind)}"${ui.editor.kinds.includes(kind) ? ' checked' : ''}${ui.busy ? ' disabled' : ''}> ${esc(CRITERION_LABELS[kind])}</label>`
  ).join('')
  const file = s.criteria.some((c) => c.kind === 'file-exists')
    ? '<div class="ins-k">This work also has to deliver a file. Saving here removes that criterion.</div>'
    : ''
  return `
    <fieldset class="driver-editor">
      <legend>This work is finished when</legend>
      ${boxes}
      ${file}
      <div class="ins-actions">
        ${driverButton({ action: 'save-criteria', label: 'Save', focus: 'save-criteria', disabled: ui.busy })}
        ${driverButton({ action: 'cancel-criteria', label: 'Cancel', focus: 'cancel-criteria', disabled: ui.busy })}
      </div>
    </fieldset>`
}

/** The pull request: a link for an https address, otherwise plain text. The worker checks the host before it opens it. */
function prHtml(url) {
  if (!url) return ''
  let https = false
  try {
    https = /^https:\/\//i.test(url) && new URL(url).protocol === 'https:'
  } catch {
    // not an error: text that is no address is shown as text
  }
  const text = https ? `<button type="button" class="ins-link" data-open-url="${esc(url)}" title="Open the pull request">${esc(url)}</button>` : esc(url)
  return `<div><span class="ins-k">Pull request:</span> ${text}</div>`
}

function sessionHtml(s, ui, machine) {
  const name = s.label || s.key
  const canAccept = s.criteria.some((c) => c.kind === 'owner-accepted' && c.status !== 'met')
  const last = s.nudges > 0 && s.lastNudgeAt ? `, last ${fmtWhen(s.lastNudgeAt)}` : ''
  const accept = canAccept
    ? driverButton({ action: 'accept', label: 'Accept', focus: `accept:${s.key}`, title: 'Record that you accept this work', aria: `Accept the work of ${name}`, disabled: ui.busy, data: { key: s.key } })
    : ''
  return `
    <div class="brief-draft driver-item">
      ${sessionHeadHtml(s, machine)}
      ${s.held ? `<div><span class="ins-k">Held back:</span> ${esc(s.held)}</div>` : ''}
      <div class="ins-k">${esc(plural(s.nudges, 'message'))} sent${esc(last)}</div>
      ${prHtml(s.prUrl)}
      ${criteriaHtml(s)}
      <div class="ins-actions">
        ${driverButton({ action: 'edit-criteria', label: 'Set criteria', focus: `edit:${s.key}`, title: 'Choose what finished means for this work', aria: `Set criteria for ${name}`, disabled: ui.busy, expanded: ui.editor?.key === s.key, data: { key: s.key } })}
        ${accept}
      </div>
      ${criteriaEditorHtml(s, ui)}
    </div>`
}

function sessionsHtml(view, ui, machine) {
  return `
    <section class="card" aria-label="Driven sessions">
      <div class="card-title"><span>Driven Sessions</span></div>
      ${view.sessions.map((s) => sessionHtml(s, ui, machine)).join('') || '<div class="ins-k">No session is driven now.</div>'}
    </section>`
}

/**
 * The machine as it is drawn: the states on the path from commit to done, named in the owner's words.
 * Changes that can happen in any state are listed under the drawing: as arrows they would cover it.
 */
export function pathMachine(machine) {
  const steps = machine.transitions.filter((t) => t.from !== machine.anyState)
  const onPath = new Set(steps.flatMap((t) => [t.from, t.to]))
  const name = (id) => workStateText(machine, id)
  return {
    ...machine,
    states: machine.states.filter((s) => onPath.has(s.id)).map((s) => ({ ...s, id: s.label })),
    transitions: steps.map((t) => ({ ...t, from: name(t.from), to: name(t.to) }))
  }
}

function diagramHtml(machine, ui) {
  if (!machine?.states?.length) return ''
  const model = buildDiagramModel(pathMachine(machine), { boxWidth: DIAGRAM_BOX_WIDTH })
  const svg = renderStateDiagramSvg(model, { esc, idPrefix: 'wd', label: `${machine.title}: the states from commit to done and the changes between them.` })
  const anywhere = machine.transitions
    .filter((t) => t.from === machine.anyState)
    .map((t) => `${workStateText(machine, t.to)} (${t.label})`)
    .join(', ')
  const rows = machine.states
    .map((s) => `<tr><td><b>${esc(s.label)}</b></td><td>${esc(s.meaning)}<div class="ins-k">${esc(s.enterWhen)}</div></td></tr>`)
    .join('')
  return `
    <section class="card" aria-label="State diagram">
      <div class="card-title"><span>State Diagram</span></div>
      <div class="sd-frame">${svg}</div>
      ${anywhere ? `<div class="ins-k">From any state, work can also become: ${esc(anywhere)}.</div>` : ''}
      ${machine.note ? `<div class="sd-note ins-k">${esc(machine.note)}</div>` : ''}
      <details class="sd-details" data-driver-details="states"${ui.statesOpen ? ' open' : ''}>
        <summary data-driver-focus="states">All ${machine.states.length} states and what puts work in each</summary>
        <table class="tbl sd-table"><tbody>${rows}</tbody></table>
      </details>
    </section>`
}

const EVENT_TEXT = {
  nudge: { done: 'sent a message', would: 'would send a message', held: 'held a message back', failed: 'could not send a message', unknown: 'may have sent a message' },
  'run-gates': { done: 'ran the quality gates', would: 'would run the quality gates', held: 'held a gate run back', failed: 'could not run the quality gates', unknown: 'may have run the quality gates' },
  escalate: { done: 'put on the decision list', would: 'would put it on the decision list', held: 'held back from the decision list', failed: 'could not put it on the decision list', unknown: 'may have put it on the decision list' },
  'gate-result': { done: 'gate result', would: 'gate result', held: 'gate result', failed: 'gate failed', unknown: 'gate result not known' }
}

/** What one journal entry says, in words (plain text). A `would` in act mode is an action a guard held back. */
export function journalText(entry, machine) {
  const to = workStateText(machine, entry.to)
  const detail = entry.detail ? `: ${entry.detail}` : ''
  if (entry.event === 'alarm') return `alarm${detail || ` while ${to}`}`
  if (entry.event === 'state') return `${entry.from ? `${workStateText(machine, entry.from)} → ${to}` : `now ${to}`}${detail}`
  const texts = own(EVENT_TEXT, entry.event, null)
  const result = entry.result === 'would' && entry.mode === 'act' ? 'held' : entry.result
  return `${texts ? own(texts, result, texts.unknown) : 'something happened'} (${to})${detail}`
}

function recentHtml(view, machine) {
  const lines = [...view.recent]
    .sort((a, b) => b.at - a.at)
    .map((e) => `<li><span class="ins-k">${esc(fmtWhen(e.at))}</span> <b>${esc(e.label || e.key)}</b> ${esc(journalText(e, machine))}</li>`)
    .join('')
  return `
    <section class="card" aria-label="Recent">
      <div class="card-title"><span>Recent</span></div>
      ${lines ? `<ul class="driver-list driver-recent" data-keep-scroll="driver-recent">${lines}</ul>` : '<div class="ins-k">Nothing recorded yet.</div>'}
    </section>`
}

/** The whole tab. */
export function driverTabHtml(view, ui = {}, { machine, nowMs = Date.now() } = {}) {
  if (!view) return '<section class="card"><div class="ins-k">The driver has not reported yet.</div></section>'
  return [
    headerHtml(view, ui, nowMs),
    countsHtml(view, machine),
    escalationsHtml(view, machine),
    sessionsHtml(view, ui, machine),
    projectRulesHtml(view.gates, ui, criterionLabel),
    diagramHtml(machine, ui),
    recentHtml(view, machine)
  ].join('')
}
