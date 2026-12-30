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
| 8 | The Run's coordinator | The **supervisor session** (`findSupervisor`). Mentat passes its handle as `--from` on every orchestration call, so it is the coordinator of every Run Mentat creates. |
| 9 | Dispatches of one goal | **Any number**, ordered with `--deps` between their tasks, no per-goal cap; the overall and per-repository caps of section 6 still apply. **Under review:** the first design review showed that `--deps` cannot carry an order across PRs (section 6, open question 4). Until the owner confirms the change, the dispatcher creates no cross-task `--deps`. |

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
| `worker-stop`, `worker-abandon`, `worker-release` | Fail-closed cleanup after a timeout (section 5 step 7) | dispatcher |
| `deny` | Refuse a permission prompt with a reason | not used in this version |

Constraints that hold for every call: the plugin host has no orchestration API, so each is a CLI call made
outside every lock (`src/supervisor-state.ts` rule); there are no events, so Mentat reads on its wakes and
driver passes; cross-machine work needs a paired Orca server, never a plain SSH host; flags and statuses
are version-matched, so an unknown shape fails closed (no dispatch).

What Orca says a Run is (its orchestration guide and `run-create --help`): a namespace and a home inbox that
never schedules or places workers. A later `run-create` keeps the earlier Runs, and a command without
`--run` uses the newest one. A Run has one bound coordinator: `run-create` binds the caller and `run-use`
binds the named Run and unbinds the caller from every other, so the dispatcher never calls `run-use`. Only
the coordinating chat can send a follow-up to a finished worker of the Run; any other chat is refused with
`consumer_fenced`.

**Which flags each call takes** (checked against `--help` on 2026-12-30). The runner holds this as a table
and refuses a call it does not list or builds a listed one wrongly:

