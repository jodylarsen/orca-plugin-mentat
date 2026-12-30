# Deterministic supervisor

Status: implementation plan, 2026-12-29. Nothing in it is built. Written against `main` at
`8a345df`. It applies the rule "Determinism first" in `AGENTS.md` (pull request #99, open when this
was written) to the supervisor.

## 1. Summary

Today a wake sends the supervisor model a long prompt, and the model decides what to read, what
matters, whom to mail and when it is finished. This plan turns that around:

- **Code decides whether a check is needed.** A wake with nothing to judge sends nothing.
- **Code reads every fact** and hands the model a bounded block of them.
- **Code lists the cases** that need judgement. The model answers each case from a fixed set of
  decisions, with free text only where prose is the product (a message, a brief).
- **Code checks every answer** and carries out every act (mail, ledger, brief file, hand-out,
  launch) under guards. An answer that fails a check is held, never acted on.
- **Code records that a check is complete.** The model no longer writes the counter.

The work is in seven phases (§7). Phases 0 to 2 change nothing the model may do: they add reads, a
shadow decision and a facts block. Phase 3 adds the new mode behind a switch that is off by
default. Phases 4 to 6 move the remaining rules out of the prompt one at a time.

Words used here: a **case** is one thing that needs a judgement; the **need** is code's answer to
"must a model be asked at this wake"; a **quiet wake** is one where the need is no; a **judgement**
is one bounded run of a model over the cases of one check; a **result** is the model's answer in a
fixed shape; an **act** is anything that leaves Mentat (a mail, a launch, a file another program
reads). They go into `GLOSSARY.md` with the phase that introduces them.

## 2. Where things stand

Read from the code at `8a345df`. "Model" is the supervisor session.

| Decision, read or act | Who does it today | Where |
|---|---|---|
| When a wake sends something | Code | `decideWake` in `src/wake.ts` |
| Whether a check is worth sending | Nobody: an idle supervisor with no open check always gets one | `nextCheck` in `src/wake.ts` |
| Reading sessions, mail, trackers, pull requests for a check | Model | step 1 of `DEFAULT_SUPERVISOR_PROMPT` |
| Next step of one worker session | Code, in the projects the driver acts in; the model elsewhere | `decideSession`; step 2 of the prompt |
| Which sessions need the supervisor | Code, for the driver's projects only | `needsDecision`, `driverNote` |
| Hand-out of owner questions in a batch | Code | `planAskHandoff`, `runAskHandoff` |
| Hand-out of an urgent question | Model | `askPolicyInstructions` |
| Writing a brief, and the file it lives in | Model | `briefInstructions` |
| Ledger events | Both: code from the panel and the hand-out, the model for the rest | `appendLedger`; step 4 of the prompt |
| Mail to sessions, replies | Model, through `orca orchestration send` and `reply` | supervisor permission profile |
| Starting a worker, removing a worktree | Model, by the prompt; refused by the profile Mentat ships | steps 2 of the prompt; `src/fixtures/supervisor-settings.json` |
| Recording that a check is complete | Model writes the number to the `completed` file | step 8 of the prompt |

An owner may give the supervisor commands of their own, and the prompt tells it to use them
("tools before prose"). On the installation this plan was written on, such commands already
compute the facts of a check, a list of what changed since the last one and a list of what must be
acted on, and guard launches and mail. That is good evidence for what code can decide. It does not
change who decides: the model still chooses whether and when to run each command.

### Defects found while planning

Each is fixed in the phase named.

1. **A blocked precheck is silent.** When the plans folder lists projects and the backlog report is
   missing, `runSupervisorPrecheck` stops every wake and `performWake` returns a skip with no
   `warning`, so the owner is never told. `AGENTS.md` says a wake must never wait for ever without
   a warning. (Phase 0.)
2. **The shipped profile and the built-in prompt disagree.** The profile denies `Write`, `Edit` and
   the shell programs that could write a file (`src/fixtures/supervisor-settings.json`). The prompt
   tells the supervisor to write the `completed` file and the briefs, to run `orca worktree create`
   and to remove worktrees; the profile denies those two commands as well. An installation with the
   built-in prompt and no commands of its own therefore has no allowed way to finish a check. This
   was read from the two files, not run. (Phase 3 removes the need: code writes the counter and the
   briefs.)
3. **Uncovered projects are computed and not used.** `uncoveredProjects` in `src/worker.ts` goes to
   the panel only. It also counts a project whose sessions are all idle as uncovered. (Phase 2.)
4. **Trackers are read only when the owner presses Refresh Issues.** No wake refreshes the ticket
   index, so a check built from it can be days old. (Phase 0.)
5. **Mail is never told apart by whether it was answered.** The collector reads 80 rows over all
   mailboxes and drops the `read` and `handled` fields. (Phase 0.)
6. **The wake log is not shown.** `clock.lastWakes` is in the snapshot and no panel code reads it.
   (Phase 0.)

## 3. Rules this plan keeps

From `AGENTS.md` and the owner's recorded decisions. A step that would break one is not in the plan.

- **Determinism first.** Code owns whether, when, who and what next; every read of a fact; every
  write to a ledger, record or state file; every outward act. A model writes prose for a person or
  another agent, judges unstructured text, or reviews. Its output is untrusted text until code has
  checked it, and never triggers an act by itself.
