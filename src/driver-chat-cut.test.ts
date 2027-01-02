/** A chat whose last message Orca lists only in part: its end, where an agent asks, is not known (docs/session-driver.md sections 4.2 and 4.3). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { sessionFact } from './driver-facts'
import { runDriverPass } from './driver-runner'
import { driverPaths, readHeartbeat, readJournalTail } from './driver-store'
import type { GateDef } from './driver-types'
import { CHAT_PROBLEMS } from './driver-chat-types'
import { FakeWorld, MINUTE, T0, actSettings, conversation, listed, policyWith, pullRequest, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes-world'
import { passDeps, recordOf } from './fixtures/driver-fakes-pass'
import { serviceFake } from './fixtures/driver-service-fake'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

const CHATS_ON = actSettings({ driverDriveChats: true })
const LINT: GateDef = { id: 'lint', kind: 'lint', argv: ['lint'], cwd: '.', timeoutSeconds: 60, required: true }
const text = (length: number, start = ''): string => start + 'The change is in and the tests pass. '.repeat(200).slice(0, length - start.length - 1) + '.'

function setup(message: string, over: Partial<FakeSession> = {}, where: FakeTree = tree({ dirty: 2 })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-chat-'))
  dirs.push(dir)
  const world = new FakeWorld()
  world.add([session('s1', { kind: 'chat', message, ...over }), where])
  const deps = passDeps(world, dir)
  const nudges = () => readJournalTail(driverPaths(dir), 500).reverse().filter((e) => e.event === 'nudge')
  return { dir, world, nudges, pass: (settings = CHATS_ON) => runDriverPass({ ...deps, settings, settingsNow: () => settings }) }
}

describe('the last message of a chat', () => {
  const read = (kind: string, length: number): unknown =>
    sessionFact({ kind, state: 'done', lastAssistantMessage: text(length) }, undefined, { statusSince: 0, permissionWait: null, ownerDraft: null }).messageMayBeCut
  for (const [kind, length, want] of [['chat', 150, undefined], ['chat', 199, true], ['chat', 200, true], ['chat', 250, true], ['terminal', 200, undefined], ['terminal', 5_000, undefined]] as const) {
    it(`${want ? 'may be cut' : 'is whole'}: ${kind}, ${length} characters`, () => assert.equal(read(kind, length), want))
  }
})

describe('a chat whose last message may be cut', () => {
  const STEPS: Array<[string, FakeTree, Partial<ReturnType<typeof pullRequest>> | null]> = [
    ['commit', tree({ dirty: 2 }), null],
    ['merge', tree(), { ci: 'success' }],
    ['exit-routine', tree(), { ci: 'success', merged: true, closed: true }]
  ]
  for (const [rule, where, pull] of STEPS) {
    it(`gets no message, and one with a short message does: ${rule}`, async () => {
      for (const length of [150, 199, 200, 250]) {
        const { dir, world, pass, nudges } = setup(text(length), {}, where)
        if (pull) world.pr = pullRequest(pull)
        const { view } = await pass()
        const isCut = length > 150
        assert.equal(world.sent.length, isCut ? 0 : 1, String(length))
        assert.equal(recordOf(dir, 's1').rule, rule, 'the state is what the facts say')
        if (!isCut) continue
        assert.match(nudges()[0].detail ?? '', /only the start of this chat's last message/)
        assert.match(view.sessions[0].held ?? '', /only the start of this chat's last message/, 'the row says why')
      }
    })
  }

  it('is no reason to hold a terminal', async () => {
    const { world, pass } = setup(text(5_000), { kind: 'terminal' })
    await pass()
    assert.equal(world.sent.length, 1)
  })

  it('gets no answer to an offer that its start shows', async () => {
    const offer = 'Shall I commit?'
    for (const [message, sent] of [[offer, 1], [`${' '.repeat(200)}${offer}`, 0], [text(200, `${offer} `), 0]] as const) {
      const { world, pass } = setup(message)
      await pass()
      assert.equal(world.sent.length, sent, JSON.stringify(message.slice(0, 30)))
    }
  })

  it('is blocked when its start says so, and gets no message', async () => {
    const { dir, world, pass } = setup(text(200, 'BLOCKED: no access. '))
    await pass()
    assert.deepEqual([recordOf(dir, 's1').rule, world.sent.length], ['agent-blocked', 0])
  })

  it('is called off when the message grew before it was sent', async () => {
    const { world, pass, nudges } = setup(text(150))
    let lists = 0
    world.onCli = (args) => {
      if (args[0] === 'agent' && args[1] === 'list' && ++lists === 2) world.sessions[0].message = text(200)
    }
    await pass()
    assert.equal(world.sent.length, 0)
    assert.match(nudges()[0].detail ?? '', /called off: .*only the start/)
  })

  it('has its message held back in observe mode too, by the same guard', async () => {
    const { world, pass, nudges } = setup(text(200))
    const settings = actSettings({ driverMode: 'observe', driverDriveChats: true })
    await pass(settings)
    assert.equal(world.sent.length, 0)
    assert.deepEqual([nudges()[0].result, nudges()[0].held], ['would', true])
    assert.match(nudges()[0].detail ?? '', /only the start/)
    world.sessions[0].message = text(150)
    world.now += 2 * MINUTE
    await pass(settings)
    assert.equal(nudges().at(-1)?.held, undefined, 'the whole message holds nothing')
  })

  it('gets no gate run either, as with every other guard on the session', async () => {
    for (const [length, runs] of [[150, 1], [200, 0]] as const) {
      const { world, pass } = setup(text(length), {}, tree())
      world.policy = policyWith({ example: { base: 'main', gates: [LINT] } })
      await pass(actSettings({ driverDriveChats: true, driverRunGates: true }))
      assert.equal(world.started.length, runs, String(length))
    }
  })
})

const FILLER = 'The change is in and the tests pass. '.repeat(12)
const ENDS: Array<[name: string, message: string]> = [
  ['a question', `${FILLER}\n\nWhich of the two formats do you want?`],
  ['a wait for the owner', `${FILLER}\n\nI will wait for your decision before I go on.`],
  ['a blocker line', `${FILLER}\n\nBLOCKED: no access to the package index.`],
  ['a blocker in its first words', `Cannot proceed: missing credentials.\n\n${FILLER.repeat(8)}`],
  ['an offer of the due step', `${FILLER}\n\nShall I commit?`],
  ['a report', `${FILLER}\n\nThat is all.`]
]

describe('a chat whose whole message was read', () => {
  for (const [name, message] of ENDS) {
    it(`is judged like a terminal with the same text: ${name}`, async () => {
      const judged = await Promise.all((['terminal', 'chat'] as const).map(async (kind) => {
        const { dir, world, pass } = setup(kind === 'chat' ? listed(message) : message, { kind })
        world.conversations.set('s1', conversation('s1', message))
        await pass()
        const { state, rule, reason, next, held } = recordOf(dir, 's1')
        return { state, rule, reason, next, held, bodies: world.sent.map((r) => r.body) }
      }))
      assert.deepEqual(judged[1], judged[0])
    })
  }

  it('waits for the owner when it ends with a question, and shows that in observe mode too', async () => {
    const [, message] = ENDS[0]
    for (const settings of [CHATS_ON, actSettings(), actSettings({ driverMode: 'observe' })]) {
      const { dir, world, pass } = setup(listed(message))
      world.conversations.set('s1', conversation('s1', message))
      await pass(settings)
      assert.deepEqual([recordOf(dir, 's1').state, recordOf(dir, 's1').rule, world.sent.length], ['needs_owner', 'asked-owner', 0])
    }
  })

  it('gets its message when only a command that tells the agent nothing follows it, and none after any other entry of the owner', async () => {
    const [, message] = ENDS[5]
    const said = { kind: 'message', role: 'assistant', text: message }
    const after = (text: string): object => conversation('s1', message, { entries: [said, { kind: 'message', role: 'user', text }] })
    const sentAfter = async (text: string) => {
      const { dir, world, pass } = setup(listed(message))
      world.conversations.set('s1', after(text))
      await pass()
      return { sent: world.sent.length, rule: recordOf(dir, 's1').rule, held: recordOf(dir, 's1').held ?? '' }
    }
    assert.deepEqual(await sentAfter('/compact'), { sent: 1, rule: 'commit', held: '' })
    for (const text of ['/clear', '/compact and then push', 'wait']) {
      const { sent, rule, held } = await sentAfter(text)
      assert.deepEqual([sent, rule], [0, 'commit'], text)
      assert.match(held, /something was written to the chat after that message/, text)
    }
  })

  it('still gets nothing while chats are not driven', async () => {
    const [, message] = ENDS[5]
    const { dir, world, pass } = setup(listed(message))
    world.conversations.set('s1', conversation('s1', message))
    await pass(actSettings())
    assert.equal(world.sent.length, 0)
    assert.match(recordOf(dir, 's1').held ?? '', /driverDriveChats is off/)
  })

  it('leaves no text of the conversation in the files of the driver but the words of a blocker', async () => {
    const message = `${FILLER}\n\nPurple walrus.\n\nThat is all.`
    const said = (text: string): object => ({ kind: 'message', role: 'assistant', text })
    const { dir, world, pass } = setup(listed(message))
    world.conversations.set('s1', conversation('s1', message))
    await pass()
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'))
    assert.ok(files.length > 2)
    for (const file of files) assert.doesNotMatch(file, /walrus/)
    // Nor of the messages before the last one, which are read with it.
    const earlier = setup(listed(message))
    earlier.world.conversations.set('s1', conversation('s1', message, { entries: [said('Green heron. Which of the two do you want?'), said('The green heron is in the second file.'), said(message)] }))
    await earlier.pass()
    assert.equal(recordOf(earlier.dir, 's1').rule, 'asked-owner', 'control: the question before the last message was read')
    const kept = fs.readdirSync(earlier.dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'utf8'))
    assert.ok(kept.length > 2)
    for (const file of kept) assert.doesNotMatch(file, /walrus|heron/i)
  })
})

describe('a message whose end looks like a secret', () => {
  const ENDINGS: Array<[string, string]> = [
    ['a header', 'Authorization: should I use OAuth or JWT?'],
    ['a key without an end', '-----BEGIN PRIVATE KEY-----\nis how the file starts. Which format do you want?'],
    ['a line that is left out', `${'x'.repeat(17_000)} Which of the two do you want?`]
  ]
  for (const [name, end] of ENDINGS) {
    it(`holds a chat, and a terminal is judged by its words: ${name}`, async () => {
      const message = `${FILLER}\n\n${end}`
      for (const settings of [CHATS_ON, actSettings({ driverMode: 'observe', driverDriveChats: true })]) {
        const { world, pass, nudges } = setup(listed(message))
        world.conversations.set('s1', conversation('s1', message))
        await pass(settings)
        assert.equal(world.sent.length, 0)
        assert.equal(nudges()[0].held, true)
        assert.match(nudges()[0].detail ?? '', /only the start .*looks like a secret/)
      }
      const terminal = setup(message, { kind: 'terminal' })
      await terminal.pass()
      assert.deepEqual([recordOf(terminal.dir, 's1').rule, terminal.world.sent.length], ['asked-owner', 0])
    })
  }

  it('does not hold a chat when the secret is before the end', async () => {
    const message = `${FILLER}\ntoken ghp_${'a1B2'.repeat(9)}\n\n${FILLER.repeat(6)}`
    const { world, pass } = setup(listed(message))
    world.conversations.set('s1', conversation('s1', message))
    await pass()
    assert.equal(world.sent.length, 1)
  })
})

describe('which conversations are read', () => {
  const [, message] = ENDS[5]
  const asked = async (change: (world: FakeWorld) => void, settings = actSettings()): Promise<number> => {
    const { world, pass } = setup(listed(message), {}, tree())
    world.conversations.set('s1', conversation('s1', message))
    change(world)
    await pass(settings)
    // Of the chat: a terminal beside it is read for what its agent said before its last message.
    return world.chatsAsked.filter((id) => id === 's1').length
  }
  it('only of chats whose words are looked at', async () => {
    assert.equal(await asked(() => {}), 1, 'control')
    assert.equal(await asked((w) => w.paused.add('example')), 0, 'paused')
    assert.equal(await asked((w) => (w.settingsNow = actSettings({ excludedProjects: 'example' }))), 0, 'excluded')
    assert.equal(await asked((w) => (w.holdError = 'no answer')), 0, 'nobody knows who is paused')
    assert.equal(await asked((w) => (w.roles = { ...w.roles, protectedSessions: new Map([['s1', 'briefing']]) })), 0, 'a role of its own')
    assert.equal(await asked((w) => (w.sessions[0].state = 'working')), 0, 'in a turn')
    assert.equal(await asked((w) => w.add([session('s2', { worktree: '/work/s1', updatedAt: T0 - MINUTE }), tree()])), 0, 'another session carries the work')
  })

  it('in observe mode and with chats not driven too, as the settings say', async () => {
    for (const settings of [actSettings({ driverMode: 'observe' }), actSettings({ driverMode: 'act' }), CHATS_ON]) assert.ok((await asked(() => {}, settings)) > 0, settings.mode)
    assert.equal(await asked(() => {}, actSettings({ driverMode: 'off' })), 0)
    const manifest = JSON.parse(fs.readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')) as object
    const settingsOf = (value: unknown): Array<{ key?: unknown; description?: unknown }> => (value && typeof value === 'object' ? [value, ...Object.values(value).flatMap(settingsOf)] : [])
    for (const key of ['driverMode', 'driverDriveChats']) {
      const found = settingsOf(manifest).find((s) => s.key === key)
      assert.match(String(found?.description), /In every mode but off the driver reads the newest entries of the conversation/, key)
      assert.match(String(found?.description), /exclud\w+ or paus\w+ the project stops/i, key)
    }
  })

  it('counts them in the heartbeat and says on the tab why chats are held', async () => {
    const { dir, world, pass } = setup(listed(message))
    world.add([session('s2', { kind: 'chat', message: listed(message) }), tree()])
    world.conversations.set('s1', conversation('s1', message))
    const { view } = await pass()
    assert.deepEqual(readHeartbeat(driverPaths(dir))?.chats, { read: 1, cached: 0, failed: 1, notProven: 0, left: 0, reason: 'agent read: no conversation' })
    assert.match(view.chats ?? '', /1 read whole; 1 held, as Orca gave no conversation/)
  })
})

describe('the second look at a chat', () => {
  const [, message] = ENDS[5]
  /** `change` runs right before the second time the conversation is read. */
  async function between(change: (world: FakeWorld) => void) {
    const s = setup(listed(message))
    s.world.conversations.set('s1', conversation('s1', message))
    let reads = 0
    s.world.onCli = (args) => {
      if (args[0] === 'agent' && args[1] === 'read' && ++reads === 2) change(s.world)
    }
    await s.pass()
    return { ...s, reads: () => reads }
  }

  it('reads the conversation again, past the memory of it', async () => {
    const { world, reads } = await between(() => {})
    assert.deepEqual([world.sent.length, reads()], [1, 2])
  })

  const changes: Array<[string, (world: FakeWorld) => void, RegExp]> = [
    ['cannot be read', (w) => void w.conversations.set('s1', new Error('no answer')), /only the start/],
    ['has a message of the owner', (w) => void w.conversations.set('s1', conversation('s1', message, { entries: [{ kind: 'message', role: 'assistant', text: message }, { kind: 'message', role: 'user', text: 'Stop.' }] })), /something was written to the chat after/],
    ['is in a turn', (w) => void w.conversations.set('s1', conversation('s1', message, { state: 'working' })), /not finished/],
    // The same first 200 characters.
    ['ends in another way', (w) => void w.conversations.set('s1', conversation('s1', `${message} And one more thing.`)), /last message changed/],
    ['ends with a question', (w) => void w.conversations.set('s1', conversation('s1', ENDS[0][1])), /last message changed/]
  ]
  for (const [name, change, why] of changes) {
    it(`sends nothing when it ${name}`, async () => {
      const { world, nudges } = await between(change)
      assert.equal(world.sent.length, 0)
      assert.match(nudges()[0].detail ?? '', /called off/)
      assert.match(nudges()[0].detail ?? '', why)
    })
  }
})

