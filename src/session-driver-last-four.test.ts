/**
 * Which of the agent's last messages decides, and that the ones before the last only ever hold a session back
 * (docs/session-driver.md section 4.3). Every text here is invented.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MESSAGES_REVIEWED } from './driver-chat-types'
import type { ChatReading, DriverDecision, MessageClass, RuleId, SessionFacts } from './driver-types'
import { decide, facts, gates, git, pr, session, settings } from './session-driver-fixtures'
import type { CutMessage } from './session-driver-guards'
import { classifyLastMessage, decidingMessage, messagesOf } from './session-driver-messages'

const NOTHING = 'Notes saved.'
const QUESTION = 'Which of the two formats do you want?'
const WAIT = 'I will wait for your decision before I go on.'
const BLOCKER = 'BLOCKED: no access to the package index.'
/** A blocker in other words: none over finished work, where only the line counts. */
const WORDS = 'I cannot proceed: missing credentials.'
const OFFERS = ['Shall I commit?', 'Shall I push?', 'Shall I open a pull request?', 'Shall I fix the CI?', 'Shall I merge?', 'Shall I clean up?']

describe('the message that decides', () => {
  it('is looked for among four', () => assert.equal(MESSAGES_REVIEWED, 4))

  it('has the classes these texts are meant to have', () => {
    const classes: Array<[string, MessageClass]> = [[NOTHING, 'none'], ['', 'none'], [QUESTION, 'question'], [WAIT, 'waiting-owner'], [BLOCKER, 'blocker'], [WORDS, 'blocker'], ...OFFERS.map((o): [string, MessageClass] => [o, 'question'])]
    for (const [text, kind] of classes) assert.equal(classifyLastMessage(text), kind, text)
    assert.equal(classifyLastMessage(WORDS, { onlyBlockedLine: true }), 'none')
  })

  /** Newest first. */
  const cases: Array<[name: string, messages: string[], kind: MessageClass, place: number, onlyBlockedLine?: boolean]> = [
    ['the last one when it asks', [QUESTION, BLOCKER, WAIT], 'question', 0],
    ['the last one when it waits', [WAIT, BLOCKER, QUESTION], 'waiting-owner', 0],
    ['the last one when it names a blocker', [BLOCKER, QUESTION, WAIT], 'blocker', 0],
    ['the last one when it is alone', [QUESTION], 'question', 0],
    ['the one before when the last says nothing', [NOTHING, QUESTION], 'question', 1],
    ['the one before when the last is empty', ['', WAIT], 'waiting-owner', 1],
    ['the newest of the earlier ones that says something', [NOTHING, NOTHING, WAIT, BLOCKER], 'waiting-owner', 2],
    ['a blocker before a question that is older', [NOTHING, BLOCKER, QUESTION], 'blocker', 1],
    ['the fourth when the three after it say nothing', [NOTHING, NOTHING, NOTHING, QUESTION], 'question', 3],
    ['the last one when none says anything', [NOTHING, 'All done.', ''], 'none', 0],
    ['never a fifth', [NOTHING, NOTHING, NOTHING, NOTHING, QUESTION], 'none', 0],
    ['no blocker in other words over finished work', [NOTHING, WORDS], 'none', 0, true],
    ['that blocker elsewhere', [NOTHING, WORDS], 'blocker', 1, false],
    ['the line BLOCKED: over finished work, past a blocker in other words', [NOTHING, WORDS, BLOCKER], 'blocker', 2, true],
    ['a question over finished work when the last names a blocker in other words', [WORDS, QUESTION], 'question', 1, true],
    ['that blocker in the last one elsewhere', [WORDS, QUESTION], 'blocker', 0, false]
  ]
  for (const [name, messages, kind, place, onlyBlockedLine] of cases) {
    it(`is ${name}`, () => {
      const options = onlyBlockedLine === undefined ? {} : { onlyBlockedLine }
      assert.deepEqual(decidingMessage(messages, options), { text: messages[place], kind, place })
    })
  }

  it('is an empty one when there is no message at all', () => {
    assert.deepEqual(decidingMessage([]), { text: '', kind: 'none', place: 0 })
  })

  it('is read from the last message and the ones before it, newest first', () => {
    assert.deepEqual(messagesOf(session({ lastMessage: 'c', earlierMessages: ['b', 'a'] })), ['c', 'b', 'a'])
    assert.deepEqual(messagesOf(session({ lastMessage: 'c' })), ['c'])
  })
})

