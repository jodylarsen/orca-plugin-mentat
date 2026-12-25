import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmStep, createConfirmGate, describeConfirm } from './confirm.js'
import {
  buildBriefingRequest,
  canApplyPrompt,
  formatOptionLines,
  keepPromptEditor,
  missingPromptPlaceholders,
  promptHint,
  promptRestoreState,
  promptSizeNote,
  sanitizeUiState
} from './logic.js'
import { currentViewHtml, promptApprovalHtml, proposalActionKey, proposalViewHtml, versionDiffHtml } from './prompt-proposals.js'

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
const SHA = 'a'.repeat(64)
const VIEW = {
  fileName: PROPOSAL.fileName,
  text: 'new <line>',
  sha256: SHA,
  activeVersion: 'supervisor-prompt-v3',
  problems: [],
  truncated: false,
  diff: [
    { op: ' ', text: 'same' },
    { op: '-', text: 'old <line>' },
    { op: '+', text: 'new <line>' }
  ]
}

test('prompt proposals: listed with size against the active prompt; Approve needs the proposal to be viewed', () => {
  const html = promptApprovalHtml({ promptProposals: [PROPOSAL] }, {})
  assert.match(html, /proposal-12/)
  assert.match(html, /900 characters \(600 fewer than the active prompt\)/)
  for (const action of ['view', 'approve', 'reject']) {
    assert.match(html, new RegExp(`data-proposal-action="${action}" data-proposal-file="supervisor-prompt-proposal-12.txt"`))
  }
  assert.match(html, /data-proposal-action="approve"[^>]* disabled/)
  assert.match(html, /View it first/)
  assert.doesNotMatch(html, /data-proposal-action="(view|reject)"[^>]* disabled/)
  assert.equal(promptApprovalHtml({ promptProposals: [] }, {}), '')
  assert.equal(promptApprovalHtml({}, {}), '')
})

test('prompt proposals: Approve is enabled only for the viewed proposal, with its hash, shown in full', () => {
  const other = { ...PROPOSAL, fileName: 'supervisor-prompt-proposal-18.txt' }
  const html = promptApprovalHtml({ promptProposals: [PROPOSAL, other] }, { view: VIEW })
  assert.doesNotMatch(html, /data-proposal-action="approve" data-proposal-file="supervisor-prompt-proposal-12.txt"[^>]* disabled/)
  assert.match(html, /data-proposal-action="approve" data-proposal-file="supervisor-prompt-proposal-18.txt"[^>]* disabled/)
  for (const view of [{ ...VIEW, sha256: '' }, { ...VIEW, truncated: true }, { ...VIEW, problems: ['bad'] }]) {
    assert.match(promptApprovalHtml({ promptProposals: [PROPOSAL] }, { view }), /data-proposal-action="approve"[^>]* disabled/)
  }
})

test('prompt proposals: a proposal with problems cannot be approved and says why', () => {
  const html = promptApprovalHtml(
    { promptProposals: [{ ...PROPOSAL, delta: 40, problems: ['Prompt is <b>too</b> big'] }] },
    { view: VIEW }
  )
  assert.match(html, /data-proposal-action="approve"[^>]* disabled/)
  assert.match(html, /Prompt is &lt;b&gt;too&lt;\/b&gt; big/)
  assert.match(html, /40 more than the active prompt/)
  assert.doesNotMatch(html, /data-proposal-action="reject"[^>]* disabled/)
})

test('prompt proposals: the confirm key carries the hash of the text viewed', () => {
  assert.notEqual(proposalActionKey('approve', PROPOSAL.fileName, SHA), proposalActionKey('approve', PROPOSAL.fileName, 'b'.repeat(64)))
  const armedKey = proposalActionKey('approve', PROPOSAL.fileName, SHA)
  const html = promptApprovalHtml({ promptProposals: [PROPOSAL] }, { view: VIEW, armedKey })
  assert.match(html, /is-armed[^>]*>Confirm approve</)
  assert.match(html, />Reject</)
  assert.match(html, /Press again/)
  // Armed for another text of the same file: not armed for this one.
  const stale = promptApprovalHtml({ promptProposals: [PROPOSAL] }, { view: { ...VIEW, sha256: 'b'.repeat(64) }, armedKey })
  assert.doesNotMatch(stale, /Confirm approve/)
})

test('prompt warning: text is escaped and only the offered remedies get a button', () => {
  const warning = { found: 'v9.txt', approved: 'v8.txt', using: 'approved file', message: 'current.txt <script>' }
  const both = promptApprovalHtml(
    { promptProposals: [{ ...PROPOSAL, fileName: '"><img src=x>.txt' }], unapprovedPrompt: { ...warning, remedies: ['review', 'restore'] } },
    {}
  )
  assert.doesNotMatch(both, /<img/)
  assert.doesNotMatch(both, /<script>/)
  assert.match(both, /current\.txt &lt;script&gt;/)
  assert.match(both, /data-proposal-action="review-current"/)
  assert.match(both, /data-proposal-action="restore-current"/)
  // There is no button that approves current.txt without showing it.
  assert.doesNotMatch(both, /data-proposal-action="approve-current"/)

  const missing = promptApprovalHtml({ unapprovedPrompt: { ...warning, remedies: ['restore'] } }, {})
  assert.doesNotMatch(missing, /review-current/)
  assert.match(missing, /restore-current/)
  const none = promptApprovalHtml({ unapprovedPrompt: warning }, {})
  assert.doesNotMatch(none, /data-proposal-action/)
})

