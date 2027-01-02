/** Reading a chat's whole last message, and when it counts as the listed one (docs/session-driver.md section 4.3). Every text here is invented. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import {
  CHAT_MESSAGE_MAX_CHARS,
  CHAT_PROOF_ENTRIES,
  CHAT_READ_CONCURRENCY,
  CHAT_READ_ENTRIES,
  CHAT_READ_TIMEOUT_MS,
  MAX_CHATS_KEPT,
  MAX_CHAT_READS_PER_PASS,
  MAX_FAILED_CHAT_CALLS,
  QUIET_COMMANDS,
  chatReadsText,
  createChatMemory,
  listedForm,
  needsReading,
  pruneChats,
  readChat,
  readChats,
  wholeMessage
} from './driver-chat-message'
import { CHAT_PROBLEMS, type ChatProblem } from './driver-chat-types'
import { LAST_MESSAGE_MAX_CHARS } from './driver-facts'
import { conversation, listed } from './fixtures/driver-fakes-world'
import type { CliRunner } from './supervisor-state'

const LONG = `The parser is done.\n\n${'- It reads the next file  and\tthe one after it.\n'.repeat(20)}\nWhich of the two formats do you want?`
const assistant = (text: string, over: object = {}): object => ({ kind: 'message', role: 'assistant', text, ...over })
const user = (text: string): object => ({ kind: 'message', role: 'user', text })
const row = (id: string, message = LONG, over: object = {}): Record<string, unknown> => ({ orcaSessionId: id, kind: 'chat', state: 'done', updatedAt: 1, lastAssistantMessage: listed(message), ...over })
const about = (message = LONG): { sessionId: string; listed: string } => ({ sessionId: 's1', listed: listed(message) })

describe('the text the list makes of a message', () => {
  const cases: Array<[string, string, string]> = [
    ['folds every run of white space', 'a\n\n  b\t\tc\r\nd', 'a b c d'],
    ['trims the ends', '\n  a b \n', 'a b'],
    ['keeps 200 characters', 'x'.repeat(300), 'x'.repeat(200)],
    ['has no space at the cut', `${'x'.repeat(199)} yz`, 'x'.repeat(199)],
    ['counts after folding', `${'x '.repeat(50)}${' '.repeat(300)}y`, `${'x '.repeat(50)}y`],
    ['keeps no half of a character pair', `${'x'.repeat(199)}\u{1F600}`, 'x'.repeat(199)]
  ]
  for (const [name, message, want] of cases) it(name, () => assert.equal(listedForm(message), want))
})

describe('the whole message', () => {
  it('is the newest assistant message when the list shows its start', () => {
    assert.deepEqual(wholeMessage(conversation('s1', LONG), about()), { text: LONG })
  })

  it('needs no state: Orca leaves it out when it does not know it', () => {
    assert.deepEqual(wholeMessage(conversation('s1', LONG, { state: undefined }), about()), { text: LONG })
  })

  it('may have an answered question, an error or any tool before it, and tools that ended after it', () => {
    const entries = [{ kind: 'question', text: 'a or b?', pending: false }, { kind: 'error', text: 'x' }, { kind: 'tool', name: 'Bash', state: 'running' }, assistant(LONG), { kind: 'tool', name: 'Bash', state: 'completed' }, { kind: 'tool', name: 'Bash', state: 'failed' }]
    assert.deepEqual(wholeMessage(conversation('s1', LONG, { entries }), about()), { text: LONG })
  })

  describe('with a command of the owner that tells the agent nothing after it', () => {
    const tool = { kind: 'tool', name: 'Bash', state: 'completed' }
    it('names the six commands the owner allowed, and neither /clear nor /resume', () => {
      assert.deepEqual([...QUIET_COMMANDS].sort(), ['/compact', '/context', '/cost', '/help', '/status', '/usage'])
    })

    for (const command of QUIET_COMMANDS) {
      it(`is still the last word: ${command}`, () => {
        assert.deepEqual(wholeMessage(conversation('s1', LONG, { entries: [assistant(LONG), user(command)] }), about()), { text: LONG })
      })
    }

    const kept: Array<[string, object[]]> = [
      ['with white space around it', [assistant(LONG), user(' /compact\n')]],
      ['several of them', [assistant(LONG), user('/context'), user('/compact'), user('/compact')]],
      ['between tools that ended', [assistant(LONG), tool, user('/compact'), { ...tool, state: 'failed' }]],
      ['as Orca lists it, with nothing else in the entry', [user('do it'), assistant(LONG), { kind: 'message', role: 'user', text: '/compact' }]]
    ]
    for (const [name, entries] of kept) it(`is still the last word: ${name}`, () => assert.deepEqual(wholeMessage(conversation('s1', LONG, { entries }), about()), { text: LONG }))

    const held: Array<[string, object[], ChatProblem]> = [
      ['a command with words after it', [assistant(LONG), user('/compact keep the plan')], 'newer-message'],
      ['a command that empties the conversation', [assistant(LONG), user('/clear')], 'newer-message'],
      ['a command that brings back another conversation', [assistant(LONG), user('/resume')], 'newer-message'],
      ['a command nobody listed', [assistant(LONG), user('/loop')], 'newer-message'],
      ['a command in other letters', [assistant(LONG), user('/COMPACT')], 'newer-message'],
      ['a command in a message of Orca', [assistant(LONG), { kind: 'message', role: 'system', text: '/compact' }], 'newer-message'],
      ['a command Orca shortened', [assistant(LONG), { kind: 'message', role: 'user', text: '/compact', shortened: true }], 'newer-message'],
      ['a command and then words of the owner', [assistant(LONG), user('/compact'), user('and now push')], 'newer-message'],
      ['words of the owner and then a command', [assistant(LONG), user('wait'), user('/compact')], 'newer-message'],
      ['a command and then an error', [assistant(LONG), user('/compact'), { kind: 'error', text: 'x' }], 'newer-message'],
      ['a command and then a tool that runs', [assistant(LONG), user('/compact'), { ...tool, state: 'running' }], 'unfinished'],
      ['a command and then a question that waits', [assistant(LONG), user('/compact'), { kind: 'question', text: 'a or b?', pending: true }], 'unfinished'],
      ['a command while a turn runs', [assistant(LONG), user('/compact')], 'unfinished'],
      ['only commands', [user('/compact'), user('/context')], 'no-message'],
      ['a command after a message of the owner alone', [user('do it'), user('/compact')], 'no-message'],
      ['a command after another message than the listed one', [assistant(LONG), assistant('Now it is all done.'), user('/compact')], 'other-message']
    ]
    for (const [name, entries, problem] of held) {
      it(`is not known: ${name}`, () => {
        const over = name === 'a command while a turn runs' ? { entries, state: 'working' } : { entries }
        assert.deepEqual(wholeMessage(conversation('s1', LONG, over), about()), { problem })
      })
    }
  })

  const other = `${LONG.slice(0, 150)} but another end`
  const refused: Array<[string, unknown, ChatProblem]> = [
    ['no object', null, 'not-understood'],
    ['a text', 'x', 'not-understood'],
    ['no entries', { orcaSessionId: 's1' }, 'not-understood'],
    ['entries that are no list', conversation('s1', LONG, { entries: {} }), 'not-understood'],
    ['no session ID', conversation('s1', LONG, { orcaSessionId: undefined }), 'not-understood'],
    ['another session', conversation('s2', LONG), 'other-session'],
    ['a turn that runs', conversation('s1', LONG, { state: 'working' }), 'unfinished'],
    ['a question that waits', conversation('s1', LONG, { entries: [{ kind: 'question', text: 'a or b?', pending: true }, assistant(LONG)] }), 'unfinished'],
    ['a tool that runs after it', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'tool', name: 'Bash', state: 'running' }] }), 'unfinished'],
    ['nothing', conversation('s1', LONG, { entries: [] }), 'no-message'],
    ['no message of the agent', conversation('s1', LONG, { entries: [user('x'), { kind: 'tool', name: 'Bash', state: 'completed' }] }), 'no-message'],
    ['a role on what is no message', conversation('s1', LONG, { entries: [{ kind: 'tool', name: 'Bash', state: 'completed', role: 'assistant' }] }), 'no-message'],
    ['a role on what is no message, after the owner', conversation('s1', LONG, { entries: [user('x'), { kind: 'tool', name: 'Bash', state: 'completed', role: 'assistant' }] }), 'no-message'],
    ['a message of the owner after it', conversation('s1', LONG, { entries: [assistant(LONG), user('x')] }), 'newer-message'],
    ['a message of Orca after it', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'message', role: 'system', text: 'x' }] }), 'newer-message'],
    ['a message without text', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'message', role: 'assistant' }] }), 'not-understood'],
    ['a message Orca shortened', conversation('s1', LONG, { entries: [assistant(LONG, { shortened: true })] }), 'shortened'],
    ['a state nobody knows', conversation('s1', LONG, { state: 'queued' }), 'not-understood'],
    ['a state that is no text', conversation('s1', LONG, { state: null }), 'not-understood'],
    ['an entry that is no object', conversation('s1', LONG, { entries: ['x', assistant(LONG)] }), 'not-understood'],
    ['an entry of an unknown kind', conversation('s1', LONG, { entries: [{ kind: 'plan', text: 'x' }, assistant(LONG)] }), 'not-understood'],
    ['a message of nobody known', conversation('s1', LONG, { entries: [{ kind: 'message', role: 'tool', text: 'x' }, assistant(LONG)] }), 'not-understood'],
    ['a prompt that may wait', conversation('s1', LONG, { entries: [{ kind: 'approval', pending: 'yes' }, assistant(LONG)] }), 'not-understood'],
    ['a prompt that does not say whether it waits', conversation('s1', LONG, { entries: [{ kind: 'question', text: 'a or b?' }, assistant(LONG)] }), 'not-understood'],
    ['a tool in an unknown state after it', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'tool', name: 'Bash', state: 'paused' }] }), 'not-understood'],
    ['a tool without a state after it', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'tool', name: 'Bash' }] }), 'not-understood'],
    ['an error after it', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'error', text: 'x' }] }), 'newer-message'],
    ['an answered question after it', conversation('s1', LONG, { entries: [assistant(LONG), { kind: 'question', text: 'a or b?', pending: false }] }), 'newer-message'],
    ['a message past the limit', conversation('s1', LONG + 'x'.repeat(CHAT_MESSAGE_MAX_CHARS)), 'too-long'],
    ['a message with the same first words', conversation('s1', other), 'other-message'],
    ['the listed message before another one', conversation('s1', LONG, { entries: [assistant(LONG), assistant('Now it is all done.')] }), 'other-message'],
    ['only the listed part', conversation('s1', listed(LONG).slice(0, 190)), 'other-message']
  ]
  for (const [name, answer, problem] of refused) it(`is not known: ${name}`, () => assert.deepEqual(wholeMessage(answer, about()), { problem }))

  it('is not taken from an answer when the list shows no text', () => {
    assert.deepEqual(wholeMessage(conversation('s1', ' '), { sessionId: 's1', listed: '' }), { problem: 'other-message' })
  })

  it('is not one that goes on where the listed one, of just under the limit, ended', () => {
    const shown = 'x'.repeat(196)
    assert.deepEqual(wholeMessage(conversation('s1', `${shown} and more`), { sessionId: 's1', listed: shown }), { problem: 'other-message' })
    assert.deepEqual(wholeMessage(conversation('s1', shown), { sessionId: 's1', listed: shown }), { text: shown }, 'control')
  })
})

describe('one read', () => {
  it('asks this machine for the conversation, with a time limit', async () => {
    const calls: unknown[] = []
    const cli: CliRunner = async (args, options) => (calls.push([args, options]), conversation('s1', LONG))
    await readChat(cli, row('s1'))
    // Twice what the proof of the last message looks at: the older half is only for the messages before it.
    assert.deepEqual([CHAT_READ_ENTRIES, CHAT_PROOF_ENTRIES], [40, 20])
    assert.deepEqual(calls, [[['agent', 'read', 'orca_session_id:s1', '--environment', 'local', '--limit', '40'], { timeoutMs: CHAT_READ_TIMEOUT_MS }]])
  })

  it('keeps the end and the status, and nothing else, also with a secret before the end', async () => {
    const secret = `ghp_${'a1B2'.repeat(9)}`
    const message = `Cannot proceed without a key. ${'x '.repeat(100)}token ${secret}\n\n${'It goes on here. '.repeat(200)}`
    const { read } = await readChat(async () => conversation('s1', message), row('s1', message))
    assert.ok('message' in read)
    assert.deepEqual(Object.keys(read).sort(), ['earlier', 'message'])
    assert.deepEqual(Object.keys(read.message).sort(), ['ownStatus', 'status', 'tail'])
    assert.deepEqual([read.message.status, read.message.ownStatus], ['blocked', 'done'])
    assert.equal(read.message.tail, message.slice(-LAST_MESSAGE_MAX_CHARS), 'as it was written, like that of a terminal')
    assert.doesNotMatch(read.message.tail, /a1B2/)
  })

  it('refuses a message whose end the redaction would change, as the question may be in that part', async () => {
    const start = 'The change is in and the tests pass. '.repeat(12)
    const ends = {
      'a header': 'Authorization: should I use OAuth or JWT?',
      'a key without an end': '-----BEGIN PRIVATE KEY-----\nis what the file starts with. Which format do you want?',
      'a line that is left out': `${'x'.repeat(17_000)} Which of the two do you want?`,
      'half a secret at the cut': `ghp_${'a1B2'.repeat(9)}${' y'.repeat((LAST_MESSAGE_MAX_CHARS - 20) / 2)}`
    }
    for (const [name, end] of Object.entries(ends)) {
      const message = `${start}\n\n${end}`
      assert.deepEqual((await readChat(async () => conversation('s1', message), row('s1', message))).read, { problem: 'redacted' }, name)
    }
  })

  it('says that a call failed, with its error redacted', async () => {
    const got = await readChat(async () => Promise.reject(new Error(`timed out with token=ghp_${'a1B2'.repeat(9)}`)), row('s1'))
    assert.deepEqual(got.read, { problem: 'call-failed' })
    assert.match(got.failure ?? '', /^agent read: timed out/)
    assert.doesNotMatch(got.failure ?? '', /a1B2/)
  })
})

describe('which chats are read', () => {
  const cases: Array<[string, object, boolean]> = [
    ['a chat whose message may be cut', row('s1'), true],
    ['a chat with a short message', row('s1', 'All done.'), false],
    ['a terminal', row('s1', LONG, { kind: 'terminal' }), false],
    ['a chat in a turn', row('s1', LONG, { state: 'working' }), false],
    ['a chat in a state nobody knows', row('s1', LONG, { state: undefined }), true]
  ]
  for (const [name, agent, want] of cases) it(`${name}: ${want}`, () => assert.equal(needsReading(agent), want))
})

describe('the reads of a pass', () => {
  /** An Orca that answers for every chat but those in `broken`. */
  function orca(broken: ReadonlySet<string> = new Set(), message = LONG) {
    const asked: string[] = []
    let running = 0
    let most = 0
    const cli: CliRunner = async (args) => {
      const id = args[2].replace('orca_session_id:', '')
      asked.push(id)
      most = Math.max(most, ++running)
      await Promise.resolve()
      running -= 1
      if (broken.has(id)) throw new Error('no answer')
      return conversation(id, message)
    }
    return { cli, asked, most: () => most }
  }
  const rows = (n: number): Array<Record<string, unknown>> => Array.from({ length: n }, (_, i) => row(`c${i}`))

  it('come from memory while the row is the same, and are new when any part of it changed', async () => {
    const memory = createChatMemory()
    const { cli, asked } = orca()
    const pass = async (agent: unknown) => (await readChats(cli, [agent], memory, 1)).counts
    assert.deepEqual(await pass(row('s1')), { read: 1, cached: 0, failed: 0, notProven: 0, left: 0 })
    assert.deepEqual(await pass(row('s1')), { read: 0, cached: 1, failed: 0, notProven: 0, left: 0 })
    for (const over of [{ updatedAt: 2 }, { state: 'idle' }, { mainAgentState: 'done' }, { workingMode: 'monitoring' }]) assert.equal((await pass(row('s1', LONG, over))).cached, 0, JSON.stringify(over))
    const before = asked.length
    // The list shows another message and the conversation does not yet: the old text is not served for it.
    const changed = await readChats(cli, [row('s1', `Next: ${LONG}`, { workingMode: 'monitoring' })], memory, 1)
    assert.deepEqual([asked.length, changed.chats.get('s1')], [before + 1, { problem: 'other-message' }])
  })

  it('stay within the limit of a pass and the limit at a time, and the rest has its turn next', async () => {
    const memory = createChatMemory()
    const { cli, asked, most } = orca()
    const list = rows(MAX_CHAT_READS_PER_PASS + 5)
    const first = await readChats(cli, list, memory, 1)
    assert.deepEqual(first.counts, { read: MAX_CHAT_READS_PER_PASS, cached: 0, failed: 0, notProven: 0, left: 5 })
    assert.deepEqual(first.chats.get(`c${MAX_CHAT_READS_PER_PASS}`), { problem: 'left' })
    assert.equal(most(), CHAT_READ_CONCURRENCY)
    const second = await readChats(cli, list, memory, 2)
    assert.deepEqual(second.counts, { read: 5, cached: MAX_CHAT_READS_PER_PASS, failed: 0, notProven: 0, left: 0 })
    assert.equal(asked.length, list.length)
  })

  it('do not let chats that cannot be proven keep the others from their turn', async () => {
    const memory = createChatMemory()
    const { cli } = orca(new Set(), 'Something else.')
    const list = rows(MAX_CHAT_READS_PER_PASS + 5)
    await readChats(cli, list, memory, 1)
    const { chats } = await readChats(cli, list, memory, 2)
    for (let i = 0; i < 5; i++) assert.deepEqual(chats.get(`c${MAX_CHAT_READS_PER_PASS + i}`), { problem: 'other-message' })
  })

  it('stop when Orca does not answer', async () => {
    const list = rows(30)
    const { cli, asked } = orca(new Set(list.map((r) => String(r.orcaSessionId))))
    const { counts, chats } = await readChats(cli, list, createChatMemory(), 1)
    assert.ok(asked.length < MAX_FAILED_CHAT_CALLS + CHAT_READ_CONCURRENCY, String(asked.length))
    assert.deepEqual([counts.failed, counts.left, counts.reason], [asked.length, 30 - asked.length, 'agent read: no answer'])
    assert.equal(chats.size, 30, 'every chat has a reason')
  })

  it('leave a memory of bounded size, without chats that are gone', async () => {
    const memory = createChatMemory()
    const { cli } = orca()
    for (let i = 0; i <= MAX_CHATS_KEPT; i += 20) await readChats(cli, Array.from({ length: 20 }, (_, k) => row(`c${i + k}`)), memory, 1)
    assert.equal(memory.known.size, MAX_CHATS_KEPT)
    assert.ok(!memory.known.has('c0'))
    pruneChats(memory, new Set(['c100']))
    assert.deepEqual([...memory.known.keys()], ['c100'])
  })
})