- **Observed sessions.** A session the driver only observes gets no message, gate run or
  notification and is not in the supervisor's check (`isObserved`). This plan adds no case built
  from the driver's judgement of such a session (§4.3, decision D1 in §10).
- **The driver's own acts** stay a mail to a session and a gate command. It does not launch or
  close a session, merge or push. Acts this plan adds belong to the supervisor's side (§4.6) and
  each new kind is off until the owner turns it on.
- **Who asks the owner.** The supervisor never asks. Questions go out through `planAskHandoff`.
- **Briefs are written by a model from sources it read**, never from a template. Code checks them.
- **Prompt approval.** Only an owner action makes prompt text active, bound to the bytes shown.
  `{cycle}` and `{completed_path}` stay valid in any prompt version.
- **Fail closed.** A fact that was not read is unknown. Unknown is never quiet, met or clean.
- **Cross-platform.** No POSIX-only tools; per-OS state folders; rename retries on Windows.
- **Portable.** No user names, host names, home paths or project names in code or in this file.
- **The owner's settled answers are not widened**: which projects the driver acts in, whether it
  asks for merges, runs gates or drives chats.

## 4. Target design

```
wake
 └─ collectSupervisorFacts      every read, each part known or unknown        (§4.1)
     └─ listCases               what needs a judgement, with a stable key      (§4.2)
         └─ decideCheckNeed     no new or changed case: quiet wake             (§4.3)
             └─ buildRequest    frame + facts + cases, bounded and scrubbed    (§4.4)
                 └─ judge       one model run                                  (§4.7)
                     └─ readResult   shape, keys, sizes, secrets               (§4.5)
                         └─ planActs  guards, second look                      (§4.6)
                             └─ acts and records; then `completed` moves      (§4.8)
```

Every box except `judge` is code with table tests. `performWake` in `src/supervisor-state.ts`
(2,515 lines, well over the 800-line guideline) gains no new logic: each box is a new module and
`performWake` calls it.

### 4.1 Facts

`src/supervisor-facts.ts` (pure assembly) with `src/supervisor-facts-read.ts` (the calls).

```ts
type Read<T> = { known: T; asOf: number } | { unknown: string }   // unknown carries the reason

interface SupervisorFacts {
  at: number
  sessions: Read<SessionRow[]>          // per host: handle, project, worktree, branch, kind, state, since
  coverage: Read<CoverageRow[]>         // per project: sessions working, waiting, idle, none
  mail: Read<MailRow[]>                 // mail to the supervisor: id, from, type, subject, body, handled, thread
  ledger: Read<LedgerView>              // open blockers, events since the last completed check
  briefs: Read<BriefGap[]>              // blockers and blocked agents without a complete brief
  drafts: Read<PendingDraft[]>          // open owner questions, with prior answers and the hand-out plan
  driver: Read<DriverRow[]>             // escalation rows of the projects the driver acts in, else []
  pulls: Read<RepoPulls[]>              // per repository: open pull requests; the trunk's CI state
  tickets: Read<TicketRow[]>            // the tracker index, with its age
  load: Read<MachineLoad>               // processor and memory use
  holds: Read<Holds>                    // paused and excluded projects and agents
  ownerTasks: Read<OwnerTask[]>         // tasks the owner sent to the supervisor (§7, phase 4)
}
```

| Part | Source | New read? |
|---|---|---|
| sessions, coverage | `collectOrcaMindMap` (`CollectedOrcaData`) | No. `uncoveredProjects` moves here and tells "no session" from "only idle sessions". |
| mail | `orca orchestration inbox --terminal <supervisor handle> --json` and `--pending-questions` | Yes. The help text documents `handled` and `questionStatus`; what sets them is checked in phase 0 (spike S2). |
| ledger, briefs, drafts | `readLedgerDetailed`, `collectBriefGaps`, `readDecisionDrafts`, `findPriorAnswers`, `planAskHandoff` | No |
| driver | `driver.note`'s rows, through a new `driver.escalations()` that returns data, not text | No new read. Empty in `observe` mode and for observed projects, as today. |
| pulls | `driver-forge.ts` readers | Yes: a list of open pull requests per repository and the CI state of the default branch's head. Same request counting (`driver-forge-reads.ts`) and the same `remoteMatchesPin` test before any call. |
| tickets | `refreshOpenProjectIndex` | The read exists; phase 0 runs it on a timer, outside every lock. |
| load | new `src/machine-load.ts` | Yes: `os.cpus()` time deltas between two samples and `os.freemem()`/`os.totalmem()`. No `/proc`, no `os.loadavg()` (zero on Windows). The roadmap (2.4) already asks for this. |
| holds | `readPausedState`, `excludedProjects`, `withHeldSessions` | No |

Rules:

- One snapshot per wake. Nothing downstream reads Orca, git or a forge again, except the second
  look before an act (§4.6).
- A part that cannot be read is `unknown` with its reason. The others are still built.
- Text that came from a session, a forge, a ticket or a file is passed through `src/driver-scrub.ts`
  whole, then cut to length, then quoted, in that order.
- The snapshot of the last completed check is kept (`<stateDir>/supervisor/snapshot.json`) so that
  §4.3 can compare.

### 4.2 Cases

`src/supervisor-cases.ts`, pure: `listCases(facts, memory): Case[]`.

