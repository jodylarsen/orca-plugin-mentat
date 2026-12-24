# PR lifecycle engine

Status: design draft, 2026-12-24. Docs only, nothing is built yet. Baseline: `main` at 8b83b6a.

This document designs a deterministic engine inside Mentat. The engine takes every piece of
agent work through the same steps:

> work done → tests pass → draft PR → CI green → three-provider review clean → out of draft →
> approval under the standing rule → merge → pull the target branch → remove the worktree and branch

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
   - a dispatch carries an Orca request ID that `request-show` and `--retry-request` can
     replay.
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
| Visibility and history | An append-only `journal.jsonl` per machine, plus the panel view |
| Retries with backoff | Per-record backoff fields and the stall alarm |

---

## 3. States and exit conditions

### 3.1 Facts

On every pass the engine collects **facts** for each PR. A fact is valid only for the head
SHA it was read for.

| Fact | Source | Notes |
|---|---|---|
| `head` | Forge pull API, `head.sha` | Every other fact is keyed on this |
| `base`, `baseSha` | Forge pull API | |
| `draft` | Forge `draft` field where present, or a title starting with a configured WIP prefix | Forgejo treats `WIP:` and `[WIP]` as draft; GitHub has a real draft flag |
| `ci` | Combined commit status on `head` (Forgejo); check runs and statuses on `head` (GitHub); plus the branch-protection list of required contexts | `success` only when every required context is present and successful and nothing is pending or failing |
| `review` | Review tool verdict file for `(repo, number, head, diffHash)` (§3.4) | `clean`, `findings` or `error`, with per-provider results |
| `approvals` | Forgejo reviews API (`official`, `commit_id`, `stale`, `dismissed`) and branch protection `required_approvals` | GitHub: not used for this owner's repositories (§9) |
| `mergeable` | Forgejo `mergeable`; GitHub `mergeable` and `mergeable_state` | `null` or "checking" means unknown: wait one pass |
| `merged`, `closed` | Forge pull API | `merged` may be set by the forge itself (§9.4) |
| `stack` | The open PR whose head branch is this PR's base, if any; depth by walking that chain | §10 |
| `worktree` | `orca worktree list --limit 2000` and `git worktree list` in the main checkout | For cleanup and dispatch placement |
| `terminals` | `orca terminal list --limit 2000` | A worktree with a live terminal is never removed |
| `ledger` | `ledger.jsonl` | Owner gates and their answers (§8) |
| `paused` | `paused.json` (global and per project) | Existing pause state |

### 3.2 States

A record is always in exactly one **state**. On top of the state it may carry any number of
**holds**: reasons the engine will not act right now, such as a pause, an excluded repository
or an owner gate pending. A hold stops actions. It does not stop observation, so the state
still follows the live facts while a hold is in place.

| State | Meaning | Exit conditions (checked against live facts for the current `head`) | Next |
|---|---|---|---|
| `local` | Work registered by an agent (repo, branch, worktree). No PR yet. | A PR is open whose head branch (or AGit topic) is the registered branch | `ci_pending` |
| `ci_pending` | PR open; CI on `head` not settled | All required contexts present, none pending, all success → `review_due`. Any failure or error → `ci_red`. No status at all after `noCiGraceMinutes` → hold `no-ci`. Still pending after `ciWaitMinutes` → stall clock only, never treated as a failure | `review_due`, `ci_red` |
| `ci_red` | CI failed on `head` | `head` changes (a fix was pushed) → `ci_pending`. CI on the same `head` turns success (a re-run) → `review_due` | `ci_pending`, `review_due` |
| `review_due` | CI success on `head`; no review verdict for `(head, diffHash)` | Verdict written: `clean` → `ready_draft` or `awaiting_approval` or `merge_ready`; `findings` → `review_findings`; `error` → §12 (quota wait, one retry, then alarm). `head` changes → `ci_pending` | as listed |
| `review_findings` | Verdict `findings` on `head` | `head` changes → `ci_pending`. Or every finding is resolved under the rule (§3.5) → treated as clean | `ci_pending`, `ready_draft`, … |
| `ready_draft` | CI success and review clean on `head`, but the PR is still draft or WIP | `draft` becomes false → `awaiting_approval` or `merge_ready`. `head` changes → `ci_pending` | |
| `awaiting_approval` | Non-draft and clean, but the base branch needs approvals that are not there yet (Forgejo) | Official, non-stale, non-dismissed approvals whose `commit_id` equals `head` reach `required_approvals` → `merge_ready`. `head` changes → `ci_pending` | |
| `wait_base` | The base is an unmerged branch of another open PR (a stack) | The parent PR merged, and this PR is retargeted to a permitted base (by the forge or by the engine, §10) → re-evaluated | |
| `conflict` | `mergeable` is false on a fresh read | `head` changes → `ci_pending`. `mergeable` turns true (for example after the base moved back) → re-evaluated | |
| `merge_ready` | Every merge condition (§3.3) holds on one fresh read | The forge reports `merged` → `merged`. Any condition fails on the pre-merge re-read → the state that condition points to | `merged` |
| `merged` | The forge reports the PR merged, whoever merged it | The local checkout of the target branch contains the merge commit, or no local checkout has the target branch and `git fetch origin <target>:<target>` succeeded | `cleanup` |
| `cleanup` | Merged and pulled; worktree and branches remain | The worktree is removed or kept with a recorded reason. The local branch is deleted (`git branch -d`, never `-D`) or kept with a reason. The remote head branch is gone (deleted by the forge or by the engine) or kept with a reason | `done` |
| `done` | Terminal | Archived 7 days after entering `done` | |
| `closed` | Closed without merging | Terminal. The worktree and branches are kept, because the work did not land. The engine never reopens a PR. It closes one only under the 2026-12-24 verified-duplicate grant (§4.1, N1) | |

