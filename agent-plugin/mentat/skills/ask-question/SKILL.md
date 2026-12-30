---
name: ask-question
description: Put all open questions and pending decisions to the user up front where possible, each with full context, options, pros and cons, a recommendation and the reason for it, hold all work until every one is answered, then record the answers. Use when the user types /ask-question, when you hold several owner-only questions or decisions, or when asked to go through open questions, pending decisions, held tickets or blockers.
---

# Ask all questions up front, then work

Works in Claude Code, Codex CLI, Gemini CLI, Antigravity and Cursor CLI. Only the
question mechanism differs between them (step 4).

Arguments, if given, narrow the scope: a project name (`/ask-question research-eval`),
ticket ids (`/ask-question #473-#476`), or a topic.

## 1. Gather the open items

Collect every open question or decision in scope from:
- the current conversation (items you were told were waiting on the user);
- the project's own notes or backlog file, where its instructions name one;
- the issue tracker (tickets on hold or waiting for a decision);
- plans or handoff files that mark items as held for the user.

Before asking anything, list the items in one short line each, in the order you
will ask them.

## 2. Check the facts before asking (required)

Check every fact a question depends on against the live source: git state and
diffs, ticket status, file contents, costs, test results. A question built on a
stale or assumed fact produces a wrong decision.
- Never put a number you did not measure into a question. Label estimates as estimates.
- If an option's pros depend on something (for example "the PR adds X"), confirm it first.

## 3. Split into questions to ask now and questions that must wait

Ask every question you can up front. A question may wait only when its options or
its relevance depend on the answer to another question; name that dependency.
Within each group, order by what blocks other decisions first, then by cost or
risk, highest first.

**Delay work until all questions are answered.** While questions are open, do only
read-only checking (step 2). Do not start, continue, merge, deploy, delete or
publish anything that an open question could change. Work that no open question
can affect may continue, but say which work that is. Do not start a part of the
work on a guess about an unanswered question.

## 4. Ask the whole group in one turn

Use the structured question tool your agent has. Put every question of the
up-front group in one call if the tool takes several (Claude Code's
`AskUserQuestion` takes up to 4 per call: send further batches of up to 4 in
consecutive calls without doing work in between). If the tool takes one question
at a time, send them back to back and still do no work until the last is
answered.

| Agent | Tool |
|---|---|
| Claude Code | `AskUserQuestion` |
| Gemini CLI | `ask_user` |
| Codex CLI | `request_user_input` (if offered in this mode) |
| Cursor CLI | `AskQuestion` (if offered for this model) |
| Antigravity | its ask-user tool, if offered |

If no such tool is available (or it is auto-answered, as in headless runs), ask in
plain text in the same format, end your turn and wait for the reply. Never answer a
question yourself or assume a default. In an unattended session the question waits for the owner on purpose: keep doing only the work that no open question can affect, and do not answer it for them.

Each question must stand on its own, because the user may see only the question:
- **Heading:** "Decision N of M (ticket or plan id, topic)", counting questions that must wait too.
- **Context:** what the thing is, its current state, why it needs deciding now,
  and what it blocks.
- **Options:** 2 to 4. Put the recommended option first and end its label with
  "(Recommended)". Every option gets a Pro and a Con. The recommended one also
  gets "Recommended because ..." giving the deciding reason, not a restatement
  of the pros.
- Include a "not now" or "leave as is" option when deferring is a real choice.

Plain-text format when there is no tool (put all the up-front questions in one message, numbered):

```
Decision 2 of 4 (#474, improvement loop)
Context: ...
A. <option> (Recommended)
   Pro: ...  Con: ...
   Recommended because: ...
B. <option>
   Pro: ...  Con: ...
Reply with a letter per decision, or describe something else.
```

If you hold back dependent questions, list them at the end with the answer each one waits on.

## 5. After the answers

When all up-front answers are in, re-check the held-back questions and the facts
behind them, ask the ones still relevant (again as a group), and only then start
the work.

- If the answer is free text, follow what it actually says, including any change
  of scope.
- If acting on an answer shows its premise was wrong, stop, say so plainly, and
  ask that decision again with the correction. Do not carry out a choice made on
  wrong facts.
- Before anything destructive or hard to undo (deleting files or branches,
  spending money, publishing), confirm a copy exists or that the answer explicitly
  covers it.

## 6. Record each decision as it is made

Do not wait until the end, but a record that another open question could change waits for that answer: note such an answer in your own working notes at once, and write it to a ticket or any shared record only when no question still open can change it (at the latest, step 5's re-check). Record:
- comment the decision on its ticket and update the ticket's status;
- update the project note's backlog and any plan or handoff entry;
- update persistent memory if your agent has it.

If a tracker is unreachable, write the exact pending updates (comment text and
status change) into the project note so they can be posted later.

## 7. Report

Finish with one line per decision: what was chosen, and what was done or still
remains. List any facts in your questions that turned out to be wrong, and correct them.
