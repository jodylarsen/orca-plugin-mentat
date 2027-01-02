# The review process

An adversarial review is a review by several models from different vendors, each told to
find what is wrong with a change. This document defines how Mentat runs one and what its
result means. The definition is data (`ReviewProcess` in `src/pr-review-process.ts`), the
owner edits it in the panel's **Review** tab, and the review tool applies it at every run.
No agent needs the rules in its own instructions: the tool states the next step.

## Two phases

```mermaid
flowchart TD
    A[Commit and test] --> B[Phase 1 · full diff]
    B --> C{Critical or High?}
    C -->|No| M[Record Medium findings]
    C -->|Yes| D[Fix, test and commit]
    D --> E{10 rounds used or too few reviewers left?}
    E -->|No| B
    E -->|Yes| M
    M --> F[Phase 2 · whole review]
    F --> G{Blockers?}
    G -->|None| R[Verify head, base and merge requirements]
    G -->|Rounds 1 and 2| H[Fix all findings and retest]
    H --> F
    G -->|Round 3| I[Fix Critical and High, file the rest]
    I --> J[Delta review]
    J --> K{Critical or High in changed lines?}
    K -->|No| R
    K -->|Yes, before delta 5| L[Fix and retest]
    L --> J
    K -->|Yes, delta 5| O[Owner decides]
```

The **Review** tab sets the phase 1 limit from 0 to 10 (default 10). Zero restores the
single-phase process and all original model settings. The default first team uses Claude
Sonnet, Codex GPT-6.2 Sol and Gemini Helium Low. Phase 2 uses Claude Opus and the Codex
and Google models already configured in plugin settings. Both teams use the same enabled
commands, reviewer minimum and stances. Design reviews and CI-only checks are unchanged.

Phase 1 reviews the full diff. Its reply format is one severity-tagged finding per line or
exactly `No findings.`. Every reviewer must return a valid reply. A malformed, missing or
withheld reply stops the run without spending a round. Any reported Critical or High
remains a blocker. A repeat is still a blocker. Retrying an unchanged blocked commit preserves the round and its blockers. The session fixes blockers and reruns tests before resubmitting.
After round 10 with blockers, the tool waits for a new commit for phase 2. It cannot
prove that the new commit fixed the defects. Phase 2 independently reviews the full diff.

Each phase 1 model sits out the remaining fast rounds after **two consecutive completed
rounds without a new Critical or High**. Mentat tracks each provider and model separately
for this PR or line of work. An error, a retry or a cached result adds no round. A new
blocker resets that model’s count. A repeat still blocks the change. Mentat compares
the severity and text with that model’s earlier reports. It trims the label and report
boundaries and preserves spaces inside the report, including code and quoted inputs.
A reworded report counts as new. When a model leaves with a repeated blocker,
the remaining fast reviewers get the prior report as a claim to check against the next
full diff. The tool requires a new commit. Only review can judge the fix.

Records from before this feature keep their round count and queued Mediums.
They have no record of the model IDs that produced the answers, so each model starts
its streak at zero on upgrade.

When fewer models remain than the configured minimum, fix the outstanding blockers
and commit before proceeding directly to phase 2. Phase 2 starts with every configured
and enabled reviewer. Changing a fast model starts its count over. A new local merge
base restarts all fast counts.

Phase 1 collects distinct Medium reports across rounds. Low reports stay out of the
backlog. For an open PR, Mentat creates repository issues with checklists and links them
in a PR comment before starting phase 2. The forge token needs issue and comment write
access. The review server enables writes only in the matching Orca worktree. To
publish from the standalone CLI, explicitly set `MENTAT_REVIEW_PUBLISH=yes`. Without
permission a PR review with pending Mediums stops before phase 2. Local review contacts no forge. It queues the reports until `pr_open` verifies
the open PR and posts them on GitHub or Forgejo. Call `pr_open` also for a PR opened by
other means to publish that queue. The two kinds of review have separate histories.

