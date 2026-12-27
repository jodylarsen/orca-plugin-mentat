import test from 'node:test'
import assert from 'node:assert/strict'
import { frequencyOptions, nextRunText, ownerBriefingHtml, shownBriefing } from './owner-briefing.js'
import { renderBriefingsView } from './views.js'

const XSS = '<img src=x onerror="alert(1)">'
const T0 = Date.UTC(2031, 0, 2, 3, 4, 5)

const run = (over = {}) => ({ id: 'b-20310102T030405Z', status: 'completed', trigger: 'manual', startedAtMs: T0, finishedAtMs: T0 + 60_000, hasText: true, ...over })
const detail = (over = {}) => ({ run: run(), text: '# Briefing\n\nAll quiet.', truncated: false, followUps: [], assignments: [], proposals: [], ...over })
const view = (over = {}) => ({
  everyHours: 24,
  nextRunAtMs: T0 + 24 * 3_600_000,
  clockRunning: true,
  running: false,
  runs: [run()],
  shown: detail(),
  prompt: { custom: false, problems: [] },
  ...over
})

test('owner briefing: shows the briefing text, its status, the controls and the follow-up box', () => {
  const html = ownerBriefingHtml(view(), {}, T0 + 120_000)
  assert.match(html, /Owner Briefing/)
  assert.match(html, /# Briefing\n\nAll quiet\./)
  assert.match(html, /completed/)
  assert.match(html, /data-briefing-action="run-now"/)
  assert.match(html, /data-briefing-action="view-prompt"/)
  assert.match(html, /data-briefing-action="edit-prompt"/)
  assert.match(html, /id="briefing-every-hours"/)
  assert.match(html, /<option value="24" selected>/)
  assert.match(html, /<form class="ins-form briefing-followup" data-briefing-id="b-20310102T030405Z">/)
  assert.match(html, /<textarea name="text"/)
  // Every button says it is not a submit button, except the form's own.
  for (const m of html.matchAll(/<button\b[^>]*>/g)) assert.match(m[0], /type="(button|submit)"/)
})

test('owner briefing: escapes everything the agent, the owner or a file name supplied', () => {
  const shown = detail({
    run: run({ id: `b-${XSS}`, error: XSS }),
    text: XSS,
    error: XSS,
    followUps: [{ id: `f1${XSS}`, text: XSS, askedAtMs: T0, status: 'answered', answer: XSS, answeredAtMs: T0, error: XSS }],
    assignments: [{ id: XSS, followUpId: XSS, subject: XSS, task: XSS, status: 'failed', atMs: T0, error: XSS, messageId: XSS }]
  })
  const html = ownerBriefingHtml(
    view({ runs: [shown.run, run({ id: `b-2${XSS}`, error: XSS, status: 'failed' })], shown, error: XSS, prompt: { custom: true, problems: [XSS] } }),
    {},
    T0
  )
  assert.equal(html.includes('<img'), false)
  assert.equal(html.includes('onerror="'), false)
  assert.ok(html.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'))
})

test('owner briefing: an unknown status or trigger cannot inject a class or text', () => {
  const html = ownerBriefingHtml(view({ runs: [run({ status: `x" onclick="${XSS}`, trigger: XSS })], shown: null }), {}, T0)
  assert.equal(html.includes('<img'), false)
  assert.equal(html.includes('onclick="'), false)
})

test('owner briefing: before any briefing run it offers Run now and no follow-up box', () => {
  const html = ownerBriefingHtml(view({ everyHours: 0, nextRunAtMs: null, runs: [], shown: null }), {}, T0)
  assert.match(html, /No briefing yet/)
  assert.match(html, /data-briefing-action="run-now"/)
  assert.equal(html.includes('briefing-followup'), false)
  assert.match(html, /<option value="0" selected>/)
  // Without a snapshot field (an older worker) the card is left out.
  assert.equal(ownerBriefingHtml(undefined, {}, T0), '')
})

test('owner briefing: Run now is disabled while a briefing run is in progress, and the last briefing stays shown', () => {
  const html = ownerBriefingHtml(view({ running: true, runs: [run({ id: 'b-20310103T030405Z', status: 'running', hasText: false }), run()] }), {}, T0)
  assert.match(html, /<button type="button" class="mm-btn" id="btn-briefing-run" data-briefing-action="run-now"[^>]* disabled>/)
  assert.match(html, /running/)
  assert.match(html, /All quiet\./)
})

test('owner briefing: a failed or timed-out briefing run shows why', () => {
  const html = ownerBriefingHtml(view({ runs: [run({ status: 'timed-out', error: 'No briefing was written within 30 minutes', hasText: false }), run()] }), {}, T0)
  assert.match(html, /timed out/)
  assert.match(html, /No briefing was written within 30 minutes/)
})

test('owner briefing: the thread shows each follow-up with its answer, and what was handed to the supervisor', () => {
  const shown = detail({
    followUps: [
      { id: 'f1', text: 'Please fix the alpha build.', askedAtMs: T0, status: 'answered', answer: 'Handed to the supervisor.', answeredAtMs: T0 + 5 },
      { id: 'f2', text: 'And beta?', askedAtMs: T0 + 10, status: 'pending' }
    ],
    assignments: [{ id: 'assign-f1-1', followUpId: 'f1', subject: 'Fix the alpha build', task: 'Main is red; fix it.', status: 'sent', atMs: T0 + 6, messageId: 'msg_1' }],
    proposals: []
  })
  const html = ownerBriefingHtml(view({ shown }), {}, T0)
  const order = ['Please fix the alpha build.', 'Handed to the supervisor.', 'And beta?', 'Sent to the supervisor (1)', 'Fix the alpha build', 'Main is red; fix it.']
  let at = -1
  for (const text of order) {
    const next = html.indexOf(text, at + 1)
    assert.ok(next > at, `"${text}" comes after the previous item`)
    at = next
  }
  assert.match(html, /sent/)
  // One follow-up at a time: the box waits for the pending answer.
  assert.match(html, /<button type="submit" class="mm-btn"[^>]* disabled>/)
})

const SHA = 'c'.repeat(64)
const proposal = (over = {}) => ({ file: 'assign-f1-1.json', followUpId: 'f1', subject: 'Fix the alpha build', task: 'Main is red;\nfix it.', sha256: SHA, ...over })

test('owner briefing: a proposed task shows its full text before Send to supervisor and Dismiss, bound to its hash', () => {
  const html = ownerBriefingHtml(view({ shown: detail({ proposals: [proposal()] }) }), {}, T0)
  assert.match(html, /Proposed tasks \(1\)/)
  assert.match(html, /not sent until you press Send to supervisor/)
  const text = html.indexOf('Main is red;\nfix it.')
  const send = html.indexOf('data-briefing-action="send-task"')
  const dismiss = html.indexOf('data-briefing-action="dismiss-task"')
  assert.ok(text > 0 && text < send && send < dismiss, 'the text comes before the buttons')
  // The whole text, never a clipped box.
  assert.match(html, /<div class="pre-box pre-box--full">Main is red;\nfix it\.<\/div>/)
  assert.match(html, new RegExp(`data-briefing-action="send-task" data-briefing-id="b-20310102T030405Z" data-file="assign-f1-1\\.json" data-sha256="${SHA}"`))
  assert.match(html, /Send to supervisor/)
  assert.match(html, /type="button"[^>]*data-briefing-action="dismiss-task"/)
})

test('owner briefing: a proposed task that cannot be shown in full, or has no valid hash, offers Dismiss only', () => {
  const cases = [
    proposal({ subject: '', task: '', sha256: '', problem: 'larger than 65536 bytes, so its full text cannot be shown' }),
    proposal({ sha256: '' }),
    proposal({ sha256: 'not-a-hash"><b>' }),
    proposal({ problem: 'at most 5 tasks can be sent to the supervisor for one briefing (5 sent)' })
  ]
  for (const p of cases) {
    const html = ownerBriefingHtml(view({ shown: detail({ proposals: [p] }) }), {}, T0)
    assert.equal(html.includes('data-briefing-action="send-task"'), false, JSON.stringify(p).slice(0, 80))
    assert.match(html, /data-briefing-action="dismiss-task"/)
    assert.match(html, /cannot be sent/i)
  }
  assert.match(ownerBriefingHtml(view({ shown: detail({ proposals: [cases[0]] }) }), {}, T0), /larger than 65536 bytes/)
})

test('owner briefing: a proposed task with invisible characters names the reason, shows the escapes, and has no Send', () => {
  const p = proposal({ task: 'Fix the\\u{200B}build', sha256: '', problem: 'contains invisible characters (shown as \\u{...})' })
  const html = ownerBriefingHtml(view({ shown: detail({ proposals: [p] }) }), {}, T0)
  assert.equal(html.includes('data-briefing-action="send-task"'), false)
  assert.match(html, /Cannot be sent: contains invisible characters/)
  assert.ok(html.includes('Fix the\\u{200B}build'))
})

test('owner briefing: a proposed task is escaped everywhere, and its buttons wait while one is being sent', () => {
  const p = proposal({ file: `assign-f1-1.json"${XSS}`, followUpId: XSS, subject: XSS, task: XSS, problem: XSS })
  const html = ownerBriefingHtml(view({ shown: detail({ proposals: [p, proposal()] }) }), { busy: 'task' }, T0)
  assert.equal(html.includes('<img'), false)
  assert.match(html, /data-briefing-action="send-task"[^>]* disabled/)
  assert.match(html, /data-briefing-action="dismiss-task"[^>]* disabled/)
})

test('owner briefing: the card says the briefing agent runs with the agent tool\'s normal permissions', () => {
  const html = ownerBriefingHtml(view(), {}, T0)
  assert.match(html, /The briefing agent runs with your agent tool's normal permissions/)
  assert.doesNotMatch(html, /read-only agent|only reads/i)
})

test('owner briefing: a briefing run whose launch outcome is unknown says so', () => {
  const html = ownerBriefingHtml(view({ runs: [run({ status: 'failed', error: 'CLI timed out', launchUnknown: true, hasText: false }), run()] }), {}, T0)
  assert.match(html, /may have started all the same/)
})

test('owner briefing: the list of earlier briefings marks the one shown, and a picked one replaces the latest', () => {
  const older = run({ id: 'b-20310101T030405Z', startedAtMs: T0 - 86_400_000 })
  const v = view({ runs: [run(), older] })
  assert.equal(shownBriefing(v, {}).run.id, 'b-20310102T030405Z')
  const picked = detail({ run: older, text: 'Yesterday.' })
  const ui = { selectedId: older.id, detail: picked }
  assert.equal(shownBriefing(v, ui), picked)
  // A picked id whose detail has not arrived (or is another briefing's) never shows the wrong text.
  assert.equal(shownBriefing(v, { selectedId: older.id, detail: detail() }), null)
  const html = ownerBriefingHtml(v, ui, T0)
  assert.match(html, /id="briefing-select"/)
  assert.match(html, /<option value="b-20310101T030405Z" selected>/)
  assert.match(html, /Yesterday\./)
  assert.equal(html.includes('All quiet.'), false)
})

test('owner briefing: frequency options include the set value even when it is not a preset', () => {
  assert.deepEqual(frequencyOptions(24).map((o) => o.hours), [0, 1, 2, 4, 6, 8, 12, 24, 48, 72, 168])
  assert.deepEqual(frequencyOptions(5).map((o) => o.hours), [0, 1, 2, 4, 5, 6, 8, 12, 24, 48, 72, 168])
  assert.equal(frequencyOptions(24).find((o) => o.hours === 24).label, 'Daily (every 24 hours)')
  assert.equal(frequencyOptions(0)[0].label, 'Off')
})

test('owner briefing: next run says off, waiting for the clock, due now, or the time', () => {
  assert.equal(nextRunText(view({ everyHours: 0, nextRunAtMs: null }), T0), 'off')
  assert.match(nextRunText(view({ clockRunning: false }), T0), /Mentat clock is paused/)
  assert.match(nextRunText(view({ nextRunAtMs: T0 - 1 }), T0), /due at the next clock wake/)
  assert.doesNotMatch(nextRunText(view(), T0), /paused|due at the next|off/)
})

test('briefings tab: the owner briefing comes first and the per-project briefings stay', () => {
  const container = { innerHTML: '' }
  const snap = {
    ownerBriefing: view(),
    briefings: [{ project: 'alpha', hasPlan: true, cooldownUntil: 0, eligible: true, pendingDrafts: [], unreportedAudits: [], activeBlockers: ['INC-1'], recentEvents: [] }]
  }
  renderBriefingsView(container, snap, {})
  const owner = container.innerHTML.indexOf('Owner Briefing')
  const lastHour = container.innerHTML.indexOf('Last Hour')
  const project = container.innerHTML.indexOf('data-brief-project="alpha"')
  assert.ok(owner >= 0 && owner < lastHour && lastHour < project)
  // A snapshot from a worker without the briefing agent still renders the tab.
  renderBriefingsView(container, { briefings: snap.briefings })
  assert.equal(container.innerHTML.includes('Owner Briefing'), false)
  assert.ok(container.innerHTML.includes('data-brief-project="alpha"'))
})