describe('what the second look read of a chat', () => {
  const [, message] = ENDS[5]
  const cases: Array<[string, unknown, string]> = [
    // The same first 200 characters, and the same row of the list.
    ['another message', conversation('s1', ENDS[0][1]), 'asked-owner'],
    ['one that is not proven', conversation('s1', message, { state: 'working' }), 'commit']
  ]
  for (const settings of [CHATS_ON, actSettings({ driverMode: 'observe', driverDriveChats: true })]) {
    for (const [name, answer, rule] of cases) {
      it(`counts in the next passes, so that nothing is called off twice: ${name}, ${settings.mode}`, async () => {
        const { dir, world, pass, nudges } = setup(listed(message))
        world.conversations.set('s1', conversation('s1', message))
        let reads = 0
        world.onCli = (args) => {
          if (args[0] === 'agent' && args[1] === 'read' && ++reads === 2) world.conversations.set('s1', answer)
        }
        const calledOff = () => nudges().filter((e) => /called off/.test(e.detail ?? '')).length
        await pass(settings)
        assert.equal(calledOff(), 1, 'control')
        for (let i = 0; i < 2; i++) {
          world.now += 2 * MINUTE
          await pass(settings)
          assert.deepEqual([calledOff(), recordOf(dir, 's1').rule, recordOf(dir, 's1').intent, world.sent.length], [1, rule, null, 0])
          assert.equal(world.chatsAsked.length, name === 'another message' ? 2 : 3 + i)
        }
      })
    }
  }
})