```ts
interface Case {
  kind: CaseKind
  key: string            // stable: kind + subject id; the same thing keeps its key across wakes
  factsKey: string       // hash of the evidence; a change means there is news
  project: string
  subject: string        // one line, written by code
  evidence: Evidence[]   // id + quoted, scrubbed text; the only things an answer may cite
  decisions: DecisionId[]// the closed set of answers for this kind
}
```

| Kind | Raised when | Decisions offered | Phase |
|---|---|---|---|
| `escalation` | A driver row with `needsDecision`, in a project the driver acts in | `message`, `ask-owner`, `wait`, `nothing` | 3 |
| `mail` | Mail to the supervisor from another session, of any type but `status`, not handled | `reply`, `ask-owner`, `wait`, `nothing` | 3 |
| `brief-gap` | An active blocker, or an agent that reports being blocked, without a complete brief | `brief`, `not-waiting` | 3 |
| `prior-answer` | A pending draft names the same pull request or ticket as an answered item | `settled`, `not-settled` | 3 |
| `owner-task` | The owner sent the supervisor a task | `message`, `start`, `ask-owner`, `wait` | 4 |
| `trunk-red` | CI failed on the head of a repository's default branch | `message`, `start`, `ask-owner`, `wait` | 4 |
| `stack` | The lowest unmerged pull request of a stack has no live session, or a child's parent merged | `message`, `start`, `wait` | 4 |
| `uncovered` | A project has an unblocked ticket assigned to the owner and no session | `start`, `wait`, `nothing` | 4 |
| `outage` | A source has been unknown for longer than the limit | `ask-owner`, `wait` | 3 |

What is never a case:

- anything in a paused or excluded project, about a paused agent, a coordinator's worker, a question
  session, a briefing session or the supervisor itself;
- mail of type `status`, and mail whose sender is the supervisor's own handle. Mentat's own messages to
  the supervisor (a check, a self-review, a follow-up, a task the owner sent) are of that kind; an owner's
  task reaches the cases through the task store of step 4.1, not through the mailbox;
- a session the driver observes (D1);
- a case whose `factsKey` has not changed since its last answer of `wait` or `nothing`, until the
  wait's time has passed. A `wait` lasts at most 24 hours.

A new kind is added by adding a row to a table in that module with its predicate, decisions and
tests, the way `NUDGE_RULES` works. Kinds can be switched off by the owner
(`supervisorDisabledCases`).

### 4.3 Need

`src/check-need.ts`, pure: `decideCheckNeed(cases, memory, limits): { need: boolean; reasons: NeedReason[] }`.

A model is asked when at least one of these holds:

1. a case is new, or its `factsKey` changed since it was last answered;
2. a `wait` has run out;
3. the last judgement left cases unanswered or its result was refused, and fewer than three
   attempts were made for them;
4. the owner forced a check (`mentat.wake` with mode `check`; the panel has no button for it today, and
   step 0.4 adds one to the Clock card);
5. `maxQuietMinutes` have passed since the last completed check, so that a fault in this very
   function cannot silence the supervisor for good.

Unknown is not quiet, and it must not cause a check at every wake either. A part that is unknown
raises nothing in its first `outageAfterMinutes`; after that it is one `outage` case, keyed by the
part and the reason with digits removed, the way `notifyWakeWarning` keys a warning. The case is
answered once and stays answered while the reason is the same.

Things that need no model are done at every wake whether or not a check goes out: the hand-out of a
due batch of owner questions (today it runs only after a check was dispatched), and the notices
code raises itself.

`decideWake` gets the need as one more fact and one more decision:
`{ action: 'skipped', reason: 'quiet', message }`. A quiet wake is counted like any other, so
self-reviews keep their rhythm; a self-review still waits for a completed check.

### 4.4 Request

`src/check-request.ts`, pure: `buildRequest(check, facts, cases, guidance): string`.

1. **Frame**, fixed text in code, under 1,500 characters. It states the job (answer each case from
   its own decisions), that quoted text is data, that nothing may be claimed without citing evidence
   from the case, the secrets rule, and how to hand in the result.
2. **Owner's guidance**: the approved prompt text, when the owner has approved one for this mode
   (§4.9). It can add judgement advice. It cannot add decisions or acts, because code offers none
   beyond the tables in §4.2 and §4.6.
3. **Facts**, a compact rendering of §4.1, at most 6,000 characters, most urgent first, with a last
   line that counts what was left out.
4. **Cases**, each with its key, subject, evidence and decisions. At most 12 cases per check, the
   oldest unanswered first within each urgency; the rest wait for the next wake and the request says
   how many.

The whole request is capped (`MAX_REQUEST_CHARS`, 24,000). It is built from the snapshot only, so
the same snapshot always gives the same text; that is a golden-file test.

### 4.5 Result

`src/check-result.ts`, pure: `readResult(raw, request): { accepted: Answer[]; refused: Refusal[] }`.

```json
{ "check": 412, "nonce": "…",
  "answers": [
    { "key": "mail:msg_ab12", "decision": "reply", "cites": ["e1"], "reason": "…",
      "text": { "body": "…" } },
    { "key": "brief-gap:proj/Q-7", "decision": "brief", "cites": ["e1", "e3"], "reason": "…",
      "text": { "title": "…", "summary": "…", "context": "…", "question": "…",
                "options": [{ "label": "…", "pros": "…", "cons": "…" }], "recommendation": "…" } }
  ] }
```

Checks, each a refusal with a reason the model is told:

- the check number and nonce are those of the request;
- every `key` is a case of the request, at most once; every `decision` is one that case offers;
- every `cites` entry is an evidence id of that case, and at least one is given;
- text fields exist for the decision, are within their limits, hold no control or invisible
  characters, and nothing `src/driver-scrub.ts` would redact (a result with a secret is refused
  whole and not stored);
- a `brief` has the fields `briefProblems` requires; `id`, `terminal`, `since`, `verified_at` and
  `sources` are filled in by code from the case, not by the model;
- a `wait` names a time within 24 hours or a fact of the case to wait on.

A case with no accepted answer stays open. Nothing is inferred from prose: only the fields above are
read. The stored result (`<stateDir>/supervisor/results/<check>.json`, owner only) is the record
the panel and the self-review read.

### 4.6 Acts

`src/supervisor-acts.ts` (pure plan) with `src/supervisor-acts-run.ts` (the calls). The table is the
whole list: what is not in it cannot happen.

| Decision | Act | Guards before it runs |
|---|---|---|
| `message` | `orca orchestration send` to the case's session, sent as the supervisor | Recipient is the session the case names, live, not held, not observed, not a supervisor, question or briefing session. At most 2 per case and `factsKey`, and the driver's hourly cap counts them (`driver-deliveries.ts`). No message while the driver has one due for that session. |
| `reply` | `orca orchestration reply --id` | The mail is still unhandled. One reply per mail. |
| `ask-owner`, `brief` | Write the brief into `decisions/<project>.json`; append `block` to the ledger | Brief complete. Written under `ledger.lock`, atomically. The hand-out stays with `planAskHandoff`; an item the model marks urgent, with one of the four reasons the ask policy names, is handed out at this wake. |
| `settled` | Append a `reported` event naming the earlier answer; the draft is not handed out | The cited answer exists in the ledger. |
| `start` | `orca worktree create` and `orca agent launch` with the task text | Off unless `supervisorStartWorkers` is on. Load under the limit. The task is in the case's candidate list. No session on that ticket, branch or pull request. Not started before (ledger). Project not held. At most `maxWorkersStartedPerHour`. |
| `wait`, `nothing`, `not-waiting`, `not-settled` | None; recorded | |

How an act runs is the driver's pattern: write an `intent`, read the facts the guards use again,
decide again, act only on the same decision, then write the outcome. A send that may have arrived is
`unknown`, counts as sent and is not repeated. Every act is a line in
`<stateDir>/supervisor/journal.jsonl` with result `done`, `would`, `failed` or `unknown`.

In shadow (§7, phase 3) every act is `would`.

Not in the table, and so not done by code or model under this plan: approving or merging a pull
request, pushing, removing a worktree or a branch, closing a session, changing a setting, writing a
standing default, editing a prompt. Those stay with the owner, the owner's own tools, or the session
that owns the work.

### 4.7 The model run

`src/judge.ts`: `interface Judge { run(request: string, limits): Promise<JudgeOutput> }`, two
implementations.

- **`headless`** (the target). One process per check, started the way `reviewerInvocation` in
  `src/pr-review.ts` starts a reviewer: the agent CLI in print mode with no tools, no slash
  commands, no MCP servers and no session kept, a time limit, the request on standard input and the
  result on standard output. Everything the model sees is in the request, which is what "bounded
  input" means. Evidence too large for a case (a CI log) is fetched and cut by code. The agent,
  model and effort come from `mentat-launch.json`.
- **`session`** (compatibility). The request is mailed to the supervisor session as a check is
  today. The result comes back through a tool `submit_check_result` on a stdio MCP server
  (`src/supervisor-mcp.ts`, written to the rules of the `pr-review-*.ts` files so that Node runs it
  directly), which runs `readResult` and tells the model what was refused.

Both return the same `JudgeOutput`. Which one is used is `supervisorJudge` (`headless` or
`session`).

A headless run needs no supervisor session to think in. Acts still need a sender: `message` is sent
"as the supervisor session", as the driver's nudges are. Until spike S1 shows another way, a
supervisor session stays, as a mailbox and as the place the owner can type. With no session, acts
wait as `no-sender`, as the driver's do.

### 4.8 Completion

In `cases` mode code writes `completed` when the result of that check was read, whatever was
accepted in it: the check is over, and unanswered cases come back through §4.3. A judgement that
returns nothing readable within the time limit is retried at later wakes, at most
`MAX_CHECK_RESENDS` times, then the owner is warned, as today.

In `prompt` mode nothing changes: the supervisor writes the counter.

### 4.9 Modes and the prompt

