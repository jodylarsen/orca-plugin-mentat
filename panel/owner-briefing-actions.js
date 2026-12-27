// The owner briefing card's buttons, lists and follow-up box: what each sends to the worker, and
// the card's own state. The HTML is built in owner-briefing.js; app.js creates one controller.
import { reportError } from './report-error.js'

const MAX_EVERY_HOURS = 168

/**
 * `deps`: `api` (the Orca panel API), `getSnapshot`/`setSnapshot`, `render(force)` (app.js's
 * renderAll), `reload()` (fetch a fresh snapshot) and `showToast(msg, isError)`.
 */
export function createOwnerBriefingController(deps) {
  const { api, getSnapshot, setSnapshot, render, reload, showToast } = deps
  /** `selectedId`: an earlier briefing picked in the list ('' shows the snapshot's); `detail`: that briefing; `busy`: 'run' while Run now is starting, 'task' while a proposed task is being sent or dismissed. */
  const ui = { selectedId: '', detail: null, busy: '' }
  let detailRequest = 0
  let promptBusy = false

  const view = () => getSnapshot()?.ownerBriefing
  const takeSnapshot = (snap) => {
    if (snap) setSnapshot(snap)
  }

  /**
   * Fetch the picked briefing; a reply that arrives after another pick is dropped. `force` renders
   * even while a control has focus (the list just used); a background refresh must not, so a
   * follow-up being typed is kept.
   */
  async function loadDetail(id, force) {
    const request = ++detailRequest
    try {
      const detail = await api.plugin.request('briefing.get', { id })
      if (request !== detailRequest || ui.selectedId !== id) return
      ui.detail = detail
      render(force)
    } catch (err) {
      reportError('panel:briefing-get', err)
      if (request !== detailRequest) return
      ui.selectedId = ''
      ui.detail = null
      showToast(`Could not load that briefing: ${err?.message || err}`, true)
      render(true)
    }
  }

  /** After each new snapshot: drop a pick that is gone or is what the snapshot shows; else refresh its thread. */
  function onSnapshot() {
    if (!ui.selectedId) return
    const v = view()
    const listed = Boolean(v?.runs?.some((r) => r.id === ui.selectedId))
    if (!listed || v.shown?.run?.id === ui.selectedId) {
      ui.selectedId = ''
      ui.detail = null
      return
    }
    void loadDetail(ui.selectedId, false)
  }

  async function runNow() {
    if (ui.busy) return
    ui.busy = 'run'
    render(true)
    try {
      const res = await api.plugin.request('briefing.runNow', {})
      takeSnapshot(res?.snapshot)
      ui.selectedId = ''
      ui.detail = null
      showToast(res?.message || 'Briefing run started')
    } catch (err) {
      reportError('panel:briefing-run-now', err)
      showToast(`Could not start a briefing run: ${err?.message || err}`, true)
    } finally {
      ui.busy = ''
      render(true)
    }
  }

  async function openPrompt(edit) {
    if (promptBusy) return
    promptBusy = true
    try {
      const res = await api.plugin.request('briefing.openPrompt', { edit })
      if (res?.readOnlyCopy) {
        showToast('Opened a read-only copy of the built-in default briefing prompt. Edits to it have no effect; use Edit prompt to change the prompt.')
      } else if (res?.created) {
        showToast('Created your briefing prompt as a copy of the built-in default and opened it. Briefing runs use your file from now on.')
      } else {
        showToast('Opened your briefing prompt in the Orca editor. Saved changes are used from the next briefing run.')
      }
      if (res?.created) await reload()
    } catch (err) {
      reportError('panel:briefing-open-prompt', err)
      showToast(`Could not open the briefing prompt: ${err?.message || err}`, true)
    } finally {
      promptBusy = false
    }
  }

  async function setEveryHours(value) {
    const hours = Number(value)
    try {
      if (!Number.isInteger(hours) || hours < 0 || hours > MAX_EVERY_HOURS) throw new Error('Pick a frequency from the list.')
      takeSnapshot(await api.plugin.request('briefing.setEveryHours', { hours }))
      showToast(hours === 0 ? 'Scheduled briefing runs are off' : `A briefing run every ${hours} hour${hours === 1 ? '' : 's'}`)
    } catch (err) {
      reportError('panel:briefing-frequency', err)
      showToast(`Could not save the briefing frequency: ${err?.message || err}`, true)
    }
    // Saved or not, the list shows what is set.
    render(true)
  }

  function pickBriefing(id) {
    const v = view()
    if (!id || v?.shown?.run?.id === id) {
      ui.selectedId = ''
      ui.detail = null
      render(true)
      return
    }
    ui.selectedId = id
    ui.detail = null
    render(true)
    void loadDetail(id, true)
  }

  async function sendFollowUp(form) {
    const id = form.dataset.briefingId || ''
    const box = form.querySelector('[name="text"]')
    const button = form.querySelector('button[type="submit"]')
    const text = box?.value || ''
    if (!text.trim()) {
      showToast('Type a follow-up question or instruction first.', true)
      return
    }
    // The form is not re-rendered while the request runs, so what was typed is kept if it fails.
    if (button) button.disabled = true
    try {
      const res = await api.plugin.request('briefing.followUp', { id, text }, { timeoutMs: 60000 })
      takeSnapshot(res?.snapshot)
      if (ui.selectedId === id && res?.detail) ui.detail = res.detail
      showToast('Follow-up sent to the briefing agent')
      render(true)
    } catch (err) {
      reportError('panel:briefing-follow-up', err)
      showToast(`Could not send the follow-up: ${err?.message || err}`, true)
      if (button?.isConnected) button.disabled = false
    }
  }

  /** Send or Dismiss on a proposed task. Send carries the hash of the text on screen; the worker refuses if the file no longer matches it. */
  async function taskAction(button, send) {
    if (ui.busy) return
    const { briefingId = '', file = '', sha256 = '' } = button.dataset
    ui.busy = 'task'
    render(true)
    try {
      const res = send
        ? await api.plugin.request('briefing.sendTask', { briefingId, file, sha256 }, { timeoutMs: 60000 })
        : await api.plugin.request('briefing.dismissTask', { briefingId, file })
      takeSnapshot(res?.snapshot)
      if (ui.selectedId === briefingId && res?.detail) ui.detail = res.detail
      showToast(send ? 'Task sent to the supervisor' : 'Proposed task dismissed')
    } catch (err) {
      reportError(send ? 'panel:briefing-send-task' : 'panel:briefing-dismiss-task', err)
      showToast(`${send ? 'The task was not sent' : 'Could not dismiss the proposed task'}: ${err?.message || err}`, true)
      // What is on screen may be out of date (the file changed, or was already sent): show what is there now.
      void reload()
    } finally {
      ui.busy = ''
      render(true)
    }
  }

  function init(doc) {
    doc.addEventListener('click', (ev) => {
      const button = ev.target.closest?.('button[data-briefing-action]')
      const action = button?.dataset.briefingAction
      if (action === 'run-now') void runNow()
      else if (action === 'send-task') void taskAction(button, true)
      else if (action === 'dismiss-task') void taskAction(button, false)
      else if (action === 'view-prompt') void openPrompt(false)
      else if (action === 'edit-prompt') void openPrompt(true)
    })
    doc.addEventListener('change', (ev) => {
      if (ev.target.id === 'briefing-every-hours') void setEveryHours(ev.target.value)
      else if (ev.target.id === 'briefing-select') pickBriefing(ev.target.value)
    })
    doc.addEventListener('submit', (ev) => {
      if (!ev.target.matches?.('.briefing-followup')) return
      ev.preventDefault()
      void sendFollowUp(ev.target)
    })
  }

  return { ui, init, onSnapshot }
}
