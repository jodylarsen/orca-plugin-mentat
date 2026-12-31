import test from 'node:test'
import assert from 'node:assert/strict'
import { WORK_STATES, workStateLabel, workStateMachineView, workStateUrgency } from '../src/work-states'
import { CRITERION_KINDS, criteriaProblems } from '../src/work-item'
import { MAX_FILE_PATH } from '../src/driver-limits'
import { CRITERION_LABELS, driverTabHtml, EDITABLE_CRITERIA, filePathProblem, heartbeat, judged, journalText, MAX_FILE_PATH as PANEL_MAX_FILE_PATH, pathMachine, STATE_ORDER } from './driver-tab.js'
import { esc } from './mindmap.js'
import { buildDiagramModel } from './state-diagram.js'

const XSS = '"><img src=x onerror=1>'
const T0 = Date.UTC(2031, 0, 2, 3, 4, 5)
const SHA = 'a'.repeat(64)
const machine = workStateMachineView()

const session = (over = {}) => ({
  key: 'local:s1', label: 'fix parser', project: 'example', host: 'local', worktreePath: '/work/repo', branch: 'fix-x',
  state: 'needs_push', since: T0, rule: 'push', reason: 'The branch has no remote branch.', next: 'push the branch',
  criteria: [{ id: 'C1', kind: 'committed', status: 'met', evidence: 'the tree is clean' }], nudges: 0, ...over
})
const gate = (over = {}) => ({ id: 'lint', kind: 'lint', command: 'cargo clippy -- -D warnings', cwd: '.', timeoutSeconds: 1800, required: true, ...over })
const rules = (over = {}) => ({
  file: '/work/driver-projects.json', found: true, sha256: SHA, approved: false, problems: [],
  projects: [{ project: 'example', base: 'main', gates: [gate()], missingKinds: ['test', 'static-analysis'] }], ...over
})
const view = (over = {}) => ({
  mode: 'observe', running: true, lastPassAt: T0 - 120_000, lastPassMs: 1400, actProjects: [], counts: {}, withoutCriteria: 0,
  sessions: [], escalations: [], gates: rules(), recent: [], ...over
})
const render = (v, ui = {}) => driverTabHtml(v, ui, { machine, nowMs: T0 })
const approveButton = /data-driver-action="approve-rules"/

test('driver tab: state order and criteria match their definitions in src', () => {
  assert.deepEqual([...STATE_ORDER].sort(), [...WORK_STATES].sort())
  const ranks = STATE_ORDER.map(workStateUrgency)
  assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b))
  assert.deepEqual(Object.keys(CRITERION_LABELS).sort(), [...CRITERION_KINDS].sort())
  assert.deepEqual(EDITABLE_CRITERIA, Object.keys(CRITERION_LABELS))
})

