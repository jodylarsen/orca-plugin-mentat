# Mentat on Orca orchestration

Status: design, 2026-12-30. Nothing here is built. It records the owner's answers of 2026-12-30 and what
they need from the existing designs (`docs/pr-lifecycle-engine.md` section 4.2, `docs/session-driver.md`,
and the task store on `feat/mentat-tasks`, `docs/tasks.md` there).

## 1. Principle

Orca orchestration is the **execution layer**. Mentat's code decides whether, when, who and what next;
Orca runs the worker and keeps the Run and task records. Mentat does not become a second orchestration
layer: it adds no mail system, no scheduler of its own for workers, and no copy of Orca's state that it
treats as fact.

Facts stay where they are. The forge and git say whether work landed, the driver's record for a work key
says what a session is doing, and Mentat's ledger holds the owner's decisions. An Orca task's status, and a
worker's `worker_done`, are hints. Two things are read separately: whether the dispatch **produced its
result** (the fact it was sent to produce, section 5 step 6) and whether the **worker has settled** (read
from Orca's `worker-show`). A result does not free the cap slot or the worktree; a settled worker does.

## 2. Decisions of the owner (2026-12-30)

| # | Question | Answer |
|---|---|---|
| 1 | Run scope | Mentat creates its own **Run per goal** (a ticket or backlog goal, which may span several PRs) and a **task per dispatch** (`run-create`, `task-create`), not `worker-start` alone. First answered as a Run per project; changed the same day after reading Orca's guide on what a Run is. |
| 2 | Build order | The lifecycle engine's dispatch and the session driver are built **in parallel**. |
| 3 | Ownership | **One owner** for the Mentat task store and Orca dispatch, so the two are linked by design. |
| 4 | Who may dispatch | A **lifecycle record only**. The session driver may not hand the dispatcher a request of its own. Its rule never to launch or close a session (`docs/session-driver.md`, non-goals) is unchanged. |
| 5 | Worker agent and model | The **same launch selection** as the supervisor (`src/launch.ts`, `mentat-launch.json`). |
| 6 | Run lifetime | **No close.** Orca has no `run-close`; the only related command is `reset` (`--all`, `--tasks` or `--messages`), which Mentat does not use. A Run ends when its tasks settle and stays in Orca's list. |
| 7 | The goal link | A **goal field in the task store** of `feat/mentat-tasks`: typed, set by the owner, never taken from an agent's `metadata`. The link from a work key to its goal is read from there. The dispatcher therefore depends on that branch landing. |
| 8 | The Run's coordinator | The **supervisor session** (`findSupervisor`). Mentat passes its handle as `--from` on every call that takes it, so it is the coordinator of every Run Mentat creates. It is bound to one Run at a time (section 3, binding rule). |
| 9 | Dispatches of one goal | **Any number**, no per-goal cap; the overall and per-repository caps of section 6 still apply. **No cross-task `--deps`** (owner, 2026-12-30, replacing "ordered with `--deps`"): Orca unblocks a dependent only when its dependency succeeds, so a failed or cancelled task would strand the next one. Order comes from Mentat's own records (a lifecycle record has one dispatch at a time). |
| 10 | The goal's key | `<tracker>:<id>`, for example `openproject:1309`, `jira:ABC-12`, `linear:ENG-34`; set by the owner in the panel. Work with no goal is shown as unlinked and gets no Run (owner, 2026-12-30). The Run objective carries the key and the title. |
| 11 | Constants | `prLifecycleSettleMinutes` 15, `DISPATCH_ADOPT_SKEW_SECONDS` 5, `AMBIGUITY_WINDOW_MINUTES` = the dispatch timeout, and the `Mentat-Dispatch:` trailer in every brief: confirmed as proposed (owner, 2026-12-30). They still go into the lifecycle engine's settings table (`docs/pr-lifecycle-engine.md` §11). |

## 3. What Orca provides, and what Mentat does with it

| Orca call | Mentat use | Who calls it |
|---|---|---|
| `run-create` (`--objective`), `run-list`, `run-show --id` | One Run per goal, found again by a stored Run id (section 4) | dispatcher |
| `task-create`, `task-update`, `task-list` | One task per dispatch; status is a display | dispatcher |
| `worker-start` | Launch the worker that does the task, and a retry (`--retry-of`) | dispatcher |
| `request-show`, `--retry-request` | Settle a call whose error named a request id (section 4) | dispatcher |
| `dispatch-show`, `worker-show`, `worker-read`, `worker-list`, `task-list` | Read-only observation, including whether a worker has settled | collector (exists), dispatcher |
| `send`, `reply` | Nudges and answers: status never wakes anyone | driver, ask hand-out (exist); the dispatcher for the reuse path |
| `gate-create`, `gate-resolve`, `gate-list` | Owner decision points that block a task; the owner's click resolves | dispatcher creates, owner resolves |
| `worker-stop` | Stop a timed-out or unsettled worker, only under the confirmed-stop rule (section 5 step 7) | dispatcher |
| `worker-abandon`, `worker-release` | Not used: abandon fences without proving exit, and Orca closes finished workers itself | none |
| `deny` | Refuse a permission prompt with a reason | not used in this version |

Constraints that hold for every call: the plugin host has no orchestration API, so each is a CLI call made
outside every lock (`src/supervisor-state.ts` rule); there are no events, so Mentat reads on its wakes and
driver passes; cross-machine work needs a paired Orca server, never a plain SSH host; flags and statuses
are version-matched, so an unknown shape fails closed (no dispatch).

What Orca says a Run is (its orchestration guide and `run-create --help`): a namespace and a home inbox that
never schedules or places workers. A later `run-create` keeps the earlier Runs, and a command without
`--run` uses the newest one, or the caller's current one (not told apart, see the verified list). A Run has one bound coordinator: `run-create` binds the caller and `run-use`
binds the named Run and unbinds the caller from every other. **Binding rule (verified 2026-12-30 for `task-update`):** a
caller bound to Run A that mutates Run B is refused with `consumer_fenced` ("This caller is bound to Run A,
not Run B. Nothing changed"), and `--run` does not get round it. With one Run per goal and one coordinator,
the dispatcher therefore calls `run-use --id <goal's Run>` before every group of mutating calls on that Run
(`task-create`, `task-update`, `worker-start`, `worker-stop`, `send`, `reply`, `gate-create`,
`gate-resolve`), and holds a **binding lock** (a Node lock file whose holder is recorded with its process id and start time; it is taken over **only when
that process is gone, never because of its age**, since a group holds it across several CLI calls and may be
slow) from that `run-use` to the last mutating call of the group, so two goals' calls never
interleave. **`run-create` also rebinds the supervisor**, so it takes the same lock: it is exempt from the
`run-use` that precedes a group, the lock is held from `run-create` until the new Run's id is stored, and the
first group on the new Run then starts with its own `run-use` under the lock again. **Lock order:** the
binding lock is always taken first; while holding it a path may take the dispatch-wide lock briefly to read or
write Mentat's records; a path holding the dispatch-wide lock never waits for the binding lock (it releases the
dispatch-wide lock first, as step 2 already does before `run-create`). **A `consumer_fenced` answer** (to `run-use` itself after a supervisor restart, or to a mutation after its
`run-use`, because another session of the same handle rebound the supervisor) is a definite refusal: Orca says
"Nothing changed", so, unlike an uncertain outcome, it may be repeated on a later pass. By stage: a record
that has not created its Task keeps its reservation and waits; one that has created the Task or started the
worker keeps its record, its slot and its worktree and tries the next call on the next pass; a stop is never
counted as confirmed until `worker-stop` was answered, and a refused stop or settle is retried on a later
pass and shown to the owner with the reason; a refused follow-up `send` after a successful `run-use` starts a
new worker (section 10). After `FENCED_PASSES_BEFORE_GATE` passes in a row (proposed 3) the record raises the
`dispatch-failed` gate of the lifecycle engine (§8.1) and never starts a second Run or a second worker for the
same intent. Reads (`run-show`, `task-list`,
`run-list`, `gate-list`) need no binding (verified for `task-list` and `run-show`; `worker-list` and
`dispatch-show` are assumed, open question 1). Every `run-use` unbinds the supervisor from its other Runs and
raises the `consumer_generation` of the Run it unbinds; a worker's `ask` for such a Run has no bound
coordinator until the next `run-use` (open question 1). Only the coordinating chat can send a follow-up to a finished
worker of the Run; any other chat is refused with `consumer_fenced`.

**Which flags each call takes** (checked against `--help` on 2026-12-30). The runner holds this as a table
and refuses a call it does not list or builds a listed one wrongly:

| Group | Calls | Rule |
|---|---|---|
| Scoped by `--run <id>` | `task-create`, `task-list`, `task-update`, `worker-start`, `send`, `reply`, `worker-list` | Always pass `--run <id>` (without it Orca uses the newest Run or the caller's binding) |
| Named by their own id | `run-use --id`, `run-show --id` (add `--full` to read `coordinator_handle`, which is present only while that Run is the bound one), `request-show --request`, `dispatch-show --task`, `worker-show` / `worker-read` / `worker-stop --dispatch`, `gate-create --task`, `gate-resolve --id` | No `--run`; the id names the object |
| Lists | `run-list` (`--limit`, `--cursor`; no `--run`), `gate-list` (`--run` or `--task`) | As listed in `--help`; every list is read to its end through its cursor |
| Creates a Run | `run-create --objective` | No `--run`; serialized per goal (section 5) |
| Mutations and messages | `run-create`, `run-use`, `task-create`, `task-update`, `worker-start`, `worker-stop`, `send`, `reply`, `gate-create`, `gate-resolve` | `--from <supervisor handle>` (decision 8). `run-list` and `run-show` reject `--from` (verified); the runner passes it only to calls whose `--help` lists it |

Only `task-update` (first group) is verified to be refused from a handle bound to another Run. The mutating
calls of the second group (`worker-stop`, `gate-create`, `gate-resolve`) and the other first-group ones are
assumed to behave the same, and the first build checks each (open question 1).

Verified on the owner's Orca, 2026-12-30, with one throwaway Run (`run_3912a680e31f`, "Mentat design test",
left in the list because Orca cannot remove a Run):
- Every orchestration call needs a live terminal handle: without `--from` or `ORCA_TERMINAL_HANDLE` it fails
  with `no_active_sender_terminal`. The plugin worker has no terminal, so Mentat passes `--from` with the
  supervisor session's handle (decision 8). With no resolved supervisor, it makes no Orca call; Mentat's own
  state and alarms still update, and the calls it owes are kept as pending actions (section 5 step 8).
- `run-create` binds the calling terminal: `run-show --full` shows `coordinator_handle` and
  `consumer_generation`; the concise view shows neither.
- `task-create`, `task-list` and `task-update` accept `--run <id>`, and `task-update --status completed`
  settles a task.
- Two more throwaway Runs, `run_bdfdc180341d` (A) and `run_60de3ee525b6` (B), were created for the binding
  test. `run-current` answers the newest Run (B after creating A then B). `run-use --id A` made A current,
  left A's `coordinator_handle` the caller's and removed it from B (B's `consumer_generation` rose to 2).
  `task-update` on B from a caller bound to A failed with `consumer_fenced`; after `run-use --id B` it
  succeeded. `task-list --run B` and `run-show --id B` worked while the caller was bound to A. A
  `task-create` with no `--run` went to the caller's current Run, which was B and also the newest; which rule
  Orca applies when they differ (A current, B newest) is not tested, so the dispatcher always passes `--run`.
- Orca assigns request ids (the CLI's `--full` output carries one). `--retry-request` takes an id that Orca
  reported with an error. No flag lets the caller choose a request id.

## 4. Naming and the join to Mentat's records

- **Goal**: the ticket or backlog goal a dispatch serves. Its key is `<tracker>:<id>` (decision 10) for the ticket in the tracker that
  holds it (OpenProject, Jira or Linear, as `src/supervisor-state.ts` already indexes them). A dispatch with
  no goal is not made (section 5, step 1). No record holds the link from a work key to its goal today: the
  lifecycle record has no ticket field, the lifecycle engine accepts a ticket URL only as unchecked evidence
  (`docs/pr-lifecycle-engine.md` §3.2), and a task in the store of `feat/mentat-tasks` has only `workKey` and
  free-form `metadata` that an agent can write. Decision 7 adds a typed `goal` field to that store's `Task`
  (record schema and tests). It is read as a stored fact and never inferred by a model; `metadata` is never
  read for it. **The agent-facing MCP tool neither sets nor changes `goal`**: an agent could otherwise make
  unlinked work dispatchable or file it under another goal's Run. The owner sets it through an owner-only
  path (open question 2). A work key whose tasks carry different non-empty goals is dispatched under none:
  the conflict is shown and nothing is sent.
- **Run**: one per goal, objective `Mentat <goal key> <goal title> [<claim id>]`, id stored in `orca.storage`
  (`orchestration.runs`, keyed by the goal key). A Run is never found by objective text alone.
  - A stored id is replaced only when `run-show --id` answers that the Run does not exist. Any other error
    (timeout, runtime unavailable, `no_active_sender_terminal`) is a pass with no dispatch, never a new Run.
    A replacement waits until the owner has been told once and that notice is recorded; then the replacing
    record **swaps the stored id for a `creating` claim** under the dispatch-wide lock (section 5 step 2),
    so two records cannot both replace it.
  - Only one record creates a goal's Run. Under the dispatch-wide lock it writes the claim
    `runs[goal] = { status: "creating", id: <claim id>, by, startedAt }`, where the claim id is unique to this
    intent, releases the lock, and only then calls `run-create` with the claim id in the objective (the call
    is outside every lock, section 3). Another record of the goal that finds the claim waits (`run-creating`)
    with no reservation. The claim is replaced by the Run id when it is stored, and cleared, under the same
    lock, when the record aborts before the call (section 5 step 3) or `run-create` fails for good (step 5).
  - **A `run-create` of uncertain outcome is never repeated** (a Run cannot be removed, and Orca has no
    server-side uniqueness). The claim stays and the goal waits. Every pass reads: the Run is **adopted** only
    when exactly one Run has an objective that equals ours **including the claim id** and
    `coordinator_handle` is the supervisor's **or absent** (an unbound Run: the supervisor ran `run-use` on another
    Run since, section 3); a different non-empty handle means it is not ours and is not adopted; more than one
    match is an alarm. If none is found by the end of the
    ambiguity window (section 5 step 4), the owner is told through step 7: the gate when a task exists, and
    the pending-resolution entry of step 1 when none does, which carries the same single action, "release".
    "Release" is on the **goal's claim**, offered from any record of the goal, so a claim whose creating
    record is gone is not orphaned; it clears the claim and the next intent writes a new one with a new
    claim id. A Run that appears late for the released claim id is **never adopted** as the new one (adoption
    needs the new claim id). It is not searched for or reported: it stays in Orca, and the release dialog
    says so (step 7).
  - Several PRs of one goal share its Run; the Run is never closed (decision 6).
- **Task**: title `Mentat <kind> <repo>#<n> @<head8>` (the lifecycle engine's `--task-title` form, with
  the `PRL` prefix replaced). Its spec file is the brief of section 4.2 and carries the step key below on
  its first line, beside the work key and the **dispatch key**. The step key holds the intent's unique
  nonce, so a task of an earlier intent is never taken for this intent's.
- **Work key**: every task carries the driver's work key `${host}:${worktreePath}#${branch}` in its spec's
  first line and in Mentat's own dispatch record. That key is the one join: the driver's record, the task
  store of `feat/mentat-tasks` (`workKeyOf`), the lifecycle record and the Orca task are all found by it.
  A task whose key has no driver record is shown as having no live session.
- **Step key**: `prl:<recordKey>:<kind>:<head12>:<series>:<nonce>:<attempt>:<step>` with `<step>` one of `run`,
  `task`, `start`. It is Mentat's own idempotency key, stored in the intent and written into the task spec
  on its first line (the spec is written once, so it names the first attempt); it is **not** an Orca request
  id, because Orca assigns those (section 3) and the CLI offers no way to choose one.
  `docs/pr-lifecycle-engine.md` §6.4 says the key is passed as Orca's request id: that needs the same
  correction (to be corrected in a separate docs PR, section 11).
- **Dispatch key**: `prl:<recordKey>:<kind>:<head12>` with `head12` the head **when the Task was created**,
  without series, attempt or step. It is **frozen**: it is stored once, with the Task id, in the dispatch
  record, and it is the one value a worker writes in its commit trailer `Mentat-Dispatch:` (the brief is
  written once) and that attribution reads (section 5 step 6). Attribution matches trailers against that
  **stored string** and never rebuilds it from a later intent. A retry and the owner's "retry" (a new series
  on the same Task, section 5 step 7) reuse the brief, so the key must not change between them. What
  changes between series is the **scan baseline**: each intent records the head it started from
  (`startHead`), and attribution reads only the commits after it, so commits of an earlier series are
  never counted again and a later series starts from the current head.

## 5. The dispatch, in order

1. Decide (pure, no CLI): a trigger state in the lifecycle record, a known and unconflicted goal for its work
   key (section 4), the caps in section 6, the pauses and the attempt count allow a dispatch. The decision
   names goal, kind, head, step keys, the series and the attempt. **Three counters per record, kind, head and
   series**, all stored on the record and surviving a failed intent: **starts** (every `worker-start` or
   reuse `send` that was sent, in any intent and including the in-place retry of step 7, charged before it
   is sent) at most **two** (the first and one retry, the rule behind the engine's `dispatch-failed`,
   `docs/pr-lifecycle-engine.md` §8.1), **failed intents before any start** (a `run-create` or
   `task-create` that failed for good) at most **two**, and **aborts after a create** (an intent that a step-3
   guard stopped after its `run-create` or `task-create` had been sent, before a start) at most **two**, so a
   flapping guard cannot make a new Run or task every pass. **An intent that a step-3 guard aborted before
   it sent any mutating call, or before a `worker-start` or `send` was sent, counts for neither of the first
   two.** So a dispatch that fails fast, a `run-create` that keeps failing
   included, is not redispatched on the next pass. A timeout with no start left goes straight to step 7's
   exhausted path (stop, task `failed` with result `cancelled`, alarm, gate). At any of these limits the
   record is held `dispatch-failed` and the owner is told: with the gate when a task exists, with an alarm
   and a pending-resolution entry in Mentat's own state when none was created (`gate-create` needs a task).
   The owner's "retry" answer opens the **next series** (section 5 step 7): the count starts again at zero.
2. **Reserve.** Under one dispatch-wide lock (a Node lock file, like the clock and ledger locks, held only for
   this step, no CLI call inside): first check the goal's Run claim (section 4); a goal whose claim is
   `creating` by another record, or with a stored id that is being replaced, makes this record wait
   (`run-creating`) with **no reservation written**. Otherwise count every dispatch record that holds a slot
   (section 6), overall and for the repository, against the caps; if they allow it, write the reservation. This lock
   is never held while waiting for the binding lock of section 3, which is always taken first; every Orca
   mutation in steps 3 to 9 runs in a group under the binding lock, after `run-use` for the goal's Run
   (`run-create` only takes the lock).
   If the goal has no stored Run, or its stored Run is to be replaced (section 4), write the claim
   `runs[goal] = { status: "creating", id: <nonce>, by: <recordKey>, startedAt }` in the same step. The
   **nonce** is generated before the lock is taken, is the intent's unique id, and is the Run's claim id;
   it is persisted in both the claim and the intent before any call. Then, under the record
   lock, write the intent `{ goal, nonce, kind, head, startHead, series, stepKeys, steps: { run, task, start },
   startedAt, attempts }` and set the record's `dispatch`. The record also holds, beside the intent, the Task's
   `dispatchKey` (frozen at its creation, section 4) and the ids of the dispatches the Task has had
   (`dispatchIds`, across series; one home, not in the intent). Both locks are released before any CLI call.
   A reservation holds its cap slot and its worktree until it ends (step 9). At start-up, a reservation with
   no intent is released (no call can have been sent) and its claim cleared; every other one is reconciled
   from Mentat's own records.
3. **Act, one step at a time.** Immediately before each **new** mutating call, re-read the pause, the hold (`holdFact`), the record's head and the supervisor
   handle. Reads are never held back by this. A change ends the dispatch **before a new call**: the
   reservation is released, a created task is set `failed` (a pending action when it cannot be sent now),
   a created Run stays (it is the goal's), and a claim of ours is cleared under the dispatch-wide lock.
   A call whose outcome is uncertain is never repeated (step 4), so a guard has nothing to stop there: the
   reservation is kept as step 4 says. Each
   step stores what it returned (the Run id, the task id, the dispatch id, appended to `dispatchIds`, and any
   request id) in `steps` before the next begins:
   1. Run: use the stored Run id, or adopt, or `run-create` (section 4), then store the id and clear the claim.
   2. Task: write the brief file; `task-create --run <id>` with the step key in the spec.
   3. Start: `worker-start --task <task_id> --run <id> --worktree <selector> ...` with the launch selection
      (decision 5), or, when `prLifecycleReuseOwner` is on and the owner session is live, idle and the
      Run's coordinator is the sender (section 3), `send --run <id>` of the brief to it. The reuse path
      passes every guard of section 6 first. Before each attempt of the start the intent stores the
      attempt's own send time, and the dispatch ids already known.
   The brief tells the worker, as a fixed line, to put the trailer `Mentat-Dispatch: <dispatch key>` on every
   commit it pushes. The dispatch key is the one frozen at the Task's creation (section 4): the same for every
   attempt and every series of the Task, because the brief is written once.
4. **A lost or uncertain response is settled by reading, and a call that may have taken effect holds its
   reservation.** Once a mutating call has been sent, the reservation stays (and step 3's abort rule does not
   apply) until a read proves what happened. Reads are never blocked.
   - Orca reported a request id with an error: `request-show --request <id>`. `completed` adopts the
     receipt. **A `pending` request is never replayed** with `--retry-request`, for any call (a dead caller does
     not prove the call failed, and Orca does not promise exactly-once execution for a replay): it is read
     again on later passes and held like an unknown outcome below.
     `absent` is read again on the next pass, and a second `absent` falls through to the reads below.
     A terminal `failed` goes to step 5, which decides whether a worker may exist; it never releases the
     reservation by itself.
   - No id is known (the usual case): read `task-list --run` for a task whose spec carries the step key,
     `dispatch-show --task <task_id>` for the task's latest dispatch, and for a Run `run-list` then
     `run-show --id <id> --full` (section 4). A dispatch counts as the new one only when its id is not in
     `dispatchIds` and it started no earlier than **this attempt's** send time minus
     `DISPATCH_ADOPT_SKEW_SECONDS` (an allowance for timestamp resolution and clock skew between Mentat and Orca; the
     excluded ids keep an earlier attempt from matching; a retry's `retry_of` names the previous id where
     `--full` shows it). Exactly one match is adopted and its id stored; more than one: alarm,
     no dispatch.
   - **A `worker-start` or a `send` of unknown outcome is never repeated by Mentat.** The reservation is kept
     and the dispatch alarmed until a read finds the worker or the result, or the timeout (step 7) raises
     the gate. Repeating a start cannot be made safe: Orca has no server-side uniqueness (section 10), and a
     second worker in the worktree is the failure this design must not allow.
   - **No mutating call of unknown outcome is ever repeated**: not `run-create`, not `task-create`, not
     `worker-start`, not `send`. Orca has no server-side uniqueness (section 10), so a repeat can leave a
     second Run (never removable), a second task or a second worker in the worktree. A `pending` request is
     not replayed either. The reservation is kept, every pass reads, and
     the ambiguity window (`AMBIGUITY_WINDOW_MINUTES`, proposed to be the dispatch timeout of step 7) ends
     with the gate of step 7 offering only "release".
   - Every step is tested for an interruption after its mutation and for a late commit (section 9).
5. **Failure of a step** (a `worker-start` that returns a `failedStage`, a terminal `failed` request, or any
   step that errors for good): the intent becomes terminal `failed` with the `failedStage` recorded, so it
   is never rerun. A task already created is set `failed`, and a claim of ours is cleared. The dispatch id is
   taken from the error, or from `dispatch-show --task`; while a `worker-show` on it does not show the
   worker gone or settled, the record **keeps its slot** and the worker is handled as an unsettled one:
   it is stopped at once under step 7's stop rule, **with the reason `failed-start`**: a confirmed stop only
   frees the slot, with no retry from this intent, and no settle period (that one counts from a result). Orca's circuit breaker applies: after three
   failed starts in one `--retry-of` chain the Task fails, and Mentat does not route around it with a new
   Run or Task. The attempt counts of step 1 still apply.
6. **Watch the forge, then the worker.** The **result** of a dispatch is read per kind from the facts of the
   lifecycle engine (`docs/pr-lifecycle-engine.md` §4.2): for `fix-ci`, `fix-review`, `resolve-conflict`,
   `resume-testing` and `resume-<phase>` a head that descends from the old one **and whose new commits
   include one with this dispatch's `Mentat-Dispatch` trailer**, read from git and the forge; for `open-pr`
   the pull request exists on the forge. A descendant head with no such trailer (someone else pushed, or the
   worker left it out) is **unattributed**: the lifecycle engine re-evaluates it as a new head, the dispatch
   is not credited, and it counts as settled with no result when the worker settles. A head that is not a
   descendant holds `history-rewritten` and alarms; nothing is stopped by this rule alone. A result does not
   end the reservation. It ends when the worker has **settled**:
   - a started worker: `worker-show` says so;
   - the reuse path: **a result and the owner session read as idle**, or the session is gone, or the owner
     answers the gate "release". Idle alone never settles it (the session was idle when the brief was sent,
     and its state may not have changed yet), and an idle session with no result waits for step 7's timeout.
   A worker still not settled `prLifecycleSettleMinutes` (new setting, proposed default 15, owner to
   confirm) after its result is stopped under step 7's stop rule, **with the reason `settle`**; the reuse
   path alarms and raises the gate instead. When the worker has settled with a result,
   `task-update --status completed --result <head>`; settled with no result, `--status failed`.
7. **Timeout** (`prLifecycleDispatchTimeoutMinutes`, default 90) without a result: `worker-stop --dispatch
   <id>` on the attempt, with the reason `timeout`. The reason is stored before the call. **Every**
   `worker-stop` follows one rule: only a confirmed stop (exit 0, not `stop_unknown`) lets anything else
   happen, and after it the result is read again. Then:
   - reason `settle`, or a result found on the re-read: complete (step 6), no retry;
   - reason `failed-start`: release the reservation, no retry (step 5);
   - reason `timeout` with no result: the one retry starts **in the same reservation** (attempt + 1, moved
     in place under the dispatch-wide lock): `worker-start --task <task_id> --retry-of <dispatch_id> ...`;
   - on `stop_unknown`: keep the reservation, make no retry and no `task-update`, read `worker-show` on later
     passes, alarm and raise the gate `dispatch-failed`;
   - **no object can be found for a mutation of unknown outcome** (a `worker-start` or reuse `send` that no
     read shows, or a `run-create` or `task-create` that no read shows): there is nothing to stop. After a
     last read, skip `worker-stop`, alarm and raise the gate `dispatch-failed` (or, when no task exists, the
     pending-resolution entry of step 1) with the warning that a late object or worker may still appear.
     It offers **only "release"** ("retry" and "leave" wait for a worker to settle, which cannot be seen
     without an id). "Release" ends the reservation, clears the Run claim if there is one, sets the Task
     `failed` if one exists, and keeps the record held `dispatch-failed`. Mentat keeps **no list of released
     identifiers and scans for no late object** (each scan needs its own pruning and acknowledgement, and
     every version of it produced a new way to wedge the record); safety comes from the ids being unique,
     below. For a reuse `send` it stops nothing: the owner's own session is not ours to stop, so the panel
     names that session and asks the owner to confirm it is not running the released brief.
   - **After a release, no Task and no claim of the released attempt is reused.** The next series creates a
     **new Task** with a fresh brief, a new nonce and a new dispatch key, so `dispatch-show --task <new id>`
     can only ever show the new Task's dispatches: a late worker of the released attempt is on the old Task
     and cannot be taken for the new one's. (Only when every dispatch of a Task is known and settled is the
     same Task reopened, as in "retry" below.)
   - **Clearing the hold.** The owner clears it in the panel; the panel states that **a late worker, Run
     or task may still appear, that Mentat will not look for it, and that a second worker may result**, and
     clearing needs the owner's confirmation of that text
     and a read of the worktree that shows no worker of ours. Clearing opens the **next series** (counters at
     zero, a fresh reservation under step 2, a new Task as above). If a result is already on the forge, it is
     recorded and shown in the gate text.
   After the retry also times out: the same stop rule, then `task-update --status failed --result
   cancelled`, an alarm and the gate. Resolving the gate with "retry" is pending until `worker-show` shows
   the old worker settled; it then opens the **next series**: the same Task is reopened (`task-update
   --status ready`) and started **without `--retry-of`**, which is Orca's own way to start a fresh series
   (its recovery guide: the fresh series starts at zero and the broken one is kept), the attempt count of
   step 1 starts again, and the new series reserves again under step 2. "Leave" keeps the record held
   (`dispatch-failed`) and ends the reservation once the worker has settled. The reuse path has no
   Mentat-started worker: its timeout alarms and raises the gate, and never stops or retries the owner's
   session; the gate's "release" answer, a result with the session idle, or the session gone, ends its
   reservation.
8. **Pending Orca calls.** Two kinds, kept with the dispatch record and made on a later pass:
   - *Display and notice* (`task-update`, `gate-create`): any such call that is not confirmed, whether for
     want of a supervisor handle or because it timed out or the runtime was unavailable. Before resending,
     read the state first (`task-list`, `gate-list`) so a call that landed is not repeated and no second gate
     is made. Mentat's own state, caps and alarms never wait for these, **and a reservation ends without
     them** (step 9).
   - *Gating* (`worker-stop`): the reservation, the cap slot and the worktree stay held until the stop is
     confirmed (step 7). A timed-out worker while there is no supervisor handle holds its reservation until
     `findSupervisor` resolves again.
9. **Settled and released.** The reservation ends when one of these holds, and nothing else ends it: the
   worker has settled (the `task-update` is queued as a pending display call if it cannot be sent), a
   terminal `failed` intent with no worker left (step 5), the gate answered "leave" with the worker settled,
   the reuse path's end condition (step 6), a pre-call abort (step 3), or the owner's "release" of a mutation of unknown outcome (step 7). A confirmed `timeout` stop whose retry has not yet started does **not**
   end the reservation: the retry moves it in place (step 7). The dispatcher does not call
   `worker-release` or `worker-abandon` (Orca closes finished workers by itself; `worker-abandon` fences
   without proving exit, which this design never accepts).

Task status written in these steps is a display for the owner in Orca's own task view. Mentat never reads it
back to decide anything.

## 6. Caps and guards (before every `worker-start` and every `send`)

- Running dispatches overall: `prLifecycleMaxDispatches`, default 1. Per repository:
  `prLifecycleMaxDispatchesPerRepo`, default 1. The count is of dispatch records that **hold a slot**:
  `reserved`, `running`, or terminal `failed` with a worker not yet shown gone or settled (section 5 step 5),
  and one that waits only on a pending display call does not (step 9). It is read from Mentat's own records under the dispatch-wide lock of section 5 step 2, never from
  `worker-list`, so two records becoming eligible together cannot both take the last slot.
- No cap per goal and **no cross-task `--deps`** (decision 9). A lifecycle
  record has at most one dispatch at a time (its `dispatch` field), so two dispatches never edit one work key's
  worktree together. Orca unblocks a dependent only when its dependency **succeeds**, so a `--deps` on a task
  that later fails or is cancelled would strand the dependent for good, and a task created while its
  dependency is open cannot start; neither can be repaired from Mentat's side.
- The machine's load limit and the owner's heavy-build rule, as in the lifecycle engine.
- The global pause and per-project pauses stop new dispatches; observe mode and `driverActProjects` apply
  (`isObserved`). A session of the supervisor, a question session or a briefing session is never a target.
- A hold on the session or work (`holdFact`) stops a dispatch. A pass that does not know who is held
  dispatches nothing.
- A worktree with a dispatch that holds a slot, or with a live worker of ours, gets no second one.

## 7. One place that launches

Both tracks decide; one module launches. `src/orchestration-dispatch.ts` (new, pure decisions plus an
injected CLI runner like `src/ask-handoff.ts` and `runAskHandoff`) owns Run lookup, `task-create`,
`worker-start`, the reuse `send`, recovery, cleanup and the caps. Its interface accepts **lifecycle
records only**: the lifecycle engine passes it a dispatch request (record, kind, head, brief, step keys).
By decision 4 the session driver passes it nothing, and its recorded non-goal never to launch or close a
session is unchanged; the driver reads the outcome as a fact on a later pass. Letting the driver ask would
need a separate answer and a change to `AGENTS.md` and `docs/session-driver.md`.

The lifecycle engine and the driver track share only the dispatch records this module writes (the caps and
the reservations are counted from them), so they can be built at the same time without both implementing
dispatch, caps or step keys.

## 8. LLM steps

None. The brief a worker receives is a fixed template that quotes data (failing check output, reviewer
answer files, the rules of section 4.2 of the lifecycle engine). The worker is an agent because it must
write code; that is the work, not a Mentat decision. Code validates the outcome by reading the forge.

## 9. Tests

- The pure decision (caps, pauses, holds, step keys, naming, a work key with no goal or with conflicting
  goals) in `src/orchestration-dispatch.test.ts` over a table of states.
- The runner's flag table (section 3): each listed call is built with the flags of its group, a Run-scoped
  call built without `--run` is refused, a call not in the table is refused, and every call the dispatcher
  module makes (a test over its call sites) is in the table.
- The binding rule (section 3): every mutating call except `run-create` is preceded by `run-use` for its goal's
  Run under the binding lock; two goals' groups never interleave; a `consumer_fenced` answer is handled by stage as in section 3 (reservation, Task and slot kept, the call
  retried on a later pass, a stop never counted as confirmed, the gate after `FENCED_PASSES_BEFORE_GATE`
  passes, never a second Run), for `run-use` itself and for a mutation after it, while a refused follow-up
  `send` after a successful `run-use` starts a new worker (section 10); an absent `coordinator_handle` on an
  unbound Run is read as ours; a slow live holder of the binding lock is never taken over;
  `run-create` takes the binding lock, and a test races it against another goal's group; the lock order
  (binding first, never the reverse) is tested; reads are made without `run-use`; `run-list` and `run-show` are
  built without `--from`.
