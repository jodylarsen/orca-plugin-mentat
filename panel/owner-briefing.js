// The owner briefing card at the top of the Briefings tab, as HTML strings (pure: no DOM, no
// requests). `view` is the snapshot's `ownerBriefing`; `ui` is the panel's own state for the card
// (see owner-briefing-actions.js): the earlier briefing picked and its detail, and what is busy.
import { esc } from './mindmap.js'

const PRESET_HOURS = [0, 1, 2, 4, 6, 8, 12, 24, 48, 72, 168]
const MAX_FOLLOW_UP_CHARS = 8000

const RUN_STATUS = {
  running: { label: 'running', tone: 'c-working' },
  completed: { label: 'completed', tone: 'c-done' },
  failed: { label: 'failed', tone: 'c-error' },
  'timed-out': { label: 'timed out', tone: 'c-error' }
}
const FOLLOW_UP_STATUS = {
  pending: { label: 'waiting for the answer', tone: 'c-working' },
  answered: { label: 'answered', tone: 'c-done' },
  failed: { label: 'not delivered', tone: 'c-error' },
  'timed-out': { label: 'no answer (timed out)', tone: 'c-error' }
}
const ASSIGNMENT_STATUS = {
  sending: { label: 'sending', tone: 'c-working' },
  sent: { label: 'sent', tone: 'c-done' },
  failed: { label: 'not sent', tone: 'c-error' }
}
const SHA256_RE = /^[0-9a-f]{64}$/
const UNKNOWN = { label: 'unknown', tone: 'c-unknown' }

// Own-property lookup: a status from a file can never pick a label or class Mentat did not define.
const known = (table, key) => (Object.hasOwn(table, key) ? table[key] : UNKNOWN)
const pill = (entry) => `<span class="pill ${entry.tone}">${esc(entry.label)}</span>`

function fmtWhen(ms) {
  if (!Number.isFinite(ms)) return '—'
  try {
    return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    // not an error: an unformattable time shows as a dash
    return '—'
  }
}

function frequencyLabel(hours) {
  if (hours === 0) return 'Off'
  if (hours === 1) return 'Every hour'
  if (hours === 24) return 'Daily (every 24 hours)'
  if (hours === 168) return 'Weekly (every 168 hours)'
  return `Every ${hours} hours`
}

/** The frequency choices: the presets, plus the set value when it is not one of them. */
export function frequencyOptions(everyHours) {
  const set = Number.isInteger(everyHours) && everyHours >= 0 ? everyHours : 0
  const hours = PRESET_HOURS.includes(set) ? PRESET_HOURS : [...PRESET_HOURS, set].sort((a, b) => a - b)
  return hours.map((h) => ({ hours: h, label: frequencyLabel(h), selected: h === set }))
}

/** When the next scheduled briefing run starts, in words (plain text: escape before inserting). */
export function nextRunText(view, nowMs) {
  if (!view.everyHours) return 'off'
  if (!view.clockRunning) return 'not scheduled: the Mentat clock is paused (start it on the Mentat tab)'
  if (view.running) return 'after the briefing run in progress'
  if (!Number.isFinite(view.nextRunAtMs) || view.nextRunAtMs <= nowMs) return 'due at the next clock wake'
  return fmtWhen(view.nextRunAtMs)
}

/**
 * The briefing on screen: the one picked in the list once its detail has arrived, otherwise the
 * snapshot's (the newest with text). Null while a picked briefing's detail is not there, so the
 * text of another briefing is never shown under the picked one's name.
 */
export function shownBriefing(view, ui) {
  const picked = ui?.selectedId
  if (!picked || picked === view?.shown?.run?.id) return view?.shown ?? null
  return ui.detail?.run?.id === picked ? ui.detail : null
}

function runLine(run) {
  const status = known(RUN_STATUS, run.status)
  const trigger = run.trigger === 'scheduled' ? 'scheduled' : 'run by hand'
  const unknown = run.launchUnknown ? ' (the launch call failed, but the agent may have started all the same: look for its terminal before running again)' : ''
  const error = run.error ? ` — ${esc(run.error)}${unknown}` : ''
  return `${pill(status)} started ${esc(fmtWhen(run.startedAtMs))} · ${trigger}${error}`
}

function briefingSelectHtml(view, shownId) {
  if (!view.runs.length) return ''
  const options = view.runs
    .map((r) => {
      const status = known(RUN_STATUS, r.status).label
      const label = `${fmtWhen(r.startedAtMs)} · ${status}${r.hasText ? '' : ' (no text)'}`
      return `<option value="${esc(r.id)}"${r.id === shownId ? ' selected' : ''}>${esc(label)}</option>`
    })
    .join('')
  return `<select id="briefing-select" class="theme-select" aria-label="Briefing shown" title="Earlier briefings">${options}</select>`
}

