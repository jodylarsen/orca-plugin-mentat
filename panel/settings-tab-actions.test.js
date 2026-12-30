import test from 'node:test'
import assert from 'node:assert/strict'
import { createSettingsController } from './settings-tab-actions.js'

const GAP_MS = 1000
const plain = { key: 'refreshSeconds', title: 'Panel refresh', description: '', type: 'integer', default: 15, value: null, isStored: false, valid: true, control: { kind: 'number' }, guard: null }
const guarded = { key: 'driverMode', title: 'Session driver: mode', description: '', type: 'string', default: 'observe', value: 'observe', isStored: true, valid: true, control: { kind: 'select', options: ['off', 'observe', 'act'] }, guard: 'This changes what the driver may do.' }
const viewOf = (rows) => ({ ok: true, view: { groups: [{ id: 'g', title: 'G', about: '', rows }], problems: [] } })

function harness({ answer = { ok: true }, fail, view } = {}) {
  const h = { now: 0, sent: [], toasts: [], renders: 0 }
  h.view = view ?? viewOf([plain, guarded])
  h.controller = createSettingsController({
    api: {
      plugin: {
        request: async (method, data) => {
          h.sent.push([method, data])
          if (fail) throw new Error(fail)
          if (method === 'settings.view') return h.view
          return { answer, view: h.view }
        }
      }
    },
    render: () => {
      h.renders++
    },
    showToast: (msg, isError) => h.toasts.push([msg, Boolean(isError)]),
    now: () => h.now,
    doc: null
  })
  return h
}

test('settings actions: load shows the worker\'s view, and an error answer shows the error', async () => {
  const h = harness()
  await h.controller.load()
  assert.equal(h.controller.ui.view.groups[0].rows.length, 2)
  const bad = harness({ view: { ok: false, error: 'cannot read' } })
  await bad.controller.load()
  assert.equal(bad.controller.ui.loadError, 'cannot read')
})

test('settings actions: an unguarded Save sends the key and the one value, then clears the draft', async () => {
  const h = harness()
  await h.controller.load()
  h.controller.edit('refreshSeconds', '30')
  await h.controller.save('refreshSeconds')
  assert.deepEqual(h.sent.at(-1), ['settings.save', { key: 'refreshSeconds', value: 30 }])
  assert.deepEqual(h.controller.ui.drafts, {})
  assert.deepEqual(h.toasts.at(-1), ['Panel refresh saved', false])
})

test('settings actions: a guarded Save sends nothing until the second press, and ignores a double click', async () => {
  const h = harness()
  await h.controller.load()
  h.controller.edit('driverMode', 'act')
  await h.controller.save('driverMode')
  assert.equal(h.controller.ui.armed, 'driverMode')
  await h.controller.save('driverMode')
  assert.equal(h.sent.filter(([m]) => m === 'settings.save').length, 0, 'too soon')
  h.now += GAP_MS
  await h.controller.save('driverMode')
  assert.deepEqual(h.sent.at(-1), ['settings.save', { key: 'driverMode', value: 'act' }])
  assert.equal(h.controller.ui.armed, '')
})

test('settings actions: an edit disarms a waiting Save, so the second press does not send the new value unseen', async () => {
  const h = harness()
  await h.controller.load()
  h.controller.edit('driverMode', 'act')
  await h.controller.save('driverMode')
  h.controller.edit('driverMode', 'off')
  assert.equal(h.controller.ui.armed, '')
  h.now += GAP_MS
  await h.controller.save('driverMode')
  assert.equal(h.sent.filter(([m]) => m === 'settings.save').length, 0)
})

test('settings actions: a refused value keeps the draft and says why', async () => {
  const h = harness({ answer: { ok: false, error: 'refreshSeconds must be at least 5.' } })
  await h.controller.load()
  h.controller.edit('refreshSeconds', '2')
  await h.controller.save('refreshSeconds')
  assert.deepEqual(h.controller.ui.drafts, { refreshSeconds: '2' })
  assert.deepEqual(h.toasts.at(-1), ['Panel refresh was not saved: refreshSeconds must be at least 5.', true])
})

test('settings actions: a value stored but not in force is shown as a problem, not as saved', async () => {
  const h = harness({ answer: { ok: true, note: 'Stored, but not in force: Mentat uses 15.' } })
  await h.controller.load()
  h.controller.edit('refreshSeconds', '30')
  await h.controller.save('refreshSeconds')
  assert.deepEqual(h.toasts.at(-1), ['Panel refresh: Stored, but not in force: Mentat uses 15.', true])
})

test('settings actions: text that is not a whole number is not sent', async () => {
  const h = harness()
  await h.controller.load()
  h.controller.edit('refreshSeconds', '3.5')
  await h.controller.save('refreshSeconds')
  assert.equal(h.sent.filter(([m]) => m === 'settings.save').length, 0)
  assert.deepEqual(h.toasts.at(-1), ['Panel refresh: Enter a whole number.', true])
})

