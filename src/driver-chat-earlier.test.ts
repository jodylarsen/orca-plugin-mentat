/**
 * The messages of the agent before its last one, as the conversation gives them, and the reads of the sessions whose
 * last message the list has whole (docs/session-driver.md section 4.3). Every text here is invented.
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import {
  CHAT_MESSAGE_MAX_CHARS,
  CHAT_PROOF_ENTRIES,
  CHAT_READ_CONCURRENCY,
  MAX_CHAT_READS_PER_PASS,
  MAX_EARLIER_TRIES,
  MAX_FAILED_CHAT_CALLS,
  QUIET_COMMANDS,
  chatReadsText,
  createChatMemory,
  earlierMessages,
  earlierReadsText,
  needsReading,
  readChat,
  readChatAgain,
  readChats,
  readsConversation,
  wantsEarlier,
  wholeMessage
} from './driver-chat-message'
import { MESSAGES_REVIEWED, type ChatProblem } from './driver-chat-types'
import { LAST_MESSAGE_MAX_CHARS } from './driver-facts'
import { conversation, listed } from './fixtures/driver-fakes-world'
import type { CliRunner } from './supervisor-state'

const LONG = `The parser is done.\n\n${'- It reads the next file  and\tthe one after it.\n'.repeat(20)}\nThat is all.`
const SHORT = 'Notes saved.'
const assistant = (text: string, over: object = {}): object => ({ kind: 'message', role: 'assistant', text, ...over })
const user = (text: string, over: object = {}): object => ({ kind: 'message', role: 'user', text, ...over })
const tool = (state = 'completed'): object => ({ kind: 'tool', name: 'Bash', state })
/** A chat whose listed message may be cut, as `agent list` gives it. */
const chat = (id: string, message = LONG, over: object = {}): Record<string, unknown> => ({ orcaSessionId: id, kind: 'chat', state: 'done', updatedAt: 1, lastAssistantMessage: listed(message), ...over })
/** A terminal, whose message the list has whole. */
const terminal = (id: string, message = SHORT, over: object = {}): Record<string, unknown> => ({ orcaSessionId: id, kind: 'terminal', state: 'done', updatedAt: 1, lastAssistantMessage: message, ...over })
/** A conversation that ends with `last`, with these entries before it, oldest first. */
const talk = (id: string, last: string, ...before: unknown[]): Record<string, unknown> => conversation(id, last, { entries: [...before, assistant(last)] })
const idOf = (args: readonly string[]): string => args[2].replace('orca_session_id:', '')