function threadHtml(shown) {
  if (!shown.followUps.length) return ''
  const items = shown.followUps
    .map((f) => {
      const status = known(FOLLOW_UP_STATUS, f.status)
      const answer =
        f.status === 'answered'
          ? `<div class="pre-box pre-box--full">${esc(f.answer)}</div>`
          : `<div class="ins-k">${f.status === 'pending' ? '<span class="mm-spinner" aria-hidden="true"></span> ' : ''}${esc(status.label)}${f.error ? `: ${esc(f.error)}` : ''}</div>`
      return `
        <div class="brief-draft briefing-msg">
          <div class="ins-k">You · ${esc(fmtWhen(f.askedAtMs))}</div>
          <div class="pre-box pre-box--full">${esc(f.text)}</div>
          <div class="ins-k">Briefing agent${f.status === 'answered' ? ` · ${esc(fmtWhen(f.answeredAtMs))}` : ''}</div>
          ${answer}
        </div>`
    })
    .join('')
  return `<div class="briefing-thread"><div class="ins-k">Follow-ups (${shown.followUps.length})</div>${items}</div>`
}

/**
 * The tasks the briefing agent proposes for the supervisor. Each shows its whole text, then Send
 * and Dismiss; Send carries the hash of exactly that text, and is not offered for a task whose
 * full text is not here (the worker gives such a task a problem and no hash).
 */
function proposalsHtml(shown, ui) {
  const proposals = Array.isArray(shown.proposals) ? shown.proposals : []
  if (!proposals.length) return ''
  const disabled = ui?.busy ? ' disabled' : ''
  const target = (p) => `data-briefing-id="${esc(shown.run.id)}" data-file="${esc(p.file)}"`
  const items = proposals
    .map((p) => {
      const sendable = !p.problem && SHA256_RE.test(String(p.sha256)) && Boolean(p.task)
      const send = sendable
        ? `<button type="button" class="mm-btn" data-briefing-action="send-task" ${target(p)} data-sha256="${esc(p.sha256)}" title="Mail exactly this text to the supervisor as a task"${disabled}>Send to supervisor</button>`
        : ''
      const why = sendable ? '' : `<div class="ins-k c-error">Cannot be sent: ${esc(p.problem || 'its full text cannot be shown')}.</div>`
      return `
        <div class="brief-draft briefing-assignment briefing-proposal">
          <div><span class="pill c-working">proposed, not sent</span> <b>${esc(p.subject || p.file)}</b></div>
          <div class="ins-k">Written by the briefing agent${p.followUpId ? ` · it names follow-up ${esc(p.followUpId)}` : ''} · ${esc(p.file)}</div>
          ${p.task ? `<div class="pre-box pre-box--full">${esc(p.task)}</div>` : ''}
          ${why}
          <div class="ins-actions">
            ${send}
            <button type="button" class="mm-btn" data-briefing-action="dismiss-task" ${target(p)} title="Set this proposed task aside without sending it"${disabled}>Dismiss</button>
          </div>
        </div>`
    })
    .join('')
  return `
    <div class="briefing-assignments briefing-proposals">
      <div class="ins-k">Proposed tasks (${proposals.length})</div>
      <div class="ins-k">The briefing agent wrote these. A task is not sent until you press Send to supervisor, and then exactly the text shown is sent. Read it first: the agent reads repositories, pull requests and tickets, and text in them can mislead it.</div>
      ${items}
    </div>`
}

function assignmentsHtml(shown) {
  if (!shown.assignments.length) return ''
  const items = shown.assignments
    .map((a) => {
      const status = known(ASSIGNMENT_STATUS, a.status)
      return `
        <div class="brief-draft briefing-assignment">
          <div>${pill(status)} <b>${esc(a.subject)}</b></div>
          <div class="ins-k">${esc(fmtWhen(a.atMs))} · sent by you${a.followUpId ? ` · the agent named follow-up ${esc(a.followUpId)}` : ''}${a.messageId ? ` · ${esc(a.messageId)}` : ''}</div>
          ${a.error ? `<div class="ins-k c-error">${esc(a.error)}</div>` : ''}
          <div class="pre-box pre-box--full">${esc(a.task)}</div>
        </div>`
    })
    .join('')
  return `<div class="briefing-assignments"><div class="ins-k">Sent to the supervisor (${shown.assignments.length})</div>${items}</div>`
}

