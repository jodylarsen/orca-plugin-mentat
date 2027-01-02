/**
 * Whole passes over sessions whose agent said something before its last message: a question, a wait or a blocker there
 * holds the session, and nothing there makes the driver send what the last message alone would not
 * (docs/session-driver.md sections 4.2 and 4.3). Every text here is invented.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass, type DriverPassDeps } from './driver-runner'
import { driverPaths, readHeartbeat, readJournalTail } from './driver-store'
import { FakeWorld, MINUTE, T0, actSettings, conversation, listed, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { serviceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const CHATS_ON = actSettings({ driverDriveChats: true })
const FILLER = 'The change is in and the tests pass. '.repeat(12)
const SHORT = 'Notes saved.'
const LONG = `${FILLER}\n\nThat is all.`
const QUESTION = 'Which of the two formats do you want?'
const WAIT = 'I will wait for your decision before I go on.'
const BLOCKER = 'BLOCKED: no access to the package index.'
const WALRUS = 'The purple walrus is in the second file. '

const said = (text: string): object => ({ kind: 'message', role: 'assistant', text })
const wrote = (text: string): object => ({ kind: 'message', role: 'user', text })
const TOOL = { kind: 'tool', name: 'Bash', state: 'completed' }
/** What `agent read` gives of a session that ended its turn with `last`, after these entries, oldest first. */
const talk = (last: string, ...before: object[]): Record<string, unknown> => conversation('s1', last, { entries: [wrote('Please go on.'), ...before, TOOL, said(last)] })

/** The kinds of session: Orca lists the whole message of the first two and of the last, that one with its white space folded, and the start of the third one's. */
const KINDS: Array<[name: string, kind: FakeSession['kind'], last: string]> = [
  ['a terminal', 'terminal', SHORT],
  ['a chat with a short message', 'chat', SHORT],
  ['a chat with a long message', 'chat', LONG],
  ['a chat with a short message of several lines', 'chat', 'Notes saved.\n\nAll  tests pass.']
]

function setup(kind: FakeSession['kind'], last: string, where: FakeTree = tree({ dirty: 2 }), over: Partial<FakeSession> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-four-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1', { kind, message: kind === 'chat' ? listed(last) : last, ...over }), where])
  const deps = passDeps(world, dir)
  const journal = () => readJournalTail(driverPaths(dir), 500).reverse()
  const sentRules = () => journal().filter((e) => e.event === 'nudge' && e.result === 'done').map((e) => e.rule)
  /** The conversation from now on: `last` after these entries. */
  const says = (...before: object[]) => void world.conversations.set('s1', talk(last, ...before))
  return { dir, world, journal, sentRules, says, pass: (settings = CHATS_ON, over: Partial<DriverPassDeps> = {}) => runDriverPass({ ...deps, settings, settingsNow: () => settings, ...over }) }
}