- The whole first dispatch for a goal with no stored Run: `run-create` under the binding lock, store, release; then `run-use`, `task-create`, `worker-start` under it.
- A fake Orca for the runner, in `src/fixtures/driver-fakes.ts` style: an interruption after each successful
  mutation (Run, task, start) with the response lost, each adopted by reading, never repeated (section 5 step 4);
  `request-show` answering each of `completed`, `pending` and `absent`; a stored Run id that no longer exists
  against a transient error; an unknown response shape (must dispatch nothing); `worker-start` failing with
  a `failedStage` (must not rerun, must release the slot).
- Two lifecycle records dispatching at once against a cap of 1: exactly one reserves. Two records of one goal
  with no stored Run and caps above 1: one creates, the other waits (`run-creating`).
- A delayed commit: a mutation that lands after the ambiguity window, and after the owner's "release", is
  never adopted as a newer intent's (its claim id or step-key nonce differs) and raises nothing.
- A pause or head change between `task-create` and `worker-start`: the task is settled `failed`.
- Attribution: an unrelated descendant push followed by the worker settling with nothing pushed is no result;
  a commit with the `Mentat-Dispatch` trailer is, on the first attempt and on the retry (same dispatch key).
  A worker that hangs after its result is stopped after the settle period and completed, never retried.
