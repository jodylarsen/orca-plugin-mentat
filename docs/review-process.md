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
| Stances | Up to 8 named instructions. Each one that is on is put in front of the reviewers' prompt. | Break it; Claims against evidence; Attacker; What it broke |
| Extra instructions | Free text for every reviewer, after the stances. | empty |
| Whole-PR rounds | Rounds that review the whole pull request. Every later head gets a delta review. | 3 |
| What blocks | Severities that must be fixed, for three stages: rounds before the last, the last whole-PR round, delta reviews. | all; Critical and High; Critical and High |

Critical blocks at every stage and cannot be switched off. A finding that does not block is
filed as a follow-up issue linked from the pull request and then counts as resolved. In a
delta review a finding blocks only when it is in the changed lines.

## What the tool does with it

1. **Before the review.** It leaves out reviewers that are switched off and stops if fewer
   remain than the process needs. For a whole-PR review it counts the round (`reviewRound`:
   the distinct heads of the pull request that reached the reviewers, plus this one). Past
   the cap it stops and names the delta review to run, with the head reviewed last as
   `--delta-from`. `--whole-after-cap` reviews the whole pull request all the same, for a
   pull request whose history was rewritten so that no delta can be built.
2. **The prompt.** The stance section comes first, before the paragraph that declares
   everything after it data. It asks for a severity in square brackets at the start of each
   finding. The rest of the prompt is unchanged.
3. **The verdict.** Unchanged: `clean` only when every reviewer answers "No findings.",
   `findings` when any reports one, `error` when a reviewer gave no review. An error is
   never clean and is not a round.
4. **The next step.** After the verdict the tool prints one line starting `NEXT: `, built
   from the process's own numbers and severities: fix everything and review the new head;
   or this was the last whole-PR round, fix the blocking severities, file the rest, then
   run a delta review from this head; or, after a delta review, what blocks there. A clean
   verdict counts for the reviewed head only, and a clean delta review is to be named in
   the merge note.

The tool does not sort findings by severity itself. The reviewers' answers are prose, and a
merge must not rest on parsing them: the session that asked reads the findings and follows
the `NEXT` line. A design review (`--branch`) gets the stances and the reviewer rules but
has its own round count and no `NEXT` line.

## Storage and trust

The process is stored as `<state dir>/review-process.json`, beside `pr-review.json`,
readable by the owner only and written atomically. The panel saves it whole: a process with
any invalid part is refused. A file edited by hand is read part by part, each invalid part
falls back to its default (the stricter rule) and is reported in the panel and on the
tool's stderr. Text with control or invisible characters is refused, since the owner could
not see in the panel what the reviewers would be told.

The file has the same protection as the review tool's settings: any program running as the
owner can write it. A session that weakens it is not stopped by the tool; the panel shows
what is in force.