describe('the memory of the chats', () => {
  it('does not keep the whole messages alive with their ends', async () => {
    setFlagsFromString('--expose-gc')
    const collect = runInNewContext('gc') as () => void
    const used = (): number => (collect(), process.memoryUsage().heapUsed)
    const memory = createChatMemory()
    const long = (id: string): string => `${id} ${'The next file is read.\n'.repeat(8_000)}`
    const cli: CliRunner = async (args) => {
      const id = args[2].replace('orca_session_id:', '')
      return JSON.parse(JSON.stringify(conversation(id, long(id))))
    }
    const before = used()
    for (let i = 0; i < 4; i++) await readChats(cli, Array.from({ length: 30 }, (_, k) => row(`c${i}-${k}`, long(`c${i}-${k}`))), memory, 1)
    assert.equal(memory.known.size, 120)
    // The messages have 22 million characters together, the ends 240,000. Kept whole they take at least a byte
    // a character; half of that is far above what any engine's heap moves by on its own (Bun: about 6 MB).
    const whole = memory.known.size * long('c0-0').length
    const grown = used() - before
    assert.ok(grown < whole / 2, `${grown} bytes for ${memory.known.size} chats of ${whole} characters`)
  })
})

describe('the line on the tab', () => {
  const none = { read: 0, cached: 0, failed: 0, notProven: 0, left: 0 }
  it('says how many are known and why the others are held', () => {
    assert.equal(chatReadsText(none), '')
    assert.equal(chatReadsText({ ...none, read: 2, cached: 3 }), '5 read whole')
    const text = chatReadsText({ read: 1, cached: 0, failed: 2, notProven: 3, left: 4, reason: 'agent read: no answer' })
    assert.match(text, /^1 read whole; 3 held, .*; 2 held, .*\(agent read: no answer\); 4 left for a later pass$/)
  })
  it('has fixed words for every reason', () => {
    for (const [id, words] of Object.entries(CHAT_PROBLEMS)) assert.match(words, /^[A-Z'a-z ,]+$/, id)
  })
})