- A lost `worker-start` or `send` is never repeated; a delayed original that commits after the wait leaves
  one worker, held. A terminal `failed` request keeps the slot until `worker-show` shows no worker.
- Retry recovery: attempt 1's dispatch id is never adopted as attempt 2, with the retry visible or not.
- A Run claim: cleared on a pre-call abort and on a failed create; a stale claim is recovered by any record
  by the one rule; a replaced Run is swapped for a claim under the lock; a waiting record writes no
  reservation, and start-up releases a reservation with no intent.
- The owner's "retry" opens a new series (count reset, a fresh reservation, no `--retry-of`, the same brief and
  dispatch key); a worker of the new series is credited for its commits after the new starting head, and
  an earlier series' dispatch ids are never adopted.
- A pending `worker-start` or `send` request is never replayed; a start with no discoverable dispatch id
  ends only by the owner's "release"; a dispatch that appears on the released Task later is not adopted.
- A `run-create` or `task-create` that fails for good on every pass is bounded by the failed-intents-before-start
  counter with zero starts, and ends in an alarm and a pending-resolution entry. A first intent that fails
  and a second whose worker times out leave exactly one start for the retry, then step 7's exhausted path.
  An intent aborted by a guard before any mutating call consumes neither counter; a guard that flaps after
  each `task-create` is bounded by the aborts-after-a-create counter.
