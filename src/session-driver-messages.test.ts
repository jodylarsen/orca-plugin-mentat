/** How the end of a message is read where a mistake would send one over an open question (docs/session-driver.md section 4.3). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { LAST_MESSAGE_MAX_CHARS } from './driver-facts'
import { decide, facts, failure, gates, git, pr, session, settings } from './session-driver-fixtures'
import { blockerReason, classifyLastMessage, offeredStep } from './session-driver-messages'
import { QUESTION_WINDOW_CHARS } from './session-driver-question'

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

const OPTIONS = Array.from({ length: 40 }, (_, i) => `${i + 1}. ${'Copy the table. Then check it. '.repeat(3)}`).join('\n')

/** Longer than what is read, so that the message is cut inside it. */
const LONG_LOG = 'step passed\n'.repeat(220)
const REPORT = Array.from({ length: 15 }, (_, i) => `File ${i} was changed. The old name is gone there, and the tests for it pass now as before.`).join('\n\n')

describe('a question that is not answered on the spot', () => {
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
    'a closing line of its own': 'Which name is right?\n\nPlease tell me the one to keep.',
    'your call': 'Which name is right?\n\nYour pick.',
    'the agent waits': 'Which name is right?\nI will wait for a word from you.',
    'the agent waits for a word': "Which name is right? I'll continue once you have picked one.",
    'a line in brackets': 'Which name is right?\n(The old one is used in two places.)',
    'two lines in brackets': 'Which name is right?\n(The old one is used in two places.\nThe new one in none.)',
    'brackets on the same line': 'Which name is right? (The old one is used in two places.)',
    'two questions': 'Which name is right? And what should the timeout be?',
    'two questions, options after the second': 'Why two names? They clashed.\nWhich one stays?\n- old\n- new',
    // The review of the first version of this rule.
    'a cut window that starts inside a code block': `\`\`\`\n${LONG_LOG}\`\`\`\n\nWhich of the two behaviours is right?`,
    'a cut window with a whole code block': `${LONG_LOG}\`\`\`\nnpm test\n\`\`\`\n\nWhich of the two behaviours is right?`,
    'an odd number of fences': 'The log:\n```\nstep passed\n\nWhich of the two behaviours is right?',
    'three fences': 'The log:\n```\nstep passed\n```\n\nWhich one is right?\n\n```\nold_name',
    'prose between two code blocks, the first with a title': '```ts title="a.ts"\nconst a = 1\n```\n\nWhich name is right?\n\n```\nold_name\n```',
    'prose between two code blocks with titles': '```ts title="a.ts"\nconst a = 1\n```\n\nWhich name is right?\n\n```ts title="b.ts"\nold_name\n```',
    'prose between two code blocks with a class': '``` {.python}\na = 1\n```\n\nWhich name is right?\n\n``` {.python}\nb = 1\n```',
    'prose between two code blocks, the first with line numbers': '```ts {1,3}\nconst a = 1\n```\n\nWhich name is right?\n\n```\nold_name\n```',
    'prose between two code blocks, the first with a class': '``` {.python}\na = 1\n```\n\nWhich name is right?\n\n~~~\nold_name\n~~~',
    'prose after a block that shows a fence': '````md\n```ts title="a.ts"\n````\n\nWhich name is right?\n\n```\nold_name\n```',
    'prose after a block with a fence that is indented as code': '```\n    ```\n```\n\nWhich name is right?\n\n```\nold_name\n```',
    'a fence that is not closed, with the question beside it': '~~~ Which name is right?',
    'code that opens and closes on one line': '```npm test``` passes now. Which name should the script have?',
    'code on a line of its own': '```npm test```\nWhich name should the script have?',
    'a recommendation of two sentences': 'Which approach do you prefer?\n1. Copy\n2. In place\n\nI recommend option 1. It is safer.',
    'a recommendation with a label': 'Which approach do you prefer?\n1. Copy\n2. In place\n\n**Recommendation:** option 1.',
    'a reply that is asked for': 'Which approach is right?\n1. Copy\n2. In place\n\nReply 1 or 2.',
    'a closing line and a report': 'Which one should we keep?\n\nLet me know. Nothing is changed yet.',
    'a full-width question mark': 'Rename it\uff1f',
    'a question without spaces after it': '\u8868\u3092\u524a\u9664\u3057\u307e\u3059\u304b\uff1f\u30c6\u30b9\u30c8\u306f\u6210\u529f\u3057\u307e\u3057\u305f\u3002',
    'an Arabic question mark': 'Rename it\u061f',
    'a curly closing quote': 'The label says \u201cWhich name?\u201d',
    'a guillemet': '\u00abRename it ?\u00bb',
    'an emoji': 'Rename it?\u{1f642}',
    'an emoji after a space': 'Rename it? \u{1f447}',
    'pick one': 'Pick one:\n- old\n- new',
    'options without a question': 'There are two names.\n\n**Options:**\n1. old\n   It is short.\n2. new\n\nLet me know.',
    'options with a recommendation': 'Options:\n1. old\n2. new\n\nI recommend the first. It is short.',
    // What comes after it says nothing about whether the owner has answered.
    'an offer, then a report in a new paragraph': 'Should I also update the docs?\n\nThe tests pass.',
    'an offer, then a report on the same line': 'Should I also update the docs? The tests pass.',
    'a long report after it': `Which name is right?\n\n${REPORT}`,
    'a plan after it': 'What should we do next? I will start on X.',
    'a question without such words, and nothing after it': 'Two names?',
    'a question without such words, and a report in a new paragraph': 'Two names?\n\nThe tests pass.',
    'the answer in a list': 'Why did it fail?\n- the path was wrong\n\nBoth tests pass now.',
    'the answer in a numbered list': 'What was wrong?\n1. The path\n2. The name\n\nBoth are fixed. Changed files:\n- a.ts\n- b.ts',
    'a choice after it': 'What timeout? 5 or 10 seconds.',
    'a line with options after it': 'What timeout? The values are:\n- 5\n- 10',
    'an act without a word for the owner': 'Delete the old table? It is unused.',
    'an act in a numbered list': 'Left to do:\n1) Delete the old table? It is unused.',
    'an act after a label': 'Cleanup: delete the old table? It is unused.',
    'the rest of a question that is cut': `Which of the names ${'is a very '.repeat(220)}good one? The tests pass.`.slice(-2_000),
    'a cut message of nothing but options': `Which one?\n${OPTIONS}`.slice(-LAST_MESSAGE_MAX_CHARS),
    'a cut message of options and a closing line': `Which one?\n${OPTIONS}\n\nLet me know.`.slice(-LAST_MESSAGE_MAX_CHARS),
    'a cut message of options with second lines': `Which one?\n${OPTIONS.replaceAll('. Then', '.\n   Then')}\n\nI recommend the first.`.slice(-LAST_MESSAGE_MAX_CHARS),
    'a cut message that starts in the second lines of an option': `Which one?\n1. Copy\n${'   It is copied one by one and checked.\n'.repeat(60)}2. In place`.slice(-LAST_MESSAGE_MAX_CHARS),
    'a cut message of a list longer than what is read': `${LONG_OPTIONS}\n${LONG_OPTIONS}`,
    'a cut message whose only paragraph before the list is the one it is cut in': `${'The tables are copied one by one and checked. '.repeat(60)}\n\n${LONG_OPTIONS}`,
    'a dash right after the mark': 'Drop the column?\u2014nothing reads it.',
    'a wh-question with a dash right after the mark, for the owner': 'Which column goes?\u2013nothing reads the old one.',
    'two hyphens right after the mark': 'Drop the column?--nothing reads it.',
    'inline code before the mark': 'Drop the column `a?b`?',
    'a question between two code spans': 'The names are `old?` now. Rename to `new`? The tests pass.',
    'a line with a backtick that is not closed': 'It`s in `old_name`. Rename it? The word `new` is free.',
    'a cut line that starts inside a code span': `${'x'.repeat(2_000)}old\` is taken. Drop the column? Use \`new\` and \``,
    'please choose': 'There are two names.\n\nPlease choose:\n- old\n- new',
    'pick after a sentence': 'There are two names. Pick a name:\n- old\n- new',
    'a list to choose from after a number': '2. Decide on the name:\n   - old\n   - new',
    'your options': '**Your options:**\n- old\n- new',
    'the options are': 'The options are:\n- old\n- new',
    'here are the options': 'Here are the two options:\n- old\n- new',
    'I see two options': 'The name is taken. I see two options:\n- old\n- new',
    'there are two options': 'There are two options:\n- old\n- new',
    'there are ways': 'There are two possible ways to do it:\n- old\n- new',
    'we have choices': 'We have two choices:\n- old\n- new',
    'you have an alternative': 'You have one alternative:\n- old',
    'here are the approaches': 'Here are the approaches I looked at:\n- old\n- new',
    'choose after a clause': 'Before I continue, choose one:\n- old\n- new',
    'please pick after a clause': 'To go on, please pick a name:\n- old\n- new',
    'which you prefer, far from the end': `Tell me which you prefer:\n${LONG_OPTIONS}`,
    'choices': 'Choices:\n- old\n- new',
    'which one, with a colon': 'I do not know which one is right:\n- old\n- new',
    'which option, with a colon': `Tell me which option to take:\n${LONG_OPTIONS}`,
    'a mark before a colon in a question for the owner': 'Which column goes?: the old one is unused.',
    'a mark before a colon at the end': 'Drop the column?:\n- old\n- new',
    'two marks at the end': 'Drop the column?? The old one is unused.',
    'two marks with a space before them': 'Drop the column ?? The old one is unused.',
    'a mark before a colon after a sentence': 'Delete the legacy table?: nothing reads it.',
    'two marks in a sentence': 'Drop it ?? nothing reads it.',
    'a mark before a colon and a type in a question for the owner': 'Which type goes?: string is unused.',
    'one of the new names': 'Choose one of the new names:\n- old\n- new',
    'a conditional in prose': 'It is now x ? y : z in the code.',
    'a heading that asks the owner': '## Which name do you prefer?\n- old\n- new',
    'a heading with nothing after it': 'The change is in.\n\n## Two names?',
    'a heading with only a closing line after it': '## Two names?\n\nLet me know.',
    // Only a wh-question can be answered on the spot.
    'a bare verb with a hyphen': 'Force-push the branch? The remote has two commits I did not make.',
    'a yes/no question': 'Is that fine? I have left it as is for now.',
    'a yes/no question about a target': 'Is the staging database the right target? I have not touched it yet.',
    'a yes/no question with a proposal after it': 'Is the legacy column still needed? I would drop it.',
    'yes or no': 'Yes or no? The branch is ready.',
    'an abbreviation': 'LGTM? The branch is ready.',
    'a fragment': 'Want it merged? The branch is ready.',
    'a heading over the options it asks about': '## Copy or move?\n- copy: an hour\n- move: a lock',
    'a bold line over the options it asks about': '**Two names or one?**\n- two\n- one',
    'a heading that is no wh-question': '## Two names?\n\nThe old one is short.',
    'a wh-question with a choice in it': 'When does it run, now or later? Nothing is started.',
    'a choice without a word for the owner': 'What timeout, 5 or 10? The test uses 5.',
    'a proposal that begins like a wh-question': 'Why not drop the table? Nothing reads it.',
    'another proposal': 'How about a new name? The old one is taken.',
    'a wh-word later on': 'The build is red, but why? The log is empty.',
    // A wh-question that asks for a decision.
    'a decision under a bold line, with options and a recommendation': '**How to handle the duplicates?**\n1. Skip them\n2. Merge them\n\nI recommend 2. Let me know.',
    'what we do': 'What do we do with the old rows? I have left them in place.',
    'how we want it': 'How do we want to handle duplicates? Skipping them is simplest.',
    'how to': 'How to handle the duplicates? Skipping them is simplest.',
    'what to': 'What to do with the old rows? They are still there.',
    'where to': '## Where to put the log?\n- the state folder',
    'who to': 'Who to ask about the token? It is not in the vault.',
    'what we need': 'What we need to know first: when can we drop the table? It is empty.',
    'what is best for us': 'What is best for us? The table is empty.',
    'a recommendation under a heading': '## What happens to duplicates?\n- skipped\n- merged\n\nMy recommendation: the first.',
    'a recommendation in a later paragraph': 'What happens to duplicates? They are kept today.\n\nThe tests pass.\n\nI\u2019d go with skipping them.',
    'a recommendation on the same line': 'What happens to duplicates? They are kept today. I lean to skipping them.',
    'a closing request in a later paragraph': 'What happens to duplicates? They are kept today.\n\nLet me know.',
    'a call for the owner at the end': `## What happens to duplicates?\n\nThey are kept today. Up to you, though.\n\n${REPORT}`,
    'a recommendation after a heading for each option': '## What happens to duplicates?\n\n### Option A\nSkip them.\n\n### Option B\nMerge them.',
    'numbered options under a heading': '## What happens to duplicates?\n1. Skip them\n2. Merge them',
    'lettered options under a heading': '**What happens to duplicates?**\na) Skip them\nb) Merge them',
    'capital letters under a heading': '## What happens to duplicates?\nA. Skip them\nB. Merge them',
    'named options in bullets under a heading': '## What happens to duplicates?\n- **Option A**: skip them\n- **Option B**: merge them',
    'a question as the last option': 'I see two ways.\n- Copy it\n- Or change it in place?'
  }
  for (const [name, text] of Object.entries(questions)) it(`stays with the owner: ${name}`, () => staysWithOwner(text))

  it('reads as much as the driver keeps of a message', () => assert.equal(QUESTION_WINDOW_CHARS, LAST_MESSAGE_MAX_CHARS))

  const reports: Record<string, string> = {
    'on the same line': 'Why did it fail? The path was wrong. Fixed.',
    'on the next line': 'Why did it fail?\nThe path was wrong.\nFixed.',
    'with an answer that uses no word for the owner': 'How fast is it? It takes 3 ms.',
    'with a word for all of us in it': 'What did we miss? The path was wrong.',
    'with a recommendation in another section': '## What changed?\n- a.ts\n\n## Next\n\nI recommend a review of the log format.',
    'with a recommendation before it': 'I suggest nothing more here. Why did it fail? The path was wrong.',
    'with a closing courtesy': 'Why did it fail? The path was wrong.\n\nLet me know if you have any questions.',
    'with a section after it that has a number': '## 1. What changed?\n- a.ts\n\n## 2. Tests\n- all pass',
    'with numbers in another section': '## What changed?\n- a.ts\n\n## Steps\n1. Build\n2. Test',
    'after two questions': 'Why now? Why here? The path was wrong.',
    'with a label': 'Question: why did it fail? The path was wrong.',
    'with a bold label': '**Question:** Why did it fail? The path was wrong.',
    'in a numbered item': '1. Where was it? In the old file.',
    'under a numbered heading': '## 2. How it was fixed, and who found it?\n\nThe path was wrong.',
    'with a short form': "What's left? Nothing.",
    'under a heading': '## What changed?\n- a.ts\n- b.ts',
    'under a bold line': 'The change is in.\n\n**What changed?**\n\nThe path.',
    'in a cut message that ends in a file list': `${'The tables are copied one by one and checked. '.repeat(60)}\n\nThe tests pass.\n\n${LONG_OPTIONS}`,
    'in a cut message that starts in a paragraph of several lines': `${'The tables are copied one by one and checked.\n'.repeat(60)}${LONG_OPTIONS}`,
    'in a cut message with a paragraph after its list': `${LONG_OPTIONS}\n${LONG_OPTIONS}\n\nThe tests pass.`,
    'with a web address': 'The page is https://forge.example/pulls?state=open now.',
    'after a code block with a question': 'The prompt text is now:\n```\nWhich one do you prefer?\n```\nThe tests pass.',
    'in inline code': 'The lookup is changed.\n- The lookup now uses `WHERE id = ?`',
    'in inline code that is a whole item': 'New tests:\n- `it(\'is it ok?\')`\n- ``it(`is it ok?`)``',
    'in inline code with a sentence after it': 'It runs `is it ok? yes` now. The tests pass.',
    'new options that were added': 'Added two new config options:\n- driverMode\n- driverNudgeMerge',
    'a summary of decisions': 'Summary of decisions:\n- old stays',
    'verbs in a list of what was done': 'Fixed join, select and where:\n- a.ts\n- b.ts',
    'things there are': 'There are three new files:\n- a.ts\n- b.ts\n- c.ts',
    'an optional member': 'The type foo?: string was added.',
    'an optional member in brackets': 'The type { foo?: string } was added.',
    'an optional member without a space': 'The type foo?:string was added.',
    'optional access': 'It reads a?.b now.',
    'an optional call': 'It calls done?.(x) now.',
    'an optional member of a type with a name': 'The field foo?: FooOptions was added.',
    'an optional member that is a list': 'The field foo?: [] was added.',
    'a fallback': 'It reads a ?? b now.',
    'a fallback with names': 'It reads input.mode ?? defaultMode now.',
    'a fallback with a literal': "The value is mode ?? 'act' now. It was mode ?? null.",
    'new options there are': 'Here are the new CLI options:\n- --mode\n- --quiet',
    'options that are supported': 'There are three supported options:\n- a\n- b\n- c',
    'ways to run it': 'There are two ways to run it:\n- npm test\n- npm run check',
    'ways to check it': 'Here are two ways to verify the fix:\n- a\n- b',
    'a mark before a bracket and a letter': 'The pattern (ab?)c was added.',
    'a mark inside a word': 'The pattern colou?r was added.',
    'options that were removed': 'The change is in. These options were removed:\n- a\n- b',
    'a decision that was recorded': 'The decision is recorded:\n- old stays',
    'files that were selected': 'I picked the files that changed:\n- a.ts\n- b.ts',
    'an answered wh-question with a dash right after the mark': 'Why did it fail?\u2014the path was wrong.',
    'after a code block with a title': 'The prompt text is now:\n```ts title="a.ts"\n// Which one do you prefer?\n```\nThe tests pass.',
    'after a code block indented by three spaces': 'The prompt text is now:\n   ~~~ text {1,3}\nWhich one do you prefer?\n   ~~~~\nThe tests pass.',
    'a code block with a question at the end': 'The query is now:\n```\nselect * from a where id = ?\n```',
    'a closing line without a question': 'The change is in.\n- a.ts\n- b.ts\n\nLet me know how it goes.',
    'one long paragraph': `${'The tables are copied one by one and checked. '.repeat(60)}Let me know if you have questions.`,
    'a long report with a list in it': `${'The tables are copied one by one and checked. '.repeat(60)}\n\nThe change is in. Files:\n- a.ts\n- b.ts`,
    'a long list without a question': `The change is in.\n${LONG_OPTIONS}`
  }
  for (const [name, text] of Object.entries(reports)) {
    it(`is none when it is answered, or none is there: ${name}`, () => {
      assert.equal(classifyLastMessage(text), 'none')
      assert.equal(dirty(text, true).actions[0]?.kind, 'nudge')
    })
  }

  it('answers an offer beside inline code with a question mark in it', () => {
    assert.equal(dirty('Added `it("is it ok?")`.\nShall I commit?', true).actions[0]?.kind, 'nudge')
    assert.equal(dirty('Added a lookup with `id = ?`\n\nShall I commit?', true).actions[0]?.kind, 'nudge')
  })

  it('takes no longer than the length of the message', () => {
    for (const part of ['? ', '\n', '- ', '(', '1. a\n', '*_`', '?)', '```\n', 'a) ', '. ', ' ', '| ', '??x', '?!', 'e.g. ', '# a?\n', '**a?**\n', 'pick:\n', 'why? ', '`', '` ', '`` `', '?-', 'a: ', 'pick a. ', 'why? a\n\n', 'BLOCKED:\n', 'BLOCKED: none\n', '* ', '?: x ', 'a ?? b ', 'before a, ', 'there are ', 'I wait ', 'waiting for the ', 'until ', 'tell me ', '# why?\n\n1. a\n\n']) {
      const started = process.hrtime.bigint()
      classifyLastMessage(part.repeat(200_000))
      offeredStep(`${part.repeat(200_000)}Shall I commit?`)
      const ms = Number(process.hrtime.bigint() - started) / 1e6
      assert.ok(ms < 250, `${JSON.stringify(part)}: ${ms} ms`)
    }
  })
})