| Group | Calls | Rule |
|---|---|---|
| Scoped by `--run <id>` | `task-create`, `task-list`, `task-update`, `worker-start`, `send`, `worker-list` | Always pass `--run <id>` (without it Orca uses the newest Run or the caller's binding) |
| Named by their own id | `run-show --id`, `request-show --request`, `worker-show` / `worker-stop` / `worker-release` / `worker-abandon --dispatch`, `gate-create --task` | No `--run`; the id names the object |
| Creates a Run | `run-create --objective` | No `--run`; serialized per goal (section 5) |
| Every call | all of the above | `--from <supervisor handle>` (decision 8) |

Whether Orca refuses a call of the second group from a handle that is not the Run's coordinator is not
verified (open question 1).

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
- Orca assigns request ids (the CLI's `--full` output carries one). `--retry-request` takes an id that Orca
  reported with an error. No flag lets the caller choose a request id.

## 4. Naming and the join to Mentat's records

- **Goal**: the ticket or backlog goal a dispatch serves. Its key is the ticket's id in the tracker that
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
- **Run**: one per goal, objective `Mentat <goal key> <goal title>`, id stored in `orca.storage`
  (`orchestration.runs`, keyed by the goal key). A Run is never found by objective text alone.
  - A stored id is replaced only when `run-show --id` answers that the Run does not exist. Any other error
    (timeout, runtime unavailable, `no_active_sender_terminal`) is a pass with no dispatch, never a new Run.
    A replacement waits until the owner has been told once and that notice is recorded; the dispatch is held
    until the next pass.
  - Creating a Run holds a per-goal lock for the whole create-and-store, so two passes cannot both create
    one. The CLI call itself is outside every lock (section 3), so the intent (section 5 step 2) records that
    a create is in flight before the call.
  - After a lost `run-create` response (no id stored), the next pass **adopts** a Run only when exactly one
    Run satisfies all of: objective equals ours, `coordinator_handle` is the supervisor's, `created_at` is
    not before the intent's `startedAt`. Zero candidates: create again. More than one: alarm, no dispatch.
  - Several PRs of one goal share its Run; the Run is never closed (decision 6).
- **Task**: title `Mentat <kind> <repo>#<n> @<head8>` (the lifecycle engine's `--task-title` form, with
  the `PRL` prefix replaced). Its spec file is the brief of section 4.2 and carries the step key below on
  its first line, beside the work key.
- **Work key**: every task carries the driver's work key `${host}:${worktreePath}#${branch}` in its spec's
  first line and in Mentat's own dispatch record. That key is the one join: the driver's record, the task
  store of `feat/mentat-tasks` (`workKeyOf`), the lifecycle record and the Orca task are all found by it.
  A task whose key has no driver record is shown as having no live session.
- **Step key**: `prl:<recordKey>:<kind>:<head12>:<attempt>:<step>` with `<step>` one of `run`, `task`,
  `start`. It is Mentat's own idempotency key, stored in the intent and written into the task spec; it is
  **not** an Orca request id, because Orca assigns those (section 3) and the CLI offers no way to choose
  one. `docs/pr-lifecycle-engine.md` §6.4 says the key is passed as Orca's request id: that needs the same
  correction (open question 5).

## 5. The dispatch, in order

1. Decide (pure, no CLI): a trigger state in the lifecycle record, a known and unconflicted goal for its work
   key (section 4), the caps in section 6 and the pauses allow a dispatch. The decision names goal, kind,
   head, step keys and attempt.
2. **Reserve.** Under one dispatch-wide lock (a Node lock file, like the clock and ledger locks, held only for
   this step, no CLI call inside): count every dispatch record in state `reserved` or `running`, overall and
   for the repository, against the caps; if they allow it, write the reservation. Then, under the record
   lock, write the intent `{ goal, kind, head, stepKeys, steps: { run, task, start }, startedAt, attempts }`
   and set the record's `dispatch`. Both locks are released before any CLI call. A reservation holds its cap
   slot and its worktree until it ends (step 6 or 7), and is reconciled at start-up from Mentat's own
   records.
3. **Recheck, then act, one step at a time.** Immediately before each outward call re-read the pause, the
   hold (`holdFact`), the record's head and the supervisor handle; any change ends the dispatch without
   the call and releases the reservation. Each step stores what it returned (the Run id, the task id, the
   dispatch id and any request id) in `steps` before the next begins:
   1. Run: use the stored Run id, or adopt, or `run-create` (section 4).
   2. Task: write the brief file; `task-create --run <id>` with the step key in the spec.
   3. Start: `worker-start --task <task_id> --run <id> --worktree <selector> ...` with the launch selection
      (decision 5), or, when `prLifecycleReuseOwner` is on and the owner session is live, idle and the
      Run's coordinator is the sender (section 3), `send --run <id>` of the brief to it. The reuse path
      passes every guard of section 6 first.
4. **A lost response** is settled by reading, never by repeating a mutation:
   - Orca reported a request id with an error: `request-show --request <id>`; `completed` adopts the
     receipt, `pending` with no live original replays with `--retry-request`, `absent` waits one pass.
   - No id is known (the usual case): read `task-list --run` for a task whose spec carries the step key, and
     `dispatch-show --task <task_id>` for a dispatch that started after the intent. Exactly one match is
     adopted. None: repeat the step only if the head has not moved. More than one: alarm, no dispatch.
   - Every step is tested for an interruption after its mutation (section 9).
5. **Failure of a step** (a `worker-start` that returns a `failedStage`, or any step that errors for good):
   the intent becomes terminal `failed` with the `failedStage` recorded, so it is never rerun and its cap slot
   is released; a task already created is set `failed` with `task-update` (a pending action when it cannot
   be sent now). Orca's circuit breaker applies: after three failed starts in one `--retry-of` chain the Task
   fails, and Mentat does not route around it with a new Run or Task.
6. **Watch the forge, not the worker.** The result of a dispatch is read per kind from the facts of the
   lifecycle engine (`docs/pr-lifecycle-engine.md` §4.2): for `fix-ci`, `fix-review`, `resolve-conflict`,
   `resume-testing` and `resume-<phase>` a head that descends from the old one; for `open-pr` the pull
   request exists on the forge. A head that is not a descendant holds `history-rewritten` and alarms; the
   reservation stays, nothing is stopped by this rule alone. A result read from the forge **does not end the
   reservation**: it ends when `worker-show` says the worker has settled. Until then the worktree and the cap
   slot stay reserved, so no second worker starts there, and the lifecycle state on the new head is
   re-evaluated as usual. A head that moved while no worker of ours touched the branch (someone else pushed)
   is the same case: it is a new head for the lifecycle engine to judge, and the dispatch is not marked
   completed on it. When the worker has settled with a result, `task-update --status completed --result
   <head>`; settled with no result, `--status failed`.
7. **Timeout** (`prLifecycleDispatchTimeoutMinutes`, default 90) without a result: first `worker-stop
   --dispatch <id>` on the attempt. Only a confirmed stop (exit 0, not `stop_unknown`) lets the one retry
   start (`worker-start --task <task_id> --retry-of <dispatch_id> ...`, a new attempt number, a new
   reservation step). On `stop_unknown`: keep the reservation, make no retry, read `worker-show` on later
   passes, alarm and raise the gate `dispatch-failed`. After the retry also times out: `worker-stop`, then
   `task-update --status failed --result cancelled`, an alarm and the gate. Resolving the gate with "retry"
   reopens the same Task (`task-update --status ready`) for one fresh series; with "leave" the record stays
   held (`dispatch-failed`). The reuse path has no Mentat-started worker: its timeout only alarms and raises
   the gate, and never stops or retries the owner's session.
8. **Pending actions.** An Orca call that cannot be made because there is no supervisor handle (a
   `worker-stop`, a `task-update`, a `gate-create`) is stored with the dispatch record and made on a later
   pass once `findSupervisor` resolves. Mentat's own state, caps and alarms never wait for it.

Task status written in these steps is a display for the owner in Orca's own task view. Mentat never reads it
back to decide anything.

## 6. Caps and guards (before every `worker-start` and every `send`)

- Running dispatches overall: `prLifecycleMaxDispatches`, default 1. Per repository:
  `prLifecycleMaxDispatchesPerRepo`, default 1. The count is of dispatch records in state `reserved` or
  `running`, read from Mentat's own records under the dispatch-wide lock of section 5 step 2, never from
  `worker-list`, so two records becoming eligible together cannot both take the last slot.
- No cap per goal (decision 9), and **no cross-task `--deps`** until the owner confirms otherwise. A lifecycle
  record has at most one dispatch at a time (its `dispatch` field), so two dispatches never edit one work key's
  worktree together. Orca unblocks a dependent only when its dependency **succeeds**, so a `--deps` on a task
  that later fails or is cancelled would strand the dependent for good, and a task created while its
  dependency is open cannot start; neither can be repaired from Mentat's side.
- The machine's load limit and the owner's heavy-build rule, as in the lifecycle engine.
- The global pause and per-project pauses stop new dispatches; observe mode and `driverActProjects` apply
  (`isObserved`). A session of the supervisor, a question session or a briefing session is never a target.
- A hold on the session or work (`holdFact`) stops a dispatch. A pass that does not know who is held
  dispatches nothing.
- A worktree with a reserved or running dispatch, or with a live worker of ours, gets no second one.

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
  call built without `--run` is refused, a call not in the table is refused.
- The whole first dispatch for a goal with no stored Run: `run-create`, store, `task-create`, `worker-start`.
- A fake Orca for the runner, in `src/fixtures/driver-fakes.ts` style: an interruption after each successful
  mutation (Run, task, start) with the response lost, each adopted or repeated as section 5 step 4 says;
  `request-show` answering each of `completed`, `pending` and `absent`; a stored Run id that no longer exists
  against a transient error; an unknown response shape (must dispatch nothing); `worker-start` failing with
  a `failedStage` (must not rerun, must release the slot).
- Two lifecycle records dispatching at once against a cap of 1: exactly one reserves.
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
- The task store branch is unmerged and its agent-tool behaviour is unverified (`docs/tasks.md` there).
  This design depends on it through `workKeyOf` and, by decision 7, through a new owner-set `goal` field.
  Until that branch lands with the field, no dispatch can name a goal.
- The supervisor session is every Run's coordinator (decision 8). When it is restarted or replaced, finished
  workers of the earlier Runs refuse follow-ups (`consumer_fenced`), and it is not known whether Orca also
  fences `task-update`, `worker-start`, `worker-stop` or `gate-create` from another handle. If it does,
  every existing Run is stuck until rebound. The way back, `run-use`, binds the named Run and unbinds the
  caller from every other, so it would give up the other Runs. Unverified (open question 1); the
  dispatcher starts a new worker in place of a refused follow-up and rebinds nothing.
- Orca's own guidance does not authorize an autonomous stop on silence alone. Mentat's stop is a code
  decision on a timeout the owner configured and on the lifecycle engine's facts, and it is followed only
  by what a confirmed stop allows (section 5 step 7).

## 11. Questions

Answered by the owner on 2026-12-30 and written into section 2: who may dispatch (decision 4), the Run's
scope and lifetime (decisions 1 and 6), the worker's agent and model (decision 5), the goal link (decision
7), the coordinator (decision 8) and dispatches per goal (decision 9, now under review).

Open, because the answers need a choice or a check the owner has not asked for:

1. **Fencing and rebinding.** Which calls Orca refuses from a handle that is not the Run's coordinator
   (`task-update`, `worker-start`, `worker-stop`, `gate-create`), and whether `run-use` after a supervisor
   restart unbinds the other Runs, or `--takeover-legacy` moves one Run alone. Needs a test with two
   throwaway Runs, which cannot be removed afterwards, so ask first.
2. **Who sets the goal.** How the owner sets a task's `goal` (a panel field, the `tasks` skill, or the CLI)
   through a path the agent tool cannot use, and whether work with no goal waits for the owner or is shown
   as unlinked. Decided with the task store's own design on `feat/mentat-tasks`.
3. **The goal's key.** The tracker id format the `goal` field holds when the three trackers differ
   (OpenProject numbers, Jira keys, Linear identifiers), and whether the Run objective carries the title.
4. **Decision 9 and `--deps`.** The owner chose any number of dispatches per goal ordered with `--deps`.
   Orca unblocks a dependent only when its dependency succeeds, so a failed or cancelled task would strand
   the next one, and a task created behind an open one cannot start. Recommendation: keep "any number"
   (a record already has one dispatch at a time), drop the cross-task `--deps`, and order by Mentat's own
   records. The design follows that until the owner decides.
5. **Request ids.** `docs/pr-lifecycle-engine.md` §6.4 and the earlier text of this design assumed a
   deterministic key can be passed as Orca's request id. The CLI has no such flag. The lifecycle design needs
   the same correction as section 4 here (step keys plus adoption by reading).