- An uncertain `run-create`, `task-create`, `worker-start` or `send` is never repeated, whatever the guards
  say: the reservation is held, every pass reads, and the window ends in the gate that offers only "release".
- A late Run for an old claim id is never adopted by a newer claim. The release gate and the
  pending-resolution entry (no task yet) both offer "release"; the claim's release is offered from any
  record of the goal, so a claim whose record is gone is released.
- After a "release" of an uncertain `worker-start` the next series uses a **new Task**: a late dispatch on the
  released Task is never adopted as the new Task's, whatever its start time (`dispatch-show --task` is read on
  the new Task only), and Mentat reads for it nowhere.
- A release of an uncertain reuse `send` stops nothing and its worktree read ignores the owner's session.
- Clearing a held record after "release" needs the owner's confirmation and a worktree read with no worker.
- The owner's "retry" after the branch head moved: the trailer is matched against the stored dispatch key,
  the commit range starts at the new `startHead`.
- Dispatch adoption tolerates `DISPATCH_ADOPT_SKEW_SECONDS` of skew and still excludes known ids.
- A failed start that left a worker is stopped with reason `failed-start`, with no retry.
- A dispatch that fails before a task exists has an alarm and a pending-resolution entry, not a gate.
- A settled worker whose `task-update` is still pending frees its slot: a second dispatch can reserve.
- The reuse path: a result and an idle owner session end the reservation, idle alone does not (including
  an idle read right after the `send`); its timeout never stops the session.