function followUpFormHtml(shown, ui) {
  if (!shown.run.hasText) return ''
  const pending = shown.followUps.some((f) => f.status === 'pending')
  const busy = ui?.busy === 'follow-up'
  const disabled = pending || busy ? ' disabled' : ''
  const label = busy ? '<span class="mm-spinner" aria-label="Sending"></span>' : 'Send follow-up'
  const hint = pending
    ? 'Waiting for the answer to your last follow-up.'
    : 'Ask about this briefing, or say what should be done: the briefing agent proposes tasks for the supervisor, and each is listed above for you to send or dismiss.'
  return `
    <form class="ins-form briefing-followup" data-briefing-id="${esc(shown.run.id)}">
      <textarea name="text" class="ins-input" rows="3" maxlength="${MAX_FOLLOW_UP_CHARS}" placeholder="Follow-up question or instruction…" aria-label="Follow-up on this briefing"></textarea>
      <button type="submit" class="mm-btn"${disabled}>${label}</button>
      <div class="ins-k" role="status" aria-live="polite">${esc(hint)}</div>
    </form>`
}

function shownHtml(view, ui, shown) {
  if (!shown) {
    if (ui?.selectedId) return '<div class="ins-k"><span class="mm-spinner" aria-hidden="true"></span> Loading the briefing…</div>'
    return '<div class="ins-k">No briefing yet. Press Run now, or set a frequency.</div>'
  }
  const cut = shown.truncated ? ' · cut here: the whole briefing is in its file' : ''
  const text = shown.run.hasText
    ? `<div class="pre-box owner-briefing-text" data-keep-scroll="owner-briefing">${esc(shown.text)}</div>`
    : `<div class="ins-k">This briefing run wrote no briefing${shown.run.error ? `: ${esc(shown.run.error)}` : '.'}</div>`
  return `
    <div class="ins-k">Briefing of ${esc(fmtWhen(shown.run.startedAtMs))} · ${esc(known(RUN_STATUS, shown.run.status).label)}${esc(cut)}</div>
    ${shown.error ? `<div class="avviso c-error" role="alert">${esc(shown.error)}</div>` : ''}
    ${text}
    ${threadHtml(shown)}
    ${proposalsHtml(shown, ui)}
    ${assignmentsHtml(shown)}
    ${followUpFormHtml(shown, ui)}`
}

/** The whole card; '' when the snapshot has no owner briefing (a worker without the briefing agent). */
export function ownerBriefingHtml(view, ui = {}, nowMs = Date.now()) {
  if (!view) return ''
  const shown = shownBriefing(view, ui)
  const newest = view.runs[0]
  const starting = ui.busy === 'run'
  const runDisabled = view.running || starting ? ' disabled' : ''
  const runLabel = view.running || starting ? '<span class="mm-spinner" aria-label="Running"></span> Running…' : 'Run now'
  const frequency = frequencyOptions(view.everyHours)
    .map((o) => `<option value="${o.hours}"${o.selected ? ' selected' : ''}>${esc(o.label)}</option>`)
    .join('')
  const promptText = view.prompt?.custom ? 'your own prompt file' : 'the built-in default'
  const problems = (view.prompt?.problems || []).map((p) => `<div class="ins-k c-error">${esc(p)}</div>`).join('')

  return `
    <section class="card owner-briefing">
      <div class="card-title">
        <span>Owner Briefing</span>
        ${newest ? pill(known(RUN_STATUS, newest.status)) : '<span class="pill c-unknown">no briefing run yet</span>'}
      </div>
      ${view.error ? `<div class="avviso c-error" role="alert">${esc(view.error)}</div>` : ''}
      <div class="ins-kv">
        <span class="ins-k">Last run</span><span class="ins-v">${newest ? runLine(newest) : 'none'}</span>
        <span class="ins-k">Next run</span><span class="ins-v">${esc(nextRunText(view, nowMs))}</span>
        <span class="ins-k">Frequency</span><span class="ins-v"><select id="briefing-every-hours" class="theme-select" aria-label="How often a briefing run starts">${frequency}</select></span>
        <span class="ins-k">Prompt</span><span class="ins-v">${promptText}</span>
      </div>
      ${problems}
      <div class="ins-k">The briefing agent runs with your agent tool's normal permissions: Mentat's prompt tells it to read and report, but nothing enforces that. Tasks it proposes reach the supervisor only when you send them.</div>
      <div class="ins-actions">
        <button type="button" class="mm-btn" id="btn-briefing-run" data-briefing-action="run-now" title="Start a briefing run now"${runDisabled}>${runLabel}</button>
        <button type="button" class="mm-btn" id="btn-briefing-view-prompt" data-briefing-action="view-prompt" title="Open the briefing prompt in use in the Orca editor (a read-only copy for the built-in default)">View prompt</button>
        <button type="button" class="mm-btn" id="btn-briefing-edit-prompt" data-briefing-action="edit-prompt" title="Open your own briefing prompt file in the Orca editor; it is created as a copy of the built-in default the first time">Edit prompt</button>
        ${briefingSelectHtml(view, shown?.run?.id ?? ui.selectedId ?? '')}
      </div>
      ${shownHtml(view, ui, shown)}
    </section>`
}
