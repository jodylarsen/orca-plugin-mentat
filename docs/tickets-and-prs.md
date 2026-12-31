# Tickets and pull requests from an agent session

Four tools of the `mentat` MCP server do the mechanical part of the `to-tickets` and `pr` skills. The agent
writes the words; code checks, orders, builds, decides and publishes. The tools are listed only inside an
Orca session, under the same condition as the task tools (`inOrca`, [tasks.md](tasks.md)).

Status (2026-12-30): built and tested in this repository. **Nothing here has been run against a real GitHub
repository or a real Forgejo forge**; see the last section.

## The tools

| Tool | What it does | Reaches outside |
|---|---|---|
| `tickets_check` | Checks a breakdown and returns the publishing order, or every problem. | Nothing |
| `tickets_publish` | Checks the same way, then writes ticket files (`target: "files"`) or makes issues on GitHub (`target: "github"`) or on the owner's Forgejo forge (`target: "forgejo"`). | The work tree; `gh` for `github`, the forge's API for `forgejo` |
| `pr_body` | Builds the body of a pull request for the checked-out commit from the agent's prose and facts read by code, and keeps it in the state folder. | Nothing |
| `pr_open` | Opens a pull request on github.com or on the owner's Forgejo forge, with the body `pr_body` built last for this commit. | `gh`, or the forge's API |

After verifying an open PR, `pr_open` also files queued phase 1 Medium findings and links the
issues in a PR comment. It returns their numbers as `medium_issues` when present.

None of them commits, pushes, merges, closes or edits existing bodies; the one exception is the blocked-by edges
`tickets_publish` sets between issues it made. All work in the session's own
work tree as the server finds it (`sessionDir`, [tasks.md](tasks.md)): an agent that works in another work tree than
its session's cannot use them there. `tickets_publish` to a tracker and `pr_open` refuse when the session works in one
repository and its Orca terminal belongs to a worktree of another.

## Which forge

Code tells the forge from `origin` and the settings (`publishTarget`, `src/forge-origin.ts`); a call cannot name one.

- `origin` on github.com: `gh`, as described below. The forge settings are not even read.
- Any other `origin` is accepted only as the one Forgejo (or Gitea) forge the owner has set: its host must be the host of
  `prReviewForgeApiUrl`, the API must be at `/api/v<N>/` of that host, and a web address of `origin` must reach the same port, whatever
  its scheme: `http://forge.example:8080` does not fit `https://forge.example/api/v1`. A port that is left out is the usual one of the scheme.
  Only the two SSH forms are free of this, because their port is not that of the pages. The
  test is that `repositoryIdOf` (of `origin`) and `forgeRepositoryId` (of the API) give the same text, which is also what
  a review and a body are bound to. An SSH host name that differs from the API's, and a forge below a path, are refused.
- Everything else is refused, with the host and the name of the setting, never the URL. A `target` of `tickets_publish` that does not fit `origin` is refused too.

The settings are those of the review tool, read by the same functions from the same file (`pr-review.json`, which the server
gets with `--config`), at every call.

### Settings

| Setting | Meaning | Not usable or not readable |
|---|---|---|
| `prReviewForgeApiUrl` | The API address of the forge, such as `https://forge.example/api/v1`. | Every forge but github.com is refused. |
| `prReviewTokenFile` | The file with the token. It needs the rights to read the user, read the repository, and write its issues and pull requests. | Refused. |
| `prOpenForgeUser` | The login the token must belong to; empty is off. `pr_open` and `tickets_publish` ask the forge (`GET /user`) before anything else, at every call, and compare letter by letter. | Refused. |
| `prOpenMaxOpenPrs` | `pr_open` opens none when the account of the token has this many open pull requests in the repository, drafts included; 0 is off. One that is open already for the branch is still returned. | Refused, also when the list has more than 20 pages or an entry without an author. |

The last two **apply to the Forgejo forge only**. On github.com `gh` works as the account it is signed in with, which is usually another
login than the one on the forge, so one name could not hold for both. Counting and opening
are one step under a lock in the state folder (`<state folder>/pr-open/`, `src/pr-open-lock.ts`), one for each forge, repository and account: a second call
waits up to 20 seconds, counts for itself then, and is refused when the lock cannot be had. The claim of a process that has ended is cleared away.
**The forge itself knows no such number.** Whatever opens pull requests outside this tool (the forge's pages, another client, this tool on another
machine or with another state folder) takes no part in the lock, so the account can still end up with more than the setting allows.

### `tickets_check`