test('settings actions: a failed request keeps the draft and reports it', async () => {
  const failing = harness({ fail: 'offline' })
  failing.controller.ui.view = failing.view.view
  failing.controller.edit('refreshSeconds', '30')
  await failing.controller.save('refreshSeconds')
  assert.deepEqual(failing.controller.ui.drafts, { refreshSeconds: '30' })
  assert.equal(failing.toasts.at(-1)[1], true)
  assert.equal(failing.controller.ui.busy, '')
})

test('settings actions: a key the view does not have is never sent, and Discard drops an edit', async () => {
  const h = harness()
  await h.controller.load()
  h.controller.edit('nothing', 'x')
  await h.controller.save('nothing')
  assert.deepEqual(h.controller.ui.drafts, {})
  assert.equal(h.sent.filter(([m]) => m === 'settings.save').length, 0)
  h.controller.edit('refreshSeconds', '30')
  h.controller.discard('refreshSeconds')
  assert.deepEqual(h.controller.ui.drafts, {})
})

test('settings actions: a stored value that breaks the rules is repaired by saving the default the form shows', async () => {
  const broken = { ...plain, value: null, isStored: true, valid: false }
  const h = harness({ view: viewOf([broken]) })
  await h.controller.load()
  h.controller.edit('refreshSeconds', '15')
  assert.deepEqual(h.controller.ui.drafts, { refreshSeconds: '15' }, 'an edit that equals the default stays')
  await h.controller.save('refreshSeconds')
  assert.deepEqual(h.sent.at(-1), ['settings.save', { key: 'refreshSeconds', value: 15 }])
})

test('settings actions: a read that was asked before a save was answered does not replace the saved view', async () => {
  const stale = viewOf([{ ...plain, value: 15 }])
  const saved = viewOf([{ ...plain, value: 30, isStored: true }])
  let releaseRead
  const api = {
    plugin: {
      request: async (method) => {
        if (method === 'settings.view') return new Promise((resolve) => { releaseRead = () => resolve(stale) })
        return { answer: { ok: true }, view: saved }
      }
    }
  }
  const controller = createSettingsController({ api, render: () => {}, showToast: () => {}, now: () => 0, doc: null })
  controller.ui.view = stale.view
  const reading = controller.load()
  controller.edit('refreshSeconds', '30')
  await controller.save('refreshSeconds')
  releaseRead()
  await reading
  assert.equal(controller.ui.view.groups[0].rows[0].value, 30)
})

test('settings actions: a save whose view cannot be read again says so, and reads the settings again', async () => {
  const h = harness({ answer: { ok: true } })
  const failing = createSettingsController({
    api: { plugin: { request: async (method) => (method === 'settings.view' ? h.view : { answer: { ok: true }, view: { ok: false, error: 'cannot read' } }) } },
    render: () => {},
    showToast: (msg, isError) => h.toasts.push([msg, Boolean(isError)]),
    now: () => 0,
    doc: null
  })
  failing.ui.view = h.view.view
  failing.edit('refreshSeconds', '30')
  await failing.save('refreshSeconds')
  assert.match(h.toasts.at(-1)[0], /saved, but the settings could not be read again: cannot read/)
  assert.equal(h.toasts.at(-1)[1], true)
  assert.equal(failing.ui.loadError, '')
})

/** Just enough of a page for refreshRow: rows found by `data-setting`, each with the parts the tab draws. */
function fakePage(keys) {
  const rows = keys.map((key) => {
    const parts = {
      '[data-setting-action="save"]': { disabled: true, textContent: 'Press again to save', classList: { remove() {} } },
      '[data-setting-action="discard"]': { disabled: true },
      '[data-setting-part="guard"]': { remove() { rows.guardRemoved.push(key) } },
      '[data-setting-part="toggle-label"]': { textContent: 'Off' }
    }
    return { dataset: { setting: key }, parts, querySelector: (selector) => parts[selector] ?? null }
  })
  rows.guardRemoved = []
  return { rows, querySelectorAll: () => rows }
}

test('settings actions: an edit brings the row up to date, the toggle text with it, and the row whose second press it cancelled', async () => {
  const toggle = { ...plain, key: 'clockEnabled', type: 'boolean', default: false, control: { kind: 'toggle' } }
  const page = fakePage(['driverMode', 'clockEnabled'])
  const h = harness({ view: viewOf([guarded, toggle]) })
  const controller = createSettingsController({
    api: { plugin: { request: async () => h.view } }, render: () => {}, showToast: () => {}, now: () => h.now, doc: page
  })
  await controller.load()
  controller.edit('driverMode', 'act')
  await controller.save('driverMode')
  assert.equal(controller.ui.armed, 'driverMode')
  controller.edit('clockEnabled', true)
  const [driverRow, toggleRow] = page.rows
  assert.equal(driverRow.parts['[data-setting-action="save"]'].textContent, 'Save', 'the cancelled row no longer says Press again')
  assert.ok(page.rows.guardRemoved.includes('driverMode'))
  assert.equal(toggleRow.parts['[data-setting-part="toggle-label"]'].textContent, 'On')
  assert.equal(toggleRow.parts['[data-setting-action="save"]'].disabled, false)
})
