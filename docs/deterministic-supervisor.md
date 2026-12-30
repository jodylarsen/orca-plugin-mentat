# Deterministic supervisor

Status: implementation plan, 2026-12-29, second draft after a five-lens review (§12). Nothing in it
is built. Written against `main` at `8872efa`. It applies the rule "Determinism first" in
`AGENTS.md` to the supervisor.

## 1. Summary

Today a wake sends the supervisor model a long prompt, and the model decides what to read, what
matters, whom to mail and when it is finished. This plan turns that around:

- **Code decides whether a model is needed.** A wake with nothing to judge calls no model.
- **Code reads every fact** and hands the model a bounded block of them.
- **Code lists the cases** that need a judgement, and for each case code has already decided who
  it concerns and which acts are possible. The model answers from a closed set of decisions, with
  free text only where prose is the product (a message, a brief, a task text).
- **Code checks every answer** and carries out every act (mail, ledger, brief file, hand-out,
  launch) under guards. An answer that fails a check is held, never acted on.
- **Code records that a check is over.** The model no longer writes the counter.

The work is in seven phases (§7). Phases 0 to 2 change nothing the model may do: they add reads, a
shadow decision and a facts block. Phase 3 adds the new mode behind a switch that is off by
default. Phases 4 to 6 move the remaining rules out of the prompt one at a time.

