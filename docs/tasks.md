# Mentat tasks

Mentat keeps the task list that agent sessions use, in one store that its own code can read. The agent
tools' built-in task tools are switched off and the Mentat MCP server takes their place, so a project's
leader (see the deterministic supervisor plan) joins tasks to the session driver's work items by code,
without asking a model what a session is doing.

Status (2026-12-30): built and tested in this repository: the store (`src/task-store.ts`), the five MCP
tools (`src/task-mcp.ts`, served by the existing `mentat` server), the join to the driver
(`src/task-join.ts`) and the Claude hook. The tools were run with each real agent tool
(Claude Code, Codex, Antigravity) and the hook with Claude Code on 2026-12-30, before the fixes of the first review
round. Not built: wiring the digest into the leader's check, and an Antigravity switch-off (decided against). What
is verified and what is not is listed at the end. Research was done on 2026-12-30 against
Claude Code (docs.claude.com pages named below), Codex 0.180.0 (source and a local run) and Antigravity
`agy` 1.6.5 (docs and its own transcripts).

The same server also has tools for tickets and pull requests, offered under the same condition:
[tickets-and-prs.md](tickets-and-prs.md).

## What is replaced, and what is not

Only tools that keep a **task list** are replaced. Tools that control processes or sessions stay: a task
store cannot do their work, and switching them off would remove a function.

| Agent tool | Task-list tools (replaced) | Kept (not task lists) |
|---|---|---|
| Claude Code | `TaskCreate`, `TaskGet`, `TaskList`, `TaskUpdate`, `TodoWrite` | `TaskStop` (stops a background shell, agent or teammate) |
| Codex | `update_plan` (off by default since 0.180, PR #41744) | subagent tools, goal tools, `exec_command`, `write_stdin` |
| Antigravity | `update_steps` | `manage_task` (background shell), `invoke_subagent`, `manage_subagents`, `schedule` |

`TaskOutput` no longer exists in Claude Code (removed in v2.1.277). Gemini CLI's `write_todos` and
tracker tools are not covered: Antigravity replaced the Gemini CLI on 2026-06-18 and Mentat installs into
neither.

## Parity matrix

Every field or behaviour of a replaced tool needs a counterpart. "Plan" is the bulk call that Codex and
Antigravity use and Claude's `TodoWrite` also is: the whole list is sent and replaces the old one.

| Behaviour | Claude Code | Codex | Antigravity | Mentat tool |
|---|---|---|---|---|
| Add one task | `TaskCreate` (`subject`, `description`, `activeForm`, `metadata`) | | | `task_create` |
| Read one task, with `blocks` and `blockedBy` | `TaskGet` | | | `task_get` |
| List tasks (id, subject, status, owner, blockedBy) | `TaskList` | | | `task_list` |
| Change status, text, `activeForm`, owner, metadata | `TaskUpdate` | | | `task_update` |
| Delete a task | `TaskUpdate` status `deleted` | | | `task_update` status `deleted` (kept as a hidden record) |
| Dependencies | `addBlocks`, `addBlockedBy` | | | `task_update` `addBlocks`, `addBlockedBy` (both sides kept in step; deleting a task removes its dependencies for good, and a deleted task takes none) |
| Replace the whole list | `TodoWrite` `todos[{content,status,activeForm}]` | `update_plan` `plan[{step,status}]`, `explanation` | `update_steps` `steps[{title,status}]` | `task_plan` (see mapping) |
| Statuses | `pending`, `in_progress`, `completed`, `deleted` | `pending`, `in_progress`, `completed` | `pending`, `in_progress`, `done` | `pending`, `in_progress`, `completed`, `deleted`; `done` is read as `completed` |
| Unblock dependents when a task completes | automatic | | | automatic in `task_list` and `task_get` (a blocker is open or not) |
| Hooks on create and complete (`TaskCreated`, `TaskCompleted`) | yes | | | none; the store is the single place, a hook can be added later |
| Share a list between sessions (`CLAUDE_CODE_TASK_LIST_ID`) | yes | | | every session in a project shares the project's list; a session's own tasks are those of its host, worktree and branch |

`task_plan` mapping: a step has `subject`, `status` and an optional `description` (its check) and
`activeForm`; `explanation` is stored on the list. A description or `activeForm` left out keeps what the
task has. The tasks are stored in the order of the steps, and lists show that order; a step keeps its
number when it moves. The agent tools' own names for the subject (`content`, `step`, `title`) are not accepted:
the tools they belonged to are switched off, and a name the model has to guess is refused with the list
of what the tool takes. A plan call only touches the calling session's own tasks (its host,
worktree and branch, below), never another session's. Tasks the plan no longer lists are marked `deleted`, as the old
list was replaced.

