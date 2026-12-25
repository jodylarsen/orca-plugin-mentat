// Prompt approval on the Supervisor tab: the warning when current.txt is not the approved prompt,
// the proposals from the supervisor's self-review, one opened proposal with its line diff, and
// the review of what current.txt has now. Pure: returns HTML strings, every dynamic string escaped.
//
// Nothing here approves text that was not shown: Approve is enabled only for the proposal (or
// current.txt) that is open, and the worker gets back the sha256 of exactly what it sent.
import { esc } from './mindmap.js'

const shortName = (fileName) =>
  String(fileName || '')
    .replace(/^supervisor-prompt-/i, '')
    .replace(/\.txt$/i, '')

/** Key of a two-step action, for the confirm gate. With `sha256`, a confirmation holds only for that text. */
export function proposalActionKey(action, fileName = '', sha256 = '') {
  return `${action}:${fileName}:${sha256}`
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

function actionButton(action, fileName, label, { armed = false, disabled = false, title = '' } = {}) {
  return (
    `<button type="button" class="mm-btn${armed ? ' is-armed' : ''}" data-proposal-action="${esc(action)}" ` +
    `data-proposal-file="${esc(fileName)}"${title ? ` title="${esc(title)}"` : ''}${disabled ? ' disabled' : ''}>` +
    `${esc(armed ? `Confirm ${label.toLowerCase()}` : label)}</button>`
  )
}

const PRESS_AGAIN = '<div class="confirm-msg is-armed" role="status" aria-live="polite">Press again to confirm.</div>'

/** Why a viewed text cannot be approved from its view; '' when it can. */
function viewBlocker(view) {
  if (!view?.sha256) return 'View it first'
  if (view.truncated) return 'The changes are too many to show in full'
  if (Array.isArray(view.problems) && view.problems.length > 0) return 'Cannot be approved until its problems are fixed'
  return ''
}

function proposalRow(p, ui) {
  const problems = Array.isArray(p.problems) ? p.problems : []
  const when = fmtWhen(p.modifiedAt)
  const view = ui.view?.fileName === p.fileName ? ui.view : null
  const blocker = problems.length > 0 ? 'Cannot be approved until the problems below are fixed' : viewBlocker(view)
  const approveArmed = Boolean(view?.sha256) && ui.armedKey === proposalActionKey('approve', p.fileName, view.sha256)
  const rejectArmed = ui.armedKey === proposalActionKey('reject', p.fileName)
  return `
    <div class="proposal-row">
      <div class="proposal-head">
        <span><b>${esc(shortName(p.fileName))}</b> · ${esc(sizeText(p))}${when ? ` · ${esc(when)}` : ''}</span>
        <span class="ins-actions">
          ${actionButton('view', p.fileName, view ? 'Viewing' : 'View')}
          ${actionButton('approve', p.fileName, 'Approve', {
            armed: approveArmed && !blocker,
            disabled: Boolean(blocker),
            title: blocker || 'Make the text you viewed the active prompt'
          })}
          ${actionButton('reject', p.fileName, 'Reject', { armed: rejectArmed, title: 'Move it to proposals/rejected' })}
        </span>
      </div>
      ${problems.map((m) => `<div class="ins-k c-error">${esc(m)}</div>`).join('')}
      ${(approveArmed && !blocker) || rejectArmed ? PRESS_AGAIN : ''}
    </div>`
}

function warningHtml(warning, ui) {
  const remedies = Array.isArray(warning.remedies) ? warning.remedies : []
  const restoreArmed = ui.armedKey === proposalActionKey('restore-current')
  const buttons = [
    remedies.includes('review') ? actionButton('review-current', '', 'Review what current.txt has now') : '',
    remedies.includes('restore')
      ? actionButton('restore-current', '', 'Restore current.txt to the approved version', { armed: restoreArmed })
      : ''
  ].join('')
  return `<div class="avviso c-error prompt-warning" role="alert">
      <div>${esc(warning.message)}</div>
      ${buttons ? `<div class="ins-actions">${buttons}</div>` : ''}
      ${restoreArmed && remedies.includes('restore') ? PRESS_AGAIN : ''}
    </div>`
}

/**
 * Body of the prompt editor's <textarea>. The HTML parser drops one newline directly after the
 * opening tag, so one is emitted first: a text that itself starts with a newline keeps it.
 */
export function promptEditorBodyHtml(text) {
  return `\n${esc(text)}`
}

/** Warning and list of pending proposals, shown under the prompt version picker. Empty when there is nothing to show. */
export function promptApprovalHtml(clock, ui = {}) {
  const proposals = Array.isArray(clock?.promptProposals) ? clock.promptProposals : []
  const warning = clock?.unapprovedPrompt
  if (!warning && proposals.length === 0) return ''
  const listHtml = proposals.length
    ? `<div class="proposal-list">
        <div class="ins-k">Proposed by the supervisor's self-review. Nothing here is used until you view and approve it.</div>
        ${proposals.map((p) => proposalRow(p, ui)).join('')}
      </div>`
    : ''
  return (warning ? warningHtml(warning, ui) : '') + listHtml
}

function diffHtml(diff) {
  const cls = { '+': 'diff-line diff-add', '-': 'diff-line diff-del' }
  return diff.map((l) => `<div class="${cls[l.op] || 'diff-line'}">${esc(`${l.op} ${l.text}`)}</div>`).join('')
}

/**
 * Counts, optional "cut" note and the diff box for a view. `cutNote` says what a cut list means
 * for approving: it differs for a stored version, whose full text is in the editor.
 */
function changesHtml(view, against, scrollKey, cutNote = 'so this change cannot be approved here. The full text is below.') {
  const diff = Array.isArray(view.diff) ? view.diff : []
  const added = diff.filter((l) => l.op === '+').length
  const removed = diff.filter((l) => l.op === '-').length
  const cut = view.truncated
    ? `<div class="ins-k c-error">The list of changes is cut at ${diff.length} lines, ${esc(cutNote)}</div>`
    : ''
  return `
      <div class="ins-k">Changes against ${esc(shortName(against) || 'the approved prompt')}: ${added} added, ${removed} removed (lines)</div>
      ${cut}
      <div class="pre-box diff-box" data-keep-scroll="${esc(scrollKey)}-diff">${diffHtml(diff)}</div>`
}

/** Full-width card for the opened proposal: its changes against the active prompt, then its full text. */
export function proposalViewHtml(clock, ui = {}) {
  const view = ui.view
  const pending = Array.isArray(clock?.promptProposals) ? clock.promptProposals : []
  if (!view || !pending.some((p) => p.fileName === view.fileName)) return ''
  const problems = Array.isArray(view.problems) ? view.problems : []
  return `
    <section class="card">
      <div class="card-title">
        <span>Proposal ${esc(shortName(view.fileName))}</span>
        <span class="ins-actions">${actionButton('close', view.fileName, 'Close')}</span>
      </div>
      ${problems.map((m) => `<div class="ins-k c-error">${esc(m)}</div>`).join('')}
      ${changesHtml(view, view.activeVersion, 'proposal')}
      <div class="ins-k">Full text of the proposal</div>
      <div class="pre-box" data-keep-scroll="proposal-text">${esc(view.text)}</div>
    </section>`
}

/**
 * Full-width card for what current.txt has now, shown while the warning offers a review. The
 * owner approves exactly this text: the button is disabled when it has problems or its changes
 * are cut, and the confirmation is tied to the text's hash.
 */
export function currentViewHtml(clock, ui = {}) {
  const view = ui.currentView
  const remedies = clock?.unapprovedPrompt?.remedies
  if (!view || !Array.isArray(remedies) || !remedies.includes('review')) return ''
  const problems = Array.isArray(view.problems) ? view.problems : []
  const blocker = viewBlocker(view)
  const armed = !blocker && ui.armedKey === proposalActionKey('approve-current', '', view.sha256)
  return `
    <section class="card">
      <div class="card-title">
        <span>current.txt now: ${esc(shortName(view.fileName))}</span>
        <span class="ins-actions">
          ${actionButton('approve-current', '', 'Approve this text', { armed, disabled: Boolean(blocker), title: blocker || 'Checks will use this text' })}
          ${actionButton('close-current', '', 'Close')}
        </span>
      </div>
      ${armed ? PRESS_AGAIN : ''}
      ${problems.map((m) => `<div class="ins-k c-error">${esc(m)}</div>`).join('')}
      ${changesHtml(view, view.approvedVersion, 'current')}
      <div class="ins-k">Full text current.txt has now</div>
      <div class="pre-box" data-keep-scroll="current-text">${esc(view.text)}</div>
    </section>`
}

/**
 * Full-width card under the editor when the version shown there is the approved file, changed
 * since it was approved. `view` is the editor model's `versionDiff` (null: nothing to show).
 */
export function versionDiffHtml(view) {
  if (!view) return ''
  return `
    <section class="card">
      <div class="card-title"><span>${esc(shortName(view.version))} was changed after it was approved</span></div>
      <div class="ins-k">The editor above shows what the file has now, not the approved text. Apply approves the file as shown.</div>
      ${changesHtml(view, '', 'version', 'but the full text is in the editor above, so Apply still approves exactly what is shown there.')}
    </section>`
}