describe('the messages before the last one', () => {
  const before = (...entries: unknown[]): string[] => earlierMessages(talk('s1', LONG, ...entries))
  const SECRET = `ghp_${'a1B2'.repeat(9)}`
  const LINE = 'It goes on here.\n'
  const AT_LIMIT = LINE.repeat(Math.ceil(CHAT_MESSAGE_MAX_CHARS / LINE.length)).slice(0, CHAT_MESSAGE_MAX_CHARS)

  it('are at most three, so that four are looked at', () => assert.equal(MESSAGES_REVIEWED, 4))

  const taken: Array<[name: string, entries: unknown[], want: string[]]> = [
    ['none when the last one is the first entry', [], []],
    ['none when only the owner wrote before it', [user('Please go on.'), tool()], []],
    ['the one before it', [assistant('One.')], ['One.']],
    ['newest first', [assistant('One.'), assistant('Two.'), assistant('Three.')], ['Three.', 'Two.', 'One.']],
    ['three at most', [assistant('Zero.'), assistant('One.'), assistant('Two.'), assistant('Three.')], ['Three.', 'Two.', 'One.']],
    ['an empty one too, which counts as one of the three', [assistant('Zero.'), assistant('One.'), assistant(''), assistant('Three.')], ['Three.', '', 'One.']],
    ['past tools in any state', [assistant('One.'), tool('running'), tool('failed'), tool('paused'), { kind: 'tool', name: 'Bash' }, tool()], ['One.']],
    ['past a question that was answered, an approval that was given and an error', [assistant('One.'), { kind: 'question', text: 'a or b?', pending: false }, { kind: 'approval', pending: false }, { kind: 'error', text: 'x' }], ['One.']],
    ['past a command of the owner that tells the agent nothing', [assistant('One.'), user('/compact'), assistant('Two.'), user(' /context\n'), tool()], ['Two.', 'One.']],
    ['up to what the owner wrote', [assistant('One.'), user('Go on.'), assistant('Two.')], ['Two.']],
    ['up to what the owner wrote, whatever stands between', [assistant('One.'), user('Go on.'), tool(), user('/compact'), tool('failed')], []],
    ['up to a command with words after it', [assistant('One.'), user('/compact keep the plan'), assistant('Two.')], ['Two.']],
    ['up to a command that empties the conversation', [assistant('One.'), user('/clear'), assistant('Two.')], ['Two.']],
    ['up to a command Orca shortened', [assistant('One.'), user('/compact', { shortened: true }), assistant('Two.')], ['Two.']],
    ['up to an entry of the owner without text', [assistant('One.'), { kind: 'message', role: 'user' }, assistant('Two.')], ['Two.']],
    ['up to a message of Orca', [assistant('One.'), { kind: 'message', role: 'system', text: '/compact' }, assistant('Two.')], ['Two.']],
    ['up to an entry of an unknown kind', [assistant('One.'), { kind: 'plan', text: 'x' }, assistant('Two.')], ['Two.']],
    ['up to an entry that is no object', [assistant('One.'), 'x', assistant('Two.')], ['Two.']],
    ['up to a message of nobody known', [assistant('One.'), { kind: 'message', role: 'tool', text: 'x' }, assistant('Two.')], ['Two.']],
    ['up to a prompt that does not say whether it waits', [assistant('One.'), { kind: 'question', text: 'a or b?' }, assistant('Two.')], ['Two.']],
    ['up to a message of the agent without text', [assistant('One.'), { kind: 'message', role: 'assistant' }, assistant('Two.')], ['Two.']],
    ['up to a message of the agent Orca shortened', [assistant('One.'), assistant('Which one do you', { shortened: true }), assistant('Two.')], ['Two.']],
    ['up to a message of the agent that is too long', [assistant('One.'), assistant(`${AT_LIMIT}.`), assistant('Two.')], ['Two.']],
    ['up to a message of the agent whose end the redaction would change', [assistant('One.'), assistant('Authorization: should I use OAuth or JWT?'), assistant('Two.')], ['Two.']],
    ['with a secret before the end of one, which is not kept', [assistant(`token ${SECRET}\n\n${'It goes on here. '.repeat(200)}`)], ['It goes on here. '.repeat(200).slice(-LAST_MESSAGE_MAX_CHARS)]],
    ['with one of just the length that is still read', [assistant(AT_LIMIT)], [AT_LIMIT.slice(-LAST_MESSAGE_MAX_CHARS)]]
  ]
  for (const [name, entries, want] of taken) it(`are taken: ${name}`, () => assert.deepEqual(before(...entries), want))

  for (const command of QUIET_COMMANDS) {
    it(`are taken past the command ${command}`, () => assert.deepEqual(before(assistant('One.'), user(command)), ['One.']))
  }

  it('are none when a message that cannot be read hides what is older, also when that is a question', () => {
    const question = assistant('Which of the two formats do you want?')
    for (const hidden of [assistant('x', { shortened: true }), { kind: 'plan' }, assistant(`It is ${SECRET}`), user('The first one.')]) {
      assert.deepEqual(before(question, hidden), [], JSON.stringify(hidden).slice(0, 60))
    }
  })

  it('are looked for behind the last message that says something, past a quiet command after it', () => {
    const answer = conversation('s1', LONG, { entries: [assistant('One.'), assistant(LONG), tool(), user('/compact')] })
    assert.deepEqual(wholeMessage(answer, { sessionId: 's1', listed: listed(LONG) }), { text: LONG }, 'control')
    assert.deepEqual(earlierMessages(answer), ['One.'])
  })

  it('come from the older entries too, which the proof of the last message does not look at', () => {
    const tools = Array.from({ length: CHAT_PROOF_ENTRIES }, () => tool())
    assert.deepEqual(before(assistant('One.'), ...tools), ['One.'])
    // A prompt that waits is in nobody's list of what ends the walk; in the newest entries it holds the chat as before.
    assert.deepEqual(before(assistant('One.'), { kind: 'approval', pending: true }, ...tools), ['One.'])
  })

  it('are nothing of an answer that is no conversation', () => {
    for (const answer of [null, 'x', {}, { entries: {} }, { entries: [] }, { entries: [user('x')] }]) assert.deepEqual(earlierMessages(answer), [], JSON.stringify(answer))
  })
})