- Attempts: a fast failure is not redispatched beyond two starts per record, kind and head.
- `stop_unknown` on the first stop and on the retry's stop: reservation kept, no retry, gate; a "retry"
  answer waits for the old worker to settle. A pending `worker-stop` keeps the slot.
- A gate or task update that timed out is read back (`gate-list`, `task-list`) before it is sent again.
- The timeout path: `worker-stop` confirmed then one retry; `stop_unknown` (no retry, slot kept, gate);
  the reuse path (no stop, no retry); a result on the forge while the worker is still running (slot kept).
- A restarted or replaced supervisor: calls pause, pending actions are kept and made later.
- No test starts a real worker or touches a real Orca.

## 10. Risks

- A Mentat dispatch record and an Orca task can disagree. Mentat's record wins; a disagreement is shown,
  never repaired from Orca's side.
- A Run created by Mentat is visible to the owner and to other agents. Nothing else is told to use it.
- Runs are never closed, so Orca's Run list grows by one per goal, and a Run lost to a lost response cannot
  be removed. Section 4's adoption rule is what limits duplicates. Whether `reset` is safe for one Run is
  untested, so Mentat does not use it.
- A call without `--run`, when its group needs it, lands in the newest Run, which may belong to another goal.
  The runner's flag table refuses to build one (tested).
