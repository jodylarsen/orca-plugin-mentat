// The Review tab's state and what its controls send to the worker. The HTML is built in
// review-process.js; app.js creates one controller.
import { reportError } from './report-error.js'
import { applyField, statusParts } from './review-process.js'

const CONFIRM_MS = 5000

/** `deps`: `api`, `getSnapshot`/`setSnapshot`, `render(force)` (app.js's renderAll) and `showToast(msg, isError)`. */
export function createReviewProcessController(deps) {
  const { api, getSnapshot, setSnapshot, render, showToast } = deps
  /**
   * `draft`: the process as edited, null while the form shows what is stored; `baseRevision`: the
   * stored state the draft was started from, which a save names so that a change made elsewhere
   * meanwhile is not overwritten; `busy`: 'save' during a request; `confirmDefaults`: Restore
   * defaults was pressed once.
   */
  const ui = { draft: null, baseRevision: '', busy: '', confirmDefaults: false }
  let confirmTimer = null

  const view = () => getSnapshot()?.review
  const current = () => ui.draft || view()?.process

  function disarm() {
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = null
    ui.confirmDefaults = false
  }

  /**
   * Change one field of the draft. Only adding or removing a stance redraws the form; every other
   * edit refreshes just the parts that depend on the whole draft, so the caret, the focus and a
   * click that is on its way to another control are left alone.
   */
  function change(changeSpec, redraw) {
    const process = current()
    if (!process || ui.busy) return
    // The form on screen may be older than the snapshot: a redraw is skipped while one of its
    // controls has focus. An edit must start from what the owner sees, so draw the new state first.
    if (!ui.draft && document.querySelector('.review-process')?.dataset.revision !== view().revision) {
      render(true)
      showToast('The review process was changed elsewhere. The form now shows it: make your change again.', true)
      return
    }
    const next = applyField(process, changeSpec)
    if (next === process) return
    if (!ui.draft) ui.baseRevision = view().revision
    ui.draft = next
    disarm()
    if (redraw) render(true)
    else refreshStatus()
  }

  function refreshStatus() {
    const root = document.querySelector('.review-process')
    const v = view()
    if (!root || !v) return
    const parts = statusParts(v, ui)
    const part = (name) => root.querySelector(`[data-review-part="${name}"]`)
    const action = (name) => root.querySelector(`[data-review-action="${name}"]`)
    if (part('state')) part('state').textContent = parts.state
    if (part('reviewerCount')) part('reviewerCount').innerHTML = parts.reviewerCount
    if (part('problems')) part('problems').innerHTML = parts.problems
    for (const r of parts.reviewerStates) {
      const el = Array.from(root.querySelectorAll('[data-review-reviewer]')).find((e) => e.dataset.reviewReviewer === r.name)
      if (el) el.textContent = r.text
    }
    if (action('save')) action('save').disabled = !parts.canSave
    if (action('discard')) action('discard').disabled = !parts.canDiscard
    const defaults = action('defaults')
    if (defaults && !ui.confirmDefaults) defaults.textContent = 'Restore defaults'
  }

  function dropDraft() {
    ui.draft = null
    ui.baseRevision = ''
  }

  async function save(process, revision, message) {
    if (ui.busy) return
    ui.busy = 'save'
    disarm()
    render(true)
    try {
      const snap = await api.plugin.request('review.saveProcess', { process, revision })
      if (snap) setSnapshot(snap)
      dropDraft()
      showToast(message)
    } catch (err) {
      reportError('panel:review-save-process', err)
      showToast(`Could not save the review process: ${err?.message || err}`, true)
    } finally {
      ui.busy = ''
      render(true)
    }
  }

  function restoreDefaults() {
    const defaults = view()?.defaults
    if (!defaults || ui.busy) return
    if (!ui.confirmDefaults) {
      ui.confirmDefaults = true
      confirmTimer = setTimeout(() => {
        disarm()
        render(true)
      }, CONFIRM_MS)
      render(true)
      return
    }
    dropDraft()
    void save(defaults, view().revision, 'Review process restored to the defaults')
  }

  function onFieldEvent(ev) {
    const el = ev.target
    const field = el?.dataset?.reviewField
    if (!field) return
    const isBox = el.type === 'checkbox'
    // A tick box reports on `change`; a text or number box on every keystroke (`input`).
    if ((ev.type === 'change') !== isBox) return
    const index = el.dataset.index === undefined ? undefined : Number(el.dataset.index)
    change({ field, index, key: el.dataset.key, severity: el.dataset.severity, value: isBox ? el.checked : el.value }, false)
  }

  function onClick(ev) {
    const button = ev.target?.closest?.('[data-review-action]')
    if (!button || button.disabled) return
    const action = button.dataset.reviewAction
    if (action === 'add-lens') change({ field: 'lens-add' }, true)
    else if (action === 'remove-lens') change({ field: 'lens-remove', index: Number(button.dataset.index) }, true)
    else if (action === 'save' && ui.draft) void save(ui.draft, ui.baseRevision, 'Review process saved')
    else if (action === 'save' && view()?.errors?.length) void save(view().process, view().revision, 'Review process saved')
    else if (action === 'discard') {
      dropDraft()
      disarm()
      render(true)
    } else if (action === 'defaults') restoreDefaults()
  }

  function init(doc) {
    doc.addEventListener('input', onFieldEvent)
    doc.addEventListener('change', onFieldEvent)
    doc.addEventListener('click', onClick)
  }

  return { ui, init }
}
