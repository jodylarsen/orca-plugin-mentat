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
worker's `worker_done`, are hints: a dispatch ends only when code reads the fact it was sent to produce
(for a CI fix, a new head that descends from the old one).

## 2. Decisions of the owner (2026-12-30)

| # | Question | Answer |
|---|---|---|
| 1 | Run scope | Mentat creates its own **Run per goal** (a ticket or backlog goal, which may span several PRs) and a **task per dispatch** (`run-create`, `task-create` with `--deps` and `--parent`), not `worker-start` alone. First answered as a Run per project; changed the same day after reading Orca's guide on what a Run is. |
| 2 | Build order | The lifecycle engine's dispatch and the session driver are built **in parallel**. |
| 3 | Ownership | **One owner** for the Mentat task store and Orca dispatch, so the two are linked by design. |
| 4 | Who may dispatch | A **lifecycle record only**. The session driver may not hand the dispatcher a request of its own. Its rule never to launch or close a session (`docs/session-driver.md`, non-goals) is unchanged. |
| 5 | Worker agent and model | The **same launch selection** as the supervisor (`src/launch.ts`, `mentat-launch.json`). |
| 6 | Run lifetime | **No close.** Orca has no `run-close`; the only related command is `reset` (`--all`, `--tasks` or `--messages`), which Mentat does not use. A Run ends when its tasks settle and stays in Orca's list. |
| 7 | The goal link | A **goal field in the task store** of `feat/mentat-tasks`: typed, set by the owner, never taken from an agent's `metadata`. The link from a work key to its goal is read from there. The dispatcher therefore depends on that branch landing. |
| 8 | The Run's coordinator | The **supervisor session** (`findSupervisor`). Mentat passes its handle as `--from` on every orchestration call, so it is the coordinator of every Run Mentat creates. |
| 9 | Dispatches of one goal | **Any number**, ordered with `--deps` between their tasks. There is no per-goal cap. The overall and per-repository caps of section 6 still apply (both default 1 today). |

## 3. What Orca provides, and what Mentat does with it

| Orca call | Mentat use | Who calls it |
|---|---|---|
| `run-create` (`--objective`), `run-list`, `run-show` | One Run per goal, found again by a stored Run id, never by objective text | dispatcher |
| `task-create` (`--run`, `--deps`, `--parent`, `--task-title`, `--spec-file`) | One task per dispatch, always with `--run` | dispatcher |
| `worker-start` | Launch the worker that does the task | dispatcher |
| `request-show`, `--retry-request` | Find out whether a call that may have been lost took effect | dispatcher |
| `dispatch-show`, `worker-show`, `worker-read`, `worker-list`, `task-list` | Read-only observation | collector (exists) |
| `send`, `reply` | Nudges and answers: status never wakes anyone | driver, ask hand-out (exist) |
| `gate-create`, `gate-resolve`, `gate-list` | Owner decision points that block a task; the owner's click resolves | dispatcher creates, owner resolves |
| `worker-stop`, `worker-abandon`, `worker-release` | Fail-closed cleanup after a timeout | dispatcher |
| `deny` | Refuse a permission prompt with a reason | not used in this version |

Constraints that hold for every call: the plugin host has no orchestration API, so each is a CLI call made
outside every lock (`src/supervisor-state.ts` rule); there are no events, so Mentat reads on its wakes and
driver passes; cross-machine work needs a paired Orca server, never a plain SSH host; flags and statuses
are version-matched, so an unknown shape fails closed (no dispatch).

What Orca says a Run is (its orchestration guide and `run-create --help`): a namespace and a home inbox that
never schedules or places workers. A later `run-create` keeps the earlier Runs, and a command without
`--run` uses the newest one, so **every call Mentat makes passes `--run <id>`**. A Run has one bound
coordinator: `run-create` binds the caller and `run-use` binds the named Run and unbinds the caller from every
other, so the dispatcher inspects with `run-show --id`, never `run-use`. Only the coordinating chat can send a
follow-up to a finished worker of the Run; any other chat is refused with `consumer_fenced`.

Verified on the owner's Orca, 2026-12-30, with one throwaway Run (`run_3912a680e31f`, "Mentat design test",
left in the list because Orca cannot remove a Run):
- Every orchestration call needs a live terminal handle: without `--from` or `ORCA_TERMINAL_HANDLE` it fails
  with `no_active_sender_terminal`. The plugin worker has no terminal, so Mentat always passes `--from` with
  the supervisor session's handle (decision 8). With no resolved supervisor, it makes no call.
