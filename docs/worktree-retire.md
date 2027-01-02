# Retiring finished worker worktrees

`mentat.retireWorktrees` checks which worktrees are safe to retire. For a merged branch with an owning session, Mentat asks that session to run the full `cleanup-merged-worktree` skill. A worktree without a session and a detached review worktree use direct retirement.

Only the command line may call it (the caller check of `mentat.setSetting`, which keeps panels out). That check cannot tell a person from an agent that has a shell, so an apply is also bound to what was read: it must carry the `planHash` of a dry run and acts only on exactly that plan. Anything that changes between the dry run and the apply (a tip, a terminal, a hold) changes the hash and the apply is refused.

```
orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"/abs/path/of/your/own/worktree","finished":["repo/name"],"holds":["repo/name"],"allowProtected":["ITMC"]}'
# read the plan, then repeat the same request and add apply and the hash:
orca plugin dev request <plugin-key> mentat.retireWorktrees --data '{"callerPath":"...","apply":true,"planHash":"<from the dry run>"}'
```

Without `"apply": true` a dry run shows `SEND`, `RETIRE` or `KEEP` per worktree and the `planHash`. It sends no messages and changes nothing. `callerPath` is required, must lie inside a worktree Orca lists, and that worktree is never retired. `finished` takes only `repo/name` or an absolute path (never a repository or a bare name: several repositories have a `backlog-next`); `holds` also takes a repository name; `allowProtected` only a protected repository. An entry that matches no worktree (or, for `finished`, more than one) refuses the whole run, so a typo cannot drop a hold. Paths are compared after links are resolved.

## Automatic retirement of a merged session

The [session driver](session-driver.md) checks a merged session while it is still open. When an
`exit-routine` nudge is due, the driver reads retirement facts for that worktree alone. Only the
driven session's own terminal may remain connected. The driver supplies no `finished` or
`allowProtected` overrides. A different owner, branch or HEAD, a failed check, or a verdict
without a skill recipient holds the nudge. The journal records the reason.

After the driver's final check it sends its usual single nudge asking for the full skill, including
removal. This runs once per work item and tip. It never applies a batch plan or closes an orphan.
The separate hourly job still handles only recorded detached reviews.

## A worktree is retired only if all of these hold (`src/worktree-retire.ts`)

| Code | Blocks when |
|---|---|
| `main-checkout`, `caller`, `not-git`, `archived` | the repository's main checkout (Orca's flag or git's), the caller's own worktree, a folder workspace, an archived entry |
| `contains-worktree` | another listed worktree lies inside this folder (removing the outer one would destroy it) |
| `protected-repo` | ITMC, ITMCOld, NASDTEC, mars_demo, unless named in `allowProtected` |
| `hold` | listed in `holds`, in `<stateDir>/retire-holds.json` (`{"holds":["repo/name"]}`), or its project is paused in the panel (matched by repository name or slug); `repo/name` matches Orca's display name and the folder's name; a hold list that cannot be read stops the whole run |
| `git-unread` | git could not be read (hardened git of the session driver: no filter or hook program runs) |
| `no-branch`, `base-branch`, `branch-mismatch` | detached HEAD; the branch is the base or an integration branch; Orca and git name different branches |
| `base-unverified` | the live tip of the base branch (`git ls-remote` of the URL `origin` resolves to, run outside any repository) could not be read, differs from the checkout's `origin/<base>` (fetch first), or that ref moved while it was read |
| `not-merged` | HEAD is not proven to be in the integration target. A base the approved project rules name is the only target. Else the default branch counts when it has HEAD, unless a pull request of the branch is open, one for HEAD was closed unmerged, or the forge cannot be read. Else the base of the branch's merged pull request (`main`, `master`, `develop` or the default; a stack parent does not count), where a head equal to HEAD counts for a squash or rebase merge while the base still has its merge commit. Else, without a forge or a pull request, one of those branches that has HEAD |
| `no-own-work` | the branch's own log records no commit, cherry-pick, revert, patch or non-fast-forward merge (bringing a branch up to date is no work), or HEAD is the base tip. Name an unused worktree explicitly in `finished`. For a verified merge the driver accepts HEAD at the base tip only for the exact owning session and only when the branch records work of its own |
| `dirty`, `tree-unknown`, `untracked` | tracked changes; a git filter makes the tree unknown; untracked files |
| `ignored-unread` | an ignored folder could not be looked through (another checkout, a link, too many paths, unreadable); see "Ignored files of a merged worktree" |
| `unmovable` (merged worktree) | it holds ignored files to move aside (see "Ignored files of a merged worktree") and they cannot go to the queue: no queue, a queue inside the worktree or its private folder, or an unsafe path. Ignored files are no reason by themselves |
| `live-agent` | an agent whose state is not `done` (working, waiting, blocked, unknown), or a connected terminal except the driver's verified recipient or one in a worktree named in `finished` |
| `open-ask`, `asks-unread` | a connected terminal is named in an open owner question (`orchestration inbox --pending-questions`), or those could not be read, are malformed, or may be cut at the limit |
| `cleanup-session` | a merged worktree has multiple sessions, or Orca cannot verify the agent's address in that worktree |
| `cleanup-requested` | Mentat already requested cleanup for this worktree instance, branch and tip, or delivery is uncertain |

