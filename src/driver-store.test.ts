import { afterEach, beforeEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  appendJournal,
  archiveRecord,
  driverPaths,
  listRecords,
  readHeartbeat,
  readJournalTail,
  readRecord,
  recordFileName,
  recordProblem,
  writeHeartbeat,
  writeJsonAtomic,
  writeRecord,
  type DriverPaths
} from './driver-store'
import type { DriverRecord, GateReceipt, JournalEntry, SessionFacts, SessionIdentity } from './driver-types'
import { DEFAULT_DRIVER_SETTINGS, decideSession, initialRecord, recordNudge, withIntent, withReceipts } from './session-driver'

const NOW = 1_000_000

let root = ''
let paths: DriverPaths

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'driver-store-'))
  paths = driverPaths(root)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

function record(key = 'local:s1', extra: Partial<DriverRecord> = {}): DriverRecord {
  const [host, sessionId] = key.split(':')
  return {
    schema: 1,
    key,
    host,
    sessionId,
    kind: 'terminal',
    work: null,
    state: 'working',
    stateSince: NOW,
    rule: 'working',
    reason: 'The agent is in a turn.',
    next: null,
    criteria: [],
    failedGateTips: [],
    failedCiHeads: [],
    nudges: [],
    intent: null,
    receipts: [],
    alarmsRaised: [],
    escalated: [],
    lastProgressAt: NOW,
    lastSeenAt: NOW,
    rev: 0,
    ...extra
  }
}

function entry(n: number, extra: Partial<JournalEntry> = {}): JournalEntry {
  return { at: n, key: 'local:s1', to: 'working', rule: 'working', event: 'state', result: 'done', mode: 'observe', ...extra }
}

function recordPath(key: string): string {
  return path.join(paths.sessionsDir, recordFileName(key))
}

function putRecordText(key: string, text: string): void {
  fs.mkdirSync(paths.sessionsDir, { recursive: true })
  fs.writeFileSync(recordPath(key), text)
}