// ---------------------------------------------------------------------------
// Earlier messages only ever hold a session back
// ---------------------------------------------------------------------------

/** Work at each step the driver can ask for, and at some where it asks for nothing. `sends`: what goes out when no message says anything. */
const STAGES: Array<[name: string, at: Partial<SessionFacts>, sends: string[]]> = [
  ['changes to commit', { git: git({ dirty: 1 }) }, ['nudge:commit']],
  ['commits to push', { git: git({ ahead: 2 }) }, ['nudge:push']],
  ['no pull request', { pr: 'none' }, ['nudge:open-pr']],
  ['CI failed', { pr: pr({ ci: 'failure' }) }, ['nudge:fix-ci']],
  ['a conflict', { pr: pr({ mergeable: 'no' }) }, ['nudge:resolve-conflict']],
  ['ready to merge', {}, ['nudge:merge']],
  ['merged', { pr: pr({ merged: true, closed: true }) }, ['nudge:exit-routine']],
  ['gates to run', { gates: gates({ due: ['lint'] }) }, ['run-gates:run-gates']],
  ['CI running', { pr: pr({ ci: 'pending' }) }, []],
  ['a pull request nobody read', { pr: null, prSource: 'error' }, []]
]

const LASTS = [NOTHING, '', QUESTION, WAIT, BLOCKER, WORDS, ...OFFERS]
const POOL = [NOTHING, QUESTION, WAIT, BLOCKER, WORDS, ...OFFERS]
const FEW = [NOTHING, QUESTION, BLOCKER, 'Shall I commit?', 'Shall I merge?', 'Shall I clean up?']
/** Every list of one earlier message, and lists of two and of three from fewer texts. */
const EARLIER: string[][] = [...POOL.map((a) => [a]), ...FEW.flatMap((a) => FEW.map((b) => [a, b])), ...FEW.slice(0, 4).flatMap((a) => FEW.slice(0, 4).flatMap((b) => FEW.slice(0, 4).map((c) => [a, b, c])))]

const SETTINGS: Array<[string, ReturnType<typeof settings>]> = [
  ['offers answered', settings()],
  ['offers not answered', settings({ answerNextStep: false })],
  ['no message about a commit or a merge', settings({ disabledRules: new Set(['commit', 'merge']) })]
]

/** What leaves the driver for the session: a message or a gate run, by rule. Telling the owner is neither. */
const sends = ({ actions }: DriverDecision): string[] => actions.filter((a) => a.kind !== 'escalate').map((a) => `${a.kind}:${a.rule}`)
const body = ({ actions }: DriverDecision): string => actions.flatMap((a) => (a.kind === 'nudge' ? [a.body] : [])).join('')
const judged = ({ state, rule, reason, next, actions, held }: DriverDecision) => ({ state, rule, reason, next, actions, held })