`checkTickets` (`src/ticket-graph.ts`, pure) refuses and never repairs: keys used twice, blockers that do not
exist, a ticket that blocks itself, circles (it names the tickets of one), a missing title, text or acceptance
criterion, control characters and sizes over the limits. The order is blockers first and otherwise as given.

### `tickets_publish`

- **Files.** One file per ticket in `.scratch/<slug>/issues/`, all or none: they are written into a draft folder
  that is renamed. A folder that exists is never written over, and no part of the way there may be a link.
- **GitHub and Forgejo.** One publisher (`src/ticket-publish.ts`) for both; what differs is behind `IssueTracker` (`src/ticket-tracker.ts`): `src/ticket-github.ts` and `src/ticket-forgejo.ts`. The steps are written here for GitHub, and the differences follow them.
  1. Everything that can be refused is refused before the first issue: the graph, a secret in any ticket, the size,
     a repository that takes no issues, is archived or has another name now.
  2. Each issue is made with `gh issue create`, the body in a private temporary file. "Blocked by" names the
     numbers of issues that exist by then. The body ends with an invisible marker of this breakdown, ticket and text (`ticketMarker`).
  3. `.scratch/<slug>/published.json` gets the entry `unknown` before the call and `created` with the number after
     it. When a call ends without a usable answer, the newest 100 issues are searched for the marker. Not found
     proves nothing, so the entry stays `unknown`, the tool stops and says so, and never repeats the call.
     When the call that should have made an issue failed, the refusal gives its reason.
  4. GitHub's own blocked-by edges are set through `gh api`. Where the list of a ticket's edges answers 404 or 410, the
     repository has no such feature and the section in the body stands alone. The section is always written, so a failed
     edge loses nothing. What became of **each edge** is recorded by itself (`done`, `failed` or `pending`), before the next call
     to GitHub, so an edge that fails holds up no other and one that was refused for good is never tried again. What a failure means is one function (`ghFailure`):
     - *May work later* (no answer, 408, a server error): the edge stays in `pending_edges` with the reason, and the
       answer is `incomplete`.
     - *Rate limit* (429, or a 403 whose message says so): the same, and nothing more is sent in this call.
     - *Refused* (every other 4xx, such as 422 or a plain 403): the edge is recorded as failed with the reason and not
       tried again. When only such edges are left the answer is `published_with_problems` with `failed_edges`, which is
       an end: calling again changes nothing.
     **Before an existing issue is changed or named as a blocker in an edge, it is read back.** It must be an issue of this repository whose text
     holds the marker of this breakdown, this ticket and this text. If not, the record is refused with the file, the
     ticket and the number, and nothing more is sent. An issue that passed is not read again for an hour (`VERIFIED_MS`), nor is the
     repository once every issue is made: GitHub's id of it is kept with the ticket, the text and the number it was verified for
     in `<state folder>/ticket-issues/` (`src/ticket-verified.ts`), not in the record. So a change of the issue within that hour, such as a move to
     another repository, is not noticed before the edge is set. The edges are the only change this tool makes to an existing issue.
  5. A call takes at most 45 seconds. The time left is checked before every call to GitHub and is the limit of that
     call, and no issue is started with less than 15 seconds left. Then it answers `incomplete`, with the
     edges still to be set in `pending_edges`; the next call with the same arguments goes on. What a call has verified the next one does not
     read again, so once the issues are known an edge needs two answers: the list of the ticket's edges and the edge itself. When GitHub is so slow that
     two answers do not fit into one call, no edge is set.
  6. One call at a time publishes a slug (`publish.lock`, `src/lock-file.ts`). A publisher that is alive keeps the lock
     however long it takes; the claim of a process that has ended is cleared away ([tasks.md](tasks.md)). A publisher whose lock was removed
     stops before its next step. When the process id in the lock belongs to another program by now, the owner removes
     the file, which the refusal names.

  On **Forgejo**:
  - The record names the repository as `HOST:PORT/OWNER/REPO`, always with the port; one without it cannot be read and is refused. The addresses of issues are built from the setting, not taken from an answer.
  - An answer with status 3xx or 4xx (but 408) to the call that makes an issue means that none was made: the entry is taken back and the
    next call makes it. Everything else without a usable answer is `unknown`, as on GitHub.
  - The edges are Forgejo's own dependencies (`/issues/{index}/dependencies`), told by number. 404 to the list means that the repository has them switched off.
    What a failure means is the same function (`failureKind`). Forgejo answers 500 to every edge it does not take, also to one that exists
    already or closes a circle with edges somebody else made. The first is found in the list by the next call. The second stays in
    `pending_edges` for ever, because nothing tells it from a server error: after a few calls, report it.
  - A dependency on an issue of another repository, a pull request and an issue the account may not see do not count as the edge.
  - Lists are read in pages of 50, to an empty page or to the forge's own count, so a ticket that has some of its edges needs one or two answers more than on GitHub, and one more when `prOpenForgeUser` is set.

  **The record is not trusted.** It lies in the work tree, where an agent can write anything into it, and no second copy is
  kept elsewhere: with the check of the marker, a number that was changed there cannot make this tool change another issue.
  What such a change can still do: the answer shows the wrong issue, or an edge that is wrongly recorded as settled is never set, and when more
  tickets of the breakdown are published later, the "Blocked by" section of a new issue names the number the record gives for its blocker.
  Whoever can edit issues of the repository can copy a marker, which is not guarded against.

  The record names its repository, and every address in it must be of that repository and its number. Why an edge is not set is kept
  in at most 160 characters, each reason once and at most 20 different ones, after which one common text stands for the
  rest. A record larger than 1 MiB is neither read nor written (`MAX_RECORD_BYTES`): a write that would exceed it is refused and
  the file stays as it was. The largest breakdown the graph allows stays below it.

  A record that is there and cannot be read or has another shape (a file that holds `null`
  too), that names another repository, or a ticket whose text changed is refused. So is one that has a ticket and not all that block it: a ticket is published
  after its blockers, so the record has lost an entry, and going on would make a second issue. The refusal names the
  file, the missing key and the marker to find its issue by. The
  protection against duplicates is that file: whoever deletes it, or publishes the same breakdown from another work
  tree, gets new issues.

