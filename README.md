# Mentat (`local.mentat`)

Self-contained Orca plugin that handles all backlog supervisor workflows and visualizes all agents and their relationships in an **expandable vertical mind-map** following the active Orca theme.

![Mentat Orca Plugin UI](docs/screenshot.png)

## Supervisor agent

On the Mentat tab, select the agent tool, model and reasoning effort that Mentat's own sessions run as (the supervisor, question sessions, the briefing agent and blocker evaluators), then choose **Save**. **Default** follows Orca at launch. Custom effort requires an explicit model. Changing tools resets both dependent choices. The header refresh button discards unsaved changes and refreshes the installed tools and models.

This choice is not a default for task sessions. Every check tells the supervisor to pick the agent tool, model and reasoning effort for each task itself, from what `orca agent installed` and `orca agent models` list on the target host.

Mentat saves the choice in `~/.local/state/orca-supervisor/mentat-launch.json` and passes it directly to the sessions it launches. Existing sessions and independent schedulers keep their settings.

## Self-serve PR review (`mentat-pr-review`)

Owner agents can run their own CI check and review loop from any worktree shell:

```sh
~/.local/state/orca-supervisor/bin/mentat-pr-review OWNER/REPO PR_NUMBER [--context FILE] [--ci-only] [--out DIR] [--result-file FILE]
```

1. It waits for CI on the PR's live head. If CI fails, errors or times out, it prints the failing statuses and job log tails and exits **2**. Action runs are matched to the head by `commit_sha` (Forgejo) or `head_sha` (Gitea).
2. It fetches the base...head diff from the forge, refuses to send it if it is empty, over the size cap, or contains a secret-shaped string or the forge token (exit **4**), then runs each configured reviewer read-only with no tools.
3. It writes each answer to `~/.local/state/orca-supervisor/pr-review/<owner>__<repo>-<n>-<head12>/<reviewer>.md` and exits **0** only when every reviewer's answer starts with "No findings." (a leading heading line is allowed), **1** on findings, and **3** when a reviewer failed, used or attempted a tool (including tool calls written out as text), gave no actual review, or returned an empty or unparseable answer. A reviewer whose answer is not a review is retried once before it counts as an error (timeouts and reviewers that cannot start are not retried). An error is never counted as clean or as findings.

New work and PR reviews start with up to ten fast whole reviews using Sonnet, GPT-6.2 Sol and Gemini Helium Low. A fast model sits out subsequent fast rounds after two consecutive rounds without a new Critical or High. Phase 2 restores the full team. Fix Critical and High findings before continuing. Mentat files Medium findings as issues and links them in a PR comment, during PR review or at `pr_open` for local work. Phase 2 uses Opus and the configured Codex and Google models. It starts with a fresh count. Set the fast limit to zero for the original process. For a standalone PR review, set `MENTAT_REVIEW_PUBLISH=yes` to allow issue publication. A pending issue stops the handoff until publication succeeds.

The **Review** tab of the panel holds the review process: which reviewers take part and how many a review needs, the adversarial stances put in front of their prompt, how many whole-PR rounds there are before reviews become delta reviews, how many delta reviews there are before the decision goes to the owner, and which severities block at each stage. The tool applies it at every run, refuses a whole-PR review past the round cap (it names the `--delta-from` to use; `--whole-after-cap` overrides), refuses a review of a further head once the cap on delta reviews is reached, until the owner allowed one more (`--delta-after-cap`), and after the verdict prints a `NEXT:` line that says what to do now. See [docs/review-process.md](docs/review-process.md).

### Reviewing work before a pull request exists (`--work`)

```sh
~/.local/state/orca-supervisor/bin/mentat-pr-review --work --repo-dir DIR [--base REF] [--context FILE] [--result-file FILE]
```

Work mode reviews committed work on a local branch, on any repository (also one whose forge the tool cannot read), with no forge call and no CI wait. It uses the forge token for one thing only, when a token file is configured: to keep the token out of what is sent to reviewers and out of what is stored. A token file that is configured and cannot be read, or a `prReviewTokenFile` setting that is no usable path, stops the run with exit **4**. In every mode that knows the token, it is also taken out of each reviewer's answer before the answer is written to `<reviewer>.md` or printed; the answer is classified on the text as the reviewer gave it.

