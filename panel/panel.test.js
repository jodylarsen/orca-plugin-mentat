import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmStep, createConfirmGate, describeConfirm } from './confirm.js'
import {
  buildBriefingRequest,
  formatOptionLines,
  missingPromptPlaceholders,
  promptHint,
  promptRestoreState,
  promptSizeNote,
  sanitizeUiState
} from './logic.js'
import { promptApprovalHtml, proposalActionKey, proposalViewHtml } from './prompt-proposals.js'

test('confirm gate: first press arms, second press within ttl confirms', () => {
  let t = 1000
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  assert.equal(gate.press('a'), 'armed')
  t += 7999
  assert.equal(gate.press('a'), 'confirmed')
  assert.equal(gate.isArmed(), false)
})

test('confirm gate: a press under the minimum gap is ignored and does not extend the expiry', () => {
  let t = 0
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  assert.equal(gate.press('a'), 'armed')
  t = 30
  assert.equal(gate.press('a'), 'too-soon')
  assert.equal(gate.isArmed('a'), true)
  t = 800
  assert.equal(gate.press('a'), 'confirmed')
})

test('confirm gate: too-soon keeps the original expiry, so a press after it re-arms', () => {
  let t = 0
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  gate.press('a')
  t = 600
  assert.equal(gate.press('a'), 'too-soon')
  t = 8000
  assert.equal(gate.press('a'), 'armed')
})

test('confirm gate: expired arm re-arms instead of confirming', () => {
  let t = 0
  const gate = createConfirmGate({ ttlMs: 8000, now: () => t })
  gate.press('a')
  t += 8000
  assert.equal(gate.press('a'), 'armed')
})

test('confirm gate: changed key (edited form) re-arms; reset disarms', () => {
  const gate = createConfirmGate({ now: () => 0 })
  gate.press('a')
  assert.equal(gate.press('b'), 'armed')
  gate.reset()
  assert.equal(gate.press('b'), 'armed')
})

test('describeConfirm names the handle and says close will close tickets', () => {
  assert.equal(describeConfirm('mail', { to: 'term_1', host: 'local' }).button, 'Confirm send to term_1')
  const close = describeConfirm('brief', { project: 'p', cmd: 'answer', ids: 'LWI-1,LWI-2', action: 'close' })
  assert.match(close.message, /LWI-1,LWI-2 will be CLOSED in the tracker/)
  const plain = describeConfirm('brief', { project: 'p', cmd: 'block', ids: 'X-1' })
  assert.equal(plain.button, "Confirm 'block' for X-1")
})

test('buildBriefingRequest sends action only for answer and defaults to custom', () => {
  assert.equal(buildBriefingRequest({ project: 'p', cmd: 'answer', ids: 'A', detail: 'd' }).action, 'custom')
  assert.equal(buildBriefingRequest({ project: 'p', cmd: 'answer', ids: 'A', detail: 'd', action: 'close' }).action, 'close')
  assert.equal(buildBriefingRequest({ project: 'p', cmd: 'answer', ids: 'A', detail: 'd', action: 'rm -rf' }).action, 'custom')
  assert.equal('action' in buildBriefingRequest({ project: 'p', cmd: 'sent', ids: 'A', detail: 'd', action: 'close' }), false)
})

test('buildBriefingRequest carries scope verbatim and omits it when empty', () => {
  const scope = 'x'.repeat(2000)
  assert.equal(buildBriefingRequest({ project: 'p', cmd: 'answer', ids: 'A', detail: 'd', scope }).scope, scope)
  assert.equal('scope' in buildBriefingRequest({ project: 'p', cmd: 'answer', ids: 'A', detail: 'd', scope: '  ' }), false)
})

test('prompt placeholder validation reports what is missing', () => {
  assert.deepEqual(missingPromptPlaceholders('no placeholders'), ['{cycle}', '{completed_path}'])
  assert.deepEqual(missingPromptPlaceholders('cycle {cycle}'), ['{completed_path}'])
  assert.equal(promptHint('{cycle} {completed_path}'), '')
  assert.match(promptHint('{cycle}'), /\{completed_path\}/)
})

test('sanitizeUiState drops invalid tab, layout and non-numeric zoom, clamps zoom range', () => {
  const out = sanitizeUiState({ activeTab: 'evil', layoutMode: 'cube', zoom: 99, expanded: ['a', 3, null] })
  assert.equal('activeTab' in out, false)
  assert.equal('layoutMode' in out, false)
  assert.equal(out.zoom, 1.5)
  assert.deepEqual(out.expanded, ['a'])
  assert.equal(sanitizeUiState({ zoom: NaN }).zoom, undefined)
  assert.equal(sanitizeUiState({ zoom: 0.1 }).zoom, 0.5)
  assert.deepEqual(sanitizeUiState({ activeTab: 'briefings', layoutMode: 'outline' }), { activeTab: 'briefings', layoutMode: 'outline' })
  assert.deepEqual(sanitizeUiState(null), {})
})

test('formatOptionLines renders strings, objects and records without [object Object]', () => {
  assert.deepEqual(formatOptionLines(['a', { label: 'Hold', key: 'hold' }, { foo: 1 }]), ['a', 'Hold (hold)', '{"foo":1}'])
  assert.deepEqual(formatOptionLines({ go: 'Proceed now', stop: { label: 'Stop' } }), ['go: Proceed now', 'stop: Stop'])
  assert.deepEqual(formatOptionLines(undefined), [])
})