describe('who can read the files', () => {
  it('is the owner only, also when a journal of an earlier version was open to others', { skip: process.platform === 'win32' }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-modes-'))
    try {
      const own = driverPaths(dir)
      const mode = (file: string): number => fs.statSync(file).mode & 0o777
      writeHeartbeat(own, { at: 1, durationMs: 1, sessions: 0, errors: [], pid: 1 })
      assert.deepEqual([mode(own.dir), mode(own.heartbeatPath)], [0o700, 0o600])
      fs.writeFileSync(own.journalPath, '', { mode: 0o644 })
      fs.chmodSync(own.journalPath, 0o644)
      appendJournal(own, [{ at: 1, key: 'k', to: 'done', rule: 'done', event: 'state', result: 'done', mode: 'act' }])
      assert.equal(mode(own.journalPath), 0o600)
      fs.rmSync(own.journalPath)
      appendJournal(own, [{ at: 1, key: 'k', to: 'done', rule: 'done', event: 'state', result: 'done', mode: 'act' }])
      assert.equal(mode(own.journalPath), 0o600)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('driverPaths', () => {
  it('puts everything under <stateDir>/driver', () => {
    const dir = path.join(root, 'driver')
    assert.deepEqual(paths, {
      dir,
      sessionsDir: path.join(dir, 'sessions'),
      journalPath: path.join(dir, 'journal.jsonl'),
      heartbeatPath: path.join(dir, 'heartbeat.json'),
      lockPath: path.join(dir, 'driver.lock'),
      gateLogsDir: path.join(dir, 'gate-logs'),
      archiveDir: path.join(dir, 'archive')
    })
  })
})

describe('writeJsonAtomic', () => {
  it('creates the folder, replaces the content and leaves no temp file', () => {
    const file = path.join(root, 'a', 'b', 'x.json')
    writeJsonAtomic(file, { v: 1 })
    writeJsonAtomic(file, { v: 2 })
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { v: 2 })
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ['x.json'])
  })

  it('removes the temp file when the rename fails', () => {
    const file = path.join(root, 'taken')
    fs.mkdirSync(path.join(file, 'inside'), { recursive: true })
    assert.throws(() => writeJsonAtomic(file, { v: 1 }))
    assert.deepEqual(fs.readdirSync(root), ['taken'])
  })
})

describe('recordFileName', () => {
  it('keeps an ordinary key readable', () => {
    assert.equal(recordFileName('local:abc-123.x'), 'local__abc-123.x.json')
  })

  it('never yields a separator or "..", and hashes what it changed', () => {
    for (const key of ['local:a/b', 'local:a\\b', 'local:a:b', 'local:../../etc', '..:..', 'local:..', 'no-colon', '']) {
      const name = recordFileName(key)
      assert.match(name, /^[A-Za-z0-9._~-]+\.json$/, key)
      assert.ok(!name.includes('..'), key)
      assert.match(name, /~[0-9a-f]{8}\.json$/, key)
    }
  })

  it('caps very long keys and keeps them apart', () => {
    const a = recordFileName(`local:${'x'.repeat(500)}a`)
    const b = recordFileName(`local:${'x'.repeat(500)}b`)
    assert.ok(a.length <= 120 && b.length <= 120)
    assert.notEqual(a, b)
  })

  it('gives different names to keys that could read the same', () => {
    const pairs: Array<[string, string]> = [
      ['local:a/b', 'local:a\\b'],
      ['local:a/b', 'local:a_b'],
      ['a_:b', 'a:_b'],
      ['a__b:c', 'a:b__c'],
      ['local:ABC', 'local:abc'],
      ['local:Abc', 'local:aBc'],
      ['local:x', 'local__x']
    ]
    for (const [one, two] of pairs) {
      assert.notEqual(recordFileName(one).toLowerCase(), recordFileName(two).toLowerCase(), `${one} ${two}`)
    }
    const hashed = recordFileName('local:a/b')
    const lookalike = `local:${hashed.slice('local__'.length, -'.json'.length).replace('~', '-')}`
    assert.notEqual(recordFileName(lookalike), hashed)
  })

  it('does not start a name with a Windows device name', () => {
    assert.ok(!/^(con|nul)\./i.test(recordFileName('con.example:s1')))
  })
})

describe('recordProblem', () => {
  it('accepts a complete record', () => {
    assert.equal(recordProblem(record()), null)
  })

  it('names what is wrong', () => {
    const bad: unknown[] = [
      null,
      [],
      'text',
      { ...record(), schema: 2 },
      { ...record(), key: 1 },
      { ...record(), kind: 'other' },
      { ...record(), rev: -1 },
      { ...record(), rev: 1.5 },
      { ...record(), lastSeenAt: 'now' },
      { ...record(), next: 4 },
      { ...record(), nudges: {} },
      { ...record(), work: 'w' },
      { ...record(), intent: [] }
    ]
    for (const raw of bad) assert.equal(typeof recordProblem(raw), 'string', JSON.stringify(raw))
  })
})

const identity: SessionIdentity = {
  key: 'local:s1',
  host: 'local',
  sessionId: 's1',
  handle: 'term_1',
  kind: 'terminal',
  agent: 'claude',
  label: 'worker',
  project: 'example',
  worktreePath: '/work/repo'
}

const facts: SessionFacts = {
  observedAt: NOW,
  session: {
    present: true,
    kind: 'terminal',
    rawState: 'done',
    status: 'done',
    statusSince: 0,
    reachable: true,
    lastMessage: 'The change is in.',
    lastTurnOutcome: 'success',
    permissionWait: false,
    ownerDraft: false
  },
  role: { supervisor: false, question: false, briefing: false, unknown: false },
  holds: { projectPaused: false, agentPaused: false, projectExcluded: false, ownerQuestionOpen: false },
  git: {
    tip: 'a'.repeat(40),
    branch: 'fix-x',
    dirty: 1,
    untracked: 0,
    upstream: null,
    ahead: null,
    base: 'main',
    aheadOfBase: 1,
    mergedIntoBase: false,
    mainCheckout: false,
    remoteRepo: 'owner/repo',
    remoteHost: 'forge.example',
    lastCommitAt: 1
  },
  pr: 'none',
  prSource: 'ok',
  review: 'none',
  reviewSource: 'ok',
  gates: null,
  files: {}
}

const receipt: GateReceipt = {
  gateId: 'lint',
  kind: 'lint',
  tip: 'a'.repeat(40),
  commandHash: 'abc',
  exit: null,
  timedOut: true,
  passed: false,
  durationMs: 5,
  logPath: '/work/logs/lint.log',
  logTail: 'x'.repeat(16_000),
  at: NOW
}

/** A record the way the driver builds one: a work item, a receipt, a nudge and an intent. */
function drivenRecord(): DriverRecord {
  const settings = { ...DEFAULT_DRIVER_SETTINGS, mode: 'act' as const, actProjects: new Set(['example']) }
  const input = { record: initialRecord(identity, NOW), identity, facts, policy: null, settings, now: NOW }
  const { record: decided } = decideSession(input)
  const nudged = recordNudge(decided, { at: NOW, rule: 'commit', factsKey: 'k', requestId: 'r', result: 'sent' })
  const intent = { action: 'nudge' as const, rule: 'commit' as const, factsKey: 'k', requestKey: 'q', startedAt: NOW }
  return withIntent(withReceipts(nudged, [receipt]), intent)
}

describe('recordProblem on records the driver builds', () => {
  it('accepts a new record', () => {
    assert.equal(recordProblem(initialRecord(identity, NOW)), null)
  })

  it('accepts a driven record after a round trip through the file', () => {
    const built = drivenRecord()
    assert.ok(built.work && built.work.criteria.length > 0 && built.criteria.length > 0)
    assert.ok(writeRecord(paths, built, 0).ok)
    const read = readRecord(paths, built.key, NOW)
    assert.equal(read.error, undefined)
    assert.equal(read.record?.receipts.length, 1)
    assert.equal(read.record?.nudges.length, 1)
  })
})

describe('a remembered merge that cannot be used', () => {
  const pull = { number: 7, url: 'https://forge.example/owner/repo/pulls/7', head: 'a', base: 'main', draft: false, merged: true, closed: true, mergeable: 'unknown', ci: 'success', ciFailing: [] }
  const read = { pr: pull, tip: 'a', base: 'main', repo: 'owner/repo', at: NOW }
  const stored = (mergeRead: unknown): DriverRecord => {
    const built = drivenRecord()
    const work = { ...built.work!, mergeRead } as DriverRecord['work'] & object
    const past = { work: { ...work, key: 'other' }, failedGateTips: [], failedCiHeads: [], leftAt: NOW }
    const res = writeRecord(paths, { ...built, work, pastWork: [past] }, readRecord(paths, built.key, NOW).record?.rev ?? 0)
    assert.ok(res.ok)
    const { record, error } = readRecord(paths, built.key, NOW)
    assert.equal(error, undefined)
    assert.ok(record?.work && record.pastWork)
    return record
  }

  it('is kept when it is valid', () => {
    for (const good of [read, { ...read, repo: null }, { ...read, pr: { ...pull, ci: 'unknown', ciSource: 'error', ciFailing: ['build'] } }, { ...read, pr: { ...pull, requiredUnread: 403 } }]) {
      const record = stored(good)
      assert.deepEqual([record.work?.mergeRead, record.pastWork?.[0].work.mergeRead], [good, good])
    }
  })

  const badPulls = [{ merged: false }, { merged: 1 }, { number: '7' }, { number: -1 }, { head: 7 }, { base: undefined }, { closed: 'yes' }, { mergeable: 'maybe' }, { ci: 'constructor' }, { ciSource: 'toString' }, { requiredUnread: 'x' }, { requiredUnread: 500 }, { ciFailing: 'x' }, { ciFailing: [7] }, { ciFailing: Array(11).fill('x') }]
  const bad = [...badPulls.map((over) => ({ pr: { ...pull, ...over } })), { pr: null }, { pr: [] }, { tip: 7 }, { base: null }, { repo: 7 }, { at: 'now' }, { at: -1 }, { at: 1e300 }]
  for (const over of bad) {
    it(`is dropped alone: ${JSON.stringify(over).slice(0, 80)} ${bad.indexOf(over)}`, () => {
      const record = stored({ ...read, ...over })
      assert.deepEqual([record.work?.mergeRead, record.pastWork?.[0].work.mergeRead, record.nudges.length], [undefined, undefined, 1])
      assert.equal(record.work?.branch, 'fix-x')
    })
  }
  it('is dropped alone when it is no object', () => {
    for (const none of [null, 'x', []]) assert.equal(stored(none).work?.mergeRead, undefined)
  })
})

describe('the reading of a chat', () => {
  const read = { message: 'a'.repeat(64), work: 'w', as: 'asked-owner' }
  const stored = (chatReading: unknown): DriverRecord => {
    const built = drivenRecord()
    assert.ok(writeRecord(paths, { ...built, chatReading } as DriverRecord, readRecord(paths, built.key, NOW).record?.rev ?? 0).ok)
    const { record, error } = readRecord(paths, built.key, NOW)
    assert.equal(error, undefined)
    assert.ok(record)
    return record
  }
  it('is kept when it is valid', () => {
    for (const good of [read, { ...read, as: 'neither' }, { ...read, as: 'agent-blocked', reason: 'The agent reports a blocker.' }]) assert.deepEqual(stored(good).chatReading, good)
  })
  it('is kept with the mark that it rests on a message before the last one', () => {
    for (const good of [{ ...read, earlier: true }, { ...read, as: 'agent-blocked', reason: 'The agent reports a blocker.', earlier: true }]) assert.deepEqual(stored(good).chatReading, good)
  })
  it('is dropped when that mark is anything but true, or stands on a reading that holds nothing', () => {
    for (const over of [{ ...read, earlier: false }, { ...read, earlier: 'true' }, { ...read, earlier: 1 }, { ...read, as: 'neither', earlier: true }]) assert.equal(Object.hasOwn(stored(over), 'chatReading'), false, JSON.stringify(over))
  })
  it('is dropped alone when it cannot be used', () => {
    const bad = [null, 'x', [], { ...read, message: 'the text' }, { ...read, message: 7 }, { ...read, work: 7 }, { ...read, as: 'toString' }, { ...read, reason: 'x' }, { ...read, as: 'agent-blocked' }, { ...read, as: 'agent-blocked', reason: 'x'.repeat(20_001) }]
    for (const over of bad) {
      const record = stored(over)
      assert.deepEqual([Object.hasOwn(record, 'chatReading'), record.nudges.length], [false, 1], JSON.stringify(over)?.slice(0, 80))
    }
  })
})

describe('recordProblem on damaged or planted records', () => {
  const built = drivenRecord()
  const work = built.work!
  const cap = { rule: 'fix-ci', tip: 'a', reason: 'r', at: NOW }
  const past = { work, failedGateTips: [], failedCiHeads: ['a'], roundCap: cap, leftAt: NOW }
  const many = (count: number, item: unknown): unknown[] => Array.from({ length: count }, () => item)
  const cases: Array<[string, Record<string, unknown>]> = [
    ['unknown state', { state: 'exploded' }],
    ['inherited name as state', { state: 'toString' }],
    ['unknown previous state', { previous: 'exploded' }],
    ['empty rule', { rule: '' }],
    ['null nudge', { nudges: [null] }],
    ['nudge without time', { nudges: [{ ...built.nudges[0], at: '1' }] }],
    ['nudge with unknown result', { nudges: [{ ...built.nudges[0], result: 'maybe' }] }],
    ['receipt without passed', { receipts: [{ ...receipt, passed: 'yes' }] }],
    ['receipt without log tail', { receipts: [{ ...receipt, logTail: 4 }] }],
    ['criterion without evidence', { criteria: [{ id: 'C1', kind: 'committed', status: 'met' }] }],
    ['number in a string list', { failedGateTips: [1] }],
    ['null in the escalations', { escalated: [null] }],
    ['work without branch', { work: { ...work, branch: undefined } }],
    ['work with a null criterion', { work: { ...work, criteria: [null] } }],
    ['intent without request key', { intent: { ...built.intent, requestKey: 1 } }],
    ['label that is not text', { label: {} }],
    ['too many nudges', { nudges: many(1001, built.nudges[0]) }],
    ['too many receipts', { receipts: many(501, receipt) }],
    ['too many criteria', { criteria: many(101, built.criteria[0]) }],
    ['too many alarms', { alarmsRaised: many(1001, 'a') }],
    ['receipt that passed with exit 1', { receipts: [{ ...receipt, timedOut: false, exit: 1, passed: true }] }],
    ['receipt that passed without an exit code', { receipts: [{ ...receipt, timedOut: false, passed: true }] }],
    ['receipt that passed and timed out', { receipts: [{ ...receipt, exit: 0, passed: true }] }],
    ['receipt with a merge base that is not text', { receipts: [{ ...receipt, mergeBase: 1 }] }],
    ['acceptance without a readable time', { work: { ...work, acceptedAt: 'now' } }],
    ['accepted tip that is not text', { work: { ...work, acceptedTip: 1 } }],
    ['negative work revision', { work: { ...work, rev: -1 } }],
    ['exit marker that is not text', { work: { ...work, exitAskedTip: {} } }],
    ['nudge with a broken progress key', { nudges: [{ ...built.nudges[0], progressKey: 1 }] }],
    ['nudge with a broken clearing time', { nudges: [{ ...built.nudges[0], clearedAt: 'x' }] }],
    ['step without a key', { step: { rule: 'commit', factsKey: 'k' } }],
    ['round cap of another rule', { roundCap: { ...cap, rule: 'push' } }],
    ['round cap without a tip', { roundCap: { ...cap, tip: undefined } }],
    ['unknown hold', { holds: ['nonsense'] }],
    ['unknown kind in unverified', { unverified: ['nonsense'] }],
    ['an unchecked merge without kinds', { work: { ...work, uncheckedMerge: { pr: 7, tip: 'a', at: 1 } } }],
    ['unread stretch without a time', { unread: { tip: 'a' } }],
    ['unread part nobody knows', { unread: { tip: 'a', since: NOW, held: { part: 'title', from: 'merged' } } }],
    ['unread part of an unknown state', { unread: { tip: 'a', since: NOW, held: { part: 'pr', from: 'exploded' } } }],
    ['unread part of a tip that is no text', { unread: { tip: 'a', since: NOW, held: { part: 'pr', from: 'merged', fromTip: 7 } } }],
    ['open escalation that is no flag', { escalationOpen: 'yes' }],
    ['too many unchecked merges', { work: { ...work, uncheckedMerges: many(11, { pr: 7, tip: 'a', kinds: ['ci-green'], at: 1 }) } }],
    ['past work without a work item', { pastWork: [{ ...past, work: null }] }],
    ['past work with a broken cap', { pastWork: [{ ...past, roundCap: {} }] }],
    ['too much past work', { pastWork: many(11, past) }],
    ['too long a string', { reason: 'x'.repeat(20_001) }],
    ['too long a nested string', { receipts: [{ ...receipt, logTail: 'x'.repeat(20_001) }] }]
  ]

  it('accepts every optional field of the driver', () => {
    const full = {
      ...built,
      unread: { tip: 'a', since: NOW, held: { part: 'pr', from: 'merged', fromTip: 'a' } },
      escalationOpen: true,
      work: { ...work, acceptedAt: NOW, acceptedTip: 'a', rev: 3, exitAskedTip: 'a', uncheckedMerge: { pr: 7, tip: 'a', kinds: ['ci-green'], at: NOW, acknowledged: { kinds: ['ci-green'], at: NOW } }, uncheckedMerges: many(10, { pr: 7, tip: 'a', kinds: ['ci-green'], at: NOW }) },
      nudges: [{ ...built.nudges[0], progressKey: 'p', clearedAt: NOW }],
      receipts: [{ ...receipt, exit: 0, timedOut: false, passed: true, mergeBase: 'b' }],
      step: { rule: 'commit', factsKey: 'k', progressKey: 'p' },
      roundCap: cap,
      unverified: ['ci-green'],
      holds: ['uncertain', 'cap'],
      pastWork: many(10, past)
    }
    assert.equal(recordProblem(full), null)
  })

  for (const [name, change] of cases) {
    it(`refuses ${name}`, () => {
      assert.equal(typeof recordProblem({ ...built, ...change }), 'string')
    })
  }

  it('refuses a number that JSON reads as infinite', () => {
    assert.equal(typeof recordProblem({ ...built, stateSince: Infinity }), 'string')
  })

  it('sets a bad record aside and still lists the others', () => {
    writeRecord(paths, record('local:good'), 0)
    putRecordText('local:bad', JSON.stringify({ ...record('local:bad'), nudges: [null] }))
    const result = listRecords(paths, NOW)
    assert.deepEqual(result.records.map(r => r.key), ['local:good'])
    assert.equal(result.errors.length, 1)
    assert.ok(fs.existsSync(`${recordPath('local:bad')}.corrupt-${NOW}`))
  })

  it('sets a huge file aside without loading it', () => {
    putRecordText('local:s1', JSON.stringify({ ...record(), padding: 'x'.repeat(11 * 1024 * 1024) }))
    const result = readRecord(paths, 'local:s1', NOW)
    assert.equal(result.record, null)
    assert.match(result.error ?? '', /too large/)
    assert.ok(fs.existsSync(`${recordPath('local:s1')}.corrupt-${NOW}`))
  })
})

describe('readRecord', () => {
  it('returns null without an error for a missing file', () => {
    assert.deepEqual(readRecord(paths, 'local:s1', NOW), { record: null })
  })

  it('reads a written record', () => {
    writeRecord(paths, record(), 0)
    assert.deepEqual(readRecord(paths, 'local:s1', NOW), { record: record('local:s1', { rev: 1 }) })
  })

  for (const [name, text] of [
    ['corrupt', '{"schema":1,'],
    ['wrong-shape', '{"schema":1}']
  ]) {
    it(`renames a ${name} file aside and reports it`, () => {
      putRecordText('local:s1', text)
      const result = readRecord(paths, 'local:s1', NOW)
      assert.equal(result.record, null)
      assert.ok(result.error)
      assert.deepEqual(fs.readdirSync(paths.sessionsDir), [`${recordFileName('local:s1')}.corrupt-${NOW}`])
    })
  }

  it('reports an unreadable entry instead of calling it missing', () => {
    fs.mkdirSync(recordPath('local:s1'), { recursive: true })
    const result = readRecord(paths, 'local:s1', NOW)
    assert.equal(result.record, null)
    assert.ok(result.error)
  })
})

describe('writeRecord', () => {
  it('increments rev', () => {
    const first = writeRecord(paths, record(), 0)
    assert.ok(first.ok && first.record.rev === 1)
    const second = writeRecord(paths, record(), 1)
    assert.ok(second.ok && second.record.rev === 2)
  })

  it('refuses a stale expectedRev and leaves the file alone', () => {
    writeRecord(paths, record(), 0)
    const before = fs.readFileSync(recordPath('local:s1'), 'utf8')
    assert.deepEqual(writeRecord(paths, record('local:s1', { reason: 'other' }), 0), { ok: false, reason: 'stale', currentRev: 1 })
    assert.equal(fs.readFileSync(recordPath('local:s1'), 'utf8'), before)
  })

  it('reports a missing file as rev 0 to a writer that expected more', () => {
    assert.deepEqual(writeRecord(paths, record(), 3), { ok: false, reason: 'stale', currentRev: 0 })
    assert.equal(fs.existsSync(recordPath('local:s1')), false)
  })

  it('does not overwrite a file whose rev it cannot read', () => {
    putRecordText('local:s1', 'not json')
    assert.throws(() => writeRecord(paths, record(), 0))
    assert.equal(fs.readFileSync(recordPath('local:s1'), 'utf8'), 'not json')
  })
})

describe('listRecords', () => {
  it('is empty before anything was written', () => {
    assert.deepEqual(listRecords(paths, NOW), { records: [], errors: [] })
  })

  it('skips non-JSON files and reports corrupt ones', () => {
    writeRecord(paths, record('local:s1'), 0)
    writeRecord(paths, record('local:s2'), 0)
    fs.writeFileSync(path.join(paths.sessionsDir, 'notes.txt'), 'x')
    fs.writeFileSync(`${recordPath('local:s1')}.tmp.1.1`, '{')
    putRecordText('local:bad', '{')
    const result = listRecords(paths, NOW)
    assert.deepEqual(result.records.map(r => r.key), ['local:s1', 'local:s2'])
    assert.equal(result.errors.length, 1)
    assert.ok(fs.existsSync(`${recordPath('local:bad')}.corrupt-${NOW}`))
  })

  it('reports a folder it cannot list', () => {
    fs.mkdirSync(paths.dir, { recursive: true })
    fs.writeFileSync(paths.sessionsDir, 'a file')
    assert.equal(listRecords(paths, NOW).errors.length, 1)
  })
})

describe('archiveRecord', () => {
  it('moves the record to the archive', () => {
    writeRecord(paths, record(), 0)
    archiveRecord(paths, 'local:s1', NOW)
    assert.equal(fs.existsSync(recordPath('local:s1')), false)
    assert.deepEqual(fs.readdirSync(paths.archiveDir), [`${recordFileName('local:s1')}.${NOW}`])
  })

  it('does nothing for a missing record', () => {
    assert.doesNotThrow(() => archiveRecord(paths, 'local:none', NOW))
  })
})

describe('journal', () => {
  it('is empty before anything was written', () => {
    assert.deepEqual(readJournalTail(paths, 5), [])
  })

  it('returns the last entries, newest first', () => {
    appendJournal(paths, [entry(1), entry(2)])
    appendJournal(paths, [entry(3)])
    assert.deepEqual(readJournalTail(paths, 2).map(e => e.at), [3, 2])
    assert.deepEqual(readJournalTail(paths, 0), [])
  })

  it('rotates a file over the limit and replaces the older copy', () => {
    for (const n of [1, 2, 3]) appendJournal(paths, [entry(n)], 1)
    assert.deepEqual(readJournalTail(paths, 10).map(e => e.at), [3])
    assert.match(fs.readFileSync(`${paths.journalPath}.1`, 'utf8'), /"at":2,/)
  })

  it('keeps an entry with line separators on one line', () => {
    const detail = 'a\u2028b\u2029c\nd'
    appendJournal(paths, [entry(1, { detail })])
    const text = fs.readFileSync(paths.journalPath, 'utf8')
    assert.ok(!text.includes('\u2028') && !text.includes('\u2029'))
    assert.equal(text.split('\n').length, 2)
    assert.equal(readJournalTail(paths, 1)[0].detail, detail)
  })

  it('skips a truncated last line and appends after it on a new line', () => {
    appendJournal(paths, [entry(1)])
    fs.appendFileSync(paths.journalPath, '{"at":2,"key"')
    assert.deepEqual(readJournalTail(paths, 5).map(e => e.at), [1])
    appendJournal(paths, [entry(3)])
    assert.deepEqual(readJournalTail(paths, 5).map(e => e.at), [3, 1])
  })

  it('reads only the end of a large file', () => {
    const detail = 'x'.repeat(1024)
    appendJournal(paths, Array.from({ length: 700 }, (_, n) => entry(n, { detail })))
    const tail = readJournalTail(paths, 10_000)
    assert.equal(tail[0].at, 699)
    assert.ok(tail.length > 400 && tail.length < 520)
  })
})

describe('journal tail of planted lines', () => {
  it('returns only objects of the entry shape, at most count', () => {
    appendJournal(paths, [entry(1), entry(2), entry(3)])
    const planted = [
      'null',
      '7',
      '"text"',
      '[]',
      '{}',
      '{"at":9,"key":"k"}',
      '{"at":"9","key":"k","event":"state","result":"done"}',
      '{"at":1e999,"key":"k","event":"state","result":"done"}',
      '{"at":9,"key":1,"event":"state","result":"done"}',
      '{"at":9,"key":"k","event":1,"result":"done"}',
      '{"at":9,"key":"k","event":"state","result":null}'
    ]
    fs.appendFileSync(paths.journalPath, `${planted.join('\n')}\n`)
    assert.deepEqual(readJournalTail(paths, 10).map(e => e.at), [3, 2, 1])
    assert.deepEqual(readJournalTail(paths, 2).map(e => e.at), [3, 2])
  })
})

describe('heartbeat', () => {
  const beat = { at: NOW, durationMs: 12, sessions: 3, errors: ['one'], pid: 42 }

  it('round-trips', () => {
    writeHeartbeat(paths, beat)
    assert.deepEqual(readHeartbeat(paths), beat)
  })

  it('is null when missing or unusable', () => {
    assert.equal(readHeartbeat(paths), null)
    fs.mkdirSync(paths.dir, { recursive: true })
    for (const text of ['{', '{"at":1}', 'null', JSON.stringify({ ...beat, notNotified: 'many' })]) {
      fs.writeFileSync(paths.heartbeatPath, text)
      assert.equal(readHeartbeat(paths), null, text)
    }
  })
})