describe('messages before the last one', () => {
  for (const [stage, at, quiet] of STAGES) {
    for (const [mode, given] of SETTINGS) {
      it(`only hold a session back or change nothing: ${stage}, ${mode}`, () => {
        const decideWith = (lastMessage: string, earlierMessages?: string[]): DriverDecision =>
          decide({ facts: facts({ ...at, session: session({ lastMessage, ...(earlierMessages ? { earlierMessages } : {}) }) }), settings: given }).decision
        const isFinished = stage === 'merged'
        const seen = { same: 0, held: 0, decidedByLast: 0 }
        for (const last of LASTS) {
          const alone = decideWith(last)
          assert.deepEqual(judged(decideWith(last, [])), judged(alone), 'no earlier message is the same as none read')
          for (const earlier of EARLIER) {
            const name = JSON.stringify([last, ...earlier])
            const both = decideWith(last, earlier)
            if (sends(both).length > 0) {
              assert.deepEqual(sends(both), sends(alone), `another step, or one where there was none: ${name}`)
              assert.equal(body(both), body(alone), `other words in the message: ${name}`)
              seen.same += 1
            } else if (sends(alone).length > 0) seen.held += 1
            if (classifyLastMessage(last, { onlyBlockedLine: isFinished }) === 'none') continue
            // A last message that asks, waits or names a blocker decides as it does alone, to the letter.
            assert.deepEqual(judged(both), judged(alone), name)
            seen.decidedByLast += 1
          }
        }
        assert.ok(seen.decidedByLast > 0)
        // Where something is due, the table has both: lists that leave it as it is and lists that hold it.
        const isOff = quiet.every((s) => given.disabledRules?.has(s.split(':')[1] as RuleId))
        if (quiet.length > 0 && !isOff) assert.ok(seen.same > 0 && seen.held > 0, JSON.stringify(seen))
        assert.deepEqual(sends(decideWith(NOTHING)), isOff ? [] : quiet, 'control: what is due when no message says anything')
      })
    }
  }

  it('hold a turn that was cut off as they hold the step after it', () => {
    const cutOff = (earlierMessages?: string[]): DriverDecision =>
      decide({ facts: facts({ git: git({ dirty: 1 }), session: session({ lastMessage: NOTHING, lastTurnOutcome: 'failure', ...(earlierMessages ? { earlierMessages } : {}) }) }) }).decision
    assert.deepEqual(sends(cutOff()), ['nudge:interrupted'], 'control')
    assert.deepEqual(sends(cutOff([NOTHING, 'Shall I commit?'])), ['nudge:interrupted'])
    for (const earlier of [QUESTION, WAIT, BLOCKER, WORDS, 'Shall I push?']) assert.deepEqual(sends(cutOff([earlier])), [], earlier)
  })

  it('hold with a question, a wait or a blocker, each by its own rule', () => {
    const dirty = (earlierMessages: string[]): DriverDecision => decide({ facts: facts({ git: git({ dirty: 1 }), session: session({ lastMessage: NOTHING, earlierMessages }) }) }).decision
    for (const earlier of [QUESTION, WAIT, 'Shall I push?']) {
      const { state, rule, reason, actions } = dirty([NOTHING, earlier])
      assert.deepEqual([state, rule, actions], ['needs_owner', 'asked-owner', []], earlier)
      assert.equal(reason, 'A message of the agent before its last one asks the owner something.')
    }
    for (const earlier of [BLOCKER, WORDS]) {
      const { state, rule, actions } = dirty([earlier])
      assert.deepEqual([state, rule, actions.map((a) => a.kind)], ['blocked', 'agent-blocked', ['escalate']], earlier)
    }
  })

  it('have a blocker quoted from the message that names it', () => {
    const { reason } = decide({ facts: facts({ git: git({ dirty: 1 }), session: session({ lastMessage: NOTHING, quotable: NOTHING, earlierMessages: [NOTHING, BLOCKER] }) }) }).decision
    assert.equal(reason, 'The agent reports a blocker: "no access to the package index.".')
  })

  it('leave the due step its words when one of them offers it: only an offer in the last message is said to be answered', () => {
    const dirty = (lastMessage: string, earlierMessages?: string[]): DriverDecision => decide({ facts: facts({ git: git({ dirty: 1 }), session: session({ lastMessage, ...(earlierMessages ? { earlierMessages } : {}) }) }) }).decision
    const answered = dirty('Shall I commit?')
    assert.deepEqual(sends(answered), ['nudge:commit'], 'control')
    assert.notEqual(body(dirty(NOTHING)), body(answered), 'control: the answer to an offer in the last message says that it is one')
    // A message after the offer may have put a condition on it, which nobody read as one.
    for (const earlier of [['Shall I commit?'], [NOTHING, 'Shall I commit?'], ['The migration in this commit drops a table.', 'Shall I commit?']]) {
      const offered = dirty(NOTHING, earlier)
      assert.deepEqual(sends(offered), ['nudge:commit'], JSON.stringify(earlier))
      assert.equal(body(offered), body(dirty(NOTHING)), JSON.stringify(earlier))
    }
  })

  it('leave merged work that asks nothing new as it is, and hold its exit routine with a question', () => {
    const merged = (earlierMessages: string[]): DriverDecision => decide({ facts: facts({ pr: pr({ merged: true, closed: true }), session: session({ lastMessage: NOTHING, earlierMessages }) }) }).decision
    assert.deepEqual(sends(merged([WORDS])), ['nudge:exit-routine'], 'a blocker that is over')
    assert.deepEqual([merged([QUESTION]).rule, sends(merged([QUESTION]))], ['asked-owner', []])
    assert.deepEqual([merged([BLOCKER]).rule, sends(merged([BLOCKER]))], ['agent-blocked', []])
  })
})

// ---------------------------------------------------------------------------
// What was read before stands in for a conversation that cannot be read now
// ---------------------------------------------------------------------------

