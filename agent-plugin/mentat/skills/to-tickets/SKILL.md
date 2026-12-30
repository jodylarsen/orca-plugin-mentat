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
- Does each ticket depend only on tickets that genuinely gate it?
- Does every requirement of the source land in some ticket, and no ticket add scope the source did not ask for?

Then call `tickets_check` of the `mentat` MCP server with the breakdown. It finds what code can find (a key used twice, a blocker that does not exist, a circle, a ticket without a criterion, a text that is too long) and returns either every problem or the publishing order. Fix the breakdown until it answers `ok: true`.

Give it `tickets`, a list of:

- `key`: your own short name for the ticket, used by the `blockedBy` of others
- `title`: one line
- `whatToBuild`: the end-to-end behaviour this ticket makes work, from the user's perspective, not a layer-by-layer implementation list
- `acceptance`: a list of criteria, each one line and a check that can be run
- `blockedBy`: the keys of the tickets that gate this one; an empty list when it can start immediately

and, when the breakdown comes from an issue or a spec, `parent`: its title and reference on one line.

Do not ask anyone to approve the list. Where a choice stayed open (granularity, an edge, an order), decide by the smallest slices that still land green and the repo's existing conventions, and record the decision and its reason in the parent issue or the spec's `## Decisions` section. A ticket that needs an owner-only decision (irreversible or destructive, spending money, credentials or access, a change of scope) is still published: name the question in it, ask it once with options and a recommendation the way this session's instructions give for asking the owner, and make that ticket the only thing the question blocks.

### 5. Publish the tickets

Publish the tickets where the repo's own instructions say the project tracks work. Call `tickets_publish` with the same `tickets` and `parent`, a `slug` (the short name of the feature) and a `target`:

- **The project's tracker is GitHub Issues** → `target: "github"`. It makes one issue per ticket in the repository `origin` names, blockers first, with references to the real issue numbers and GitHub's own blocked-by edges where the repository has them.
- **The project's tracker is the issues of a Forgejo forge** → `target: "forgejo"`. It does the same on the forge `origin` is on, with Forgejo's own dependencies as the edges. It works only when the owner has put the API address of that forge into Mentat's setting `prReviewForgeApiUrl` and a token file into `prReviewTokenFile`; the issues are made as the account of that token. When it refuses because a setting is missing or names another host or account, that is the owner's to correct: publish to files, or as the next point says, and report it.
- **No tracker named** → `target: "files"`. It writes one file per ticket, `.scratch/<slug>/issues/<NN>-<title>.md`, numbered with blockers first, and never writes over one.
- **Another tracker** (Jira, Linear, a forge the settings do not name, and others) → `tickets_publish` does not support it. Publish one issue per ticket yourself in the order `tickets_check` returned, with the issue template below, so that each "Blocked by" names a real identifier. Use the tracker's own blocking relationship where it has one.

When it answers `status: "incomplete"`, do what its `next` says: call it again with the same arguments (after a few minutes when it says that the rate is limited); it goes on where it ended. `pending_edges` gives the reason for each blocked-by edge that is not set yet. When it answers `status: "published_with_problems"`, every ticket is published and names its blockers in its text, and the tracker refused the native edges in `failed_edges` for good: do not call it again for them, and report each with its reason. It keeps what it published in `.scratch/<slug>/published.json` and makes no issue twice, so do not delete that file, and edit it only as an answer of the tool says. When it says that the record does not fit together, restore the entry it names; do not publish under another slug. When it says that it is not known whether an issue was made, do what the message says and do not make the issue by hand. It does not change published issues: for a new breakdown use a new slug.

If the project marks issues as ready for an agent, or the source was an issue and the tracker has sub-issues, apply the mark and the link yourself afterwards.

Work the **frontier**: any ticket whose blockers are all done. For a purely linear chain that means top to bottom.

Do NOT close or modify any parent issue, beyond a comment that records your decisions.

Done means every ticket is published (`status: "published"` or `"published_with_problems"`): list the identifiers or paths it returned, in dependency order, and any `failed_edges`.

The tools are listed only inside an Orca session. Without them, check the breakdown for circles and unknown blockers by hand, and publish it with these templates, which are the ones the tools use:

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

- A reference to each blocking ticket, or "None (can start immediately)".

</issue-template>

In every form, avoid specific file paths or code snippets: they go stale fast. Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits. Do not write a bare `@name`: a tracker notifies whoever has that name.