The record under `pr-review/phase-one/<key>/` holds the screen, answers and publication
receipts for a PR or a repository and branch. It cannot award a clean verdict. Earlier queues remain separate when a branch name
is reused. A local amend recorded in the branch reflog can carry the queue and count
forward. A changed merge base restarts rounds and retains ancestor reports. A rewritten PR keeps both its queue and its original allowance.
An existing phase 2 review continues with its own counters. The normal path goes straight
from the last screen into whole round 1 in the same call. A failed comment can be retried
without recreating the issue. If issue creation lost its response, look for the marker
in the tracker before repairing the pending receipt. A killed run may leave an `active`
reservation. Check the recorded process is gone before clearing it.

## What the owner sets

| Part | Meaning | Default |
|---|---|---|
| Reviewers | Which of Codex, Claude and Google take part. A reviewer also needs a command in the plugin settings (`prReview*Command`). | all on |
| Reviewers needed | A review with fewer reviewers configured and on does not run (exit 4). | 1 |
| Stances | Up to 8 named instructions. Each one that is on is put in front of the reviewers' prompt. | Break it; Claims against evidence; Attacker; What it broke; Silent failure; The other path |
| Extra instructions | Free text for every reviewer, after the stances. | empty |
| Whole-PR rounds | Rounds that review the whole pull request. Every later head gets a delta review. | 3 |
| Delta reviews | Delta reviews of one pull request, or of one line of work (1 to 20). When the last one still has findings, the owner decides; no later head is reviewed before that. | 5 |
| What blocks | Severities that must be fixed, for three stages: rounds before the last, the last whole-PR round, delta reviews. | all; Critical and High; Critical and High |

Critical blocks at every stage and cannot be switched off. A finding that does not block is
filed as a follow-up issue linked from the pull request and then counts as resolved. In a
delta review a finding blocks only when it is in the changed lines.

## How phase 2 works

1. **Before the review.** It leaves out reviewers that are switched off and stops if fewer
   remain than the process needs. For a whole-PR review it counts the whole-PR round
   (`wholeRound`: the distinct heads of the pull request with a whole-PR review in which the
   reviewers gave a review, plus this one). A delta review and a run that ended in an error
   are no whole-PR round. Past the cap it stops, leaves any earlier verdict of this head
   standing, and names the delta review to run: `--delta-from` the head reviewed last, whole
   or delta, so that the chain of reviews has no gap. `--whole-after-cap` reviews the whole
   pull request all the same, for a pull request whose history was rewritten so that no
   delta can be built.
2. **The prompt.** The stance section comes first, before the paragraph that declares
   everything after it data. After the stances and the extra instructions it states what
   each severity means and what a Critical or High finding must show: the failure scenario,
   and why the guards already there do not catch it (`SEVERITY_RULES`). That text is fixed
   and not the owner's, because which severities block is decided from those words. A
   reviewer has no tools, so a finding that rests on code it was not given keeps its
   severity and is marked "unverified"; it is never lowered or dropped for doubt, and that
   unseen code might be wrong is no finding by itself. The
   section ends by asking for a severity in square brackets at the start of each finding.
   The rest of the prompt is unchanged.
3. **The verdict.** Unchanged: `clean` only when every reviewer answers "No findings.",
   `findings` when any reports one (including alongside a reviewer error), `error` when a reviewer gave no review and none found a defect. An error is
   never clean and is not a round.
4. **The next step.** After the verdict the tool prints one line starting `NEXT: `, built
   from the process's own numbers and severities: fix everything and review the new head;
   or this was the last whole-PR round, fix the blocking severities, file the rest, then
   run a delta review from this head; or, after a delta review, what blocks there; or,
   after the last delta review, that the decision is the owner's (see below). A clean
   verdict counts for the reviewed head only, and a clean delta review is to be named in
   the merge note.

In phase 2 the tool does not sort findings by severity itself. The reviewers' answers are prose, and a
merge must not rest on parsing them: the session that asked reads the findings and follows
the `NEXT` line. A design review (`--branch`) gets the stances and the reviewer rules but
has its own round count and no `NEXT` line.

## The cap on delta reviews

Delta reviews do not go on for ever. The process holds a number of them (`deltaReviewCap`,
default 5). The rules are in `src/pr-review-delta-cap.ts`.

**The record.** Every review that was given (every reviewer gave a review) is kept in a
record of its own, `<state dir>/pr-review/delta-cap/<key>/<head>.json`, one file for each
head, with the kind of review, its result and when the head was first reviewed. The run
folders are no good for this count: a second run on a head replaces the verdict in its
folder, also with an error, and `--out` writes the verdict somewhere else. So a head that was
reviewed stays on record through a later run on it that fails, and a review is on record
wherever its verdict was written. At the start of every run, before any verdict is removed,
the reviews that are only in the run folders (from before the record was kept) are put on
record too; from then on the count reads the record alone.

