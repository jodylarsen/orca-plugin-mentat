---
name: tdd
description: "Test-driven development: the red-green loop, what a good test is and where tests go. Use before changing any behaviour: when building a feature, fixing a bug, writing or reviewing tests, or when \"red-green-refactor\", \"test first\" or integration tests come up."
---

# Test-Driven Development

TDD is the red → green loop. This skill is the reference that makes that loop produce tests worth keeping: what a good test is, where tests go, the anti-patterns, and the rules of the loop. Every section applies on every cycle: consult them before and during the loop, not after.

When exploring the codebase, read `GLOSSARY.md` (if it exists) so test names and interface vocabulary match the project's domain language, and respect ADRs in the area you're touching.

## Completion criteria first

Before the first test, write down what will be true when the work is done, as checks that can be run: the named tests that will pass, the command that runs them, the full suite and the type check. Done means those checks pass and you have shown their output, not that you say so.

## What a good test is

Tests verify behavior through public interfaces, not implementation details. Code can change entirely; tests shouldn't. A good test reads like a specification: "user can checkout with valid cart" tells you exactly what capability exists, and it survives refactors because it doesn't care about internal structure.

See [tests.md](tests.md) for examples and [mocking.md](mocking.md) for mocking guidelines.

## Seams: where tests go

A **seam** is the public boundary you test at: the interface where you observe behavior without reaching inside. Tests live at seams, never against internals.

**Test only at seams you have written down.** Before writing any test, list the seams under test, each with a one-line note on what it catches and what it misses. You can't test everything, so choosing the seams up front is how testing effort lands on the critical paths and complex logic instead of every edge case.

Choose them yourself, do not wait for anyone to confirm them: take the seams the spec or ticket names; otherwise prefer a seam the existing tests already use, and the highest one that reaches the behaviour. Record the list and the reason for each choice where the work is recorded (the PR body, or the spec's `## Decisions` section).

When the shape of that interface is itself in question (how deep the module is, where the seam belongs, what the interface should expose), use the `codebase-design` skill for the vocabulary. It is the shared source of the module, interface, depth, seam, adapter, leverage and locality terms, and it is a reference to consult, not a session to run.

## Anti-patterns

- **Implementation-coupled**: mocks internal collaborators, tests private methods, or verifies through a side channel (querying the database instead of using the interface). The tell: the test breaks when you refactor but behavior hasn't changed.
- **Tautological**: the assertion recomputes the expected value the way the code does (`expect(add(a, b)).toBe(a + b)`, a snapshot derived by hand the same way, a constant asserted equal to itself), so it passes by construction and can never disagree with the code. Expected values must come from an independent source of truth: a known-good literal, a worked example, the spec.
- **Mock drift**: a boundary mock returns, raises or writes something the real dependency never would, so the test passes against behaviour that doesn't exist. Take the mock's behaviour from an independent source of truth too: a recorded response, the dependency's docs or types, a contract test.
- **Horizontal slicing**: writing all tests first, then all implementation. Bulk tests verify _imagined_ behavior: you test the _shape_ of things rather than user-facing behavior, the tests go insensitive to real changes, and you commit to test structure before understanding the implementation. Work in **vertical slices** instead: one test → one implementation → repeat, each test a **tracer bullet** that responds to what the last cycle taught you.

## Rules of the loop

- **Red before green.** Write the failing test first and watch it fail for the reason you expect, then write only enough code to pass it. Don't anticipate future tests or add speculative features.
- **One slice at a time.** One seam, one test, one minimal implementation per cycle.
- **Refactoring is not part of the loop.** It belongs to the review stage (see the `code-review` skill), not the red → green implementation cycle.

## Working unattended

Never stop to ask. A fact you lack is looked up (code, tests, docs, the issue, git history). A choice is decided by reversibility, the smallest change that meets the completion criteria and the repo's existing conventions, and recorded with its reason. Only an owner-only decision (irreversible or destructive, spending money, credentials or access, a change of scope) becomes a question: ask it once, with options and a recommendation, the way this session's instructions give for asking the owner, and keep doing everything that does not depend on the answer.

## Close out

When the completion criteria pass, with their output shown: commit the work, then use the `review-work` skill and follow what it returns. Do not end by asking someone to look.
