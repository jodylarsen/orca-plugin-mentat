/** How the end of a message is read where a mistake would send one over an open question (docs/session-driver.md section 4.3). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LAST_MESSAGE_MAX_CHARS } from './driver-facts'
import { decide, facts, git, session, settings } from './session-driver-fixtures'
import { QUESTION_WINDOW_CHARS, classifyLastMessage } from './session-driver-messages'

const dirty = (lastMessage: string, answerNextStep: boolean) =>
  decide({ facts: facts({ git: git({ dirty: 1 }), session: session({ lastMessage }) }), settings: settings({ answerNextStep }) }).decision

/** With uncommitted changes the commit message is due: nothing but the question keeps it back. */
function staysWithOwner(text: string): void {
  assert.equal(classifyLastMessage(text), 'question')
  for (const answers of [true, false]) {
    const { state, rule, actions } = dirty(text, answers)
    assert.deepEqual([state, rule, actions], ['needs_owner', 'asked-owner', []], `driverAnswerNextStep ${answers}`)
  }
}

const LONG_OPTIONS = Array.from({ length: 8 }, (_, i) => `${i + 1}. Strategy ${i + 1}: ${'the tables are copied one by one and checked. '.repeat(3)}`).join('\n')

describe('a question with only its options or a closing line after it', () => {
  const questions: Record<string, string> = {
    'numbered options': 'The table is large.\n\nWhich migration strategy do you prefer?\n1. Copy the table.\n2. Change it in place.',
    'numbered options with brackets': 'Which one?\n\n1) Copy it\n2) Change it',
    'lettered options': 'Which one do you prefer?\n\na) Copy the table.\nb) Change it in place.',
    'capital letters': 'Which one do you prefer?\n\n(A) Copy the table.\n(B) Change it in place.',
    'bulleted options': 'Which one?\n- the old name\n- the new name',
    'other bullets': 'Which one?\n\u2022 the old name\n* the new name',
    'named options': 'Which way should it go?\n\n**Option A:** copy the table.\n**Option B:** change it in place.',
    'named options in paragraphs': 'Which way should it go?\n\n### Option 1: copy\n\nThe table is copied. That takes an hour.\n\n### Option 2: in place\n- no copy',
    'indented second lines': 'Which one?\n1. Copy the table.\n   This takes an hour.\n\n   It needs space.\n2. Change it in place.\n   This takes a lock.',
    'second lines that are not indented': 'Which one?\n1. Copy the table.\nThis takes an hour.\n2. Change it in place.\nThis takes a lock.',
    'a line that names the options': 'Which one do you prefer?\n\nThe options are:\n- copy\n- in place',
    'options in a table': 'Which one?\n\n| Way | Time |\n|---|---|\n| copy | an hour |',
    'options on the same line': 'Which one? (a) Copy the table. (b) Change it in place.',
    'options in a code block': 'Which of these names?\n```\nold_name\nnew_name\n```',
    'more options than the short tail holds': `Which migration strategy do you prefer?\n${LONG_OPTIONS}`,
    'options, then a closing line': 'Which one?\n1. Copy\n2. In place\n\nLet me know.',
    'options, then a recommendation': 'Which one?\n1. Copy\n2. In place\n\nI recommend the first.',
    'a closing line': 'Which name is right? Let me know.',
    'a closing line of its own': 'Which name is right?\n\nPlease let me know which one to keep.',
    'your call': 'Which name is right?\n\nYour call.',
    'the agent waits': 'Which name is right?\nI will wait for your answer.',
    'the agent waits for a word': "Which name is right? I'll continue once you have picked one.",
    'a line in brackets': 'Which name is right?\n(The old one is used in two places.)',
    'two lines in brackets': 'Which name is right?\n(The old one is used in two places.\nThe new one in none.)',
    'brackets on the same line': 'Which name is right? (The old one is used in two places.)',
    'two questions': 'Which name is right? And what should the timeout be?',
    'two questions, options after the second': 'Why two names? They clashed.\nWhich one stays?\n- old\n- new',
    'a question as the last option': 'I see two ways.\n- Copy it\n- Or change it in place?'
  }
  for (const [name, text] of Object.entries(questions)) it(`stays with the owner: ${name}`, () => staysWithOwner(text))

  it('stays with the owner when the message is cut inside the options', () => {
    const list = Array.from({ length: 40 }, (_, i) => `${i + 1}. ${'Copy the table, then check it. '.repeat(3)}`).join('\n')
    staysWithOwner(`Which one?\n${list}`.slice(-LAST_MESSAGE_MAX_CHARS))
  })

  it('reads as much as the driver keeps of a message', () => assert.equal(QUESTION_WINDOW_CHARS, LAST_MESSAGE_MAX_CHARS))

  const reports: Record<string, string> = {
    'on the same line': 'Why did it fail? The path was wrong. Fixed.',
    'on the next line': 'Why did it fail?\nThe path was wrong.\nFixed.',
    'after a list': 'Why did it fail?\n- the path was wrong\n\nBoth tests pass now.',
    'after a list, with another list': 'What was wrong?\n1. The path\n2. The name\n\nBoth are fixed. Changed files:\n- a.ts\n- b.ts',
    'after a code block with a question': 'The prompt text is now:\n```\nWhich one do you prefer?\n```\nThe tests pass.',
    'a code block with a question at the end': 'The query is now:\n```\nselect * from a where id = ?\n```',
    'a closing line without a question': 'The change is in.\n- a.ts\n- b.ts\n\nLet me know how it goes.',
    'one long paragraph': `${'The tables are copied one by one and checked. '.repeat(60)}Let me know if you have questions.`,
    'a long report with a list in it': `${'The tables are copied one by one and checked. '.repeat(60)}\n\nThe change is in. Files:\n- a.ts\n- b.ts`,
    'a long list without a question': `The change is in.\n${LONG_OPTIONS}`
  }
  for (const [name, text] of Object.entries(reports)) {
    it(`is none when a report follows: ${name}`, () => {
      assert.equal(classifyLastMessage(text), 'none')
      assert.equal(dirty(text, true).actions[0]?.kind, 'nudge')
    })
  }

  it('takes no longer than the length of the message', () => {
    for (const part of ['? ', '\n', '- ', '(', '1. a\n', '*_`', '?)', '```\n', 'a) ', '. ', ' ', '| ']) {
      const started = process.hrtime.bigint()
      classifyLastMessage(part.repeat(200_000))
      const ms = Number(process.hrtime.bigint() - started) / 1e6
      assert.ok(ms < 250, `${JSON.stringify(part)}: ${ms} ms`)
    }
  })
})