- `DIR` is a folder of the worktree. The head is its `HEAD` commit. The base is `--base REF` (a branch, tag or commit id), else the default branch of `origin` (`origin/HEAD`, else `origin/main`, else `origin/master`). With none of them the run stops with exit **4** and asks for `--base`.
- What is reviewed is the diff from the merge base of base and head to the head. An empty diff stops with exit **4**. Uncommitted changes are not reviewed: one printed line says so when the tree has any.
- The repository is treated as hostile, since the agent under review wrote it: no git call runs a filter, hook, text conversion, external diff, file system monitor or pager of the repository, and `--base` may only be spelled like a ref.
- The secret scan and the size cap are those of a pull-request review, the configured forge token included. In the prompt, the author context and the diff each lie between delimiter lines that carry a token drawn for the run.
- The review process applies by itself. Whole rounds are counted for the repository and branch, and an earlier review counts only when the commits say it reviewed this work: its head is this head or an ancestor of it, and it was measured from this very merge base. So a review measured against another branch (`--base feature-a`), or against the commit before, is no round of a later review against the default base, and neither is a review of other commits under a reused branch name or a detached head. The same holds once the base has moved and was merged or rebased into the branch: the merge base is then another, the next review is a whole one, and the count starts again at 1 (a merge can undo a change of the base, and only the whole diff shows that). A delta review counts only when the review it started from counts, back to a whole one. Past the round cap the tool reviews only the changes since the head reviewed last that counts (the diff since that head plus the full text of the changed source files); with none, it reviews the whole diff. One printed line says how many earlier reviews under the branch name did not count. The caller passes no flag for this, and the `NEXT:` line never asks for one. The `NEXT:` line of a clean review names the base the head was measured against.
- Answers and `verdict.json` (kind `work`) go to `~/.local/state/orca-supervisor/pr-review/work/<repository>--<branch>-<id>-<head12>[-delta-<sha12>]/`. The repository is named `OWNER/REPO` from the URL of `origin`, else `local/<folder name>`. A detached head is reviewed under the branch name `HEAD`.

`--result-file FILE` (every mode but `--ci-only`) writes one JSON object at the end of every run, also one that stopped early: `{ exitCode, verdict, outDir, round, next, detail, head, base, baseRef, fromHead, scope, mode, answers, finishedAt }`. `verdict` is `clean`, `findings`, `error`, `ci-failed` or `cannot-run`, and `detail` gives the reason for the last three. `head` is the commit that was reviewed and `base` the commit it was measured from (the merge base in work mode, the base commit of a pull request, whose `head` is the one the forge named); `scope` is `whole` or `delta`, and `fromHead` the earlier reviewed head of a delta review. All five are `null` when the run did not reach the reviewers. `mode` is `work` (committed work) or `pr` (a pull request), and is left out then. `answers` holds each reviewer's answer of this run (`{ reviewer, verdict, text, withheld }`); an answer that holds the forge token or what looks like a secret has no text and a reason in `withheld`, and its verdict is unchanged. `finishedAt` is when the run ended, in milliseconds since 1970. A file left at `FILE` by an earlier run is removed before the run starts, so a run that is killed leaves no result; when it cannot be removed the run stops with exit **4**. While the run goes on, `FILE.alive` is rewritten every few seconds. `FILE.done` holds the time the run ended and is written right before `FILE`.

For a pull request, `--auto-delta --repo-dir DIR` makes the tool pick the same way instead of stopping at the round cap: a delta review from the head reviewed last when `DIR` holds both commits and one leads to the other, else the whole pull request, with a line that says why.

### For agents: the `mentat` MCP server

Agents get the review from inside their session through an MCP server over stdio, with no dependency:

```sh
node --use-system-ca src/pr-review-mcp-cli.ts --config ~/.local/state/orca-supervisor/pr-review.json
```

It offers two tools, described for agents in the `review-work` skill (`agent-plugin/mentat/skills/review-work/SKILL.md`):

- `review_work` takes `repo_dir` (absolute path of the worktree), and optionally `base`, `pr` (`{ "repo": "OWNER/REPO", "number": N }`, which runs the pull-request flow with `--auto-delta`) and `context` (up to 4000 characters). It starts the review tool as a process of its own and returns at once with `{ run_id, status: "started" }`. `repo_dir` must lie in a git work tree. With `pr`, `repo` must be the repository that `origin` of `repo_dir` names (letter case aside); a folder whose `origin` names none is refused.
- `review_result` takes `run_id` and `wait_seconds` (0 to 50). It returns `{ status: "running" }`, or `{ status: "done", verdict, round, next, head, base, base_ref, from_head, scope, answers, detail }`. `head`, `base`, `base_ref`, `from_head` and `scope` are those of the result file: the agent compares `head` with `git rev-parse HEAD` before it calls anything reviewed. `answers` holds each reviewer's text of that run (cut at 20,000 characters, with a line that says so), taken from the run's own result, so a later run on the same head does not change it. An answer that holds what looks like a secret is withheld and named in `detail`; the verdict stays as classified.

Each run has a folder `~/.local/state/orca-supervisor/pr-review/mcp-runs/<run_id>/` (owner only) with the context, the review's output log and its result file. The review goes on when the agent session restarts its MCP servers, and `review_result` works from the folder alone. A run whose process is gone without a result is reported as `cannot-run`. A work tree under review cannot be reviewed a second time while the first run is going, whichever of its folders is named; one server starts at most 4 reviews at once; and run folders are removed after 7 days. A line of input longer than 1 MiB is dropped and answered with a JSON-RPC error, and the server reads on. The server speaks the MCP revisions with an `initialize` handshake (2024-11-05 to 2025-11-25) and the 2026-07-28 revision without one.

