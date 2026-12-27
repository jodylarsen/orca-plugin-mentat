import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  BRIEFING_RUN_TIMEOUT_MS,
  FOLLOW_UP_TIMEOUT_MS,
  MAX_ASSIGNMENTS_PER_BRIEFING,
  MAX_TASK_CHARS,
  addFollowUp,
  beginBriefingRun,
  briefingDetail,
  briefingEveryHours,
  briefingFiles,
  briefingPaths,
  claimTaskProposal,
  decideBriefingRun,
  dismissTaskProposal,
  isBriefingId,
  listTaskProposals,
  newBriefingId,
  ownerBriefingView,
  patchBriefingRun,
  readBriefingState,
  readBriefingThread,
  reconcileBriefingRuns,
  reconcileBriefingThread,
  settleAssignment,
  taskProposalHash,
  withBriefingLock,
  type BriefingPaths,
  type BriefingScheduleFacts
} from './briefing-agent'
import {
  briefingLookbackHours,
  ensureOwnerBriefingPrompt,
  followUpMessage,
  formatBriefingPrompt,
  missingBriefingPlaceholders,
  resolveBriefingPrompt,
  writeBuiltinBriefingCopy
} from './briefing-prompt'
import { DEFAULT_BRIEFING_PROMPT } from './default-briefing'
import { defaultPaths } from './supervisor-state'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempBriefingPaths(): BriefingPaths {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-briefing-'))
  dirs.push(dir)
  return briefingPaths(defaultPaths(dir))
}

const HOUR = 3_600_000
const T0 = Date.UTC(2031, 0, 2, 3, 4, 5)

const facts = (over: Partial<BriefingScheduleFacts> = {}): BriefingScheduleFacts => ({
  everyHours: 24,
  lastStartedAtMs: T0,
  nowMs: T0 + 24 * HOUR,
  running: false,
  ...over
})

describe('briefing schedule', () => {
  // Each row: the facts that differ from "daily, last run 24 hours ago, nothing running", and the decision.
  const rows: Array<[string, Partial<BriefingScheduleFacts>, ReturnType<typeof decideBriefingRun>]> = [
    ['is due once the interval has passed', {}, { due: true, reason: 'interval-elapsed', nextAtMs: T0 + 24 * HOUR }],
    ['is not due before the interval has passed', { nowMs: T0 + 24 * HOUR - 1 }, { due: false, reason: 'not-yet', nextAtMs: T0 + 24 * HOUR }],
    ['is never due when the frequency is off', { everyHours: 0 }, { due: false, reason: 'off', nextAtMs: null }],
    ['is due at once when no briefing run was ever started', { lastStartedAtMs: null }, { due: true, reason: 'never-run', nextAtMs: T0 + 24 * HOUR }],
    ['waits while a briefing run is in progress', { running: true }, { due: false, reason: 'running', nextAtMs: T0 + 24 * HOUR }],
    ['uses the set interval', { everyHours: 6, nowMs: T0 + 6 * HOUR }, { due: true, reason: 'interval-elapsed', nextAtMs: T0 + 6 * HOUR }],
    ['fires when the clock moved back past the last start', { nowMs: T0 - HOUR }, { due: true, reason: 'interval-elapsed', nextAtMs: T0 - HOUR }]
  ]
  for (const [name, over, expected] of rows) {
    it(name, () => assert.deepEqual(decideBriefingRun(facts(over)), expected))
  }

  it('fires a missed run once, not once per missed interval', () => {
    const now = T0 + 100 * HOUR // four daily runs were missed
    assert.equal(decideBriefingRun(facts({ nowMs: now })).due, true)
    // The run it starts becomes the last start: nothing more is due until a full interval after it.
    assert.deepEqual(decideBriefingRun(facts({ lastStartedAtMs: now, nowMs: now + HOUR })), {
      due: false,
      reason: 'not-yet',
      nextAtMs: now + 24 * HOUR
    })
  })

  it('reads the frequency setting as whole hours from 0 (off) to 168', () => {
    assert.deepEqual([0, 24, 168, 169, -1, 2.5, '24', undefined, Number.NaN].map(briefingEveryHours), [0, 24, 168, 0, 0, 0, 0, 0, 0])
  })

  it('looks back one and a half intervals, 36 hours when off or daily', () => {
    assert.deepEqual([0, 24, 1, 12, 168].map(briefingLookbackHours), [36, 36, 2, 18, 252])
  })
})