describe('a session whose agent asked something before its last message', () => {
  for (const [name, kind, last] of KINDS) {
    for (const [what, earlier] of [['a question', QUESTION], ['a wait for the owner', WAIT]] as const) {
      it(`waits for the owner and gets no message: ${name}, ${what}`, async () => {
        const { dir, world, says, pass, journal } = setup(kind, last)
        says()
        await pass()
        assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['commit', 1], 'control: the last message alone asks nothing')
        const held = setup(kind, last)
        held.says(said(earlier), TOOL, said('The first file is done.'))
        const { view } = await held.pass()
        const { state, rule, reason, next } = recordOf(held.dir, 's1')
        assert.deepEqual([state, rule, held.world.sent.length], ['needs_owner', 'asked-owner', 0])
        assert.deepEqual([reason, next], ['A message of the agent before its last one asks the owner something.', "answer the agent's question"])
        assert.equal(view.sessions[0].rule, 'asked-owner', 'the row says so')
        assert.equal(journal().length > 0, true)
        const [stop] = held.journal().filter((e) => e.event === 'stop')
        assert.deepEqual([stop.stop?.message, stop.stop?.heldByRule], [what === 'a question' ? 'question' : 'waiting-owner', 'asked-owner'])
      })
    }

    it(`is blocked by a blocker there, which the owner is told once: ${name}`, async () => {
      const fake = serviceFake(dirs, { driverDriveChats: true }, [session('s1', { kind, message: kind === 'chat' ? listed(last) : last }), tree({ dirty: 2 })])
      fake.world.conversations.set('s1', talk(last, said(BLOCKER), said('The notes are in the plan.')))
      for (let i = 0; i < 3; i++) {
        await fake.pass(MINUTE)
        const { state, rule, reason } = fake.record('s1')
        assert.deepEqual([state, rule, fake.world.sent.length], ['blocked', 'agent-blocked', 0])
        assert.equal(reason, 'The agent reports a blocker: "no access to the package index.".', 'quoted from the message that names it')
        assert.deepEqual([fake.journal('escalate').length, fake.world.notes.length], [1, 1])
      }
    })

    it(`gets the due step when the message before the last one offers it, in the words it would get without that offer: ${name}`, async () => {
      const plain = setup(kind, last)
      plain.says()
      await plain.pass()
      const { world, says, pass, sentRules } = setup(kind, last)
      says(said('Shall I commit?'))
      await pass()
      assert.deepEqual(sentRules(), ['commit'])
      // A later message may have put a condition on the offer, so the driver does not say that it answers it.
      assert.doesNotMatch(world.sent[0].body, /You asked whether to do this step/)
      assert.equal(world.sent[0].body, plain.world.sent[0].body)
      const other = setup(kind, last)
      other.says(said('Shall I push?'))
      await other.pass()
      assert.deepEqual([recordOf(other.dir, 's1').rule, other.world.sent.length], ['asked-owner', 0], 'an offer of another step stays with the owner')
    })

    it(`is not held by what the agent asked before the owner last wrote: ${name}`, async () => {
      for (const between of [wrote('The first one.'), wrote('/clear'), { kind: 'message', role: 'system', text: 'The conversation was compacted.' }]) {
        const { dir, world, says, pass } = setup(kind, last)
        says(said(QUESTION), between, said('Then it is the first format.'))
        await pass()
        assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['commit', 1], JSON.stringify(between))
      }
    })

    it(`is not held by what stands behind an entry nobody knows, and a chat whose message may be cut is held for that entry as before: ${name}`, async () => {
      const { dir, world, says, pass } = setup(kind, last)
      says(said(QUESTION), { kind: 'plan', text: 'x' }, said('Then it is the first format.'))
      await pass()
      const { rule, held } = recordOf(dir, 's1')
      const isCut = last === LONG
      assert.deepEqual([rule, world.sent.length], ['commit', isCut ? 0 : 1])
      if (isCut) assert.match(held ?? '', /only the start of this chat's last message is known \(Orca's answer about the conversation could not be understood\)/)
      else assert.equal(held, undefined)
    })

    it(`is held by it across a command of the owner that tells the agent nothing: ${name}`, async () => {
      const { dir, world, says, pass } = setup(kind, last)
      says(said(QUESTION), wrote('/compact'), said('The plan is saved.'))
      await pass()
      assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['asked-owner', 0])
    })

    it(`is judged by its last message when that one asks or names a blocker, whatever came before: ${name}`, async () => {
      const cases: Array<[string, string, string]> = [[QUESTION, BLOCKER, 'asked-owner'], [BLOCKER, QUESTION, 'agent-blocked']]
      for (const [end, earlier, rule] of cases) {
        const text = last === LONG ? `${FILLER}\n\n${end}` : end
        const judged = async (...before: object[]) => {
          const s = setup(kind, text)
          s.says(...before)
          await s.pass()
          const { state, reason, next } = recordOf(s.dir, 's1')
          return { state, rule: recordOf(s.dir, 's1').rule, reason, next, sent: s.world.sent.length }
        }
        const alone = await judged()
        assert.equal(alone.rule, rule, 'control')
        assert.deepEqual(await judged(said(earlier), said('The first file is done.')), alone)
      }
    })

    it(`is not looked at beyond the fourth message from the end: ${name}`, async () => {
      const { dir, world, says, pass } = setup(kind, last)
      says(said(QUESTION), said('One.'), said('Two.'), said('Three.'))
      await pass()
      assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['commit', 1])
      const fourth = setup(kind, last)
      fourth.says(said(QUESTION), said('Two.'), said('Three.'))
      await fourth.pass()
      assert.equal(recordOf(fourth.dir, 's1').rule, 'asked-owner', 'control: the fourth is')
    })
  }
})