Configure it in Mentat's plugin settings (all `prReview*` keys): the Forgejo/Gitea API URL, the path to a token file, and the command (and optional model) of each reviewer CLI you want (Codex, Claude Code, and an agy-compatible Google CLI). Empty reviewer commands are disabled. Concurrency slots, CI wait, no-CI grace, poll interval, reviewer timeout and diff cap have defaults. Mentat mirrors these settings into `~/.local/state/orca-supervisor/pr-review.json` (mode 0600, no secrets) and writes the shim each time its settings load. The token is read inside the review process only. The shim needs Node 22.18+ on `PATH` (or set `MENTAT_NODE`) and runs it with `--use-system-ca`, so a forge behind an internal CA in the OS trust store works.

The same forge URL and token file also let the server's `pr_open` and `tickets_publish` tools work with a repository on that Forgejo forge ([docs/tickets-and-prs.md](docs/tickets-and-prs.md)). Two settings limit them there, and both are off by default: `prOpenForgeUser` (the login the token must belong to) and `prOpenMaxOpenPrs` (how many open pull requests that account may have in a repository). They do not apply to github.com.

## Agent plugins

Mentat has a plugin for coding agents (`agent-plugin/`): skills for working unattended and the
review tools. When Mentat starts, it installs that plugin into Claude Code, Codex and Antigravity,
each when its command is on PATH, and keeps it current. This changes those tools' user-level
configuration; the setting **Install the Mentat plugin into agent tools** switches it off. The
Review tab's **Agent plugins** card shows each tool's state and has Install, Reinstall and Remove
per tool; a tool you remove the plugin from, on the card or with the tool's own command, stays
without it until you install it there again.
The tools read the plugin from a copy in Mentat's state folder, which stays in place when Mentat is
updated. Commands, files and limits are in [docs/agent-plugins.md](docs/agent-plugins.md).

## Features
- **Expandable Vertical Mind-Map**:
  - The Agents tab includes working subagents in the total and working counts. Project and session details show the subagent breakdown. Orca must report a live roster for that session. If the roster cannot be verified, the tab flags incomplete counts and keeps the reported session state. A parent whose own turn ended counts as idle while its children work. Subagents share their parent session and add no independent coverage or driver targets.
  - Hierarchy: `User -> Orca Backlog Supervisor -> Projects -> Coordinators / Agents -> Supervised Workers`
  - Responsive layout: top-down vertical SVG/HTML graph in wide panels and indented outline tree in narrow sidebars
  - Relationship arcs: live `dispatch`, `mail`, `decision_gate`, and `blocker` edges with collapsed-node edge bubbling
  - Node inspector with quick `Focus in Orca` and `Send dispatch / mail`
  - **Show Active** (on by default) keeps only the projects and sessions that are working or need attention. While it is on, a project in the `excludedProjects` setting and a project hidden from Orca's sidebar (`orca repo hide`, read from `hiddenAt` in `orca repo list`) are left out with their sessions and links, even when a session in them is working. Turn it off to see them, tagged `excluded` and `hidden in Orca`. A project set up on several hosts counts as hidden only when every copy is hidden and every host could be read; if a host's list fails, the project stays shown. A session goes by the project it belongs to: a worker of a shown project whose coordinator is in a left-out project is drawn under its own project, and a worker of a left-out project is left out wherever it is nested. Agents in a hidden folder are grouped under `Hidden Folder Agents` and left out the same way
- **Session state diagram**:
  - Click a session on the Agents tab (or focus it and press Enter or Space) to open its detail view. Only the keyboard moves focus into the view; a click leaves it where Orca puts it. It shows the session's state machine as a diagram: every state, the allowed changes as labelled arrows, and the current state marked with a second border and the word "current"
  - It also says what the current state means, which state the session came from and when Mentat saw the change (kept in memory since the plugin last started), and lists what puts a session in each state
  - Escape or the close button closes the view and returns focus to the session. The view follows the session while it is open
  - The states, their labels and the rules that derive them from Orca's agent status live in one definition, `src/session-states.ts`
- **Supervisor Clock & Precheck**:
  - Enforces OS-level `flock` on `~/.local/state/orca-supervisor/clock.lock`
  - Each Mentat wake (see [GLOSSARY.md](GLOSSARY.md)) sends at most one of: the `/compact` owed by the last self-review, a self-review every N wakes (default 50, set on the Supervisor tab or in settings), or the next check
  - Active supervisor precheck parity (`orca-backlog.md`, automation runs, active supervisor panes)
- **Briefings, Blockers & OpenProject Coverage**:
  - `flock`-protected `briefings/ledger.jsonl` (`sent`, `answer`, `block`, `reported`)
  - Copyable consolidated hourly digest
  - Read-only evaluator launch on new blockers
  - Multi-host (`local` + paired hosts) coverage & OpenProject plan mapping
