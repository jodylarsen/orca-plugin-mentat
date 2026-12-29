// The Review tab's state and what its controls send to the worker. The HTML is built in
// review-process.js; app.js creates one controller.
import { reportError } from './report-error.js'
import { applyField } from './review-process.js'

const CONFIRM_MS = 5000

/** `deps`: `api`, `getSnapshot`/`setSnapshot`, `render(force)` (app.js's renderAll) and `showToast(msg, isError)`. */
export function createReviewProcessController(deps) {
  const { api, getSnapshot, setSnapshot, render, showToast } = deps
  /** `draft`: the process as edited, null while the form shows what is stored; `busy`: 'save' during a request; `confirmDefaults`: Restore defaults was pressed once. */
  const ui = { draft: null, busy: '', confirmDefaults: false }
  let confirmTimer = null

  const view = () => getSnapshot()?.review
  const current = () => ui.draft || view()?.process

  function disarm() {
    if (confirmTimer) clearTimeout(confirmTimer)
    confirmTimer = null
    ui.confirmDefaults = false
  }

  /** Change one field of the draft. Typing does not redraw the form, so the caret stays where it is. */
  function change(changeSpec, redraw) {
    const process = current()
    if (!process || ui.busy) return
    const next = applyField(process, changeSpec)
    if (next === process) return
    ui.draft = next
    disarm()
    if (redraw) render(true)
    else syncButtons()
  }

  /** Enable Save and Discard after the first keystroke without redrawing the form under the caret. */
  function syncButtons() {
    const root = document.querySelector('.review-process')
    if (!root) return
    for (const name of ['save', 'discard']) {
      const button = root.querySelector(`[data-review-action="${name}"]`)
      if (button) button.disabled = false
    }
  }

  async function save(process, message) {
    if (ui.busy) return
    ui.busy = 'save'
    disarm()
    render(true)
    try {
      const snap = await api.plugin.request('review.saveProcess', { process })
      if (snap) setSnapshot(snap)
      ui.draft = null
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
    void save(defaults, 'Review process restored to the defaults')
  }

  function onFieldEvent(ev) {
    const el = ev.target
    const field = el?.dataset?.reviewField
    if (!field) return
    const isBox = el.type === 'checkbox'
    // A text box reports on every keystroke (`input`); a tick box and a number box on `change`.
    if (ev.type === 'input' && (isBox || el.type === 'number')) return
    if (ev.type === 'change' && !isBox && el.type !== 'number') return
    const index = el.dataset.index === undefined ? undefined : Number(el.dataset.index)
    change({ field, index, key: el.dataset.key, severity: el.dataset.severity, value: isBox ? el.checked : el.value }, isBox || el.type === 'number')
  }

  function onClick(ev) {
    const button = ev.target?.closest?.('[data-review-action]')
    if (!button || button.disabled) return
    const action = button.dataset.reviewAction
    if (action === 'add-lens') change({ field: 'lens-add' }, true)
    else if (action === 'remove-lens') change({ field: 'lens-remove', index: Number(button.dataset.index) }, true)
    else if (action === 'save' && ui.draft) void save(ui.draft, 'Review process saved')
    else if (action === 'discard') {
      ui.draft = null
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
