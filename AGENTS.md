# AGENTS.md — Mentat Orca Plugin (`orca-plugin-mentat`)

## Overview
Mentat is an Orca plugin (`id: "mentat"`, `execution: "trusted-worker"`) providing autonomous backlog supervision, a multi-host agent/project mind-map & outline panel, ticket coverage/triage, and a `.mentat` custom editor for resolving blockers and decisions.

## Project Structure
- `orca-plugin.json` — Plugin manifest, capabilities, settings schema, panel, and `.mentat` custom editor registration.
- `src/worker.ts` — Worker entrypoint, panel/editor RPC handlers, snapshot coalescing (`buildSeq`), the built-in clock that runs Mentat wakes, and file/workspace/mail actions.
- `src/supervisor-state.ts` — `flock` locking (`clock.lock`, `ledger.lock`), `ledger.jsonl` & briefing parsing, Jira/Linear/OpenProject index refresh & transitions, prompt versioning, precheck, and wake execution (`executeWake`).
- `src/orca-collector.ts` — Collects projects, agents, terminals, worktrees, runs, workers, gates, and orchestration inbox across `local` and paired hosts.
- `src/session-states.ts` — The one definition of a session's status: states, labels, meanings, the ordered rules that derive a state from Orca's agent status and last message, and the allowed transitions. `normalizeAgentState`/`deriveSessionState` run those rules; `sessionStateMachineView()` goes into the snapshot for the panel's state diagram; `trackSessionStates` records when a session's state changed. Add or change a state here, never in the panel.
- `src/wake.ts` — The deterministic Mentat wake: `decideWake` picks `/compact`, self-review, the next check or nothing from the supervisor's state and the counters; the wake state (`wake-state.json`) and the self-review interval (`selfReviewEveryWakes`, default 50). Terms are defined in `GLOSSARY.md`.
- `src/launch.ts` — Reads/validates/persists agent tool, model, and reasoning effort overrides (`mentat-launch.json`).
- `src/default-supervisor.ts` — Built-in default supervisor and self-review prompts.
- `src/briefing-agent.ts` — The briefing agent's schedule and storage: `decideBriefingRun` (pure, like `decideWake`), the record of briefing runs with their timeout, each owner briefing's thread of follow-ups and assignments, and `ownerBriefingView` for the snapshot. Files live under `briefings/owner/` in the state dir; every read-modify-write holds a lock file and no CLI call is made here. Tests in `src/briefing-agent.test.ts`.
- `src/briefing-runner.ts` — The briefing agent's CLI work, all outside the lock: start a briefing run (`orca agent launch` with the launch settings), deliver a follow-up to the live session or a new one, and mail the assignment files the agent wrote to the supervisor. `src/briefing-prompt.ts` resolves the prompt (the owner's `briefing-prompt.md` in the prompt dir, else the built-in default in `src/default-briefing.ts`), fills `{briefing_path}` and `{lookback_hours}`, and builds the follow-up message.
- `src/prompt-approval.ts` — Owner approval of the supervisor prompt: the approved record (`prompt-approved.json` and a copy of the text in the state dir), `resolveActivePrompt` (the only way to read the prompt a check uses), prompt lint and size budget, self-review proposals under `<promptDir>/proposals`, bounded reads, and the line diff. Tests in `src/prompt-approval.test.ts`.
- `src/prompt-versions.ts` — Stored prompt versions (`supervisor-prompt-v<N>.md`; older `.txt` versions are still read, a name without an extension resolves to `.md` then `.txt`, and numbers are counted across both; the extension helpers `promptVersionLabel`/`isPromptVersionFile` are in `prompt-approval.ts`, and `promptVersionLabel`/`promptShortName` in `panel/logic.js`) and the owner actions that change the active prompt: open a version in the Orca editor, store a new version as a copy of the active one, review and switch, approve a proposal, review and approve what `current.txt` has, restore `current.txt`. Each approval takes the sha256 of the text the owner was shown and records the bytes it verified.
- `src/pr-review.ts` — Self-serve PR review core: `prReview*` settings validation, config/shim writer, secret scan, verdict classification, reviewer invocations, forge client, CI state machine, flock slots. Imports only `node:` builtins (Node runs it directly).
- `src/pr-review-run.ts` / `src/pr-review-cli.ts` — One review run with injectable I/O, and the shell entry the `mentat-pr-review` shim executes.
- `src/mentat-location.ts` — Where a project's briefing lives: `<main checkout>/.mentat/<project>.mentat`, excluded from git through the repository's local `.git/info/exclude`.
- `src/error-log.ts` — `createErrorLogger`: every UI-facing error goes to `orca.log` and a rotated, deduplicated `errors.jsonl` in the state dir. Panels and the editor report theirs with `reportError` (`panel/report-error.js`, `editor/report-error.js`) through `mentat.logClientError`; `src/client-errors.test.ts` fails on any catch site that does not.
- `src/protocol.ts` — Shared TypeScript interfaces between worker, panel, and editor.
- `src/worker.test.ts` — Unit and integration test suite.
- `src/pr-review.test.ts` — PR review tests (verdicts, settings, secret scan, CI state machine, mocked-fetch runs).
- `panel/` — HTML/CSS/ES-module UI (`index.html`, `app.js`, `views.js`, `mindmap.js`, `launch.js`, `supervisor.css`). `state-diagram.js` draws any state machine of the snapshot's `StateMachineView` shape as inline SVG (pure, no DOM); `session-detail.js` opens and closes the Agents tab's detail view and keeps keyboard focus across re-renders. `prompt-proposals.js` builds the Supervisor tab's Active Prompt card, Apply confirmation, prompt proposals, unapproved-prompt warning and diff as HTML strings (pure). `owner-briefing.js` builds the owner briefing card at the top of the Briefings tab as an HTML string (pure); `owner-briefing-actions.js` holds that card's state and sends its requests (`briefing.*` handlers).
- `editor/` — `.mentat` custom editor UI (`index.html`, `editor.js`, `editor.css`).

