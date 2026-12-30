# Retiring finished worker worktrees

`mentat.retireWorktrees` retires worktrees whose work is finished, by code only: no LLM decides, reads or writes anything. It is the `cleanup-merged-worktree` skill's checks as a tool that runs across all worktrees.

Only the command line may call it (the caller check of `mentat.setSetting`, which keeps panels out). That check cannot tell a person from an agent that has a shell, so an apply is also bound to what was read: it must carry the `planHash` of a dry run and acts only on exactly that plan. Anything that changes between the dry run and the apply (a tip, a terminal, a hold) changes the hash and the apply is refused.

```
orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"/abs/path/of/your/own/worktree","finished":["repo/name"],"holds":["repo/name"],"allowProtected":["ITMC"]}'
# read the plan, then repeat the same request and add apply and the hash:
orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"...","apply":true,"planHash":"<from the dry run>"}'
```

Without `"apply": true` it is a dry run: one `RETIRE` or `KEEP` line per worktree with every reason, the `planHash`, and nothing changes. `callerPath` is required, must lie inside a worktree Orca lists, and that worktree is never retired. `finished` takes only `repo/name` or an absolute path (never a repository or a bare name: several repositories have a `backlog-next`); `holds` also takes a repository name; `allowProtected` only a protected repository. An entry that matches no worktree (or, for `finished`, more than one) refuses the whole run, so a typo cannot drop a hold. Paths are compared after links are resolved.

## A worktree is retired only if all of these hold (`src/worktree-retire.ts`)

| Code | Blocks when |
|---|---|
| `main-checkout`, `caller`, `not-git`, `archived` | the repository's main checkout (Orca's flag or git's), the caller's own worktree, a folder workspace, an archived entry |
| `contains-worktree` | another listed worktree lies inside this folder (removing the outer one would destroy it) |
| `protected-repo` | ITMC, ITMCOld, NASDTEC, mars_demo, unless named in `allowProtected` |
| `hold` | listed in `holds`, in `<stateDir>/retire-holds.json` (`{"holds":["repo/name"]}`), or its project is paused in the panel (matched by repository name or slug); `repo/name` matches Orca's display name and the folder's name; a hold list that cannot be read stops the whole run |
| `git-unread` | git could not be read (hardened git of the session driver: no filter or hook program runs) |
| `no-branch`, `base-branch`, `branch-mismatch` | detached HEAD; the branch is the base branch; Orca and git name different branches |
| `base-unverified` | the live tip of the base branch (`git ls-remote` of the URL `origin` resolves to, run outside any repository) could not be read, differs from the checkout's `origin/<base>` (fetch first), or that ref moved while it was read |
| `not-merged` | HEAD is not an ancestor of that one base commit, or the branch has commits it lacks (so nothing is only local or unpushed; squash merges fail this on purpose, as in the skill) |
| `no-own-work` | the branch's own log records no commit, cherry-pick, revert, patch or non-fast-forward merge (bringing a branch up to date is no work), or HEAD is the base tip: an unused worktree looks the same as a finished one however far the base has moved, so it is retired only when named in `finished` |
| `dirty`, `tree-unknown`, `untracked` | tracked changes; a git filter makes the tree unknown; untracked files |
| `ignored-files` | ignored paths other than build-output directories (`node_modules/`, `target/`, `dist/`, ..., at any depth); a file with such a name is not build output |
| `live-agent` | an agent whose state is not `done` (working, waiting, blocked, unknown); or any connected terminal, unless the worktree is named in `finished` |
| `open-ask`, `asks-unread` | a connected terminal is named in an open owner question (`orchestration inbox --pending-questions`), or those could not be read, are malformed, or may be cut at the limit |

Orca's lists must be whole and well formed: a missing repository, name, branch, kind, `isArchived`, `isMainWorktree`, `connected`, `orphaned`, worktree path (except of an orphan), `agents` or state field, a truncated worktree or terminal list, or one at its limit, stops the run, because a missing field is no evidence that nothing is running.

## What it does on apply

For each `RETIRE` verdict it reads the worktree again twice, once before closing terminals and once right before the removal (a changed id, branch, tip, connected terminal, a terminal to close that was not planned or changed its connection, or any new blocker refuses it). The re-read asks git first and Orca's terminal and agent lists after, so a worker that started meanwhile is seen; Orca itself refuses to remove a worktree it cannot prove idle unless forced, and this tool never forces, then:

1. `orca terminal close --terminal <handle>` for disconnected terminals, and for a connected `Setup` shell of a worktree named `finished` (never beside a live agent). A connected agent is never closed here; it is listed in the report, and Orca stops it when the worktree goes.
2. `orca worktree rm --worktree id:<exact instance id> --delete-branch`, never `--force`. Orca deletes the branch only if it proves it merged.
3. One line in `~/reports/orca-backlog.md`. If that write fails after the removal, the result says `removed` with a warning, and what was closed is still listed.

Orphaned terminals (no worktree) are closed too when their title is `user@host:<path>/workspaces/<repo>/<name>` and Orca lists no worktree there, after a fresh look at both lists. Any other title is left alone, and so is an orphan of a held or protected repository's folder. The answer's `ok` is false when any act failed; every per-worktree result is in `applied`.