- A goal with no recorded ticket gets no dispatch, so work started outside a ticket is not dispatched until
  the owner links it.
- Worker sprawl: the caps of section 6 are the only limit, so they are checked in code, under one lock, before
  every start and every send.
- Orca gives no server-side uniqueness for a mutation, so no mutation of uncertain outcome is repeated (a
  Run cannot be removed and a second worker would share the worktree). The price is that a lost response
  to `run-create`, `task-create`, `worker-start` or `send` holds its reservation until a read finds the
  object or the owner answers the gate with "release", and a late object after a release is neither used nor
  reported (the owner is told so at the release). Lost responses are expected to be rare.
- Attribution rests on a trailer the worker must write. A worker that forgets it gets no credit, so its
  dispatch counts as failed and the attempt limit applies: the safe direction, but it costs a retry. The
  brief's fixed line and the engine's commit format (`docs/pr-lifecycle-engine.md` §4.2) must agree.
- The task store branch is unmerged and its agent-tool behaviour is unverified (`docs/tasks.md` there).
  This design depends on it through `workKeyOf` and, by decision 7, through a new owner-set `goal` field.
  Until that branch lands with the field, no dispatch can name a goal.
- The supervisor session is every Run's coordinator (decision 8) but is bound to one Run at a time, so every
  mutating group starts with `run-use` under the binding lock (section 3) and each `run-use` unbinds the
  supervisor from its other Runs. Risks: a worker's `ask` for an unbound Run may wait or be lost; any other
  orchestration the supervisor does (the owner's own Runs, the driver's `orchestration send`) loses its
  binding whenever Mentat dispatches; and a restarted supervisor has a new handle, so every older Run is
  fenced until rebound. Unverified beyond `task-update` (open question 1). The dispatcher starts a new
  worker in place of a refused follow-up.