- `run-create` binds the calling terminal: `run-show --full` shows `coordinator_handle` and
  `consumer_generation`; the concise view shows neither.
- `task-create`, `task-list` and `task-update` accept `--run <id>`, and `task-update --status completed`
  settles a task.

## 4. Naming and the join to Mentat's records

- **Goal**: the ticket or backlog goal a dispatch serves. Its key is the ticket's id in the tracker that
  holds it (OpenProject, Jira or Linear, as `src/supervisor-state.ts` already indexes them). A dispatch with
  no goal is not made (section 5, step 1). No record holds the link from a work key to its goal today: the
  lifecycle record has no ticket field, the lifecycle engine accepts a ticket URL only as unchecked evidence
  (`docs/pr-lifecycle-engine.md` §3.2), and a task in the store of `feat/mentat-tasks` has only `workKey` and
  free-form `metadata` that an agent can write. Decision 7 adds a typed `goal` field to that store's `Task`
  (record schema, MCP tool and tests), set by the owner. It is read as a stored fact and never inferred by a
  model; `metadata` is never read for it.
- **Run**: one per goal, objective `Mentat <goal key> <goal title>`, id stored in `orca.storage`
  (`orchestration.runs`, keyed by the goal key). A Run found by objective text alone is never trusted. A stored
  id that `run-show` cannot find is replaced only after the owner is told once. Several PRs of one goal share
  its Run; the Run is never closed (decision 6).
- **Task**: title `Mentat <kind> <repo>#<n> @<head8>` (the lifecycle engine's `--task-title` form, with
  the `PRL` prefix replaced). Its spec file is the brief of section 4.2.
- **Work key**: every task carries the driver's work key `${host}:${worktreePath}#${branch}` in its spec's
  first line and in Mentat's own dispatch record. That key is the one join: the driver's record, the task
  store of `feat/mentat-tasks` (`workKeyOf`), the lifecycle record and the Orca task are all found by it.
  A task whose key has no driver record is shown as having no live session.
- **Request key**: `prl:<recordKey>:<kind>:<head12>:<attempt>` (lifecycle engine, section 6.4), passed
  as Orca's request id so a retry replays instead of repeating.

## 5. The dispatch, in order

1. Decide (pure, no CLI): a trigger state in the lifecycle record, a known goal for its work key (section 4),
   the caps in section 6 and the pauses allow a dispatch. The decision names goal, kind, head, key and attempt.
2. Write the intent under the record lock: `{ kind, head, requestKey, startedAt, attempts }`.
3. Outside the lock: ensure the goal's Run (`run-show --id`, else `run-create --objective`), write the brief
   file, `task-create --run <id>` (every call with `--from <supervisor handle>`, decision 8), then `worker-start --task <task_id> --worktree <selector> ...` with the
   launch selection (decision 5), or `send` to a live idle owner session when `prLifecycleReuseOwner` is on.
   Reuse works only while the sending process is the Run's coordinator (section 3); a `consumer_fenced`
   refusal is not retried, and the dispatcher starts a new worker instead.
4. Record the returned request id and dispatch id. A lost response is settled by `request-show`:
   `completed` adopts the receipt, `pending` with no live original replays with `--retry-request`,
   `absent` waits one pass and starts a new attempt only if the head did not move.
5. Do not wait on the worker. Watch the forge. A descendant head ends the dispatch and `task-update`
   marks the Orca task `completed` with the head in `--result`. A head that is not a descendant holds
   `history-rewritten` and alarms. A dispatch that ends without a new head marks the task `failed`.
6. Timeout (`prLifecycleDispatchTimeoutMinutes`, default 90): one retry with `--retry-of`, then
   `worker-stop`, task `failed` with result `cancelled`, an alarm and the owner gate `dispatch-failed`.

Task status written in step 5 is a display for the owner in Orca's own task view. Mentat never reads it back
to decide anything.

## 6. Caps and guards (before every `worker-start`)

- Running dispatches overall: `prLifecycleMaxDispatches`, default 1. Per repository:
  `prLifecycleMaxDispatchesPerRepo`, default 1. The engine and the driver share one count, read from
  Mentat's own dispatch records, never from `worker-list`.
- No cap per goal (decision 9). Dispatches of one goal are ordered by `--deps` on their tasks: a task depends
  on the open task for the same goal that was created before it. Orca unblocks a dependent when its
  dependency succeeds even when the report lists problems, so the dispatcher starts nothing on the strength
  of a task's status; it reads the forge (section 5, step 5).