describe('the proof of the last message', () => {
  const about = { sessionId: 's1', listed: listed(LONG) }
  const odd = { kind: 'plan', text: 'x' }
  const filled = (n: number): object[] => Array.from({ length: n }, () => tool())

  it('looks at the newest 20 entries alone, as before more were asked for', () => {
    const older: Array<[string, unknown]> = [['an entry of an unknown kind', odd], ['an entry that is no object', 'x'], ['a prompt that waits', { kind: 'question', text: 'a or b?', pending: true }], ['a prompt that does not say whether it waits', { kind: 'approval' }], ['a message of nobody known', { kind: 'message', role: 'tool', text: 'x' }]]
    for (const [name, entry] of older) {
      const inside = talk('s1', LONG, entry, ...filled(CHAT_PROOF_ENTRIES - 2))
      const outside = talk('s1', LONG, entry, ...filled(CHAT_PROOF_ENTRIES - 1))
      assert.ok('problem' in wholeMessage(inside, about), `control: ${name} among the newest 20`)
      assert.deepEqual(wholeMessage(outside, about), { text: LONG }, name)
    }
  })

  it('finds no message that is older than those 20', () => {
    const answer = conversation('s1', LONG, { entries: [assistant(LONG), ...filled(CHAT_PROOF_ENTRIES)] })
    assert.deepEqual(wholeMessage(answer, about), { problem: 'no-message' })
    assert.deepEqual(wholeMessage(conversation('s1', LONG, { entries: [assistant(LONG), ...filled(CHAT_PROOF_ENTRIES - 1)] }), about), { text: LONG }, 'control')
  })

  it('still holds a chat for what is among them, with more entries behind', () => {
    const cases: Array<[unknown[], ChatProblem]> = [
      [[assistant(LONG), ...filled(CHAT_PROOF_ENTRIES - 2), user('Stop.')], 'newer-message'],
      [[assistant(LONG), ...filled(CHAT_PROOF_ENTRIES - 2), tool('running')], 'unfinished'],
      [[assistant(LONG), ...filled(CHAT_PROOF_ENTRIES - 2), assistant('Now it is all done.')], 'other-message']
    ]
    for (const [entries, problem] of cases) assert.deepEqual(wholeMessage(conversation('s1', LONG, { entries: [...filled(15), ...entries] }), about), { problem })
  })

  describe('of a message the list has whole', () => {
    const exact = (answer: unknown, message: string) => wholeMessage(answer, { sessionId: 's1', listed: message, exact: true })
    it('takes only the very text that is listed', () => {
      assert.deepEqual(exact(talk('s1', SHORT), SHORT), { text: SHORT })
      assert.deepEqual(exact(talk('s1', LONG), LONG), { text: LONG }, 'a long one with line breaks, which the list of a chat would fold')
      for (const other of [`${SHORT}\n`, ` ${SHORT}`, SHORT.toLowerCase(), `${SHORT} And one more thing.`, 'Notes  saved.']) assert.deepEqual(exact(talk('s1', other), SHORT), { problem: 'other-message' }, JSON.stringify(other))
      assert.deepEqual(exact(talk('s1', LONG), listed(LONG)), { problem: 'other-message' }, 'not what the list of a chat makes of it')
      assert.deepEqual(exact(talk('s1', ''), ''), { problem: 'other-message' }, 'never of a list that shows nothing')
    })
    it('asks for everything else that the proof of a chat asks for', () => {
      const refused: Array<[unknown, ChatProblem]> = [
        [conversation('s2', SHORT), 'other-session'],
        [conversation('s1', SHORT, { state: 'working' }), 'unfinished'],
        [conversation('s1', SHORT, { state: 'queued' }), 'not-understood'],
        [talk('s1', SHORT, odd), 'not-understood'],
        [conversation('s1', SHORT, { entries: [assistant(SHORT), user('Stop.')] }), 'newer-message'],
        [conversation('s1', SHORT, { entries: [assistant(SHORT), tool('running')] }), 'unfinished'],
        [conversation('s1', SHORT, { entries: [assistant(SHORT, { shortened: true })] }), 'shortened'],
        [conversation('s1', SHORT, { entries: [user('x')] }), 'no-message']
      ]
      for (const [answer, problem] of refused) assert.deepEqual(exact(answer, SHORT), { problem })
      assert.deepEqual(exact(conversation('s1', SHORT, { entries: [assistant(SHORT), tool(), user('/compact')] }), SHORT), { text: SHORT }, 'a quiet command after it is passed over here too')
    })
  })
})

