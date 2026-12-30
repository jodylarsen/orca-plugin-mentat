// The Settings tab's state and what its controls send to the worker. The HTML is built in settings-tab.js; app.js
// creates one controller. A request names a setting by its key and carries one value; the worker judges it by the
// manifest and the setting's own rules, and refuses a setting Mentat manages itself.
import { createConfirmGate } from './confirm.js'
import { reportError } from './report-error.js'
import { currentOf, isDirty, parseDraft, shownOf } from './settings-tab.js'

/** `deps`: `api`, `render(force)` (app.js's renderAll), `showToast(msg, isError)` and, for tests, `now`. */
export function createSettingsController(deps) {
  const { api, render, showToast, now = Date.now, doc = globalThis.document } = deps
  /** `view`: the worker's answer; `drafts`: edits not saved yet; `armed`: the key whose Save was pressed once; `busy`: the key being saved. */
  const ui = { view: null, loadError: '', drafts: {}, armed: '', busy: '' }
  const gate = createConfirmGate({ now })
  /** Counts the answers that replace the view: one that was asked before a newer one arrived is dropped. */
  let generation = 0

  const rowOf = (key) => ui.view?.groups.flatMap((g) => g.rows).find((r) => r.key === key)

  function disarm() {
    gate.reset()
    ui.armed = ''
  }

  async function load() {
    generation += 1
    const mine = generation
    let loaded = null
    let problem = ''
    try {
      const res = await api.plugin.request('settings.view')
      if (res?.ok) loaded = res.view
      else problem = res?.error || 'The settings could not be read.'
    } catch (err) {
      reportError('panel:settings-view', err)
      problem = `The settings could not be read: ${err?.message || err}`
    }
    // A save answered meanwhile, or a newer load, knows more than this read does.
    if (mine !== generation) return
    if (loaded) {
      ui.view = loaded
      ui.loadError = ''
    } else ui.loadError = problem
    render(true)
  }

  /**
   * Brings the Save and Discard buttons of one row, and the wait for a second press, in step with the draft
   * without redrawing the form: a redraw would take the caret and the focus from the box being typed in.
   */
  function refreshRow(key) {
    const row = rowOf(key)
    const el = doc?.querySelectorAll ? Array.from(doc.querySelectorAll('[data-setting]')).find((e) => e.dataset.setting === key) : null
    if (!row || !el) return
    const dirty = isDirty(ui, row) && !ui.busy
    const save = el.querySelector('[data-setting-action="save"]')
    const discard = el.querySelector('[data-setting-action="discard"]')
    if (save) {
      save.disabled = !dirty
      save.textContent = 'Save'
      save.classList.remove('is-armed')
    }
    if (discard) discard.disabled = !dirty
    el.querySelector('[data-setting-part="guard"]')?.remove()
    const label = el.querySelector('[data-setting-part="toggle-label"]')
    if (label) label.textContent = shownOf(ui, row) === true ? 'On' : 'Off'
  }

  function edit(key, value) {
    const row = rowOf(key)
    if (!row || ui.busy) return
    const next = { ...ui.drafts, [key]: value }
    // A stored value that breaks the rules is repaired by saving what the form shows, so that edit stays.
    if (row.valid && String(value) === String(currentOf(row))) delete next[key]
    ui.drafts = next
    const wasArmed = ui.armed
    disarm()
    if (wasArmed && wasArmed !== key) refreshRow(wasArmed)
    refreshRow(key)
  }

  function discard(key) {
    if (ui.busy) return
    const { [key]: _gone, ...rest } = ui.drafts
    ui.drafts = rest
    disarm()
    render(true)
  }

  async function save(key) {
    const row = rowOf(key)
    if (!row || ui.busy || !isDirty(ui, row)) return
    const parsed = parseDraft(row, ui.drafts[key])
    if (!parsed.ok) return showToast(`${row.title}: ${parsed.error}`, true)
    // A command, a path, a host or a change of what the driver may do waits for a second press.
    if (row.guard) {
      const pressed = gate.press(key)
      if (pressed !== 'confirmed') {
        ui.armed = key
        render(true)
        return
      }
    }
    disarm()
    ui.busy = key
    render(true)
    let reload = false
    try {
      const res = await api.plugin.request('settings.save', { key, value: parsed.value })
      generation += 1
      if (res?.view?.ok) ui.view = res.view.view
      if (res?.answer?.ok) {
        const { [key]: _saved, ...rest } = ui.drafts
        ui.drafts = rest
        if (res.view?.ok) showToast(res.answer.note ? `${row.title}: ${res.answer.note}` : `${row.title} saved`, Boolean(res.answer.note))
        else {
          // The value is stored; the form still shows the old one until the settings are read again.
          reload = true
          showToast(`${row.title} saved, but the settings could not be read again: ${res.view?.error || 'no answer'}`, true)
        }
      } else showToast(`${row.title} was not saved: ${res?.answer?.error || 'no answer'}`, true)
    } catch (err) {
      reportError('panel:settings-save', err)
      showToast(`${row.title} was not saved: ${err?.message || err}`, true)
    } finally {
      ui.busy = ''
      render(true)
    }
    if (reload) await load()
  }

  function onField(ev) {
    const el = ev.target
    const key = el?.dataset?.settingField
    if (!key) return
    const isBox = el.type === 'checkbox'
    // A tick box and a choice report on `change`; a text or number box on every keystroke (`input`).
    if ((ev.type === 'change') !== (isBox || el.tagName === 'SELECT')) return
    edit(key, isBox ? el.checked : el.value)
  }

  function onClick(ev) {
    const button = ev.target?.closest?.('[data-setting-action]')
    if (!button || button.disabled) return
    if (button.dataset.settingAction === 'save') void save(button.dataset.key)
    else if (button.dataset.settingAction === 'discard') discard(button.dataset.key)
  }

  function init(doc) {
    doc.addEventListener('input', onField)
    doc.addEventListener('change', onField)
    doc.addEventListener('click', onClick)
  }

  return { ui, init, load, edit, save, discard }
}