describe('a session whose conversation does not give the messages before the last one', () => {
  const SPACED = conversation('s1', `${SHORT}\n`, { entries: [said(QUESTION), said(`${SHORT}\n`)] })
  const BOTH: ReadonlyArray<'terminal' | 'chat'> = ['terminal', 'chat']
  const cases: Array<[name: string, answer: unknown, kinds?: ReadonlyArray<'terminal' | 'chat'>]> = [
    ['Orca gives no conversation', new Error('no answer')],
    ['the answer is not understood', 'no JSON object'],
    ['its newest message is not the listed one', conversation('s1', 'Another one.', { entries: [said(QUESTION), said('Another one.')] })],
    // The list has a terminal's message as it is; a chat's it folds, so there the white space says nothing (below).
    ['its newest message is the listed one but for the white space', SPACED, ['terminal']],
    ['it shows a turn that is not finished', conversation('s1', SHORT, { state: 'working', entries: [said(QUESTION), said(SHORT)] })],
    ['the owner wrote after that message', conversation('s1', SHORT, { entries: [said(QUESTION), said(SHORT), wrote('Go on.')] })],
    ['it is about another session', conversation('s2', SHORT, { entries: [said(QUESTION), said(SHORT)] })]
  ]
  for (const [name, answer, kinds = BOTH] of cases) {
    for (const kind of kinds) {
      it(`is judged by its last message as before, and nothing holds it: ${name}, ${kind}`, async () => {
        const { dir, world, pass, journal } = setup(kind, SHORT)
        world.conversations.set('s1', answer)
        const { view, errors } = await pass()
        const { rule, held } = recordOf(dir, 's1')
        assert.deepEqual([rule, held, world.sent.length], ['commit', undefined, 1])
        assert.deepEqual(journal().filter((e) => e.held), [], 'no line about a hold')
        assert.equal(view.sessions[0].held, undefined)
        assert.equal(view.chats, undefined, 'it is no chat that is held')
        assert.deepEqual([errors, view.error], [[], undefined], 'and nothing is wrong with the pass')
      })
    }
  }

  it('is read all the same when it is a chat whose newest message is the listed one but for the white space', async () => {
    const { dir, world, pass } = setup('chat', SHORT)
    world.conversations.set('s1', SPACED)
    await pass()
    assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['asked-owner', 0])
  })

  it('is counted apart from the chats that are held, in the heartbeat and on the tab', async () => {
    const { dir, world, pass } = setup('terminal', SHORT)
    world.add([session('s2', { message: SHORT }), tree()], [session('s3', { kind: 'chat', message: listed(LONG) }), tree()], [session('s4', { message: '' }), tree()])
    world.conversations.set('s2', conversation('s2', SHORT))
    const { view } = await pass()
    assert.deepEqual(readHeartbeat(driverPaths(dir))?.chats, { read: 0, cached: 0, failed: 1, notProven: 0, left: 0, reason: 'agent read: no conversation', earlier: { read: 1, cached: 0, notRead: 1 } })
    assert.match(view.chats ?? '', /^1 held, as Orca gave no conversation/)
    assert.equal(view.earlierMessages, 'read for 1 session; not read for 1 session, which is judged by its last message alone')
    assert.deepEqual([...new Set(world.chatsAsked)].sort(), ['s1', 's2', 's3'], 'a terminal that lists no message is not asked about')
  })

  it('says nothing on the tab when the messages before the last one were read for every session', async () => {
    const { world, says, pass } = setup('terminal', SHORT)
    says()
    const { view } = await pass()
    assert.equal(view.earlierMessages, 'read for 1 session')
    world.now += 2 * MINUTE
    assert.equal((await pass()).view.earlierMessages, 'read for 1 session (1 from memory)')
    assert.equal(world.chatsAsked.length, 2, 'once in the pass and once in the look before the message')
  })
})

describe('the line on the tab about the messages before the last one', () => {
  it('stays through a pass that did not get as far as reading, like the line about the chats, and goes when the driver is off', async () => {
    const { world, says, pass } = setup('terminal', SHORT)
    world.add([session('s3', { kind: 'chat', message: listed(LONG) }), tree()])
    says()
    const first = await pass()
    assert.deepEqual([first.view.earlierMessages, first.view.chats?.slice(0, 6)], ['read for 1 session', '1 held'])
    world.truncated = true
    world.now += MINUTE
    const second = await pass(CHATS_ON, { previousView: first.view })
    assert.ok(second.error, 'control: the pass ended before it read a conversation')
    assert.deepEqual([second.view.earlierMessages, second.view.chats], [first.view.earlierMessages, first.view.chats])
    const off = await pass(actSettings({ driverMode: 'off' }), { previousView: first.view })
    assert.deepEqual([off.view.earlierMessages, off.view.chats], [undefined, undefined])
  })
})