describe('one read of a session whose message the list has whole', () => {
  const read = async (agent: unknown, answer: unknown) => (await readChat(async () => (answer instanceof Error ? Promise.reject(answer) : answer), agent)).read

  it('gives the messages before the listed one, and nothing of that one', async () => {
    for (const row of [terminal('s1'), chat('s1', SHORT)]) {
      assert.deepEqual(await read(row, talk('s1', SHORT, user('Go on.'), assistant('Which of the two do you want?'), tool())), { earlier: ['Which of the two do you want?'] }, String(row.kind))
      assert.deepEqual(await read(row, talk('s1', SHORT)), { earlier: [] }, 'none before it is an answer too')
    }
    assert.deepEqual(await read(terminal('s1', LONG), talk('s1', LONG, assistant('One.'))), { earlier: ['One.'] }, 'a long message of a terminal')
  })

  it('takes a short message of a chat in the form the list gives it, in which white space is folded', async () => {
    const lines = 'Notes saved.\n\nAll  tests pass.'
    const before = [assistant('Which of the two do you want?'), tool()]
    assert.deepEqual(await read(chat('s1', lines), talk('s1', lines, ...before)), { earlier: ['Which of the two do you want?'] })
    assert.deepEqual(await read(chat('s1', lines), talk('s1', 'Notes saved.\n\nAll tests fail.', ...before)), { problem: 'other-message' }, 'another text')
    assert.deepEqual(await read(chat('s1', lines), talk('s1', `${lines}\n\nAnd one more thing.`, ...before)), { problem: 'other-message' }, 'more text than is listed')
    // A terminal is listed as it is, so its text must be the very same.
    assert.deepEqual(await read(terminal('s1', listed(lines)), talk('s1', lines, ...before)), { problem: 'other-message' })
  })

  it('gives none when the newest message of the conversation is not exactly the listed one', async () => {
    const problems: Array<[unknown, ChatProblem]> = [
      [talk('s1', `${SHORT} `, assistant('One.')), 'other-message'],
      [talk('s1', 'Another one.', assistant('One.')), 'other-message'],
      [conversation('s1', SHORT, { state: 'working' }), 'unfinished'],
      [conversation('s1', SHORT, { entries: [assistant('One.'), assistant(SHORT), user('Stop.')] }), 'newer-message'],
      ['no JSON object', 'not-understood'],
      [new Error('no answer'), 'call-failed']
    ]
    for (const [answer, problem] of problems) assert.deepEqual(await read(terminal('s1'), answer), { problem })
    assert.deepEqual(await read(terminal('s1', LONG), talk('s1', listed(LONG), assistant('One.'))), { problem: 'other-message' })
  })

  it('does not ask whether the listed message looks like a secret: the list has it anyway', async () => {
    const message = 'Authorization: should I use OAuth or JWT?'
    assert.deepEqual(await read(terminal('s1', message), talk('s1', message, assistant('One.'))), { earlier: ['One.'] })
  })
})

describe('which conversations are read for the messages before the last one', () => {
  const cases: Array<[string, object, boolean]> = [
    ['a terminal that lists a message', terminal('s1'), true],
    ['a terminal with a long message', terminal('s1', LONG), true],
    ['a chat with a short message', chat('s1', SHORT), true],
    ['a terminal that lists no message', terminal('s1', ''), false],
    ['a terminal whose message is white space', terminal('s1', ' \n'), false],
    ['a terminal without the field', { orcaSessionId: 's1', kind: 'terminal', state: 'done' }, false],
    ['a terminal in a turn', terminal('s1', SHORT, { state: 'working' }), false],
    ['a terminal in a state nobody knows', terminal('s1', SHORT, { state: undefined }), true],
    ['a chat whose message may be cut, which is read for its own sake', chat('s1'), false]
  ]
  for (const [name, agent, want] of cases) {
    it(`${name}: ${want}`, () => {
      assert.equal(wantsEarlier(agent), want)
      assert.equal(readsConversation(agent), want || needsReading(agent))
    })
  }
  it('with those chats, every session that lists a message and is in no turn', () => {
    assert.deepEqual([chat('s1'), chat('s1', LONG, { state: 'working' })].map(readsConversation), [true, false])
  })
})

