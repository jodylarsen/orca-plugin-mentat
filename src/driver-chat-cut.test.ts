/** A chat whose last message Orca lists only in part: its end, where an agent asks, is not known (docs/session-driver.md sections 4.2 and 4.3). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { sessionFact } from './driver-facts'
import { runDriverPass } from './driver-runner'
import { driverPaths, readJournalTail } from './driver-store'
import type { GateDef } from './driver-types'
import { FakeWorld, MINUTE, actSettings, passDeps, policyWith, pullRequest, recordOf, session, tree, type FakeSession, type FakeTree } from './fixtures/driver-fakes'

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
      if (args[0] === 'agent' && ++lists === 2) world.sessions[0].message = text(200)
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