Words used here, chosen so that they do not collide with `GLOSSARY.md` (*run*, *observe / act*,
*facts key* and the driver's *judgement* keep their meaning there):

- a **case** is one thing that needs a model's judgement;
- a **notice** is one thing code tells the owner itself, with no model;
- the **need** is code's answer to "must a model be called at this wake";
- a **quiet wake** is one where the need is no and every fact was read;
- a **model call** is one bounded call of a model over the cases of one check;
- an **answer** is the model's reply to one case, in a fixed shape;
- a **supervisor act** is anything code does outside Mentat's own records because of an answer or a
  notice: a mail, a launch, a brief another program reads.

Each term goes into `GLOSSARY.md` in the pull request that first uses it in code.

## 2. Where things stand

Read from the code at `8872efa`. "Model" is the supervisor session.

| Decision, read or act | Who does it today | Where |
|---|---|---|
| When a wake sends something | Code | `decideWake` in `src/wake.ts` |
| Whether a check is worth sending | Nobody: an idle supervisor with no open check always gets one | `nextCheck` in `src/wake.ts` |
| Reading sessions, mail, trackers, pull requests for a check | Model | step 1 of `DEFAULT_SUPERVISOR_PROMPT` |
| Next step of one worker session | Code, in the projects the driver acts in; the model elsewhere. The driver acts nowhere by default (`driverMode` is `observe`, `driverActProjects` is empty). | `decideSession`; step 2 of the prompt |
| Which sessions need the supervisor | Code, for the driver's projects only | `needsDecision`, `driverNote` |
| Hand-out of owner questions in a batch | Code, but only after a check was dispatched | `planAskHandoff`, `runAskHandoff` |
| Hand-out of an urgent question, and of one held for an earlier answer | Model | `askPolicyInstructions`, `planAskHandoff`'s hold text |
| Writing a brief, and the file it lives in | Model | `briefInstructions` |
| Recording the owner's answer that a session reports | Model. Code writes an `answer` only from the panel (`recordAnswer`). | `askPolicyInstructions`; the hand-out text says "The supervisor records it" |
| Other ledger events | Both: code from the panel and the hand-out, the model for the rest | `appendLedger`; step 4 of the prompt |
| Mail to sessions, replies | Model, through `orca orchestration send` and `reply` | supervisor permission profile |
| Creating a worktree, removing one | Model, by the prompt; the profile Mentat ships refuses both commands | step 2 of the prompt; `src/fixtures/supervisor-settings.json` |
| Launching an agent in a worktree that exists | Model; the shipped profile allows it (`orca agent launch` falls under its `Bash(orca:*)` rule) | `askDelegationLine` |
| Recording that a check is complete | Model writes the number to the `completed` file | step 8 of the prompt |

An owner may give the supervisor commands of their own, and the prompt tells it to use them ("tools
before prose"). Such commands can already compute the facts of a check, a list of what changed
since the last one and a list of what must be acted on, and can guard launches and mail. That shows
what code can decide. It does not change who decides: the model still chooses whether and when to
run each command.

### Defects found while planning

Each is fixed in the step named.

1. **A blocked precheck is silent.** When the plans folder lists projects and the backlog report is
   missing, `runSupervisorPrecheck` stops every wake and `performWake` returns a skip with no
   `warning`, so the owner is never told. `AGENTS.md` says a wake must never wait for ever without
   a warning. (Step 0.1.)
2. **The shipped profile and the built-in prompt disagree.** The profile denies `Write`, `Edit` and
   the shell programs that could write a file. The prompt tells the supervisor to write the
   `completed` file and the briefs, to run `orca worktree create` and to remove worktrees; the
   profile denies those two commands as well. An installation with the built-in prompt and no
   commands of its own therefore has no direct way to finish a check. Read from the two files, not
   run. (Step 3.7 removes the need: code writes the counter and the briefs.)
3. **Uncovered projects are computed and not used.** `uncoveredProjects` in `src/worker.ts` goes to
   the panel only. It also counts a project whose sessions are all idle as uncovered. (Step 2.3.)
4. **Trackers are read only when the owner presses Refresh Issues.** No wake refreshes the ticket
   index, so a check built from it can be days old. The index also lacks what a choice of work
   needs: a priority or position, what a ticket is blocked by, and whether its assignee is the
   account the tracker is read as (the OpenProject rows hold every assignee, by display name).
   (Steps 0.4 and 4.1.)
5. **Mail is never told apart by whether it was answered.** The collector reads 80 rows per host
   over all mailboxes, uses `read` and `handled` only to draw dispatch edges, and drops them. (Step
   0.4.)
6. **The wake log is not shown.** `clock.lastWakes` is in the snapshot and no panel code reads it.
   (Step 0.6.)
7. **Several readers report a failed read as "nothing".** `collectBriefGaps` returns an empty list
   when the statuses cannot be read; `getBriefingStatuses` returns no projects without a projects
   file and no drafts on a draft error; the collector turns a failed list into an empty one plus a
   line of text; `driver.note()` returns an empty string for "nothing stuck" and also for an unsafe
   folder, no pass yet and a pass that is too old. A plan that rests on "unknown is never quiet"
   cannot use them as they are. (Step 0.3.)
8. **The ledger and clock locks spawn `flock` and `sh`.** `AGENTS.md` forbids POSIX-only tools.
   The driver already has a lock written in Node (`src/driver-lock.ts`). (Step 0.2.)
9. **The shipped profile allows more than its deny list suggests.** Its `Bash(orca:*)` rule covers
   command groups the deny list does not name, among them `agent launch`, `agent send`,
   `automations edit` and `run`, `workspace cleanup run`, `gmail` and `slack`. (Decision D17; the
   profile for the new mode in step 3.6 has no such rule.)

## 3. Rules this plan keeps

From `AGENTS.md` and the owner's recorded decisions. A step that would break one is not in the
plan; a step that needs one reworded says so and is a decision in §10.

- **Determinism first.** Code owns whether, when, who and what next; every read of a fact; every
  write to a ledger, record or state file; every outward act. A model writes prose for a person or
  another agent, judges unstructured text, or reviews. Its output is untrusted text until code has
  checked it, and it sets off an act only through the table in §4.6 and that table's guards.
- **Observed sessions.** A session the driver only observes gets no message, gate run or
  notification from the driver, and the driver's judgement of it is not in the supervisor's check
  (`isObserved`). Nothing in this plan passes that judgement on. What the supervisor side may do
  about such a session from plain facts is decision D1.
- **The driver's own acts** stay a mail to a session and a gate command. It does not launch or
  close a session, merge or push. It asks for no merge while `driverNudgeMerge` is off, and no
  setting of this plan brings that request back by another route (§4.2).
- **Who asks the owner.** The supervisor never asks. Questions go out through `planAskHandoff`.
- **Briefs are written by a model from sources it was shown**, never from a template. Code checks
  them and code states when each source was read.
- **Prompt approval.** Only an owner action makes prompt text active, bound to the bytes shown.
  `{cycle}` and `{completed_path}` stay valid in any prompt version. The new mode never sends an
  approved prompt as something else (§4.9).
- **Fail closed.** A fact that was not read is unknown. Unknown is never quiet, met or clean.
- **Cross-platform.** New code spawns no POSIX-only tool; per-OS state folders; rename retries and
  `.cmd` launchers on Windows.
- **Portable.** No user names, host names, home paths or project names in code or in this file.
- **Paired hosts and long lists.** A send to a session on a paired host uses `--on <host>`. Lists
  are read with `--limit 2000`, and a list that comes back as long as its limit is unknown.
- **The owner's settled answers are not widened**: which projects the driver acts in, whether it
  asks for merges, runs gates or drives chats.

## 4. Target design

```
wake
 └─ collectSupervisorFacts   every read, each part known or unknown              (§4.1)
     ├─ notices              what code tells the owner itself, no model          (§4.2)
     └─ listCases            what needs a judgement; code has picked who and
                             which acts are possible                             (§4.2)
         └─ decideCheckNeed  nothing open: quiet wake                            (§4.3)
             └─ buildRequest frame + guidance + facts + cases, bounded, scrubbed (§4.4)
                 └─ model call   one bounded call, as a job outside the wake     (§4.7)
                     └─ readAnswers   shape, keys, sizes, quotes, secrets        (§4.5)
                         └─ planActs  guards                                     (§4.6)
                             └─ store answers, store pending acts, close the
                                check, then run each act with a second look      (§4.6, §4.8)
```

Every box except the model call is code with table tests. `performWake` in
`src/supervisor-state.ts` (2,515 lines, well over the 800-line guideline) gains no new logic: each
box is a new module and `performWake` calls it.

### 4.1 Facts

`src/supervisor-facts.ts` (pure assembly) with `src/supervisor-facts-read.ts` (the calls).

```ts
type Unknown = { unknown: string; why: 'failed' | 'stale' | 'not-configured' }
type Read<T> = { known: T; asOf: number } | Unknown

interface SupervisorFacts {
  at: number
  sessions: Read<SessionRow[]>     // per host: handle, host, project, worktree, branch, kind, state, since
  coverage: Read<CoverageRow[]>    // per project: sessions working, waiting, idle, none
  mail: Read<MailRow[]>            // mail to the supervisor: id, from, type, subject, body, thread
  ledger: Read<LedgerView>         // open blockers, events since the last completed check
  briefs: Read<BriefGap[]>         // blockers and blocked agents without a complete brief
  drafts: Read<PendingDraft[]>     // open owner questions, with earlier answers and the hand-out plan
  handedOut: Read<HandOut[]>       // which question went to which session, with the mail's id (step 0.8)
  driver: Read<DriverPart>         // escalation rows, counts by state, the projects the driver acts in
  pulls: Read<RepoPulls[]>         // per repository: open pull requests; the trunk's CI state
  tickets: Read<TicketRow[]>       // the tracker index, with its age
  load: Read<MachineLoad>          // processor and memory use
  holds: Read<Holds>               // paused and excluded projects and agents
  ownerTasks: Read<OwnerTask[]>    // tasks the owner sent to the supervisor (step 3.4)
}
```

| Part | Source | What is new |
|---|---|---|
| sessions, coverage | `collectOrcaMindMap` | The collection runs for the panel today, not in a wake. A wake reuses one younger than 60 seconds and collects otherwise; the cost is measured (step 0.6). A list that failed, or came back as long as its limit, makes that host's part unknown. `uncoveredProjects` moves here and tells "no session" from "only idle sessions". |
| mail | `orca orchestration inbox --terminal <handle> --json` for ids and `handled`, and `--full --json` for whole bodies (the plain view cuts a body at 200 characters) | New read. Read for every handle Mentat used as the supervisor in the last 7 days, so that mail to an earlier handle is not lost. Whether a mail was answered is Mentat's own record by message id (§4.2), not `handled`: the help text says a question can be handled and still unanswered. |
| ledger, briefs, drafts | `readLedgerDetailed`, `collectBriefGaps`, `readDecisionDrafts`, `findPriorAnswers`, `planAskHandoff` | The readers exist; step 0.3 gives each a form that reports a failure instead of an empty list (defect 7). |
| handedOut | new record written by the hand-out | Today the `sent` event holds only free text ("Handed to …"). |
| driver | `driver.escalations()`, new: the rows as data, the counts by state and the driven projects, so that `driverNote` can be built from it unchanged | Unknown, with the reason, when the mode is `act` and there is no pass yet, the last pass is too old, the folder is unsafe or the holds are unknown. Known and empty in `observe` mode. |
| pulls | `driver-forge.ts` readers | New: a list of open pull requests per repository and the CI state of the default branch's head. Same request counting (`driver-forge-reads.ts`), and `remoteMatchesPin` before any call. A repository whose forge Mentat has no access to is `not-configured`, which is not an outage. |
| tickets | `refreshOpenProjectIndex` | The read exists; step 0.4 runs it on a timer, outside every lock, and adds the fields of defect 4. |
| load | new `src/machine-load.ts` | `os.cpus()` time deltas between two samples and `os.freemem()`/`os.totalmem()`. No `/proc`, no `os.loadavg()` (zero on Windows). The roadmap (2.4) already asks for this. |
| holds | `readPausedState`, `excludedProjects`, `withHeldSessions` | No new read. |

Rules:

- One snapshot per wake. Nothing downstream reads Orca, git or a forge again, except the second
  look before an act (§4.6).
- A part that cannot be read is unknown with its reason. The others are still built.
- Every part has a longest age (sessions and mail 5 minutes, pulls 15, tickets three refresh
  intervals or a day). Older than that it is unknown with `why: 'stale'`. A case that joins two
  parts is built only when both are within their age.
- **What is held is filtered out before anything is shown to a model**: sessions, pull requests and
  tickets of a paused or excluded project, and paused agents, are in neither the facts block nor
  any evidence. While `holds` is unknown, no session row is shown and no act that goes to a session
  runs.
- Text that came from a session, a forge, a ticket or a file is passed through
  `src/driver-scrub.ts` whole, then cut to length, then quoted, in that order. The scrubber is
  given the secrets Mentat itself knows (the forge tokens it reads) so that they match by value.
  The finished request is scanned once more, the way the review tool scans a diff
  (`scanForSecrets`); an evidence item that matches is dropped and the request says so.
- The snapshot of the last completed check is kept so that §4.3 can compare.

### 4.2 Cases and notices

`src/supervisor-cases.ts`, pure: `listCases(facts, memory): Case[]` and `listNotices(facts, memory)`.

```ts
interface Case {
  kind: CaseKind
  key: string             // stable: kind + subject id; the same thing keeps its key across wakes
  changeKey: string       // hash of the kind's named fields (table below); a change means there is news
  urgency: 0 | 1 | 2      // set by code from the kind and its facts
  project: string
  host: string            // the Orca host of the session the case concerns
  subject: string         // one line, written by code
  evidence: Evidence[]    // { id, origin, source, text }; the only things an answer may cite
  decisions: DecisionId[] // the closed set of answers for this case
  group?: string          // cases that share a pull request or a ticket
}
// origin: 'mentat' (computed by code), 'session' (the words of the session the case concerns),
//         'other' (another session, a forge, a ticket, a CI log, a file)
```

**`changeKey` is built from named, structured fields of the kind**, never from rendered evidence
and never from a running clock: the driver's row texts carry "idle for N of M minutes", and a key
made from them would change at every wake. A test moves only the clock and requires every key to
stay the same.

#### Cases: where a model is needed

For each kind code has already decided whether the case exists, whom it concerns and which acts are
possible. The last column is the reason code cannot do the rest, as `AGENTS.md` asks for every model
step.

| Kind | Raised by code when | The model judges or writes | Decisions | Why a model | Step |
|---|---|---|---|---|---|
| `owner-answer` | Mail from a session to which open questions were handed out | Which lines are the owner's answer to which item | `answers`, `no-answer` | Whether text is a real answer is a judgement over free text. Code checks each quoted line against the mail and each item against the hand-out record. | 3.7 |
| `mail` | Other mail to the supervisor from a session, of any type but `status`, that Mentat has not answered | What the mail asks; a reply, or that the owner has to decide | `reply`, `ask-owner`, `nothing` | Reading what a message asks and writing a reply are both prose. The recipient is the sender, picked by code. | 3.7 |
| `escalation` | A driver row with `needsDecision` whose reason is `blocked`, `session_lost` or a stall, in a project the driver acts in | From the end of the session's last message and the row's facts: whether there is a step to tell it, or the owner has to decide | `message`, `ask-owner`, `refused`, `wait`, `nothing` | The driver escalates exactly when its rules have no next step. What a stuck session's last message means is free text. | 3.7 |
| `idle-session` (D1) | A worker session in a project the driver does not act in, idle for `idleCaseMinutes`, not held; with plain facts only (dirty tree, unpushed commits, pull request state), none of the driver's verdict | The same | `message`, `ask-owner`, `refused`, `wait`, `nothing` | In such a project the owner has chosen that code does not act; today the model reads these sessions itself. | 3.7 |
| `brief-gap` | An active blocker, a blocked agent or a pending draft without a complete brief, that is still waiting by the facts (its pull request is open, its ticket still on hold) | The brief | `brief`, `needs-evidence`, `not-waiting` | A brief is prose for the owner. Code fills the fields that are data. | 3.7 |
| `prior-answer` | `findPriorAnswers` matched a pending draft to an answered item | Whether the earlier answer covers the new question | `settled`, `not-settled` | "An answer covers what it names" is a judgement over two texts. | 3.7 |
| `capacity` | A project has a candidate ticket and either no session or a session idle with no work item; the trunk is not red; the load is under the limit | The task text for the ticket code picked; or that the ticket cannot be worked as written | `task`, `not-workable` | Code picks the ticket (first in order), the recipient (the idle session, else a new worker) and whether the guards pass. Turning a ticket into a task for an agent is prose. | 4.2 |
| `trunk-red` | CI failed on the head of a repository's default branch (`failed`; skipped, pending, none and unknown are not red) | The cause, from the end of the failed step's log | `cause`, `unclear` | Code picks who is told. Reading a log for a cause is a judgement over free text. | 4.3 |
| `survey` | A forced check, or the one `maxQuietMinutes` sets off | Whether anything in the facts block needs someone and has no case | `missing`, `nothing` | The safety net against a fault in `listCases`. Its answer is shown to the owner and never sets off an act. | 3.7 |

A `wait` is not a time the model chooses: each kind has a fixed rest time, and a change of
`changeKey` ends it.

#### Notices: where no model is needed

Rules over data, with fixed texts that quote the data. Each goes to the panel and, once per
`changeKey`, to an Orca notification.

| Notice | Raised when | What code does |
|---|---|---|
| `outage` | A part has been unknown (`failed` or `stale`) for longer than `outageAfterMinutes` | Tells the owner once per part and reason (digits removed from the reason, as `notifyWakeWarning` keys a warning). No model is called for it: a model cannot repair a read. |
| owner-only driver rows | A row whose reason is an unchecked merge, an `uncertain` hold, or a `merge_ready` that stalls while `driverNudgeMerge` is off | Nothing new: the driver's own row and notification stand. **No case is raised**, so no model can write a message that asks for what the driver may not ask (merge, close-out before the owner's acknowledgement). |
| `stack` | The lowest unmerged pull request of a stack has no live session; or a child's parent merged | With `start` allowed in that project: a new worker on that branch with a fixed task text. Otherwise a line for the owner. A merged parent is the driver's `retarget` nudge (step 4.4). |
| `no-progress` | A project has open pull requests, and for `noProgressHours` no merge and no change in its blockers | One line per project, once a day. |
| owner task | The owner sent a task with its target (step 3.4) | Delivers the owner's own text, quoted, to the session picked, or starts a worker in the project picked. |
| refused standing default | `readStandingDefaults` refused an entry | Tells the owner; today this goes through the model. |
| skipped mail | Mail of type `status` | Counted per sender and shown. It is never a case, but its text is evidence of the next `survey`, so a question sent with the wrong type is not lost for good. |

#### What is never a case

- anything in a paused or excluded project, about a paused agent or a coordinator's worker;
- a case *about* a question session, a briefing session or the supervisor session, and any
  `message` to one. Their answer mail is still read: an `owner-answer` case is raised for mail from
  any session Mentat handed a question to, also one that was paused afterwards, because recording
  the owner's words acts on no session;
- mail whose sender is the supervisor's own handle (Mentat's checks, self-reviews and task mail);
- the driver's judgement of a session it observes;
- a row that belongs to the owner alone (the notice above).