**What counts.** A head counts against the cap when it had a delta review, and also when it
was reviewed after the first whole rounds (`wholeRoundCap` heads, in the order they were
first reviewed), whatever kind that review was. Without the second part a history that is
rewritten after every review (an amend, a squash, a force-push) would never use a delta
review up: no reviewed head leads to the next one, so the tool picks a whole review each
time. The whole reviews of the first heads do not count; they are the whole rounds. An entry
that cannot be read counts as a delta review. A delta review that was given is also marked in
a file of its own (`<head>.delta`) that is never removed, so that a whole review of the same
head settled at the same time cannot take it back; and a head with a whole review counts as
one with a delta review while a delta review of it is still running.

**For what.** For a pull request the key is the repository (in any case) and the number.
Earlier runs are found without regard to the case of the repository name as well, as the
session driver reads them. For a work review the key is the repository key, the branch name
and the merge base, and the heads are counted without asking whether they lead to the head
under review. That differs on purpose from the rule for where a delta starts (`workHistory`,
below). A branch name is all that names such work, so a name that is used again for other
work at the same merge base, and every detached head at one merge base (all filed under
`HEAD`), share a count. That errs to the safe side: the cap is reached early and the owner is
asked. The count starts again when the merge base changes (the base moved and was merged or
rebased in, or the caller named another `--base`), as the whole rounds do. A key
without the merge base would cap a long-lived branch name for good.

**Taking a place.** A run does not only read the record. Before the CI wait and the reviewers
it writes a place of its own for its head (`<head>.<run>.pending`, a file no other run
writes or removes) and reads the record again; it goes on only when the other heads still
leave it room. Each run writes before it looks, so of two runs that start together on two
heads each sees the other's place, and at most one takes the last place. Two runs on one
head each have their place and count as one head, and the head stays counted while it has
the entry of a review or the place of any run; a run never writes over what is there. A run
refused only because a run that is still going holds the last place is told to wait and
start again; that is no decision of the owner's. When a run ends it removes its own place
and no other: without a review (CI failed, a reviewer gave none, the run could not go on)
nothing else is left of it, and when the review was given the head has its entry by then. A
run that was killed leaves its place behind. Such a place counts for as long as a run of
the current settings can
take (the CI wait and its grace, every reviewer asked twice, and 30 minutes more: 170 minutes
with the default settings) and is ignored after that, so a dead run holds a place for a
while and not for ever. A run that outlives that time, for example one that waited very long
for a free reviewer slot, could for that while be joined by another at the last place; its
review still goes on record when it ends.

**Failing closed.** A record that is there and cannot be listed, or that cannot be written,
stops the run before anything is reviewed (exit 4, `cannot-run` in a result file); it is
never taken for an empty one. When the reviewers answered and the review then cannot be put
on record, the run ends as an error (exit 3) and stores no verdict, so nothing can be merged
on a review that does not count; its `detail` and `NEXT` line say so.

- **At the cap.** When a review with findings leaves as many heads counted as the cap, or
  more, the `NEXT` line does not say "fix and review again". It says which severities block
  and, if there is such a finding, to put the decision to the owner: merge and file the
  finding as a follow-up, fix it and review once more, or hold the pull request. The session
  gives the owner the finding, its failure scenario and whether it can occur in the shipped
  program. Other findings are filed as before. This holds for a whole review too (one the
  owner allowed past the cap, or one of a head that counts already), so the line never sends
  a session on to a review that would be refused. A clean review needs no decision.
- **Past the cap.** A review of a further head is refused before the CI wait and the
  reviewers (exit 4, verdict `cannot-run` in a result file), in every flow and whatever kind
  of review it would be: `--delta-from`, `--auto-delta`, `--work`, a plain whole review and
  `--whole-after-cap`. A rewritten history, after which the tool would pick a whole review,
  is therefore no way round the cap. The refusal is about the head that is not reviewed: the
  owner may allow one more review, of that head, or hold. Only when the counted review that
  finished last had findings does it also offer to merge and file the finding as a follow-up,
  and then the session is to say that the new head is not reviewed. A refused run writes
  nothing and leaves the verdict that is there, also in an `--out` folder (as a whole review
  refused for the round cap does). The verdict of an `--out` folder is moved aside
  (`verdict.json.held`) as soon as a run starts, so that a run that fails or is killed leaves
  none to be taken for its own; a run refused for a cap puts it back, every other end removes
  the copy.