describe('which conversations are read for the messages before the last one', () => {
  const asked = async (change: (world: FakeWorld) => void, settings = actSettings()): Promise<string[]> => {
    const { world, says, pass } = setup('terminal', SHORT, tree())
    says()
    change(world)
    await pass(settings)
    // Once in the pass, and once more in the look before a message.
    return [...new Set(world.chatsAsked)]
  }
  it('only of sessions whose words are looked at', async () => {
    assert.deepEqual(await asked(() => {}), ['s1'], 'control')
    assert.deepEqual(await asked((w) => w.paused.add('example')), [], 'paused')
    assert.deepEqual(await asked((w) => w.pausedAgents.add('term_s1')), [], 'the session is paused')
    assert.deepEqual(await asked((w) => (w.settingsNow = actSettings({ excludedProjects: 'example' }))), [], 'excluded')
    assert.deepEqual(await asked((w) => (w.holdError = 'no answer')), [], 'nobody knows who is paused')
    assert.deepEqual(await asked((w) => (w.roles = { ...w.roles, protectedSessions: new Map([['s1', 'briefing']]) })), [], 'a role of its own')
    assert.deepEqual(await asked((w) => (w.sessions[0].state = 'working')), [], 'in a turn')
    assert.deepEqual(await asked((w) => (w.sessions[0].message = '')), [], 'no message is listed')
    assert.deepEqual(await asked((w) => w.add([session('s2', { worktree: '/work/s1', updatedAt: T0 - MINUTE, message: '' }), tree()])), [], 'another session carries the work')
  })
  it('in observe mode too, and not while the driver is off', async () => {
    for (const settings of [actSettings({ driverMode: 'observe' }), actSettings(), CHATS_ON]) assert.deepEqual(await asked(() => {}, settings), ['s1'], settings.mode)
    assert.deepEqual(await asked(() => {}, actSettings({ driverMode: 'off' })), [])
  })
  it('as the settings say: of each session that is judged, terminal or chat', () => {
    const manifest = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as object
    const settingsOf = (value: unknown): Array<{ key?: unknown; description?: unknown }> => (value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(settingsOf)] : [])
    for (const key of ['driverMode', 'driverDriveChats']) {
      const description = String(settingsOf(manifest).find((s) => s.key === key)?.description)
      assert.match(description, /reads the newest entries of the conversation of each session it judges, terminal or chat: a session is judged by the agent's last four messages, back to what you last wrote/, key)
      assert.match(description, /keeps only the ends of those messages, in memory, and in its records at most the words of a blocker/, key)
      assert.doesNotMatch(description, /only the end of that message/, key)
    }
  })
})