describe('the reads of a pass over chats and other sessions', () => {
  /** An Orca that answers for every session but those in `broken`: chats end with LONG, the others with SHORT after a question. */
  function orca(broken: ReadonlySet<string> = new Set()) {
    const asked: string[] = []
    let running = 0
    let most = 0
    const cli: CliRunner = async (args) => {
      const id = idOf(args)
      asked.push(id)
      most = Math.max(most, ++running)
      await Promise.resolve()
      running -= 1
      if (broken.has(id)) throw new Error('no answer')
      return id.startsWith('c') ? talk(id, LONG, assistant('One.')) : talk(id, SHORT, assistant('Which one?'))
    }
    return { cli, asked, most: () => most }
  }
  const chats = (n: number): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => chat(`c${i}`))
  const terminals = (n: number): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => terminal(`t${i}`))
  const NONE = { read: 0, cached: 0, failed: 0, notProven: 0, left: 0 }

  it('give a chat its whole message with the ones before it, and the others the ones before theirs', async () => {
    const { cli } = orca()
    const { chats: read, counts } = await readChats(cli, [terminal('t0'), chat('c0')], createChatMemory(), 1)
    const c0 = read.get('c0')
    assert.ok(c0 && 'message' in c0)
    assert.deepEqual([c0.message.tail, c0.earlier], [LONG.slice(-LAST_MESSAGE_MAX_CHARS), ['One.']])
    assert.deepEqual(read.get('t0'), { earlier: ['Which one?'] })
    assert.deepEqual(counts, { ...NONE, read: 1, earlier: { read: 1, cached: 0, notRead: 0 } })
  })

  it('count the others apart, and not at all when there are none', async () => {
    const { cli } = orca()
    assert.deepEqual((await readChats(cli, chats(2), createChatMemory(), 1)).counts, { ...NONE, read: 2 })
    assert.deepEqual((await readChats(cli, [], createChatMemory(), 1)).counts, NONE)
  })

  it('ask for the chats first, which are held without a read, and for the others with what is left of the limit', async () => {
    const memory = createChatMemory()
    const { cli, asked, most } = orca()
    const list = [...terminals(10), ...chats(MAX_CHAT_READS_PER_PASS - 2)]
    const first = await readChats(cli, list, memory, 1)
    assert.deepEqual(first.counts, { ...NONE, read: MAX_CHAT_READS_PER_PASS - 2, earlier: { read: 2, cached: 0, notRead: 8 } })
    assert.deepEqual(asked.slice(0, MAX_CHAT_READS_PER_PASS - 2).filter((id) => id.startsWith('t')), [], 'no other session before the last chat')
    assert.equal(asked.length, MAX_CHAT_READS_PER_PASS)
    assert.equal(most(), CHAT_READ_CONCURRENCY)
    assert.deepEqual(first.chats.get('t9'), { problem: 'left' }, 'the rest has a reason, which holds nobody')
    const second = await readChats(cli, list, memory, 2)
    assert.deepEqual(second.counts, { ...NONE, cached: MAX_CHAT_READS_PER_PASS - 2, earlier: { read: 8, cached: 2, notRead: 0 } })
    assert.equal(asked.length, list.length, 'each one once')
  })

  it('do not count a chat that is left as one of the others, nor the other way round', async () => {
    const { cli } = orca()
    const { counts } = await readChats(cli, [...terminals(4), ...chats(MAX_CHAT_READS_PER_PASS + 3)], createChatMemory(), 1)
    assert.deepEqual(counts, { ...NONE, read: MAX_CHAT_READS_PER_PASS, left: 3, earlier: { read: 0, cached: 0, notRead: 4 } })
  })

  it('do not let the others use up the calls that may fail, or show them as chats that are held', async () => {
    const list = [...terminals(20), ...chats(5)]
    const { cli, asked } = orca(new Set(terminals(20).map((r) => String(r.orcaSessionId))))
    const { counts, chats: read } = await readChats(cli, list, createChatMemory(), 1)
    assert.deepEqual(counts, { ...NONE, read: 5, earlier: { read: 0, cached: 0, notRead: 20 } }, 'no failure, no reason and nothing left among the chats')
    const others = asked.filter((id) => id.startsWith('t')).length
    assert.ok(others >= MAX_FAILED_CHAT_CALLS && others < MAX_FAILED_CHAT_CALLS + CHAT_READ_CONCURRENCY, `${others} calls for the others`)
    assert.deepEqual([read.get('t0'), read.get('t19')], [{ problem: 'call-failed' }, { problem: 'left' }])
    assert.equal(chatReadsText(counts), '5 read whole')
    assert.match(earlierReadsText(counts), /not read for 20/)
  })

  it('ask for no other session when Orca gives no conversation of the chats', async () => {
    const list = [...terminals(5), ...chats(10)]
    const { cli, asked } = orca(new Set(chats(10).map((r) => String(r.orcaSessionId))))
    const { counts } = await readChats(cli, list, createChatMemory(), 1)
    assert.deepEqual(asked.filter((id) => id.startsWith('t')), [])
    assert.deepEqual([counts.failed + counts.left, counts.earlier], [10, { read: 0, cached: 0, notRead: 5 }])
  })

  it('have the others from memory while the row is the same, and ask those again that gave nothing, the longest unasked first', async () => {
    const memory = createChatMemory()
    const first = orca(new Set(['t1']))
    assert.deepEqual((await readChats(first.cli, terminals(3), memory, 1)).counts.earlier, { read: 2, cached: 0, notRead: 1 })
    const second = orca()
    const again = await readChats(second.cli, [terminal('t0', 'Something new.'), ...terminals(4).slice(1)], memory, 2)
    assert.deepEqual(second.asked, ['t0', 't3', 't1'], 'the one that failed comes last')
    assert.deepEqual(again.counts.earlier, { read: 2, cached: 1, notRead: 1 }, 'the changed row is asked about, and its conversation does not have the new message yet')
    assert.deepEqual(again.chats.get('t0'), { problem: 'other-message' }, 'what was read for the row before is not served for it')
  })

  it('stop asking about a session whose conversation does not end with the listed message, until its row is another one', async () => {
    const memory = createChatMemory()
    const { cli, asked } = orca()
    const row = terminal('t0', 'Something else.')
    for (let pass = 1; pass <= MAX_EARLIER_TRIES + 2; pass++) {
      const { chats: read, counts } = await readChats(cli, [row], memory, pass)
      assert.deepEqual([read.get('t0'), counts.earlier], [{ problem: 'other-message' }, { read: 0, cached: 0, notRead: 1 }], `pass ${pass}`)
    }
    assert.equal(asked.length, MAX_EARLIER_TRIES, 'so that a session Orca lists otherwise than its conversation has it costs no call in every pass')
    await readChats(cli, [{ ...row, updatedAt: 2 }], memory, 9)
    assert.equal(asked.length, MAX_EARLIER_TRIES + 1, 'another row is asked about')
    assert.deepEqual(await readChatAgain(cli, row, memory), { problem: 'other-message' }, 'and the look before a message asks whatever was tried')
    assert.equal(asked.length, MAX_EARLIER_TRIES + 2)
  })

  it('go on asking about a session of which Orca gave no conversation, and about a chat that is held', async () => {
    const memory = createChatMemory()
    const { cli, asked } = orca(new Set(['t0']))
    const rows = [terminal('t0'), chat('c0', `Another one. ${LONG}`)]
    for (let pass = 1; pass <= MAX_EARLIER_TRIES + 2; pass++) {
      const { counts } = await readChats(cli, rows, memory, pass)
      assert.deepEqual(counts, { ...NONE, notProven: 1, earlier: { read: 0, cached: 0, notRead: 1 } })
    }
    assert.deepEqual([asked.filter((id) => id === 't0').length, asked.filter((id) => id === 'c0').length], [MAX_EARLIER_TRIES + 2, MAX_EARLIER_TRIES + 2])
  })

  it('ask again about a session once its conversation gave the messages, and count its tries anew', async () => {
    const memory = createChatMemory()
    const row = terminal('t0', 'Something else.')
    const { cli, asked } = orca()
    for (let pass = 1; pass < MAX_EARLIER_TRIES; pass++) await readChats(cli, [row], memory, pass)
    const fits: CliRunner = async () => talk('t0', 'Something else.', assistant('One.'))
    assert.deepEqual(await readChatAgain(fits, row, memory), { earlier: ['One.'] })
    await readChatAgain(cli, row, memory)
    for (let pass = 1; pass <= MAX_EARLIER_TRIES + 2; pass++) await readChats(cli, [row], memory, 10 + pass)
    assert.equal(asked.length, MAX_EARLIER_TRIES - 1 + 1 + MAX_EARLIER_TRIES)
  })

  it('keep what a second look read, also of a session whose message the list has whole', async () => {
    const memory = createChatMemory()
    const row = terminal('t0')
    assert.deepEqual(await readChatAgain(orca().cli, row, memory), { earlier: ['Which one?'] })
    const quiet = orca()
    assert.deepEqual((await readChats(quiet.cli, [row], memory, 2)).chats.get('t0'), { earlier: ['Which one?'] })
    assert.deepEqual(quiet.asked, [])
    assert.deepEqual(await readChatAgain(orca(new Set(['t0'])).cli, row, memory), { problem: 'call-failed' })
    assert.equal(memory.known.has('t0'), false, 'and forget it when the next look reads nothing')
  })
})