- Orca's own guidance does not authorize an autonomous stop on silence alone. Mentat's stop is a code
  decision on a timeout the owner configured and on the lifecycle engine's facts, and it is followed only
  by what a confirmed stop allows (section 5 step 7).

## 11. Questions

Answered by the owner on 2026-12-30 and written into section 2: who may dispatch (decision 4), the Run's
scope and lifetime (decisions 1 and 6), the worker's agent and model (decision 5), the goal link (decision
7), the coordinator (decision 8), dispatches per goal and no cross-task `--deps` (decision 9), the goal's
key and what happens to work with no goal (decision 10) and the constants and trailer (decision 11).

Still open:

1. **Binding and fencing.** The binding rule (section 3) is verified for `task-update` only. To check in the
   first build: that `worker-start`, `worker-stop`, `send`, `reply`, `task-create`, `gate-create` and `gate-resolve` are fenced the same way, and that `worker-list`,
   `dispatch-show`, `worker-show`, `worker-read`, `request-show`, `run-list` and `gate-list` are not; what
   a worker's `ask` does while its Run is unbound (is it queued until the next `run-use`, or lost); whether
   unbinding the supervisor from its other Runs breaks any other orchestration the supervisor does (the owner's
   own Runs and the driver's `orchestration send` use one handle); and whether a supervisor restart (new
   terminal handle) needs `run-use --takeover-legacy` for each Run. Not tested: a second caller handle, which
   would need a second live session.
2. **Who sets the goal.** The panel is the owner's choice (decision 10). Still to settle with the task store's
   design on `feat/mentat-tasks`: the exact field name, the owner-only handler, and its validation of the
   `<tracker>:<id>` form.

3. **`FENCED_PASSES_BEFORE_GATE`.** A new constant, proposed 3 (section 3); it needs the owner's confirmation and an
   entry in the lifecycle engine's settings table, like the constants of decision 11.

To correct elsewhere: `docs/pr-lifecycle-engine.md` §6.4 assumes a deterministic key can be passed as Orca's
request id; the CLI has no such flag. The owner chose a separate small docs PR for that correction.
