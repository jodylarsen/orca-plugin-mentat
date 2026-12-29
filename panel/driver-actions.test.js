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

function harness({ fail, onReload } = {}) {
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
      onReload?.(h)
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
  assert.deepEqual(h.controller.ui.editor.kinds, ['committed', 'file-exists'])
  h.controller.tick('pushed', true)
  h.controller.tick('file-exists', false)
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [['driver.setCriteria', { key: 'k1', criteria: ['committed', 'pushed'] }]])
  assert.equal(h.controller.ui.editor, null)
})

test('driver actions: an empty list is not saved, a failure keeps the editor open and is shown', async () => {
  const h = harness({ fail: 'no such work' })
  await h.press('edit-criteria', { key: 'k1' })
  h.controller.tick('committed', false)
  h.controller.tick('file-exists', false)
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [])
  h.controller.tick('pushed', true)
  await h.press('save-criteria')
  assert.deepEqual(h.controller.ui.editor.kinds, ['pushed'])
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

const bound = (over = {}) => ({ key: 'k1', workKey: 'w#fix', workRev: 3, tip: 'abc', criteria: [{ kind: 'committed' }], holds: ['uncertain'], ...over })
const shown = { key: 'k1', workKey: 'w#fix', workRev: '3', tip: 'abc' }

test('driver actions: owner actions send the work that was on screen, not the newest', async () => {
  const h = harness()
  h.driver = driverView({ sessions: [bound({ workKey: 'w#other', workRev: 9, tip: 'def' })] })
  await h.press('accept', shown)
  await h.press('edit-criteria', { key: 'k1', workKey: 'w#fix', workRev: '3' })
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [
    ['driver.accept', { key: 'k1', workKey: 'w#fix', workRev: 3, tip: 'abc' }],
    ['driver.setCriteria', { key: 'k1', workKey: 'w#fix', workRev: 3, criteria: ['committed'] }]
  ])
})

test('driver actions: a refusal because the work changed closes the editor and is shown at the row', async () => {
  const h = harness({ fail: 'The work changed.', onReload: (x) => (x.driver = driverView({ sessions: [bound({ workRev: 4 })] })) })
  h.driver = driverView({ sessions: [bound()] })
  await h.press('edit-criteria', { key: 'k1', workKey: 'w#fix', workRev: '3' })
  await h.press('save-criteria')
  assert.equal(h.controller.ui.editor, null)
  assert.equal(h.reloads, 1)
  assert.equal(h.controller.ui.rowError.key, 'k1')
  assert.match(h.controller.ui.rowError.text, /The work changed\./)
  await h.press('accept', shown)
  assert.match(h.controller.ui.rowError.text, /accept this work|accept the work/)
  assert.equal(h.reloads, 2)
})

test('driver actions: file paths are checked as they are added, removed and saved', async () => {
  const h = harness()
  h.driver = driverView({ sessions: [bound({ criteria: [{ kind: 'file-exists' }], files: ['a.md'] })] })
  await h.press('edit-criteria', { key: 'k1' })
  assert.deepEqual(h.controller.ui.editor.files, ['a.md'])
  h.controller.typePath('../secret')
  await h.press('add-file')
  assert.match(h.controller.ui.editor.problem, /relative to the worktree/)
  assert.equal(h.controller.ui.editor.draft, '../secret')
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [], 'a bad path left in the box is not saved over')
  h.controller.typePath('a.md')
  await h.press('add-file')
  assert.match(h.controller.ui.editor.problem, /already listed/)
  h.controller.typePath(' docs/b.md ')
  await h.press('add-file')
  assert.deepEqual([h.controller.ui.editor.files, h.controller.ui.editor.draft, h.controller.ui.editor.problem], [['a.md', 'docs/b.md'], '', ''])
  await h.press('remove-file', { index: '0' })
  await h.press('remove-file', { index: '0' })
  await h.press('save-criteria')
  assert.match(h.controller.ui.editor.problem, /at least one file/)
  assert.deepEqual(h.sent, [])
  h.controller.typePath('typed.md')
  await h.press('save-criteria')
  assert.deepEqual(h.sent, [['driver.setCriteria', { key: 'k1', criteria: ['file-exists'], files: ['typed.md'] }]])
})