test('prompt proposals: the opened proposal shows its text and an escaped line diff', () => {
  const html = proposalViewHtml({ promptProposals: [PROPOSAL] }, { view: VIEW })
  assert.match(html, /class="diff-line diff-del">- old &lt;line&gt;</)
  assert.match(html, /class="diff-line diff-add">\+ new &lt;line&gt;</)
  assert.match(html, /class="diff-line">  same</)
  assert.match(html, /1 added, 1 removed/)
  assert.match(html, /against v3/)
  assert.match(html, /data-proposal-action="close"/)
  assert.doesNotMatch(html, /cut/)
  assert.match(proposalViewHtml({ promptProposals: [PROPOSAL] }, { view: { ...VIEW, truncated: true } }), /cut .* cannot be approved/)
  // A proposal that is no longer pending (approved or rejected meanwhile) is not shown.
  assert.equal(proposalViewHtml({ promptProposals: [] }, { view: VIEW }), '')
  assert.equal(proposalViewHtml({ promptProposals: [PROPOSAL] }, {}), '')
})

test('current.txt review: shows the text and diff; approving needs the hash, no problems and the whole diff', () => {
  const clock = { unapprovedPrompt: { message: 'm', remedies: ['review'] } }
  const currentView = { ...VIEW, fileName: 'supervisor-prompt-v9.txt', approvedVersion: 'supervisor-prompt-v8' }
  const html = currentViewHtml(clock, { currentView })
  assert.match(html, /current\.txt now: v9/)
  assert.match(html, /against v8/)
  assert.match(html, /diff-add">\+ new &lt;line&gt;</)
  assert.match(html, /data-proposal-action="approve-current"/)
  assert.doesNotMatch(html, /data-proposal-action="approve-current"[^>]* disabled/)
  const armed = currentViewHtml(clock, { currentView, armedKey: proposalActionKey('approve-current', '', SHA) })
  assert.match(armed, /Confirm approve this text/)
  for (const bad of [{ ...currentView, problems: ['Prompt text cannot be empty'] }, { ...currentView, truncated: true }, { ...currentView, sha256: '' }]) {
    assert.match(currentViewHtml(clock, { currentView: bad }), /data-proposal-action="approve-current"[^>]* disabled/)
  }
  // Not offered once the warning is gone or review is not a remedy.
  assert.equal(currentViewHtml({}, { currentView }), '')
  assert.equal(currentViewHtml({ unapprovedPrompt: { message: 'm', remedies: ['restore'] } }, { currentView }), '')
})

test('version changed after approval: the changes from the approved text are listed', () => {
  const html = versionDiffHtml({ versionDiff: { version: 'supervisor-prompt-v3.txt', diff: VIEW.diff, truncated: false } })
  assert.match(html, /v3 was changed after it was approved/)
  assert.match(html, /diff-del">- old &lt;line&gt;</)
  assert.equal(versionDiffHtml({}), '')
})

test('Apply needs a stored version to have been viewed; a pasted prompt needs only to be valid', () => {
  const viewed = { version: 'supervisor-prompt-v3.txt', sha256: SHA }
  assert.equal(canApplyPrompt({ custom: false, text: 'x', problem: '', version: 'supervisor-prompt-v3.txt', viewed }), true)
  assert.equal(canApplyPrompt({ custom: false, text: 'x', problem: '', version: 'supervisor-prompt-v4.txt', viewed }), false)
  assert.equal(canApplyPrompt({ custom: false, text: 'x', problem: '', version: 'supervisor-prompt-v3.txt', viewed: { version: '', sha256: '' } }), false)
  assert.equal(canApplyPrompt({ custom: true, text: 'x', problem: '', version: '__custom__', viewed: { version: '', sha256: '' } }), true)
  assert.equal(canApplyPrompt({ custom: true, text: 'x', problem: 'missing', version: '__custom__', viewed }), false)
  assert.equal(canApplyPrompt({ custom: true, text: '  ', problem: '', version: '__custom__', viewed }), false)
})

test('prompt editor is kept across a re-render only while its version is still offered', () => {
  const kept = { version: '__custom__', text: 'my unsaved prompt', readOnly: false }
  assert.deepEqual(keepPromptEditor(kept, ['supervisor-prompt-v3.txt', '__custom__']), kept)
  assert.equal(keepPromptEditor({ ...kept, version: 'supervisor-prompt-v9.txt' }, ['supervisor-prompt-v3.txt']), null)
  assert.equal(keepPromptEditor(null, ['__custom__']), null)
})

test('prompt size note: over the budget, and whether it may still be applied', () => {
  assert.equal(promptSizeNote('x'.repeat(100), 100), '')
  assert.match(promptSizeNote('x'.repeat(101), 100), /101 characters; the size budget is 100/)
  assert.equal(promptSizeNote('x', undefined), '')
})
