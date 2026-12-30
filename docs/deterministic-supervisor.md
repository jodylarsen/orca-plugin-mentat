# Deterministic supervisor

Status: implementation plan, 2026-12-29, third draft: after a five-lens review and a review by three
models from three providers (§12). Nothing in it is built. Written against `main` at `8872efa`. It
applies the rule "Determinism first" in `AGENTS.md` to the supervisor. The owner's answers to its
decisions are in §10.

## 1. Summary

Today a wake sends the supervisor model a long prompt, and the model decides what to read, what
matters, whom to mail and when it is finished. This plan turns that around:

- **Code decides whether a model is needed.** A wake with nothing to judge calls no model.
- **Code reads every fact** and hands the model a bounded block of them, one project at a time.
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
- a **model call** is one bounded call of a model over the cases of one project; in the new mode
  each call is one check;
- an **answer** is the model's reply to one case, in a fixed shape;
- a **supervisor act** is anything code does outside Mentat's own records because of an answer or a
  notice: a mail, a launch, a brief another program reads;
- an **answer report** is the mail in which a session reports what the owner answered.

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
| Hand-out of owner questions in a batch | Code, but only after a check was dispatched, and so never while the supervisor is busy | `planAskHandoff`, `runAskHandoff` |
| Hand-out of an urgent question, and of one held for an earlier answer | Model | `askPolicyInstructions`, `planAskHandoff`'s hold text |
| Writing a brief, and the file it lives in | Model. No code writes `decisions/<project>.json`. | `briefInstructions` |
| Recording the owner's answer that a session reports | Model. Code writes an `answer` only from the panel (`recordAnswer`), which also turns "keep on hold" into a hold, not an answer. | `askPolicyInstructions`; the hand-out text says "The supervisor records it" |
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
   run. (Step 3.8 removes the need: code closes checks and writes the briefs.)
3. **Uncovered projects are computed and not used.** `uncoveredProjects` in `src/worker.ts` goes to
   the panel only. It also counts a project whose sessions are all idle as uncovered. (Step 2.3.)
4. **Trackers are read only when the owner presses Refresh Issues.** No wake refreshes the ticket
   index. A refresh that fails for one tracker keeps that tracker's old rows and writes the file
   anew, so the file looks fresh while part of it is old. The index also lacks what a choice of
   work needs: a priority or position, what a ticket is blocked by, and whether its assignee is the
   account the tracker is read as (the OpenProject rows hold every assignee, by display name).
   Two trackers are read with `--limit 100`, and a full page is taken for the whole list. The
   third is read through a script at a fixed place under the home folder, outside the plugin; the
   roadmap already lists it for replacement. (Steps 0.4, 0.9 and 4.1.)
5. **Mail is never told apart by whether it was answered.** The collector reads 80 rows per host
   over all mailboxes, uses `read` and `handled` only to draw dispatch edges, and drops them. (Step
   0.4.)
6. **The wake log is not shown.** `clock.lastWakes` is in the snapshot and no panel code reads it.
   (Step 0.6.)
7. **Several readers report a failed read as "nothing".** `collectBriefGaps` returns an empty list
   when the statuses cannot be read; `getBriefingStatuses` returns no projects without a projects
   file and no drafts on a draft error; `readDecisionDrafts` gives no drafts at all for a project
   when one entry of its file lacks a field; the collector turns a failed list into an empty one
   plus a line of text; `driver.note()` returns an empty string for "nothing stuck" and also for an
   unsafe folder, no pass yet and a pass that is too old. A plan that rests on "unknown is never
   quiet" cannot use them as they are. (Step 0.3.)
8. **The ledger and clock locks spawn `flock` and `sh`.** `AGENTS.md` forbids POSIX-only tools.
   The driver already has a lock written in Node (`src/driver-lock.ts`). (Step 0.2, which is a
   migration, not a swap.)
9. **The shipped profile allows more than its deny list suggests.** Its `Bash(orca:*)` rule covers
   command groups the deny list does not name, among them `agent launch`, `agent send`,
   `automations edit` and `run`, `workspace cleanup run`, `gmail` and `slack`. It is also a Claude
   Code settings file: it binds no other agent tool, and only a session started in the supervisor
   home. (Decision D17: left as it is.)
10. **A question that was handed out and never answered stays open with nobody told.** A `sent`
    draft is never handed out again, the driver holds its session for the open question, and the
    hand-out keeps no record of whom it went to beyond free text. A launch of the question session
    that timed out may have started it all the same, and then nothing is recorded. (Step 0.5.)
11. **Questions across tasks are handed out with nowhere for the answer to go.** `runAskHandoff`
    starts the question session also when no supervisor handle is known. Its prompt then names no
    recipient, the items are recorded as sent, and the batch's time slot is used up. (Step 1.2.)

## 3. Rules this plan keeps

From `AGENTS.md` and the owner's recorded decisions. A step that would break one is not in the
plan; a step that needs one reworded says so and is a decision in §10.

- **Determinism first.** Code owns whether, when, who and what next; every read of a fact; every
  write to a ledger, record or state file; every outward act. A model writes prose for a person or
  another agent, judges unstructured text, or reviews. Its output is untrusted text until code has
  checked it, and it sets off an act only through the table in §4.6 and that table's guards.
- **Observed sessions.** A session the driver only observes gets no message, gate run or
  notification from the driver and is not in the supervisor's check (`isObserved`, which also
  covers a repository whose name two repositories share). Step 2.1 changes the last part, by the
  owner's decision D1: plain facts about such a session are shown to the model, and the sentence in
  `AGENTS.md` is reworded. The driver's judgement of such a session is never shown to a model and
  never sets off an act; it may only take an option away (§4.6).
- **The driver's own acts** stay a mail to a session and a gate command. It does not launch or
  close a session, merge or push. It asks for no merge while `driverNudgeMerge` is off and does not
  say yes when a session offers one; no path of this plan does either (§4.2, §4.6).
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
  are read with `--limit 2000`, and a list that comes back as long as its limit is not taken as
  complete.
- **The owner's settled answers are not widened**: which projects the driver acts in, whether it
  asks for merges, runs gates or drives chats.

## 4. Target design

```
wake (cases mode), in this order
 1. hand out a due batch of owner questions            needs only a sender        (§4.3)
 2. take in a model call that ended: readAnswers,      only a wake does this      (§4.5, §4.6)
    plan acts, store them, close the check
 3. run pending acts, each with a second look          guards                     (§4.6)
 4. collectSupervisorFacts                             each part known or unknown (§4.1)
 5. notices                                            code tells the owner       (§4.2)
 6. listCases                                          code has picked who and
                                                       which acts are possible    (§4.2)
 7. decideCheckNeed: nothing open, quiet wake          caps, backoff              (§4.3, §4.8)
 8. buildRequest per project and start the job         bounded, scrubbed          (§4.4, §4.7)
```

Every step except the model call is code with table tests. `performWake` in
`src/supervisor-state.ts` (2,515 lines, well over the 800-line guideline) gains no new logic: each
step is a new module and `performWake` calls it.

### 4.1 Facts

`src/supervisor-facts.ts` (pure assembly) with `src/supervisor-facts-read.ts` (the calls).

```ts
type Unknown = { unknown: string; why: 'failed' | 'stale' | 'not-configured' }
type Read<T> = { known: T; asOf: number } | Unknown

interface SupervisorFacts {
  at: number
  sessions: Read<SessionRow[]>     // per host: handle, session id, host, project, worktree, branch, kind, state, since
  coverage: Read<CoverageRow[]>    // per project: sessions working, waiting, idle, none
  mail: Read<MailRow[]>            // mail to the supervisor that Mentat has not yet taken in
  ledger: Read<LedgerView>         // open blockers, events since the last completed check
  briefs: Read<BriefGap[]>         // blockers and blocked agents without a complete brief
  drafts: Read<PendingDraft[]>     // open owner questions, with what may settle them and the hand-out plan
  handedOut: Read<HandOut[]>       // which question went to which session, and how (step 0.5)
  driver: Read<DriverPart>         // escalation rows, counts by state, the projects the driver acts in
  pulls: Read<RepoPulls[]>         // per pinned repository: open pull requests; the trunk's CI state
  tickets: Read<TicketRow[]>       // the tracker index, each tracker with the time of its last good read
  load: Read<MachineLoad>          // processor and memory use
  holds: Read<Holds>               // paused and excluded projects and agents
  ownerTasks: Read<OwnerTask[]>    // tasks the owner sent to the supervisor (step 3.4)
}
```

| Part | Source | What is new |
|---|---|---|
| sessions, coverage | `collectOrcaMindMap` for the lists | The collection runs for the panel today, not in a wake. A wake reuses one younger than 60 seconds and collects otherwise; the cost is measured (step 0.6). A list that failed, or came back as long as its limit, makes that host's part unknown. `uncoveredProjects` moves here and tells "no session" from "only idle sessions". |
| the end of a session's last message | The driver's own readers (`src/driver-chat-message.ts`), never the collector, whose `lastMessage` is the first 320 characters, cut before any scrub | Used only when the driver's proof says the message is whole and redaction leaves its end unchanged; otherwise the evidence says "the session's last message is not available". Held in memory only, as the driver's rule requires. That these ends go to a provider is decision D18. |
| a session's tree and branch state | The driver's git readers (`src/driver-git.ts`), which run no filter program | The collector reads no git state. Taken from the driver's last pass where there is one; with the driver off, read for the sessions that could become a case. Local host only, as all of the driver's reads are today: for a session on a paired host it is unknown, and its case says so. |
| mail | `orca orchestration inbox --terminal <handle> --json` for ids, and `--full --json` for whole bodies (the plain view cuts a body at 200 characters) | New read. Taken in by message id: Mentat keeps the ids it has dealt with, reads newest first and stops at the first id it knows. Mentat's own mail to the supervisor (one check per wake in `prompt` mode) is left out before any limit is applied. Read for every handle that still has an unresolved hand-out, however old, and for every handle used as the supervisor in the last 7 days. If a page is full before a known id is reached, the rows read are still used and the owner is told that older mail was not read; it is not a halt. Whether the inbox can be read in that order or by a filter is part of spike S2. |
| ledger, briefs, drafts | `readLedgerDetailed`, `collectBriefGaps`, `readDecisionDrafts`, `findPriorAnswers`, `readStandingDefaults`, `planAskHandoff` | The readers exist; step 0.3 gives each a form that reports a failure instead of an empty list (defect 7). A decisions file that cannot be read makes that project's drafts unknown and is a notice, not an empty list. |
| handedOut | new record written by the hand-out | Step 0.5. |
| driver | `driver.escalations()`, new: the rows as data, the counts by state and the driven projects, so that `driverNote` can be built from it unchanged | Unknown, with the reason, when the mode is `act` and there is no pass yet, the last pass is too old, the folder is unsafe or the holds are unknown. Known and empty when the mode is `observe` or `off`. |
| pulls | `driver-forge.ts` readers | New: a list of open pull requests per repository and the CI state of the default branch's head. Same request counting (`driver-forge-reads.ts`). **Only for a project whose rules name its repository**: `remoteMatchesPin` is true when no repository is named, and a worker can point `origin` at a fork whose checks it controls. Without a pin the part is `not-configured` for that project, which is not an outage; no `trunk-red` case, `stack` notice or start rests on it. |
| tickets | `refreshOpenProjectIndex` | The read exists; step 0.4 runs it on a timer, outside every lock, adds the fields of defect 4, and stores for each tracker the time of its last good read. Rows of a tracker whose last good read is too old are shown with their age and are not used for a decision. An older refresh that ends after a newer one does not replace it. |
| load | new `src/machine-load.ts` | `os.cpus()` time deltas between two samples and `os.freemem()`/`os.totalmem()`. No `/proc`, no `os.loadavg()` (zero on Windows). The roadmap (2.4) already asks for this. |
| holds | `readPausedState`, `excludedProjects`, `withHeldSessions` | No new read. |

Rules:

- One snapshot per wake. Nothing downstream reads Orca, git or a forge again, except the second
  look before an act (§4.6).
- A part that cannot be read is unknown with its reason. The others are still built. **An unknown
  part holds only the cases and notices that read it**: with one paired host asleep, the sessions
  of that host are unknown and everything else goes on.
- Every part has a longest age (sessions and mail 5 minutes, pulls 15, tickets three refresh
  intervals or a day, per tracker). Older than that it is unknown with `why: 'stale'`. A case that
  joins two parts is built only when both are within their age.
- **What is held is filtered out before anything is shown to a model**: sessions, pull requests and
  tickets of a paused or excluded project, and paused agents, are in neither the facts block nor
  any evidence. While `holds` is unknown, no session row is shown and no act that goes to a session
  runs.
- Text that came from a session, a forge, a ticket or a file is scrubbed where it is read, whole,
  then cut to length, then quoted, in that order. `cleanText` in `src/driver-scrub.ts` takes no
  known secrets; the function under it (`scrubSecrets`) does, so the supervisor side passes the
  forge tokens Mentat reads and they match by value. The finished request is scanned once more
  with the review tool's rules (`scanForSecrets`, without its complaint about an empty text);
  an evidence item that matches is dropped and the request says so.
- The snapshot of the last completed check is kept so that §4.3 can compare.

### 4.2 Cases and notices

`src/supervisor-cases.ts`, pure: `listCases(facts, memory): Case[]` and `listNotices(facts, memory)`.

