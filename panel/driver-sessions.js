// The sessions of the Driver tab as HTML strings (pure): the escalation list and the driven sessions,
// each with its criteria, holds and the owner's buttons. A button carries the work it was drawn for,
// so an owner action names what the owner was shown.
import { criteriaEditorHtml, criterionLabel } from './driver-criteria.js'
import { confirmHtml, driverButton, fmtWhen, own, plural, statePill } from './driver-html.js'
import { esc } from './mindmap.js'

const STATUS_MARKS = {
  met: { icon: '✓', text: 'met', tone: 'c-done' },
  unmet: { icon: '✗', text: 'not met', tone: 'c-waiting' },
  unknown: { icon: '?', text: 'not known', tone: 'c-unknown' }
}
const NOT_VERIFIED = { icon: '!', text: 'not verified', tone: 'c-waiting' }
const HOLDS = {
  uncertain: {
    text: 'Held: the delivery of a message is uncertain, so the driver sends nothing more.',
    label: 'Clear uncertain delivery',
    question: 'A message to this session may or may not have arrived. Check the session first. Clear the hold so the driver may send again?'
  },
  cap: {
    text: 'Held: a cap was reached, so the driver has stopped.',
    label: 'Reset the cap',
    question: 'A cap on messages or fix rounds was reached for this work. Reset it so the driver may try again?'
  }
}

const PARTS = { pr: 'the pull request', ci: 'the CI state', review: 'the review verdict' }

/** Work whose state is unknown only because a request to the forge failed: what it was before. */
function unconfirmedHtml(s, machine, disabledRules = []) {
  if (!s.unconfirmed) return ''
  const { state, part } = s.unconfirmed
  const waits = state === 'merge_ready' && disabledRules.includes('merge') ? ' Waiting for a merge.' : ''
  return `<div class="ins-k">Before: ${statePill(machine, state)}, not confirmed in this pass: ${esc(own(PARTS, part, 'a fact'))} was not read.${waits}</div>`
}

/** The `data-*` attributes that name the work a row shows; what the view does not say is left out. */
function boundData(s, withTip = false) {
  return {
    key: s.key,
    ...(s.workKey === undefined ? {} : { 'work-key': s.workKey }),
    ...(s.workRev === undefined ? {} : { 'work-rev': s.workRev }),
    ...(withTip && s.tip !== undefined ? { tip: s.tip } : {})
  }
}

function sessionHeadHtml(s, machine, disabledRules) {
  const where = [s.project, s.branch, s.host && s.host !== 'local' ? s.host : '', s.agent].filter(Boolean).join(' · ')
  return `
    <div class="driver-head"><b>${esc(s.label || s.key)}</b> ${statePill(machine, s.state)}</div>
    ${unconfirmedHtml(s, machine, disabledRules)}
    <div class="ins-k" title="${esc(s.worktreePath)}">${esc(where)} · since ${esc(fmtWhen(s.since))}</div>
    <div>${esc(s.reason)}</div>
    <div><span class="ins-k">Next step:</span> ${esc(s.next || 'none')}</div>`
}

function holdHtml(s, hold, ui) {
  const known = own(HOLDS, hold, null)
  if (!known) return `<div class="avviso driver-note">Held: ${esc(hold)}</div>`
  const asked = ui.confirm?.kind === 'clear-hold' && ui.confirm.key === s.key && ui.confirm.hold === hold
  const button = driverButton({
    action: 'clear-hold', label: known.label, focus: `clear-${hold}:${s.key}`, aria: `${known.label} for ${s.label || s.key}`,
    disabled: ui.busy, data: { ...boundData(s), hold }
  })
  return `
    <div class="avviso driver-note">${esc(known.text)} ${button}</div>
    ${asked ? confirmHtml({ message: known.question, action: 'confirm', label: known.label, busy: ui.busy }) : ''}`
}

const holdsHtml = (s, ui) => (s.holds ?? []).map((hold) => holdHtml(s, hold, ui)).join('')

/** One merge without all its checks. The button names the work of that merge, which may be of a branch the session has left. */
function mergeHtml(s, m, ui) {
  const bound = { key: s.key, workKey: m.workKey, workRev: m.workRev, tip: m.tip }
  const asked = ui.confirm?.kind === 'acknowledge-merge' && ui.confirm.key === s.key && ui.confirm.workKey === m.workKey && ui.confirm.pr === m.pr
  const missing = m.unverified.map(criterionLabel).join(', ')
  const button = driverButton({
    action: 'acknowledge-merge', label: 'Acknowledge the merge', focus: `merge:${s.key}:${m.workKey}:${m.pr}`, aria: `Acknowledge the merge of PR #${m.pr} of ${s.label || s.key}`,
    disabled: ui.busy, data: { ...boundData(bound, true), pr: m.pr }
  })
  const question = `PR #${m.pr} of ${m.branch} was merged before this was verified: ${missing}. Acknowledge it? It then leaves this list, and its session may be asked to close out.`
  return `
    <div class="avviso driver-note">PR #${esc(m.pr)} of ${esc(m.branch)} was merged before this was verified: ${esc(missing)}. Its session is not asked to close out. ${button}</div>
    ${asked ? confirmHtml({ message: question, action: 'confirm', label: 'Acknowledge the merge', busy: ui.busy }) : ''}`
}

