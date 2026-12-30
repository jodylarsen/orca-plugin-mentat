import test from 'node:test'
import assert from 'node:assert/strict'
import { applyField, draftProblems, newLensId, reviewProcessHtml, statusParts } from './review-process.js'

const XSS = '<img src=x onerror="alert(1)">'
const LIMITS = { lenses: 8, lensTitleChars: 80, lensInstructionChars: 1200, extraInstructionChars: 2000, wholeRoundCap: 10, deltaReviewCap: 20, reviewers: 3 }
const process = (over = {}) => ({
  schema: 1,
  lenses: [
    { id: 'break-it', title: 'Break it', instructions: 'Assume it is wrong.', enabled: true },
    { id: 'claims', title: 'Claims', instructions: 'Check each claim.', enabled: false }
  ],
  reviewers: { codex: true, claude: true, google: false },
  minReviewers: 2,
  wholeRoundCap: 3,
  deltaReviewCap: 5,
  blocking: { beforeCap: ['critical', 'high', 'medium', 'low'], atCap: ['critical', 'high'], delta: ['critical', 'high'] },
  extraInstructions: '',
  ...over
})
const view = (over = {}) => ({
  process: process(),
  defaults: process(),
  errors: [],
  stored: true,
  revision: 'r1',
  reviewers: [
    { name: 'codex', label: 'Codex', configured: true },
    { name: 'claude', label: 'Claude', configured: true },
    { name: 'google', label: 'Google', configured: false }
  ],
  limits: LIMITS,
  ...over
})

test('review process: shows reviewers, stances, rounds and what blocks, with Save off until something is edited', () => {
  const html = reviewProcessHtml(view(), {})
  assert.match(html, /Review process/)
  assert.match(html, /data-review-field="reviewer" data-key="codex" checked/)
  assert.match(html, /data-review-field="reviewer" data-key="google" >/)
  assert.match(html, /no command set in the plugin settings/)
  assert.match(html, /value="Break it"/)
  assert.match(html, />Assume it is wrong\.<\/textarea>/)
  assert.match(html, /data-review-field="lens-enabled" data-index="0" checked/)
  assert.match(html, /data-review-field="lens-enabled" data-index="1" >/)
  assert.match(html, /data-review-field="round-cap"[^>]*value="3"/)
  assert.match(html, /data-key="atCap" data-severity="high" checked/)
  assert.match(html, /data-key="atCap" data-severity="medium" >/)
  assert.match(html, /data-review-action="save" disabled/)
  assert.match(html, /data-review-action="discard" disabled/)
  assert.match(html, />Saved</)
})

test('review process: Critical cannot be unticked at any stage', () => {
  const html = reviewProcessHtml(view(), {})
  assert.equal(html.match(/data-severity="critical" checked disabled/g).length, 3)
  const p = process()
  for (const key of ['beforeCap', 'atCap', 'delta']) assert.equal(applyField(p, { field: 'blocking', key, severity: 'critical', value: false }), p)
})

test('review process: an edited form says so, shows the draft and enables Save', () => {
  const draft = applyField(process(), { field: 'round-cap', value: '5' })
  const html = reviewProcessHtml(view(), { draft })
  assert.match(html, /Edited, not saved/)
  assert.match(html, /data-review-field="round-cap"[^>]*value="5"/)
  assert.match(html, /data-review-action="save">Save</)
  assert.match(html, /data-review-action="discard">/)
})

