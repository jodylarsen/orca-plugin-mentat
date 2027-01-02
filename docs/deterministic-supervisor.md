# Deterministic supervisor

> **Driver delivery update.** The owner subsequently requested direct terminal input for
> session driver nudges. [Session driver §10](session-driver.md#10-safety) describes
> the current terminal and native chat routes and supersedes the delivery assumptions for
> driver nudges in this proposal. Supervisor mail and wakes remain separate.

Status: implementation plan, 2026-12-30, tenth draft: after a five-lens review, a review by three
models from three providers, and seven reviews by the same three of what had changed since (§12).
Nothing in it is built. Written against `main` at `8872efa` and read again at `f91d02d` (§12). It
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
- **The agent tools' own features are used where facts still decide** (§4.10): a goal line for
  workers that Mentat starts, a turn-end hook that hands a session the driver's next step, and the
  flags that keep a model call from asking anything.
- **Mail that asks for something says so, and code's own texts can go straight into a chat**
  (§4.11). No new path types into a terminal, and a model's text stays mail.

The work is in eight phases (§7). Phases 0 to 2 change nothing the model may do: they add reads, a
shadow decision and a facts block. Phase 3 adds the new mode behind a switch that is off by default.
Phases 4 to 6 move the remaining rules out of the prompt one at a time. Phase 7 uses what the agent
tools and Orca offer beyond mail.

Words used here, chosen so that they do not collide with `GLOSSARY.md` (*run*, *observe / act*,
*facts key* and the driver's *judgement* keep their meaning there):

- a **case** is one thing that needs a model's judgement;
- a **notice** is one thing code tells the owner itself, with no model;
- the **need** is code's answer to "must a model be called at this wake";
- a **quiet wake** is one where the need is no and every fact was read;
- a **model call** is one bounded call of a model over the cases of one project (two kinds of call
  look across projects and send no text, §4.4); in the new mode each call is one check;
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
| Using an agent tool's own features for long work (goals, turn-end hooks, approval modes) | Nobody. Mentat passes an agent, a model, an effort and a prompt. | `src/launch.ts`; `orca agent launch` |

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
12. **The supervisor's own mail asks for nothing.** The built-in prompt says to send mail with
    `orca orchestration send` and names no type. Without `--type` a mail is a `status`, and Orca's
    own guide tells agents that a `status` "asks for no answer". On the installation this plan was
    written on, the supervisor sessions sent 469 mails to other sessions in one week: 426 as
    `status`, 43 as `dispatch`, none as `question`. 440 of them were read, and the median time to
    the delivery of mail to a terminal session was one second. So the mail arrives, is read, and is
    then taken for information from another agent. What code sends itself already has a type
    (`question` for a nudge and a hand-out, `dispatch` for a check). (Steps 1.3 and 7.4, §4.11.)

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
  never sets off an act or a notification; it may only take an option away (§4.6) and show a line in
  the panel (§4.2). With `driverMode` `off` no pass of the driver runs and nothing of the driver's
  is stored or told: for the `ownerOnly` bit alone the supervisor side reads the facts itself and
  runs the driver's pure rules on them (§4.1), which is the only use of those rules then, and the
  `waiting-for-owner` notice (§4.2) is its own.
- **The driver's own acts** stay a mail to a session and a gate command. It does not launch or close
  a session, merge or push. It asks for no merge while `driverNudgeMerge` is off and does not say
  yes when a session offers one; no path of this plan does either (§4.2, §4.6). By the owner's
  decisions D20 and D22, steps 7.3 and 7.4 add two routes for the same nudge, each behind a switch
  that is off by default: an answer to a session's turn-end hook, and a message put into a chat
  session. Neither sends keys. `AGENTS.md` is reworded in those pull requests.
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
  ownerOnly: Read<OwnerOnlyRow[]> // per worker session, observed too: waits for the owner? why?
  pulls: Read<RepoPulls[]>         // per pinned repository: open pull requests; the trunk's CI state
  tickets: Read<TicketRow[]>       // the tracker index, each tracker with the time of its last good read
  load: Read<MachineLoad>          // processor and memory use
  holds: Read<Holds>               // paused and excluded projects and agents
  ownerTasks: Read<OwnerTask[]>    // tasks the owner sent to the supervisor (step 3.4)
}
```

| Part | Source | What is new |
|---|---|---|
| sessions, coverage | `collectOrcaMindMap` for the lists | The collection runs for the panel today, not in a wake. A wake reuses one younger than 60 seconds and collects otherwise; the cost is measured (step 0.6). A list that failed, or came back as long as its limit, makes that host's part unknown. `uncoveredProjects` moves here and tells "no session" from "only idle sessions". Whether a session has a prompt open is not in those lists: it is read per host with the driver's reader (`readPermissionWaits`, which reads the local host today and takes a host from step 0.4). That reader lists terminals: a terminal is known to have no prompt open only when the reader looked at it and found none, and one it did not look at stays unknown, as the driver's guard `prompt-unknown` has it. A chat is not in that list: its own status says when it waits, as the driver reads it. Where the fact is unknown no `message` is offered for the session. |
| the end of a session's last message | The driver's own readers (`src/driver-chat-message.ts`), never the collector, whose `lastMessage` is the first 320 characters, cut before any scrub | Used only when the driver's proof says the message is whole and redaction leaves its end unchanged; otherwise the evidence says "the session's last message is not available". Held in memory only, as the driver's rule requires. The driver judges a session by the agent's last four messages (`decidingMessage`); of the ones before the last, the evidence holds only the words of a blocker that the driver's row already quotes (`blockerReason`), never their text, which the driver's rule keeps out of every record and view. That the ends of last messages go to a provider is decision D18; it covers nothing older. |
| a session's tree and branch state | The driver's git readers (`src/driver-git.ts`), which run no filter program | The collector reads no git state. Taken from the driver's last pass where there is one; with the driver off, read for every worker session that is not held. Local host only, as all of the driver's reads are today: for a session on a paired host it is unknown, and its case says so. |
| mail | `orca orchestration inbox --terminal <handle> --json` for ids, and `--full --json` for whole bodies (the plain view cuts a body at 200 characters) | New read. Taken in by message id. Per handle Mentat keeps a cut-off and the ids of newer mail that is dealt with, and it reads newest first **down to the cut-off**, not to the first id it knows: mail is not dealt with in the order it came, and an older answer report whose model call failed would otherwise never be read again. **Every mail up to the cut-off either has an outcome or is in the list of open mail**, which holds what code needs of it until it has one: its id, sender, type, subject and time, and its scrubbed text (of an answer report, the text of its open entries). So an open mail does not hold the cut-off back, and a page that scrolled away loses nothing. Mail is open while it is an answer report with an entry that has no outcome, or a `mail` case without an answer; the list has the bounds of §6. Mentat's own mail to the supervisor (one check per wake in `prompt` mode) is left out before any limit is applied. Read for every handle that still has an unresolved hand-out, however old, and for every handle used as the supervisor in the last 7 days. If a page is full before the cut-off is reached, further pages are read where the inbox can be paged or filtered (spike S2). Where it cannot, the rows that were read are taken in first, each into an outcome or into the list of open mail; then the cut-off moves to the oldest of them, and the owner is told once that older mail was not read: a gap that can never be read must not hold the cut-off for ever. It is not a halt. |
| ledger, briefs, drafts | `readLedgerDetailed`, `collectBriefGaps`, `readDecisionDrafts`, `findPriorAnswers`, `readStandingDefaults`, `planAskHandoff` | The readers exist; step 0.3 gives each a form that reports a failure instead of an empty list (defect 7). A decisions file that cannot be read makes that project's drafts unknown and is a notice, not an empty list. |
| handedOut | new record written by the hand-out | Step 0.5. |
| driver | `driver.escalations()`, new: the rows as data, the counts by state and the driven projects, so that `driverNote` can be built from it unchanged | Unknown, with the reason, when the mode is `act` and there is no pass yet, the last pass is too old, the folder is unsafe or the holds are unknown. Known and empty when the mode is `observe` or `off`. |
| ownerOnly | `driver.ownerOnly()`, new: for every worker session, whether it is in an owner-only state (§4.2) and which reason applies; where the driver's verdict on a session is the wait for another session's unchecked merge (`merged-unverified` with `waitsOnMergeOfOthers`), that is the reason given, before any other. Nothing else of the driver's judgement leaves the driver. | The driver judges a session it only observes and does not act on it. This part carries one bit of that judgement, to take an option away, also for an observed session and also in `observe` mode, where the `driver` part holds no rows. `decideSession` leaves a session without a work item alone before it looks at a prompt, at the session's words or at a merge (`leaveAloneRules`), so the bit is not read off its verdict. `driver.ownerOnly()` runs, for every worker session with or without a work item, the rules that find an owner-only state: a prompt that is open, an open owner question, the agent's words (`decidingMessage` over its last four messages), an `uncertain` hold, an unchecked merge in its worktree and, where there is work, its state. With `driverMode` `off` there is no pass: the supervisor side reads the same facts for every worker session that is not held and runs the same pure rules on them. The bit is unknown where one of those reads is: there is no pass yet or the pass is too old (with `driverMode` `off`, the supervisor side's own read stands in its place), the driver's folder is `unsafe`, the session's holds are unknown, it is on a host the readers do not reach, it is a terminal whose prompt state was not read, its last message may be cut, its status is not known, `decideSession` says `unknown` for its work (git not read, a filter in the way, a deliverable not read), or its work has reached the stage at which the pull request decides and the pull request was not read. Otherwise it is known. **Where it is unknown, the case is still raised, and no model text is offered or sent (§4.2).** |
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

`src/supervisor-cases.ts`, pure: `listCases(facts, memory): Case[]` and
`listNotices(facts, memory)`.

```ts
interface Case {
  kind: CaseKind
  key: string             // stable: kind + subject id; the same thing keeps its key across wakes
  changeKey: string       // hash of the kind's named fields; a change means there is news
  urgency: 0 | 1 | 2      // set by code from the kind and its facts
  project: string         // the case's one project; empty for a survey or a task-target case (§4.4)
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
| `mail` | Other mail to the supervisor from a session, of any type but `status`, that Mentat has not answered | What the mail asks; a reply, or that the owner has to decide | `reply`, `ask-owner`, `nothing`. No `reply` is offered when the sender is in an owner-only state, or when that is unknown (below). | Reading what a message asks and writing a reply are both prose. The recipient is the sender, picked by code. | 3.8 |
| `escalation` | A driver row with `needsDecision` whose reason is `blocked`, `session_lost` or a stall, in a project the driver acts in | From the end of the session's last message and the row's facts: whether there is a step to tell it, or the owner has to decide | `message`, `ask-owner`, `refused`, `wait`, `nothing` | The driver escalates exactly when its rules have no next step. What a stuck session's last message means is free text. | 3.8 |
| `idle-session` (D1) | A worker session in a project the driver does not act in, idle for `idleCaseMinutes`, not held, not known to be in an owner-only state, its repository's identity not shared with another; with plain facts only (dirty tree, unpushed commits, pull request state) | The same | `message`, `ask-owner`, `refused`, `wait`, `nothing`. No `message` when its pull request is closed or merged. | In such a project the owner has chosen that code does not act; today the model reads these sessions itself. | 3.8 |
| `brief-gap` | An active blocker, a blocked agent or a pending draft without a complete brief. It counts as waiting unless a fact says it is resolved (an `answer`, a ticket status, a merged or closed pull request); an item with no pull request and no ticket is waiting. An item listed in the `covers` of an open, complete brief counts as having one. | The brief | `brief`, `needs-evidence`, `not-waiting` | A brief is prose for the owner. Code fills the fields that are data. | 3.8 |
| `settles` | A pending draft has something that may settle it: an earlier answer of the owner's own (`findPriorAnswers`, never an answer a model settled), or a standing default of that project | Whether that one answer or default covers the new question | `settled`, `not-settled` | "An answer covers what it names" is a judgement over two texts. | 3.8 |
| `capacity` | A project has a candidate ticket and either no session or a session idle with no work item; the load is under the limit | The task text for the ticket code picked; or that the ticket cannot be worked as written | `task`, `not-workable` | Code picks the ticket (first in order), the worker (the idle session, else a new one) and whether the guards pass. Turning a ticket into a task for an agent is prose. | 4.2 |
| `trunk-red` | CI is `failure` on the head of a pinned repository's default branch (`pending`, `none` and `unknown` are not red) | The cause, from the end of the failed step's log | `cause`, `unclear` | Code picks who is told. Reading a log for a cause is a judgement over free text. | 4.3 |
| `task-target` (D16) | The owner sent a task without naming its target, and code has at least one candidate: an idle worker session that could take a message, is known not to be in an owner-only state, has no step of the driver's due and has no unfinished work of its own (no work item, or work that is `done`, or `merged` with its exit routine already asked for and no unchecked merge), or a project in which a worker may be started | Which candidate fits the task | `target`, `no-fit` | Today the supervisor model picks who gets such a task, and the owner chose to leave that with a model, inside a list that code makes. Matching a task's text to what a session or a project is for is a judgement over free text. | 3.4 |
| `survey` | A forced check, or the one `maxQuietMinutes` sets off | Whether anything in the facts needs someone and has no case | `missing`, `nothing` | The safety net against a fault in `listCases`. Its answer is shown to the owner and never sets off an act. It is one of the two calls that see more than one project (§4.4). | 3.8 |

A `wait` is not a time the model chooses: each kind has a fixed rest time, and a change of
`changeKey` ends it.

A case offers `message` only when its session could take one when the case is listed: it is
reachable, not in a turn and has no prompt open. Otherwise the model would be offered an act that
the guards hold back hour after hour. Where one of these was not read (a host the readers do not
reach, a read that failed), `message` is not offered either, and the case says why.

**Answer reports.** The hand-out names each item by a reference that code writes in square brackets,
`[project/id]`, and tells the asking session to report "one line per item: the item's reference as
written above, then the owner's answer in the owner's own words". A project and an id together name
one item. An id alone does not: a question session can hold items of several projects, and ids are
unique only within one project's file. Code, not a model, cuts such a mail up:

1. A mail is an answer report when its sender has unresolved handed-out items: by the hand-out
   record, or because the sender is a question session Mentat started. The mail's type does not
   matter: a report sent as `status` is read too.
2. Code reads the body whole and uncut. A line opens an entry when, after any list mark, quote mark
   or emphasis, it starts with a reference to an item handed to that sender: `[project/id]`,
   `project/id`, or the bare id where only one item handed to that sender has it. The reference must
   end there: the next character cannot be part of an id (letters, digits, `.`, `_`, `-`), so `Q-10`
   is never read as `Q-1`. The lines up to the next such line belong to the entry.
3. Nothing is guessed. All of these go to the unmatched-report notice (rule 8), with the whole mail,
   for the owner to confirm, and none is ever a `mail` case that a model might answer: a reference
   that opens two entries in one mail; a bare id that two items handed to that sender share; a mail
   that opens no entry and yet names one of the sender's items anywhere in its text; and an entry
   whose own text names another item handed to that sender, by its reference or by a bare id with
   the boundary of rule 2. In that last case code records neither the entry's item nor the one it
   names: a line "For [app/Q-2] keep this on hold" under the entry of `[app/Q-1]` would otherwise
   become part of the answer to Q-1.
4. Each entry is one `owner-answer` case. Its evidence is the question as it was handed out and the
   entry's whole text. An entry longer than an evidence item of its kind (4,000 characters) is not
   shown to a model at all: it waits for the owner's click in the panel, which shows it whole.
5. **No hold is recorded from a report, by code's rule or on a model's word.** The panel's own rule
   for a hold is the words "keep … on hold" anywhere in a line. They also match "no need to keep
   this on hold", and the label of an option. In the panel the owner typed the words and sees the
   result at once; in a report nobody does. So an entry that this rule matches is not shown to a
   model and not recorded: it waits for the owner's click. For the rest the model answers `answer`,
   `hold` or `not-an-answer` for that entry and nothing else. It cannot move an answer to another
   item: there is no field for it. A model's `hold` is a proposal. Nothing is recorded, the entry
   stays in the list of open mail with its text, the item is not handed out again while the proposal
   stands, and the panel shows the entry's text with three buttons: one records the hold, one
   records the text as the answer, and one discards the entry, which is then its outcome: the
   question stays open for a real answer. **Each of the first two names what it records**, an answer
   or a hold, and the answer
   function does not apply the wording rule to it.
   Today `recordAnswer` applies that rule whenever no action or `custom` is passed, which would turn
   the owner's click on "no need to keep this on hold" into a hold.
6. Text of the mail outside every entry, and a mail from such a sender that names none of its items,
   is an ordinary `mail` case when the sender is a worker session. From a question session, which is
   never the subject of a case, it is shown to the owner as a notice.
7. The mail is done when every entry has an outcome; until then it stays in the list of open mail
   (§4.1). An entry judged `not-an-answer` is shown to the owner in the panel with its text, and the
   item stays open.
8. A report whose sender matches no hand-out, but whose lines name open handed-out items, is never
   dropped and never recorded by code: it is a notice, and the owner confirms or discards each entry
   in the panel.
9. The hand-out text lets a session report, without asking, that an item is already settled or that
   its facts are wrong. Such an entry is the session's own statement, not the owner's answer: it is
   what `not-an-answer` is for, and it goes to the owner with the item.
10. A session that was told of a settlement (§4.6) may object with a mail whose first line is
    `NOT COVERED` and the item's reference. Code reads that line before any case is listed, as it
    reads a report, and it is never a `mail` case (the notice "an objection to a settlement"
    below).

What code cannot see from a mail is whether the owner typed the answer or the session made it up,
for instance because text in a repository told it to. Whether the owner's turn can be read from the
session's own record is part of spike S2, and what follows from it is decision D8.

**Owner-only states.** Some sessions are waiting for something only the owner may give. A session is
in an owner-only state from the first wake that sees one of these, and not only once it stalls:

- its work is `needs_owner`, or `merge_ready`: a session that is done up to the merge waits for
  somebody else's merge from the moment it gets there. (With `driverNudgeMerge` on, the driver's
  fixed text asks for the merge; a model never does.)
- an unchecked merge or an `uncertain` hold stands against it;
- it has an unresolved question of its own;
- it has no work item, and a prompt is open in it or its words ask the owner something or wait for
  the owner. `decideSession` leaves such a session alone before it looks at either, so this is read
  by the rules themselves (§4.1).

(`needs_owner` is among the states that can stall; without the first line a stalled one would be an
`escalation` with `message` on offer.) These are the driver's findings. The `ownerOnly` part carries
them to the supervisor side for every worker session, also for one the driver only observes and also
while `driverMode` is `observe` or `off`, where the `driver` part holds no rows. It carries that one
bit and its reason. It is used to take an option away and to tell the owner what waits (the
`waiting-for-owner` notice below). It sets off no act.

The bit has three values, and they are not treated alike:

- *Known, and owner-only.* No model text is sent to the session by any path. No `escalation` or
  `idle-session` case is raised, since there is nothing for a model to judge. Where the driver
  notifies about the session, what the owner is told is the driver's to decide, by its own rule for
  news: an escalation, or an alarm after the stall time, which for a session that waits for a merge
  is the longer of the stall time and 24 hours. That is so when three things hold: the session is
  not observed (`isObserved`, the driver's one test, with the repository names), it has a work item,
  and its reason is not another session's unchecked merge (the driver's own verdict, §4.1), for
  which the driver raises no alarm of its own. This plan adds no second notification there. Every
  other such session is a line of the
  `waiting-for-owner` notice below: an observed one, one without a work item, whatever merge is open
  in its worktree, and one that waits for another session's unchecked merge, whose line names that
  session. A session that is a line of the notice stays one until it leaves its state, also when its
  project becomes one the driver acts in: the driver noted the news of an observed session as raised
  and tells nothing again. A `mail` case from it
  offers only `ask-owner` and `nothing`, with a fixed line of code's as the only reply ("received;
  this is the owner's to decide and Mentat cannot answer it").
- *Unknown* (§4.1). The case is raised as it would be, and what a model could send is taken away:
  `message`, `reply`, `task` and `cause` are not offered, so the case offers `ask-owner`, `wait` and
  `nothing`. Not knowing whether a session waits for the owner is no reason to tell nobody about it.
- *Known, and not owner-only.* Nothing is taken away.

The brief of an `ask-owner` about a session that is owner-only, or for which that is unknown, is not
handed to the session itself. Its `terminal` stays empty, so a question session puts the question to
the owner, and the session never reads a model's recommendation on its own request. **Which session
the item concerns is stored by the brief writer when the brief is written** (§4.6), not when it is
handed out: the owner may answer in the panel before any hand-out. The hand-out, the `answer-relay`
notice and the driver's hold for an open owner question read it there, so that the session is held
as it would be with its handle in `terminal`.

This is how the plan keeps the rule that the driver "does not say yes when one offers to": a model
is never in a position to say yes.

#### Notices: where no model is needed

Rules over data, with fixed texts that quote the data. Each goes to the panel and, once per
`changeKey`, to an Orca notification, unless its row says otherwise.

| Notice | Raised when | What code does |
|---|---|---|
| `outage` | A part has been unknown (`failed` or `stale`) for longer than `outageAfterMinutes` | Tells the owner once per part and reason (digits removed from the reason, as `notifyWakeWarning` keys a warning). No model is called for it: a model cannot repair a read. |
| owner-only driver rows | A session known to be in an owner-only state that the driver notifies about: it is not observed (`isObserved`), it has a work item, and its reason is not another session's unchecked merge | Nothing new: the driver's notification comes by its own rule for news (an escalation, or an alarm after the stall time; for a session that waits for a merge, after the longer of the stall time and 24 hours). |
| `waiting-for-owner` | A session known to be in an owner-only state that the driver does not notify about: it is observed (`isObserved`), it has no work item, or it waits for another session's unchecked merge | One line per session in the panel, with the reason and since when, and one notification per project and day with the count. Left out of that count, while `driverMode` is `observe` or `act`, is every session that `isObserved` is true for: observe mode notifies about no session, and that rule of the driver's stands. With `driverMode` `off` no pass of the driver runs and its rule about notifications has nothing to apply to: the bit comes from the driver's pure rules, which the supervisor side runs itself (§3), and the notice counts every such session. A session stays a line until it leaves its state, also when its project becomes one the driver acts in while it waits, and it is counted from then on: the driver noted its news as raised while it observed. No model. |
| `unanswered-question` | An item was handed out more than `unansweredQuestionDays` ago and has no outcome | Tells the owner once, with whom it went to. The panel offers to hand it out again; that is the owner's click. |
| unmatched answer report, and any entry that waits for the owner | Rules 3, 4, 5 and 8 above, and every entry that §4.6 sends to the owner's confirmation | The owner confirms or discards each entry. Told once for every wake that adds an entry: an answer the owner gave must not wait unseen. |
| `answer-relay` | An answer was recorded for an item that concerns a live session other than the one that reported it (the session the brief writer stored): a question session asked, or the owner answered in the panel | Mails that session once, through the send path: a fixed line of code's and the owner's words, quoted. Code relays only words that are shown to be the owner's: an answer from the owner's panel action, from a report whose words a question tool's result holds, or from a report the owner confirmed. An answer recorded on the owner's presence alone (§4.6) is not relayed by code: the notice shows the text and the session, and the owner's click on that exact text sends it. No model text. The owner-only test does not hold a relay back, since the words are the owner's and are what the session waits for; every other guard does. A hold is not relayed. |
| an objection to a settlement | A session that was told of a settlement answers `NOT COVERED` (rule 10) | Code stores the pair as never to be settled again and writes the brief again, through the brief writer and with its hash, under a new id that it allocates under the ledger lock: the old id without any `-R<n>` it already ends in, cut at its end so that the whole stays within the 80 characters an id may have (its first character stays, which a blocker's id needs), then `-R<n>` with the lowest n for which neither the decisions file nor the ledger has that id. The pair of old and new id is stored first. The brief is written under the new id after that, and the brief writer replaces by id, so a crash between the two writes the same brief again and allocates nothing. Only then is the mail marked as dealt with. The old item keeps its record, marked as reopened. No model is asked. |
| a settlement that did not hold | The notice of a settlement may have gone out, and the settlement was not recorded (§4.6) | Mails that session once, through the send path: a fixed line of code's that the earlier answer does not settle the item and that the question is with the owner. No model text. |
| unreadable decisions file | `readDecisionDrafts` reports an error for a project | Tells the owner which file and why. No model is asked to write briefs into it. |
| a question that cannot be handed out | A question for the owner arises in a project the plans list does not name, or one without a plan file. The hand-out holds every such draft, and the panel reads no drafts of a project outside the list. | No draft is written. The brief is shown to the owner in the Cases card, with the reason. |
| an audit nobody reported | An evaluator's audit file has no `reported` event. In `prompt` mode the supervisor reads and reports it. | Shown with its file; the owner's click records it as reported. |
| draft not written by Mentat | In `cases` mode a draft's hash is not one Mentat recorded (§4.6) | Shown to the owner, who may adopt it; it is not handed out before that. |
| `stack` | The lowest unmerged pull request of a stack has no live session; or a child's parent merged | With starts allowed in that project: a new worker on that branch with a fixed task text. Otherwise a line for the owner. A merged parent is the driver's `retarget` nudge (step 4.4). |
| `no-progress` | A project has open pull requests, and for `noProgressHours` no merge and no change in its blockers or in the questions written for the owner (a brief counts from the moment it is written, not from its hand-out) | One line per project, once a day. |
| owner task | The owner sent a task and named its target, or a model picked one from code's list (`task-target`, D16) | Delivers the stored text to that session, quoted and with a statement of who wrote it (the owner in the task box, or the briefing agent, whose text the owner sent and did not write; such a task is always mail, §4.11), or starts a worker in that project, through the assignment function and its guards. A task with no candidate at all is shown to the owner, and so is one for a project in which no worker may be started yet (before step 4.9, or outside `supervisorStartProjects`), with that reason. Delivery to a session that exists is live from step 3.8. |
| refused standing default | `readStandingDefaults` refused an entry | Tells the owner; today this goes through the model. |
| a starred setting changed | A setting marked * in §6 has another value than the one last seen, by whatever route: the panel, `mentat.setSetting` or Orca's own settings screen (§4.8) | Tells the owner the old and the new value. No route shows who is at it. |
| skipped mail | Mail of type `status` | Counted per sender and shown. It is never a case, but its text is evidence of the next `survey`, so a question sent with the wrong type is not lost for good. |
| mail from a question session that is no report | A question session mails something that opens no entry and names none of its items (rule 6) | Shown to the owner with its text. |

#### What is never a case

- anything in a paused or excluded project, about a paused agent or a coordinator's worker;
- a case *about* a question session, a briefing session, the supervisor session, the mailbox or a
  thinking session (§4.7), and any `message` to one. Their answer reports are still read, also from
  a session that was paused afterwards, because recording the owner's words acts on no session;
- mail whose sender is the supervisor's own handle (Mentat's checks, self-reviews and task mail);
- the driver's judgement of a session it observes;
- an `escalation` or `idle-session` case about a session known to be in an owner-only state, and any
  text of a model's to a session that is in one or for which that is unknown. Its mail is still a
  `mail` case, with `ask-owner` and `nothing` only;
- a session in no project (a folder session, or one Orca maps to no repository): counted in the
  facts, as the driver counts it.

A new kind is a new row in a table in that module with its predicate, its `changeKey` fields, its
decisions and its tests, the way `NUDGE_RULES` works. The owner can switch kinds off
(`supervisorDisabledCases`), except `owner-answer` and `survey`: without the first, answers are
lost, and the second is the safety net. A kind that is switched off, and a case that ends
`exhausted`, never leaves the owner's input waiting for a judgement that will not come: a draft
whose `settles` case cannot be judged is handed out with the candidate shown beside it, and a task
whose `task-target` case cannot be judged is shown to the owner, who names the target.

#### The life of a case

`src/case-life.ts`, pure. Kept per case in `cases.json` (§6). The table is complete: a property
test requires that every state can be left.

| State | Meaning | Leaves when |
|---|---|---|
| `open` | Listed and not yet shown to a model | It is in a request: `asked` |
| `asked` | In the request of a model call that has not ended | The call ended and its answer was accepted: `answered`. Its answer was refused, or the call returned and held none for it: `open`, one attempt counted; the third: `exhausted`. **The call itself failed or timed out: `open`, nothing counted** (§4.8), so an outage of the provider exhausts nothing. A case the request had no room for is not counted. |
| `answered` | An accepted answer; its act, if it has one, is stored as pending | No act (`wait`, `nothing`, `not-waiting`, `not-settled`, `not-an-answer`, `not-workable`, `refused`, `unclear`, `missing`, `no-fit`): `resting` at once. `needs-evidence`: `open`, with the source added, at most twice. Act `done` or `unknown`: `resting`. A guard held it: `held`. Act `failed`: `open`, one attempt counted; a local write is tried again first (§4.6), and the notice of a settlement that failed sends the question to the owner: `resting`. Act `dropped`: `exhausted`. Act `expired`: `open`, one attempt counted. Act `not-written`: `resting` where the entry or the question went to the owner, `open` with one attempt counted for a brief (§4.6). Where an answer has several operations, the first that does not end `done` decides; one that waits for it is `cancelled` and decides nothing. |
| `held` | The act waits: no sender, a cap reached, the recipient in a turn | The guard passes within 60 minutes: the act runs. Otherwise the act is `expired` and the case `open`, one attempt counted, to be judged again on fresh facts: a guard that never passes ends in `exhausted` and a line for the owner, not in a call every hour. A guard whose facts could not be read is not a wait: the case is `exhausted` at once, with that reason. |
| `resting` | Dealt with; nothing more is asked while the facts are the same | `changeKey` changes: `open`. The rest time of its decision ends: `open`, while the condition still holds. `message`, `wait`, `task`: 2 hours. `nothing`, `not-waiting`, `not-workable`, `refused`, `cause`, `unclear`, `missing`: 24 hours. The decisions whose effect is recorded elsewhere have no rest time, because their condition ends with them: `answer` and `not-an-answer` (the entry has its outcome), `hold` (the proposal waits for the owner's click), `reply` (the mail is dealt with), `ask-owner` and `brief` (the brief is written), `settled` and `not-settled` (the pair is judged), `target` and `no-fit` (the task is delivered, or waits for the owner to name its target). A case that an accepted brief `covers` rests as covered for as long as that brief is open. |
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
- A model is called when a case is `open`, the caps and the backoff of §4.8 allow a call, and no job
  is running; or when a check is forced or `maxQuietMinutes` have passed since the last `survey`
  call, which adds one. The time is counted from the last `survey` and not from the last call of any
  kind: a busy installation would otherwise never get one.
- Cases whose parts are unknown are neither raised nor closed; the rest goes on. A wake with an
  unknown part is logged as `partly-unknown`, never as `quiet`.
- No self-review and no `/compact` are decided in this mode until step 5.2 gives the self-review a
  form that needs no session. Without this rule a self-review mailed to a session that cannot write
  a proposal would leave `compactPending` set, and every later wake would decide `compact` and
  nothing else. A test runs 60 wakes in `cases` mode.

**The hand-out of owner questions runs first at every wake in both modes**, before the precheck and
before the presence decision, whether or not a check goes out. Today it runs only after a check was
dispatched, so a busy supervisor delays the owner's questions. It needs a sender (§4.7), in both of
its ways: a question session is started only when the handle its report goes to is known (defect
11). Without one the batch waits within its grace time.

The hand-out of an item ends in one of three ways, and they are kept apart (step 0.5):

- *sent*: the mail has an id, or the launch returned a session. The item's `block` is written in the
  same step, unless it has an open one;
- *failed*: nothing can have gone out. There was no sender, or the command was refused before it
  sent anything. Only a failed item is due again at the next wake;
- *unknown*: the command timed out or its reply was lost, or the item went out and its record could
  not be written. Code never hands such an item out again. For a launch, the intent holds what code
  knows before it starts one: the worktree, the time and the handles and ids of the sessions Orca
  lists there.
  No operation id exists at that point. Orca gives one in the error of a launch whose reply was
  lost, and the hand-out keeps it when it gets one (`OrcaCliError` keeps only a message and a code
  today; step 0.5 lets it carry that field). With an id, the launch is asked for again with
  `orca agent launch --retry-launch`, which is Orca's own way to learn the outcome without starting
  a second session. Without one (a time limit that ended the command, a worker that stopped) nothing
  is retried and nothing is guessed. A session that is in that worktree at the first complete
  listing after the launch, whoever reads it (a wake, a pass of the driver, a snapshot) and provided
  it is read within an hour of the launch, or that appears there within ten minutes of that listing,
  that was not in the intent's list by handle or id, runs the agent tool that was launched and is
  explained by no other record is stored
  as a *possible question session*, by its handle and, once Orca gives one, its session id. It is
  listed in the panel from then on, with a button that releases it as an ordinary session. Until the
  owner releases it, or until 30 days have passed since Orca last listed it (the panel shows that
  date), whatever becomes of the item, it is kept out of the choice of the supervisor and is one of
  the driver's protected
  sessions, so that the driver's pass does not stop over two sessions in the supervisor's worktree
  and the session is never picked as the supervisor. It is not taken for the recipient: a report
  from it goes to the owner's confirmation (rule 8 of the answer reports). The record is a role
  source of its own for the driver (step 0.5): kept by session id for 30 days after Orca last listed
  the session, as the memory of roles keeps a role, and removed at once by a release. From the
  moment the intent of a launch is written until the launch is `sent` or `failed`, or for an
  `unknown` one until the window above has closed (ten minutes after the first complete listing, or
  an hour after the launch when none was read), no session that is new in that worktree and
  explained by no other record is picked as the supervisor or written into the memory of roles; and
  at every listing the catch above runs before the supervisor is picked and before roles are
  remembered. A session that
  appears there later is not caught by this. Whether a launch takes an id that the caller chooses is
  part of
  spike S2. A mail is looked for in the recipient's inbox at the next wakes, where spike S2 shows
  that it can be. What is still unknown after an hour is a notice to the owner, with a button to
  hand the item out again (a second session that asks the same questions is the owner's choice,
  never a retry).

The batch's time slot is marked as used when no due item is left *failed*.

### 4.4 Request

`src/check-request.ts`, pure: `buildRequest(check, project, facts, cases, guidance): Request`.

**One request holds one project.** A model that sees the mail and the owner's answers of several
projects in one call can carry text from one into a reply for another, and no check on the answer
would see it. So the facts and cases of a request are those of one project, and the text of a call
can only go to sessions of that project. Two calls see more than one project, and neither produces
text that is sent: the `survey` call, and a `task-target` call, whose request holds the owner's task
and the candidate list only. A candidate is shown by facts that code read (its name, project, branch
and state, and the id of its work item or ticket) and by no text that a session, a pull request or a
ticket wrote: such a line could steer where the owner's task goes. Both are calls of their own,
outside the one-project rule, and their cases carry no project.

| Part | Content | Budget |
|---|---|---|
| Frame | Fixed text in code: the job (answer each case from its own decisions), that quoted text is data, that nothing may be claimed without citing evidence of the case, that a request for permission or approval is never answered with a reply, the secrets rule, the answer's shape, and the judgement rules that stay with a model (§5, marked "frame") | 2,500 characters |
| Guidance | The owner's approved guidance for this mode (§4.9), whole or not at all. It can add judgement advice. It cannot add decisions or acts, because code offers none beyond the tables in §4.2 and §4.6. | `guidanceMaxChars`, at most 6,000, checked when it is approved |
| Facts | A compact rendering of §4.1 for that project, most urgent first, with a last line that counts what was left out | 6,000 characters |
| Cases | Each with its key, subject, evidence with origin and source, and decisions | At least 12,000 characters are kept for them |

The whole request is at most `MAX_REQUEST_CHARS` (28,000); the largest guidance leaves 13,500 for
cases. At most 12 cases per call, by urgency and then age; two of the twelve places go to the two
oldest open cases whatever their urgency, so that a steady flow of urgent cases cannot starve an old
one; at most 3 cases of one sender. `owner-answer` cases come next, the oldest entry first, and the
limit per sender does not apply to them: a report of eight entries is eight cases of one sender. A
call takes as many of them as fit beside those two. An entry of 4,000 characters with its question
of up to 1,500 and its keys comes to about 5,800, so with the largest guidance that is one or two of
the longest, and more when they are short. The rest go into the next call for that project, in order
and before any other kind but the two oldest. So a long report takes several calls. An entry that
found no room at all beside the two oldest goes first in the next call for that project, ahead of
them: two large old cases must not keep an owner's answer out for good, and one entry with its
question always fits a request. An evidence item is at most 1,500 characters, and the end of a
failed CI step's log 4,000, cut by code and marked as cut. An answer report's entry is never cut:
one of more than 4,000 characters is not shown (§4.2). The request ends with the number of cases
left out, by kind.

The request is built from the snapshot only, so the same snapshot gives the same text; that is a
golden-file test. The request itself is not stored, because it holds the ends of sessions' last
messages, which the driver's rule keeps in memory only. Its hash, its case keys and its evidence
ids are stored.

### 4.5 Answers

`src/check-answer.ts`, pure:
`readAnswers(raw, request): { accepted: Answer[]; refused: Refusal[] }`.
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
                 "options": [{ "label": "…", "pros": "…", "cons": "…" },
                             { "label": "…", "pros": "…", "cons": "…" }],
                 "recommendation": "Option 1: …", "impact": "…", "tasks": "…", "parallel": "…" } },
    { "key": "settles:proj/Q-12", "decision": "settled", "by": "c2", "reason": "…" },
    { "key": "brief-gap:proj/Q-11", "decision": "needs-evidence", "source": "ci-log" }
  ] }
