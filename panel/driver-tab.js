// The Driver tab as HTML strings (pure: no DOM, no requests). `view` is the snapshot's `driver`;
// `ui` is the panel's own state for the tab (see driver-actions.js); `machine` is the snapshot's
// `workStateMachine`, which carries the words for every state. The project rules card is in
// driver-rules.js.
import { criterionLabel } from './driver-criteria.js'
import { confirmHtml, driverButton, fmtWhen, own, plural, problemsHtml, stateTone, workStateText } from './driver-html.js'
import { projectRulesHtml } from './driver-rules.js'
import { escalationsHtml, sessionsHtml } from './driver-sessions.js'
import { esc } from './mindmap.js'
import { buildDiagramModel, renderStateDiagramSvg } from './state-diagram.js'

export { CRITERION_LABELS, criterionLabel, EDITABLE_CRITERIA, filePathProblem, MAX_FILE_PATH } from './driver-criteria.js'
export { workStateText } from './driver-html.js'
export { canApproveRules } from './driver-rules.js'

/** Every work state in the order of `workStateUrgency` (src/work-states.ts); a test compares the two. */
export const STATE_ORDER = [
  'blocked', 'session_lost', 'unknown', 'needs_owner',
  'interrupted', 'merge_ready', 'gates_failed', 'ci_failed', 'conflict', 'review_findings', 'review_due',
  'pr_draft', 'needs_pr', 'needs_push', 'needs_commit', 'unfinished',
  'gates_due', 'gates_running', 'ci_pending', 'working', 'paused', 'merged', 'done', 'unmanaged'
]

const MODES = [
  { id: 'off', label: 'Off', text: 'The driver does not run.' },
  { id: 'observe', label: 'Observe', text: 'The driver reads every session and records what it would do. It sends nothing.' },
  { id: 'act', label: 'Act', text: 'The driver sends the next step to idle sessions, only in the projects listed below.' }
]
/** Used when the view does not say how often the driver runs: the default of `driverIntervalSeconds`. */
const DEFAULT_INTERVAL_SECONDS = 120
const LATE_AFTER_INTERVALS = 3
/** Intervals the last judgement may trail the last attempt before it is worth a warning. */
const JUDGED_BEHIND_INTERVALS = 2
/** Wide enough for the longest state name on the forward path. */
const DIAGRAM_BOX_WIDTH = 124

function fmtAge(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} s ago`
  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`
  return plural(Math.floor(seconds / 86_400), 'day') + ' ago'
}

const intervalMsOf = (view) => (view.intervalSeconds > 0 ? view.intervalSeconds : DEFAULT_INTERVAL_SECONDS) * 1000

/** When sessions were last judged, apart from the last attempt; null when the view does not say. */
export function judged(view, nowMs) {
  const at = view.lastObservedAt
  if (at === undefined) return null
  const attempted = view.mode !== 'off' && Number.isFinite(view.lastPassAt)
  if (!Number.isFinite(at)) return { text: 'never', warning: attempted ? 'No pass has judged the sessions yet.' : '' }
  const behind = attempted && view.lastPassAt - at > JUDGED_BEHIND_INTERVALS * intervalMsOf(view)
  return { text: fmtAge(nowMs - at), warning: behind ? 'What is shown about the sessions is older than the last attempt: recent passes did not judge them.' : '' }
}

/** When the last pass ran, and what is wrong with that, if anything (plain text). */
export function heartbeat(view, nowMs) {
  const intervalMs = intervalMsOf(view)
  const ran = Number.isFinite(view.lastPassAt)
  const took = ran && Number.isFinite(view.lastPassMs) ? `, took ${(view.lastPassMs / 1000).toFixed(1)} s` : ''
  const text = ran ? `last pass ${fmtAge(nowMs - view.lastPassAt)}${took}` : 'has not run yet'
  if (view.error) return { text, warning: `The driver reports a problem: ${view.error}` }
  if (view.mode === 'off') return { text, warning: '' }
  if (ran && nowMs - view.lastPassAt > LATE_AFTER_INTERVALS * intervalMs) return { text, warning: 'The last pass is older than it should be.' }
  return { text, warning: view.running ? '' : 'The driver is switched on, but its loop is not running.' }
}

function actConfirmHtml(ui) {
  if (ui.confirm?.kind !== 'act') return ''
  const projects = ui.confirm.projects
  const where = projects.length
    ? `The driver will send messages to idle sessions in: ${projects.join(', ')}. If the setting "run quality gates" is on, it will also run the commands you approved in their worktrees.`
    : 'No project is listed, so the driver will act nowhere until you add one to the setting "projects it may act in". Then it will send messages to idle sessions there.'
  return confirmHtml({ message: where, action: 'confirm', label: 'Switch to Act', busy: ui.busy })
}