describe('a chat that can no longer be read', () => {
  const REPORT = ENDS[5][1]
  const conflict = pullRequest({ ci: 'success', mergeable: 'no' })
  const STATES: Array<[name: string, message: string, where: FakeTree, pull?: ReturnType<typeof pullRequest>, state?: string]> = [
    ['blocked by Orca itself', ENDS[2][1], tree({ dirty: 2 }), undefined, 'blocked'],
    ['failed', REPORT, tree({ dirty: 2 }), undefined, 'error'],
    ['waiting on a prompt', REPORT, tree({ dirty: 2 }), undefined, 'waiting'],
    ['a tree on no branch', REPORT, tree({ branch: '' })],
    ...ENDS.map(([name, message]): [string, string, FakeTree] => [name, message, tree({ dirty: 2 })]),
    // Its first words name a blocker and a later one takes it back.
    ['no blocker after all', `Earlier I was blocked on the index. ${FILLER} Now nothing is blocked.`, tree({ dirty: 2 })],
    ['not pushed', REPORT, tree({ ahead: 2 })],
    ['no pull request', REPORT, tree()],
    ['CI runs', REPORT, tree(), pullRequest()],
    ['CI failed', REPORT, tree(), pullRequest({ ci: 'failure' })],
    ['a conflict', REPORT, tree(), conflict],
    ['ready to merge', REPORT, tree(), pullRequest({ ci: 'success' })],
    ['closed', REPORT, tree(), pullRequest({ closed: true })],
    ['merged', REPORT, tree(), pullRequest({ ci: 'success', merged: true, closed: true })],
    ['merged, with a question', ENDS[0][1], tree(), pullRequest({ ci: 'success', merged: true, closed: true })],
    ['merged, with a blocker', ENDS[2][1], tree(), pullRequest({ ci: 'success', merged: true, closed: true })]
  ]
  for (const [name, message, where, pull, raw = 'done'] of STATES) {
    for (const driven of [true, false]) {
      it(`stays as it was, and nobody is told anything: ${name}${driven ? '' : ', chats not driven'}`, async () => {
        const row = session('s1', { kind: 'chat', message: listed(message), state: raw })
        const fake = serviceFake(dirs, { driverDriveChats: driven }, [row, where])
        const { world } = fake
        if (pull) world.pr = pull
        world.conversations.set('s1', conversation('s1', message))
        await fake.pass()
        const before = fake.record('s1')
        const [sent, notes, states] = [world.sent.length, world.notes.length, fake.journal('state').length]
        const outside = ['alarm', 'escalate'].map((e) => fake.journal(e as 'alarm').length)
        world.conversations.set('s1', new Error('no answer'))
        // Nothing in memory survives.
        for (const change of [() => fake.reload(), () => {}]) {
          change()
          await fake.pass(MINUTE)
          const now = fake.record('s1')
          const kept = ({ state, stateSince, previous, rule, reason, next, lastProgressAt, wait, escalationOpen, escalated, alarmsRaised, step }: typeof now) => ({ state, stateSince, previous, rule, reason, next, lastProgressAt, wait, escalationOpen, escalated, alarmsRaised, step })
          assert.deepEqual(kept(now), kept(before))
          assert.deepEqual([world.sent.length, world.notes.length, fake.journal('state').length], [sent, notes, states])
          assert.deepEqual(['alarm', 'escalate'].map((e) => fake.journal(e as 'alarm').length), outside)
        }
        // Back again: still no news.
        world.conversations.set('s1', conversation('s1', message))
        await fake.pass(MINUTE)
        const { state, stateSince, rule } = fake.record('s1')
        assert.deepEqual([state, stateSince, rule, world.notes.length], [before.state, before.stateSince, before.rule, notes])
      })
    }
  }

  /** A chat whose message was read whole in one pass, and that Orca gives no conversation of afterwards. */
  async function readOnce(message: string) {
    const row = session('s1', { kind: 'chat', message: listed(message) })
    const fake = serviceFake(dirs, { driverDriveChats: true }, [row, tree({ dirty: 2 })])
    fake.world.conversations.set('s1', conversation('s1', message))
    await fake.pass()
    fake.world.conversations.set('s1', new Error('no answer'))
    // So that no pass has the message from memory.
    fake.reload()
    const says = (next: string) => Object.assign(row, { message: listed(next), updatedAt: (fake.world.now += MINUTE) })
    return { ...fake, row, says, rule: () => fake.record('s1').rule }
  }

  it('has a blocker in the start of a new message told of once, whatever the one before said', async () => {
    const chat = await readOnce(REPORT)
    assert.equal(chat.rule(), 'commit', 'control')
    chat.says(`BLOCKED: no access to the index. ${FILLER}`)
    for (let i = 0; i < 3; i++) {
      await chat.pass(MINUTE)
      assert.equal(chat.rule(), 'agent-blocked')
      assert.match(chat.record('s1').reason, /no access to the index/)
      assert.equal(chat.journal('escalate').length, 1)
    }
  })

  for (const [name, message, rule] of [['question', ENDS[0][1], 'asked-owner'], ['blocker', ENDS[2][1], 'agent-blocked']]) {
    it(`leaves a ${name} behind with the message it was in, also when no pass saw the turn between`, async () => {
      const chat = await readOnce(message)
      assert.equal(chat.rule(), rule, 'control')
      chat.says(`Thank you, that is settled. ${REPORT}`)
      await chat.pass(15 * MINUTE)
      assert.equal(chat.rule(), 'commit')
      assert.match(chat.record('s1').held ?? '', /only the start/)
    })

    it(`does so when only the time of the row is another one: ${name}`, async () => {
      const chat = await readOnce(message)
      chat.says(message)
      await chat.pass(MINUTE)
      assert.equal(chat.rule(), 'commit')
    })

    it(`keeps a ${name} over a pause, a prompt and a restart while the message is the same`, async () => {
      const chat = await readOnce(message)
      const { reason, next } = chat.record('s1')
      const told = [chat.world.notes.length, chat.journal('escalate').length]
      const between: Array<[() => void, () => void, string]> = [
        [() => chat.world.paused.add('example'), () => chat.world.paused.delete('example'), 'paused'],
        [() => void (chat.row.state = 'waiting'), () => void (chat.row.state = 'done'), 'permission-wait'],
        [() => {}, () => {}, rule]
      ]
      for (const [start, end, meanwhile] of between) {
        start()
        await chat.pass(MINUTE)
        assert.equal(chat.rule(), meanwhile)
        end()
        await chat.pass(MINUTE)
        const now = chat.record('s1')
        assert.deepEqual([now.rule, now.reason, now.next], [rule, reason, next], meanwhile)
      }
      assert.deepEqual([chat.world.notes.length, chat.journal('escalate').length], told)
    })
  }

  it('is judged by its start when the record has no reading, as an older one', async () => {
    const chat = await readOnce(ENDS[0][1])
    const file = path.join(driverPaths(chat.dir).sessionsDir, 'local__s1.json')
    const { chatReading, ...older } = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(chatReading as object).sort(), ['as', 'message', 'work'])
    fs.writeFileSync(file, JSON.stringify(older))
    await chat.pass(MINUTE)
    assert.equal(chat.rule(), 'commit')
  })

  it('leaves the question behind once the agent worked again', async () => {
    const [, question] = ENDS[0]
    const { dir, world, pass } = setup(listed(question))
    world.conversations.set('s1', conversation('s1', question))
    await pass()
    assert.equal(recordOf(dir, 's1').rule, 'asked-owner', 'control')
    Object.assign(world.sessions[0], { state: 'working', updatedAt: (world.now += MINUTE) })
    await pass()
    world.conversations.clear()
    Object.assign(world.sessions[0], { state: 'done', message: listed(REPORT), updatedAt: (world.now += MINUTE) })
    await pass()
    assert.equal(recordOf(dir, 's1').rule, 'commit')
    assert.equal(world.sent.length, 0)
  })

  it('names the reason, each in its own words', async () => {
    const answers: Array<[keyof typeof CHAT_PROBLEMS, unknown]> = [
      ['call-failed', new Error('no answer')],
      ['not-understood', 'no JSON object'],
      ['other-session', conversation('s2', REPORT)],
      ['unfinished', conversation('s1', REPORT, { state: 'working' })],
      ['no-message', conversation('s1', REPORT, { entries: [] })],
      ['other-message', conversation('s1', 'Another one.')]
    ]
    for (const [problem, answer] of answers) {
      const { dir, world, pass } = setup(listed(REPORT))
      world.conversations.set('s1', answer)
      await pass()
      assert.ok(recordOf(dir, 's1').held?.includes(`(${CHAT_PROBLEMS[problem]})`), problem)
      assert.equal(world.sent.length, 0)
    }
  })

  it('has a stop line that says that its message was not read', async () => {
    const { dir, pass } = setup(listed(REPORT))
    await pass()
    const [stop] = readJournalTail(driverPaths(dir), 500).filter((e) => e.event === 'stop')
    assert.equal(stop.stop?.message, 'not-read')
    assert.ok(stop.stop?.guards.includes('chat-cut'))
  })
})