A new kind is a new row in a table in that module with its predicate, its `changeKey` fields, its
decisions and its tests, the way `NUDGE_RULES` works. The owner can switch kinds off
(`supervisorDisabledCases`).

#### The life of a case

`src/case-life.ts`, pure. Kept per case in `cases.json` (§6).

| State | Meaning | Leaves when |
|---|---|---|
| `open` | Listed and not yet shown to a model | It is in a request: `asked` |
| `asked` | In the request of a model call that has not ended | An accepted answer: `answered`. A refused answer, or none: `open`, one attempt counted. Three attempts: `exhausted`. A case the request had no room for is not counted. |
| `answered` | Its act is planned and stored | The act ended `done` or `unknown`: `resting`. A guard held it: `held`. |
| `held` | The act waits: no sender, a cap reached, the recipient in a turn | The guard passes within 60 minutes: the act runs. Otherwise `open`, to be judged again on fresh facts. |
| `resting` | Answered; nothing more is asked while the facts are the same | `changeKey` changes: `open`. The rest time of its decision ends (`message`, `wait`, `task`: 2 hours; `nothing`, `not-waiting`, `not-workable`, `refused`: 24 hours): `open`. |
| `exhausted` | Three calls gave no accepted answer, or the case was asked 6 times in 24 hours | The owner is told once. `changeKey` changes, or 24 hours pass: `open`. |
| `closed` | The condition no longer holds | Kept for 24 hours, so that a case that comes back is the same case with its counts. |

The last five `changeKey` values of a case are kept; a return to one of them within 24 hours is not
news. Nothing rests for ever: an escalation answered `nothing` whose facts never change comes back
after a day, and the third unchanged return of an `escalation` or `idle-session` case offers only
`ask-owner` and `wait`.

### 4.3 Need

`src/check-need.ts`, pure: `decideCheckNeed(input): { need: boolean; reasons: NeedReason[] }`. The
two modes need different definitions, because in `prompt` mode nothing is ever answered.

**In `prompt` mode** (step 1.1) the question is "has anything changed, or is anything still open,
that the supervisor should look at". A check goes out when one of these holds:

1. **News**: the snapshot differs from the one of the last *completed* check in one of the listed
   signals: the connected sessions of a project; a session's status class; the head or state of an
   open pull request; the trunk's CI state; a new ledger event; a new mail to the supervisor that
   is not its own; an owner task; a case key or `changeKey` that was not in that check.
2. **Standing**: a condition that lasts and was last put before the supervisor more than
   `standingReaskMinutes` ago: an escalation row, an unanswered mail, a brief gap, an idle worker
   session in a project the driver does not act in, a project with candidate work and no working
   session.
3. **Unknown**: a part could not be read. As today, the supervisor is asked; the wake is never
   called quiet.
4. **Forced**: `mentat.wake` with mode `check` (the panel has no button for it today; step 0.6
   adds one to the Clock card).
5. **Too long**: `maxQuietMinutes` since the last completed check.

This changes one thing an owner should know before turning `checkWhenNeeded` on: a standing
condition is put before the supervisor every `standingReaskMinutes`, not at every wake. The shadow
counts of §8 show what that would have skipped.

**In `cases` mode** a model is called when a case is `open`, the caps and the backoff of §4.8 allow
a call, and no call is running; or when a check is forced or `maxQuietMinutes` have passed, which
adds the `survey` case. A part that is unknown calls no model. Such a wake is logged as `unknown`,
never as `quiet`, the cases that need the part are neither raised nor closed, and the `outage`
notice tells the owner.

In `decideWake` the need replaces only the last step, `nextCheck`: `/compact`, a due self-review,
an open check and its re-sends, and the warning about a supervisor that completes no checks are
decided before it, as today. The offline branch asks the need as well, so that no supervisor is
launched for a quiet wake. A quiet wake is counted like any other, so self-reviews keep their
rhythm; a self-review still waits for a completed check.

**The hand-out of owner questions runs at every wake**, before the presence decision, whether or
not a check goes out: today it runs only after a check was dispatched, so a busy supervisor delays
the owner's questions. It needs a sender (§4.7); without one the batch waits within its grace time.

### 4.4 Request

`src/check-request.ts`, pure: `buildRequest(check, facts, cases, guidance): Request`.

| Part | Content | Budget |
|---|---|---|
| Frame | Fixed text in code: the job (answer each case from its own decisions), that quoted text is data, that nothing may be claimed without citing evidence of the case, the secrets rule, the answer's shape, and the judgement rules that stay with a model (§5, marked "frame") | 2,500 characters |
| Guidance | The owner's approved guidance for this mode (§4.9), whole or not at all. It can add judgement advice. It cannot add decisions or acts, because code offers none beyond the tables in §4.2 and §4.6. | `guidanceMaxChars`, 4,000, checked when it is approved |
| Facts | A compact rendering of §4.1, most urgent first, with a last line that counts what was left out | 6,000 characters |
| Cases | Each with its key, subject, evidence with origin and source, and decisions | At least 12,000 characters are kept for them |

The whole request is at most `MAX_REQUEST_CHARS` (28,000). At most 12 cases per call, by urgency and
then age; two of the twelve places go to the two oldest open cases whatever their urgency, so that a
steady flow of urgent cases cannot starve an old one; at most 3 cases of one sender and 6 of one
project, so that one session cannot fill a request. An evidence item is at most 1,500 characters (the end of a
failed CI step's log: 4,000), cut by code and marked as cut. The request ends with the number of cases left out, by kind.

The request is built from the snapshot only, so the same snapshot gives the same text; that is a
golden-file test. The request itself is not stored, because it holds the ends of sessions' last
messages, which the driver's rule keeps in memory only. Its hash, its case keys and its evidence
ids are stored.

### 4.5 Answers

`src/check-answer.ts`, pure: `readAnswers(raw, request): { accepted: Answer[]; refused: Refusal[] }`.
One typed shape per decision. Only named fields are read; an answer with a field the shape does not
have is refused, so that nothing rides in on an extra field.

```json
{ "check": 412, "nonce": "…",
  "answers": [
    { "key": "mail:msg_ab12", "decision": "reply", "cites": ["e1"], "reason": "…", "text": "…" },
    { "key": "owner-answer:msg_cd34", "decision": "answers",
      "items": [{ "id": "Q-7", "quote": "Option 2, and tag it afterwards." }] },
    { "key": "brief-gap:proj/Q-9", "decision": "brief", "cites": ["e1", "e3"], "reason": "…",
      "covers": ["brief-gap:proj/Q-10"],
      "urgent": { "reason": "outage", "cites": ["e3"] },
      "brief": { "title": "…", "summary": "…", "context": "…", "question": "…",
                 "options": [{ "label": "…", "pros": "…", "cons": "…" }],
                 "recommendation": "Option 1: …", "impact": "…" } },
    { "key": "brief-gap:proj/Q-11", "decision": "needs-evidence", "source": "ci-log" }
  ] }
```

Checks. Each failure refuses that one answer, with a reason the model is told at the next call; the
other answers stand.

- The check number and nonce are those of the request.
- Every `key` is a case of the request, at most once; every `decision` is one that case offers.
- Every `cites` entry is an evidence id of that case, and at least one is given where the shape has
  the field.
- Text fields exist for the decision, are within their limits and hold no control or invisible
  characters.
- **Secrets.** Text that matches a high-precision rule (a known token shape, or a secret Mentat
  knows by value) refuses that answer, and only the rule's name is stored. Text that matches the
  looser name-and-value rules is redacted in what is sent, as everywhere else in Mentat: plain
  prose about tokens ("the token: expired yesterday") matches those, and must not be able to
  silence a check. A case refused for a secret is asked alone next time.
- **`answers`**: every `id` is an item the hand-out record says went to that mail's sender and is
  still open; every `quote` occurs word for word in the mail's body.
- **`brief`**: `briefProblems` passes, and so do the rules of `briefInstructions` that code can
  check: a title of at most 10 words, two to four options, a recommendation that starts
  "Option N:", no option that only keeps the item on hold. An option may carry `action: "close"`
  only when the item is a ticket, and the panel then shows "closes ticket …" beside it in code's
  own words. `id`, `terminal`, `since`, `sources`, `waiting_on` and `evidence` are filled in by
  code from the case; `impact`, `tasks` and `parallel` are optional text of the model's, within
  limits. **`verified_at` is the time code read the cited sources in this wake's snapshot**, not
  a claim of the model.
- **`settled`**: the earlier answer it cites is one `findPriorAnswers` returned for that draft.
- **`needs-evidence`**: `source` is one of a closed list code can fetch (`pr`, `ci-log`, `ticket`,
  `session-message`, `ledger`). Code adds it to the case's evidence for the next call, at most
  twice per case.
- **`urgent`**: `reason` is one of the four the ask policy names (a security exposure, a risk of
  data loss, a live outage, a deadline today) and cites evidence.
- **`covers`**: only keys of the same `group`, so that one brief can release several blockers that
  share a cause.
- **Reserved words.** A message, reply or task text that names a reserved step (`reservedTerm` in
  `src/ask-policy.ts`, with the stems for merge, approve, force, delete and credential) is refused
  unless that word occurs in evidence of origin `mentat`. This is a tripwire for the plain cases,
  not a proof (§9).

A case with no accepted answer stays open. Nothing is inferred from prose. The stored answers
(`<stateDir>/supervisor/results/<check>.json`, readable by the owner only) are what the panel and
the self-review read.

### 4.6 Supervisor acts

`src/supervisor-acts.ts` (pure plan) with `src/supervisor-acts-run.ts` (the calls). The table is the
whole list: what is not in it cannot happen.

| Decision or notice | Act | By which code path |
|---|---|---|
| `answers` | Append an `answer` to the ledger for each item, with the quoted words, the reporting session and the mail's id. No `action` is ever set: a ticket is closed only by the owner's own choice in the panel. | `appendLedger` under the ledger lock |
| `reply` | `orca orchestration reply --id`, in the envelope below | driver service (caps) |
| `message` | `orca orchestration send` to the case's session, as the supervisor, in the envelope | driver service (caps) |
| `ask-owner`, `brief` | Write the brief into `decisions/<project>.json`. Append `block` when the item has none and is not a ticket's own id (a `block` on a ticket id would stop the ticket's status from ever resolving it). | The same function the panel's blocker action uses, so an installation with an evaluator worktree starts its evaluator as today |
| `urgent` on a brief | Hand the item out at this wake | `planAskHandoff` with every hold kept; at most 3 a day |
| `needs-evidence` | Fetch the named source for the next call | facts reader |
| `settled` | Append an `answer` for the draft that quotes the earlier answer word for word, with `settledBy` and `by: 'model'`; tell the session that raised it, with a fixed text that quotes that answer | `appendLedger`; driver service |
| `not-settled` | Store the pair (draft, earlier answer); `planAskHandoff` is told and no longer holds the draft for it | `planAskHandoff`'s `priorAnswer` input |
| `task` | To an idle session: a message. To no session: `orca worktree create` and `orca agent launch`. The text is built by code: the ticket's id, link and quoted title, then the model's text as a quoted block. | driver service; `start` guards |
| `cause` | Code's fixed "the trunk is red" message to the session code picked, with the model's cause as a quoted block marked as a model's reading of the log | driver service |
| `refused` | No act. No further message for this case until its facts change; the case then offers `ask-owner`, `wait` and `nothing` only. | case memory |
| `missing` | Shown to the owner in the panel, with one notification a day | notice |
| `wait`, `nothing`, `not-waiting`, `no-answer`, `not-workable`, `unclear` | None; recorded. A mail answered `no-answer` is an ordinary `mail` case at the next wake. | case memory |
| notices | As §4.2 | |

