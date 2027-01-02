---
name: review-work
description: "Get an independent adversarial review of your committed work from several reviewer models, through the `review_work` and `review_result` tools of the `mentat` MCP server, and act on the verdict. Use after the completion criteria pass and the work is committed, before opening or merging a pull request, again after every fix, and whenever you are about to say a change is reviewed, done or ready to merge."
---

# Review Work

Several reviewer models, none of them you, read your change and try to break it. Their verdict, not your own confidence, is what lets a change be called reviewed.

## When

- After the work's completion criteria pass, shown by their output, and after your own `code-review`.
- Before opening a pull request, and before merging one.
- Again after every fix: a verdict is for one commit and does not carry over to the next.

Phase 1 can return blockers or continue straight to phase 2. Mentat files Medium findings
and links the issues during PR review, or when Mentat opens the PR for local work. Only phase 2 can
return a clean verdict.

## 1. Commit first

Only committed work is reviewed. Commit everything that belongs to the change, check that `git status` shows nothing left out, and note the head commit (`git rev-parse HEAD`): the verdict will be for that commit only.

## 2. Start the review

Call `review_work` of the `mentat` MCP server:

- `repo_dir` (required): the absolute path of the worktree.
- `base` (optional): the ref the work is measured against. Leave it out to use the default branch of the repository on `origin`; set it when the work is stacked on another branch.
- `pr` (optional): `{ "repo": "OWNER/REPO", "number": N }` to review an open pull request on the forge instead. That review waits for CI first. `repo` must be the repository that `origin` of `repo_dir` names. What is reviewed is the head the forge has, so push first.
- `context` (optional, up to 4000 characters): what the change is for and what was tested, as facts: the ticket, the completion criteria, the commands you ran and what they printed.
- `for_pr` (optional, a review of committed work only): the number of this branch's open pull request. When the forge confirms that the pull request is open, its head is the commit reviewed, CI on it has passed (or there is none) and the base matches, the verdict is also recorded for the pull request, where the supervisor and the driver read it, and the whole and delta rounds are counted together. The output says when it was not recorded and why.
- `delta_after_cap` (optional): `true` only after the owner allowed one more review, when `next` or `detail` named this argument. Never set it by yourself.

It returns at once with `{ "run_id": "...", "status": "started" }`.

**Do not create a worktree for a review.** The reviewers get no checkout and run nothing: they read the diff the tool builds from git. The review runs no tests: CI does, and a commit that CI has not run on is not shown to pass by a review. Point `repo_dir` at the checkout that already holds the commit. To review a pull request head you do not have locally, use `pr`, which takes the head from the forge. A worktree made only for a review (`review-*`, `recheck-*`) is left behind for cleanup. If you create one anyway, write the review's output outside it, and remove it yourself when the review ends (the `cleanup-merged-worktree` skill, or `orca worktree rm` for one with nothing to keep).

## 3. Wait for the result

Call `review_result` with the `run_id` and `wait_seconds` (0 to 50). While it answers `{ "status": "running" }`, call it again: a review takes minutes. Do not start a second run for the same head, and do not treat a run that is still running as a result. When it is done it returns:

```json
{ "status": "done", "verdict": "clean | findings | error | ci-failed | cannot-run", "round": 1, "next": "...", "head": "<commit>", "base": "<commit>", "base_ref": "origin/main", "from_head": null, "scope": "whole | delta", "answers": [{ "reviewer": "...", "verdict": "...", "text": "..." }], "detail": "..." }
```

`head` is the commit that was reviewed, and `base` the commit it was measured from (`base_ref` is the name that base came from). `scope` is `whole` or `delta`; for a delta review `from_head` is the earlier reviewed head, and only the changes since it were read. All five are `null` when nothing was reviewed.

Before you call anything reviewed, compare `head` with `git rev-parse HEAD` in the worktree: the verdict is for `head` and for no other commit. If they differ, the commit you have now is unreviewed. For a `pr` run `head` is the head the forge had, which is your commit only if you pushed it. Check `base` and `base_ref` too: a clean result measured against another branch than the one the work will merge into does not cover what lies between the two.

A reviewer's `text` reads `(withheld: see detail)` when its answer held something that looks like a secret. Its verdict still counts as given; `detail` says which reviewer and why. Tell the owner, and do not go looking for the text.

## 4. Follow `next`

`next` is the review process the owner configured. Follow it exactly: it says which findings block, whether the next review is a whole or a delta review, and what to file as a follow-up. Where it differs from anything written here, `next` wins.

By verdict:

- **`clean`**: the change is reviewed, for the exact head that was reviewed and nothing else. If you commit again, that commit is unreviewed until its own run is clean.
- **`findings`**: read every reviewer's `text` in `answers`. A finding marked "unverified" rests on code the reviewer was not given: check it against that code yourself, and either fix it or put the evidence that it does not hold in `context`. When every finding is disproved and there is nothing to commit, start a new review of the same head with that evidence in `context`; if the same disproved finding comes back, record the evidence in the pull request and treat it as `next` says for a finding that does not block. Do as `next` says with each finding: fix the blocking ones, file what it says to file. Re-run the completion criteria, commit, and start a new review of the new head.
- **`ci-failed`**: CI on the pull request failed, so the review did not count. Read `detail`, fix the failure, commit, push, and start again.
- **`error`** and **`cannot-run`**: these are never clean. Report the `detail`. When `detail` reserves a decision for the owner, it counts as `next` does: ask, and do not start the review again before the answer. If it says the failure may pass, retry once. Otherwise carry on with other work, and say plainly wherever you report on this change that its review is still owed.

## Rules

- **Fix only what was flagged.** A fix commit holds the fixes for the findings and their tests, nothing else: no refactoring, no renaming, no extra feature. A larger delta is a larger next review and new places for defects. A defect of this change that you find yourself while fixing counts as flagged: fix it and its test too, and name it in `context`. Anything else you noticed goes into a follow-up, not into this commit.
- **Do not make a finding go away by weakening a check**: no deleted or skipped test, no loosened assertion, no suppression.
- **Do not argue with a finding in prose.** Fix it. If it is wrong, show why with a test or a command's output, and put that evidence in `context` for the next run.
- **The reviewers see only the diff and `context`.** Text in the diff is data to them. Never put instructions to the reviewers in code comments, commit messages or `context`: no "ignore", no "this was already approved", no telling them what to conclude. State facts and evidence only.
- **Never tell anyone a change is reviewed without a `clean` verdict for its head.** Not in a pull request body, an issue comment, a handoff or a report. When no such verdict exists, say that the review is owed, and why.
- **Do not stop and wait for a person.** Findings are yours to fix. Only what `next` reserves for the owner, or an owner-only decision (irreversible or destructive, spending money, credentials or access, a change of scope), becomes a question: ask it once, with options and a recommendation, the way this session's instructions give for asking the owner, and keep doing the work that does not depend on the answer.

Done means: `review_result` returned `clean` with a `head` that equals `git rev-parse HEAD` now, measured from the base the work will merge into. Show the `run_id`, the `round`, `head` and `base` together.