Mentat requests local lists and ignores rows explicitly marked as belonging to another host. Orca's lists must be whole and well formed: a missing repository, name, branch, kind, `isArchived`, `isMainWorktree`, `connected`, `orphaned`, worktree path (except of an orphan), `agents` or state field, a truncated worktree or terminal list, or one at its limit, stops the run, because a missing field is no evidence that nothing is running.

## What it does on apply

### SEND to an owning session

The dry run identifies the local recipient from `worktree ps`. A terminal agent needs a matching connected terminal and the worktree must be named in `finished`. A chat has its own `orca_session_id:` address. The plan binds the address, session ID and pane to the worktree instance, branch and commit. A session without a usable address stays put.

The command checks for other sessions, unsent terminal drafts, protected roles, pauses (including a coordinator's pause), open questions, and merges awaiting acknowledgement in the session or its worktree. A pending driver action or a recorded exit request for this tip also holds the handoff. An explicit apply works when the driver is off. Only automatic nudges depend on driver mode, idle time and mail budgets.

On apply, Mentat checks the plan hash, reads git and Orca again, and sends one Orca handoff from the supervisor to that session. The [shared cleanup skill](../agent-plugin/mentat/skills/cleanup-merged-worktree/SKILL.md) verifies the merge and ownership, updates memories, backlog, and tickets, preserves local files and performs the final removal. A readiness check stays read-only. A required update that fails stops cleanup. Ticket closure needs separate authorization.

`SENT` means Orca accepted the message. The result includes `sent.to` and `sent.messageId`. Only a confirmed direct removal sets `removed`. A session can decline or fail the skill after a successful send.

Just before a command sends, it creates an empty file under `<stateDir>/cleanup-requests/` keyed by worktree ID, instance, branch and tip. A definite refusal releases the claim. A lost receipt keeps it. The command also checks the driver’s recorded exit requests, even after the session disappears. If delivery is uncertain, check the session and live worktree list. Resolve any blocker and finish the skill in that session. When no agent or connected terminal remains, explicitly naming the worktree in `finished` allows a new direct retirement plan after the other checks pass. A single remaining finished terminal agent also qualifies when Orca confirms both that it has no live PTY and that its matching terminal is disconnected. The plan binds that session ID, handle and pane. Orca removes this terminal with the worktree so that Mentat can verify the disconnect again just before removal.

### RETIRE directly

For each `RETIRE` verdict it reads the worktree again twice, once before closing terminals and once right before the removal (a changed id, branch, tip, connected terminal, a terminal to close that was not planned or changed its connection, or any new blocker refuses it). The re-read asks git first and Orca's terminal and agent lists after, so a worker that started meanwhile is seen; Orca itself refuses to remove a worktree it cannot prove idle unless forced, and this tool never forces, then:

1. `orca terminal close --terminal <handle>` for other disconnected terminals, and for a connected `Setup` shell of a worktree named `finished` (never beside a live agent). A connected agent is never closed here; it is listed in the report, and Orca stops it when the worktree goes.
2. `orca worktree rm --worktree id:<exact instance id> --delete-branch --environment local`, never `--force`. Orca deletes the branch only if it proves it merged.
3. One line in `~/reports/orca-backlog.md`. If that write fails after the removal, the result says `removed` with a warning, and what was closed is still listed.

Orphaned terminals (no worktree) are closed too when their title is `user@host:<path>/workspaces/<repo>/<name>` and Orca lists no worktree there, after a fresh look at both lists. Any other title is left alone, and so is an orphan of a held or protected repository's folder. The answer's `ok` is false when any act failed; every per-worktree result is in `applied`.

## Review worktrees (detached, no branch of work)

A review leaves a detached worktree behind. None of the checks above can pass for it (`no-branch`, `not-merged`, `no-own-work`, then `untracked` files of the review's output). It has its own class, which replaces those checks and only those. Every other blocker above still applies: protected repository, hold, caller, archived, `live-agent`, `open-ask`, `contains-worktree`, `git-unread`.

A detached worktree is a **review worktree** when either

- a **review record** names it and the record's `head` is the worktree's HEAD (`record`), or
- the request names it in `finished` (`named`, as for any worktree; never in a run that takes records only).

The tool never goes by a worktree's name. A review worktree is retired only when all of these hold:

| Code | Blocks when |
|---|---|
| `not-on-origin`, `origin-unknown` | `not-on-origin`: HEAD is not reachable from a branch or a pull request head (`refs/heads/*`, `refs/pull/*/head`) that `git ls-remote` of the URL `origin` resolves to lists now, with the commit known in this checkout (`git rev-list --ignore-missing`). `origin-unknown`: no answer, no refs, more than 6000 refs or an old git; it keeps the worktree too, and a scheduled run logs it. Whether the reviewed pull request was merged does not matter. This is what keeps a worktree on a local-only commit (`ocuio/secreview-ocuio-350`, `lucentworks-infra/lucentworks-infra` today). |
| `unpreserved-work` | HEAD's reflog holds a commit that no ref and not HEAD reaches (a reviewer committed on the detached HEAD and moved on): removal deletes the reflog and the commit could be lost. The same for a private ref or a pseudoref of the worktree (`ORIG_HEAD`, `MERGE_HEAD`, `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `REBASE_HEAD`, `AUTO_MERGE`, `MERGE_AUTOSTASH`, `BISECT_HEAD`; and `FETCH_HEAD`, where an annotated tag counts through its commit and a commit a branch, tag or remote ref reaches counts for nothing) that names an object nothing else keeps. `unpreserved-unknown`: this could not be told |
| `dirty`, `tree-unknown` | tracked changes, or a git filter makes the tree unknown |
| `unmovable` | its untracked or ignored files could not be listed, or one cannot be moved safely (a symbolic link or special file anywhere in them, a path behind a link, a path that leaves the folder or reaches `.git`, more than 20000 paths) |
| `not-quiet`, `quiet-unknown` | (a record, and not named in the request) it changed less than `retireReviewQuietHours` ago (default 24): the later of the record's time, the newest change of its HEAD file and of every file that would be moved; `quiet-unknown`: the time of the last change could not be read. A named worktree skips this: the owner decided. |
| `not-review` | (record-only runs) it has no record that fits its HEAD and git folder |

A connected `Setup` shell is closed as for a worktree named `finished`; any other connected terminal keeps a recorded worktree (`live-agent`), as does an agent that is not `done` or a terminal named in an open question.

Untracked and ignored files (except build-output folders such as `node_modules/`, as before) are **moved before removal** to `~/reports/orca-review-queue/<repo>-<worktree>/files/` with a `manifest.json` (`src/worktree-review-move.ts`): owner-only folders, nothing overwritten (an existing queue folder is left alone and a numbered one, `-2`, `-3`, is made), nothing followed through a link, no move across file systems, no deletion or copy. A folder entry stands for what is in it (an ignored file inside an untracked folder is not moved twice). The manifest is written first; a move that fails halfway is put back, and what cannot be put back is named in the manifest and the answer. The plan lists how many paths will move and the plan hash covers them; the re-reads before the act refuse a changed list, and one more read after the move refuses the removal if a new untracked or ignored file appeared meanwhile (the answer says where the moved files are). These checks guard against links and clashes that are there, not against another process of the same user that rewrites the worktree during the move: there is no way to open a path relative to a verified directory from Node, and Orca itself refuses to remove a worktree it cannot prove idle.

### The review record

A file under `<stateDir>/review-worktrees/` per worktree (`<hash of its real path>.json`, owner-only, written whole): `purpose: "review"`, `repo`, `pr`, `head` (the commit reviewed), `outDir`, `worktreePath` (its real path, never resolved again, so a link put there later does not carry the record to another worktree), `gitDir` and `marker` (Mentat reads the worktree's git folder, `git rev-parse --absolute-git-dir`, and writes a random id into a file `mentat-review-id` inside it; git may give a new worktree the same folder name, but never that file, which is deleted with the worktree: a checkout put in the same place does not match), `recordedAtMs`. A file that is unreadable, of another version or does not fit its own name is no record, so the worktree stays a `KEEP`; the problem goes to `errors.jsonl` (once for each distinct trouble). It is dropped after the worktree is removed.

It is written by `mentat.recordReviewWorktree` (command line only; same caller check as `mentat.retireWorktrees`), which launchers call right after they create the worktree:

```
orca plugin dev request <plugin-key> mentat.recordReviewWorktree --data '{"worktreePath":"/abs/path","repo":"ocuio","pr":"362","head":"<40-hex commit reviewed>","outDir":"/abs/folder/the/review/writes/to"}'
```

It refuses a path Orca does not list, a main checkout, a worktree with a branch, and a HEAD that is not `head`. A record is a claim, not a permission: nothing above is skipped for it.

**Who must call it.** Nothing in this repository creates review worktrees: the PR review tool (`review_work`) reads the work tree it is given and creates none. The worktrees are made by the agents and skills that run reviews (`orca worktree create`, names like `review-ocuio-362-claude`), which live outside this repository. Their instructions must change in two ways, and this repository does not edit them: (1) call `mentat.recordReviewWorktree` after creating the worktree, and again if it is moved to another commit; (2) write the review's output to a folder outside the worktree (`outDir`, for example under `~/reports/`), not into it. Until then a review's files in the worktree are moved to the queue like any others.

### Worktrees that exist now (no record)

They are retired only when named: `"finished":["ocuio/review-ocuio-362-claude", ...]` in a dry run, read, then an apply with its `planHash`. The review-worktree checks above still apply to each (so one on a commit that is not on origin stays a keep, with `not-on-origin`).

### The scheduled run

`retireReviewEnabled` (off by default; the Settings tab asks to confirm turning it on) and `retireReviewQuietHours` (1 to 720, default 24). While on, once an hour the worker plans a **record-only** run (no caller, no `finished`, no `allowProtected`; `holds` and paused projects still stop it), and if anything would be retired it applies exactly that plan by its `planHash`; a plan that changed between the two is refused like any apply. It plans no orphan-terminal closing (that belongs to a run an owner asked for), shares the one-run-at-a-time guard with the command, never takes a worktree without a record, and logs each removal in `~/reports/orca-backlog.md` as above. Failures go to `errors.jsonl`.

Reasons that mean the tool could not tell (`git-unread`, `origin-unknown`, `tree-unknown`, `unmovable`, `unpreserved-unknown`, `quiet-unknown`, `not-review` for a worktree that has a record) are logged once per distinct trouble by the scheduled run for a recorded worktree, instead of being counted as "not due". `unpreserved-work` is the answer yes: the HEAD reflog, a private ref (`refs/worktree/`, `refs/bisect/`, `refs/rewritten/`, any object type) or a pseudoref of that worktree (`MERGE_AUTOSTASH` among them) names an object nothing else keeps.

A queue folder inside the worktree or inside its private git folder (which goes with it) is refused, also when a link on the way leads there, and also when there is nothing to move (`unmovable` while judging). Files are put back only when Orca refuses before removing (the re-read after the move); when the `worktree rm` call itself fails they stay in the queue, because Orca may still be removing the worktree, and the backlog says `NOT CONFIRMED` with the queue folder.

## Ignored files of a merged worktree

Ignored files do not keep a merged worktree (2027-01-01: three were kept only for a `.claude/settings.local.json` or a downloaded schema folder). Only paths the repository already ignores are judged; a tracked or untracked file is never touched by this rule (`untracked` still blocks). `src/worktree-ignored.ts` sorts them:

- **Discarded with the worktree:** regenerated build output, a folder named `node_modules`, `target`, `dist`, `build`, `.next`, `coverage`, `__pycache__`, `.venv`, `.pytest_cache` or `.mypy_cache` at any depth (a file of such a name is not build output); the two files the agent tools write themselves, exactly `.claude/settings.local.json` and `.claude/scheduled_tasks.lock` at the top of the worktree; and the paths the repository declares regenerable.
- **Declared by the repository:** the tracked file `.mentat-regenerable` at the top, read from the commit under judgement (never from the work tree). One relative path a line, a folder with a trailing slash, `#` comments. No pattern, no absolute path, no `..`, `.` or `.git` part, no backslash; a line that breaks a rule is dropped, and a file over 8 KiB (bytes) or with a NUL is read as empty.
- **Moved aside, as for a review worktree:** every other ignored path goes to the review queue first, under the same checks (`unmovable`), and the plan hash covers the list.

A wholly ignored folder is one entry in git's listing (`.claude/`), which hides the files in it, so such folders are walked one entry at a time (a build-named folder inside them is walked like any other unless git listed it as well, so a bare repository or a note in it is kept and moved, and an empty folder is left out: it holds nothing, and a move would leave one behind). A build-output folder that git lists by itself (`target/`, `node_modules/`) is build output and is not opened, as it always was; only git's own listing makes build output. A plain entry is judged by its name only when it is a regular file. A folder that cannot be judged keeps the worktree (`ignored-unread`, below).

**Scope.** This applies to a worktree with a branch (merged work) only. A detached review worktree is a pull request head that its author controls, so it declares nothing, its folders are not walked, its agent files are moved like any other file, and only build output goes with it, as before.

**`ignored-unread`.** A wholly ignored folder that cannot be judged keeps the worktree, whatever the repository declares: it holds another checkout (a `.git` entry) or a bare repository (`HEAD`, `objects` and `refs` together: its empty folders would be lost by a file-by-file move), a link or special file (a plain entry that is a link too), a name that is not valid text, more than 5000 paths (what git lists counts too) (one budget for the whole worktree, counting every path looked at, empty folders included), or cannot be read.