/** A fault: the driver cannot do its work at all. Told apart from a warning by its word and its role. */
const faultHtml = (text) => (text ? `<div class="avviso driver-note driver-fault" role="alert">Fault: ${esc(text)}</div>` : '')

const warningHtml = (text) => (text ? `<div class="avviso driver-note" role="status">Warning: ${esc(text)}</div>` : '')

/** Whether chats are sent to; nothing when the view does not say. */
function chatsHtml(driveChats) {
  if (driveChats === undefined) return ''
  const text = driveChats === false
    ? 'observed only, nothing is sent to them (driverDriveChats is off)'
    : 'eligible for approved gates only, no terminal prompts (driverDriveChats is on)'
  return `<span class="ins-k">Chats</span><span class="ins-v">${esc(text)}</span>`
}

/** How the chats with a long last message were read, and why some are held; nothing when there are none. */
const chatReadsHtml = (text) => (text ? `<span class="ins-k">Long chat messages</span><span class="ins-v">${esc(text)}</span>` : '')

/** For how many sessions the agent's messages before its last one were read; nothing when there are none. */
const earlierReadsHtml = (text) => (text ? `<span class="ins-k">Earlier messages</span><span class="ins-v">${esc(text)}</span>` : '')

/** The kinds of nudge that are switched off, the merge apart from the others; nothing when there are none. */
function disabledHtml(rules = []) {
  const others = rules.filter((r) => r !== 'merge')
  const line = (key, text) => `<span class="ins-k">${key}</span><span class="ins-v">${esc(text)}</span>`
  return [
    others.length ? line('Switched off', `nudges of the kind ${others.join(', ')} (driverDisabledRules)`) : '',
    rules.length > others.length ? line('Merges', 'the driver does not ask for them; work that is ready waits for somebody to merge it (driverNudgeMerge switches it on, unless driverDisabledRules names merge)') : ''
  ].join('')
}

/** One line per forge that did not answer, and a calm one per host without a forge. */
const forgesHtml = (forges = []) =>
  forges.map((f) => `${warningHtml(f.problem)}${f.note ? `<div class="ins-k">${esc(f.note)}</div>` : ''}`).join('')

function statusHtml(view, nowMs) {
  const beat = heartbeat(view, nowMs)
  const seen = judged(view, nowMs)
  const projects = view.actProjects.length ? view.actProjects.join(', ') : 'none: it acts nowhere'
  return `
    <div class="ins-kv">
      <span class="ins-k">Heartbeat</span><span class="ins-v">${esc(beat.text)}</span>
      ${seen ? `<span class="ins-k">Sessions judged</span><span class="ins-v">${esc(seen.text)}</span>` : ''}
      <span class="ins-k">May act in</span><span class="ins-v">${esc(projects)}</span>
      ${chatsHtml(view.driveChats)}
      ${chatReadsHtml(view.chats)}
      ${earlierReadsHtml(view.earlierMessages)}
      ${disabledHtml(view.disabledRules)}
    </div>
    ${warningHtml(beat.warning)}
    ${warningHtml(seen?.warning)}
    ${warningHtml(view.watchdog)}
    ${faultHtml(view.noSender)}
    ${warningHtml(view.folder)}
    ${forgesHtml(view.forges)}`
}

function headerHtml(view, ui, nowMs) {
  const mode = MODES.find((m) => m.id === view.mode)
  const buttons = MODES.map((m) =>
    driverButton({ action: 'set-mode', label: m.label, focus: `mode-${m.id}`, title: m.text, pressed: m.id === view.mode, disabled: ui.busy, data: { mode: m.id } })
  ).join('')
  const passTitle = view.mode === 'off' ? 'The driver is off' : 'Look at every session now instead of waiting for the next pass'
  const passLabel = ui.busy === 'pass' ? 'Running…' : 'Run a pass now'
  return `
    <section class="card" aria-label="Session driver">
      <div class="card-title"><span>Session Driver</span></div>
      ${ui.error ? `<div class="avviso driver-note c-error" role="alert">${esc(ui.error)}</div>` : ''}
      <div class="ins-actions" role="group" aria-label="Driver mode">${buttons}</div>
      <div>${esc(mode ? mode.text : 'The mode is not known.')}</div>
      ${actConfirmHtml(ui)}
      ${statusHtml(view, nowMs)}
      ${problemsHtml('Problems in the settings', view.settingsProblems)}
      ${problemsHtml('Problems with the names of projects', view.projectProblems)}
      <div class="ins-actions">${driverButton({ action: 'pass-now', label: passLabel, focus: 'pass-now', title: passTitle, disabled: ui.busy || view.mode === 'off' })}</div>
    </section>`
}

