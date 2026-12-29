---
name: prototype
description: "Build a throwaway prototype to answer a design question about logic, state or data shape, and drive it yourself to get the answer. Use when a state model, state machine or data model looks right on paper but is unproven, when two designs cannot be told apart by reading, or before committing to an interface."
---

# Prototype

A prototype is **throwaway code that answers a question**. The question decides the shape. You build it, you drive it, and you record the answer; nobody is waiting to click through it.

This skill covers questions about **business logic, state transitions and data shape**. A question that only a person's eye can settle ("which of these layouts looks better") is not answered by a prototype you run yourself: follow the project's existing UI conventions, and record that choice as a decision.

## Process

1. **State the question and the completion criteria.** One paragraph at the top of the prototype: the state model, the question, and the scenarios whose outcome answers it (the happy path, a tricky edge case, an attempt at something that should be illegal). For each scenario write what a "yes" and a "no" would look like before you run it.
2. **Isolate the logic in a portable module**, small and pure, that could be lifted into the real codebase later. Pick the shape that fits the question, not the one that is easiest to wire up:
   - **A pure reducer**, `(state, action) => state`, when actions are discrete events and state is a single value.
   - **A state machine** with explicit states and transitions, when "which actions are legal right now" is part of the question.
   - **A small set of pure functions** over a plain data type, when there is no current state, just transformations.
3. **Drive it with a script.** One command runs every scenario in order from a known initial state and prints the full relevant state after every action, so each change is visible in the output.
4. **Read the output against step 1** and write the verdict: the answer to the question and the output that shows it. A surprise ("that should not be possible") is a bug in the _idea_, which is the point: change the model and run it again.

## Rules

1. **Throwaway from day one, and clearly marked as such.** Put it next to the module it is for, named so a casual reader can see it is a prototype, not production.
2. **Trivial to run.** One command, no setup.
3. **No persistence by default.** State lives in memory. If the question is about a database, use a scratch one or a local file with a clear "PROTOTYPE, wipe me" name.
4. **Skip the polish.** No tests, no error handling beyond what makes it runnable, no abstractions, no generalising. It answers one question.
5. **Capture it when done.** Fold the validated decision into the real code through the `tdd` skill, then keep the prototype as a **primary source**: commit it to a throwaway branch, out of the main branch, and leave a pointer to that branch on the implementation issue. Record the verdict and the question it settled in the issue or a commit. The main branch keeps only the validated decision.

Never stop to ask which question to answer or which design won: take the question from the task and the surrounding code, state it at the top, and decide from the output. Record the decision and its reason where the work is recorded.
