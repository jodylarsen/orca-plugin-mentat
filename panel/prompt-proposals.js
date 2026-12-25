// Prompt approval on the Supervisor tab: the warning when current.txt is not the approved prompt,
// the proposals from the supervisor's self-review, and one opened proposal with its line diff.
// Pure: returns HTML strings, every dynamic string escaped.
import { esc } from './mindmap.js'

const shortName = (fileName) =>
  String(fileName || '')
    .replace(/^supervisor-prompt-/i, '')
    .replace(/\.txt$/i, '')

/** Key of a two-step action on a proposal (or on current.txt), for the confirm gate. */
export function proposalActionKey(action, fileName = '') {
  return `${action}:${fileName}`
}

function sizeText(p) {
  const delta = Number(p.delta) || 0
  const against =
    delta === 0 ? 'the same size as the active prompt' : `${Math.abs(delta)} ${delta < 0 ? 'fewer' : 'more'} than the active prompt`
  return `${Number(p.chars) || 0} characters (${against})`
}

function fmtWhen(ms) {
  if (!ms) return ''
  try {
    return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  } catch {
    // not an error: an unformattable time is left out
    return ''
  }
}

function actionButton(action, fileName, label, ui, { disabled = false, title = '' } = {}) {
  const armed = ui.armedKey === proposalActionKey(action, fileName)
  return (
    `<button type="button" class="mm-btn${armed ? ' is-armed' : ''}" data-proposal-action="${esc(action)}" ` +
    `data-proposal-file="${esc(fileName)}"${title ? ` title="${esc(title)}"` : ''}${disabled ? ' disabled' : ''}>` +
    `${esc(armed ? `Confirm ${label.toLowerCase()}` : label)}</button>`
  )
}

function proposalRow(p, ui) {
  const problems = Array.isArray(p.problems) ? p.problems : []
  const when = fmtWhen(p.modifiedAt)
  const armed = ['approve', 'reject'].some((a) => ui.armedKey === proposalActionKey(a, p.fileName))
  return `
    <div class="proposal-row">
      <div class="proposal-head">
        <span><b>${esc(shortName(p.fileName))}</b> · ${esc(sizeText(p))}${when ? ` · ${esc(when)}` : ''}</span>
        <span class="ins-actions">
          ${actionButton('view', p.fileName, ui.view?.fileName === p.fileName ? 'Viewing' : 'View', {})}
          ${actionButton('approve', p.fileName, 'Approve', ui, {
            disabled: problems.length > 0,
            title: problems.length > 0 ? 'Cannot be approved until the problems below are fixed' : 'Make this the active prompt'
          })}
          ${actionButton('reject', p.fileName, 'Reject', ui, { title: 'Move it to proposals/rejected' })}
        </span>
      </div>
      ${problems.map((m) => `<div class="ins-k c-error">${esc(m)}</div>`).join('')}
      ${armed ? '<div class="confirm-msg is-armed" role="status" aria-live="polite">Press again to confirm.</div>' : ''}
    </div>`
}

/** Warning and list of pending proposals, shown under the prompt version picker. Empty when there is nothing to show. */
export function promptApprovalHtml(clock, ui = {}) {
  const proposals = Array.isArray(clock?.promptProposals) ? clock.promptProposals : []
  const warning = clock?.unapprovedPrompt
  if (!warning && proposals.length === 0) return ''
  const warningHtml = warning
    ? `<div class="avviso c-error prompt-warning" role="alert">
        <div>${esc(warning.message)}</div>
        <div class="ins-actions">
          ${actionButton('approve-current', '', 'Approve what current.txt has now', ui)}
        </div>
        ${ui.armedKey === proposalActionKey('approve-current') ? '<div class="confirm-msg is-armed" role="status" aria-live="polite">Press again to confirm. Checks will then use that prompt.</div>' : ''}
      </div>`
    : ''
  const listHtml = proposals.length
    ? `<div class="proposal-list">
        <div class="ins-k">Proposed by the supervisor's self-review. Nothing here is used until you approve it.</div>
        ${proposals.map((p) => proposalRow(p, ui)).join('')}
      </div>`
    : ''
  return warningHtml + listHtml
}

function diffHtml(diff) {
  const cls = { '+': 'diff-line diff-add', '-': 'diff-line diff-del' }
  return diff.map((l) => `<div class="${cls[l.op] || 'diff-line'}">${esc(`${l.op} ${l.text}`)}</div>`).join('')
}

/** Full-width card for the opened proposal: its changes against the active prompt, then its full text. */
export function proposalViewHtml(clock, ui = {}) {
  const view = ui.view
  const pending = Array.isArray(clock?.promptProposals) ? clock.promptProposals : []
  if (!view || !pending.some((p) => p.fileName === view.fileName)) return ''
  const diff = Array.isArray(view.diff) ? view.diff : []
  const added = diff.filter((l) => l.op === '+').length
  const removed = diff.filter((l) => l.op === '-').length
  const problems = Array.isArray(view.problems) ? view.problems : []
  return `
    <section class="card">
      <div class="card-title">
        <span>Proposal ${esc(shortName(view.fileName))}</span>
        <span class="ins-actions">${actionButton('close', view.fileName, 'Close', {})}</span>
      </div>
      ${problems.map((m) => `<div class="ins-k c-error">${esc(m)}</div>`).join('')}
      <div class="ins-k">Changes against ${esc(shortName(view.activeVersion) || 'the active prompt')}: ${added} added, ${removed} removed (lines)</div>
      <div class="pre-box diff-box" data-keep-scroll="proposal-diff">${diffHtml(diff)}</div>
      <div class="ins-k">Full text of the proposal</div>
      <div class="pre-box" data-keep-scroll="proposal-text">${esc(view.text)}</div>
    </section>`
}