describe('what the earlier messages were read as', () => {
  const ROW = 'f'.repeat(64)
  const listedWhole = (over: Partial<SessionFacts['session'] & CutMessage> = {}): SessionFacts => facts({ git: git({ dirty: 1 }), session: { ...session({ lastMessage: NOTHING }), messageId: ROW, ...over } as SessionFacts['session'] })
  /** The record after a pass that read the conversation, and the decision of the next one, which could not. */
  function afterwards(earlierMessages: string[], next: Partial<SessionFacts['session'] & CutMessage> = {}, change: (reading: ChatReading | undefined) => ChatReading | undefined = (r) => r) {
    const first = decide({ facts: listedWhole({ earlierMessages }) })
    const { chatReading: _old, ...rest } = first.record
    const reading = change(first.record.chatReading)
    const record = reading ? { ...rest, chatReading: reading } : rest
    return { first, reading: first.record.chatReading, second: decide({ record, facts: listedWhole(next) }) }
  }

  it('is kept with the row of the list it was read for, and says that it rests on an earlier message', () => {
    const { reading } = afterwards([QUESTION])
    assert.deepEqual(reading, { message: ROW, work: reading?.work, as: 'asked-owner', earlier: true })
    const blocked = afterwards([BLOCKER]).reading
    assert.deepEqual(blocked, { message: ROW, work: blocked?.work, as: 'agent-blocked', reason: 'The agent reports a blocker: "no access to the package index.".', earlier: true })
    assert.deepEqual(Object.keys(afterwards([NOTHING]).reading ?? {}).sort(), ['as', 'message', 'work'])
    assert.equal(afterwards([NOTHING]).reading?.as, 'neither')
  })

  it('does not say so when the last message itself decides', () => {
    const { record } = decide({ facts: listedWhole({ lastMessage: QUESTION, earlierMessages: [BLOCKER] }) })
    assert.deepEqual([record.chatReading?.as, record.chatReading?.earlier], ['asked-owner', undefined])
  })

  for (const [name, earlier, rule] of [['a question', QUESTION, 'asked-owner'], ['a blocker', BLOCKER, 'agent-blocked']] as const) {
    it(`holds the session while the conversation cannot be read and the row is the same: ${name}`, () => {
      const { first, second } = afterwards([earlier])
      assert.equal(first.decision.rule, rule, 'control')
      assert.equal(second.decision.reason, first.decision.reason)
      assert.deepEqual([second.decision.state, second.decision.rule, sends(second.decision)], [first.decision.state, rule, []])
      assert.deepEqual(second.record.chatReading, first.record.chatReading, 'and is kept as it is')
    })

    it(`counts for nothing with another row, for other work or once the conversation is read again: ${name}`, () => {
      assert.deepEqual(sends(afterwards([earlier], { messageId: 'e'.repeat(64) }).second.decision), ['nudge:commit'], 'another row')
      assert.deepEqual(sends(afterwards([earlier], {}, (r) => r && { ...r, work: 'other' }).second.decision), ['nudge:commit'], 'other work')
      assert.deepEqual(sends(afterwards([earlier], { earlierMessages: [] }).second.decision), ['nudge:commit'], 'read again, and nothing before the last message')
      assert.deepEqual(sends(afterwards([earlier], { messageId: undefined } as never).second.decision), ['nudge:commit'], 'a pass that did not look for the conversation')
    })
  }

  it('never lets a message out that the last message alone holds', () => {
    // A reading nobody made: it says that the earlier messages add nothing, or carries the mark with no hold.
    const readings: Array<(r: ChatReading | undefined) => ChatReading | undefined> = [(r) => r && { ...r, as: 'neither' }, (r) => r && ({ message: r.message, work: r.work, as: 'neither', earlier: true }), () => undefined]
    for (const change of readings) {
      const { second } = afterwards([QUESTION], { lastMessage: QUESTION }, change)
      assert.deepEqual([second.decision.rule, sends(second.decision)], ['asked-owner', []])
    }
  })

  it('holds only what an earlier message held: a reading of the last message itself is made anew in every pass', () => {
    // An offer of another step than the one due stays with the owner; once that step is due, it is answered.
    const offer = 'Shall I push?'
    const first = decide({ facts: listedWhole({ lastMessage: offer, earlierMessages: [] }) })
    assert.equal(first.decision.rule, 'asked-owner', 'control')
    const pushDue = facts({ git: git({ ahead: 2 }), session: { ...session({ lastMessage: offer }), messageId: ROW } as SessionFacts['session'] })
    assert.deepEqual(sends(decide({ record: first.record, facts: pushDue }).decision), ['nudge:push'])
  })
})