- The machine's load limit and the owner's heavy-build rule, as in the lifecycle engine.
- The global pause and per-project pauses stop new dispatches; observe mode and `driverActProjects` apply
  (`isObserved`). A session of the supervisor, a question session or a briefing session is never a target.
- A hold on the session or work (`holdFact`) stops a dispatch. A pass that does not know who is held
  dispatches nothing.

## 7. One place that launches

Both tracks decide; one module launches. `src/orchestration-dispatch.ts` (new, pure decisions plus an
injected CLI runner like `src/ask-handoff.ts` and `runAskHandoff`) owns Run lookup, `task-create`,
`worker-start`, `request-show`, cleanup and the caps. The lifecycle engine passes it a dispatch request
(kind, head, brief, key). The session driver passes it a request only for the cases the owner lets it ask
for, and the driver itself still never launches, closes or interrupts a session: it hands the request over
and reads the result as a fact on a later pass. The owner decided (decision 4) that a dispatch starts only
from a lifecycle record, so the driver passes the dispatcher no request of its own, and its recorded
non-goal is unchanged. Letting the driver ask would need a separate answer and a change to `AGENTS.md`
and `docs/session-driver.md`.

The tracks share only this module's interface, so they can be built at the same time without both
implementing dispatch, caps or request keys.

## 8. LLM steps

None. The brief a worker receives is a fixed template that quotes data (failing check output, reviewer
answer files, the rules of section 4.2 of the lifecycle engine). The worker is an agent because it must
write code; that is the work, not a Mentat decision. Code validates the outcome by reading the forge.

## 9. Tests

- The pure decision (caps, pauses, holds, request keys, naming, a work key with no goal) in
  `src/orchestration-dispatch.test.ts` over a table of states.
- Every call the runner builds carries `--run <id>`, and a call built without one is refused.
- A fake Orca for the runner, in `src/fixtures/driver-fakes.ts` style: lost responses, `request-show`
  answering each of `completed`, `pending` and `absent`, a stored Run id that no longer exists, an unknown
  response shape (must dispatch nothing), and `worker-start` failing with a `failedStage` (must not rerun).
- No test starts a real worker or touches a real Orca.

## 10. Risks

- A Mentat dispatch record and an Orca task can disagree. Mentat's record wins; a disagreement is shown,
  never repaired from Orca's side.
- A Run created by Mentat is visible to the owner and to other agents. Nothing else is told to use it.
- Runs are never closed, so Orca's Run list grows by one per goal. Whether `reset` is safe for one Run is
  untested, so Mentat does not use it.
- A call without `--run` lands in the newest Run, which may belong to another goal. The dispatcher's runner
  refuses to build a call without `--run` (tested).
- A goal with no recorded ticket gets no dispatch, so work started outside a ticket is not dispatched until
  the owner links it.
- Worker sprawl: the caps of section 6 are the only limit, so they must be checked in code on every call.
- The task store branch is unmerged and its agent-tool behaviour is unverified (`docs/tasks.md` there).
  This design depends on it through `workKeyOf` and, by decision 7, through a new `goal` field. Until that
  branch lands with the field, no dispatch can name a goal.
- The supervisor session is every Run's coordinator (decision 8). When it is restarted or replaced, finished
  workers of the earlier Runs refuse follow-ups (`consumer_fenced`). The way back is `run-use`, which binds
  the named Run and unbinds the caller from every other, so it would give up the other Runs the supervisor
  coordinates. Unverified; the dispatcher starts a new worker instead and rebinds nothing.

## 11. Questions

Every question that stood open on 2026-12-30 is answered and written into section 2: who may dispatch
(decision 4), the Run's scope and lifetime (decisions 1 and 6), the worker's agent and model (decision 5),
the goal link (decision 7), the coordinator (decision 8) and dispatches per goal (decision 9).

Open, because the answers need a choice or a check the owner has not asked for:

1. **Rebinding a Run.** Whether `run-use` after a supervisor restart really unbinds the other Runs the
   supervisor coordinates, and whether `--takeover-legacy` or another way moves one Run's coordinator alone.
   Needs a test with two throwaway Runs, which cannot be removed afterwards, so ask first.
2. **Who sets the goal.** How the owner sets a task's `goal` (a panel field, the `tasks` skill, or the CLI),
   and whether work with no goal waits for the owner or is shown as unlinked. Decided with the task store's
   own design on `feat/mentat-tasks`.
3. **The goal's key.** The tracker id format the `goal` field holds when the three trackers differ
   (OpenProject numbers, Jira keys, Linear identifiers), and whether the Run objective carries the title.
