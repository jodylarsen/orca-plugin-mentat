import test from 'node:test'
import assert from 'node:assert/strict'
import { currentOf, isDirty, parseDraft, settingsTabHtml, shownOf } from './settings-tab.js'

const XSS = '<img src=x onerror="alert(1)">'
const row = (over = {}) => ({
  key: 'refreshSeconds', title: 'Panel refresh', description: 'Seconds between refreshes.', type: 'integer', default: 15,
  value: null, isStored: false, valid: true, control: { kind: 'number' }, guard: null, minimum: 5, maximum: 300, ...over
})
const view = (rows, over = {}) => ({ groups: [{ id: 'scope', title: 'Panel and scope', about: 'What the panel shows.', rows }], problems: [], ...over })
const ui = (rows, over = {}) => ({ view: view(rows), loadError: '', drafts: {}, armed: '', busy: '', ...over })
/** The HTML of one row. */
const rowHtml = (html, key) => html.split('<div class="setting-row"').find((part) => part.includes(`data-setting="${key}"`)) ?? ''

test('settings tab: says it is loading, and shows a load error escaped', () => {
  assert.match(settingsTabHtml({ ...ui([]), view: null }), /Loading/)
  const html = settingsTabHtml({ ...ui([]), view: null, loadError: XSS })
  assert.ok(!html.includes(XSS))
  assert.match(html, /&lt;img/)
})

test('settings tab: every text of a setting is escaped', () => {
  const html = settingsTabHtml(ui([row({ title: XSS, description: XSS, key: 'k', control: { kind: 'text' }, type: 'string', default: XSS, maxLength: 9 })], {}))
  assert.ok(!html.includes(XSS))
  assert.ok(!html.includes('<img'))
})

test('settings tab: each kind of control is drawn as its element, with the manifest limits', () => {
  const rows = [
    row(),
    row({ key: 'clockEnabled', type: 'boolean', default: false, value: true, control: { kind: 'toggle' }, minimum: undefined, maximum: undefined }),
    row({ key: 'driverMode', type: 'string', default: 'observe', control: { kind: 'select', options: ['off', 'observe', 'act'] }, minimum: undefined, maximum: undefined }),
    row({ key: 'askDigestStart', type: 'string', default: '07:30', control: { kind: 'time' }, maxLength: 5, minimum: undefined, maximum: undefined }),
    row({ key: 'supervisorPromptDir', type: 'string', default: '', control: { kind: 'path' }, maxLength: 500, minimum: undefined, maximum: undefined })
  ]
  const html = settingsTabHtml(ui(rows))
  assert.match(rowHtml(html, 'refreshSeconds'), /<input type="number"[^>]*min="5"[^>]*max="300"[^>]*value="15"/)
  assert.match(rowHtml(html, 'clockEnabled'), /<input type="checkbox"[^>]* checked>/)
  assert.match(rowHtml(html, 'driverMode'), /<option value="observe" selected>/)
  assert.match(rowHtml(html, 'askDigestStart'), /placeholder="HH:MM"[^>]*maxlength="5"|maxlength="5"[^>]*placeholder="HH:MM"/)
  assert.match(rowHtml(html, 'supervisorPromptDir'), /<input type="text"/)
})

test('settings tab: a setting Mentat manages has no input and says where it is changed', () => {
  const html = settingsTabHtml(ui([row({ key: 'supervisorTarget', type: 'string', default: '', value: 'project:p1', control: { kind: 'managed', where: 'the Session picker on the Mentat tab' } })]))
  const r = rowHtml(html, 'supervisorTarget')
  assert.ok(!/<input|<select|data-setting-action/.test(r))
  assert.match(r, /project:p1/)
  assert.match(r, /the Session picker on the Mentat tab/)
})

test('settings tab: marks a default, and a stored value that breaks the rules', () => {
  assert.match(rowHtml(settingsTabHtml(ui([row()])), 'refreshSeconds'), /<span class="ins-k">default<\/span>/)
  const bad = rowHtml(settingsTabHtml(ui([row({ valid: false, isStored: true })])), 'refreshSeconds')
  assert.match(bad, /breaks this setting's rules/)
})

test('settings tab: Save and Discard wait for an edit; a guarded Save asks for a second press and says why', () => {
  const guarded = row({ key: 'driverMode', type: 'string', default: 'observe', control: { kind: 'select', options: ['off', 'observe', 'act'] }, guard: 'This changes what the driver may do.' })
  const clean = rowHtml(settingsTabHtml(ui([guarded])), 'driverMode')
  assert.match(clean, /data-setting-action="save"[^>]* disabled/)
  const edited = rowHtml(settingsTabHtml(ui([guarded], { drafts: { driverMode: 'act' } })), 'driverMode')
  assert.ok(!/data-setting-action="save"[^>]* disabled/.test(edited))
  assert.ok(!edited.includes('This changes what the driver may do.'))
  const armed = rowHtml(settingsTabHtml(ui([guarded], { drafts: { driverMode: 'act' }, armed: 'driverMode' })), 'driverMode')
  assert.match(armed, /Press again to save/)
  assert.match(armed, /This changes what the driver may do\. Press Save again to confirm\./)
})

test('settings tab: lists stored values that are not valid, escaped', () => {
  const html = settingsTabHtml({ ...ui([row()]), view: view([row()], { problems: [XSS] }) })
  assert.ok(!html.includes(XSS))
  assert.match(html, /Stored values that are not valid/)
})

test('settings tab: what a row shows is the edit, else the stored value, else the default', () => {
  const r = row({ value: 40 })
  assert.equal(currentOf(r), 40)
  assert.equal(currentOf(row()), 15)
  assert.equal(shownOf({ drafts: { refreshSeconds: '50' } }, r), '50')
  assert.equal(isDirty({ drafts: { refreshSeconds: '40' } }, r), false)
  assert.equal(isDirty({ drafts: { refreshSeconds: '41' } }, r), true)
  assert.equal(isDirty({ drafts: {} }, r), false)
})

test('settings tab: parseDraft reads a whole number and refuses the rest, and leaves the limits to the worker', () => {
  assert.deepEqual(parseDraft(row(), ' 30 '), { ok: true, value: 30 })
  for (const bad of ['', '3.5', 'abc', '1e2x']) assert.equal(parseDraft(row(), bad).ok, false, bad)
  assert.deepEqual(parseDraft(row({ type: 'boolean' }), true), { ok: true, value: true })
  assert.equal(parseDraft(row({ type: 'boolean' }), 'true').ok, false)
  assert.deepEqual(parseDraft(row({ type: 'string' }), 'abc'), { ok: true, value: 'abc' })
})

test('settings tab: a row whose stored value breaks the rules counts any edit, even the default, as one to save', () => {
  const broken = row({ valid: false, isStored: true })
  assert.equal(isDirty({ drafts: { refreshSeconds: '15' } }, broken), true)
  assert.equal(isDirty({ drafts: {} }, broken), false)
  const html = settingsTabHtml(ui([broken], { drafts: { refreshSeconds: '15' } }))
  assert.ok(!/data-setting-action="save"[^>]* disabled/.test(rowHtml(html, 'refreshSeconds')))
})

test('settings tab: a toggle\'s On or Off text sits in a part the page can update without a redraw', () => {
  const html = settingsTabHtml(ui([row({ key: 'clockEnabled', type: 'boolean', default: false, control: { kind: 'toggle' } })]))
  assert.match(rowHtml(html, 'clockEnabled'), /<span data-setting-part="toggle-label">Off<\/span>/)
})