const mergesHtml = (s, ui) => (s.openMerges ?? []).map((m) => mergeHtml(s, m, ui)).join('')

function rowErrorHtml(s, ui) {
  return ui.rowError?.key === s.key ? `<div class="avviso driver-note c-error" role="alert">${esc(ui.rowError.text)}</div>` : ''
}

/** "Showing 100 of 105" when the worker capped a list; no total means it was not capped. */
function cappedHtml(shown, total) {
  return total !== undefined && total !== shown ? `<div class="ins-k">Showing ${shown} of ${esc(total)}.</div>` : ''
}

export function escalationsHtml(view, ui, machine) {
  // Holds and refusals belong to the row in the driven list; a row only listed here shows them itself.
  const driven = new Set(view.sessions.map((s) => s.key))
  const items = view.escalations
    .map((s) => `<div class="brief-draft driver-item">${sessionHeadHtml(s, machine, view.disabledRules)}${driven.has(s.key) ? '' : holdsHtml(s, ui) + mergesHtml(s, ui) + rowErrorHtml(s, ui)}</div>`)
    .join('')
  const total = view.escalationTotal ?? view.escalations.length
  return `
    <section class="card" aria-label="Needs a decision">
      <div class="card-title"><span>Needs a Decision</span><span class="pill ${view.escalations.length ? 'c-waiting' : 'c-done'}">${esc(total)}</span></div>
      ${cappedHtml(view.escalations.length, view.escalationTotal)}
      ${items ? `<div class="ins-k">The driver has no further step for this work.</div>${items}` : '<div class="ins-k">Nothing needs a decision.</div>'}
    </section>`
}

function criteriaHtml(s) {
  const unverified = s.unverified ?? []
  const filesLine = s.files?.length ? `<div><span class="ins-k">Files to deliver:</span> ${esc(s.files.join(', '))}</div>` : ''
  const merged = unverified.length
    ? `<div class="avviso driver-note">Merged without being verified: ${esc(unverified.map(criterionLabel).join(', '))}</div>`
    : ''
  if (!s.criteria.length) return `<div class="ins-k">No completion criteria.</div>${filesLine}${merged}`
  const rows = s.criteria
    .map((c) => {
      const mark = unverified.includes(c.kind) ? NOT_VERIFIED : own(STATUS_MARKS, c.status, STATUS_MARKS.unknown)
      return `<li><span class="driver-mark ${mark.tone}"><span aria-hidden="true">${mark.icon}</span> ${mark.text}</span> ${esc(criterionLabel(c.kind))} <span class="ins-k">· ${esc(c.evidence)}</span></li>`
    })
    .join('')
  const source = s.criteriaSource === 'owner' ? ' (set by you)' : s.criteriaSource === 'default' ? ' (the default)' : ''
  return `<div class="ins-k">Finished when${source}:</div><ul class="driver-list">${rows}</ul>${filesLine}${merged}`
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

function ownerButtonsHtml(s, ui) {
  const name = s.label || s.key
  const canAccept = s.criteria.some((c) => c.kind === 'owner-accepted' && c.status !== 'met')
  const accept = canAccept
    ? driverButton({ action: 'accept', label: 'Accept', focus: `accept:${s.key}`, title: 'Record that you accept this work', aria: `Accept the work of ${name}`, disabled: ui.busy, data: boundData(s, true) })
    : ''
  return `
    <div class="ins-actions">
      ${driverButton({ action: 'edit-criteria', label: 'Set criteria', focus: `edit:${s.key}`, title: 'Choose what finished means for this work', aria: `Set criteria for ${name}`, disabled: ui.busy, expanded: ui.editor?.key === s.key, data: boundData(s) })}
      ${accept}
    </div>`
}

function sessionHtml(s, ui, machine, disabledRules) {
  const last = s.nudges > 0 && s.lastNudgeAt ? `, last ${fmtWhen(s.lastNudgeAt)}` : ''
  return `
    <div class="brief-draft driver-item">
      ${sessionHeadHtml(s, machine, disabledRules)}
      ${s.held ? `<div><span class="ins-k">${s.waitsForMerge ? 'Waiting for a merge:' : 'Held back:'}</span> ${esc(s.held)}</div>` : ''}
      ${holdsHtml(s, ui)}
      ${mergesHtml(s, ui)}
      <div class="ins-k">${esc(plural(s.nudges, 'message'))} sent${esc(last)}</div>
      ${prHtml(s.prUrl)}
      ${criteriaHtml(s)}
      ${rowErrorHtml(s, ui)}
      ${ownerButtonsHtml(s, ui)}
      ${criteriaEditorHtml(s.key, ui)}
    </div>`
}

export function sessionsHtml(view, ui, machine) {
  return `
    <section class="card" aria-label="Driven sessions">
      <div class="card-title"><span>Driven Sessions</span></div>
      ${cappedHtml(view.sessions.length, view.sessionTotal)}
      ${view.sessions.map((s) => sessionHtml(s, ui, machine, view.disabledRules)).join('') || '<div class="ins-k">No session is driven now.</div>'}
    </section>`
}