### `pr_body`

The agent gives `summary`, `evidence`, `criteria`, `decisions` and `mergeDanger`. `src/pr-body.ts` (pure) refuses a
missing required section, a summary without a visual, and prose that could end, hide or imitate a section (a heading
of level 1 or 2, an open code block or one inside a list or quote, any HTML tag or comment that is not in code). What is
inline code is taken for certain only where markdown leaves no doubt: beside a backtick that may belong to a link target,
an address or a table cell, a tag is refused also when it looks like code. A decision and its reason are checked as the
one line they become. Code reads the rest:

- the changed files from the merge base with `origin/<base>` to `HEAD`, by the read-only git of the review tool;
- the tasks of this worktree and branch from the task store, shown as the session's own record;
- the review verdict from the run folders of `review_work` (`src/review-of-head.ts`). Only finished
  reviews of exactly this commit count. Reviews can overlap, so the time each one **finished** decides (`finishedAt` in
  its result): one that ended with anything but clean blocks, unless a clean one finished strictly later than all of
  those; a result that does not say when it finished counts against the clean verdict. The clean one must be measured
  from the same merge base and made for the repository `origin` names now (`pr_open`, below). Everything else is "review owed" with the reason.
  A review whose **outcome is not known** is never left out. The review tool writes the commit into the run folder
  (`result.json.head`) right before the first reviewer starts. So a run whose result is damaged or missing, but that
  has this commit there, counts as an unknown review: a clean one counts only when it finished after it (after the damaged file
  was last written, or after the time in `result.json.done`). The review tool writes that mark in one step when it ends, right before
  the result. Nothing else dates a run without a result, neither its start nor its last sign of life (`result.json.alive`):
  a sign can fail to be written while the reviewers go on, so it only says that the run may still be going on when it is
  less than ten minutes old. Without the mark, as after a run that was killed, nothing says when the review ended, and the commit it
  reviewed does not count as reviewed until the owner has removed that folder or `review_work` has, once it is seven days old. A damaged
  result in a folder that names no commit may be about any, so no commit counts as reviewed until the owner has removed that
  folder or it is seven days old. A run that has neither a result nor a commit reached no reviewer and is no review. A verdict cannot be given as an argument.

A clean **delta** review counts by the session driver's rule, which is one function for both (`deltaCounts` in
`src/pr-review-process.ts`): as many whole reviews on record as the whole-round cap of the review process, and an
unbroken chain of delta reviews back to the last of them. `review_work` picks a delta review only past that cap
(`chooseReviewScope`), so its own runs pass; the check is for a cap that was raised since, records that are gone and
results that came about in another way. As in the driver, findings on a commit are outweighed only by a later whole
review of it.

The body is kept in `<state folder>/pr-bodies/` for 30 days, readable by the owner only, with its sha256. An older one
is not used, also when it is still there.

### `pr_open`