describe('earlier messages and the step that is due, over whole passes', () => {
  const STEPS: Array<[rule: string, offer: string, where: FakeTree, pull: Partial<ReturnType<typeof pullRequest>> | null]> = [
    ['commit', 'Shall I commit?', tree({ dirty: 2 }), null],
    ['merge', 'Shall I merge?', tree(), { ci: 'success' }],
    ['exit-routine', 'Shall I clean up?', tree(), { ci: 'success', merged: true, closed: true }]
  ]
  const EARLIER: Array<[name: string, before: (offer: string) => object[]]> = [
    ['a report', () => [said('The first file is done.')]],
    ['a question', () => [said(QUESTION)]],
    ['a wait', () => [said(WAIT), said('One.')]],
    ['a blocker', () => [said(BLOCKER)]],
    ['an offer of the due step', (offer) => [said(offer)]],
    ['an offer of another step', (offer) => [said(offer === 'Shall I commit?' ? 'Shall I push?' : 'Shall I commit?')]],
    ['a question the owner answered', () => [said(QUESTION), wrote('The first one.'), said('One.')]],
    ['a question behind three other messages', () => [said(QUESTION), said('One.'), said('Two.'), said('Three.')]]
  ]
  for (const [name, kind, report] of [KINDS[0], KINDS[2]]) {
    for (const [rule, offer, where, pull] of STEPS) {
      it(`leave the message as it is or hold it, and never send another one: ${name}, ${rule}`, async () => {
        const run = async (last: string, before: object[] | null) => {
          const s = setup(kind, last, where)
          if (pull) s.world.pr = pullRequest(pull)
          if (before) s.says(...before)
          await s.pass()
          return { sent: s.sentRules(), messages: s.world.sent.length, bodies: s.world.sent.map((m) => m.body) }
        }
        const lasts = [report, report === LONG ? `${FILLER}\n\n${offer}` : offer, report === LONG ? `${FILLER}\n\n${QUESTION}` : QUESTION]
        const seen = { same: 0, held: 0 }
        for (const last of lasts) {
          const alone = await run(last, [])
          // A terminal whose conversation cannot be read is judged by the same message.
          if (kind === 'terminal') assert.deepEqual(await run(last, null), alone, 'control: without a conversation')
          for (const [what, before] of EARLIER) {
            const both = await run(last, before(offer))
            assert.equal(both.messages, both.sent.length)
            if (both.sent.length > 0) assert.deepEqual([both.sent, both.bodies], [alone.sent, alone.bodies], `${what} before ${JSON.stringify(last.slice(-30))}`)
            seen[both.sent.length > 0 ? 'same' : 'held'] += 1
          }
        }
        assert.deepEqual((await run(report, [])).sent, [rule], 'control: the step goes out when nothing is asked')
        assert.ok(seen.same > 0 && seen.held > 0, JSON.stringify(seen))
      })
    }
  }
})

describe('the second look at a session whose earlier messages count', () => {
  /** `change` runs right before the second time the conversation is read. */
  async function between(kind: FakeSession['kind'], last: string, change: (world: FakeWorld) => void) {
    const s = setup(kind, last)
    s.says()
    let reads = 0
    s.world.onCli = (args) => {
      if (args[0] === 'agent' && args[1] === 'read' && ++reads === 2) change(s.world)
    }
    await s.pass()
    return { ...s, reads: () => reads }
  }

  for (const [name, kind, last] of KINDS) {
    it(`reads the conversation again, past the memory of it: ${name}`, async () => {
      const { world, reads } = await between(kind, last, () => {})
      assert.deepEqual([world.sent.length, reads()], [1, 2])
    })

    it(`sends nothing when a question stands before the last message by then: ${name}`, async () => {
      const { dir, world, journal } = await between(kind, last, (w) => void w.conversations.set('s1', talk(last, said(QUESTION))))
      assert.equal(world.sent.length, 0)
      const [line] = journal().filter((e) => e.event === 'nudge')
      assert.match(line.detail ?? '', /called off/)
      assert.equal(recordOf(dir, 's1').intent, null)
    })
  }

  it('sends to a terminal whose conversation cannot be read by then, as before', async () => {
    const { world } = await between('terminal', SHORT, (w) => void w.conversations.set('s1', new Error('no answer')))
    assert.equal(world.sent.length, 1)
  })

  it('counts in the next passes, so that nothing is called off twice', async () => {
    const { dir, world, pass, journal } = await between('terminal', SHORT, (w) => void w.conversations.set('s1', talk(SHORT, said(QUESTION))))
    const calledOff = () => journal().filter((e) => /called off/.test(e.detail ?? '')).length
    assert.equal(calledOff(), 1, 'control')
    for (let i = 0; i < 2; i++) {
      world.now += 2 * MINUTE
      await pass()
      assert.deepEqual([calledOff(), recordOf(dir, 's1').rule, world.sent.length, world.chatsAsked.length], [1, 'asked-owner', 0, 2])
    }
  })
})

