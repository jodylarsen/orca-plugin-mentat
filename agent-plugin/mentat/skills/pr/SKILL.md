---
name: pr
description: "Write a pull request body a reviewer can take in fast: a visual summary, evidence that the completion criteria pass, the decisions made, and the danger of merging. Use whenever you open a pull request or merge request, or update the body of one after new commits."
metadata:
  credits:
    skill: show-me
    author: Dex Horthy
    organisation: Humanlayer
    url: "https://github.com/humanlayer/skills/blob/main/plugins/show-me/skills/show-me/SKILL.md"
---

Write the prose of the PR body yourself and open the pull request; do not ask anyone what it should say. You decide what to draw, which evidence to show and how dangerous the merge is. The `pr_body` and `pr_open` tools of the `mentat` MCP server do the rest: they read the facts, build the body and open the pull request.

## Steps

1. Run the completion criteria and keep their output. Commit, then run the `review-work` skill until its verdict is `clean` for the commit you have checked out.
2. Call `pr_body` with:
   - `summary` (required): markdown with at least one visual in a code block, or an image. See Summary below. Here and in every other prose field: no HTML outside code, and a code block starts at the beginning of its line, not inside a list.
   - `evidence` (optional): `{ before, after }`, what a run printed before and after the change, or one markdown image each.
   - `criteria` (required): a list of `{ criterion, output }`, each completion criterion with the output that shows it passing.
   - `decisions` (required): a list of `{ decision, reason }`; an empty list when there were none.
   - `mergeDanger` (required): `{ door, blastRadius }`, with `doorDescription` and `ramifications` where they help. `door` is `one-way` or `two-way`, `blastRadius` one word.
   - `base` (optional): the branch on origin the pull request goes into, when it is not the default branch.
3. Read the `body` it returns as a reviewer would. Fix the prose and call it again until it reads well. The tree of changed files, your task list and the review line are written by the tool from what it reads: do not write them yourself, and do not claim a review in your prose.
4. Push the branch, following the repo's own rules. The tools never push.
5. Call `pr_open` with `title`, and with `base` when you gave one to `pr_body`; `draft: true` for a draft. It returns the `url`. It never merges.

After every new commit the body is out of date: review again, call `pr_body` again, and give an open pull request the new text from `body_file`.

A refusal says what is missing. Do that and call again; do not open the pull request another way to get round it. Three cases are different:

- **The repository is on a forge the tool does not know.** `pr_open` works with github.com, and with a Forgejo forge when the owner has put its API address into Mentat's setting `prReviewForgeApiUrl` and a token file into `prReviewTokenFile`. For any other `origin` it refuses and names the setting. `pr_body` works all the same: open the pull request as this session's instructions say for that forge, with the text in `body_file`.
- **The account or the number of open pull requests is refused** (the settings `prOpenForgeUser` and `prOpenMaxOpenPrs`, for Forgejo only). These are the owner's limits: do not open the pull request with another account or by another route. Finish, merge or close open ones where that is yours to do, or push the branch and report the refusal.
- **The tools are not listed** (you are not in an Orca session). Write the body yourself from the template at the end.

## Sections

Skip all preambles and keep prose brief. Use the project's domain language from `GLOSSARY.md`.

### Summary

Pick the smallest view that makes the key point clear.

- Show logic or an algorithm as pseudocode:

```text
on(save)
  if content is unchanged
    return cached result
  write new content
  return fresh result
```

- Show runtime control flow as a call tree:

```text
submitForm
  createSession
    persistPrompt
    launchAgent
  navigateToSession
```

- Show UI structure as a component tree, including state and module boundaries that matter:

```text
<SessionPage> (apps/example/src/routes/session.tsx)
  useSessionEvents()
  <SessionToolbar>
    <RunSkillButton> (packages/ui)
```

- Show file responsibility or a broad refactor as a shallow file tree:

```text
src/
├── commands/       # parses user actions
├── sessions/       # owns session state
└── transport/      # sends API requests
```

- Show component interaction, control flow, or data flow with Mermaid:

```mermaid
sequenceDiagram
    participant User
    participant UI
    participant Daemon
    User->>UI: choose command
    UI->>Daemon: send expanded prompt
    Daemon-->>UI: stream result
```

- Use `diff` when the point is what changes and the surrounding shape already exists. Match the diff shape to the topic.

For a component change:

```diff
 <SessionPage>
   useSessionEvents()
   <SessionToolbar>
+    <RunSkillButton />
   <SessionTimeline>
+    <SkillResultCard />
```

For a file-layout change:

```diff
 src/
 ├── commands/
+│   └── show-me.ts       # expands the slash command
 ├── sessions/
-└── transport.ts
+└── transport/
+    ├── client.ts
+    └── stream.ts
```

For a call-tree or call-stack change:

```diff
 submitForm
   createSession
     persistPrompt
+    expandSkillMention
     launchAgent
-  navigateToSession
+  navigateToSession
+    subscribeToEvents
```

For a state or control-flow change:

```diff
 on(save)
-  write content
+  if content is unchanged
+    return cached result
+  write new content
+  invalidate cache
```

- Show the whole block when most of it is new, when omitted context would hide ownership or order, or when the reader needs a copyable target shape:

```ts
function expandSkill(command: string): string {
  const skillName = command.slice(1);
  return `use the ${skillName} skill`;
}
```

#### Guidance

Place each visual next to the short text it supports. Keep only the calls, files, props, states, and boundaries needed to make the point of this change clear to its reviewer.

You may use one of these, you may use several, it is unlikely you will use all of them. Use your judgement and don't overwhelm the reader.

### Evidence

Concrete evidence that the change works. Show a before and after.

Screenshots are S-tier - when the environment is set up for it and the change is visual.

Execution-based evidence is A-tier. Test results, console output. Show the exact test that now fails and passes, using pseudocode.

List each completion criterion of the work with the output that shows it passing: the lines that show the result, not the whole log. The review line comes from the verdict on record for the commit; without a `clean` one the body says that the review is owed.

### Decisions

Every choice you made without asking, each with its reason (reversibility, smallest change that meets the completion criteria, the repo's existing conventions), and any owner-only question that is still open, with where it was asked. Write such a question as a decision that starts with "Open:". With an empty list the section is left out.

### Merge Danger

Describe whether it's a one-way or two-way door. You can walk back through two-way doors, but not one-way doors. A PR that is cheap to roll back is lower risk. Changes that involve destructive actions or hard-to-reverse decisions are one-way doors: opening the pull request is yours to do, merging a one-way door is the owner's decision unless this session's instructions say otherwise.

The blast radius is the potential impact or scope of the changes introduced by this PR. Consider all possibilities. Examples are layout shift, breakages for consumers, mobile responsiveness, etc.

## Template, for use without the tools

Write "reviewed" only with a `clean` verdict of the `review-work` skill for the head of this pull request, and name that commit.

```markdown
## Summary

<diagram, diff-sketch, or tree>

## Evidence

- **Before:** <screenshot/output/failing test run>
  **After:** <screenshot/output/passing test run>
- **Completion criteria:** <each check, with the output that shows it passing>
- **Review:** <the `review-work` verdict and the commit it was for, or "review owed" and why>

## Decisions

- <choice made without asking>: <reason>

## Merge Danger

**Door:** <one-way or two-way>

<optional: description>

**Blast Radius:** <one-word description>

<optional: potential ramifications of merge>
```
