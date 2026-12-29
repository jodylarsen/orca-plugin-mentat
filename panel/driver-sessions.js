// The sessions of the Driver tab as HTML strings (pure): the escalation list and the driven sessions.
import { criteriaEditorHtml, criterionLabel } from './driver-criteria.js'
import { driverButton, fmtWhen, own, plural, statePill } from './driver-html.js'
import { esc } from './mindmap.js'

const STATUS_MARKS = {
  met: { icon: '✓', text: 'met', tone: 'c-done' },
  unmet: { icon: '✗', text: 'not met', tone: 'c-waiting' },
  unknown: { icon: '?', text: 'not known', tone: 'c-unknown' }
}
function sessionHeadHtml(s, machine) {
  const where = [s.project, s.branch, s.host && s.host !== 'local' ? s.host : '', s.agent].filter(Boolean).join(' · ')
  return `
    <div class="driver-head"><b>${esc(s.label || s.key)}</b> ${statePill(machine, s.state)}</div>
    <div class="ins-k" title="${esc(s.worktreePath)}">${esc(where)} · since ${esc(fmtWhen(s.since))}</div>
    <div>${esc(s.reason)}</div>
    <div><span class="ins-k">Next step:</span> ${esc(s.next || 'none')}</div>`
}

export function escalationsHtml(view, machine) {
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

export function sessionsHtml(view, ui, machine) {
  return `
    <section class="card" aria-label="Driven sessions">
      <div class="card-title"><span>Driven Sessions</span></div>
      ${view.sessions.map((s) => sessionHtml(s, ui, machine)).join('') || '<div class="ins-k">No session is driven now.</div>'}
    </section>`
}
