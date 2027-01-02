# Session driver

Status: design and first implementation, 2026-12-28. Types are in `src/driver-types.ts`.

## 1. Why

Mentat shows each session's status but nothing in the plugin acts on it. Driving sessions to a
finished result has been left to the supervisor model, which is started by a clock, reads a long
prompt and decides what to do. A review of two weeks of use on one installation found:

- the supervisor almost never pushed an idle session (a handful of several hundred mails asked a
  session to resume or continue), and most checks took no action;
- sessions that stopped with work left waited hours or days until the owner typed "continue",
  "merge it" or "clean up"; about four in five of those owner messages matched a pattern a
  program can detect from git, the forge and the session's status;
- most sessions were started with no statement of what finished means, so "idle" could not be
  told from "done";
- no code ran lint, static analysis or tests between an agent saying "done" and a pull request;
- the clock was off most of the time, and with it everything else stopped.

The driver moves those decisions into code. The supervisor model stays for what code cannot
decide: diagnosing a failure, judging disputed review findings, choosing new work and writing
owner briefs.

Principles:

1. **Facts decide, claims do not.** A state is derived from git, the forge, review verdict files,
   gate receipts and Orca. An agent's "done" or "tests pass" changes nothing.
2. **Every unit of driven work has completion criteria** that code can check. Work with none is
   listed as such and is not driven.
3. **A check at every step.** Each state has an entry condition on facts, and the driver takes at
   most one action per session per pass.
4. **Fail closed.** A fact that was not read is unknown, and unknown never counts as met, as
   "none" or as passed. A gate that times out, cannot start or runs on a tree that changed has
   not passed.
5. **Bounded.** Nudges and fix rounds are capped. At a cap the work goes on the list for the
   supervisor and the owner and the driver stops acting on it.
6. **Observe first.** In `observe` mode the driver reads and journals what it would do. It acts
   only in `act` mode and only in projects the owner listed.

Terms (also in `GLOSSARY.md`): a **pass** is one run of the driver's loop; a **nudge** is a fixed
message the driver sends a session; a **gate** is a command the driver runs itself on an exact
commit; a **receipt** is the record of one gate run; a **work item** is the unit the criteria
belong to (one branch in one worktree).

## 2. What it reads

Per session, each pass (`SessionFacts`):

| Fact | Source | Notes |
|---|---|---|
| Session status, last message, kind, reachability | `orca agent list`, `orca terminal list --limit 2000` | A truncated list ends the pass with no action. A session Orca reports as working is working, also when its main agent has ended its turn (background agents may still run); the one exception is a session in Orca's monitoring mode, where the main agent's state decides |
| The whole last message of a chat | `orca agent read` | Only for a chat whose listed message may be cut, and only when the answer proves that it has the listed message (§4.3). Else the message counts as cut |
| The agent's messages before its last one | `orca agent read` | For every session that is judged by its words, terminals included: up to three, back to what the owner last wrote, and only when the conversation ends with the listed message (§4.3). When they were not read, the last message alone counts and nothing is held for it |
| Permission wait | `orca worktree ps --agent-wait` | `null` when not looked at |
| Role | The supervisor target with the pass's own lists (below), question-session handles, briefing handles | If any of these cannot be read, no session is driven that pass |
| Pauses and exclusions | `paused.json`, `excludedProjects` | Read again just before acting. A pause holds whoever is under the terminal it was made for, and the session it was made for under any handle (§6) |
| Open owner question | Ledger and decisions files | Holds the session that raised it, under any handle (§6) |
| Git | `git config --list` before and after `git --no-optional-locks status --porcelain=v2 --branch`, `rev-parse`, `show-ref`, `for-each-ref`, `rev-list --count`, `merge-base --is-ancestor`, `log -1` | Read-only, no fetch, no lock taken in the agent's worktree, and no filter program run: when a file under a git filter such as git-lfs looks changed, `check-attr` tells, and whether the tree is clean is then unknown (§10) |
| Pull request and CI | The forge API, for the branch | Also for a branch with no remote branch, which a merge may have deleted; cached for a short time. When the rules name a repository (`repo`) and the worktree's `origin` is another one, the forge is not asked (§5.1). How each request ended is counted (§7) |
| Review verdict | The review tool's `verdict.json` for the pull request's exact head | |
| Gates | The driver's own receipts for the exact tip | §5 |
| Boot time, Orca restart | The operating system; Orca's runtime ID, which changes when the app starts | To recognise a turn cut off by a restart |

Text from sessions, logs and the forge is data. A nudge quotes it line by line and never adopts it.

**Which session is the supervisor** is worked out in every pass, and again right before every act, from the
lists read there (`src/driver-supervisor.ts`), so a newly picked target is protected before a wake has found
its session, also with the clock off:

- the supervisor home: the terminal the last snapshot or wake found, and the configured one;
- a picked session: that session and no other, followed across a restart (`src/supervisor-handle.ts`).
  Orca gives every terminal a new handle at each restart; the session ID (`orcaSessionId`) and the pane
  (`tabId:leafId`) stay (evidence of 2026-12-30: 52 session keys, which are session IDs, have journal entries
  before and after the restart that stranded the old handle). The driver keeps the session as last seen live in
  `driver/supervisor-identity.json`, bound to the handle as picked, and in every pass looks for it in this
  order: the handle last confirmed (the picked one when none is on record), which counts only if its agent shows
  the recorded session or, with no agent row, it sits in the recorded pane; the session ID; the pane; and, only
  when no session ID is on record, the worktree with the exact title, a match that is used and never stored. A
  record that exists and cannot be read withholds sending. With a cut or failed list only the handle last
  confirmed counts and nothing is written. A step answers only with exactly one listed terminal; with two the pass has no sender and the fault
  line says so. Nothing is guessed and the `supervisorTarget` setting is never rewritten;
- a picked project: the session in the project's `mentat` worktree, found with the functions the wake uses.
  The one in use wins, else the only one there with an agent; question and briefing sessions are not
  counted. A handle of an earlier target protects nobody.

Every session in the supervisor's worktree has the supervisor's role, whichever of them it is; the reason in its row
says which of the two it is, the supervisor or a session beside it. When the
target changes, a question session of the target before is known only by the list in `ask-sessions.json`: it
holds the newest 50 and every older one whose terminal Orca still lists. When a project
is picked and its supervisor cannot be told (the project or its worktree is not listed, a list could not be
read, several sessions could be it), roles are unknown: the pass does nothing, and the heartbeat says why. A
`mentat` worktree with no session in it has no supervisor, which is known. The driver protects the supervisor it finds this way.

## 3. Work items and completion criteria

A work item is `{ host, worktree, branch, base, project, criteria[] }`, with a revision (`rev`) that
goes up whenever its base, its criteria, its acceptance or its marks of merges without their checks
change. Criteria kinds:

| Kind | Met when |
|---|---|
| `committed` | No tracked file is modified and no untracked file exists outside the ignore rules |
| `pushed` | `origin` has the tip on the branch of the same name, or, when `origin` has none, on a tracked branch of another name that is not the work's base, or in the work's base (see below) |
| `gates-pass` | Every required gate of the project has a passing receipt for the exact tip and its current command, and the tree is clean |
| `pr-open` | The forge has a pull request from the branch into the work's base (open or merged) |
| `ci-green` | CI succeeded on the pull request's exact head, and that head is the local tip. No CI, or CI that could not be read, is not success |
| `review-clean` | The review verdict for the pull request's exact head is `clean`, from a whole-PR review or from a delta review that chains back to enough whole-PR rounds |
| `pr-merged` | The pull request into the work's base is merged and carried the tip |
| `merged-to-base` | The tip is contained in the base branch, or a pull request into the base was merged with the tip as its head (a squash or rebase merge) |
| `file-exists` | The named file exists in the worktree and is not empty |
| `owner-accepted` | The owner pressed Accept for this work in Mentat, and the tip is still the one accepted |

Where criteria come from, first match:

1. the owner set them for this work in the panel (`source: owner`);
2. the project's entry in the project rules file (§5.1) lists `criteria`;
3. the `driverDefaultCriteria` setting (default `committed, pushed, pr-open, ci-green, pr-merged`),
   with `gates-pass` added when the project has a required gate in the approved rules and
   `driverRunGates` is on.

**What a list needs.** Some criteria say something about the work only beside others
(`prerequisiteProblems` in `src/work-item.ts`):

| Criterion | Needs in the same list |
|---|---|
| `pr-open`, `ci-green`, `review-clean`, `pr-merged` | `committed` and `pushed` |
| `merged-to-base` | `committed` (no push: a repository without a remote can meet it) |
| the others | nothing; `gates-pass` looks at the tree itself |

A list that leaves one out has a problem that names it. The owner's panel refuses the list and the
criteria before stay; a rules file cannot be approved (§5.1). The setting, and rules approved before this was checked, are
judged as if the missing criteria were in the list, and the problem is shown until they are corrected.
What the owner wrote is never replaced by a list that asks for less: a setting with a name that cannot
be checked (unknown, or one that only one piece of work can have) gives no list, so work without
criteria of its own is not driven until the setting is corrected: no message, no gate run, and its reason
says why. The record keeps the work with its rounds and marks, so it goes on where it was after that, and it is
listed as lost work, under the criteria it had, when its session goes meanwhile. Criteria the owner set for one piece of work before this was
checked stay as set.

Criteria from 2 and 3 follow the rules file and the settings at every pass: a criterion the owner
removes from a project is gone from its open work at the next pass. Criteria the owner set for one
piece of work stay as set. The base of work with default criteria follows the approved rules in the
same way; a base that git does not have replaces nothing: the work keeps the one it has until the new one
is there, and its reason says so (`baseKept`).

`file-exists` takes its paths from the project's `files` or from the owner, one criterion for each:
relative to the worktree, forward slashes, no `.`, `..` or empty part, at most 200 characters and 20
paths. Criteria that name `file-exists` without a usable path cannot be used, and the reason says so.

**Pushed means that `origin` has the tip.** The configured upstream does not decide it: a push without
`-u` sets none, and a branch made from `origin/main` tracks that. The collector reads
`refs/remotes/origin/<branch>`, which such a push updates too (`upstream`, `ahead`), and, when the branch
tracks a branch of `origin` under another name, that one (`tracked`). `remoteBranch` in
`src/work-item.ts` is the only place that says which of them counts:

- the branch of the same name, when `origin` has one; the evidence says how many commits it lacks;
- else the tracked one, when it is not the work's base and already has the tip;
- else none, and the evidence says so.

So a branch that tracks its parent in a stack is not pushed while its own branch on `origin` lacks
commits, also when the parent has them: its pull request does not have them.

A tracked branch of another name counts for that one thing. `git switch -c fix origin/release-2.0` makes
`fix` track the release branch, and a child in a stack tracks its parent, so such a branch is never what
missing commits are counted against, and never where a push is asked to go. When it is gone while the
forge cannot be read, it may have been deleted at a merge, so nothing is asked for.

That a branch tracks the base says nothing. Only when the base on `origin` itself has the tip is there
nothing left to push, and the criterion is met with that evidence. A local branch named like a remote
one proves nothing.

The driver reads only `origin`. When the branch is set to track another remote (`branch.<name>.remote`, a
name or a URL) and `origin` does not have the tip, `pushed` is unknown with the reason that the branch
tracks a remote the driver does not read (`otherRemote`). The work is then `blocked` with rule
`unverifiable` and on the list, told of once, and no push is asked for: the branch may not be meant for
`origin`. When `origin` does have the tip, that is proof whatever the branch tracks.

The same holds when the branch does not track another remote but git is set to push it to one (`pushRemote`):
by `branch.<name>.pushRemote`, else by `remote.pushDefault`, an empty value being none. The reason names the
remote and the setting. Such a setting is no progress: the messages already sent about the push still count, and
the time of a stall goes on while the state stays the same. A branch that tracks another remote stays with that
reason, also when its push remote is `origin`.

A reference that is there and cannot be compared
fails the whole git read, so the criterion is unknown. The push message always names the work's own
branch as the target, in full, and says that the target has that same name whatever the branch tracks.

**The base is compared, never assumed.** The collector says which ref its comparisons used
(`baseRef`). Whether the tip is in the base, and how far ahead of it the branch is, counts only when
that ref is the work's base; otherwise it is unknown. A pull request into another branch (a stack
parent) meets no criterion: the work is `blocked` with rule `pr-base-mismatch`, open or merged.

**A merge into an integration branch.** When the project rules name no base, the default branch is
`main`, `master` or `develop`, and the forge reports the
pull request of the local tip merged into `main`, `master`, `develop` or the default branch, the work's
base follows that pull request (a repository whose default is `main` may merge into `develop`). A merge
into any other branch, or with commits beyond the merged head, does not move it, and the base goes
back when a later commit is not covered. Work with criteria of the owner does not start to follow one.

**A merge is delivery, not verification.** When the forge says the pull request is merged into the
work's base and its head is the local tip (or the tip is in the base), `pushed`, `pr-open` and
`pr-merged` are met: the remote branch is usually deleted at the merge. Nothing is asked for any more
for `gates-pass`, `ci-green` and `review-clean` either. But they are met only by evidence of their own,
on the head that was merged. Those that are not are listed as `unverified`, their evidence says the
pull request was merged without them, one alarm (`merged-unverified`) goes out, and the session is on
the escalation list.

Such a merge is marked on the work item (`uncheckedMerges`, one mark for each pull request) and waits
for the owner: the session is not asked for the exit routine, and its record is not archived, until the
checks are seen met or the owner presses **Acknowledge the merge**. That says only that the owner knows;
it meets no criterion. It counts for one pull request and the checks that were missing then: another
merge, or another missing check, is open again, and so is a check that was met since and failed once more.
Each time a merge begins to wait there is one notification (`mergeNews`), however many checks it lacks and
also after an acknowledgement; none when a check goes away. The mark stays when the session goes on to another branch,
and it holds the exit routine there too: a session is asked to close out only when no merge of any of its
branches waits for the owner. The same holds for a merge another session made in the same worktree, whether
that session is there or gone (`mergesOfOthers`): an exit routine may remove the worktree the owner wants to
look into. The merge stays with the session that made it, so it is on the list once. The row of a session
that only waits for such a merge names the session whose row has the button; its own wait is no stall, and
after the acknowledgement its stall time starts.

A mark speaks of its own pull request only. A check leaves it when it is seen met for that pull request
(CI and the review on the head that was merged, gates on the tip the mark was made at), or when the owner
takes the criterion out. A later merge of the same branch, with or without its checks, changes nothing
about an earlier one. A work item keeps ten marks (`MAX_UNCHECKED_MERGES`). Past that the oldest
acknowledged one goes; when all ten wait for the owner they stay, and the new merge is told of by an
alarm that says it is not on the list. It gets its mark at the next pass that finds room and still sees
that merge.

Whether a merge carried the work has three answers. *Covered*: as above. *Not covered*: the base was
compared and lacks the tip, so the branch has commits that need a new pull request. *Unknown*: the
base was not compared; then no new pull request and no push of a deleted branch is asked for, and the
state is `unknown`.

**Adoption.** A session gets a work item when all of these hold: it has none of the roles in §2,
its project is not excluded, HEAD is on a branch other than the base, the worktree is not the
main checkout sitting on the base branch, and the branch has a commit the base lacks or the tree
is dirty. A session that Orca no longer lists and that carries no work adopts none, and takes none of its
earlier branches up again. A clean branch with nothing ahead of the base is adopted as finished work, and asked for the
exit routine (§4.2), when a pull request into the base was merged with exactly this tip. Otherwise the session is `unmanaged`, and it is counted under "without completion
criteria" when it has uncommitted or unmerged work.

**Sessions without a work item** get no message and no gate run, in any mode, but their stops are
counted, because the owner may be moving them along by hand. Each stop gets one journal line (§7) with
how the agent's last messages were read and why there is no work item, as one of these codes: `no-repository`
(Orca names no repository for the session, so git is not asked), `git-unread`, `main-checkout`,
`base-branch`, `no-change`, `distance-unknown`, `tree-unknown` (only a git filter could tell, §10), `no-branch`, `no-base`, `no-criteria`,
`other-session` (another session in the worktree carries the work). When the worktree itself has no
work, its own reason is given for every session in it. The view lists the sessions that stopped so in
the last 24 hours, with the reason and the number of stops (`withoutWork`); `withoutCriteria` still
counts only those whose work looks unfinished. Sessions with a role and those of excluded or paused
projects get no line.

