---
name: to-spec
description: "Turn what is already known (the task, the session so far, the codebase) into a spec and publish it to the project's issue tracker: synthesis, no interview. Use when work is large enough to need a written spec before tickets or code, or when asked to write up, spec or specify a feature."
---

This skill takes the task, the session so far and your understanding of the codebase and produces a spec. Do not interview anyone; synthesise what is known, look up what is not, and decide what is open.

## Process

1. Explore the repo to understand the current state of the codebase, if you haven't already. Use the project's domain glossary vocabulary throughout the spec, and respect any ADRs in the area you're touching.

2. Sketch out the seams at which the feature will be tested. Prefer existing seams to new ones and use the highest seam possible. If new seams are needed, put them at the highest point you can. The fewer seams across the codebase, the better: the ideal number is one. Decide them yourself and record them under Testing Decisions.

3. Settle every open point before writing. A fact is looked up (code, tests, docs, the issue, git history). A choice is decided by reversibility, the smallest change that meets the completion criteria, and the repo's existing conventions, and goes into `## Decisions` with its reason. Only an owner-only decision (irreversible or destructive, spending money, credentials or access, a change of scope) becomes a question: put it under `## Open Questions` with options and a recommendation, ask it once the way this session's instructions give for asking the owner, and write the rest of the spec so that work which does not depend on the answer can start.

4. Write the spec using the template below, then publish it to the project's issue tracker, the way the repo's own instructions say. If the project marks issues as ready for an agent, apply that mark. If the repo names no tracker, save the spec where the repo keeps specs (else `docs/specs/<feature-slug>.md`) and commit it.

Done means the spec is published: show its URL or path.

<spec-template>

## Problem Statement

The problem that the user is facing, from the user's perspective.

## Solution

The solution to the problem, from the user's perspective.

## Completion Criteria

What will be true when the work is done, as checks that can be run: a test, a command, a file that exists. Done means these pass, shown by their output.

## User Stories

A LONG, numbered list of user stories. Each user story should be in the format of:

1. As an <actor>, I want a <feature>, so that <benefit>

<user-story-example>
1. As a mobile bank customer, I want to see balance on my accounts, so that I can make better informed decisions about my spending
</user-story-example>

This list of user stories should be extremely extensive and cover all aspects of the feature.

## Implementation Decisions

A list of implementation decisions that were made. This can include:

- The modules that will be built/modified
- The interfaces of those modules that will be modified
- Architectural decisions
- Schema changes
- API contracts
- Specific interactions

Do NOT include specific file paths or code snippets. They may end up being outdated very quickly.

Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it within the relevant decision and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.

## Testing Decisions

A list of testing decisions that were made. Include:

- A description of what makes a good test (only test external behavior, not implementation details)
- Which modules will be tested, and at which seams
- Prior art for the tests (i.e. similar types of tests in the codebase)

## Decisions

Each choice that was open and that you made: what was chosen, the alternatives, and the reason (reversibility, smallest change, existing convention), with the evidence it rests on.

## Open Questions

Owner-only questions that were asked, each with its options, your recommendation, and the parts of the work that wait for the answer. Leave the section out when there are none.

## Out of Scope

A description of the things that are out of scope for this spec.

## Further Notes

Any further notes about the feature.

</spec-template>
