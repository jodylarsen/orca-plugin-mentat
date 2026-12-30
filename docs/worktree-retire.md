# Retiring finished worker worktrees

`mentat.retireWorktrees` retires worktrees whose work is finished, by code only: no LLM decides, reads or writes anything. It is the `cleanup-merged-worktree` skill's checks as a tool that runs across all worktrees. Only the command line may call it (the caller check of `mentat.setSetting`), so no agent session or panel can make Mentat remove a worktree.

```
orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"/abs/path/of/your/own/worktree"}'
orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"...","apply":true,"finished":["repo/name"],"holds":["repo/name"],"allowProtected":["ITMC"]}'
```

Without `"apply": true` it is a dry run: one `RETIRE` or `KEEP` line per worktree with every reason, and nothing changes. `callerPath` is required and its worktree is never retired. `finished`, `holds` and `allowProtected` are lists; a bare worktree name never matches (several repositories have a `backlog-next`): name `repo/name`, an absolute path, or for a hold a repository.

## A worktree is retired only if all of these hold (`src/worktree-retire.ts`)

| Code | Blocks when |
|---|---|
| `main-checkout`, `caller`, `not-git`, `archived` | the repository's main checkout (Orca's flag or git's), the caller's own worktree, a folder workspace, an archived entry |
| `protected-repo` | ITMC, ITMCOld, NASDTEC, mars_demo, unless named in `allowProtected` |
| `hold` | listed in `holds`, in `<stateDir>/retire-holds.json` (`{"holds":["repo/name"]}`), or its project is paused in the panel; a hold list that cannot be read stops the whole run |
| `git-unread` | git could not be read (hardened git of the session driver: no filter or hook program runs) |
| `no-branch`, `base-branch` | detached HEAD; the branch is the base branch |
| `base-unverified` | the live tip of the base branch (`git ls-remote` of the URL `origin` resolves to, run outside any repository) could not be read, or differs from the checkout's `origin/<base>`: fetch first |
| `not-merged` | HEAD is not an ancestor of the base, or the branch has commits the base lacks (so nothing is only local or unpushed; squash merges fail this on purpose, as in the skill) |
| `dirty`, `tree-unknown`, `untracked` | tracked changes; a git filter makes the tree unknown; untracked files |
| `ignored-files` | ignored top-level paths other than build output (`node_modules`, `target`, `dist`, ...), which removal would discard |
| `live-agent` | a live agent that is `working` or `waiting`; or a connected terminal that is not a finished Setup shell, unless the worktree is named in `finished` |
| `open-ask`, `asks-unread` | a connected terminal named in an open owner question (`orchestration inbox --pending-questions`), or those could not be read |

## What it does on apply

For each `RETIRE` verdict it reads everything again for that worktree (a changed tip or any new blocker refuses it), then:

1. `orca terminal close --terminal <handle>` for disconnected or orphaned terminals and finished `Setup` shells of that worktree. A connected agent is never closed here; it is listed in the report, and Orca stops it when the worktree goes (only for a worktree named in `finished`).
2. `orca worktree rm --worktree id:<exact instance id> --delete-branch`, never `--force`. Orca deletes the branch only if it proves it merged.
3. One line in `~/reports/orca-backlog.md`.

Orphaned terminals (no worktree) whose title names a worktree that no longer exists are closed too.