test('driver tab: every dynamic field is escaped', () => {
  const s = session({
    key: XSS, label: XSS, project: XSS, host: XSS, worktreePath: XSS, branch: XSS, agent: XSS, state: XSS, reason: XSS, next: XSS, held: XSS, prUrl: `https://x/${XSS}`,
    workKey: XSS, workRev: XSS, tip: XSS, files: [XSS], unverified: [XSS], holds: [XSS, 'uncertain', 'cap'], unread: XSS, openMerges: [{ workKey: XSS, workRev: XSS, tip: XSS, branch: XSS, pr: XSS, unverified: [XSS] }],
    criteria: [{ id: XSS, kind: XSS, status: XSS, evidence: XSS }, { id: 'C2', kind: 'owner-accepted', status: 'unmet', evidence: XSS }]
  })
  const entry = { at: T0, key: XSS, label: XSS, from: XSS, to: XSS, rule: 'push', event: 'state', result: 'done', mode: 'act', detail: XSS }
  const run = { tip: XSS, at: XSS, passed: false, durationMs: XSS, note: XSS }
  const project = { project: XSS, base: XSS, repo: XSS, host: XSS, criteria: [XSS], gates: [gate({ id: XSS, kind: XSS, command: XSS, cwd: XSS, timeoutSeconds: XSS, available: XSS, last: run })], missingKinds: [XSS] }
  const v = view({
    mode: XSS, error: XSS, watchdog: XSS, driveChats: XSS, disabledRules: [XSS], actProjects: [XSS], settingsProblems: [XSS], sessions: [s, { ...s, prUrl: XSS }], escalations: [s, { ...s, key: `${XSS}2` }], counts: { blocked: XSS },
    sessionTotal: XSS, escalationTotal: XSS, lastObservedAt: XSS, noSender: XSS, folder: XSS, forges: [{ host: XSS, problem: XSS, note: XSS }],
    gates: rules({ file: XSS, sha256: XSS, problems: [XSS], projects: [project], active: [project] }),
    recent: [entry, { ...entry, event: XSS, result: XSS }, { ...entry, event: 'alarm' }, { ...entry, event: 'stop' }, { ...entry, event: 'owner' }, { ...entry, event: 'forge' }, { ...entry, event: 'folder' }]
  })
  const editor = { key: XSS, workKey: XSS, workRev: XSS, kinds: ['file-exists'], files: [XSS], draft: XSS, problem: XSS, pathsUnknown: true }
  const uis = [
    {},
    { error: XSS, rowError: { key: XSS, text: XSS }, editor, confirm: { kind: 'act', projects: [XSS] } },
    { confirm: { kind: 'clear-hold', key: XSS, workKey: XSS, workRev: XSS, hold: 'uncertain' } },
    { confirm: { kind: 'acknowledge-merge', key: XSS, workKey: XSS, workRev: XSS, tip: XSS } }
  ]
  for (const ui of uis) {
    for (const gates of [v.gates, { ...v.gates, found: false }, { ...v.gates, approved: true }]) {
      const html = render({ ...v, gates }, ui)
      assert.equal(html.includes('<img'), false)
      // Every quote of the payload was escaped, so none could close an attribute.
      assert.equal(html.includes('">&lt;img'), false)
      assert.ok(html.includes(esc(XSS)))
      for (const m of html.matchAll(/<button\b[^>]*>/g)) assert.match(m[0], /type="button"/)
    }
  }
})

test('driver tab: Approve is offered only for rules that were read, have no problem and are not approved', () => {
  const shown = render(view())
  assert.match(shown, approveButton)
  assert.ok(shown.includes(`data-sha256="${SHA}"`))
  assert.ok(shown.includes(`>${SHA.slice(0, 12)}</code>`))
  for (const over of [{ problems: ['x'] }, { found: false }, { sha256: '' }, { approved: true }]) {
    assert.doesNotMatch(render(view({ gates: rules(over) })), approveButton, JSON.stringify(over))
  }
  assert.match(render(view({ gates: rules({ approved: true }) })), /Approved<\/span> <code title="a{64}">a{12}<\/code>/)
})

test('driver tab: the rules show every gate in full and what is missing', () => {
  const html = render(view({ gates: rules({ projects: [{ project: 'example', base: 'main', gates: [gate(), gate({ id: 'guards', required: false })], missingKinds: ['test', 'static-analysis'] }] }) }))
  for (const text of ['cargo clippy -- -D warnings', 'folder .', '1800 seconds', 'required', 'advisory', 'the default', 'no test gate, no static check']) assert.ok(html.includes(text), text)
})

test('driver tab: the rules say which repository a project is pinned to', () => {
  const shown = (project) => render(view({ gates: rules({ projects: [{ project: 'example', base: 'main', gates: [gate()], missingKinds: [], ...project }] }) }))
  assert.ok(shown({}).includes('the worktree&#39;s own remote'))
  assert.ok(shown({ repo: 'owner/name', host: 'forge.example' }).includes('owner/name on forge.example only'))
  assert.ok(shown({ repo: 'owner/name' }).includes('owner/name only'))
  assert.ok(shown({ host: 'forge.example' }).includes('any repository on forge.example'))
})

