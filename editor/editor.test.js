import test from 'node:test'
import assert from 'node:assert/strict'
import {
  answerAction,
  buildAnswerRequest,
  classifyTarget,
  confirmStep,
  createConfirmGate,
  describeAnswerConfirm,
  findItem,
  itemOptions,
  needsConfirm
} from './logic.js'

const SCOPE =
  'LWI-337-ttl: ai-sys-admin-01 DNS hold. #334 green and awaiting review; #337 merged externally before the TTL change was agreed. Decide whether the resolver TTL change proceeds. ' +
  'x'.repeat(1500)
const doc = {
  project: 'ai-sys-admin-01',
  blockers: [
    {
      id: 'LWI-337-ttl',
      scope: SCOPE,
      options: [
        { key: 'proceed', action: 'proceed', label: 'Proceed with LWI-337-ttl', pros: 'a', cons: 'b' },
        { key: 'hold', action: 'hold', label: 'Keep LWI-337-ttl on hold', pros: 'a', cons: 'b' },
        { key: 'note', label: 'Something without an action', pros: 'a', cons: 'b' }
      ]
    }
  ],
  decisions: []
}

test('incident: answer request carries exact id, full scope and whitelisted action', () => {
  const item = findItem(doc, 'LWI-337-ttl')
  const opt = itemOptions(item)[0]
  const req = buildAnswerRequest({ doc, item, selected: opt.label, optionLabel: opt.label, optionAction: opt.action })
  assert.deepEqual(req.ids, ['LWI-337-ttl'])
  assert.equal(req.project, 'ai-sys-admin-01')
  assert.equal(req.scope, SCOPE)
  assert.equal(req.scope.length, SCOPE.length)
  assert.equal(req.action, 'proceed')
  assert.equal(req.detail, 'Proceed with LWI-337-ttl')
  assert.equal(req.cmd, 'answer')
})

test('an option without a valid action is sent as custom, never proceed', () => {
  const item = findItem(doc, 'LWI-337-ttl')
  const opt = itemOptions(item)[2]
  const req = buildAnswerRequest({ doc, item, selected: opt.label, optionLabel: opt.label, optionAction: opt.action })
  assert.equal(req.action, 'custom')
  assert.equal(answerAction('x', 'delete-everything'), 'custom')
  assert.equal(answerAction('x', 'hold'), 'hold')
  assert.equal(answerAction('x', 'close'), 'close')
})

test('Other sends the owner text as detail and action custom even if an action is present', () => {
  const item = findItem(doc, 'LWI-337-ttl')
  const req = buildAnswerRequest({ doc, item, selected: '__other__', optionAction: 'close', otherText: '  wait for Monday  ' })
  assert.equal(req.detail, 'wait for Monday')
  assert.equal(req.action, 'custom')
})

test('scope is omitted when the document item has none', () => {
  const item = { id: 'OLD-1', options: [] }
  const req = buildAnswerRequest({ doc, item, selected: 'x', optionLabel: 'x' })
  assert.equal('scope' in req, false)
})

test('close and proceed need confirmation; hold and custom do not', () => {
  assert.deepEqual(['proceed', 'close', 'hold', 'custom'].map(needsConfirm), [true, true, false, false])
  assert.match(describeAnswerConfirm('LWI-337-ttl', 'close', 'Close it').message, /LWI-337-ttl will be CLOSED in the tracker/)
  assert.equal(describeAnswerConfirm('LWI-337-ttl', 'proceed', 'go').button, 'Confirm: proceed LWI-337-ttl')
})

test('confirm gate arms on first press and confirms on the second within the ttl', () => {
  let t = 0
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  assert.equal(gate.press('k'), 'armed')
  t = 9000
  assert.equal(gate.press('k'), 'armed')
  t = 9800
  assert.equal(gate.press('k'), 'confirmed')
})

test('confirm gate ignores a press that follows arming by less than the minimum gap', () => {
  let t = 0
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  assert.equal(gate.press('k'), 'armed')
  t = 30
  assert.equal(gate.press('k'), 'too-soon')
  assert.equal(gate.isArmed('k'), true)
  t = 800
  assert.equal(gate.press('k'), 'confirmed')
})

test('confirm gate: too-soon does not extend the expiry; a press after expiry re-arms', () => {
  let t = 0
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  gate.press('k')
  t = 500
  assert.equal(gate.press('k'), 'too-soon')
  t = 8000
  assert.equal(gate.press('k'), 'armed')
})

test('link targets: https URLs and relative or ~/ paths are clickable, everything else is not', () => {
  assert.deepEqual(classifyTarget('https://example.com/a?b=1'), { kind: 'url', value: 'https://example.com/a?b=1', host: 'example.com' })
  assert.equal(classifyTarget('~/notes/a.md')?.kind, 'path')
  assert.equal(classifyTarget('docs/plan.md')?.kind, 'path')
  for (const bad of [
    'javascript:alert(1)',
    'http://example.com',
    'file:///etc/passwd',
    '/etc/passwd',
    '//evil.example/x',
    '../secret.txt',
    '~/../x',
    'https://user:pw@example.com/',
    'data:text/html,hi',
    'a\\b',
    ''
  ]) {
    assert.equal(classifyTarget(bad), null, bad)
  }
})

test('confirm step: arm, ignore a press within the gap, then confirm', () => {
  let t = 1000
  const gate = createConfirmGate({ ttlMs: 8000, minGapMs: 700, now: () => t })
  assert.equal(confirmStep(gate, 'k'), 'arm')
  t += 100
  assert.equal(confirmStep(gate, 'k'), 'ignore')
  t += 700
  assert.equal(confirmStep(gate, 'k'), 'confirm')
})