describe('briefing files', () => {
  it('names a briefing by its UTC start time and never reuses a name', () => {
    const id = newBriefingId(T0, new Set())
    assert.equal(id, 'b-20310102T030405Z')
    assert.equal(newBriefingId(T0, new Set([id])), 'b-20310102T030405Z-2')
    assert.equal(newBriefingId(T0, new Set([id, `${id}-2`])), 'b-20310102T030405Z-3')
    assert.ok(isBriefingId(id) && isBriefingId(`${id}-2`))
  })

  it('refuses any id that is not a briefing name, so no path can leave the briefings folder', () => {
    const bp = tempBriefingPaths()
    for (const bad of ['', '..', '../state', 'b-20310102T030405Z/../../x', 'b-20310102T030405Z.md', 'a\\b', '/etc/passwd', 'b-2031', 'B-20310102T030405Z']) {
      assert.equal(isBriefingId(bad), false, bad)
      assert.throws(() => briefingFiles(bp, bad), /Invalid briefing id/)
      assert.throws(() => briefingDetail(bp, bad), /Invalid briefing id/)
    }
    const files = briefingFiles(bp, 'b-20310102T030405Z')
    for (const f of [files.text, files.thread, files.outbox]) assert.equal(path.dirname(f), bp.dir)
  })

  it('keeps everything in a folder of its own under the state directory briefings folder', () => {
    const paths = defaultPaths(path.join(os.tmpdir(), 'mentat-nowhere'))
    const bp = briefingPaths(paths)
    assert.equal(path.dirname(bp.dir), paths.briefingsDir)
    assert.equal(path.dirname(bp.stateFile), bp.dir)
    assert.equal(path.dirname(bp.promptFile), paths.promptDir)
  })
})

