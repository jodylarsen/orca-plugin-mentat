# PR lifecycle engine

Status: design draft, 2026-12-24, revised the same day for the owner's delta review rule
(§3.5), for SDLC phases in the state machine (§3.2), for test-driven development (§3.2.6),
for design review with the owner's sign-off (§3.2.7), for the software-factory mapping (§2.1)
and for engine-run test receipts (§3.2.8). Revised 2026-12-27 for the review tool's delta,
TDD and branch modes, which are now built (§3.4, §3.5, §14, §16). The engine itself
(`decide()`, the records, the loop) is not built. §14 lists the Phase 0 prerequisites that
are. Baseline: `main` at 9b5108c.

This document designs a deterministic engine inside Mentat. The engine takes every piece of
agent work through the same SDLC phases (§3.2):

> planning → requirements → architecture → implementation → testing → PR submitted →
> reviewing → PR approved → merged

Inside the last four phases the steps are:

> draft PR → CI green → three-provider review clean → out of draft → approval under the
> standing rule → merge → pull the target branch → remove the worktree and branch

Today an agent session carries those steps in its own context. When the session exits, goes
idle, is compacted or loses its host to a restart, the PR stops wherever it was. The engine
keeps the steps as data. It derives each PR's position from the live forge, does the
mechanical steps itself, and hands each judgment step to a narrowly scoped agent. It then
picks up that agent's push and carries on.

Contents:

1. [Problem and evidence](#1-problem-and-evidence)
2. [Decision: a reconcile loop, not a workflow engine](#2-decision-a-reconcile-loop-not-a-workflow-engine)
3. [States and exit conditions](#3-states-and-exit-conditions)
4. [Mechanical and dispatched transitions](#4-mechanical-and-dispatched-transitions)
5. [Record schema and location](#5-record-schema-and-location)
6. [Reconcile loop, locking, restart and crash behaviour](#6-reconcile-loop-locking-restart-and-crash-behaviour)
7. [Stall detection](#7-stall-detection)
8. [Owner gates through the ask policy](#8-owner-gates-through-the-ask-policy)
9. [Forgejo and GitHub differences](#9-forgejo-and-github-differences)
10. [Stacks and depth](#10-stacks-and-depth)
11. [Rules as settings](#11-rules-as-settings)
12. [Failure modes](#12-failure-modes)
13. [Test plan](#13-test-plan)
14. [Phased rollout](#14-phased-rollout)
15. [GRANT-NEEDED](#15-grant-needed)
16. [Code layout and constraints](#16-code-layout-and-constraints)

---

## 1. Problem and evidence

### 1.1 What goes wrong

Each step after "draft PR opened" happens only if some session remembers to do it. That
session might be the PR's owner agent or the supervisor. Nothing outside a session's context
records that PR #N still needs a review on its new head, an approval or a cleanup. A PR
therefore stops when its session stops, and the next person to notice is whoever runs a sweep.

### 1.2 Evidence

Sources are the owner's backlog report (2026-12-13 to 2026-12-24, 4,278 lines), the per-project
plan files and the question audit on the sibling branch `feat/fewer-questions`
(`docs/question-audit-2026-12-24.md`). All counts were measured by reading those files on
2026-12-24, except where an entry is marked as an estimate. Repository names are left out.

| When (ET) | What happened | Effect on PRs |
|---|---|---|
| 2026-12-19 14:08 | Kernel reboot | Afterwards 3 of 577 Orca terminals were live. Owner sessions had to be told "continue" one at a time. |
| 2026-12-19 17:02 to 20:32 | Half-hourly merge watch | Every run for 3.5 hours (8 runs) reported "9 stalled finish tasks still wait on the owner". At 21:04, 23 PRs merged in one batch once the owner answered. |
| 2026-12-19 21:14 | Desktop session exited | 330 of 336 terminals ended, including 31 PR owners that had just been relaunched for one stacked repository. |
| 2026-12-20 | Stacked review run | 148 stacked PRs were reviewed: 63 clean, 85 with findings. The findings were "not yet routed: owners exited". |
| 2026-12-20 17:53 | Owner session limits | An owner pushed a fix and then declined to review or merge "under its session's own limits". The PR waited for a fresh owner. |
| 2026-12-20 22:29 to 2026-12-22 00:56 | Host reboot 2026-12-21 09:30 | No supervisor check ran for about 26.5 hours. All six PR owners ended, and Orca restored 113 idle terminals. |
| 2026-12-22 01:52 to about 07:32 | Approval identity | A PR was verified ready (CI success, 3/3 clean, mergeable, not draft), but the bot account could not merge it. It waited about 5.7 hours for an approver identity to be granted. |
| 2026-12-22 03:27 to 05:26 | Reviewer quota | 13 consecutive supervisor checks (312 to 324) recorded "no merges". Up to three owners sat idle, with output ages up to about 3,500 s, waiting for one review provider's quota to reset. |
| 2026-12-23 17:33 | Unowned sweep, asked for by the owner | 231 open PRs in 15 repositories. 19 open PRs were owned by no working agent and had not been logged since 2026-12-21. At 18:37: 3 were waiting on an owner answer, 5 were held by the no-CI rule, 8 were held for a paused remote host and 3 were queued. |
| 2026-12-23 | Leftover state after merges | 75 merged PR branches deleted in one review. 135 open PRs (15 in one repository, 120 in another) whose heads were already in the trunk had to be marked "manually merged" by hand. 23 merged worktrees were removed after a separate owner question. |

The question audit on the sibling branch reports the same pattern from the asking side:

- 12 Grant-class questions were "approve and merge this PR" for PRs that already met every
  other condition of the merge rule.
- Rule-covered asks continued after the 2026-12-23 standing grant, including two merges,
  a merged leftover branch and merged worktrees.

The pattern across these entries: no rule failed. In every case the next step depended on a
session still being alive and still remembering the step.

### 1.3 What the engine changes

- Every open AI-authored PR in a managed repository has a record and a state. The record
  stays even when its owner session is gone. An "unowned PR" can no longer go unnoticed.
- A record's position is recomputed from the forge on every pass, so a restart loses
  nothing that matters.
- Mechanical steps happen within one pass once their condition holds. They do not wait for
  a session to notice. Mechanical steps are running the review, approving and merging under
  the rule, pulling the target, and cleanup, each where it is granted.
- When a judgment step is needed, the engine starts an agent for it. Judgment steps are
  red CI, review findings and conflicts. The engine does not wait for a sweep to find the
  PR.
- A record that does not advance raises one alarm.
- Work registered before it has a PR is tracked from planning onward, with the evidence each
  phase left behind (§3.2). So a session that exits during planning or implementation leaves
  a record that says where the work stopped.
- On the `full` and `change` tracks, the design documents get a three-provider review and
  then the owner's sign-off before the first test is written (§3.2.7).
- Implementation is test first. The engine checks from commits and test receipts that a
  test failed before the code that makes it pass was written, and it holds the merge when a
  change has no such step (§3.2.6).

---

## 2. Decision: a reconcile loop, not a workflow engine

**Owner decision, recorded and not reopened here:** no LangGraph and no Temporal. The engine
is a reconcile loop inside the plugin.

The reasons, for the record:

1. **The forge already holds the durable state.** Whether a head is green, reviewed,
   approved, mergeable, draft or merged is a fact the forge or the review tool reports for an
   exact SHA. A durable workflow engine would keep a second copy of the same state, and that
   copy can drift. A reconcile loop reads the facts each time and asks "given these facts,
   what is the next step?", in the same way as a Kubernetes controller. Nothing has to be
   replayed after a crash.
2. **Durable execution is replaced by idempotent, head-guarded actions.** Temporal's main
   value is replaying in-flight steps exactly once. Here every mutating step is safe to
   repeat or is guarded by the exact head SHA:
   - a merge passes the head SHA to the forge, which refuses the merge if the head moved;
   - an approval names its commit;
   - a dispatch carries Mentat's own step key, written into the Orca task's spec; Orca assigns
     its request IDs itself, and a response that was lost is settled by reading the Task,
     never by repeating the call (`docs/orchestration.md` §4 and §5).
3. **Judgment is done by Orca agents, not graph nodes.** LangGraph models agent reasoning as
   a graph inside one runtime. Here the reasoning happens in separate Orca workers with their
   own worktrees, tools and identities. The engine only needs to start them and see what they
   pushed.
4. **Plugin constraints.** Mentat is a trusted-worker plugin that must run on Windows, macOS
   and Linux with Node built-ins. Temporal needs an always-on server and worker fleet.
   LangGraph adds a runtime and a checkpoint store. Neither suits a single desktop that
   reboots, and both add infrastructure that has to be kept running.
5. **Size.** The state machine has about a dozen states, and each has a few exit conditions.
   A pure `decide(record, facts, settings, now)` function plus a loop is small enough to test
   exhaustively with table tests.

What the loop does not give us, and how the design covers it:

| Workflow engines give | Covered here by |
|---|---|
| Timers that survive restarts | A stored timestamp per record (`stateSince`, `lastProgressAt`), compared with the clock on every pass |
| Exactly-once activities | Head-guarded forge calls, intents written before acting (§6.4), Orca request receipts |
| Visibility and history | An append-only `journal.jsonl` per machine, plus the Lifecycle subtab of the `.mentat` editor (§16.1) |
| Retries with backoff | Per-record backoff fields and the stall alarm |

### 2.1 The software-factory pattern, in deterministic code

The usual software-factory picture is a pipeline of role agents:

> ticket/spec → Planner → Coder → Test runner → (fail) → Debugger → Coder
> → (pass) → Reviewer → (changes) → Coder → (approve) → PR / merge

LangGraph and similar frameworks run that picture as a graph of model calls. This engine
keeps the picture and changes who decides each arrow: **code decides every transition, and
agents only do the work inside a state**.

| Factory step | State or phase here | Who does it | What decides the exit |
|---|---|---|---|
| Ticket/spec → Planner | `planning`, `requirements`, `architecture`, `design_review`, `design_signoff` | A dispatched or registered agent writes the artifacts. The review tool and the owner judge them | Artifact blobs at the branch tip (§3.2.1), a clean design review, the owner's sign-off (§3.2.7) |
| Coder | `test_first`, `implementing` | An agent | Red and green receipts, checked against commits and paths (§3.2.6) |
| Test runner | `testing` | **The engine** with `prLifecycleTestRunner` on (§3.2.8), otherwise an agent's receipt | Exit code of the configured command on the exact tip, clean worktree, coverage minimum |
| Failure → Debugger → Coder | `ci_red` → `fix-ci` dispatch → new head → `ci_pending`; a failing engine run keeps `testing` and dispatches `resume-testing` | A scoped agent | A new head that descends from the old one (§4.2) |
| Reviewer → changes → Coder | `review_due`, `review_findings` → `fix-review` dispatch → new head → `review_due` | The three-provider review tool runs the review, an agent fixes | A verdict bound to the exact head or delta (§3.4, §3.5) |
| Approve → PR/merge | `ready_draft`, `awaiting_approval`, `merge_ready`, `merged`, `cleanup` | The engine, behind each grant | The §3.3 merge condition, re-read live, with the head SHA passed to the forge |

What makes the whole thing deterministic, in order of importance:

1. **A pure `decide()`.** It takes the record, the facts, the settings and the clock, and
   returns the next state and actions. It does no I/O, so every transition is a table-test row (§13).
2. **State is recomputed from facts, not remembered.** A fact is valid only for the head it
   was read at, and a new head returns the work to `ci_pending`.
3. **Pass or fail is read from an exit code, a verdict file or a forge field, never from a
   model's prose.** An empty or failed answer is `error`, never `clean`.
4. **Agents get a bounded brief and a list of what they must not do.** The engine does not
   wait on them. It watches for a pushed head.
5. **Every loop has a counter and an exit.** There are a review round cap and a delta review
   after it, a dispatch timeout with one retry then an owner gate, a dispatch cap, a test
   failure alarm (§3.2.8) and a stall alarm per state.
6. **Mechanical actions are idempotent and head-guarded.** Intents are written before acting.
   Dispatches carry a deterministic step key that Mentat writes into the Orca task (§6.4); it is not an Orca request ID, because the CLI offers no way to choose one.
7. **Rollout is counted in events.** Observe mode journals what it would do before any
   forge write (§14).

---

## 3. States and exit conditions

### 3.1 Facts

On every pass the engine collects **facts** for each PR. A fact is valid only for the head
SHA it was read for.

| Fact | Source | Notes |
|---|---|---|
| `head` | Forge pull API, `head.sha` | Every other fact is keyed on this |
| `base`, `baseSha` | Forge pull API | On GitHub `baseSha` is the base commit the pull API reports and can lag the live base branch. It is a recorded fact, not proof of the base's current tip (§9.2) |
| `draft` | Forge `draft` field where present, or a title starting with a configured WIP prefix | Forgejo treats `WIP:` and `[WIP]` as draft; GitHub has a real draft flag |
| `ci` | Combined commit status on `head` (Forgejo); check runs and statuses on `head` (GitHub); plus the branch-protection list of required contexts | `success` only when every required context is present and successful and nothing is pending or failing. The states are defined in §9.2 |
| `review` | Review tool verdict file for `(repo, number, head, diffHash)`, or for a delta review `(repo, number, fromHead, head, deltaHash)` (§3.4) | `clean`, `findings` or `error`, with per-provider results |
| `approvals` | Forgejo reviews API (`official`, `commit_id`, `stale`, `dismissed`) and branch protection `required_approvals` | GitHub: not used for this owner's repositories (§9) |
| `mergeable` | Forgejo `mergeable`; GitHub `mergeable` and `mergeable_state` | `yes`, `no` or `unknown`. `null` or "checking" means unknown: wait one pass (GitHub mapping in §9.2) |
| `merged`, `closed` | Forge pull API | `merged` may be set by the forge itself (§9.4). On GitHub `closed` is also true for a merged PR, so read `merged` first |
| `stack` | The open PR whose head branch is this PR's base, if any; depth by walking that chain | §10 |
| `worktree` | `orca worktree list --limit 2000` and `git worktree list` in the main checkout | For cleanup and dispatch placement |
| `terminals` | `orca terminal list --limit 2000` | A worktree with a live terminal is never removed |
| `ledger` | `ledger.jsonl` | Owner gates and their answers (§8) |
| `paused` | `paused.json` (global and per project) | Existing pause state |

### 3.2 SDLC phases and states

The state machine has two levels. The **phase** is the SDLC phase the work is in, and it is
what the panel, the supervisor summary and the journal show first. The **state** is the
exact position inside the phase, and it is what `decide()` works on. Each state belongs to
exactly one phase, with one exception: the two design-gate states `design_review` and
`design_signoff` (§3.2.7) belong to the last design phase of the record's track,
`architecture` on `full` and `planning` on `change`. So the phase is always derived from the
state and the track, and is never stored on its own.

| Phase | States | Entered when | Left when (live facts and recorded evidence) |
|---|---|---|---|
| `planning` | `planning` (and the design gates on `change`) | Work is registered with the `full` or `change` track (§5.4) | A plan artifact is recorded and present (§3.2.1). On `change`, which ends its design here, also a clean design review and the owner's sign-off (§3.2.7) |
| `requirements` | `requirements` | Planning is done or skipped | A requirements artifact with at least one acceptance criterion is recorded |
| `architecture` | `architecture`, `design_review`, `design_signoff` | Requirements are done or skipped | An architecture artifact is recorded, the design review is clean and the owner has signed off (§3.2.7), or the track skips this phase |
| `implementation` | `test_first`, `implementing` | The phases before it are done or skipped, or work is registered with the `fix` track | Test first: a red receipt on a commit that adds tests and no code, then a green receipt after the code (§3.2.6) |
| `testing` | `testing` | Implementation is done | A passing full-suite receipt for the exact branch tip, with a clean worktree, and coverage at the minimum when the receipt reports it (§3.2.6). A failing receipt keeps the work here |
| `pr_submitted` | `ci_pending`, `ci_red` | A PR is open whose head is the registered branch (normally a draft) | CI is success on `head` |
| `reviewing` | `review_due`, `review_findings`, `conflict`, `ready_draft`, `awaiting_approval` | CI is success on `head` | The review is clean on `head` (§3.5), the PR is out of draft, and the approvals are present on `head` (Forgejo) or not needed (GitHub) |
| `pr_approved` | `merge_ready`, `wait_base` | Every merge condition in §3.3 holds except the merge itself | The forge reports the PR merged |
| `merged` | `merged`, `cleanup`, `done` | The forge reports the PR merged, whoever merged it | `done`, then archived |

`closed` (closed without merging) is outside the nine phases. It is terminal, and the panel
shows it as **abandoned**.

Phases move forward in order. They move back only on facts:

- a new `head` on an open PR returns the work to `pr_submitted` (state `ci_pending`);
- a new commit on the branch before the PR opens returns `testing` to `testing` with no
  receipt, because a receipt is bound to the tip it was made on;
- a change to an artifact of a finished phase does not move the work back. Whether a changed
  plan means more work is a judgment. The engine journals the change and shows it to the
  supervisor.

#### 3.2.1 Phase evidence

The engine does not judge whether a plan, a requirements list or an architecture is good.
That is judgment, and the three-provider review of the PR covers it, because the artifacts
are committed on the branch and are part of the reviewed diff. The engine checks only
facts it can read deterministically:

| Phase | Evidence | Check |
|---|---|---|
| `planning` | A path on the branch, optionally `path#heading` | The file is committed at the branch tip and the file or section is not empty |
| `requirements` | A path or `path#heading` | As above, and the section has at least one list item under a heading matching `prLifecycleRequirementsHeading` (default `Acceptance criteria`). With `prLifecycleCriteriaTrace` on, every item starts with a unique ID (§3.2.6) |
| `architecture` | A path or `path#heading` | As for planning |
| `implementation` | A red receipt, then a green receipt (§3.2.6) | The red receipt's commit changes test paths and no code path. The green receipt's tip adds code after it and keeps the new tests. With `prLifecycleTdd = off`: `git rev-list --count <base>..<branch>` is at least 1 |
| `testing` | A full receipt: command, exit code, tip SHA, time, optional coverage and log path | Exit code 0; the tip SHA equals the branch tip now; `git status --porcelain` in the worktree is empty; reported coverage is at least `prLifecycleCoverageMin` |

One document can serve several phases through `path#heading`, for example one design doc with
"Plan", "Acceptance criteria" and "Architecture" sections, as this document does. The engine
records each artifact's blob SHA so it can notice a later change. With
`prLifecyclePhaseEvidence = branch-or-url`, a ticket or doc URL is also accepted. It is
recorded as unchecked, because the engine does not log in to ticket systems to read it.

A test receipt is reported by the agent through the CLI (§5.4), or, with
`prLifecycleTestRunner` on, produced by the engine running the suite itself (§3.2.8). An
agent-reported receipt is checked against the tip and the clean worktree, but the engine
cannot prove the command was run. CI on the exact head stays the gate that matters for
merging (§3.3 clause 2). The receipt only records that the work was tested before the PR
opened, which is the owner's "tests pass → draft PR" step.

#### 3.2.2 Tracks

Not every change needs requirements and an architecture. A **track** names the phases a
piece of work goes through. It is set at registration and journalled:

| Track | Phases | For |
|---|---|---|
| `full` | all nine | New features and non-trivial changes. The owner's development workflow asks for planning documents (requirements, architecture, task list) before coding non-trivial work |
| `change` | `planning`, `implementation`, `testing`, then the PR phases | Bounded changes that need a plan but no new requirements or architecture |
| `fix` | `implementation`, `testing`, then the PR phases | Bug fixes, docs and follow-ups filed from a review |

`prLifecycleDefaultTrack` (default `full`, confirmed by the owner 2026-12-24 17:42) applies
when registration names none. Registering the same branch again with a lighter track and a
reason replaces the track, as long as no phase evidence has been recorded yet; the change is
journalled. A lighter
track needs a `--reason`, which is journalled and shown to the supervisor. Skipped phases are
recorded as `skipped` with that reason. A PR that was never registered is adopted at
`pr_submitted`, and its earlier phases are recorded as `unknown`, not as missing. Roadmap
§5.2 lists a durable task state machine and acceptance criteria per task. This is the PR
side of that item, and the phases can later be fed from Orca's task graph instead of the
CLI.

When a PR opens while a phase of a registered track has no evidence, the engine follows
`prLifecyclePhaseEvidenceMode`. With `warn` (the default during rollout), it journals the gap
and raises one alarm. With `block`, it adds the hold `phase-evidence-missing`. The hold lifts
when the evidence is recorded or the supervisor records a skip. It stops the merge, but it
does not stop CI, review or fixes. It is not an owner gate.

#### 3.2.3 States

A record is always in exactly one **state**. On top of the state it may carry any number of
**holds**: reasons the engine will not act right now, such as a pause, an excluded repository
or an owner gate pending. A hold stops actions. It does not stop observation, so the state
still follows the live facts while a hold is in place.

| State | Meaning | Exit conditions (checked against live facts for the current `head`) | Next |
|---|---|---|---|
| `planning` | Work registered (repo, branch, worktree, track). No PR yet | Plan evidence recorded (§3.2.1), or the track skips it. A PR opening at any pre-PR state → `ci_pending` (§3.2.2) | `requirements`, `design_review`, `test_first`, `ci_pending` |
| `requirements` | Plan done or skipped | Requirements evidence with an acceptance criterion, or skipped | `architecture`, `ci_pending` |
| `architecture` | Requirements done or skipped | Architecture evidence, or skipped | `design_review`, `test_first`, `ci_pending` |
| `design_review` | The track's design phases have their evidence. The three-provider review of the design documents is due, or has findings | A clean design review on the tip → `design_signoff`. Findings: the owning agent revises the documents and commits, and the new tip is reviewed (§3.2.7) | `design_signoff`, `ci_pending` |
| `design_signoff` | Design review clean; waiting on the owner's answer to the gate `design-signoff` | `proceed` → `test_first`. Changes requested → the design phase the supervisor records, then `design_review` again | `test_first`, `planning`, `requirements`, `architecture`, `ci_pending` |
| `test_first` | Design signed off (§3.2.7), design phases skipped, or the `fix` track. No red step yet | A red receipt that passes the check in §3.2.6, a baseline receipt (refactor) or a supervisor skip → `implementing`. A green receipt on a branch that changes no code path → `testing` (TDD not applicable) | `implementing`, `testing`, `ci_pending` |
| `implementing` | Red step checked; the code that makes the tests pass is being written | A green receipt on the tip after a code change, with the new tests still present (§3.2.6) | `testing`, `ci_pending` |
| `testing` | Implementation done; no passing full receipt on the tip | A passing full receipt on the tip with a clean worktree (§3.2.6) → ready for the PR (opened by the agent; the engine opens none while G12 is not granted). A new commit clears the receipt | `ci_pending` |
| `ci_pending` | PR open; CI on `head` not settled | All required contexts present, none pending, all success → `review_due`. Any failure or error → `ci_red`. No status at all after `noCiGraceMinutes` → hold `no-ci`. Still pending after `ciWaitMinutes` → stall clock only, never treated as a failure | `review_due`, `ci_red` |
| `ci_red` | CI failed on `head` | `head` changes (a fix was pushed) → `ci_pending`. CI on the same `head` turns success (a re-run) → `review_due` | `ci_pending`, `review_due` |
| `review_due` | CI success on `head`; no verdict of the kind §3.5 calls for on this head: whole-PR `(head, diffHash)` up to the round cap, delta `(fromHead, head, deltaHash)` after it | Verdict written: `clean` → `ready_draft` or `awaiting_approval` or `merge_ready`; `findings` → `review_findings`; `error` → §12 (quota wait, one retry, then alarm). `head` changes → `ci_pending` | as listed |
| `review_findings` | Verdict `findings` on `head` | `head` changes → `ci_pending`. Or every finding is resolved under the rule (§3.5) → treated as clean | `ci_pending`, `ready_draft`, … |
| `ready_draft` | CI success and review clean on `head`, but the PR is still draft or WIP | `draft` becomes false → `awaiting_approval` or `merge_ready`. `head` changes → `ci_pending` | |
| `awaiting_approval` | Non-draft and clean, but the base branch needs approvals that are not there yet (Forgejo) | Official, non-stale, non-dismissed approvals whose `commit_id` equals `head` reach `required_approvals` → `merge_ready`. `head` changes → `ci_pending` | |
| `wait_base` | The base is an unmerged branch of another open PR (a stack) | The parent PR merged, and this PR is retargeted to a permitted base (by the forge or by the engine, §10) → re-evaluated | |
| `conflict` | `mergeable` is false on a fresh read | `head` changes → `ci_pending`. `mergeable` turns true (for example after the base moved back) → re-evaluated | |
| `merge_ready` | Every merge condition (§3.3) holds on one fresh read | The forge reports `merged` → `merged`. Any condition fails on the pre-merge re-read → the state that condition points to | `merged` |
| `merged` | The forge reports the PR merged, whoever merged it | The local checkout of the target branch contains the merge commit, or no local checkout has the target branch and `git fetch origin <target>:<target>` succeeded | `cleanup` |
| `cleanup` | Merged and pulled; worktree and branches remain | The worktree is removed or kept with a recorded reason. The local branch is deleted (`git branch -d`, never `-D`) or kept with a reason. The remote head branch is gone (deleted by the forge or by the engine) or kept with a reason | `done` |
| `done` | Terminal | Archived 7 days after entering `done` | |
| `closed` | Closed without merging, or abandoned before a PR | Terminal for the engine. The worktree and branches are kept, because the work did not land. The engine never reopens a PR. It closes one only under the 2026-12-24 verified-duplicate grant (§4.1, N1). A person reopening the PR → `ci_pending` (§3.2.5) | `ci_pending` |

A change of `head` from any non-terminal state sends the record back to `ci_pending`. Every
fact is keyed on `head`, so nothing carries over from the old head except the review round
count and, after the round cap, the head the next delta review starts from (§3.5).

#### 3.2.4 Transitions

The tables above say how each state is left. This section shows every move a record can
make, including the moves back and the moves into and out of **blocked** and **done**. In
this design both are defined precisely:

- **Blocked** is not a state. It means the record carries at least one hold (§3.2.5). A
  record is blocked *in* some state, for example "reviewing, `review_findings`, blocked by
  `paused`". This is why the panel shows a blocked badge on a state, never a separate
  column.
- **Done** is the last state of the `merged` phase. It is terminal: no transition leaves it.

**Diagram 1: phases.** Every edge a record can take between phases.

```mermaid
stateDiagram-v2
    direction TB
    state "merged" as merged_phase
    [*] --> planning: registered, full or change track
    [*] --> implementation: registered, fix track
    [*] --> pr_submitted: unregistered open PR adopted

    state "Before the PR" as pre {
        planning --> requirements: plan checked, full track
        planning --> implementation: plan checked, reviewed and signed off, change track
        requirements --> architecture: acceptance criteria checked
        architecture --> implementation: design checked, reviewed clean and signed off, or skipped
        implementation --> testing: a test fails first, then passes after the code
        testing --> testing: new commit clears the receipt, or a failing receipt
    }
    note right of pre
        reopen goes back to any earlier phase of the track,
        by an agent or the supervisor, with a reason,
        also when the owner asks for changes at sign-off
    end note

    pre --> pr_submitted: a PR opens for the branch, normally after testing
    pre --> merged_phase: branch tip lands in the base with no PR
    pre --> closed: abandon, with a reason

    state "With an open PR" as open {
        pr_submitted --> reviewing: CI success on head
        reviewing --> pr_submitted: new head
        reviewing --> pr_approved: clean, out of draft, approvals present or not needed
        pr_approved --> reviewing: approval lost, conflict or draft again
        pr_approved --> pr_submitted: new head
    }

    open --> merged_phase: the forge reports it merged, whoever merged it
    open --> closed: closed without merging
    closed --> open: a person reopens the PR, the engine never does

    merged_phase --> done: target pulled, cleanup finished
    done --> [*]: archived after 7 days
    closed --> [*]: archived after 7 days
```

**Diagram 2: states with an open PR.** The forward path and the usual moves back. Two moves
apply from every state in the diagram and are not drawn on each one: a **new head** goes to
`ci_pending`, and **`mergeable: false`** goes to `conflict`.

```mermaid
stateDiagram-v2
    direction TB
    [*] --> ci_pending
    ci_pending --> ci_red: a required check failed
    ci_red --> review_due: re-run passed on the same head
    ci_red --> ci_pending: fix pushed, new head
    ci_pending --> review_due: CI success
    review_due --> review_findings: findings
    review_findings --> ci_pending: fix pushed, new head
    review_findings --> ready_draft: every finding resolved, still draft
    review_due --> ready_draft: clean, still draft
    review_due --> awaiting_approval: clean, not draft, Forgejo
    review_due --> merge_ready: clean, not draft, GitHub
    ready_draft --> awaiting_approval: out of draft, Forgejo
    ready_draft --> merge_ready: out of draft, GitHub
    awaiting_approval --> merge_ready: approvals on head
    merge_ready --> awaiting_approval: approval stale or dismissed
    merge_ready --> wait_base: base is an unmerged parent PR
    wait_base --> ci_pending: parent merged and PR retargeted, CI and review again
    conflict --> ci_pending: base merged into the branch, new head
    conflict --> review_due: mergeable again with no new head, then re-derived
    merge_ready --> merged: merge call accepted
    merged --> cleanup: target branch pulled
    cleanup --> done: worktree and branches removed or kept with a reason
    done --> [*]
```

**Diagram 3: blocked.** Blocked runs in parallel with the position in diagrams 1 and 2. A
hold stops the engine's actions. It does not stop observation, so the position keeps
following the live facts while the record is blocked. When the last hold lifts, the record
is in whatever state the facts give at that moment. That may not be the state it was
blocked in.

```mermaid
stateDiagram-v2
    state "Every state except done" as rec {
        [*] --> position
        position: position in diagrams 1 and 2, re-derived from live facts on every pass
        --
        [*] --> active
        active --> blocked: a hold is added
        blocked --> blocked: a hold is added or lifted and at least one remains
        blocked --> active: the last hold is lifted
    }
```

**The transition function.** With an open PR, the state is recomputed from the facts on
every pass, and the first rule that matches wins:

1. The forge reports the PR merged → `merged` (then `cleanup` and `done` from local facts).
2. The forge reports it closed → `closed`.
3. `mergeable` is false → `conflict`. This comes before CI because resolving a conflict
   gives a new head, which reruns CI anyway.
4. CI failed on `head` → `ci_red`. CI not settled → `ci_pending`.
5. No verdict of the due kind on `head` (§3.5) → `review_due`. Unresolved blocking findings
   → `review_findings`.
6. Draft or WIP → `ready_draft`.
7. Forgejo approvals missing on `head` → `awaiting_approval`.
8. The base is an unmerged parent PR, or a base the engine must first retarget away from
   → `wait_base`.
9. Otherwise → `merge_ready`.

So a record can jump more than one step in a pass. For example, after a restart it can go
from `ci_pending` straight to `merge_ready` when CI and the review both finished while the
engine was down. The rules above, not a fixed list of arrows, decide where it lands.

**Every allowed move.** `decide()` exports this table as `TRANSITIONS`. A pair it computes
that is not in the table is a bug. The engine then keeps the old state, raises one alarm
(`illegal-transition`) and journals both states.

| From | To | Trigger | Caused by |
|---|---|---|---|
| (new record) | `planning` / `test_first` / `ci_pending` | Registered on a `full` or `change` track / registered on the `fix` track / an unregistered open PR adopted | Agent, engine |
| `planning` | `requirements` (full), `design_review` (change), `test_first` (change, not in `prLifecycleDesignReview`) | Plan evidence checked | Engine check of agent evidence |
| `requirements` | `architecture` | Acceptance criteria checked | Same |
| `architecture` | `design_review`, or `test_first` when the track is not in `prLifecycleDesignReview` | Design evidence checked, or the phase skipped | Same |
| `design_review` | `design_review` | Findings; the revised documents give a new tip | Agent, review tool |
| `design_review` | `design_signoff` | The design review is clean on the tip | Review tool |
| `design_signoff` | `test_first` | The owner answers `proceed` (§3.2.7) | Owner |
| `design_signoff` | `planning`, `requirements` or `architecture` | The owner asks for changes, and the supervisor records the phase to reopen | Owner, supervisor |
| `test_first` | `implementing` | A checked red receipt, a baseline receipt (refactor) or a supervisor skip (§3.2.6) | Agent and engine check, or supervisor |
| `test_first` | `testing` | A green receipt on a branch that changes no code path (TDD not applicable) | Agent and engine check |
| `test_first`, `implementing` | the same state | A receipt that fails its check (§3.2.6) | Agent |
| `implementing` | `testing` | A checked green receipt after the code | Agent and engine check |
| `testing` | `testing` | A new commit (clears the receipt), or a failing receipt | Agent |
| any pre-PR state | an earlier pre-PR state of the track | `reopen --phase P --reason` | Agent or supervisor |
| any pre-PR state | `ci_pending` | A PR opens for the branch | Forge |
| any pre-PR state | `merged` | The branch tip is in the base with no PR (a direct push) | Forge, a person |
| any pre-PR state | `closed` | `abandon --reason` | Agent or supervisor |
| any open-PR state | any open-PR state | The transition function above, on changed facts | Forge, CI, review tool, agents |
| any open-PR state | `merged` | The forge reports it merged | The engine or anyone else |
| any open-PR state | `closed` | The forge reports it closed | Anyone (the engine only under N1) |
| `closed` | `ci_pending` | The forge reports the PR open again | A person. The engine never reopens |
| `merged` | `cleanup` | The target branch is pulled | Engine |
| `cleanup` | `done` | The worktree and branches are removed or kept with a reason | Engine |
| `done` | none | Terminal | |

Adding or lifting a hold is not in this table, because it does not change the state
(diagram 3).

#### 3.2.5 Blocked and done

**Holds.** Each hold has a scope, which says what it stops:

| Hold | Added when | Scope | Lifted when |
|---|---|---|---|
| `paused` | A global or project pause | all | The pause ends |
| `excluded` | The repository is on the excluded list | all (observe only) | It is taken off the list |
| `manual` | The supervisor calls `prLifecycle.hold` | all | `prLifecycle.release` |
| `branch-missing` | A registered branch with no PR is gone locally and on the remote | all | The branch is back, or the work is abandoned |
| `secrets-in-diff` | The review tool's secret scan refused the diff | all | A new head that passes the scan, or the owner's answer |
| `gate:<kind>` | Any other owner gate is open (§8.2) | merge | The answer is applied, or the fact it is bound to changes |
| `no-ci` | No CI on a PR that is not docs-only (§3.3) | merge | CI appears on `head`, or the gate's answer |
| `history-rewritten` | The new head does not descend from the old one | merge | The owner's answer accepts the new history |
| `phase-evidence-missing` | `block` mode and a phase has no evidence (§3.2.2) | merge | The evidence is recorded or the phase is skipped |
| `signoff-missing` | A PR is open on a track in `prLifecycleDesignSignoff` and the design has no `proceed` from the owner (§3.2.7) | merge | The owner signs off through the gate `design-signoff` |
| `criteria-untested` | `prLifecycleCriteriaTrace = block` and an acceptance criterion has no test naming its ID and no opt-out (§3.2.6) | merge | A test names the ID, or the criterion gets an opt-out with a reason |
| `tdd-evidence-missing` | `prLifecycleTdd = block` and a range that changes code has no test-first step (§3.2.6) | merge | The evidence is recorded for that range, or the supervisor records a skip |
| `answer-hold` | The owner answered `hold` to a gate | merge | A fact the gate is bound to changes |
| `keep-draft` | `policy.keepDraft` | undraft | The policy changes |

Scope **all** stops every engine action: review runs, dispatches, undraft, approval, merge,
retarget, pull and cleanup. Scope **merge** stops undraft, approval, merge, retarget and
mark-merged, but CI re-runs, reviews and fix dispatches go on, so the work keeps moving
towards the point where the hold is the only thing left. Scope **undraft** stops only the
undraft.

**From blocked to done.** A blocked record reaches done only through active:

- If someone merges a blocked PR, the position still moves to `merged`, because observation
  never stops. Holds of scope merge or undraft no longer mean anything then. The engine
  lifts them and journals that. An owner gate among them is reported to the supervisor as
  moot (§7.3), so it can be dropped from the digest. The engine writes no answer for the
  owner.
- Holds of scope all stay. The record waits in `merged` or `cleanup`, blocked, until they
  lift. For example, nothing is cleaned up during a pause. Then it goes on to `done`.
- A record in `merged` or `cleanup` can also be blocked for its own reasons, for example
  when the target pull is blocked by local changes or a cleanup check fails (§12). That is
  the post-merge "blocked", and it always happens before `done`.

**From done to blocked: never.** `done` means the PR is merged, the target is pulled and the
cleanup decisions are recorded. Nothing is left for a hold to stop, and a merge cannot be
undone. A problem found after `done` is new work: a revert or a fix PR gets its own record,
which carries `follows: <key of the done record>`. The panel shows the two linked. That new
record can be blocked like any other.

**Closed** is terminal for the engine, but not against the facts. If a person reopens the
PR, the record goes back to `ci_pending` and is journalled with `actor: "forge"`.

#### 3.2.6 Test-driven development

The owner's process is test driven (owner, 2026-12-24 17:31; the owner's testing rule already
makes it mandatory): write a test, watch it fail, write the code that makes it pass, then
refactor with the tests green. The engine cannot see how an agent works, but each of those
steps leaves facts it can check: a commit, a receipt recorded for that commit, and the paths
each commit changes. So the `implementation` phase has two states, and each ends on a checked
receipt:

| Step | State | Ends when (checked by the engine) |
|---|---|---|
| Red | `test_first` | A **red receipt**: exit code not 0, recorded on commit R while R was the worktree's tip and the worktree was clean. `base..R` changes at least one test path and no code path |
| Green | `implementing` | A **green receipt**: exit code 0 on the tip T. R is an ancestor of T, `R..T` changes at least one code path, and every test path changed in `base..R` still exists at T |
| Refactor and full suite | `testing` (phase `testing`) | A **full receipt**: the repository's whole suite, exit code 0, on the exact tip, with a clean worktree. Coverage is at least `prLifecycleCoverageMin` when the receipt reports it |

On the `fix` track the red test is the one that reproduces the bug.

Paths are classed mechanically. A **test path** matches `prLifecycleTestPaths`. A path that
matches `prLifecycleNoCiDocsPatterns` or `prLifecycleTddExemptPaths` is neither a test path
nor a code path. Every other path is a **code path**, scripts and configuration included. A
pattern with no `/` is matched against the file name in any folder, and any other pattern
against the whole path.

What each check rules out:

- no code path in `base..R`: the code was written first and the test after it;
- a code path in `R..T`: a test that fails and then passes with no code change failed for
  another reason, such as a missing dependency or a flaky run. The work stays in
  `implementing`, and the journal says "green without code";
- the test paths of R still present at T: deleting the new test to get a green run.

A receipt is the agent's statement that it ran a command. The engine checks the commit and
the worktree, not that the command ran (§3.2.1). Two things cannot be checked mechanically:
that the red run failed because of the new test, and that the test was not weakened between
R and T. Both are judgment, so they go to the review. The engine passes R to the review
tool with `--tdd-red R --repo-dir DIR` (built, Phase 0 (g), §14). The tool then adds a
section to the reviewers' prompt with the test diff `R..head` (the test paths only), the red
receipt's failing test names (`--tdd-failing-tests-file`) and the acceptance criteria that
opted out of a test, with their reasons (`--tdd-opt-out "AC-4: reason"`, repeatable). The
tool checks the cheap facts before it waits for CI: R must be a commit, an ancestor of the PR
head, not the head itself and not already in the PR base, and the failing-tests file must be
UTF-8 text. A run that fails one of these ends with verdict `error`, kind `tdd-evidence` and
no reviewer run (§3.4). The tool takes the red commit as an argument and cannot tell where it
came from, so the engine must pass only the R of the red receipt in its own record, never one
an agent names (issue #38, §4.1). The tool refuses `--tdd-red` together with `--delta-from`
("run them as separate reviews"), so a delta review (§3.5) carries no TDD section, and the
red-step check for the ranges pushed after the cap stays the engine's own, as above.

```mermaid
stateDiagram-v2
    direction TB
    state "testing (phase testing)" as full
    [*] --> test_first: design signed off or skipped, or fix track
    test_first --> test_first: receipt fails the red check, or green while code changed
    test_first --> implementing: red receipt, tests changed and no code yet
    test_first --> implementing: baseline receipt (refactor) or supervisor skip
    test_first --> full: green receipt, no code path changed (not applicable)
    implementing --> implementing: failing receipt, green without code, or a new test missing
    implementing --> full: green receipt after the code, new tests still present
    full --> full: new commit, failing full run, or coverage below the minimum
    full --> [*]: full receipt on the tip, then the PR (phase pr_submitted)
```

**Exemptions.** They are decided from paths where possible. Otherwise they are recorded with
a reason and shown to the supervisor, to the reviewers and in the merge note:

| Case | How it is decided | What replaces the red receipt |
|---|---|---|
| No code path changes (docs, tests only, exempt paths) | `base..tip` changes no code path. Mechanical | Nothing. The phase records `tdd: "n/a"`, and a green receipt on the tip moves the work to `testing` |
| Refactor: behaviour unchanged | The agent records `tested --kind baseline --reason refactor` | A **baseline receipt**: exit code 0 on a commit before the first code change. Then green at the tip as usual. Recorded as `tdd: "refactor"` |
| Anything else, such as generated code, a spike, or a repository with no test harness | Only the supervisor: `skip --phase red --reason` | Recorded as `tdd: "skipped"` with the reason |

**Every cycle.** TDD is usually many small cycles: red, green, refactor. With
`prLifecycleTddCycles = every` (the default, owner, 2026-12-24 17:48), the engine checks the
whole history when `testing` ends, not only the first cycle. Every commit C in `base..tip`
that changes a code path must be one of:

- **a green step**: there is a red receipt on an earlier commit that changes a test path,
  recorded after the previous green receipt, so each new piece of code follows its own
  failing test;
- **a refactor**: C changes no test path, and there is a green receipt on C's parent and a
  green receipt on C itself. The behaviour is pinned by tests that passed before and after.

A code commit that is neither keeps the work in `testing`, and the journal names the commit.
The same per-commit rule applies inside every range pushed after the PR opens. With `first`,
the engine checks only the first cycle, as above, and the review sees the rest.

**After the PR opens.** Fixes keep the same order. The engine checks each pushed range
`oldHead..newHead` that changes a code path, and records the result in `tddRanges` (§5.2):

- `fix-ci`: the failed CI on `oldHead` is the red step. A failing required check is a red
  run on the forge, so no local red receipt is needed;
- `fix-review` and any other push: a red receipt on a commit in the range that changes a
  test path and comes before the range's first code change. The `fix-review` brief asks for
  one reproducing test per finding that changes behaviour (§4.2);
- `resolve-conflict`: a merge of the base into the branch is exempt. It needs a full receipt
  on the new head;
- a range that changes no code path is exempt.

A PR opened before the red step is checked the same way over `base..head`.

**Enforcement.** `prLifecycleTdd` says what a missing step does:

- `block` (the default for this owner): before the PR, the state does not move on. With a PR
  open, the record gets the hold `tdd-evidence-missing` (scope merge, §3.2.5). The hold lifts
  when the evidence for that range is recorded or the supervisor records a skip. CI, reviews
  and fixes go on in the meantime;
- `warn`: one alarm per range, and a journal entry. Nothing waits;
- `off`: `test_first` is skipped, and `implementing` ends as before TDD: a commit beyond the
  base, then a receipt or an `advance`.

**Acceptance criteria as tests.** On a track with a `requirements` phase (`full` by
default), `prLifecycleCriteriaTrace = block` (owner, 2026-12-24 18:01) ties every acceptance
criterion to a test:

- Every list item under the acceptance-criteria heading (§3.2.1) starts with an ID matching
  `prLifecycleCriteriaIdPattern` (default `AC-` and a number), unique within the document.
  An item with no ID, or a repeated ID, fails the requirements check, so the work stays in
  `requirements`. The design review and the owner's sign-off (§3.2.7) therefore see the IDs.
- At the tip, each ID is named in at least one test path (a plain text search), **or** its
  list item carries the opt-out marker `prLifecycleCriteriaUntestedMarker` (default
  `untested:`) followed by a reason, for example `AC-4 Runs on Windows (untested: covered by
  the CI matrix)`. An opt-out with no reason does not count.
- The check runs when `testing` ends and on every head once a PR is open. A criterion with
  neither a test nor an opt-out keeps the work in `testing`, and with a PR open it adds the
  hold `criteria-untested` (scope merge). CI and reviews go on.
- The opt-outs are listed in the PR review prompt (Phase 0 (g)) and in the merge note, so
  the reviewers judge each reason. An opt-out added after the sign-off is a change to a
  signed-off document (§3.2.7): journalled, shown to the supervisor and named in the merge
  note.

`warn` raises one alarm per untested criterion instead of holding, and `off` skips the
check.

#### 3.2.7 Design review and owner sign-off

On a track listed in `prLifecycleDesignReview` (default `full,change`), the design phases end
in two gates before the first test is written (owner, 2026-12-24 17:45: "three-provider
review of plan/requirements/architecture. human signoff required to proceed after"):

1. **Design review.** When the last design phase of the track has its evidence, the engine
   runs the three-provider review on the design documents. The input is the full text of
   every recorded artifact (plan, requirements, architecture) at the branch tip, plus their
   diff since the last design review. No PR exists yet, so this uses the review tool's
   branch mode (built, Phase 0 (h), §14): `OWNER/REPO --branch B --artifacts PATH[#HEADING]…
   --repo-dir DIR [--since SHA]`, with `--since` set to the tip of the last design review.
   §3.4 says what the tool reads and writes. A verdict is keyed `(repo, branch, tip,
   designHash)`, where `designHash` is the SHA-256 of the exact review input. The tool counts
   a design round per `(repo, branch)`, as the distinct tips whose runs reached the reviewers.
   The round rules of §3.5 apply: after the round cap only Critical and High findings block,
   and later rounds review the delta. A branch run always sends the full text of every
   artifact, and `--since` adds the diff of those files, so a later round is the same run
   with a newer `--since`. The tool has no separate delta mode for a branch. Every other
   finding gets a recorded resolution: fixed, or written into the design document's open
   issues, or filed. The owning agent revises the documents and
   commits, and the new tip is reviewed. If the owning session is gone, the stall rules and
   G13 apply (§7.1, §4.2).
2. **Owner sign-off.** When the design review is clean, the engine raises the gate
   `design-signoff` through the ask policy (§8), bound to the tip and `designHash`. The gate
   ID hashes the record key, which is `forge:repo@branch` before a PR exists. The
   supervisor writes the brief: what the work is, the acceptance criteria, the main
   architecture choice and the review result. The engine writes no owner-facing prose
   (§8.1). The gate goes into the next digest batch. It is not urgent.
   - `proceed`: the work moves to `test_first`. The answer, the tip and `designHash` are
     recorded in `phases.signoff` (§5.2).
   - Changes requested (a `custom` answer): the record is held until the supervisor records
     which design phase to reopen. The owner's words go into the agent's brief. The work goes
     back to that phase, then through the design review again, and the gate is asked again
     as `-R2`, because the design it was bound to changed. A third round is never asked
     (`-R3`, §8.2). The record holds, and the supervisor takes it up with the owner.
   - `hold`: the hold `answer-hold` until the design changes.

While the record waits for the answer, no `resume-<phase>` dispatch starts and no stall alarm
is raised beyond the waiting-on-others class (§7.1).

```mermaid
stateDiagram-v2
    direction TB
    state "earlier design phase, as the supervisor records" as revise
    [*] --> design_review: the track's last design phase has its evidence
    design_review --> design_review: findings, documents revised, new tip reviewed
    design_review --> design_signoff: clean on the tip
    design_signoff --> test_first: owner answers proceed
    design_signoff --> revise: owner asks for changes
    revise --> design_review: evidence checked again, then the gate is asked as R2
    test_first --> [*]
```

The sign-off covers the design as it was reviewed. A later change to a signed-off document is
journalled, shown to the supervisor and named in the PR's merge note, and the PR's own review
reads it. It does not ask the owner again.

Code cannot slip in ahead of the sign-off unnoticed. Code committed before it fails the red
check of §3.2.6, because `base..R` then changes a code path. A PR opened before the sign-off
goes to `ci_pending` like any other (§3.2.2) and gets the hold `signoff-missing` (scope merge)
whatever `prLifecyclePhaseEvidenceMode` says, because the owner made the sign-off a
requirement. CI and reviews go on, and the hold lifts when the owner answers `proceed`.

The `fix` track has no design phases, so neither gate applies to it.

**What a design review reads** (`src/pr-review-branch.ts`). The tool resolves the branch once,
to the tip of `refs/heads/B`, or of `refs/remotes/origin/B` when there is no local branch.
Only a branch counts: a tag, a SHA, `HEAD` and a symbolic ref (an alias that points to
another branch) are refused. The name must pass the main rules of `git check-ref-format`, be
at most 255 characters, and hold no space, control or invisible character (any Unicode
character of the categories Z and C), so that it cannot pass for a sentence or hide text. The
tool passes it to the reviewers as data, JSON-quoted in a fenced metadata block.

Each `PATH` is read from the blobs of that tip, never from a work tree, so the input cannot
change during the run. A path is repository-relative with forward slashes, has no empty, `.`
or `..` segment and nothing under `.git`, and names a regular file committed on the branch,
never a symlink or a directory. The file must be UTF-8 text: a NUL or a U+FFFD refuses it. A
review takes at most 50 artifacts, each once, and a file over 8 times the review size cap is
not read. `PATH#HEADING` sends only the sections whose heading text matches exactly, every
one of them in document order, each running to the next heading of the same or a higher
level. The verdict records each section's line range (§3.4).

The section scan fails closed, and does not guess where a section ends. When the heading
itself, or the first later heading of the same or a higher level that would end the section,
is not clearly a top-level heading (a code fence or raw HTML that hides one, an indented
heading, a list item or block quote continuation), the tool refuses and tells the caller to
name the whole file, because cutting there could send too much or too little of the design.
Every refusal to read the input (this one, an unknown branch, a missing, binary or oversized
artifact) stops the run with exit 4, with no verdict file and no reviewer run. With
`--since SHA`, the diff of the named files between SHA and the tip is added, as whole files:
it includes the parts of a file outside any named heading. The tool reads no forge token and
calls no forge.

#### 3.2.8 Who runs the tests: the engine, for the full receipt

**Decision (owner granted G14 for mode `full`, 2026-12-25, §15):** the engine runs the repository's
full test suite itself and writes the `testing` phase's full receipt. An agent no longer
vouches for its own tests at the one step that gates "tests pass → draft PR".

Why:

- An agent-reported receipt is a statement. The agent chooses the command, the exit code it
  reports and the coverage it reports. A reviewer cannot tell `npm test` from `true`.
- The factory pattern's test-runner node is the one node with no judgment in it. It is a
  command, an exit code and a log, so it belongs to code (§2.1).
- CI on the head already catches a wrong receipt, but only after the PR is open, and not at
  all on a repository with no CI (§12, G10). A receipt the engine made itself is the
  evidence for those.
- A failing run comes with a log. The engine hands the log tail to the `resume-testing`
  dispatch, so the debugging agent starts from the failure and not from a description of it.

What it costs, and the answer to each:

| Concern | Answer |
|---|---|
| It runs code from the branch, with the owner's privileges | The same code an agent already ran in that worktree. Only records of AI-authored work are run (adoption only takes AI-authored PRs, §4.1). An optional wrapper (`prLifecycleTestWrapper`, an argument prefix such as a container runner) isolates it. A desktop has no network isolation by default, which is a residual risk the owner accepts by granting G14 |
| An agent could set the command to `true` | The command is a machine setting per repository, never read from the branch or taken from the agent (`prLifecycleTestCommands`). A repository with no entry falls back to the agent's receipt, and one alarm says so |
| The suite is heavy, and the owner limits heavy builds | One engine run at a time (`prLifecycleMaxTestRuns`, default 1), under the same load limit and heavy-build rule as a dispatch (§4.2). A run waits for a free slot |
| Dependencies and build output live in the agent's worktree | The engine runs in the record's own worktree, and only when that is safe: state `testing`, `git status --porcelain` empty, the tip equal to the recorded tip, and no live terminal in the worktree (the `terminals` fact). Otherwise it waits one pass |
| Flaky suites | A pass is a pass, and a fail is a fail. There is no automatic retry. The engine never re-runs a `(tip, command hash)` pair that has a result, so a run is idempotent. A flake is the agent's to diagnose, from the log |
| A hung suite | A timeout (`prLifecycleTestTimeoutMinutes`, default 30). The process tree is killed (`taskkill /T` on Windows, a process group elsewhere), and the receipt records `exit: null, timedOut: true`, which counts as a failure |
| Secrets in the environment | The child gets an allowlisted environment (`PATH`, home and temp variables, plus the names in `prLifecycleTestEnv`). Forge tokens and reviewer keys are never passed, and are never in the log. When the command exits, the runner reads the log back, redacts secret-shaped strings and rewrites the stored file scrubbed, so the file on disk, the tail shown and the tail given to an agent agree. While the command runs, the file holds raw output (issue #25) |
| It duplicates CI | Yes, deliberately. CI stays the merge gate (§3.3 clause 2). The engine run is the earlier, agent-independent gate that opens the PR |

How a run goes:

1. In `decide()`, a `testing` record with no full receipt on its tip, a clean worktree and a
   configured command yields the action `run-tests`. It is mechanical (§4.1) and needs no model.
2. Under the record lock the engine writes an intent `{ action: "run-tests", tip,
   commandHash }` (§6.4). Outside the lock it re-checks the preconditions above and spawns
   the command with `execFile` and an argument list, never a shell, in the worktree. The
   output goes to a log under `<stateDir>/pr-lifecycle/runs/<key>/<tip12>.log`, capped in size.
   The cap keeps the head and the end of the output and drops the middle, with a marker
   saying how many bytes went. A run that hit the cap reports `truncated`.
3. On exit it re-reads the tip and `git status --porcelain`. A tip that moved, or a worktree
   that became dirty, voids the run and is journalled as `tests-voided`. No receipt is written.
4. Otherwise it records a receipt with `source: "engine"`: command, exit code, tip, duration,
   log path and coverage. Coverage is parsed from the log by `prLifecycleCoverageRegex` (one
   capture group), and a missing match with `prLifecycleCoverageMin` set is a failure, not a pass.
   The runner only reports what it found (the last match between 0 and 100, or none). The
   engine applies the minimum and the missing-match rule, not the runner.
5. Exit 0 and coverage at the minimum: the phase is done. Otherwise the record stays in
   `testing`. The next pass dispatches `resume-testing` (G13) with the log tail. After
   `prLifecycleTestMaxFailures` (default 3) consecutive failing runs on different tips, one
   alarm and the one-shot gate `tests-failing`. The engine does not keep spending.

`prLifecycleTestRunner` takes three values:

| Value | Meaning |
|---|---|
| `off` | Agent-reported receipts, as in §3.2.1. The default until the owner turns the **A** setting on |
| `full` | The engine runs the full receipt. Red and green receipts stay agent-reported. **Granted by G14** |
| `all` | **Not granted.** As `full`, and the engine also checks the red and green steps. For red it runs the configured command in a throwaway detached worktree at R (`git worktree add --detach`), after `prLifecycleTestSetupCommands` has installed dependencies, and requires a non-zero exit. For green it does the same at T and requires exit 0. This proves the red run failed, which §3.2.6 lists as unprovable today. It still cannot prove the failure was caused by the new test, so the review keeps that judgment |

`all` costs a fresh install per run, so it comes after `full` has run cleanly for its
rollout stage (§14). If it fails to start for lack of a setup command, the engine falls back
to the agent's red and green receipts and raises one alarm.

Two limits of the runner today (`src/pr-lifecycle-test.ts`):

- **Windows batch launchers are refused.** A command whose first element ends in `.cmd` or
  `.bat` is not started, and the run reports a start failure with the reason, because Node
  cannot launch it without a shell and this section forbids a shell. The configured command
  must name the underlying executable (for example `node` with the script path). This is the
  current behaviour, not a settled decision: the owner has not yet decided whether to keep
  the refusal (open question 10, §16).
- **There is no `AbortSignal` yet.** A run ends by its own exit or by the timeout. A worker
  reload or shutdown cannot cancel one, and on POSIX the child runs in its own process group
  and can outlive the worker. §6.4 says what the next pass does about it.

An agent that still runs `mentat-pr-lifecycle tested --kind full` while the runner is on is
not refused. Its receipt is stored with `source: "agent"` and is advisory: the phase leaves
`testing` only on an engine receipt.

### 3.3 The merge condition

The engine merges only when all of the following hold. They are read live in one pass and
read again immediately before the merge call, and the merge call carries the head SHA. Each
item maps to a clause of the owner's auto-merge rule, and each threshold is a setting (§11).

1. The PR is open, not draft and not WIP. (Rule: "not a draft or WIP".)
2. CI on the exact `head` is success: no failed, pending or missing required checks. (Rule:
   "CI on the exact head SHA is success".) A repository with no CI does not meet this, with
   one exception the owner granted on 2026-12-23 at 17:24: a licence-only or docs-only PR may
   merge on a clean three-provider review. The engine does this with the reviewer account's
   approval and a merge as the bot, never as the owner (owner, 2026-12-24 09:10; §9.1).
   "Docs-only" is decided mechanically: every changed path matches
   `prLifecycleNoCiDocsPatterns`. A PR that changes code or scripts needs green CI first. Any
   other PR with no CI is held with `no-ci` (G10 in §15).
3. The three-provider review of the exact `head` is clean. Alternatively, every finding was
   resolved and the new head was re-reviewed clean (§3.5). (Rule: "three-provider review …
   of that exact head is clean, or every finding was fixed and the new head re-reviewed
   clean".) After the round cap, the clause is met instead by a delta review of the changes
   up to the exact `head` with no Critical or High finding in the changed lines (§3.5; owner
   rule, 2026-12-24 12:20).
4. The forge reports the PR mergeable with no conflicts. (Rule: "Forgejo reports it
   mergeable".)
5. The base is in `prLifecycleAllowedBases` (default `main`, `develop`). Otherwise it is a
   branch already merged below it in a stack. In that case the engine retargets the PR first
   (§10), because a merge into a branch that has already landed does not reach the trunk.
6. The repository is not excluded and is not paused, and no owner gate on this PR is open.
7. The record's policy allows merging. A dispatch that said "do not merge" (as this
   document's own PR does) sets `policy.autoMerge = false` (§5).
8. Forgejo only: the required approvals are present on `head` (§9.1), and the bot is allowed
   to merge into the base (`user_can_merge` on the branch protection read as the bot).
   Otherwise the engine raises the `merge-whitelist` gate. It never falls back to the
   owner's identity.
9. Stack depth is within the cap (§10).
10. The action's **A** setting is on, and the repository has finished its observe phase:
    its first 10 merges watched (G1, owner, 2026-12-24 09:08, and 17:40 for the merge
    count; §14).
11. With `prLifecycleTdd = block`, every range of `base..head` that changes a code path has
    its test-first evidence or a recorded exemption, so no `tdd-evidence-missing` hold is
    open (§3.2.6; owner, 2026-12-24 17:31).
12. No hold of scope merge or all is open (§3.2.5). Besides the holds above, this covers
    `signoff-missing` (§3.2.7) and `criteria-untested` (§3.2.6).

After merging, the engine appends one line to the merge log (default: the owner's backlog
report) with repo, number, head, merge commit, identity and the rule clauses checked. That
matches the rule's "log each merge". When the merge rests on a delta review, the log line,
the merge commit message and the Forgejo approval body each say so and name the reviewed
range `fromHead..head` (rule: "Say in the approval or merge note that the merge rests on a
delta review"). The log line also names the test-first evidence: the red commit of each
range, or the exemption and its reason (§3.2.6).

### 3.4 Review verdict identity

A verdict is stored per `(repo, number, head, diffHash)`. `diffHash` is the SHA-256 of the
`base...head` diff the reviewers saw. Retargeting a stacked PR keeps `head` but can change
the diff. A retarget never carries a verdict over: after the engine retargets a child, CI
and the review run again (owner, 2026-12-24 09:17; §10). `diffHash` is used in two ways:
to decide whether a retarget is allowed at all (only when the diff is unchanged), and to
tell a re-review of the same head from a new round. Keying on head and diff is stricter
than the rule, which keys only on head. Being stricter is the safe direction.

A **delta review** (§3.5) has its own key: `(repo, number, fromHead, head, deltaHash)`.
`fromHead` is the head the previous review covered. The tool writes the full commit id, however
`--delta-from` was typed. `deltaHash` is the SHA-256 of the exact reviewer input: the delta
diff `git diff <fromHead> <head>` plus the full text at `head` of each changed source file. A
delta's `diffHash` is narrower: it covers the delta diff alone, as sent (a one-line
placeholder for each binary file included, NULs escaped as in §3.5), not the full text. The PR
title, the author context and the per-run delimiter token are in neither hash. A delta verdict
answers only for that range. A verdict for another `fromHead`, or for the same range with a
different input (for example after the full-text settings changed), does not count. A
whole-PR verdict never stands in for a delta verdict, and a delta verdict never stands in
for a whole-PR one.

A **design review** (§3.2.7) has the key `(repo, branch, tip, designHash)` and no PR number.
The tool computes `designHash` over the review input alone (the artifact headers and texts,
and the diff when `--since` is given). The input holds neither the tip nor the branch name, so
the same input hashes the same on any commit, and the key carries the tip.

The review tool (Phase 0 (a), built) writes one answer file per provider under
`<stateDir>/pr-review/<owner>__<repo>-<n>-<head12>/` and a `verdict.json` next to them. A run
removes the previous `verdict.json` of its folder when it starts and writes the new one
last, atomically, so a file that exists was written by the latest run on that folder. The
folder of a delta run is `<owner>__<repo>-<n>-<head12>-delta-<from12>/`. The folder of a
design review is `<owner>__<repo>-branch-<slug>-<name8>-<tip12>-<designHash8>/`, where `slug`
is the branch name cut to safe characters and 40 characters, and `name8` is the first 8 hex
digits of the SHA-256 of the full branch name. `verdict.json` has a `kind` field, which is
`whole`, `delta` or `branch`, and `validateVerdict` rejects any other kind and any field that
belongs to another kind.

A `whole` or `delta` verdict records the overall verdict, the per-provider verdicts, the error
kind, `diffHash`, `round`, `head`, `base`, `ci` and the time. A whole-PR run that was given
`--tdd-red` and reached the reviewers also records `tddRed`: the red commit, the hash of the
test diff as the reviewers saw it and the hash of the failing test names and opt-outs. A
`branch` verdict records the repository, the branch, the `tip` the branch name resolved to,
`since` (the full commit id of `--since`, or null), `designHash`, the artifacts, `round`, the
verdict, the error kind, the providers and the time. It has no `number`, `head`, `base`,
`diffHash`, `ci` or `tddRed`.

The error kind is one of a fixed list (`validateVerdict` rejects any other):

- a reviewer failed: `quota`, `timeout`, `empty`, `spawn`, `reviewer-error`. The top-level
  kind is the one kind every failed reviewer shares, else `reviewer-error`;
- the run stopped before any reviewer saw the input, with `providers` empty: `ci` (CI failed,
  errored or timed out), `secrets` (a secret-shaped string or the forge token in the diff),
  `too-large` (over the size cap), `empty-diff`, and `tdd-evidence` (the `--tdd-red` evidence
  could not be built: the red commit, the repository or the failing-tests file was unusable,
  §3.2.6);
- the same, for a delta run only: `not-ancestor` (`fromHead` is not an ancestor of the head),
  `git` (the repository folder lacks a commit, git failed, timed out or printed too much, a
  shallow clone cannot decide the ancestry, or a changed path is not valid UTF-8) and
  `coverage` (the coverage check failed, §3.5). A `whole` or `branch` verdict with one of
  these kinds is invalid.

A `branch` verdict can have only the provider kinds and `secrets`, `too-large` and
`empty-diff`: it has no CI, so never `ci`, and no `--tdd-red`, so never `tdd-evidence`. A
design review that cannot read its input (an unknown branch, a missing artifact, a binary
artifact, an unreliable section, §3.2.7) stops with exit 4 and writes no verdict.

`errorKind` is set exactly when the verdict is `error`. For a whole-PR verdict, `diffHash` is
null only for a run that stopped before the diff was fetched: a `ci` stop, or a
`tdd-evidence` stop at the cheap `--tdd-red` checks, which run before the CI wait. Every
other run, including a `secrets`, `too-large` or `empty-diff` refusal and a TDD section
refused after the diff was fetched, has the hash of the diff text it fetched. For a delta
verdict, `diffHash` and `deltaHash` are null together, and only for an error of kind `ci`,
`not-ancestor`, `git` or `too-large` from a run that built no input. A `coverage` refusal and
a `secrets`, `too-large` or `empty-diff` refusal after the input was built have both hashes.
A `branch` verdict always has `designHash`, because the input is built before any refusal.
The `ci` field of `verdict.json` uses the review tool's own CI outcome (`success`, `warning`,
`failure`, `error`, `none`, `timeout`), not the engine's roll-up (§3.1). `empty-diff` is also
the fallback kind for any input refusal that is neither `secrets` nor `too-large`
(`scanErrorKind`), and a design review uses it when an artifact has no text beyond blanks and
headings.

A delta verdict also records `fromHead`, `deltaHash`, `files`, `fullTextFiles` and `coverage`.
Each entry of `files` has `path`, `oldPath` (the old name of a rename, else null), `status`
(`A`, `M`, `D`, `R` or `T`), `binary` and `hunks`. A hunk is a head-side line range
`{ start, end }`, with `deleted: true` for a pure deletion (§3.5). `fullTextFiles` lists the
paths sent in full. `coverage` is `{ ok, problems }`, or null when no input was built. A
file name that looks like a secret is replaced by `[name withheld: it looks like a secret]`
when the secret scan refuses the input, so the refusal does not write the secret into the
file. The coverage check confirms that every changed file and every changed line is in the
reviewer input (§3.5). A failed coverage check makes the verdict `error` of kind `coverage`,
never `clean`, and no reviewer runs.

Each entry of a branch verdict's `artifacts` has `path`, `heading` (null for a whole file) and
`lines`: a non-empty list of `[first, last]` pairs, 1-based and inclusive, one for each
section that matched the heading, or null exactly when the whole file was sent. A heading
that occurs twice gives two pairs.

The engine never parses reviewer prose to decide a verdict. It uses the tool's existing
classifier, which already keeps empty or failed answers as `error`.

### 3.5 Findings, rounds, the round cap and delta reviews

- A **round** is one review run on one head. `round` counts the distinct heads of this PR
  that have a verdict file of either kind (`whole` or `delta`) **and whose run reached the
  reviewers**, plus the head under review (`reviewRound` in `src/pr-review.ts`). A delta
  review is therefore a round in the same way as a whole-PR one: `reviewRound` reads the
  delta run folders (`…-<head12>-delta-<from12>`) with the others, and a head counts once
  however many runs, whole or delta, were made on it. A design review (§3.2.7) has its own
  count and never enters this one. A run that stopped before the reviewers (`ci`, `secrets`,
  `too-large`, `empty-diff`, `tdd-evidence`, and for a delta `not-ancestor`, `git` and
  `coverage`; `providers` empty) is not a round, and its `round` is null. It is derived from
  the files, so it survives a lost record. A re-review of the same head, after a retarget or
  after an error, is not a new round. The count reads only the review tool's own run folder,
  so a run started with `--out` elsewhere is not counted until issue #22 is fixed.
- **Whole-PR rounds**, 1 to `prLifecycleReviewRoundCap` (default **3**), review the full
  `base...head` diff. Before the cap every finding blocks. The way out is a fix and a clean
  re-review of the new head.
- **The last whole-PR round** (round 3 by default): only Critical and High findings block,
  and every one of them must be fixed. Medium and Low findings are filed as follow-up issues
  linked from the PR and then count as resolved. (Rule: "after 3 three-provider review
  rounds on one PR, only Critical and High findings block".)
- **After the cap there are no more whole-PR rounds** (owner rule, 2026-12-24 12:20:
  "whole-PR rounds stop at round 3"). Every later head gets a **delta review** instead. That
  is the three-provider review of only the changes since `fromHead`: the delta diff plus the
  full current text of the changed source files (§3.4). Files that match
  `prLifecycleDeltaFullTextExclude` (tests, docs, lock files by default) are sent as their
  diff only. The tool takes the setting as `--full-text-exclude GLOBS`, a comma-separated
  list. A glob may use `*` (within one folder), `**` (across folders; `**/` also matches no
  folder) and `?`. A glob with no `/` is matched against the file name in any folder, and any
  other glob against the whole path from the repository root. Matching is case-sensitive. The
  tool refuses a list with an empty item (a stray comma), a leading `/`, or any of `[`, `]`,
  `{`, `}`, `!`, `\` and NUL, because it cannot match them as written. Left out, the flag
  means the default list (§11). Given as an empty value, it excludes nothing, so every changed
  text file goes in full.
- **Where a delta starts.** The first delta starts at the head of the last whole-PR round.
  With `prLifecycleDeltaFrom = last-reviewed` (the default), each later delta starts at the
  head the previous delta reviewed. That is how the owner's sessions ran it by hand. Of the 5
  hand-run delta review folders (2026-12-23 and 24), three cover one PR, and the second and
  third each start at the head the one before them reviewed. `cap-head` instead reviews
  everything since the last whole-PR head each time, so earlier deltas are reviewed again at
  a higher cost.
- **What blocks in a delta review.** A finding blocks only when it is Critical or High
  **and** in the changed lines. Every other finding is filed as a follow-up issue linked
  from the PR and counts as resolved. That includes a Critical or High that a provider raises
  on unchanged code, as the rule says. When a delta review has a blocking finding, the fix
  gives a new head, and that head gets the next delta review in the same way.
- **"In the changed lines" is decided mechanically, in the safe direction.** The function is
  `isInChangedLines(location, files, headPaths?)` in `src/pr-review-delta-paths.ts`. A
  finding is outside the changed lines only when every place it names is either a changed
  text file whose changed lines it misses, or, when the caller passes `headPaths` (every file
  at `head`, which `listHeadPaths` returns), a file positively known to be unchanged. The
  triage output (§4.2) gives the place as a `file:line` at `head`, and the function also
  reads `file:line:col`, `file:start-end` and `file#L12` and the same with quotes or other
  decoration. The hunks are the head-side line ranges of `git diff -U0 <fromHead> <head>` for
  each file, and a finding is inside a hunk when its line range overlaps it. A pure deletion
  has no head lines, so it counts as the head line before the gap and the line after it (line
  1 only, when the lines were removed at the top of a file), so a finding on either neighbour
  blocks. That errs toward blocking, as intended. A deleted file, a binary file, a file with no
  hunks (a pure rename or a mode change) and the old name of a rename are changed as a whole,
  so any line in them is inside. Everything else answers "inside": a finding with no location
  or with one the function cannot read, a path it cannot place (a typo, an absolute or `..`
  path, a name in neither list), and a string that names several places when any one of them
  is inside or cannot be placed. The engine does not judge whether unchanged code was
  "caused" to fail by the change. The delta prompt (built, Phase 0 (f), worded as in the
  hand-run delta reviews) asks for findings in or caused by the changed lines. It says that
  code the delta did not touch is mentioned only when the defect is Critical or High, and
  plainly as unchanged code. The supervisor can still hold the PR (§4.3).
- **The delta must be a real delta.** `fromHead` must be an ancestor of `head`. The tool
  checks it with `git merge-base --is-ancestor`, after the CI wait. If it is not (a
  force-push or a rewritten history), there is no delta to review: the tool writes a delta
  verdict of error kind `not-ancestor` and exits 4, runs no reviewer and puts no whole-PR
  round in its place. The two names are on purpose: `not-ancestor` is the tool's error kind,
  and `history-rewritten` is the engine's hold and gate, which the engine adds when it reads
  that verdict or sees a new head that does not descend from the old one (§4.2). The engine
  holds `history-rewritten` and raises its gate (§12). A `fromHead` that the repository folder
  does not hold, and a shallow clone that cannot decide the ancestry, are error kind `git`,
  not `not-ancestor`. A base merge into the branch since `fromHead` is part of the delta and
  is reviewed with it. That is the safe direction.
- **What the reviewers get in a delta** (`src/pr-review-delta.ts`,
  `src/pr-review-delta-prompt.ts`). The input is the text diff of `<fromHead> <head>` with
  rename detection, then the full text at `head` of each changed source file that is not
  excluded, numbered by line, then the list of the changed files sent as their diff only. It
  is read from the commits' blobs, never from a work tree. The prompt says that everything
  after its opening is data. It carries the PR title on a separate line as a JSON string and
  writes every file name outside a diff header as a one-line JSON string. Every delimiter
  line of the input holds a random 128-bit token drawn for the run, which occurs in none of
  the input, the title, the author context or the repository name, so a changed file cannot
  forge a boundary. The token is in neither hash.
- **Binary files in a delta.** A file is binary by its blobs, never by what git says or by an
  attribute (the tool runs git with `--text`, so git prints every file as text). It is
  replaced by one placeholder line, and its bytes are never sent, only when all of these hold:
  every name it has (both, for a rename) has a known binary extension (the list in
  `src/pr-review-tdd.ts`), every side it has is a regular file, and a side of more than zero
  bytes has a NUL in its first 8000 bytes. A type change, a symlink and a submodule are
  never collapsed: they are shown in full. A source file with a NUL in it is text. The
  placeholder line is `binary file changed: NAME (mode OLD -> NEW, S1 -> S2 bytes, blob A/B)`.
  `NAME` is the path as a JSON string, followed by `(renamed from OLD)` for a rename. `S1`
  and `S2` are the sizes and `A` and `B` the first 12 characters of the blob ids, each side
  `absent` when it does not exist, so a mode change shows on both sides. The prompt tells the
  reviewers that a placeholder standing for a source file is itself a finding.
- **NULs and the secret scan in a delta.** A NUL in a text file is sent, and hashed, as the
  six characters `\u0000`. That escape ends in a word character and so hides a token right
  behind it from the scan rules that need a word boundary. The tool therefore also scans the
  input as git printed it, before the escape, and every changed file name as git printed it,
  both with no size cap. The size cap counts the escaped input.
- **The coverage check.** Before any reviewer runs, the tool checks that the input holds every
  change. A failure writes a delta verdict of error kind `coverage`, exits 4 and runs no
  reviewer, and the verdict's `coverage.problems` names each cause. The causes are:
  - a changed text file has no section in the diff, or a changed hunk is not in the sections
    sent, or the diff has a section that the list of changes does not name;
  - two changed files print the same `diff --git` header, because git does not quote a space
    and two renames can collide, so neither section can stand for the other;
  - a call that asked git for a batch of paths printed a change that the full list of changes
    (`git diff --raw`) lacks, because git pairs renames among the paths it is given and the
    pairing can differ from the full list;
  - a later git call printed a section differently from the one already kept, so dropping it
    would hide a change;
  - a blob is missing or is not a blob, or a full text is not in the input.

  A delta over the size cap (the same cap as a whole-PR diff, `prReviewMaxDiffKb`) or with
  more than 2000 changed files is refused with kind `too-large`, and not by this check.
- **The merge note.** A merge that rests on a delta review says so (§3.3).
- The owner's 2026-12-22 addition: a finding also counts as resolved when it is a
  pre-existing bug filed as an issue, or when it is declined with evidence the supervisor has
  checked, provided the Claude and Google reviews are clean. A decline is a judgment, so the
  engine never decides it. It accepts a resolution only through the supervisor
  (§4.3, `resolveFinding`). The resolution names the finding, the issue or evidence, and who
  checked it, and the engine writes it to the journal.
- Quota fallback (owner, 2026-12-22): while the Google provider is out of quota (HTTP 429),
  a round that is clean from both Codex and Claude counts as clean. This applies only when
  `verdict.json` records Google's error kind as `quota`. Any other Google error is an error.
  It applies to whole-PR and delta rounds alike. Setting: `prLifecycleQuotaFallback`.
- Severity and location come from the triage agent's structured output (§4.2), not from
  regexes over prose. The engine only checks that every finding in the verdict files has
  exactly one resolution entry, and places each location against the delta's hunks itself.
- Hard ceiling: `prLifecycleReviewRoundCeiling` (default 10, proposed), counting rounds of
  both kinds. When a PR reaches it, the engine raises one owner gate (`round-ceiling`)
  instead of dispatching another round.
- With `prLifecycleDeltaReview` off, the engine keeps the pre-2026-12-24 behaviour: whole-PR
  rounds continue after the cap, and only Critical and High findings block.

---

## 4. Mechanical and dispatched transitions

### 4.1 Mechanical: done by the engine, no model calls

| Step | Action | Guard | Covered by a standing rule today? |
|---|---|---|---|
| Adopt a PR | Create a record for an open AI-authored PR in a managed repository | none (read only) | Yes (read only) |
| Run the design review | Run the review tool in branch mode on the design documents: `--branch B --artifacts … --repo-dir DIR [--since SHA]` (§3.2.7; built, Phase 0 (h)) | The last design phase's evidence checked; no verdict on this tip and `designHash`; review slots free; in act mode `DIR` is the engine-owned clone (issue #38, below) | Not under a standing rule: the owner chose it on 2026-12-24 17:45. It writes nothing to the forge |
| Run the review | Run the review tool as a child process: `node pr-review-cli.ts OWNER/REPO N`, or with `--delta-from <fromHead> --repo-dir DIR` after the round cap (§3.5; built, Phase 0 (f)), or with `--tdd-red R --repo-dir DIR` for the TDD evidence (§3.2.6; built, Phase 0 (g)), not the POSIX shell shim | CI success on `head`; no verdict of the due kind on this head (§3.5); review slots free; in act mode `DIR` is the engine-owned clone (issue #38, below) | Yes: owners run it today. The engine being the one to start it is covered by the tool's purpose |
| Run the test suite | Run the configured command in the record's worktree and record a full receipt (§3.2.8) | State `testing`, no full receipt on the tip, clean worktree, tip as recorded, no live terminal in the worktree, a free test slot, command configured | **G14** (granted for `full`, §15). Off until the **A** setting is on |
| Leave draft | Remove the WIP prefix (Forgejo) or call `gh pr ready` (GitHub) | Clean on `head`; no `keep-draft` hold; `policy.autoMerge` | **G2** granted 2026-12-24 09:13 |
| Approve | Post an approval on `head` as the reviewer account (Forgejo only) | §9.1 | **G3 (a)** granted 2026-12-24 09:10. Never as the owner |
| Merge | Merge as the bot (Forgejo) or the `gh` login (GitHub) with the repository's default style, passing `head` (Forgejo `head_commit_id`, GitHub `sha`) | §3.3 re-read | **G1** granted 2026-12-24 09:08 |
| Pull the target | `git fetch origin`, then `git merge --ff-only origin/<target>` in the checkout that has the target branch checked out, or `git fetch origin <target>:<target>` | Fast-forward only. Uncommitted changes: save a patch, pull, reapply, report. Diverged: stop and report | Yes ("Pull the target branch after a merge") |
| Retarget a child | Change a stacked PR's base to its parent's base after the parent merged, then request CI and review again | Parent merged; forge did not retarget; the child's diff against the new base is identical (`diffHash` unchanged), otherwise gate `retarget-diff-changed` | **G7** granted 2026-12-24 09:17 |
| Remove the worktree | `orca worktree rm` (or `git worktree remove`) after the checks in §4.4, at merge time | §4.4 | **G5** granted 2026-12-24 09:14, Forgejo and GitHub |
| Delete the local branch | `git branch -d` | Branch tip is contained in the target | **G5** |
| Delete the remote branch | Forge API, after writing a restore record (repo, branch, SHA, reason) | Hourly cleanup step 4 conditions on Forgejo; on GitHub, the head branch of a PR merged at that tip | **G6** granted 2026-12-24 09:15, Forgejo and GitHub |
| Mark manually merged | Forgejo `Do: manually-merged` | The PR's exact head is an ancestor of its base; the repository already allows manual merge; the engine never changes that setting | **G8** extended 2026-12-24 09:17 to any open PR (not only stacks), for agents and the engine |
| Close a verified no-op PR | Close with a comment naming the base commit that carries the change; keep the branch | Applying the PR to its base gives a tree identical to the base tree (`git merge-tree --write-tree`), checked on the live base tip right before closing. Partial overlaps go to the owner (gate `partial-overlap`) | Granted to agents 2026-12-24 08:51 (N1). Engine: through **G1** |
| Re-run failed CI once | Forge re-run API for the failed job | Once per `head`, before any `fix-ci` dispatch, `prLifecycleCiRerun` on | **G9** granted 2026-12-24 09:18 |
| Raise an owner gate | Append a ledger `block` (§8) | One-shot | Yes (ledger route exists) |
| Raise an alarm | Panel, notification, journal | Once per `(record, state, head)` | Yes |

**Where the review tool reads git (hard requirement, issue #38).** Three review modes read
git: `--delta-from`, `--tdd-red` and `--branch`. Each takes the repository from `--repo-dir`
and trusts the objects stored there, because git does not check that an object hashes to its
name. An agent that can write to that repository (its own worktree, with its loose objects,
packs and `objects/info/alternates`) could therefore give the reviewers false text under
genuine commit SHAs. The tool closes everything else it can (replacement refs, grafts, the
commit graph, shallow files, attributes and lazy fetch, and the user, system and global git
config, §16; it overrides the config keys it depends on and does not disable `.git/config`)
but not this. The usage text for branch mode says `--repo-dir` must be a repository that the author
of the reviewed documents cannot write to.

So before the engine calls any of these modes in act mode, it must build them from an
engine-owned clone. That is a cache repository under `<stateDir>/pr-lifecycle/git/`, which
the engine fetches from the forge with `fetch.fsckObjects=true`, and which holds the base,
the head, `fromHead` and the red commit R of the record's red receipt. An agent's worktree
may be used in observe mode only. This is a requirement of act mode, not an improvement
(issue #38, §14).

### 4.2 Dispatched: judgment, handed to a narrowly scoped agent

| Trigger state | Dispatch kind | The agent must | The agent must not |
|---|---|---|---|
| `ci_red` | `fix-ci` | Reproduce locally (the failed CI on the old head is the red step, §3.2.6), fix, run the full suite and record a full receipt, commit in ECC format, push to the same branch (or the same AGit topic) | Force-push, merge, change the draft state, touch other branches, edit CI to skip checks |
| `review_findings` | `fix-review` | Triage each finding into fix, file (pre-existing, post-cap Medium/Low, or in a delta review outside the changed lines) or propose decline. Write `findings.json` (id, provider, severity, `file:line` at `head` where the finding has one, resolution, issue link or evidence). Fix the "fix" items test first: for each one that changes behaviour, commit a test that reproduces it, run it and record the red receipt, then fix it and record green and full receipts (§3.2.6). Push and file the issues | Decide a decline alone. A proposed decline goes to the supervisor through `resolveFinding`. Change code for a behaviour finding before its reproducing test is committed |
| `conflict` | `resolve-conflict` | Merge the base into the branch (no rebase, so no force-push), resolve, run the full suite and record a full receipt, push | Rebase or force-push |
| `testing` with a passing receipt (not now: G12, §15) | `open-pr` | Open the draft PR with a real title and body | Open one beyond the PR cap or the stack depth |
| `testing` after a failing engine run (§3.2.8) | `resume-testing` | Read the log tail in the brief, find the cause, fix it test first (§3.2.6), commit and push. The engine runs the suite again on the new tip | Edit the configured command, skip or weaken a test, change coverage settings |
| A stalled pre-PR state whose owning session is gone (G13, granted 2026-12-24 17:37 for every pre-PR phase, §15) | `resume-<phase>` | Continue the work from the recorded phase, artifacts and branch, record evidence through the CLI | Skip a phase of the track, rewrite a finished phase's artifact without saying so, write code before the red step (§3.2.6), open a PR before a passing full receipt |

How a dispatch runs:

1. Under the record lock, the engine writes `dispatch = { kind, head, requestKey, startedAt,
   attempts }`. `requestKey` is deterministic: `prl:<recordKey>:<kind>:<head12>:<attempt>`.
2. Outside the lock, the engine writes a brief file and calls
   `orca orchestration worker-start --spec-file <brief> --worktree <record worktree selector> --task-title "PRL <kind> <repo>#<n> @<head8>" <launch args>`.
   The launch args come from the existing launch selection (`launch.ts`). The brief contains
   the exact head, `failingCiReport` output or the reviewer answer files, the rules above,
   the forge identity rules for that forge and a `worker_done` instruction.
3. The engine records the returned request ID and dispatch ID when Orca reports them. If the response is lost (crash
   or timeout), the next pass **reads and never repeats**: it reads the Task and its latest dispatch (`dispatch-show --task`),
   finding the Task by the step key in its spec, and calls `request-show` only when it holds an ID Orca reported.
   Check these cases **in this order**; the first that matches decides:
   1. The Task shows a dispatch **that no earlier attempt of the series recorded** (its dispatch id is not among the
      `dispatchId`s of the record's `attempts` list; `dispatch-show --task` answers the latest dispatch, which may be an earlier attempt's),
      or `request-show` says `completed` for the ID of this attempt: the engine adopts it.
   2. The Task and its latest dispatch were read successfully and case 1 did not match, and `request-show` says
      `absent` for an ID Orca reported (Orca says the request never existed): the engine may
      start a new attempt, once, with the attempt counters of §8.1 applying, and only if the head still equals the
      dispatch's head (if it moved, the record is re-evaluated from `ci_pending` instead).
   3. Anything else (`pending`, a lost response with no reported ID, a failed read, a Task with no dispatch yet):
      the original call may still take effect, so the engine **starts nothing** and keeps the reservation. After
      the ambiguity window (`docs/orchestration.md` §5 step 4) it follows the hold and the owner's "release" of
      `docs/orchestration.md` §5; only after the release may the next series start, on a new Task.

   The "one retry" of the dispatch timeout (step 5 and §10) applies only to a dispatch that **started** (case 1)
   and pushed no new head; an ambiguous start (case 3) is never retried automatically.
4. The engine does not wait on the agent. It watches the forge. A new `head` that is a
   descendant of the old one ends the dispatch and returns the record to `ci_pending`. A head
   that is **not** a descendant means a rewritten history: hold `history-rewritten` and
   alarm.
5. No new head within `prLifecycleDispatchTimeoutMinutes` (default 90): one retry with
   `--retry-of`. After that, an alarm and the one-shot owner gate `dispatch-failed`.
6. Reuse: if the PR's owner agent is live and idle (from `orca-collector`), the engine may
   send the brief to it as orchestration mail instead of starting a new worker. Setting:
   `prLifecycleReuseOwner` (default on).
7. Caps: `prLifecycleMaxDispatches` (default **1** at first, owner 2026-12-24 09:12) running
   at once overall, and `prLifecycleMaxDispatchesPerRepo` (default 1). A dispatch also waits
   for the machine's load limit (measured in Node, per roadmap §2.4), the owner's limits on
   owners per project, and the owner's heavy-build rule, which every brief states. The global
   pause and per-project pauses stop new dispatches.

Dispatching without asking is granted (G4, owner, 2026-12-24 09:12) for red CI, review
findings on any PR and conflicts, including re-dispatch after a restart, within these caps.

### 4.3 The supervisor's part

The supervisor stays the only session that talks to the owner, and the engine stays out of
the supervisor's judgment. Each supervisor check gets an engine summary (§7.3). The supervisor
can call two engine RPCs:

- `prLifecycle.resolveFinding(recordKey, findingId, resolution, evidence)`: records a
  supervisor-checked decline or a filed pre-existing issue (§3.5). It is journalled with the
  caller handle.
- `prLifecycle.hold(recordKey, reason)` and `prLifecycle.release(recordKey)`: a manual hold.
  This is the "leave this sensitive PR as a draft" case from the audit.

### 4.4 Cleanup checks

Cleanup follows the existing `cleanup-merged-worktree` procedure. The engine touches a
worktree only when all of these hold:

- it is not the main checkout;
- `git status --porcelain` is empty, ignored files aside;
- its branch tip is contained in the target branch (or, after a squash merge, the trees are
  equal by `git cherry`);
- no Orca terminal is open in it;
- it is on this machine (paired-host worktrees are listed, not touched, in v1);
- it contains no other worktree. A nested worktree that passes every other check is removed
  first, innermost first, and then its parent is checked again (owner rule change,
  2026-12-24 08:54).

The checks are the same as steps 1 to 3 of the supervisor prompt's hourly cleanup. That
section was added in prompt v39 and is still in the live prompt. It also preserves local
files by hard-linking them into the main checkout before removal. A worktree that fails a check is kept with the reason recorded. After
`prLifecycleCleanupStallHours` it raises one alarm. Files in the main checkout that only exist
locally (for example `.mentat/`) are never touched.

---

## 5. Record schema and location

### 5.1 Where

The records live in the plugin state directory, next to the ledger, outside Orca's plugin
storage (whose 5 MB cap the roadmap already notes):

```
<stateDir>/briefings/ledger.jsonl                  existing
<stateDir>/briefings/ledger.lock                   existing
<stateDir>/briefings/pr-lifecycle/
    records/<forge>__<owner>__<repo>__<n>.json     one per PR, written atomically (temp file + rename)
    records.lock                                   record writes
    journal.jsonl                                  append-only: transitions, actions, alarms, gate raises
    engine.lock                                    held for the life of the running loop
    heartbeat.json                                 last completed pass: time, duration, errors per repo
    archive/                                       done and closed records after 7 days
```

`<stateDir>` is `defaultPaths().stateDir`. The per-OS state directory work in roadmap §2.4
moves it, and the engine moves with it. No path is hard-coded.

### 5.2 Record

Every field marked *derived* can be rebuilt from the forge, the review run folders, Orca or
the ledger. Losing a record therefore loses only history.

```jsonc
{
  "schema": 1,
  "key": "forgejo:owner/repo#12",            // forge kind + repo + number; work registered before its
                                             // PR keeps "forgejo:owner/repo@fix/thing" for life and gets "number" later
  "forge": "forgejo",                        // "forgejo" | "github"
  "repo": "owner/repo",
  "number": 12,
  "flow": "branch",                          // "branch" | "agit" (Forgejo AGit, §9.3)
  "project": "mentat-project-slug",          // Mentat project, for the ledger and pauses
  "headBranch": "fix/thing",                 // or the AGit topic
  "track": "full",                           // "full" | "change" | "fix" | "adopted" (§3.2.2)
  "phases": {                                // per phase; derived from evidence where possible
    "planning":     { "status": "done", "evidence": "docs/thing.md#Plan", "blob": "<sha>", "at": "…", "by": "term_…" },
    "requirements": { "status": "done", "evidence": "docs/thing.md#Acceptance criteria", "blob": "<sha>", "at": "…" },
    "architecture": { "status": "skipped", "reason": "…", "at": "…" },
    "implementation": { "status": "done", "tdd": "red-green",     // "red-green" | "refactor" | "n/a" | "skipped" (§3.2.6)
                        "red":   { "kind": "red", "command": "…", "exit": 1, "tip": "<sha>", "failing": ["…"], "at": "…" },
                        "green": { "kind": "green", "command": "…", "exit": 0, "tip": "<sha>", "at": "…" } },
    "designReview": { "tip": "<sha>", "designHash": "<sha256>", "verdict": "clean", "round": 1, "runDir": "…" },
    "signoff":      { "gate": "PRL-DESIGNSIGNOFF-3f9a2c", "answer": "proceed", "tip": "<sha>", "designHash": "<sha256>", "at": "…" },
                                             // both only on tracks in prLifecycleDesignReview / …Signoff (§3.2.7)
    "testing":      { "status": "done", "receipt": { "kind": "full", "source": "engine",     // "engine" | "agent" (§3.2.8)
                                                       "command": "…", "commandHash": "<sha256>", "exit": 0, "timedOut": false,
                                                       "tip": "<sha>", "coverage": 84.2, "durationMs": 91000, "log": "…", "at": "…" },
                       "failedRuns": 0 }
  },                                         // a phase with no entry yet is "pending"; adopted PRs: "unknown"
                                             // "phase" itself is not stored: it is derived from "state" (§3.2)
  "registeredBy": { "handle": "term_…", "dispatchId": null },   // who registered the work, if anyone
  "worktree": { "host": "local", "path": "/abs/path", "branch": "fix/thing" },  // derived when possible
  "policy": {
    "autoMerge": true,                       // false when the dispatch said "do not merge"
    "keepDraft": false,
    "source": "registration"                 // "registration" | "ledger:<id>" | "supervisor"
  },
  "state": "review_due",
  "stateSince": "2026-12-24T08:40:00-05:00",
  "holds": [ { "kind": "paused", "since": "…", "detail": "…" } ],
  "facts": {                                 // derived: the last pass's facts
    "head": "<sha>", "base": "main", "baseSha": "<sha>",
    "draft": false, "mergeable": "yes",
    "ci": { "head": "<sha>", "state": "success", "required": ["…"], "missing": [] },
    "review": { "kind": "whole", "head": "<sha>", "diffHash": "<sha256>", "verdict": "clean", "round": 2, "runDir": "…" },
                                             // a delta: { "kind": "delta", "fromHead": "<sha>", "head": "<sha>", "deltaHash": "<sha256>", … }
    "approvals": { "head": "<sha>", "official": 1, "required": 1 },
    "stack": { "parent": null, "depth": 1 },
    "merged": false, "closed": false,
    "observedAt": "…"
  },
  "follows": null,                          // key of a done record this work reverts or fixes (§3.2.5)
  "tddRanges": [ { "from": "<sha>", "to": "<sha>", "evidence": "red-receipt", "red": "<sha>" } ],
                                             // one per pushed range with the PR open (§3.2.6):
                                             // "red-receipt" | "red-ci" | "n/a" | "skipped" | "missing"
  "resolutions": [ { "finding": "codex-3@<head12>", "kind": "filed", "ref": "owner/repo#45", "by": "supervisor", "at": "…" } ],
  "intent": null,                            // { action, head, requestKey, startedAt }: §6.4
  "dispatch": null,                          // { kind, head, requestKey (Mentat's step key), requestId (Orca's, null until reported), dispatchId, startedAt, attempts: [{ attempt, requestId, dispatchId, startedAt }] }
  "gates": [ { "id": "PRL-NOCI-3f9a2c", "kind": "no-ci", "boundTo": "<head>", "raisedAt": "…" } ],
  "alarms": [ { "kind": "stall", "state": "ci_pending", "head": "<sha>", "raisedAt": "…" } ],
  "lastProgressAt": "…",
  "backoff": { "until": null, "failures": 0 },
  "rev": 17                                  // increases on every write; optimistic check under the lock
}
```

### 5.3 Journal

`journal.jsonl` gets one JSON object per line: `{ at, key, from, to, action?, result?, actor:
"engine" | "supervisor:<handle>" | "forge" | "owner", mode: "observe" | "act" }`. In observe
mode, actions are written with `mode: "observe"` and `result: "would"`, so the log shows what
the engine would have done (§14). The journal is append-only and rotated like `errors.jsonl`.

### 5.4 Registration

Agents can register work before a PR exists, so the engine knows the branch, worktree,
track and policy. Registration goes through an RPC (`prLifecycle.register`) and through a
small Node-run CLI that follows the same rules as `pr-review-cli.ts` (§16):

- `mentat-pr-lifecycle register --repo OWNER/REPO --branch B [--track full|change|fix
  --reason TEXT] [--no-merge] [--keep-draft]`;
- `mentat-pr-lifecycle evidence --key K --phase P --artifact PATH[#HEADING]|URL`: records a
  phase's evidence. The engine checks it (§3.2.1) on its next pass, and the phase is done
  only when the check passes;
- `mentat-pr-lifecycle tested --key K --kind red|green|baseline|full --command TEXT --exit N
  [--failing NAME…] [--coverage PCT] [--reason TEXT] [--log PATH]`: records a receipt for
  the worktree's current tip, and refuses when the worktree is not clean. `--kind` defaults
  to `full`, and `baseline` needs `--reason` (§3.2.6). The record stores it as
  `source: "agent"`. With `prLifecycleTestRunner` on, a full receipt from the CLI is advisory
  and the engine's own run decides (§3.2.8);
- `mentat-pr-lifecycle advance --key K` (ends `implementing`, only with `prLifecycleTdd =
  off`) and `skip --key K --phase P --reason TEXT` (only for a phase the track skips, or by
  the supervisor). The supervisor alone may skip the red step with `--phase red`;
- `mentat-pr-lifecycle reopen --key K --phase P --reason TEXT`: goes back to an earlier
  pre-PR phase of the track, for example when the architecture work finds a missing
  requirement. Not allowed once a PR is open: from then on, design changes are fixed inside
  the PR;
- `mentat-pr-lifecycle abandon --key K --reason TEXT`: ends pre-PR work as `closed`. The
  branch and worktree are kept.

The engine never writes these itself. Registration is optional. An open PR that was never
registered is adopted at `pr_submitted`, track `adopted`, with `policy.autoMerge` taken from
the repository's settings.

---

## 6. Reconcile loop, locking, restart and crash behaviour

### 6.1 The loop

The engine runs in the worker as its own `setTimeout` chain. It uses a generation counter, the next pass scheduled only after the
previous pass finished, and `unref()`. It is its own loop, but it runs only while the
supervisor clock is on (owner, 2026-12-24 17:38; setting `prLifecycleRunWithClockOff`,
default off). Turning the clock off stops the passes after the one in progress, and turning it
on starts them again with a full pass. While the clock is off, PRs wait as they do today:
nothing is merged, re-run, reviewed or dispatched, and no stall alarm is raised. The panel
shows "PR engine stopped: clock off". A pass:

1. Hold `engine.lock` (taken once when the loop starts; see §6.2).
2. Read the settings. A mode of `off` ends the pass.
3. For each managed repository (`prLifecycleRepos`), in parallel up to
   `prLifecycleRepoConcurrency` (default 3):
   - Read the open PRs, plus PRs closed since the last pass's checkpoint, so that merges made
     by others are seen.
   - For registered work with no PR yet, read the branch tip, the commits beyond the base, the
     worktree's clean state and each recorded artifact's blob at the tip, with `git` in the
     record's worktree (§3.2.1).
   - Collect facts (§3.1). Slow forge, git and CLI calls run **outside** any lock.
4. For each PR, call the pure `decide(record, facts, settings, now)`. It returns the new
   state, holds, and the actions, gates and alarms to perform. It has no I/O.
5. Under `records.lock` (via `withFlock`), re-read the record, check `rev` and write the new
   state and any intent. Release the lock.
6. Perform actions outside the lock (mechanical calls, dispatches, gates through the ledger
   lock). Under `records.lock`, record each result.
7. Write `heartbeat.json`.

The interval is `prLifecycleIntervalSeconds` (default 120). After forge errors the pass backs
off per repository (×2, up to 15 minutes). The interval is a ceiling, not a floor: a
`register` call, a finished dispatch or a finished review run triggers an early pass for that
record.

### 6.2 Locking

| Lock | Holder | Scope | Pattern reused |
|---|---|---|---|
| `engine.lock` | The running loop, for its lifetime, taken non-blocking | One engine per machine. A second Orca window or worker shows "engine running elsewhere" and stays read-only | `acquireClockLock` / `probeClockLock` |
| `records.lock` | Each record write, short | Read, compare `rev`, write, release. No network inside | `withFlock` + `writeJsonAtomic` |
| `ledger.lock` | Raising an owner gate | Append `block` under the lock, after checking the ledger for the same ID | `recordUnderLedgerLock` |
| review slots | The review tool | Unchanged (`acquireSlot`) | existing |

The AGENTS.md rule applies: keep slow CLI and git calls out of `withFlock`, and write state
atomically. `withFlock` currently spawns `flock(1)`, which is Linux-only (roadmap §2.4). The
engine calls only the `withFlock` and clock-lock APIs and adds no direct `flock` spawn, so it
gets the Node lock when §2.4 lands. Until then, **act mode is refused on non-Linux hosts**.
Observe mode works everywhere with a best-effort in-process mutex.

One machine per repository: the lock is per machine. Two machines managing the same
repository could both dispatch fix agents, although head guards stop them both merging.
`prLifecycleRepos` is therefore per machine, and the docs say a repository goes on one
machine's list. The engine also flags merges, approvals and pushes it did not make. It writes
them to the journal as `actor: "forge"` and raises one alarm when an unknown actor keeps
acting on a record the engine is dispatching for.

### 6.3 Restart

The engine trusts nothing from memory. On start:

1. Take `engine.lock`. Read `heartbeat.json` and note the downtime in the journal.
2. Load the records. A record that fails to parse is renamed `*.corrupt-<time>` and rebuilt.
3. Run a normal pass. Every exit condition is a live fact, so each record lands in the right
   state. Restart needs no special recovery code: it is the ordinary pass.
4. Records with an `intent` or a `dispatch` are resolved first (§6.4).
5. If the record directory is missing entirely, the engine rebuilds from the forge:
   - adopt every open AI-authored PR in the managed repositories;
   - work out `round`, and after the cap the next delta's `fromHead`, from the review run folders;
   - find gates from the ledger by their deterministic IDs;
   - find dispatches from Orca's `worker-list` by task title prefix `PRL `.

What survives a restart:

- the forge state;
- review verdict files;
- the ledger;
- Orca's own dispatch receipts;
- the records and journal (as a cache and as history).

What does not survive: in-process timers, which are recomputed from stored timestamps, and a
review child process that dies with the worker. A review whose `verdict.json` never appeared
is rerun once its run folder is older than `reviewerTimeoutMinutes × 2`.

### 6.4 Crash between deciding and acting

Every mutating action follows the same order:

1. **Intent.** Under the lock, write `intent = { action, head, requestKey, startedAt }`.
2. **Act** outside the lock, guarded by `head`.
3. **Record.** Under the lock, write the result and clear `intent`.

After a crash at any point, the next pass sees `intent` and re-reads the forge:

| Action | Crash after intent, before or during the call | Resolution |
|---|---|---|
| Merge | Did it land? | If the forge says `merged`, record it. If not, re-check §3.3 and merge again (still head-guarded). A double merge is impossible: the second call fails on a merged PR |
| Approve | Posted? | If an official approval on `head` by that identity exists, done. Otherwise post |
| Leave draft | Done? | `draft` false means done. Otherwise do it again (idempotent) |
| Dispatch | Started? | Read the Task and dispatch by the step key in the task spec (`docs/orchestration.md` §4); an uncertain `worker-start` is never repeated (§4.2 step 3) |
| Gate | Raised? | The ledger has that ID (§8), so it is never appended twice |
| Pull the target | Partly applied? | A fast-forward is atomic in git. Re-run it. A saved patch is reapplied only if it is still listed in the intent |
| Cleanup | Partly done? | Each sub-step checks its target exists first |
| Run tests | Did the run finish? | The runner has no `AbortSignal`, so a reload or shutdown cannot stop a run (§3.2.8). The intent has no receipt behind it, so the pass treats the run as voided: it journals `tests-voided`, clears the intent, and runs the `(tip, command hash)` pair again once the §3.2.8 preconditions hold. A child that outlived the worker is not tracked, and a dirty worktree it leaves behind makes the engine wait |

---

## 7. Stall detection

### 7.1 Per record

`lastProgressAt` advances when the state changes, `head` changes, a dispatch starts, or a
review or CI run completes. A record **stalls** when `now − lastProgressAt` exceeds the
threshold for its state class. The thresholds are proposed defaults (settings, §11):

| Class | States | Default |
|---|---|---|
| Design (pre-PR) | `planning`, `requirements`, `architecture`, `design_review` | 24 h with no evidence recorded and no commit on the branch |
| Building (pre-PR) | `test_first`, `implementing`, `testing` | 48 h with no new commit and no receipt |
| Mechanical | `review_due`, `ready_draft`, `merge_ready`, `merged`, `cleanup` | 2 h (should be minutes; hours means something is broken) |
| Waiting on CI | `ci_pending` | 2 h after `ciWaitMinutes` |
| Waiting on an agent | `ci_red`, `review_findings`, `conflict` | 6 h |
| Waiting on others | `design_signoff`, `awaiting_approval`, `wait_base`, holds | 24 h |

A stall raises **one** alarm per `(record, state, head)`, and it cannot repeat. The alarm goes
to the panel, to an Orca notification and to the journal. It is not a question to the owner.
An alarm becomes an owner gate only when the stall has a gate kind of its own (§8.2).

### 7.2 Engine-level

- `heartbeat.json` older than 3 × the interval while the supervisor clock is on: the panel
  shows "PR engine stalled", and the supervisor precheck reports it. With the clock off an
  old heartbeat is expected and raises nothing (§6.1).
- One repository failing every pass for 1 hour (forge down, token rejected): one alarm per
  repository.
- More than `prLifecycleMaxDispatches` records waiting for a dispatch slot for 6 hours: one
  capacity alarm.

### 7.3 What the supervisor sees

Each supervisor check gets one block from the engine:

- counts by phase, and by state within each phase;
- records stalled, holds and gates open;
- mechanical actions taken since the last check;
- records waiting on the supervisor (`resolveFinding`).

This replaces the supervisor's hand-kept "ready-for-approval" and "unowned" lists. Changing
the live prompt to rely on this is a later, separate change. It is out of scope here.

---

## 8. Owner gates through the ask policy

### 8.1 Mechanism

The engine does not add a second way of asking. It uses the ask policy on
`feat/fewer-questions` (`src/ask-policy.ts`) and the existing ledger:

1. **Raise.** The engine appends a ledger `block` event under `ledger.lock`:
   - `ids: [gateId]`;
   - the record's project;
   - a `detail` of plain facts: `owner/repo#N`, head, state, what the gate is about and what
     the engine will do on each answer.

   Naming `owner/repo#N` lets `extractRefs` and `findPriorAnswers` link the gate to earlier
   answers about the same PR.
2. **Brief.** The engine writes no owner-facing prose. Briefs are written by the supervisor
   and verified, never templated. Each check already lists blockers with no brief, so the
   supervisor writes one in `decisions/<project>.json`.
3. **When it is asked.** The ask digest decides. Since the owner's 2026-12-24 08:50 answer,
   batches go out hourly between 07:30 and 22:30 local time (PR #10 at 920c5c5: settings
   `askDigestStart`, `askDigestEnd` and `askDigestIntervalMinutes`). Anything that arises
   overnight waits for the 07:30 batch. A gate goes into the next batch unless it is urgent
   under the policy (a security exposure, a risk of data loss, a live outage or a deadline
   today). Urgent items are asked at any hour. Only `secrets-in-diff` is urgent among the
   gate kinds below.
4. **Answer.** The owner answers in the `.mentat` editor as today, which records an `answer`
   event. The engine reads it:

   | Answer | What the engine does |
   |---|---|
   | `proceed` | Applies the gate's stated action once and records `gateApplied` |
   | `hold` | Sets a hold until a fact the gate is bound to changes |
   | `close` | Sets a hold and tells the supervisor. The engine closes a PR only under the verified-duplicate grant (N1), never on an answer |
   | `custom` | Leaves the record held until the supervisor records a structured follow-up |

### 8.2 One-shot

- `gateId = PRL-<KIND>-<first 6 hex of sha256(forge:repo#n)>`. Before raising, the engine
  searches the **whole** ledger for that ID. If any `block` or `answer` with that ID exists,
  it never raises it again.
- Some gates are **head-bound** (`boundTo: head`), for example `no-ci`, `diff-too-large` and
  `secrets-in-diff`. They may be raised again only after the head changed. The new ID is
  `<gateId>-R2` (the ask policy's re-ask form), and the detail says what changed. The engine
  never raises `-R3` for the same reason. It holds and alarms instead.
- Gates are not head-bound when the fact cannot change by pushing, for example
  `history-rewritten` and `approval-not-official`. These are raised once per PR.

| Gate kind | Raised when | `proceed` means | Head-bound |
|---|---|---|---|
| `no-ci` | No status on `head` after the grace period, and the PR is not docs-only (§3.3) | The owner's choice (add CI, or merge as an exception) | yes |
| `diff-too-large` | The diff is over the review tool's cap, which is 1 MB for this owner since 2026-12-23 22:38 (`prReviewMaxDiffKb` = 1024) | The owner's choice, for example splitting the PR. There is no one-off cap raise any more | yes |
| `secrets-in-diff` (urgent) | The review tool's secret scan refused the diff | Nothing automatic. The supervisor handles it | yes |
| `design-signoff` | The design review is clean on a track in `prLifecycleDesignSignoff` (§3.2.7) | Move to `test_first` | bound to `designHash`: asked again once as `-R2` after changes the owner asked for |
| `round-ceiling` | The review round reached `prLifecycleReviewRoundCeiling` | One more round, or the owner's choice | no |
| `dispatch-failed` | Two dispatch attempts produced no new head | Dispatch again with a different agent or model | no |
| `history-rewritten` | The new head is not a descendant of the old one | Accept the new history and continue | no |
| `approval-not-official` | An approval was posted but the forge counts it as not official (whitelist reset) | Nothing automatic. Permissions are the owner's to change | no |
| `landed-unmarked` | The exact head is an ancestor of the base and the PR is open, but G8 cannot apply (`prLifecycleMarkManuallyMerged` off, or the repository does not allow manual merge) | Mark it manually merged | no |
| `partial-overlap` | Some, but not all, of the PR's changes are already in the base | Nothing automatic: the 2026-12-24 grant leaves partial overlaps to the owner | yes |
| `merge-whitelist` | Every merge condition holds, but the bot may not merge into the base (branch protection merge whitelist) | Nothing automatic. The owner merges, or changes the whitelist. The engine never uses the owner's identity | no |
| `retarget-diff-changed` | The parent merged, and retargeting the child would change its diff (for example after a squash merge) | The owner's choice. A dispatched agent can merge the new base into the branch, which gives a new head and a new round | yes |

### 8.3 Grants are not standing defaults

The ask policy refuses standing defaults that mention merge, approve, delete, close and other
reserved words. The engine therefore takes its authority only from **plugin settings the
owner sets** (§11), which mirror the owner's own rules. It never reads authority from the
standing-defaults files. Every change to an authority setting is written to the journal with
the old and new values and reported once in the next digest. This is a notice, not a
question.

---

## 9. Forgejo and GitHub differences

### 9.1 Approval and identity

| | Forgejo | GitHub (the owner's own repositories) |
|---|---|---|
| Approval needed | Per branch protection `required_approvals` | None. The owner cannot approve their own PRs, and branch rules require no review (owner, 2026-12-24). Do not try to approve, and do not wait for an approval |
| Who approves | Only the reviewer account (G3 (a), owner, 2026-12-24 09:10). It is on the approvals whitelist of every current Forgejo repository except the excluded ones. The engine never approves as the owner and never reads the owner's token | not applicable |
| Approval valid when | `official: true`, not `stale`, not `dismissed`, `commit_id == head` | not applicable |
| Who merges | The bot account only. If the bot is not on the base branch's merge whitelist, the engine raises the `merge-whitelist` gate and does not merge. The 2026-12-22 owner-identity fallback stays with sessions; the engine never uses it | The owner's GitHub account (the `gh` login). Required check on the exact head must pass |
| Commit and PR identity for dispatched agents | The bot, as author and committer. Never the owner | The agent's normal identity. These repositories are not under the Forgejo identity rule |
| Merge call | `POST /repos/{o}/{r}/pulls/{n}/merge` with `Do` = the repository's `default_merge_style` and `head_commit_id = head` | `PUT /repos/{o}/{r}/pulls/{n}/merge` with `sha = head` and the method from `prLifecycleGithubMergeMethod` (default `merge`; this repository's history uses merge commits) |
| Leave draft | Edit the title to drop the WIP prefix (and clear `draft` where the API has it) | `gh pr ready` (GraphQL `markPullRequestReadyForReview`; REST cannot do it) |
| PR cap | 10 open AI-opened PRs per repository, drafts included, with temporary per-repository waivers (`pr-cap.py`) | No cap (owner, 2026-12-23) |
| Extra reviewer | None (Bugbot has no Forgejo support). The three-provider review is the reviewer | Optional extra reviewer slot (§9.5) |
| Branch deleted on merge | By repository setting, on for all but the excluded repositories (2026-12-23); hourly cleanup step 4 for the rest (G6) | `delete_branch_on_merge` is off on this repository; the engine deletes the head branch after merge, with a restore record (G6) |

When a merge rests on a delta review (§3.5), the reviewer account's approval body (Forgejo)
and the merge commit message (Forgejo and GitHub) both say so and name the range
`fromHead..head`.

The engine never changes branch protection, whitelists or repository settings. When an
approval is posted and the forge reports it non-official, the engine raises a gate
(`approval-not-official`). The backlog shows the approvals whitelist being reset on two
repositories, so this happens in practice.

The engine reads tokens from the configured token files inside the worker. As in the review
tool, a token is never printed, logged, journalled, persisted or passed to an agent. The
engine uses two Forgejo tokens: the bot's (`prReviewTokenFile`) and the reviewer account's
(`prLifecycleApproverTokenFile`). It never reads the owner's Forgejo token (G3, owner,
2026-12-24 09:10). On GitHub it uses the `gh` login.

### 9.2 CI

- **Forgejo:** `GET /repos/{o}/{r}/commits/{sha}/status` (the review tool's `fetchCiStatus`)
  plus the protection's `status_check_contexts`. A context named in the protection but absent
  on the head counts as **missing**, which is not success. Failing job logs come from
  `failingCiReport` (runs matched by `commit_sha`).
- **GitHub:** check runs and statuses for the head SHA plus the protection's required checks
  (this repository requires `Validate and test plugin`). `neutral` and `skipped` are not
  success for a required check.

**CI states.** `collectGithubPrFacts` (`src/pr-lifecycle-forge.ts`) rolls the contexts of one
head up to one of six states. A check run and a status with the same name count as one
context, and the worst result wins. The first rule that fits applies, in this order:

| State | Meaning |
|---|---|
| `failure` | Any context failed, or a required context is `neutral` or `skipped` |
| `pending` | Any context is still running or has no conclusion yet |
| `unknown` | The required contexts could not be read (branch protection answered 403 or 404). Never `success` |
| `missing` | A required context is absent from the head |
| `none` | No context succeeded: nothing reported, or only `skipped` or `neutral` results |
| `success` | At least one context succeeded, every required context is present and successful, and nothing is failing or pending |

This is **stricter than GitHub's own mergeable state, on purpose.** GitHub counts a skipped
or neutral required check as passing. The engine does not (§3.3 clause 2), and it does not
call a head `success` when nothing actually ran and succeeded. A `none` head on a repository
with no CI goes to the no-CI handling in §12 after its grace period. A branch with no
protection at all also answers 404, so it reads `unknown` and is held rather than merged.

**GitHub `mergeable`.** The fact is `no` when `mergeable` is false. When it is true, the
`mergeable_state` decides: `clean`, `unstable` or `has_hooks` give `yes`; `blocked`, `behind`,
`dirty` or `draft` give `no`; any other value, or a missing state, gives `unknown`. A null
`mergeable` is `unknown` and waits one pass, because GitHub computes it asynchronously.

**GitHub `merged`, `closed` and `baseSha`.** `closed` is true for a merged PR as well as
for one closed without merging, so a reader checks `merged` before `closed`. `baseSha` can
lag the live base branch, so it is never read as the base's tip. The forge's own `behind`
state is the signal that the base moved.

**Rate limits.** A 403 that is a rate limit (the remaining-quota header at 0, a
`retry-after` header, or a body that says so) throws `GithubRateLimitError`. It is not read
as "cannot tell": the pass fails for that repository and retries later (§12, forge
unreachable), and no fact is recorded from it. Only a 403 or 404 on branch protection or
reviews is read as `unknown`.

### 9.3 AGit PRs (Forgejo)

A PR created with `git push origin HEAD:refs/for/<base>/<topic>` has no branch in the
repository. The pull API reports AGit flow (`flow: 1`), the head ref is `refs/pull/<n>/head`,
and `head.ref` is the topic. The engine:

- records `flow: "agit"` and the topic;
- tells dispatched agents to push fixes with the same `refs/for/<base>/<topic>` (and `-o
  topic=`), never to a new branch;
- skips remote branch deletion at cleanup (there is none) and still removes the local
  worktree and branch;
- treats a PR from a fork (head repository different from base repository) as observe-only.

### 9.4 PRs the forge marks merged by itself

Forgejo marks a PR merged when its head commit reaches the base by some other route: a
direct push, a parent stack PR's merge that contained it, or manual-merge detection. The
engine treats `merged: true` as `merged` whoever caused it. It still runs the target pull and
cleanup, and logs "marked merged by the forge" (not "merged by the engine") in the merge log.

The reverse case is a PR whose head is already an ancestor of its base but which is still
open, as with the 135 leftover stack PRs on 2026-12-23. That PR goes to the `landed-unmarked`
gate. With G8 granted, and only where the repository already allows manual merge, the engine
marks it merged (`Do: manually-merged`, `merge_commit_id` = the base commit that contains the
head). This applies the owner's 2026-12-23 18:39 decision. That decision's procedure turns
on `allow_manual_merge` where needed; the engine leaves that settings change to the
supervisor.

A PR that is not an ancestor of its base but whose whole change is already there (it was
cherry-picked or squashed, so the tree is identical) is closed with a comment under the
2026-12-24 grant (N1). A partial overlap goes to the owner.

### 9.5 Optional extra reviewer (GitHub)

`prLifecycleGithubExtraReviewer` names a check run or app review (for example a hosted
code-review bot) whose result on `head` counts as a fourth review:

- `off` (default): ignored;
- `advisory`: shown in the panel and passed to `fix-review` agents, but never blocks;
- `required`: must be success or have no findings on `head` before `merge_ready`.

It never replaces the three-provider review.

---

## 10. Stacks and depth

- **Detection:** a PR's parent is the open PR whose head branch is this PR's base. Depth is
  the number of unmerged PRs from this one down to the trunk.
- **Cap:** `prLifecycleMaxStackDepth` (default **5**; owner rule). The engine:
  - refuses `register` (and `open-pr` dispatch) for work that would make a stack deeper than
    the cap;
  - in observe and act modes, flags existing stacks deeper than the cap with one alarm, and
    lets them drain from the bottom (land the lower ones first);
  - never opens anything on top of a stack that already has 5 unmerged PRs.
- **Order:** only the bottom PR (base = an allowed base) can be `merge_ready`. Children wait
  in `wait_base`.
- **After the parent merges:**
  - GitHub retargets children automatically when the parent's head branch is deleted.
  - Forgejo retargets children on merge when its retarget option is on. Check this on the
    running Forgejo version before act mode.
  - If neither happened, the engine retargets the child to the parent's base (G7), not to
    whatever branch the parent used. The prompt's hourly cleanup step 6 already retargets
    for collapsed stacks deeper than 5. It retargets the top PR to the trunk and then each
    lower PR, so that Forgejo marks them merged.
  - The engine retargets only when the child's diff against the new base is identical to
    its current diff (`diffHash` unchanged). After retargeting it requests CI again (the
    forge's re-run, because a base change alone does not start CI) and a new review on the
    same head. Only a CI run and a verdict made after the retarget count (G7, owner,
    2026-12-24 09:17). A changed diff, which usually follows a squash-merged parent, raises
    `retarget-diff-changed` instead.
- **Merge into a merged base:** the rule allows "a branch already merged below it". The
  engine reads that as "retarget, then merge into the trunk", because merging into a branch
  that has already landed would leave the change outside the trunk.
- **Dispatch for stacks:** findings on the lowest unmerged PR of a stack are dispatched under
  the 2026-12-20 grant. Since G4 (2026-12-24 09:12), higher PRs are dispatched too, within
  the dispatch caps. The lowest PR is served first.

---

## 11. Rules as settings

Every rule the engine enforces is a plugin setting. The defaults below are this owner's
current rules. Other owners change the values, and nothing is hard-coded. Repository lists
are `OWNER/REPO` patterns, comma-separated. Authority settings (marked **A**) default to off
or empty until the owner grants them (§15).

| Setting | Type | Default for this owner | Rule it carries |
|---|---|---|---|
| `prLifecycleMode` | `off` \| `observe` \| `act` \| `act+dispatch` | `observe` | Rollout (§14) |
| `prLifecycleActMerges` / `prLifecycleDispatchCompletions` | int 1–100 | 10 / 10 | Rollout stage 2 and 3 exit counts, reported per repository in the panel (§14; owner, 2026-12-24 18:03) |
| `prLifecycleObserveMerges` | int 1–100 | 10 | Each repository observes until this many merges have been watched (§14; owner, 2026-12-24 17:40, replacing G1's 7 days) |
| `prLifecycleRepos` | list | empty (opt-in per repository) | Which repositories this machine manages |
| `prLifecycleDefaultTrack` | `full` \| `change` \| `fix` | `full` | SDLC phases (§3.2.2): the owner's development workflow plans non-trivial work first. Confirmed 2026-12-24 17:42 |
| `prLifecycleTracks` | map of track → phases | as in §3.2.2 | Which phases each track includes |
| `prLifecyclePhaseEvidence` | `branch` \| `branch-or-url` | `branch` | Where phase artifacts may live (§3.2.1) |
| `prLifecyclePhaseEvidenceMode` | `warn` \| `block` | `warn` (proposed during rollout) | Missing evidence when the PR opens |
| `prLifecycleRequirementsHeading` | text | `Acceptance criteria` | The requirements check |
| `prLifecycleDesignReview` | list of tracks | `full,change` | Three-provider review of the design documents before the first test (§3.2.7; owner, 2026-12-24 17:45) |
| `prLifecycleDesignSignoff` | list of tracks | `full,change` | The owner's sign-off through the ask policy after a clean design review (§3.2.7; owner, 2026-12-24 17:45). A track listed here must also be in `prLifecycleDesignReview` |
| `prLifecycleTdd` | `off` \| `warn` \| `block` | `block` | Test-driven development (§3.2.6; owner, 2026-12-24 17:31, and the owner's testing rule) |
| `prLifecycleTddCycles` | `first` \| `every` | `every` | Every code commit is a green step after its own red receipt, or a refactor with green before and after (§3.2.6; owner, 2026-12-24 17:48) |
| `prLifecycleTestPaths` | glob list | `**/test/**,**/tests/**,**/__tests__/**,**/tests.*,*.test.*,*.spec.*,*_test.*,*_tests.*,test_*.py` | What counts as a test path |
| `prLifecycleTddExemptPaths` | glob list | `*.lock,package-lock.json,.github/**,.forgejo/**` | Paths that need no test first, besides `prLifecycleNoCiDocsPatterns` |
| `prLifecycleCoverageMin` | int 0–100 or `none` | 80 | "Minimum Test Coverage: 80%", checked when a full receipt reports coverage |
| `prLifecycleTestRunner` | `off` \| `full` \| `all` | `off` (**A**, G14) | Who runs the tests (§3.2.8). Only `full` is granted |
| `prLifecycleTestCommands` | map of `OWNER/REPO` → argument list | empty | The full-suite command per repository. A machine setting, never read from the branch. No entry means the agent's receipt and one alarm. On Windows a `.cmd` or `.bat` launcher is refused (§3.2.8) |
| `prLifecycleTestSetupCommands` | map of `OWNER/REPO` → argument list | empty | Dependency install for the throwaway worktree in mode `all` |
| `prLifecycleTestWrapper` | argument list | empty | Optional prefix, such as a container runner, put before every engine-run test command |
| `prLifecycleTestEnv` | name list | empty | Extra environment variable names passed to the test child, on top of the allowlist |
| `prLifecycleTestTimeoutMinutes` | int 1–240 | 30 | Kill the process tree after this long; counts as a failing run |
| `prLifecycleMaxTestRuns` | int 1–4 | 1 | Engine test runs at once, machine-wide, under the load and heavy-build limits |
| `prLifecycleTestMaxFailures` | int 1–20 | 3 | Consecutive failing engine runs, on different tips, before the alarm and gate `tests-failing` |
| `prLifecycleCoverageRegex` | regex, one capture group | empty | Parses coverage from the log. With `prLifecycleCoverageMin` set, no match is a failure (the engine applies this; the runner just reports no coverage) |
| `prLifecycleCriteriaTrace` | `off` \| `warn` \| `block` | `block` | Every acceptance criterion has an ID and is named in a test, or opts out with a reason (§3.2.6; owner, 2026-12-24 18:01) |
| `prLifecycleCriteriaUntestedMarker` | text | `untested:` | The per-criterion opt-out, followed by a reason |
| `prLifecycleCriteriaIdPattern` | regex | `AC-[0-9]+` | The criterion ID |
| `prLifecycleExcludedRepos` | list | the four repositories the owner's rule excludes | Auto-merge exclusions |
| `prLifecycleIntervalSeconds` | int 30–3600 | 120 | |
| `prLifecycleRunWithClockOff` | bool | false | The engine runs only while the supervisor clock is on (owner, 2026-12-24 17:38; §6.1) |
| `prLifecycleAllowedBases` | list | `main,develop` | "its base is main, develop, or a branch already merged below it" |
| `prLifecycleRequireCiSuccess` | bool | true | "CI on the exact head SHA is success (no failed, pending or missing required checks)" |
| `prLifecycleReviewRoundCap` | int 1–20 | 3 | Review-round cap: after 3 rounds only Critical and High block (2026-12-23), and whole-PR rounds stop (2026-12-24) |
| `prLifecycleDeltaReview` | bool | true | Delta review after the cap (2026-12-24 12:20). Off keeps whole-PR rounds after the cap |
| `prLifecycleDeltaFrom` | `last-reviewed` \| `cap-head` | `last-reviewed` | "review the new delta the same way" (§3.5) |
| `prLifecycleDeltaFullTextExclude` | glob list | `*.md,docs/**,**/test/**,**/tests/**,**/tests.*,*.test.*,*_test.*,*_tests.*,*.lock` | "the full current text of the changed source files": matching files go as diff only. Passed to the tool as `--full-text-exclude`; the glob syntax is in §3.5 |
| `prLifecycleReviewRoundCeiling` | int | 10 (proposed) | Hard stop before an owner gate |
| `prLifecycleQuotaFallback` | bool | true | While Google is out of quota, Codex-clean plus Claude-clean counts (2026-12-22) |
| `prLifecycleDeclineNeedsCleanProviders` | list | `claude,google` | "provided Claude and Google are clean" (2026-12-22) |
| `prLifecycleMaxStackDepth` | int 1–20 | 5 | Stack depth |
| `prLifecycleForgejoPrCap` | int | 10 | Open PR cap (Forgejo, AI-opened, drafts count) |
| `prLifecycleGithubPrCap` | int or `none` | `none` | No cap on GitHub (2026-12-23) |
| `prLifecycleGithubNeedsApproval` | bool | false | GitHub: merge, no approval (2026-12-24) |
| `prLifecycleGithubMergeMethod` | `merge` \| `squash` \| `rebase` | `merge` | "repo's default merge style" |
| `prLifecyclePullTargetAfterMerge` | bool | true | "Pull the target branch after a merge" |
| `prLifecycleMergeLogPath` | path | the existing backlog report path | "log each merge" |
| `prLifecycleWipPrefixes` | list | `WIP:,[WIP]` | Forgejo draft detection |
| `prLifecycleEngineMerges` **A** | bool | false | G1 |
| `prLifecycleAutoUndraft` **A** | bool | false | G2 |
| `prLifecycleApprove` **A** | bool | false | G3 (a): approve as the reviewer account |
| `prLifecycleApproverTokenFile` | path | empty (the reviewer account's token file) | G3 (a). Never the owner's token |
| `prLifecycleReviewerApproveRepos` | list | `*` (every managed, non-excluded Forgejo repository, owner 2026-12-24 09:10) | Where the reviewer account approves |
| `prLifecycleDispatch` **A** | `none` \| `stack-lowest-findings` \| `all` | `none` | `all` is G4 |
| `prLifecycleCleanup` **A** | bool | false | G5 |
| `prLifecycleDeleteRemoteBranch` **A** | bool | false | G6 |
| `prLifecycleRetargetChildren` **A** | bool | false | G7 |
| `prLifecycleMarkManuallyMerged` **A** | bool | false | G8 |
| `prLifecycleCiRerun` **A** | bool | false | G9 (once per head) |
| `prLifecycleNoCiDocsOnly` **A** | bool | false | G10, with reviewer approval and a bot merge |
| `prLifecycleNoCiDocsPatterns` | list | `LICENSE*,COPYING*,*.md,docs/**` | What counts as docs-only. Anything else is code |
| `prLifecycleCloseVerifiedDuplicates` **A** | bool | false | N1 |
| `prLifecycleDispatchPrePr` **A** | bool | false | G13 (granted 2026-12-24 17:37, every pre-PR phase) |
| `prLifecycleMaxDispatches` / `…PerRepo` | int | 1 / 1 (owner: 1 at first) | G4 cap |
| `prLifecycleDispatchTimeoutMinutes` | int | 90 | |
| `prLifecycleReuseOwner` | bool | true | |
| `prLifecycleStallHours*` | int per class | §7.1 | |
| `prLifecycleGithubExtraReviewer` | `off` \| `advisory` \| `required` + check name | `off` | §9.5 |

Every **A** setting is off by default. Each one is the owner's switch for one granted action
(G1: "each action behind its own off-by-default setting, only after the 7-day observe
phase"). On 2026-12-24 at 17:40 the owner replaced the 7 days with a merge count: each
repository observes until it has watched its first `prLifecycleObserveMerges` merges
(default 10), counted as in §14, not for a number of calendar days. The engine ignores an
**A** setting for a repository until that repository has finished its observe phase, and
the panel shows the count, for example "observe: 4 of 10 merges".

The settings are parsed and validated in the same style as `parsePrReviewSettings`: invalid
values fall back to the safe default (off or empty for **A** settings) and are reported. In
act mode the engine refuses to start when `prLifecycleExcludedRepos` cannot be parsed, because
an unparseable exclusion list could otherwise exclude nothing.

---

## 12. Failure modes

| Failure | Detection | Handling |
|---|---|---|
| Forge unreachable or 5xx | Fetch error | No state change for that repository's records. Back off per repository. Alarm after 1 hour |
| Token missing or rejected | 401 or 403 (not a rate-limited 403, which is retried: §9.2), or `readTokenFile` error | That repository becomes observe-only. One alarm. The token's content never appears in any error |
| Head moved between the read and the act | Head guard refuses (Forgejo 409 or "head out of date", GitHub 409) | Re-evaluate next pass. Not an error |
| `mergeable` unknown just after a push | `null` or "checking" | Wait one pass |
| CI pending for ever | Past `ciWaitMinutes` | Stall clock only, never "failed". Alarm at the threshold |
| CI flake | `ci_red` | With G9: one re-run of the failed job. Otherwise dispatch `fix-ci`, whose brief says to check for a flake first |
| Repository has no CI | No statuses after the grace period | A docs-only PR goes on to reviewer approval and a bot merge under G10. Any other PR is held with `no-ci`, and gate `no-ci` is raised once per head |
| The bot is not on the merge whitelist | Branch protection read as the bot says it cannot merge | Gate `merge-whitelist`. No owner-identity fallback |
| Reviewer out of quota | `verdict.json` error kind `quota` | Quota fallback if on. Otherwise wait for the reset (parsed from the provider error if present, else back off 30 min). No dispatch, no gate |
| Reviewer error (not quota) | error kind | Retry the round once. A second error on the same head raises an alarm |
| Review refused: secrets | Tool exit 4 with the secret-scan reason | Urgent gate `secrets-in-diff`. No dispatch. Agents are never sent the matching text |
| Review refused: diff too large | Tool exit 4 with the size reason (over the configured cap, 1 MB for this owner) | Gate `diff-too-large` |
| Stalled CI runner or reviewer service | CI pending past the threshold on every PR in a repository, or every review in a provider erroring | One alarm to the supervisor. The engine restarts nothing. The supervisor may restart a stateless service once under the 2026-12-24 grant (N3) |
| A rotation PR for an exposed credential | Ordinary PR | Ordinary lifecycle. The deploy step and the choice to rotate stay with agents under the 2026-12-24 grant (N2). Admin, root and backup credentials go to the owner |
| Engine test run times out | Child alive past `prLifecycleTestTimeoutMinutes` | Kill the tree, record `timedOut`, count as a failing run (§3.2.8) |
| Tip or worktree changed during a test run | Re-read after exit: tip moved or `git status --porcelain` not empty | Void the run, journal `tests-voided`, write no receipt. The next pass tries again on the new tip |
| Engine test run fails repeatedly | `prLifecycleTestMaxFailures` consecutive failing runs on different tips | One alarm and the one-shot gate `tests-failing`. No more dispatches for that record until answered |
| No test command configured for a repository | `prLifecycleTestRunner` on and no entry in `prLifecycleTestCommands` | Fall back to the agent's receipt. One alarm per repository |
| Findings loop | `round` (whole-PR and delta) reaches the ceiling | Gate `round-ceiling` |
| The owning session exits before the PR | A pre-PR state stalls (§7.1) | One alarm with the phase, the artifacts and the branch tip. With G13, a `resume-<phase>` dispatch |
| A PR opens with a phase's evidence missing | `phases` of a registered track | `warn`: journal and one alarm. `block`: hold `phase-evidence-missing` (§3.2.2) |
| A finished phase's artifact changes | Blob SHA at the tip differs from the recorded one | Journal and show to the supervisor. No automatic move back |
| A stale test receipt | The receipt's tip is not the branch tip | `testing` again with no receipt. A receipt is never carried to a new tip |
| Design review never clean | The design round reaches `prLifecycleReviewRoundCeiling` | Gate `round-ceiling`, as for a PR |
| Sign-off not answered | Gate `design-signoff` open | Waiting-on-others stall class. No re-ask; the digest keeps listing it |
| PR opened before the sign-off | A PR on a track in `prLifecycleDesignSignoff` with no `proceed` | Hold `signoff-missing`. CI and reviews go on |
| Code written before the sign-off | The red check finds a code path in `base..R` | Stays in `test_first` after the sign-off, as for code written before the test |
| A criterion with no test | No test path names its ID and it has no opt-out | `block`: stays in `testing`; with a PR open, hold `criteria-untested` |
| A criterion with no ID, or a repeated ID | The requirements check | Stays in `requirements` |
| Code written before the test | The red receipt's `base..R` changes a code path | Stays in `test_first`, journalled. With a PR open and `block`: hold `tdd-evidence-missing` |
| Green with no code change | `R..T` changes no code path | Stays in `implementing`. The journal says "green without code" |
| The new test deleted to get green | A test path changed in `base..R` is missing at T | Stays in `implementing`. One alarm |
| A test weakened between red and green | Not mechanical | The reviewers get the test diff `R..head` (Phase 0 (g)) |
| A fix pushed with no red step | A range `oldHead..newHead` changes a code path and has no red evidence | `block`: hold `tdd-evidence-missing`. `warn`: one alarm |
| The refactor exemption used for a behaviour change | Not mechanical | Named in the review prompt and the merge note, so the review judges it |
| Delta start not an ancestor | The tool's delta verdict `error` of kind `not-ancestor` (exit 4), or the engine's own check that the new head does not descend from the old one | Hold `history-rewritten` and its gate. No delta review runs, and no whole-PR round replaces it |
| Delta coverage check fails | Delta verdict `error` of kind `coverage` (exit 4, no reviewer run); `coverage.problems` names the causes | Retry once, then an alarm. Never `clean` |
| Delta cannot be built from git | Delta verdict `error` of kind `git` (exit 4): a commit the clone lacks, a shallow clone, git failing, timing out or printing too much | Fetch the missing commits into the engine's clone and retry once, then an alarm. Never `clean` |
| TDD evidence refused | Whole-PR verdict `error` of kind `tdd-evidence` (exit 4, no reviewer run): the red commit is not an ancestor of the head, is the head or is already in the base, or the repository or the failing-tests file is unusable | One alarm with the tool's message. The engine does not run the same inputs again |
| Delta input too large | Tool exit 4 with the size reason | Gate `diff-too-large`, with the same cap as a whole-PR review |
| Dispatched agent never pushes | Dispatch timeout | One retry, then alarm and gate `dispatch-failed` |
| Agent force-pushes or rewrites history | New head not a descendant of the old one | Hold `history-rewritten` and gate. The engine never accepts a rewritten history on its own |
| Agent pushes to another branch | No head change while the agent reports done | Same as "never pushes"; the brief names the branch |
| Merge conflict | `mergeable: false` | Dispatch `resolve-conflict` (a base merge into the branch, never a rebase) |
| The owner or another session acts by hand | A merge, close, reopen, push or undraft the engine did not make | Adopt the live state. Journal it as `actor: "forge"`. The engine itself never reopens a closed PR, but a PR a person reopened goes back to `ci_pending` (§3.2.5) |
| Approval posted but not official | Reviews API `official: false` | Gate `approval-not-official`. The engine never edits whitelists |
| Merged, but the target pull is blocked | `git merge --ff-only` fails | Uncommitted changes: patch, pull, reapply, report. Diverged: stop and alarm. Never reset, rebase or force |
| Cleanup blocked | A §4.4 check fails | Keep, with the reason recorded. Alarm after the cleanup stall threshold |
| Paused (global or project) | `paused.json` | Hold `paused`. Observe only |
| Excluded repository | Setting | Observe only, no actions, no gates |
| PR cap reached (Forgejo) | Count of open AI-opened PRs ≥ cap, unless waived | No `open-pr` dispatch. Registrations are told to wait. One alarm per repository |
| Stack too deep | Depth > cap | Refuse new work on top; alarm |
| Record file corrupt | JSON parse error | Rename to `*.corrupt-<time>` and rebuild from the forge |
| Two engines on one machine | `engine.lock` held | The second one is read-only |
| Two machines on one repository | Actions the engine did not make, repeatedly | One alarm. Head guards stop double merges |
| Worker or plugin reload mid-action | `intent` present on the next pass | §6.4 |
| Host restart or desktop session exit | Downtime gap in `heartbeat.json` | Normal pass. Dispatches whose agent died time out and are retried (§4.2) |
| Clock jump | Negative or huge `now − lastProgressAt` | Clamp. Stall alarms ignore a jump larger than the downtime the heartbeat shows |
| Settings unreadable | Parse failure | Keep the last good settings for 10 minutes, then fall back to `observe` |

---

## 13. Test plan

Tests follow the repository's existing style: `orca plugin test .`, mocked fetch as in
`pr-review.test.ts`, fixtures under `src/fixtures/`. Coverage target: 80%, with `decide()` at
100% of branches.

The engine is built test first, as it asks of the work it tracks (§3.2.6). Each test below
is committed and seen failing before the code that makes it pass, and each PR that builds a
rollout phase shows red and then green commits.

1. **`decide()` table tests**, one row per transition in §3.2, with negative rows for each
   §3.3 clause:
   - head moved;
   - a required context missing, pending, neutral or skipped;
   - an approval on an older commit, a stale approval, a non-official approval;
   - draft by flag and draft by WIP title;
   - base not allowed;
   - depth 6;
   - round 3 with a High (blocks until fixed) and round 3 with only Medium findings (passes
     once they are filed);
   - after round 3, the next head is due a delta review, never a whole-PR round;
   - delta: a High in a changed line blocks; a High on unchanged code passes once filed; a
     High with no location blocks; a Medium in a changed line passes once filed;
   - delta key: a verdict for another `fromHead`, another `deltaHash` or another `head` does
     not count; `last-reviewed` chains from the previous delta's head, `cap-head` from the
     last whole-PR head;
   - hunk placement: a line just outside a hunk, a pure deletion, a renamed file, and a file
     the delta did not touch;
   - quota fallback on and off, and Google error `timeout` (not quota);
   - the excluded repository list, pause, `policy.autoMerge = false`;
   - phases: every state maps to exactly one phase, and the phase never moves forward
     without its evidence;
   - each track: skipped phases are skipped, required ones are not;
   - a requirements section with no list item fails; `path#heading` with a missing heading
     fails; an artifact not committed at the tip fails;
   - a receipt with exit 1, a receipt for an older tip, and a dirty worktree each keep the
     work in `testing`;
   - a PR opening during `planning` goes to `ci_pending`, and the missing phases are
     handled per `warn` and `block`;
   - design gates: the last design phase's evidence leads to `design_review` only on tracks
     in `prLifecycleDesignReview`; a clean verdict for another tip or `designHash` does not
     count; on `change` the gate states map to `planning`, on `full` to `architecture`;
     `proceed` moves to `test_first`; changes requested reopen the recorded phase and the
     gate is asked again once as `-R2`, never `-R3`; a PR opened before the sign-off gets
     `signoff-missing` under both `warn` and `block`; the `fix` track never enters either
     gate;
   - TDD: a red receipt whose commit also changes code stays in `test_first`; a green
     receipt with no code change since R stays in `implementing`; a green tip missing a test
     file from R stays in `implementing`; a docs-only branch is `n/a`; a refactor needs a
     baseline receipt before the first code change; `every` refuses a code commit with no
     red receipt since the last green, accepts a refactor commit with green receipts on its
     parent and on itself and no test change, and refuses one that also changes a test path;
     `every` applies inside each pushed range;
   - acceptance criteria: an item with no ID or a repeated ID fails the requirements check;
     an ID named in a test path passes; an ID named only outside test paths fails; an
     `untested:` marker with a reason passes and one with no reason fails; a PR whose tip
     drops the only test naming an ID gets `criteria-untested`; the `change` and `fix`
     tracks skip the check; a pushed fix range with code and no red step gets
     `tdd-evidence-missing` under `block` and one alarm under `warn`; a `fix-ci` range counts
     the failed CI as red; a test path pattern with no `/` matches the file name in any
     folder; with `off`, `test_first` is skipped;
   - an adopted PR's earlier phases are `unknown` and block nothing;
   - transitions: a property test drives random fact sequences through `decide()` and
     asserts every (old, new) pair is in `TRANSITIONS` (§3.2.4); `done` never leaves; adding
     or lifting a hold never changes the derived state; the transition function's order
     (a conflicting PR with red CI is `conflict`);
   - blocked: a PR merged while it has a hold of scope merge goes to `merged` and the hold is
     lifted and journalled; a hold of scope all keeps it in `merged` with no cleanup; a
     reopened `closed` PR goes to `ci_pending`; `reopen` to a later phase, or after the PR
     opened, is refused.
2. **Guard tests with positive controls** (per the `verify-claims` method). For each "never"
   in this design there is a test that would fail if the guard were removed, and a control
   showing the action does happen when the guard's condition is met:
   - never merge a draft;
   - never merge without CI;
   - never approve on GitHub;
   - never approve or merge as the owner, and never open the owner's token file (assert on file reads);
   - never use an **A** action before the repository's observe phase is complete (fewer
     than `prLifecycleObserveMerges` counted merges, however many days have passed);
   - never retarget when the diff would change, and never count CI or a verdict made before a retarget;
   - never close, except a verified duplicate (tree identical to the base) with a comment naming the carrying commit; a partial overlap is never closed;
   - never merge a no-CI PR that touches a path outside the docs patterns;
   - never run a whole-PR round after the cap while `prLifecycleDeltaReview` is on;
   - never merge on a delta verdict whose coverage check failed or whose `fromHead` is not
     an ancestor of `head`;
   - never merge on a delta review without the delta note in the merge message, the approval
     body and the merge log;
   - never `branch -D`;
   - never touch the main checkout;
   - never raise a gate twice;
   - never mark a phase done from a CLI call alone, without the engine's own check;
   - never accept a receipt for a dirty worktree, or for a commit that was not the tip when
     the receipt was recorded;
   - never merge with `tdd-evidence-missing` open while `prLifecycleTdd = block`;
   - never enter `test_first` on a track in `prLifecycleDesignSignoff` without a recorded
     `proceed`, and never write owner-facing text for the sign-off gate;
   - never dispatch pre-PR work without G13;
   - never run `--delta-from`, `--tdd-red` or `--branch` against an agent's worktree in act
     mode, only against the engine-owned clone (issue #38, §4.1).
3. **Review tool delta mode** (Phase 0 (f)), against a fixture repository. The tool's side
   of these is built and tested in `src/pr-review-delta*.test.ts` (delta),
   `src/pr-review-tdd*.test.ts` (TDD evidence), `src/pr-review-branch.test.ts` (branch) and
   `src/pr-review-git.test.ts` (the shared git module):
   - the input holds every changed line and the full text of each non-excluded changed file;
   - `deltaHash` is stable for the same input and changes with the full-text settings;
   - the secret scan and the size cap run on the delta input;
   - `verdict.json` has `kind: "delta"` and the hunk ranges;
   - the review tool's output for a whole-PR run is unchanged;
   - Phase 0 (g): with `--tdd-red <sha>` the prompt holds the test diff `R..head` and the
     failing test names, and without it the input is unchanged;
   - Phase 0 (h): branch mode reviews the full text of the named artifacts at the tip with no
     PR, keys the verdict on `designHash`, and runs the secret scan and the size cap on that
     input.
4. **Settings:** validation and fallback for every key, and refusal of act mode when the
   exclusion list does not parse.
5. **Fake forges:** an in-process Forgejo and an in-process GitHub, driven by mocked fetch.
   Scenarios:
   - AGit flow;
   - fork PR (observe-only);
   - a PR auto-marked merged;
   - `landed-unmarked`;
   - a verified duplicate (tree identical) and a partial overlap;
   - `mergeable: null` then `true`;
   - whitelist reset making an approval non-official;
   - the head guard refusing a merge (409).
6. **Idempotency:** run each pass twice on the same facts and assert no second action. Replay
   the journal and assert the same final states.
7. **Crash injection:** stop the engine after intent and before the call, during the call,
   and after the call but before recording. Then restart and assert exactly one merge,
   approval, dispatch and gate.
8. **Rebuild:** delete `records/`, rebuild, and compare with the previous records (history
   fields aside).
9. **Locks:** two engines (one gets `engine.lock`); concurrent record writes (`rev`
   conflict); no forge call while `records.lock` is held, asserted with a spy.
10. **Gates:** ledger fixtures.
   - one-shot per ID;
   - `-R2` only after a bound fact changed, never `-R3`;
   - `findPriorAnswers` finds the gate's `owner/repo#N`;
   - `proceed`, `hold`, `close` and `custom` handling;
   - an answer to a different item naming the same PR is shown as a hint and is not applied.
11. **Dispatch:** receipt replay for `completed`, `pending` and `absent`; timeout and retry;
    caps; reuse of a live owner; the brief contains the head, the rules and no token.
12. **Stall:** a fake clock through every class threshold; one alarm per
    `(record, state, head)`; the heartbeat alarm; with the supervisor clock off, no pass
    runs, no action is taken and neither alarm fires, and turning it on runs a full pass.
13. **Cross-platform:** a static test, like `client-errors.test.ts`, that fails if any
    `pr-lifecycle*` file spawns `flock`, `sh`, `bash` or a `/proc` path; and the CI matrix
    from roadmap §2.4.
14. **Secrets:** the token never appears in the journal, records, briefs, errors or log
    output (assert with a planted token value).
15. **End to end, before act mode is enabled on real repositories:** a scratch GitHub
    repository and a scratch Forgejo repository. Run observe mode while 10 PRs are merged by
    hand on each, then act mode on them alone, and check each transition by hand against the
    journal.


**Engine-run tests (§3.2.8).** Table tests on `decide()` for the `run-tests` action: it is
emitted only in `testing`, on a clean worktree, with the tip as recorded, no live terminal, a
free slot and a configured command; and not when a receipt for `(tip, commandHash)` exists.
Runner tests with a fake child process: exit 0 and exit 1; a timeout kills the tree; a tip
that moves during the run voids it; a dirty worktree after the run voids it; coverage parsed
from the log, and a missing match with the minimum set fails; the environment holds no token
names; the log goes through the secret scan; an agent-reported full receipt does not end
`testing` while the runner is on; the command is never read from the branch (a fixture
branch whose `.mentat` file names `true` is ignored); three failing runs raise the alarm and
the gate once.

---

## 14. Phased rollout

| Phase | Mode | What runs | Exit criteria to go on |
|---|---|---|---|
| 0. Prerequisites | n/a | (a) The review tool writes `verdict.json` with the error kind and `diffHash`. (b) A GitHub forge adapter next to the Forgejo client. (c) The registration RPC and CLI. (d) The Lifecycle subtab of the `.mentat` editor and the pane's summary (§16.1). (e) The Node lock from roadmap §2.4, needed for act mode off Linux. (f) A delta mode in the review tool, `--delta-from <sha> --repo-dir DIR [--full-text-exclude GLOBS]`: it builds the delta input with git (§16), runs the coverage check and writes a delta `verdict.json` (§3.4, §3.5). Before it existed, the owner's sessions ran delta reviews by hand with a driver around the tool's functions (5 runs measured, 2026-12-23 and 24). (g) The review tool takes `--tdd-red <sha> --repo-dir DIR`, with `--tdd-failing-tests-file`, `--tdd-opt-out` and `--tdd-test-paths`, and adds the test diff `R..head` and the red receipt's failing test names to the prompt, so the reviewers can judge whether the new tests were weakened, and lists the acceptance criteria that opted out of a test with their reasons (§3.2.6). (i) The test runner module (`pr-lifecycle-test.ts`, §16): spawn with an argument list, timeout and tree kill on every OS, environment allowlist, log cap and secret scan, coverage regex. (h) A branch mode in the review tool, `--branch B --artifacts PATH[#HEADING]… --repo-dir DIR [--since SHA]`, that reviews the full text of the design documents at the tip, and their diff since the last design review, with no PR (§3.2.7). The status note below says which of these are built | Tests written first and green; the review tool's output is unchanged apart from the new file and the new flags |
| 1. Observe | `observe` | Full reconcile, records, journal with `would` actions, stall alarms, the summary in supervisor checks. Where this stage runs a review mode that reads git, an agent's worktree is allowed, and only in this stage (issue #38, §4.1). **No** forge writes, no dispatches, no ledger gates (gates are listed as "would raise"). Also counts pushed branches with no PR, for the G12 review | Per repository, its first `prLifecycleObserveMerges` merges (default 10), not a number of days (owner, 2026-12-24 17:40). A merge counts when the PR merged in that repository while the engine was watching it and the engine had predicted it: a would-merge on the merged head before or at the merge. An unpredicted merge does not count and raises one alarm. A would-merge that violates a clause, found by an independent read-only check, restarts the count at 0. Stall times measured and compared with §1.2 |
| 2. Mechanical | `act` | Review runs (all of them from the engine-owned clone of issue #38, §4.1, never from an agent's worktree), target pulls (already covered), then each granted mechanical step from §4.1 as the owner turns its **A** setting on. `prLifecycleTestRunner = full` is one of them, and in this stage the engine's receipt is compared with the agent's and with CI on the same head, and any disagreement is journalled. Mode `all` follows only after the repository's first `prLifecycleActMerges` merges with `full` and no unexplained disagreement. A repository can only get here after its observe phase: 10 counted merges (G1). Start with this repository (GitHub) and one Forgejo repository | Per repository, the engine's own first `prLifecycleActMerges` merges (default 10), not a number of days, with no rule violation, no double action, and each alarm explained (owner, 2026-12-24 18:03) |
| 3. Dispatch | `act+dispatch` | `prLifecycleDispatch = all` (G4) with `prLifecycleMaxDispatches = 1`, within the load, owner and heavy-build limits. The cap is raised only by the owner | Per repository, the first `prLifecycleDispatchCompletions` finished dispatches (default 10), each of which pushed a new head, not a number of days; no dispatch loops; the median time from `ci_red` or `review_findings` back to `ci_pending` measured (owner, 2026-12-24 18:03) |
| 4. Widen | `act+dispatch` | Add repositories to `prLifecycleRepos` one at a time | |

**Phase 0 status (2026-12-27).** Built and merged:

- (a) `verdict.json` in #18;
- (b) the GitHub adapter in #19;
- (i) the test runner in #20;
- (g) `--tdd-red` in #35, which also added the shared hardened git module
  `src/pr-review-git.ts` that (h) and (f) use;
- (h) branch mode in #36;
- (f) delta mode in #37.

Not built:

- (c) the registration RPC and CLI, and with them `src/pr-lifecycle.ts` and the pure
  `decide()`: that file does not exist yet;
- (d) the Lifecycle subtab of the `.mentat` editor and the pane's summary;
- (e) the Node lock.

One requirement stands between the built review modes and act mode. The engine must call
`--delta-from`, `--tdd-red` and `--branch` only against an engine-owned clone that it fetches
from the forge with `fetch.fsckObjects=true`, never against an agent's worktree (issue #38,
§4.1). It is a hard requirement before act mode, so it is done before stage 2 (§14).

The reviews of these PRs filed follow-up issues, none blocking. All are open:

- #21: `verdict.json` validation does not check the cross-field invariants;
- #22: `reviewRound` ignores runs started with `--out`;
- #23: the GitHub CI roll-up keeps one check run per name, not per name and app;
- #24: GitHub required checks that come from rulesets are not read;
- #25: test runner log handling (scrub while streaming, open the log safely) and straggler
  processes;
- #26: test runner scrub gaps (ANSI codes, escaped JSON, hyphen lookbehinds, over-redaction);
- #38: the review tool's git reads must come from an engine-owned fetched clone, not the
  agent's object store (the requirement above);
- #39: harden the `runGit` subcommand allow-list (global options that take a value,
  `--output`, `--textconv`, `--filters`, log signatures);
- #40: leftovers of the CR, U+2028 and U+2029 line-start problem (the main fix, an LF-only
  split of hunk headers and of the binary marker, landed in #35): the `GIT binary patch` check
  still uses a multiline regex, and U+2028 and U+2029 render as visible escapes;
- #41: the TDD "merge commits" sentence can excuse a weakened test, and blob classification
  spawns git for each file;
- #42: `killTree` fallback on Windows or for a grandchild that left the process group, shallow
  and partial clones fail (a full clone is needed), and missing allow-list tests;
- #43: the TDD placeholder rules still let an author force a placeholder, and the NUL escape
  has side effects;
- #44: branch mode, the section scanner can still cut a section early (an HTML or comment
  state hides a fence, a tab-indented setext line);
- #45: delta mode, round-3 follow-ups (an `a/` or `b/` prefix decoy, multi-line locations, no
  secret scan of the raw PR title, missing repeated-flag guards);
- #46: delta mode, per-batch rename pairing can refuse an ordinary delta, weak header tests
  and the `entryKey` separator.

Kill switch at every phase: `prLifecycleMode = off`, turning the supervisor clock off (§6.1),
or the existing global pause. Each phase
is reversible by setting the mode back.

---

## 15. GRANT-NEEDED

Revised 2026-12-24 against the owner's standing rules. The sources are:

- the backlog's DECISION entries;
- the live supervisor prompt (its hourly cleanup section was added in v39 and is unchanged
  in the current version);
- PR #10.

The owner answered the list on 2026-12-24 between 09:08 and 09:19 EST, through the ask
queue. The answers are recorded below. A granted item takes effect only when the owner turns
on its **A** setting, and only for a repository that has finished its observe phase (G1),
which is counted in merges, not days, since 2026-12-24 17:40 (§14). Standing-defaults files cannot grant any of these, by design (§8.3).

G1 was the main point. Most standing rules already covered a transition, but named a
supervisor, a PR owner or "an agent" as the actor. G1 makes the engine such an actor, with no
widening of the rules themselves.

| # | Owner answer (2026-12-24, EST) | Transition as granted | Design consequence |
|---|---|---|---|
| **G1** | **GRANTED** 09:08, per setting | The engine counts as an actor under the existing standing rules, with no widening. Each action sits behind its own off-by-default setting, and only after the 7-day observe phase | Every **A** setting is off by default and ignored until the repository's observe phase is complete (§11, §14) |
| **G2** | **GRANTED** 09:13 | Undraft (drop WIP, or `gh pr ready`) when CI is success and the review is clean on the exact head, with no keep-draft hold | `prLifecycleAutoUndraft` |
| **G3** | **(a) ONLY** 09:10 | The engine approves only as the reviewer account, never as the owner, and never reads the owner's token. The reviewer account is on the approvals whitelist of every current Forgejo repository except the excluded ones, so (b) is not needed | No owner identity anywhere in the engine. Docs-only merges (G10) and every other merge use reviewer approval plus a merge as the bot. Where the bot is not on a merge whitelist, the `merge-whitelist` gate is raised (§9.1) |
| **G4** | **GRANTED, capped** 09:12 | Dispatch fix agents for red CI, findings on any PR and conflicts, including re-dispatch after a restart | `prLifecycleMaxDispatches` = 1 at first, within the load, owner and heavy-build limits (§4.2) |
| **G5** | **GRANTED (a)+(b)** 09:14 | Hourly-cleanup worktree steps 1 to 3 at merge time, on Forgejo and GitHub repositories | `prLifecycleCleanup` (§4.4) |
| **G6** | **GRANTED (a)+(b)** 09:15 | Cleanup step 4 on Forgejo; delete merged GitHub head branches after merge; restore records for both | `prLifecycleDeleteRemoteBranch` |
| **G7** | **GRANTED** 09:17 | Retarget stacked children to the merged parent's base when the child's diff content is unchanged, then CI and review run again | Retarget only on an unchanged `diffHash`; no verdict or CI carries over; gate `retarget-diff-changed` otherwise (§3.4, §10) |
| **G8** | **EXTENDED** 09:17 | Any open PR whose exact head is an ancestor of its base may be marked manually merged (not only stack leftovers), only where the repository already allows manual merge, never changing the setting. Applies to agents and the engine | `prLifecycleMarkManuallyMerged` (§9.4) |
| **G9** | **GRANTED** 09:18 | One automatic re-run of a failed CI job per head before dispatching a fix | `prLifecycleCiRerun` |
| **G10** | Granted 2026-12-23 17:24; **reworked** by the G3 answer | Docs-only or licence-only PR with no CI and a clean three-provider review: reviewer approval, then merge as the bot. If the bot is not on the merge whitelist, a gate; never the owner's identity | `prLifecycleNoCiDocsOnly`, `prLifecycleNoCiDocsPatterns` |
| **G11** | Superseded 2026-12-23 22:38 | (was a one-off diff cap raise) | The review cap is 1 MB; `diff-too-large` fires only above it |
| **G12** | **NOT NOW** 09:19 | Engine-opened draft PRs | Revisit if the observe phase finds pushed branches with no PR. Observe mode counts them |
| **G13** | **GRANTED, all pre-PR phases** 17:37 | Dispatch an agent to resume pre-PR work, from planning to testing, when the record stalls and its owning session is gone. The build-phases-only option was offered and not chosen | `prLifecycleDispatchPrePr` **A**, off until the owner turns it on after the observe phase. The `resume-<phase>` dispatch shares the G4 cap and may not skip a phase or write code before the red step (§4.2, §3.2.6). Until it is on, a stalled pre-PR record raises an alarm only (§12) |
| **G14** | **GRANTED for `full`** 2026-12-25; `all` not granted | Let the engine run the repository's configured full-suite command in the record's worktree and record the result as the `testing` receipt. Later, in a throwaway worktree, check the red and green steps (§3.2.8). The command is a machine setting per repository, and the child gets no tokens | `prLifecycleTestRunner` **A**, off until the owner turns it on and until the repository's observe phase is complete. Only `full` is granted; `all` needs a later answer once `full` has run cleanly for its rollout stage (§14). Runs code from AI-authored branches with the owner's privileges, as the agent already did |

Granted on 2026-12-24. The design relies on these as they are and does not widen them:

| # | Grant (owner, ask-question answers) | Where the engine uses it |
|---|---|---|
| **N1** | 08:51. An agent may close an open PR when applying it to its base gives a tree identical to the base, with a comment naming the commit that carries the change. The branch is kept. Partial overlaps go to the owner | The "close a verified no-op PR" action (§4.1, §9.4) and the `partial-overlap` gate. Done by the engine only with G1 |
| **N2** | 08:45. Rotate a credential known to be exposed without asking, only via a PR that passes CI and the three-provider review, then the normal deploy, and report afterwards. Admin, root and backup credentials, and anything with no PR path, still go to the owner | None beyond running the rotation PR through the ordinary lifecycle. The engine does not deploy, and `secrets-in-diff` stays an urgent gate |
| **N3** | 08:52. Restart a stalled stateless service once per incident, after a read-only diagnosis, and report it. The owner's listed infrastructure and any second restart still go to the owner | None directly. The engine reports a stalled CI runner or reviewer service to the supervisor (§12), which may apply N3 |

Owner rules recorded after the list:

| Rule | Owner answer (EST) | Design consequence |
|---|---|---|
| **Delta review after round 3** | 2026-12-24 12:20, recorded as a backlog DECISION and written into the owner's global agent instructions the same minute | Whole-PR rounds stop at the round cap. Later heads get delta reviews keyed on `(fromHead, head, deltaHash)`. Only a Critical or High in the changed lines blocks; everything else is filed and linked. The merge note names the delta. Settings `prLifecycleDeltaReview`, `prLifecycleDeltaFrom`, `prLifecycleDeltaFullTextExclude`; review tool delta mode in Phase 0 (f) (§3.4, §3.5, §11, §13, §14) |
| **Observe by merges, not days** | 2026-12-24 17:40, answering open question 2 (it replaced the offered options of 7 days per repository, one phase for the rollout, or 2 days for later repositories) | Each repository observes until the engine has watched its first 10 merges, each one predicted, with no clause-violating would-merge. G1's "7-day observe phase" is read this way. Setting `prLifecycleObserveMerges`, default 10 (§3.3, §11, §14) |
| **Design review and owner sign-off** | 2026-12-24 17:45, answering open question 4 (it combined the offered options of an automated design review and an owner sign-off) | On `full` and `change`, the design documents get a three-provider review, then the gate `design-signoff`, before `test_first`. States `design_review`, `design_signoff`; hold `signoff-missing`; settings `prLifecycleDesignReview`, `prLifecycleDesignSignoff`, replacing `prLifecyclePhaseSignoff`; review tool branch mode in Phase 0 (h) (§3.2.7, §8.2, §11, §14) |
| **Every TDD cycle checked** | 2026-12-24 17:48, answering open question 8 (first cycle only, and every commit with no refactor allowance, were offered and not chosen) | `prLifecycleTddCycles = every`: each code commit follows its own red receipt, or is a refactor (no test change, green on its parent and on itself). Also inside each range pushed after the PR opens (§3.2.6, §11) |
| **Acceptance criteria tied to tests** | 2026-12-24 18:01, answering open question 7 (warn, the recommendation, and off were offered and not chosen) | `prLifecycleCriteriaTrace = block`: on tracks with requirements, each acceptance criterion has a unique ID that a test names at the tip, or an `untested:` opt-out with a reason the reviewers judge. Hold `criteria-untested` (§3.2.1, §3.2.6, §11) |
| **Rollout stages counted in events** | 2026-12-24 18:03 (keeping 7 days, or adding a 2-day floor, was offered and not chosen) | Stage 2 ends after the engine's own first 10 merges in a repository, stage 3 after its first 10 finished dispatches, each with the other exit conditions. No rollout stage is timed in days. Settings `prLifecycleActMerges`, `prLifecycleDispatchCompletions` (§11, §14) |
| **Engine follows the supervisor clock** | 2026-12-24 17:38, answering open question 1. Keeping the engine separate from the clock was offered and not chosen | The engine's passes run only while the supervisor clock is on. Clock off: no actions, no stall alarms, no heartbeat alarm. Setting `prLifecycleRunWithClockOff`, default off (§6.1, §7.2, §14) |
| **Test-driven development** | 2026-12-24 17:31, to this design's session. The owner's testing rule already makes TDD mandatory | `implementation` has a red state (`test_first`) and a green state (`implementing`), and `testing` takes a full-suite receipt with coverage. Fixes after the PR opens keep the same order per pushed range. Hold `tdd-evidence-missing` and merge clause 11. Settings `prLifecycleTdd`, `prLifecycleTddCycles`, `prLifecycleTestPaths`, `prLifecycleTddExemptPaths`, `prLifecycleCoverageMin`, `prLifecycleCriteriaTrace`, `prLifecycleCriteriaIdPattern`; review tool Phase 0 (g) (§3.2.6, §3.3, §11, §13, §14) |

Not proposed, because the evidence points the other way:

- declining a reviewer's High finding and merging (the owner chose "fix" in 4 of 5 cases);
- changing branch protection, whitelists or repository settings;
- closing PRs other than verified duplicates (N1);
- force-pushing.

---

## 16. Code layout and constraints

The modules follow the flat `src/` layout. `pr-lifecycle-forge.ts`, `pr-lifecycle-test.ts` and
the `pr-review*.ts` files are built (§14). The other `pr-lifecycle*.ts` modules and the
`editor/` and `panel/` work are proposed:

| File | Contents | Constraint |
|---|---|---|
| `src/pr-lifecycle.ts` | Types, `decide()`, settings parsing | Pure. No I/O |
| `src/pr-lifecycle-store.ts` | Records, journal, heartbeat, `engine.lock`, rebuild | Uses `withFlock`, atomic writes, rename retries on Windows |
| `src/pr-lifecycle-forge.ts` | Fact collection and actions for Forgejo (reusing `createForgeClient`, `fetchCiStatus`, `failingCiReport`, `runCommitSha`) and for GitHub | The token never leaves the module and is never logged |
| `src/pr-lifecycle-test.ts` | The test runner: spawn with `execFile`, timeout and tree kill, environment allowlist, log cap, coverage regex, secret scan of the log | Cross-platform: no shell, no POSIX-only calls, `taskkill /T` on Windows. Never receives a forge or reviewer token |
| `src/pr-lifecycle-dispatch.ts` | Briefs, `worker-start`, receipts, caps | Uses `launch.ts` for the agent and model |
| `src/pr-lifecycle-gates.ts` | Gate IDs, ledger raise and read, ask-policy hooks | Depends on `ask-policy.ts` once `feat/fewer-questions` lands |
| `src/pr-lifecycle-cli.ts` | `mentat-pr-lifecycle register`, `evidence`, `tested`, `advance`, `skip`, `reopen`, `abandon` | Run by Node directly, so the same rule as `pr-review*.ts` applies: erasable TypeScript, `.ts`-suffixed relative imports, `node:` built-ins only, and imports only of other files that follow the same rule |
| `src/pr-review-run.ts`, `src/pr-review-cli.ts`, `src/pr-review.ts` (built) | `verdict.json`; the run for a PR, for a delta (`--delta-from`), with TDD evidence (`--tdd-red`) and for a design review (`--branch`); the command line below | The `pr-review*.ts` rules. `git` is spawned only through `pr-review-git.ts`, and the token is never put on a command line. Building the delta with the forges' compare APIs instead is not checked yet and is not relied on |
| `src/pr-review-git.ts` (built) | The one way the review tool runs git: `execFile` with an argument list and no shell, started from the temp folder, with a hardened environment (nothing that redirects git or adds a program, replacement objects, grafts, system and global config, pager and lazy fetch off), fixed `-c` settings and diff options so that the same commits print the same bytes, an allow-list of read-only subcommands, a timeout and an output cap for each call, and a kill of the whole process tree | `node:` built-ins only. The forge token is never passed to it. `protocol.allow=never`, so it never fetches: the engine fetches into the clone first (§4.1). The repository must be owned by the running user, because `safe.directory` is not honoured |
| `src/pr-review-delta.ts`, `src/pr-review-delta-paths.ts`, `src/pr-review-delta-prompt.ts` (built) | The delta input, the binary placeholders and the coverage check; `isInChangedLines`, `listHeadPaths` and the full-text glob list; the delta prompt and its delimiter token (§3.5) | The `pr-review*.ts` rules. They import only `pr-review-git.ts` and each other, plus the binary file types of `pr-review-tdd.ts`, loaded on first use because of an import cycle |
| `src/pr-review-tdd.ts` (built) | `--tdd-red`: the flags, the cheap checks on the red commit, the test diff, the failing test names and opt-outs, and the fenced prompt section (§3.2.6) | The `pr-review*.ts` rules |
| `src/pr-review-branch.ts` (built) | `--branch`: artifact specs, the section scan, the review input and `designHash`, the prompt, the run folder name and the design round (§3.2.7) | The `pr-review*.ts` rules. Reads no forge token and calls no forge |
| `src/worker.ts` | Loop wiring (§6.1), RPCs, snapshot field | |
| `src/protocol.ts` | `PrLifecycleView` in `SupervisorSnapshot` | |
| `editor/` | A **Lifecycle** subtab next to the existing Blockers & Decisions view: the state diagram, phase strip, record list and record detail for the project the `.mentat` file belongs to (§16.1) | Every dynamic string through `esc()`; no `window.confirm`; errors through `reportError`; the drawing is `panel/state-diagram.js`, imported and not copied |
| `panel/` | Only a summary: counts per phase, holds and alarms for every project, and a link that opens the project's `.mentat` file on the Lifecycle subtab | Same escaping and dialog rules |

**The review tool's command line** (`mentat-pr-review`, from `src/pr-review-cli.ts`; the usage
text is in `src/pr-review-run.ts`). The exit code is 0 for clean, 1 for findings, 2 for CI
failed or timed out, 3 for a reviewer error with nothing found, and 4 when the review could not
run (a usage error, settings, the PR state, a refused input). There are four forms:

- a PR: `OWNER/REPO PR_NUMBER [--context FILE] [--ci-only] [--out DIR] [--config FILE]`;
- a delta: the same, with `--delta-from SHA --repo-dir DIR [--full-text-exclude GLOBS]`;
- a PR with TDD evidence: the same, with `--repo-dir DIR --tdd-red SHA
  [--tdd-failing-tests-file FILE] [--tdd-opt-out "AC-4: reason"]… [--tdd-test-paths GLOBS]`;
- a design review: `OWNER/REPO --branch B --artifacts PATH[#HEADING]… [--repo-dir DIR]
  [--since SHA] [--context FILE] [--out DIR] [--config FILE]`.

The combination rules, as the argument parser enforces them:

- For a PR, `--repo-dir` alone is refused: it needs `--delta-from` or `--tdd-red`, and each
  of those needs it. For a design review `--repo-dir` is optional and defaults to the current
  folder.
- `--delta-from` and `--tdd-red` cannot be combined ("run them as separate reviews").
  `--full-text-exclude` needs `--delta-from`. `--tdd-failing-tests-file`, `--tdd-opt-out` and
  `--tdd-test-paths` need `--tdd-red`.
- `--branch` takes `OWNER/REPO` and no PR number, and needs `--artifacts`. It refuses
  `--ci-only`, `--delta-from`, `--full-text-exclude` and every `--tdd-*` option.
  `--artifacts` and `--since` need `--branch`. At most 50 artifacts.
- A flag given twice is a usage error for `--branch`, `--since`, `--artifacts`,
  `--repo-dir`, `--tdd-red`, `--tdd-failing-tests-file` and `--tdd-test-paths`, and for a
  `--tdd-opt-out` that repeats a criterion id (the flag itself may repeat). A single
  `--artifacts` takes every argument up to the next option, so give `OWNER/REPO` first.
  `--delta-from`, `--full-text-exclude`, `--context`, `--out` and `--config` silently take the
  last value, and issue #45 asks for a guard on the first two.
- `--delta-from` and `--since` take a lowercase hex commit id of 7 to 64 digits. `--tdd-red`
  takes a hex id of 7 to 64 digits, never a branch or tag name. An option that takes a value
  refuses a next argument that starts with `--`.
- `--tdd-opt-out` takes `<criterion id>: <reason>`, with an id of letters, digits, dot, dash
  and underscore, and a reason, because an opt-out with no reason does not count.
  `--tdd-test-paths` takes comma-separated globs and defaults to `prLifecycleTestPaths`
  (§11).

`--repo-dir` must be a repository that the author of the reviewed documents cannot write to,
for all three modes that use it. The tool does not verify object hashes. §4.1 turns this into
a requirement on the engine (issue #38).

The repository conventions apply throughout:

- cross-platform: no POSIX-only spawns, per-OS paths;
- portability: no user names, home paths, host names, workspace IDs or organisation names in
  code or defaults (repository lists are settings);
- `--limit 2000` on `terminal list` and `worktree list`;
- every UI-facing error goes through `createErrorLogger` and `reportError`;
- releases follow AGENTS.md.

### 16.1 The state diagram: a subtab of the `.mentat` editor

Owner decision, 2026-12-24: the visual of where work is in the state machine goes in the
`.mentat` editor as a subtab, because it needs more room than the control-room pane has. The
editor today has no tabs (`editor/index.html` is one header and one `<main>`), so this adds a
tab bar with two tabs: **Blockers & Decisions** (unchanged, the default) and **Lifecycle**.

What follows from that:

- **Scope is one project.** A `.mentat` file belongs to one project, so the Lifecycle subtab
  shows the records whose `project` field matches (§5.2), across that project's repositories.
  The machine-wide view is the summary in the pane (above), which counts records per phase
  for every project and opens the right file on the right subtab.
- **Data comes from the worker, not the file.** The `.mentat` document stays a briefing. The
  subtab calls a new RPC, `prLifecycle.view`, with the project, and gets a `PrLifecycleView`
  (the same type the pane's summary uses, `src/protocol.ts`). It polls while the editor is
  visible and stops when it is hidden, and it does not touch the document or the reconcile
  banner.
- **One definition of the machine.** `src/pr-lifecycle.ts` exports the machine in the shape of
  `StateMachineView` (as `src/session-states.ts` does for sessions), so `renderStateDiagramSvg`
  draws it unchanged and nothing in `editor/` or `panel/` names a state. The editor imports
  `../panel/state-diagram.js`. If the plugin's packaging does not allow that path, the module
  moves to a shared folder and both import it from there, with no copy.
- **Layout.** A phase strip across the top (nine phases, a count in each, a mark on any with a
  hold or alarm). Below it, the record list on the left and the selected record's detail on
  the right: the diagram with the current state, the last change and the allowed next states
  marked, then the phase evidence (artifacts, red, green and full receipts with their
  `source`, the engine's test log tail, the review verdict, CI), the holds and alarms, and
  the journal tail. A narrow editor stacks the list above the detail.
- **Large machine.** The diagram has about a dozen states, and the editor gives it the width
  the pane does not. If it still crowds, the diagram shows the selected record's current
  phase only, and the strip carries the overview.
- **Gates stay in the first tab.** An owner gate the engine raises (`design-signoff`,
  `tests-failing`, `round-ceiling`) is an ordinary ledger entry. The Lifecycle subtab links
  to it in Blockers & Decisions and does not duplicate the answer flow or its confirm step.
- **Read only.** The subtab shows state and offers no actions. Registration, `skip`,
  `reopen` and `abandon` stay in the CLI and the supervisor (§5.4).
- **Tests.** Pure functions in a new `editor/lifecycle-view.js`, tested as `ask-view.js` is
  (`editor/lifecycle-view.test.js`): the phase strip counts, the list order, the detail
  rendering for each state, escaping of every dynamic string, the empty state for a project
  with no records, and the diagram marking the current state from a fixture.

Phase 0 (d) in §14 is read as this subtab plus the pane summary.

Checked 2026-12-25: `orca plugin check .` loads an editor that imports `../panel/state-diagram.js` (6 files become 7), so a cross-folder import passes the static check. The running host sandbox is not yet tested, so the first implementation PR confirms it with `orca plugin dev reload`.

Open questions for the owner, to be batched in the digest rather than asked now:

1. Answered 2026-12-24 17:38: the engine runs only while the supervisor clock is on (§6.1).
2. Answered 2026-12-24 17:40: every repository observes for its first 10 merges, not for a
   number of days (§14).
3. If observe mode finds pushed branches with no PR, should G12 be granted (owner,
   2026-12-24 09:19: revisit then)?
4. Answered 2026-12-24 17:45: on `full` and `change`, a three-provider review of the design
   documents, then the owner's sign-off, before the first test (§3.2.7).
5. Answered 2026-12-24 17:42: `full` stays the default, and a lighter track needs a reason
   (§3.2.2).
6. Answered 2026-12-24 17:37: G13 is granted for every pre-PR phase (§15).
7. Answered 2026-12-24 18:01: every acceptance criterion carries an ID that a test must
   name, unless it opts out with a reason; an untested criterion holds the merge (§3.2.6).
8. Answered 2026-12-24 17:48: every code commit is checked, and refactor commits with green
   receipts before and after count (§3.2.6).
9. Answered 2026-12-25: the engine runs the full-suite tests itself, mode `full` only (G14, §3.2.8). Mode `all` stays a later question.
10. The test runner refuses a Windows `.cmd` or `.bat` launcher, because it never uses a
    shell (§3.2.8). Keep the refusal, so the setting names the real executable, or allow
    those launchers some other way? Open: written as the current behaviour.