test('review process: says when the process is in force by default, and shows the stored file\'s problems', () => {
  assert.match(reviewProcessHtml(view({ stored: false }), {}), />Defaults</)
  const html = reviewProcessHtml(view({ errors: [`bad ${XSS}`] }), {})
  assert.ok(!html.includes(XSS))
  assert.match(html, /c-error">bad &lt;img/)
  assert.match(html, /so no review runs/)
  assert.match(html, /data-review-action="save">Save</, 'a stored file with problems is repaired by saving the form as shown')
  assert.equal(statusParts(view({ errors: ['bad'] }), {}).canSave, true)
  assert.equal(statusParts(view({ errors: ['bad'] }), { busy: 'save' }).canSave, false)
  assert.ok(!reviewProcessHtml(view(), {}).includes('so no review runs'))
})

test('review process: warns when fewer reviewers are on than the process needs', () => {
  assert.match(reviewProcessHtml(view(), {}), /2 configured and on</)
  const draft = applyField(process(), { field: 'reviewer', key: 'claude', value: false })
  assert.match(reviewProcessHtml(view(), { draft }), /c-error">1 configured and on: a review will not run/)
})

test('statusParts: what is redrawn after an edit agrees with the whole form', () => {
  const clean = statusParts(view(), {})
  assert.deepEqual({ state: clean.state, canSave: clean.canSave, canDiscard: clean.canDiscard, canAddLens: clean.canAddLens, problems: clean.problems }, { state: 'Saved', canSave: false, canDiscard: false, canAddLens: true, problems: '' })
  const draft = applyField(process(), { field: 'lens-add' })
  const edited = statusParts(view(), { draft })
  assert.equal(edited.state, 'Edited, not saved')
  assert.equal(edited.canSave, false, 'a stance without a name cannot be saved')
  assert.equal(edited.canDiscard, true)
  assert.match(edited.problems, /Stance 3 needs a name\./)
  const html = reviewProcessHtml(view(), { draft })
  assert.ok(html.includes(`<div data-review-part="problems">${edited.problems}</div>`))
  assert.ok(html.includes(`<span data-review-part="reviewerCount">${edited.reviewerCount}</span>`))
  assert.ok(html.includes(`data-review-part="state">${edited.state}<`))
  assert.deepEqual(edited.reviewerStates, [{ name: 'codex', text: 'takes part' }, { name: 'claude', text: 'takes part' }, { name: 'google', text: 'no command set in the plugin settings' }])
  const off = statusParts(view(), { draft: applyField(process(), { field: 'reviewer', key: 'codex', value: false }) })
  assert.equal(off.reviewerStates[0].text, 'switched off')
  assert.match(reviewProcessHtml(view(), {}), /data-review-reviewer="codex">takes part</)
  assert.match(reviewProcessHtml(view(), {}), /class="card review-process" data-revision="r1"/)
  const named = applyField(applyField(draft, { field: 'lens-title', index: 2, value: 'N' }), { field: 'lens-instructions', index: 2, value: 'I' })
  assert.equal(statusParts(view(), { draft: named }).canSave, true)
  assert.equal(statusParts(view(), { draft: named, busy: 'save' }).canSave, false)
  const full = process({ lenses: Array.from({ length: 8 }, (_, i) => ({ id: `l${i}`, title: 'T', instructions: 'I', enabled: true })) })
  assert.equal(statusParts(view({ process: full }), {}).canAddLens, false)
  assert.match(reviewProcessHtml(view({ process: full }), {}), /data-review-action="add-lens" disabled/)
})

test('review process: escapes every text the owner or a file supplied', () => {
  const p = process({ lenses: [{ id: 'x', title: XSS, instructions: `</textarea>${XSS}`, enabled: true }], extraInstructions: `</textarea>${XSS}` })
  const html = reviewProcessHtml(view({ process: p, reviewers: [{ name: XSS, label: XSS, configured: true }] }), {})
  assert.ok(!html.includes(XSS))
  assert.ok(!html.includes('</textarea><'))
})

test('review process: a busy form disables its controls, and Restore defaults asks for a second press', () => {
  const busy = reviewProcessHtml(view(), { draft: process(), busy: 'save' })
  assert.match(busy, /data-review-action="save" disabled/)
  assert.match(busy, /data-review-field="round-cap"[^>]* disabled/)
  assert.match(reviewProcessHtml(view(), { confirmDefaults: true }), /Press again to restore the defaults/)
  assert.match(reviewProcessHtml(view(), {}), />Restore defaults</)
})

test('review process: without a view it says so', () => {
  assert.match(reviewProcessHtml(undefined, {}), /Not loaded yet/)
})

test('applyField: returns a changed copy and never alters what it was given', () => {
  const p = process()
  const frozen = JSON.stringify(p)
  const cases = [
    [{ field: 'lens-enabled', index: 1, value: true }, (n) => n.lenses[1].enabled === true],
    [{ field: 'lens-title', index: 0, value: 'New' }, (n) => n.lenses[0].title === 'New'],
    [{ field: 'lens-instructions', index: 0, value: 'Do' }, (n) => n.lenses[0].instructions === 'Do'],
    [{ field: 'lens-remove', index: 0 }, (n) => n.lenses.length === 1 && n.lenses[0].id === 'claims'],
    [{ field: 'lens-add' }, (n) => n.lenses.length === 3 && n.lenses[2].id === 'lens-3' && n.lenses[2].enabled],
    [{ field: 'reviewer', key: 'google', value: true }, (n) => n.reviewers.google === true],
    [{ field: 'min-reviewers', value: '3' }, (n) => n.minReviewers === 3],
    [{ field: 'round-cap', value: '4' }, (n) => n.wholeRoundCap === 4],
    [{ field: 'delta-cap', value: '7' }, (n) => n.deltaReviewCap === 7 && n.wholeRoundCap === 3],
    [{ field: 'extra', value: 'Be brief.' }, (n) => n.extraInstructions === 'Be brief.'],
    [{ field: 'blocking', key: 'atCap', severity: 'low', value: true }, (n) => n.blocking.atCap.join() === 'critical,high,low'],
    [{ field: 'blocking', key: 'beforeCap', severity: 'medium', value: false }, (n) => n.blocking.beforeCap.join() === 'critical,high,low']
  ]
  for (const [change, check] of cases) {
    const next = applyField(p, change)
    assert.notEqual(next, p, JSON.stringify(change))
    assert.ok(check(next), JSON.stringify(change))
    assert.equal(JSON.stringify(p), frozen, JSON.stringify(change))
  }
})

test('applyField: ignores a field, lens, reviewer, stage or severity it does not know', () => {
  const p = process()
  for (const change of [
    { field: 'nope', value: 1 },
    { field: 'lens-title', index: 9, value: 'x' },
    { field: 'lens-remove', index: -1 },
    { field: 'lens-title', value: 'x' },
    { field: 'reviewer', key: 'gpt', value: true },
    { field: 'reviewer', key: '__proto__', value: true },
    { field: 'blocking', key: 'never', severity: 'low', value: true },
    { field: 'blocking', key: 'atCap', severity: 'urgent', value: true }
  ]) assert.equal(applyField(p, change), p, JSON.stringify(change))
})

test('newLensId: is unused', () => {
  assert.equal(newLensId([]), 'lens-1')
  assert.equal(newLensId([{ id: 'lens-2' }]), 'lens-3')
  assert.equal(newLensId([{ id: 'a' }, { id: 'lens-3' }]), 'lens-4')
})

test('draftProblems: names what cannot be saved', () => {
  assert.deepEqual(draftProblems(process(), LIMITS), [])
  const bad = process({ lenses: [{ id: 'a', title: ' ', instructions: '', enabled: true }, { id: 'b', title: 'x'.repeat(81), instructions: 'y'.repeat(1201), enabled: true }], extraInstructions: 'z'.repeat(2001), wholeRoundCap: 0, minReviewers: Number('') })
  const problems = draftProblems(bad, LIMITS)
  assert.equal(problems.length, 7)
  const html = reviewProcessHtml(view(), { draft: bad })
  assert.match(html, /Stance 1 needs a name\./)
  assert.match(html, /data-review-action="save" disabled/)
})

test('the delta review cap: shown beside the whole-PR rounds, with its limits, and checked before a save', () => {
  const html = reviewProcessHtml(view({ process: process({ deltaReviewCap: 4 }) }))
  const rounds = html.slice(html.indexOf('data-review-field="round-cap"'), html.indexOf('What blocks'))
  assert.match(rounds, /Delta reviews <input type="number" class="theme-input num-input" data-review-field="delta-cap" min="1" max="20" step="1" value="4">/)
  assert.match(rounds, /the owner decides/)
  assert.match(reviewProcessHtml(view(), { busy: 'save' }), /data-review-field="delta-cap"[^>]* disabled>/)
  assert.deepEqual(draftProblems(process({ deltaReviewCap: 20 }), LIMITS), [])
  for (const bad of [0, 21, 2.5, Number('')]) assert.deepEqual(draftProblems(process({ deltaReviewCap: bad }), LIMITS), ['Delta reviews must be a whole number from 1 to 20.'], String(bad))
  assert.match(reviewProcessHtml(view(), { draft: process({ deltaReviewCap: 0 }) }), /data-review-action="save" disabled/)
})

test('edits the phase 1 cap and models independently of phase 2 and escapes the draft', () => {
  const before = process({ fastModels: { codex: 'sol', claude: 'sonnet', google: 'helium' }, fastRounds: 10, phaseTwoClaude: 'opus' })
  const draft = applyField(before, { field: 'fast-model', key: 'claude', value: XSS })
  assert.equal(before.fastModels.claude, 'sonnet')
  assert.equal(draftProblems(applyField(before, { field: 'phase-two-claude', value: 'a b' }), LIMITS).length, 1)
  const html = reviewProcessHtml(view(), { draft })
  assert.ok(!html.includes(XSS))
  assert.match(html, /phase-two-claude" value="opus"/)
  assert.match(html, /fast-model" data-key="claude" value="&lt;img/)
  assert.equal(draftProblems(applyField(before, { field: 'fast-rounds', value: 11 }), LIMITS).length, 1)
})