- **A head whose review was given** is the same review again and is never refused: a second run with
  evidence against a finding, a run after a reviewer error, a head the owner allowed, or an
  earlier head after the owner lowered the cap.
- **The owner's "once more".** `--delta-after-cap` (the argument `delta_after_cap` of the
  MCP tool `review_work`) lets one head through, with any kind of review. That head then
  counts, so the next head is refused again, and a review past the cap that is not clean ends
  with the same `NEXT` line: back to the owner. Every refusal and every such `NEXT` line names
  both the flag and the argument, and in the flow with flags the `NEXT` line names the whole
  command (`--delta-from HEAD --repo-dir DIR --delta-after-cap`).

Why a refusal, and not a review with a warning: the whole-round cap can leave the choice to
the tool, because there is something else to run (a delta review). Past the delta cap there
is nothing else to run, only a decision that is not the session's. A tool that went on
reviewing would let a session that reads no `NEXT` line fix and review without end, and
merge on the first clean result without the owner. Refusing costs no reviewer call and gives
such a session nothing to merge on. The flag is what the session says about the owner's
choice; the tool cannot check it, as it cannot check `--whole-after-cap`. What it does
ensure is that one statement buys one review of one head.

The limit is read part by part like the others: a stored file from before it existed has no
`deltaReviewCap`, gets the default and is not a file with a problem.

## Work reviews and reviews the tool picks itself

A work review (`--work`) reviews committed work on a local branch before a pull request
exists. The same process applies, with two differences.

- **Rounds are counted for the repository and branch**, not for a pull request, and
  **only for runs that the commits say reviewed this work** (`workHistory`). A branch name
  says little: it is reused, a detached head has none (all detached work is filed under
  `HEAD`), and the caller names the base of every run. So an earlier run counts only when
  its head is this head or an ancestor of it, and the merge base it recorded equals this
  run's merge base. An older merge base does not count, although its range reaches further
  back: when the base moved and was merged into the branch with the branch's side kept
  (`git merge -s ours`, or a conflict resolved that way), a change of the base is undone
  in the merge, and the diff between two reviewed heads of the branch does not show it.
  **So after the base moves and is merged or rebased in, the next review is a whole one and
  the count starts again at 1.** A delta run counts only when, besides, the run it started
  from counts, back to a whole review. The whole round is the number of heads whose whole review counts, plus this one.
  A review measured against the branch below a stacked branch, or against the commit before,
  is therefore no round of a later review against the default base, and no start of a delta.
  One printed line says how many earlier runs under the branch name did not count. The
  repository is named `OWNER/REPO` from the URL of `origin`, else `local/<folder name>`.
  These runs lie in their own folder (`work/`) and have their own kind of verdict (`work`),
  so they are no round of any pull request and the session driver does not read them.
- **The tool picks the kind of review** (`chooseReviewScope`). Up to the cap it reviews the
  whole diff from the merge base to the head. Past the cap it reviews only the changes since
  the head reviewed last among the runs that count. With none (the history was rewritten,
  the base moved, another base was named, another line of work) it reviews the whole diff, under the rules of
  the round it is then on. For that choice it never stops and asks for a flag; the one
  thing it stops for is the cap on delta reviews, above.
- **A clean result names what it covers.** The `NEXT` line of a clean work review names
  the base ref and the merge base, and the result (`--result-file`, `review_result`) carries
  `head`, `base`, `baseRef`, `fromHead` and `scope`, so that a clean review against one base
  is not taken for a review against another.

The `NEXT` line is worded for that (`flow: 'work'` of `nextStep`): it says what to fix and
what to file, and then to commit and start the review again. It never names `--delta-from`.

`--auto-delta --repo-dir DIR` gives a pull-request review the same choice (`flow: 'pr-auto'`):
past the cap, a delta review from the head reviewed last when `DIR` holds both commits and
one leads to the other, else the whole pull request. The MCP tool `review_work` uses it for
its `pr` argument, because an agent calling a tool cannot add a flag. Without `--auto-delta`
the pull-request flow is as described above.