- **Owner briefing** (see [Owner briefing](#owner-briefing)):
  - A briefing agent writes a short briefing for the owner, on demand or every N hours, shown at the top of the Briefings tab
  - Follow-up questions are answered under the briefing; work the owner asks for is shown as a proposed task and mailed to the supervisor only when the owner sends it
- **Session driver** (see [Session driver](#session-driver)):
  - Watches every local worker session and works out from git, the forge, reviews and gate results what its work still needs
  - In act mode, sends an idle session its next step and runs the quality gates you approved
- **Opening links and files** (panel and `.mentat` editor):
  - Links open only over https, on github.com, tracker hosts, or hosts listed in the `allowedLinkHosts` setting (`host`, or `host:port` for a non-default port)
  - Files open only from local Orca workspace folders, `~/Developer/<project>` of a project Mentat knows, and the plans, briefings, reports and prompt folders; other files under `~` (for example `~/Notes`) are refused

## Before reloading

Orca loads a development plugin straight from its folder, so an error in the working tree stops the running supervisor clock. Run the check before reloading or merging into the folder Orca has loaded:

```bash
./scripts/check.sh
```

It validates the manifest, syntax-checks the panel and editor scripts and runs the tests (which load `src/worker.ts` and call `activate()`). It does not talk to the Orca app.

## Answers and tickets

- A tracker ticket is commented on only when an answer carries the explicit action **Proceed** or **Close**, and its status changes only on **Close**. Free text never changes a ticket.
- A ticket can be updated from a project when its tracker scope matches that project, or when that project's ledger holds a `block` for that exact id.
- A **Close** is refused when the generated blocker document did not offer it for that item, and when Mentat cannot read its record of what the document offered. Refresh the blocker document and try again.
- Sending mail, answering and blocking need a second press on the same button, at least 0.7 s after the first.

## Supervisor home

The supervisor session runs in a git repository called the supervisor home,
`<home>/.mentat/supervisor` (`.mentat/supervisor` under your home folder). At
startup Mentat, without holding anything up and without failing when something
goes wrong (errors go to the error log):

- **Creates it when it is not a git repository.** `git init` on branch `main`;
  the first commit holds only `README.md`; the second holds `.claude/settings.json`
  (a generic, locked-down permission profile for the supervisor), `.gitignore`
  and `prompts/.gitkeep`. `.claude/settings.local.json` (an empty object) is
  created for your machine-specific permissions and is gitignored. Existing files
  are never overwritten and an existing repository's history is never touched,
  with one exception: a committed `.claude/settings.json` that holds a profile an
  earlier Mentat shipped is replaced with the current one in a commit of its own
  (`chore: update the supervisor settings to the profile of this Mentat`), so keep
  your own rules in `.claude/settings.local.json`, which is never touched. When
  that file has changes you have not committed, or was never committed, it is left
  alone and the error log says why.
- **Registers it with Orca** (`repo add --path <dir> --kind git`), matched by real
  path, never by name, and only when it is not registered yet.
- **Launches the supervisor there** by default (the main worktree of this
  repository, found by path). The **Session** picker in the Clock & Precheck card
  changes that: it lists every project in alphabetical order with its connected
  sessions. Pick a session and the wakes use that session only (when it is gone
  the wake is skipped with a warning, and you pick again). Pick a project and
  the wakes use an agent session in that project's own worktree called `mentat`;
  Mentat creates the worktree (`orca worktree create --name mentat`) and
  launches the session when either is missing. The choice is the
  `supervisorTarget` setting. The older `supervisorProject` setting is not
  carried over, because it meant the project's main worktree: pick again.
- **Commits what changed in it**, as `Mentat <mentat@localhost>`, when the prompt
  folder is inside the repository: after a self-review (`chore: supervisor
  self-review after check #<n>`) and after you approve, reject or switch a prompt
  in the panel. Only the prompt folder is staged (never the rest of the repository), only when git's top level is this folder, and only when the tree is dirty. Mentat's state folder (including the
  approval record) is never committed, and Mentat never approves a prompt itself.

The supervisor profile is deliberately an orchestrator's: it allows the Orca CLI
(including `orca agent launch`, so the supervisor can delegate work to new agents)
but denies editing, shell tools and merging. It allows `gh pr merge` nowhere (add
it to your gitignored `.claude/settings.local.json` if your supervisor should
merge) and `python3` only for `~/.mentat/supervisor/scripts/orca-sup/sup.py`.
Because it denies writing files, the supervisor records a finished check with the
`check_complete` tool of the `mentat` MCP server (`src/check-mcp.ts`, offered inside
Orca, the one MCP tool the profile allows): it writes Mentat's `completed` counter
through a temporary file and a rename, only for the check Mentat sent last and only
from the session Mentat sent it to (by its Orca terminal handle), and takes no path. A prompt version that does not name the tool gets a line saying so in every check.

Your git configuration is neither read nor changed; every commit sets its identity
on the command line.

## Supervisor prompt versions

The supervisor cannot change its own prompt. Its periodic self-review may write
a proposed prompt to `proposals/` inside the prompt directory; it goes live
only when the owner approves it. An approval is always for exact bytes: the
worker sends a sha256 with what it shows the owner, the panel sends it back,
and a file that changed in between is refused ("changed since you viewed it").

**Prompt folder.** The prompt directory is `<home>/.mentat/supervisor/prompts` (the
legacy `<home>/prompts/orca-supervisor` is kept while it exists and the new
folder holds no prompts yet) unless the `supervisorPromptDir` setting names another: an absolute path, or one that
starts with `~/` (your home folder), for example a folder inside a git
checkout. It may be a symlink, and `current.txt` may be a relative link inside
it. The setting also holds `proposals/` and `briefing-prompt.md`. Leave it
empty for the default. A value that is refused is logged and shown as a warning
in the panel footer, and the default is used: a relative path, the home folder or
a folder that contains it, Mentat's state folder or a folder that contains it,
`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.config`, `~/.kube`, `~/.docker`, `~/.netrc`,
`~/.password-store`, `~/.local/share/keyrings` (and `AppData` on Windows,
`Library/Keychains` on macOS), anything inside them, a folder that contains one of
them (so `~/.local/share` is refused, `~/.local/share/prompts` is not), a system
folder, or a link that leads to any of these (also when the folder does not exist
yet, or the link points nowhere). A path that cannot be followed, such as a link
loop, is refused. On Windows, spellings that can hide where a folder leads are
refused too: `\\?\` and `\\.\` paths, a UNC path to this machine (`localhost`,
a `127.x.y.z` or numeric address, `ipv6-literal.net`) or to a `$` share, `:`
stream syntax such as `::$INDEX_ALLOCATION`, 8.3 short names such as `PROGRA~1`,
and a name ending in a dot or a space. A change applies at once, with no restart. The approved record stays in
the state directory and is not moved, so a folder whose `current.txt` differs
from the approved text shows the warning below until the owner approves it.
Mentat does not copy or move any file. Scripts outside Mentat that read the old
folder (for example a `~/scripts` helper) must be updated separately.

- **Supervisor tab.** Proposals are listed under the prompt version picker.
  **View** shows the text and a line diff against the active prompt.
  **Approve** works only for the proposal that is open; it stores that text as
  the next `supervisor-prompt-v<N>.md` and makes it active. A proposal file
  may be `.md` or `.txt`. **Reject** moves
  the file to `proposals/rejected/`.
- **Viewing and editing a version.** The panel does not show the prompt text
  of a stored version. **View** opens the selected
  version in an Orca editor tab. Orca picks the editor by file extension:
  versions are stored as `supervisor-prompt-v<N>.md` and open in the markdown
  editor. A version stored earlier as `.txt` still works everywhere and opens
  as plain text. Numbers are counted across both extensions, so a number is
  never used twice. Among `.md` files only `supervisor-prompt-<name>.md` and
  `v<N>.md` are listed as versions, so notes kept in the prompt directory are
  left alone. The pointer to the active version is still named
  `current.txt`, whatever it points to. **New version**
  stores a copy of the active prompt as the next version and opens it; the
  copy is neither active nor approved. Nothing saved in the editor is used
  until it is applied. **Apply** is enabled once the selected version was
  opened with View in this panel session. Its first press reads the file as
  saved on disk and shows which version, how many characters, and the line
  diff against the active prompt; **Confirm apply** then makes exactly those
  bytes the active prompt. An empty version or one without `{cycle}` and
  `{completed_path}` is refused. Editing the active version's file raises the
  `current.txt` warning described below.
- **Size budget.** A proposal is refused when it is empty, lacks `{cycle}` or
  `{completed_path}`, or is over `promptMaxChars` (default 16384). If the
  active prompt is already over the budget, a proposal is accepted only when
  it is smaller than the active prompt. A version the owner wrote can be
  applied over the budget; the confirmation says so. No prompt file over 400 kB is read, and a change
  with more than 5000 diff lines cannot be approved from its view.
- **Approved record.** Mentat keeps the approved file name and its sha256 in
  `prompt-approved.json` in the state directory, with a copy of the text. The
  first time Mentat runs with no record, it records what `current.txt` points
  to then, or the built-in default when there is no `current.txt`; nothing
  that appears later is adopted.
- **When `current.txt` does not match the record** (it points to another
  file, the approved file was edited, or it is missing), checks keep using the
  approved text and the panel shows a warning. From the warning the owner can
  review what `current.txt` has now (text and diff, then approve it), or
  restore `current.txt` to the approved version. A prompt edited by hand
  outside Mentat needs one of these steps too.
- **Built-in default.** It has no file, so **View** opens a copy,
  `supervisor-prompt-default.READ-ONLY-COPY.md` in the state directory; edits
  to the copy have no effect. Applying the default removes the `current.txt` link. A
  `current.txt` that is a file of its own is kept as
  `current.txt.replaced-<time>.bak` in the prompt directory.

## Owner briefing

Mentat has a second agent beside the supervisor: the **briefing agent**. It
writes a short briefing for the owner (what needs them today, what changed in
the supervised projects' repositories, tickets completed, overall progress,
and what it could not check), answers follow-up questions about it, and
proposes tasks for the supervisor when the owner asks for work. It is off
until the owner uses it.
The words used here are defined in [GLOSSARY.md](GLOSSARY.md).

The **Briefings** tab shows the owner briefing above the per-project
briefings:

- **The briefing.** The newest briefing with text, when it was produced and
  the status of the newest briefing run (running, completed, failed, timed
  out). A list holds the last ten; picking one shows it with its thread.
- **Run now** starts a briefing run. It is refused while one is in progress. A
  briefing run that has written no briefing after 30 minutes ends as timed
  out; a briefing that arrives later is still shown.
- **Frequency.** Off (the default), or every N hours (24 is daily); this is
  the `briefingEveryHours` setting. Scheduled briefing runs are started by the
  built-in clock, so the clock must be running; the interval counts from the
  start of the last briefing run, and a briefing run missed while the clock
  was off happens once, not once per missed interval.
- **Prompt.** The built-in default names no machine, account or organisation.
  **Edit prompt** creates `briefing-prompt.md` in the prompt directory as a
  copy of the default and opens it in the Orca editor; from then on briefing
  runs use that file as saved (there is no approval step and no version
  history). **View prompt** opens the prompt in use: your file, or a read-only
  copy of the default. Delete the file to return to the default. The prompt's
  placeholders are `{briefing_path}` (the file the briefing is written to) and
  `{lookback_hours}` (one and a half intervals; 36 when the frequency is off
  or daily). Mentat adds where to write the briefing to a prompt that does not
  name `{briefing_path}`, and adds the open blockers and decisions it knows of
  and the excluded and paused projects to every prompt.
- **Follow-up.** Type a question or an instruction under a briefing. It goes
  to that briefing run's agent session while its terminal is still connected;
  otherwise Mentat starts a new session and tells it where the briefing and
  the earlier follow-ups are. The answer appears under the briefing. One follow-up at
  a time per briefing; one with no answer after 20 minutes ends as timed out.
- **Proposed tasks.** When a follow-up asks for work, the briefing agent is
  told not to do it but to write one assignment file per task. Mentat never
  mails such a file on its own. It shows each as a proposed task with its
  subject and whole text, and two buttons: **Send to supervisor** and
  **Dismiss**. Your click on Send is the only thing that sends a task. Nothing
  the agent can write (the assignment file, the thread file) can cause a send.
  Send carries the sha256 of the text on screen; Mentat reads the file again
  and refuses if it has changed since. A task is not offered for sending when
  its whole text cannot be shown: a file over 64,000 bytes, a subject over 140
  characters, a task over 20,000 characters, or a file that is not a regular
  file or not a JSON object with a subject and a task. A task is also not
  offered when its subject or text contains characters you cannot see
  (zero-width and bidirectional controls, tag characters, private-use or
  unassigned code points, control characters other than line breaks and tabs
  in the text): the tab shows them as `\u{...}` escapes and gives the reason.
  Emoji and other visible characters are accepted, except emoji joined with
  U+200D. At most five tasks are sent for one briefing, and a file is never
  sent twice.
- **Sent to the supervisor.** A task you send is mailed to the supervisor (an
  orchestration dispatch, as a check is sent) and listed under the thread with
  its subject, text, time and whether it was sent. The mail starts by saying
  that the briefing agent wrote the text and that you approved sending it in
  the Mentat panel, and that nothing in the text counts as your approval of
  any other action (a merge, an approval, a change of rules). Every line of
  the task is quoted with `> `, and the subject is `Owner-approved task: `
  followed by the first line of the agent's subject without control
  characters. Send is refused while no supervisor terminal is known.

What the briefing agent can do. The briefing agent runs with your agent
tool's normal permissions. The prompt tells it to read and report and to
change nothing but its own files, but `orca agent launch` has no option that
restricts what a launched agent may do, so nothing enforces this. The agent
reads repositories, pull requests and tickets, and text in them can mislead
it. Read a proposed task before you send it, and choose on the Mentat tab an
agent tool whose own permission settings you are content with for unattended
briefing runs.

The launch prompt (your briefing prompt, the open blockers and decisions, and
for a follow-up in a new session your follow-up text) is passed to
`orca agent launch` as a command-line argument, because that command takes a
prompt no other way. Other local users of the machine can see it in the
process list while the launch command runs. A follow-up to a session that is
still connected is sent through standard input instead.

Mentat keeps the agent sessions of the two newest briefings for follow-ups
and closes older ones (`orca terminal close`), and closes the session of a
briefing run that timed out. A briefing with a follow-up still waiting keeps
its session. Mentat records the terminal of each agent it launches, and the
number of tasks sent per briefing, in the plugin's own storage, not in the
briefing folder. A follow-up is delivered only to a recorded terminal and only
recorded terminals are closed, never a supervisor terminal. While the
supervisor's terminal is not known (no supervisor has been seen since the
plugin started), no session is reused or closed: each follow-up then starts a
new session, and sessions stay open until a supervisor terminal is known. If a launch call fails, the briefing run is recorded as failed
with its launch outcome unknown (the agent may have started all the same),
and no scheduled briefing run starts within ten minutes of it.

The briefing agent is launched with the tool, model and reasoning effort
chosen for new agents on the Mentat tab, in the home folder workspace.
Everything is stored under `briefings/owner/` in the state directory:
`state.json` (the briefing runs), and per briefing `<id>.md` (the briefing),
`<id>.thread.json` (follow-ups and the tasks sent) and `<id>.outbox/` (the
agent's answers and assignment files; a sent file is renamed `.taken`, a
dismissed one `.dismissed`). The agent can write to this folder, so Mentat
treats the thread file as a record for display and never as permission to
send anything.

## Session driver

Worker sessions often stop with work left: a commit not pushed, a pull request
not opened, a failed CI run. The session driver finds these from facts (git,
the forge, review verdicts, its own gate results), not from what the agent
says, and tells the session the one step to take next. It calls no model and
does not need the supervisor clock. The design is in
[docs/session-driver.md](docs/session-driver.md).

It starts in **observe** mode: it shows every session's work on the **Driver**
tab, records what it would do, and sends nothing. With `driverMode` set to
`act`, it submits the next step directly in the idle local worker's terminal
for projects in `driverActProjects`. If Orca cannot confirm the turn started,
the driver holds the same step to avoid a duplicate. Native chats have no terminal.
They remain visible and can run approved gates with `driverDriveChats` enabled. The driver must identify
the supervisor to keep it protected. It never merges, pushes, answers a
permission prompt, or starts or closes a session.

**Project rules.** What finished means in a project, and which commands check
it, goes in `~/.mentat/driver-projects.json`, or the file you name in
`driverPolicyFile`:

```json
{
  "schema": 1,
  "projects": {
    "example": {
      "base": "main",
      "criteria": ["committed", "gates-pass", "pushed", "pr-open", "ci-green", "pr-merged"],
      "gates": [
        { "id": "lint", "kind": "lint", "argv": ["npm", "run", "lint"] }
      ]
    }
  }
}
```

No command in it runs until you press **Approve** on the Driver tab, which shows
every command. After any change to the file the last approved copy stays in
force until you approve again.

**Pull requests and CI.** For Forgejo or Gitea the driver uses the address and
token file of the [PR review](#self-serve-pr-review-mentat-pr-review) settings.
For GitHub it uses `GH_TOKEN` or `GITHUB_TOKEN` from the environment Orca was
started with. Without a token, pull requests count as not known, and work that
needs one is not called finished.

**Turning it on:**

1. Leave it in `observe` for a few days and compare what it would send with what
   you type yourself.
2. Set `act` with one project in `driverActProjects`, and `driverRunGates` off.
3. Approve the project rules and turn `driverRunGates` on.
4. Add projects.

The driver does not ask for merges. Work that is ready is shown as waiting for a
merge. To have it ask, turn `driverNudgeMerge` on. It checks a review only when
`review-clean` is among a project's criteria, which it is not by default.

With `driverVerifyRetirement` on, the driver checks that a merged session, its
worktree folder and its Orca registration are gone. After a confirmed request
it can ask once more after an hour, subject to the same safety checks. A
worktree left behind is flagged for follow-up.

Turn on `driverPairedHosts` with `includePairedHosts` to see idle worktrees on
paired hosts. The supervisor check flags enabled projects for verification on
their own host. The local driver sends no remote nudges or git commands.

Work the driver has no further step for is listed on the Driver tab. In
`act` mode, for the projects in `driverActProjects`, it is also notified once
and added to the supervisor's next check.

## Asking the owner

Mentat tries to ask the owner fewer questions without letting the supervisor
do anything more. The built-in prompt carries an **ask policy** (step 6), and
custom prompt versions get it appended unless `askPolicyForCustomPrompts` is
off:

- **Look up before asking.** Search the whole ledger and every brief for the
  item and for each PR, branch and ticket it names. Act on an earlier answer
  instead of asking again; re-ask only when a fact changed, under `<ID>-R2`.
- **Decide and report.** When an existing rule, an earlier answer or a
  standing default settles a choice, or the only sensible option is to wait,
  the supervisor acts within that authority and reports the rule it used.
- **Batched questions.** Non-urgent questions wait for the next batch. By
  default batches go out hourly from 07:30 to 22:30 local time (07:30, 08:30,
  ..., 22:30); anything arising after the last batch waits for 07:30 the next
  day. Urgent items (security exposure, data-loss risk, live outage, a
  deadline today) are asked at once, at any hour. Settings: `askDigestEnabled`,
  `askDigestStart` and `askDigestEnd` (`HH:MM`, 24-hour, local time; the end
  must be later than the start), `askDigestIntervalMinutes` (15-720). Times
  are local wall-clock times, so they stay put across daylight-saving changes.
  A batch goes out with the first check in its grace period (at least 15
  minutes, or one clock interval if longer, never more than the batch
  interval); a batch no check reached in time is skipped, not sent late. The
  check that carries a batch records it in
  `~/.local/state/orca-supervisor/ask-digest`.
- **The supervisor never asks, and Mentat hands the questions out.** When a
  batch is due (or at every check with the digest off), Mentat itself gives each
  open question that has a complete brief to the session that asks it: a
  question raised by a session that is still connected is mailed to that
  session; every other one (across tasks or projects, or its session is gone)
  goes to one new session that Mentat starts in the supervisor's own project and
  worktree. Mentat quotes the supervisor's brief and records the question as
  sent only after the hand-out succeeded, so a failed one goes out with the next
  batch. A question is held back, and the check says why, while its brief is
  incomplete, its project has no plan file, its project or agent is paused, you
  put it on hold, or it names the same PR or ticket as an item you already
  answered (the supervisor reads that answer first). With the digest off, a
  project also waits one hour after its last hand-out. The asking session reports the
  owner's answer to the supervisor, which records it. The supervisor hands a
  question out itself only when it is urgent.

Each check also lists **possible earlier answers**: pending decisions that name
the same PR (`owner/repo#N` or a PR URL) or ticket (`OP123`, `ABC-12`) as an
item the owner already answered. The `.mentat` briefing shows the same list.

### Standing defaults

The owner can write per-project defaults for routine choices they always answer
the same way, in `~/reports/orca-plans/defaults/<project>.json`:

```json
[
  { "id": "ticket-waves", "rule": "File epics and the first wave of tasks; file later tasks as each gate opens.", "since": "2026-12-23" },
  { "id": "ci-image-order", "rule": "Sequence CI image work after the runner it needs is working." }
]
```

Each check and the `.mentat` briefing list them. A default whose rule mentions
a reserved kind of authority (merging, approving, deploying, spending,
credentials, permissions, deleting, closing, restarting and similar) is
**refused** and reported, never applied: that authority belongs in the owner's
own rules, not in a file any agent on the machine can write. The supervisor is
told never to write or edit defaults itself, only to propose them in a brief.

## Settings tab

The **Settings** tab lists every setting in groups (supervisor session, clock, questions, prompts, scope, driver, pull request review), with its text and limits from `orca-plugin.json`. Edit a value and press **Save**; a value the setting's rules refuse is not stored and the reason is shown. A change that names a program to run, a file to read, a host to contact, what the session driver may do, or a limit on opening pull requests waits for a second press of Save. The session picker settings (`supervisorTarget`, `supervisorTerminal`, `automationId`) are shown but changed where Mentat sets them.

## Settings from the command line

Mentat's settings can be read and changed without Orca's settings screen:

```sh
orca plugin dev request <plugin-key> mentat.getSettings --json
orca plugin dev request <plugin-key> mentat.setSetting --data '{"key":"prReviewForgeApiUrl","value":"https://forge.example/api/v1"}' --json
orca plugin dev request <plugin-key> mentat.setSetting --data '{"key":"prReviewTokenFile","value":"~/.config/example/token"}' --json
```

Both requests answer only the command line. Mentat's own panel and editor are
refused, because neither needs them. That closes these two requests only: Orca
also gives a plugin's own pages direct access to its settings. Do not pass `--panel`: it
makes the request look like one from a panel. The requests exist in every copy
of Mentat, but Orca's command sends requests only to a plugin loaded with
`orca plugin dev load`, not to an installed one.

`mentat.getSettings` lists every setting with its type, default, stored value
and whether that value is valid, and the `problems` found. Orca may report the
default as the stored value of a setting nobody changed.

`mentat.setSetting` changes one setting. `supervisorTarget` and `driverMode`
change the way they do in the Mentat panel: a session that is not connected is
refused, and the mode is written in the driver's journal. It answers
`{ "ok": true, "key", "previous", "value" }`, or `{ "ok": false, "error" }` when
the setting does not have the value asked for. That is not always "nothing
changed": somebody else may have changed it meanwhile, or a store may have
failed halfway, so read it again with `mentat.getSettings`. **Check `ok`:** a
refusal is an answer, so the command itself still succeeds. A value is never corrected: a number must be a
number (`30`, not `"30"`) within its range, and an unknown key is refused.
`clockEnabled` also fails when another clock holds the clock lock, because
Mentat then sets it back to `false`. A `note` in the answer means that the value
is stored but not in force, and says what Mentat uses instead or why it could
not take the value up.

For `prReviewTokenFile` the path of the file is stored, never its content; do
not put a token in any setting. A stored value there that is no path is not
shown. A password in a URL is redacted in answers and in the log.

## Error log

Every error the panel or the `.mentat` editor shows, and every snapshot warning
(Orca CLI failures, truncated lists, unreadable briefing or decision files, a
corrupt `paused.json`), goes to `orca plugin logs local.mentat` and to
`~/.local/state/orca-supervisor/errors.jsonl` as `{at, source, message}`.
The file rotates at 512 KiB, keeping one older file (`errors.1.jsonl`). A
warning that every refresh reports again is logged once until it clears.