**One repository from review to pull request.** A fork or a public copy can have the same branch and commits, so commits do not
say where a text may go. The repository is written in small letters as `github.com/owner/repo`, and as `host:port/owner/repo` for every other forge,
because two forges can share a host (`repositoryIdOf`; every spelling of a URL gives the same text). The port is that of the forge's pages and API:
a web address gives it, by its scheme when it names none, and for an SSH address it is the port of `prReviewForgeApiUrl` when that is on the same host.
Without such a setting an SSH address on another forge than GitHub has no port, and what is recorded then fits no forge.
Records made before the port was part of it (2026-12-30) do not match any more: run `review_work` and `pr_body` again. Those for github.com stay valid. `review_work` of committed work records what `origin` named when it started (`repository` in the run's
`run.json`). A review of a **pull request** is read from the forge in the settings (`prReviewForgeApiUrl`), which can be another
than the one `origin` names and have a repository of the same name with the same commits. So the run itself writes the host and
repository it read into its result (`repository` in `result.json`, `forgeRepositoryId`), and only that counts. Which of
the two a run was, it says itself: `run.json` and `result.json` both carry `mode`, `work` or `pr`. A clean review of a run where
one of them is missing, or the two differ, counts for no repository. When `origin` is
reached under another host name than the API, such a review counts for none: review the committed work instead. `pr_body` stores the repository of `origin` with the body. `pr_open` compares both with the repository it sends `gh` to, before it asks GitHub
anything. After `origin` has changed, a new review and a new body are needed; a run or a body that does not say
its repository counts for none. Findings count against a commit whichever repository they were made for. What
is not bound: the review tool itself records only `owner/repo` in its verdict files, without the forge. Those are used only to
count the earlier whole reviews behind a clean delta review, so whole reviews of the same commits in a repository of the same name on
another forge would count there.

It refuses unless all of this holds: `origin` is on a forge it knows (above); the checked-out commit has a clean verdict now; the
last body was built for this repository, commit, branch and base and names that same review; the branch on the forge is at this
commit; and the merge base that the forge finds between this commit and the base branch as it is there now is the one the
review and the body were measured from (the local copy of the base may be old). New commits on the base beside the work
change nothing; when the merge base has moved, it says to fetch and review again.

A pull request that is open for the branch and base already is returned, not changed, when GitHub has it at this
commit and the merge base there is still the reviewed one. Otherwise it is refused, and its body is to be left alone.

After the call to open one, the pull request is read back by the number in the printed URL, or found in GitHub's list of
open ones when the call ended without an answer, and it must be at the reviewed commit: the branch can move between the
check and the call. One that was opened and cannot be read back is refused as not confirmed, with its URL, and is no
success; the next call looks for it first. The base can move between the comparison and the call too, so the merge base is compared
once more after the pull request was opened. When it is not the reviewed one any more, or cannot be read, the answer is a refusal that names the
pull request by number and address: it exists, and the owner closes it or puts its base right. This tool does neither.

The steps, conditions and refusals are the same on both forges (`src/pr-mcp.ts`); `src/pr-github.ts` and `src/pr-forgejo.ts` only read and
make the one call. On **Forgejo**:

- The account is checked first (`prOpenForgeUser`), and the number of open pull requests right before the call that opens one, under the lock described with the settings.
- An open pull request counts as the one of this work only when it is from this repository (`head.repo_id`), from a branch and not from a push to
  a special ref (`flow`), and for this branch and base. All open ones are looked at, because older versions ignore the filter by branch.
- Forgejo's comparison names no merge base. It lists the commits of the head since the merge base. The tool compares that list with the
  commits since the reviewed merge base in the local repository: the two lists are equal only when the merge base is the same.
  A list that is shorter than the count beside it is refused.
- A draft gets the title prefix `WIP: `, as Forgejo has no field for it. A forge that is set up with other words opens a plain pull request then, and the answer says so.
- A call takes at most 45 seconds, and the call that opens is not started with less than 15 left.

`pr_body` works for any `origin`.

## How `gh` is run

`src/github-cli.ts`: an argument list and no shell, from the temp folder, 30 seconds and 8 MiB at most, found on
absolute folders of `PATH` outside the work tree only. Variables that point `gh` at another repository or host, or
make it print its traffic, are dropped. Mentat reads no token for it: `gh` uses the owner's sign-in, so issues and pull
requests are made **as the account `gh` is signed in with**. An agent tool that passes no environment to its MCP
servers (Codex) does not pass `GH_TOKEN` either; there, only a stored sign-in can work.

Text on its way out loses terminal codes and the home folder's path. Text with what looks like a secret, or with the
configured forge token, is refused and the match is never shown. The rules know the shapes in `scanForSecrets`
(`src/pr-review.ts`) and no others.

## How the forge is called