## What a task holds

One record per task, in `<state folder>/tasks/<project>.json`:

- `id`: a number as text, counted per project and never reused (a deleted task keeps its id).
- `subject`, `description`, `activeForm`, `status`, `owner`, `metadata`, `blocks`, `blockedBy`,
  `createdAt`, `updatedAt`: as in the agent tools.
- `scope`: where the task was made, worked out by the server and never taken from the caller:
  `host` (`local`), `project` (the repository's canonical name, as in `excludedProjects`),
  `worktreePath` (links resolved, as `canonicalPath` does) and `branch`.
- `workKey`: `${host}:${worktreePath}#${branch}`, the key of the session driver's work item for that
  branch (`src/driver-types.ts`, `WorkItem.key`). This is the join. A leader reads the tasks of a
  project, groups them by `workKey` and looks each up in `<state folder>/driver/sessions/` through
  `listRecords`: the session's state, PR and checks come from the driver, never from the task.
  **Known limitation of the key format, which the driver shares:** a `#` may stand in a path and in a branch name, so
  the worktree `/w/app` on `a#b` and the worktree `/w/app#a` on `b` have one key, `local:/w/app#a#b`. The driver's own
  records are keyed the same way and have the same ambiguity. The key is therefore used for the join and for nothing
  else: whose a task is, is decided by host, worktree and branch one by one (`isSameWork`). Where two pieces of work in
  the file share a key, or the record under it is about another worktree or branch than the task, the join gives no session and flags the task
  `ambiguous-key`.
- `createdBy`: the agent tool that made it (`claude`, `codex`, `agy`), for the owner's audit.

A task's status says what the agent *claims*; the driver's state for its `workKey` says what the facts
are. They are shown side by side and never merged: an agent's "completed" changes nothing the driver
decides.

A task whose `workKey` has no driver record is shown as having no live session. That is the "lost task"
case the register alone could not detect.

## Reading and writing

- The task tools are served by the existing `mentat` MCP server (`src/pr-review-mcp-cli.ts`), so no
  second entry is needed in the plugin's `.mcp.json` and `mcp_config.json`. The server is a separate
  process for each agent session. It lists the task tools only when `ORCA_CLI_COMMAND` and
  `ORCA_USER_DATA_PATH` are set, which Orca does for every terminal and chat session it starts (checked
  on this machine; the review tools are unchanged and still listed everywhere). The server works out the
  session's repository, worktree and branch from its own working directory (`sessionDir`), where Codex and Claude
  Code start it: the owner may have changed to another repository in an Orca terminal before starting the agent.
  Only when that directory is in no git work tree, or in a copy of the plugin (`<state folder>/agent-plugin`,
  `~/.gemini/config/plugins`, where Antigravity starts it), is the worktree in `ORCA_WORKTREE_ID` taken.
- When the session and the worktree of its terminal are in two known repositories, the tools that send something
  out (`tickets_publish` to GitHub, `pr_open`) refuse (`outwardProblem`). Tasks go to the session's repository.
- The store (`src/task-store.ts`) is plain Node (`node:` imports only, `.ts` suffixes), like the
  `pr-review*` files, because Node runs it without Orca's loader.
- Processes of several sessions write the same project's file, so every change is a read-modify-write inside a
  lock (`src/lock-file.ts`): read the file, change it, write it by temporary file and rename.
  - **The lock.** Each process that wants it puts down a claim, a file of its own named
    `<file>.lock.<process id>.<random>`, and then looks for other claims. It has the lock only when no other
    process that is alive has one; else it takes its claim back. No name is used twice, so clearing the claim of a
    process that has ended can never remove a claim made since: a late takeover removes nothing that is live. A claim
    counts as abandoned only when its process has ended or the machine was started since, never for its age: a
    suspended writer goes on where it stopped.
  - **The commit.** The last look (the claim is still there, the file has the very text this change was made from)
    and the rename are one step under a second lock of the same kind, `<file>.commit`. So also a writer whose first
    claim was removed by hand cannot overwrite a newer file: it stores nothing and says to call again. The
    text is compared and not a revision number, since that notices every change, also one made by hand.
  - **What is left.** Two processes could still write at once when one is taken for dead while it lives: when they
    share the state folder but do not see each other's processes (two containers, two machines), or when the clock is
    set forward by more than a minute in the milliseconds a claim is held; or when somebody removes both claims by
    hand in the middle of a commit. A program that edits the file without the lock is outside all of this.
  - A call waits at most 5 seconds for each lock and then names the process and its claim file. When that process id
    now belongs to another program, the owner removes the file.
- Every step of `task_plan` needs a status; a plan with one missing is refused whole. Metadata may have 8000
  characters with the keys the task has already.
- A project may have 500 open tasks (`pending` or `in_progress`). Completed and deleted ones do not count.
- The whole file is checked at every read and before every write (`src/task-file-check.ts`): the form of each task,
  its scope (a host, a worktree and this project) with the work key made from it, each number there once, `nextId` above all of them, each dependency on both of its tasks and none in a circle or
  on a deleted task. With one of these broken, a plan could take the place of another session's tasks.
- A file that cannot be read or is damaged by these rules is never replaced by an empty list. It stays where it is, and
  **every task call of that project is refused**, with the path and what is wrong in the refusal, until the owner acts:
  repair the JSON, or restore the file from a backup. Moving the file away also ends the refusals, but the
  list then starts again from task 1, so numbers used before come back.
- The leader's digest is code: `src/task-join.ts` (pure) takes the project's tasks and the driver's
  records and returns the rows by state. No model reads the files. A list too long for the digest is cut row by
  row, open tasks first, so that it hides no other work, and the last line counts every task left out. While there is room each piece of work gets its
  heading and one row at the least, however long they are, and one that does not fit does not end the digest.

## Switching the built-in tools off

Mentat does not edit the owner's agent configuration files. Each tool is switched off by the Mentat
plugin the agent already has installed, or reported when it is off already.

| Agent tool | Mechanism | Status |
|---|---|---|
| Claude Code | A `PreToolUse` hook in the plugin (`hooks/hooks.json`, script `hooks/block-builtin-tasks.mjs`) with matcher `TaskCreate\|TaskGet\|TaskList\|TaskUpdate\|TodoWrite`. It refuses the call and names the Mentat tool, only when `ORCA_CLI_COMMAND` and `ORCA_USER_DATA_PATH` are set and the plugin's MCP entry could start a server that has the task tools (its command resolves, its files exist); otherwise it lets the call go on. The same call made again within 10 minutes of its refusal is let through once (below). `permissions.deny` and `--disallowedTools` would also work, but they live in the owner's settings or on a command line Mentat does not control. | Script and registration tested here (`src/task-hook.test.ts`). Verified in a real `claude -p` run (below). |
| Codex | Nothing to write: `update_plan` is off unless `[tools.update_plan] enabled = true`. Mentat reports the setting when it can read it. | Verified for 0.180.0 with `codex debug prompt-input`. |
| Antigravity | Unknown. The documented `permissions.deny` rules name `read_file`, `write_file`, `command`, `mcp` and a few more, not `update_steps`. A plugin hook is possible, since plugins can bundle hooks. | Verified: only a user-level hook in `~/.gemini/config/hooks.json` blocks it (below). Not built. |

### What the Claude hook cannot know

A command hook is not told whether an MCP server is connected. Its input has the session id, the folder, the
tool and its arguments, and the path of the transcript; its environment names the plugin's folders. None of them
lists servers or tools, by Claude Code's hooks reference as read on 2026-12-30. The transcript of Claude Code
2.1.358 does record tool lists, but that format is not documented and is written late, so nothing here reads it.

So when the owner has switched the `mentat` server off, or it fails to start, the hook still refuses the built-in
tools. The refusal then says what to do: say that the Mentat tools are missing and make the same call again. The
hook lets that exact call through once, by a note in `<state folder>/builtin-task-refusals/`, and refuses the next
new call first again. Such a session keeps a task tool at the price of one extra call each time. The other side: an
agent that has the Mentat tools and repeats a refused call all the same gets the built-in tool for that call.

The same reference describes hooks of `type: "mcp_tool"`, which call a tool of a named server and fail without
blocking when it is not connected. The server itself would then give the refusal, which closes this gap. That is
not built: it needs a run in a real session first.

Disabling is global for the agent tool, as installing the plugin already is. That includes sessions the
owner starts by hand outside Mentat.

## What is verified and what is not

Real runs of 2026-12-30, each in a throwaway configuration folder (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`HOME`) with only the login copied in and deleted afterwards, on Claude Code 2.1.358 (haiku), Codex
0.180.0 and Antigravity 1.6.5, with `ORCA_*` set as Orca sets it:

- **Claude Code.** The plugin hook refuses `TaskCreate` in `claude -p` and the refusal text, which names
  the Mentat tool, reaches the model. Outside Orca (no `ORCA_*`) the server lists only the review tools
  and `TaskCreate` works. Inside Orca, asked to plan, the model called `task_plan` and not a built-in;
  the tasks were stored under the repository with the work key `local:<worktree>#<branch>`. Not run:
  an interactive session and a subagent. Claude Code 2.1 speaks the stateless MCP protocol, so it names
  itself in the `_meta` of every request and not at `initialize` (the server reads both).
- **Codex.** The server starts in the session's directory. Codex passes **none** of the environment to an
  MCP server unless the entry names it in `env_vars`, so without that the task tools would never be
  listed; the generated entry now carries `env_vars` (`MCP_ENV_VARS`), and a plugin `.mcp.json` with the
  key was installed with `codex plugin add` and worked: the model called `task_plan`. `update_plan`
  was not offered to the model.
- **Antigravity.** It passes the whole environment, but starts a plugin's server in the plugin's own
  folder, so there the session's worktree is read from `ORCA_WORKTREE_ID` (`<repository id>::<path>`,
  `sessionDir`); with that the work key was right. (That run was made when the variable came first for every
  agent tool; the order since then is tested here, not in a new run.) The model chose `task_plan` over its built-in
  `update_steps` once told the Mentat tools exist, but `update_steps` still works when called, and
  `permissions.deny` (`update_steps`, `UpdateSteps`) via `--settings` does **not** stop it. A
  `PreToolUse` hook with matcher `update_steps` in `~/.gemini/config/hooks.json` (the file Orca writes
  its own status hook into) does: the call was refused with the hook's text. A plugin install does not
  carry a hook there, so switching it off means writing that user-level file. The owner decided on 2026-12-30 not to build that: Antigravity sessions keep `update_steps` and rely on the `tasks` skill.

Not verified:

1. The Claude hook in an interactive session and in a subagent, and `permissions.deny` as a fallback. The repeat of
   a refused call is tested with the script alone: that a model follows the refusal text when the server is off
   has not been seen.
2. That a model prefers the Mentat tools when the prompt does not mention them and its own tool is not
   refused (Codex and Antigravity). The tool descriptions, the server instructions and the `tasks` skill
   are the only steering.
3. Claude Code's task files under `~/.claude/tasks/` and Antigravity's transcripts are observed, not
   documented formats. Nothing here depends on reading them.

Real runs need an authenticated agent tool, so they are done by the owner or with the owner's say-so,
with a throwaway `CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `HOME` as `docs/agent-plugins.md` describes.
