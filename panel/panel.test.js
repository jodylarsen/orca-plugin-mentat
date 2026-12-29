import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { confirmStep, createConfirmGate, describeConfirm } from './confirm.js'
import {
  applyActiveFilter,
  buildBriefingRequest,
  formatOptionLines,
  leftOutByActiveFilter,
  promptApplyBlocker,
  promptApplyRequest,
  focusToRestore,
  hiddenByActiveFilter,
  promptPickerModel,
  promptShortName,
  promptVersionLabel,
  sanitizeUiState,
  selectionAfterActiveFilter
} from './logic.js'
import {
  activePromptCardHtml,
  applyReviewHtml,
  currentViewHtml,
  promptApprovalHtml,
  proposalActionKey,
  proposalViewHtml
} from './prompt-proposals.js'
import { buildVisibleTree, pauseButtonHtml, pausesUnreadHtml, pauseToast, resolveVisibleRelationships, unseenPausesHtml } from './mindmap.js'
import { selfReviewHtml, supervisorTargetSelectHtml } from './views.js'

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
const V4 = 'supervisor-prompt-v4.txt'
const REVIEW = {
  version: V4,
  sha256: SHA,
  chars: 1234,
  activeVersion: 'supervisor-prompt-v3',
  problems: [],
  notes: [],
  diff: VIEW.diff,
  truncated: false
}
const card = (ui) => activePromptCardHtml(CLOCK, promptPickerModel(CLOCK, ui), ui)

test('prompt picker: with nothing picked the active version is selected; it can be viewed, not applied', () => {
  const m = promptPickerModel(CLOCK, { selected: '', viewed: [], apply: null })
  assert.equal(m.selected, 'supervisor-prompt-v3.txt')
  assert.equal(m.canView, true)
  assert.equal(m.canApply, false)
  assert.equal(m.review, null)
  assert.match(m.hint, /View opens the selected version in an Orca editor tab/)
  assert.deepEqual(promptPickerModel(CLOCK, undefined), m)
})

test('prompt picker: Apply is on only for the selected version, once it was opened with View', () => {
  assert.equal(promptPickerModel(CLOCK, { selected: V4, viewed: [] }).canApply, false)
  assert.equal(promptPickerModel(CLOCK, { selected: V4, viewed: ['supervisor-prompt-v3.txt'] }).canApply, false)
  const viewed = promptPickerModel(CLOCK, { selected: V4, viewed: [V4] })
  assert.equal(viewed.selected, V4)
  assert.equal(viewed.canApply, true)
  assert.match(viewed.hint, /nothing is used until you press Apply and confirm/)
  // A refresh in which the version is gone: back to the active one, which was not viewed.
  const gone = promptPickerModel({ ...CLOCK, promptVersions: CLOCK.promptVersions.slice(1) }, { selected: V4, viewed: [V4], apply: REVIEW })
  assert.equal(gone.selected, 'supervisor-prompt-v3.txt')
  assert.equal(gone.canApply, false)
  assert.equal(gone.review, null)
})

test('prompt picker: a review belongs to the version it was read for', () => {
  assert.deepEqual(promptPickerModel(CLOCK, { selected: V4, viewed: [V4], apply: REVIEW }).review, REVIEW)
  assert.equal(promptPickerModel(CLOCK, { selected: 'supervisor-prompt-v3.txt', viewed: [V4], apply: REVIEW }).review, null)
})

test('prompt picker: two files with one label, the active file is the one selected', () => {
  const versions = [
    { name: 'supervisor-prompt-v3.txt', label: 'supervisor-prompt-v3', text: '' },
    { name: 'supervisor-prompt-v3.md', label: 'supervisor-prompt-v3', text: '' }
  ]
  const clock = { ...CLOCK, promptVersions: versions, activePromptVersion: 'supervisor-prompt-v3', activePromptFile: 'supervisor-prompt-v3.md' }
  assert.equal(promptPickerModel(clock, {}).selected, 'supervisor-prompt-v3.md')
  // Without the file name the label still decides, as before.
  assert.equal(promptPickerModel({ ...clock, activePromptFile: undefined }, {}).selected, 'supervisor-prompt-v3.txt')
})