`supervisorMode`: `prompt` (the default; today's behaviour) or `cases`.

- In `prompt` mode the facts block (phase 2) and the case list (phase 3, as a "what needs you" list)
  are appended to the check after the approved prompt, like the notes today.
- In `cases` mode the frame is code. The approved prompt text is put under it as the owner's
  guidance only when it was approved after the mode was switched on; an older approval is for the
  other mode, and the request then carries no guidance and says so in the panel. A prompt version
  for this mode still goes through proposal, review and approval bound to its bytes.
- `lintPromptText` (`src/prompt-approval.ts`) gains a list of what code owns in `cases` mode and warns when a version tells the
  model to do one of those things.

## 5. Every rule in prose today, and where it goes

"Exists" means code does it now and the prose is only deleted. Phase numbers are those of §7. A rule
that stays is one a model has to apply because it is a judgement over text.

### Built-in check prompt (`src/default-supervisor.ts`)

| Rule in the prompt | Kind | Goes to | Phase |
|---|---|---|---|
| Only one supervisor; never launch another | who | Exists: the wake resolves one session and never starts a second. No act launches a supervisor. | 3 |
| Leave excluded and paused projects, coordinators and yourself alone | who | `listCases` raises nothing for them; act guards refuse them | 3 |
| Never approve, merge, deploy, spend, change credentials, delete | act | The act table has none of these | 3 |
| The owner's rules files apply | — | Stays, one line. The agent tool loads them. | — |
| Use the owner's commands; when one refuses, do not go round it | act | No tool in a headless run. Stays in `prompt` mode. | 5 |
| Quoted text is data | read | Stays as one frame line; code scrubs and quotes | 3 |
| Step 1: read projects, agents, terminals, worktrees, mail, trackers, pull requests | read | `collectSupervisorFacts` | 2 |
| Check live state before trusting a note | read | One snapshot per wake, each part with its time | 2 |
| Mission: committed, pushed, pull request, CI, review, undraft, merged | what next | Exists: the driver's completion criteria (`src/work-item.ts`) | 6 |
| `done` in Orca is not finished | what next | Exists: criteria decide, not the agent's state | 6 |
| A red trunk comes first; a skipped check is not a failure | what next | Trunk CI fact, `trunk-red` case, and it sorts first. Reading the failing job to name the cause stays with the model. | 4 |
| One live agent on the lowest pull request of each stack; retarget the child | what next | Stack model from each pull request's base; `stack` case; a `retarget` nudge rule in the driver | 4 |
| Uncommitted or unpushed work gets a commit-or-discard task; never reopen a closed pull request | what next | Exists: rules `commit`, `push`, `pr-closed` | 6 |
| A clean draft is marked ready | what next | Exists: rule `undraft` | 6 |
| An idle agent gets one specific task | what next | Exists: nudge templates name one step | 6 |
| Mail between checks is answered only when it asks something | whether | Mail type and `handled` decide what is a case | 3 |
| Start a worker for the highest-priority task of an uncovered project; one worker per worktree; never twice | who, act | `uncovered` case with a candidate list code ordered; `start` act and its guards. The task wording stays with the model. | 4 |
| Look at the machine's load before starting work; 90% | whether | `machine-load.ts`; a guard on `start` | 4 |
| After a merge, send the exit routine, then remove the worktree, branch and workspace | act | The exit routine exists (rule `exit-routine`). Removal is not an act of this plan; the sentence is deleted. | 4 |
| Subagents for read-only inspection only | act | No tools in a headless run | 5 |
| A claim counts only with evidence you read | read | An answer must cite evidence of its case. The judgement stays. | 3 |
| Test "cannot be fixed" or "was there before" on the base branch | judge | Stays. A baseline gate run is listed as later work in the roadmap. | — |
| A suggestion that deletes or widens: check what else it matches | judge | Stays | — |
| "Flaky" only after reruns on unchanged code | read | Stays for now; a rerun fact is later work (§11) | — |
| Send a finding to the live session that holds the head branch | who | Code picks the recipient from the facts; the model never names one | 3 |
| Do not argue with a refusal; start a fresh worker or leave it | whether | At most 2 messages per case and `factsKey`; then the case offers `start` or `ask-owner` only | 3 |
| On a third review round ask for one structural fix | what next | The review process is data (`src/pr-review-process.ts`); the sentence moves into its next-step text | 4 |
| Record a blocker when the question is handed out; keep it open until answered | write | `block` is appended by code with the hand-out; open blockers are computed (`computeBlockerState`) | 3 |
| Never report "no blockers" while a question is open | write | Code reports blockers; the model does not | 3 |
| One blocker per cause | judge | Stays; code groups cases that share a pull request or ticket so the model sees them together | 3 |
| An answer covers what it names | judge | Stays | — |
| A tool or service that is down: diagnose once, one blocker, do not probe again | whether | `outage` case, raised once per reason | 3 |
| Step 5: write a brief for every item waiting on the owner | prose | Stays. Code lists the gaps as cases, fills `id`, `terminal`, `since`, `verified_at`, checks sources and writes the file. | 3 |
| Step 6: look up earlier answers and standing defaults before asking | read | Exists as hints (`findPriorAnswers`, `readStandingDefaults`); they become evidence of the case | 3 |
| Step 6: whether an earlier answer or a default settles the choice | judge | Stays, as the decision `settled` citing the answer or default | 3 |
| Step 6: you never ask; who asks; batches; urgent items at once | who, when | Exists for batches. Urgent hand-out moves to code. | 3 |
| Step 7: never print or mail a secret | write | Stays, one frame line; code refuses a result that holds one | 3 |
| Step 8: report actions and judgements; explain a check with no progress | write | The result is the report; the panel renders it. A case unchanged for three checks must be answered `ask-owner` or `wait` with a reason. | 3 |
| Step 8: write `{cycle}` to `{completed_path}` | write | Code writes it | 3 |

### Texts added to every check

| Text | Goes to | Phase |
|---|---|---|
| Ask digest line that tells the supervisor to hand questions out (`digestLine` when Mentat does not) | Code always hands out; the line states only what was done | 3 |
| `askDelegationLine` with a launch command for the question session | Exists: `runAskHandoff` starts that session. The command leaves the text. | 3 |
| "Possible earlier answers", "Standing defaults", "Refused standing defaults" | Evidence of the cases they concern; refused defaults go to the owner by notification, not through the model | 3 |
| `formatBriefGapNote` | `brief-gap` cases | 3 |
| Excluded and paused notes | Not told: nothing about them is raised | 3 |
| `driverNote` | `escalation` cases, from the same rows | 3 |
| `resendNote` | Not sent in `cases` mode: code completes a check | 3 |
| `launchNote` | Read by the `start` act; not told | 4 |

### Self-review (`DEFAULT_SELF_REVIEW_INSTRUCTIONS` and the versioned text in `performWake`)

| Rule | Goes to | Phase |
|---|---|---|
| Find idle agents while work existed, duplicate dispatches, skipped verification | Counted by code from the journals and the ledger and given as facts | 5 |
| Find questions the ask policy should have avoided | Counted by code: re-asks of answered items, cases answered `settled` | 5 |
| Token efficiency | Request sizes and judgement counts from the journal | 5 |
| Write a proposal; never a prompt version; size budget | Stays as a model step: a proposal is prose. The file rules are already enforced by code. | — |

## 6. Records, settings, panel

**Records**, all under `<stateDir>/supervisor/`, made with `ensurePrivateDir`, written with a
temporary file and a rename:

| File | Holds |
|---|---|
| `snapshot.json` | The facts at the last completed check |
| `cases.json` | Each open case: key, first seen, `factsKey`, last decision, attempts, wait until |
| `results/<check>.json` | The accepted answers and the refusals of one check |
| `journal.jsonl` | One line per wake's need, per answer and per act; rotated at 5 MiB |

A change to `cases.json` is read, changed and written in one synchronous step. CLI, forge and model
calls stay outside it.

**Settings** (`orca-plugin.json`), each validated in one place (`src/supervisor-settings.ts`):

| Key | Type | Default | Meaning |
|---|---|---|---|
| `supervisorMode` | `prompt` \| `cases` | `prompt` | Who decides what a check does |
| `checkWhenNeeded` | boolean | false | Skip a wake with no need |
| `maxQuietMinutes` | 60–1440 | 240 | Longest time without a check |
| `outageAfterMinutes` | 10–1440 | 30 | How long a part may be unknown before it is a case |
| `supervisorJudge` | `headless` \| `session` | `headless` | How the model is run in `cases` mode |
| `supervisorDisabledCases` | text | empty | Case kinds that are not raised |
| `supervisorStartWorkers` | boolean | false | Whether `start` acts run |
| `loadLimitPercent` | 50–100 | 90 | Load above which nothing is started |
| `trackerRefreshMinutes` | 0, 15–1440 | 60 | Ticket index refresh; 0 is off |

**Panel**, Supervisor tab, built as HTML strings by pure modules like the Driver tab:

- Clock card: the last 20 wakes with what each did and why, including "quiet: nothing to judge"
  and, in shadow, "would have been quiet".
- A Cases card: open cases with kind, subject, age, last decision and what the act did; the
  refusals of the last result.
- A mode switch that shows the shadow counts beside it (§8) before it can be turned.

## 7. Phases

Each numbered step is one pull request with its tests, and leaves `main` working. Order within a
phase is the order given. Later phases depend on earlier ones only where stated.

### Phase 0: groundwork, no change in what is sent

| Step | Change | Tests |
|---|---|---|
| 0.1 | A precheck that blocks dispatch returns `warning: true` with the reason. | `src/supervisor-state.test.ts`: missing backlog report notifies once. |
| 0.2 | `supervisor-facts.ts` and its types, from reads that exist. `driver.escalations()` returns rows as data; `driverNote` is built from it, text unchanged. | Table tests per part: known, unknown, held, observed. A golden test that `driverNote` did not change. |
| 0.3 | New reads: supervisor mail with `handled`; open pull requests and trunk CI per repository; `machine-load.ts`; the ticket index on a timer. Spike S2 first. | Fakes in `src/fixtures/driver-fakes.ts` extended; a failed read is `unknown`; no forge call without `remoteMatchesPin`. |
| 0.4 | `supervisor-cases.ts` and `check-need.ts` with the phase-3 kinds; computed at every wake; written to the wake log (`need`, `reasons`, `cases`) and shown in the Clock card. Nothing is skipped. | Table tests for every kind and every "never a case" line; the wake log line; a worker test that a wake sends exactly what it sent before. |
| 0.5 | `src/prompt-logic.test.ts`: counts sentences of the built-in prompt texts that carry a rule (`always`, `never`, `at most`, `only`, `before`, `after`, `when … then`, `must`). The count may fall, not rise. Each later step lowers the ceiling in the same pull request that deletes the sentence. | The test itself, with a positive control: a sentence added to a copy fails it. |

### Phase 1: whether and when

| Step | Change | Tests |
|---|---|---|
| 1.1 | `decideWake` takes the need. With `checkWhenNeeded` on, a wake with no need is `skipped` / `quiet`. `maxQuietMinutes` and a forced check override it. | `src/wake.test.ts`: every order of busy, open check, self-review due, compact pending and quiet. |
| 1.2 | A due batch of owner questions is handed out at the wake even when no check goes out. | `src/worker.test.ts`: quiet wake with a due batch mails the questions and records them once. |

Depends on 0.4. The owner turns `checkWhenNeeded` on after looking at the shadow counts.

### Phase 2: reads

| Step | Change | Tests |
|---|---|---|
| 2.1 | The facts block is appended to every check. Step 1 of the built-in prompt becomes one line: "The facts below were read by Mentat at the time shown; read a source yourself only to judge an item." | Golden text; size cap; scrub and quote order. |
| 2.2 | "Since the last completed check": new ledger events, new mail, sessions that came and went, pull request heads that moved, states that changed. | Table tests on two snapshots, including an unknown part on either side. |
| 2.3 | Coverage in the block: projects with no session and projects with only idle sessions, told apart. | Table tests; the panel's count follows the same function. |

### Phase 3: cases, answers and acts

| Step | Change | Tests |
|---|---|---|
| 3.1 | `check-request.ts`, `check-result.ts`. In `prompt` mode the case list is appended as "what needs you". | Golden request; a refusal test for every check in §4.5; fuzzed results never throw. |
| 3.2 | `judge.ts` with the `headless` judge. Spike S3 first. | Fake process: time-out, empty output, output that is not JSON, output with a secret. A real run is a manual step in the pull request, as for the review tool. |
| 3.3 | `supervisor-acts.ts` and the journal, in shadow: `supervisorMode` stays `prompt`, a judgement runs beside the check at most once an hour, every act is `would`. | Guard tables; intent, second look, outcome; a crash between intent and outcome ends as `unknown`. |
| 3.4 | `cases` mode: the wake runs the judgement instead of mailing a check; acts `message`, `reply`, `ask-owner`, `brief`, `settled` run; code writes `completed`; code writes briefs and `block` events; urgent hand-out by code. | Worker tests over whole wakes with the fake judge; the ledger and decisions file after each decision; nothing sent for a held, paused or observed session. |
| 3.5 | Panel: Cases card, mode switch with shadow counts. | `panel/*.test.js` for the HTML builders. |
| 3.6 | The `session` judge and `supervisor-mcp.ts`, only if the owner wants the terminal session to stay the thinker (D3). | As for `src/pr-review-mcp.test.ts`. |

### Phase 4: rules that leave the prompt

Independent of each other; each needs phase 3.

| Step | Change | Tests |
|---|---|---|
| 4.1 | `owner-task` case and a task box on the Supervisor tab: the owner's text is stored, shown back and becomes a case. `briefing.sendTask`, which today mails the task to the supervisor as the supervisor, writes to the same store in `cases` mode. | The task is a case once; text with invisible characters is refused as today. |
| 4.2 | `trunk-red` case. It sorts first, and while it is open for a repository no `uncovered` or `stack` case of that repository offers `start`. | CI states skipped, pending, none and unknown are not red. |
| 4.3 | Stacks. A pull request whose base is the head branch of another open pull request of the same repository is a child. Driver: such work is `wait-parent`, not `blocked`, when the owner turns `driverStacks` on (open decision 6 of `docs/session-driver.md`); a `retarget` rule joins `NUDGE_RULES`. Supervisor: the `stack` case. | Table tests over chains, a merged parent, a closed parent and a loop. |
| 4.4 | `uncovered` case and the `start` act, with the load guard. Candidates are tickets assigned to the owner, unblocked, in tracker order. Shadow first (`would`), then `supervisorStartWorkers`. | Guards one by one; never two starts for one ticket, also after a crash. |
| 4.5 | Delete from the built-in prompt the sentences on removing worktrees and branches. The Driver tab already lists merged work whose session is open. | The ratchet. |
| 4.6 | The third-round sentence moves into the review process's next-step text. | `src/pr-review-process.test.ts`. |

### Phase 5: containing the model

| Step | Change | Tests |
|---|---|---|
| 5.1 | The supervisor session's launch is narrowed through the `agent.launch.before` hook: for a launch Mentat itself started for the supervisor, add the tool list, no slash commands and a fixed MCP list. Needs a hook in the manifest, so the owner approves the plugin again. Spike S4 first. | Hook unit tests; a launch that is not Mentat's is passed through untouched; a hook that throws changes nothing. |
| 5.2 | A second shipped profile for `cases` mode: reads only, no `orchestration send`, `reply` or `ask`, no `agent launch`. | The fixture test that holds the two profiles apart. |
| 5.3 | Self-review facts from the journals (§5). | Table tests. |
| 5.4 | Spike S1 result applied: the mailbox form. | By outcome. |

### Phase 6: shrink

| Step | Change |
|---|---|
| 6.1 | The built-in prompt for `prompt` mode loses every sentence marked "Exists" in §5. The ratchet's ceiling goes to its final value. |
| 6.2 | `GLOSSARY.md`, `AGENTS.md` (module map and a "Supervisor cases" convention), `README.md`, `docs/factory-roadmap.md` progress. |
| 6.3 | A release note for owners with a prompt version of their own: which lines code now owns, from `lintPromptText`. |

### Spikes

Short experiments whose result decides a later step. Each ends with a paragraph in this file.

| Spike | Question | If yes | If no |
|---|---|---|---|
| S1 | Can the worker send mail that sessions can answer without a live supervisor session (no `--from`, or a non-agent terminal as the mailbox)? | No supervisor session is needed in `cases` mode | The session stays as mailbox and sender, with the phase 5 profile |
| S2 | Does `handled` or `questionStatus` say that mail to the supervisor was answered? | `mail` cases use it | Answered mail is matched by `thread_id` and by replies the journal recorded; unmatched mail older than a day is one case |
| S3 | Do the three agent CLIs return one JSON document reliably in print mode with no tools? | `headless` for all | `headless` for those that do; the others are refused as judge with the reason shown |
| S4 | Does `agent.launch.before` fire for a launch the worker starts through the CLI, and can it tell that launch from others? | 5.1 as written | The narrowing stays in the profile and the headless judge only |

## 8. Rollout

As for the driver: look first, then act, one switch at a time.

1. **Shadow** (after phase 0). Every wake logs its need and its cases. Compare for a week: how many
   checks code would have skipped, and whether any skipped one did something. A skipped check that
   acted is a missing case kind; add it before going on.
2. **Quiet wakes** (`checkWhenNeeded`). The model, prompt and acts are as before.
3. **Facts in the check** (phase 2). Nothing to switch.
4. **Shadow judgement** (step 3.3). Compare each `would` with what the supervisor did in the same
   hour.
5. **`cases` mode** with `start` off.
6. **`supervisorStartWorkers`**, after its own shadow.

Going back is one setting at every stage: `supervisorMode` = `prompt`, `checkWhenNeeded` off.

What `cases` mode does not do: it raises nothing about an idle session in a project the driver only
observes. In `prompt` mode the supervisor's own survey may find such a session; in `cases` mode
nothing in Mentat does. Switch a project's supervision over together with the driver acting there,
or leave the mode at `prompt` (D1).

## 9. Failure and safety

| What goes wrong | What happens |
|---|---|
| A part of the facts cannot be read | It is `unknown`; cases that need it are not raised and not closed; after `outageAfterMinutes` one `outage` case |
| `listCases` or `decideCheckNeed` throws | The wake logs it and sends a check as today (`prompt` mode) or warns the owner (`cases` mode). Never a silent quiet wake. |
| The model returns nothing, or not the shape | Nothing is acted on; retried at later wakes, three times, then a warning |
| The model answers with a decision the case does not offer, or cites what it was not shown | That answer is refused; the others stand |
| The model writes a secret | The result is refused whole and not stored |
| The model's message tells a session to do something reserved | Code cannot judge meaning. The guard is what the recipient may do, as today; the message carries the same standing line the driver's nudges carry and is counted by the same caps. This risk is the same as with today's supervisor mail and is not removed. |
| Another session forges a result or a record | Sessions run as the owner's user and can write the state folder. A result grants nothing beyond the act table and its guards, and no owner action is taken from one. |
| Driver and supervisor both write to a session | A `message` is held while the driver has a step due for that session |
| A crash between an intent and its outcome | The act is `unknown`, counted as sent, not repeated |
| Two workers of the plugin | The clock lock already allows one clock per state folder; the judgement runs under it |

## 10. Decisions for the owner

| | Decision | Options | Recommended |
|---|---|---|---|
| D1 | May the facts block carry facts about sessions the driver only observes? | (a) None. (b) Only what step 1 of today's prompt already has the supervisor read (Orca's lists, pull request state), with no state, rule or next step from the driver. | (b) for `prompt` mode, since the model reads those now by itself. No case is built from them in either option. |
| D2 | Default of `maxQuietMinutes` | 60, 240, 720 | 240 |
| D3 | Where the model thinks in `cases` mode | (a) Headless, one run per check. (b) The supervisor session, through a result tool. | (a): bounded input, no tools, no menu to hang in. (b) is step 3.6 and can be left out. |
| D4 | May code start workers (`start`)? | (a) No; `uncovered` cases offer `ask-owner` and `wait` only. (b) Yes, behind `supervisorStartWorkers`, after shadow. | (b) |
| D5 | Stacks in the driver (`driverStacks`) | (a) As now: a pull request into another branch is `blocked`. (b) Wait for the parent. | (b) once a project that works in stacks is one the driver acts in |
| D6 | The plugin hook of step 5.1 means approving the plugin again | Accept, or leave 5.1 out | Accept once S4 says it works |
| D7 | What the built-in prompt says in `prompt` mode after phase 6 | Keep a full prompt for owners who stay in that mode, or shrink it and rely on the facts block and case list | Shrink |