A change of `head` from any non-terminal state sends the record back to `ci_pending`. Every
fact is keyed on `head`, so nothing carries over from the old head except the review round
count.

### 3.3 The merge condition

The engine merges only when all of the following hold. They are read live in one pass and
read again immediately before the merge call, and the merge call carries the head SHA. Each
item maps to a clause of the owner's auto-merge rule, and each threshold is a setting (§11).

1. The PR is open, not draft and not WIP. (Rule: "not a draft or WIP".)
2. CI on the exact `head` is success: no failed, pending or missing required checks. (Rule:
   "CI on the exact head SHA is success".) A repository with no CI does not meet this, with
   one exception the owner granted on 2026-12-23 at 17:24: a licence-only or docs-only PR may
   merge as the owner on a clean three-provider review. "Docs-only" is decided mechanically:
   every changed path matches `prLifecycleNoCiDocsPatterns`. A PR that changes code or
   scripts needs green CI first. Any other PR with no CI is held with `no-ci` (G10 in §15).
3. The three-provider review of the exact `head` is clean. Alternatively, every finding was
   resolved and the new head was re-reviewed clean (§3.5). (Rule: "three-provider review …
   of that exact head is clean, or every finding was fixed and the new head re-reviewed
   clean".)
4. The forge reports the PR mergeable with no conflicts. (Rule: "Forgejo reports it
   mergeable".)
5. The base is in `prLifecycleAllowedBases` (default `main`, `develop`). Otherwise it is a
   branch already merged below it in a stack. In that case the engine retargets the PR first
   (§10), because a merge into a branch that has already landed does not reach the trunk.
6. The repository is not excluded and is not paused, and no owner gate on this PR is open.
7. The record's policy allows merging. A dispatch that said "do not merge" (as this
   document's own PR does) sets `policy.autoMerge = false` (§5).
8. Forgejo only: the required approvals are present on `head` (§9.1).
9. Stack depth is within the cap (§10).

After merging, the engine appends one line to the merge log (default: the owner's backlog
report) with repo, number, head, merge commit, identity and the rule clauses checked. That
matches the rule's "log each merge".

### 3.4 Review verdict identity

A verdict is stored per `(repo, number, head, diffHash)`. `diffHash` is the SHA-256 of the
`base...head` diff the reviewers saw. Retargeting a stacked PR keeps `head` but can change
the diff. If `diffHash` is unchanged, the verdict carries over. If it changed, the PR is
reviewed again. This is stricter than the rule, which keys only on head. Being stricter is
the safe direction.

The review tool already writes one answer file per provider under
`<stateDir>/pr-review/<owner>__<repo>-<n>-<head12>/`. Phase 0 (§14) adds a `verdict.json`
next to them. That file records the overall verdict, the per-provider verdicts, the error
kind (`quota`, `timeout`, `empty`, `spawn`, …), `diffHash`, `head`, `base` and the time.
The engine never parses reviewer prose to decide a verdict. It uses the tool's existing
classifier, which already keeps empty or failed answers as `error`.

### 3.5 Findings, rounds and the round cap

- A **round** is one review run on one head. `round` counts the distinct heads of this PR
  that have a verdict file. It is derived from the files, so it survives a lost record.
- Rounds 1 to `prLifecycleReviewRoundCap` (default **3**): every finding blocks. The way out
  is a fix and a clean re-review of the new head.
- After the cap, only Critical and High findings block. Medium and Low findings are filed as
  follow-up issues and linked from the PR, and then count as resolved. (Rule: "after 3
  three-provider review rounds on one PR, only Critical and High findings block".) A new
  Critical or High finding in a later round still blocks.
- The owner's 2026-12-22 addition: a finding also counts as resolved when it is a
  pre-existing bug filed as an issue, or when it is declined with evidence the supervisor has
  checked, provided the Claude and Google reviews are clean. A decline is a judgment, so the
  engine never decides it. It accepts a resolution only through the supervisor
  (§4.3, `resolveFinding`). The resolution names the finding, the issue or evidence, and who
  checked it, and the engine writes it to the journal.
- Quota fallback (owner, 2026-12-22): while the Google provider is out of quota (HTTP 429),
  a round that is clean from both Codex and Claude counts as clean. This applies only when
  `verdict.json` records Google's error kind as `quota`. Any other Google error is an error.
  Setting: `prLifecycleQuotaFallback`.
- Severity comes from the triage agent's structured output (§4.2), not from regexes over
  prose. The engine only checks that every finding in the verdict files has exactly one
  resolution entry.
- Hard ceiling: `prLifecycleReviewRoundCeiling` (default 10, proposed). When a PR reaches it,
  the engine raises one owner gate (`round-ceiling`) instead of dispatching another round.

---

## 4. Mechanical and dispatched transitions

### 4.1 Mechanical: done by the engine, no model calls

| Step | Action | Guard | Covered by a standing rule today? |
|---|---|---|---|
| Adopt a PR | Create a record for an open AI-authored PR in a managed repository | none (read only) | Yes (read only) |
| Run the review | Run the review tool as a child process: `node pr-review-cli.ts OWNER/REPO N`, not the POSIX shell shim | CI success on `head`; no verdict for `(head, diffHash)`; review slots free | Yes: owners run it today. The engine being the one to start it is covered by the tool's purpose |
| Leave draft | Remove the WIP prefix (Forgejo) or call `gh pr ready` (GitHub) | Clean on `head`; no `keep-draft` hold; `policy.autoMerge` | Owner sessions do it in the supervisor prompt's ready-for-approval step. Engine: **G2** |
| Approve | Post an approval on `head` as the identity the rule names for that repository | §9.1 | Partly: sessions only. **G1, G3** |
| Merge | Merge with the repository's default style, passing `head` (Forgejo `head_commit_id`, GitHub `sha`) | §3.3 re-read | Sessions only. **G1** |
| Pull the target | `git fetch origin`, then `git merge --ff-only origin/<target>` in the checkout that has the target branch checked out, or `git fetch origin <target>:<target>` | Fast-forward only. Uncommitted changes: save a patch, pull, reapply, report. Diverged: stop and report | Yes ("Pull the target branch after a merge") |
| Retarget a child | Change a stacked PR's base to its parent's base after the parent merged | Parent merged; forge did not retarget | Partly, in the prompt's hourly cleanup step 6 (collapsed stacks). Otherwise **G7** |
| Remove the worktree | `orca worktree rm` (or `git worktree remove`) after the checks in §4.4 | §4.4 | Forgejo repositories: yes, for the supervisor, in the prompt's hourly cleanup steps 1 to 3. Engine, and GitHub repositories: **G5** |
| Delete the local branch | `git branch -d` | Branch tip is contained in the target | As above. **G5** |
| Delete the remote branch | Forge API | Only where the forge did not already delete it on merge | Forgejo: the repository setting (2026-12-23) and the prompt's hourly cleanup step 4. Engine, and GitHub: **G6** |
| Mark manually merged | Forgejo `Do: manually-merged` | Head is an ancestor of the base; the repository already allows manual merge | Decided 2026-12-23 18:39 for leftover stack PRs. Engine: **G8** |
| Close a verified no-op PR | Close with a comment naming the base commit that carries the change; keep the branch | Applying the PR to its base gives a tree identical to the base tree (`git merge-tree --write-tree`), checked on the live base tip right before closing. Partial overlaps go to the owner (gate `partial-overlap`) | Granted to agents 2026-12-24 08:51 (N1). Engine: through **G1** |
| Re-run failed CI once | Forge re-run API for the failed job | Same `head`, first failure, `prLifecycleCiRerun` on | **G9** |
| Raise an owner gate | Append a ledger `block` (§8) | One-shot | Yes (ledger route exists) |
| Raise an alarm | Panel, notification, journal | Once per `(record, state, head)` | Yes |

### 4.2 Dispatched: judgment, handed to a narrowly scoped agent

| Trigger state | Dispatch kind | The agent must | The agent must not |
|---|---|---|---|
| `ci_red` | `fix-ci` | Reproduce locally, fix, run the tests, commit in ECC format, push to the same branch (or the same AGit topic) | Force-push, merge, change the draft state, touch other branches, edit CI to skip checks |
| `review_findings` | `fix-review` | Triage each finding into fix, file (pre-existing or post-cap Medium/Low) or propose decline. Write `findings.json` (id, provider, severity, resolution, issue link or evidence). Fix the "fix" items, push and file the issues | Decide a decline alone. A proposed decline goes to the supervisor through `resolveFinding` |
| `conflict` | `resolve-conflict` | Merge the base into the branch (no rebase, so no force-push), resolve, test, push | Rebase or force-push |
| `local` (optional, §15 G12) | `open-pr` | Open the draft PR with a real title and body | Open one beyond the PR cap or the stack depth |

How a dispatch runs:

1. Under the record lock, the engine writes `dispatch = { kind, head, requestKey, startedAt,
   attempts }`. `requestKey` is deterministic: `prl:<recordKey>:<kind>:<head12>:<attempt>`.
2. Outside the lock, the engine writes a brief file and calls
   `orca orchestration worker-start --spec-file <brief> --worktree <record worktree selector> --task-title "PRL <kind> <repo>#<n> @<head8>" <launch args>`.
   The launch args come from the existing launch selection (`launch.ts`). The brief contains
   the exact head, `failingCiReport` output or the reviewer answer files, the rules above,
   the forge identity rules for that forge and a `worker_done` instruction.
3. The engine records the returned request ID and dispatch ID. If the response is lost (crash
   or timeout), the next pass calls `request-show`:
   - `completed`: the engine adopts the receipt.
   - `pending` with no live original: the engine replays with `--retry-request`.
   - `absent`: the engine waits one pass, and if the head did not move it starts a new
     attempt.
4. The engine does not wait on the agent. It watches the forge. A new `head` that is a
   descendant of the old one ends the dispatch and returns the record to `ci_pending`. A head
   that is **not** a descendant means a rewritten history: hold `history-rewritten` and
   alarm.
5. No new head within `prLifecycleDispatchTimeoutMinutes` (default 90): one retry with
   `--retry-of`. After that, an alarm and the one-shot owner gate `dispatch-failed`.
6. Reuse: if the PR's owner agent is live and idle (from `orca-collector`), the engine may
   send the brief to it as orchestration mail instead of starting a new worker. Setting:
   `prLifecycleReuseOwner` (default on).
7. Caps: `prLifecycleMaxDispatches` (default 4) running at once overall, and
   `prLifecycleMaxDispatchesPerRepo` (default 2). The global pause and per-project pauses
   stop new dispatches.

Dispatching without asking is covered today only for "relaunch the lowest unmerged owner per
stack with review findings" (owner, 2026-12-20). Everything else is **G4**.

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
  "key": "forgejo:owner/repo#12",            // forge kind + repo + number
  "forge": "forgejo",                        // "forgejo" | "github"
  "repo": "owner/repo",
  "number": 12,
  "flow": "branch",                          // "branch" | "agit" (Forgejo AGit, §9.3)
  "project": "mentat-project-slug",          // Mentat project, for the ledger and pauses
  "headBranch": "fix/thing",                 // or the AGit topic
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
    "draft": false, "mergeable": true,
    "ci": { "head": "<sha>", "state": "success", "required": ["…"], "missing": [] },
    "review": { "head": "<sha>", "diffHash": "<sha256>", "verdict": "clean", "round": 2, "runDir": "…" },
    "approvals": { "head": "<sha>", "official": 1, "required": 1 },
    "stack": { "parent": null, "depth": 1 },
    "merged": false, "closed": false,
    "observedAt": "…"
  },
  "resolutions": [ { "finding": "codex-3@<head12>", "kind": "filed", "ref": "owner/repo#45", "by": "supervisor", "at": "…" } ],
  "intent": null,                            // { action, head, requestKey, startedAt }: §6.4
  "dispatch": null,                          // { kind, head, requestKey, requestId, dispatchId, startedAt, attempts }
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

Agents can register work before a PR exists, so the engine knows the branch, worktree and
policy. Registration goes through an RPC (`prLifecycle.register`) and through a small
Node-run CLI, `mentat-pr-lifecycle register --repo OWNER/REPO --branch B [--no-merge]
[--keep-draft]`. That CLI follows the same rules as `pr-review-cli.ts` (§16). Registration is
optional. An open PR that was never registered is adopted with `policy.autoMerge` taken from
the repository's settings.

---

## 6. Reconcile loop, locking, restart and crash behaviour

### 6.1 The loop

The engine runs in the worker as its own `setTimeout` chain. It uses the same pattern as the
existing maintenance loop: a generation counter, the next pass scheduled only after the
previous pass finished, and `unref()`. It is separate from the supervisor clock, so PRs keep
moving while the clock is off. A pass:

1. Hold `engine.lock` (taken once when the loop starts; see §6.2).
2. Read the settings. A mode of `off` ends the pass.
3. For each managed repository (`prLifecycleRepos`), in parallel up to
   `prLifecycleRepoConcurrency` (default 3):
   - Read the open PRs, plus PRs closed since the last pass's checkpoint, so that merges made
     by others are seen.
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
   - work out `round` from the review run folders;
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
| Dispatch | Started? | `request-show <requestId>` or a task title search (§4.2 step 3) |
| Gate | Raised? | The ledger has that ID (§8), so it is never appended twice |
| Pull the target | Partly applied? | A fast-forward is atomic in git. Re-run it. A saved patch is reapplied only if it is still listed in the intent |
| Cleanup | Partly done? | Each sub-step checks its target exists first |

---

## 7. Stall detection

### 7.1 Per record

`lastProgressAt` advances when the state changes, `head` changes, a dispatch starts, or a
review or CI run completes. A record **stalls** when `now − lastProgressAt` exceeds the
threshold for its state class. The thresholds are proposed defaults (settings, §11):

| Class | States | Default |
|---|---|---|
| Mechanical | `review_due`, `ready_draft`, `merge_ready`, `merged`, `cleanup` | 2 h (should be minutes; hours means something is broken) |
| Waiting on CI | `ci_pending` | 2 h after `ciWaitMinutes` |
| Waiting on an agent | `ci_red`, `review_findings`, `conflict` | 6 h |
| Waiting on others | `awaiting_approval`, `wait_base`, holds | 24 h |

A stall raises **one** alarm per `(record, state, head)`, and it cannot repeat. The alarm goes
to the panel, to an Orca notification and to the journal. It is not a question to the owner.
An alarm becomes an owner gate only when the stall has a gate kind of its own (§8.2).

### 7.2 Engine-level

- `heartbeat.json` older than 3 × the interval: the panel shows "PR engine stalled", and the
  supervisor precheck reports it.
- One repository failing every pass for 1 hour (forge down, token rejected): one alarm per
  repository.
- More than `prLifecycleMaxDispatches` records waiting for a dispatch slot for 6 hours: one
  capacity alarm.

### 7.3 What the supervisor sees

Each supervisor check gets one block from the engine:

- counts by state;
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
   and verified, never templated. The tick already lists blockers with no brief, so the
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
| `round-ceiling` | The review round reached `prLifecycleReviewRoundCeiling` | One more round, or the owner's choice | no |
| `dispatch-failed` | Two dispatch attempts produced no new head | Dispatch again with a different agent or model | no |
| `history-rewritten` | The new head is not a descendant of the old one | Accept the new history and continue | no |
| `approval-not-official` | An approval was posted but the forge counts it as not official (whitelist reset) | Nothing automatic. Permissions are the owner's to change | no |
| `landed-unmarked` | Head is an ancestor of the base, the PR is open, and G8 is not granted | Mark it manually merged | no |
| `partial-overlap` | Some, but not all, of the PR's changes are already in the base | Nothing automatic: the 2026-12-24 grant leaves partial overlaps to the owner | yes |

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
| Who approves | The reviewer account, on the repositories listed in `prLifecycleReviewerApproveRepos` (owner, 2026-12-22 and 2026-12-24). Otherwise the owner identity under the 2026-12-23 grant, for PRs that meet the rule *with CI* (`prLifecycleOwnerApprove`). The owner cannot approve a PR authored by the owner identity | not applicable |
| Approval valid when | `official: true`, not `stale`, not `dismissed`, `commit_id == head` | not applicable |
| Who merges | The bot account (`prLifecycleForgeMergeIdentity`, default the bot). If the bot is not on the base branch's merge whitelist, the owner identity for repositories in `prLifecycleOwnerMergeRepos`, and only with a valid approval (owner, 2026-12-22) | The owner's GitHub account (the `gh` login). Required check on the exact head must pass |
| Commit and PR identity for dispatched agents | The bot, as author and committer. Never the owner | The agent's normal identity. These repositories are not under the Forgejo identity rule |
| Merge call | `POST /repos/{o}/{r}/pulls/{n}/merge` with `Do` = the repository's `default_merge_style` and `head_commit_id = head` | `PUT /repos/{o}/{r}/pulls/{n}/merge` with `sha = head` and the method from `prLifecycleGithubMergeMethod` (default `merge`; this repository's history uses merge commits) |
| Leave draft | Edit the title to drop the WIP prefix (and clear `draft` where the API has it) | `gh pr ready` (GraphQL `markPullRequestReadyForReview`; REST cannot do it) |
| PR cap | 10 open AI-opened PRs per repository, drafts included, with temporary per-repository waivers (`pr-cap.py`) | No cap (owner, 2026-12-23) |
| Extra reviewer | None (Bugbot has no Forgejo support). The three-provider review is the reviewer | Optional extra reviewer slot (§9.5) |
| Branch deleted on merge | By repository setting, on for all but the excluded repositories (2026-12-23) | `delete_branch_on_merge` is off on this repository; the engine deletes it if G6 is granted |

The engine never changes branch protection, whitelists or repository settings. When an
approval is posted and the forge reports it non-official, the engine raises a gate
(`approval-not-official`). The backlog shows the approvals whitelist being reset on two
repositories, so this happens in practice.

The engine reads tokens from the configured token files inside the worker. As in the review
tool, a token is never printed, logged, journalled, persisted or passed to an agent. If the
engine is to use the owner identity, that needs a grant (G3).

### 9.2 CI

- **Forgejo:** `GET /repos/{o}/{r}/commits/{sha}/status` (the review tool's `fetchCiStatus`)
  plus the protection's `status_check_contexts`. A context named in the protection but absent
  on the head counts as **missing**, which is not success. Failing job logs come from
  `failingCiReport` (runs matched by `commit_sha`).
- **GitHub:** check runs and statuses for the head SHA plus the protection's required checks
  (this repository requires `Validate and test plugin`). `neutral` and `skipped` are not
  success for a required check.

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
  - The child's verdict carries over only if `diffHash` is unchanged (§3.4). A squash-merged
    parent usually changes it, which forces a new review round.
- **Merge into a merged base:** the rule allows "a branch already merged below it". The
  engine reads that as "retarget, then merge into the trunk", because merging into a branch
  that has already landed would leave the change outside the trunk.
- **Dispatch for stacks:** findings on the lowest unmerged PR of a stack are dispatched under
  the 2026-12-20 grant. Higher PRs in the stack wait until they are lowest unless G4 is
  granted.

---

## 11. Rules as settings

Every rule the engine enforces is a plugin setting. The defaults below are this owner's
current rules. Other owners change the values, and nothing is hard-coded. Repository lists
are `OWNER/REPO` patterns, comma-separated. Authority settings (marked **A**) default to off
or empty until the owner grants them (§15).

| Setting | Type | Default for this owner | Rule it carries |
|---|---|---|---|
| `prLifecycleMode` | `off` \| `observe` \| `act` \| `act+dispatch` | `observe` | Rollout (§14) |
| `prLifecycleRepos` | list | empty (opt-in per repository) | Which repositories this machine manages |
| `prLifecycleExcludedRepos` | list | the four repositories the owner's rule excludes | Auto-merge exclusions |
| `prLifecycleIntervalSeconds` | int 30–3600 | 120 | |
| `prLifecycleAllowedBases` | list | `main,develop` | "its base is main, develop, or a branch already merged below it" |
| `prLifecycleRequireCiSuccess` | bool | true | "CI on the exact head SHA is success (no failed, pending or missing required checks)" |
| `prLifecycleReviewRoundCap` | int 1–20 | 3 | Review-round cap |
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
| `prLifecycleReviewerApproveRepos` **A** | list | empty; the owner fills in the three repositories granted on 2026-12-22 and 2026-12-24 | Reviewer account may approve there |
| `prLifecycleOwnerApprove` **A** | bool | false | Owner-identity approve and merge for PRs that meet the rule with CI (2026-12-23); G3 |
| `prLifecycleOwnerMergeRepos` **A** | list | empty; the owner fills in the repositories whose merge whitelist excludes the bot (2026-12-22) | Merge as the owner once the rule is met and a valid approval exists |
| `prLifecycleDispatch` **A** | `none` \| `stack-lowest-findings` \| `all` | `stack-lowest-findings` | 2026-12-20 grant; `all` is G4 |
| `prLifecycleCleanup` **A** | bool | false | G5 (the supervisor's hourly cleanup covers Forgejo today) |
| `prLifecycleDeleteRemoteBranch` **A** | bool | false | G6 (same) |
| `prLifecycleRetargetChildren` **A** | bool | false | G7 |
| `prLifecycleMarkManuallyMerged` **A** | bool | false | G8 |
| `prLifecycleCiRerun` **A** | bool | false | G9 |
| `prLifecycleNoCiDocsOnly` **A** | bool | true (granted 2026-12-23 17:24); effective only with G1 and G3(b), because the merge is as the owner | G10 |
| `prLifecycleNoCiDocsPatterns` | list | `LICENSE*,COPYING*,*.md,docs/**` | What counts as docs-only. Anything else is code |
| `prLifecycleCloseVerifiedDuplicates` **A** | bool | true (granted to agents 2026-12-24 08:51); effective only with G1 | N1 |
| `prLifecycleMaxDispatches` / `…PerRepo` | int | 4 / 2 | Load |
| `prLifecycleDispatchTimeoutMinutes` | int | 90 | |
| `prLifecycleReuseOwner` | bool | true | |
| `prLifecycleStallHours*` | int per class | §7.1 | |
| `prLifecycleGithubExtraReviewer` | `off` \| `advisory` \| `required` + check name | `off` | §9.5 |

The settings are parsed and validated in the same style as `parsePrReviewSettings`: invalid
values fall back to the safe default (off or empty for **A** settings) and are reported. In
act mode the engine refuses to start when `prLifecycleExcludedRepos` cannot be parsed, because
an unparseable exclusion list could otherwise exclude nothing.

---

## 12. Failure modes

| Failure | Detection | Handling |
|---|---|---|
| Forge unreachable or 5xx | Fetch error | No state change for that repository's records. Back off per repository. Alarm after 1 hour |
| Token missing or rejected | 401 or 403, or `readTokenFile` error | That repository becomes observe-only. One alarm. The token's content never appears in any error |
| Head moved between the read and the act | Head guard refuses (Forgejo 409 or "head out of date", GitHub 409) | Re-evaluate next pass. Not an error |
| `mergeable` unknown just after a push | `null` or "checking" | Wait one pass |
| CI pending for ever | Past `ciWaitMinutes` | Stall clock only, never "failed". Alarm at the threshold |
| CI flake | `ci_red` | With G9: one re-run of the failed job. Otherwise dispatch `fix-ci`, whose brief says to check for a flake first |
| Repository has no CI | No statuses after the grace period | A docs-only PR goes on to merge under G10. Any other PR is held with `no-ci`, and gate `no-ci` is raised once per head |
| Reviewer out of quota | `verdict.json` error kind `quota` | Quota fallback if on. Otherwise wait for the reset (parsed from the provider error if present, else back off 30 min). No dispatch, no gate |
| Reviewer error (not quota) | error kind | Retry the round once. A second error on the same head raises an alarm |
| Review refused: secrets | Tool exit 4 with the secret-scan reason | Urgent gate `secrets-in-diff`. No dispatch. Agents are never sent the matching text |
| Review refused: diff too large | Tool exit 4 with the size reason (over the configured cap, 1 MB for this owner) | Gate `diff-too-large` |
| Stalled CI runner or reviewer service | CI pending past the threshold on every PR in a repository, or every review in a provider erroring | One alarm to the supervisor. The engine restarts nothing. The supervisor may restart a stateless service once under the 2026-12-24 grant (N3) |
| A rotation PR for an exposed credential | Ordinary PR | Ordinary lifecycle. The deploy step and the choice to rotate stay with agents under the 2026-12-24 grant (N2). Admin, root and backup credentials go to the owner |
| Findings loop | `round` reaches the ceiling | Gate `round-ceiling` |
| Dispatched agent never pushes | Dispatch timeout | One retry, then alarm and gate `dispatch-failed` |
| Agent force-pushes or rewrites history | New head not a descendant of the old one | Hold `history-rewritten` and gate. The engine never accepts a rewritten history on its own |
| Agent pushes to another branch | No head change while the agent reports done | Same as "never pushes"; the brief names the branch |
| Merge conflict | `mergeable: false` | Dispatch `resolve-conflict` (a base merge into the branch, never a rebase) |
| The owner or another session acts by hand | A merge, close, push or undraft the engine did not make | Adopt the live state. Journal it as `actor: "forge"`. Closed means terminal and is never reopened |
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

1. **`decide()` table tests**, one row per transition in §3.2, with negative rows for each
   §3.3 clause:
   - head moved;
   - a required context missing, pending, neutral or skipped;
   - an approval on an older commit, a stale approval, a non-official approval;
   - draft by flag and draft by WIP title;
   - base not allowed;
   - depth 6;
   - round 4 with only Medium findings (passes once they are filed) and round 4 with a High
     (blocks);
   - quota fallback on and off, and Google error `timeout` (not quota);
   - the excluded repository list, pause, `policy.autoMerge = false`.
2. **Guard tests with positive controls** (per the `verify-claims` method). For each "never"
   in this design there is a test that would fail if the guard were removed, and a control
   showing the action does happen when the guard's condition is met:
   - never merge a draft;
   - never merge without CI;
   - never approve on GitHub;
   - never close, except a verified duplicate (tree identical to the base) with a comment naming the carrying commit; a partial overlap is never closed;
   - never merge a no-CI PR that touches a path outside the docs patterns;
   - never `branch -D`;
   - never touch the main checkout;
   - never raise a gate twice.
3. **Settings:** validation and fallback for every key, and refusal of act mode when the
   exclusion list does not parse.
4. **Fake forges:** an in-process Forgejo and an in-process GitHub, driven by mocked fetch.
   Scenarios:
   - AGit flow;
   - fork PR (observe-only);
   - a PR auto-marked merged;
   - `landed-unmarked`;
   - a verified duplicate (tree identical) and a partial overlap;
   - `mergeable: null` then `true`;
   - whitelist reset making an approval non-official;
   - the head guard refusing a merge (409).
5. **Idempotency:** run each pass twice on the same facts and assert no second action. Replay
   the journal and assert the same final states.
6. **Crash injection:** stop the engine after intent and before the call, during the call,
   and after the call but before recording. Then restart and assert exactly one merge,
   approval, dispatch and gate.
7. **Rebuild:** delete `records/`, rebuild, and compare with the previous records (history
   fields aside).
8. **Locks:** two engines (one gets `engine.lock`); concurrent record writes (`rev`
   conflict); no forge call while `records.lock` is held, asserted with a spy.
9. **Gates:** ledger fixtures.
   - one-shot per ID;
   - `-R2` only after a bound fact changed, never `-R3`;
   - `findPriorAnswers` finds the gate's `owner/repo#N`;
   - `proceed`, `hold`, `close` and `custom` handling;
   - an answer to a different item naming the same PR is shown as a hint and is not applied.
10. **Dispatch:** receipt replay for `completed`, `pending` and `absent`; timeout and retry;
    caps; reuse of a live owner; the brief contains the head, the rules and no token.
11. **Stall:** a fake clock through every class threshold; one alarm per
    `(record, state, head)`; the heartbeat alarm.
12. **Cross-platform:** a static test, like `client-errors.test.ts`, that fails if any
    `pr-lifecycle*` file spawns `flock`, `sh`, `bash` or a `/proc` path; and the CI matrix
    from roadmap §2.4.
13. **Secrets:** the token never appears in the journal, records, briefs, errors or log
    output (assert with a planted token value).
14. **End to end, before act mode is enabled on real repositories:** a scratch GitHub
    repository and a scratch Forgejo repository. Run observe mode for a week, then act mode
    on them alone, and check each transition by hand against the journal.

---

## 14. Phased rollout

| Phase | Mode | What runs | Exit criteria to go on |
|---|---|---|---|
| 0. Prerequisites | n/a | (a) The review tool writes `verdict.json` with the error kind and `diffHash`. (b) A GitHub forge adapter next to the Forgejo client. (c) The registration RPC and CLI. (d) The panel view. (e) The Node lock from roadmap §2.4, needed for act mode off Linux | Tests green; the review tool's output is unchanged apart from the new file |
| 1. Observe | `observe` | Full reconcile, records, journal with `would` actions, stall alarms, the summary in supervisor checks. **No** forge writes, no dispatches, no ledger gates (gates are listed as "would raise") | At least 7 days. Every would-merge, compared with the rule by an independent read-only check: zero that violate a clause. Every real merge in that window predicted by the engine. Stall times measured and compared with §1.2 |
| 2. Mechanical | `act` | Review runs, target pulls (already covered), then each granted mechanical step from §4.1 as its **A** setting is turned on. Start with this repository (GitHub) and one Forgejo repository | 7 days with no rule violation, no double action, and each alarm explained |
| 3. Dispatch | `act+dispatch` | `prLifecycleDispatch = stack-lowest-findings` (already granted), then `all` if G4 is granted, at first with `prLifecycleMaxDispatches = 1` | 7 days; no dispatch loops; the median time from `ci_red` or `review_findings` back to `ci_pending` measured |
| 4. Widen | `act+dispatch` | Add repositories to `prLifecycleRepos` one at a time | |

Kill switch at every phase: `prLifecycleMode = off`, or the existing global pause. Each phase
is reversible by setting the mode back.

---

## 15. GRANT-NEEDED

Revised 2026-12-24 against the owner's standing rules. The sources are:

- the backlog's DECISION entries;
- the live supervisor prompt (its hourly cleanup section was added in v39 and is unchanged
  in the current version);
- PR #10.

An item marked **GRANT-NEEDED** gives the engine authority it does not have today. It needs
the owner to grant it in their own rules, after which the owner sets the matching **A**
setting. Standing-defaults files cannot grant these, by design (§8.3).

The main point is G1. Most standing rules already cover a transition, but they name a
supervisor, a PR owner or "an agent" as the actor. The engine is none of those. Several items
are therefore not new authority. They move authority that already exists from a prompt or a
session into the engine.

| # | Status | Transition | Why, and what already covers it | Evidence it would help |
|---|---|---|---|---|
| **G1** | GRANT-NEEDED | The engine (a Mentat process, not a session) counts as an actor under the standing rules that today name a supervisor, PR owner or agent. First, merging under the auto-merge rule as the bot. Then applying the other granted rules below (docs-only merge, verified-duplicate close, manual-merge marking, cleanup), each behind its own **A** setting | The auto-merge rule names "a supervisor or PR owner". The 2026-12-24 grants name "agents" | Every post-draft stall in §1.2 needed a live session to take the next step |
| **G2** | GRANT-NEEDED, narrowed | The engine takes a PR out of draft (drops the WIP prefix, or `gh pr ready`) when CI is success and the review is clean on the exact head, with no keep-draft hold and the record's policy allowing merge | Owner sessions already remove WIP when they reach ready-for-approval (live prompt, operating note (c), v29). The grant moves that into the engine. Deliberate drafts stay (the audit's "leave sensitive PR as draft", `keep-draft`) | Every clean PR passes through this step |
| **G3** | GRANT-NEEDED | The engine posts approvals: (a) as the reviewer account on the repositories already granted (2026-12-22, 2026-12-24); (b) as the owner identity under the 2026-12-23 grant, which means the engine process reads the owner-identity token | Both grants were given to sessions. (b) also puts an owner credential in the engine's reach. G10 depends on (b), because docs-only merges are as the owner | A PR waited about 5.7 h for an approver identity (2026-12-22); 12 per-PR approval questions before the grant |
| **G4** | GRANT-NEEDED | Dispatch fix agents without asking for red CI, for review findings on any PR (not only the lowest unmerged PR of a stack) and for merge conflicts, including re-dispatch after a restart killed the agent. Capped by `prLifecycleMaxDispatches` | Only "relaunch the lowest unmerged owner per stack with review findings" (2026-12-20) is granted | 85 findings not routed after owners exited (2026-12-20); about 26.5 h with no check after a reboot; 19 unowned PRs (2026-12-23) |
| **G5** | GRANT-NEEDED, narrowed | (a) Move the hourly cleanup's worktree steps 1 to 3 from the supervisor prompt into the engine: merged, clean worktrees removed after the same checks, local files preserved, `git branch -d`, nested worktrees innermost first (2026-12-24 08:54). (b) Apply the same steps to GitHub repositories, which the hourly cleanup does not cover (it runs for Forgejo repositories only) | Already granted to the supervisor: the owner's 2026-12-23 approval of the hourly cleanup, steps 1 to 4 | 23 worktrees removed after one question on 2026-12-23 |
| **G6** | GRANT-NEEDED, narrowed | (a) Move the hourly cleanup's step 4 into the engine: delete remote branches as the bot when they are head of a merged PR at the same tip, or have no commit the default branch lacks, are older than 24 h, are not `backlog-next` and are not in a live worktree, after writing a restore record. (b) On GitHub, delete the head branch after merge where `delete_branch_on_merge` is off | Already granted to the supervisor, Forgejo only (step 4, 2026-12-23). Forgejo repositories also delete on merge by repository setting | 75 merged branches deleted by hand in one review (2026-12-23) |
| **G7** | GRANT-NEEDED, narrowed | Retarget a stacked child PR to its parent's base after the parent merged, when the forge did not | The hourly cleanup step 6 already retargets for collapsed stacks deeper than 5. A normal bottom-up landing is covered only in spirit by the 2026-12-20 approval | Child PRs retargeted by hand during the 2026-12-20 stack landing |
| **G8** | Decided; engine needs G1 | Mark an open PR as manually merged when its head is already an ancestor of its base. The engine only marks PRs where manual merge is already allowed, and leaves the repository setting to the supervisor | Owner decision 2026-12-23 18:39: leftover stack PRs whose heads are in the trunk are marked "manually merged". Open point: whether the decision also covers a non-stack PR whose head is in its base | 135 PRs marked by hand on 2026-12-23 |
| **G9** | GRANT-NEEDED | Re-run a failed CI job once on the same head before dispatching a fix | Not covered by any rule. Low risk, but it spends runner time | |
| **G10** | ALREADY GRANTED; engine needs G1 and G3(b) | Merge a licence-only or docs-only PR with no CI on a clean three-provider review, as the owner. Code and scripts still need green CI | Owner decision 2026-12-23 17:24. Docs-only is decided mechanically by `prLifecycleNoCiDocsPatterns` | 5 no-CI PRs held on 2026-12-23; 3 licence PRs merged under it the same minute |
| **G11** | SUPERSEDED | (was: raise the review diff cap once per PR) | The cap was raised permanently to 1 MB (`prReviewMaxDiffKb` = 1024) on 2026-12-23 at 22:38. The `diff-too-large` gate stays only for diffs over the configured cap | |
| **G12** | GRANT-NEEDED (optional) | Open the draft PR for registered work (`open-pr` dispatch, or the engine with a body built from the commits), within the PR cap and stack depth | Agents open PRs today. The engine opening them is a new actor | None measured: the one count of pushed branches with no PR was overstated (each had a PR) |

Granted on 2026-12-24. The design relies on these as they are and does not widen them:

| # | Grant (owner, ask-question answers) | Where the engine uses it |
|---|---|---|
| **N1** | 08:51. An agent may close an open PR when applying it to its base gives a tree identical to the base, with a comment naming the commit that carries the change. The branch is kept. Partial overlaps go to the owner | The "close a verified no-op PR" action (§4.1, §9.4) and the `partial-overlap` gate. Done by the engine only with G1 |
| **N2** | 08:45. Rotate a credential known to be exposed without asking, only via a PR that passes CI and the three-provider review, then the normal deploy, and report afterwards. Admin, root and backup credentials, and anything with no PR path, still go to the owner | None beyond running the rotation PR through the ordinary lifecycle. The engine does not deploy, and `secrets-in-diff` stays an urgent gate |
| **N3** | 08:52. Restart a stalled stateless service once per incident, after a read-only diagnosis, and report it. The owner's listed infrastructure and any second restart still go to the owner | None directly. The engine reports a stalled CI runner or reviewer service to the supervisor (§12), which may apply N3 |

Not proposed, because the evidence points the other way:

- declining a reviewer's High finding and merging (the owner chose "fix" in 4 of 5 cases);
- changing branch protection, whitelists or repository settings;
- closing PRs other than verified duplicates (N1);
- force-pushing.

---

## 16. Code layout and constraints

The proposed modules follow the flat `src/` layout:

| File | Contents | Constraint |
|---|---|---|
| `src/pr-lifecycle.ts` | Types, `decide()`, settings parsing | Pure. No I/O |
| `src/pr-lifecycle-store.ts` | Records, journal, heartbeat, `engine.lock`, rebuild | Uses `withFlock`, atomic writes, rename retries on Windows |
| `src/pr-lifecycle-forge.ts` | Fact collection and actions for Forgejo (reusing `createForgeClient`, `fetchCiStatus`, `failingCiReport`, `runCommitSha`) and for GitHub | The token never leaves the module and is never logged |
| `src/pr-lifecycle-dispatch.ts` | Briefs, `worker-start`, receipts, caps | Uses `launch.ts` for the agent and model |
| `src/pr-lifecycle-gates.ts` | Gate IDs, ledger raise and read, ask-policy hooks | Depends on `ask-policy.ts` once `feat/fewer-questions` lands |
| `src/pr-lifecycle-cli.ts` | `mentat-pr-lifecycle register` | Run by Node directly, so the same rule as `pr-review*.ts` applies: erasable TypeScript, `.ts`-suffixed relative imports, `node:` built-ins only, and imports only of other files that follow the same rule |
| `src/worker.ts` | Loop wiring (§6.1), RPCs, snapshot field | |
| `src/protocol.ts` | `PrLifecycleView` in `SupervisorSnapshot` | |
| `panel/` | A PRs view: states, holds, gates, alarms, the journal tail | Every dynamic string through `esc()`; no `window.confirm` |

The repository conventions apply throughout:

- cross-platform: no POSIX-only spawns, per-OS paths;
- portability: no user names, home paths, host names, workspace IDs or organisation names in
  code or defaults (repository lists are settings);
- `--limit 2000` on `terminal list` and `worktree list`;
- every UI-facing error goes through `createErrorLogger` and `reportError`;
- releases follow AGENTS.md.

Open questions for the owner, to be batched in the digest rather than asked now:

1. Should the engine run with the supervisor clock off? This design says yes.
2. Should observe mode be the default for every new repository, or only for the first
   rollout?
3. Should G3(b) be granted at all, or should owner-identity merges stay with supervisor
   sessions while the engine handles bot-identity merges only?
