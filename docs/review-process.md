# The review process

An adversarial review is a review by several models from different vendors, each told to
find what is wrong with a change. This document defines how Mentat runs one and what its
result means. The definition is data (`ReviewProcess` in `src/pr-review-process.ts`), the
owner edits it in the panel's **Review** tab, and the review tool applies it at every run.
No agent needs the rules in its own instructions: the tool states the next step.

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

## What the tool does with it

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
   `findings` when any reports one, `error` when a reviewer gave no review. An error is
   never clean and is not a round.
4. **The next step.** After the verdict the tool prints one line starting `NEXT: `, built
   from the process's own numbers and severities: fix everything and review the new head;
   or this was the last whole-PR round, fix the blocking severities, file the rest, then
   run a delta review from this head; or, after a delta review, what blocks there; or,
   after the last delta review, that the decision is the owner's (see below). A clean
   verdict counts for the reviewed head only, and a clean delta review is to be named in
   the merge note.

The tool does not sort findings by severity itself. The reviewers' answers are prose, and a
merge must not rest on parsing them: the session that asked reads the findings and follows
the `NEXT` line. A design review (`--branch`) gets the stances and the reviewer rules but
has its own round count and no `NEXT` line.

## The cap on delta reviews

Delta reviews do not go on for ever. The process holds a number of them (`deltaReviewCap`,
default 5), and the tool counts them as it counts whole-PR rounds: the distinct heads with a
delta review in which every reviewer gave a review, plus the head under review
(`deltaRound`; for a work review `WorkHistory.deltaRound`, over the runs that count). A
second run on a head already reviewed is the same delta review again, and a run that ended
in an error is none, so both can be repeated. On a pull request every delta review counts,
also after a whole review in between (`--whole-after-cap`, or a rewritten history). In a
work review the count starts again with the whole rounds when the base moves.

- **At the cap.** When the delta review that just ran is the last one and it is not clean,
  the `NEXT` line does not say "fix and review again". It says which severities block in
  the changed lines and, if there is such a finding, to put the decision to the owner:
  merge and file the finding as a follow-up, fix it and review once more, or hold the pull
  request. The session gives the owner the finding, its failure scenario and whether it can
  occur in the shipped program. Other findings are filed as before. A clean review at the
  cap needs no decision.
- **Past the cap.** A delta review of a further head is refused before the CI wait and the
  reviewers (exit 4, verdict `cannot-run` in a result file), in every flow: `--delta-from`,
  `--auto-delta` and `--work`. The refusal repeats that the decision is the owner's. Nothing
  is written, so an earlier verdict stands.
- **The owner's "fix it and review once more".** `--delta-after-cap` (the argument
  `delta_after_cap` of the MCP tool `review_work`) lets one head through. The count goes by
  heads, so the next head is refused again, and a review past the cap that is not clean
  ends with the same `NEXT` line: back to the owner.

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
like any other. The driver also does not send a session into the loop the cap ends: it has a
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
