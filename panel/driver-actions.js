// The Driver tab's buttons: what each sends to the worker, and the tab's own state. The HTML is built
// in driver-tab.js; app.js creates one controller.
import { createConfirmGate } from './confirm.js'
import { canApproveRules, EDITABLE_CRITERIA, filePathProblem } from './driver-tab.js'
import { reportError } from './report-error.js'

/** Long enough to read the question and the commands; after it, Confirm has to be pressed twice. */
const CONFIRM_READ_MS = 120_000
const PASS_TIMEOUT_MS = 120_000
const FILE_CHANGED = 'The project rules file changed. Nothing was approved: read the rules again.'
const PROJECTS_CHANGED = 'The projects the driver may act in changed. The mode was not switched: press Act again.'
const MERGE_CHANGED = 'That work changed. The merge was not acknowledged: look at the row again.'
const HOLD_CHANGED = 'That work changed. The hold was not cleared: look at the row again.'

/** The work a button was drawn for, from its `data-*` values; what it does not carry is left out. */
function boundWork({ key, workKey, workRev }) {
  return {
    key,
    ...(workKey === undefined ? {} : { workKey }),
    ...(workRev === undefined ? {} : { workRev: Number(workRev) })
  }
}

const sameWork = (row, bound) => Boolean(row) && row.workKey === bound.workKey && row.workRev === bound.workRev

/**
 * `deps`: `api` (the Orca panel API), `getSnapshot`/`setSnapshot`, `render(force)` (app.js's
 * renderAll), `reload()` (fetch a fresh snapshot), `showToast(msg, isError)`; `root()`,
 * `getActiveElement()` and `hasFocus()` to keep keyboard focus; `now` for tests.
 */