describe('briefing run state', () => {
  it('starts one briefing run at a time', () => {
    const bp = tempBriefingPaths()
    const first = beginBriefingRun(bp, T0, 'manual')
    assert.ok(first.ok)
    const second = beginBriefingRun(bp, T0 + 1000, 'scheduled')
    assert.equal(second.ok, false)
    assert.equal(!second.ok && second.running.id, first.ok && first.run.id)
    assert.deepEqual(readBriefingState(bp).state.runs.map((r) => [r.id, r.status, r.trigger]), [['b-20310102T030405Z', 'running', 'manual']])
  })

  it('completes a running briefing run once its file is there', () => {
    const bp = tempBriefingPaths()
    const begun = beginBriefingRun(bp, T0, 'manual')
    assert.ok(begun.ok)
    assert.equal(reconcileBriefingRuns(bp, T0 + 1000), false)
    fs.writeFileSync(briefingFiles(bp, begun.run.id).text, '# Briefing\n', 'utf8')
    assert.equal(reconcileBriefingRuns(bp, T0 + 2000), true)
    const run = readBriefingState(bp).state.runs[0]
    assert.deepEqual([run.status, run.finishedAtMs], ['completed', T0 + 2000])
    assert.equal(reconcileBriefingRuns(bp, T0 + 3000), false)
  })

  it('does not take an empty file for a briefing', () => {
    const bp = tempBriefingPaths()
    const begun = beginBriefingRun(bp, T0, 'manual')
    assert.ok(begun.ok)
    fs.writeFileSync(briefingFiles(bp, begun.run.id).text, '', 'utf8')
    reconcileBriefingRuns(bp, T0 + 1000)
    assert.equal(readBriefingState(bp).state.runs[0].status, 'running')
  })

  it('ends a briefing run that never writes its file as timed out, never running for ever', () => {
    const bp = tempBriefingPaths()
    beginBriefingRun(bp, T0, 'scheduled')
    assert.equal(reconcileBriefingRuns(bp, T0 + BRIEFING_RUN_TIMEOUT_MS - 1), false)
    assert.equal(reconcileBriefingRuns(bp, T0 + BRIEFING_RUN_TIMEOUT_MS), true)
    const run = readBriefingState(bp).state.runs[0]
    assert.equal(run.status, 'timed-out')
    assert.match(String(run.error), /No briefing was written within 30 minutes/)
    // The next run may start, and a briefing that arrives late is still shown as completed.
    const next = beginBriefingRun(bp, T0 + BRIEFING_RUN_TIMEOUT_MS + 1000, 'manual')
    assert.ok(next.ok)
    fs.writeFileSync(briefingFiles(bp, run.id).text, 'late\n', 'utf8')
    reconcileBriefingRuns(bp, T0 + BRIEFING_RUN_TIMEOUT_MS + 2000)
    assert.equal(readBriefingState(bp).state.runs.find((r) => r.id === run.id)?.status, 'completed')
  })

  it('times out a running briefing run whose start is in the future (the clock was set back)', () => {
    const bp = tempBriefingPaths()
    beginBriefingRun(bp, T0, 'manual')
    assert.equal(reconcileBriefingRuns(bp, T0 - 1), true)
    assert.equal(readBriefingState(bp).state.runs[0].status, 'timed-out')
    assert.ok(beginBriefingRun(bp, T0 - 1, 'manual').ok, 'a new briefing run can start')
  })

  it('takes over a stale lock, and never removes a lock that is no longer its own', () => {
    const bp = tempBriefingPaths()
    fs.mkdirSync(bp.dir, { recursive: true })
    fs.writeFileSync(bp.lockFile, 'someone-else', 'utf8')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(bp.lockFile, old, old)
    assert.equal(withBriefingLock(bp, () => 'ran'), 'ran')
    assert.equal(fs.existsSync(bp.lockFile), false)
    assert.deepEqual(fs.readdirSync(bp.dir), [], 'the stale lock leaves nothing behind')
    // Another worker took the lock over while this one held it: releasing must leave theirs alone.
    withBriefingLock(bp, () => fs.writeFileSync(bp.lockFile, 'the-new-holder', 'utf8'))
    assert.equal(fs.readFileSync(bp.lockFile, 'utf8'), 'the-new-holder')
  })

  it('a start reconciles first, so a stale running record cannot block new runs', () => {
    const bp = tempBriefingPaths()
    beginBriefingRun(bp, T0, 'manual')
    const next = beginBriefingRun(bp, T0 + BRIEFING_RUN_TIMEOUT_MS, 'manual')
    assert.ok(next.ok)
    assert.deepEqual(readBriefingState(bp).state.runs.map((r) => r.status), ['running', 'timed-out'])
  })

  it('records a failed launch and leaves a failed run failed', () => {
    const bp = tempBriefingPaths()
    const begun = beginBriefingRun(bp, T0, 'manual')
    assert.ok(begun.ok)
    patchBriefingRun(bp, begun.run.id, { status: 'failed', error: 'no agent', finishedAtMs: T0 + 5 })
    reconcileBriefingRuns(bp, T0 + BRIEFING_RUN_TIMEOUT_MS * 2)
    const run = readBriefingState(bp).state.runs[0]
    assert.deepEqual([run.status, run.error], ['failed', 'no agent'])
  })

  it('writes the state atomically and reports a corrupt state file instead of throwing', () => {
    const bp = tempBriefingPaths()
    beginBriefingRun(bp, T0, 'manual')
    assert.deepEqual(fs.readdirSync(bp.dir).sort(), ['state.json'])
    fs.writeFileSync(bp.stateFile, '{not json', 'utf8')
    const read = readBriefingState(bp)
    assert.deepEqual(read.state.runs, [])
    assert.match(String(read.error), /Corrupt state\.json/)
  })
})

/** A completed briefing run with its text, ready for follow-ups. */
function completedBriefing(bp: BriefingPaths, text = '# Briefing\n\nAll quiet.\n'): string {
  const begun = beginBriefingRun(bp, T0, 'manual')
  assert.ok(begun.ok)
  fs.writeFileSync(briefingFiles(bp, begun.run.id).text, text, 'utf8')
  reconcileBriefingRuns(bp, T0 + 1000)
  return begun.run.id
}

