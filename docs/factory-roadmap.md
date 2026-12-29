# Mentat factory roadmap

Status: draft, 2026-12-15. Baseline: Mentat v0.1.4. Current release: v0.1.6 (2026-12-28).

This document merges two inputs into one roadmap:

1. A survey of open-source (MIT or Apache-2.0) software factories, chiefly
   OpenHands and zeroshot, compared with Orca + Mentat.
2. The owner's Mentat notes: the features a single-user software factory
   needs, open questions, and an issue report about blockers never appearing
   in the panel.

## Progress

Updated 2026-12-28 (`main` at v0.1.6). The entries under "Done" below were written on 2026-12-19; the
block "Done since 2026-12-19" follows them. Everything named there is merged to `main` and is live in
the local Orca.

Done:

- **Owner briefs written by the supervisor (5.7, "decision briefings from
  structured options").** The default prompt's step 5 tells the supervisor to
  write a verified brief for every item waiting on the owner in
  `decisions/<project>.json`: summary, context, question, real options with
  pros and cons, recommendation, sources and `verified_at`, with no fabricated
  content. Custom prompt versions get the rules appended to each check, and
  each check lists briefs that are missing or incomplete. The blocker editor
  shows briefs verbatim, checks cited messages, commits, files and tickets,
  and no longer generates templated text, options or confidence figures.
- **Forge references as sources** (OpenProject #533, Developed): `owner/repo#N` and
  `owner/repo!N` count as ticket references instead of missing files.
- **Agent-reported blockers:** agents the mind-map shows as blocked or waiting
  appear in the `.mentat` editor with their full latest message, linked to a
  brief by `"terminal"`; answers go to the agent. The pane's blocker count and
  the blocker notification include them, and each check lists blocked agents
  with no brief.
- **Briefings live in their repositories:** each project's `.mentat` file is
  written to `<main checkout>/.mentat/` (locally git-excluded) and opens in that
  checkout's workspace, so opening no longer depends on a home-folder workspace.
- **Error log** (OpenProject #556, branch `fix/pr-review-runs-and-error-logging`): every error
  the panel or editor shows, and every snapshot warning, goes to `orca.log`
  and a rotated `errors.jsonl`. The PR review tool now finds Forgejo action
  runs by `commit_sha` and retries an empty or unparseable answer once.
- **Editor opens into view:** project clicks call `workspace.open` after
  `editor.open`, so the blocker pane is shown.

Done since 2026-12-19 (pull request numbers on GitHub, `jodylarsen/orca-plugin-mentat`):

- **Waiting-on-owner items count as blockers in the default prompt** (#6, 2.1) and the owner briefs
  and agent-reported blockers above (#3, v0.1.5).
- **Review and CI on the plugin itself:** CI validates and tests the plugin on every PR (#8) and
  type-checks `src` with `tsc` (#9); review findings passes 1 and 2 (#7); the PR review finds Forgejo
  runs, retries an empty answer and logs every UI error (#4).
- **Fewer owner questions** (#10): audit, ask policy, hourly batches and standing defaults.
- **Mind-map and panel:** a session's state machine as a diagram on click (#12); excluded projects stay
  visible, marked excluded (#13); Show Active leaves out excluded and Orca-hidden projects (#32).
- **Supervisor prompt handling:** the self-review proposes a prompt and the owner approves it, hash
  pinned (#15); a shorter default prompt with tools before prose (#27); a deterministic wake with a
  self-review every N wakes (#28); the prompt is viewed and edited in the Orca editor (#29); unique
  proposal names (#30); versions stored as markdown (#31); the prompt folder is a plugin setting,
  `supervisorPromptDir`, with its path refused if it could expose a secret store (#49, v0.1.6).
- **Briefing agent** with its own prompt, schedule, Run now and follow-ups (#34).
- **PR lifecycle engine design** (#11, #16, #17, #33, #47) and its Phase 0 review-tool prerequisites:
  `verdict.json` (#18), the GitHub forge adapter (#19), the test runner (#20), `--tdd-red` (#35),
  branch mode (#36) and delta mode (#37). `docs/pr-lifecycle-engine.md` has the status of each.

Built on 2026-12-29 (branch `feat/session-driver`, not yet merged or used on live sessions):

- **Session driver** (`docs/session-driver.md`): Mentat's own loop checks each local worker session
  against completion criteria, sends an idle one its next step, runs the project's approved quality gates
  on the exact commit, and lists what it has no step for. It starts in observe mode. It delivers the
  deterministic part of 5.3 (stall detection), 5.4 (script gates, CI status) and 5.5 (reactions to failed
  CI and conflicts). Left to do: resume or relaunch a lost session; acceptance commands per task; coverage
  of changed lines; a baseline for findings that exist already; sessions on paired hosts.

In flight on 2026-12-28:

- **Supervisor home** (branch `feat-supervisor-home`, PR not yet merged): the plugin creates
  `~/.mentat/supervisor` as a git repo (a README-only first commit, the generated files second), registers
  it with Orca by path, launches the supervisor there by default, defaults `supervisorPromptDir` to its
  `prompts/` folder, and commits after the supervisor's self-review and after prompt approvals. The
  folder already exists on the owner's machine with the supervisor's prompts, scripts and permission
  settings; the plugin does not yet create it.

Follow-up issues open on 2026-12-28 (none blocks a merge): review-tool hardening #38 to #46 and #48;
`supervisorPromptDir` #50 to #53 (a paths swap race, the briefing prompt without hash approval, the state
folder behind a linked home, the length limit on a resolved path); prompt approval #14; the lifecycle
test runner #25, #26; the GitHub adapter #23, #24; `verdict.json` and review rounds #21, #22.

Not built from the lifecycle design (Phase 0): (c) the registration RPC and the pure `decide()`, (d) the
Lifecycle subtab, (e) the Node lock. They wait for the owner.

Partly done:

- **2.1 Waiting-on-owner items** (remainder tracked in OpenProject #536): the decisions file is now the documented,
  supervisor-writable route, and each check names items without a brief. Still
  open: a CLI or file entry point for recording `block` and `answer` events
  under the ledger lock, the setup warning when the projects file is missing,
  and a structured "question for owner" tag. The prompt
  change for the same problem merged as #6.
- **2.2 Close action:** an option can now carry `"action": "close"`, set only
  by the brief. Nothing in the editor infers it.

Not started: 2.3 (OpenProject #535), 2.4 (OpenProject #534) and sections 5.1
to 5.9 except as noted above.

## 1. Scope and constraints

One person supervises many coding agents through Orca, on the local machine
and on paired Orca servers, and coordinates with other people and their agents
through Jira, Linear or OpenProject.

Today Mentat is a dashboard and nudge loop around one supervisor agent: a
mind-map of agents, a ledger of prompts, answers, blockers and reports, and an
import of issues assigned to the user. Planning, dispatch, review and merging
happen only through the supervisor's prompt.

Constraints from Orca that shape everything below:

- Cross-machine orchestration works only between paired Orca servers. Plain
  SSH hosts cannot get worktrees from `worker-start`, and Orca cannot see their
  agents' tool calls.
- The plugin host API exposes none of Orca's orchestration, messaging or task
  methods, so Mentat must call the `orca` CLI.
- The plugin API has no events for mail, finished workers or decision gates.
- Plugin storage is capped at 5 MB.
- Orca's agent tool hooks block only for Claude Code and do not cover SSH
  hosts.
- No cost or usage command appears in `orca --help` (checked 2026-12-15).

Requirement from the owner: **the plugin must run on Windows, Linux and
macOS.** Every item below must work on all three, with no POSIX-only binaries,
shell scripts or paths. Section 2.4 lists what breaks today.

## 2. Defects to fix first (P0)

These were checked against the v0.1.4 code.

### 2.1 Waiting-on-owner items never appear as blockers

Observed: over more than 100 supervisor cycles, items waiting on the owner (a
ticket request, a PR review, missing configuration inputs, a scope decision)
were reported every cycle in the supervisor's summary. The panel showed "no
blocked items or pending decisions" throughout, and no blocker notification
fired.

Cause (confirmed in code):

- Blockers come only from `block` events in
  `~/.local/state/orca-supervisor/briefings/ledger.jsonl`, plus OpenProject
  tickets in a hold or blocked status.
- Pending decisions come only from `~/reports/orca-plans/decisions/<project>.json`
  (`readDecisionDrafts`, `src/supervisor-state.ts`).
- Both are filtered by `~/reports/orca-plans/projects`. If that file is missing,
  `getBriefingStatuses` returns `[]` and the panel silently reports nothing.
- The only writer of `block` events is the panel's `supervisor.briefingAction`
  handler (`src/worker.ts`). The supervisor agent has no command or documented
  file format to write one.
- The default prompt says to surface blockers clearly but not how, so the agent
  writes them to its terminal, which Mentat does not read.
- Orca decision gates need a bound orchestration run with tasks, which ordinary
  sessions lack. A worker waiting on the owner reports `done` when its turn
  ends, not `blocked`.

Fix:

1. A supervisor-callable entry point (CLI command, or a documented append-only
   file) to record a blocker, a decision with options and a recommendation,
   and an answer. It uses the same validation and `ledger.lock` as the panel
   handler.
2. The default supervisor prompt tells the agent to record every
   waiting-on-owner item through that entry point and mark it answered when
   resolved, so repeats are not re-asked.
3. A missing projects file or plans directory is shown as a setup warning, not
   as "no blockers". Better: derive the project list from `orca project list`
   when the file is absent.
4. Optional: treat an idle agent whose latest output carries a structured
   "question for owner" tag as waiting on owner. No keyword matching.

Acceptance: with only the supervisor prompt and the new entry point, a question
the supervisor raises appears in the panel's blocker or decision list within
one cycle, fires the blocker notification once, and disappears after it is
marked answered.

### 2.2 The close action cannot be selected

`updateOpenProjectTicketsOnAnswer` closes a ticket only when
`action === 'close'`. The editor's built-in options carry no `action`, so it
sends only `proceed`, `hold` or `custom` (`editor/editor.js`, submit handler).
`close` can be sent only if a decisions file supplies an option with
`action: "close"`, and nothing writes one. Add an explicit close option. The
AGENTS.md rule still applies: close only on an explicit selection, never
inferred from text.

### 2.3 Hard-coded owner paths and tracker values

Against the portability rule in AGENTS.md:

- `plansDir` is `~/reports/orca-plans`.
- `opScriptPath` is `~/.claude/skills/openproject/scripts/op`, an external
  script from one user's setup.
- The OpenProject "on hold" status is hard-coded as `/api/v3/statuses/12`.
- Jira and Linear intake is capped at `--limit 100` and limited to issues
  assigned to the user.

Move these into settings with a documented schema, call OpenProject's API
directly, and map statuses per project.

### 2.4 Linux-only code paths (Windows and macOS support)

Found in v0.1.4:

| Where | Problem | Fix |
|---|---|---|
| `withFlock`, `probeClockLock`, `acquireClockLock` (`src/supervisor-state.ts`) | Spawn `flock … sh -c`. `flock(1)` is util-linux: absent on Windows and on stock macOS. The clock and the ledger lock both fail. | Lock in Node: atomic `mkdir` or `open(path, 'wx')` lock with owner PID, a heartbeat mtime and stale-lock takeover (the `proper-lockfile` approach, MIT). Keep the lock paths so old and new versions still exclude each other on Linux during upgrade, or bump the state-format version. |
| `defaultPaths` | State in `~/.local/state/orca-supervisor` (XDG) on every OS | Use a plugin data directory from Orca if the API offers one; otherwise `%LOCALAPPDATA%` on Windows, `~/Library/Application Support` on macOS, `$XDG_STATE_HOME` or `~/.local/state` on Linux. Migrate existing Linux state. |
| `resolveOrcaCli` | Looks only at Linux locations (`linux-orca-cli-shim`, `~/.local/bin/orca-ide`, `/opt/Orca`) | Per-platform candidates, or a path reported by Orca. On Windows the CLI may be `orca.cmd`: recent Node versions refuse to run `.cmd` or `.bat` with `execFile` unless `shell: true`, which then needs strict argument quoting. Prefer an `.exe` or Orca's Node entry point. |
| `opScriptPath` (`op` script) | A POSIX shell script run with `execFile`; cannot run on Windows | Call the OpenProject REST API from Node (also fixes 2.3) |
| Default supervisor prompt | Tells the agent to look at the machine's load, without naming a command (it named `free -m`, `nproc`, `/proc/loadavg` until 0.1.6) | Mentat measures load itself and puts the numbers in the prompt: `os.cpus()` time deltas for CPU (note `os.loadavg()` always returns zeros on Windows), `os.freemem()` and `os.totalmem()` for memory |
| Atomic writes (`renameSync` over an existing file) | On Windows the rename fails with `EPERM` or `EBUSY` if another process or antivirus has the file open | Retry with short backoff; keep temp files in the same directory |
| `SIGTERM` and `SIGKILL` on lock holders | Signals are emulated on Windows (process is terminated) | Becomes moot once locks are in Node; avoid relying on signal handlers |
| Tests | Run only on Linux | CI matrix on Windows, macOS and Linux; add tests for locking, paths and CLI resolution |

Roadmap items with the same risk: git-side guards (write hooks as Node
scripts, not shell), the webhook receiver and the always-on host (no systemd
or launchd assumptions; use Orca automations or `orca serve`), and any
verification runner commands (run through configured per-repo commands, not a
hard-coded shell).

## 3. Landscape summary

Verified 2026-12-15 with `gh api` and the projects' docs.

- **OpenHands** (MIT) has been restructured. `OpenHands/OpenHands` is now
  Agent Canvas, a UI that drives ACP agents (Claude Code, Codex, Gemini CLI).
  The agent, tools and REST/WebSocket server are in `software-agent-sdk`;
  schedules and webhooks are in `automation`. Enterprise and self-hosted Cloud
  are PolyForm Free Trial, and the CLI is unmaintained.
- **zeroshot** (`the-open-engine/zeroshot`, MIT, v18) is a Rust "meta factory":
  a typed JSON workflow graph plus a runtime profile binding nodes to agents.
  Reviewers return enum verdicts and a deterministic reducer routes the next
  step. Bounded repair loops, parallel cross-vendor review with quorum, script
  steps, a per-run SQLite ledger with resume and steer, complexity triage,
  model ceilings, and cross-run lessons memory.
- **Others worth borrowing from:** Orchestrator.inc agent-orchestrator
  (Apache-2.0; routes CI failures, review comments and conflicts to the owning
  agent; "Needs you" lane), Backlog.md (MIT; spec, plan and code checkpoints,
  Definition of Done per task), Agentless (MIT; candidate voting), Codex CLI
  and Cline (Apache-2.0; approval and risk modes), SWE-agent and AgentOps (MIT;
  trajectories and replay).
- **Excluded for license:** Claude Squad and Devon (AGPL-3.0), Sweep,
  AutoCodeRover, GPT-Pilot, Taskmaster (source-available or custom), Daytona
  (no license, archived). Langfuse is MIT except its commercial `ee/`
  directories.
- **Unmaintained or ending:** Vibe Kanban, container-use, Roo Code, Plandex.
  Borrow ideas, not dependencies.

## 4. OpenHands compared with Orca + Mentat

| Area | OpenHands | Orca + Mentat | Gap is in |
|---|---|---|---|
| Control UI over many backends | Canvas: local, Docker, k8s, Cloud | Orca app, paired hosts, mind-map | none |
| Third-party agents | ACP | `agent launch`, launch overrides | none |
| Sub-agents | TaskToolSet, child conversations | orchestration tasks, workers, Agent Teams | none |
| Sandbox per conversation | Docker, k8s, remote | worktrees, `vm recipe` | Mentat: choose isolation per task |
| Risk policy, confirmation | LLM risk score, allow/deny lists | prompt guardrails | Mentat |
| Critic, refinement loop | critic, goal loops | Definition of Done in prompt | Mentat (largest gap) |
| Stuck detection | built in | status events only | Mentat |
| Cost and budgets | per conversation, org budgets | none found | Mentat or Orca |
| Issue to PR | label or mention triggers | prompt polls assigned issues | Mentat |
| Event triggers | automations, webhooks | automations, 10-minute clock | Mentat: reactions |
| Memory | user and project MEMORY.md | self-review not fed back | Mentat |
| Context condensation | condensers | `/compact` cadence | mostly covered |
| Trajectory, replay | trajectory module, export | `agent read`, `search`, ledger | Mentat: per-task timeline |
| Eval harness | OpenHands/benchmarks | prompt versions, unmeasured | Mentat |
| Skills, MCP, secrets, browser | yes | Orca | covered by Orca |
| Human decisions | `ask_user`, confirmation cards | ledger, `.mentat` editor, digest | Mentat ahead, but see 2.1 |
| Coverage across trackers | integrations | Jira, Linear, OpenProject coverage | Mentat ahead |

## 5. Roadmap by area

Source tags: **[N]** owner notes, **[OH]** OpenHands, **[ZS]** zeroshot,
**[OI]** Orchestrator.inc, **[BL]** Backlog.md, **[O]** other surveyed
projects. Priority: **F** foundation, **1**, **2**, **3**.

### 5.1 Tracker coordination (Jira, Linear, OpenProject)

| Pri | Item | Source |
|---|---|---|
| F | One adapter interface: get, search, update, claim, comment, parent and "blocks" links, webhooks with polling fallback | N |
| F | Safe claim: compare-and-set with OpenProject `lockVersion`, write-then-verify for Jira and Linear, release on abandon, detect conflicting claims | N |
| F | Progress written back: status mapping, milestone comments, PR links, "blocked" with the owner mentioned, questions and answers through the tracker | N, OH |
| 1 | Intake from saved queries, epics, and label or mention triggers, not only issues assigned to the user | N, OH, ZS |
| 1 | Status mapping per project (replaces status 12 and the `op` script, see 2.3) | N |
| 1 | Dependencies on issues owned by others; resume when they close | N |
| 1 | Agent-authored comments marked as such and linked to the ledger | N |
| 2 | Webhooks: signature checks, de-duplication, out-of-order tolerance, Jira renewal every 30 days | N |
| 2 | Jira: service account, branch and PR links, worklogs, respect the limit of 20 writes per issue per 2 seconds | N |
| 2 | Linear agent identity: app actor, delegate field, agent sessions with an activity stream, acknowledgement within 10 seconds | N |

### 5.2 Planning and tasks

| Pri | Item | Source |
|---|---|---|
| F | Orca's task graph (runs and tasks with dependencies) as the source of truth, each issue mapped to a run or task, replacing plan files | N |
| F | Durable task state machine: queued, working, self-check, review, repair(n), PR ready, merged, plus "needs you" | ZS, OI |
| 1 | Epics broken into tasks in code, with acceptance criteria, Definition of Done and file ownership; one task is one context window and one PR | N, BL, O |
| 1 | Priority queue with work-in-progress limits per project and per machine | N |
| 1 | Plan review gate before dispatch (spec and plan checkpoints) | N, BL |
| 2 | Complexity triage that picks model tier, effort and validator count, with a model ceiling | ZS |

### 5.3 Dispatch and execution

| Pri | Item | Source |
|---|---|---|
| F | Workers launched from code with `orchestration worker-start`, locally or on paired servers | N |
| F | Concurrency caps enforced in code: per project, per machine, overall | N |
| F | Supervision across all paired machines, not only local | N |
| 1 | Placement by load, repository presence, credentials and caps | N |
| 1 | Worktree lifecycle: create, clean up after merge, find orphans | N |
| 1 | Stall and loop detection from Orca heartbeats, status and outcome (repeated output, no diff for N minutes, stuck on a permission prompt). *Session driver: idle, interrupted and lost sessions and permission prompts, from facts; repeated output is open* | N, OH |
| 1 | Retry policy: change model or tighten the prompt after repeated failure; show Orca's circuit breaker | N |
| 2 | Isolation per task: worktree or `vm recipe` container by risk; confirm repo setup ran | OH, O |
| 3 | Best-of-N for hard tasks: parallel cross-vendor attempts, chosen by verdict quorum | ZS, O |

### 5.4 Verification and review

| Pri | Item | Source |
|---|---|---|
| 1 | Verification runner on a detached copy; report tied to the exact commit; tests, lint and build as script gates with no model calls. *Session driver: gates in the session's own worktree, with receipts per commit; the detached copy, changed-line coverage, baselines and per-task commands are open* | N, ZS |
| 1 | Review gate: fresh-context reviewers from several model families, enum verdicts, blocking rules, round limit, reviewer hit rates | N, ZS, OH |
| 1 | CI status for each task's PR, from GitHub and other CI systems. *Session driver: GitHub, Forgejo and Gitea* | N |
| 1 | Check that each branch changed only the files it owns | N |

### 5.5 Integration and delivery

| Pri | Item | Source |
|---|---|---|
| F | Hard stops in code and in git-side guards: no push to protected branches, no merge to main, no deploys | N |
| 1 | Reactions: route failed CI, review comments and merge conflicts to the owning worker between Mentat wakes. *Session driver: failed CI, review findings and conflicts; single review comments are open* | OI, ZS |
| 1 | PR stewardship: open, watch comments, dispatch fixes, reply per thread, resolve | N, OI |
| 2 | Serial merge queue into a feature integration branch: re-test after each merge, stop at the first failure | N |
| 2 | Automation level per project: worktree, PR, merge to integration branch (never main) | ZS, O |

### 5.6 Governance, cost and audit

| Pri | Item | Source |
|---|---|---|
| 1 | Spend tracked per agent, task and project, with caps that pause work (a lower bound when an agent reports nothing) | N, OH, ZS |
| 1 | Global kill switch and pause per project (pause exists; add the kill switch) | N |
| 1 | Append-only ledger that separates what agents claim from what was observed and verified | N |
| 1 | Approval packets for human-only steps; an approval counts only if it comes from the human directly | N |
| 2 | Per-project command allow and deny lists; risky actions become decision gates | OH, O |
| 2 | Secret and personal-data checks before each commit | N |

### 5.7 Human attention (UI)

| Pri | Item | Source |
|---|---|---|
| F | Fix 2.1 so waiting-on-owner items reach the panel | N |
| 1 | Exception inbox: needs you, agent fixing, done, invalid; keyboard triage | N, OI |
| 1 | Decision briefings from structured options the agent emits, not keyword templates | N |
| 1 | Proof of work per task: plan, diff summary, test report, PR link | N |
| 1 | Blocker alerts by mobile push (or Orca's Slack and Gmail bots) | N, OH |
| 2 | Mind-map grouping, filters, search and saved views | N |
| 2 | Daily digest of what shipped and what is blocked | N |
| 3 | Per-task timeline: dispatch, messages, commits, CI, verdicts, merge; exportable | OH, O |
| 3 | Factory metrics: throughput, cycle time, repair rounds, time in "needs you", cost per merged PR | O |

### 5.8 Platform and robustness

| Pri | Item | Source |
|---|---|---|
| F | State outside plugin storage (5 MB cap), rebuilt from Orca's databases and git after a restart | N |
| 1 | Event-driven updates: poll now; request mail, worker-finished and gate events from Orca upstream | N |
| 1 | Always-on host for the loop and webhook receiver (`orca serve --supervise` or an Orca automation) | N |
| F | Runs on Windows, macOS and Linux: Node-only locking, per-OS state paths, CLI resolution, CI on all three (see 2.4) | owner |
| 1 | No hard-coded paths or projects; documented configuration schema (see 2.3) | N |
| 2 | UI tests, coverage numbers, security review (script and command injection, file paths, minimal permissions) | N |

### 5.9 Learning

| Pri | Item | Source |
|---|---|---|
| 3 | Lessons memory: postmortems distilled per repo and injected into dispatch briefs for matching paths | ZS, OH |
| 3 | Eval harness: A/B test supervisor prompt versions against a fixed task set and the metrics in 5.7 | OH, ZS |
| 3 | Declarative per-repo factory config (stages, gates, validators, retry caps, automation level), validated before spending tokens. Write it once 5.2 to 5.4 are stable. | ZS, O |

### Leave to Orca

Sandbox runtimes, MCP, skills, secrets and accounts, browser and VS Code,
multi-host transport, ACP. Multi-user roles and public sharing are out of scope.

## 6. Build order

1. **P0 fixes:** 2.4 (cross-platform locking, paths, CLI resolution and CI
   matrix; the clock and ledger do not work off Linux), 2.1 (blocker entry
   point, prompt, setup warning), 2.2 (close option), 2.3 (configurable paths
   and statuses).
2. **Foundation:** Orca task graph as source of truth plus the task state
   machine, workers launched from code, concurrency caps, supervision across
   paired machines, hard stops, state outside plugin storage.
3. **Coordinating with other people:** tracker adapter, safe claim, progress
   written back.
4. **Quality loop:** verification runner, review gate, CI status, reactions,
   stall detection.
5. **Governance and attention:** spend caps, kill switch, exception inbox,
   proof of work, push alerts.
6. **Delivery:** PR stewardship, merge queue into integration branches.
7. **Learning and metrics.**

## 7. Open questions for the owner

| # | Question | Proposed default |
|---|---|---|
| 1 | May Mentat post comments, change statuses and claim issues, and in which projects? | Read-only everywhere; writes only in projects the owner lists |
| 2 | Which machine runs the loop and the webhook receiver? | The desktop, polling only, until a server exists |
| 3 | Which tracker first? Linear has the richest agent model; Jira is where most collaborators are | Jira |
| 4 | May Mentat merge into feature integration branches through a merge queue? | Yes, never into main |
| 5 | Spend and concurrency limits per project and overall? | 12 concurrent reviews per project, 40 overall. The notes propose 10,000 USD per day for spend; please confirm the figure, as it may be a typo |
