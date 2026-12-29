/** How the end of a message is read where a mistake would send one over an open question (docs/session-driver.md section 4.3). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LAST_MESSAGE_MAX_CHARS } from './driver-facts'
import { decide, facts, failure, gates, git, session, settings } from './session-driver-fixtures'
import { QUESTION_WINDOW_CHARS, classifyLastMessage, offeredStep } from './session-driver-messages'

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
      offeredStep(`${part.repeat(200_000)}Shall I commit?`)
      const ms = Number(process.hrtime.bigint() - started) / 1e6
      assert.ok(ms < 250, `${JSON.stringify(part)}: ${ms} ms`)
    }
  })
})

describe('an offer that is more than the step that is due', () => {
  const risky = [
    'Should I delete the old database snapshots before I commit?',
    'Should I commit with the failing test removed?',
    'Should I commit before the migration has run?',
    'Should I commit after I delete the snapshots?',
    'Should I commit without the failing test?',
    'Should I commit including the generated files?',
    'Should I commit by rewriting the history?',
    'Should I commit using the old key?',
    'Should I commit so that the table can be dropped?',
    'Should I commit if the tests fail?',
    'Should I commit unless you object?',
    'Should I commit, dropping the old table?',
    'Should I commit, the snapshots are gone then?',
    'Should I commit (with the failing test removed)?',
    'Should I commit; the old table is dropped?',
    'Should I commit & delete the table?',
    'Should I commit the snapshots?',
    'Should I commit all of it to main?',
    'Should I not commit?',
    'Should I also commit?',
    'Should I squash and commit?',
    'With the failing test removed, should I commit?',
    'With the failing test removed\nshould I commit?',
    'Should I commit\nwith the failing test removed?',
    'Should I commit\nand drop the old table',
    "If you'd like, I can commit and drop the table.",
    "Say the word and I'll commit with the test removed.",
    'Happy to commit the snapshots if you want.',
    // What follows the offer belongs to it, unless it only says how the checks stand.
    'Should I commit? That drops the failing test.',
    'Should I commit? (This drops the failing test.)',
    'Should I commit? Let me know if I should drop the table too.',
    'Should I commit the changes?\n1. As one commit\n2. As three commits'
  ]
  for (const text of risky) it(`stays with the owner: ${JSON.stringify(text)}`, () => staysWithOwner(text))

  it('stays with the owner when an earlier question is open', () =>
    staysWithOwner(`Which strategy do you prefer?\n${LONG_OPTIONS}\n\nShould I commit?`))

  const plain = [
    'Shall I commit?',
    'Should I commit it now?',
    'The tests pass.\n\nWould you like me to go ahead and commit these changes?',
    '- a.ts\n- b.ts\nShould I commit the changes?',
    "Say the word and I'll commit.",
    'Want me to commit? (CI is green, all tests pass.)',
    'Should I commit this? Let me know.',
    '**Shall I please commit?**'
  ]
  for (const text of plain) {
    it(`is answered: ${JSON.stringify(text)}`, () => {
      const { rule, actions } = dirty(text, true)
      assert.deepEqual([rule, actions[0]?.kind], ['commit', 'nudge'])
      assert.equal(dirty(text, false).rule, 'asked-owner')
    })
  }

  it('keeps an offer that names a gate or a file with the owner while a gate has failed', () => {
    const failed = (lastMessage: string) => decide({ facts: facts({ gates: gates({ failing: [failure] }), session: session({ lastMessage }) }) }).decision
    for (const text of ['Should I update the golden snapshots to fix the tests?', 'Should I fix the tests by updating the snapshots?', 'Shall I fix the snapshot tests?']) {
      assert.deepEqual([failed(text).state, failed(text).actions], ['needs_owner', []], text)
    }
    assert.equal(failed('Shall I fix the failing tests?').rule, 'fix-gates')
  })

  it('reads no more into the object of a step', () => {
    for (const text of ['Should I merge #8?', 'Should I merge PR #7 and #8?', 'Should I merge the old dump into my branch?', 'Should I rebase on the experiment?', 'Should I run the destructive tests?', 'Should I push the tags?', 'Should I fix the lint and the tests?']) {
      assert.equal(offeredStep(text), null, text)
    }
    assert.deepEqual(offeredStep('Shall I push the branch?')?.rules, ['push'])
    assert.deepEqual(offeredStep('Shall I merge pull request 7 now?'), { rules: ['merge'], prs: [7] })
  })
})
