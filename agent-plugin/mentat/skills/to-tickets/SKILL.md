---
name: to-tickets
description: "Break a plan, a spec or the work at hand into a set of tracer-bullet tickets, each declaring the tickets that block it, and publish them to the project's issue tracker (or as one file per ticket when there is none). Use when a spec or plan is too large for one change, when asked to split, slice or ticket up work, or before handing work to several agents."
---

# To Tickets

Break a plan, spec, or the work at hand into a set of **tickets**: tracer-bullet vertical slices, each declaring the tickets that **block** it. Publish them without waiting for anyone to approve the breakdown.

## Process

### 1. Gather context

Work from whatever is already in context. If you were given a reference (a spec path, an issue number or URL), fetch it and read its full body and comments.

### 2. Explore the codebase (optional)

If you have not already explored the codebase, do so to understand the current state of the code. Ticket titles and descriptions should use the project's domain glossary vocabulary, and respect ADRs in the area you're touching.

Look for opportunities to prefactor the code to make the implementation easier. "Make the change easy, then make the easy change."

### 3. Draft vertical slices

Break the work into **tracer bullet** tickets.

<vertical-slice-rules>

- Each slice cuts a narrow but COMPLETE path through every layer (schema, API, UI, tests): vertical, NOT a horizontal slice of one layer
- A completed slice is demoable or verifiable on its own
- Each slice is sized to fit in a single fresh context window
- Any prefactoring should be done first

</vertical-slice-rules>

Give each ticket its **blocking edges**: the other tickets that must complete before it can start. A ticket with no blockers can start immediately.

**Wide refactors are the exception to vertical slicing.** A **wide refactor** is one mechanical change (rename a column, retype a shared symbol) whose **blast radius** fans across the whole codebase, so a single edit breaks thousands of call sites at once and no vertical slice can land green. Don't force it into a tracer bullet; sequence it as **expand–contract**. First expand: add the new form beside the old so nothing breaks. Then migrate the call sites over in batches sized by blast radius (per package, per directory), each batch its own ticket blocked by the expand, keeping CI green batch to batch because the old form still exists. Finally contract: delete the old form once no caller remains, in a ticket blocked by every migrate batch. When even the batches can't stay green alone, keep the sequence but let them share an integration branch that all block a final integrate-and-verify ticket; green is promised only there.

### 4. Check the breakdown yourself

Write the breakdown as a numbered list: for each ticket its **title**, what it is **blocked by**, and **what it delivers** end to end. Then put these questions to it and answer each from the list and the code, changing the breakdown until every answer is yes:

- Is each ticket verifiable on its own, by acceptance criteria that are checks that can be run (a test, a command, a file that exists)?
- Does each ticket fit one fresh context window? If not, split it.
- Do two tickets always change together? If so, merge them.
- Does each ticket depend only on tickets that genuinely gate it, and is the graph free of cycles?
- Does every requirement of the source land in some ticket, and no ticket add scope the source did not ask for?

Do not ask anyone to approve the list. Where a choice stayed open (granularity, an edge, an order), decide by the smallest slices that still land green and the repo's existing conventions, and record the decision and its reason in the parent issue or the spec's `## Decisions` section. A ticket that needs an owner-only decision (irreversible or destructive, spending money, credentials or access, a change of scope) is still published: name the question in it, ask it once with options and a recommendation the way this session's instructions give for asking the owner, and make that ticket the only thing the question blocks.

### 5. Publish the tickets

Publish the tickets where the repo's own instructions say the project tracks work; the tickets are the same either way, only the shape of the blocking edges changes:

- **The project's issue tracker** → publish one issue per ticket in dependency order (blockers first) so each ticket's blocking edges can reference real identifiers. Use the tracker's native blocking relationship where it has one; otherwise set each ticket's "Blocked by" to the blocking issues. If the source was an existing issue, make each ticket its sub-issue where the tracker supports that. If the project marks issues as ready for an agent, apply that mark.
- **No tracker named** → write one file per ticket under `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01` in dependency order (blockers first). Each file's "Blocked by" lists the numbers/titles it depends on. One ticket per file, never a single combined file.

Work the **frontier**: any ticket whose blockers are all done. For a purely linear chain that means top to bottom.

Do NOT close or modify any parent issue, beyond a comment that records your decisions.

Done means every ticket is published: list their identifiers or paths, in dependency order.

<local-ticket-template>

# <NN>: <Ticket title>

**What to build:** the end-to-end behaviour this ticket makes work, from the user's perspective, not a layer-by-layer implementation list.

**Blocked by:** the numbers/titles of the tickets that gate this one, or "None (can start immediately)".

**Status:** ready

- [ ] Acceptance criterion 1, as a check that can be run
- [ ] Acceptance criterion 2

</local-ticket-template>

<issue-template>

## Parent (optional)

The parent issue's title followed by its reference on the tracker.

## What to build

The end-to-end behaviour this ticket makes work, from the user's perspective, not layer-by-layer implementation.

## Acceptance criteria

- [ ] Criterion 1, as a check that can be run
- [ ] Criterion 2

## Blocked by

- A reference to each blocking ticket, or "None (can start immediately)". Omit this section when blockers were set as native edges.

</issue-template>

In either form, avoid specific file paths or code snippets: they go stale fast. Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.