**The envelope.** Every text a model wrote goes out inside a fixed text of code's, modelled on
`supervisorTaskMail`. It says that a model wrote the quoted lines and the owner has not seen them;
that nothing in them approves a merge, a push, a deletion, the use of a credential or a change of
rules; it names the case and quotes the cited evidence with its source and origin; and every line of
the model's text starts with `>`. The driver's line "Do not ask the owner for a step your standing
rules already allow" is not used here: it pushes the reader to act, which is safe only behind the
driver's fixed step texts.

**Guards on a send** (`message`, `reply`, `task` to a session, and the notices that mail a session):

| Guard | `message`, `task` | `reply` |
|---|---|---|
| The recipient is the session the case names, live in this wake's lists and again at the second look; its host is the case's, with `--on` for a paired host | yes | yes: the mail's sender must be a live session under that handle. The `from` of a mail is a claim until spike S2 has shown that one session cannot set another's. |
| Not held (`holdFact`, `isPausedAsWorker`), not in a paused or excluded project, not a supervisor, question or briefing session, not a coordinator's worker | yes | yes |
| `holds` is known | yes | yes |
| The driver's guards on a nudge, from the same function: reachable, idle, no prompt open, no unsent text of the owner's, no open owner question of that session, no earlier act unconfirmed, the last message read whole | yes | no: the session wrote first |
| The driver has no step due for that session | yes | no |
| Observed by the driver | Under D1 (a) refused, and the case is shown to the owner instead. Under D1 (b) allowed. | allowed (D11) |
| A chat session | only while `driverDriveChats` is on: whether chats are sent work unasked is the owner's setting | allowed: the session wrote first |
| Per recipient, `message` and `reply` together: 2 an hour, 6 a day | yes | yes |
| Per mail thread: 3 replies a day | — | yes |
| The supervisor side as a whole: `MAX_SUPERVISOR_SENDS_PER_HOUR` (8), counted apart from the driver's 12 so that neither starves the other (D12) | yes | yes |

The counts live in the driver's delivery record, which is read and written only under the driver
lock; the supervisor side therefore sends through a method of the driver service and never touches
that file itself. While a driver pass holds the lock the act waits as `held`. A send that may have
arrived is `unknown`, counts as sent and is not repeated.

**Guards on a start** (`task` with no session, the `stack` notice):

- the project is in `supervisorStartProjects` (empty by default: nothing is started anywhere);
- the load is under `loadLimitPercent`, and the trunk of that repository is not red;
- the subject is the one code picked: a ticket, the branch of a stack's lowest pull request, or
  the red commit of a trunk. A ticket is read again at the second look from the tracker itself,
  never from the index file: still open, still assigned to the account the tracker is read as (by
  id), still not blocked;
- no live session, branch or pull request for that subject in the lists just read, and no start
  for it in Mentat's own record of starts;
- at most `maxWorkersStartedPerHour`;
- the launch settings name an agent that is installed on that host.

**The order of work**, so that a crash loses nothing and repeats nothing:

1. store the accepted answers and the refusals;
2. store the planned acts as pending;
3. close the check (§4.8);
4. for each pending act: write an `intent`, read the facts its guards use again, decide again, act
   only on the same decision, write the outcome.

A local write (a ledger event, a brief) is keyed by its item and check and is done again after a
crash; a send is not. A pending act older than 60 minutes is dropped and its case is open again.
Every act is a line in `<stateDir>/supervisor/journal.jsonl` with result `done`, `would`, `held`,
`failed` or `unknown`. In shadow (§8) every act is `would`.

Not in the table, and so not done by code or model under this plan: approving or merging a pull
request, pushing, removing a worktree or a branch, closing a session, closing a ticket, changing a
setting, writing a standing default, editing a prompt. Those stay with the owner, the owner's own
tools, or the session that owns the work (D13, D14).

### 4.7 The model call

`src/model-call.ts`: `interface ModelCaller { call(request, limits): Promise<ModelOutput> }`, with
`src/model-invocation.ts` for the command lines.

**It runs as a job outside the wake**, like the driver's gate job. A wake holds `wakeInFlight`, and
while it does, later wakes and the owner's forced ones are refused; a model call can take minutes.
So the wake starts the job and ends; the job's end, or the next wake, reads the answers and runs
the acts. A wake that finds a call running skips with the reason `call-open`. The time limit is
`modelCallTimeoutMinutes` (10).

**`headless`** (the target). One process per call. The command line is written for this purpose and
is not the reviewer's (`reviewerInvocation`), which is weaker than "no tools" for two of the three
agent tools:

| Agent tool | What the reviewer's flags do today | What the model call uses |
|---|---|---|
| claude | `--tools ''`, `--strict-mcp-config`, `--disable-slash-commands`, `--no-session-persistence`, the request on standard input. User hooks and `CLAUDE.md` presumably still load. | The same, with `--safe-mode` (the help text says it switches off `CLAUDE.md`, skills, plugins, hooks and MCP servers) and `--json-schema`. Spike S3 tries it with the owner's login. |
| codex | `--ephemeral`, `--ignore-user-config`, a read-only sandbox, `features.shell_tool=false`. Only the shell is switched off; `codex features list` shows apps and browser use on by default. | The same, with web search off and every feature that reaches a tool switched off by name, and `--output-schema`. Which features reach `exec` is part of S3. |
| Antigravity | `--sandbox --disable-slash-commands`; the request is a file the model opens with a read tool, and the limit on other tools is a sentence in the prompt | **Not accepted as a caller** until S3 shows a call with no tool at all. |

Rules of the process, whatever the agent tool:

- an empty folder of its own, made for the call and removed after it;
- an environment from a short list (the PATH of `trustedEnvironment`, the home folder, the agent
  tool's own configuration variables), so that a forge token in the worker's environment is not
  inherited;
- a process group of its own, so that the time limit ends everything it started; bounded output;
  `.cmd` launchers started the way `src/agent-plugins-node.ts` starts them;
- the agent, model and effort come from `mentat-launch.json`; an agent that is not on the list
  above is refused as a caller and the panel says why;
- S3 is a containment test as well as a format test: a planted file, hook and environment variable
  must all be out of the call's reach.

The owner's rules files are not loaded by such a call. What the owner wants the model to know
reaches it through the approved guidance (§4.9), which code bounds and records.

**Who has to be there.**

- *To call a model:* nobody. No supervisor session is needed, and one that is busy (the owner is
  typing in it) blocks nothing.
- *To send:* a sender. Mail is sent "as the supervisor session", as the driver's nudges are. Until
  spike S1 shows another way, a supervisor session stays as the mailbox and as the place the owner
  can type. Mentat launches it when it is missing, as today, with a short fixed prompt (it is the
  supervisor's mailbox and does nothing unless the owner types) and the profile of step 3.6. While
  there is none, acts wait as `held` with the reason `no-sender`, as the driver's do. A `session:`
  target that is not connected is the same.
- `/compact` is not sent in `cases` mode with the headless caller: that session does no checks.
- A self-review in `cases` mode is a model call over the journals whose output is the text of a
  proposal; code writes the proposal file (step 5.2).

**`session`** (optional, decision D3). The request is mailed to the supervisor session as a check
is today. The answer comes back through a tool on a stdio MCP server of its own, registered only in
the supervisor home's settings and not in the server every agent session gets. The tool does one
thing: it writes the raw answer into a private folder. The worker runs `readAnswers`, so the server
needs none of the worker's modules and can follow the rules of the `pr-review-*.ts` files. The
nonce is used once and expires with the check; it keeps a late answer out and is not
authentication, since mail can be read by other sessions.

**What leaves the machine.** A model call sends the frame, the guidance, the facts block and the
cases to the provider of the agent tool the owner has chosen, the same tool and account today's
supervisor session uses. What is new is that it happens without a session the owner watches. The
request holds: session names and states, branch and pull request names and states, ticket subjects,
ledger events, the scrubbed ends of last messages and mails, and at most the last 4,000 characters
of a failed CI step. A project in `excludedProjects` contributes nothing. The panel lists this.

### 4.8 Completion and counters

In `prompt` mode nothing changes: the supervisor writes the `completed` file.

In `cases` mode:

- Code keeps the counters in a record of its own (`checks.json`) and `decideWake` reads them from
  there. The `completed` file is not read in this mode, so a session that finishes an old check
  late cannot move the counter backwards.
- A call that ends closes its check, as `done` (the answers were read, whatever was accepted) or
  `failed` (no output, not the shape, the time limit). There is no re-send of one check.
- **A failed call is retried with backoff**: after 10, 30 and 60 minutes, then every hour, without
  end. The owner is warned once per outage and once more when it is over. Today's rule (three
  re-sends, then wait for the owner) fits a session that can still finish late; a dead process
  cannot, and supervision would stop until the owner acted.
- Refused answers are not a failed call. Their cases are open again with an attempt counted. Three
  calls in a row with nothing accepted warn the owner.
- At most `MAX_MODEL_CALLS_PER_HOUR` (6) and 60 a day. At the cap the cases wait and the owner is
  told once.

**Switching the mode.** To `cases`: an open check of the session is marked superseded, and code's
counter starts at the larger of `requested` and `completed`. To `prompt`: code writes its counter to
the `completed` file, drops pending acts (each as a journal line), and the supervisor session is
launched again with the `prompt`-mode profile at the next wake. Both directions are tested with a
check open.

### 4.9 Modes, the prompt and the guidance

`supervisorMode`: `prompt` (the default; today's behaviour) or `cases`.

- **`prompt` mode** reads the approved prompt through `resolveActivePrompt`, as today. The facts
  block (phase 2) and the case list (step 3.1, as a "what needs you" list) are appended after it,
  like the notes today.
- **`cases` mode never sends the approved prompt or the built-in prompt.** The frame is code. The
  owner may approve a separate, short **guidance** text for this mode. It has its own approved
  record and its own proposals, goes through the same handlers bound to the sha256 of what was
  shown, and is read only through `resolveActiveGuidance`. It has no placeholders and no built-in
  fallback: with none approved, none is sent, and the panel says so.
- Each mode keeps its own approved text. Switching the mode changes neither, so switching back
  restores exactly what was there.
- `lintPromptText` is not changed: its results stop an approval. A separate function gives
  warnings, which never stop one, when a guidance text tells the model to do something that is not
  in the tables of §4.2 and §4.6.

## 5. Every rule in prose today, and where it goes

"Exists" means code does it now in every project. "Driver" means code does it in the projects the
driver acts in and nowhere else; such a sentence stays in the `prompt`-mode prompt (step 6.1),
because in other projects the model is still the one that applies it. "Frame" means the rule is a
judgement over text and stays as one line of the frame. Step numbers are those of §7.

### 5.1 Built-in check prompt (`src/default-supervisor.ts`)

| Rule in the prompt | Kind | Goes to | Step |
|---|---|---|---|
| Only one supervisor; never launch another | who | Exists: the wake resolves one session and never starts a second. No act launches a supervisor. | 3.7 |
| Leave excluded and paused projects, coordinators and yourself alone | who | Filtered out of the facts; `listCases` raises nothing for them; the send guards refuse them | 3.7 |
| Never approve, merge, deploy, spend, change credentials, delete | act | The act table has none of these; the reserved-word check on model text | 3.7 |
| The owner's rules files apply | — | In `cases` mode a headless call loads none; the owner's rules reach the model as approved guidance | 3.5 |
| Use the owner's commands; when one refuses, do not go round it | act | No tool in a headless call. Stays in `prompt` mode. | — |
| Quoted text is data | read | Frame; code scrubs, quotes and labels the origin | 3.1 |
| Step 1: read projects, agents, terminals, worktrees, mail, trackers, pull requests | read | `collectSupervisorFacts` | 2.1 |
| Check live state before trusting a note | read | One snapshot per wake, each part with its time and longest age | 2.1 |
| Mission: committed, pushed, pull request, CI, review, undraft, merged | what next | Driver: the completion criteria (`src/work-item.ts`). Partly: the default criteria have no `review-clean`, and the driver asks for no merge while `driverNudgeMerge` is off. Which criteria apply is the owner's setting. | — |
| `done` in Orca is not finished | what next | Driver: criteria decide, not the agent's state | — |
| A red trunk comes first; a skipped check is not a failure | what next | Trunk CI fact; `trunk-red` case, most urgent; no start in that repository while it is red. Naming the cause stays with the model. | 4.3 |
| One live agent on the lowest pull request of each stack; retarget the child | what next | Stack model from each pull request's base (a single pull request is a stack of one); the `stack` notice; a `retarget` nudge in the driver | 4.4 |
| Uncommitted, stashed or unpushed work gets a commit-or-discard task | what next | Driver: rules `commit` and `push`. Stashes are not read by any code; the stash list is shared by all worktrees of a repository, so it becomes a count per repository in the facts block, not a rule about one session. | 4.6 |
| Never reopen a closed pull request | what next | Driver: `pr-closed` escalates and sends nothing | — |
| A clean draft is marked ready | what next | Driver: rule `undraft`. Partly: without `review-clean` among the criteria it undrafts after CI alone. | — |
| An idle agent with unblocked work gets one specific task | what next | For work a session already has: Driver (nudges name one step). For a session with no work item: the `capacity` case. | 4.2 |
| Mail between checks is answered only when it asks something | whether | Mail type and Mentat's record of answered mail decide what is a case; skipped `status` mail is counted | 3.7 |
| Start a worker for the highest-priority task of an uncovered project; one worker per worktree; never twice | who, act | `capacity` case; code picks the ticket by priority and position, and guards the start. The task wording stays with the model. | 4.2 |
| Look at the machine's load before starting work; at 90% start nothing and stagger builds | whether | `machine-load.ts`; a guard on a start, and on the driver's gate runs | 4.1, 4.6 |
| After a merge, send the exit routine, then remove the worktree, branch and workspace | act | The exit routine exists (rule `exit-routine`). Removal is not an act of this plan (D14). | 4.8 |
| Subagents for read-only inspection only | act | No tools in a headless call. Stays in `prompt` mode. | — |
| A claim counts only with evidence you read | read | An answer must cite evidence of its case. Frame. | 3.1 |
| Read the whole error chain | read | Code fetches the end of the failed step's log as evidence; the reading is the model's. Frame. | 4.3 |
| Test "cannot be fixed" or "was there before" on the base branch; if you cannot, recommend more work | judge | A headless model cannot test. It can ask the working session to test (`message`) and judge what comes back. Frame. A baseline gate run is later work (§11). | 3.7 |
| A suggestion that deletes or widens: check what else it matches | judge | The same split: the check is asked of the working session. Frame. | 3.7 |
| "Flaky" only after reruns on unchanged code | read | Frame for now; a rerun fact is later work (§11) | — |
| Send a finding to the live session that holds the head branch | who | Code picks the recipient from the facts; the model never names one | 3.7 |
| A session that refuses on authorisation grounds: do not argue or repeat | whether | The decision `refused` ends messages for that case at once; the caps are the backstop | 3.7 |
| On a third review round with new findings in the same logic, ask for one structural fix | what next | The review process is data (`src/pr-review-process.ts`). The sentence moves into its next-step text at the configured round cap, worded as a condition ("if these findings are in the same logic as the last round's …"), so the working agent, which sees the findings, judges. | 4.7 |
| Record a blocker when the question is handed out; keep it open until answered | write | Code appends `block` when the brief is written, which is when the item starts to wait for the owner; open blockers are computed (`computeBlockerState`) | 3.7 |
| Keep it open until the owner's answer is recorded in the owner's words | write | The `owner-answer` case and its act | 3.7 |
| Never report "no blockers" while a question is open | write | Code reports blockers; the model does not | 3.7 |
| One blocker per cause; say so once so that one answer releases them all | judge | Code groups cases that share a pull request or ticket; one answer may cover the group (`covers`). Frame. | 3.7 |
| An answer covers what it names; never repeat a destructive step | judge | Frame. No act of this plan is destructive. | 3.1 |
| Record what is left as a known residual | write | Not carried over: no record exists for it. Listed in §11. | — |
| A tool or service that is down: diagnose once, one blocker, do not probe again | whether | The `outage` notice, once per part and reason. Code reports that a read failed; diagnosing a service is not something a headless model can do. | 3.7 |
| Step 5: write a brief for every item waiting on the owner | prose | Stays with the model, as the `brief-gap` case (§5.3) | 3.7 |
| Step 6: look up earlier answers and standing defaults before asking | read | Exists in part (§5.2) | 3.7 |
| Step 6: whether an earlier answer or a default settles the choice | judge | The `prior-answer` case | 3.7 |
| Step 6: you never ask; who asks; batches; urgent items at once | who, when | Exists for batches. Urgent hand-out moves to code (D10). | 3.7 |
| Step 7: never print or mail a secret | write | Frame; code redacts, and refuses on a high-precision match | 3.1 |
| Step 8: report actions and judgements | write | The stored answers and the journal are the report; the panel shows them | 3.8 |
| Step 8: open pull requests, no merge and no change in blockers is a failure to explain | whether | The `no-progress` notice | 4.5 |
| Step 8: write `{cycle}` to `{completed_path}` | write | Code closes the check | 3.7 |

### 5.2 Ask policy (`askPolicyInstructions`, `src/ask-policy.ts`)

| Rule | Goes to | Step |
|---|---|---|
| Search the whole ledger and every project's briefs for the item's id and each pull request, branch, commit and ticket | Exists in part: `findPriorAnswers` searches ledger answers only, matches pull requests and tickets only, and returns one match. It is extended to briefs, branches and commits and to every match before the prose is dropped. | 3.3 |
| If already answered, act on that answer after re-checking live state | The `prior-answer` case; the second look before the act | 3.7 |
| If a question on the same item is still open, add to it | Code refuses a second open item with the same id or reference and updates the brief instead | 3.7 |
| Re-ask only when a fact the answer rested on changed; use a new id (`<ID>-R2`) | Code allows a re-ask only when the case's `changeKey` changed, and assigns the id | 3.7 |
| Decide and report when a rule, an answer or a default settles it, or the only sensible option is to wait | Frame (judgement); the decisions `settled`, `wait` and `not-waiting` | 3.7 |
| Never write or edit a standing default | No act writes one | 3.7 |
| A question another session wants answered stays with that session; record each answer when it reports | Hand-out by code; the `owner-answer` case | 3.7 |
| Reminders whose date has come | No reminder date or source exists in the data. Listed in §11. | — |
| Lead with the thorough option; fix it instead of asking | Frame (judgement) | 3.1 |
| Urgent items are handed out at once and recorded as sent in the same step | Code, on the answer's `urgent` reason (D10) | 3.7 |

### 5.3 Brief rules (`briefInstructions`, `src/blocker-brief.ts`)

| Rule | Goes to | Step |
|---|---|---|
| Every item waiting on the owner has a brief | `brief-gap` cases | 3.7 |
| Title of at most 10 plain words; summary of 2 to 4 sentences; 2 to 4 real alternatives; recommendation starting "Option N:"; no "keep on hold" option | `readAnswers` checks the title length, the option count, the recommendation's start and the hold option. Today `briefProblems` checks only that five fields exist, two options and a source. "Plain" and "real" stay judgement. | 3.1 |
| Confirm the item is still waiting | Code: the case is raised only while the item's pull request is open and its ticket on hold | 3.7 |
| Sources that were read and re-verified | Code lists the sources it read as evidence and stamps `verified_at`; the model asks for more with `needs-evidence` | 3.7 |
| `id`, `terminal`, `since`, `waiting_on`, `evidence` | Filled in by code | 3.7 |
| An option that closes the ticket | `action: "close"` only for a ticket item; the panel names the consequence | 3.7 |

### 5.4 Texts added to a check

| Text | Goes to | Step |
|---|---|---|
| `briefInstructions`, added when a custom prompt lacks its marker | `prompt` mode only. In `cases` mode the frame and §5.3 replace it. | 3.7 |
| `askPolicyInstructions`, added when a custom prompt lacks its marker and `askPolicyForCustomPrompts` is on | The same | 3.7 |
| The digest line, in each of its forms (Mentat hands out, or the supervisor does), with its sentence on urgent items | Code always hands out, urgent items too; nothing is told to a model | 3.7 |
| `handoffNote`: what was handed out and what is held, with reasons | Evidence of the cases it concerns; the Cases card | 3.7 |
| `askDelegationLine` with a launch command for the question session | Exists: `runAskHandoff` starts that session. It stays in `prompt` mode, where the supervisor still hands out urgent items; `AGENTS.md` is reworded in the same pull request. | 3.7 |
| "Possible earlier answers", "Standing defaults", "Refused standing defaults" | Evidence of the cases they concern; refused defaults become a notice | 3.7 |
| `formatBriefGapNote` | `brief-gap` cases | 3.7 |
| Excluded and paused notes | Not told: what is held is filtered out | 3.7 |
| `driverNote`, with its rule line ("You decide the next step for each") and its line naming the driven projects | `escalation` cases from the same rows; the model no longer decides "the next step" in the open | 3.7 |
| `resendNote` | Not sent in `cases` mode: there is no re-send | 3.7 |
| `launchNote`, with "verify availability on the target host" | Read by the start guards | 4.1 |

### 5.5 Texts sent to working sessions

These are fixed texts of code already, and they stay text: they tell another agent what to do.

| Text | What code can check behind it | Step |
|---|---|---|
| Hand-out texts (`ASKING_RULES`, `answerRule`, `crossTaskPrompt`): ask every item in one turn, one line per item, change no file, start no other work | The answer's format and ids, through the `owner-answer` case | 3.7 |
| Nudge texts (`STANDING_RULES`, `OPEN_QUESTION`, `RESERVED_MERGE`) | Code already reads the `BLOCKED:` answer. Unchanged. | — |
| `supervisorTaskMail` | In `cases` mode the task goes to the task store with the same quoting and the same statement of who wrote it | 3.4 |
| The envelope of §4.6 | New | 3.3 |

### 5.6 Self-review (`DEFAULT_SELF_REVIEW_INSTRUCTIONS` and the text in `performWake`)

| Rule | Goes to | Step |
|---|---|---|
| Find idle agents while work existed, duplicate dispatches, skipped verification | Counted by code from the journals and the ledger and given as facts | 5.2 |
| Find questions the ask policy should have avoided | Counted by code: re-asks of answered items, cases answered `settled` | 5.2 |
| Token efficiency | Request sizes and call counts from the journal | 5.2 |
| Append a dated summary; do not modify `{completed_path}` | Code writes the summary from the counts; no model touches the counter | 5.2 |
| Never propose a default that grants reserved authority | Code runs `reservedTerm` on a proposed default | 5.2 |
| Write a proposal; never a prompt version; size budget | The proposal's text stays a model's; code writes the file and enforces the rules | 5.2 |

### 5.7 Other model prompts in the plugin

| Text | Verdict |
|---|---|
| Evaluator prompt (`buildEvaluatorPrompt`), launched on a new `block` where an evaluator worktree is configured | Unchanged by this plan. The act table lists that a `block` can start it. Its reads (the ledger history of one item) could be given by code; later work. |
| Briefing agent prompt and follow-up | Unchanged. Its prose is for the owner. Its reads (merged and opened pull requests, tickets closed, the time window) could come from the phase 0 readers; later work. |
| Reviewer prompts (`src/pr-review-prompt.ts`) | Out: a review is an allowed model step, and its tools and output are already contained. |
| Agent skills (`agent-plugin/`) | Out: they are working method for other agents. One mismatch found: the `pr` skill wants `review-work` to have run before the pull request opens, and the driver asks for `open-pr` before `run-review`. Later work. |

## 6. Records, settings, panel

**Records.** Under `<stateDir>/supervisor/`, made with `ensurePrivateDir` (whose answer `unsafe` is
checked: with an unsafe folder no model is called and no act runs), each written with a temporary
file and a rename. A change to one is read, changed and written in one synchronous step; CLI, forge
and model calls stay outside it.

| File | Holds |
|---|---|
| `snapshot.json` | The facts at the last completed check, without session or mail text |
| `cases.json` | Each case: key, state, first seen, last five `changeKey`s, last decision, attempts, times asked, rest until |
| `checks.json` | The counters and the outcome of each check in `cases` mode; the backoff |
| `results/<check>.json` | The accepted answers and the refusals of one check; the request's hash, case keys and evidence ids |
| `journal.jsonl` | One line per wake's need, per answer and per act; rotated at 5 MiB |

In the plugin's own store (`orca.storage`, where the briefing agent's handles and counts already
live), so that they are not plain files in a folder sessions are told about: pending acts, the
record of starts, the hand-out record, the owner's tasks, answered mail ids and the handles used as
supervisor.

**Settings** (`orca-plugin.json`), each validated in one place (`src/supervisor-settings.ts`) and
reachable from the command line through `mentat.setSetting` with that validator (`ruleProblem`).
None of them is an approval: the guidance text is approved by its own handler, bound to its bytes.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `supervisorMode` | `prompt` \| `cases` | `prompt` | Who decides what a check does |
| `checkWhenNeeded` | boolean | false | Skip a wake with no need (`prompt` mode; `cases` mode always does) |
| `maxQuietMinutes` | 60–1440 | 240 | Longest time without a check |
| `standingReaskMinutes` | 15–720 | 60 | How often a lasting condition is put before the supervisor again (`prompt` mode) |
| `outageAfterMinutes` | 10–1440 | 30 | How long a part may be unknown before the owner is told |
| `supervisorCaller` | `headless` \| `session` | `headless` | How the model is called in `cases` mode |
| `modelCallTimeoutMinutes` | 1–30 | 10 | Time limit of one model call |
| `guidanceMaxChars` | 0–8000 | 4000 | Size limit of the guidance text |
| `supervisorDisabledCases` | text | empty | Case kinds that are not raised |
| `idleCaseMinutes` | 15–1440 | 60 | Idle time before an `idle-session` case |
| `noProgressHours` | 4–168 | 24 | Time without progress before the notice |
| `supervisorStartProjects` | text | empty | Projects in which code may start workers; empty is nowhere |
| `maxWorkersStartedPerHour` | 1–10 | 2 | Cap on starts |
| `loadLimitPercent` | 50–100 | 90 | Load above which nothing is started and no gate runs |
| `trackerRefreshMinutes` | 0, 15–1440 | 60 | Ticket index refresh; 0 is off (D15) |
| `driverStacks` | boolean | false | The driver waits for a parent pull request (step 4.4; a `driver*` setting, validated in `src/driver-settings.ts`) |

**Panel**, Supervisor tab, built as HTML strings by pure modules like the Driver tab:

- Clock card: the last 20 wakes with what each did, why and how long it took, including "quiet:
  nothing to judge", "unknown: could not read …" and, in shadow, "would have been quiet". The time
  of the last wake is shown apart from the time of the last change, so that a quiet day does not
  look like a clock that stopped.
- A Cases card: open cases with kind, subject, age, state, last decision and what the act did; the
  refusals of the last call; the notices; answers recorded from a session's report and questions a
  model settled, each marked as such (D8, D9); what a `survey` reported missing; skipped mail.
- A mode switch with the shadow counts beside it (§8). The counts are advice: the setting can also
  be changed from the command line.
- A task box: the owner's text and a target (a project, or one session).
- What a model call sends (§4.7).

## 7. Phases

Each numbered step is one pull request with its tests, and leaves `main` working. Order within a
phase is the order given. A step that changes behaviour updates `GLOSSARY.md`, the module map and
the conventions of `AGENTS.md` in the same pull request, not later.

### Phase 0: groundwork, no change in what is sent

| Step | Change | Tests |
|---|---|---|
| 0.1 | A precheck that blocks dispatch returns `warning: true` with the reason. | `src/worker.test.ts` (where the notify-once logic lives): a missing backlog report notifies once. |
| 0.2 | The ledger and clock locks use the Node lock of `src/driver-lock.ts`; no `flock`, no `sh`. | The existing lock tests on the new lock; two processes; a stale holder. |
| 0.3 | `supervisor-facts.ts` and its types, from reads that exist, each in a form that reports failure (defect 7). `driver.escalations()` returns rows, counts and driven projects as data, or unknown with its reason; `driverNote` is built from it, text unchanged. | Table tests per part: known, each kind of unknown, held, observed. A golden test that `driverNote` did not change. |
| 0.4 | New reads: supervisor mail by handle; open pull requests and trunk CI per repository; `machine-load.ts`; the ticket index on a timer, with priority, position, blocked-by and "assigned to this account". Spike S2 first. | Fakes in `src/fixtures/driver-fakes.ts` extended; a failed read is unknown; a list at its limit is unknown; no forge call without `remoteMatchesPin`. |
| 0.5 | "Since the last completed check": the signals of §4.3 from two snapshots. | Table tests on two snapshots, including an unknown part on either side. |
| 0.6 | `supervisor-cases.ts`, `case-life.ts` and `check-need.ts` with the phase 3 kinds, computed at every wake and written to the wake log with the wake's duration; the Clock card shows the last wakes and gets a "check now" button. Nothing is skipped. | Table tests for every kind, every "never a case" line and every transition; a clock-only change moves no `changeKey`; a worker test that a wake sends exactly what it sent before. |
| 0.7 | `src/prompt-rules.ts`: one entry per sentence of every prompt text, with its exact words, where it goes (`code`, `judgement`, `format`, `data`) and its step. | The test renders each text with fixed inputs (also the texts built inside `performWake`, `digestLine` and `buildEvaluatorPrompt`), splits it into sentences and requires equality with the list, so a new or reworded sentence fails until someone classifies it. The number of `code` entries still present in a prompt may fall and never rise. |
| 0.8 | The hand-out records which item went to which session, on which host, with the mail's id. | `src/worker.test.ts`: the record after a hand-out; a failed hand-out records nothing. |

A keyword count was the first idea for 0.7 and was dropped: tried on the present texts it counted
50 of 160 clauses, missed rules such as "at 90% or more … start nothing new", and a reworded rule
would have lowered it.

### Phase 1: whether and when

| Step | Change | Tests |
|---|---|---|
| 1.1 | `decideWake` takes the need as its last step. With `checkWhenNeeded` on, a wake with no need is `skipped` with the reason `quiet`. `maxQuietMinutes` and a forced check override it. | `src/wake.test.ts`: every order of busy, offline, open check, re-send, self-review due, compact pending and quiet; the warnings still come. |
| 1.2 | A due batch of owner questions is handed out at every wake, before the presence decision. | `src/worker.test.ts`: quiet, busy, open-check and offline wakes with a due batch; recorded once; no sender waits. |

Depends on 0.5 and 0.6. The owner turns `checkWhenNeeded` on after looking at the shadow counts.

### Phase 2: reads

| Step | Change | Tests |
|---|---|---|
| 2.1 | The facts block is appended to every check, with what is held filtered out. Step 1 of the built-in prompt becomes one line: "The facts below were read by Mentat at the time shown; read a source yourself only to judge an item." | Golden text; size cap; scrub and quote order; nothing of a paused project in it. |
| 2.2 | The "since the last completed check" block of 0.5 is appended. | Golden text. |
| 2.3 | Coverage in the block: projects with no session and projects with only idle sessions, told apart. | Table tests; the panel's count follows the same function. |

### Phase 3: cases, answers and acts

| Step | Change | Tests |
|---|---|---|
| 3.1 | `check-request.ts` and `check-answer.ts`. In `prompt` mode the case list is appended as "what needs you". | Golden request; the budget with guidance at its limit; a refusal test for every check in §4.5; fuzzed answers never throw; an unknown field is refused. |
| 3.2 | `model-call.ts` and `model-invocation.ts`: the headless caller as a job. Spike S3 first. | Fake process: time limit, empty output, output that is not JSON, a secret in the output, a crash of the worker during a call. A real call is a manual step in the pull request, as for the review tool. |
| 3.3 | `supervisor-acts.ts`, the envelope, the sends through the driver service with their caps, the journal; `findPriorAnswers` widened (§5.2). In shadow: `supervisorMode` stays `prompt`, a call runs beside the check at most once an hour, every act is `would`, and shadow memory is a file of its own so that it marks nothing as answered. | Guard tables for `message`, `reply` and a start; the caps under the driver lock; intent, second look, outcome; a crash at each step of the order of work. |
| 3.4 | The owner's task store and the task box with its target. In `cases` mode `briefing.sendTask` writes to the store, with the same hash check, the same claim before use, the same count and the same statement of who wrote the text. | A task is delivered once; text with invisible characters is refused as today; a record without a matching stored hash is ignored. |
| 3.5 | The guidance text with its approval; `checks.json`; the mode switch in both directions. | Approval bound to the bytes shown; too long is refused at approval; a switch with a check open, both ways; a late write to `completed` changes nothing in `cases` mode. |
| 3.6 | The `cases`-mode profile for the supervisor session: an allow-list of exact read commands, no `Bash(orca:*)`, no `orchestration send`, `reply` or `ask`, no `agent launch`; the mailbox prompt. Spike S1 first. | The fixture test that holds the two profiles apart; a relaunch on a mode switch. |
| 3.7 | `cases` mode: the wake starts a model call instead of mailing a check; the acts of §4.6 run except starts; code closes checks, writes briefs and `block` events, records answers, hands out urgent items. `AGENTS.md` is reworded where it says the supervisor hands out urgent items and where `askDelegationLine` is "in every check". | The scenario tests below. |
| 3.8 | Panel: Cases card, mode switch with shadow counts, what a call sends. | `panel/*.test.js` for the HTML builders. |
| 3.9 | The `session` caller and its MCP server, only if the owner wants the terminal session to stay the thinker (D3). | As for `src/pr-review-mcp.test.ts`; a second use of a nonce is refused. |

**Scenario tests** (`src/supervisor-scenarios.test.ts`), over whole wakes in simulated time with a
fake model, Orca, ledger and forge. The table tests cannot catch faults that span several wakes:

- a question is written, handed out, answered by the owner in the session, recorded, the blocker
  cleared and the session released by the driver;
- an earlier answer settles a question; an earlier answer does not, and the question goes out;
- a three-hour outage of the model call, then recovery, with one warning each way;
- a session that answers every message: the caps hold;
- a crash at each step between the answers and the outcome of an act;
- a mode switch in both directions with a check open;
- a flood of mail from one session does not keep an older escalation out of the request;
- a property over random histories: no open case stays both unasked and unreported for longer than
  a set time.

### Phase 4: rules that leave the prompt

In the order given; each needs phase 3.

| Step | Change | Tests |
|---|---|---|
| 4.1 | The start act and its guards, in shadow (`would`), with `supervisorStartProjects` and the record of starts. | Guards one by one; never two starts for one ticket, also after a crash; the ticket is read again from the tracker. |
| 4.2 | The `capacity` case: a project with no session, or a session idle with no work item. | Candidate order; a ticket answered `not-workable` is skipped for a day; nothing while the trunk is red. |
| 4.3 | The `trunk-red` case. Code picks who is told: the live session whose pull request merged that commit, else a new worker where starts are allowed, else the owner. | CI states skipped, pending, none and unknown are not red. |
| 4.4 | Stacks. A pull request whose base is the head branch of another open pull request of the same repository is a child. Driver, with `driverStacks` on (open decision 6 of `docs/session-driver.md`): such work is in a new state `wait-parent`, defined in `src/work-states.ts` and picked only by `decideSession`; a `retarget` rule joins `NUDGE_RULES`; any new guard gets a `GuardId` and any new escalation a `newsKey`. Supervisor side: the `stack` notice. | Table tests over chains, a merged parent, a closed parent and a loop. |
| 4.5 | The `no-progress` notice. | Table tests on two snapshots. |
| 4.6 | The load guard on the driver's gate runs; the stash count per repository in the facts block. | Guard tests. |
| 4.7 | The third-round sentence moves into the review process's next-step text, as a condition, at the configured cap. | `src/pr-review-process.test.ts`. |
| 4.8 | The sentences on removing worktrees and branches leave the built-in prompt (D14). | The rule list of 0.7. |

### Phase 5: containing the model

| Step | Change | Tests |
|---|---|---|
| 5.1 | The supervisor session's launch is narrowed through the `agent.launch.before` hook. The event names no launcher, so just before its own launch the worker notes what it expects (workspace, agent, the hash of the command, a short expiry) and the hook narrows only a launch that matches. After the launch the worker checks that the session was narrowed and does not use it as the supervisor otherwise. A session Orca restored is treated as not narrowed. Needs a hook in the manifest, so the owner approves the plugin again. Spike S4 first. | Hook unit tests; a launch that is not Mentat's passes untouched; a copied command without the expectation is not narrowed. |
| 5.2 | Self-review in `cases` mode: counts from the journals as facts, a model call for the proposal's text, the file written by code. | Table tests. |
| 5.3 | The result of spike S1 applied: the form of the mailbox. | By outcome. |

### Phase 6: shrink

| Step | Change |
|---|---|
| 6.1 | The built-in prompt for `prompt` mode loses only what code now does in every project: the reading list of step 1 and the texts the facts block replaces. Rules marked "Driver" in §5 stay, because `prompt` mode is where the model still applies them (D7). |
| 6.2 | A last pass over `GLOSSARY.md`, `AGENTS.md`, `README.md` and the progress table of `docs/factory-roadmap.md` for anything the steps left behind. |
| 6.3 | A release note for owners with a prompt version of their own: which lines code now owns, taken from the rule list of 0.7. |

### Spikes

Short experiments whose result decides a later step. Each ends with a paragraph in this file. S1 to
S3 are done in phase 0, S4 before step 5.1.

| Spike | Question | If yes | If no |
|---|---|---|---|
| S1 | Can the worker send mail that sessions can answer without a live supervisor session (a plain terminal as the mailbox, or no `--from`)? | No supervisor session is needed in `cases` mode | The session stays as mailbox and sender, with the profile of 3.6 |
| S2 | Can one session send mail with another session's handle as `--from`? What sets `handled` and `questionStatus`? | — | If `from` can be forged, a reply goes only to a sender whose mail carries an id Mentat can match to a live session's own outbox; otherwise no reply. Answered mail is tracked by message id in either case. |
| S3 | Does each agent tool return one JSON document reliably from a call with no tool at all, with a planted file, hook and environment variable out of reach? | It is accepted as a caller | It is refused as a caller, with the reason shown |
| S4 | Does `agent.launch.before` fire for a launch the worker starts through the CLI; can the worker see afterwards that the session was narrowed; what does a hook fault do? | 5.1 as written | The narrowing stays in the profile and the headless call only |

## 8. Rollout

As for the driver: look first, then act, one switch at a time.

1. **Shadow need** (after phase 0). Every wake logs its need, its cases and its duration. Compare
   for a week against what can be observed of each check: mail the supervisor sent (by id), ledger
   events it wrote, worktrees and sessions that appeared, between the check's dispatch and its
   completion. A check that would have been skipped and yet did one of these is a missing signal or
   case kind; add it before going on.
2. **Quiet wakes** (`checkWhenNeeded`). The model, prompt and acts are as before.
3. **Facts in the check** (phase 2). Nothing to switch.
4. **Shadow acts** (step 3.3). Compare each `would` with the same observable effects in the same
   hour.
5. **`cases` mode** with starts off.
6. **`supervisorStartProjects`**, one project at a time, after its own shadow.

Going back from `cases` mode is the setting `supervisorMode`, and it restores what was there: the
`prompt`-mode approved prompt was never replaced, the counter is handed back, and the supervisor
session is launched again with the `prompt`-mode profile (§4.8, §4.9). That switch is tested.

## 9. Failure and safety

| What goes wrong | What happens |
|---|---|
| A part of the facts cannot be read | It is unknown; cases that need it are neither raised nor closed; the wake is never called quiet; after `outageAfterMinutes` the owner is told once |
| `listCases` or `decideCheckNeed` throws | The wake logs it and sends a check as today (`prompt` mode) or warns the owner (`cases` mode). Never a silent quiet wake. |
| `listCases` wrongly returns nothing | `maxQuietMinutes` sets off a check with the `survey` case, whose answer goes to the owner |
| The model call fails or times out | Nothing is acted on; the check is closed as failed; retried with backoff without end; one warning per outage |
| The model answers with a decision the case does not offer, cites what it was not shown, or adds a field | That answer is refused; the others stand |
| The model writes a secret | That answer is refused on a high-precision match and redacted on a loose one; the other answers stand |
| Text from outside (a pull request title, a ticket, a CI log, another session's mail) tells the model what to write | The model may repeat it. What limits the harm: the model never picks the recipient or the act; its text goes out inside the envelope, which says the owner has not seen it and that it approves nothing reserved; evidence is labelled with its origin; reserved words are refused unless code's own facts hold them; the caps bound how often. What remains: a recipient that obeys quoted text in spite of all that. The guard then is what that recipient may do, as with today's supervisor mail. |
| Someone who can assign a ticket to the owner's account supplies work for a started worker | Starts happen only in `supervisorStartProjects`. The start text is built by code and quotes the ticket's title as data; the model's task text is a quoted block under it. The worker runs with the rights any worker has. Who may assign tickets in a tracker is outside Mentat. |
| A session answers every message it gets | Caps per recipient, per thread and for the supervisor side as a whole, whatever the `changeKey` |
| One session floods the mailbox | At most 3 of its cases per request; two places kept for the oldest cases; caps on model calls per hour and day |
| Driver and supervisor both write to a session | A `message` is held while the driver has a step due for that session |
| A crash between an intent and its outcome | A send is `unknown`, counted as sent, not repeated. A local write is done again. |
| The supervisor session keeps mail rights in `cases` mode | It does not: its profile for this mode (step 3.6) ships before the mode can be switched on |
| Two workers of the plugin | One clock per state folder, as today; a call's job is recorded with its process id and start time, and a job older than the time limit is failed at start-up |

**A session that writes Mentat's files.** Sessions run as the owner's user and can write the state
folder. This is true today; what a forged record could do under this plan:

| Record | What forging or deleting it could do | What limits it |
|---|---|---|
| `cases.json` | Hide a case (mark it resting or exhausted); lift a per-case count | Every value is clamped when read (a rest beyond 24 hours counts as over); the per-recipient caps are not in this file; `maxQuietMinutes` sets off a `survey` |
| `snapshot.json` | Hide "what changed" | The standing conditions and `maxQuietMinutes` |
| `results/`, `journal.jsonl` | Mislead the panel and the self-review | No act is ever taken from a stored answer; acts come only from pending acts planned in the same call |
| Pending acts, record of starts, hand-out record, owner tasks | Make Mentat send or start something | They are in the plugin's store, not in the folder. Whether a session of the same user can write that store is not known. Even so, a pending act can only be one of the table, its recipient and text are checked again at the second look, and the caps are counted in the driver's record under its lock. A forged send gives a session nothing it cannot do itself with `orca orchestration send`. A start also needs the project in `supervisorStartProjects` and a ticket the tracker itself confirms. |
| The ledger, `decisions/*.json` | Forge a brief or an answer | As today: agents write these files. Code-recorded answers carry who reported them. |

**Where a model's word now sets something off that it did not before, or does by another route.**
Each is a decision in §10 with its own switch or cap: answers recorded from a session's report
(D8), a question closed as settled (D9), an urgent hand-out (D10), and a worker started (D4).

## 10. Decisions for the owner

| | Decision | Options | Recommended |
|---|---|---|---|
| D1 | In `cases` mode, what about worker sessions in projects the driver only observes? Today the model reads and mails them itself. | (a) Nothing is raised about them beyond their own mail and the owner's questions; a project is pushed only once the driver acts in it. (b) The `idle-session` case, built from plain facts and none of the driver's verdict, with `message` allowed. This rewords the sentence in `AGENTS.md` from "is not in the supervisor's check" to "the driver's judgement of it is not in the supervisor's check". | (b), as a bridge: it keeps today's reach inside the act table. Switch the kind off once every project is driven. |
| D2 | Default of `maxQuietMinutes` | 60, 240, 720 | 240 |
| D3 | Where the model thinks in `cases` mode | (a) Headless, one call per check. (b) The supervisor session, through an answer tool. | (a): bounded input, no tools, no menu to hang in. (b) is step 3.9 and can be left out. |
| D4 | May code start workers? | (a) No: `capacity` cases are shown to the owner only. (b) Yes, in the projects of `supervisorStartProjects`, after shadow. | (b) |
| D5 | Stacks in the driver (`driverStacks`) | (a) As now: a pull request into another branch is `blocked`. (b) Wait for the parent. | (b) once a project that works in stacks is one the driver acts in |
| D6 | The hook of step 5.1 means approving the plugin again. Should a fault in the hook stop launches (`onError: deny`, which would stop every agent launch) or let them pass? | Accept the hook or leave 5.1 out; pass or deny on a fault | Accept once S4 says it works; pass on a fault, with the check after the launch as the guard |
| D7 | What the built-in prompt says in `prompt` mode after phase 6 | Keep its rules, or shrink it to what the facts block and case list leave | Keep: `prompt` mode is the fallback, and the place where a model still drives projects the driver does not act in |
| D8 | A session reports the owner's answer by mail. Who records it? | (a) Code, when a model has picked the answer's lines and code has matched them word for word and to the hand-out; marked as reported by that session. (b) Only the owner, in the panel. | (a): it is what the supervisor does today, with a check it does not make today. A wrong one is corrected by asking again under a new id. |
| D9 | A model judges that an earlier answer settles a new question. | (a) Code records it as settled, marked `by: 'model'`, and tells the session; shown in the panel. (b) The question goes to the owner all the same, with the earlier answer beside it. | (a): today's prompt tells the model to do exactly this. (b) asks the owner again, which the ask policy exists to avoid. |
| D10 | Urgent questions. `AGENTS.md` says the supervisor hands them out itself. | (a) Code hands out on the model's stated reason, one of the four, through `planAskHandoff` with every hold kept, at most 3 a day. (b) Urgent items wait for the next batch in `cases` mode. | (a) |
| D11 | May Mentat reply to a session in an observed project that wrote to the supervisor first? | Yes, or no | Yes: it is today's behaviour, and the session asked |
| D12 | The supervisor side's send cap | Shared with the driver's 12 an hour, or its own 8 | Its own, so that a talkative session cannot starve the driver's nudges |
| D13 | Merges. Today's prompt lets the supervisor merge where the owner's rules allow. `cases` mode has no merge act. | (a) Merges stay with the working session (the driver's merge nudge, the owner's setting `driverNudgeMerge`) or with the owner. (b) Stay in `prompt` mode while the supervisor is to merge. | Not for this plan to choose: decide before switching the mode |
| D14 | Removing worktrees and branches after a merge leaves the prompt | Accept, or keep the sentences | Accept: the shipped profile refuses the command already, and the cleanup has its own tools |
| D15 | The ticket index is refreshed on a timer | Default 60 minutes, or off until switched on | 60: a stale index is worse than the calls |
| D16 | A task for the supervisor needs a target (a project or a session), also one the briefing agent proposed | Accept, or let a model pick the target from a list code offers | Accept: who gets the work is then the owner's choice, not a model's |
| D17 | The `prompt`-mode profile allows every `orca` command its deny list does not name (defect 9) | Narrow it to an allow-list now, or leave it | Narrow it, as a pull request of its own |

## 11. Not in this plan

- A server process of Mentat's own, or calling a model provider's API directly. The model is called
  through the agent tools the owner already has.
- Removing worktrees, branches or sessions by code, and merging by code.
- The pull request lifecycle engine of `docs/pr-lifecycle-engine.md`. The facts this plan adds
  (open pull requests per repository, trunk CI, stacks) are the ones that engine would need, and are
  kept in the driver's forge modules so that it can use them.
- A fact for flaky CI (reruns on one head that disagree) and a baseline gate run on the base branch.
  Both would move two more judgement rules of §5 into code.
- A record for "known residual" and a source for reminders with a date; neither exists as data.
- The evaluator, the briefing agent, the reviewer prompts and the agent skills (§5.7).
- Removing `prompt` mode. That is a later decision, once `cases` mode has run for a while.
- The owner's own prompt versions and commands. Nothing here edits them.

## 12. How this was checked

- The tables in §2 and §5 were read from the files named, at `8872efa`. No code was changed.
- Read, not run: that the shipped profile leaves the built-in prompt without a direct way to write
  the counter (defect 2). Not looked into: whether a redirect after an allowed command, or one of
  the allowed tools, could write a file.
- From the help text of the tools, not tried: `inbox --pending-questions`, the `handled` flag, the
  mail types, `--safe-mode`, `--json-schema`, `--output-schema`, and that `agent.launch.before`
  fires for launches from the CLI. That a hook can be set to deny on a fault was read from the
  plugin test typings. Spikes S1 to S4 try them.
- Not known: whether Claude Code's `AskUserQuestion` is refused under `dontAsk` when no rule names
  it. The headless call has no tools, so the question does not arise there.

**Review, round 1.** The first draft was read by five reviewers, each with one lens (facts against
the code, the rules of `AGENTS.md`, design, security, completeness of §5). They reported 98
findings, many of them shared. The ones that changed the design:

- nothing recorded the owner's answer in the new mode, so a blocker would have stayed open for
  ever (four of the five found it): the `owner-answer` case;
- `settled` and `not-settled` had no working effect on the ledger or the hand-out;
- quiet wakes were defined by answers that do not exist before phase 3: the two definitions of
  §4.3;
- an outage of the model call would have stopped supervision until the owner acted: §4.8;
- going back was not one setting: a separate guidance text, counters per mode, a profile per mode;
- rows marked "Exists" were true only where the driver acts, which is nowhere by default;
- the model was left to decide who and what next where data decides: the split into cases and
  notices, with code picking the ticket, the recipient and the start;
- a message could ask for what the driver is forbidden to ask: owner-only rows raise no case;
- `reply` had no guards and no cap, and outside text could reach a session in the supervisor's
  voice: the guard table and the envelope;
- the headless call was "no tools" for one of three agent tools only: §4.7;
- the keyword ratchet missed most rules: the classified rule list of step 0.7.

Each finding was checked against the code before it was taken up.