test('prompt picker: when the active prompt is not in the list, the first entry is selected and can be viewed', () => {
  // A current.txt that is a file of its own, or an approved file that was deleted: no option matches.
  const m = promptPickerModel({ ...CLOCK, activePromptVersion: 'current' }, {})
  assert.equal(m.selected, V4)
  assert.equal(m.canView, true)
  assert.equal(m.canApply, false)
  const empty = promptPickerModel({ ...CLOCK, promptVersions: [] }, {})
  assert.equal(empty.selected, '')
  assert.equal(empty.canView, false)
  assert.equal(empty.hint, '')
})

test('Active Prompt card: no prompt text and no text box, only the picker and its buttons', () => {
  const html = card({ selected: '', viewed: [], apply: null })
  assert.doesNotMatch(html, /<textarea/i)
  assert.doesNotMatch(html, /prompt-editor/)
  assert.doesNotMatch(html, /approved v3 text/)
  assert.doesNotMatch(html, /__custom__|Custom \(new version\)|Start from active prompt/)
  assert.match(html, /Active Prompt \(v3\)/)
  assert.match(html, /<option value="supervisor-prompt-v3.txt" selected>v3<\/option>/)
  assert.match(html, /<option value="__builtin__" >default \(built-in\)<\/option>/)
  assert.match(html, /data-action="view-prompt-version"[^>]*>View</)
  assert.doesNotMatch(html, /data-action="view-prompt-version"[^>]* disabled/)
  assert.match(html, /data-action="new-prompt-version"[^>]*>New version</)
  assert.match(html, /data-action="apply-prompt-version"[^>]* disabled>Apply</)
})

test('Active Prompt card: Apply is enabled for a viewed version; names are escaped', () => {
  assert.doesNotMatch(card({ selected: V4, viewed: [V4] }), /data-action="apply-prompt-version"[^>]* disabled/)
  const evil = { ...CLOCK, promptVersions: [{ name: '"><img src=x>', label: '<b>v9</b>' }] }
  const html = activePromptCardHtml(evil, promptPickerModel(evil, {}), {})
  assert.doesNotMatch(html, /<img|<b>v9/)
  assert.match(html, /&lt;b&gt;v9&lt;\/b&gt;/)
})

