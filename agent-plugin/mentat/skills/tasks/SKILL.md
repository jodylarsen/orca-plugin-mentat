---
name: tasks
description: "Keep your task list with the Mentat task tools (task_create, task_get, task_list, task_update, task_plan) instead of the task or todo tool of your agent. Use whenever you plan work in steps, track progress, or are about to use TaskCreate, TodoWrite, update_plan or update_steps."
---

Inside an Orca session the `mentat` MCP server offers five task tools. They replace the task or todo tool built into your agent: Mentat keeps these tasks where the project leader and the owner can see them, tied to your repository, worktree and branch. Use them for every list of steps you keep; use no other task tool, even where it is still listed.

If the five tools are not listed, you are not in an Orca session, or the `mentat` server is not running: use your agent's own tool. If that tool is refused with a message that names the Mentat tools, do what the message says.

| You want to | Call |
| --- | --- |
| Add one step | `task_create` with `subject` (short, imperative) and, if useful, `description` and `activeForm` ("Fixing the login bug") |
| Send or revise the whole list at once (what `update_plan`, `update_steps` and `TodoWrite` do) | `task_plan` with `steps` in order, each `{subject, status}` with an optional `description` (the step's check) and `activeForm`, and an optional `explanation` |
| Start, finish or change a step | `task_update` with `taskId` and the fields that change; status is `pending`, `in_progress`, `completed` or `deleted` |
| Say one step waits for another | `task_update` with `addBlockedBy` (or `addBlocks`) |
| Read one step, with what it blocks | `task_get` |
| See the list | `task_list` (yours), or `task_list` with `scope: "project"` for every session's tasks in this repository |

## Rules

- Mark a step `in_progress` when you start it and `completed` only when its check passes, shown by output. Never mark a step completed because you believe it is done: the driver reads facts (commits, gates, the pull request) and the leader compares them with what you claim.
- Keep one step `in_progress` at a time.
- A step is a piece of work with a check, not a thought. Put the check in `description`.
- Your tasks belong to your own session: `task_plan` never changes another session's tasks, and a call cannot name a project, worktree or branch; the server works those out from where you run.
- A refusal comes back as a tool error with the reason. Read it, fix the call, and go on; do not fall back to another task tool.