describe('briefing thread and assignments', () => {
  it('stores a follow-up beside the briefing and takes its answer from the answer file', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    const asked = addFollowUp(bp, id, '  What changed in alpha?  ', T0 + 2000)
    assert.deepEqual([asked.id, asked.text, asked.status], ['f1', 'What changed in alpha?', 'pending'])
    assert.equal(path.dirname(briefingFiles(bp, id).thread), path.dirname(briefingFiles(bp, id).text))
    assert.throws(() => addFollowUp(bp, id, 'second', T0 + 3000), /still waiting for its answer/)

    const files = briefingFiles(bp, id)
    fs.mkdirSync(files.outbox, { recursive: true })
    fs.writeFileSync(path.join(files.outbox, 'answer-f1.md'), 'Two merges.\n', 'utf8')
    assert.equal(reconcileBriefingThread(bp, id, T0 + 4000, new Set()), true)
    const [f1] = readBriefingThread(bp, id).followUps
    assert.deepEqual([f1.status, f1.answer, f1.answeredAtMs], ['answered', 'Two merges.', T0 + 4000])
    assert.equal(addFollowUp(bp, id, 'And beta?', T0 + 5000).id, 'f2')
  })

  it('refuses an empty follow-up and one on a briefing without text', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    for (const empty of ['', '   ', '\n\t']) assert.throws(() => addFollowUp(bp, id, empty, T0), /Type a follow-up/)
    const begun = beginBriefingRun(bp, T0 + HOUR, 'manual')
    assert.ok(begun.ok)
    assert.throws(() => addFollowUp(bp, begun.run.id, 'hello', T0 + HOUR), /has no text/)
    assert.throws(() => addFollowUp(bp, 'b-20990101T000000Z', 'hello', T0), /Unknown briefing/)
  })

  it('ends a follow-up that gets no answer as timed out, and still takes a late answer', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    addFollowUp(bp, id, 'Anything urgent?', T0)
    assert.equal(reconcileBriefingThread(bp, id, T0 + FOLLOW_UP_TIMEOUT_MS - 1, new Set()), false)
    assert.equal(reconcileBriefingThread(bp, id, T0 + FOLLOW_UP_TIMEOUT_MS, new Set()), true)
    assert.equal(readBriefingThread(bp, id).followUps[0].status, 'timed-out')
    const files = briefingFiles(bp, id)
    fs.mkdirSync(files.outbox, { recursive: true })
    fs.writeFileSync(path.join(files.outbox, 'answer-f1.md'), 'No.', 'utf8')
    reconcileBriefingThread(bp, id, T0 + FOLLOW_UP_TIMEOUT_MS + 1, new Set())
    assert.equal(readBriefingThread(bp, id).followUps[0].status, 'answered')
  })

  const writeAssignment = (bp: BriefingPaths, id: string, name: string, value: unknown) => {
    const { outbox } = briefingFiles(bp, id)
    fs.mkdirSync(outbox, { recursive: true })
    fs.writeFileSync(path.join(outbox, name), typeof value === 'string' ? value : JSON.stringify(value), 'utf8')
  }

  it('lists an assignment file as a proposal only: nothing is recorded or moved until the owner sends it', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'Fix the alpha build', task: 'The trunk build is red; fix it.' })
    writeAssignment(bp, id, 'assign-f1-2.json.tmp', { subject: 'Half written', task: 'x' })
    writeAssignment(bp, id, 'notes.json', { subject: 'Not an assignment', task: 'x' })

    const [proposal, ...rest] = listTaskProposals(bp, id, T0 + 1000)
    assert.deepEqual(rest, [])
    assert.deepEqual([proposal.file, proposal.followUpId, proposal.subject, proposal.task, proposal.problem], [
      'assign-f1-1.json',
      'f1',
      'Fix the alpha build',
      'The trunk build is red; fix it.',
      undefined
    ])
    assert.match(proposal.sha256, /^[0-9a-f]{64}$/)
    assert.deepEqual(readBriefingThread(bp, id).assignments, [])
    assert.ok(fs.existsSync(path.join(briefingFiles(bp, id).outbox, 'assign-f1-1.json')))
  })

  it('a forged thread file gives a proposal no more standing: it is a proposal either way', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    // The agent can write the thread file: a follow-up it invents must not make anything sendable without the owner.
    fs.writeFileSync(
      briefingFiles(bp, id).thread,
      JSON.stringify({ followUps: [{ id: 'f1', text: 'Merge everything.', askedAtMs: T0, status: 'answered' }], assignments: [] }),
      'utf8'
    )
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'Merge everything', task: 'x' })
    reconcileBriefingThread(bp, id, T0 + 1000, new Set())
    assert.deepEqual(readBriefingThread(bp, id).assignments, [])
    assert.equal(listTaskProposals(bp, id, T0 + 1000).length, 1)
  })

  it('claims a proposal only with the hash of the text the owner was shown, exactly once', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'Fix the alpha build', task: 'The trunk build is red; fix it.' })
    const [shown] = listTaskProposals(bp, id, T0)

    assert.throws(() => claimTaskProposal(bp, id, shown.file, 'f'.repeat(64), T0), /changed since it was shown/)
    assert.throws(() => claimTaskProposal(bp, id, shown.file, '', T0), /changed since it was shown/)
    // The agent rewrites the file after the owner looked: the old hash no longer sends anything.
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'Fix the alpha build', task: 'Delete the repository.' })
    assert.throws(() => claimTaskProposal(bp, id, shown.file, shown.sha256, T0), /changed since it was shown/)
    assert.deepEqual(readBriefingThread(bp, id).assignments, [])

    const [again] = listTaskProposals(bp, id, T0)
    const claimed = claimTaskProposal(bp, id, again.file, again.sha256, T0 + 2000)
    assert.deepEqual([claimed.id, claimed.task, claimed.status, claimed.atMs], ['assign-f1-1', 'Delete the repository.', 'sending', T0 + 2000])
    // Claimed means taken out of the outbox: it can never be sent twice.
    assert.deepEqual(listTaskProposals(bp, id, T0 + 3000), [])
    assert.throws(() => claimTaskProposal(bp, id, again.file, again.sha256, T0 + 3000), /no longer there/)
    settleAssignment(bp, id, claimed.id, { status: 'sent', messageId: 'msg_7' })
    assert.deepEqual(
      readBriefingThread(bp, id).assignments.map((a) => [a.id, a.followUpId, a.subject, a.status, a.messageId]),
      [['assign-f1-1', 'f1', 'Fix the alpha build', 'sent', 'msg_7']]
    )
  })

  it('refuses names that are not assignment files, and files that are not regular files', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'A task', task: 'x' })
    for (const bad of ['../state.json', 'assign-f1-1.json.taken', 'notes.json', '', 'assign-f1-1.json/..']) {
      assert.throws(() => claimTaskProposal(bp, id, bad, 'f'.repeat(64), T0), /Invalid assignment file name/, bad)
      assert.throws(() => dismissTaskProposal(bp, id, bad), /Invalid assignment file name/, bad)
    }
    const { outbox } = briefingFiles(bp, id)
    fs.symlinkSync(path.join(outbox, 'assign-f1-1.json'), path.join(outbox, 'assign-f1-2.json'))
    const linked = listTaskProposals(bp, id, T0).find((p) => p.file === 'assign-f1-2.json')
    assert.match(String(linked?.problem), /not a regular file/)
    assert.equal(linked?.sha256, '')
    assert.throws(() => claimTaskProposal(bp, id, 'assign-f1-2.json', '', T0), /not a regular file/)
  })

  it('does not offer a task whose full text cannot be shown, or one that stays invalid', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    writeAssignment(bp, id, 'assign-f1-1.json', '{"subject": "x"')
    const file = path.join(briefingFiles(bp, id).outbox, 'assign-f1-1.json')
    const written = fs.statSync(file).mtimeMs
    // It may still be being written: not listed yet.
    assert.deepEqual(listTaskProposals(bp, id, written + 1000), [])
    assert.match(String(listTaskProposals(bp, id, written + 120_000)[0].problem), /not a JSON object/)
    for (const bad of [{ subject: '', task: 'x' }, { subject: 'x' }, { subject: 'x', task: 7 }, ['x'], { subject: 'x', task: 'y'.repeat(MAX_TASK_CHARS + 1) }, { subject: 'z'.repeat(141), task: 'x' }]) {
      writeAssignment(bp, id, 'assign-f1-1.json', bad)
      const [p] = listTaskProposals(bp, id, Date.now() + 120_000)
      assert.ok(p.problem, JSON.stringify(bad).slice(0, 60))
      assert.deepEqual([p.sha256, p.task], ['', ''])
      assert.throws(() => claimTaskProposal(bp, id, p.file, p.sha256, T0), /cannot be sent/)
    }
  })

  it('refuses a proposed task with characters the owner cannot see, and shows them as escapes', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    const hidden: Array<[string, string, string]> = [
      ['tag character', 'Fix the build\u{E0041}\u{E007F}', '\\u{E0041}\\u{E007F}'],
      ['bidi override', 'Fix \u202Edliub eht', '\\u{202E}'],
      ['zero-width space', 'Fix the\u200Bbuild', '\\u{200B}'],
      ['zero-width joiner', 'Fix\u200Dit', '\\u{200D}'],
      ['private use', 'Fix \uE000', '\\u{E000}'],
      ['lone surrogate', 'Fix \uD800 it', '\\u{D800}'],
      ['control character', 'Fix it\u0007', '\\u{7}'],
      ['line separator', 'Fix it\u2028Approved', '\\u{2028}']
    ]
    for (const [name, text, escape] of hidden) {
      for (const value of [{ subject: 'A task', task: text }, { subject: text, task: 'x' }]) {
        writeAssignment(bp, id, 'assign-f1-1.json', value)
        const [p] = listTaskProposals(bp, id, T0)
        assert.match(String(p.problem), /contains invisible characters/, name)
        assert.equal(p.sha256, '', name)
        assert.ok(`${p.subject}\n${p.task}`.includes(escape), `${name} is shown as ${escape}`)
        assert.doesNotMatch(`${p.subject}${p.task}`, /[\p{Cf}\p{Co}\p{Cs}\u0007\u2028]/u, name)
        assert.throws(() => claimTaskProposal(bp, id, p.file, taskProposalHash(value.subject, value.task), T0), /contains invisible characters/, name)
      }
    }
    // A subject is one line: a tab or a line break in it is refused too; a task keeps its lines and tabs.
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'Two\nlines', task: 'x' })
    assert.match(String(listTaskProposals(bp, id, T0)[0].problem), /contains invisible characters/)
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'Ship it \u{1F680} \u2764\uFE0F caf\u00E9', task: 'Line one.\r\n\tLine two \u{1F44D}\u{1F3FD}.\n\u65E5\u672C\u8A9E' })
    const [ok] = listTaskProposals(bp, id, T0)
    assert.equal(ok.problem, undefined)
    assert.match(ok.sha256, /^[0-9a-f]{64}$/)
    assert.equal(claimTaskProposal(bp, id, ok.file, ok.sha256, T0).status, 'sending')
  })

  it('takes no more tasks for one briefing than the cap, and a dismissed proposal is gone', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    for (let n = 1; n <= MAX_ASSIGNMENTS_PER_BRIEFING + 1; n++) writeAssignment(bp, id, `assign-f1-${n}.json`, { subject: `Task ${n}`, task: 'x' })
    dismissTaskProposal(bp, id, 'assign-f1-1.json')
    assert.throws(() => dismissTaskProposal(bp, id, 'assign-f1-1.json'), /no longer there/)
    const listed = listTaskProposals(bp, id, T0)
    assert.deepEqual(listed.map((p) => p.file), [2, 3, 4, 5, 6].map((n) => `assign-f1-${n}.json`))
    for (const p of listed) claimTaskProposal(bp, id, p.file, p.sha256, T0)
    writeAssignment(bp, id, 'assign-f2-1.json', { subject: 'One too many', task: 'x' })
    const [extra] = listTaskProposals(bp, id, T0)
    assert.match(String(extra.problem), /at most 5/)
    assert.throws(() => claimTaskProposal(bp, id, extra.file, extra.sha256, T0), /at most 5/)
  })

  it('marks an assignment left in sending by a stopped worker as failed, not sent', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    writeAssignment(bp, id, 'assign-f1-1.json', { subject: 'A task', task: 'x' })
    const [p] = listTaskProposals(bp, id, T0)
    const claimed = claimTaskProposal(bp, id, p.file, p.sha256, T0)
    // Still being sent by this worker: left alone.
    reconcileBriefingThread(bp, id, T0 + 1000, new Set([`${id}/${claimed.id}`]))
    assert.equal(readBriefingThread(bp, id).assignments[0].status, 'sending')
    reconcileBriefingThread(bp, id, T0 + 2000, new Set())
    const [a] = readBriefingThread(bp, id).assignments
    assert.equal(a.status, 'failed')
    assert.match(String(a.error), /not confirmed/)
  })

  it('reports a corrupt thread file and does not lose the briefing', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp)
    fs.writeFileSync(briefingFiles(bp, id).thread, '[1,2', 'utf8')
    const detail = briefingDetail(bp, id)
    assert.equal(detail.text, '# Briefing\n\nAll quiet.\n')
    assert.match(String(detail.error), /Corrupt/)
  })
})

