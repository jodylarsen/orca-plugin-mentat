import test from 'node:test'
import assert from 'node:assert/strict'
import { confirmStep, createConfirmGate, describeConfirm } from './confirm.js'
import {
  buildBriefingRequest,
  formatOptionLines,
  missingPromptPlaceholders,
  promptHint,
  promptApplyBlocker,
  promptApplyRequest,
  focusToRestore,
  textareaValueOf,
  promptEditorModel,
  promptReplyAccepted,
  promptSizeNote,
  sanitizeUiState
} from './logic.js'
import { selfReviewHtml } from './views.js'
import { currentViewHtml, promptApprovalHtml, promptEditorBodyHtml, proposalActionKey, proposalViewHtml, versionDiffHtml } from './prompt-proposals.js'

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
  const html = versionDiffHtml({ version: 'supervisor-prompt-v3.txt', diff: VIEW.diff, truncated: false })
  assert.match(html, /v3 was changed after it was approved/)
  assert.match(html, /diff-del">- old &lt;line&gt;</)
  assert.doesNotMatch(html, /cut/)
  assert.equal(versionDiffHtml(null), '')
})

test('version changed after approval: a cut diff says Apply still approves the text in the editor', () => {
  const html = versionDiffHtml({ version: 'supervisor-prompt-v3.txt', diff: VIEW.diff, truncated: true })
  assert.match(html, /cut at 3 lines/)
  assert.match(html, /full text is in the editor above/)
  assert.doesNotMatch(html, /cannot be approved/)
})

const CLOCK = {
  activePromptVersion: 'supervisor-prompt-v3',
  activePromptText: 'approved v3 text {cycle} {completed_path}',
  promptMaxChars: 1000,
  promptVersions: [
    { name: 'supervisor-prompt-v4.txt', label: 'supervisor-prompt-v4' },
    { name: 'supervisor-prompt-v3.txt', label: 'supervisor-prompt-v3' },
    { name: '__builtin__', label: 'supervisor-prompt-default (built-in)' }
  ]
}
const VIEWED = { version: 'supervisor-prompt-v3.txt', text: 'v3 as edited on disk', sha256: SHA }

test('prompt editor: with nothing viewed it shows the active prompt and Apply is off', () => {
  const m = promptEditorModel(CLOCK, null)
  assert.equal(m.selected, 'supervisor-prompt-v3.txt')
  assert.equal(m.text, CLOCK.activePromptText)
  assert.equal(m.readOnly, true)
  assert.equal(m.canApply, false)
  assert.equal(m.sha256, '')
  assert.equal(m.canView, true)
  assert.match(m.hint, /Press View/)
})

test('prompt editor: the hash to send always belongs to the text the editor shows', () => {
  const m = promptEditorModel(CLOCK, VIEWED)
  assert.equal(m.selected, VIEWED.version)
  assert.equal(m.text, VIEWED.text)
  assert.equal(m.sha256, SHA)
  assert.equal(m.canApply, true)
  // Tab away and back, or a snapshot refresh: the view is rendered again from the same state,
  // so it shows the viewed text again, never the approved text with the viewed text's hash.
  const again = promptEditorModel({ ...CLOCK, activePromptText: 'something else' }, VIEWED)
  assert.equal(again.text, VIEWED.text)
  assert.equal(again.sha256, SHA)
  // A refresh in which the version is gone: back to the active prompt, nothing to apply.
  const gone = promptEditorModel({ ...CLOCK, promptVersions: CLOCK.promptVersions.slice(0, 1).concat(CLOCK.promptVersions.slice(2)) }, VIEWED)
  assert.equal(gone.usesEditor, false)
  assert.equal(gone.sha256, '')
  assert.equal(gone.canApply, false)
  assert.notEqual(gone.text, VIEWED.text)
})

test('prompt editor: no hash, a load in progress or an empty text cannot be applied', () => {
  assert.equal(promptEditorModel(CLOCK, { ...VIEWED, sha256: '' }).canApply, false)
  const loading = promptEditorModel(CLOCK, { version: 'supervisor-prompt-v4.txt', loading: true })
  assert.equal(loading.canApply, false)
  assert.equal(loading.sha256, '')
  assert.equal(loading.text, 'Loading…')
  assert.equal(promptEditorModel(CLOCK, { ...VIEWED, text: '  ' }).canApply, false)
})

