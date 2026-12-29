import test from 'node:test'
import assert from 'node:assert/strict'
import { createDriverController } from './driver-actions.js'
import { sanitizeUiState } from './logic.js'

const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)
const CONFIRM_GAP_MS = 1000

const driverView = (over = {}) => ({
  mode: 'observe', actProjects: ['example'], escalations: [],
  sessions: [{ key: 'k1', criteria: [{ kind: 'committed' }, { kind: 'file-exists' }] }],
  gates: { found: true, approved: false, problems: [], sha256: SHA_A, projects: [] }, ...over
})

function harness({ fail } = {}) {
  const h = { now: 0, driver: driverView(), sent: [], toasts: [], reloads: 0 }
  h.controller = createDriverController({
    api: {
      plugin: {
        request: async (method, data) => {
          h.sent.push([method, data])
          if (fail) throw new Error(fail)
          return { snapshot: { driver: h.driver } }
        }
      }
    },
    getSnapshot: () => ({ driver: h.driver }),
    setSnapshot: (snap) => {
      h.driver = snap.driver
    },
    render: () => {},
    reload: async () => {
      h.reloads++
    },
    showToast: (msg, isError) => h.toasts.push([msg, Boolean(isError)]),
    now: () => h.now
  })
  h.press = (action, data) => h.controller.handle(action, data)
  return h
}

test('driver actions: approving sends exactly the hash that was shown, after a confirmation', async () => {
  const h = harness()
  await h.press('approve-rules', { sha256: SHA_A })
  assert.deepEqual(h.sent, [])
  await h.press('confirm')
  assert.deepEqual(h.sent, [], 'a double-click does not confirm')
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [['driver.approvePolicy', { sha256: SHA_A }]])
  assert.equal(h.controller.ui.confirm, null)
})

test('driver actions: approving sends nothing when the file changed before the press or before the confirmation', async () => {
  const h = harness()
  await h.press('approve-rules', { sha256: SHA_B })
  assert.equal(h.controller.ui.confirm, null)
  await h.press('approve-rules', { sha256: SHA_A })
  h.driver = driverView({ gates: { ...h.driver.gates, sha256: SHA_B } })
  h.controller.onSnapshot()
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [])
  assert.equal(h.controller.ui.confirm, null)
  assert.match(h.controller.ui.error, /file changed/)
  await h.press('confirm')
  assert.deepEqual(h.sent, [])
})

test('driver actions: Act needs a confirmation for the projects it named; Off and Observe do not', async () => {
  const h = harness()
  await h.press('set-mode', { mode: 'off' })
  assert.deepEqual(h.sent, [['driver.setMode', { mode: 'off' }]])
  await h.press('set-mode', { mode: 'act' })
  assert.deepEqual(h.controller.ui.confirm, { kind: 'act', projects: ['example'] })
  h.driver = driverView({ actProjects: ['example', 'other'] })
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.equal(h.sent.length, 1)
  await h.press('set-mode', { mode: 'act' })
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent[1], ['driver.setMode', { mode: 'act' }])
})

test('driver actions: cancel, and a confirmation left too long, send nothing', async () => {
  const h = harness()
  await h.press('set-mode', { mode: 'act' })
  await h.press('cancel-confirm')
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  await h.press('set-mode', { mode: 'act' })
  h.now += 10 * 60_000
  await h.press('confirm')
  assert.deepEqual(h.sent, [])
})

test('driver actions: the criteria editor starts from the current criteria and saves the ticked kinds', async () => {
  const h = harness()
  await h.press('edit-criteria', { key: 'k1' })
  assert.deepEqual(h.controller.ui.editor, { key: 'k1', kinds: ['committed'] })
  h.controller.tick('pushed', true)
  h.controller.tick('file-exists', true)
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [['driver.setCriteria', { key: 'k1', criteria: ['committed', 'pushed'] }]])
  assert.equal(h.controller.ui.editor, null)
})

test('driver actions: an empty list is not saved, a failure keeps the editor open and is shown', async () => {
  const h = harness({ fail: 'no such work' })
  await h.press('edit-criteria', { key: 'k1' })
  h.controller.tick('committed', false)
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [])
  h.controller.tick('pushed', true)
  await h.press('save-criteria')
  assert.deepEqual(h.controller.ui.editor, { key: 'k1', kinds: ['pushed'] })
  assert.match(h.controller.ui.error, /no such work/)
  assert.equal(h.controller.ui.busy, '')
  // The work is gone: the editor closes.
  h.driver = driverView({ sessions: [] })
  h.controller.onSnapshot()
  assert.equal(h.controller.ui.editor, null)
})

test('driver actions: accept and pass now', async () => {
  const h = harness()
  await h.press('accept', { key: 'k1' })
  await h.press('pass-now')
  assert.deepEqual(h.sent, [['driver.accept', { key: 'k1' }], ['driver.passNow', {}]])
})

test('driver actions: focus is remembered by name only while the frame has it', () => {
  const el = { dataset: { driverFocus: 'pass-now' }, focused: 0, focus: () => el.focused++ }
  let inFrame = true
  const c = createDriverController({ root: () => ({ querySelectorAll: () => [el] }), getActiveElement: () => el, hasFocus: () => inFrame })
  assert.equal(c.captureFocus(), 'pass-now')
  c.restoreFocus('pass-now')
  assert.equal(el.focused, 1)
  inFrame = false
  assert.equal(c.captureFocus(), '')
})

test('driver actions: the Driver tab is remembered across panel loads', () => {
  assert.deepEqual(sanitizeUiState({ activeTab: 'driver' }), { activeTab: 'driver' })
})