describe('the memory of the earlier messages', () => {
  it('does not keep the whole messages alive with their ends', async () => {
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    const used = (): number => (collect(), process.memoryUsage().heapUsed)
    const memory = createChatMemory()
    const long = (id: string, n: number): string => `${id} ${n} ${'The next file is read.\n'.repeat(4_000)}`
    const cli: CliRunner = async (args) => {
      const id = idOf(args)
      return JSON.parse(JSON.stringify(talk(id, SHORT, assistant(long(id, 1)), assistant(long(id, 2)), assistant(long(id, 3)))))
    }
    const before = used()
    for (let i = 0; i < 2; i++) await readChats(cli, Array.from({ length: 30 }, (_, k) => terminal(`t${i}-${k}`)), memory, 1)
    assert.equal(memory.known.size, 60)
    // Three messages of 88,000 characters for each session, of which the ends are 6,000.
    const whole = memory.known.size * 3 * long('t0-0', 1).length
    const grown = used() - before
    assert.ok(grown < whole / 2, `${grown} bytes for ${memory.known.size} sessions of ${whole} characters`)
  })
})

describe('the line on the tab about the earlier messages', () => {
  const NONE = { read: 0, cached: 0, failed: 0, notProven: 0, left: 0 }
  it('says of how many sessions they were read, and of how many not', () => {
    assert.equal(earlierReadsText(NONE), '')
    assert.equal(earlierReadsText({ ...NONE, read: 4, failed: 2 }), '', 'the chats that are held are not its matter')
    assert.equal(earlierReadsText({ ...NONE, earlier: { read: 0, cached: 0, notRead: 0 } }), '')
    assert.equal(earlierReadsText({ ...NONE, earlier: { read: 1, cached: 0, notRead: 0 } }), 'read for 1 session')
    assert.equal(earlierReadsText({ ...NONE, earlier: { read: 2, cached: 3, notRead: 0 } }), 'read for 5 sessions (3 from memory)')
    assert.equal(earlierReadsText({ ...NONE, earlier: { read: 0, cached: 0, notRead: 1 } }), 'not read for 1 session, which is judged by its last message alone')
    assert.equal(earlierReadsText({ ...NONE, earlier: { read: 2, cached: 0, notRead: 4 } }), 'read for 2 sessions; not read for 4 sessions, which are judged by their last message alone')
  })
  it('leaves the line about the chats as it is', () => {
    assert.equal(chatReadsText({ ...NONE, read: 2, cached: 3, earlier: { read: 9, cached: 9, notRead: 9 } }), '5 read whole')
    assert.equal(chatReadsText({ ...NONE, earlier: { read: 9, cached: 9, notRead: 9 } }), '')
  })
})