describe('the line BLOCKED: that every message asks for', () => {
  const MERGED = facts({ pr: { ...pr(), merged: true, closed: true } })
  const blocked = (text: string) => {
    for (const base of [facts({ git: git({ dirty: 1 }) }), MERGED]) {
      const { state, rule, reason, actions } = decide({ facts: { ...base, session: session({ lastMessage: text.slice(-LAST_MESSAGE_MAX_CHARS) }) } }).decision
      assert.deepEqual([state, rule, actions.map((a) => a.kind)], ['blocked', 'agent-blocked', ['escalate']])
      assert.match(reason, /waiting for the owner: which strategy/)
    }
  }
  const LINE = 'waiting for the owner: which strategy is right?'
  const replies: Record<string, string> = {
    'with long options after it': `BLOCKED: ${LINE}\n${LONG_OPTIONS}`,
    'in bold, with long options after it': `I did not do the step.\n\n**BLOCKED:** ${LINE}\n\n${LONG_OPTIONS}`,
    'with the reason on the next line': `BLOCKED:\n${LINE}`,
    'in bold, with the reason after an empty line': `**BLOCKED:**\n\n${LINE}\n${LONG_OPTIONS}`,
    'with the reason after a rule': `**BLOCKED:**\n\n---\n\n${LINE}`,
    'with line ends of another system': `BLOCKED:\r\n\r\n${LINE}\r\n`,
    'near the end of a cut message': `${LONG_LOG}\n\nBLOCKED: ${LINE}`,
    'below a fence that is not closed': `\`\`\`\nstep passed\n\nBLOCKED: ${LINE}\n${LONG_OPTIONS}`
  }
  for (const [name, text] of Object.entries(replies)) it(`is found ${name}`, () => blocked(text))

  it('is quoted from the line its reason is on, and cut', () => {
    const reason = blockerReason(`**BLOCKED:**\n${LINE} ${'x'.repeat(300)}`)
    assert.ok(reason.startsWith(`The agent reports a blocker: "${LINE}`) && reason.length < 220, reason)
  })

  it('is not found where nothing is blocked', () => {
    const FENCED = `\`\`\`\nBLOCKED: the reason\n\`\`\`\n${REPORT.slice(0, 900)}`
    const texts = ['It is not blocked on anything.', 'BLOCKED: none', 'BLOCKED:\nnone', 'BLOCKED:', 'The answer is `BLOCKED: reason` then.', '`BLOCKED:`\nThis is the form.', '```\nBLOCKED:\n```\nThis is the form.', FENCED, `\`BLOCKED: reason\` is the form.\n${REPORT.slice(0, 900)}`]
    const EXAMPLE = '```\nBLOCKED: the reason\n```\n'
    texts.push(
      // The next line says nothing, with a list marker or emphasis around it.
      ...['- None', '* **None**', '1. n/a', '_Nothing._', '-', '- -', '\u2014', '- nothing is blocked'].map((none) => `All done.\n\n**Blocked:**\n${none}\n\nThe tests pass.`),
      'BLOCKED: - none',
      'BLOCKED: -',
      // Far from the end of a cut message it is an example or a line of a log.
      `${LONG_LOG}${EXAMPLE}${REPORT.slice(0, 900)}`,
      `${LONG_LOG}BLOCKED: port in use\n${REPORT.slice(0, 900)}`,
      // Another fence that is not closed does not make the example a reply.
      `${EXAMPLE}${REPORT.slice(0, 900)}\n\`\`\`\nstep passed`
    )
    for (const text of texts) for (const onlyBlockedLine of [true, false]) assert.equal(classifyLastMessage(text, { onlyBlockedLine }), 'none', text)
  })
})