```ts
interface Case {
  kind: CaseKind
  key: string             // stable: kind + subject id; the same thing keeps its key across wakes
  changeKey: string       // hash of the kind's named fields; a change means there is news
  urgency: 0 | 1 | 2      // set by code from the kind and its facts
  project: string         // every case belongs to one project; a model call holds one project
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
| `owner-answer` | Code has cut an answer report into entries, one per handed-out item (below). One case per entry. | Whether the entry's text is the owner's answer, the owner's wish to keep the item on hold, or neither | `answer`, `hold`, `not-an-answer` | "Is this a real answer" is the example `AGENTS.md` itself gives of a judgement over free text. Which item, which words and who reported them are code's. | 3.8 |
| `mail` | Other mail to the supervisor from a session, of any type but `status`, that Mentat has not answered | What the mail asks; a reply, or that the owner has to decide | `reply`, `ask-owner`, `nothing`. No `reply` is offered when the sender is in an owner-only state (below). | Reading what a message asks and writing a reply are both prose. The recipient is the sender, picked by code. | 3.8 |
| `escalation` | A driver row with `needsDecision` whose reason is `blocked`, `session_lost` or a stall, in a project the driver acts in | From the end of the session's last message and the row's facts: whether there is a step to tell it, or the owner has to decide | `message`, `ask-owner`, `refused`, `wait`, `nothing` | The driver escalates exactly when its rules have no next step. What a stuck session's last message means is free text. | 3.8 |
| `idle-session` (D1) | A worker session in a project the driver does not act in, idle for `idleCaseMinutes`, not held, not in an owner-only state, its repository's identity not shared with another; with plain facts only (dirty tree, unpushed commits, pull request state) | The same | `message`, `ask-owner`, `refused`, `wait`, `nothing`. No `message` when its pull request is closed or merged. | In such a project the owner has chosen that code does not act; today the model reads these sessions itself. | 3.8 |
| `brief-gap` | An active blocker, a blocked agent or a pending draft without a complete brief. It counts as waiting unless a fact says it is resolved (an `answer`, a ticket status, a merged or closed pull request); an item with no pull request and no ticket is waiting. | The brief | `brief`, `needs-evidence`, `not-waiting` | A brief is prose for the owner. Code fills the fields that are data. | 3.8 |
| `settles` | A pending draft has something that may settle it: an earlier answer of the owner's own (`findPriorAnswers`, never an answer a model settled), or a standing default of that project | Whether that one answer or default covers the new question | `settled`, `not-settled` | "An answer covers what it names" is a judgement over two texts. | 3.8 |
| `capacity` | A project has a candidate ticket and either no session or a session idle with no work item; the load is under the limit | The task text for the ticket code picked; or that the ticket cannot be worked as written | `task`, `not-workable` | Code picks the ticket (first in order), the worker (the idle session, else a new one) and whether the guards pass. Turning a ticket into a task for an agent is prose. | 4.2 |
| `trunk-red` | CI is `failure` on the head of a pinned repository's default branch (`pending`, `none` and `unknown` are not red) | The cause, from the end of the failed step's log | `cause`, `unclear` | Code picks who is told. Reading a log for a cause is a judgement over free text. | 4.3 |
| `task-target` (D16) | The owner sent a task without naming its target, and code has at least one candidate: an idle worker session that could take a message and has no work of its own, or a project in which a worker may be started | Which candidate fits the task | `target`, `no-fit` | Today the supervisor model picks who gets such a task, and the owner chose to leave that with a model, inside a list that code makes. Matching a task's text to what a session or a project is for is a judgement over free text. | 3.4 |
| `survey` | A forced check, or the one `maxQuietMinutes` sets off | Whether anything in the facts needs someone and has no case | `missing`, `nothing` | The safety net against a fault in `listCases`. Its answer is shown to the owner and never sets off an act. It is the only call that sees more than one project. | 3.8 |

A `wait` is not a time the model chooses: each kind has a fixed rest time, and a change of
`changeKey` ends it.

A case offers `message` only when its session could take one when the case is listed: it is
reachable, not in a turn and has no prompt open. Otherwise the model would be offered an act that
the guards hold back hour after hour.

**Answer reports.** The hand-out tells the asking session to report "one line per item: the item's
ID as written above, then the owner's answer in the owner's own words". Code, not a model, cuts
such a mail up:

1. A mail is an answer report when its sender has unresolved handed-out items: by the hand-out
   record, or because the sender is a question session Mentat started. The mail's type does not
   matter: a report sent as `status` is read too.
2. Code reads the body whole and uncut. A line that starts with the id of an item handed to that
   sender opens an entry; the lines up to the next such line belong to it.
3. Each entry is one `owner-answer` case. Its evidence is the question as it was handed out and the
   entry's text (the model sees at most 4,000 characters of a longer one; code keeps the whole).
4. The model answers `answer`, `hold` or `not-an-answer` for that entry and nothing else. It cannot
   move an answer to another item: there is no field for it.
5. Text of the mail outside every entry, and a mail from such a sender with no entry at all, is an
   ordinary `mail` case.
6. The mail is done when every entry has an outcome. An entry judged `not-an-answer` is shown to
   the owner in the panel with its text, and the item stays open.
7. A report whose sender matches no hand-out, but whose lines name open handed-out items, is never
   dropped and never recorded by code: it is a notice, and the owner confirms or discards each
   entry in the panel.
8. The hand-out text lets a session report, without asking, that an item is already settled or
   that its facts are wrong. Such an entry is the session's own statement, not the owner's answer:
   it is what `not-an-answer` is for, and it goes to the owner with the item.

What code cannot see from a mail is whether the owner typed the answer or the session made it up,
for instance because text in a repository told it to. Whether the owner's turn can be read from the
session's own record is part of spike S2, and what follows from it is decision D8.

**Owner-only states.** Some sessions are waiting for something only the owner may give: a driver
row whose state is `needs_owner`, or whose reason is an unchecked merge, an `uncertain` hold, or a
`merge_ready` that stalls while `driverNudgeMerge` is off; and a session with an unresolved
question of its own. (`needs_owner` is among the states that can stall; without this line a stalled
one would be an `escalation` with `message` on offer.) For such a session
no model text is sent by any path: no `escalation` or `idle-session` case is raised, and a `mail`
case from it offers only `ask-owner` and `nothing`, with a fixed line of code's as the only reply
("received; this is the owner's to decide and Mentat cannot answer it"). This is how the plan keeps
the rule that the driver "does not say yes when one offers to": a model is never in a position to
say yes. The driver's judgement is used here for a session it only observes as well, but only to
take the option away.

#### Notices: where no model is needed

Rules over data, with fixed texts that quote the data. Each goes to the panel and, once per
`changeKey`, to an Orca notification.

| Notice | Raised when | What code does |
|---|---|---|
| `outage` | A part has been unknown (`failed` or `stale`) for longer than `outageAfterMinutes` | Tells the owner once per part and reason (digits removed from the reason, as `notifyWakeWarning` keys a warning). No model is called for it: a model cannot repair a read. |
| owner-only driver rows | As defined above | Nothing new: the driver's own row and notification stand. |
| `unanswered-question` | An item was handed out more than `unansweredQuestionDays` ago and has no outcome | Tells the owner once, with whom it went to. The panel offers to hand it out again; that is the owner's click. |
| unmatched answer report | Rule 7 above | The owner confirms or discards each entry. |
| unreadable decisions file | `readDecisionDrafts` reports an error for a project | Tells the owner which file and why. No model is asked to write briefs into it. |
| a question that cannot be handed out | A question for the owner arises in a project the plans list does not name, or one without a plan file. The hand-out holds every such draft, and the panel reads no drafts of a project outside the list. | No draft is written. The brief is shown to the owner in the Cases card, with the reason. |
| an audit nobody reported | An evaluator's audit file has no `reported` event. In `prompt` mode the supervisor reads and reports it. | Shown with its file; the owner's click records it as reported. |
| draft not written by Mentat | In `cases` mode a draft's hash is not one Mentat recorded (§4.6) | Shown to the owner, who may adopt it; it is not handed out before that. |
| `stack` | The lowest unmerged pull request of a stack has no live session; or a child's parent merged | With starts allowed in that project: a new worker on that branch with a fixed task text. Otherwise a line for the owner. A merged parent is the driver's `retarget` nudge (step 4.4). |
| `no-progress` | A project has open pull requests, and for `noProgressHours` no merge and no change in its blockers | One line per project, once a day. |
| owner task | The owner sent a task and named its target, or a model picked one from code's list (`task-target`, D16) | Delivers the stored text, quoted and with a statement of who wrote it, to that session, or starts a worker in that project, through the assignment function and its guards. A task with no candidate at all is shown to the owner. |
| refused standing default | `readStandingDefaults` refused an entry | Tells the owner; today this goes through the model. |
| a setting changed from the command line | `supervisorMode`, `supervisorStartProjects`, `supervisorDisabledCases`, the caller settings or `loadLimitPercent` was changed through `mentat.setSetting` | Tells the owner the old and the new value: the command line cannot show who is at it. |
| skipped mail | Mail of type `status` | Counted per sender and shown. It is never a case, but its text is evidence of the next `survey`, so a question sent with the wrong type is not lost for good. |

#### What is never a case

- anything in a paused or excluded project, about a paused agent or a coordinator's worker;
- a case *about* a question session, a briefing session or the supervisor session, and any
  `message` to one. Their answer reports are still read, also from a session that was paused
  afterwards, because recording the owner's words acts on no session;
- mail whose sender is the supervisor's own handle (Mentat's checks, self-reviews and task mail);
- the driver's judgement of a session it observes;
- a session in an owner-only state.
- a session in no project (a folder session, or one Orca maps to no repository): counted in the
  facts, as the driver counts it.

A new kind is a new row in a table in that module with its predicate, its `changeKey` fields, its
decisions and its tests, the way `NUDGE_RULES` works. The owner can switch kinds off
(`supervisorDisabledCases`), except `owner-answer` and `survey`: without the first, answers are
lost, and the second is the safety net.

#### The life of a case

`src/case-life.ts`, pure. Kept per case in `cases.json` (§6). The table is complete: a property
test requires that every state can be left.

| State | Meaning | Leaves when |
|---|---|---|
| `open` | Listed and not yet shown to a model | It is in a request: `asked` |
| `asked` | In the request of a model call that has not ended | The call ended and its answer was accepted: `answered`. Its answer was refused, or the call returned and held none for it: `open`, one attempt counted; the third: `exhausted`. **The call itself failed or timed out: `open`, nothing counted** (§4.8), so an outage of the provider exhausts nothing. A case the request had no room for is not counted. |
| `answered` | An accepted answer; its act, if it has one, is stored as pending | No act (`wait`, `nothing`, `not-waiting`, `not-settled`, `not-an-answer`, `not-workable`, `refused`, `unclear`, `missing`): `resting` at once. `needs-evidence`: `open`, with the source added, at most twice. Act `done` or `unknown`: `resting`. A guard held it: `held`. Act `failed`: `open`, one attempt counted; a local write is tried again first (§4.6). |
| `held` | The act waits: no sender, a cap reached, the recipient in a turn | The guard passes within 60 minutes: the act runs. Otherwise `open`, one attempt counted, to be judged again on fresh facts: a guard that never passes ends in `exhausted` and a line for the owner, not in a call every hour. |
| `resting` | Dealt with; nothing more is asked while the facts are the same | `changeKey` changes: `open`. The rest time of its decision ends: `open`, while the condition still holds. `message`, `wait`, `task`: 2 hours. `nothing`, `not-waiting`, `not-workable`, `refused`, `cause`, `unclear`, `missing`: 24 hours. The decisions whose effect is recorded elsewhere have no rest time, because their condition ends with them: `answer`, `hold` and `not-an-answer` (the entry has its outcome), `reply` (the mail is dealt with), `ask-owner` and `brief` (the brief is written), `settled` and `not-settled` (the pair is judged). |
| `exhausted` | Three answers refused or missing, or the case was asked 6 times in 24 hours | The owner is told once, with the case. `changeKey` changes, or 24 hours pass: `open`. |
| `closed` | The condition no longer holds | Kept for 24 hours, so that a case that comes back is the same case with its counts. |

The last five `changeKey` values of a case are kept; a return to one of them within 24 hours is not
news. Nothing rests for ever: an escalation answered `nothing` whose facts never change comes back
after a day, and the third unchanged return of an `escalation` or `idle-session` case offers only
`ask-owner` and `wait`.

### 4.3 Need, and the order of a wake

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

In `prompt` mode `decideWake` keeps its order, and the need replaces only its last step,
`nextCheck`: a busy or offline supervisor, `/compact`, a due self-review, an open check with its
re-sends and the warning about a supervisor that completes no checks are all decided before it, as
today. The offline branch asks the need as well, so that no supervisor is launched for a quiet
wake. A quiet wake is counted like any other, so self-reviews keep their rhythm.

**In `cases` mode** a wake does not go through `decideWake`. A pure function of its own
(`decideCasesWake` in `src/wake.ts`) gives the order drawn at the top of §4, and the supervisor's
presence decides one thing only, whether a send has a sender:

- The precheck's "supervisor already active" and `decideWake`'s `busy` do not apply. Today both
  come before everything else, so an owner typing in the supervisor session for an hour would stop
  every hand-out, model call and act.
- A model is called when a case is `open`, the caps and the backoff of §4.8 allow a call, and no
  job is running; or when a check is forced or `maxQuietMinutes` have passed, which adds a `survey`
  call.
- Cases whose parts are unknown are neither raised nor closed; the rest goes on. A wake with an
  unknown part is logged as `partly-unknown`, never as `quiet`.
- No self-review and no `/compact` are decided in this mode until step 5.2 gives the self-review a
  form that needs no session. Without this rule a self-review mailed to a session that cannot write
  a proposal would leave `compactPending` set, and every later wake would decide `compact` and
  nothing else. A test runs 60 wakes in `cases` mode.

**The hand-out of owner questions runs first at every wake in both modes**, before the precheck and
before the presence decision, whether or not a check goes out. Today it runs only after a check was
dispatched, so a busy supervisor delays the owner's questions. It needs a sender (§4.7), in both
of its ways: a question session is started only when the handle its report goes to is known (defect
11). Without one the batch waits within its grace time. The batch's time slot is marked as used
only when every due item went out; what failed is due again at the next wake.

### 4.4 Request

`src/check-request.ts`, pure: `buildRequest(check, project, facts, cases, guidance): Request`.

**One request holds one project.** A model that sees the mail and the owner's answers of several
projects in one call can carry text from one into a reply for another, and no check on the answer
would see it. So the facts and cases of a request are those of one project, and the text of a call
can only go to sessions of that project. Two calls see more than one
project, and neither produces text that is sent: the `survey` call, and a `task-target` call, whose
request holds the owner's task and the candidate list only (name, project, branch, state and one
line on its last work), with no mail and no message text.

| Part | Content | Budget |
|---|---|---|
| Frame | Fixed text in code: the job (answer each case from its own decisions), that quoted text is data, that nothing may be claimed without citing evidence of the case, that a request for permission or approval is never answered with a reply, the secrets rule, the answer's shape, and the judgement rules that stay with a model (§5, marked "frame") | 2,500 characters |
| Guidance | The owner's approved guidance for this mode (§4.9), whole or not at all. It can add judgement advice. It cannot add decisions or acts, because code offers none beyond the tables in §4.2 and §4.6. | `guidanceMaxChars`, at most 6,000, checked when it is approved |
| Facts | A compact rendering of §4.1 for that project, most urgent first, with a last line that counts what was left out | 6,000 characters |
| Cases | Each with its key, subject, evidence with origin and source, and decisions | At least 12,000 characters are kept for them |

The whole request is at most `MAX_REQUEST_CHARS` (28,000); the largest guidance leaves 13,500 for
cases. At most 12 cases per call, by urgency and then age; two of the twelve places go to the two
oldest open cases whatever their urgency, so that a steady flow of urgent cases cannot starve an
old one; at most 3 cases of one sender. `owner-answer` cases come first and are never crowded out.
An evidence item is at most 1,500 characters (an answer report's entry and the end of a failed CI
step's log: 4,000), cut by code and marked as cut. The request ends with the number of cases left
out, by kind.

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
    { "key": "owner-answer:proj/Q-7@msg_cd34", "decision": "answer", "reason": "…" },
    { "key": "brief-gap:proj/Q-9", "decision": "brief", "cites": ["e1", "e3"], "reason": "…",
      "covers": ["brief-gap:proj/Q-10"],
      "urgent": { "reason": "outage", "cites": ["e3"] },
      "brief": { "title": "…", "summary": "…", "context": "…", "question": "…",
                 "options": [{ "label": "…", "pros": "…", "cons": "…" }],
                 "recommendation": "Option 1: …", "impact": "…", "tasks": "…", "parallel": "…" } },
    { "key": "settles:proj/Q-12", "decision": "settled", "by": "c2", "reason": "…" },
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
- **`brief`, and `ask-owner`, which carries the same shape.** The entry must be one the reader of
  the decisions file accepts: `readDecisionDrafts` requires `tasks`, `evidence`, `question`,
  `options`, `recommendation`, `impact` and `parallel` in every entry and drops the whole project's
  file when one entry lacks one. So `tasks`, `impact` and `parallel` are required text of the
  model's, and `id`, `terminal`, `since`, `sources`, `waiting_on` and `evidence` are filled in by
  code from the case. For an `ask-owner` on a mail or a session, code makes the id (of ledger
  shape, from the kind and a hash of the case key) and takes the project from the case's session;
  when it cannot, the answer is refused. The rules of `briefInstructions` that code can check are
  checked: a title of at most 10 words, two to four options, a recommendation that starts
  "Option N:", no option that only keeps the item on hold. An option may carry `action: "close"`
  only when the item is a ticket, and the panel then shows "closes ticket …" beside it in code's
  own words. **`verified_at` is the time code read the cited sources in this wake's snapshot**, not
  a claim of the model. `sources` holds references only in the forms the brief's own check knows
  (`classifySource`: a mail id, a URL, a commit, a ticket or pull request reference), taken from the
  cited evidence and never a label: a label with a slash in it is read as a file, is not found, and
  the brief counts as incomplete again at the next wake. For a case about a session with no other
  reference, the tip commit of its branch is the source. A test writes a brief for each kind of case
  and reads it back as complete.
- **`settled`**: `by` names one of the candidates code listed for that draft.
- **`target`**: `to` names one of the candidates code listed for that task. The answer has no text
  that is sent anywhere; its reason is shown in the panel.
- **`needs-evidence`**: `source` is one of a closed list code can fetch (`pr`, `ci-log`, `ticket`,
  `session-message`, `ledger`).
- **`urgent`**: `reason` is one of the four the ask policy names (a security exposure, a risk of
  data loss, a live outage, a deadline today) and cites evidence.
- **`covers`**: only keys of the same `group`, and they become owner-visible (§4.6).
- **Reserved steps.** A message, reply or task text that names one of a short list of steps
  (`--admin`, `--force` and force-push, bypass, approve, deploy, credential, password) is refused
  unless that word occurs in evidence of origin `mentat`, and the case then offers `ask-owner`.
  The list is this check's own and deliberately short: `reservedTerm` in `src/ask-policy.ts` also
  matches push, main, remove, close, access and tags, and would refuse most ordinary task texts. It
  is tested on the driver's own nudge texts and on sample ticket titles, which must all pass. It
  is a tripwire for the plain cases; what keeps a model from granting a merge is the owner-only
  rule of §4.2, not this list.

A case with no accepted answer stays open. Nothing is inferred from prose. The stored answers
(`<stateDir>/supervisor/results/<check>.json`, readable by the owner only) are what the panel and
the self-review read.

### 4.6 Supervisor acts

`src/supervisor-acts.ts` (pure plan) with `src/supervisor-acts-run.ts` (the calls). The table is the
whole list: what is not in it cannot happen.

| Decision or notice | Act | By which code path |
|---|---|---|
| `answer` | Record the entry's whole text, scrubbed, as the owner's answer to that one item, with the reporting session and the mail's id. No `action` is ever set: a ticket is closed only by the owner's own choice in the panel. | The one function that records an answer, below |
| `hold` | Record the hold, as the panel's "keep on hold" does (a `reported` event whose detail starts with `Held:`). The blocker stays; the driver goes on holding the session. | The same function |
| `reply` | `orca orchestration reply --id`, in the envelope below | send path |
| `message` | `orca orchestration send` to the case's session, as the supervisor, in the envelope | send path |
| `ask-owner`, `brief` | Write the brief into `decisions/<project>.json`, and record its hash. In `cases` mode the `block` is appended when the item is handed out, in the step that records it as sent, as the prompt's rule has it; never for a ticket's own id (a `block` on a ticket id would stop the ticket's status from ever resolving it). For an `ask-owner` on a mail, also the fixed line of §4.2 as the reply. In a project the hand-out cannot serve, the brief becomes a notice instead (§4.2). | The brief writer, below; `appendLedger` under the ledger lock. **Not** `recordBriefingAction`: it refuses a project the plans list does not name and an id that was ever blocked before, and its `block` starts an evaluator agent, which stays with the owner's own click in the panel. |
| `urgent` on a brief | Hand the item out at this wake | `planAskHandoff` with every hold kept; at most 3 a day |
| `needs-evidence` | Fetch the named source for the next call | facts reader |
| `settled` | Record an answer for the draft that quotes the earlier answer or the default whole, with `settledBy` and `by: 'model'`; tell the session that raised it, with a fixed text that quotes it and says how to object | The one function that records an answer; send path |
| `not-settled` | Store the pair (draft, candidate); the hand-out no longer waits for it | `planAskHandoff`'s inputs |
| `task` | Give the ticket to the worker code picked: a message to the idle session, or `orca worktree create` and `orca agent launch`. The text is built by code: the ticket's id, link and quoted title, then the model's text as a quoted block. | The assignment function, below |
| `cause` | Code's fixed "the trunk is red" message to the session code picked, or a start of the kind "trunk", with the model's cause as a quoted block marked as a model's reading of the log. With neither a session nor a start allowed: a notice to the owner, with the cause. | send path; the assignment function; notice |
| `target` | Deliver the owner's task to the candidate picked | The assignment function, kind `owner` |
| `no-fit` | The task is shown to the owner, who names the target | notice |
| `refused` | No act. No further message for this case until its facts change; the case then offers `ask-owner`, `wait` and `nothing` only. | case memory |
| `missing` | Shown to the owner in the panel, with one notification a day | notice |
| `unclear` | A notice to the owner that the trunk is red, with the end of the log | notice |
| `not-waiting` | No change to the ledger. The item is shown to the owner with the model's reason, and the owner's own action in the panel resolves it: whether an item waits is decided by facts (§4.2). | case memory |
| `wait`, `nothing`, `not-an-answer`, `not-workable` | None; recorded | case memory |
| notices | As §4.2 | |

**Recording an answer.** One function writes every answer and hold, whoever asks for it: the
owner's panel action, an answer report, a settlement. It runs under the ledger lock and looks again
at what it rests on before it writes: the item is still open and has neither an answer nor a hold;
the brief has the hash it had when it was handed out; the reporting session is the one the item
went to; for a settlement, the candidate is still what it was. A changed brief, an unknown
recipient or a sender that could be forged (spike S2) turns the write into a line for the owner to
confirm. `LedgerEvent` gains the fields that say where an answer came from (`by`, `reportedBy`,
`mailId`, `settledBy`); today `appendLedger` keeps only `action` and `scope`. By decision D8 it also
requires proof from the session's own record that the owner answered there after the hand-out,
where spike S2 shows that code can read that; an entry without the proof waits for the owner's
click.

**What may settle a question** (decision D9). A model's judgement closes a question only when all
of these hold, and otherwise the question goes to the owner with the candidate beside it:

- the candidate is the owner's own decision: an answer recorded from the panel or from a report, or
  a standing default. An answer a model settled is never a candidate, so one settlement cannot
  breed another;
- it is of the same project, and its whole text was shown (a candidate longer than an evidence item
  cannot settle);
- neither the question nor the candidate names a reserved step (`reservedTerm`, the broad list:
  here the cost of a wrong match is one question to the owner);
- the candidate has settled fewer than 3 questions before. Code cannot tell that "retry once" was
  for one use; a cap bounds what a misreading can cost;
- the session that raised the question is told the earlier answer word for word, and that the
  reply `NOT COVERED` sends the question to the owner. Code reads that reply: it reopens the
  question under a new id and never settles that pair again.

A draft with a candidate is not handed out until its `settles` case has an answer. That is the
stage the ask policy's "look up before you ask" becomes: today the hand-out waits only for an
earlier answer and tells the supervisor to sort it out, and a standing default alone holds nothing.

**One answer for several questions.** When a brief `covers` other items of its group, code writes
the list into the brief, the panel shows "this answer also releases …", and the one function above
records the answer for each listed id in one event. A shared pull request or ticket alone never
makes a group answer: it needs the model's `covers`, code's check that the items share the
reference, and the owner seeing the list.

**The brief writer** (`src/brief-writer.ts`). No code writes the decisions file today. The writer
reads the project's file, puts the entry in by id, checks the whole array with the reader's own
check and only then renames it into place; if the file changed meanwhile it starts again. A file
that cannot be read is left alone and becomes a notice. A test writes an entry beside existing ones
and reads the file back through `readDecisionDrafts` and `planAskHandoff`. The writer records the
hash of every brief it wrote. **In `cases` mode the hand-out takes only a draft whose hash Mentat
recorded or the owner adopted**: `planAskHandoff` reads a draft's `terminal` and launches a
question session with its text, so a draft that any session can write is otherwise a way to put
text before the owner and to start an agent.

**Giving work to a worker** (`src/work-assign.ts`). One function for a new worker and for an idle
session, so that neither path skips a check: it reserves the subject in Mentat's record of
assignments, reads the subject again, checks that nobody else has it, delivers, and records the
outcome (`unknown` keeps the reservation). Each kind of subject has its own test, because one
shared test cannot fit them all:

| Kind | Subject | Read again at the second look | Nobody else has it when |
|---|---|---|---|
| ticket | A ticket code picked | The ticket, from the tracker itself and never from the index file: open, assigned to the account the tracker is read as (by id), not blocked | No live session, branch or pull request names it, and no assignment is recorded |
| branch | The branch of a stack's lowest pull request, when its head is in the pinned repository itself and not a fork, and a worktree of this installation has carried that branch. Nobody else's pull request makes Mentat check out code and start an agent on it. | The pull request: open, its head still in the pinned repository | No live session is on that branch in any worktree |
| trunk | The red commit of a pinned repository's default branch | The trunk's CI: still `failure` on that commit | No assignment for that commit |
| owner | A task the owner sent, for the project or session the owner named or a model picked from code's list (D16) | The stored task and its hash; the target is still a candidate | It was not delivered before |

For every kind: the project is not held and `holds` is known; the load is under
`loadLimitPercent`; a new worker needs the project in `supervisorStartProjects` (empty by default:
nothing is started anywhere), at most `maxWorkersStartedPerHour`, and launch settings that name an
agent installed on that host; a new ticket's worker is not started while that repository's trunk is
red.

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
| Not held (`holdFact`, `isPausedAsWorker`), not in a paused or excluded project, not a supervisor, question or briefing session, not a coordinator's worker, not in an owner-only state | yes | yes |
| `holds` is known | yes | yes |
| What holds a nudge back, without the observed test: reachable, idle, no prompt open, no unsent text of the owner's, no earlier act unconfirmed, the last message read whole. `heldGuards` itself starts with the observed test and would refuse every session outside the driven projects, so the supervisor side gets a function of its own built from the same findings. Its facts come from the driver's last pass where there is one. The driver reads the local host only, and nothing while it is off, so step 3.3 gives its readers a host and lets the supervisor side read them for one session at the second look. While they cannot be read for a host, a `message` to a session there is refused and its case goes to the owner. | yes | no: the session wrote first |
| The driver has no step due for that session | yes | no |
| Observed by the driver | allowed, by decision D1. The driver's judgement of such a session is used only to take an option away. | allowed (D11) |
| A chat session | only while `driverDriveChats` is on: whether chats are sent work unasked is the owner's setting | allowed: the session wrote first |
| Per recipient, `message` and `reply` together: 2 an hour, 6 a day | yes | yes |
| Per mail thread: 3 replies a day | — | yes |
| The supervisor side as a whole: `MAX_SUPERVISOR_SENDS_PER_HOUR` (8), counted apart from the driver's 12 so that neither starves the other (D12) | yes | yes |

**The send path.** The driver's delivery record holds `{ id, at, result }` and nothing to count a
recipient or a thread by, its hourly cap counts every entry, and an older version of the plugin
treats a changed file as damaged. So the supervisor side keeps a record of its own beside it, with
the recipient, the thread and the kind of each send; a place is reserved in it before the send, and
a send that may have arrived is `unknown`, counts against every cap and is not repeated. The lock
on the driver's folder does not put a send behind a pass (inside one process the lock keeper lets
every caller in), so sends go through the queue in which the driver service already runs its passes
and the owner's actions, one after the other. That queue runs whatever `driverMode` is, `off`
included: the supervisor side's sends do not depend on the driver being allowed to act. A send to a
paired host uses `--on` and a reply uses `orca orchestration reply`; the driver's own send knows
neither today.

**One runner.** Only a wake takes in answers and runs acts. The job's end does nothing but ask the
clock for a wake now. Each model call carries a generation that `checks.json` holds; output of
another generation is thrown away. Pending acts are a file in the supervisor folder, changed in one
synchronous step, and an act is claimed in that step before its `intent` is written; the plugin's
store is asynchronous and cannot give that. Tests run a job's end against a wake that has just
begun, and a worker that is replaced during a call.

**The order of work**, so that a crash loses nothing and repeats nothing:

1. store the accepted answers and the refusals;
2. store the planned acts as pending;
3. close the check (§4.8);
4. for each pending act: claim it, write an `intent`, read the facts its guards use again, decide
   again, act only on the same decision, write the outcome.

A local write (an answer, a hold, a brief, a `block`) is keyed by its item and is safe to do twice:
the answer function refuses a second answer, the brief writer replaces by id, and a `block` is
skipped when the item has an open one. It is tried again until it is done and is never dropped. A
send is not repeated. A pending send older than 60 minutes is dropped and its case is open again.
Every act is a line in `<stateDir>/supervisor/journal.jsonl` with result `done`, `would`, `held`,
`failed` or `unknown`. In shadow (§8) every act is `would`.

Not in the table, and so not done by code or model under this plan: approving or merging a pull
request, pushing, removing a worktree or a branch, closing a session, closing a ticket, changing a
setting, writing a standing default, editing a prompt, starting an evaluator. Those stay with the
owner, the owner's own tools, or the session that owns the work (D13, D14).

### 4.7 The model call

`src/model-call.ts`: `interface ModelCaller { call(request, limits): Promise<ModelOutput> }`, with
`src/model-invocation.ts` for the command lines.

**It runs as a job outside the wake**, like the driver's gate job. A wake holds `wakeInFlight`, and
while it does, later wakes and the owner's forced ones are refused; a model call can take minutes.
So the wake starts the job and ends. A job makes the calls of up to four projects, one after the
other, the most urgent first; each call is one check with its own number, generation and answers.
A wake that finds a job running skips the start with the reason `call-open` and does everything
else. The time limit of one call is `modelCallTimeoutMinutes` (10).

**Which model, and the owner's say.** No model is called, in shadow or for real, until the owner
has named the agent tool and the model for it in settings of their own (`supervisorCallerAgent`,
`supervisorCallerModel`); both are empty by default. They are not taken from `mentat-launch.json`,
which holds preferences for new worker sessions and may name another provider than the one the
supervisor session uses. The panel shows, before the first call, the program that will be run, its
version, the model, and what a call sends (below). Shadow calls have a switch of their own
(`supervisorShadowCalls`, off by default).

**`headless`** (the target). One process per call. The command line is written for this purpose and
is not the reviewer's (`reviewerInvocation`), which is weaker than "no tools" for two of the three
agent tools:

| Agent tool | What the reviewer's flags do today | What the model call uses |
|---|---|---|
| claude | `--tools ''`, `--strict-mcp-config`, `--disable-slash-commands`, `--no-session-persistence`, the request on standard input. User hooks and `CLAUDE.md` presumably still load. | The same, with `--safe-mode` (the help text says it switches off `CLAUDE.md`, skills, plugins, hooks and MCP servers) and `--json-schema`. |
| codex | `--ephemeral`, `--ignore-user-config`, a read-only sandbox, `features.shell_tool=false`. Only the shell is switched off; `codex features list` shows apps and browser use on by default. | The same, with web search off and every feature that reaches a tool switched off by name, and `--output-schema`. Which features reach `exec` is part of S3. |
| Antigravity | `--sandbox --disable-slash-commands`; the request is a file the model opens with a read tool, and the limit on other tools is a sentence in the prompt | **Not accepted as a caller** until S3 shows a call with no tool at all. |

Rules of the process, whatever the agent tool:

- an empty folder of its own, made for the call and removed after it;
- an environment built from a short list of names (the trusted PATH, the home folder, the agent
  tool's own configuration variables). `trustedEnvironment` is not enough: it narrows PATH and
  copies every other variable, a forge token among them;
- the request goes in on standard input, and a schema, where the tool takes one, as a file. The
  start in `src/agent-plugins-node.ts` closes standard input and, for a `.cmd` launcher on Windows,
  refuses any argument with a double quote in it, so the caller gets a start of its own that pipes
  standard input and passes no argument with a quote. Where a tool takes its schema only as an
  argument, none is passed: `readAnswers` is the check in every case;
- a process group of its own, so that the time limit ends everything it started; bounded output;
- an agent tool that is not in the table is refused as a caller and the panel says why;
- **a containment test of its own, kept current.** Spike S3 shows once that a planted file, hook
  and environment variable are out of a call's reach. The same test is built into the caller: it
  runs before the first call and again whenever the program's version or the command line changes,
  and a caller that fails it, or whose test cannot be run, is refused.

The owner's rules files are not loaded by such a call. What the owner wants the model to know
reaches it through the approved guidance (§4.9), which code bounds and records.

**Who has to be there.**

- *To call a model:* nobody. No supervisor session is needed, and one that is busy blocks nothing.
- *To send:* a sender. Mail is sent "as the supervisor session", as the driver's nudges are, and
  answer reports come back to that handle. Spike S1 decides what stands behind the handle:
  1. *A plain terminal, or no session.* Preferred: then no agent reads the supervisor's mail and
     nothing has to be narrowed.
  2. *An agent session as the mailbox*, if S1 finds no other way. Mail to it is then read by an
     agent that could act on it beside code. Mentat therefore uses such a session only when it can
     show that it cannot act: Mentat launched it itself, with a short fixed prompt, in a folder of
     its own and not in the supervisor home (question sessions run there and must be able to mail
     their reports); its settings file is one Mentat wrote, whose hash it checks at every wake; the
     file denies the mail and launch commands by name, because a deny outranks an allow rule from
     the user's own or a local settings file; and the agent tool is one such a file binds, which
     today is Claude Code only. A session the owner named (`session:`), a project's `mentat`
     worktree (`project:`) and a session Orca restored cannot be shown to be narrow.
  **`cases` mode cannot be switched on, and says why, while neither form is in place.** The
  `supervisorTarget` setting keeps its meaning for `prompt` mode.
- While there is no sender, acts wait as `held` with the reason `no-sender`, as the driver's do.

**`session`** (step 3.10; by decision D3 both callers are built). The request is mailed to the
supervisor session as a check is today. The answer comes back through a tool on a stdio MCP server of its own, registered only in
the supervisor home's settings and not in the server every agent session gets. The tool does one
thing: it writes the raw answer into a private folder. The worker runs `readAnswers`, so the server
needs none of the worker's modules and can follow the rules of the `pr-review-*.ts` files. The
nonce is used once and expires with the check; it keeps a late answer out and is not
authentication, since mail can be read by other sessions. This form keeps a thinking session with
tools, so the mailbox conditions above cannot hold for it; it is offered for an owner who wants
that trade.

**What leaves the machine.** A model call sends the frame, the guidance, one project's facts and
its cases to the provider of the agent tool the owner named. The request holds: session names and
states, branch and pull request names and states, ticket subjects, ledger events, the scrubbed ends
of last messages and the scrubbed text of mails and answer reports, and at most the last 4,000
characters of a failed CI step. A project in `excludedProjects` contributes nothing. The panel
lists this before the first call (D18).

### 4.8 Completion and counters

In `prompt` mode the supervisor writes the `completed` file, as today. One thing is added in both
modes: **the counter never goes back.** The highest value seen is kept in the wake state, and a
lower number in the file is not taken. Today nothing stops an old session that finishes late from
writing an old number, and after a switch of modes that is no longer rare.

In `cases` mode:

- Code keeps the counters in a record of its own (`checks.json`); the `completed` file is not read.
- A call that ends closes its check, as `done` (the answers were read, whatever was accepted) or
  `failed` (no output, not the shape, the time limit). There is no re-send of one check.
- **A failed call is retried with backoff**: after 10, 30 and 60 minutes, then every hour, without
  end. The owner is warned once per outage and once more when it is over. A failed call counts
  against no case (§4.2), so when the provider is back the same cases are asked. Today's rule
  (three re-sends, then wait for the owner) fits a session that can still finish late; a dead
  process cannot, and supervision would stop until the owner acted.
- Refused answers are not a failed call. Their cases are open again with an attempt counted. Three
  calls in a row with nothing accepted warn the owner.
- At most `MAX_MODEL_CALLS_PER_HOUR` (12) and 120 a day. At the cap the cases wait and the owner is
  told once.

**Switching the mode.** The setting is refused, with the reason, until every part it needs is in
place: the step that builds `cases` mode, a caller that passed its containment test, a mailbox in
one of the two forms. A switch is a small procedure, not a flag:

- *To `cases`:* refused while an agent session is connected as the supervisor: it has the mail
  rights of `prompt` mode and a prompt that tells it to record answers, so it would act beside
  code. The owner closes it; Mentat closes no session. Then an open check is marked superseded;
  code's counter starts at the larger of `requested` and `completed`; **every mail older than the
  switch is recorded as dealt with**, and the panel shows how many, so that a week of mail the
  supervisor already answered does not come back as cases.
- *To `prompt`:* a running job is ended; pending local writes are finished, not dropped; pending
  sends are dropped, each as a journal line, since the supervisor's own survey will find those
  sessions again; code's counter is written to the `requested` and the `completed` file, the open
  check and its re-send count in the wake state are cleared, and the counter is the floor from then
  on. A mailbox session's handle is recorded as one and is never picked as the supervisor.
- **What the owner put in is never dropped by a switch**: a task the owner sent that is not yet
  delivered goes the way of the mode it lands in (in `prompt` mode, the task mail of today), and
  the panel lists what was carried over.

The procedure runs wherever the setting is changed, the command line included: `changeSetting` in
the worker gets a branch for `supervisorMode`, as it has one for `driverMode`.

Both directions are tested with a check open, with a late write to `completed` after the switch
back, and after two switches and a restart.

### 4.9 Modes, the prompt and the guidance

`supervisorMode`: `prompt` (the default; today's behaviour) or `cases`.

- **`prompt` mode** reads the approved prompt through `resolveActivePrompt`, as today. The facts
  block (phase 2) and the case list (step 3.1, as a "what needs you" list) are appended after it,
  like the notes today.
- **`cases` mode never sends the approved prompt or the built-in prompt.** The frame is code. The
  owner may approve a separate, short **guidance** text for this mode. It has its own approved
  record and its own proposals, and is read only through `resolveActiveGuidance`. It shares the
  machinery that binds an approval to the sha256 of what was shown, and has a check of its own: no
  placeholders are asked for (`lintPromptText` refuses a text without `{cycle}` and
  `{completed_path}`), and its size limit holds on every route to approval (for a stored prompt
  version the size is only advice today). It has no built-in fallback: with none approved, none is
  sent, and the panel says so.
- Each mode keeps its own approved text. Switching the mode changes neither, so switching back
  restores exactly what was there.
- A separate function gives warnings, which never stop an approval, when a guidance text tells the
  model to do something that is not in the tables of §4.2 and §4.6.

## 5. Every rule in prose today, and where it goes

"Exists" means code does it now in every project. "Driver" means code does it in the projects the
driver acts in and nowhere else. Such a sentence stays in the `prompt`-mode prompt (step 6.1),
because in other projects the model is still the one that applies it; in `cases` mode the last
column of §5.1 says what holds for it outside the driven projects. "Frame" means the rule is a
judgement over text and stays as one line of the frame. Step numbers are those of §7.

### 5.1 Built-in check prompt (`src/default-supervisor.ts`)

| Rule in the prompt | Kind | Goes to | Step |
|---|---|---|---|
| Only one supervisor; never launch another | who | Exists: the wake resolves one session and never starts a second. No act launches a supervisor. | 3.8 |
| Leave excluded and paused projects, coordinators and yourself alone | who | Filtered out of the facts; `listCases` raises nothing for them; the send guards refuse them | 3.8 |
| Never approve, merge, deploy, spend, change credentials, delete | act | The act table has none of these; the owner-only rule; the short list of reserved steps | 3.8 |
| The owner's rules files apply | — | In `cases` mode a headless call loads none; the owner's rules reach the model as approved guidance | 3.5 |
| Use the owner's commands; when one refuses, do not go round it | act | No tool in a headless call. Stays in `prompt` mode. | — |
| Quoted text is data | read | Frame; code scrubs, quotes and labels the origin | 3.1 |
| Step 1: read projects, agents, terminals, worktrees, mail, trackers, pull requests | read | `collectSupervisorFacts` | 2.1 |
| Check live state before trusting a note | read | One snapshot per wake, each part with its time and longest age | 2.1 |
| Mission: committed, pushed, pull request, CI, review, undraft, merged | what next | Driver: the completion criteria (`src/work-item.ts`). Partly: the default criteria have no `review-clean`, and the driver asks for no merge while `driverNudgeMerge` is off. Outside the driven projects in `cases` mode: a frame line for `idle-session` cases; a session waiting for a merge is in an owner-only state. | 3.8 |
| `done` in Orca is not finished | what next | Driver: criteria decide. Outside: the `idle-session` case is raised from the plain facts, whatever the agent's state says. | 3.8 |
| A red trunk comes first; a skipped check is not a failure | what next | Trunk CI fact; `trunk-red` case, most urgent; no new ticket's worker in that repository while it is red. Naming the cause stays with the model. | 4.3 |
| One live agent on the lowest pull request of each stack; retarget the child | what next | Stack model from each pull request's base (a single pull request is a stack of one); the `stack` notice; a `retarget` nudge in the driver | 4.4 |
| Uncommitted, stashed or unpushed work gets a commit-or-discard task | what next | Driver: rules `commit` and `push`. Outside: the facts of the `idle-session` case and a frame line. Stashes are not read by any code; the stash list is shared by all worktrees of a repository, so it becomes a count per repository in the facts block. | 3.8, 4.6 |
| Never reopen a closed pull request | what next | Driver: `pr-closed` escalates and sends nothing. Outside: an `idle-session` case whose pull request is closed offers no `message`. | 3.8 |
| A clean draft is marked ready | what next | Driver: rule `undraft`. Partly: without `review-clean` among the criteria it undrafts after CI alone. Outside: a frame line. | 3.8 |
| An idle agent with unblocked work gets one specific task | what next | For work a session already has: Driver, or the `idle-session` case. For a session with no work item: the `capacity` case. | 4.2 |
| Mail between checks is answered only when it asks something | whether | Mail type and Mentat's record of mail it dealt with decide what is a case; skipped `status` mail is counted | 3.8 |
| Start a worker for the highest-priority task of an uncovered project; one worker per worktree; never twice | who, act | `capacity` case; code picks the ticket by priority and position, and the assignment function guards it. The task wording stays with the model. | 4.2 |
| Look at the machine's load before starting work; at 90% start nothing and stagger builds | whether | `machine-load.ts`; a guard on every assignment, and on the driver's gate runs | 4.1, 4.6 |
| After a merge, send the exit routine, then remove the worktree, branch and workspace | act | The exit routine exists (rule `exit-routine`). Removal is not an act of this plan (D14). | 4.8 |
| Subagents for read-only inspection only | act | No tools in a headless call. Stays in `prompt` mode. | — |
| A claim counts only with evidence you read | read | An answer must cite evidence of its case. Frame. | 3.1 |
| Read the whole error chain | read | Code fetches the end of the failed step's log as evidence; the reading is the model's. Frame. | 4.3 |
| Test "cannot be fixed" or "was there before" on the base branch; if you cannot, recommend more work | judge | A headless model cannot test. It can ask the working session to test (`message`) and judge what comes back. Frame. A baseline gate run is later work (§11). | 3.8 |
| A suggestion that deletes or widens: check what else it matches | judge | The same split: the check is asked of the working session. Frame. | 3.8 |
| "Flaky" only after reruns on unchanged code | read | Frame for now; a rerun fact is later work (§11) | — |
| Send a finding to the live session that holds the head branch | who | Code picks the recipient from the facts; the model never names one | 3.8 |
| A session that refuses on authorisation grounds: do not argue or repeat | whether | The decision `refused` ends messages for that case at once; the caps are the backstop | 3.8 |
| On a third review round with new findings in the same logic, ask for one structural fix | what next | The review process is data (`src/pr-review-process.ts`). The sentence moves into its next-step text at the configured round cap, worded as a condition ("if these findings are in the same logic as the last round's …"), so the working agent, which sees the findings, judges. | 4.7 |
| Record a blocker when the question is handed out; keep it open until answered | write | The hand-out appends `block` in the step that records the item as sent; open blockers are computed (`computeBlockerState`) | 3.8 |
| Keep it open until the owner's answer is recorded in the owner's words | write | Answer reports and the `owner-answer` case | 3.8 |
| Never report "no blockers" while a question is open | write | Code reports blockers; the model does not | 3.8 |
| One blocker per cause; say so once so that one answer releases them all | judge | Code groups cases that share a pull request or ticket; a brief may cover its group, and the owner sees the list. Frame. | 3.8 |
| An answer covers what it names; never repeat a destructive step | judge | The `settles` case and its limits (§4.6). No act of this plan is destructive. | 3.8 |
| Record what is left as a known residual | write | Not carried over: no record exists for it. Listed in §11. | — |
| A tool or service that is down: diagnose once, one blocker, do not probe again | whether | The `outage` notice, once per part and reason. Code reports that a read failed; diagnosing a service is not something a headless model can do. | 3.8 |
| Step 5: write a brief for every item waiting on the owner | prose | Stays with the model, as the `brief-gap` case (§5.3) | 3.8 |
| Step 6: look up earlier answers and standing defaults before asking | read | Exists in part (§5.2) | 3.3 |
| Step 6: whether an earlier answer or a default settles the choice | judge | The `settles` case | 3.8 |
| Step 6: you never ask; who asks; batches; urgent items at once | who, when | Exists for batches. Urgent hand-out moves to code (D10). | 3.8 |
| Step 7: never print or mail a secret | write | Frame; code redacts, and refuses on a high-precision match | 3.1 |
| Step 8: report actions and judgements | write | The stored answers and the journal are the report; the panel shows them | 3.9 |
| Step 8: open pull requests, no merge and no change in blockers is a failure to explain | whether | The `no-progress` notice | 4.5 |
| Step 8: write `{cycle}` to `{completed_path}` | write | Code closes the check | 3.8 |

### 5.2 Ask policy (`askPolicyInstructions`, `src/ask-policy.ts`)

| Rule | Goes to | Step |
|---|---|---|
| Search the whole ledger and every project's briefs for the item's id and each pull request, branch, commit and ticket | Exists in part: `findPriorAnswers` searches ledger answers only, matches pull requests and tickets only, and returns one match. It is widened to briefs, branches and commits and to every match; a repository's default branch is never a match, since every item shares it. What may *settle* is narrower than what is *shown* (§4.6). | 3.3 |
| If already answered, act on that answer after re-checking live state | The `settles` case; the answer function's second look | 3.8 |
| A standing default settles the choice | The `settles` case, with the default as the candidate. Today a default alone holds no hand-out. | 3.8 |
| If a question on the same item is still open, add to it | Code refuses a second open item with the same id or reference and updates the brief instead | 3.8 |
| Re-ask only when a fact the answer rested on changed; use a new id (`<ID>-R2`) | Code allows a re-ask only when the case's `changeKey` changed or the session answered `NOT COVERED`, and assigns the id | 3.8 |
| Decide and report when a rule, an answer or a default settles it, or the only sensible option is to wait | Frame (judgement); the decisions `settled`, `wait` and `not-waiting` | 3.8 |
| Never write or edit a standing default | No act writes one | 3.8 |
| A question another session wants answered stays with that session; record each answer when it reports | Hand-out by code; answer reports | 3.8 |
| Reminders whose date has come | No reminder date or source exists in the data. Listed in §11. | — |
| Lead with the thorough option; fix it instead of asking | Frame (judgement) | 3.1 |
| Urgent items are handed out at once and recorded as sent in the same step | Code, on the answer's `urgent` reason (D10) | 3.8 |

### 5.3 Brief rules (`briefInstructions`, `src/blocker-brief.ts`)

| Rule | Goes to | Step |
|---|---|---|
| Every item waiting on the owner has a brief | `brief-gap` cases | 3.8 |
| Title of at most 10 plain words; summary of 2 to 4 sentences; 2 to 4 real alternatives; recommendation starting "Option N:"; no "keep on hold" option | `readAnswers` checks the title length, the option count, the recommendation's start and the hold option. Today `briefProblems` checks only that five fields exist, two options and a source. "Plain" and "real" stay judgement. | 3.1 |
| Confirm the item is still waiting | Code: the case is raised unless a fact says the item is resolved | 3.8 |
| Sources that were read and re-verified | Code lists the sources it read as evidence and stamps `verified_at`; the model asks for more with `needs-evidence` | 3.8 |
| `id`, `terminal`, `since`, `waiting_on`, `evidence` | Filled in by code | 3.8 |
| `tasks`, `impact`, `parallel` | The model's text, required: the reader of the file requires them | 3.1 |
| An option that closes the ticket | `action: "close"` only for a ticket item; the panel names the consequence | 3.8 |

### 5.4 Texts added to a check

| Text | Goes to | Step |
|---|---|---|
| `briefInstructions`, added when a custom prompt lacks its marker | `prompt` mode only. In `cases` mode the frame and §5.3 replace it. | 3.8 |
| `askPolicyInstructions`, added when a custom prompt lacks its marker and `askPolicyForCustomPrompts` is on | The same | 3.8 |
| The digest line, in each of its forms (Mentat hands out, or the supervisor does), with its sentence on urgent items | Code always hands out, urgent items too; nothing is told to a model | 3.8 |
| `handoffNote`: what was handed out and what is held, with reasons | Evidence of the cases it concerns; the Cases card | 3.8 |
| `askDelegationLine` with a launch command for the question session | Exists: `runAskHandoff` starts that session. It stays in `prompt` mode, where the supervisor still hands out urgent items; `AGENTS.md` is reworded in the same pull request. | 3.8 |
| "Possible earlier answers", "Standing defaults", "Refused standing defaults" | Candidates of the `settles` case; refused defaults become a notice | 3.8 |
| `formatBriefGapNote` | `brief-gap` cases | 3.8 |
| Excluded and paused notes | Not told: what is held is filtered out | 3.8 |
| `driverNote`, with its rule line ("You decide the next step for each") and its line naming the driven projects | `escalation` cases from the same rows; the model no longer decides "the next step" in the open | 3.8 |
| `resendNote` | Not sent in `cases` mode: there is no re-send | 3.8 |
| `launchNote`, with "verify availability on the target host" | Read by the assignment function | 4.1 |

### 5.5 Texts sent to working sessions

These are fixed texts of code already, and they stay text: they tell another agent what to do.

| Text | What code can check behind it | Step |
|---|---|---|
| Hand-out texts (`ASKING_RULES`, `answerRule`, `crossTaskPrompt`): ask every item in one turn, one line per item, change no file, start no other work | The report's lines and ids, by code (§4.2) | 3.8 |
| Nudge texts (`STANDING_RULES`, `OPEN_QUESTION`, `RESERVED_MERGE`) | Code already reads the `BLOCKED:` answer. Unchanged. | — |
| `supervisorTaskMail` | In `cases` mode the task goes to the task store with the same quoting and the same statement of who wrote it | 3.4 |
| The envelope and the fixed lines of §4.2 and §4.6 | New. Code reads the reply `NOT COVERED`. | 3.3 |

### 5.6 Self-review (`DEFAULT_SELF_REVIEW_INSTRUCTIONS` and the text in `performWake`)

| Rule | Goes to | Step |
|---|---|---|
| Find idle agents while work existed, duplicate dispatches, skipped verification | Counted by code from the journals and the ledger and given as facts | 5.2 |
| Find questions the ask policy should have avoided | Counted by code: re-asks of answered items, questions settled, `NOT COVERED` replies | 5.2 |
| Token efficiency | Request sizes and call counts from the journal | 5.2 |
| Append a dated summary; do not modify `{completed_path}` | Code writes the summary from the counts; no model touches the counter | 5.2 |
| Never propose a default that grants reserved authority | Code runs `reservedTerm` on a proposed default | 5.2 |
| Write a proposal; never a prompt version; size budget | The proposal's text stays a model's; code writes the file and enforces the rules | 5.2 |

### 5.7 Other model prompts in the plugin

| Text | Verdict |
|---|---|
| Evaluator prompt (`buildEvaluatorPrompt`), launched on a new `block` where an evaluator worktree is configured | Unchanged, and reached only from the owner's own blocker action in the panel. No act of this plan starts it. Its reads (the ledger history of one item) could be given by code; later work. |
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
| `checks.json` | The counters, the generation and outcome of each check in `cases` mode, the backoff |
| `pending.json` | Planned acts not yet run, each with its claim |
| `results/<check>.json` | The accepted answers and the refusals of one check; the request's hash, case keys and evidence ids |
| `sends.json` | The supervisor side's sends of the last day: recipient, thread, kind, result |
| `journal.jsonl` | One line per wake's need, per answer and per act; rotated at 5 MiB |

In the plugin's own store (`orca.storage`, where the briefing agent's handles and counts already
live), written through one queue: the hand-out record, the hashes of the briefs Mentat wrote, the
record of assignments, the owner's tasks, the ids of mail dealt with and the handles used as
supervisor. These are the records an act takes its authority from, and they are kept out of a
folder that sessions are told about. Whether a session can write that store all the same is spike
S5; until it is known, nothing in the store counts as protected from a session.

Orca caps a plugin's store at 5 MB, and the briefing agent's record is already pruned for that
reason. Every record here has a bound. Mail ids are kept per handle as a cut-off time plus the ids
newer than it (at most 2,000, and 30 days); mail older than the cut-off is never a case. Hand-outs
with an outcome go after 30 days; unresolved ones are kept (at most 500, and the oldest beyond that
is a notice to the owner). An assignment goes 30 days after its subject closed, a delivered owner
task after 30 days. A write to the store that fails stops the act it belongs to and warns the owner.

**Settings** (`orca-plugin.json`), each validated in one place (`src/supervisor-settings.ts`) and
reachable from the command line through `mentat.setSetting` with that validator (`ruleProblem`).
None of them is an approval: the guidance text is approved by its own handler, bound to its bytes.
A change of one of those marked * raises a notice to the owner (§4.2). A setting whose change
has work to do is changed by the function that does the work: `supervisorMode` runs the switch of
§4.8, and a change of `trackerRefreshMinutes` restarts the timer when the settings are taken up.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `supervisorMode` * | `prompt` \| `cases` | `prompt` | Who decides what a check does; `cases` is refused until its parts are in place (§4.8) |
| `checkWhenNeeded` | boolean | false | Skip a wake with no need (`prompt` mode; `cases` mode always does) |
| `maxQuietMinutes` | 60–1440 | 60 | Longest time without a check (D2) |
| `standingReaskMinutes` | 15–720 | 60 | How often a lasting condition is put before the supervisor again (`prompt` mode) |
| `outageAfterMinutes` | 10–1440 | 30 | How long a part may be unknown before the owner is told |
| `supervisorCaller` | `headless` \| `session` | `headless` | How the model is called in `cases` mode |
| `supervisorCallerAgent` * | text | empty | The agent tool a model call runs; empty: no model call at all |
| `supervisorCallerModel` * | text | empty | Its model |
| `supervisorShadowCalls` * | boolean | false | Whether shadow calls run beside `prompt`-mode checks (step 3.3) |
| `modelCallTimeoutMinutes` | 1–30 | 10 | Time limit of one model call |
| `guidanceMaxChars` | 0–6000 | 4000 | Size limit of the guidance text |
| `supervisorDisabledCases` * | text | empty | Case kinds that are not raised; `owner-answer` and `survey` cannot be named |
| `idleCaseMinutes` | 15–1440 | 60 | Idle time before an `idle-session` case |
| `unansweredQuestionDays` | 1–30 | 3 | Age of a handed-out question before the owner is told |
| `noProgressHours` | 4–168 | 24 | Time without progress before the notice |
| `supervisorStartProjects` * | text | empty | Projects in which code may start workers; empty is nowhere |
| `maxWorkersStartedPerHour` | 1–10 | 2 | Cap on starts |
| `loadLimitPercent` * | 50–100 | 90 | Load above which no work is given out and no gate runs |
| `trackerRefreshMinutes` | 0, 15–1440 | 60 | Ticket index refresh; 0 is off (D15) |
| `driverStacks` | boolean | false | The driver waits for a parent pull request (step 4.4; a `driver*` setting, validated in `src/driver-settings.ts`) |

**Panel**, Supervisor tab, built as HTML strings by pure modules like the Driver tab:

- Clock card: the last 20 wakes with what each did, why and how long it took, including "quiet:
  nothing to judge", "partly unknown: could not read …" and, in shadow, "would have been quiet".
  The time of the last wake is shown apart from the time of the last change, so that a quiet day
  does not look like a clock that stopped.
- A Cases card: open cases with kind, subject, age, state, last decision and what the act did; the
  refusals of the last call; the notices, with the entries that wait for the owner's confirmation;
  answers recorded from a session's report and questions a model settled, each marked as such (D8,
  D9); what a `survey` reported missing; skipped mail.
- A mode switch with the shadow counts beside it (§8) and, when it is refused, the reason. The
  counts are advice: the setting can also be changed from the command line.
- A task box: the owner's text and, if the owner wants to name it, a target (a project, or one
  session). Without one a model picks from code's list (D16), and the panel shows whom the task
  went to and why.
- The caller: the program, its version, the model, the result of its containment test, and what a
  call sends (§4.7).

## 7. Phases

Each numbered step is one pull request with its tests, and leaves `main` working. Order within a
phase is the order given. A step that changes behaviour updates `GLOSSARY.md`, the module map and
the conventions of `AGENTS.md` in the same pull request, not later.

### Phase 0: groundwork, no change in what is sent

| Step | Change | Tests |
|---|---|---|
| 0.1 | A precheck that blocks dispatch returns `warning: true` with the reason. | `src/worker.test.ts` (where the notify-once logic lives): a missing backlog report notifies once. |
| 0.2 | The ledger and clock locks move to the Node lock, as a migration (below). | Two processes; a stale holder; an older version holding the old lock; a downgrade. |
| 0.3 | `supervisor-facts.ts` and its types, from reads that exist, each in a form that reports failure (defect 7). `driver.escalations()` returns rows, counts and driven projects as data, or unknown with its reason; `driverNote` is built from it, text unchanged. The driver's rows for sessions it only observes are not in it (D1). | Table tests per part: known, each kind of unknown, held, observed, a repository name two repositories share. A golden test that `driverNote` did not change. An unreadable decisions file is unknown, not empty. |
| 0.4 | New reads: supervisor mail by handle and id; open pull requests and trunk CI per pinned repository; `machine-load.ts`; the ticket index on a timer for the trackers read through Orca's CLI, with priority, position, blocked-by, "assigned to this account" and the time of each tracker's last good read; a list as long as its limit is read on, or marked incomplete. Spike S2 first. | Fakes in `src/fixtures/driver-fakes.ts` extended; a failed read is unknown; a full page is told, not taken as complete; no forge read for a project without a pin; a tracker that fails keeps its old age. |
| 0.5 | The hand-out record: the intent (item, the brief's hash, target, host) is written before the send or the launch, the outcome after it, with the mail's id or the launched session's handle and id. Items handed out before this step are entered once from the `sent` events and the record of question sessions; one whose recipient cannot be told is marked so. The `unanswered-question` notice. | `src/worker.test.ts`: the record after a mail hand-out and after a launch; a launch that timed out and started all the same; a send whose record write failed; the one-time entry of old items. |
| 0.6 | `supervisor-cases.ts`, `case-life.ts` and `check-need.ts` with the phase 3 kinds, computed at every wake and written to the wake log with the wake's duration; the Clock card shows the last wakes and gets a "check now" button. Nothing is skipped. The owner's tasks are an empty list until step 3.4. | Table tests for every kind, every "never a case" line and every transition; every state can be left; a clock-only change moves no `changeKey`; a worker test that a wake sends exactly what it sent before. |
| 0.7 | "Since the last completed check": the signals of §4.3 from two snapshots, the case keys of 0.6 among them. | Table tests on two snapshots, including an unknown part on either side. |
| 0.8 | `src/prompt-rules.ts`: one entry per sentence of every prompt text, with its exact words, where it goes (`code`, `judgement`, `format`, `data`) and its step. | The test renders each text with fixed inputs (also the texts built inside `performWake`, `digestLine` and `buildEvaluatorPrompt`), splits it into sentences and requires equality with the list, so a new or reworded sentence fails until someone classifies it. The number of `code` entries still present in a prompt may fall and never rise. |
| 0.9 | The OpenProject rows are read from Node over HTTP, with the address and a token file named in settings; the token is handled as the review tool handles its own (never printed, logged or stored). Until this step the timer leaves OpenProject to the Refresh button, and its rows count for a decision only while they are fresh. | A fake server: paging, a failed page, a token that appears in no output and no error. |

A keyword count was the first idea for 0.8 and was dropped: tried on the present texts it counted
50 of 160 clauses, missed rules such as "at 90% or more … start nothing new", and a reworded rule
would have lowered it.

**The lock migration of step 0.2.** A lock made by creating a file and a `flock` on the same path
do not see each other, and the manifest promises that the built-in clock "never collides with an
external clock", which takes `clock.lock` with `flock`. An older version of the plugin in another
window does the same for the ledger. So:

- the Node locks get file names of their own, and are never judged stale by the age of the old
  lock files;
- for one release, where `flock` exists, the worker also takes the old lock (the ledger) or probes
  it without waiting (the clock, as `probeClockLock` does today) and does not run a clock or write
  the ledger while an old holder has it. On a platform without `flock` there can be no old holder;
- the Node lock waits with a time limit, as `withFlock` does (`acquireDriverLock` refuses at once),
  and the clock's lock is kept alive by a keeper for as long as the clock runs;
- an external clock script is given a small Node entry that takes the new lock, in the same pull
  request, and the release note says so;
- the old locks are dropped one release later. Tests cover an old holder and a new one in both
  orders, and a downgrade.

### Phase 1: whether and when

| Step | Change | Tests |
|---|---|---|
| 1.1 | `decideWake` takes the need as its last step. With `checkWhenNeeded` on, a wake with no need is `skipped` with the reason `quiet`. `maxQuietMinutes` and a forced check override it. The counter never goes back (§4.8). | `src/wake.test.ts`: every order of busy, offline, open check, re-send, self-review due, compact pending and quiet; the warnings still come; a late lower number in `completed` is not taken. |
| 1.2 | A due batch of owner questions is handed out first at every wake, before the precheck and the presence decision. A question session is started only when the handle for its report is known, and the batch's slot is used up only when every due item went out (defect 11). | `src/worker.test.ts`: quiet, busy, open-check and offline wakes with a due batch; recorded once; with no sender nothing is started, nothing is recorded as sent and the slot stays open. |

Depends on 0.6 and 0.7. The owner turns `checkWhenNeeded` on after looking at the shadow counts.

### Phase 2: reads

By decision D1 the block lists the plain facts of sessions in projects the driver does not act in,
and nothing of the driver's judgement of them. Step 2.1 rewords the sentence in `AGENTS.md`.

| Step | Change | Tests |
|---|---|---|
| 2.1 | The facts block is appended to every check, with what is held filtered out. Step 1 of the built-in prompt becomes one line: "The facts below were read by Mentat at the time shown; read a source yourself only to judge an item." | Golden text; size cap; scrub and quote order; nothing of a paused project in it; an observed session's plain facts are in the block and the driver's judgement of it is not. |
| 2.2 | The "since the last completed check" block of 0.7 is appended. | Golden text. |
| 2.3 | Coverage in the block: projects with no session and projects with only idle sessions, told apart. | Table tests; the panel's count follows the same function. |

### Phase 3: cases, answers and acts

| Step | Change | Tests |
|---|---|---|
| 3.1 | `check-request.ts` and `check-answer.ts`. In `prompt` mode the case list is appended as "what needs you". | Golden request for one project; the budget with guidance at its limit; a refusal test for every check in §4.5; fuzzed answers never throw; an unknown field is refused; the short list of reserved steps passes the driver's nudge texts and sample ticket titles. |
| 3.2 | `model-call.ts` and `model-invocation.ts`: the headless caller as a job, its settings, its containment test, and the panel's lines about it. Spike S3 first. No call is made while the caller settings are empty. | Fake process: time limit, empty output, output that is not JSON, a secret in the output, a worker replaced during a call, a changed version that fails the containment test. A real call is a manual step in the pull request, as for the review tool. |
| 3.3 | `supervisor-acts.ts`: the answer function with its second look, the brief writer, the envelope, the send path with its record and caps, the journal; the provenance fields of a ledger event; `findPriorAnswers` widened (§5.2); the driver's guard readers take a host, so that the supervisor side can read them for one session. In shadow, with `supervisorShadowCalls` on: `supervisorMode` stays `prompt`, a call runs beside the check at most once an hour, every act is `would`, and shadow memory is a file of its own so that it marks nothing as dealt with. | Guard tables for `message` and `reply`; the caps; a pass and a send in the service's queue; intent, second look, outcome; a crash at each step of the order of work; a brief written beside existing ones and read back through the hand-out; a `block` done twice. |
| 3.4 | The owner's task store and the task box, with a target the owner may name; the `task-target` case for a task without one (D16). The briefing card's Send gets the same optional target, and `briefing.sendTask` takes it. In `cases` mode `briefing.sendTask` needs no supervisor handle (today it refuses without one) and writes to the store, with the same hash check, the same claim before use, the same count and the same statement of who wrote the text; the claim holds the approved text and the target, so that an undelivered task survives a switch of modes. | A task is delivered once; text with invisible characters is refused as today; a record without a matching stored hash is ignored; a task claimed and not yet delivered across a switch. |
| 3.5 | The guidance text with its own check and approval; `checks.json`. | Approval bound to the bytes shown; too long is refused on every route; a text without placeholders is accepted as guidance and still refused as a prompt. |
| 3.6 | Answer reports: the cutting into entries, the `owner-answer` case, the notices for unmatched reports and unanswered questions. | A report of eight entries, longer than any evidence item; two entries whose answers a model would swap; "keep this on hold" is a hold; a sender that matches no hand-out; a report to an old supervisor handle. |
| 3.7 | The mailbox, in the form spike S1 gives: the plain terminal, or the agent session in its own folder with the checked settings file. | The hash check; a changed settings file stops the mode; a question session in the supervisor home can still mail its report. |
| 3.8 | `cases` mode: `decideCasesWake`; the wake starts model calls instead of mailing a check; the acts of §4.6 run except new workers; the switch procedure in both directions. The setting is refused until this step, the caller and the mailbox are in place. `AGENTS.md` is reworded where it says the supervisor hands out urgent items and where `askDelegationLine` is "in every check". | The scenario tests below. |
| 3.9 | Panel: Cases card, mode switch with shadow counts, the entries that wait for confirmation. | `panel/*.test.js` for the HTML builders. |
| 3.10 | The `session` caller and its MCP server (D3: both callers are built, the headless one first). | As for `src/pr-review-mcp.test.ts`; a second use of a nonce is refused. |

**Scenario tests** (`src/supervisor-scenarios.test.ts`), over whole wakes in simulated time with a
fake model, Orca, ledger and forge. The table tests cannot catch faults that span several wakes:

- a question is written, handed out, answered by the owner in the session, recorded, the blocker
  cleared and the session released by the driver;
- an earlier answer settles a question, the session answers `NOT COVERED`, and the question goes to
  the owner; a settled answer is never a candidate for the next question;
- a blocker with no pull request and no ticket gets its brief and is handed out;
- a three-hour outage of the model call, then recovery: one warning each way, and the same cases
  are asked afterwards;
- a session that answers every message: the caps hold;
- a session waiting for a merge mails "can I merge now": no model text goes to it;
- the owner types in the mailbox session for an hour: hand-outs, calls and acts go on;
- one paired host is down: everything else goes on;
- a crash at each step between the answers and the outcome of an act; a job that ends while a wake
  begins;
- a switch of modes in both directions with a check open, with a pending answer, and with an old
  session that writes `completed` late;
- a flood of mail from one session does not keep an older escalation out of the request;
- 60 wakes in `cases` mode: no self-review, no `/compact`, no stall;
- the owner sends a task without a target: a candidate is picked and the task is delivered once;
  with `no-fit`, or with no candidate, it goes back to the owner; the candidate list holds no mail
  and no message text;
- a property over random histories: no open case stays both unasked and unreported for longer than
  a set time, and every state of a case can be left.

### Phase 4: rules that leave the prompt

In the order given; each needs phase 3.

| Step | Change | Tests |
|---|---|---|
| 4.1 | The assignment function with its four kinds, in shadow (`would`), with `supervisorStartProjects` and the record of assignments. | Each kind passes its own test once and is refused for each guard; never two assignments of one subject, also after a crash; the ticket is read again from the tracker; a ticket reassigned during the model call is not given out. |
| 4.2 | The `capacity` case: a project with no session, or a session idle with no work item. | Candidate order; a ticket answered `not-workable` is skipped for a day; no new ticket's worker while the trunk is red. |
| 4.3 | The `trunk-red` case, for pinned repositories. Two reads are new: the end of the failed step's log for each kind of forge the driver reads (the only log reader today is the review tool's, for one kind), and the merge commit of a merged pull request in the driver's fact, since after a squash the trunk's commit is not the branch's head. Where the log cannot be read there is no case: the owner gets a notice. Code picks who is told: the live session whose pull request merged that commit, else a new worker where starts are allowed, else the owner. | `pending`, `none` and `unknown` are not red; a repository without a pin raises nothing; a squash merge is matched by its merge commit; no log, no case. |
| 4.4 | Stacks. A pull request whose base is the head branch of another pull request of the same repository is a child: of an open one, for which it waits, or of a merged one, after which it is to be retargeted (today the driver's rule `pr-base-mismatch` reports that as `blocked`). Driver, with `driverStacks` on (open decision 6 of `docs/session-driver.md`): such work is in a new state `wait-parent`, defined in `src/work-states.ts` and picked only by `decideSession`; a `retarget` rule joins `NUDGE_RULES`; any new guard gets a `GuardId` and any new escalation a `newsKey`. Supervisor side: the `stack` notice. | Table tests over chains, a merged parent, a closed parent and a loop. |
| 4.5 | The `no-progress` notice. | Table tests on two snapshots. |
| 4.6 | The load guard on the driver's gate runs; the stash count per repository in the facts block. | Guard tests. |
| 4.7 | The third-round sentence moves into the review process's next-step text, as a condition, at the configured cap. | `src/pr-review-process.test.ts`. |
| 4.8 | The sentences on removing worktrees and branches leave the built-in prompt (D14). | The rule list of 0.8. |
| 4.9 | Assignments stop being `would`: new workers are started in the projects of `supervisorStartProjects`, one project at a time. | A scenario test per kind of subject. |

### Phase 5: containing the model

| Step | Change | Tests |
|---|---|---|
| 5.1 | The supervisor session's launch in `prompt` mode is narrowed through the `agent.launch.before` hook. The event names no launcher, so just before its own launch the worker notes what it expects (workspace, agent, the hash of the command, a short expiry) and the hook narrows only a launch that matches. After the launch the worker checks that the session was narrowed and does not use it as the supervisor otherwise. A session Orca restored is treated as not narrowed. The hook is declared to let a launch pass when the hook itself fails (D6). Needs a hook in the manifest, so the owner approves the plugin again. Spike S4 first. | Hook unit tests; a launch that is not Mentat's passes untouched; a copied command without the expectation is not narrowed. |
| 5.2 | Self-review in `cases` mode: counts from the journals as facts, a model call for the proposal's text, the file written by code. A standing default the model proposes is a field of its answer: code refuses one that names a reserved step and puts the rest into the proposal for the owner. No code writes a default. Until this step no self-review is decided in that mode. | Table tests; a proposed default with a reserved term is refused. |

### Phase 6: shrink

| Step | Change |
|---|---|
| 6.1 | The built-in prompt for `prompt` mode loses only what code now does in every project: the reading list of step 1 and the texts the facts block replaces. Rules marked "Driver" in §5 stay, because `prompt` mode is where the model still applies them (D7). |
| 6.2 | A last pass over `GLOSSARY.md`, `AGENTS.md`, `README.md` and the progress table of `docs/factory-roadmap.md` for anything the steps left behind. |
| 6.3 | A release note for owners with a prompt version of their own: which lines code now owns, taken from the rule list of 0.8. |

### Spikes

Short experiments whose result decides a later step. Each ends with a paragraph in this file. S1 to
S3 and S5 are done in phase 0, S4 before step 5.1.

| Spike | Question | If yes | If no |
|---|---|---|---|
| S1 | Can the worker send mail that sessions can answer without an agent session behind the supervisor's handle (a plain terminal as the mailbox, or no `--from`)? Does mail to an agent session start a turn in it? | No supervisor session is needed in `cases` mode | The mailbox is an agent session under the conditions of §4.7, and `cases` mode is refused where they cannot be shown |
| S2 | Can one session send mail with another session's handle as `--from`? Can the inbox be read newest first, or by a filter? What sets `handled` and `questionStatus`? Can a session on a paired host mail the supervisor's handle, and with which option? Can code see in a session's own record that the owner answered there after the hand-out (the result of a question tool, or a turn the owner typed), and tell that from mail Mentat sent? | The owner's turn is the proof decision D8 asks for | If `from` can be forged, no answer report is recorded by code: every entry waits for the owner's confirmation (D8), and a reply goes only to a sender Mentat can match otherwise. |
| S3 | Does each agent tool return one JSON document reliably from a call with no tool at all, with a planted file, hook and environment variable out of reach? | It is accepted as a caller | It is refused as a caller, with the reason shown |
| S4 | Does `agent.launch.before` fire for a launch the worker starts through the CLI; can the worker see afterwards that the session was narrowed; what does a hook fault do? | 5.1 as written | The narrowing stays in the profile and the headless call only |
| S5 | Can a session of the same user write the plugin's store, or call a panel handler from the command line? | The records in the store are no safer than the state folder, and §9 says what that allows | The store is the protected place §6 takes it for |

## 8. Rollout

As for the driver: look first, then act, one switch at a time.

1. **Shadow need** (after phase 0). Every wake logs its need, its cases and its duration. Compare
   for a week against what can be observed of each check: mail the supervisor sent (by id), ledger
   events it wrote, worktrees and sessions that appeared, between the check's dispatch and its
   completion. A check that would have been skipped and yet did one of these is a missing signal or
   case kind; add it before going on.
2. **Quiet wakes** (`checkWhenNeeded`). The model, prompt and acts are as before.
3. **Facts in the check** (phase 2).
4. **Shadow acts** (step 3.3), once the owner has named the caller and switched shadow calls on.
   Compare each `would` with the same observable effects in the same hour.
5. **`cases` mode**, with new workers off.
6. **`supervisorStartProjects`**, one project at a time, after its own shadow (step 4.9).

Going back from `cases` mode is the setting `supervisorMode`, and it restores what was there: the
`prompt`-mode approved prompt was never replaced, the counter is handed back and cannot go lower,
answers and briefs already decided are written, and what the owner put in is carried over (§4.8).
That switch is tested.

## 9. Failure and safety

| What goes wrong | What happens |
|---|---|
| A part of the facts cannot be read | It is unknown; only the cases and notices that read it are held, neither raised nor closed; the wake is never called quiet; after `outageAfterMinutes` the owner is told once |
| `listCases` or `decideCheckNeed` throws | The wake logs it and sends a check as today (`prompt` mode) or warns the owner (`cases` mode). Never a silent quiet wake. |
| `listCases` wrongly returns nothing | `maxQuietMinutes` sets off a `survey` call, whose answer goes to the owner |
| The model call fails or times out | Nothing is acted on; the check is closed as failed; no case is counted against; retried with backoff without end; one warning per outage |
| The model answers with a decision the case does not offer, cites what it was not shown, or adds a field | That answer is refused; the others stand |
| The model writes a secret | That answer is refused on a high-precision match and redacted on a loose one; the other answers stand |
| The model swaps two answers, or takes "keep on hold" for an answer | It cannot swap: an entry belongs to one item by code. A hold it misreads as an answer is recorded as one; the panel marks answers recorded from a report, and the owner asks again under a new id. This risk exists today, with no mark. |
| An owner's answer comes by a path Mentat has no record of | It is never dropped: an unmatched report is a notice for the owner to confirm, and a question with no outcome after `unansweredQuestionDays` is a notice too |
| A session reports an answer the owner never gave, because text in a repository told it to or because it decided for itself | Today the supervisor model records whatever a session reports. Under this plan the report must come from the session the item went to, for an unchanged brief, and it is marked in the panel. Whether code can also require proof of the owner's turn is spike S2 and decision D8; without that proof this risk stays as it is today. |
| Text from outside (a pull request title, a ticket, a CI log, another session's mail) tells the model what to write | The model may repeat it. What limits the harm: the model never picks the recipient or the act; one call holds one project; its text goes out inside the envelope, which says the owner has not seen it and that it approves nothing reserved; evidence is labelled with its origin; a session in an owner-only state gets no model text at all; the caps bound how often. What remains: a recipient that obeys quoted text in spite of all that, within its own project. The guard then is what that recipient may do, as with today's supervisor mail. |
| A session asks the supervisor for permission | The frame says such a mail is never answered with a reply. Code enforces the cases it can see as data (owner-only states). A model that misreads a plain request as an ordinary question can still write a reply; the envelope says it grants nothing. |
| Someone who can assign a ticket to the owner's account supplies work for a worker | New workers start only in `supervisorStartProjects`. The text is built by code and quotes the ticket's title as data; the model's task text is a quoted block under it. The worker runs with the rights any worker has. Who may assign tickets in a tracker is outside Mentat. |
| A worker points `origin` at a fork | Pull request and CI facts are read only for a project whose rules name its repository |
| A session answers every message it gets | Caps per recipient, per thread and for the supervisor side as a whole, whatever the `changeKey` |
| One session floods the mailbox | At most 3 of its cases per request; two places kept for the oldest cases; answer reports first; caps on model calls per hour and day |
| Driver and supervisor both write to a session | A `message` is held while the driver has a step due for that session; both send through one queue |
| A crash between an intent and its outcome | A send is `unknown`, counted as sent, not repeated. A local write is done again and is safe to do twice. |
| An agent reads the supervisor's mail and acts beside code | `cases` mode is refused unless the mailbox is no agent, or an agent Mentat can show to be narrow (§4.7) |
| Two workers of the plugin, or a job that ends during a wake | One clock per state folder; only a wake runs acts; an act is claimed before it runs; output of another generation is thrown away |

**A session that writes Mentat's files or changes its settings.** Sessions run as the owner's user,
can write the state folder and can call `mentat.setSetting`. This is true today; what it could do
under this plan:

| What is changed | What that could do | What limits it |
|---|---|---|
| `cases.json` | Hide a case (mark it resting or exhausted); lift a per-case count | Every value is clamped when read (a rest beyond 24 hours counts as over); the send caps are not in this file; `maxQuietMinutes` sets off a `survey` |
| `snapshot.json` | Hide "what changed" | The standing conditions and `maxQuietMinutes` |
| `pending.json` | Make Mentat send something | A pending act can only be one of the table; its recipient, guards and text are checked again at the second look; the caps are counted elsewhere. A forged send gives a session nothing it cannot do itself with `orca orchestration send`. A forged start still needs the project in `supervisorStartProjects` and a subject that the tracker or the forge confirms. |
| `results/`, `journal.jsonl` | Mislead the panel and the self-review | No act is ever taken from a stored answer |
| The ledger, `decisions/*.json` | Forge a brief or an answer | Agents write these files today. In `cases` mode a draft is handed out only when Mentat recorded its hash or the owner adopted it; an answer the answer function did not write is not a candidate for a settlement. |
| The plugin's store | Forge a hand-out record, an assignment, an owner task | Whether a session of the same user can write that store is spike S5. If it can, a forged owner task is delivered as the owner's: a hash kept beside a task in the same store proves nothing against a writer of both. The start guards still apply to it. |
| Settings | Switch `supervisorMode`, add a project to `supervisorStartProjects`, raise `loadLimitPercent`, name another caller | Each such change is a notice to the owner with the old and new value. `owner-answer` and `survey` cannot be switched off. A new caller must pass the containment test, and the mode is refused without its parts. |

**Where a model's word now sets something off that it did not before, or does by another route.**
Each is a decision in §10 with its own switch or cap: answers recorded from a session's report
(D8), a question closed as settled (D9), an urgent hand-out (D10), work given to a worker (D4), and
the choice of who gets a task the owner sent without a target (D16). For the last one the pick is
one of code's candidates, the delivery passes the same guards, and the owner can name the target
and take the model out of it.

## 10. Decisions

The owner answered these on 2026-12-29. Where an answer differs from what the plan had recommended,
the row says so and the plan was changed to match.

| | Decision | Answer | What follows |
|---|---|---|---|
| D1 | Worker sessions in projects the driver only observes | Their plain facts (Orca's lists, pull request state, tree state) are shown to the model, and the `idle-session` case exists with `message` allowed. Nothing of the driver's verdict is shown. Sessions of a repository whose name two repositories share stay out. | Step 2.1 rewords the sentence in `AGENTS.md` to "the driver's judgement of it is not in the supervisor's check". The kind is switched off once every project is driven. |
| D2 | Default of `maxQuietMinutes` | 60. The plan had recommended 240. | In `cases` mode a quiet hour ends with a `survey` call, so a quiet day still makes at least 24 calls. The shadow counts of §8 show what a longer time would save, and the setting can be raised. |
| D3 | Where the model thinks in `cases` mode | Both callers are built: the headless one first, the session caller as step 3.10 | `supervisorCaller` defaults to `headless`. The mailbox conditions of §4.7 cannot hold for the session caller, and the panel says so where it is chosen. |
| D4 | May code start workers? | Yes, in the projects of `supervisorStartProjects` (empty by default), after shadow | Step 4.9. |
| D5 | Stacks in the driver | The driver waits for the parent, behind `driverStacks` (off by default) | Step 4.4. Closes open decision 6 of `docs/session-driver.md`. |
| D6 | The launch hook of step 5.1 | Built once S4 shows that it works; a fault in the hook lets the launch pass | The check after the launch is the guard. The owner approves the plugin again when the hook is added. |
| D7 | The built-in prompt after phase 6 | Keeps its rules | Step 6.1 removes only the reading list and the texts the facts block replaces. |
| D8 | Who records an answer that a session reports | Code: for an entry it cut out itself, from the session the item went to, for an unchanged brief, judged a real answer by a model, and with proof from the session's own record that the owner answered there after the hand-out. An entry without the proof waits for the owner's click. | If S2 shows that the owner's turn cannot be read, code records without the proof and marks the answer as reported by that session. If S2 shows that a sender can be forged, every entry waits for the owner's click. |
| D9 | A model judges that an earlier answer or a standing default settles a new question | Code records it as settled within the limits of §4.6 and tells the session, which can object | Step 3.8. |
| D10 | Urgent questions | Code hands out on the model's stated reason, one of the four, with every hold kept, at most 3 a day | Step 3.8 rewords `AGENTS.md` where it says the supervisor hands out urgent items itself. |
| D11 | Replies to a session in an observed project that wrote first | Allowed | The reply guards and caps of §4.6. |
| D12 | The supervisor side's send cap | Its own: 8 an hour, counted apart from the driver's 12 | §4.6. |
| D13 | Merges | They stay with the working session, under the owner's merge rules, or with the owner. `cases` mode has no merge act. | `driverNudgeMerge` stays the owner's switch for asking a session to merge. |
| D14 | The sentences on removing worktrees and branches | They leave the built-in prompt | Step 4.8. |
| D15 | The ticket index on a timer | On, every 60 minutes | Steps 0.4 and 0.9. |
| D16 | The target of a task for the supervisor | A model picks it from a list that code offers. The plan had recommended that the owner picks. | The `task-target` case of §4.2: the candidates are code's, the answer is one of them or `no-fit`, and delivery goes through the assignment function. The owner may still name the target, and then no model is asked. A model makes this choice today; the owner chose to leave it with a model, inside a closed list. |
| D17 | The broad `orca` rule of the `prompt`-mode profile (defect 9) | Left as it is. The plan had recommended narrowing it. | Defect 9 stays a known gap of `prompt` mode. The mailbox of `cases` mode does not rest on that profile (§4.7). |
| D18 | What a headless call sends | Accepted, with the list shown in the panel before the first call | §4.7. |

## 11. Not in this plan

- A server process of Mentat's own, or calling a model provider's API directly. The model is called
  through the agent tools the owner already has.
- Removing worktrees, branches or sessions by code, and merging by code.
- Starting the evaluator from anything but the owner's own action.
- The pull request lifecycle engine of `docs/pr-lifecycle-engine.md`. The facts this plan adds
  (open pull requests per repository, trunk CI, stacks) are the ones that engine would need, and are
  kept in the driver's forge modules so that it can use them.
- A fact for flaky CI (reruns on one head that disagree) and a baseline gate run on the base branch.
  Both would move two more judgement rules of §5 into code.
- A record for "known residual" and a source for reminders with a date; neither exists as data.
- Pending decision gates of an orchestration run. They belong to a coordinator, which the supervisor
  leaves alone, and are shown in the panel as today.
- Handing out a question for a project that has no plan file or is not in the plans list. That a
  question needs a plan file is an existing rule of the hand-out; such a question becomes a notice.
- The briefing agent, the reviewer prompts and the agent skills (§5.7).
- Removing `prompt` mode. That is a later decision, once `cases` mode has run for a while.
- The owner's own prompt versions and commands. Nothing here edits them.

## 12. How this was checked

- The tables in §2 and §5 were read from the files named, at `8872efa`. No code was changed.
- Read, not run: that the shipped profile leaves the built-in prompt without a direct way to write
  the counter (defect 2). Not looked into: whether a redirect after an allowed command, or one of
  the allowed tools, could write a file.
- From the help text of the tools, not tried: `inbox --pending-questions`, the `handled` flag, the
  mail types, `--json-schema`, `--output-schema`, and that `agent.launch.before` fires for launches
  from the CLI. That a hook can be set to deny on a fault was read from the plugin test typings.
  That a deny rule outranks an allow rule from another settings file is Claude Code's documented
  behaviour and was not tried here. Spikes S1 to S4 try them.
- Tried once, by hand: a call of the claude tool with `--safe-mode`, no tools and the owner's login
  returned an answer. That is not the containment test of S3.
- Not known: whether a session of the same user can write the plugin's store; whether Claude Code's
  `AskUserQuestion` is refused under `dontAsk` when no rule names it (the headless call has no
  tools, so the question does not arise there).

**Review, round 1.** The first draft was read by five reviewers, each with one lens (facts against
the code, the rules of `AGENTS.md`, design, security, completeness of §5). They reported 98
findings, many of them shared. The ones that changed the design:

- nothing recorded the owner's answer in the new mode, so a blocker would have stayed open for
  ever (four of the five found it);
- `settled` and `not-settled` had no working effect on the ledger or the hand-out;
- quiet wakes were defined by answers that do not exist before phase 3: the two definitions of
  §4.3;
- an outage of the model call would have stopped supervision until the owner acted: §4.8;
- going back was not one setting: a separate guidance text, counters per mode;
- rows marked "Exists" were true only where the driver acts, which is nowhere by default;
- the model was left to decide who and what next where data decides: the split into cases and
  notices, with code picking the ticket, the recipient and the start;
- a message could ask for what the driver is forbidden to ask;
- `reply` had no guards and no cap, and outside text could reach a session in the supervisor's
  voice: the guard table and the envelope;
- the headless call was "no tools" for one of three agent tools only: §4.7;
- the keyword ratchet missed most rules: the classified rule list of step 0.8.

**Review, round 2.** The second draft was read against the repository by three models of three
providers, each with the same adversarial brief. The findings that changed the design:

- the fix for owner answers let a model attach an answer to the wrong question, took "keep on
  hold" for an answer, and lost entries of a long report: code now cuts a report into entries, one
  per item, and the model judges one entry at a time;
- a question could be handed out with no record of it, and its answer then had nowhere to go: the
  intent is recorded before the send, and an unmatched report is the owner's to confirm;
- a brief written by code could make every question of its project unreadable, because the reader
  of the file is stricter than the check the plan used: the brief writer and its whole-file check;
- an answer a model settled could settle the next question, and a standing default settled
  nothing: the limits of §4.6;
- a session waiting for a merge could get a model's "yes" through a mail: owner-only states;
- writing a blocker through the panel's function would have started an evaluator agent for each
  mail: the ledger is written directly;
- one model call saw every project, so text could cross from one to another: one project per call;
- two runners could carry out one pending act: only a wake runs acts, each claimed first;
- a switch of modes dropped pending answers and an owner's task, and an old session could still
  move the counter back: the switch procedure and the floor;
- the mailbox session's profile could not be shown to bind, and narrowing the supervisor home would
  have cut off question sessions: the mailbox conditions of §4.7;
- shadow calls would have started sending data to a provider the owner had not named: the caller
  settings and the switch;
- the wake's order put the supervisor's presence first, and a self-review in the new mode would
  have stalled every later wake: `decideCasesWake`;
- the Node lock and `flock` do not exclude each other: step 0.2 is a migration;
- an outage exhausted every open case: a failed call counts against none;
- the reserved-word check would have refused ordinary task texts: its own short list;
- the hand-out started a question session with no handle to report to, and still recorded the
  items as sent: step 1.2;
- a stalled `needs_owner` row would have offered the model a message to a session that waits for
  the owner, and a message the guards hold back would have been asked for again every hour:
  owner-only states, and `message` offered only where it can be delivered;
- the driver reads one host, and nothing while it is off, so the send guards had no facts for a
  paired host: its readers take a host;
- a model call would have inherited the worker's whole environment, and could not have been
  started through a `.cmd` launcher: the process rules of §4.7;
- a red trunk had no log reader for most forges and no way to match a squash merge: step 4.3;
- the tracker timer would have spread a script outside the plugin and a limit of 100 rows: steps
  0.4 and 0.9;
- a source written as a label would have made a new brief incomplete at once: §4.5;
- the plugin's store has a size cap, and the records in it had no bounds: §6;
- nothing checked that the owner, and not the session, gave a reported answer: spike S2 and D8.

The three reported 74 findings, many of them shared. Each was checked against the code before it
was taken up. Three suggestions were not taken up:

- reading a decisions file entry by entry, so that one bad entry does not hide the others. The
  driver reads its holds from the same file, and a skipped entry would release a held session. The
  file stays unknown as a whole, and the owner is told;
- handing out questions for projects outside the plans folder. That is an existing rule of the
  hand-out (§11);
- working out in code whether a review round's findings are "in the same logic" as the last
  round's. The findings are reviewers' free text. Step 4.7 keeps the sentence as advice to the
  agent that reads them; when it is said is code's.

**Decisions.** The owner answered D1 to D18 on 2026-12-29 (§10). Three answers differ from what the
plan had recommended: a quiet time of 60 minutes (D2), a model that picks the target of an owner's
task from code's list (D16), and the `prompt`-mode profile left as it is (D17). D3 makes the session
caller a step to build. The text was changed to match; the `task-target` case is new with D16.