`src/forge-api.ts`: Node's own `fetch` to the address in the setting (https, or http on this machine), 30 seconds and 8 MiB for one answer at most, no call
repeated, no redirect followed. The token is read from its file at each call of a tool and goes into the `Authorization` header only. The forge's own message is
repeated cut to 300 characters, and withheld when it holds the token or what looks like a secret; an answer that holds the token anywhere is not used at all.
Of a network error only the code is shown. The process uses the certificates of the system (`--use-system-ca`). Proxy variables are not used.

## Which steps are an LLM's, and why

| Step | Who | Why |
|---|---|---|
| Slicing work into tickets, their titles, texts and criteria | LLM | It is reading a plan and judging what can be delivered alone; no rule over data gives it. |
| Which ticket gates which | LLM | It depends on what the tickets mean. Whether the edges make a usable graph is code. |
| The visual, the decisions with their reasons, the door and the blast radius | LLM | Prose and judgement for a reviewer. Code checks shape and size. |
| Which output shows a criterion passing | LLM | It ran the checks. The output is shown as given: code does not run them again, so it is a claim. |
| Order, numbers, texts around the words, files, issues, edges, no duplicates | Code | |
| Changed files, tasks, review verdict, whether a pull request may be opened, opening it | Code | |

No output of the LLM is taken for a fact about the review, the commit or what has been published.

## What is verified and what is not

Tested in this repository: the graph, the texts, the folder and its lock, every refusal above, the record after
calls that fail, time out or reach nobody, the body and its sections, and the conditions of `pr_open`, with real git
in temporary repositories and a fake GitHub. One test runs the server's entry with Node and a stub in place of `gh`.
The Forgejo side is tested over real HTTP against a local server (`src/fixtures/fake-forgejo.ts`), once with the server's entry as a process of
its own and the config file Mentat writes. **That server answers as this repository believes Forgejo does; no test, and nobody yet, has called a real forge.**

What the Forgejo side was written from, read on 2026-12-30:

- [API usage](https://forgejo.org/docs/latest/user/api-usage/), the page of v17.0: the `Authorization: token` header, `page`, `limit`, `x-total-count`.
- The API reference in the source, `templates/swagger/v1_json.tmpl` of the branches `v11.0`, `v12.0`, `v13.0` and `v14.0`, such as
  <https://codeberg.org/forgejo/forgejo/src/branch/v14.0/forgejo/templates/swagger/v1_json.tmpl>: every endpoint used here is in it. Those of `v15.0` and `v17.0` could be downloaded only in part, and `v16.0` was not read.
- The source of `v17.0`, for what the reference does not say: `routers/api/v1/repo/compare.go` (also `v11.0`), `pull.go`, `issue.go`, `issue_dependency.go`,
  `modules/git/repo_compare.go` and `services/convert/pull.go`, `issue.go`, at <https://codeberg.org/forgejo/forgejo/src/branch/v17.0/forgejo>.

**Not verified:**

1. Every call to GitHub. The arguments follow `gh issue create --help` of gh 2.106.0, the manual page of `gh pr create`
   and GitHub's REST reference for issue dependencies, read on 2026-12-30. No issue and no pull request was made
   with these tools, in any repository.
2. That GitHub lists an issue soon enough for the search after a call without an answer. When it does not, the tool
   stops with `unknown`, as designed.
3. GitHub's limits on how fast issues may be made. A refusal for that reason when an issue is made is treated like any
   failed call; for an edge it is told by the words of GitHub's documentation, which was not seen in a real answer.
4. `gh`'s stored sign-in inside each agent tool's MCP process (a keyring may need variables Codex does not pass).
5. Windows and macOS: no run there. The tests with a stub `gh` are skipped on Windows.
6. A real agent following the two skills with these tools.
7. Every call to Forgejo. The reference confirms these paths and fields; the following rests on reading the source of one version, or on nothing:
   - that the list of `GET /compare/{base}...{head}` starts at the merge base (source of v17.0; the reference does not say it);
   - that `GET /branches/{branch}` takes a name with a slash (source of v17.0);
   - that `flow` is 0 for a pull request from a branch, that `label` is the branch name, and that `WIP: ` marks a draft (source; the last is a default a forge can change);
   - that a 4xx to `POST /issues` never leaves an issue behind (source of v17.0), and that a proxy in front of the forge does not answer so after passing the call on;
   - which rights of a token `GET /user` needs on a given forge; without them the tools refuse when a limit is set;
   - what a forge or its proxy answers when it limits the rate: 429 is taken for that.
8. Gitea. It has the same paths, but its reference was not read.
