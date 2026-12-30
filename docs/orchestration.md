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
| 1 | Run scope | Mentat creates its own **Run per project** and a **task per dispatch** (`run-create`, `task-create` with `--deps` and `--parent`), not `worker-start` alone. |
| 2 | Build order | The lifecycle engine's dispatch and the session driver are built **in parallel**. |
| 3 | Ownership | **One owner** for the Mentat task store and Orca dispatch, so the two are linked by design. |

Open, to confirm with the owner before building: the driver's rule never to launch or close a session
(`docs/session-driver.md`, non-goals). Answer 2 does not lift it. Section 7 keeps launching in one place.

## 3. What Orca provides, and what Mentat does with it

| Orca call | Mentat use | Who calls it |
|---|---|---|
| `run-create`, `run-list`, `run-show` | One Run per project, found again by a stored Run id, never by name | dispatcher |
| `task-create` (`--deps`, `--parent`, `--task-title`, `--spec-file`) | One task per dispatch | dispatcher |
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

## 4. Naming and the join to Mentat's records

- **Run**: one per project, id stored in `orca.storage` (`orchestration.runs`, keyed by the project's
  canonical name as in `excludedProjects`). A Run found by title alone is never trusted. A stored id that
  `run-show` cannot find is replaced only after the owner is told once.
- **Task**: title `Mentat <kind> <repo>#<n> @<head8>` (the lifecycle engine's `--task-title` form, with
  the `PRL` prefix replaced). Its spec file is the brief of section 4.2.
- **Work key**: every task carries the driver's work key `${host}:${worktreePath}#${branch}` in its spec's
  first line and in Mentat's own dispatch record. That key is the one join: the driver's record, the task
  store of `feat/mentat-tasks` (`workKeyOf`), the lifecycle record and the Orca task are all found by it.
  A task whose key has no driver record is shown as having no live session.
- **Request key**: `prl:<recordKey>:<kind>:<head12>:<attempt>` (lifecycle engine, section 6.4), passed
  as Orca's request id so a retry replays instead of repeating.

## 5. The dispatch, in order

1. Decide (pure, no CLI): a trigger state in the lifecycle record, the caps in section 6 and the pauses
   allow a dispatch. The decision names kind, head, key and attempt.
2. Write the intent under the record lock: `{ kind, head, requestKey, startedAt, attempts }`.
3. Outside the lock: ensure the project's Run (`run-show`, else `run-create`), write the brief file,
   `task-create`, then `worker-start --worktree <selector> --task-title ... --spec-file ...`, or `send` to
   a live idle owner session when `prLifecycleReuseOwner` is on.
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
and reads the result as a fact on a later pass. If the owner wants the driver to call `worker-start`, that
changes its recorded non-goal and needs a separate answer.

The tracks share only this module's interface, so they can be built at the same time without both
implementing dispatch, caps or request keys.

## 8. LLM steps

None. The brief a worker receives is a fixed template that quotes data (failing check output, reviewer
answer files, the rules of section 4.2 of the lifecycle engine). The worker is an agent because it must
write code; that is the work, not a Mentat decision. Code validates the outcome by reading the forge.

## 9. Tests

- The pure decision (caps, pauses, holds, request keys, naming) in `src/orchestration-dispatch.test.ts`
  over a table of states.
- A fake Orca for the runner, in `src/fixtures/driver-fakes.ts` style: lost responses, `request-show`
  answering each of `completed`, `pending` and `absent`, a stored Run id that no longer exists, an unknown
  response shape (must dispatch nothing), and `worker-start` failing with a `failedStage` (must not rerun).
- No test starts a real worker or touches a real Orca.

## 10. Risks

- A Mentat dispatch record and an Orca task can disagree. Mentat's record wins; a disagreement is shown,
  never repaired from Orca's side.
- A Run created by Mentat is visible to the owner and to other agents. Nothing else is told to use it.
- Worker sprawl: the caps of section 6 are the only limit, so they must be checked in code on every call.
- The task store branch is unmerged and its agent-tool behaviour is unverified (`docs/tasks.md` there).
  This design depends on it only through `workKeyOf`.

## 11. Open questions

1. May the session driver call the dispatcher directly with its own request, or must every dispatch start
   from a lifecycle record (section 7 assumes the second until the owner says otherwise)?
2. Whether a Run is kept for the project's life or closed when its last task settles (no `run-close` was
   found in `orca orchestration --help`; confirm with `orca agent-context` before choosing).
3. Which agent and model a dispatched worker uses: the existing launch selection (`src/launch.ts`) is
   assumed.