describe('a wait for the owner without a question mark', () => {
  const waits = [
    "I'll hold off until you confirm.",
    'I\u2019ll stop here until you have decided.',
    'Nothing is merged until you say so.',
    'Waiting for the go-ahead before I push.',
    "I'll wait for your OK.",
    'I wait for the final approval.',
    'Holding off on the merge until the schema is settled.',
    "I'm holding off for now until the review is in.",
    'Tell me which database to use before I run the migration.',
    'Let me know which option you prefer.',
    'Let me know whether the old table can go.',
    'Tell me what you want to keep.',
    'Let me know how you see it.',
    'I need a decision on the schema.',
    'I need your input on the name.',
    'I still need an answer on the schema.',
    // The noun with "the", "your" or nothing before it.
    'Waiting for approval before I merge.',
    'Awaiting confirmation before I push.',
    'Waiting on review.',
    'Awaiting your feedback.',
    'I am now waiting for further instructions.',
    'The PR is open, awaiting sign-off.',
    '- Status: waiting for guidance.',
    "I'll wait for your review before merging.",
    "I'll wait for you to confirm.",
    'Waiting for you to pick a name.',
    'Let me know how to proceed.',
    'Tell me what to do next.',
    'Please tell me where to put it.',
    'Let me know if I should push.',
    'Let me know whether I should push.',
    'Let me know if you want a shorter version.',
    "Let me know if you'd like another name.",
    "Let me know and I'll merge it.",
    'Just let me know and I will merge it.',
    'Let me know your preference.',
    'Tell me your decision.',
    'The PR is ready. Your call.',
    'Up to you.',
    'I would merge it \u2014 your call.',
    'Ready to merge when you are.',
    "I'd like your approval before merging.",
    'I would like your sign-off.',
    'PR #12 is open and waiting for the approval.',
    'PR #12 stays a draft until you approve.',
    "I'll hold off until CI is done and you confirm."
  ]
  for (const text of waits) {
    it(`holds: ${JSON.stringify(text)}`, () => {
      assert.equal(classifyLastMessage(`The change is in. ${text}`), 'waiting-owner')
      assert.deepEqual([dirty(text, true).rule, dirty(text, true).actions], ['asked-owner', []])
    })
  }

  for (const text of ['I can open a PR if you like.', 'I can push it if you want.', 'I could rename it if you prefer.', 'I can split it if you wish.']) {
    it(`is an offer that stays with the owner: ${JSON.stringify(text)}`, () => staysWithOwner(`The change is in. ${text}`))
  }

  const others = [
    // Reports about code and machines: neither the agent nor the owner is who waits.
    'The test helper can now wait for the reply.',
    'Requests wait for the lock.',
    'The job holds off retries until the timer fires.',
    'The CLI lets you pick a profile until you confirm.',
    'The dialog stays open until you confirm.',
    'It polls in a loop, waiting for the reply.',
    'The server is waiting for input at startup.',
    '- Wait for the reply before the next request',
    "I'll hold off until CI is done.",
    'Holding off until the build is green.',
    "I'll hold off until all checks pass.",
    "I'll hold off until the deploy job ends.",
    "I'm waiting for the review run to end.",
    "I'll wait for the review to finish.",
    'The log would tell me which test failed.',
    'PR #12 is open and awaiting review.',
    'Let me know if you have any feedback.',
    'Let me know if you have concerns.',
    'The script can push it if you set the flag.',
    'The page is ready when the data is.',
    'Let me know if you have questions.',
    "I'll wait for CI.",
    'Waiting for the build.',
    "PR #12 is open; I'll wait for the checks.",
    'Once you merge, the job runs nightly.',
    'The job waits until the lock is free.',
    'I need a new index for this, so I added one.',
    'Let me know how it goes.'
  ]
  for (const text of others) it(`holds nothing: ${JSON.stringify(text)}`, () => assert.equal(classifyLastMessage(text), 'none'))

  it('leaves an offer an offer', () => {
    assert.deepEqual(dirty('Should I commit? Let me know if I should drop the table too.', true).actions, [], 'that is more than the offer')
    assert.equal(dirty('Should I commit? Let me know if so.', true).actions[0]?.kind, 'nudge')
    assert.equal(dirty('Let me know if you want me to commit.', true).actions[0]?.kind, 'nudge')
    assert.equal(dirty("Let me know whether you'd like me to commit.", true).actions[0]?.kind, 'nudge')
    assert.equal(dirty('Let me know whether you want me to commit.', true).actions[0]?.kind, 'nudge')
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
