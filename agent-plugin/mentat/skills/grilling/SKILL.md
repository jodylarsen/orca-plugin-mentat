---
name: grilling
description: "Grill your own plan, decision or design relentlessly before acting on it: put every question a hard reviewer would ask to the plan and answer each from evidence. Use before starting non-trivial work, when a plan has untested assumptions, when two approaches look equally good, or on any \"grill\" or \"stress-test this\" request."
---

Interview your own plan relentlessly until nothing in it is assumed. Nobody is there to answer: you ask, and you answer from evidence. Map the plan as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the questions you can answer _now_ without guessing at answers you do not have yet. Write out the whole frontier in one round, then answer it. A question whose answer depends on another question still open in this round belongs to a _later_ round.

Record a round like so, in the plan file or the spec:

```
❓ **Q1** - **<question title>**: <question body, with the options where it is a choice>

🔎 <evidence: the file and line, test, doc, issue or command output that bears on it>

➡️ <answer> (fact | decision: <reason> | owner question)
```

Every answer is one of three kinds:

- **Fact.** It was looked up: code, tests, docs, the issue, git history, a command you ran. Quote the evidence. When a fact needs digging, dispatch a sub-agent with a fresh context window to find it. An answer with no evidence is not a fact, it is an assumption: keep looking.
- **Decision.** It is a choice, and yours to make. Decide by reversibility, the smallest change that meets the completion criteria, and the repo's existing conventions. Record the decision and its reason where the work is recorded: a `## Decisions` section of the spec, the PR body, or a comment on the issue.
- **Owner question.** Only when the choice is the owner's alone: something irreversible or destructive, spending money, credentials or access, or a change of scope. Ask it once, with options and a recommendation, the way this session's instructions give for asking the owner. Mark the branches that hang off it as waiting and keep working every other branch.

Each round reshapes the tree: settled answers push the frontier outward and unblock the questions that depended on them. Recompute the frontier and run the next round.

The session is done when the frontier is empty: every branch visited, every fact backed by quoted evidence, every choice recorded as a decision or sent as an owner question, nothing left silently assumed. The check is the record itself: no question in it without an answer of one of the three kinds. Then act on the plan at once; do not wait for anyone to confirm it.
