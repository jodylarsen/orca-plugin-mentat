# Glossary

The words Mentat's code, panel, prompts and docs use for its own work. Use these
terms, with these meanings, in new code, UI text and agent-facing text.

**Mentat wake**
: One run of Mentat's deterministic wake script (`src/wake.ts`, executed by
  `executeWake` in `src/supervisor-state.ts`). The built-in clock wakes Mentat
  every `intervalSeconds`; **Wake now** on the Supervisor tab runs one by hand.
  A wake looks at the supervisor and the check counters and sends at most one
  thing, in this order: the `/compact` owed by the last self-review, a
  self-review when one is due, or the next check. It often sends nothing, for
  example while the supervisor is busy or a check is still open. Every wake
  the clock or **Wake now** runs is counted, including those that send
  nothing. Two kinds are not counted: a wake skipped because another clock
  holds `clock.lock`, and one that arrives while another wake (or a forced
  self-review) is still running. A wake that keeps finding the supervisor busy
  warns the owner after `supervisorBusyWarnMinutes` (default 60), and again each
  time that long passes. A gap without wakes (sleep, a stopped clock) starts that
  time over. Every wake and forced action, including those that send nothing and
  the two kinds that are not counted, leaves one line in the *wake log* (`wakes.jsonl` in the state folder,
  `src/wake-log.ts`): what it did, why, and the counters. In
  code and UI text inside Mentat, plain *wake* is enough. The panel handler is
  `mentat.wake`.

**Check**
: One numbered round of supervisor work, sent by a wake as
  "Scheduled backlog check N". The `requested` counter holds the number of the
  last check sent and `completed` the last one the supervisor finished; a check
  is open while `requested > completed`. A check still open
  `checkTimeoutMinutes` (default 30) after it was sent goes out again with the
  same number, a *re-send*, to an idle supervisor or a newly launched one. A re-send is counted
  before it goes out, so a failed one counts too. After
  3 re-sends Mentat stops and warns at every wake, until `completed` moves or a
  check is forced. The `{cycle}` placeholder in a
  supervisor prompt is the check number (the placeholder keeps its old name so
  existing prompts stay valid).

**Self-review**
: A check-free round in which the supervisor reviews the checks since the last
  self-review and may write a prompt *proposal*. It is due every
  `selfReviewEveryWakes` wakes (default 50, set in the plugin settings or on
  the Supervisor tab), counting the wakes the review and its `/compact` take,
  and only once a check has completed since the last self-review, so a
  self-review is always followed by a check. **Self-Review** on the Supervisor tab sends one at once;
  that does not count as a wake.

**Compaction (`/compact`)**
: Sent to the supervisor terminal on the first idle wake after a self-review,
  so the supervisor starts its next check with a fresh context. It waits at
  least 30 seconds after the self-review was sent, so it cannot reach the
  terminal ahead of the review.

**CI check**
: A forge's status check on a commit (GitHub Actions, Forgejo CI). Always write
  "CI check", never plain "check", for these.

**Briefing**
: Plain *briefing* is a project's blockers and decisions, kept in its
  `.mentat` file and listed per project on the Briefings tab. The owner's
  daily summary is always an *owner briefing*.

**Owner briefing**
: The short markdown summary the briefing agent writes for the owner: what
  needs them today, repository changes, tickets completed, progress, and what
  could not be checked. One file per briefing run, shown at the top of the
  Briefings tab.

**Briefing agent**
: The second agent Mentat launches, beside the supervisor. It writes owner
  briefings, answers follow-ups, and proposes tasks for the supervisor instead
  of doing the work. Its prompt tells it to read and report; it runs with the
  agent tool's normal permissions, so do not call it read-only. Its prompt is the built-in default or the
  owner's `briefing-prompt.md`.

**Briefing run**
: One launch of the briefing agent to write one owner briefing, started by
  **Run now** or by the built-in clock every `briefingEveryHours` hours (0,
  the default, is off). Its status is running, completed, failed or timed out
  (no briefing written within 30 minutes). Only one is in progress at a time.
  Always write "briefing run", never plain "run".

**Follow-up**
: A question or instruction the owner types under an owner briefing. It goes
  to the briefing agent with that briefing as context, and the answer is
  appended under the briefing. A briefing's follow-ups and assignments are its
  *thread*. A follow-up is context only: it never authorises sending a task.

**Proposed task**
: A task for the supervisor that the briefing agent wrote to an assignment
  file. Mentat shows it in full on the Briefings tab and sends nothing. The
  owner sends it (**Send to supervisor**) or dismisses it.

**Assignment**
: A proposed task the owner sent. Mentat mails it to the supervisor and lists
  it under the thread. Only the owner's Send creates one.

**Session driver** (short: *driver*)
: Mentat's own loop that moves worker sessions to a finished result
  (`docs/session-driver.md`). It calls no model. It has its own timer and does
  not depend on Mentat wakes. One round of it is a *pass*.

**Observe / act**
: The driver's modes. In *observe* it judges every session and writes down what
  it would do. In *act* it also does it, in the projects the owner listed.

**Observed session**
: One the driver judges and does not act for: the mode is *observe*, or its project
  is not one the owner listed. It gets no message, gate run or notification and is
  not in the supervisor's check. The Driver tab and the journal have it.

**Work item**
: What one session is working on: a branch in a worktree, its pull request and
  its completion criteria. Its state (*work state*) says what is missing, and is
  not the session's status.

**Completion criterion**
: One checkable condition for finished work, such as `committed`, `ci-green` or
  `pr-merged`. The driver checks it on facts, never on what the agent says.

**Nudge**
: A message the driver sends to an idle session, with the one step to take next.
  Its text is a fixed template.

**Gate**
: A command from the project rules (lint, tests and so on), or a built-in check,
  that the driver runs on a commit. Not an Orca *decision gate*.

**Receipt**
: The stored result of one gate for one commit and one command. A new commit or a
  changed command needs a new receipt.

**Advisory gate**
: A gate the work does not wait for (`"required": false`). Its result is shown and
  nobody is asked to fix it.

**Acknowledged merge**
: The owner has said that work merged without one of its checks is known. It is
  not a passed check.

**Facts key**
: A hash of a work state and the facts behind it. While it stays the same, nothing
  has moved, and the driver sends at most two nudges for it.

**Escalation list**
: Work the driver has no further step for. It is shown on the Driver tab and, in
  *act* mode, notified once. Notifications and the supervisor's check leave out
  observed sessions. The supervisor decides each entry.

**Run**
: Only an Orca orchestration Run. Do not call a wake, check or self-review a
  run. A *briefing run* is always written in full.

**Retired terms**
: *tick* (now *wake*), *cycle* (now *check*, except the `{cycle}` placeholder),
  and the *maintenance loop* (its self-review and `/compact` timers are now
  part of the wake).