export function createDriverController(deps) {
  const { api, getSnapshot, setSnapshot, render, reload, showToast, root, getActiveElement, hasFocus, now } = deps
  /** See DriverTabUi in driver-tab.d.ts. */
  const ui = { busy: '', error: '', rowError: null, editor: null, confirm: null, statesOpen: false }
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
    ui.rowError = null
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

  /**
   * An owner action on one session's work. A refusal is shown at its row on a fresh view, and an
   * editor opened on work that has changed since is closed.
   */
  async function ownerRequest(key, what) {
    if (ui.busy) return false
    if (await send(what)) return true
    ui.rowError = { key, text: ui.error }
    await reload()
    if (ui.editor?.key === key && !sameWork(session(key), ui.editor)) ui.editor = null
    render(true)
    return false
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
    else if (asked.kind === 'clear-hold') await confirmClearHold(asked)
    else if (asked.kind === 'acknowledge-merge') await confirmMerge(asked)
    else await confirmApprove(asked)
  }

  function cancelConfirm() {
    const asked = ui.confirm
    const backs = { approve: 'approve-rules', act: 'mode-act', 'clear-hold': `clear-${asked?.hold}:${asked?.key}`, 'acknowledge-merge': `merge:${asked?.key}:${asked?.workKey}:${asked?.pr}` }
    closeConfirm()
    render(true)
    focusOn(backs[asked?.kind])
  }

  const rowOf = (key) => [...(view()?.sessions || []), ...(view()?.escalations || [])].find((s) => s.key === key)

  /** The row the owner looked at still has this hold on the same work. */
  function holdStands(asked) {
    const row = rowOf(asked.key)
    return sameWork(row, asked) && Boolean(row.holds?.includes(asked.hold))
  }

  function askClearHold(data) {
    if (ui.busy) return
    const asked = { kind: 'clear-hold', ...boundWork(data), hold: data.hold }
    if (holdStands(asked)) ask(asked)
    else refuse('panel:driver-clear-hold', HOLD_CHANGED)
  }

  async function confirmClearHold(asked) {
    if (!holdStands(asked)) {
      refuse('panel:driver-clear-hold', HOLD_CHANGED)
      return
    }
    closeConfirm()
    const { kind: _kind, ...request } = asked
    await ownerRequest(asked.key, {
      busy: 'clear-hold',
      source: 'panel:driver-clear-hold',
      method: 'driver.clearHold',
      data: request,
      done: 'Hold cleared',
      failed: 'The hold was not cleared'
    })
  }

  /** The merge the owner looked at still waits: the same pull request, at the same commit, for no check that was not shown. */
  const mergeStands = (asked) =>
    Boolean(rowOf(asked.key)?.openMerges?.some((m) => m.workKey === asked.workKey && m.pr === asked.pr && m.tip === asked.tip && m.unverified.every((kind) => asked.unverified.includes(kind))))

  function askMerge(data) {
    if (ui.busy) return
    const asked = { kind: 'acknowledge-merge', ...boundWork(data), tip: data.tip, pr: Number(data.pr), unverified: (data.unverified || '').split(',').filter(Boolean) }
    if (mergeStands(asked)) ask(asked)
    else refuse('panel:driver-acknowledge', MERGE_CHANGED)
  }

  async function confirmMerge(asked) {
    if (!mergeStands(asked)) {
      refuse('panel:driver-acknowledge', MERGE_CHANGED)
      return
    }
    closeConfirm()
    const { kind: _kind, ...request } = asked
    await ownerRequest(asked.key, {
      busy: 'acknowledge',
      source: 'panel:driver-acknowledge',
      method: 'driver.acknowledgeMerge',
      data: request,
      done: 'Merge acknowledged',
      failed: 'The merge was not acknowledged'
    })
  }

  /** The editor keeps the work it was opened on: saving names that, so a changed work is refused. */
  function editCriteria(data) {
    const s = session(data.key)
    if (!s || ui.busy) return
    if (ui.editor?.key === data.key) {
      cancelCriteria()
      return
    }
    const kinds = EDITABLE_CRITERIA.filter((kind) => s.criteria.some((c) => c.kind === kind))
    const pathsUnknown = s.files === undefined && kinds.includes('file-exists')
    ui.editor = { ...boundWork(data), kinds, files: [...(s.files || [])], draft: '', problem: '', pathsUnknown }
    ui.rowError = null
    render(true)
    focusOn(`criterion-${EDITABLE_CRITERIA[0]}`)
  }

  const edit = (change) => {
    ui.editor = { ...ui.editor, ...change }
  }

  /** A tick is kept in the state, so a re-render does not lose it; the list of files comes and goes with its tick. */
  function tick(kind, checked) {
    if (!ui.editor || !EDITABLE_CRITERIA.includes(kind)) return
    edit({ kinds: EDITABLE_CRITERIA.filter((k) => (k === kind ? checked : ui.editor.kinds.includes(k))), problem: '' })
    if (kind === 'file-exists') render(true)
  }

  function typePath(text) {
    if (ui.editor) edit({ draft: text })
  }

  /** The files with the typed path added; `problem` says why it was not. */
  function withDraft() {
    const { files, draft } = ui.editor
    const path = draft.trim()
    const problem = filePathProblem(path) || (files.includes(path) ? 'That file is already listed.' : '')
    return problem ? { problem } : { files: [...files, path], draft: '', problem: '' }
  }

  function addFile() {
    if (!ui.editor || ui.busy) return
    edit(withDraft())
    render(true)
    focusOn('file-draft')
  }

  function removeFile(index) {
    if (!ui.editor || ui.busy) return
    edit({ files: ui.editor.files.filter((_, i) => i !== Number(index)), problem: '' })
    render(true)
    focusOn('file-draft')
  }

  function cancelCriteria() {
    const key = ui.editor?.key
    ui.editor = null
    render(true)
    focusOn(`edit:${key}`)
  }

  function showProblem(problem) {
    edit({ problem })
    render(true)
  }

  /** The files to send, with a path still in the box taken in; null when the editor cannot be saved yet. */
  function filesToSave() {
    if (ui.editor.draft.trim()) {
      const added = withDraft()
      if (added.problem) {
        showProblem(added.problem)
        return null
      }
      edit(added)
    }
    if (ui.editor.files.length > 0) return [...ui.editor.files]
    showProblem('Add at least one file path, or untick the file criterion.')
    return null
  }

  async function saveCriteria() {
    if (!ui.editor || ui.busy) return
    const { key, kinds } = ui.editor
    if (kinds.length === 0) {
      showToast('Tick at least one criterion.', true)
      return
    }
    const files = kinds.includes('file-exists') ? filesToSave() : undefined
    if (files === null) return
    const { workKey, workRev } = ui.editor
    const ok = await ownerRequest(key, {
      busy: 'criteria',
      source: 'panel:driver-criteria',
      method: 'driver.setCriteria',
      data: { key, ...(workKey === undefined ? {} : { workKey }), ...(workRev === undefined ? {} : { workRev }), criteria: [...kinds], ...(files ? { files } : {}) },
      done: 'Completion criteria saved',
      failed: 'Could not save the criteria'
    })
    // After a failure the editor stays open with what was entered, unless the work changed.
    if (ok) cancelCriteria()
  }

  async function accept(data) {
    await ownerRequest(data.key, {
      busy: 'accept',
      source: 'panel:driver-accept',
      method: 'driver.accept',
      data: { ...boundWork(data), ...(data.tip === undefined ? {} : { tip: data.tip }) },
      done: 'Work accepted',
      failed: 'Could not record that you accept the work'
    })
  }

  async function handle(action, data = {}) {
    if (action === 'set-mode') await setMode(data.mode)
    else if (action === 'approve-rules') askApprove(data.sha256)
    else if (action === 'confirm') await confirm()
    else if (action === 'cancel-confirm') cancelConfirm()
    else if (action === 'edit-criteria') editCriteria(data)
    else if (action === 'add-file') addFile()
    else if (action === 'remove-file') removeFile(data.index)
    else if (action === 'save-criteria') await saveCriteria()
    else if (action === 'cancel-criteria') cancelCriteria()
    else if (action === 'clear-hold') askClearHold(data)
    else if (action === 'acknowledge-merge') askMerge(data)
    else if (action === 'accept') {
      await accept(data)
    } else if (action === 'pass-now') {
      await send({ busy: 'pass', source: 'panel:driver-pass', method: 'driver.passNow', data: {}, options: { timeoutMs: PASS_TIMEOUT_MS }, done: 'Pass finished', failed: 'The pass did not finish' })
      focusOn('pass-now')
    }
  }

  /** After each new snapshot: an editor for work that is gone is closed, and so is a question about something that no longer stands. */
  function onSnapshot() {
    if (ui.editor && !session(ui.editor.key)) ui.editor = null
    if (ui.confirm?.kind === 'approve' && !canApproveRules(view()?.gates)) closeConfirm()
    if (ui.confirm?.kind === 'clear-hold' && !holdStands(ui.confirm)) closeConfirm()
    if (ui.confirm?.kind === 'acknowledge-merge' && !mergeStands(ui.confirm)) closeConfirm()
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
    doc.addEventListener('input', (ev) => {
      if (ev.target.dataset?.driverFileDraft !== undefined) typePath(ev.target.value)
    })
    doc.addEventListener('keydown', (ev) => {
      if (ev.key !== 'Enter' || ev.repeat || ev.target.dataset?.driverFileDraft === undefined) return
      ev.preventDefault()
      typePath(ev.target.value)
      addFile()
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

  return { ui, init, handle, tick, typePath, onSnapshot, captureFocus, restoreFocus: focusOn }
}