test('Apply confirmation: names the version and its size, lists the changes, and has Confirm and Cancel', () => {
  const html = applyReviewHtml(promptPickerModel(CLOCK, { selected: V4, viewed: [V4], apply: REVIEW }))
  assert.match(html, /Apply v4: 1234 characters/)
  assert.match(html, /as saved on disk now/)
  assert.match(html, /Changes against v3: 1 added, 1 removed/)
  assert.match(html, /diff-del">- old &lt;line&gt;</)
  assert.match(html, /data-action="confirm-apply-prompt">Confirm apply</)
  assert.match(html, /data-action="cancel-apply-prompt"/)
  assert.doesNotMatch(html, /<textarea/i)
  assert.equal(applyReviewHtml(promptPickerModel(CLOCK, { selected: V4, viewed: [V4], apply: null })), '')
  assert.equal(applyReviewHtml(promptPickerModel(CLOCK, { selected: 'supervisor-prompt-v3.txt', viewed: [V4], apply: REVIEW })), '')
})

test('Apply confirmation: problems block Confirm; a size note and a cut diff do not', () => {
  const withReview = (review) => applyReviewHtml(promptPickerModel(CLOCK, { selected: V4, viewed: [V4], apply: review }))
  const bad = withReview({ ...REVIEW, problems: ['Prompt must contain <{cycle}>'] })
  assert.match(bad, /data-action="confirm-apply-prompt"[^>]* disabled/)
  assert.match(bad, /Prompt must contain &lt;\{cycle\}&gt;/)
  assert.match(withReview({ ...REVIEW, sha256: '' }), /data-action="confirm-apply-prompt"[^>]* disabled/)
  const noted = withReview({ ...REVIEW, notes: ['Prompt is 1234 characters; the size budget is 1000. You can still apply it.'], truncated: true })
  assert.doesNotMatch(noted, /data-action="confirm-apply-prompt"[^>]* disabled/)
  assert.match(noted, /size budget is 1000/)
  assert.match(noted, /cut at 3 lines, but the whole file is in the editor tab/)
  assert.doesNotMatch(noted, /cannot be approved/)
})

test('Apply sends the hash of the review on screen, only for the selected, viewed version', () => {
  const ui = { selected: V4, viewed: [V4], apply: REVIEW }
  const m = promptPickerModel(CLOCK, ui)
  assert.deepEqual(promptApplyRequest(m, V4), { version: V4, sha256: SHA })
  // The picker on screen shows another version, the version was never viewed, or nothing was reviewed.
  assert.equal(promptApplyRequest(m, 'supervisor-prompt-v3.txt'), null)
  assert.equal(promptApplyRequest(promptPickerModel(CLOCK, { ...ui, viewed: [] }), V4), null)
  assert.equal(promptApplyRequest(promptPickerModel(CLOCK, { ...ui, apply: null }), V4), null)
  assert.equal(promptApplyRequest(promptPickerModel(CLOCK, { ...ui, apply: { ...REVIEW, version: 'supervisor-prompt-v3.txt' } }), V4), null)
  // A review with problems, or without a real hash, is never sent.
  assert.equal(promptApplyRequest(promptPickerModel(CLOCK, { ...ui, apply: { ...REVIEW, problems: ['empty'] } }), V4), null)
  assert.equal(promptApplyRequest(promptPickerModel(CLOCK, { ...ui, apply: { ...REVIEW, sha256: 'abc' } }), V4), null)
})

test('when Apply does not go on it says why', () => {
  const viewed = promptPickerModel(CLOCK, { selected: V4, viewed: [V4] })
  assert.equal(promptApplyBlocker(viewed, V4), '')
  assert.match(promptApplyBlocker(viewed, 'supervisor-prompt-v3.txt'), /another version is selected/)
  assert.match(promptApplyBlocker(promptPickerModel(CLOCK, { selected: V4, viewed: [] }), V4), /Press View to open the selected version first/)
  assert.match(promptApplyBlocker(promptPickerModel({ ...CLOCK, promptVersions: [] }, {}), ''), /No prompt version is selected/)
  assert.match(promptApplyBlocker(null, V4), /No prompt version is selected/)
})

test('the panel asks the worker to open a version by name and holds no prompt text box', () => {
  const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
  const app = read('./app.js')
  assert.match(app, /api\.plugin\.request\('supervisor\.openPromptVersion', \{ version \}\)/)
  assert.match(app, /api\.plugin\.request\('supervisor\.newPromptVersion', \{\}\)/)
  for (const source of [app, read('./views.js'), read('./prompt-proposals.js'), read('./logic.js')]) {
    assert.doesNotMatch(source, /<textarea[^>]*prompt|prompt-editor|supervisor\.promptText|__custom__/)
  }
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

// ---- Agents tab: what the Show Active filter leaves out ----

test('active filter: an excluded project is left out when the filter is on, shown when it is off', () => {
  const node = { kind: 'project', excluded: true }
  assert.equal(hiddenByActiveFilter(node, true), true)
  assert.equal(hiddenByActiveFilter(node, false), false)
})

test('active filter: a project hidden in the Orca sidebar is left out when the filter is on, shown when it is off', () => {
  const node = { kind: 'project', hiddenInOrca: true }
  assert.equal(hiddenByActiveFilter(node, true), true)
  assert.equal(hiddenByActiveFilter(node, false), false)
})

test('active filter: a project with neither flag is unaffected, and a missing flag means not hidden', () => {
  assert.equal(hiddenByActiveFilter({ kind: 'project', excluded: false, hiddenInOrca: false }, true), false)
  assert.equal(hiddenByActiveFilter({ kind: 'project' }, true), false)
  assert.equal(hiddenByActiveFilter({ kind: 'project', excluded: undefined, hiddenInOrca: undefined }, true), false)
  assert.equal(hiddenByActiveFilter({ kind: 'project', excluded: null, hiddenInOrca: null }, true), false)
  assert.equal(hiddenByActiveFilter({ kind: 'project' }, false), false)
  assert.equal(hiddenByActiveFilter(undefined, true), false)
})

test('active filter: only project nodes carry the flags', () => {
  assert.equal(hiddenByActiveFilter({ kind: 'agent', excluded: true, hiddenInOrca: true }, true), false)
  assert.equal(hiddenByActiveFilter({ kind: 'root', hiddenInOrca: true }, true), false)
})

function activeFilterSnapshot() {
  const node = (id, kind, extra = {}) => ({ id, kind, label: id, state: 'idle', childrenIds: [], ...extra })
  const busy = { workingChildren: 1 }
  return {
    rootId: 'root',
    nodes: {
      root: node('root', 'root', { childrenIds: ['sup'] }),
      sup: node('sup', 'supervisor', { parentId: 'root', childrenIds: ['p-plain', 'p-excluded', 'p-hidden'] }),
      'p-plain': node('p-plain', 'project', { parentId: 'sup', metrics: busy, childrenIds: ['a-plain'] }),
      'a-plain': node('a-plain', 'agent', { parentId: 'p-plain', state: 'working' }),
      'p-excluded': node('p-excluded', 'project', { parentId: 'sup', excluded: true }),
      'p-hidden': node('p-hidden', 'project', { parentId: 'sup', hiddenInOrca: true, metrics: busy, childrenIds: ['a-hidden'] }),
      'a-hidden': node('a-hidden', 'agent', { parentId: 'p-hidden', state: 'working' })
    }
  }
}

function visibleWith(showActive, search = '') {
  const snapshot = activeFilterSnapshot()
  return buildVisibleTree(snapshot, { expanded: new Set(Object.keys(snapshot.nodes)), search, showActive })
}

test('visible tree: Show Active leaves out excluded and Orca-hidden projects and their working agents', () => {
  const { visibleIds } = visibleWith(true)
  assert.deepEqual([...visibleIds].sort(), ['a-plain', 'p-plain', 'root', 'sup'])
})

test('visible tree: with Show Active off, excluded and Orca-hidden projects and their agents are shown', () => {
  const { visibleIds } = visibleWith(false)
  assert.deepEqual([...visibleIds].sort(), ['a-hidden', 'a-plain', 'p-excluded', 'p-hidden', 'p-plain', 'root', 'sup'])
})

test('visible tree: a search match does not bring back a project Show Active leaves out', () => {
  assert.deepEqual([...visibleWith(true, 'hidden').visibleIds].sort(), ['root'])
  assert.ok(visibleWith(false, 'hidden').visibleIds.has('a-hidden'))
})

test('visible tree: links to a project Show Active leaves out are not drawn or counted', () => {
  const rels = [
    { fromId: 'a-plain', toId: 'a-hidden', kind: 'mail', count: 1, active: true, label: '1 mail' },
    { fromId: 'sup', toId: 'a-plain', kind: 'dispatch', count: 1, active: true, label: '1 dispatch' }
  ]
  const on = visibleWith(true)
  assert.deepEqual(
    resolveVisibleRelationships(rels, on.visibleIds, on.collapsedAncestors).map((r) => `${r.fromId}->${r.toId}`),
    ['sup->a-plain']
  )
  const off = visibleWith(false)
  assert.equal(resolveVisibleRelationships(rels, off.visibleIds, off.collapsedAncestors).length, 2)
})

test('selection: cleared when Show Active leaves the selected project or its agent out, kept otherwise', () => {
  const { nodes } = activeFilterSnapshot()
  for (const id of ['p-excluded', 'p-hidden', 'a-hidden']) {
    assert.equal(selectionAfterActiveFilter(id, nodes, true), null, id)
    assert.equal(selectionAfterActiveFilter(id, nodes, false), id, id)
  }
  assert.equal(selectionAfterActiveFilter('a-plain', nodes, true), 'a-plain')
  assert.equal(selectionAfterActiveFilter('p-plain', nodes, true), 'p-plain')
  assert.equal(selectionAfterActiveFilter(null, nodes, true), null)
  // A node the snapshot no longer has is not this function's to clear.
  assert.equal(selectionAfterActiveFilter('gone', nodes, true), 'gone')
  assert.equal(selectionAfterActiveFilter('a-plain', undefined, true), 'a-plain')
})

// A worker is nested under its coordinator, which may belong to another project: the filter goes
// by the project a session belongs to (`projectId`), not by where it sits in the tree.
function crossProjectSnapshot() {
  const node = (id, kind, extra = {}) => ({ id, kind, label: id, state: 'idle', childrenIds: [], ...extra })
  const session = (id, projectId, parentId, extra = {}) =>
    node(id, 'agent', { state: 'working', projectId, parentId, ...extra })
  return {
    rootId: 'sup',
    nodes: {
      sup: node('sup', 'supervisor', { parentId: null, childrenIds: ['p-shown', 'p-hidden', 'p-excluded'] }),
      'p-shown': node('p-shown', 'project', { parentId: 'sup', metrics: { workingChildren: 3 }, childrenIds: ['coord-shown'] }),
      'p-hidden': node('p-hidden', 'project', {
        parentId: 'sup',
        hiddenInOrca: true,
        metrics: { workingChildren: 2 },
        childrenIds: ['coord-hidden']
      }),
      'p-excluded': node('p-excluded', 'project', { parentId: 'sup', excluded: true }),
      'coord-shown': session('coord-shown', 'p-shown', 'p-shown', { childrenIds: ['worker-hidden'] }),
      // Belongs to the hidden project, nested under a coordinator of the shown one.
      'worker-hidden': session('worker-hidden', 'p-hidden', 'coord-shown'),
      'coord-hidden': session('coord-hidden', 'p-hidden', 'p-hidden', { childrenIds: ['worker-shown'] }),
      // Belongs to the shown project, nested under a coordinator of the hidden one.
      'worker-shown': session('worker-shown', 'p-shown', 'coord-hidden', { childrenIds: ['grandchild-shown'] }),
      'grandchild-shown': session('grandchild-shown', 'p-shown', 'worker-shown')
    }
  }
}

test('active filter: a session is left out by its own project, not by the project it is nested under', () => {
  const { nodes } = crossProjectSnapshot()
  assert.equal(leftOutByActiveFilter(nodes['worker-shown'], nodes, true), false)
  assert.equal(leftOutByActiveFilter(nodes['grandchild-shown'], nodes, true), false)
  assert.equal(leftOutByActiveFilter(nodes['worker-hidden'], nodes, true), true)
  assert.equal(leftOutByActiveFilter(nodes['coord-hidden'], nodes, true), true)
  assert.equal(leftOutByActiveFilter(nodes['coord-shown'], nodes, true), false)
  assert.equal(leftOutByActiveFilter(nodes.sup, nodes, true), false)
  for (const id of Object.keys(nodes)) assert.equal(leftOutByActiveFilter(nodes[id], nodes, false), false, id)
})

test('active filter: a session without projectId goes by the nearest project above it', () => {
  const nodes = {
    p: { id: 'p', kind: 'project', hiddenInOrca: true, childrenIds: ['a'] },
    a: { id: 'a', kind: 'agent', parentId: 'p', childrenIds: ['b'] },
    b: { id: 'b', kind: 'agent', parentId: 'a', childrenIds: [] },
    orphan: { id: 'orphan', kind: 'agent', childrenIds: [] }
  }
  assert.equal(leftOutByActiveFilter(nodes.b, nodes, true), true)
  assert.equal(leftOutByActiveFilter(nodes.orphan, nodes, true), false)
})

test('active filter: a shown worker whose coordinator is left out moves under its own project', () => {
  const snapshot = crossProjectSnapshot()
  const before = JSON.stringify(snapshot)

  const view = applyActiveFilter(snapshot, true)

  assert.deepEqual(Object.keys(view.nodes).sort(), ['coord-shown', 'grandchild-shown', 'p-shown', 'sup', 'worker-shown'])
  assert.deepEqual(view.nodes.sup.childrenIds, ['p-shown'])
  assert.deepEqual(view.nodes['p-shown'].childrenIds, ['coord-shown', 'worker-shown'])
  assert.equal(view.nodes['worker-shown'].parentId, 'p-shown')
  // Its own subtree stays with it; the hidden project's worker is gone from the shown coordinator.
  assert.deepEqual(view.nodes['worker-shown'].childrenIds, ['grandchild-shown'])
  assert.equal(view.nodes['grandchild-shown'].parentId, 'worker-shown')
  assert.deepEqual(view.nodes['coord-shown'].childrenIds, [])
  assert.equal(view.rootId, 'sup')
  assert.equal(JSON.stringify(snapshot), before, 'the snapshot itself is not changed')
  assert.equal(applyActiveFilter(view, true), view, 'filtering twice changes nothing')
})

test('active filter: with the filter off, or nothing to leave out, the snapshot is returned as it is', () => {
  const snapshot = crossProjectSnapshot()
  assert.equal(applyActiveFilter(snapshot, false), snapshot)
  const plain = { rootId: 'sup', nodes: { sup: { id: 'sup', kind: 'supervisor', childrenIds: [] } } }
  assert.equal(applyActiveFilter(plain, true), plain)
  assert.equal(applyActiveFilter(undefined, true), undefined)
  assert.deepEqual(applyActiveFilter({ rootId: 'x' }, true), { rootId: 'x' })
})

test('visible tree: sessions follow their own project across a coordinator in another project', () => {
  const snapshot = crossProjectSnapshot()
  const all = new Set(Object.keys(snapshot.nodes))
  const on = buildVisibleTree(snapshot, { expanded: all, search: '', showActive: true })
  assert.deepEqual([...on.visibleIds].sort(), ['coord-shown', 'grandchild-shown', 'p-shown', 'sup', 'worker-shown'])

  const rels = [
    { fromId: 'coord-shown', toId: 'worker-hidden', kind: 'dispatch', count: 1, active: true, label: '1 dispatch' },
    { fromId: 'coord-hidden', toId: 'worker-shown', kind: 'dispatch', count: 1, active: true, label: '1 dispatch' },
    { fromId: 'worker-shown', toId: 'grandchild-shown', kind: 'dispatch', count: 1, active: true, label: '1 dispatch' }
  ]
  assert.deepEqual(
    resolveVisibleRelationships(rels, on.visibleIds, on.collapsedAncestors).map((r) => `${r.fromId}->${r.toId}`),
    ['worker-shown->grandchild-shown']
  )

  const off = buildVisibleTree(snapshot, { expanded: all, search: '', showActive: false })
  assert.equal(off.visibleIds.size, all.size)
})

test('selection: follows the session\'s own project across a coordinator in another project', () => {
  const { nodes } = crossProjectSnapshot()
  assert.equal(selectionAfterActiveFilter('worker-shown', nodes, true), 'worker-shown')
  assert.equal(selectionAfterActiveFilter('grandchild-shown', nodes, true), 'grandchild-shown')
  assert.equal(selectionAfterActiveFilter('worker-hidden', nodes, true), null)
  assert.equal(selectionAfterActiveFilter('coord-hidden', nodes, true), null)
  assert.equal(selectionAfterActiveFilter('worker-hidden', nodes, false), 'worker-hidden')
})

test('prompt names: .md and .txt are both stripped from a label and a short name', () => {
  assert.equal(promptVersionLabel('supervisor-prompt-v3.md'), 'supervisor-prompt-v3')
  assert.equal(promptVersionLabel('supervisor-prompt-v3.txt'), 'supervisor-prompt-v3')
  assert.equal(promptVersionLabel('supervisor-prompt-proposal-12.MD'), 'supervisor-prompt-proposal-12')
  assert.equal(promptVersionLabel('supervisor-prompt-v3'), 'supervisor-prompt-v3')
  assert.equal(promptVersionLabel(undefined), '')
  assert.equal(promptShortName('supervisor-prompt-v3.md'), 'v3')
  assert.equal(promptShortName('supervisor-prompt-v3.txt'), 'v3')
  assert.equal(promptShortName('supervisor-prompt-default (built-in)'), 'default (built-in)')
})

test('Active Prompt card and views: a .md version or proposal is shown without its extension', () => {
  const clock = {
    ...CLOCK,
    activePromptVersion: 'supervisor-prompt-v5',
    promptVersions: [{ name: 'supervisor-prompt-v5.md', label: 'supervisor-prompt-v5' }, ...CLOCK.promptVersions]
  }
  const model = promptPickerModel(clock, { selected: 'supervisor-prompt-v5.md', viewed: ['supervisor-prompt-v5.md'] })
  assert.equal(model.selected, 'supervisor-prompt-v5.md')
  assert.equal(model.canApply, true)
  const card = activePromptCardHtml(clock, model)
  assert.match(card, /<option value="supervisor-prompt-v5.md" selected>v5<\/option>/)
  assert.match(card, /Active Prompt \(v5\)/)

  const proposal = { ...PROPOSAL, fileName: 'supervisor-prompt-proposal-12.md' }
  const list = promptApprovalHtml({ promptProposals: [proposal] }, {})
  assert.match(list, /<b>proposal-12<\/b>/)
  assert.match(list, /data-proposal-file="supervisor-prompt-proposal-12.md"/)
  assert.match(proposalViewHtml({ promptProposals: [proposal] }, { view: { ...VIEW, fileName: proposal.fileName } }), /Proposal proposal-12</)

  const currentView = { ...VIEW, fileName: 'supervisor-prompt-v9.md', approvedVersion: 'supervisor-prompt-v8' }
  assert.match(currentViewHtml({ unapprovedPrompt: { message: 'm', remedies: ['review'] } }, { currentView }), /current\.txt now: v9</)
})

test('supervisor session picker: home first, then each project with its mentat option and sessions', () => {
  const html = supervisorTargetSelectHtml({
    supervisorTarget: 'session:term_1',
    supervisorTargets: [
      { id: 'p1', name: 'alpha <b>', canHostMentat: true, sessions: [{ handle: 'term_1', label: 'main · Codex (idle)' }] },
      { id: 'f1', name: 'notes', canHostMentat: false, sessions: [] }
    ]
  })
  assert.match(html, /id="supervisor-target-select"/)
  assert.ok(html.indexOf('value=""') < html.indexOf('<optgroup'))
  assert.match(html, /<optgroup label="alpha &lt;b&gt;">/)
  assert.match(html, /<option value="project:p1"[^>]*>alpha &lt;b&gt;: its &quot;mentat&quot; worktree<\/option>/)
  assert.match(html, /<option value="session:term_1"[^>]* selected>/)
  // A folder project with no session offers nothing, so it gets no group.
  assert.doesNotMatch(html, /label="notes"/)
  assert.doesNotMatch(html, /alpha <b>/)
})

test('supervisor session picker: a pick that is no longer offered stays shown, marked', () => {
  const gone = supervisorTargetSelectHtml({ supervisorTarget: 'session:term_9', supervisorTargets: [] })
  assert.match(gone, /<option value="session:term_9"[^>]* selected>term_9 \(not connected\)<\/option>/)
  const none = supervisorTargetSelectHtml({ supervisorTarget: '', supervisorTargets: [] })
  assert.match(none, /<option value=""[^>]* selected>Supervisor home \(default\)<\/option>/)
})

test('pauses that could not be read are not shown as nothing paused', () => {
  const node = { id: 'agent:1', kind: 'agent', label: 'A', terminalHandle: 'term_1' }
  const unread = { paused: { projects: [], agents: [], error: 'Corrupt paused.json: <x>' }, nodes: { 'agent:1': node } }
  const html = pauseButtonHtml(node, unread)
  assert.match(html, / disabled/)
  assert.match(html, /title="[^"]*not known/)
  assert.doesNotMatch(html, /Pause supervision/)
  assert.match(pausesUnreadHtml(unread.paused), /role="alert"[\s\S]*Corrupt paused\.json: &lt;x&gt;/)
  assert.equal(pausesUnreadHtml({ projects: [], agents: [] }), '')
  assert.doesNotMatch(pauseButtonHtml(node, { paused: { projects: [], agents: [] }, nodes: unread.nodes }), / disabled/)
})

test('a session paused with something else says with what, and offers no resume of its own', () => {
  const node = { id: 'agent:1', kind: 'agent', label: 'A', paused: true }
  assert.match(pauseButtonHtml({ ...node, pausedBy: 'coordinator' }, {}), /title="Paused with its coordinator" disabled/)
  assert.match(pauseButtonHtml({ ...node, pausedBy: 'project' }, {}), /title="Paused by parent project" disabled/)
  assert.match(pauseButtonHtml(node, {}), /title="Resume supervision" >/)
})

test('a pause button names the session its node showed', () => {
  const snap = { paused: { projects: [], agents: [] }, nodes: {} }
  assert.match(pauseButtonHtml({ id: 'agent:1', kind: 'agent', label: 'A', terminalHandle: 'term_1', sessionId: 's"1' }, snap), / data-pause-session="s&quot;1"/)
  assert.doesNotMatch(pauseButtonHtml({ id: 'project:1', kind: 'project', label: 'A' }, snap), /data-pause-session/)
})

test('the answer to a pause says when the session is no longer listed', () => {
  assert.equal(pauseToast({ paused: true }, 'term_1'), 'Paused supervision for term_1')
  assert.equal(pauseToast({ paused: false }, 'term_1'), 'Resumed supervision for term_1')
  assert.match(pauseToast({ paused: true, notListed: true }, 'term_1'), /^Stored the pause for term_1, but Orca no longer lists that session/)
})

test('paused sessions the tree does not show can be seen and resumed', () => {
  assert.equal(unseenPausesHtml(undefined), '')
  const html = unseenPausesHtml([{ id: 'term_1', label: '<b>Fix the parser</b>', gone: true }, { id: 'term_2"', label: 'Other', gone: false }])
  assert.match(html, /&lt;b&gt;Fix the parser&lt;\/b&gt;<\/span>\s*<span class="mm-badge">terminal gone/)
  assert.match(html, /data-pause-kind="agent" data-pause-id="term_1" data-pause-to="resumed"/)
  assert.match(html, /not shown in the tree/)
  assert.doesNotMatch(html, /<b>|term_2""/)
})