## The session driver

The driver lets a clean delta review stand for a whole one only after enough whole-PR
rounds and an unbroken chain of delta reviews back to the last of them (`deltaCounts` in
`src/pr-review-process.ts`; the tool `pr_open` asks the same function). "Enough" is the process's round cap, passed in by
`src/driver-wiring.ts`, and both sides count the same rounds. So the tool never sends a
pull request to delta reviews that the driver would then not accept.

The cap on delta reviews is not passed to the driver, and need not be. It changes no fact the
driver reads: which runs exist, their verdicts, and whether a delta review may stand for a
whole one (`deltaCounts`) are as before, and a review the owner allowed past the cap counts
like any other. The record of reviews lies in a folder of its own that the driver does not
list. A head whose review was refused for the cap has no verdict, so the driver asks its
session to run the review, at most `maxNudgesPerFacts` times (2) for one head; then it stops
and tells the owner (`nudge-cap`). It never asks for a fix or a new commit there. The driver also does not send a session into the loop the cap ends: it has a
limit of its own on heads whose review had findings, delta reviews included
(`maxReviewRounds`, 3), and at that limit it stops asking for fixes and tells the owner.

## Storage and trust

The process is stored as `<state dir>/review-process.json`, beside `pr-review.json`,
readable by the owner only and written atomically. The panel saves it whole: a process with
any invalid part is refused, and so is a save from a form drawn from an older stored state
(each view carries a revision of the file, and the save names it). A file edited by hand is
read part by part. With any invalid part the review tool does not run (exit 4): the part
that cannot be read may be a rule the owner set, and the defaults could be looser. The panel
shows a default for each bad part and names the problems; saving the form repairs the file.
Text with control or invisible characters is refused, since the owner could not see in the
panel what the reviewers would be told.

A stored process keeps the stances it was saved with. When a later version of Mentat changes
the default stances or adds one, a stored file does not get them: the Review tab's Restore
defaults shows them, and resets the other settings too, so copy a new stance over by hand to
keep the rest. The severity definitions are not stored and always apply.

The file has the same protection as the review tool's settings: any program running as the
owner can write it. A session that weakens it is not stopped by the tool; the panel shows
what is in force.

## Recording a local review for its pull request (`for_pr`)

A review of committed work (no `pr`) writes its verdict in its own run folder, where the supervisor and the
session driver do not look. Give `review_work` the argument `for_pr` (CLI `--for-pr N`) and, when the review
has ended as `clean` or `findings`, the tool also writes a verdict of kind `whole` or `delta` into
`<state dir>/pr-review/<owner>__<repo>-<N>-<head12>[-delta-<from12>]/`, the folder a review of the pull
request itself would use. Those folders are what `wholeRound`, the delta cap import and the driver read, so a
local whole round and a pull request round are counted together.

The copy is an addition to the review, not a condition of it: the only thing that can stop a review before it starts is the pull request's own record, whose whole rounds and delta reviews are counted together with this work's own (each head once), and the limits of the process then apply as they do to a review of the pull request. It is made only when the forge, read once with
the configured token, says that pull request N of the repository `origin` names is open, that its head is the
commit reviewed, that CI on that head has passed (or the head has no CI; a red or still running head is not recorded), and when the merge base of the pull request's base and that head is the base the review
started from (`planMirror` in `src/pr-review-mirror.ts`; the run is `src/pr-review-mirror-run.ts`). A review
made against another base (for example `develop` for a pull request into `main`) is therefore not copied: the
output says `not recorded for pull request #N` and why. Repeat the review with `base` set to the pull
request's base branch.

A delta review is copied only when the pull request's record reaches back from the delta's starting head to a
whole review, each link measured from the pull request's base as the forge has it now; a chain that is cut, that
has a cycle or that was measured from another base is refused. The copy is a record of what was reviewed and
for which base; the forge is read once, so a pull request retargeted in the moment after that read is recorded
with the base it had, and a reader that relies on the verdict checks that base against the pull request's present
base as well as its head. A copy is never made over a folder that is there, and a refused copy is not retried by
itself: repeat the review.