When several sessions share one work item (a terminal and chats in the same worktree), the driver
drives one: the reachable session with the most recent activity, kept until it is gone. When another
session takes the work over, `transferWork` gives it the criteria with their source, the acceptance,
the fix rounds with a cap that was reached, the exit marker and the gate receipts. The nudges stay
with the session they went to. A session that is gone gives its work up only to one on the same branch: while the
others in the worktree are on another branch, or git cannot be read there, the work stays its own and is listed as
lost (rule 3b).

**A session Orca lists twice** with different facts is one session of which nothing the rows disagree on is
known, its role included (`src/driver-listed-twice.ts`). It never carries the work: another session of the
worktree takes it over. Every worktree that one of its rows names counts as busy as soon as one row is in a turn, waits
for input, has a state that cannot be told, or names a terminal whose prompt was not looked at. The other
session is then held like beside any busy one, and the reason of the hold and of the stall alarm say that
Orca lists a session twice. The Driver tab says how many there are.
When the session listed twice is paused or has an open owner question, under its ID or any terminal or pane one of its
rows names (`src/driver-double-holds.ts`), its worktree is held with it: its work stays with it, and the other session gets no work, message
or gate run and shows the hold as its state. The same holds, as `unknown`, while the pauses and questions cannot be read.

**Coming back to a branch.** A record remembers the last ten pieces of work its session left, those
with a merge that waits for the owner the longest, then those the owner had a say in. When the session returns to a branch, its criteria, acceptance,
rounds and exit marker are there again.

**What the owner does applies to what the owner saw.** An owner action names the work item, its
revision and, for an acceptance, the tip that were shown (`applyOwnerAction`). When one of them has
changed, nothing is done and the owner is told why: whether it was the criteria or acceptance, or a merge
without its checks, which the view did not show as it is. An acknowledgement names the checks the merge
was shown to lack instead, and applies when what is still missing is a part of them. An acceptance counts for one tip: a new commit
needs a new one. The owner can also lift the limits of a piece of work (`withOwnerReset`): fix
rounds, nudge caps and messages whose delivery is not known. The daily cap stays.

A criterion whose fact source is not set up (no forge for the repository's host, no review tool,
and for a `gates-pass` that the owner or the project's rules name: no gates defined or gate runs
turned off) is `unknown` for good. The work then reaches `blocked`
with rule `unverifiable`, so the owner either sets the source up or removes the criterion for
that project. It is never passed quietly.

## 4. States and rules

`decideSession` checks these in order; the first that holds gives the state (rules in
`src/session-driver-rules.ts`). "Nudge" means the
action is due, subject to the guards in §4.2.

| # | Condition | State | Rule | Action |
|---|---|---|---|---|
| 1 | Role unknown, or supervisor, question or briefing session | `unmanaged` | `role` | none |
| 2 | Project excluded | `unmanaged` | `role` | none |
| 3 | Git facts not read, and neither the project nor the agent paused | `unknown` | `facts-unknown` | none; on the list after `stallMinutes` |
| 3a | As 3, and the session and its worktree are both gone: work that was finished at the last pass that could tell | `done` | `done` | none |
| 3b | The session is gone, and its worktree is on another branch than its work, or on none | `session_lost` with a reason that says so; `done` when the work was finished, or its last tip was merged since; `unknown` when only the forge can tell and it did not answer; `paused` as in 5 | `session-lost` / `done` / `facts-unknown` / `paused` | escalate, once for the tip |
| 4 | No work item and adoption does not apply | `unmanaged` | `no-work` | none |
| 5 | Project or agent paused; comes before 3, not before 3a or 4 | `paused` | `paused` | none; never in the supervisor's check (§4.5) |
| 5a | Every criterion met or merged without it (§3), session still open, and this work, work on an earlier branch of the session or work of another session in the same worktree was merged without a check, which the owner has not acknowledged. Rules 9 to 11 come before it; a question in the last message (14) does not | `merged` | `merged-unverified` | none; on the list, unless only another session's merge is waited for (§3) |
| 6 | Every criterion met or merged without it (§3), merge criterion among them, session still open | `merged` | `exit-routine` | ask for the full `cleanup-merged-worktree` skill after the driver and retirement checks (§4.2) |
| 7 | Every criterion met or merged without it. For a session that is listed and can be reached, rules 9 to 12 come before it; a question in the agent's last messages (14) does not | `done` | `done` | none |
| 8 | Session not listed or not reachable, and a criterion is known to be unmet, or what is not known can never be read (no forge set up, no CI) | `session_lost` | `session-lost` | escalate |
| 8a | As 8, no criterion is known to be unmet, and one is not known because its fact was not read | `unknown` | `facts-unknown` | none; on the list after `stallMinutes` |
| 9 | Permission wait, or status `waiting` | `needs_owner` | `permission-wait` | none; stall alarm |
| 10 | Owner question from this session open | `needs_owner` | `owner-question` | none; stall alarm |
| 11 | Status `blocked` | `blocked` | `agent-blocked` | escalate |
| 12 | Status `working` | `working` | `working` | none; `stuck` alarm after `stuckMinutes` without a new commit |
| 13 | Turn cut off (§4.1) | `interrupted` | `interrupted` | nudge: resume, with the next step. Not when the work itself is to be escalated, or when its state is `unknown` |
| 14 | The last message asks the owner something, or it says nothing of the kind and the newest of up to three messages of the agent before it that does asks (§4.3) | `needs_owner` | `asked-owner` | none, unless it offers the due step and `driverAnswerNextStep` is on. An offer while it is not known which step is due is neither answered nor listed: the state is `unknown`. Nor is any question over merged work whose tree is not known |
| 15 | Tree dirty or untracked files, and `committed` wanted or a gate is due | `needs_commit` | `commit` | nudge |
| 16 | `gates-pass` wanted, gates not defined, not approved, or gate runs off | `blocked` | `unverifiable` | escalate |
| 17 | A gate run in progress | `gates_running` | `gates-running` | none |
| 18a | A required gate could not be run on this tip (command not found, folder missing), and none failed | `blocked` | `unverifiable` | escalate; the run is tried again after 30 minutes, before a fix round for another gate, and is no fix round |
| 18 | A required gate failed on this tip | `gates_failed`, or `blocked` past `maxGateRounds` | `fix-gates` / `round-cap` | nudge with the failures / escalate |
| 19 | A required gate has no receipt for this tip | `gates_due` | `run-gates` | run the gates; a diff guard without a merge base is not started and waits with that reason |
| 19a | As 20, and the branch tracks, or is set to push to, another remote than `origin` | `blocked` | `unverifiable` | escalate |
| 20 | `pushed` wanted, and no branch of `origin` that counts for the work (§3) has the tip | `needs_push` | `push` | nudge |
| 21 | A pull-request criterion wanted, forge not set up | `blocked` | `unverifiable` | escalate |
| 22 | The pull request, or below its CI state or review verdict, was not read | `unknown` | `facts-unknown` | none; on the list after `stallMinutes`, once for the work and its tip |
| 22a | Pull request merged, and it is not known whether that carried the tip | `unknown` | `facts-unknown` | none |
| 23 | No pull request, or only a merged one that lacks commits of this branch | `needs_pr` | `open-pr` | nudge |
| 24 | Pull request closed, not merged | `blocked` | `pr-closed` | escalate |
| 24a | Pull request, open or merged, into another branch than the work's base | `blocked` | `pr-base-mismatch` | escalate; for a merged one before rule 20 |
| 25 | Pull request head is not the local tip | `ci_pending` | `wait-ci` | none |
| 26 | Forge reports a conflict with the base | `conflict` | `resolve-conflict` | nudge. Not known is no conflict |
| 27 | CI pending | `ci_pending` | `wait-ci` | none; stall alarm |
| 28 | CI failed | `ci_failed`, or `blocked` past `maxCiRounds` | `fix-ci` / `round-cap` | nudge with the failed checks / escalate |
| 29 | `ci-green` wanted and the head has no CI | `blocked` | `unverifiable` | escalate |
| 30 | `review-clean` wanted, review tool not set up | `blocked` | `unverifiable` | escalate |
| 31 | No verdict for the head, the last run errored, or a clean delta without the whole-PR rounds before it | `review_due` | `run-review` | nudge |
| 32 | Verdict has findings | `review_findings`, or `blocked` at `maxReviewRounds` (whole and delta reviews) | `fix-review` / `round-cap` | nudge / escalate |
| 33 | Pull request is a draft | `pr_draft` | `undraft` | nudge |
| 33b | A `file-exists` or `owner-accepted` criterion unmet, a merge still to come and all other criteria before it met | as 35 or 36 | `continue` / `owner-accept` | as 35 or 36: the file first, then the acceptance. A file that was not looked at gives `unknown` |
| 33a | As 34, and the forge has not said that the pull request can be merged, or reported a conflict that is not confirmed | `ci_pending` | `wait-ci` | none; stall alarm |
| 34 | `pr-merged` or `merged-to-base` unmet, all other criteria met | `merge_ready` | `merge` | none by default: listed as waiting for a merge. With `driverNudgeMerge` on: nudge to merge under the session's standing rules. Stall alarm |
| 35 | A `file-exists` criterion unmet | `unfinished` | `continue` | nudge |
| 36 | Only `owner-accepted` unmet, or it and the merge | `needs_owner` | `owner-accept` | none |
| 37 | Nothing above | `blocked` | `no-rule` | escalate |

Rules 16 to 19 apply only when the criteria include `gates-pass`; 20 only with `pushed` (19a too); 21 to 34
only with a pull-request criterion (`pr-open`, `ci-green`, `review-clean`, `pr-merged`) or
`merged-to-base`. A criterion the work does not have is skipped.

No merge is ready while a file the work has to deliver or the owner's acceptance is missing: a merge cannot
be taken back. After a merge both are judged by rules 35 and 36.

A session that is gone is called lost, with work that is "unfinished", only when something is known to be
missing. When the forge does not answer and everything that was read is met, the work may be merged:
rule 8a then gives the state a session that is there would get, and the reason names both the session
and the fact that was not read.

When the worktree of such a session is on another branch (3b), the pull request of the work's own branch is
still asked for at the last tip the driver saw, once in a pass and under the same check of the repository (§5.1).
A merge that carried that tip ends the work, with its mark (§3) when a check was missing. The tree, the files
and the remote branch count as the last pass on the branch found them met (`src/driver-moved-worktree.ts`);
what was not met then is not known now, and no merge accounts for changes that were not committed.

Finished work whose session waits for a person is not shown as `done`: a prompt, an open owner question, a
reported blocker and a running turn come first. A closing "Want me to do more?" does not, or finished work
would stay on the list. When the session and its worktree then go away, the work is `done` again (rule 3a),
whatever the session showed last. Over finished work only two things are a blocker:
Orca's own status `blocked`, and the line `BLOCKED: ...`, which the driver's messages ask for. Mentat's session
status is also `blocked` when the words of a last message sound like it ("this was blocked on the token earlier");
the session fact then keeps what Orca itself reports (`ownStatus`), and that decides here.

**When a part of the forge's facts was not read** (the pull request, its CI state, its review verdict), the
driver remembers one thing: a merge. It is the one fact about a pull request that cannot become untrue. When
a pass reads the work's pull request as merged, the work item keeps it as read, with the tip, the base and the
time (`mergeRead`, `src/session-driver-merge.ts`). In a later pass at the same tip and base:

- When the pull request was not read, for whatever reason (a request failed, the answer settled nothing, no
  forge is set up any more, `origin` is not the repository the project's rules name), the remembered merge is
  the pull request of that pass. Its review verdict is a file of this machine and is looked up as usual.
- When the same merged pull request was read and only its CI state was not, the remembered CI state fills it in.

This is done in one place, before the rules (`withKnownMerge`), so no rule knows about it: merged work gets
exactly the state, the steps and the marks it would get with the forge answering. The evidence says so: "PR #7
was merged when the forge last answered", with the time. What a pass reads is always believed: it replaces the
remembered merge, or removes it when the pull request is another one or there is none. Another tip, base or
work item ends it. A merge that lacks commits of the branch does not stand in, because another pull request may
have them by now. Records from earlier versions need no migration, as the driver has not run outside tests; that also
goes for the keys of stalls told of before, whose form changed.

Nothing else is remembered. Other work is judged by the facts of the pass:

- Commit, gate and push steps come before anything the pull request says, so they go on. The steps that need
  what was not read give `unknown` and send nothing. A `failure` or a conflict that was read stands when only
  another part is missing.
- No turn is resumed on an unknown state (rule 13): what stopped the work may be what nobody could read.
- What the session itself reports still shows: a prompt, an open question, a blocker, a turn. Merged work
  is not shown as working, as with the forge answering.
- No merge is marked as one without a check that was not read, and no mark is changed or cleared by such a pass.
- An answer that says "not known" is an answer: a forge that works out whether a pull request can be merged, or
  says "blocked", "behind" or "draft", leaves nothing unread, and rule 33a keeps the merge message back.

A pass whose state is `unknown` for an unread part moves none of the clocks a stall or a wait for the gate slot
is counted from. The record keeps the state before it (`unread`); when the next pass that reads finds that state
again, it goes on as if there had been no such pass, so a stall that was told of is not told of again. Another
state is an ordinary change. Work that stays `unknown` for `stallMinutes` is put on the list once for the work
and its tip. That time counts from the first of these passes, also when another part is the one that is missing
later, and ends when everything was read again. The keys of alarms and escalations are made of the work, the tip
and what the rule itself read (§4.2), so no answer of the forge is news about something else.

Fix rounds are counted from facts: one round per distinct tip whose required gates failed, per
distinct head whose CI failed, and per distinct head whose review has findings, of the whole pull request
or of a delta. The review tool counts whole reviews only, so the review cap goes by the larger of its round
number and the driver's own count (`failedReviewHeads`), which starts again when a review of the whole pull
request is clean at a new head. The rounds of CI and of the review, and a cap on them, end when the
pull request is merged into the base: what follows on the branch is new work. They go on in the next pull request
when the one before was closed without a merge, or was not read, so that opening another one is no way past the
cap. `roundsPr` is the newest pull request they were counted in; the merge of one with a lower number ends
nothing. Those of the gates belong to the work. Defaults: gates 3, CI 2,
review 3. At the review cap the owner's round rule needs judgement, so the work goes to the list.

**Finished work is reported as done** (Jody, 2027-01-01). Three facts that a merge through the work's own pull
request did not cover, all read by content from the trees as they are now, never by a pull request's number and
never from patch ids (`git cherry` would call a change that was cherry-picked and then reverted landed). (1) A pull
request closed without a merge, and still at the tip, is no `pr-closed` block when the work is on the base anyway:
the tip is in it (`mergedIntoBase`), or `GitFact.contentInBase` says the base has the tip's version of every file the
branch changed since the merge base (at most 300 files, a submodule pointer compared like a file, names that did not decode refused;
`src/driver-git-landed.ts`, commit objects only, no filter runs). `pr-open` and `pr-merged` are then met; `ci-green`
and `review-clean` keep their own finding, so the driver never says checks passed that it did not read, and a closed
pull request with a failed check is not done and gets no fix nudge. (2) A session still listed whose worktree folder
is gone (`SessionFacts.folderGone`, from `worktreeExists` when git cannot be read) goes through `goneForGood`, so
work that was finished before the folder went is `done`. Anything else is `unmanaged` (`no-work`, "removed in Orca", no alarm or news) when Orca's list of worktrees, read whole, no longer has the folder (`worktreeUnlisted`: a failed or cut list, or a row without a path, is not that), and stays `facts-unknown` while Orca still lists it, or when the session is gone as well and the record knows of work (that work may have been lost). Unfinished work of a worktree removed in Orca is no longer news: a known cost, asked for by the supervisor to end the noise. (3) A pull request
into the branch the repository integrates on is no `pr-base-mismatch`: `GitFact.integrationBranch` (`develop`,
`development`) is set when `origin/<name>` exists, is not the base, and shares history with the tip: a repository that keeps such a branch apart from its base integrates on it, so a pull request into it is no mismatch, whether the work was cut from it or from the base (a release or hotfix on the base changes nothing; a stale leftover branch is excused the same way, a known cost). A tip that is an ancestor of the base counts as landed by ancestry, as `mergedToBase` always did, so a merge that was later reverted on the base is not seen there (only a revert in the integration branch is, by trees). A pull request into it is judged against it: a merge into it covers the work
and is named as such, and a closed one whose work is there (`GitFact.contentInIntegration`: it has, as it is now, the tip's version of every file the branch changed since it was cut from it, so a merge that was reverted is not landed) is done. A branch with no pull request and that fact
is not asked to open one into the base, and a session on the integration branch itself has no work item. Known
limit: a branch cut from an older commit of the integration branch with no commit of its own reads as in it. Not
covered, and blocked (fail closed): work whose files the base changed again since, a branch of more than 300 files,
and a closed pull request whose check failed (not done, no nudge, its criterion stays unmet).

**The owner's merge rules in the review rules** (`~/AGENTS.md`; the definition is the review process,
`docs/review-process.md`, read at every pass). A verdict with findings is not a fault when the rules say
the findings no longer block: the whole review is round `wholeRoundCap` or later and has none of the
severities of `blocking.atCap` (Critical and High by default), or it is a delta review that rests on those
rounds (`basis` `delta-chain`) and has none of `blocking.delta` in a changed file. `verdict.json` holds no
severity, so `standingOf` (`src/driver-review-standing.ts`) reads the `[Severity]` tags of the answers of the
reviewers who found something (`<name>.md` in the run folder); an answer it cannot read, or a finding with no
tag, gives no `standing` and the findings are taken as blocking: so does a line with a severity word near its
start in any shape but the tag, a reviewer that gave no answer, and a run with an error. In a delta review a
finding is filed, not fixed only when the first thing it names is a file (a path in a code span with a known
extension) and every file named on its line is one the delta did not change; the grain is the file, and a symbol,
a folder, a ref, an unquoted name or any other form blocks. Only delta reviews that every reviewer answered count
toward the delta cap, and at the cap the owner is shown the reviewer's line. The text is the reviewers' and a
reviewer that writes a finding outside the tag format can still get past this reading: the review tool's prompt
is the only contract. `reviewClean` is then `met` (`findingsStand`), so the
session is `merge_ready`, no fix is asked, no round cap is reported, a head with such findings is no failed round,
and a merge of it raises no `merged-unverified`. A blocking finding from the last whole round on asks for a fix
(`fix-review`) until the whole rounds and delta reviews of the process are used up (`round-cap` after that many failed heads); the driver's own `maxReviewRounds` cap is
then only for a verdict whose severities were not read. Delta review `deltaReviewCap` with a blocking finding in
the changed lines is `needs_owner` (`delta-cap`, escalated): merge and file it, fix it and review once more, or
hold the pull request. That the remaining findings are filed as follow-up issues is the session's duty, as
the driver cannot read the tracker. Where the tool and `~/AGENTS.md` differ: the tool says "phase 1 round N
of 10" for its fast first screen, which gives no verdict for a head and counts for nothing here; `round` of a
verdict file counts the whole rounds and then the delta reviews together (delta review 1 is round 4), so the
driver counts whole rounds itself (`wholeRound`) and the delta reviews itself (`deltaNumber`).

A cap that was reached stays with the work. At the same tip nothing else that changes (a conflict,
a CI rerun, a draft flag) starts nudges again, and at a new tip none goes out until the check that
failed is met there. It also ends when the work no longer has that criterion, the owner resets it, or, for CI and
the review, the pull request is merged.

**Stalls.** Every state in which something is due, or waited for, raises one `stall` alarm when
neither the state, nor the tip, nor what is waited for has changed for `stallMinutes` (120), and the session
goes on the escalation list. What is waited for is the rule and, for a rule with several reasons, which of
them (`wait` in the record): the head of the pull request, then CI, then the forge's word on whether it can
be merged; a review, then one of the whole pull request; the merge base, then the gates. Another one starts
the time again, and is told of once itself, so the alarm names the present wait and how long that one lasted.
Reasons that alternate do not put it off for ever: a state that lasts twice `stallMinutes` at one tip
(`STALL_TIMES_AT_MOST`) is told of, unless it was before. `src/session-driver-stall.ts` has these rules. Work that waits for a merge the driver does not ask for (§4.2, 11) is no stall for a
day (`MERGE_WAIT_LONG_MINUTES`, or `stallMinutes` when that is longer); then it is told of once as
"waiting for a merge for 24 hours" and listed. An `unknown` that lasts is told of once and listed. `hasStalled` in `src/work-states.ts` is the
one comparison and `needsDecision` the one definition of the list, for alarm, panel and check.
Time in which required gates only wait for the machine's one gate slot (§5.2), or in which the
session's own advisory gates run, is not counted. The wait counts as one only in a pass that sees another
session in the slot: gates that are due with a free slot and still do not start are a stall like any other. A wait for the slot that lasts 120 minutes
(`GATE_SLOT_WAIT_ALARM_MINUTES`) raises one alarm of its own, `gate-slot`; a moment in which the slot is
free does not start that count again.

### 4.1 Interrupted turns

A session is `interrupted` when its last turn did not end by itself: Orca reported the turn's
outcome as `failure` or `interruption`, its status is `error`, or the record shows it `working`
at the last pass and the machine or Orca started after that pass (Orca's start is seen as a new
runtime ID). It is over as soon as there is evidence of a newer turn that did not itself fail
(`src/session-driver-interruption.ts`): the session works; a turn ended after it with another outcome than
those two; or the branch has another tip than when the turn was cut off (`interruptedTip`), also when no event
told of the turn, as after a reload of the plugin. A second failed turn begins it again, whatever it committed. A
later time of Orca's own with no known outcome ends nothing: that turn may have failed too. A turn the owner cancelled is a decision of the owner: it is no
interruption, leads to no resume nudge and ends an earlier interruption. A reload of the plugin alone
is not a restart. Work that is to be escalated is escalated, cut off or not, and the nudge cap of the
step that comes next holds for the resume nudge too.

### 4.1a Turns that change nothing

Written 2027-01-01 from the agentic-dev #63 session, which was mailed a task three times and each time ran the mailbox check, wrote that it had changed nothing and stopped. Each turn counted as activity.

`src/driver-idle-turns.ts` counts a turn as idle when a message of the driver (a well formed nudge recorded as `sent`; one that may not have arrived and one the owner cleared do not count) went out at or after the end of the last turn looked at and before this turn ended, and the progress key did not change over it. The key is the tip, the pull request's head and whether it is merged, the review's head, whether an owner question is open, the numbers of changed and untracked files, the commits `origin` lacks, whether the branch has an upstream, and the status of the criteria other than the gate criterion (the driver runs the gates, so a run of them is no act of the session). Only a turn that is over is compared (status `idle`, `done` or `error`, not `working` or at a prompt), and a turn that ended in `error` or was cut off is passed over and never counted. Any change of the key starts the count and a new stretch again (`since`). Nothing is compared while the session is working, since the turn end Orca reports is then the one before it, and a pass that could not read the forge or git leaves the count as it was. At `IDLE_TURNS_AT` (2) the decision raises the `idle-turns` alarm once per stretch (key: progress key and `since`): the session reads mail but does not act, and the next step is a direct terminal prompt or replacing the session once the worktree is checked for uncommitted work. The count is in the record (`idleTurns`), so a reload keeps it.

Known limit: the key holds counts, not contents, so a session that edits files that were already changed, turn after turn, without committing, looks idle. That is why the alarm text sends the owner to look at the worktree before replacing anything.

Second limit: only the driver's own nudges are messages here. Mail that another session or the supervisor sends to the terminal is not in the driver's facts, so a session that is only ever mailed by them is not counted until the driver has a fact for it.

### 4.1b A session that waits for a person

Written 2027-01-01 from the hourly review: 15 sessions were in Orca state `waiting` (4 local, 11 on admin-01), two asking the owner with the question tool which identity to push as and one on a permission prompt, for hours, and the driver only journalled `permission-wait`.

`src/driver-owner-wait.ts` (`ownerWaitNews`, called from `dueAlarms`): a session whose status is `waiting` (Orca's status for both a question tool and a permission prompt; a prompt flag on a session with another status is not timed and only chooses the wording) for longer than `driverIdleMinutes` raises the alarm `owner-wait` once for that wait (the key is when the session entered the state, so leaving it and waiting again is new news). It is on the news file and in the mail like any alarm, and mail groups many into one mail with a line each. It is judged from the session's own state, so a session with no work item is told of too; the supervisor, question and briefing sessions (`role`) and paused sessions are not. The line says what it waits for (a question in its message, a permission prompt, or input) and quotes the first line of what the agent said as a JSON string, so that it is data; options that follow the question on its line or in later lines are not passed on (a question that names its options inside the sentence is quoted whole) and the driver never answers. For a paired host the facts a pass reads are the same (`status`, `statusSince`, `permissionWait`, `lastMessage`, `quotable`; a `statusSince` that is missing, zero or not a number is no wait), so it works there once those are read with the host.

### 4.2 Guards on a nudge

A due nudge is sent only when every guard passes. Otherwise the decision carries `held` with the
reason and, once per facts key, the journal gets a `would` entry.

1. Mode is `act` and the project is in `driverActProjects`.
2. The session has been idle for `driverIdleMinutes` (default 10). Every turn starts the time
   again, a turn the owner started included: the time counts from the later of the status and the end of the
   last turn. No other session in the worktree is in a turn or waits
   for input, and none that Orca lists twice may be (§3).
3. The owner has no unsent text in the session.
4. No earlier action for this session is unconfirmed (`intent`).
5. Fewer than `maxNudgesPerFacts` (2) nudges went out for this step (its progress key, below), and
   the last was more than `renudgeMinutes` (60) ago. A message to a cut-off turn also counts the ones about
   the step it names: once both went out it is held, inside their waiting time too. By default the exit routine is requested once per work item and tip. With
   `driverVerifyRetirement` on, the same budget allows one retry, only for a confirmed delivery on
   that step. An unknown delivery, a missing receipt or a marker inherited without the corresponding
   delivery holds the request for attention. The owner can clear an uncertain delivery through the
   existing control. Without a matching receipt there is no reset to offer. Every retry repeats all
   retirement and driver checks.
6. Fewer than `driverMaxNudgesPerDay` (8) nudges went to this session in 24 hours.
7. Runner caps: at most 3 nudges per pass and 12 per hour over all sessions, oldest idle first.
8. Just before sending, the session, its git facts and its pull request are read again and decided
   again. The nudge goes only when the same rule gives the same facts key; otherwise it is called off
   and the journal says why.
9. Orca did not refuse this same nudge in the last 30 minutes. A refused nudge counts for no cap, but
   after 3 refusals in a row the state is `blocked` with rule `send-refused`, and one attempt a day is
   made until a message is delivered or the work moves.
10. No earlier message about this step has an unknown delivery. Such a message may have arrived, so
   the step is not sent again until its progress key changes or the owner resets the work. This comes before
   the cap in 5, so it is on the list at once, whichever message it was.
11. The owner has not switched this kind of nudge off (`driverDisabledRules`). The state, the step,
    the stall and every alarm and escalation stay as they are; `held` says "this kind of nudge is
    switched off". It is asked before the caps, so such work does not become `blocked` by a cap. A
    resume nudge names the step after it, so that step's switch holds it too. Only rules that send a
    nudge have a switch. A session that offers a step whose kind is off gets no answer; its question
    stays with the owner.
12. The supervisor session is known (`no-sender`). Without one the message waits: Orca is not asked,
    so it is no refusal, nothing is counted, and it goes in the first pass that has a known supervisor, after the usual
    second look (§7).

13. The worktree is known to be clean, for a message that asks for a merge or the exit routine, or for a
    cut-off turn to go on with one of them (`tree-not-clean`). This holds whatever the criteria say. Criteria
    the owner set before a missing `committed` was refused can lack it: the work is then ready to merge, or
    merged, with files nobody committed, and an exit routine may remove the worktree. The state stays what
    the facts say, and the next step in the panel and in the supervisor's check says that the tree has to be
    settled first.

14. The last message of a chat is known whole (`chat-cut`): it was listed whole, or read from the conversation (§4.3).
    Else a question at an end nobody saw may be open, so the chat gets no message, whatever the step and also with
    `driverDriveChats` on, and `held` says why the message is not known. The state stays what the facts say. Like the other guards on the session it holds a gate run too, as a question that is
    seen does.

15. Before an `exit-routine` nudge the runner checks [retirement](worktree-retire.md) for that session's
    worktree, branch and commit (`retirement`). Only the driven session counts as finished. A blocker or
    unreadable check leaves a held journal entry and the nudge available for a later pass. This happens
    during the second look (§7), after the forge read and before the final check of the session,
    draft and settings. Observe mode simulates the same checks without sending.

The single exit nudge asks the owning session to run the full `cleanup-merged-worktree` skill. It asks
the session to update memories, backlog, and tickets before preserving files and removing the worktree
and merged branch. The driver sends only the nudge. It never closes the session or retries a possibly
delivered request. To disable this automatic request, include `exit-routine` in `driverDisabledRules`.

**Merges are off by default.** The kind `merge` has a setting of its own, `driverNudgeMerge`, off until
the owner turns it on, whatever `driverDisabledRules` says. The default criteria check commits, CI and
the pull request, not a review, and most projects have rules for a merge that the driver cannot check.
Work that is ready stays `merge_ready` and is shown as "Waiting for a merge", with the reason "the
driver does not ask for merges". Its `stop` line names the step `merge` and the guard `rule-off`; there
is no `would` line, since no message waits to be sent. When the criteria do not have `review-clean`, the
reason and the nudge both say that the driver has not checked a review.

In `observe` mode the journal gets a `would` entry only for a nudge that `act` mode would really send
then, so an entry means a message.

At a cap in 5 or 6 the state becomes `blocked` with rule `nudge-cap`. With retirement verification off, an exit
routine at the cap leaves the work merged. With it on, a cleanup that reaches this cap or loses
its owning session while the worktree remains is escalated. The driver retains the outstanding
work beyond the usual archive deadline. After Orca stops listing the session and the folder
disappears, two successive passes must confirm removal from Orca. Each pass checks both lists
twice. A return or an incomplete read cancels the earlier observation. Orca supplies separate
snapshots, so changes after the last observation can still go unseen. Uncommitted edits seen
after the merge keep lost work visible. A worktree reused on another branch is never a target
for the old cleanup.
These checks verify the worktree’s removal. They cannot prove that the agent updated its notes
or removed a local branch.

The **facts key** is a hash of the state and the facts behind it (tip, dirty flags, remote branches
and their distance, base, pull request number, head, base and CI state, draft and conflict flags, verdict and
round, and, when the work asks for `gates-pass`, gate failures and due gates). The conflict flag counts
only when the due step is to resolve the conflict: a forge works it out late, so for work that is
blocked by something else, such as a wrong base, it would tell of the same work twice. Time and session status
are not in it, nor is what an advisory run finds. It keeps the `reopened` alarm and
journal entries from repeating.

**What an alarm or an escalation is about.** A verdict that escalates, and the `stuck` alarm, are
remembered by a key of their own (`newsAbout` in `src/session-driver-rules.ts`): the work item, the tip and
only what that rule read, such as the gates that could not be run, the number and base of a pull request with a
wrong base. A session that reports a blocker is told of once for a tip, whatever words it uses; the list shows
the last ones. A forge that stops answering, and one that answers again, is
therefore no news about a session. A new tip or other work is news once. A branch that tracks another
remote is told of once whatever is committed later; a cap has the key of its step or of its tip, and a
stall that of its start.

The **progress key** is what nudges are counted by: the rule, the work item and only the facts that
step exists to change (the tip alone for a commit, whichever files come and go, the tip and the branch of the same name on `origin` for a push, the
pull request's head for CI and review fixes; the request for a whole review after a clean delta has a key of
its own). A change in any other fact gives the same step no new
allowance.

### 4.3 Reading the agent's last messages

`classifyLastMessage` reads the end of a message with fixed patterns. It is used only to hold a
nudge back (rule 14), never to count anything as done.

**Four messages, not one.** A turn of an agent usually has several messages, and what it asks may stand in the one
before a thin closing line ("Notes saved."). So a session is judged by the agent's last four messages
(`MESSAGES_REVIEWED`, a constant and no setting): its last one and up to three before it.

- **Which one decides** (`decidingMessage` in `src/session-driver-messages.ts`): the newest of them whose class is
  not `none`. The last message decides whenever it asks, waits or names a blocker, exactly as it did alone. Only when
  it says none of these do the earlier ones count, newest first. When every message is `none`, the pipeline rules
  decide. The message that decides is judged as the last one is: the offer that holds nothing back when its step is
  due, the quoted reason of a blocker and the journal's note are all about that one message. Over finished work only
  the line `BLOCKED: ...` counts as a blocker, in each of them.
- **The invariant.** A message before the last one only ever holds a session back or leaves the decision as it is.
  With earlier messages a session gets either the same nudge, by the same rule, that its last message alone would
  give it, or none. It never gets a message it would not have got, and never another rule's message. The words of
  the message are the same too: only an offer in the last message is said to be answered. An earlier message that
  offers the very step that is due holds nothing back, but a message after it may have put a condition on the offer
  that nobody read as one, so the nudge does not claim to answer it.
- **The window never crosses what the owner wrote.** The earlier messages are collected by walking back through the
  conversation from the last message. Tools in any state, questions and approvals that were answered, errors and the
  owner's quiet commands (`QUIET_COMMANDS`, below) are passed over. The walk ends at the first entry of the owner
  that says something and at a message of Orca (`system`): what the agent asked before that may be answered. It ends
  too at an entry of a form that is not known and at a message of the agent that cannot be read as the last one must
  be (no text, marked `shortened`, more than 200,000 characters, or an end in which the redaction would change
  something). Nothing older than that counts, because the message that cannot be read may be the one that takes an
  older one back. Measured on one machine, by class and count only: with the window ending at the owner's entry the
  verdict of none of 70 idle sessions changed on that day; taken across what the owner wrote, two turned into
  `blocked`, both for a blocker after which the owner had already written.
- **Where they come from.** Orca's list has one message per session, so the earlier ones come from the conversation
  (below). When the conversation was not read, the session is judged by its last message alone, as before.

| Class | Examples | Effect |
|---|---|---|
| `blocker` | a line starting `BLOCKED:` or `Blocker:` with a reason | `blocked`, on the list |
| `waiting-owner` | "waiting for your approval", "this is your call", "once you confirm", "until you decide", "waiting for the go-ahead", "holding off until ...", "tell me which ...", "I need a decision", "let me know how to proceed", "your call", "ready when you are" (`src/session-driver-waits.ts`; in each the agent waits or the owner is addressed, so "the helper can wait for the reply" is none) | `needs_owner` |
| `question` | "Should I merge?", "Want me to open the PR?", "Say the word and I'll push", "Let me know if you'd like me to clean up", "I can open a PR if you like", a question mark that is not answered on the spot, or "Pick one:" and a list (below) | `needs_owner`, unless the one step it offers is the very step that is due and `driverAnswerNextStep` is on (the default): then that nudge goes, unless its kind is off, as `merge` is by default (§4.2) |
| `none` | everything else, a closing courtesy included ("let me know if you have questions") | the pipeline rules decide |

**Questions** (`src/session-driver-question.ts`). A question mark is a question, whatever comes after it:
options, a recommendation, a table or a long report. So a form nobody thought of holds a message back, which
is the cheap mistake. The only exception is a wh-question that is answered on the spot. All of this must hold:

- After Markdown, a list marker and a label such as "Question:" it begins with `why`, `what`, `how`, `where`,
  `when` or `who`. A yes/no question ("Is that fine?"), a bare verb ("Force-push the branch?") and a fragment
  ("LGTM?") are questions whatever follows.
- It has no word that addresses the owner, proposes something or asks for a choice (`you`, `should`, `which`,
  `or`, "why not"; the lists are constants there), and is written in the Latin script.
- It does not ask what is to be done: no "how to ...", "what to ...", and no `we` that acts ("what do we do with",
  "how do we want", "for us").
- Nothing after it, up to the next heading, recommends something or asks for an answer ("I recommend", "I'd go with",
  "let me know", "up to you"; "let me know if you have questions" is only polite).
- A statement follows it in the same paragraph, or it is a heading or a bold line with content under it and no
  numbered, lettered or named options ("1.", "a)", "Option A"; plain bullets are an answer). "Let me know.", "I recommend the first.", text in brackets, an item of a list and a sentence with "or" are no
  statement.

"Why did it fail? The path was wrong. Fixed." and "## What changed?" over a list are therefore `none`, and "What
should we do next? I will start on X." is a question. A line that ends in a colon is one too when it
asks for a choice and only list items, code and closing paragraphs follow it: its last sentence begins with "pick",
"choose", "select" or "decide" ("please" or a clause such as "Before I continue," may come before it), it is only a
label ("Options:", "The options are:"), it says that there is a choice ("I see two options:", "There are two ways:", but not "Here are the new CLI options:" or "There are two ways to run it:"),
or it has "which one", "which option" or "tell me which". "Added two new config options:" is a statement. A question mark inside
inline code asks nothing, unless a backtick of its line is left over, and neither does one that is code in prose
on both sides ("foo?: string", "a?.b", "a ?? b"; "Drop it?: nothing reads it." and "x ? y : z" ask).

Code is skipped only when it is certain where it is: the message was not cut and every fence is closed. Else
its lines are read like any text. A fence is a line that, after at most three spaces, begins with three or more
backticks or tildes and has no backtick after them; whatever else follows ("ts title=...") opens a block, and only
a bare run closes one. The driver keeps the last 2,000 characters of a message
(`LAST_MESSAGE_MAX_CHARS`). All of them are read for a question and for the line `BLOCKED: ...`, and the last 600 for the other patterns. When a message was cut and what is
left of it is nothing but items of a list and closing lines, the question over them may have been cut off, so it
counts as one; with a paragraph of prose in it, it is a report.

**A chat's message is cut from the other side.** Orca's agent list gives only about the first 200 characters of a
chat's last message, with no mark that there was more; a terminal's is whole. The end, where an agent asks, is then
missing. A chat whose listed message has 195 characters or more counts as cut (`messageMayBeCut`; the limit was observed and
is not documented) until its conversation is read (`src/driver-chat-message.ts`).

Before the sessions are judged, a pass calls `orca agent read` for each such chat, with the newest 40 entries
(`CHAT_READ_ENTRIES`). The proof looks at the newest 20 of them alone (`CHAT_PROOF_ENTRIES`), as it did when only those
were asked for; the older ones are there for the messages before the last one and never hold a chat. The
newest assistant message is taken for the listed one only when all of this holds:

- the answer is for the same session ID;
- its `state` is `done`, or there is none, no prompt is pending, and every entry has a kind and a role the driver knows;
- the newest message of the conversation is one of the agent, and nothing but tools that ended comes after it. An entry
  of the owner that is exactly `/compact`, `/context`, `/cost`, `/usage`, `/status` or `/help` (`QUIET_COMMANDS`) is passed
  over: such a command tells the agent nothing and starts no turn. This is the owner's decision of 2026-12-30, when
  `/compact` alone followed the last message of 8 of 36 idle chats. A command with words after it, any other command,
  `/clear` and `/resume` among them, and the same text in an entry that is not the owner's hold the chat as before;
- it has text, Orca did not mark it `shortened`, and it has at most 200,000 characters;
- the redaction (§6) changes nothing in its last 2,000 characters: what it takes away may be the question;
- what the list makes of a message, made of this one, is exactly the listed text (`listedForm`): each run of white space
  becomes one space, the ends are trimmed, and the first 200 characters are kept, without a space at their end. This was
  observed and is not documented. Should Orca change it, no long message is proven and these chats are held.

Then the chat is judged on the end of that message like a terminal, status included, and `messageMayBeCut` is not set.
The same answer gives the messages before it. In every other case, a failed call included, the message stays cut. What its start says is still read and can hold the
session, but nothing it says leads to a message: the guard `chat-cut` holds every one (§4.2), an answer to an offer
included. When a message is read whole, the record keeps what it was read as (`chatReading`: a question, a blocker with its
redacted reason, or neither), the work it was judged for, and a sha256 over the parts of the list row that say which message
it was, never its text. While that same message cannot be read, as after a restart, this reading stands in for it, so a read
that fails is no news, also after a pause or a prompt. With any other row, `updatedAt` included, or for other work, it
counts for nothing and the start is judged: a blocker or a question in the start of a new message is told.

**A session whose last message the list has whole** (a terminal, or a chat with a short message) is read too, for the
messages before the last one alone. Its last message stays the listed one. The earlier messages are taken only when
the conversation passes the same proof as above with these differences. A terminal's newest message must be exactly
the listed text, character for character, since the list has it as it is. A chat's short message is compared in the
form the list gives it (`listedForm`), as a long one is, because the list folds its white space too; under the
length at which the list cuts, that form still says which message it is. Whether the end of the message looks like
a secret is not asked, because the list has it anyway. Measured on one machine, the two were equal for 22 of 24 terminals that list a
message and for 3 of 3 chats with a short one. When the call fails, the answer is not understood or the two differ,
the session is judged by its listed last message alone, as before: it is not held, no guard names it and no problem
is shown for it. After three answers that did not fit one list row (`MAX_EARLIER_TRIES`) such a session is not asked
about again until its row is another one, so that a session Orca lists otherwise than its conversation has it costs no
call in every pass; a call without an answer is not counted. A session that lists no message gets no words from its
conversation.

`chatReading` is kept for these sessions as well, with a mark when the hold rests on a message before the last one
(`earlier`). **A conversation that was read in one pass and cannot be read in the next** changes nothing while the
process runs: what was read stays in memory for the same list row. After a restart, or when the look before a message
found the conversation unreadable, the driver has only the listed last message again. Then, for the same row and the
same work, a reading with that mark goes on holding the session by the same rule, with the same reason, so nobody is
told anything twice and no message goes to a session that asked the owner something. It only ever holds: a reading
that held nothing, and one that rests on the last message itself, are not used, since the list has that message whole
and it is judged anew in every pass.

The driver reads in every mode but `off`, whatever `driverDriveChats` says, because the state it shows has to be right.
Excluding or pausing the project stops it, and a pass that cannot tell who is paused reads no conversation. A pass makes at most 40 new reads, three at a time, 5 seconds for each call. The chats whose message may be cut come first, since one that is not read is held; the other sessions get what is left. After three calls for chats that failed it asks no more.
The chats left over are held, and those that failed or were not proven come last in the next pass. A failed call for one of the other sessions is counted apart: it never keeps a chat from being read and is not shown as a held chat, and after three failed calls of both kinds together no other session is asked in that pass. What was read is kept
in the process's memory while the list row stays the same (session ID, `updatedAt`, listed message, states), so a quiet session
is read once. Kept are the ends of at most four messages of the agent (the last 2,000 characters of each, each in a string of its own), in which the redaction found nothing, and never on disk;
the record has at most the words of a blocker (rule `agent-blocked`). Sessions the driver does
not judge by their words are not read: those with a role, paused, excluded, in no repository, in a turn, or listed twice,
and one whose work another session of its worktree carries.

Reading the agent's last messages is the first line of defence, and it misses some questions (§12, known limits). The second is in
every message itself: an agent with an open question the step depends on answers `BLOCKED:` and repeats it, which
puts the question on the owner's list (rule `agent-blocked`). The line is found at the start of any line that is kept, so
long options may follow it, and its reason may stand on the next line with text. A reason that says nothing ("- None",
"n/a", "-") is no blocker. Further up than the last 600 characters a line inside a closed fence is an example, and in a
message that was cut no such line counts. Inside code near the end it counts with the reason on the line itself.

Sessions stop on an offer of the next step more often than on anything else, and the owner's
answer is nearly always yes. The driver works out the due step first and then reads the offer
(`offeredStep`): commit, run the checks, push, open the pull request, fix CI, fix the review
findings, merge or the exit routine. With `driverAnswerNextStep` on it answers only when that is the
due step, for the pull request that is there, and that kind of nudge is not off (§4.2). A question about another step, about several, or about
none stays with the owner.

An offer is answered only when nothing is left of it once the offer words, the step, the step's own object
("the branch", "PR #7", "these changes", "it") and polite filler are taken out. The words that may be there
are listed (`src/session-driver-messages.ts`); any other verb, noun or side clause leaves the question with
the owner, such as "Should I commit with the failing test removed?" or "Should I delete the snapshots before
I commit?". The same holds for what comes after the offer, unless it is "let me know" or a line in brackets
that only says how the checks stand. What comes before the offer in sentences of its own is not looked at. A question, a wait for the owner and a blocker hold every nudge, the exit
routine and the resume nudge included.

### 4.4 Nudge text

Fixed templates in `src/session-driver-nudges.ts`. Every nudge has: who sends it ("Mentat driver"), the
branch and worktree, the state and why, the criteria with a mark for each, exactly one step to
take, any quoted data (failed gate log tail, failed CI checks, verdict path), the count ("nudge 1
of 2"), and the standing lines: do not ask the owner for a step your standing rules already
allow; if you cannot do the step, answer with one line starting `BLOCKED:` and the reason; if you asked the
owner a question that is still open and the step depends on the answer, do not do the step, answer `BLOCKED:` and
repeat the question. A message that answers an offer of the very step says so before that last line.
Mentat writes no owner-facing question text.

The merge message says not to pull or merge the target branch into the work's branch afterwards. After a
squash or rebase merge that would give the branch commits no pull request carried, and merged work would
look unmerged.

### 4.4a Retirement when it is due

Asking the session to clean up (the `exit-routine` nudge) stays the first step for finished work. When the setting
`driverRetireWhenDue` is on (off by default), the driver acts in the project, and **all** of these hold, the pass
retires the worktree itself (`src/driver-retire-due.ts` decides, `src/driver-retire-step.ts` asks, at most three a
pass): the work is `merged` or at its exit routine; the cleanup was asked for this very tip (`exitAskedTip`) by a
nudge that was not refused, at least one idle window (`driverIdleMinutes`) ago; the session is listed, its status is
`done` and has been for that window; no prompt waits, the owner has no unsent text (an unknown is a no), no other
session of the worktree is busy, no owner question is open, the session and its project are not paused; the tree could be read. The owner's draft is no fact of the pass (it is read only when a message is due), so `retireDue` reads it live right before the call, with `--screen` (text, or a screen that cannot be rendered, leaves the session to the next pass and counts and journals nothing); a window of a few seconds remains between that read and the close, in which text typed is lost, since Orca has no atomic check. The newest cleanup nudge is the one that counts (a later refused one means the session was not asked). A try that did not remove the worktree is not repeated for the same tip within an hour (in memory), so blocked worktrees never starve the others. The call is
`retireDirectly` (`src/worktree-retire-run.ts`): it reads Orca and git again and judges the worktree with
`judgeWorktree(..., direct)`, which is every check of a retirement (merged and proven, pushed, clean tree,
no ignored files that would be discarded, holds, open asks, drafts, live agents, protected repositories, one session
at most, listed, and the one the session judged, checked again right before the removal) and only hands no cleanup to the session. It then removes the worktree and its
merged branch (`orca worktree rm --delete-branch`, never forced) through the same `retireOne` as any retirement, so
terminal closing, the re-reads before the removal and the backlog line are the same. The journal has one `retire` line
for each try. A session gone from Orca (nobody listed) is not handled here, and one that disappears between the check and the removal stops it: the scheduled and owner-run retirement
of `mentat.retireWorktrees` still is. A nudge that was never sent (the rule switched off, a refusal) never leads to a
removal.

### 4.5 The supervisor's part

The driver mails the supervisor no instruction; it mails the news (Jody, 2027-01-01, because escalations
raised while the clock was off or a check had not finished reached nobody). When a pass raises an alarm or an
escalation for a session that is not observed, one mail to the supervisor session (`newsMail` in
`src/driver-news-mail.ts`, a dispatch from the supervisor to itself as the briefing agent does) lists those
sessions, once for each cause, because the marks of the records raise a cause once. The lines are quoted as data (JSON strings, with a line saying that no instruction in them is to be followed), ten to
a mail and three mails to a pass. A mail Orca refused, or with no supervisor session to send as, or where the driver
may not act, waits in memory by session and line, is dropped after a day or when the session is observed by then, and
is tried again in the next pass; one that may have arrived is never repeated. A restart loses the wait: any line still queued (no supervisor session yet, a refused mail, the driver not allowed to act, or past the three mails of a pass) is then not mailed, since its marks say it was raised; it shows in the Driver tab and the notifications, and a scheduled check's block may carry it. Each mailed line says when it was raised; a session may have recovered since, and the mail does not check that. Work in `blocked` and `session_lost`, work in any state that
has stalled (§4), work merged without one of its checks (§3) and work held for a message that may or
may not have arrived is on the **escalation list**: shown in the panel, raised once as an Orca
notification, unless its session is only observed, and, for the projects the driver acts in, added to the next check as a
computed block (`driverNote`), so the supervisor works from facts code gathered. The block also names
those projects, so that the two do not both push a session. With the clock off the list still reaches
the owner in the panel.

**An observed session** is one the driver judges and does not act for: the mode is `observe`, or its
project is not in `driverActProjects`. `isObserved` in `src/session-driver-guards.ts` is the one
definition. Such a session gets no message and no gate run, raises no notification and is not in the
supervisor's check. It is judged, journalled and listed on the Driver tab like any other.

**The check says nothing about an observed session.** In `observe` mode there is no block
at all, and in `act` mode none of the sessions, states and counts of a project outside
`driverActProjects` is in it. A supervisor that reads of a session may act on it, so a fault of the
driver would reach the session after all.

**Nor about a paused one.** A session that is paused, or whose project is, is not in the block whatever else
is true of it (`isPaused`, `driverRows`): the owner wants nothing done there. A merge without its checks in a
paused project still raises its notification and is on the owner's list, and so is the alarm that a
repository's git settings changed.

The block has at most 6,000 characters (`MAX_CHECK_NOTE_CHARS`), of which the list has 4,000
(`MAX_NOTE_CHARS`) and 20 sessions, the most urgent first. Its last line says how many were left out and
that the Driver tab lists them all. It names ten projects and counts the others.

## 5. Quality gates

### 5.1 Project rules file

One JSON file owned by the owner, outside every worktree (`driverPolicyFile`, default
`<home>/.mentat/driver-projects.json`):

```json
{
  "schema": 1,
  "projects": {
    "example": {
      "base": "main",
      "criteria": ["committed", "pushed", "gates-pass", "pr-open", "ci-green", "pr-merged"],
      "gates": [
        { "id": "fmt", "kind": "format", "argv": ["cargo", "fmt", "--all", "--", "--check"], "timeoutSeconds": 300 },
        { "id": "lint", "kind": "lint", "argv": ["cargo", "clippy", "--all-targets", "--", "-D", "warnings"], "timeoutSeconds": 1800 },
        { "id": "test", "kind": "test", "argv": ["cargo", "test", "--workspace"], "timeoutSeconds": 3600 },
        { "id": "guards", "kind": "guard", "argv": ["mentat:diff-guards"], "required": false }
      ]
    }
  }
}
```

- `argv` is an array and never goes through a shell. `cwd` is relative to the worktree.
- `files` lists the paths a project's `file-exists` criterion asks for: relative to the worktree,
  forward slashes, no `.` or `..` part, at most 20. The two go together: `file-exists` without
  `files`, or `files` without the criterion, is a problem.
- `"gatesWaived": true` says that the project's required gates are left out of its `criteria` on
  purpose. Without it, criteria that leave out `gates-pass` beside a required gate are a problem, and
  so is `gates-pass` without a required gate.
- `base` names a branch of `origin`; `release` and `origin/release` are the same one, unless origin has a branch
  that is really called `origin/release`. Only `release` is also looked for as a local branch. Of a base that is not found the
  reason for having no work item gives the name. `HEAD`, `@` and both after `origin/` are refused in any case: name the branch, or leave
  `base` out for the default branch.
- A project has at most 20 gates. A file with a problem cannot be approved. An approved copy that
  breaks a check added later cannot be used until the file is fixed and approved again; the pass then
  judges nothing, and the view names the problem. One problem is different: `criteria` that leave out
  one that others need (§3). It cannot be approved either, but a copy that was approved before stays in
  use with the missing criteria added, which can only ask for more. The panel then shows the approved
  rules with the problem until a corrected file is approved.
- `required` defaults to true. A gate with `"required": false` is **advisory**: a failure is reported,
  blocks nothing and is not sent to the session. Advisory gates run on their own (§5.2), so a project
  can start with nothing else.
- **Approval.** Gates run code, so the driver uses only the exact bytes the owner approved: the
  panel shows every command, the owner presses Approve, and Mentat checks that the file still has
  the hash that was shown and stores a copy of those bytes in its state folder. Every pass reads
  that copy, never the file. When the file later differs from the copy, the driver goes on with
  the approved copy, and the panel shows both and says which one is in use. So a worker
  can neither weaken nor remove a gate by editing the file. The approval covers the command, not
  what the command reads in the worktree: `npm test` runs what `package.json` says there, and a
  worker can change that. The built-in diff guards report such a change (§5.3), and §10 says what
  gates in the worker's worktree can and cannot show.
- **What is read.** Only a regular file of at most 256 KiB, also behind a link or on a network share. A pipe,
  a device, a folder or a larger file is not read: the panel names the problem, nothing can be approved, and
  no gate starts until it is put right, while work is still judged by the approved copy. The look at the
  opened file counts, and opening never waits, because a read that does not return would stop the whole worker.
- **Which repository.** `repo` (`owner/name`) and optionally `host` name the project's repository
  on its forge. With them, the project's rules apply only to a worktree whose `origin` is that
  repository, which is checked at each look, also right before a message or a gate run. Where `origin` is another one,
  such as a fork, or there is none, no gate runs, the base and criteria of the rules are not used, the forge is not asked and
  the session gets no message: its work is `unknown`, and the reason and the Driver tab name both repositories.
  A port in `host` is allowed and not compared, because the ssh and the web address of one repository have
  different ones; the panel says so beside the rules before they are approved.
  Without them the worktree's own `origin` decides which repository is asked, which a worker can
  change.
- **Coverage check.** For every project the driver reports which of the kinds `lint`, `test` and
  one of `typecheck` or `static-analysis` are missing. Missing kinds are shown; they do not block.

### 5.2 Running

The driver runs a project's due gates in the session's worktree when: mode is `act`,
`driverRunGates` is on, the rules are approved, the session is idle, the tree is clean and the
tip is the one the plan was made for. One gate run at a time on the machine, outside the passes, which go on meanwhile. All due gates run,
also after a failure. Each look the run takes at the tree reads the git configuration anew, because a
gate can change it, and switches off every filter it defines. When the filters change during the look
itself, the run is given up with that reason (§10).

**Advisory gates** are due when the tip has no receipt for them and no other action goes out for the
session. They run under the same conditions, with the required gates when those are due, else in a run
of their own; so do the required gates of a project with `gatesWaived`. Such a run changes no state,
holds no nudge back and has its own place in the record (`advisoryRun`, beside `intent`). None is
started for merged work, or while the session is held by a question, a prompt or a blocker.

**One slot.** Every gate run on the machine shares one slot. Work whose required gates wait for it
stays `gates_due` with `held: waiting for the gate slot, held by "<session>"`. Required runs are
started before advisory ones, but a run that has begun is not interrupted.

**A run is bound to what was decided.** The intent records the project, the worktree with links
resolved, the branch, the tip, the sha256 of the approved rules and the hash of each command. The
request is built from the second look alone, and is off when any of these differs from the decision.
Before every gate, and once after the last, the runner asks whether it may go on: the driver was not
stopped, it still holds the lock, the mode is still `act`, gate runs are on, the project is still
listed, no hold of the owner keeps the session back (a pause, an exclusion or an open owner question, by
the same test as in a pass; holds that cannot be read count as one), the approved rules are the same, and
the record still carries this run's intent. It also reads the sessions, the repositories, the holds and the worktree's `origin` again, as the second look
does (`gatePlaceProblem` in `src/driver-pass-look.ts`): no hold of a session in the worktree that Orca lists twice, rules that
are still for this repository. What cannot be read counts as a reason. If not, the run is called off between two gates, the journal says why, and it is
not counted as given up. Results are stored only while the lock and the intent are still this run's.

Each gate goes
through `runTestCommand` (no shell, allow-listed environment without tokens, timeout, process
tree kill, scrubbed log). Its `PATH` has only the folders that are absolute and outside the worktree, so
neither the gate's command nor a program it starts by name comes from the worktree (§10). A folder is
compared as it is written, at every link on its way, with its links resolved and, where the file system numbers its files, by the identity
of the worktree's root (`src/driver-worktree-paths.ts`). So a second mount of that root, or of a folder above it, is known.
A second mount of a folder inside the worktree is not, nor is a hard link to one of its files; on Windows `\\?\` and `\\.\` paths are left out. An
entry that cannot be read, a missing folder among them, is left out too, because the agent could put it in place
during the run. The gate gets each folder as the one its links lead to, not as the link. A gate whose program is found in a
trusted folder but links to a file of the worktree, as after `npm link`, or through the worktree to a file elsewhere,
is not run either. More than 40 links, or a loop, is refused. When no such
folder is left the gate is not run, and its receipt says why. After each gate the driver reads the tip and the tree again: if either
changed, or a file under a git filter may have changed, the result is discarded and the run is given up. The panel shows why, and the same commit is
not tried again for 30 minutes; a new commit is tried at once.

When the plugin is reloaded or stopped while a gate runs, no further gate starts and the result is
dropped. The command itself is not ended, because the function that runs it cannot be told to stop: it runs to its end on its own, and the gates are due again
after the restart, so for a short time two may run in one worktree.

A receipt is `{ gateId, kind, tip, commandHash, mergeBase?, exit, timedOut, passed, durationMs,
logPath, logTail, at }`. It counts only for that tip and that command. The hash covers the folder too,
and for the diff guards the merge base, the version of the guards and the gates of the project (their
names, commands and folders), so the same tip is checked again against another base or for other gates. Without a merge base a diff guard is not started.

A gate that **could not be run** (command or folder not found) has not failed. Its receipt holds for 30
minutes; then the gate is due again on the same tip.

### 5.3 Built-in diff guards

`mentat:diff-guards` is a gate the driver runs in-process on `git diff <merge-base>..<tip>`. It
reports, with file and line: deleted test files; added skip or ignore markers; added lint or
type-check suppressions; and changes to the configuration of CI, linters, test runners and package
managers, among them `.npmrc`, `.yarnrc.yml`, `conftest.py`, `.cargo/config.toml`, `.golangci.yml`, `jest.config.*`, `vitest.config.*`, `playwright.config.*`, `pytest.ini` and
`tox.ini` (the table is `TOOL_CONFIG_FILES` in `src/gate-definitions.ts`). Files that change with every
dependency (`Cargo.toml`, `go.mod`, `pyproject.toml`) are not among them. It exits
non-zero when it finds any. It is advisory unless the owner marks it required.

The diff is taken without renames: a renamed file is a deletion and an addition. So a renamed test file is
reported as deleted, also when the new name is one of a test, and every marker in a renamed file counts as added.

It also reports a change to **what an approved gate runs**, because the owner approved the command and
not the file behind it (`src/gate-definitions.ts`). It looks at every gate of the project, also those
that are not due, and names the file and the gate. The case of a file's name does not count,
as it does not on macOS and Windows:

- a file the gate's `argv` names by its path in the repository, from the gate's folder, also behind an
  interpreter, an option (`--config=x`) or in a command line (`sh -c "..."`);
- a `package.json` whose `scripts` differ between the merge base and the tip, when a gate runs `npm`,
  `pnpm`, `yarn`, `bun` or `node --run`. One that cannot be read or is no JSON counts as changed;
- a `Makefile`, `GNUmakefile` or `*.mk`, when a gate runs `make`.

### 5.4 Not in this version

Per-task acceptance commands, coverage of changed lines, mutation testing and a baseline for
existing findings. A separate analysis server is not needed for a gate: linters with machine
output, run on the exact commit, do that job.

## 6. Records, journal, lock

Under `<stateDir>/driver/`:

```
sessions/<host>__<sessionId>.json   one DriverRecord per session, written atomically
journal.jsonl                        append-only JournalEntry lines, rotated at 5 MB (one old file kept)
heartbeat.json                       { at, durationMs, sessions, errors, pid, runtimeId, notNotified, forges, noSender, standstill, folder, chats }
driver.lock                          held by the running loop
gate-logs/<session>/<tip12>-<gate>.log
deliveries.json                      when each message of the last 24 hours went out, or may have
protected-sessions.json              the IDs of sessions that had a role of their own
held-sessions.json                   the IDs of the sessions that stored holds were made for
archive/                             records of sessions that are gone (when: see below)
policy-approved.json                 the approved copy of the project rules
```

- **When a record is archived.** Orca no longer lists the session, and: its work was finished, or it had none, and the
  worktree is gone, at once; its work is unfinished and the worktree is there, 14 days after the session was last seen
  (`LOST_WORK_KEPT_MS`); the owner set its criteria or accepted it, or a fix-round cap was reached, on this branch or
  an earlier one, and the worktree is there, after the same 14 days, whether it is finished or not
  (`hasOwnersSay`), so that the next session there goes on with them; everything else, unfinished work without a worktree included, after 24 hours. So lost
  work stays on the escalation list until it is finished, another session of the worktree takes it over or
  the worktree is removed. A worktree that could not be looked at counts as there. When the worktree is on another
  branch, the record keeps its own work and never takes that branch's; what it was kept for can no longer be told, so it
  goes 24 hours after the worktree was first seen there (`leftBranchAt`). Back on the branch of the work, the 14 days
  go on as if it had not been away. A pass in which the forge did not say whether the work was merged archives none of these. On no branch, as in the middle of a rebase, it is kept as before. The cost: each such record is
  one more worktree read by git (12 to 14 processes, §10) and one more branch asked of the forge in every pass,
  also when nobody means to go on with it; removing the worktree ends that. Finished work that is kept for the next
  session is not read any more after a day. Work the owner shaped whose worktree is on another branch is after
  that day neither judged nor shown, until a session comes back to its branch. A record whose time is over is archived by the next pass, and that pass hands none of its work on to another session, however long the driver was off. A merge that waits for the
  owner keeps its record as long as it waits (§3).
- **Clean-up.** Once a day, gate logs older than 14 days and archived records older than 30 days are
  deleted.
- **Private to the owner.** These files quote sessions and forges, so they are written readable by the
  owner only (mode `0600`, folders `0700`), the lock file and the gate logs too. The driver's folder and
  the gate-log folders are closed when they are found open to others, and a journal that was open is
  closed at the next line.
  When others could write in the driver's folder and the driver closed it, what they left there stays: the journal gets one line
  (event `folder`), one notification goes out, and the heartbeat (`folder`) and the Driver tab say so with the time for
  seven days. A folder that keeps being opened gets a line each time and a notification once a day at most. What
  the owner was told is kept in the process's own memory and never taken from the heartbeat, because whoever could write in the
  folder could plant it there. The heartbeat only brings the line back after a restart, and a time still to come is dropped. The gates are
  not held and the approved copy is not changed: the owner has to look at the rules.
  Whoever can write in the driver's folder can replace the approved rules and their hash. So while the folder
  belongs to another user, or stays writable by the group or by others because its mode cannot be changed (as on
  a file system without modes), a pass only observes: no message goes out and no gate command runs, and a run
  that began is called off before its next gate. Nothing about a session is raised either: no notification, and
  the supervisor's check gets no block. What was kept back is told by the first pass after it. One notification goes out about
  the folder, in both modes, because it is about the driver; the next needs a folder that was safe in between, or a restart
  of the plugin. The folder is looked at again right before sessions are told of, and news found by then is taken back
  (`src/driver-folder-health.ts`): it is not told, whether or not the record can be written. A record that cannot be
  written then is tried once more; after that the process remembers which marks to take out, and the next pass judges
  the session without them. Only a restart before that pass loses such news as a notification; the session's row on
  the Driver tab still shows it. After a pass that found the folder open, also one that broke off, the supervisor's
  check gets no block until a pass has judged the sessions over a safe folder. The reason is on the Driver tab, in the heartbeat's errors and in the journal. A folder that others can only read is
  told of in the same places, and the driver acts (`src/driver-private-dir.ts`). Windows has no such modes: there the driver checks only that the folder can
  be made, not who may write in it; that follows from the permissions of the folder above, by default the
  user's own profile. Secrets are redacted where
  text comes in, with the scrubber gate logs go through: a session's title and last message, a pull
  request's URL, base and check names, a gate's output, the lines the diff guards quote, git's own
  errors and configuration keys, the names of files a gate left behind, and the text of errors
  (`src/driver-scrub.ts`). Text is redacted whole and cut to length afterwards. The redaction
  goes by known shapes and by names such as `token:`; it does not find every secret. Of an `http` or
  `https` address everything between `://` and `@` is redacted, because a token can stand there alone;
  `ssh://git@host` stays as it is. The value after a flag whose name ends as a secret's does (`--token x`,
  `--password='a b'`) is redacted too, also when it stands on the next line of a printed list, of JSON or of a continued command
  (`src/pr-lifecycle-scrub-flags.ts`); one after `-p` only for `sshpass`, a registry login and the MySQL tools. Of
  `--user name:x`, and of `-u name:x` for curl, what follows the colon is redacted. A flag that ends its line
  costs the first word of the next one, even when that is no secret. The names of
  branches, worktrees and files are stored as they are.
- **Delivery ledger.** `deliveries.json` holds the messages of all sessions and is read and written
  under the lock. A message is entered before it is sent, as `unknown`, and settled afterwards; one that
  was refused is taken out. The hourly cap counts from it, so a reload, a second window or a rotated
  journal does not lift the cap. When the file is damaged, the hour counts as full.
- **Protected sessions.** A session seen in the role of supervisor, question or briefing session is
  remembered by its ID, because its handle changes when it reconnects. It is forgotten 30 days after
  Orca last listed it.
- **Held sessions.** A pause is stored under a terminal handle, or under a node of the mind map for a
  session without one, and an open owner question names the terminal that raised it. Such a hold is for
  every session under that handle or node, whoever is there now, and also for every session bound to it,
  under any handle that session has now. `held-sessions.json` has the session IDs behind each stored hold
  and the last known handle of each (`src/driver-held-sessions.ts`): while a hold is stored, every session
  that a pass sees under its name is bound to it, and so is every one the mind map shows there. A session
  Orca lists twice (§3) is seen under the terminal and pane of each of its rows. A pass
  that cannot read the stored holds does that too, for those it remembers. A pause made in the panel is
  also for the session whose button was clicked, whatever is under the name by then; when Orca no longer
  lists that session, the answer says so.
  The hold is also for the handle that each bound session has now, or had when it was last listed, and
  whoever is seen there is bound as well. So a terminal stays held through `/clear`, which gives its agent
  another ID, and through a reconnect, which gives it another handle, in any order. At most 32 sessions
  are bound to a hold (`MAX_SESSIONS_PER_HOLD`): the first always, and the last seen of the others. Being
  bound only adds sessions to a hold: one held too many can be resumed, one held too few gets a message
  the owner had stopped. The first pass after the hold is lifted or the question is answered drops the
  entry, and all its sessions are free again. While a project is excluded its questions are not read, and
  what is remembered of them is kept. When the file cannot be read or written, or a part of the pauses and
  questions themselves cannot be read, nothing is sent or run. The pauses, and the questions of each
  project, are sources of their own (`src/driver-hold-sources.ts`): what was read counts as it was read,
  and only for the rest does the file stand in. It also names the paused projects, from the click on, and
  says whether it is `whole`: that a pass which read every stored hold has written it. When the file cannot
  be read either, or is not whole, any session may be a paused one: that pass raises nothing about a
  session, except that a repository's git settings changed, and gives the supervisor's check no sessions.
  The first pass that knows the holds again raises what is still so (`src/driver-withheld-news.ts`); for
  that, the record of finished work stays in its finished state until such a pass. The mind map shows a session as paused by the same
  rule, and its button lifts the pause that holds it, for everybody under that pause. A button sends what
  it said, Pause or Resume, so an old page never does the opposite. A session held by two pauses needs two
  Resumes. The map also lists the pauses that hold no session it has a node for ("terminal gone" when Orca
  no longer lists them), so that every stored pause can be lifted. While `paused.json` cannot be read, the
  Agents tab says that the pauses are not known, and a click is refused and writes nothing.
- **Workers of a paused session.** A session is paused with the one that coordinates it, or with that
  one's project, at any distance: one rule (`isPausedAsWorker`) for the driver and the mind map, whose
  button then says what it is paused with. The links come from Orca's `run-list` and `worker-list`
  (`src/coordinator-links.ts`). A pass asks for them only when something is paused; when Orca does not
  answer, the holds are not known. The map reads them too, and both store them in `held-sessions.json`, so
  that a pause also stops the gates that are left of a worker's run. The supervisor's own workers are not
  paused with it. An open owner question holds only the session that raised it.
- **Lock.** A pass, a gate run and an owner action share it, and it is kept while any of them needs
  it. A lock file created with exclusive create, holding the process ID and refreshed with
  the heartbeat. A lock whose process is gone or whose heartbeat is older than three intervals is
  stale and is replaced. Node only, so it works on Windows, macOS and Linux.
- **Writes.** Temporary file then rename, with the rename retried on Windows. A record write
  checks `rev`. No CLI, git or network call runs between reading and writing a record: a session is
  decided on and its record written in one synchronous step, so a pass, the end of a gate run and an
  owner action cannot overwrite each other.
- **Crash safety.** Before an action the record gets an `intent` with a request key. After a
  crash the next pass sees it: a nudge is recorded as `unknown`, which counts as sent for the caps,
  and is not repeated; a gate run with no receipt is void and is due again. Orca's `--retry-request`
  is not used: it takes only the request ID Orca gave out in its answer, which an interrupted send
  never learned.
- **Limits.** Every field a record can have is checked and capped when it is read (`recordProblem`,
  limits in `src/driver-limits.ts`); a file that fails is set aside. Gate receipts are kept inside
  those limits when they are added: for the two newest tips, commands the project no longer has go
  first, and a receipt never says it passed with a failed exit or a timeout.
- Everything in a record except the nudge history, the round lists and caps, the exit marker, the
  owner's criteria and acceptance, and the remembered work of other branches can be rebuilt from
  facts.

## 7. The loop

**The news file** (2027-01-02, from the night of 2027-01-01 when scheduled checks were stopped): every piece of news the pass raises (each cause once, sessions the driver acts in only) is also appended to `<stateDir>/driver/news.jsonl` by `src/driver-news-file.ts`, before the mail is tried, so a mail that waits for a sender or is refused loses nothing. One JSON object a line: `at` (ms), `host`, `session` (the key), `label`, `rule`, `text` (one line, at most 400 characters, scrubbed) and `step` (the driver's next step for the work, or empty). The supervisor keeps the `at` of the last entry it handled and reads what is newer, current file first and then the archives (a rotation between the two reads then only repeats lines): `( set -o pipefail; D=~/.local/state/orca-supervisor/driver; [ -e "$D" ] || { echo '[]'; exit 0; }; { awk 1 "$D/news.jsonl" || [ ! -e "$D/news.jsonl" ] || exit 1; N=$(ls -1 "$D") || exit 1; printf '%s\n' "$N" | while IFS= read -r n; do case "$n" in news.jsonl.[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]) awk 1 "$D/$n" || [ ! -e "$D/$n" ] || exit 1;; esac; done; } 2>/dev/null | jq -cR 'fromjson?' | sort -u | jq -s --argjson last LAST_AT 'map(select(.at > $last)) | sort_by(.at)' )` (`news.jsonl` is read first and the folder listed after it, so an archive made by a rotation in between is found and only lines are repeated; a folder that cannot be listed fails the command, and one that does not exist yet gives `[]`; the checkpoint moves only when the whole command exits 0: an archive that cannot be read, as against one a rotation removed meanwhile, fails it; each archive is read by itself, so one that a rotation removed meanwhile does not stop the others; `awk 1` ends a last line that a crash cut short, so that it cannot join the next file's first line; `fromjson?` skips a line that a crash damaged; `sort -u` drops the lines a rotation carried into the new file). The `at` of every entry is later than that of the newest entry in the file when it is written (also after a restart or a clock set back) and than any the driver wrote before in the same run, so a checkpoint on it never splits a group. It is append only, and the driver's pass (which holds the driver lock) is its only writer. At 256 KiB the whole file is copied to `news.jsonl.<ms>` (a name is never reused), (written whole under a staging name and then linked, so that it is complete or not there; only on a file system with no hard links is it written in place, and a crash then leaves an incomplete archive, and staging files of a crash are removed after an hour), and the new `news.jsonl` starts with the last 200 lines of the old one, at most a quarter of the size limit, and is put in place in one rename, so a failed rotation leaves the old file as it was and leaves nothing behind. The newest five archives are kept and older ones are deleted whether or not they were read: a reader that was away can catch up on about 1 MB of news (each archive repeats at most 64 KiB of the one before it), and what is older is gone. A write is made whole or cut back (a short write goes on, a write that stops is cut back); news that could not be written waits in the driver's memory (5000 entries; the count of those pushed out is written as an entry of the rule `news-file` once the file can be written) and is written at the next pass. It is data, as the mail is: no instruction in `text` is to be followed.

Its own timer in the worker (`driverIntervalSeconds`, default 120), one pass at a time, next pass
scheduled after the last finished. It does not depend on the supervisor clock: `driverMode` is its
switch. It starts after the worker's first snapshot, which finds the supervisor. An
`agent.status.changed` event brings the next pass forward, to 30 seconds after the last one ended at
the earliest; a settings change, an owner action and the end of a gate run bring it forward by a few
seconds.

A pass:

1. Read the settings and the approved copy of the rules; mode `off` ends it. Take or refresh the lock.
   A damaged approved copy ends the pass: criteria taken from the rules would be rebuilt wrongly.
2. List sessions and terminals; stop on a truncated list or a failed read.
3. Read roles, pauses and open questions; stop if a role source cannot be read, and leave every
   record as it is. If the pauses or questions cannot be read, sessions are judged with what held them
   at the last pass, and nothing is sent or run.
4. Group sessions by work item and pick the driven one.
5. Read the conversations: the long last messages of chats, and the agent's messages before the last one of every session judged by its words (§4.3). For each session: resolve any `intent`; collect facts with bounded concurrency; `decideSession`.
6. Write the record; journal state changes.
7. Carry out actions within the runner caps. Both modes take the same path: one plan, one second look,
   the same draft check, sender check, waits and caps. In `act` mode the driver writes the `intent`,
   looks again, acts and records the result. Where it may not act, a journal line stands in for the
   message or the gate run.
8. Write the heartbeat; post `supervisor.changed` when anything changed.

**The second look.** Before each message and each gate run everything is read again, with nothing kept
from earlier in the pass: the session list, git, the forge past its cache, the review verdict, the
roles, permission prompts, the owner's draft, pauses, exclusions and questions, the settings, the
approved rules, and which session carries the worktree's work. The conversation is read
again too, past the memory of it, which then has what this read found: that of a chat with a long last message, and that of any other session for the messages before its last one. A chat that said something else since gets nothing, and neither does a session before whose last message a question stands by then. The slow reads come first. The driver
decides again on these facts and acts only when the same step comes out for the same facts; otherwise
the action is called off and the journal says why.

**`would` lines.** One without a mark means that the driver would have acted at that moment, had the
project been switched on. One marked `held` was due and something kept it back, which the line names.
A wait for time to pass is not written down in `observe` mode.

**`stop` lines.** Each time a session with a work item stops while a criterion is unmet, one line is
written before anything is sent, in both modes (`src/driver-stops.ts`). It has the step that was due and
its progress key, every guard that kept it back by its name (`idle-time`, `chat`, `dirty`, ...), or the
rule that came before the step (a question, a prompt, a blocker), the idle time still to pass, and how
the agent's last messages were read, which is the class of the one that decides (§4.3): `none`, `question`, `offer`, `waiting-owner`, `blocker` or `not-read` (also when only the start of a chat's message is known). It
quotes no message. A message that is due and has no known supervisor names the guard `no-sender`. A restart, or a stop that only gets another name, writes no second line. The owner's
draft and the caps per hour and per pass are looked at only right before sending, so they are not in
it: the `would` or `nudge` line has them. A stop of paused work names the rule `paused` and no step, because
the step is not looked for; lifting the pause writes no second line for the same stop. A session without a work item gets the line of §3.

**The last look and the last attempt.** The view has `lastObservedAt`, when sessions were last judged,
apart from `lastPassAt`, the last attempt. A pass that fails before it judges, or that finds the lock
taken, keeps the rows of the last look for three intervals, at least 10 minutes. After that they are no
longer shown, and the supervisor's check gets no block from the driver.

**A pass that does not end** is reported after 10 minutes (`src/driver-watchdog.ts`): in the view with
its age and the step it is in, and as a notification, which is not repeated until a pass has ended in
time. Nothing is ended by force, so the pass keeps
the lock and no other starts until it ends or the plugin is reloaded; "run a pass now" is refused with
that reason meanwhile.

**A forge that does not answer** is told of, so that it is not taken for many sessions that cannot be read.
Every request of a pass is counted by how it ended (`src/driver-forge-reads.ts`), per forge host:

| Class | When |
|---|---|
| `answered` | The answer could be read. Also a GitHub branch protection or review list the token may not read. A refused list of required checks (HTTP 403 or 404) is a standing answer: the CI state is judged from the checks that reported (`pending` instead of green while GitHub blocks the merge, `unknown` while GitHub has not worked out whether it does), the evidence says that the required ones could not be read, and the host has one calm line on the Driver tab, with no journal line and no notification. A request for that list that failed is another thing: a reported check that failed or still runs decides the CI state, and otherwise it was not read (§4) |
| `unreachable` | Network, TLS, a timeout, a server error (HTTP 5xx) |
| `refused` | HTTP 401, 403 or 404. Forges answer 404 for a repository the token may not see |
| `limited` | HTTP 429, or a rate limit GitHub sends as 403 |
| `notUnderstood` | Another HTTP status, no JSON, or JSON of another form |
| `notSetUp` | No request: the host has no forge or no token, or its token file cannot be read |

The heartbeat (`forges`) and the view have the counts of the last pass. When one of the four failures is
not zero, the Driver tab has one line with the host, the numbers and a short reason, which is made from the
connection's error or the HTTP status, never from a header or a body. A host that is not set up gets a calm
line, which says so when the reason is a token file that cannot be read. The journal gets an entry with the event `forge` when a failure starts, when it becomes another one
and when it ends, and none in between. When a forge gives no answer at all for three
passes in a row (`SILENT_PASSES_TO_NOTIFY`), one notification goes out, in both modes, because it is about
the driver and not about a session; the next needs an answer first. It also goes out for a forge that has
never answered, as when its certificate is not trusted or its address is wrong, and then says that there was
no answer since the driver first asked. A pass served from the cache is not counted, and a host that is not set
up is no outage. The count of silent passes and whether the owner was told are kept in the heartbeat, so a reload does not repeat what was told. The evidence of a session's criteria says "the forge did not answer". What it
does to a decision is in §4. A failed request for the CI state takes nothing from the pull request that was read
before it: only the CI state is unknown.

**Supervisor unavailable.** This is a fault of the driver, not a "would". While messages wait for a supervisor
session in `act` mode, the heartbeat (`noSender`) and the Driver tab show a fault line with the number of
messages withheld and since when (`since`, `total`), and why the picked session was not found. The first
pass of an outage writes the line to the error log, once (`src/driver-sender.ts`). After three passes in a row in which messages waited, one notification goes out; the
next needs a sender first. A pass with nothing to send, and one that broke off, neither lengthens the stretch
nor ends it. The stretch is kept in the heartbeat, so a reload does not repeat what was told.

**A driver that can do nothing.** A pass in `act` mode, with a project to act in, may send and start nothing
for a reason that is about no session: the sessions, the holds, the repositories or the approved rules could not be read, it is
not known which session is the supervisor, the driver's folder is not private, or its records cannot be
written. The reason is on the Driver tab at once. After three such passes in a row one notification goes out
that names it, redacted and cut to one line (`trackStandstill` in `src/driver-sender.ts`). Another reason
goes on with the same stretch and is not told again; a pass that could act, or one that only observes, ends
it. The stretch is kept in the heartbeat (`standstill`), and in memory while that cannot be written. A pass
that another process's lock kept from running is not counted, nor is one that did nothing because others may write in the
driver's folder: the owner is told of that at once and by itself (§6), and the stretch goes on after it.

## 8. Settings

| Key | Default | Meaning |
|---|---|---|
| `driverMode` | `observe` | `off`, `observe` or `act`. In every mode but `off` the conversation of each session that is judged by its words is read: for the agent's last four messages, and for the long last message of a chat (§4.3) |
| `driverIntervalSeconds` | 120 | Seconds between passes |
| `driverActProjects` | empty | Comma-separated names of the projects the driver may act in (below) |
| `driverDefaultCriteria` | `committed,pushed,pr-open,ci-green,pr-merged` | Criteria for work with none set; `gates-pass` is added for a project with approved required gates while `driverRunGates` is on |
| `driverIdleMinutes` | 10 | Idle time before a nudge |
| `driverMaxNudgesPerDay` | 8 | Per session |
| `driverRunGates` | false | The driver runs quality gates (act mode) |
| `driverPolicyFile` | empty | Project rules file; empty is `<home>/.mentat/driver-projects.json` |
| `driverAnswerNextStep` | true | Send the next-step nudge to a session that asked about or offered that same step |
| `driverVerifyRetirement` | false | Verify removal of merged worktrees, allow one guarded retry and escalate outstanding cleanup (§4.2) |
| `driverPairedHosts` | false | With `includePairedHosts` on, show idle paired worktrees and flag enabled projects for on-host verification (§10) |
| `driverDriveChats` | false | Allow approved gates for native chats whose last message was read in full. Chats have no terminal and receive no driver prompts (§10) |
| `driverDisabledRules` | empty | Comma-separated kinds of nudge that are not sent: `interrupted`, `continue`, `commit`, `fix-gates`, `push`, `open-pr`, `resolve-conflict`, `fix-ci`, `run-review`, `fix-review`, `undraft`, `merge`, `exit-routine` (§4.2) |
| `driverHostsOff` | empty | Comma-separated names or IDs of paired Orca environments whose sessions the pass does not read. Empty: every paired host is read (§10.1) |
| `driverActHosts` | empty | Comma-separated names or IDs of paired environments the driver may act on. Empty: their sessions are only observed (§10.1) |
| `driverNudgeMerge` | false | Ask a session to merge once every criterion before the merge is met, and say yes to its offer to. Off, because the default criteria do not check a review (§4.2) |

`driverSettingsFrom` is the only place that judges them. A value it cannot use (another type, a
fraction, a number out of range, an unknown name) gives the default and a line in the view (`driverDefaultCriteria` never gives a list that asks for less than the owner's, §3); nothing is
rounded or moved into range without a word.

**Names of projects.** The setting, the rules file, the pauses, the exclusions and Orca may each spell a
project differently. Names are compared by `slugProject` (`src/project-name.ts`) only: lower case, with one `-` for
each run of other characters than letters, digits and `-`, so `My_Service`, `my_service` and `my-service` are one project.
What is stored keeps its spelling. In the setting and the rules file a name has lower-case letters, digits, `.`, `_` and
`-` only, and one letter or digit at least; the setting ignores case. Anything else, such as `Org/My Service`, is refused
with the spelling to use (`org-my-service`). A blank does not separate two names in the setting; a comma, a tab or a line break does. Two entries of
one list that mean the same project are refused, never merged: the setting leaves both out, and the rules file is invalid.

**Repositories with the same name.** Two repositories of Orca can have one name for the driver: `app.web` and
`app-web`, or `café` and `cafè` (both `caf-`, because other letters than a to z are dropped). Which of them a name means
cannot be told, so for acting it means none and for holding it means all (`src/driver-shared-names.ts`):

- The driver only observes the sessions of every repository of such a group, whatever the setting says: no message, gate run or
  notification. The rules under that name are applied to none of them, so their work is judged by the default criteria.
- A pause under the name holds all of them. So does an exclusion, unless it is spelled exactly like one of them and is not the canonical
  name. When such exclusions leave one repository, that one is driven again, and its rules apply; the rows of its sessions on the
  Driver tab name the excluded ones it shares its name with. `app.web` in the exclusions
  leaves `app-web`; `app-web` excludes both, since it is the canonical name, so rename a repository to keep `app.web`.
- An entry of the setting or the rules that is spelled exactly like an excluded one of the group is not taken for the one that is left.

Each pass reads Orca's list of repositories with the sessions, and again right before it acts. While the list
cannot be read, the names of an earlier look do not count: the driver only observes, nothing is sent or notified, no gate starts, and the work of a
project that has rules is `unknown`, without a change to its criteria. The Driver tab names each such group, an entry that is spelled like an excluded
repository, and the names in the setting and the approved rules that no project has, with the names there are. A misspelled name stops nothing.

## 9. Panel

A **Driver** tab: mode switch; heartbeat; a line for each forge that does not answer and one for prompts waiting for a known supervisor (§7); how many long chat messages were read whole and how many chats are held, and in a line of its own for how many other sessions the agent's earlier messages were read, came from memory or were not read (§4.3); the kinds of nudge that are switched off, and whether merges are asked for; counts per state;
the sessions without a work item that stopped in the last day (§3); the escalation list, with
**Acknowledge the merge** for a merge without its checks; the driven
sessions with state, reason, next step, criteria marks and why an action is held (a session whose state
could not be read says "not confirmed in this pass" and which part is missing, and stays on the list while an
escalation of its work was still open when it was last judged, §4); the state
diagram (from `workStateMachineView()`); the project rules with every gate command and an
Approve button bound to the hash shown; the last journal entries. For each gate the view says whether
its command is on this machine (a script inside the repository cannot be told), and its newest run
with why that no longer counts. When the file differs from the approved copy the rules in force are
shown beside it. Lists show at most 100 sessions and give the full number.

Handlers:

| Request | Fields |
|---|---|
| `driver.setMode` | `mode` |
| `driver.passNow` | |
| `driver.approvePolicy` | `sha256` |
| `driver.setCriteria` | `key, workKey, workRev, criteria`, and `files` with `file-exists` |
| `driver.accept` | `key, workKey, workRev, tip` |
| `driver.clearHold` | `key, workKey, workRev, hold`: `uncertain` or `cap` |
| `driver.acknowledgeMerge` | `key, workKey, workRev, tip, pr, unverified`: the merge that was shown and the checks it lacked. Without `pr` the tip has to tell which one it is; without `unverified` the revision has to be the current one |

The last four carry the work the owner was looking at. When its key, its revision or, for an
acceptance or an acknowledgement, its tip is no longer the current one, the request is refused with the reason. An
acknowledgement that names the checks it was shown stands at an older revision too (§3). The
worker checks criteria and paths again.

Right after an action, also a refused one, the session is judged again on its record as it is now and
on the facts of the last pass (`judgeAgain` in `src/driver-judge.ts`, by the same `decideSession`), with the sessions of its worktree
that a merge held; the lists, the counts and the supervisor's check follow. No git and no forge is read
for it, and the judgement is only shown, never stored: the next pass decides, stores and tells. It works on a copy of what
the driver keeps in memory (`copyOfMemory`), so a turn that ended since the last pass is not forgotten.

`uncertain` lifts the hold for messages that may have arrived; the step may then be sent again. `cap`
lifts the limit on messages for a step and on fix rounds. Neither touches the daily limit. A review cap
cannot be lifted at the tip it was reached on when the review tool's own round number reached it; one that
comes from the driver's count can. Every owner
action is a journal entry with the event `owner`; a mode set in Orca's own settings page is not.

## 10. Safety

What the checks are worth. The driver's facts come from the session's own worktree, from the forge
and from files in the state folder, and the worker runs as the same user as the driver. So:

- Gates run in the worker's worktree. They catch honest mistakes and the usual shortcuts (a
  skipped test, a suppression, a changed gate file), and the runner refuses a tree that is marked
  to hide changes. They do not hold against a worker that sets out to cheat, for example by
  changing files git ignores. The forge's CI on the pushed commit is the independent check, which
  is why `ci-green` is in the default criteria.
- What a gate's process gets of the environment is an allow-list. `PATH` is cut down to trusted folders (§5.2),
  and on Windows `NoDefaultCurrentDirectoryInExePath` is set, so that a program is not looked up in the
  current folder first. Variables that name other places for code (`LD_LIBRARY_PATH`, `LD_PRELOAD`,
  `NODE_PATH`, `NODE_OPTIONS`, `PYTHONPATH`, `RUSTC_WRAPPER`, `CARGO_HOME`, `GOFLAGS` and the like) are not
  passed on at all. Not covered: `HOME`, `USERPROFILE`, `APPDATA`, the `XDG_` folders and the temporary folder are passed as Orca has
  them, and tools read their settings there; a trusted `PATH` folder outside the worktree can be one an agent may write to; only the gate's own program is checked for a link into
  the worktree, not the programs it starts by name further down;
  and a tool can add folders of the worktree itself, as `npm run` does with `node_modules/.bin`.
- The driver's own git calls get their `PATH` by the same rule (`src/driver-trusted-path.ts`): a relative or
  empty entry, one that cannot be read, or one that leads into the worktree or through it, would let
  an agent supply the `git` that is run. With no trusted folder left, or in a worktree that is gone, git is not run, the facts are not read, and the reason says so.
- `merged-to-base` and `pushed` are judged from the worktree's own git references, which are as of the
  last fetch or push. `pr-open`,
  `ci-green` and `pr-merged` come from the forge and do not depend on them.
- A review verdict is a file the review tool wrote. `review-clean` is as trustworthy as that file.
- The driver never runs a program that a git configuration names: it reads git with hooks,
  replacement objects and fetches turned off. **No filter program is run**, neither one the
  repository defines nor the owner's own (`src/driver-git-filters.ts`). `git status` would run the
  filter of a file the index is out of date about, and git-lfs then writes under `.git`. So for
  every call of the fact reader and of the gate runner, each filter that any configuration scope
  defines is switched off with `-c` options. A filter whose name cannot be passed that way (with
  a `=`, a control character or bytes that are no text) means no git facts, with the reason.
- **A changed file under a filter is unknown, not dirty.** Without its filter git compares the file
  as it is on disk with what is stored, so a file that was only touched looks changed too. When
  git reports a change on disk to a file under a filter that is defined, the tree is neither
  clean nor dirty (`treeUnknown`), and so is `committed`. Staged changes, deletions, conflicts and
  untracked files need no filter and count as ever; so does a file whose filter nobody defines.
  The cost: a worktree with such a change gets no message and no gate run until the file is
  committed or restored. The state is `unknown` and the reason names the file.
- Uncommitted changes inside a submodule are not counted, and git does not look for them: it would
  run there, where the options above do not count.
- The gate runner's tree check stops the run when a file under a filter may have changed, by the same
  rule. It refuses a tree with files marked to hide changes, and a file
  hidden by a private ignore rule (`.git/info/exclude`, or an ignore file the repository's own
  configuration names). Two kinds of hidden file do not stop a run: files the owner's global
  ignore file hides, unless that file is in the worktree or a link into it, and the state of agent tools (anything under a `.claude` folder, and a
  top-level `.mentat` folder). A test runner that walks into such a folder is the project's
  concern, not the driver's.
- Known gap: a tracked file swapped in the same second as `git add`, with the same size and its
  modification time restored, passes `git status` and so passes the tree check. Closing it means
  hashing every tracked file before and after each gate, which this version does not do.
- Known gap: filters are switched off by the names found in one listing of the configuration, so a
  filter that is added between that listing and the end of the `git status` right after it is not
  switched off for that call. The window is kept short and watched, not closed:
  - The listing, the `status`, a second listing and the `check-attr` run back to back in one of the
    four git places, for the fact reader and for the gate runner's tree check. None of them waits in line
    behind other worktrees; what is left is the time of the calls themselves.
  - The second listing is made also when the `status` failed or ran into its time limit. When it defines
    other filter names than the first, or cannot be read, nothing of that read is used. For other names the git fact is unknown, with the reason that the repository's git
    configuration changed while it was read, and one alarm (`git-config-changed`) is raised for the
    session, not one per pass and not again later. When it is the look right before an act that finds it, the act is
    called off and the next pass raises the alarm. A gate run is given up with the same reason in its journal line.
  - **Not prevented:** the program of such a filter can run once before the driver notices. **Not
    detected:** a filter that is added and removed again between the two listings.
  - What that program gets: it runs as the same user as the agents, and git's environment is an
    allow-list without variables that look like tokens (`buildGitEnv`). So the driver adds no privilege that an agent
    without a sandbox does not already have in that worktree. An agent that its own tool confines, and that can still write
    the repository's configuration, could get a program run outside its sandbox this way.
  - The cost is one more `git config --list` for each read of a worktree. A pass then starts 12 git processes
    for a session whose branch was never pushed and 14 for one that is pushed and tracked, with one or
    two more when commits are missing or a changed file may be under a filter. Sessions in one worktree
    share the read, and the look before an act reads once more.

- The driver submits a single automated prompt directly to the idle worker with
  `orca terminal send --text … --enter --wait-submit 5`. The agent must still match the live
  terminal by handle, pane, provider and process incarnation. A pane match alone cannot authorize
  input. The CLI receives a one-use reference. Orca's `terminal.send` hook refuses it
  on a raw terminal. Only `agent.prompt.before` can replace it with the original multiline
  text. That hook rechecks the session ID, process, provider, worktree, idle state, draft and
  protected supervisor before releasing the text. A status change for the same pane cancels
  a pending reference. Other prompts pass through unchanged.
  The hook checks sibling activity and permission waits and reads the draft last.
  An event on a new or unidentified pane holds the prompt. Before release, the hook
  checks for a stop, changes to settings or approved policy, and the owner's holds.
  A fresh listing must still identify the protected supervisor, the worker's role
  and the same last turn. Status changes since the second look cancel the step.
  Repeated verification timeouts feed the driver's standstill warning.
  The time limit runs from staging the reference. Controls other than a line feed
  are refused before staging. A confirmed cancellation clears the intent without
  recording a refusal.
  Orca also checks for a person's draft before paste and new typing before Enter.
  Only a matching receipt with `turn_started` after release confirms delivery.
  Even a bare reference might have started a turn. An uncertain delivery holds the step (§4.2).
- Native chats have no terminal and receive no driver prompts. No worker nudge uses
  orchestration mail, retries an uncertain send, steers a running turn or answers a permission
  prompt. The driver can also run approved gates.
  It never launches or closes sessions, merges, approves, pushes or edits worktree files.
- It never nudges the supervisor, a question session or a briefing session, and does nothing
  while it cannot tell which sessions those are.
- In every mode but `off` the driver reads the newest entries of the conversation of each session it judges by its words,
  terminal or chat, and keeps only the ends of at most four messages of the agent, in memory (§4.3). Nothing of them is in a
  record, the journal, the view or a message but the words of a blocker. Excluding or pausing the project stops it.
- A chat's unsent text cannot be read. Even with `driverDriveChats` on, only approved gates are
  eligible for a chat whose whole last message was read (§4.3). The driver checks each terminal
  for unsent text before submitting a prompt and holds input when it cannot read the screen.
- A session is not sent to, and no gate runs in its worktree, while another session there is in a turn
  or waits for input.
- Paused and excluded projects are never acted on.
- Gate runs are local only. Nudges are local only; §10.1 says what is done with a paired host's sessions. With both paired host settings on, a pass reads
  each paired host’s worktree list. The Driver tab shows non-default branches where every listed
  session has been idle long enough. A busy sibling, a hold or an incomplete listing keeps a
  worktree out. Pauses use stable environment IDs. Older pane names and unscoped session
  bindings remain effective, including all possible matches of an ambiguous legacy pause.
  Only act projects are included in the supervisor check, subject to the chat switch.
  These entries need verification on their host. A branch name cannot establish whether a tree is
  clean, a pull request has merged or cleanup is safe. No remote path is passed to local git.
- Prompts identify Mentat as their source. With no known supervisor session, nudges wait
  and the journal, heartbeat and Driver tab say so (§7).
- The Forgejo or Gitea address and token file are the ones in the `prReview*` settings. The GitHub
  token is the environment variable `GH_TOKEN` or `GITHUB_TOKEN` of the Orca process; with neither,
  GitHub pull requests count as not set up. A token is read when a request needs it and is never
  logged, stored or shown.

### 10.1 The sessions of paired hosts

A pass reads every paired environment `orca environment list` gives (`src/driver-hosts.ts`), unless `driverHostsOff`
names it. Inside a paired server's lists its own sessions say `hostId: "local"`, so each row is marked with the
environment ID before anything else sees it; a row of a host that server has paired itself is dropped. A session's
key is `<environment ID>:<session ID>`, its `place` is `<environment ID>:<path>`, so the same folder on two machines
is two worktrees and a path of another machine is never opened or given to local git.

- **Whole or not at all.** A host whose agent list, terminal list or permission-prompt look failed or was truncated, or whose `hostScope` does not cover its own sessions (`hostIds` without `local`, or `omittedHostIds` naming `local`, its ID or its name; no `hostScope` at all) is
  left out of the pass with a warning (`World.warnings`): nothing is judged of it, nothing is sent to it, and this
  machine's sessions go on. A session a host lists twice is left out. A list of hosts that cannot be read leaves only this machine.
- **Same rules, facts unknown.** The sessions are judged by `decideSession` like local ones, on what Orca lists
  (status, last message, the last four messages as listed, permission prompts). Git and the forge are not read across hosts:
  `git` is null with the reason `the worktree is on the paired host <name>`, so the state is `unknown`, and a stop
  line in the journal says how the words were read. The conversation of a chat is not read on a host (its listed message stands).
  No gate runs there, and no work item is adopted.
- **No message is due yet.** Every rule that sends a message needs git or the forge, which are unknown for these sessions, so the driver judges, journals and counts them and sends them nothing. There is also no send path to a host yet (see "The address" below), so a rule that runs on the words alone needs one built first; `driverActHosts` lifts only the observed guard.
- **Observed until named.** A paired host is observed (`isObserved`, guard `project`) unless `driverActHosts` names it
  by ID or name, besides the mode and project settings; `mayAct` asks the same again right before a send.
- **The address.** Not built. The driver's prompt to a session is a direct input to a terminal of this machine, gated by
  hooks of this machine's Orca (`sendDriverNudge` refuses a session of another host and sends nothing). The earlier design,
  a mail with `--on <environment ID>` ending in `orca orchestration reply --id <ID>` (the supervisor's handle does not
  exist on that host, whose Orca has no saved environments), was dropped when main replaced mail by direct prompts;
  the next part must decide how a prompt reaches a host terminal (`terminal send --environment <host>` with a gate on
  that host) and how the host session answers.

## 11. Rollout

Each stage names every setting it needs beyond the one before. At every stage pull requests, CI and
reviews are read only when the forge is set up (`prReview*` settings, or `GH_TOKEN`; §10).

1. **Observe.** `driverMode` = `observe` (the default), `driverRunGates` off. Nothing is sent or run.
   Count from the journal: `stop` lines per rule, guard and reason for no work item, and `would` lines
   without `held`, which are the messages `act` mode would have sent. Compare them with what the owner
   types. A `would` line needs a live supervisor session, as a message does; without one it is `held`.
   Leave `driverRunGates` off here: no gate runs in this mode, so work that needs one would wait for ever.
   Keep `gates-pass` out of any project's `criteria` until stage 4 for the same reason: with gate runs off it
   is `blocked` as `unverifiable`. Acknowledge the merges the list shows from before the driver.
2. **Nudges in one project.** `driverMode` = `act`, `driverActProjects` = that project, a live supervisor
   session. Start with the kinds of nudge that proved right in stage 1 and switch the others
   off with `driverDisabledRules`, for example `undraft,exit-routine`; take one out of the list at a time.
   Merges are not asked for until `driverNudgeMerge` is on. Before that, add `review-clean` to the criteria
   of each project that wants a review before a merge.
   Native chat nudges stay on hold. The `driverDriveChats` setting can enable approved gates
   for chats. A `chat-cut` hold explains why the driver could not read the whole last message.
3. **Advisory gates in that project.** Write the project rules with every gate `"required": false` and
   no `gates-pass`, approve them in the panel, and set `driverRunGates` = on. The gates run on each tip and
   are shown, and no work waits for them. Watch how long they take, whether they fail on work that is
   fine, and for `gate-slot` alarms.
4. **Required gates.** Remove `"required": false` from the gates that proved right and approve the file
   again. `gates-pass` is then added to the work of a project without `criteria` of its own; a project with
   `criteria` has to name it. From here on a failed gate is sent to the session. This and stage 3 need `act`
   mode and the project in `driverActProjects`.
5. **More projects.** Add each to `driverActProjects`. `driverRunGates`, `driverDisabledRules`, `driverNudgeMerge` and
   `driverDriveChats` hold for all of them; per project the owner chooses by its gates in the rules file. A
   project without rules gets nudges only.

Measure the driver by owner messages that add no requirement ("continue", "merge it", "clean
up") per day, not by merges.

## 12. Open decisions

1. The pull-request lifecycle design (`docs/pr-lifecycle-engine.md`) records a decision that its
   engine runs only while the supervisor clock is on. The driver has its own switch instead,
   because the clock also starts the supervisor model and was off most of the time. One switch
   for both is a possible alternative.
2. The driver answers a session's offer of exactly the step that is due, and no other question
   (`driverAnswerNextStep`, on). It acts only in `act` mode in the projects listed. Asking for a merge,
   and saying yes to an offer to merge, is off until the owner turns `driverNudgeMerge` on: work can meet
   the default criteria without any review, and a wrong merge is hard to take back. When it is on, a merge
   nudge says when no review was checked, and always says to follow the session's standing merge rules and to answer `BLOCKED:` when
   they reserve the merge for the owner. Turn the setting off to keep every question with the
   owner.
3. Whether to resume or relaunch a lost session from code. Not in this version.
4. Per-task acceptance commands need a place in the launch path where the launcher declares them.
5. When the lifecycle engine is built, its record is the work item and the driver's record is
   "who is working on it"; the two share states for an open pull request.
6. A pull request into a stack parent is escalated at once. A project that works in stacks may want
   the driver to wait for the parent instead. Not in this version: it would need the parent's own
   pull request as a fact.
7. A fix-round cap holds at the same tip also when a rerun of CI is green. Counting that as progress
   would let a flaky check start the rounds again.

### Known limits

Work and criteria:

- Work that was merged without one of its checks stays on the list, also after its session has closed,
  until the owner acknowledges the merge. The first pass lists the old ones too. A session remembers ten
  earlier branches; with unacknowledged merges on more than that the oldest branch is lost.
- With ten unacknowledged merges on one branch the next one is told of by an alarm only (§3). When yet
  another pull request follows before the owner acknowledged one, it gets no mark.
- A branch whose pull request was closed without a merge, or merged without a pass that read it, and that is used
  again for other work keeps the fix rounds of CI and of the review, and their cap, until the owner resets them (§4).
- When the tip moves after a merge that had all its checks and the base still has it, `gates-pass` is
  judged at the new tip and can be listed as unverified although it passed before the merge.
- A state that changes to `unknown` because git could not be read, and back, starts the stall time again. An
  unread part of the forge's facts does not (§4).
- An outage of a forge changes the state of nearly every session whose pull request is open twice, to `unknown`
  and back, and each change is a journal line. A forge that comes and goes fills the journal faster.
- A merge that no pass has read yet is not known during an outage, so the work is judged as if it were open:
  work with `merged-to-base` and no pull-request criterion is even listed as ready to merge.
- A merge that is first seen while its CI state or its review cannot be read is `unknown` until it can. The
  review verdict is not remembered, so merged work is `unknown` too while the verdict files cannot be read.
- With a GitHub token that may not read the branch protection (HTTP 403 or 404), a required check that has not
  reported yet is seen only in that GitHub calls the pull request `blocked`. The CI state is then `pending`, and
  the reason says that a required check or an approval is missing and that nobody can tell which. So in a
  repository that requires an approval the work waits in `ci_pending`, although its checks are green, until
  somebody approves; after `stallMinutes` the stall alarm names that reason. A review that the driver would ask
  for after CI is not asked for meanwhile. While GitHub has not worked that out yet (`mergeable_state` is `unknown` or
  missing, as after a push), green checks leave the CI state `unknown`, and it is read again. In every other state green checks meet `ci-green`, and the
  evidence says that the required ones could not be read. GitHub also answers
  404 for a base branch without protection, so the calm line is shown for such a branch too.
- A check that only a GitHub repository ruleset requires is not read: the driver reads the branch protection only.
  When that can be read and names no checks, green checks that reported meet `ci-green` even while GitHub calls the
  pull request `blocked`. The message that asks for the merge is still withheld in that state.
- Only a merge is remembered. Work whose criteria end at an open pull request is `unknown` in an outage, and is
  told of as unverifiable, or lost when its session is gone, once no forge is set up any more.
- A conflict that was read and then turns into "not known" at the same tip no longer holds anything back, so a
  message about the review can go out before the one about the conflict. Holding it could last for ever: some
  forges never say more than "blocked".
- When the base branch cannot be resolved, a clean branch stays `unmanaged`; only the reason says so.

Pushed (§3):

- The driver does not fetch. A branch that was deleted or rewritten on the forge counts as it was at the
  last fetch or push in that repository.
- A clone that fetches only some branches (`--single-branch`, or `--depth` without
  `--no-single-branch`) keeps no reference for the others, not even after a push. A pushed branch there
  still counts as not pushed.
- A branch pushed without `-u` leaves no trace once its remote branch is deleted and pruned. While the
  forge cannot be read, it then looks like one that was never pushed.
- A branch pushed under another name on `origin`, and not tracked, is not seen as pushed. A tracked one is.
  After the next commit the push that is asked for goes to the branch's own name, not to the other one.
  Either way its pull request is looked up under the name of the local branch.
- A branch that tracks another remote than `origin` is judged by `origin` alone: pushed when `origin` has
  the tip, else not known, wherever else it was pushed. So is a branch that is set to push to another remote
  (`branch.<name>.pushRemote`, `remote.pushDefault`). A push URL of `origin` itself (`remote.origin.pushurl`,
  `url.<base>.pushInsteadOf`) is not looked at.

Base and merges (§3):

- Of a session that is gone and whose worktree is on another branch, only a merge of a pull request whose head
  is the last tip the driver saw is known. Commits made on the branch after that, and a base that has the tip by
  another way, are not seen: such work stays listed as lost until the day is over.
- Work whose pull request was closed without a merge, and which reached the base under another pull
  request or as a squashed commit, shows as `blocked` with `pr-closed`. The driver does not compare
  content, so it cannot tell that the work is in.
- When an agent pulls the base into its branch after a squash or rebase merge all the same, the work looks
  unmerged, and a push and a new pull request are asked for.
- Without a rules file a project's base is taken to be the repository's default branch. In a project that
  merges into another branch, work shows `pr-base-mismatch` until the project's rules entry names the base.

Sessions:

- Of a session in no repository only the stops are known, not what it works on. A folder that Orca does
  list as a project but git cannot read counts as `git-unread`, whether or not it is a repository.
- A question or briefing session is protected only once its role was seen while its handle was registered.
- With a project picked as supervisor target that has no `mentat` worktree, the driver does nothing until a wake
  has created it. With the clock off none does.
- A former supervisor stays protected until 30 days after Orca stops listing it.
- A hold that was stored while no pass ran and nobody used the panel, and whose session got another handle
  before the next pass, goes by its old handle: whose it was cannot be learned any more. The same goes for
  a question asked while its project was excluded.
- A hold binds at most 32 sessions: the first, and the last seen of the others. A dropped session is held
  again only while it is under a handle of the hold. IDs of sessions that are gone are not dropped earlier:
  Orca does not list an agent that was put to sleep in the middle of a turn, so one missing for days can
  come back.
- A hold can spread: whoever was once seen under a handle of it stays held, and so does the handle that
  session has next, until the hold is lifted. The mind map shows all of them as paused.
- A session that got another ID and another handle between two looks at Orca's lists, by a pass or by the
  mind map, is not known as the same one. It is held only when its pane is what the hold was stored under.
- A question asked, or a pause written by something else than the panel, since the last pass that could
  read it is not remembered when it becomes unreadable. Until it can be read again such a session is told
  of like any other. Nothing is sent or run meanwhile.
- Whose workers there are is read from the newest pages of Orca's lists only (five each), and by terminal
  handle: a coordinator or worker that reconnected is one of these links again only when Orca lists it
  under the new handle. The mind map shows no more than that either. Links that are known only on a paired
  host are not seen.
- Two Orca processes that store this memory at the very same moment can lose a binding. The hold still goes
  by handle, and whoever is under it then is bound again; one that had moved on by then is not.
- **What the reader misses.** It knows a fixed list of English forms. A wait, a choice or a request for direction in
  other words or another language is read as a report, and the sentence at the end of every message (§4.3) is what
  stands against that. So are a question more than 2,000 characters before the end, an offer or a wait without a
  question mark more than 600, a line `BLOCKED: ...` further up than that in a message that was cut, a question inside
  a complete fenced code block, and a wh-question that sounds rhetorical with a statement right after it ("Where do
  the logs go? I guessed /var/log.").
- **What is held without need.** A yes/no question the agent answers itself, a wh-question answered in a list, "I'll
  hold off until ..." about a person other than the owner, and a cut message of nothing but list items. Such a session
  is listed as waiting for the owner until its next turn.
- **Messages before the last one.** They count only when the conversation was read and ends with the listed
  message (a terminal's exactly, a chat's in its listed form). A session of which Orca gives no conversation, or one that Orca lists otherwise than its conversation has
  it, is judged by its last message alone, as before this was built, and the Driver tab counts these. At most three
  earlier messages are read, none from before the owner last wrote, and none behind a message that cannot be read:
  a question further back is not seen. A terminal that lists no message gets no words from its conversation.
- **Chats with long last messages.** One whose conversation does not prove the listed message (§4.3) is not sent to. That
  includes a chat where a slash command was typed after the message: it stays held until its next turn. When no pass read the
  message whole, the state shown can be wrong: a chat that waits for the owner can show as ready to merge.
- Whether another session of a worktree is blocked by its words (§4.2) goes by the listed start of a chat's message.
- A session that is `blocked` only from its words still counts as busy for the others in its worktree.
- Over finished work a refusal in plain words, without a line `BLOCKED: ...`, is no blocker: it does not hold the exit
  routine, and is not put on the list for it. With retirement verification on, the usual guard and retry rules still apply (§4.2).
- A session left waiting or blocked holds its worktree until it moves.
- Repositories of Orca whose names differ only in case or in characters such as `_`, `.` and `é` are not driven until one is
  renamed or the others are excluded (§8). Of a group in which one has the canonical name, only that one can be left by exclusions.
- The rest of Mentat compares exclusions by the canonical name only: a repository that is left of such a group is driven,
  but its project stays excluded on the map and in the briefings.
- When a session takes over work while that work's gates run, the results are stored with the old
  session and the gates run once more.

Git filters (§10):

- A file under a filter that was written in the same second as the index, as after a fresh clone or
  `git worktree add`, looks changed until something refreshes the index. The driver never does; a
  `git status` by the agent or the owner is enough.
- A file under a filter that holds exactly what git stores for it (a git-lfs pointer that was never
  fetched) looks clean. For git-lfs that is right; another filter might say otherwise.
- With more than 10,000 changed files and any filter defined, the tree is unknown.

Forges and gates:

- Each pass asks the forge again. With 30 sessions that have work that was 64 requests a pass, about 1,900
  an hour at the default interval. The cache of 60 seconds only serves the second look before an act.
- A process that does not trust the certificate of a forge reads nothing from it. The Driver tab then says
  that the forge does not answer, and one notification does after three passes (§7).
- On a forge that ignores the filter by branch, a branch without a pull request in a repository with
  100 or more closed ones stays "not read", never "none".
- A gate command that runs when the plugin is reloaded is not ended (§5.2).
- One long advisory run can keep another session's required gates waiting, because a run that has begun
  keeps the slot. A session that changes its worktree while its advisory gates run voids that run; it is
  tried again after 30 minutes.
- Whether the driver's folder is private is asked of that folder alone, by its owner and its mode. Not checked are the
  folders above it, access lists, and what somebody wrote there before an open folder was closed; after such a
  finding the owner should look at the approved rules once more.
- A rules file on a network share that stops answering can still hold up the worker for as long as the
  system's own time limit.
- The diff guards follow what a gate's command names, not what that file calls in turn. Nor do they
  see test settings kept in `vite.config.*`, `pyproject.toml`, `setup.cfg` or outside the `scripts` of a `package.json`
  (its `packageManager` among them), nor a changed copy of Yarn or a plugin in `.yarn/` that `.yarnrc.yml` already names.
- A gate's raw output is in its log file until the command ends and the log is redacted. When that
  rewriting fails the raw log stays there, readable by the owner only; no receipt or message quotes it.

Observed sessions (§4.5), in observe mode and in projects the driver does not act in:

- The supervisor's check says nothing about them, so their part of the list reaches the owner on the
  Driver tab only.
- They raise no notification. The heartbeat has how many had news at the last pass (`notNotified`); the
  list on the Driver tab and the journal have them all. What was news while a session was observed is not
  told again when the driver starts to act there.

Observe mode:

- The first pass writes a `stop` line for every session that is already stopped, however long ago (`since`
  says when), so counts per day go by `since`.
- The messages it would have sent are counted in memory. After a reload some `would` lines can repeat.
- It gets no gate results, so after the first gate run its lines can differ from what `act` mode does.

Cost: each action, and each action noted in observe mode, takes two more session listings and a full
read of git and the forge. A session held by the owner's draft takes one terminal read per pass.

## Closing finished sessions

After the pass's messages, `closeFinishedSessions` (`src/driver-close-pass.ts`) closes a terminal session that the rules give no work item (no repository, a main checkout, a status or research session, or a duplicate another session of its worktree carries) once it is done for `driverIdleMinutes`, has no unsent text, prompt, question or blocker, a clean tree with nothing unpushed, no saved stash entry, and is no supervisor, coordinator or excluded project. Act mode only; at most 10 a pass; a failed close is not tried again for 30 minutes.

- **Record first.** `<driver dir>/closed-sessions/<time>-<session id>.json` holds the session ID, handle, last message (redacted) and the read command. It is written and read back before the close, and removed again if the close does not happen.
- **Provenance.** Orca records no per-session provenance (`agent launch` and a hand-started session look the same in `agent list` and `terminal list`). The only recorded fact is the worktree's `lineage.origin`: `cli` and `orchestration` count as agent-launched, everything else (main checkouts, `manual`, no record) as hand-started, which closes only with `driverCloseHandStarted` on. A session opened by hand in a worktree the CLI made is therefore counted as agent-launched. A launch ledger would close that gap.
- **Known limit.** Orca's `terminal close` does not check the draft itself. The draft is read on the screen twice, the second time right before the close; text typed in the few milliseconds after that read is lost with the terminal.