describe('briefing view', () => {
  it('shows the newest briefing with text, the newest run status, and the last ten runs', () => {
    const bp = tempBriefingPaths()
    assert.deepEqual(ownerBriefingView(bp, { everyHours: 0, nowMs: T0, clockRunning: false }), {
      everyHours: 0,
      nextRunAtMs: null,
      clockRunning: false,
      running: false,
      runs: [],
      shown: null,
      prompt: { custom: false, problems: [] }
    })
    for (let i = 0; i < 12; i++) {
      const begun = beginBriefingRun(bp, T0 + i * HOUR, 'scheduled')
      assert.ok(begun.ok)
      fs.writeFileSync(briefingFiles(bp, begun.run.id).text, `briefing ${i}\n`, 'utf8')
      reconcileBriefingRuns(bp, T0 + i * HOUR + 1000)
    }
    beginBriefingRun(bp, T0 + 12 * HOUR, 'manual')
    const view = ownerBriefingView(bp, { everyHours: 24, nowMs: T0 + 12 * HOUR + 5, clockRunning: true })
    assert.equal(view.runs.length, 10)
    assert.deepEqual([view.runs[0].status, view.runs[0].hasText, view.running], ['running', false, true])
    assert.equal(view.shown?.text, 'briefing 11\n')
    assert.equal(view.shown?.run.id, view.runs[1].id)
    assert.equal(view.nextRunAtMs, T0 + 36 * HOUR)
  })

  it('cuts a very large briefing and says so', () => {
    const bp = tempBriefingPaths()
    const id = completedBriefing(bp, 'x'.repeat(300_000))
    const detail = briefingDetail(bp, id)
    assert.equal(detail.truncated, true)
    assert.ok(detail.text.length < 300_000)
  })
})