## Verification Commands
Run these from the repo root after any change:
- `orca plugin check .` — Validate manifest and custom editor loading.
- `orca plugin test .` — Run the full test suite (`src/worker.test.ts`).
- `orca plugin dev reload .` — Reload the dev plugin in the running Orca instance.
- `orca plugin validate .` / `orca plugin inspect .` — Verify manifest schema and permissions.

## Engineering Conventions & Guardrails
- **Cross-platform:** The plugin must run on Windows, Linux and macOS. Do not spawn POSIX-only tools (`flock`, `sh`, `free`, `/proc/*`) or shell scripts; implement locking, system metrics and file handling in Node, use per-OS state directories, and handle `.cmd` launchers and rename retries on Windows.
- **Portability:** Never hardcode usernames, local `/home/...` paths, machine-specific workspace UUIDs, hostnames, or org-specific project names. Resolve home/worktree IDs dynamically via Orca CLI.
- **Security & UI safety:** Escape all dynamic strings with `esc()` before inserting into `innerHTML`. Never use `window.confirm()` / `alert()` / `prompt()` (disabled in Orca plugin webviews); use in-DOM confirmation instead.
- **Orca CLI usage:**
  - Pass `--limit 2000` to `terminal list` and `worktree list` to avoid silent 200-item truncation.
  - Use `--to` (never `--status`) for `orca jira status set` and `orca linear status set`.
  - Use `--on <host>` (not `--environment`) when sending orchestration mail to paired remote hosts, and `--from <handle>` when calling `orchestration gate-list`.
- **Ticket & ledger safety:** Only close external tickets when `action === 'close'` is explicitly selected; never infer ticket closure from free-text substrings. Keep slow CLI/git calls outside `withFlock` and write state/index/`.mentat` files atomically via temp file + rename.
- **PR review tool:** `pr-review*.ts` must stay erasable TypeScript with `.ts`-suffixed relative imports and no imports of other plugin modules, because Node runs them without Orca's loader. Never print, log or persist the forge token, and keep empty/failed reviewer answers as `error`, never `clean` or `findings`.
- **Prompts:** Any supervisor prompt must preserve the `{cycle}` and `{completed_path}` placeholders.
- **Prompt approval:** Only an owner action in Mentat may make a prompt active. Read the prompt for a check through `resolveActivePrompt`, never from `current.txt` directly, and never tell the supervisor to write a prompt version or repoint `current.txt`; it writes a proposal. An approval is bound to exact bytes: the handler that shows text (or, for a stored version, its size and diff against the active prompt, the text itself being open in the Orca editor) returns its sha256, the handler that approves requires it and records the bytes it verified in memory. Never approve by file name with a second read, and never add a panel action that approves a file the owner has not been shown. The panel never takes a path for a prompt: `supervisor.openPromptVersion` takes a version name.
- **Briefing agent:** The briefing agent only reads and writes files in its briefing's folder: it never mails anyone. A task for the supervisor goes out only from Mentat (`briefing-runner.ts`), only for an assignment file named after a follow-up the owner sent, and is recorded in the thread before the mail is sent, so it is never sent twice. A briefing id from the panel is checked with `isBriefingId` before any path is built from it. The built-in briefing prompt must keep `{briefing_path}`.
- **Releases:** Bump `"version"` in `orca-plugin.json`, run `orca plugin check .` and `orca plugin test .`, commit, push `main`, and tag `v<version>`.