describe('a session whose conversation was read once and cannot be read any more', () => {
  /** A session whose earlier messages were read in one pass, and of which Orca gives no conversation afterwards. */
  async function readOnce(kind: FakeSession['kind'], earlier: string) {
    const listedRow = session('s1', { kind, message: SHORT })
    const fake = serviceFake(dirs, { driverDriveChats: true }, [listedRow, tree({ dirty: 2 })])
    fake.world.conversations.set('s1', talk(SHORT, said(earlier), said('One.')))
    await fake.pass()
    fake.world.conversations.set('s1', new Error('no answer'))
    return { ...fake, listedRow }
  }

  for (const kind of ['terminal', 'chat'] as const) {
    for (const [name, earlier, rule] of [['a question', QUESTION, 'asked-owner'], ['a blocker', BLOCKER, 'agent-blocked']] as const) {
      it(`stays held by ${name} before its last message while the row of the list is the same, and nobody is told anything: ${kind}`, async () => {
        const s = await readOnce(kind, earlier)
        const before = s.record('s1')
        assert.equal(before.rule, rule, 'control')
        const told = () => [s.world.sent.length, s.world.notes.length, s.journal('state').length, s.journal('escalate').length, s.journal('alarm').length]
        const then = told()
        // Nothing in memory survives a reload.
        for (const change of [() => s.reload(), () => {}]) {
          change()
          await s.pass(MINUTE)
          const now = s.record('s1')
          assert.deepEqual([now.state, now.stateSince, now.rule, now.reason, now.next], [before.state, before.stateSince, before.rule, before.reason, before.next])
          assert.deepEqual(told(), then)
        }
        assert.equal(s.row('s1')?.held, undefined, 'and it is not shown as held by a guard')
      })

      it(`is judged by its last message once the row is another one: ${kind}, ${name}`, async () => {
        const s = await readOnce(kind, earlier)
        s.reload()
        Object.assign(s.listedRow, { updatedAt: (s.world.now += MINUTE) })
        await s.pass(15 * MINUTE)
        assert.deepEqual([s.record('s1').rule, s.world.sent.length], ['commit', 1])
      })
    }

    it(`is not held by what the last message itself said, which every pass reads anew: ${kind}`, async () => {
      const row = session('s1', { kind, message: 'Shall I push?' })
      const fake = serviceFake(dirs, { driverDriveChats: true }, [row, tree({ dirty: 2 })])
      fake.world.conversations.set('s1', conversation('s1', 'Shall I push?'))
      await fake.pass()
      assert.equal(fake.record('s1').rule, 'asked-owner', 'control: the commit is due, not the push')
      fake.world.conversations.set('s1', new Error('no answer'))
      fake.reload()
      fake.world.trees.set('/work/s1', tree({ ahead: 2 }))
      await fake.pass(MINUTE)
      assert.deepEqual([fake.record('s1').rule, fake.world.sent.length], ['push', 1])
    })
  }
})

describe('what the driver keeps of the messages before the last one', () => {
  for (const [name, kind, last] of KINDS) {
    it(`is nothing in its files, in the view or in a message, but the words of a blocker: ${name}`, async () => {
      const everything = (dir: string): string[] => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'))
      const cases: Array<[string, object[], string]> = [
        ['a report', [said(`${WALRUS}Then the tests ran.`)], 'commit'],
        ['a question', [said(`${WALRUS}${QUESTION}`), said(`${WALRUS}One.`)], 'asked-owner'],
        ['an offer', [said(`${WALRUS}\n\nShall I commit?`)], 'commit']
      ]
      for (const [what, before, rule] of cases) {
        const { dir, world, says, pass } = setup(kind, last)
        says(...before)
        const { view } = await pass()
        assert.equal(recordOf(dir, 's1').rule, rule, `control: ${what}`)
        const files = everything(dir)
        assert.ok(files.length > 2)
        for (const text of [...files, JSON.stringify(view), JSON.stringify(world.sent), JSON.stringify(world.notes)]) assert.doesNotMatch(text, /walrus/i, what)
      }
      const blocked = setup(kind, last)
      blocked.says(said(`${WALRUS}\n\nBLOCKED: the walrus has no key.`), said(`${WALRUS}One.`))
      const { view } = await blocked.pass()
      // As it stands in JSON, where the quotes around the agent's words are escaped.
      const told = /The agent reports a blocker: \\"the walrus has no key\.\\"\./g
      const texts = [...everything(blocked.dir), JSON.stringify(view), JSON.stringify(blocked.world.sent), JSON.stringify(blocked.world.notes)]
      assert.ok(texts.filter((text) => text.match(told)).length >= 3, 'control: the blocker is told')
      for (const text of texts) assert.doesNotMatch(text.replace(told, ''), /walrus/i)
    })
  }

  it('is no part with something that looks like a secret, and nothing older than that', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`
    const { dir, world, says, pass } = setup('terminal', SHORT)
    says(said(QUESTION), said(`The token is ${secret}`))
    await pass()
    assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['commit', 1], 'the question behind it counts for nothing')
  })
})