test('prompt editor: a pasted prompt needs text and both placeholders, and gets the size note', () => {
  const custom = (text) => promptEditorModel(CLOCK, { version: '__custom__', custom: true, text })
  assert.equal(custom('').canApply, false)
  assert.equal(custom('no placeholders').canApply, false)
  assert.match(custom('no placeholders').hint, /Prompt must contain/)
  const ok = custom('mine {cycle} {completed_path}')
  assert.equal(ok.canApply, true)
  assert.equal(ok.readOnly, false)
  assert.equal(ok.selected, '__custom__')
  assert.equal(ok.canView, false)
  assert.match(custom(`mine {cycle} {completed_path} ${'x'.repeat(1000)}`).hint, /size budget is 1000/)
})

test('prompt editor: an approved file edited since carries its changes and says so', () => {
  const m = promptEditorModel(CLOCK, { ...VIEWED, approvedDiff: VIEW.diff, approvedDiffTruncated: true })
  assert.deepEqual(m.versionDiff, { version: VIEWED.version, diff: VIEW.diff, truncated: true })
  assert.match(m.hint, /changed after it was approved/)
  assert.equal(promptEditorModel(CLOCK, VIEWED).versionDiff, null)
})

test('Apply sends the hash only when the editor on screen shows exactly the model text', () => {
  const m = promptEditorModel(CLOCK, VIEWED)
  assert.deepEqual(promptApplyRequest(m, { version: VIEWED.version, text: VIEWED.text }), { version: VIEWED.version, sha256: SHA })
  // The screen shows something else (the approved text, or another selection): nothing is sent.
  assert.equal(promptApplyRequest(m, { version: VIEWED.version, text: CLOCK.activePromptText }), null)
  assert.equal(promptApplyRequest(m, { version: 'supervisor-prompt-v4.txt', text: VIEWED.text }), null)
  assert.equal(promptApplyRequest(promptEditorModel(CLOCK, null), { version: 'supervisor-prompt-v3.txt', text: CLOCK.activePromptText }), null)
  const custom = promptEditorModel(CLOCK, { version: '__custom__', custom: true, text: 'mine {cycle} {completed_path}' })
  assert.deepEqual(promptApplyRequest(custom, { version: '__custom__', text: 'mine {cycle} {completed_path}' }), {
    version: '__custom__',
    text: 'mine {cycle} {completed_path}'
  })
})

test('a prompt text reply is used only for the load still wanted, on the Supervisor tab', () => {
  const editor = { version: 'supervisor-prompt-v4.txt', loading: true }
  const base = { seq: 3, currentSeq: 3, activeTab: 'supervisor', editor, version: 'supervisor-prompt-v4.txt' }
  assert.equal(promptReplyAccepted(base), true)
  assert.equal(promptReplyAccepted({ ...base, activeTab: 'mindmap' }), false)
  assert.equal(promptReplyAccepted({ ...base, currentSeq: 4 }), false)
  assert.equal(promptReplyAccepted({ ...base, editor: { version: 'supervisor-prompt-v3.txt', loading: true } }), false)
  assert.equal(promptReplyAccepted({ ...base, editor: { ...editor, loading: false } }), false)
  assert.equal(promptReplyAccepted({ ...base, editor: null }), false)
})

test('prompt size note: over the budget, and whether it may still be applied', () => {
  assert.equal(promptSizeNote('x'.repeat(100), 100), '')
  assert.match(promptSizeNote('x'.repeat(101), 100), /101 characters; the size budget is 100/)
  assert.equal(promptSizeNote('x', undefined), '')
})

test('textarea value: CRLF and lone CR become LF, as a textarea reports them', () => {
  assert.equal(textareaValueOf('a\r\nb\rc\nd'), 'a\nb\nc\nd')
  assert.equal(textareaValueOf('\r\n\rx'), '\n\nx')
  assert.equal(textareaValueOf(undefined), '')
})

test('Apply works for a version saved with CRLF or lone CR line ends, sending the hash of the file', () => {
  for (const text of ['one {cycle}\r\ntwo {completed_path}\r\nthree', 'one {cycle}\rtwo {completed_path}']) {
    const m = promptEditorModel(CLOCK, { ...VIEWED, text })
    // What the textarea reports for that text.
    const shown = { version: VIEWED.version, text: textareaValueOf(text) }
    assert.equal(promptApplyBlocker(m, shown), '')
    assert.deepEqual(promptApplyRequest(m, shown), { version: VIEWED.version, sha256: SHA })
  }
})