test('placeholder check agrees with the worker: escaped {{cycle}} does not count', () => {
  assert.deepEqual(missingPromptPlaceholders('{{cycle}} {{completed_path}}'), ['{cycle}', '{completed_path}'])
  assert.deepEqual(missingPromptPlaceholders('{{literal}} {cycle} {completed_path}'), [])
  assert.match(promptHint('{{cycle}} {{completed_path}}'), /Prompt must contain/)
})

test('confirm step: arm, ignore a press within the gap, then confirm', () => {
  let t = 1000
  const gate = createConfirmGate({ ttlMs: 8000, minGapMs: 700, now: () => t })
  assert.equal(confirmStep(gate, 'a'), 'arm')
  t += 100
  assert.equal(confirmStep(gate, 'a'), 'ignore')
  t += 700
  assert.equal(confirmStep(gate, 'a'), 'confirm')
})

test('prompt restore: the editor now, unless an earlier load is still running', () => {
  const current = { text: 'Loading…', readOnly: true, version: 'v1' }
  const settled = { text: 'real text', readOnly: true, version: 'v1' }
  assert.deepEqual(promptRestoreState({ pending: true, current, settled }), settled)
  assert.deepEqual(promptRestoreState({ pending: false, current: settled, settled: current }), settled)
})

const PROPOSAL = {
  fileName: 'supervisor-prompt-proposal-12.txt',
  chars: 900,
  activeChars: 1500,
  delta: -600,
  problems: [],
  modifiedAt: 0
}

test('prompt proposals: each has View, Approve and Reject, with its size against the active prompt', () => {
  const html = promptApprovalHtml({ promptProposals: [PROPOSAL] }, {})
  assert.match(html, /proposal-12/)
  assert.match(html, /900 characters \(600 fewer than the active prompt\)/)
  for (const action of ['view', 'approve', 'reject']) {
    assert.match(html, new RegExp(`data-proposal-action="${action}" data-proposal-file="supervisor-prompt-proposal-12.txt"`))
  }
  assert.doesNotMatch(html, /disabled/)
  assert.equal(promptApprovalHtml({ promptProposals: [] }, {}), '')
  assert.equal(promptApprovalHtml({}, {}), '')
})

test('prompt proposals: a proposal with problems cannot be approved and says why', () => {
  const html = promptApprovalHtml(
    { promptProposals: [{ ...PROPOSAL, delta: 40, problems: ['Prompt is <b>too</b> big'] }] },
    {}
  )
  assert.match(html, /data-proposal-action="approve"[^>]* disabled/)
  assert.match(html, /Prompt is &lt;b&gt;too&lt;\/b&gt; big/)
  assert.match(html, /40 more than the active prompt/)
  assert.doesNotMatch(html, /data-proposal-action="reject"[^>]* disabled/)
})

test('prompt proposals: an armed action asks for a second press', () => {
  const html = promptApprovalHtml({ promptProposals: [PROPOSAL] }, { armedKey: proposalActionKey('approve', PROPOSAL.fileName) })
  assert.match(html, /is-armed[^>]*>Confirm approve</)
  assert.match(html, />Reject</)
  assert.match(html, /Press again/)
})

test('prompt proposals: file names and warning text are escaped', () => {
  const html = promptApprovalHtml(
    {
      promptProposals: [{ ...PROPOSAL, fileName: '"><img src=x>.txt' }],
      unapprovedPrompt: { found: 'v9.txt', approved: 'v8.txt', using: 'approved file', message: 'current.txt <script>' }
    },
    {}
  )
  assert.doesNotMatch(html, /<img/)
  assert.doesNotMatch(html, /<script>/)
  assert.match(html, /current\.txt &lt;script&gt;/)
  assert.match(html, /data-proposal-action="approve-current"/)
})

test('prompt proposals: the opened proposal shows its text and an escaped line diff', () => {
  const view = {
    fileName: PROPOSAL.fileName,
    text: 'new <line>',
    activeVersion: 'supervisor-prompt-v3',
    problems: [],
    diff: [
      { op: ' ', text: 'same' },
      { op: '-', text: 'old <line>' },
      { op: '+', text: 'new <line>' }
    ]
  }
  const html = proposalViewHtml({ promptProposals: [PROPOSAL] }, { view })
  assert.match(html, /class="diff-line diff-del">- old &lt;line&gt;</)
  assert.match(html, /class="diff-line diff-add">\+ new &lt;line&gt;</)
  assert.match(html, /class="diff-line">  same</)
  assert.match(html, /1 added, 1 removed/)
  assert.match(html, /against v3/)
  assert.match(html, /data-proposal-action="close"/)
  // A proposal that is no longer pending (approved or rejected meanwhile) is not shown.
  assert.equal(proposalViewHtml({ promptProposals: [] }, { view }), '')
  assert.equal(proposalViewHtml({ promptProposals: [PROPOSAL] }, {}), '')
})

test('prompt size note: over the budget, and whether it may still be applied', () => {
  assert.equal(promptSizeNote('x'.repeat(100), 100), '')
  assert.match(promptSizeNote('x'.repeat(101), 100), /101 characters; the size budget is 100/)
  assert.equal(promptSizeNote('x', undefined), '')
})