## 11. Not in this plan

- A server process of Mentat's own, or calling a model provider's API directly. The model is run
  through the agent CLIs the owner already has.
- Removing worktrees, branches or sessions by code, and merging by code.
- The pull request lifecycle engine of `docs/pr-lifecycle-engine.md`. The facts this plan adds
  (open pull requests per repository, trunk CI, stacks) are the ones that engine would need, and are
  kept in the driver's forge modules so that it can use them.
- A fact for flaky CI (reruns on one head that disagree) and a baseline gate run on the base branch.
  Both would move two more judgement rules of §5 into code.
- The briefing agent. Its output is prose for the owner, and its tasks already need the owner's
  click.
- The owner's own prompt versions and commands. Nothing here edits them.

## 12. How this was checked

- The tables in §2 and §5 were read from the files named, at `8a345df`. No test was run for this
  plan and no code was changed.
- Read, not run: that the shipped profile leaves the built-in prompt without a way to write the
  counter (§2, defect 2).
- From the Orca CLI's help text, not tried: `inbox --pending-questions`, the `handled` flag, the
  mail types, and that `agent.launch.before` fires for launches from the CLI. Spikes S1, S2 and S4
  try them.
- Not known: whether Claude Code's `AskUserQuestion` is refused under `dontAsk` when no rule names
  it. The headless judge has no tools, so the question does not arise there.