test('Apply works for a pasted prompt that starts with a newline or has CRLF in the state', () => {
  for (const text of ['\nmine {cycle} {completed_path}', 'mine {cycle}\r\n{completed_path}']) {
    const m = promptEditorModel(CLOCK, { version: '__custom__', custom: true, text })
    const shown = { version: '__custom__', text: textareaValueOf(text) }
    assert.deepEqual(promptApplyRequest(m, shown), { version: '__custom__', text: textareaValueOf(text) })
  }
})

test('the editor body keeps a leading newline: the parser drops the first one after <textarea>', () => {
  assert.equal(promptEditorBodyHtml('\nstarts on line two <b>'), '\n\nstarts on line two &lt;b&gt;')
  assert.equal(promptEditorBodyHtml('plain'), '\nplain')
})

test('when Apply does not send it says why', () => {
  const m = promptEditorModel(CLOCK, VIEWED)
  assert.match(promptApplyBlocker(m, { version: VIEWED.version, text: 'something else' }), /editor no longer shows/)
  assert.match(promptApplyBlocker(m, { version: 'supervisor-prompt-v4.txt', text: VIEWED.text }), /another version is selected/)
  assert.match(promptApplyBlocker(promptEditorModel(CLOCK, null), { version: 'supervisor-prompt-v3.txt', text: CLOCK.activePromptText }), /Press View/)
  assert.match(promptApplyBlocker(promptEditorModel(CLOCK, { version: '__custom__', custom: true, text: 'x' }), { version: '__custom__', text: 'x' }), /Prompt must contain/)
})

test('prompt editor: when the active prompt is not in the list, the first entry is selected and can be viewed', () => {
  // A current.txt that is a file of its own, or an approved file that was deleted: no option matches.
  const m = promptEditorModel({ ...CLOCK, activePromptVersion: 'current' }, null)
  assert.equal(m.selected, 'supervisor-prompt-v4.txt')
  assert.equal(m.canView, true)
  assert.equal(m.canApply, false)
  assert.match(m.hint, /Press View/)
  const empty = promptEditorModel({ ...CLOCK, promptVersions: [] }, null)
  assert.equal(empty.selected, '')
  assert.equal(empty.canView, false)
})

test('focus goes back to the control that started a re-render, unless the owner moved it', () => {
  assert.equal(focusToRestore('btn-view-prompt', { tag: 'BODY', id: '' }), 'btn-view-prompt')
  assert.equal(focusToRestore('prompt-version-select', null), 'prompt-version-select')
  assert.equal(focusToRestore('btn-view-prompt', { tag: 'BUTTON', id: 'btn-view-prompt' }), '')
  assert.equal(focusToRestore('btn-view-prompt', { tag: 'INPUT', id: 'mm-search' }), '')
  assert.equal(focusToRestore('', { tag: 'BODY', id: '' }), '')
})

test('selfReviewHtml shows the wakes left and the interval in an editable field', () => {
  const html = selfReviewHtml({ selfReviewEveryWakes: 50, wakesUntilSelfReview: 7, compactPending: false })
  assert.match(html, /in 7 wakes/)
  assert.match(html, /id="self-review-every"[^>]*value="50"/)
  assert.match(html, /<button type="button"[^>]*data-action="save-self-review-every"/)
  assert.doesNotMatch(html, /compact/)
})

test('selfReviewHtml says when a self-review is due and when a /compact is owed', () => {
  assert.match(selfReviewHtml({ selfReviewEveryWakes: 3, wakesUntilSelfReview: 1 }), /in 1 wake /)
  const html = selfReviewHtml({ selfReviewEveryWakes: 3, wakesUntilSelfReview: 0, compactPending: true })
  assert.match(html, /due now; \/compact owed on the next idle wake/)
  assert.match(selfReviewHtml({ selfReviewEveryWakes: 3, wakesUntilSelfReview: 0, selfReviewWaitsForCheck: true }), /due once the next check completes/)
})

test('selfReviewHtml falls back to the default when the clock status has no interval', () => {
  const html = selfReviewHtml({})
  assert.match(html, /in 50 wakes/)
  assert.match(html, /value="50"/)
})