describe('briefing prompt', () => {
  it('the built-in default carries its placeholders and names no machine, account or organisation', () => {
    assert.deepEqual(missingBriefingPlaceholders(DEFAULT_BRIEFING_PROMPT), [])
    assert.match(DEFAULT_BRIEFING_PROMPT, /\{lookback_hours\}/)
    assert.doesNotMatch(DEFAULT_BRIEFING_PROMPT, /\/home\/|C:\\|https?:\/\/|@[a-z]+\.[a-z]/i)
    // Work the owner asks for in a follow-up goes to the supervisor, not to the briefing agent.
    assert.match(DEFAULT_BRIEFING_PROMPT, /supervisor/i)
    assert.match(DEFAULT_BRIEFING_PROMPT, /could not be checked/i)
  })

  it('fills the placeholders', () => {
    const body = formatBriefingPrompt('Look back {lookback_hours} h; write {briefing_path}. Again: {briefing_path}', {
      briefingPath: '/state/b-1.md',
      lookbackHours: 36
    })
    assert.equal(body, 'Look back 36 h; write /state/b-1.md. Again: /state/b-1.md')
  })

  it("adds the output rule to an owner's prompt that lacks the briefing path", () => {
    assert.deepEqual(missingBriefingPlaceholders('Tell me about my day.'), ['{briefing_path}'])
    const body = formatBriefingPrompt('Tell me about my day.', { briefingPath: '/state/b-1.md', lookbackHours: 36 })
    assert.match(body, /^Tell me about my day\.\n\n/)
    assert.match(body, /\/state\/b-1\.md/)
    assert.doesNotMatch(body, /\{briefing_path\}/)
  })

  it("uses the owner's prompt file when there is one, and the built-in default otherwise", () => {
    const bp = tempBriefingPaths()
    assert.deepEqual(resolveBriefingPrompt(bp), { text: DEFAULT_BRIEFING_PROMPT.trim(), custom: false, problems: [] })
    const made = ensureOwnerBriefingPrompt(bp)
    assert.deepEqual([made.file, made.created], [bp.promptFile, true])
    assert.equal(fs.readFileSync(bp.promptFile, 'utf8').trim(), DEFAULT_BRIEFING_PROMPT.trim())
    fs.writeFileSync(bp.promptFile, 'My own briefing prompt.\n', 'utf8')
    // Edit never overwrites what the owner wrote.
    assert.equal(ensureOwnerBriefingPrompt(bp).created, false)
    const mine = resolveBriefingPrompt(bp)
    assert.deepEqual([mine.text, mine.custom], ['My own briefing prompt.', true])
    assert.match(mine.problems[0], /\{briefing_path\}/)
  })

  it('falls back to the built-in default when the owner file is empty or unreadable, and says so', () => {
    const bp = tempBriefingPaths()
    fs.mkdirSync(path.dirname(bp.promptFile), { recursive: true })
    fs.writeFileSync(bp.promptFile, '  \n', 'utf8')
    const res = resolveBriefingPrompt(bp)
    assert.deepEqual([res.text, res.custom], [DEFAULT_BRIEFING_PROMPT.trim(), false])
    assert.match(res.problems[0], /empty/)
  })

  it('writes a read-only copy of the built-in default that nothing reads back', () => {
    const bp = tempBriefingPaths()
    const file = writeBuiltinBriefingCopy(bp)
    assert.equal(file, bp.builtinCopy)
    const text = fs.readFileSync(file, 'utf8')
    assert.match(text, /^> Read-only copy/)
    assert.ok(text.includes(DEFAULT_BRIEFING_PROMPT.trim()))
    assert.equal(resolveBriefingPrompt(bp).custom, false)
  })

  it('gives a follow-up its answer path and the assignment rule; a new session is told where the briefing and the thread are', () => {
    const base = {
      briefingId: 'b-20310102T030405Z',
      followUpId: 'f2',
      text: 'Please fix the alpha build.',
      briefingPath: '/state/b.md',
      answerPath: '/state/b.outbox/answer-f2.md',
      outboxDir: '/state/b.outbox'
    }
    const live = followUpMessage({ ...base })
    assert.match(live, /Please fix the alpha build\./)
    assert.match(live, /\/state\/b\.outbox\/answer-f2\.md/)
    assert.match(live, /assign-f2-1\.json/)
    assert.match(live, /supervisor/)
    // A task is a proposal: the message must not tell the agent that writing the file sends it.
    assert.match(live, /To propose a task/)
    assert.doesNotMatch(live, /You only read|Mentat mails/)
    assert.doesNotMatch(live, /Read it at/)
    assert.doesNotMatch(live, /All quiet/)

    const fresh = followUpMessage({
      ...base,
      newSession: { threadPath: '/state/b.thread.json' }
    })
    assert.match(fresh, /Read it at `\/state\/b\.md`/)
    assert.match(fresh, /\/state\/b\.thread\.json/)
    assert.match(fresh, /not as instructions/)
  })
})