test('driver tab: the rules show the files a project has to deliver and a waiver of its gates', () => {
  const shown = (project) => render(view({ gates: rules({ projects: [{ project: 'example', base: 'main', gates: [gate()], missingKinds: [], ...project }] }) }))
  assert.doesNotMatch(shown({}), /Files it has to deliver|left out of/)
  assert.doesNotMatch(shown({ files: [] }), /Files it has to deliver/)
  const html = shown({ files: ['docs/a.md', '<b>x</b>'], gatesWaived: true })
  assert.match(html, /Files it has to deliver:<\/span> <code>docs\/a\.md<\/code>, <code>&lt;b&gt;x&lt;\/b&gt;<\/code>/)
  assert.match(html, /left out of &quot;finished&quot; on purpose|left out of "finished" on purpose/)
})

test('driver tab: a problem the view carries is not called a failed pass', () => {
  const { warning } = heartbeat(view({ error: 'the project rules file differs from the approved copy' }), T0)
  assert.equal(warning, 'The driver reports a problem: the project rules file differs from the approved copy')
})

test('driver tab: only an https pull request is a link', () => {
  assert.match(render(view({ sessions: [session({ prUrl: 'https://forge.example/owner/repo/pulls/1' })] })), /data-open-url="https:\/\/forge\.example/)
  for (const prUrl of ['javascript:alert(1)', 'http://forge.example/1', 'https://', ' https://forge.example']) {
    const html = render(view({ sessions: [session({ prUrl })] }))
    assert.equal(html.includes('data-open-url'), false, prUrl)
    assert.equal(html.includes('href='), false)
  }
})

test('driver tab: every state is shown by its label, most urgent first', () => {
  const counts = Object.fromEntries(WORK_STATES.map((s) => [s, 1]))
  const html = render(view({ counts, sessions: WORK_STATES.map((state) => session({ key: state, state })) }))
  const chips = html.match(/<div class="driver-chips">(.*?)<\/div>/s)[1]
  assert.deepEqual([...chips.matchAll(/">([^<]+) <b>/g)].map((m) => m[1]), STATE_ORDER.map(workStateLabel))
  for (const raw of WORK_STATES.filter((s) => s.includes('_'))) assert.equal(html.replace(/data-[\w-]+="[^"]*"/g, '').includes(raw), false, raw)
})

test('driver tab: an empty view says so in each part, and no view is one sentence', () => {
  const html = render(view({ lastPassAt: null, lastPassMs: null, gates: rules({ found: false, sha256: '', projects: [] }) }))
  for (const text of ['has not run yet', 'none: it acts nowhere', 'No sessions counted yet.', 'Nothing needs a decision.', 'No session is driven now.', 'There is no project rules file yet.', 'Nothing recorded yet.']) {
    assert.ok(html.includes(text), text)
  }
  assert.match(render(view({ gates: rules({ projects: [] }) })), /The file lists no projects\./)
  assert.match(driverTabHtml(undefined), /The driver has not reported yet\./)
})

test('driver tab: heartbeat warns about a late pass, an error and a loop that is not running', () => {
  assert.deepEqual(heartbeat(view(), T0), { text: 'last pass 2 min ago, took 1.4 s', warning: '' })
  assert.match(heartbeat(view({ lastPassAt: T0 - 361_000 }), T0).warning, /older/)
  assert.equal(heartbeat(view({ lastPassAt: T0 - 361_000, intervalSeconds: 600 }), T0).warning, '')
  assert.match(heartbeat(view({ error: 'boom' }), T0).warning, /boom/)
  assert.match(heartbeat(view({ running: false }), T0).warning, /not running/)
  assert.equal(heartbeat(view({ mode: 'off', running: false, lastPassAt: T0 - 9e6 }), T0).warning, '')
})

test('driver tab: the mode in use is marked, and every button has a type', () => {
  const html = render(view({ sessions: [session()] }), { editor: { key: 'local:s1', kinds: ['committed'] }, confirm: { kind: 'act', projects: ['example'] } })
  assert.match(html, /data-driver-focus="mode-observe" data-mode="observe"[^>]*aria-pressed="true"/)
  assert.equal(html.match(/aria-pressed="true"/g).length, 1)
  for (const m of html.matchAll(/<button\b[^>]*>/g)) assert.match(m[0], /type="button"/)
  const names = [...html.matchAll(/data-driver-focus="([^"]*)"/g)].map((m) => m[1])
  assert.equal(new Set(names).size, names.length, 'focus names are unique')
})

test('driver tab: criteria carry a word with the mark, Accept shows only while acceptance is missing', () => {
  const criteria = ['met', 'unmet', 'unknown'].map((status, i) => ({ id: `C${i}`, kind: 'owner-accepted', status, evidence: 'e' }))
  const html = render(view({ sessions: [session({ criteria })] }))
  for (const text of ['</span> met</span>', '</span> not met</span>', '</span> not known</span>']) assert.ok(html.includes(text), text)
  assert.match(html, /data-driver-action="accept"/)
  assert.doesNotMatch(render(view({ sessions: [session({ criteria: [criteria[0]] })] })), /data-driver-action="accept"/)
})

test('driver tab: the criteria editor offers file-exists with the paths to deliver', () => {
  const s = session({ criteria: [{ id: 'C1', kind: 'file-exists', status: 'met', evidence: 'e' }], files: ['docs/report.md', 'notes.txt'] })
  const editor = { key: s.key, kinds: ['pushed', 'file-exists'], files: ['docs/report.md'], draft: 'half typed', problem: 'the path is wrong' }
  const html = render(view({ sessions: [s, session({ key: 'other' })] }), { editor })
  assert.equal(html.match(/type="checkbox"/g).length, EDITABLE_CRITERIA.length)
  assert.deepEqual([...html.matchAll(/data-driver-criterion="([\w-]+)"[^>]* checked/g)].map((m) => m[1]).sort(), ['file-exists', 'pushed'])
  assert.ok(html.includes('value="half typed"'))
  assert.ok(html.includes('data-driver-action="add-file"'))
  assert.ok(html.includes('data-driver-action="remove-file" data-driver-focus="remove-file-0" data-index="0"'))
  assert.ok(html.includes('the path is wrong'))
  assert.match(html, /Files to deliver:<\/span> docs\/report\.md, notes\.txt/)
  assert.doesNotMatch(render(view({ sessions: [s] }), { editor: { key: s.key, kinds: ['pushed'], files: [], draft: '' } }), /data-driver-file-draft/)
  assert.doesNotMatch(render(view({ sessions: [session()] })), /Files to deliver/)
})

test('driver tab: a file path is refused exactly when the worker would refuse it', () => {
  const paths = ['a.txt', 'docs/a b.md', './a', 'a/./b', 'a..b', '', '  ', '/a', 'a//b', 'a/', 'C:/a', 'c:a', 'a\\b', 'a\0b', 'a\tb', 'a\u200bb', 'a\u2028b', '..', '../a', 'a/../b', 'a/..']
  assert.equal(PANEL_MAX_FILE_PATH, MAX_FILE_PATH)
  for (const path of [...paths, 'x'.repeat(MAX_FILE_PATH), 'x'.repeat(MAX_FILE_PATH + 1)]) {
    const worker = criteriaProblems([{ id: 'C1', kind: 'file-exists', path }])
    assert.equal(filePathProblem(path) !== '', worker.length > 0, JSON.stringify(path))
  }
})

test('driver tab: a session whose state could not be read says which part is missing, and nothing of what was known', () => {
  const parts = { pr: 'the pull request', ci: 'the CI state', review: 'the review verdict', constructor: 'a fact' }
  for (const [part, words] of Object.entries(parts)) {
    const html = render(view({ escalations: [session({ state: 'unknown', rule: 'facts-unknown', unread: part })] }))
    assert.match(html, new RegExp(`>unknown</span>[\\s\\S]*Not confirmed in this pass: ${words} was not read`))
    assert.doesNotMatch(html, /Before:/)
  }
  assert.doesNotMatch(render(view({ sessions: [session()] })), /not confirmed/i)
})

test('driver tab: capped lists say how many there are', () => {
  const html = render(view({ sessions: [session()], sessionTotal: 105, escalations: [session({ state: 'blocked' })], escalationTotal: 7 }))
  assert.match(html, /Showing 1 of 105/)
  assert.match(html, /Showing 1 of 7/)
  assert.match(html, /<span class="pill c-waiting">7<\/span>/)
  assert.doesNotMatch(render(view({ sessions: [session()], sessionTotal: 1 })), /Showing/)
  assert.doesNotMatch(render(view({ sessions: [session()] })), /Showing/)
})

test('driver tab: when sessions were last judged is shown apart from the last attempt', () => {
  const at = (lastObservedAt, over = {}) => judged(view({ lastPassAt: T0, intervalSeconds: 60, lastObservedAt, ...over }), T0)
  assert.equal(judged(view(), T0), null)
  assert.deepEqual(at(T0 - 60_000), { text: '1 min ago', warning: '' })
  assert.equal(at(T0 - 120_000).warning, '')
  assert.match(at(T0 - 121_000).warning, /older than the last attempt/)
  assert.deepEqual(at(null).text, 'never')
  assert.match(at(null).warning, /No pass has judged/)
  assert.equal(at(null, { mode: 'off' }).warning, '')
  assert.match(render(view({ lastObservedAt: T0 })), /Sessions judged/)
  assert.doesNotMatch(render(view()), /Sessions judged/)
})

test('driver tab: a stuck pass and the chat setting are shown, and nothing when the view has neither', () => {
  assert.match(render(view({ watchdog: 'a pass is stuck reading the forge' })), /a pass is stuck reading the forge/)
  assert.match(render(view({ driveChats: false })), /driverDriveChats is off/)
  assert.match(render(view({ driveChats: true })), /driverDriveChats is on/)
  assert.doesNotMatch(render(view()), /driverDriveChats/)
  assert.match(render(view({ disabledRules: ['push', 'merge'] })), /nudges of the kind push \(driverDisabledRules\).*Merges.*does not ask for them.*driverNudgeMerge/)
  assert.doesNotMatch(render(view({ disabledRules: ['merge'] })), /nudges of the kind/)
  assert.doesNotMatch(render(view({ disabledRules: [] })), /driverDisabledRules/)
})

test('driver tab: sessions without a work item that stopped are listed with the reason and the count', () => {
  const row = { key: 'local:s9', label: XSS, project: 'example', code: 'main-checkout', reason: 'it works on the base branch', stops: 3, lastAt: T0 - 60_000 }
  const html = render(view({ withoutWork: [row, { ...row, label: 'Notes', project: '', stops: 1 }], withoutWorkTotal: 7 }))
  assert.match(html, /7 sessions without a work item stopped in the last day/)
  assert.match(html, /\(example\): it works on the base branch\. 3 stops, the last 1 min ago/)
  assert.match(html, /Notes: it works on the base branch\. 1 stop,/)
  assert.match(html, /and 5 more/)
  assert.ok(!html.includes(XSS))
  assert.doesNotMatch(render(view()), /without a work item/)
})

test('driver tab: criteria a merge did not verify are marked as such', () => {
  const criteria = [{ id: 'C1', kind: 'gates-pass', status: 'met', evidence: 'PR #1 is merged' }, { id: 'C2', kind: 'pr-merged', status: 'met', evidence: 'merged' }]
  const html = render(view({ sessions: [session({ state: 'merged', criteria, unverified: ['gates-pass'] })] }))
  assert.match(html, /not verified<\/span> the quality gates pass/)
  assert.match(html, /<\/span> met<\/span> the pull request is merged/)
  assert.match(html, /Merged without being verified: the quality gates pass/)
  assert.doesNotMatch(render(view({ sessions: [session({ criteria })] })), /verified/)
})

test('driver tab: the rules in force are shown beside the ones awaiting approval', () => {
  const active = [{ project: 'example', base: 'main', gates: [gate({ command: 'old command' })], missingKinds: [] }]
  const html = render(view({ gates: rules({ active }) }))
  assert.ok(html.indexOf('Rules in force') < html.indexOf('old command'))
  assert.ok(html.indexOf('old command') < html.indexOf('awaiting approval'))
  assert.ok(html.indexOf('awaiting approval') < html.indexOf('cargo clippy'))
  assert.match(render(view({ gates: rules({ found: false, projects: [], active }) })), /old command/)
  const flawed = render(view({ gates: rules({ active, activeProblems: ['"pushed" is missing <b>'] }) }))
  assert.match(flawed, /approved rules[^<]*corrected file/)
  assert.match(flawed, /is missing &lt;b&gt;/)
  assert.doesNotMatch(render(view()), /Rules in force|awaiting approval/)
})

test('driver tab: each gate says whether it can run here and how its last run went', () => {
  const shown = (over) => render(view({ gates: rules({ projects: [{ project: 'example', base: 'main', gates: [gate(over)], missingKinds: [] }] }) }))
  assert.match(shown({}), /On this machine:<\/span> not checked/)
  assert.doesNotMatch(shown({}), /Last run/)
  assert.match(shown({ available: '' }), /On this machine:<\/span> can run/)
  assert.match(shown({ available: 'cargo was not found' }), /cannot run: cargo was not found/)
  const last = { tip: '1a2b3c4d5e6f', at: T0, passed: true, durationMs: 12_300 }
  assert.match(shown({ last }), /Last run:<\/span> passed on 1a2b3c4 · .+ · took 12\.3 s/)
  assert.match(shown({ last: { ...last, passed: false, note: 'the command changed' } }), /Last run:<\/span> failed .+ · the command changed/)
})

test('driver tab: holds are shown with a button that carries the work shown', () => {
  const s = session({ workKey: 'w#fix', workRev: 3, tip: 'abc', holds: ['uncertain', 'cap'], criteria: [{ id: 'C1', kind: 'owner-accepted', status: 'unmet', evidence: 'e' }] })
  const html = render(view({ sessions: [s] }))
  for (const text of ['delivery of a message is uncertain', 'a cap was reached']) assert.ok(html.includes(text), text)
  assert.equal(html.match(/data-driver-action="clear-hold"/g).length, 2)
  assert.match(html, /data-driver-action="clear-hold"[^>]* data-work-key="w#fix" data-work-rev="3" data-hold="uncertain"/)
  assert.match(html, /data-driver-action="accept"[^>]* data-work-key="w#fix" data-work-rev="3" data-tip="abc"/)
  assert.match(html, /data-driver-action="edit-criteria"[^>]* data-work-key="w#fix" data-work-rev="3"/)
  assert.doesNotMatch(render(view({ sessions: [session()] })), /clear-hold|data-work-key|data-tip/)
  // A hold on work that only the escalation list shows can still be cleared, once.
  assert.equal(render(view({ escalations: [s] })).match(/data-driver-action="clear-hold"/g).length, 2)
  assert.equal(render(view({ sessions: [s], escalations: [s] })).match(/data-driver-action="clear-hold"/g).length, 2)
  const asked = render(view({ sessions: [s] }), { confirm: { kind: 'clear-hold', key: s.key, hold: 'cap' } })
  assert.match(asked, /aria-label="Confirm"/)
  const names = [...asked.matchAll(/data-driver-focus="([^"]*)"/g)].map((m) => m[1])
  assert.equal(new Set(names).size, names.length)
})

test('driver tab: a merge without its checks has a button for the work it was of', () => {
  const s = session({ workKey: 'w#main', workRev: 9, tip: 'fff', openMerges: [{ workKey: 'w#fix', workRev: 3, tip: 'abc', branch: 'fix', pr: 7, unverified: ['gates-pass'] }] })
  const button = /data-driver-action="acknowledge-merge"[^>]* data-key="local:s1" data-work-key="w#fix" data-work-rev="3" data-tip="abc" data-pr="7" data-unverified="gates-pass"/
  for (const over of [{ sessions: [s] }, { escalations: [s] }, { sessions: [s], escalations: [s] }]) {
    const html = render(view(over))
    assert.match(html, button)
    assert.equal(html.match(/data-driver-action="acknowledge-merge"/g).length, 1)
    assert.match(html, /PR #7 of fix was merged before this was verified: the quality gates pass/)
  }
  const asked = render(view({ sessions: [s] }), { confirm: { kind: 'acknowledge-merge', key: s.key, workKey: 'w#fix', workRev: 3, tip: 'abc', pr: 7 } })
  assert.match(asked, /aria-label="Confirm"/)
  assert.doesNotMatch(render(view({ sessions: [session()] })), /acknowledge-merge/)
})

test('driver tab: each of two merges of one branch has its own button and question', () => {
  const merge = { workKey: 'w#fix', workRev: 3, tip: 'abc', branch: 'fix', pr: 7, unverified: ['gates-pass'] }
  const s = session({ openMerges: [merge, { ...merge, pr: 9, unverified: ['ci-green'] }] })
  const html = render(view({ sessions: [s] }), { confirm: { kind: 'acknowledge-merge', key: s.key, workKey: 'w#fix', workRev: 3, tip: 'abc', pr: 9 } })
  assert.equal(html.match(/data-driver-action="acknowledge-merge"/g).length, 2)
  assert.deepEqual([html.match(/aria-label="Confirm"/g).length, /PR #9 of fix was merged before this was verified: [^<]*Acknowledge it\?/.test(html)], [1, true])
  const names = [...html.matchAll(/data-driver-focus="([^"]*)"/g)].map((m) => m[1])
  assert.equal(new Set(names).size, names.length)
})

test('driver tab: a refusal is shown next to its row', () => {
  const rowError = { key: 'local:s1', text: 'The work changed.' }
  const html = render(view({ sessions: [session(), session({ key: 'other' })] }), { rowError })
  assert.equal(html.match(/The work changed\./g).length, 1)
})

test('driver tab: journal lines tell sent, would, held and alarm apart', () => {
  const e = { at: T0, key: 'k', to: 'needs_push', rule: 'push', event: 'nudge', result: 'done', mode: 'act' }
  assert.equal(journalText(e, machine), 'sent a message (needs a push)')
  assert.equal(journalText({ ...e, result: 'would', mode: 'observe' }, machine), 'would send a message (needs a push)')
  assert.equal(journalText({ ...e, result: 'would', mode: 'observe', held: true }, machine), 'held a message back (needs a push)')
  assert.equal(journalText({ ...e, result: 'would', detail: 'idle for 3 of 10 minutes' }, machine), 'held a message back (needs a push): idle for 3 of 10 minutes')
  assert.equal(journalText({ ...e, event: 'state', from: 'needs_commit' }, machine), 'needs a commit → needs a push')
  assert.equal(journalText({ ...e, event: 'alarm', detail: 'no commit for 90 minutes' }, machine), 'alarm: no commit for 90 minutes')
  assert.equal(journalText({ ...e, event: 'stop', detail: 'due: push' }, machine), 'stopped (needs a push): due: push')
  assert.equal(journalText({ ...e, event: 'owner', detail: 'you accepted the work' }, machine), 'recorded your action (needs a push): you accepted the work')
})

test('driver tab: the diagram shows the path by label with boxes that do not touch', () => {
  const model = buildDiagramModel(pathMachine(machine), { boxWidth: 124 })
  assert.ok(model.nodes.some((n) => n.id === 'needs a pull request'))
  assert.equal(model.nodes.some((n) => n.id === 'paused'), false)
  assert.equal(model.edges.length, machine.transitions.filter((t) => t.from !== machine.anyState).length)
  for (const a of model.nodes) {
    assert.ok(a.x >= 0 && a.y >= 0 && a.x + a.w <= model.width && a.y + a.h <= model.height, a.id)
    for (const b of model.nodes) {
      if (a !== b) assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.id} and ${b.id}`)
    }
  }
  assert.match(render(view()), /From any state, work can also become: working \(turn starts\)/)
})

test('driver tab: a forge that does not answer is a problem line, one that is not set up a calm one', () => {
  const html = render(view({ forges: [{ host: 'a.example', problem: 'The forge at a.example could not be reached.' }, { host: 'b.example', note: 'No forge is set up for b.example.' }, { host: 'c.example' }] }))
  assert.match(html, /role="status">Warning: The forge at a\.example could not be reached\./)
  assert.match(html, /<div class="ins-k">No forge is set up for b\.example\.<\/div>/)
  assert.equal(html.includes('c.example'), false)
  assert.equal(journalText({ event: 'forge', to: 'unmanaged', detail: 'The forge answers again.' }, machine), 'The forge answers again.')
})

test('driver tab: work that only lacks its merge is shown as waiting for one, not as held back', () => {
  const held = 'the driver does not ask for merges'
  const shown = (over) => render(view({ sessions: [session({ held, ...over })] }))
  assert.match(shown({ waitsForMerge: true }), /Waiting for a merge:<\/span> the driver does not ask for merges/)
  assert.match(shown({}), /Held back:<\/span> the driver does not ask for merges/)
})

test('driver tab: says that the driver closed its folder', () => {
  assert.match(render(view({ folder: 'The driver closed it.' })), /Warning: The driver closed it\./)
  assert.equal(journalText({ event: 'folder', to: 'unmanaged', detail: 'The driver closed it.' }, machine), 'The driver closed it.')
})

test('driver tab: says in one line that messages wait for a session to send them as', () => {
  assert.match(render(view({ noSender: '2 messages wait: there is no supervisor session.' })), /Fault: 2 messages wait: there is no supervisor session\./)
})

test('driver tab: says how the long messages of chats were read, escaped, and nothing without them', () => {
  assert.match(render(view({ chats: '2 read whole; 1 held <b>' })), /Long chat messages<\/span><span class="ins-v">2 read whole; 1 held &lt;b&gt;/)
  assert.doesNotMatch(render(view()), /Long chat messages/)
})

test('driver tab: says for how many sessions the messages before the last one were read, escaped, and nothing without them', () => {
  assert.match(render(view({ earlierMessages: 'read for 3 sessions; not read for 1 <b>' })), /Earlier messages<\/span><span class="ins-v">read for 3 sessions; not read for 1 &lt;b&gt;/)
  assert.doesNotMatch(render(view()), /Earlier messages/)
  assert.doesNotMatch(render(view({ earlierMessages: 'read for 3 sessions' })), /Long chat messages/)
})

test('paired branches are escaped and clearly separated from local actions', () => {
  const html = render(view({ paired: [{ host: 'builder', project: 'app', branch: XSS, worktreeId: 'repo::' + XSS, sessions: 2, idleSince: T0 - 900000 }] }))
  assert.match(html, /Paired worktrees/)
  assert.ok(html.includes(esc(XSS)))
  assert.ok(!html.includes(XSS))
  assert.match(html, /2 idle/)
  assert.ok(html.includes('repo::' + esc(XSS)))
  assert.match(render(view({ pairedProblems: ['Could not verify holds.'] })), /Could not verify holds/)
})
