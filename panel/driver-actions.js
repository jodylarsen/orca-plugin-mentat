// The Driver tab's buttons: what each sends to the worker, and the tab's own state. The HTML is built
// in driver-tab.js; app.js creates one controller.
import { createConfirmGate } from './confirm.js'
import { canApproveRules, EDITABLE_CRITERIA } from './driver-tab.js'
import { reportError } from './report-error.js'

/** Long enough to read the question and the commands; after it, Confirm has to be pressed twice. */
const CONFIRM_READ_MS = 120_000
const PASS_TIMEOUT_MS = 120_000
const FILE_CHANGED = 'The project rules file changed. Nothing was approved: read the rules again.'
const PROJECTS_CHANGED = 'The projects the driver may act in changed. The mode was not switched: press Act again.'

/**
 * `deps`: `api` (the Orca panel API), `getSnapshot`/`setSnapshot`, `render(force)` (app.js's
 * renderAll), `reload()` (fetch a fresh snapshot), `showToast(msg, isError)`; `root()`,
 * `getActiveElement()` and `hasFocus()` to keep keyboard focus; `now` for tests.
 */
export function createDriverController(deps) {
  const { api, getSnapshot, setSnapshot, render, reload, showToast, root, getActiveElement, hasFocus, now } = deps
  /** See DriverTabUi in driver-tab.d.ts. */
  const ui = { busy: '', error: '', editor: null, confirm: null, statesOpen: false }
  const gate = createConfirmGate({ ttlMs: CONFIRM_READ_MS, ...(now ? { now } : {}) })

  const view = () => getSnapshot()?.driver
  const session = (key) => view()?.sessions?.find((s) => s.key === key)
  const controls = () => Array.from(root?.()?.querySelectorAll?.('[data-driver-focus]') || [])

  function focusOn(name) {
    if (name) controls().find((el) => el.dataset.driverFocus === name)?.focus({ preventScroll: true })
  }

  /** The control that has keyboard focus, by name; '' when none has, or when the frame itself has not. */
  function captureFocus() {
    if (!hasFocus?.()) return ''
    const active = getActiveElement?.()
    return controls().includes(active) ? active.dataset.driverFocus : ''
  }

  function closeConfirm() {
    ui.confirm = null
    gate.reset()
  }

  /** Say why nothing was done, close the question, and show what is there now. */
  function refuse(source, why) {
    reportError(source, why)
    closeConfirm()
    ui.error = why
    showToast(why, true)
    render(true)
  }

  /** One request at a time. The reply is `{ snapshot?, message? }`; without a snapshot a fresh one is fetched. */
  async function send(what) {
    if (ui.busy) return false
    ui.busy = what.busy
    ui.error = ''
    render(true)
    try {
      const res = await api.plugin.request(what.method, what.data, what.options)
      if (res?.snapshot) setSnapshot(res.snapshot)
      else void reload()
      showToast(res?.message || what.done)
      return true
    } catch (err) {
      reportError(what.source, err)
      ui.error = `${what.failed}: ${err?.message || err}`
      showToast(ui.error, true)
      return false
    } finally {
      ui.busy = ''
      render(true)
    }
  }

  const sendMode = (mode) =>
    send({ busy: 'mode', source: 'panel:driver-mode', method: 'driver.setMode', data: { mode }, done: `Driver mode: ${mode}`, failed: 'Could not change the mode' })

  /** Ask first. Focus goes to Cancel, so a held Enter does not confirm. */
  function ask(confirm) {
    gate.reset()
    ui.confirm = confirm
    ui.error = ''
    gate.press(confirm.kind)
    render(true)
    focusOn('cancel-confirm')
  }

  async function setMode(mode) {
    if (ui.busy || !view() || view().mode === mode) return
    if (mode === 'act') {
      ask({ kind: 'act', projects: [...view().actProjects] })
      return
    }
    closeConfirm()
    await sendMode(mode)
    focusOn(`mode-${mode}`)
  }

  /** `sha256` is the hash on the button that was pressed: the file as the owner saw it. */
  function askApprove(sha256) {
    if (ui.busy) return
    const gates = view()?.gates
    if (!canApproveRules(gates) || gates.sha256 !== sha256) refuse('panel:driver-approve', FILE_CHANGED)
    else ask({ kind: 'approve', sha256 })
  }

  async function confirmAct(asked) {
    const current = view()?.actProjects || []
    if (current.join('\n') !== asked.projects.join('\n')) {
      refuse('panel:driver-mode', PROJECTS_CHANGED)
      return
    }
    closeConfirm()
    await sendMode('act')
    focusOn('mode-act')
  }

  async function confirmApprove(asked) {
    const gates = view()?.gates
    if (!canApproveRules(gates) || gates.sha256 !== asked.sha256) {
      refuse('panel:driver-approve', FILE_CHANGED)
      return
    }
    closeConfirm()
    const ok = await send({
      busy: 'approve',
      source: 'panel:driver-approve',
      method: 'driver.approvePolicy',
      data: { sha256: asked.sha256 },
      done: 'Project rules approved',
      failed: 'The rules were not approved'
    })
    // What is on screen may be out of date: the worker refuses a file that changed.
    if (!ok) void reload()
  }

  async function confirm() {
    const asked = ui.confirm
    if (!asked || ui.busy) return
    const pressed = gate.press(asked.kind)
    if (pressed === 'too-soon') return
    if (pressed === 'armed') {
      showToast('That was a while ago. Read it again, then press the button once more.', true)
      return
    }
    if (asked.kind === 'act') await confirmAct(asked)
    else await confirmApprove(asked)
  }

  function cancelConfirm() {
    const back = ui.confirm?.kind === 'approve' ? 'approve-rules' : 'mode-act'
    closeConfirm()
    render(true)
    focusOn(back)
  }

  function editCriteria(key) {
    const s = session(key)
    if (!s || ui.busy) return
    if (ui.editor?.key === key) {
      cancelCriteria()
      return
    }
    ui.editor = { key, kinds: EDITABLE_CRITERIA.filter((kind) => s.criteria.some((c) => c.kind === kind)) }
    render(true)
    focusOn(`criterion-${EDITABLE_CRITERIA[0]}`)
  }

  /** A tick is kept in the state, so a re-render does not lose it. */
  function tick(kind, checked) {
    if (!ui.editor || !EDITABLE_CRITERIA.includes(kind)) return
    const kinds = EDITABLE_CRITERIA.filter((k) => (k === kind ? checked : ui.editor.kinds.includes(k)))
    ui.editor = { ...ui.editor, kinds }
  }

  function cancelCriteria() {
    const key = ui.editor?.key
    ui.editor = null
    render(true)
    focusOn(`edit:${key}`)
  }

  async function saveCriteria() {
    if (!ui.editor || ui.busy) return
    const { key, kinds } = ui.editor
    if (kinds.length === 0) {
      showToast('Tick at least one criterion.', true)
      return
    }
    const ok = await send({
      busy: 'criteria',
      source: 'panel:driver-criteria',
      method: 'driver.setCriteria',
      data: { key, criteria: [...kinds] },
      done: 'Completion criteria saved',
      failed: 'Could not save the criteria'
    })
    // After a failure the editor stays open with what was ticked.
    if (ok) cancelCriteria()
  }

  async function handle(action, data = {}) {
    if (action === 'set-mode') await setMode(data.mode)
    else if (action === 'approve-rules') askApprove(data.sha256)
    else if (action === 'confirm') await confirm()
    else if (action === 'cancel-confirm') cancelConfirm()
    else if (action === 'edit-criteria') editCriteria(data.key)
    else if (action === 'save-criteria') await saveCriteria()
    else if (action === 'cancel-criteria') cancelCriteria()
    else if (action === 'accept') {
      await send({ busy: 'accept', source: 'panel:driver-accept', method: 'driver.accept', data: { key: data.key }, done: 'Work accepted', failed: 'Could not record that you accept the work' })
    } else if (action === 'pass-now') {
      await send({ busy: 'pass', source: 'panel:driver-pass', method: 'driver.passNow', data: {}, options: { timeoutMs: PASS_TIMEOUT_MS }, done: 'Pass finished', failed: 'The pass did not finish' })
      focusOn('pass-now')
    }
  }

  /** After each new snapshot: an editor for work that is gone is closed, and so is a question about rules that cannot be approved now. */
  function onSnapshot() {
    if (ui.editor && !session(ui.editor.key)) ui.editor = null
    if (ui.confirm?.kind === 'approve' && !canApproveRules(view()?.gates)) closeConfirm()
  }

  function init(doc) {
    doc.addEventListener('click', (ev) => {
      const button = ev.target.closest?.('button[data-driver-action]')
      if (button) void handle(button.dataset.driverAction, { ...button.dataset })
    })
    doc.addEventListener('change', (ev) => {
      const kind = ev.target.dataset?.driverCriterion
      if (kind) tick(kind, Boolean(ev.target.checked))
    })
    // `toggle` does not bubble, so it is caught on the way down.
    doc.addEventListener(
      'toggle',
      (ev) => {
        if (ev.target?.dataset?.driverDetails === 'states') ui.statesOpen = Boolean(ev.target.open)
      },
      true
    )
  }

  return { ui, init, handle, tick, onSnapshot, captureFocus, restoreFocus: focusOn }
}