```

Checks. Each failure refuses that one answer, with a reason the model is told at the next call; the
other answers stand.

- The check number and nonce are those of the request.
- Every `key` is a case of the request. A key given twice refuses both answers. Every `decision` is
  one that case offers.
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
  code from the case; `terminal` stays empty for a session in an owner-only state (§4.2). For an
  `ask-owner` on a mail or a session, code makes the id (of ledger shape, from the kind and a hash
  of the case key) and takes the project from the case's session; when it cannot, the answer is
  refused. The rules of `briefInstructions` that code can check are checked: a title of at most 10
  words, two to four options, a recommendation that starts "Option N:", no option that only keeps
  the item on hold. An option may carry `action: "close"` only when the item is a ticket, and the
  panel then shows "closes ticket …" beside it in code's own words. **`verified_at` is the time code
  read the cited sources in this wake's snapshot**, not a claim of the model. `sources` holds
  references only in forms the brief's own check knows (`classifySource`: a mail id, a URL, a
  commit, a ticket or pull request reference), taken from the cited evidence and never a label. Two
  checks read `sources` today, and they differ: the wake's (`briefProblems`) asks only that the list
  is not empty, and the editor's view checks each entry and shows a file it cannot find as missing.
  A label with a slash in it is read as a file, so the owner would be shown a brief of Mentat's with
  a missing source. The writer therefore runs the editor's check on each source and writes no brief
  with one that check finds missing. That check confirms a file, a commit, a mail and a ticket it
  has in its index; a URL, and a reference it does not hold, stay unchecked in the editor's view
  too, and such a source passes, taken as it is from the cited evidence. Two forms are added to
  `classifySource` and to the editor's check, tested before its file test, for a case that has no
  other reference: `ledger:<id>`, checked against the ledger, for a blocker that names no pull
  request, ticket or mail; and `session:<id>` with Orca's id of the session, for a session whose
  branch tip cannot be read (a paired host, a branch with no commit) or that is gone. It is checked
  against the live sessions and the sessions the driver's records still know, since a lost session
  is a case exactly because Orca no longer lists it. A session whose tip can be read is cited by
  that commit, with its full hash. A test writes a brief for each kind of case, these two among
  them, and reads it back as complete.
- **`settled`**: `by` names one of the candidates code listed for that draft.
- **`target`**: `to` names one of the candidates code listed for that task. The answer has no text
  that is sent anywhere; its reason is shown in the panel.
- **`needs-evidence`**: `source` is one of a closed list code can fetch (`pr`, `ci-log`, `ticket`,
  `session-message`, `ledger`).
- **`urgent`**: `reason` is one of the four the ask policy names (a security exposure, a risk of
  data loss, a live outage, a deadline today) and cites evidence.
- **`covers`**: only keys of the same `group`. The list is shown to the owner in the panel, and only
  the owner's action there releases the listed items (§4.6). An accepted `brief` that covers another
  case of the request is that case's answer as well: no missing answer is counted against it.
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
| `hold` | None. A model's `hold` is a proposal for the owner (§4.2, rule 5): the panel shows the entry with a button for the hold, one for the answer and one that discards the entry, and the item is not handed out again while the proposal stands. | case memory; the owner's click is a panel action |
| `reply` | `orca orchestration reply --id`, in the envelope below | send path |
| `message` | `orca orchestration send` to the case's session, as the supervisor, in the envelope | send path |
| `ask-owner`, `brief` | Write the brief into `decisions/<project>.json`, and record its hash. In `cases` mode the `block` is appended when the item is handed out, in the step that records it as sent, as the prompt's rule has it; never for a ticket's own id (a `block` on a ticket id would stop the ticket's status from ever resolving it). For an `ask-owner` on a mail, also the fixed line of §4.2 as the reply. In a project the hand-out cannot serve, the brief becomes a notice instead (§4.2). | The brief writer, below; `appendLedger` under the ledger lock. **Not** `recordBriefingAction`: it refuses a project the plans list does not name and an id that was ever blocked before, and its `block` starts an evaluator agent, which stays with the owner's own click in the panel. |
| `urgent` on a brief | Hand the item out at this wake | `planAskHandoff` with every hold kept; at most 3 a day |
| `needs-evidence` | Fetch the named source for the next call | facts reader |
| `settled` | Record an answer for the draft that quotes the earlier answer or the default whole, with `settledBy` and `by: 'model'`; tell the session that raised it, with a fixed text that quotes it and says how to object. Only where a live session raised the question; nothing is recorded before that mail is known to have arrived (below). | The one function that records an answer; send path |
| `not-settled` | Store the pair (draft, candidate); the hand-out no longer waits for it | `planAskHandoff`'s inputs |
| `task` | Give the ticket to the worker code picked: a message to the idle session, or `orca worktree create` and `orca agent launch`. The text is built by code: the ticket's id, link and quoted title, then the model's text as a quoted block. | The assignment function, below |
| `cause` | Code's fixed "the trunk is red" message to the session code picked, or a start of the kind "trunk", with the model's cause as a quoted block marked as a model's reading of the log. With neither a session nor a start allowed: a notice to the owner, with the cause. | send path; the assignment function; notice |
| `target` | Deliver the owner's task to the candidate picked | The assignment function, kind `owner`, which step 3.4 builds for a session that exists |
| `no-fit` | The task is shown to the owner, who names the target | notice |
| `refused` | No act. No further message for this case until its facts change; the case then offers `ask-owner`, `wait` and `nothing` only. | case memory |
| `missing` | Shown to the owner in the panel, with one notification a day | notice |
| `unclear` | A notice to the owner that the trunk is red, with the end of the log | notice |
| `not-waiting` | No change to the ledger. The item is shown to the owner with the model's reason, and the owner's own action in the panel resolves it: whether an item waits is decided by facts (§4.2). | case memory |
| `wait`, `nothing`, `not-an-answer`, `not-workable` | None; recorded | case memory |
| notices | As §4.2 | |

**Recording an answer.** One function writes every answer and hold, whoever asks for it. It runs
under the ledger lock and looks again at what it rests on before it writes. What it needs from Orca
is read before the lock is taken and only compared under it: no slow call runs under a lock. Every
caller names what it asks for, `answer` or `hold`, a closed set that the function checks, and the
wording rule for a hold is not applied to that; only the panel's own free-text field, where the
owner types and sees the result at once, keeps today's rule.
What the function requires depends on who asks, because the three are not alike:

| Who asks | Required | Otherwise |
|---|---|---|
| The owner's panel action | The item is open and has no answer. An earlier hold does not stand in the way: the owner's answer ends it, as today (`recordAnswer` refuses a second answer, an id that is neither an active blocker nor an open decision, and an action whose spelling it does not accept). No hand-out, hash of a brief or session is asked for, so an item that was never handed out can be answered. A click on a line that Mentat showed for confirmation (a reported entry, a proposed hold) is such an action with two things more: it names `answer` or `hold` itself, and it carries the sha256 of the text the panel showed, so that it is refused when the stored entry is no longer that text. | Refused with the reason, as today |
| An answer report (`answer`) | The item is open and has no answer; the owner has not put it on hold in the panel since the hand-out; the brief has the hash it had when it was handed out; the reporting session is the one the item went to; and the proof that decision D8 asks for | A line for the owner to confirm in the panel. The owner's click is then a panel action. |
| A settlement | The item is open, has neither an answer nor a hold and is not handed out; the candidate is what it was: an answer that is still in Mentat's record of answers, or a standing default that is still in the project's defaults file with the sha256 the owner accepted (below) | The question goes to the owner with the candidate beside it |

A sender that could be forged (spike S2) turns every report into a line for the owner to confirm.
`LedgerEvent` gains the fields that say where an answer came from (`by`, `reportedBy`, `mailId`,
`settledBy`) and the id of the call that wrote the line; today `appendLedger` keeps only `action`
and `scope`. The ledger is a file any session
can write, so those fields describe and do not prove. The function therefore also enters every
answer it writes into **Mentat's own record of answers** (the item, the sha256 of the text, who
asked and on what proof; in the plugin's store, §6), and that record is what a later step trusts.
Every call of the function has an id: the operation's, or one made for the owner's panel action. It
writes that record first, under that id, marked as not yet in the ledger and, while it is marked,
with all that the write needs (the items, the text, the action and the scope); then the ledger's
line, which carries the id; and then it clears the mark. No act rests on a marked record. A hold
goes the same way, as the `reported` line it is today: its marked record and the id on its line are
what a second run goes by, so that no second hold is appended.

The proof of decision D8 is taken from the session's own record, per entry where the record allows
it: the result of a question tool names its question and holds the answer, so code can see that the
owner answered that item after the hand-out, and in which words. Where the record shows only a turn
the owner typed, that turn must lie after the hand-out and before the report, and it counts for the
entries of that one report; the panel then marks the answer as proved by the owner's presence, not
by the owner's words. An entry with neither waits for the owner's click.

**What a proof allows.** Recording an answer and using it are two things. Words that are shown to be
the owner's (a panel action, a question tool's result that holds them, a report the owner confirmed)
may be relayed to another session and may be a candidate for a settlement. An answer proved by
presence is recorded and shown as such, and
the session that reported it acts on what it heard. That is all: code does not relay it to another
session and settles nothing with it. Either needs the owner's click on the exact text.

**What may settle a question** (decision D9). A model's judgement closes a question only when all of
these hold, and otherwise the question goes to the owner with the candidate beside it:

- the candidate is the owner's own decision, and Mentat can show that. It is an answer in Mentat's
  record of answers that came from the owner's panel action, from a report with a question tool's
  proof, or from a report the owner confirmed. Or it is a standing default whose exact text the
  owner accepted once in the panel, by a click bound to the sha256 shown, as for a prompt (the
  owner's answer to the follow-up of D9). The defaults files can be written by any agent, and
  nothing in them says who wrote an entry; today the model takes them on trust. An answer a model
  settled is never a candidate, so one settlement cannot breed another, and neither is an answer
  recorded on the owner's presence alone;
- if spike S5 shows that a session can write the plugin's store, no record in it carries the owner's
  authority (§6), and code settles no question: the model's `settled` is then shown to the owner
  with the candidate, and the owner's click records it;
- it is of the same project, and its whole text was shown (a candidate longer than an evidence item
  cannot settle);
- neither the question nor the candidate names a reserved step (`reservedTerm`, the broad list: here
  the cost of a wrong match is one question to the owner);
- the candidate has settled fewer than 3 questions before. Code cannot tell that "retry once" was
  for one use; a cap bounds what a misreading can cost;
- a live session raised the question. It is told the earlier answer word for word, and that a mail
  whose first line is `NOT COVERED` and the item's reference sends the question to the owner. **The
  settlement is recorded only when that notice is known to have arrived.** The pending file's word
  for that is not enough, since a session can write the file (§9). Before the answer function is
  called, the delivery is read again from Orca itself: the mail in that session's inbox (whether a
  mail can be found again is part of spike S2). A chat has no inbox: its notice counts only where
  S2 shows that the mail can be found again in its conversation. The id in the pending file only
  says where to look.
  What counts is that the mail found went to that session and that its text has the sha256 of the
  notice that code builds again from the item and the candidate. A send that failed, one whose
  outcome is `unknown`, and one that Orca cannot show settle nothing: the question goes to the owner
  with the candidate beside it, since a session that never got the notice cannot object. Where the
  notice may have gone out all the same, and where the record is refused after it arrived, the
  session is told in a fixed line of code's that the earlier answer does not settle the item and
  that the question is with the owner (the notice of §4.2). Once it has
  gone to the owner, a notice that is found later changes nothing, and the panel says that the
  session was told the earlier answer. A question whose id has the shape of a ticket's
  (`TRACKER_KEY_RE`, `OPENPROJECT_ID_RE`), in the index or not, gets no candidate at all: no
  `settles` case is raised for it, `settled` is never offered and no notice goes out. Its answer may
  close the ticket, and that goes by the ticket's id. Code reads the objection
  itself (rule 10 of the answer reports): the
  question is open again under a new id (the objection notice of §4.2), and that pair is never
  settled again. A question that no live session raised has nobody to object, so code does not
  settle it.

In `cases` mode a draft with a candidate is not handed out until its `settles` case has an answer,
and for at most 24 hours: after that, and at once when the kind is switched off or the case is
exhausted, it goes out with the candidate shown beside it. That is the stage the ask policy's "look
up before you ask" becomes. In `prompt` mode the hand-out stays as it is today: it waits only for an
earlier answer and tells the supervisor to sort it out, and a standing default holds nothing.

**One answer for several questions.** When a brief `covers` other items of its group, code writes
the list into the brief and shows it in the panel ("this answer also releases …"). **An answer
releases the listed items only by the owner's own action in the panel**, on a view that named the
list (the request carries what was shown, as the driver's owner actions do). The hand-out text names
the list too, as a line of code's own, so that the asking session can tell the owner; that releases
nothing. An answer that came as a report is recorded for the one item it names: Mentat can show that
it sent the list to the asking session, not that the session showed it to the owner. The panel then
offers the listed items with that answer, for the owner's click. Each listed item is looked at again
under the ledger lock when the answer is written: still open, still in that group. While that brief
is open, a listed item counts as having a brief (§4.2), so no second brief is asked for it. A shared
pull request or ticket alone never makes a group answer: it needs the model's `covers`, code's check
that the items share the reference, and the owner having seen the list.

**The brief writer** (`src/brief-writer.ts`). No code writes the decisions file today. The writer
reads the project's file, puts the entry in by id, checks the whole array with the reader's own
check and only then renames it into place; if the file changed meanwhile it starts again. A file
that cannot be read is left alone and becomes a notice. A test writes an entry beside existing ones
and reads the file back through `readDecisionDrafts` and `planAskHandoff`. The writer records, in
one write to Mentat's store, the hash of every brief it wrote and the session the item concerns: its
host, its Orca session id and, for a terminal, its handle (a chat has none). `terminal` is empty for
a session that waits for the owner (§4.2), so whoever matches a brief to a session reads it there:
the hand-out, the answer relay, the driver's hold for an open owner question, the brief-gap reader
(`collectBriefGaps`), which would otherwise ask for a second brief at every wake, the writer of the
`.mentat` file (`generateDocument` in the worker, which matches a blocked agent to its brief with
`draftForAgent`), and the snapshot's count of blocked agents without a brief
(`unlinkedBlockedAgents`). Today each of them knows a session by its terminal handle only: the gap
reader (`blockedAgentRefs`) and the writer of the `.mentat` file, in its list of agents that need
attention, leave a chat out, the snapshot's count takes every blocked chat for one without a brief,
and the file is reconciled by handle as well. Step 3.8 gives all of them, the hand-out and the
driver's hold one match by host and session id, and with them what follows a blocked agent from that
file: the reader of its last message (`loadAgentMessages`, by pane today), the editor's target for
an answer (`agentTarget`) and the send that the editor's submit asks for, so that an answer the
owner gives a blocked chat in the editor reaches it. The driver
reads its holds in one synchronous
step and the store is not synchronous, so the worker keeps that record in memory as well; until it
is loaded, `holds` is unknown. **In `cases` mode the hand-out takes only a draft whose hash Mentat
recorded or the owner adopted**: `planAskHandoff` reads a draft's `terminal` and launches a question
session with its text, so a draft that any session can write is otherwise a way to put text before
the owner and to start an agent. If spike S5 shows that a session can write the store, a hash found
there proves nothing, and no stored adoption does either: every draft that is not handed out is then
listed in the panel, Mentat's own among them, and the owner's click on the text shown hands it out:
through the hand-out itself, with its record and every guard, in the queue for outgoing mail, and
from that click alone. One that could not go out stays listed.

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

The `owner` kind is built first (step 3.4), for one target, a session that exists, and it is live
with `cases` mode (step 3.8). Its text is the owner's when the owner typed it into the task box, and
the briefing agent's when it came from the briefing card's Send: the owner read that text and sent
it, and did not write it. The task store keeps which of the two it is. Where spike S5 shows that a
session can write the store, no task read back from the store is delivered, whoever wrote it: it is
listed for the owner to send again (§6), and only a task typed in this run of the worker counts as
the owner's text. A
briefing agent's task goes out as mail in the form
of `supervisorTaskMail`, which says who wrote it, in either mode. The guards
of an `owner` task are those of a `message`, the owner-only test among them: a task is new work, and
it is not delivered into a session that waits for the owner or for which that is unknown. Such a
task is shown to the owner, who names another target. The other kinds, and a new worker for any
kind, come with step 4.1 in shadow and act from step 4.9.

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
| Not held (`holdFact`, `isPausedAsWorker`), not in a paused or excluded project, not a supervisor, question or briefing session, not a coordinator's worker; and, for text a model wrote and for an owner's task, known not to be in an owner-only state. Code's own fixed lines (the acknowledgement of §4.2, the answer relay) hold no model text and pass that last test. | yes | yes |
| `holds` is known | yes | yes |
| What holds a nudge back, without the observed test: reachable, idle, no prompt open, no unsent text of the owner's, no earlier act unconfirmed, the last message read whole. `heldGuards` itself starts with the observed test and would refuse every session outside the driven projects, so the supervisor side gets a function of its own built from the same findings. Its facts come from the driver's last pass where there is one. The driver reads the local host only, and nothing while it is off, so step 3.3 gives the rest of its readers a host (the prompt read has one from step 0.4) and lets the supervisor side read them for one session at the second look. While they cannot be read for a host, a `message` to a session there is refused and its case goes to the owner. | yes | no: the session wrote first |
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
a send that may have arrived is `unknown`, counts against every cap and is not repeated. Nothing
puts a supervisor send behind a driver send today: the lock on the driver's folder lets every caller
of the same process in, the driver service lets one pass run at a time and runs an owner's action at
once beside it, and with `driverMode` `off` there is no pass at all. **So a queue for outgoing mail
is built** (step 3.3, or step 7.3 or 7.4 where one of them comes first). Every send to a session,
the driver's and the supervisor side's, takes its
turn in it and makes its second look inside that turn, where it reads both delivery records, so that
a message the other side sent a moment ago is seen. An owner's action in the panel is no send and
does not wait in the queue: it runs at once, as today. The queue belongs to the worker and runs
whatever `driverMode` is, `off` included: the supervisor side's sends do not depend on the driver
being allowed to act. A send to a paired host uses `--on` and a reply uses
`orca orchestration reply`; the driver's own send knows neither today.

Mail of code's that asks a session to do or to answer something has a type that says so: `question`
for a nudge, a hand-out and a relay, `dispatch` for a check and a task, as code sends them today,
and never `status`, which asks for no answer (defect 12). Where the recipient is a chat session and
the owner has switched it on, the texts that §4.11 names take the direct route in place of mail. A
model's text never does.

**One runner.** Only a wake takes in answers and runs acts. The job's end does nothing but ask the
clock for a wake now. Each model call carries a generation that `checks.json` holds; output of
another generation is thrown away. Pending operations are a file in the supervisor folder, changed
in one synchronous step; the plugin's store is asynchronous and cannot give that. Tests run a job's
end against a wake that has just begun, and a worker that is replaced during a call.

**The order of work**, so that a crash loses nothing and repeats nothing:

1. read the output against the request, which the wake still holds in memory, and plan the
   operations of the accepted answers. One answer can need several: an `ask-owner` on a mail is a
   brief and a reply, a settlement is a mail and then a record. Each operation has an id of its own
   (the check's number, the case key and the operation's kind) and names the operation it waits for,
   if any;
2. write to the plugin's store, for each planned operation, its id and the sha256 of the operation
   as planned: its kind, its case, the recipient, the items, the text, the action, the operation it
   waits for, the host, the mail and entry it came from and the proof it rests on. What step 4
   writes into an operation later is not part of the hash: its state, the claim and the `intent`
   with their time and wake, the count of a held send and the outcome. An id is removed when its
   operation has an outcome, and at a start when no pending operation names it; then write the
   pending file once: the planned operations and, with them, the check's
   number as taken in. An operation found in the pending file whose id the store does not have, or
   whose content does not have that hash, was not planned by the worker: it is not run, and the
   owner is told. Then
   bring `cases.json` and `checks.json` to that state (the new states of the check's cases,
   the check as closed, §4.8). A wake that finds a check taken in and those two files behind
   finishes this step first;
3. store the accepted answers and the refusals, for the panel and the self-review;
4. for each pending operation whose predecessor is done: mark it `started` (the claim and the
   `intent` in one write, with the time and the wake that took it, so there is no claimed operation
   without an intent), read the facts its guards use again and decide again. A send that a guard
   holds back goes back to `planned` and its case is `held`, with the 60 minutes and the count that
   §4.2 gives that state; nothing went out. A send whose guard's facts could not be read has the
   outcome `dropped` and is not run again, and its case is `exhausted` at once, as §4.2 says. A
   local write that the second look refuses has the outcome `not-written`: it is not run again, and
   the operations that wait for it are `cancelled` with it and change no case state. Its case then
   goes one way, by the write: a reported answer waits as a line for the owner to confirm; a
   settlement is not recorded, the question goes to the owner with the candidate beside it, and the
   session is told that the settlement did not hold (the notice of §4.2); a brief leaves its case
   `open` again
   with one attempt counted, as after an act that failed (§4.2). For one that may go, a send
   reserves its place in `sends.json` immediately before the command, under the operation's id, as
   the driver enters a nudge in its delivery record before it sends; then it acts, only on the same
   decision, and writes the
   outcome.

**Output is never read twice.** The request is not stored (§4.4), so output cannot be checked again
after a restart, and the headless caller's raw output is never written to disk: it may quote the
ends of messages that the driver's rule keeps in memory only. (The session caller's answer comes as
a file; §4.7 says what its requests leave out and when that file is removed.) A worker that stops
between the end of a call and the write of step 2 has lost that output. The wake that finds the
check open with no call running closes it as failed, counts nothing against its cases and sets them
back to `open`. Nothing of it was executed. From step 2 on, everything a wake needs is in the
pending file.

Every state after step 2 has one way on. A check that is closed and has no results file is shown as
such, and nothing depends on that file. An operation found `started` with no outcome was cut off. A
local write is done again. A send that has no place reserved in `sends.json` had not gone out, and
it is `planned` again; a send with a place reserved is `unknown`, and so is every `started` send
when `sends.json` cannot be read. A reservation is kept for as long as an operation without an
outcome names it, whatever the age of the other entries. A start of a worker is recovered through
its reservation in the record of assignments, which `unknown` keeps (above). An operation that waits
for one that did not end `done` (`failed`, `unknown`, `dropped`, `expired` or `not-written`) is not
run: its outcome is `cancelled`, in a wake and at a start alike, and it changes no case state. The
case goes by the operation that did not end `done` (§4.2). A settlement whose notice is not known to
have arrived is the example: its record is `cancelled`, and the question goes to the owner with the
candidate beside it. Nothing is ever planned from `results/`:
stored answers are for reading (§9).

A local write (an answer, a hold, a brief) is keyed by its item and is safe to do twice: the answer
function refuses a second answer and finds a hold again by its id, and the brief writer replaces by
id. A write that failed is tried again until it is done and is never dropped. A marked record of
Mentat's (above) is settled at every start and whenever its operation runs a second time, in one
way, whoever asked for the write: where the ledger has the line with that id, for the same items and
with the same text and action, the mark is cleared; where the ledger has no answer for the item (for
a hold, no line with that id), the line is written after a new second look, and the record is
removed when that look refuses; where the ledger has an answer that does not carry that id, in the
same words or in others, that answer stands for what it is and gains nothing from this record, which
is kept as overtaken, is never a candidate and is shown to the owner once with both texts.
The `block` of a question is not an operation of a check: the hand-out
writes it with its own record (§4.3) and skips it when the item has an open one. A send is not
repeated. A pending send that has not gone out within 60 minutes of being planned has the outcome
`expired`, and its case is open again, with one attempt counted (§4.2, `held`); one whose place was
reserved has an
outcome, `unknown` at the least. Every
operation is a line in `<stateDir>/supervisor/journal.jsonl` with result `done`, `would`, `held`,
`dropped`, `expired`, `cancelled`, `not-written`, `failed` or `unknown`. In shadow (§8) every
operation is `would`.

Not in the table, and so not done by code or model under this plan: approving or merging a pull
request, pushing, removing a worktree or a branch, closing a session, closing a ticket, changing a
setting (code only writes back a change it refused, §4.8), writing a standing default, editing a
prompt, starting an evaluator. Those stay with the
owner, the owner's own tools, or the session that owns the work (D13, D14).

### 4.7 The model call

`src/model-call.ts`: `interface ModelCaller { call(request, limits): Promise<ModelOutput> }`, with
`src/model-invocation.ts` for the command lines.

**It runs as a job outside the wake**, like the driver's gate job. A wake holds `wakeInFlight`, and
while it does, later wakes and the owner's forced ones are refused; a model call can take minutes.
So the wake starts the job and ends. A job makes up to four calls, one after the other, the most
urgent first: one for a project, a further one for the same project when a long answer report needs
it (§4.4), and a `survey` or `task-target` call, which holds no project's cases. Each call is one
check with its own number, generation and answers. A wake that finds a job running skips the start
with the reason `call-open` and does everything else. The time limit of one call is
`modelCallTimeoutMinutes` (10).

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
| claude | `--tools ''`, `--strict-mcp-config`, `--disable-slash-commands`, `--no-session-persistence`, the request on standard input. User hooks and `CLAUDE.md` presumably still load. | The same, with `--safe-mode` (the help text says it switches off `CLAUDE.md`, skills, plugins, hooks and MCP servers) and `--permission-prompts none`, so that anything that would ask is denied. `--json-schema` takes the schema as an argument, so it is passed only where the program is started directly (below). |
| codex | `--ephemeral`, `--ignore-user-config`, a read-only sandbox, `features.shell_tool=false`. Only the shell is switched off; `codex features list` shows apps and browser use on by default. | The same, with web search off and every feature that reaches a tool or asks the user switched off by name (`default_mode_request_user_input` among them), and `--output-schema`, which takes a file. With `--output-schema`, `codex exec` follows no goal turns (§4.10). Which features reach `exec` is part of S3. |
| Antigravity | `--sandbox --disable-slash-commands`; the request is a file the model opens with a read tool, and the limit on other tools is a sentence in the prompt | **Not accepted as a caller** until S3 shows a call with no tool at all. |

Rules of the process, whatever the agent tool:

- an empty folder of its own, made for the call and removed after it;
- an environment built from a short list of names (the trusted PATH, the home folder, the agent
  tool's own configuration variables). `trustedEnvironment` is not enough: it narrows PATH and
  copies every other variable, a forge token among them;
- the request goes in on standard input, and a schema as a file where the tool takes one that way.
  The start in `src/agent-plugins-node.ts` closes standard input and, for a `.cmd` launcher on
  Windows, refuses any argument with a double quote, a percent sign or a line break in it. So the
  caller gets a start of its own that pipes standard input and passes no such argument to a
  launcher. Where a tool takes its schema only as an argument (Claude Code), the schema is passed
  only to a program that is started directly, and not at all through a `.cmd` launcher:
  `readAnswers` is the check in every case;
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

**`session`** (step 3.10; by decision D3 both callers are built). The model thinks in an agent
session with tools. That session is neither the supervisor of `prompt` mode nor the mailbox:

- **Its life.** Mentat launches it itself, with the frame as its prompt, in a folder of its own that
  Mentat makes and registers with Orca the way it registers the supervisor home. It is not the
  supervisor home: question sessions run there, and whatever is registered for that folder would be
  theirs as well. There is one thinking session for each project and one for the calls that see more
  than one project (§4.4), and a request goes only to the session of its own project. A call sees
  one project because text from one must not shape a reply for another, and a session's context
  carries text as a request does. A job starts a session when a call for that project is due and
  none is recorded or the recorded one is gone, and replaces one that failed to answer two calls in
  a row. The old handle is retired: it stays recorded, is never mailed again, and is listed in the
  panel for the owner to close, since Mentat closes no session. A switch to `prompt` mode, or back
  to the headless caller, retires them all. The context is the agent tool's to manage: each of the
  three compacts by itself (§4.10), so no `/compact` is decided for it.
- **Its mail.** It gets requests and nothing else. Mail and answer reports go to the mailbox, as
  with the headless caller, and code reads them there, so no mail is dealt with twice. A thinking
  session's handle is never the sender, is never picked as the supervisor and is told to no session.
  It is never the subject of a case and never gets a nudge: the driver's list of protected sessions
  gains it (step 3.10); the mailbox is on that list from step 3.7.
- **One call at a time.** A request is mailed to it only while Orca lists it as idle, and the next
  one only after its answer came or its time limit passed. A session that is in a turn when a call
  is due makes that call wait within the limit and then fail, which the backoff of §4.8 handles.
- **The answer** comes back through a tool on a stdio MCP server of its own, registered only for the
  thinking folder, in the form the chosen agent tool reads for a folder, and not in the server every
  agent session gets. The session caller can be chosen only for an agent tool for which Mentat can
  write that registration. Today that is Claude Code, and another tool is refused with that reason.
  The tool does one thing: it writes the answer as a file into a folder only the owner may open. The
  wake that takes the answer in reads that file once and removes it. At every start every answer
  file is removed unread, and so is the file of a check that is closed as failed or superseded: no
  answer written before a restart can be read. It is the one place where a model's raw output
  touches the disk (§4.6). The worker runs `readAnswers`, so the server needs none of the worker's
  modules and
  can follow the rules of the `pr-review-*.ts` files. The nonce is used once and expires with the
  check; it keeps a late answer out and is not authentication, since mail can be read by other
  sessions. Whoever sends an answer, it is a model's output and is checked like one.
- **What its requests leave out.** A request to a thinking session is mail, and Orca and the agent
  tool keep a session's conversation on disk. So a request to this caller never holds the end of a
  session's last message, which the driver's rule keeps in memory only: the evidence item says that
  it is left out for this caller. A thinking session has tools and can read a conversation itself,
  as the supervisor of `prompt` mode does.
- **When it may be chosen.** The conditions of §4.8 hold for it as for the headless caller: a
  mailbox in one of the two forms, and no `prompt`-mode supervisor connected. Choosing it while
  `cases` mode is in force, by any route, runs those checks and makes the thinking folder with its
  registration (a choice found at a start runs the caller's own checks only, §4.8). In `prompt` mode
  the choice is only stored, and the checks come with the switch
  (§4.8). The thinking sessions
  themselves are started by a job when a call for their project is due (above). While the checks
  fail, the caller in force stays as it was and the panel says why.
- **What does not hold for it.** There is no containment test. The thinking session has tools and
  the rights of its profile, which D17 leaves broad: it can read a source itself, and it can also
  mail a session or run a command beside code. The guarantee of §9 that no agent acts beside code is
  not given with this caller. The panel says so where it is chosen, the setting is a starred one,
  and the Cases card marks every check that was thought this way. It is offered for an owner who
  wants that trade.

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
place: the step that builds `cases` mode, a mailbox in one of the two forms, and a caller, which is
a headless one that passed its containment test or the `session` caller under its own conditions
(§4.7). A switch is a small procedure, not a flag:

- *To `cases`:* refused while an agent session is connected as the supervisor: it has the mail
  rights of `prompt` mode and a prompt that tells it to record answers, so it would act beside code.
  The owner closes it; Mentat closes no session. Then an open check is marked superseded, and code's
  counter starts at the larger of `requested` and `completed`. The hand-out record takes in the
  ledger's `sent` events first: in `prompt` mode the supervisor hands out urgent items itself, up to
  the moment of the switch, and writes only the ledger. An entry taken from the ledger is marked so
  and carries no authority, since any session can write the ledger: a report against it waits for
  the owner's confirmation (step 0.5). After the switch the ledger adds nothing to the record.
  **Mail older than the switch is recorded as dealt with, except what may be an answer nobody
  recorded.** Mail from a session with an unresolved hand-out, sent after that hand-out, is taken in
  as an answer report, for every handle the hand-out record names, older supervisor handles among
  them; and mail that names an open handed-out item whose recipient is not known goes to the
  unmatched-report notice. The panel shows how many were set aside and how many were kept, so that a
  week of mail the supervisor already answered does not come back as cases and an answer it never
  recorded is not lost. **Drafts that are open and not handed out** were written by the supervisor
  or by a session, and Mentat holds no hash for them: the switch lists them, and the owner adopts or
  discards each one there. None is adopted without the owner, and none is left behind a warning that
  the owner has to find. The time of the switch is written to the store when the procedure begins
  and is cleared when the switch ends or is refused. Every part of the procedure is safe to do
  again, so a switch that was cut off is run again from its beginning with that same time.
- *To `prompt`:* a running job is ended; pending local writes are finished, not dropped; pending
  sends are dropped, each as a journal line, since the supervisor's own survey will find those
  sessions again; code's counter is written to the `requested` and the `completed` file, the open
  check and its re-send count in the wake state are cleared, and the counter is the floor from then
  on. A mailbox session's handle is recorded as one and is never picked as the supervisor, and
  thinking sessions are retired (§4.7).
- **What the owner put in is never dropped by a switch**: a task the owner sent that is not yet
  delivered goes the way of the mode it lands in (in `prompt` mode, the task mail of today), and
  the panel lists what was carried over.

**The mode in force is not the setting, and not a file in the state folder.** It is a value the
worker holds, and only the switch procedure changes it. When a switch has run to its end, the worker
records "switched to this mode, with this caller, at this counter" in the plugin's store. At a start
it takes the mode and the caller in force from that record, and `prompt` when there is none. A start
settles the mode first: if the stored `supervisorMode` names another mode than the record, the
change was made, or a switch was cut off, while the worker was down, and the switch procedure runs
from its beginning; a switch to `cases` checks the stored caller as part of it. A change of the
caller in `cases` mode, once its checks have passed, rewrites the record. Only with `cases` mode in
force and no switch to run is a stored `supervisorCaller` that differs from the recorded caller
taken as a change made then. The checks that belong to the choice of that caller run (§4.7), for
`headless` as for `session`: its test, or its folder and registration. The conditions of the mode
are not among them at a start; they are looked at next (below) and write nothing. Where the caller's
own checks fail, the recorded caller stays in force, the setting is written back, as for every
change that is refused when it is made (below), and the owner is told. `checks.json` shows the mode
and proves nothing, since
sessions can write the state folder. If spike S5 shows that they can write the store too, the record
is no better, and §6 says what that means.

**A condition that fails later changes no mode and no setting.** At every start, and again before
every model call, each call of one job among them, the worker looks at the conditions of the mode
and the caller in
force: no agent session connected as the supervisor, a mailbox in one of the two forms of §4.7, a
caller that passes its test. While one fails in `cases` mode, no model is called and no act of a
check runs: the wake is skipped with a warning that names the condition, and the hand-out of the
owner's questions and the notices go on. `cases` stays in force and stays stored. A mailbox session
that is gone, or that Orca restored and that so cannot be shown to be narrow, is replaced by one
that Mentat launches, at most once an hour; the old handle is still read for reports (§4.1). The
worker does not fall back to `prompt` mode by itself, which would start mailing checks to a session
the owner did not choose.

A setting can change by three routes: the panel, `mentat.setSetting` (`changeSetting` in the
worker), and Orca's own settings screen or a webview's `orca.settings.set`, which reach the worker
only as `takeUpSettings`. So the procedure hangs on `takeUpSettings`, which runs for all three, one
run at a time: a second change waits for the first, so that two runs cannot both find a part missing
and make it twice. When the stored `supervisorMode` differs from the mode in force it runs the
switch. **A change that is refused when it is made is undone in the settings**: the worker writes
the value in force back and tells the owner why, so that nothing stays stored that a later,
unrelated change of settings could carry out. That is the only time a setting is written back; a
condition that fails later writes nothing (above). The same place raises the notice for a starred
setting (§4.2), by comparing each with the value last seen, which is kept in Mentat's store, so that
a change made in Orca's settings screen is told as well. `supervisorCaller` goes the same way: the
caller in force changes only when the checks of §4.7 pass. Those checks run only while `cases` mode
is in force; in `prompt` mode the stored caller is left as it is and is checked when the mode is
switched. `supervisorCallerAgent` must be an id of the caller table, and `supervisorCallerModel`
must fit the pattern `src/launch.ts` uses for a model id, which cannot begin with `-`.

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

### 4.10 What the agent tools can do themselves

The agent tools have features of their own for long work without a person. Mentat uses none of them
today: `orca agent launch` passes an agent, a model, an effort and a prompt, and `src/launch.ts`
holds the first three and nothing else. This section says what there is, where it fits and what
stays code's. It was read on 2026-12-29 from each tool's help text and its vendor's documentation,
and for Codex also from its source at the tag of the installed version (Codex 0.180.0, Claude Code
2.1.358, Antigravity 1.6.5). Nothing in it was run in a model session; spike S6 tries what a step
rests on.

**The rule that does not change.** Each of these features ends on a model's word. A goal is complete
when the model says so (Codex), when a second model that reads the transcript says so (Claude Code),
or when the agent declares it (Antigravity). That is a claim. The work item's criteria, read by code
from git and the forge, still decide what is done, and no feature below moves a state. What they can
do is shorten the time a session stands still: today a session stops after each step and waits out
`driverIdleMinutes` (10 by default) before the driver's next message.

| What | Codex | Claude Code | Antigravity |
|---|---|---|---|
| Go on working towards a stated end | Goals, on by default: `/goal <text>` in the terminal, `thread/goal/set` on the app server. `codex exec` follows goal turns, except in plan mode or with `--output-schema`. Ends when the model marks it complete, blocked or paused, on a turn error, on a usage limit or at the token budget (`max_goal_token_budget`). | `/goal <condition>`: after each turn a small model reads the transcript and starts another turn while the condition is not met; also with `-p`. Bounded only by what the condition says. Off where hooks are off. | `/goal <objective>`. No bound is documented, and neither is its use with `-p`. |
| A hook when a turn ends that can send the session on | `Stop` hook; one that is new or was changed is skipped until the owner trusts it | `Stop` hook; overruled after 8 times in a row with no tool call | `Stop` hook; ignored when it fails or takes longer than 30 seconds |
| Ask less often for permission | `-a never`, an automatic reviewer of approval requests, sandbox modes | `--permission-mode` (`acceptEdits`, `auto`, `dontAsk`), allow and deny rules | `--mode` (`accept-edits`, `auto`), allow, ask and deny rules |
| Ask for nothing at all | `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions`, `bypassPermissions` | `--dangerously-skip-permissions` |
| A message from another program to a running session | `codex queue` (runs as a later turn; needs the tool's shared server), `turn/steer` on the app server | Only for a process started with `--input-format stream-json` | Only for a process started with stream-json or over ACP |
| An answer in a fixed shape from one call | `codex exec --output-schema <file>` | `claude -p --json-schema <schema>` | `agy -p --json-schema <schema or path>` |
| Deny what would ask, in one call | `codex exec` rejects a request for approval or for input (documentation) | `--permission-prompts none` | An act that was not approved is denied in a headless run (documentation) |
| Keep its own context small | automatic compaction | automatic compaction | automatic compaction |

**What Mentat does with them.**

1. *The model call* (§4.7) takes the fixed-shape and the deny flags of the last rows. No goal is
   ever set for a call: a call is one answer.
2. *A goal line for workers that Mentat starts* (decision D19, step 7.2). The assignment function
   may begin a new worker's task prompt with the tool's goal command and a text that code builds
   from the work item's completion criteria: a fixed template that quotes the branch, the base and
   the criteria, the way the nudge templates quote data. It names only steps the session may take
   itself (commit, push, open the pull request, get CI green, mark it ready), never the merge and
   nothing that a criterion leaves to the owner. It says to ask the owner in the session and stop
   when the owner is needed. It is at most 4,000 characters, the limit the tools' documentation
   gives. **A bound written into the goal is advice to a model and no limit**, and a session in goal
   turns is `working` to the driver, which counts no stall for a working session. So the line goes
   only to an agent tool the owner named in `workerGoalAgents` (empty by default), and a tool can be
   named only after spike S6 has shown, for that tool, that a launch prompt that begins with the
   command sets the goal and that the tool itself ends a goal at a limit the owner has set in the
   tool (Codex has a token budget for one). Beside that, step 7.2 adds a rule of code's for every
   session that was given a goal line: working for `noProgressHours` with the same tip and the same
   tree is a notice to the owner. No goal line goes to a question session, the mailbox, a thinking
   session or the briefing agent: each of those has to stop when its one job is done.
3. *A turn-end hook that hands over the driver's next step* (decision D20, step 7.3). This is the
   one feature that fits "facts decide" wholly, because code and not a model decides that the
   session goes on. Its rules are below.
4. *Approval modes are not Mentat's* (decision D21). Which mode a session runs in, and what sandbox
   it runs in, is the owner's own setup of each agent tool. Mentat passes no flag of an agent tool
   to a session (it cannot: `orca agent launch` has no option for one), writes no agent tool's
   configuration, and never puts a flag of the row "ask for nothing at all" on a command line of its
   own (the model call, the review tool's reviewers).

Not used, and why: `codex queue` and `turn/steer` (Orca's mail already reaches every agent tool and
gives the receipt the driver reads; a second route for one tool would need a proof of delivery of
its own); a hook that answers a permission request by code (the driver answers no prompt, and the
owner's allow rules are the place for that); a goal set from outside in a session that is already
running (Claude Code and Antigravity offer no way but typing into the terminal, and the driver sends
no keys).

**The turn-end hook.** All three tools run a hook when a session ends a turn. Mentat's agent plugin,
which Mentat already installs in each tool from a stable copy, carries one:

- **What it is.** A small script that follows the rules of the `pr-review-*.ts` files (Node's own
  modules only). It asks the worker one question, "is a step due for this session", through a
  handler that answers only the command line (`callerProblem`, as for `mentat.setSetting`). With a
  step due it tells the tool to go on, with the driver's fixed nudge text for that step; otherwise
  it lets the session stop.
- **Whose turn ended.** The script answers only for the tool's own top-level session. An agent
  process that a session starts (a reviewer of the review tool, a nested headless run) inherits the
  session's environment and would otherwise ask in its parent's name. So the script checks what the
  hook's input says of the session against what Orca knows of it, and Mentat's own starts of an
  agent tool (the review tool, the model call, the plugin installer) take Orca's session variables
  out of the child's environment. Whether the hook's input allows that check is part of spike S6; a
  tool for which it does not gets no hook.
- **Who decides.** `decideSession`, through the second look that a pass makes before every act
  (`src/driver-pass-look.ts`): the tree, the branch, the session's words through the driver's own
  readers, and the forge facts read again for every rule that needs them. Nothing of the last pass
  stands in for a read, beyond what a pass itself may remember. What the hook's input says of the
  last message is not used. If the reads do not end within the hook's time limit, the answer is "no
  step". Every rule of a nudge holds. The driver is in `act` mode and the project is one it acts in
  (`isObserved`). The step's rule is in `NUDGE_RULES` and not switched off. No merge is asked for
  while `driverNudgeMerge` is off. A session that is held, is in an owner-only state, or whose words
  ask the owner something or wait for the owner (the newest of the agent's last four messages that
  does, by `decidingMessage`) gets no step, and so does one whose last message cannot be read whole.
- **Which guard falls away.** One, by its id: `idle-time`, since the turn has just ended. `not-idle`
  stays. While Orca lists a session as working, `decideSession` says `working` before any step is
  looked at, and the driver's proof of a whole last message fails. The hook overrules neither: what
  Orca shows then may still be the turn before, and a question asked in the turn that just ended
  would be missed. So the hook can hand a step over only for a tool whose hook runs when Orca
  already lists the session as idle with the ended turn's last message. Whether that is so is part
  of spike S6, and a tool for which it is not gets no hook. Every other guard holds, and the hook
  has a test of its own on top: it hands a step over only when no nudge that may have arrived is
  recorded for the same work, rule and `progressKey`. The session's record keeps its last 200
  nudges, and today it says neither that it has dropped one nor that its work came from another
  session. Step 7.3 gives the record a mark that its history of nudges is whole. The mark is set
  only where a record is first written in the new form with no nudge and no work in it, and it is
  taken away for good when a nudge falls out of the 200 or when work comes to the session from
  another one, whose nudges stayed there (`transferWork`, also out of that session's past work).
  Without the mark nothing is handed over, so a record of today's form never gets a step from the
  hook. Nothing is handed over either while a nudge that may have arrived is recorded without a
  `progressKey`: such a nudge does not say which work it was for. An `interrupted` nudge names the
  step that is due in its text and is recorded under its own rule; step 7.3 stores that step and its
  `progressKey` with it, the test counts it as a nudge for that step, and an `interrupted` nudge
  that may have arrived without them stops the hand-over as well. The budget
  alone would allow a second nudge on
  unchanged facts once `renudge-time` has passed. So the hook hands over a step that was not asked
  for yet: the next one after the session's own progress. A step the session was already asked for
  and did not take is left to the ordinary pass. The exit routine is never handed over by the hook:
  it is asked for once for a tip, and only a recorded nudge marks that (`exitAskedTip`).
- **One at a time.** The handler takes its turn in the queue for outgoing mail (§4.6) and makes its
  second look inside that turn, so that a pass and a hook answer cannot both hand one step to a
  session, and a pass never finds the handler's `intent` half-way and takes it for a send that was
  cut off. The driver's lock does not give that: it lets every caller of the same process in. Step
  7.3 therefore needs the queue, and builds it if no earlier step has.
- **How it counts.** An answer with a step is entered as `handed`, before it is given, in a record
  of its own beside the driver's delivery record, which an older version of the plugin must still be
  able to read. The handler reads that record itself: the same step on the same facts (the rule and
  the `progressKey` that the nudge budget counts by) is handed over once and never again, whether or
  not a pass has run in between. All answers together stay under an hourly cap of their own, of the
  same size as the mail's, so that neither route can use up the other's, and one session gets at
  most `driverMaxNudgesPerDay` of them in a day and never more than eight, counted apart from the
  mail's, so that calls in a session's name cannot use the mail's up. A session at that number is
  left to the
  ordinary pass. **A `handed` entry is
  never turned into a nudge.** Mentat cannot show that a session took a hook's answer up: a newer
  turn proves nothing, since anything can start one. So the entry does not count for `renudge-time`
  or for the budget of the ordinary pass, never counts towards the state `blocked`, and never
  becomes the hold for a message that may have arrived. A session that took the step has new facts,
  and the pass sees those. One that did not gets the mailed nudge when the pass's own guards allow
  it, as it would today.
- **It fails towards today's behaviour.** No answer within the hook's time limit, a worker that is
  not running, an answer the script does not understand, a hook the tool does not trust or
  overrules: the session stops, and the next pass mails the nudge after `driverIdleMinutes`, as it
  does now.
- **It costs nothing while it is off.** The switch is `driverTurnEndNudge`, off by default. The
  script reads it from a file in the driver's own folder under the state folder, whose path is an
  argument of the hook's command. Mentat generates that command into its copy of the plugin, as it
  generates the MCP entry with its `--config`. The file is not in the copied tree, so a change of
  the switch changes neither the tree's hash nor the hook's own file (Codex skips a hook that
  changed until it is trusted again), and a tool that runs the plugin from a cache of its own finds
  it all the same. The script ends at once when the switch is off or when it does not run inside an
  Orca session. Mentat never passes a flag that skips a tool's trust in hooks.
- **What it is not.** It sends no keys, answers no prompt and sets no goal. It is an outward act of
  the driver beside a mail and a gate command; `AGENTS.md` says the driver has two, and step 7.3
  rewords that sentence in the same pull request.

### 4.11 How text reaches a session

Sessions often read the supervisor's mail and then do nothing with it. Defect 12 has the numbers:
the mail arrives within a second and is read, and nine in ten of the supervisor's own mails are of
the type that asks for no answer. There are three ways to put text before a session, and they differ
in what the session takes it for:

| Route | Command | What the session sees | Proof of delivery |
|---|---|---|---|
| Mail | `orca orchestration send` | A chat gets the mail as a message of its own. A terminal gets a note that names a `check` command and has to run it. Either way it is mail from another agent, with a type. | A receipt that it was stored, and `read` once a check took it |
| A message in a chat | `orca agent send <session id> <text>` | The text, as a person's message would arrive. Queued behind a turn that is running. Terminal sessions are refused. | The command's own answer, which names a request |
| Typing into a terminal | `orca terminal send --text … --enter` | The text in the session's input, submitted with whatever stood there | Whether a turn started, for as long as `--wait-submit` watches |

What the plan does with them (decisions D22 and D23):

1. *Mail that asks for something has a type that says so.* Code's own sends already do: `question`
   for a nudge and a hand-out, `dispatch` for a check and a task. In `cases` mode every send is
   code's (§4.6). In `prompt` mode the model sends, so the built-in prompt names the types in one
   line, as a reminder, and the wake log shows how many mails the supervisor sent since the last
   check and of which type, counted by code (step 1.3).
2. *Code's own texts may go straight into a chat* (step 7.4), behind the setting
   `directChatDelivery`, which is off by default. Two texts take that route: a driver's nudge in its
   direct form, and a task the owner typed into the task box. The direct form of a nudge is code's
   fixed sentences and the name of the step. It carries no name and no text that came from a
   session, a repository or a forge. A nudge whose text needs a name, a log or a list of checks goes
   as mail, and so the push nudge does, which always names the work's own branch: only a step that
   the fixed sentences say in full goes direct. Everything else of code's stays mail. A relay and
   the notice of
   a settlement quote text that the owner may only have chosen (the label of an option, a default
   that a session wrote), and a task the briefing agent wrote was sent by the owner and not written
   by the owner (§4.6). Every guard of a send holds, and the message takes its turn in the queue for
   outgoing mail. `--now`, which steers a turn that is running, is never passed. The direct route is
   used only while `driverDriveChats` is on.
3. *A model's text stays mail* (D23). A `message`, a `reply`, a `task`, a `cause` and the hand-out
   of a question, whose brief is a model's prose, go out as mail, in the envelope where one applies,
   whatever the setting. No message put into a running chat is a model's. (A session that Mentat
   launches gets a prompt, and a question session's prompt holds a model's brief. The readers below
   never take a launch prompt for the owner's turn.)
4. *Nothing new is typed into a terminal.* No path of this plan uses `orca terminal send`: it would
   submit the owner's unsent text with its own, Orca's guide forbids it for a message to another
   agent, and the driver's rule that it sends no keys stays. One use exists today, the wake's
   `/compact` into the supervisor's own terminal in `prompt` mode. This plan leaves it as it is, and
   `cases` mode has no supervisor terminal to send it to.

**It must never be taken for the owner's turn.** A message put into a chat stands in the
conversation where the owner's messages stand. Three things keep it apart:

- its first line is fixed and says so: that the message is from the Mentat plugin, under which rule,
  and that the owner did not type it. It ends with an id that Mentat chose for this one send;
- Mentat records every such send (the session, that id, the sha256 of the text, the time) in a
  record of its own, beside the driver's delivery record, before it sends. Orca's request id is
  added when the command answers. Nothing waits for it, and `--retry-request`, which needs it, is
  not used;
- every reader of a conversation knows the first line. **An entry that begins with it is never the
  owner's**, whether the record has it or not: it is no proof for decision D8, and it answers no
  question and no offer of the session. The driver's readers treat it as they treat mail that Orca
  delivered into a chat, with the record or without it: it is an entry they know, it ends the window
  of the last four messages, as a message of Orca does, and it is nothing more. The record decides
  only whether a send of Mentat's own arrived. The first entry of a session that Mentat launched is
  its launch prompt, and it is never the owner's turn either.

Any session can run `orca agent send`, with that first line or without it, and any session can type
into a terminal with `orca terminal send`. Whether a session's record tells an entry that came by
one of those commands from one the owner typed is asked in spike S2, in phase 0, since step 3.6
needs the answer, and so is whether a command that types into a terminal can answer a question tool
there. A typed entry and a question tool's result are judged apart, and chats apart from terminals:
each is the proof decision D8 asks for only where S2 shows that no command can put it there, with
the direct route or without it. Where that is shown for none of them, the proof is not used and a
report waits for the owner's click.

**Delivery is Orca's acceptance, not the end of a turn.** A send is `sent` when the command answers
with a request, `failed` when it is refused, and `unknown` when it does not answer; `unknown` counts
as sent and is not repeated, as for mail. A later read of the conversation that finds the send's id
turns `unknown` into `sent`. Nothing waits for the turn that takes the message: `orca agent wait` is
not called inside the queue's turn, where it would hold every other send behind an agent's whole
turn. What the command answers and when, how an entry shows in `orca agent read`, and whether its
first line comes back unchanged are spike S7. Without them, or if the command answers only when the
turn ends, there is no direct route.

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
| After a merge, send the exit routine, then remove the worktree, branch and workspace | act | The driver's `exit-routine` nudge and the CLI request `mentat.retireWorktrees` share [retirement checks](worktree-retire.md). The owning session runs `cleanup-merged-worktree` through final removal. The supervisor takes no removal action (D14). | 4.8 |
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
| Hand-out texts (`ASKING_RULES`, `answerRule`, `crossTaskPrompt`): ask every item in one turn, one line per item, change no file, start no other work | The report's lines and references, by code (§4.2). Two lines of code's are added to the text: each item's reference in square brackets, and for a brief that covers others the list of what the answer also releases (§4.6). | 3.6, 3.8 |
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
| `checks.json` | The mode and the caller in force (shown, not trusted: §4.8), the counters, the generation and outcome of each check in `cases` mode, the backoff |
| `pending.json` | Planned operations, each with its id (check, case key and kind), the operation it waits for, its state (`planned`, `started`) and its outcome; and which checks were taken in |
| `results/<check>.json` | The accepted answers and the refusals of one check; the request's hash, case keys and evidence ids |
| `sends.json` | The supervisor side's sends of the last day, and any older one that an operation without an outcome still names: the operation's id, recipient, thread, kind, result |
| `journal.jsonl` | One line per wake's need, per answer and per act; rotated at 5 MiB |

In the plugin's own store (`orca.storage`, where the briefing agent's handles and counts already
live), written through one queue: the hand-out record, the hashes of the briefs Mentat wrote with
the session each one concerns, the possible question sessions (§4.3), the record of assignments, the
owner's tasks with who wrote each, the mail cut-offs with the ids of mail dealt with, the list of
open mail and the marks of the items a report did not fit for, the handles used as supervisor, as
mailbox and as thinking sessions, Mentat's record of
answers, the standing defaults the owner accepted, the record of the last completed switch of modes
with the caller in force, the id and the hash of every operation that is planned or started and has
no outcome, and the last seen
value of each starred setting. These are the records an act takes its authority
from, and they are kept out of a folder that sessions are told about. Whether a session can write
that store all the same is the first question of spike S5, and until it is known nothing in the
store counts as protected from a session. **If a session can write it, no stored record carries the
owner's authority by itself**, and each act that would rest on one waits for the owner's click
instead: no question is settled, no answer is recorded from a report, no answer is relayed, a draft
is handed out only by the owner's click on its text, an operation found in the pending file after a
restart is not run, a marked record of an answer is written to the ledger only on the owner's click
on its text, and an owner's task is sent
only on a click that showed its text: the Send itself for a task with a
target, and for a task without one a second click on the target a model picked. The record of such a
click is written at once; the send it asks for takes its turn in the queue for outgoing mail like
any other. A task that could not be delivered then is listed for the owner to send again and is
never delivered from the store. What may have gone out is still counted for an operation that is not
run: a send whose place is reserved in `sends.json`, every `started` send while that file cannot be
read, and a start with a reservation in the record of assignments are `unknown` as ever and are not
made again; only a case of which nothing can have gone out is open again.

**What a click proves.** An owner's click, in this plan as in the plugin today, is a call of a panel
handler that carries the sha256 of the text the panel showed. It binds the act to that text. It does
not prove that a person made the call: a process with the owner's rights that can reach a handler
can pass the right hash, as the code says of the settings (`src/setting-change.ts`), and prompt
approval and the briefing card's Send rest on the same today. How far that reaches for an installed
plugin is the second question of spike S5. No step of this plan changes it, and none relies on a
click for more than this. What the plan keeps out is text that reaches an act with no call at all:
by a file a session wrote in the ordinary course of its work, or by a model's word. It does not keep
out a process with the owner's rights that sets out to forge Mentat's own records, in the state
folder or, where S5 finds it writable, in the store. No plugin can, and §9 lists what is left.

Orca caps a plugin's store at 5 MB, and the briefing agent's record is already pruned for that
reason. Every record here has a bound. Mail ids are kept per handle as a cut-off plus the ids of
newer mail that is dealt with, at most 2,000. The cut-off moves over mail that has an outcome and
over mail that is in the list of open mail (§4.1), so an open mail does not hold it back and cannot
by itself fill that list of ids. Should the list fill all the same, no further mail of that handle
is taken in until the cut-off has moved, and the owner is told: reading on would bring back, as new,
mail that was already answered. The list of open mail holds at most 200 mails for one handle and 1
MB of text in all, and of no mail more than 64 KB. What the bounds leave out is never dropped
unseen, and intake does not stop for a full list. Mail that is no report about an item (neither an
answer report nor a report from a sender that matches no hand-out) and waits for no click of the
owner's gives way first, the oldest first, each as a notice with its sender and id, which is its
outcome; one that is longer than 64 KB is such a notice at once. A report in the list is never
replaced by a newer one, of the same sender about the same item or of any other: each entry keeps
its place until it has an outcome. A report that does not fit, by these bounds or because its own
text is longer than 64 KB, takes no place in the list, whether its sender matches a hand-out or not.
Its outcome is `overflow`: every open item it names gets a mark with the number of such reports and
the sender and id of the newest, one mark for an item, so that there are never more marks than open
items, and a mark goes when its item has an answer. The owner is told, once for an item, that it may
have an answer; the item stays open, and the owner answers it in the panel. Nothing that waits for
the owner's click, a report from a sender that matches no hand-out among it, is put out of the list
for newer mail. Open
mail is
kept until it has an outcome: an answer report until every entry of it has an outcome, other mail
for 30
days, after which it counts as skipped mail and is shown as such. Hand-outs with an outcome go after
30 days; unresolved ones are kept (at most 500, and the oldest beyond that is a notice to the
owner). An assignment goes 30 days after its subject closed, a delivered owner task after 30 days.
The record of answers keeps an entry for as long as it can settle anything (at most 2,000; the
oldest then stop being candidates). A write to the store that fails stops the act it belongs to and
warns the owner.

**Settings** (`orca-plugin.json`), each validated in one place (`src/supervisor-settings.ts`) and
reachable from the command line through `mentat.setSetting` with that validator (`ruleProblem`).
None of them is an approval: the guidance text is approved by its own handler, bound to its bytes. A
change of one of those marked * raises a notice to the owner, by whatever route it was made (§4.2,
§4.8). A setting whose change has work to do is changed by the function that does the work, and that
function hangs on `takeUpSettings`, which every route reaches: `supervisorMode` and
`supervisorCaller` run the checks of §4.8, and a change of `trackerRefreshMinutes` restarts the
timer.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `supervisorMode` * | `prompt` \| `cases` | `prompt` | Who decides what a check does; `cases` is refused until its parts are in place (§4.8) |
| `checkWhenNeeded` | boolean | false | Skip a wake with no need (`prompt` mode; `cases` mode always does) |
| `maxQuietMinutes` | 60–1440 | 60 | Longest time without a check; in `cases` mode, without a `survey` call (D2) |
| `standingReaskMinutes` | 15–720 | 60 | How often a lasting condition is put before the supervisor again (`prompt` mode) |
| `outageAfterMinutes` | 10–1440 | 30 | How long a part may be unknown before the owner is told |
| `supervisorCaller` * | `headless` \| `session` | `headless` | How the model is called in `cases` mode; `session` is refused until its conditions hold (§4.7) |
| `supervisorCallerAgent` * | text | empty | The agent tool a model call runs, by an id of the caller table; empty: no model call at all |
| `supervisorCallerModel` * | text | empty | Its model, in the form `src/launch.ts` accepts for a model id |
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
| `workerGoalAgents` * | text | empty | Agent tools whose new workers get a goal line (D19, step 7.2); only a tool that passed spike S6 can be named |
| `driverTurnEndNudge` * | boolean | false | The driver answers a session's turn-end hook with a step that is due (D20, step 7.3; a `driver*` setting, validated in `src/driver-settings.ts`) |
| `directChatDelivery` * | boolean | false | Code's own texts to a chat session go straight into the chat in place of mail (D22, step 7.4, §4.11); a model's text never does (D23) |

**Panel**, Supervisor tab, built as HTML strings by pure modules like the Driver tab:

- Clock card: the last 20 wakes with what each did, why and how long it took, including "quiet:
  nothing to judge", "partly unknown: could not read …" and, in shadow, "would have been quiet".
  The time of the last wake is shown apart from the time of the last change, so that a quiet day
  does not look like a clock that stopped.
- A Cases card: open cases with kind, subject, age, state, last decision and what the act did; the
  refusals of the last call; the notices, with the entries that wait for the owner's confirmation;
  answers recorded from a session's report, each with the proof it rests on, and questions a model
  settled, each marked as such (D8, D9); the standing defaults of each project, with a button to
  accept one that the owner has not accepted yet, bound to the sha256 of its text; what a `survey`
  reported missing; skipped mail.
- A mode switch with the shadow counts beside it (§8) and, when it is refused, the reason. The
  counts are advice: the setting can also be changed from the command line.
- A task box: the owner's text and, if the owner wants to name it, a target (a project, or one
  session). Without one a model picks from code's list (D16), and the panel shows whom the task
  went to and why.
- The caller: the program, its version, the model, the result of its containment test, and what a
  call sends (§4.7). For the `session` caller: that it has no containment test, and what that means.
- The Launch card: per agent tool, what the table of §4.10 holds for it, whether new workers get a
  goal line, and whether the turn-end hook is installed, trusted by the tool and switched on.

## 7. Phases

Each numbered step is one pull request with its tests, and leaves `main` working. Order within a
phase is the order given. A step that changes behaviour updates `GLOSSARY.md`, the module map and
the conventions of `AGENTS.md` in the same pull request, not later.

### Phase 0: groundwork, no change in what is sent

| Step | Change | Tests |
|---|---|---|
| 0.1 | A precheck that blocks dispatch returns `warning: true` with the reason. | `src/worker.test.ts` (where the notify-once logic lives): a missing backlog report notifies once. |
| 0.2 | The ledger and clock locks move to the Node lock, as a migration (below). | Two processes; a stale holder; an older version holding the old lock; an older clock that starts after the new one; a downgrade. |
| 0.3 | `supervisor-facts.ts` and its types, from reads that exist, each in a form that reports failure (defect 7). `driver.escalations()` returns rows, counts and driven projects as data, or unknown with its reason; `driverNote` is built from it, text unchanged. The driver's rows for sessions it only observes are not in it (D1). `driver.ownerOnly()` gives, for every worker session, the one bit of §4.2 and its reason. | Table tests per part: known, each kind of unknown, held, observed, a repository name two repositories share. A golden test that `driverNote` did not change. An unreadable decisions file is unknown, not empty. An observed session that waits for a merge is owner-only; one whose work is at the pull request and whose pull request was not read is unknown, and its case is raised without any text of a model's on offer; a session with no work item whose last message asks the owner something is owner-only, one whose prompt state was not read is unknown, and one that asks nothing is known not to be. |
| 0.4 | New reads: supervisor mail by handle, down to its cut-off, with the list of open mail; whether a session has a prompt open, per host (`readPermissionWaits` takes a host here; a terminal it did not look at stays unknown, and a chat is read by its status); open pull requests and trunk CI per pinned repository; `machine-load.ts`; the ticket index on a timer for the trackers read through Orca's CLI, with priority, position, blocked-by, "assigned to this account" and the time of each tracker's last good read; a list as long as its limit is read on, or marked incomplete. Spike S2 first. | Fakes in `src/fixtures/driver-fakes.ts` extended; a failed read is unknown; a full page is told, not taken as complete; no forge read for a project without a pin; a tracker that fails keeps its old age; an older mail that is still open is read again after a newer one was dealt with. |
| 0.5 | The hand-out record. The intent is written before the send or the launch: the item, the brief's hash and what else the hand-out text showed (the list a brief covers), the target, the host, the session the item concerns, and for a launch the worktree with the handles and ids of the sessions Orca lists there. The outcome is written after it: `sent` with the mail's id or the launched session's handle and id, `failed`, or `unknown` (§4.3). `OrcaCliError` keeps the operation id of a launch whose reply was lost, and such a launch is asked for again with `--retry-launch`, never as a new launch. A session that is in that worktree at the first complete listing after an unknown launch (a wake's, a pass's or a snapshot's, within an hour of the launch), or appears within ten minutes of it, is stored as a possible question session and listed in the panel with a release button: until the owner releases it, or 30 days after it was last listed, it is kept out of the choice of the supervisor and is one of the driver's protected sessions, through a role source of its own, removed by a release; from the intent of a launch until it is `sent` or `failed`, or until the window of an `unknown` one has closed, no new session of its worktree is picked as the supervisor or remembered in a role, and at every listing the catch runs before either. In `prompt` mode, and once more at the switch to `cases`, the record takes in the ledger's `sent` events that code did not write, since there the supervisor hands out urgent items itself. Each such entry is marked as taken from the ledger, which any session can write: a report against it waits for the owner's confirmation, and an item whose recipient cannot be told is marked so. In `cases` mode the ledger adds nothing to the record. The `unanswered-question` notice. | `src/worker.test.ts`: the record after a mail hand-out and after a launch; a launch that timed out with an operation id and started all the same is found again, and no second session is started; one that timed out with no id is `unknown`, starts nothing more, and the session it left behind does not stop the driver's pass, is not picked as the supervisor after the item is answered, and is an ordinary session once the owner releases it; a session found at the next wake, ten minutes after a worker that stopped, is caught, and one that appears more than ten minutes after that listing is not; a session that appears four minutes after a launch that timed out is not picked as the supervisor by a pass of the driver that lists it before any wake, and a supervisor session the owner starts after the window has closed is picked; a send whose record write failed is `unknown` and is not repeated; an item that is unknown for an hour is a notice; an item the supervisor handed out between two wakes is in the record at the next, marked as from the ledger, and a report against it waits for the owner; in `cases` mode a `sent` line that a session wrote adds nothing. |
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
- for one release, where `flock` exists, the worker holds the old locks beside the new ones, the way
  today's code holds them: the ledger's for each write, and the clock's for as long as the clock
  runs, through the holder process that `acquireClockLock` starts today. A probe is not enough:
  `probeClockLock` runs `flock … true`, which lets go at once, so an older clock that starts after
  the probe would run beside the new one. With the old lock held for the clock's lifetime, whoever
  comes second finds it taken, in either order. The clock runs only while it holds both. This keeps
  one POSIX-only program for one release, as the price of a migration that excludes older versions;
  on a platform without `flock` there can be no old holder;
- the Node lock waits with a time limit, as `withFlock` does (`acquireDriverLock` refuses at once),
  and the clock's lock is kept alive by a keeper for as long as the clock runs;
- an external clock script is given a small Node entry that takes the new lock, in the same pull
  request, and the release note says so;
- the old locks are dropped one release later, and defect 8 is closed then. Tests cover an old
  holder and a new one in both orders, an older clock that starts after the new one, and a
  downgrade.

### Phase 1: whether and when

| Step | Change | Tests |
|---|---|---|
| 1.1 | `decideWake` takes the need as its last step. With `checkWhenNeeded` on, a wake with no need is `skipped` with the reason `quiet`. `maxQuietMinutes` and a forced check override it. The counter never goes back (§4.8). | `src/wake.test.ts`: every order of busy, offline, open check, re-send, self-review due, compact pending and quiet; the warnings still come; a late lower number in `completed` is not taken. |
| 1.2 | A due batch of owner questions is handed out first at every wake, before the precheck and the presence decision. A question session is started only when the handle for its report is known (defect 11). The batch's slot is used up when no due item is left failed, and an item whose outcome is unknown is not handed out again by code (§4.3, defect 10). | `src/worker.test.ts`: quiet, busy, open-check and offline wakes with a due batch; recorded once; with no sender nothing is started, nothing is recorded as sent and the slot stays open; a launch whose reply was lost is never started a second time; a hand-out done twice writes one `block`. |
| 1.3 | The mail types (defect 12, §4.11): the built-in prompt names them in one line, as a reminder, and the wake log shows how many mails the supervisor sent since the last check and of which type, counted by code from the inbox. | The count from a fixture inbox; the size budget of the prompt still holds. |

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
| 3.2 | `model-call.ts` and `model-invocation.ts`: the headless caller as a job, its settings, its containment test, the flags of §4.10 that give a fixed shape and deny what would ask, and the panel's lines about it. Spike S3 first. No call is made while the caller settings are empty. | Fake process: time limit, empty output, output that is not JSON, a secret in the output, a worker replaced during a call, a changed version that fails the containment test. A real call is a manual step in the pull request, as for the review tool. |
| 3.3 | `supervisor-acts.ts`: the answer function with its second look, the brief writer, the envelope, the send path with its record and caps, the queue for outgoing mail, which the driver's sends use as well (a pull request of its own, built here unless step 7.3 or 7.4 came first), the journal; the provenance fields of a ledger event; `findPriorAnswers` widened (§5.2); the driver's guard readers take a host, so that the supervisor side can read them for one session. In shadow, with `supervisorShadowCalls` on: `supervisorMode` stays `prompt`, a call runs beside the check at most once an hour, every act is `would`, and shadow memory is a file of its own so that it marks nothing as dealt with. | Guard tables for `message` and `reply`; the caps; a driver send and a supervisor send to one session through the queue, in both orders; an owner's action that waits for neither; intent, second look, outcome; a crash at each step of the order of work, the loss of a call's output among them; an answer with two operations, cut off between them; a brief written beside existing ones and read back through the hand-out. |
| 3.4 | The owner's task store and the task box, with a target the owner may name; the `task-target` case for a task without one (D16); and the `owner` kind of the assignment function for one target, a session that exists: reservation, second look, delivery through the send path, outcome. Nothing is delivered before step 3.8 switches `cases` mode on. The briefing card's Send gets the same optional target, and `briefing.sendTask` takes it. In `cases` mode `briefing.sendTask` needs no supervisor handle (today it refuses without one) and writes to the store, with the same hash check, the same claim before use, the same count and the same statement of who wrote the text (the store keeps whether the owner typed it in the task box or the briefing agent wrote it, and a briefing agent's task is always mail); the claim holds the approved text and the target, so that an undelivered task survives a switch of modes. | A task is stored once and claimed once; text with invisible characters is refused as today; a record without a matching stored hash is ignored; the `owner` kind passes its own test once and is refused for each guard; a task for a session that waits for the owner goes back to the owner. Delivery, and a task carried across a switch, are tested in step 3.8. |
| 3.5 | The guidance text with its own check and approval; `checks.json`. | Approval bound to the bytes shown; too long is refused on every route; a text without placeholders is accepted as guidance and still refused as a prompt. |
| 3.6 | Answer reports: the reference in square brackets in the hand-out texts, the cutting into entries, the hold wording and the long entry that wait for the owner, the `owner-answer` case, a model's `hold` as a proposal, the answer function's explicit `answer` and `hold` to which the wording rule is not applied, the notices for unmatched reports and unanswered questions. | A report of eight entries over several calls; two entries whose answers a model would swap; `Q-1` and `Q-10` in one report; one bare id in two projects; a line that starts with a list mark; an id in the middle of a line; an entry that names a second item (`For [app/Q-2] …` under `[app/Q-1]`) is recorded for neither; "keep this on hold" and "no need to keep this on hold" both wait for the owner, and no model sees them; the owner's click that records "no need to keep this on hold" as the answer writes an `answer` event, and the item is no longer handed out; a model's `hold` writes nothing to the ledger, keeps the entry's text, and can be discarded; a confirmation whose text changed since it was shown is refused; an entry that waits for the owner is a notice; an entry of more than 4,000 characters is shown to no model and waits for the owner; an entry that found no room beside the two oldest cases goes first in the next call; a sender that matches no hand-out; a report to an old supervisor handle. |
| 3.7 | The mailbox, in the form spike S1 gives: the plain terminal, or the agent session in its own folder with the checked settings file. Its handle joins the driver's protected sessions in this step, before `cases` mode can run, and Mentat's own folders (the mailbox's here, the thinking folder in step 3.10) are left out of coverage, of the cases and of the target picker, by their real path. | The hash check; a changed settings file stops the mode; a question session in the supervisor home can still mail its report; the mailbox is never a case, never nudged and never offered as a target or a project. |
| 3.8 | `cases` mode: `decideCasesWake`; the wake starts model calls instead of mailing a check; the acts of §4.6 run except new workers, the delivery of an owner's task to a session that exists among them; Mentat's record of answers; the acceptance of a standing default in the panel; the `answer-relay`, `waiting-for-owner` and objection notices; the session a brief concerns as a source of the driver's hold, with one match by host and session id for a chat in every reader of blocked agents (the gap reader, the snapshot's count `unlinkedBlockedAgents`, the writing and reconciling of the `.mentat` file, and from that file the reader of an agent's last message, the editor's target and the send of the editor's submit), so that a blocked chat with a brief counts once and an answer given to it in the editor reaches it; the list a brief covers and its release by the owner's click; the record of the last completed switch, from which a start takes the mode in force; the conditions of the mode looked at again at every start and before every call, which change no setting when they fail; the switch procedure in both directions, hung on `takeUpSettings`. The setting is refused until this step, the caller and the mailbox are in place. `AGENTS.md` is reworded where it says the supervisor hands out urgent items and where `askDelegationLine` is "in every check". | The scenario tests below. |
| 3.9 | Panel: Cases card, mode switch with shadow counts, the entries that wait for confirmation. | `panel/*.test.js` for the HTML builders. |
| 3.10 | The `session` caller (D3: both callers are built, the headless one first): the thinking sessions that Mentat launches and records, one for each project and one for calls across projects, in a folder of their own; the MCP server registered for that folder; their handles added to the driver's protected sessions (the mailbox's is there from step 3.7); requests that leave out the ends of sessions' last messages; the answer file, removed once read; and the checks that run when the caller is chosen (§4.7). | As for `src/pr-review-mcp.test.ts`; a second use of a nonce is refused; a request holds no end of a session's last message; the answer file is gone after the wake that read it, and every answer file is gone after a start; a thinking session is never the sender, never picked as the supervisor and never nudged; a request for one project never goes to another's session; one request at a time, and none while it is in a turn; an agent tool without a folder registration is refused; choosing `session` in `cases` mode with no mailbox is refused, and the setting goes back to the caller in force; a caller found changed at a start while the mailbox is being replaced is checked by its own checks only and is not written back for the mailbox; in `prompt` mode the choice is stored and checked at the switch; a switch to `prompt` mode retires them. |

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
- a session that has just become ready to merge, in a project the driver only observes, mails "can I
  merge now": no model text goes to it, the question reaches the owner through a question session,
  and the owner's answer reaches the session in the owner's words, by code where the words are shown
  to be the owner's and after the owner's click where they are not;
- two mails arrive, the newer one is dealt with and the older one's model call fails: the older one
  is read again and its answer is recorded;
- a switch to `cases` mode with an answer report in the inbox that nobody recorded: it is taken in;
- the launch of a question session whose reply is lost: one session, and the owner is asked before a
  second;
- `settles` is switched off while a draft has a candidate: the draft is handed out with the
  candidate beside it;
- `supervisorMode` is changed in Orca's settings screen while a supervisor session is connected: the
  mode in force stays `prompt` and the owner is told;
- the owner types in the mailbox session for an hour: hand-outs, calls and acts go on;
- one paired host is down: everything else goes on;
- a crash at each step between the answers and the outcome of an act; a job that ends while a wake
  begins;
- an operation in the pending file that the store does not name, or whose content is not what was
  planned, is not run; an answer whose line reached the ledger before a crash is completed in
  Mentat's record and not refused, and so is one the owner entered in the panel, at the next start;
  one whose line never reached the ledger is written then, after a new second look; a settlement cut
  off before its line, with the same answer entered by the owner in the panel meanwhile, is kept as
  overtaken and adds nothing to the owner's answer; a hold confirmed before a crash is not appended
  a second time; an `ask-owner` on a mail whose brief is refused leaves its case `open` once and its
  reply `cancelled`; the record of a settlement whose notice was `dropped` or `expired` is
  `cancelled` and its id leaves the store; a send found `started`
  whose reservation is older than a day is `unknown`, and so is one found while `sends.json` cannot
  be read;
- a notice of a settlement that went to another session, or whose text is not what code builds
  again, is no delivery: the question goes to the owner; a settlement whose record is refused after
  its notice arrived tells the session in a fixed line that it did not hold; a question whose id has
  the shape of a
  ticket's gets no candidate, no notice and no settlement;
- a session without a work item waits for the owner in a project the driver acts in: it is a line
  of the `waiting-for-owner` notice and the owner is told once that day; one the driver only
  observes is a line and is not counted; one that came to wait while its project was observed stays
  a line when the driver begins to act there, and is counted from then on;
- the list of open mail is full: other mail gives way as a notice, nothing that waits for the
  owner's click is put out, and intake goes on; a report that does not fit, one of more than 64 KB
  and one from a sender that matches no hand-out among them, has the outcome `overflow`, its open
  items are marked, the owner is told once for an item, and the items stay open; with 200 reports
  that wait for the owner's click in the list, the next hundred leave one mark for an item and the
  cut-off moves; a second report of one sender about one item, which is no answer, does not put out
  the first, which is one;
- the caller is changed in `cases` mode and the worker starts again: the caller chosen last is in
  force;
- with a store that sessions can write, a task read back after a restart is listed and not
  delivered, and a draft goes out only from the owner's click on its text; a reply found `started`
  there with its place reserved is `unknown` and is not sent a second time;
- a switch of modes in both directions with a check open, with a pending answer, and with an old
  session that writes `completed` late;
- a flood of mail from one session does not keep an older escalation out of the request;
- 60 wakes in `cases` mode: no self-review, no `/compact`, no stall;
- the owner sends a task without a target: a candidate is picked and the task is delivered once;
  with `no-fit`, with no candidate, or with `task-target` switched off, it goes back to the owner;
  the candidate list holds no text from a session, a forge or a tracker;
- a property over random histories: no open case stays both unasked and unreported for longer than
  a set time, and every state of a case can be left.

### Phase 4: rules that leave the prompt

In the order given; each needs phase 3.

| Step | Change | Tests |
|---|---|---|
| 4.1 | The assignment function's kinds `ticket`, `branch` and `trunk`, and a new worker for every kind, in shadow (`would`), with `supervisorStartProjects` and the record of assignments. The `owner` kind for a session that exists stays live, as it is since step 3.8. | Each kind passes its own test once and is refused for each guard; never two assignments of one subject, also after a crash; the ticket is read again from the tracker; a ticket reassigned during the model call is not given out. |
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

### Phase 7: what the agent tools and Orca offer beyond mail

Step 7.1 needs nothing before it. Step 7.2 needs step 4.9. Step 7.3 needs the driver, the queue for
outgoing mail and spike S6; step 7.4 needs that queue and spike S7. Neither waits for `cases` mode:
the queue is built by whichever of steps 3.3, 7.3 and 7.4 comes first, as a pull request of its own.

| Step | Change | Tests |
|---|---|---|
| 7.1 | `src/agent-harness.ts`, pure: the table of §4.10 as data, keyed by the ids of `AGENT_PLUGIN_AGENTS`, each entry with the version it was read for. A tool or a feature that is not in it is not used. The Launch card shows, per agent tool, what the table holds and what is switched on. | The table's ids are those of the agent list; a tool that is not in it gets no goal line and no hook answer. |
| 7.2 | The goal line (D19): `goalLine(work, tool)` with its fixed template, the setting `workerGoalAgents`, and its use where the assignment function launches a new worker. Spike S6 first; a tool that did not pass cannot be named. With it, the rule for a session that was given a goal line and works without its tip or tree changing (§4.10). | Golden text per tool; never the merge, and never a criterion that is the owner's; a text over 4,000 characters is cut at a criterion, not inside one; a question session, the mailbox, a thinking session and the briefing agent get none; a tool that is not named gets none; a session with a goal line that is working for `noProgressHours` on an unchanged tip is a notice. |
| 7.3 | The turn-end hook (D20): the script in the agent plugin for each tool that passed S6, the hook's command generated into the copy with the path of the switch file, the handler `driver.turnEnded`, the result `handed` with its own hourly cap, the record's mark of a whole history and the step an `interrupted` nudge named, the setting `driverTurnEndNudge` (off by default), and the reworded sentence in `AGENTS.md`. Mentat's own starts of an agent tool stop passing Orca's session variables on. The agent-plugin installer installs the hook with the plugin and runs no new kind of command for it. | The handler answers only the command line; observed, held, owner-only and asked-owner sessions get no step, and neither does one whose last message is cut; no merge step while `driverNudgeMerge` is off; the forge is read again, and a slow read gives no step; a step already asked for on these facts is not handed over; the same step on the same facts is handed over once, also with no pass in between and when the listed row changed; a session Orca lists as working gets no step; a step with an earlier mailed nudge on the same facts is not handed over, also after `renudge-time`; the exit routine is never handed over; one session gets at most `driverMaxNudgesPerDay` answers in a day and never more than eight, and the mail's daily count is untouched; a session whose record lacks the mark of a whole history gets no step: one written before this step with a nudge or work in it (a fixture of today's form), one that has dropped a nudge, and one whose work came from another session, also out of past work; a nudge without a `progressKey` stops the hand-over, and so does a step that an `interrupted` nudge named; a pass and a hook answer through the queue, in both orders; a `handed` answer holds no mail back and is never counted as a nudge, whatever the session does next; calls in another session's name do not use up the mail's cap and block no session; a nested agent process gets no step; with the switch off the script ends before any call; the tree's hash is the same with the switch on and off. |
| 7.4 | Code's texts straight into a chat (D22, D23, §4.11): the route in the send path and in the driver's send, the direct form of a nudge, the fixed first line with the send's own id, the record of each send before it goes, the outcome from the command's answer, the first line and the launch prompt known to the driver's conversation readers and to the proof of D8, the setting `directChatDelivery` (off by default), and the reworded sentence in `AGENTS.md`. Spike S7 first. | The direct route only for a chat, and only while `driverDriveChats` is on, while a reply to a chat is still mailed with it off; never `--now`; a model's text, a briefing agent's task, a relay and the notice of a settlement take the mail route whatever the setting; the direct form of every nudge holds no name and no text from a session, a repository or a forge (the push nudge goes as mail, also where the branch tracks one of another name), and a nudge with a gate's log goes as mail; an entry with the first line is never the owner's turn, with or without a record: it is no proof for D8, it answers no question and no offer, it ends the window of the last four messages; before the agent's last message it does not break the proof of that message, and after it it is a newer message, as today; a launch prompt is no proof either; a command that does not answer is `unknown` and is not repeated, and its id found in the conversation makes it `sent`; no send waits for a turn to end; the send path and the driver never call `orca terminal send`. |

### Spikes

Short experiments whose result decides a later step. Each ends with a paragraph in this file. S1 to
S3 and S5 are done in phase 0, S4 before step 5.1, S6 before steps 7.2 and 7.3, S7 before step 7.4.

| Spike | Question | If yes | If no |
|---|---|---|---|
| S1 | Can the worker send mail that sessions can answer without an agent session behind the supervisor's handle (a plain terminal as the mailbox, or no `--from`)? Does mail to an agent session start a turn in it? | No supervisor session is needed in `cases` mode | The mailbox is an agent session under the conditions of §4.7, and `cases` mode is refused where they cannot be shown |
| S2 | Can one session send mail with another session's handle as `--from`? Can the inbox be read newest first, or by a filter? What sets `handled` and `questionStatus`? Can a session on a paired host mail the supervisor's handle, and with which option? Can code see in a session's own record that the owner answered there after the hand-out (the result of a question tool, or a turn the owner typed), and tell that from mail Mentat sent, and from an entry that another session put there with `orca agent send` or `orca terminal send`? Can such a command answer a session's question tool? Can a mail that Mentat sent be found again in the recipient's inbox, or for a chat in its conversation, with its text unchanged? Does a launch take an operation id that the caller chooses, and what does the error of a lost launch hold? Can the inbox be read past one page? | The owner's turn is the proof decision D8 asks for | If `from` can be forged, no answer report is recorded by code: every entry waits for the owner's confirmation (D8), and a reply goes only to a sender Mentat can match otherwise. A typed entry and a question tool's result are judged apart, and chats apart from terminals: each is proof only where no command can put it there. Without proof a report waits for the owner's click; code never records on a session's word. |
| S3 | Does each agent tool return one JSON document reliably from a call with no tool at all, with a planted file, hook and environment variable out of reach? | It is accepted as a caller | It is refused as a caller, with the reason shown |
| S4 | Does `agent.launch.before` fire for a launch the worker starts through the CLI; can the worker see afterwards that the session was narrowed; what does a hook fault do? | 5.1 as written | The narrowing stays in the profile and the headless call only |
| S5 | Two questions. Can a session of the same user write the plugin's store? Can its command line call a panel handler of an installed plugin as the panel would? | Store writable: no stored record carries the owner's authority by itself, and every act that would rest on one waits for the owner's click (§6). Handler callable: no step changes, and §6 and §9 say what a click then proves and what it does not | The store is the protected place §6 takes it for |
| S6 | For each agent tool: does a launch prompt that begins with the goal command set a goal, how is that goal bounded, and what does Orca report of a session that is in goal turns? Does the tool run a `Stop` hook that Mentat's agent plugin carries, after what trust step, within what time limit, and what does the hook's input hold (the session's folder, its last message, an id Orca knows)? Can the hook's process reach the worker through Orca's CLI inside that limit, and do the driver's second-look reads fit in it? What does Orca list for a session (its state, its last message) while its hook runs: is it already idle, with the ended turn's last message? If not, that tool gets no hook (§4.10). Does the hook's input tell a top-level session from a nested or headless run, and does it hold an id that can be checked against Orca's record of the session? Does the tool end a goal at a limit the owner set in the tool? | Steps 7.2 and 7.3 for that tool | That tool gets no goal line, or no hook, and the panel says why |
| S7 | What does `orca agent send` answer, and when: on acceptance, or only when the turn ends? How does a message put into a chat show in `orca agent read`, and does its first line come back unchanged? What does the command answer for a chat that is busy, held or closed? Does a chat on a paired host take it? | Step 7.4 | No direct route: code's texts stay mail. The same if the command answers only when the turn ends |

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
7. **What the agent tools and Orca offer beyond mail** (phase 7), each behind its own switch and
   each after its spike: the turn-end hook in one project the driver acts in, the direct route for
   chats in one such project, then the goal line for one agent tool.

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
| The model swaps two answers, or takes "keep on hold" for an answer | It cannot swap: an entry belongs to one item by code, and an entry that names a second item is recorded for neither. An entry with the panel's hold wording is not shown to a model and waits for the owner's click, and so does an entry too long to show whole. A model's `hold` records nothing: it is a proposal for the owner. A hold in other words that the model takes for an answer is still recorded as an answer; the panel marks answers recorded from a report, and the owner asks again under a new id. That last risk exists today, with no mark. |
| An owner's answer comes by a path Mentat has no record of | It is never dropped: an unmatched report is a notice for the owner to confirm, and a question with no outcome after `unansweredQuestionDays` is a notice too |
| A session reports an answer the owner never gave, because text in a repository told it to or because it decided for itself | Today the supervisor model records whatever a session reports. Under this plan the report must come from the session the item went to, for an unchanged brief, and it is marked in the panel. Code also asks for proof from the session's own record that the owner answered there (spike S2, decision D8), and a report without it waits for the owner's click: code never records one on a session's word. What is left is an answer proved by the owner's presence alone, whose words may be the session's: it is marked as such, is not relayed and settles nothing (§4.6). |
| Text from outside (a pull request title, a ticket, a CI log, another session's mail) tells the model what to write | The model may repeat it. What limits the harm: the model never picks the recipient or the act; one call holds one project; its text goes out inside the envelope, which says the owner has not seen it and that it approves nothing reserved; evidence is labelled with its origin; a session in an owner-only state gets no model text at all; the caps bound how often. What remains: a recipient that obeys quoted text in spite of all that, within its own project. The guard then is what that recipient may do, as with today's supervisor mail. |
| A session asks the supervisor for permission | The frame says such a mail is never answered with a reply. Code enforces the cases it can see as data (owner-only states). A model that misreads a plain request as an ordinary question can still write a reply; the envelope says it grants nothing. |
| Someone who can assign a ticket to the owner's account supplies work for a worker | New workers start only in `supervisorStartProjects`. The text is built by code and quotes the ticket's title as data; the model's task text is a quoted block under it. The worker runs with the rights any worker has. Who may assign tickets in a tracker is outside Mentat. |
| A worker points `origin` at a fork | Pull request and CI facts are read only for a project whose rules name its repository |
| A session answers every message it gets | Caps per recipient, per thread and for the supervisor side as a whole, whatever the `changeKey` |
| One session floods the mailbox | At most 3 of its cases per request; two places kept for the oldest cases; answer reports first; caps on model calls per hour and day |
| Driver and supervisor both write to a session | A `message` is held while the driver has a step due for that session; both send through the one queue for outgoing mail (§4.6) |
| A crash anywhere between a call's output and an act's outcome | Output that was not yet written into the pending file is lost with the worker: the check is closed as failed, its cases are open again, and nothing of it was carried out. From that write on the pending file holds everything. An act that was started and has no outcome is done again if it is a local write; a send whose place was not yet reserved had not gone out and is planned again; one whose place was reserved is `unknown`, counted as sent and not repeated (§4.6). |
| An agent reads the supervisor's mail and acts beside code | `cases` mode is refused unless the mailbox is no agent, or an agent Mentat can show to be narrow (§4.7). With the `session` caller a thinking session with tools exists by the owner's choice (D3): it gets no mail but requests, and what it may do is its profile's to limit, not this plan's. |
| Two workers of the plugin, or a job that ends during a wake | One clock per state folder; only a wake runs acts; an act is claimed before it runs; output of another generation is thrown away |
| A hand-out whose outcome is not known | Code does not hand the item out again. A lost launch is asked for with Orca's own retry; after an hour the owner is told and decides (§4.3). |
| An older mail is still open when a newer one is dealt with | The inbox is read down to the cut-off, and a mail that is still open is kept in the list of open mail, with the text of its open entries, until it has an outcome (§4.1) |
| A setting is changed in Orca's settings screen, past the panel and the command line | The mode and the caller in force are Mentat's own values and change only through the checks that hang on `takeUpSettings`; a starred setting's change is told by comparing it with the value last seen (§4.8) |
| A goal keeps a worker turning without progress | The goal line never asks for the merge. A tool is named only when it ends a goal at a limit the owner set in the tool (S6), and a session with a goal line that works for `noProgressHours` on an unchanged tip and tree is a notice (step 7.2). The bound in the goal's text is advice and is not relied on. |
| The turn-end hook fails, is slow, or is not trusted by its tool | The session stops as it does today, and the next pass mails the nudge |
| A session calls the turn-end handler in the name of another session | Any process of the same user can call it. It gets a step only when Orca lists that session as idle and every rule of a nudge holds, and the same step on the same facts only once. It learns a fixed nudge text built from facts the same user can read anyway. The answer counts against the hook's own hourly cap and never against the mail's, never makes a session `blocked` and never holds a mail back. The worst case is that the real hook of that turn gets "no step" and the next pass mails, which is today's behaviour. Nothing is sent to the other session. |
| An agent process started inside a session ends a turn | The hook answers only for the tool's top-level session, and Mentat's own starts of an agent tool do not pass Orca's session variables on (§4.10) |
| A message of Mentat's in a chat is taken for the owner's turn | Its first line says whose it is, and every reader of a conversation knows that line: an entry that begins with it is never the owner's, with or without Mentat's record of the send. It is no proof for decision D8 and no answer to a session's question (§4.11). Only code's texts and the owner's words go that way (D23). |
| A session puts an entry into another session with `orca agent send` or `orca terminal send`, to pass for the owner | Spike S2 asks whether such an entry can be told from one the owner typed. If it cannot, no entry is proof of the owner's presence, and a report waits for the owner's click (§4.11). |
| A session edits `checks.json` to change the mode or the caller | The file is for display. The mode in force comes from Mentat's own record of the last switch that ran to its end, and the conditions of the mode are looked at again at every start and before every call (§4.8). |
| A question session reports words the owner did not say | They are recorded only with the proof of D8. They are relayed to another session, or used to settle a question, only when the words themselves are shown to be the owner's; otherwise both wait for the owner's click on the exact text (§4.6). |

**A session that writes Mentat's files or changes its settings.** Sessions run as the owner's user,
can write the state folder and can call `mentat.setSetting`. This is true today; what it could do
under this plan:

| What is changed | What that could do | What limits it |
|---|---|---|
| `cases.json` | Hide a case (mark it resting or exhausted); lift a per-case count | Every value is clamped when read (a rest beyond 24 hours counts as over); the send caps are not in this file; `maxQuietMinutes` sets off a `survey` |
| `snapshot.json` | Hide "what changed" | The standing conditions and `maxQuietMinutes` |
| `pending.json` | Make Mentat send something | A pending act can only be one of the table; its recipient, guards and text are checked again at the second look; the caps are counted elsewhere. A forged send gives a session nothing it cannot do itself with `orca orchestration send`. A forged outcome of a send settles nothing: the delivery of a settlement's notice is read again from Orca before the record is written (§4.6). A forged start still needs the project in `supervisorStartProjects` and a subject that the tracker or the forge confirms. |
| `results/`, `journal.jsonl` | Mislead the panel and the self-review | No act is ever taken from a stored answer |
| The ledger, `decisions/*.json` | Forge a brief or an answer | Agents write these files today. A `sent` line adds nothing to the hand-out record in `cases` mode, and one taken in before the switch is marked as from the ledger, so that a report against it waits for the owner (step 0.5). In `cases` mode a draft is handed out only when Mentat recorded its hash or the owner adopted it; an answer is a candidate for a settlement only when Mentat's own record of answers has it, and a standing default only when the owner accepted its text in the panel. |
| The plugin's store | Forge a hand-out record, an assignment, an owner task, the hash of a brief | Whether a session of the same user can write that store is spike S5. If it can, a hash kept beside a task in the same store proves nothing against a writer of both, and the same holds for every record there. So in that case no act rests on a stored record: a draft is handed out only by the owner's click on its text, a task is sent only on a click that showed its text, and settlements, answers from reports and relays wait for the owner's click (§6). |
| A panel handler | Make an act look like the owner's click | A process with the owner's rights that can reach a handler can pass the right hash; the plugin's owner actions rest on the same today (§6, "What a click proves"). The owner actions this plan adds rest on the click as the existing ones do. Two of them, confirming a reported entry and accepting a standing default, put a text into a record that sessions cannot write where S5 finds the store protected, and code may then relay that text or settle with it. A process that forges such a click forges the owner's decision, as one that forges a prompt approval does today. The plan states that risk and does not remove it. |
| Settings | Switch `supervisorMode`, add a project to `supervisorStartProjects`, raise `loadLimitPercent`, name another caller, switch the goal line or the turn-end hook on | Each such change is a notice to the owner with the old and the new value, by whatever route it was made. `owner-answer` and `survey` cannot be switched off. A headless caller must pass the containment test; the `session` caller has none, and the notice says so. The mode in force changes only through the switch procedure, which refuses it without its parts. |

**Where a model's word now sets something off that it did not before, or does by another route.**
Each is a decision in §10 with its own switch or cap: answers recorded from a session's report
(D8), a question closed as settled (D9), an urgent hand-out (D10), work given to a worker (D4), and
the choice of who gets a task the owner sent without a target (D16). For the last one the pick is
one of code's candidates, the delivery passes the same guards, and the owner can name the target
and take the model out of it.

The features of phase 7 set nothing off on a model's word. A goal line (D19) is text that code built
from the criteria, and what the agent tool makes of it moves no state. A turn-end answer (D20) is
the driver's own decision.

## 10. Decisions

The owner answered D1 to D18 on 2026-12-29, D19 to D21 and the follow-up to D9 later the same day,
after the third review, and D22 and D23 after the fourth. Where an answer differs from what the plan
had recommended, the row says so and the plan was changed to match.

| | Decision | Answer | What follows |
|---|---|---|---|
| D1 | Worker sessions in projects the driver only observes | Their plain facts (Orca's lists, pull request state, tree state) are shown to the model, and the `idle-session` case exists with `message` allowed. Nothing of the driver's verdict is shown. Sessions of a repository whose name two repositories share stay out. | Step 2.1 rewords the sentence in `AGENTS.md` to "the driver's judgement of it is not in the supervisor's check". The kind is switched off once every project is driven. |
| D2 | Default of `maxQuietMinutes` | 60. The plan had recommended 240. | In `cases` mode a quiet hour ends with a `survey` call, so a quiet day still makes at least 24 calls. The shadow counts of §8 show what a longer time would save, and the setting can be raised. |
| D3 | Where the model thinks in `cases` mode | Both callers are built: the headless one first, the session caller as step 3.10 | `supervisorCaller` defaults to `headless`. The session caller thinks in a session of its own that Mentat launches. It is not the mailbox, it gets no mail but requests, and it has no containment test; the panel says so where it is chosen (§4.7). |
| D4 | May code start workers? | Yes, in the projects of `supervisorStartProjects` (empty by default), after shadow | Step 4.9. |
| D5 | Stacks in the driver | The driver waits for the parent, behind `driverStacks` (off by default) | Step 4.4. Closes open decision 6 of `docs/session-driver.md`. |
| D6 | The launch hook of step 5.1 | Built once S4 shows that it works; a fault in the hook lets the launch pass | The check after the launch is the guard. The owner approves the plugin again when the hook is added. |
| D7 | The built-in prompt after phase 6 | Keeps its rules | Step 6.1 removes only the reading list and the texts the facts block replaces. |
| D8 | Who records an answer that a session reports | Code: for an entry it cut out itself, from the session the item went to, for an unchanged brief, judged a real answer by a model, and with proof from the session's own record that the owner answered there after the hand-out. An entry without the proof waits for the owner's click. | If S2 shows that a sender can be forged, every entry waits for the owner's click. The proof is taken per entry where the session's record allows it. An entry in the panel's hold wording waits for the owner, and a model's `hold` is a proposal that records nothing. A typed entry and a question tool's result are judged apart, and chats apart from terminals: each is proof only where S2 shows that no command can put it there, and a typed entry proves the owner's presence, not the owner's words. Where S2 shows that for none of them, no entry has the proof and every report waits for the owner's click. An answer proved by presence is not relayed to another session and settles nothing (§4.2, §4.6). |
| D9 | A model judges that an earlier answer or a standing default settles a new question | Code records it as settled within the limits of §4.6 and tells the session, which can object. Follow-up after the third review: a standing default settles only once the owner has accepted its exact text in the panel. | Step 3.8. An earlier answer is a candidate only when Mentat's own record of answers has it. If spike S5 shows that a session can write that record, every settlement waits for the owner's click. A settlement is recorded only when the session that raised the question is known to have got the mail that lets it object. |
| D10 | Urgent questions | Code hands out on the model's stated reason, one of the four, with every hold kept, at most 3 a day | Step 3.8 rewords `AGENTS.md` where it says the supervisor hands out urgent items itself. |
| D11 | Replies to a session in an observed project that wrote first | Allowed | The reply guards and caps of §4.6. |
| D12 | The supervisor side's send cap | Its own: 8 an hour, counted apart from the driver's 12 | §4.6. |
| D13 | Merges | They stay with the working session, under the owner's merge rules, or with the owner. `cases` mode has no merge act. | `driverNudgeMerge` stays the owner's switch for asking a session to merge. |
| D14 | The sentences on removing worktrees and branches | They leave the built-in prompt | Step 4.8. |
| D15 | The ticket index on a timer | On, every 60 minutes | Steps 0.4 and 0.9. |
| D16 | The target of a task for the supervisor | A model picks it from a list that code offers. The plan had recommended that the owner picks. | The `task-target` case of §4.2: the candidates are code's, the answer is one of them or `no-fit`, and delivery goes through the assignment function. The owner may still name the target, and then no model is asked. A model makes this choice today; the owner chose to leave it with a model, inside a closed list. |
| D17 | The broad `orca` rule of the `prompt`-mode profile (defect 9) | Left as it is. The plan had recommended narrowing it. | Defect 9 stays a known gap of `prompt` mode. The mailbox of `cases` mode does not rest on that profile (§4.7). |
| D18 | What a headless call sends | Accepted, with the list shown in the panel before the first call | §4.7. |
| D19 | A goal line for workers that Mentat starts | Per agent tool, after a spike, off by default | `workerGoalAgents`, step 7.2, spike S6. |
| D20 | A turn-end hook as a third outward act of the driver | Planned as a step now, behind a switch that is off by default. The plan had recommended deciding after the spike. | `driverTurnEndNudge`, step 7.3, built after spike S6. `AGENTS.md` is reworded where it says the driver has two outward acts. The hook hands over only a step that was not asked for yet, takes its turn in the queue for outgoing mail and has a cap of its own. Its answer is never counted as a nudge, and a tool whose hook runs while Orca still lists the session as working gets none (§4.10). |
| D21 | Who sets the approval mode of a session | The owner's own setup of each agent tool and of the sandbox it runs in. Mentat sets none. | No step. §4.10 says what Mentat never passes or writes. |
| D22 | How text reaches a session, since sessions often set the supervisor's mail aside | Mail that asks for something goes out with a type that says so, never as `status`. For chat sessions code may put its text straight into the chat, marked and recorded as Mentat's, behind a switch that is off by default. No path of this plan types into a terminal; the `/compact` that `prompt` mode sends today stays as it is. | §4.11, defect 12, steps 1.3 and 7.4, spike S7, `directChatDelivery`. |
| D23 | Which text may go straight into a chat | Code's fixed texts and the owner's own words. A model's message stays mail. | §4.11. The first uses are the driver's nudge, in a direct form that carries no name and no text from outside Mentat, and a task the owner typed. A relay, the notice of a settlement and a task the briefing agent wrote stay mail: what they carry, the owner chose or sent and did not write. |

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
- Setting an agent tool's approval mode or sandbox, or writing its configuration (D21).
- Any new use of typing into a terminal session's input (`orca terminal send`; the `/compact` of
  `prompt` mode stays as it is), and steering a turn that is running (`orca agent send --now`)
  (D22).
- `codex queue`, `turn/steer` and the app server as a second route for messages; a hook that answers
  a permission request by code; a goal set in a session that is already running (§4.10).
- A long-lived headless process (stream-json input) as a third kind of caller. It would keep a
  model's context across calls; nothing here needs that.

## 12. How this was checked

- The tables in §2 and §5 were read from the files named, at `8872efa`. No code was changed. For the
  fourth draft the branch was brought up to `main` at `f91d02d`, where two changes touch this plan:
  the driver judges a session by the agent's last four messages, and a command-line request retires
  finished worktrees. §4.1, §4.10 and §5.1 say what follows from them; every file and name the plan
  cites as existing was looked up again in that tree.
- Read, not run: that the shipped profile leaves the built-in prompt without a direct way to write
  the counter (defect 2). Not looked into: whether a redirect after an allowed command, or one of
  the allowed tools, could write a file.
- From the help text of the tools, not tried: `inbox --pending-questions`, the `handled` flag, the
  mail types, `--json-schema`, `--output-schema`, `--permission-prompts`,
  `orca agent launch --retry-launch`, and that `agent.launch.before` fires for launches from the
  CLI. That a hook can be set to deny on a fault was read from the plugin test typings. That a deny
  rule outranks an allow rule from another settings file is Claude Code's documented behaviour and
  was not tried here. Spikes S1 to S4 try them.
- §4.10 was read from the help text of Codex 0.180.0, Claude Code 2.1.358 and Antigravity 1.6.5 and
  from the three vendors' documentation, and for Codex's goals also from its public source at the
  tag of that version. No goal was set and no hook was run. Spike S6 tries them.
- The three routes of §4.11 were read from Orca's help text and its bundled guide. The numbers of
  defect 12 were counted from the newest 2,000 mails of one installation, by type, sender and
  whether each was read. `orca agent send` was not run; spike S7 tries it.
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
- a source written as a label would have been shown to the owner as a missing file: §4.5;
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

**Review, round 3.** The same three models read only what had changed since the second draft,
against the repository. They reported 45 findings, many of them shared, and each was checked against
the code before it was taken up. The ones that changed the design:

- reading the inbox down to the first known mail lost an older report that was still open, and the
  switch to `cases` mode set aside an answer the supervisor had never recorded: the cut-off, the
  list of open mail and the exception at the switch;
- an id alone does not name an item across projects, `Q-1` is the start of `Q-10`, and a report line
  with a list mark opened no entry: the reference in square brackets and the rules of the cutter;
- a long entry could hide "keep this on hold" from the model: code reads the panel's hold wording
  itself, and an entry seen only in part waits for the owner;
- one function with one set of conditions refused the owner's own answer after a hold: conditions
  per source;
- provenance written into the ledger proves nothing, and a standing default can be written by any
  agent: Mentat's own record of answers, and defaults the owner accepted;
- a session that had just become ready to merge, or that the driver only observes, could still get a
  model's "yes": owner-only from the first wake, carried by a part of its own, with unknown counted
  as owner-only;
- the list a model added to an answer was shown in the panel only: it is in the hand-out text and
  under its hash;
- a hand-out whose outcome was not known was handed out again: three outcomes, and Orca's own retry
  for a lost launch;
- probing the old clock lock left a gap for an older clock that starts later: the old lock is held
  for the clock's lifetime during the migration;
- the session caller could not meet the conditions of the mode it was built for: a thinking session
  of its own, apart from the mailbox;
- an owner's task had no way to be delivered before phase 4: the `owner` kind is built in step 3.4;
- a kind that was switched off could strand a draft or a task: both fall back to the owner;
- there was no queue for the supervisor's sends to join: one is built, for sends only;
- a setting changed in Orca's settings screen went round the switch procedure: the mode in force is
  Mentat's own value, changed from `takeUpSettings`;
- a claimed act could be left with no intent: one write for both, and the output of a call is taken
  in again after a crash;
- a blocker with nothing to cite could never get a complete brief: two new forms of source.

Findings on text that the change did not touch are filed as a follow-up issue, linked from the pull
request.

**The agent tools' own features.** §4.10, phase 7, spike S6 and decisions D19 to D21 were added in
the fourth draft, at the owner's request, after the third review. D20 differs from what the plan had
recommended, which was to decide after the spike.

**Review, round 4.** The three models read what the fourth draft had changed and reported 45
findings again. Most of the severe ones were of one kind: a place where code acted on something it
could not show to be the owner's. The fifth draft answers those by taking the act away from code
wherever the proof is missing, in place of adding a mechanism:

- an answer recorded on a session's word, or on the owner's presence, could be relayed to a session
  that waits for the owner: only words shown to be the owner's are relayed or settle anything;
- the panel's hold wording matches "no need to keep this on hold", and an entry could swallow a line
  about a second item: such entries wait for the owner, and code records no hold from a report;
- the list a brief covers was proved sent to the asking session, not shown to the owner: only the
  owner's action in the panel releases the listed items;
- a settlement stood although the mail that lets the session object might never have arrived: it
  needs a confirmed delivery;
- the id of a reopened item could collide or grow too long: it is allocated under the write lock;
- "unknown counts as owner-only" dropped the case of every session whose pull request was not read:
  unknown now takes only the model's text away, and a session known to wait for the owner is always
  reported, by the driver or by a notice;
- the session a brief concerns was known only at the hand-out: the brief writer stores it;
- hand-outs the supervisor makes itself in `prompt` mode were not in the record: it is brought up to
  date at every wake and at the switch;
- the mode in force lay in a file that sessions can write, and a refused switch stayed stored: it is
  worked out at every start, and a refused change is written back;
- output could not be checked again after a restart, and one id stood for several operations: output
  is never read twice, and every operation has an id of its own;
- one thinking session for all projects carried text from one to another and shared its folder with
  question sessions: one for each project, in a folder of its own;
- the operation id of a launch was to be stored before it existed: the intent holds the worktree's
  sessions, and the id is kept when Orca gives one;
- the turn-end hook used the last pass's forge facts, promised three answers that the driver's
  budgets do not allow, relied on a lock that does not keep callers of one process apart, answered
  for any session a caller named, would have run inside nested agent processes, and kept its switch
  in a tree that is copied and hashed: its rules in §4.10 are rewritten;
- a bound written into a goal is no limit, and a working session never stalls: a limit the tool
  enforces, and a rule of code's;
- the brief writer refused sources that its own check never confirms: only a source found missing is
  refused.

Findings on text that the change did not touch, and the ones below the severity that blocks, are in
the same follow-up issue.

**How text reaches a session.** §4.11, defect 12, steps 1.3 and 7.4, spike S7 and decisions D22 and
D23 were added in the fifth draft, after the owner asked whether text could be put straight into a
session. The mail records of one installation showed that delivery was not the fault: the type of
the supervisor's own mail was.

**Review, round 5.** The three models read what the fifth draft had changed and reported 45
findings, which overlapped more than before. The sixth draft answers them the same way, by taking
away what could not be shown:

- a model's `hold` was recorded as the owner's hold, and the owner's click on an entry with the hold
  wording went through the same wording rule again: a model's `hold` is a proposal, and every caller
  of the answer function names an answer or a hold;
- an entry too long to show whole was still judged in part: it is shown to no model;
- text that goes straight into a chat was wider than D23 allows: a task the briefing agent wrote
  stays mail, and a nudge's direct form quotes nothing from outside Mentat;
- Mentat's own entry in a chat was told from the owner's by a record keyed with an id that Orca
  gives only afterwards: the first line carries an id of Mentat's own, an entry with that line is
  never the owner's whatever the record says, and delivery is Orca's acceptance and not the end of a
  turn;
- any session can put an entry into a chat with the same command: whether such an entry can be told
  from a typed one is asked in S7, and without that no entry in a chat is proof of the owner's
  presence;
- "nothing is typed into a terminal" left out the `/compact` that `prompt` mode sends today: the
  sentence now says what it covers;
- the hand-out record took in ledger lines that any session can write: only in `prompt` mode and at
  the switch, marked, and without authority;
- a session without a work item was called known not to wait for the owner, though the driver leaves
  it alone before it looks: the bit is read by the rules themselves, with or without work;
- the `waiting-for-owner` notice notified about sessions the driver only observes: it is a line in
  the panel;
- the mode in force had no defined value at a start, and a condition that failed later could write
  the setting back: a record of the last completed switch, and only a change refused when it is made
  is undone;
- one open mail could hold the cut-off until the list of ids was full, and a page that could not be
  read past moved the cut-off over open mail: open mail is kept with its text in a bounded list, and
  the cut-off passes it;
- a send was marked as started before its guards were read, so a crash made an unsent mail
  `unknown`: the place in the send record is reserved immediately before the command, as the driver
  does;
- a turn-end answer became a nudge when any newer turn followed, the same step could be handed over
  at every turn end, and a session still listed as working was to be judged: an answer is never a
  nudge, the same step on the same facts is handed over once, and a tool whose hook runs before Orca
  lists the session as idle gets no hook;
- a settlement trusted the pending file's word that its notice had arrived: the delivery is read
  again from Orca;
- the fallback of spike S5 left out the hand-out and a task without a target, and took a click for
  more than it is: both are in it, and §6 says what a click proves;
- the session caller wrote a model's answer to disk and its requests held the ends of messages: the
  file is removed once read, and those requests leave the ends out;
- a session left behind by a lost launch was kept apart only while its item was open: by its id, for
  as long as Orca lists it, until the owner releases it.

Findings on text that the change did not touch, and those below the severity that blocks that were
not taken up, are in the same follow-up issue.

**Review, round 6.** The three models read what the sixth draft had changed and reported 44
findings. The seventh draft makes small changes and takes away more than it adds:

- a session without a work item that waits for the owner had neither a row of the driver's nor a
  line of the notice in a project the driver acts in: the notice covers every such session the
  driver has no row for, and it notifies, except about sessions the driver only observes;
- the second read of a settlement's notice trusted an id from a file that a session can write, and
  ran under the ledger lock: it checks the recipient and the text against what code builds again,
  before the lock is taken;
- a confirmation click carried no hash of what was shown: it does, and it names what it records from
  a closed set;
- a proposed hold could not be thrown away, and its entry's text was not kept: three buttons, and
  the entry stays in the list of open mail;
- an answer report could be dropped when the list of open mail was full: other mail gives way first,
  and a report that does not fit is kept by its id and the items it names;
- a send found started was taken for unsent once its reservation had aged out, and an operation that
  a session wrote into the pending file would have been run: a reservation is kept while an
  operation names it, and the ids of planned operations are in the store;
- the proof of the owner's presence was open to any session that types into a chat or a terminal,
  and the question was asked in a spike that comes after the step that needs it: it is asked in S2,
  for both;
- the direct route carried names that sessions choose and texts that the owner had only chosen: a
  nudge's direct form carries neither, and relays and the notice of a settlement stay mail;
- a turn-end answer could repeat a step that had been mailed before, and the exit routine would have
  been asked for twice: the hook has a test of its own, the exit routine stays with the pass, and
  one session's answers have a daily cap;
- the fallback for a writable store trusted hashes held in memory and a stored note of who wrote a
  task: both are gone, and §6 says what the plan does not keep out;
- the caller's checks ran in `prompt` mode in one place and not in another, the caller in force was
  not recorded, and the time of a switch was never cleared: one rule, and the record of the last
  switch holds the caller;
- a session left behind by a lost launch was caught only within a minute and could not be released
  early: the first listing after the launch counts, and the release is in the panel from the start;
- a question under a ticket's own id could be reopened under an id that no longer closes the ticket:
  such a question is never settled by code.

The follow-up issue has the rest.

**Review, round 7.** The three models read what the seventh draft had changed and reported 40
findings. The eighth draft changes single sentences:

- a task read back from a store that sessions can write "went as mail", against §6: it is listed for
  the owner to send again, and a draft there goes out only from the owner's click on its text;
- the store held the ids of planned operations but not what they were, and only while their check
  was open: it holds a hash of each operation as planned until the operation has an outcome;
- an answer whose line reached the ledger before a crash could not be completed, since a second
  answer is refused: a second run takes the line with its own text for its own;
- the caller in force was recorded only at a switch of modes: a change of the caller rewrites the
  record, and a start compares the stored caller with it;
- a question with a ticket's id was kept from the settlement's record but not from its notice: it
  gets no candidate at all, by the shape of its id;
- the notice about sessions that wait was tied to a row in the Driver tab, which a session with an
  unchecked merge has and a session beyond the tab's limit has not: it is tied to whether the driver
  notifies, and with the driver off it counts every such session;
- the direct form of the push nudge said "your branch", against the rule that it names the work's
  own branch: it goes as mail;
- a question tool's result was taken as the owner's where a typed entry was not, and a command can
  type into the tool: S2 asks that, and without an answer a report waits for the owner's click;
- a local write that the second look refuses was `held`, which is a state that is tried again: it
  has an outcome of its own;
- one mail larger than the bound of the list of open mail would have stopped intake for good, and a
  stop with an inbox that cannot be paged still lost mail: a mail has a bound of its own, and the
  notice names the questions that may have been answered in mail that was not read;
- a discarded proposal left its entry without an outcome; the hook's test had no bound for a record
  that keeps 200 nudges, and its daily cap shared the mail's setting; a possible question session
  could be caught too late for the driver and was written into its memory of roles: each has its
  sentence.

The follow-up issue has the rest.

**Review, round 8.** The owner asked for one more round. The three models read what the eighth draft
had changed and reported 38 findings. The ninth draft again changes single sentences:

- recovery of an answer went by the text of a line that any session can write: the answer function
  writes Mentat's own record first, under the operation's id, and a second run goes by that record;
- the bounds of the list of open mail could drop or evict a reported answer, and a full list stopped
  intake: nothing that waits for the owner's click is put out, a report that does not fit is kept by
  its id and the items it names, the owner is told which questions it may answer, and intake goes
  on;
- the notice about sessions that wait wrote the driver's test for an observed session out again and
  assumed alarms the driver does not raise: it uses `isObserved`, and it covers a session without a
  work item and one that waits for another session's unchecked merge;
- the hash of a planned operation covered four of its fields: it covers all but the state and the
  outcome, and the ids are cleared;
- a refused write and a send whose guard could not be read had no outcome of their own, and one case
  could go two ways: `not-written` and `dropped`, each with one next state;
- decision D8 kept a fallback that recorded an answer on a session's word, beside a rule that
  forbids it: the fallback is gone, as the decision itself says, and a question tool's result is
  judged apart from a typed entry;
- a start compared the stored caller before it settled the mode; the readers of blocked agents were
  named wrongly; a possible question session lost its protection when Orca stopped listing it and
  could be picked as the supervisor while its launch was open; the hook's test did not cover work
  that came from another session, and its cap ignored the owner's setting: each has its sentence.

The follow-up issue has the rest.

**Review, round 9.** The owner asked for another round. The three models read what the ninth draft
had changed and reported 35 findings. The tenth draft again changes single sentences:

- a newer report of one sender about one item put out an older one, which could be the owner's
  answer, and a report that did not fit was kept in a list with no bound: no report is replaced, and
  one that does not fit has the outcome `overflow` and leaves one mark for each open item it names;
- Mentat's marked record of an answer was settled only when an operation ran a second time, and by
  text and action alone: every call of the answer function has an id, the panel's included, the
  ledger's line carries it, a marked record is settled at every start, an answer from elsewhere is
  never taken for the record's own, and a hold goes the same way;
- with a store that sessions can write, every operation found after a restart was open again, also a
  send that may have arrived: what may have gone out stays `unknown`;
- `dropped` led two ways, and an operation that waited for one that did not end `done` had no
  outcome: a send that ran out of time is `expired`, a dependent operation is `cancelled` and
  decides nothing, and the first operation that does not end `done` decides the case;
- a session was not told when a settlement it had been told of did not hold: a fixed line of code's
  tells it;
- the hook's test asked the driver's record for history it does not keep: the record gets a mark of
  a whole history, which a record of today's form does not have, and an `interrupted` nudge keeps
  the step it named;
- a session that came to wait while its project was observed fell out of the notice when the driver
  began to act there, although the driver tells nothing again: it stays a line, and the wait for
  another session's merge goes by the driver's verdict;
- the guard around a launch ended with an outcome that `unknown` never is, or at once: it ends with
  the catch window, and the catch runs before the supervisor is picked; a possible question session
  is protected until its release or 30 days after it was last listed;
- a caller found changed at a start was written back for a condition of the mode; the hash of an
  operation named no fields; the readers of blocked agents named a filter of the panel's that is the
  `.mentat` writer's; §9 still said that an unproved report is recorded as today: each has its
  sentence.

The follow-up issue has the rest. No review has read this draft's changes.