/** The sessions without a work item that stopped in the last day: what the owner may be moving along by hand. */
function withoutWorkHtml(view, nowMs) {
  const list = view.withoutWork ?? []
  if (list.length === 0) return ''
  const total = view.withoutWorkTotal ?? list.length
  const rows = list.map((s) => `<li>${esc(s.label)}${s.project ? ` (${esc(s.project)})` : ''}: ${esc(s.reason)}. ${esc(plural(s.stops, 'stop'))}, the last ${esc(fmtAge(nowMs - s.lastAt))}</li>`)
  const more = total > list.length ? `<div class="ins-k">${esc(`and ${total - list.length} more`)}</div>` : ''
  return `<div class="ins-k">${esc(plural(total, 'session'))} without a work item stopped in the last day; the driver leaves them alone</div>
      <ul class="driver-list driver-recent" data-keep-scroll="driver-without-work">${rows.join('')}</ul>${more}`
}

function countsHtml(view, machine, nowMs) {
  const chips = STATE_ORDER.filter((s) => view.counts[s] > 0).map(
    (s) => `<span class="pill ${stateTone(s)}">${esc(workStateText(machine, s))} <b>${esc(view.counts[s])}</b></span>`
  )
  const n = view.withoutCriteria
  const without = n > 0 ? `<div class="ins-k">${esc(plural(n, 'session'))} with unfinished-looking work and no completion criteria</div>` : ''
  return `
    <section class="card" aria-label="Sessions by state">
      <div class="card-title"><span>Sessions by State</span></div>
      ${chips.length ? `<div class="driver-chips">${chips.join('')}</div>` : '<div class="ins-k">No sessions counted yet.</div>'}
      ${without}
      ${withoutWorkHtml(view, nowMs)}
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
  close: { done: 'closed the session', would: 'would close the session', held: 'held the session close back', failed: 'did not close the session', unknown: 'not known whether the session closed' },
  'gate-result': { done: 'gate result', would: 'gate result', held: 'gate result', failed: 'gate failed', unknown: 'gate result not known' },
  retire: { done: 'removed the worktree of finished work', would: 'would remove the worktree of finished work', held: 'held the worktree removal back', failed: 'did not remove the worktree', unknown: 'may have removed the worktree' },
  owner: { done: 'recorded your action', would: 'would record your action', held: 'did not take your action', failed: 'could not record your action', unknown: 'may have recorded your action' }
}

/** What one journal entry says, in words (plain text). A `would` that is marked `held`, and any in act mode, is an action that was held back. */
export function journalText(entry, machine) {
  const to = workStateText(machine, entry.to)
  const detail = entry.detail ? `: ${entry.detail}` : ''
  if (entry.event === 'alarm') return `alarm${detail || ` while ${to}`}`
  if (entry.event === 'forge') return entry.detail || 'a forge changed'
  if (entry.event === 'folder') return entry.detail || 'the driver closed its folder'
  if (entry.event === 'stop') return `stopped (${to})${detail}`
  if (entry.event === 'state') return `${entry.from ? `${workStateText(machine, entry.from)} → ${to}` : `now ${to}`}${detail}`
  const texts = own(EVENT_TEXT, entry.event, null)
  const result = entry.result === 'would' && (entry.held === true || entry.mode === 'act') ? 'held' : entry.result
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
function pairedHtml(view) {
  if (!view.paired && !view.pairedProblems?.length) return ''
  const rows = (view.paired || []).map((w) =>
    `<li><strong>${esc(w.host)} / ${esc(w.project)}</strong> · ${esc(w.branch)} · ${esc(String(w.sessions))} idle<br><code>${esc(w.worktreeId)}</code></li>`)
  return `<section class="card" aria-label="Paired worktrees">
    <h3>Paired worktrees</h3>
    <p class="ins-k">Idle branches need verification on their own host. In act mode, the supervisor receives those in enabled projects. The local driver sends no remote nudges.</p>
    ${(view.pairedProblems || []).map(warningHtml).join('')}
    ${rows.length ? `<ul class="driver-list driver-recent">${rows.join('')}</ul>` : '<div class="ins-k">No eligible idle branches reported.</div>'}
  </section>`
}

export function driverTabHtml(view, ui = {}, { machine, nowMs = Date.now() } = {}) {
  if (!view) return '<section class="card"><div class="ins-k">The driver has not reported yet.</div></section>'
  return [
    headerHtml(view, ui, nowMs),
    countsHtml(view, machine, nowMs),
    escalationsHtml(view, ui, machine),
    pairedHtml(view),
    sessionsHtml(view, ui, machine),
    projectRulesHtml(view.gates, ui, criterionLabel),
    diagramHtml(machine, ui),
    recentHtml(view, machine)
  ].join('')
}