test('driver actions: the editor says when the paths a work item names are not known', async () => {
  const h = harness()
  await h.press('edit-criteria', { key: 'k1' })
  assert.equal(h.controller.ui.editor.pathsUnknown, true)
})

test('driver actions: a hold is cleared only after a confirmation', async () => {
  const h = harness()
  h.driver = driverView({ sessions: [bound()] })
  const press = { ...shown, hold: 'uncertain' }
  await h.press('clear-hold', press)
  assert.deepEqual(h.sent, [])
  await h.press('cancel-confirm')
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [])
  await h.press('clear-hold', press)
  await h.press('confirm')
  assert.deepEqual(h.sent, [], 'a double-click does not confirm')
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [['driver.clearHold', { key: 'k1', workKey: 'w#fix', workRev: 3, hold: 'uncertain' }]])
  assert.equal(h.controller.ui.confirm, null)
})

test('driver actions: a hold or work that changed while the question was open is not cleared', async () => {
  const h = harness()
  h.driver = driverView({ sessions: [bound()] })
  await h.press('clear-hold', { ...shown, hold: 'cap' })
  assert.equal(h.controller.ui.confirm, null, 'no such hold')
  await h.press('clear-hold', { ...shown, hold: 'uncertain' })
  h.driver = driverView({ sessions: [bound({ workRev: 4 })] })
  h.controller.onSnapshot()
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [])
  assert.equal(h.controller.ui.confirm, null)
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

const merge = { workKey: 'w#old', workRev: 2, tip: 'def', branch: 'old', pr: 7, unverified: ['ci-green'] }
const mergePress = { key: 'k1', workKey: 'w#old', workRev: '2', tip: 'def', pr: '7', unverified: 'ci-green' }

test('driver actions: a merge is acknowledged after a confirmation, for the work of that merge', async () => {
  const h = harness()
  h.driver = driverView({ sessions: [], escalations: [bound({ openMerges: [merge] })] })
  await h.press('acknowledge-merge', mergePress)
  await h.press('confirm')
  assert.deepEqual(h.sent, [], 'a double-click does not confirm')
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [['driver.acknowledgeMerge', { key: 'k1', workKey: 'w#old', workRev: 2, tip: 'def', pr: 7, unverified: ['ci-green'] }]])
  assert.equal(h.controller.ui.confirm, null)
})

test('driver actions: a merge that changed while the question was open is not acknowledged', async () => {
  const h = harness()
  h.driver = driverView({ sessions: [bound({ openMerges: [merge] })] })
  await h.press('acknowledge-merge', { ...mergePress, tip: 'old' })
  assert.equal(h.controller.ui.confirm, null)
  assert.match(h.controller.ui.error, /was not acknowledged/)
  await h.press('acknowledge-merge', mergePress)
  h.driver = driverView({ sessions: [bound({ openMerges: [{ ...merge, workRev: 3, unverified: ['ci-green', 'gates-pass'] }] })] })
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent, [])
  await h.press('acknowledge-merge', { ...mergePress, workRev: '3', unverified: 'ci-green,gates-pass' })
  h.driver = driverView()
  h.controller.onSnapshot()
  assert.equal(h.controller.ui.confirm, null)
})

test('driver actions: a merge that lacks less than was shown is acknowledged', async () => {
  const h = harness()
  const two = { ...merge, unverified: ['gates-pass', 'ci-green'] }
  h.driver = driverView({ sessions: [bound({ openMerges: [two] })] })
  await h.press('acknowledge-merge', { ...mergePress, unverified: 'gates-pass,ci-green' })
  h.driver = driverView({ sessions: [bound({ openMerges: [{ ...two, workRev: 3, unverified: ['ci-green'] }] })] })
  h.controller.onSnapshot()
  h.now += CONFIRM_GAP_MS
  await h.press('confirm')
  assert.deepEqual(h.sent.map(([, data]) => data.unverified), [['gates-pass', 'ci-green']])
})
