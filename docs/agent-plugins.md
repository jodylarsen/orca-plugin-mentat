# Agent plugins

Mentat ships a plugin for coding agents in `agent-plugin/`: skills for working unattended and, when
this Mentat has the review tool's MCP server, the review tools. When Mentat starts, it installs
that plugin into each agent tool it finds on this machine and keeps it current. The Review tab's
**Agent plugins** card shows what is installed and lets the owner install, reinstall or remove per
tool.

## What happens at start

1. **The stable copy.** Orca keeps an installed plugin in a folder whose name changes with every
   version, so the agent tools are not pointed at it. Mentat copies `agent-plugin/` to
   `<state folder>/agent-plugin/`. The copy is made by content: a file is written only when it
   differs (to a temporary file outside the tree, then renamed into place), and what is gone from
   the source is removed. A link in the copy is removed, not followed; a link in the source is not
   copied. The copy is the owner's alone: folders `0700`, files `0600`, also ones that were there
   with wider modes. Each run writes through a temporary folder of its own
   (`agent-plugin.tmp-<uuid>`), removed when the run ends; one a run left behind is cleared after an
   hour. On Linux and macOS only the owner may write in the state folder, since whoever can write
   there decides what the agent tools load. A state folder of the user's own that group or others
   may write to (a umask of `0002` leaves it `0775`) has those two bits taken off (`0775` becomes
   `0755`) and the copy goes on. Nothing is copied when the folder belongs to another user, is a
   link, or the mode could not be changed; the card then shows the reason, in the last case with
   the command to run (`chmod go-w <folder>`).
2. **The MCP entry.** When `src/pr-review-mcp-cli.ts` exists beside the worker, the copy gets the
   server `mentat`, started as
   `node --use-system-ca <plugin folder>/src/pr-review-mcp-cli.ts --config <state folder>/pr-review.json`.
   It is written to `mentat/.mcp.json` (read by Claude Code and by Codex, which needs no manifest
   key for it) and to `mentat/mcp_config.json` (read by Antigravity, which ignores `.mcp.json`).
   Without the entry file the plugin is installed with its skills only, and the card says so. The
   source tree never ships an MCP file: the entry names a path on this machine.
   **The stamped version.** The copy's three manifests carry the Orca plugin's version and a suffix
   from the hash of the tree (`0.1.6-t0123456789ab`). Claude Code keeps a versioned copy and
   updates only to a new version, so without the suffix an edit or a moved entry file that leaves
   the source version alone would never reach it. Codex and Antigravity accept the suffix too
   (tried 2026-12-30). The source manifests must equal `orca-plugin.json` (a test), so a release
   changes the version itself. The first start with the stamp changed every tree hash, so every
   installed tool is refreshed once, which also repairs a Claude Code cache left behind before.
3. **The tree hash.** sha256 over the sorted relative paths and contents of everything the copy
   holds. The entry file's path changes when Mentat is updated, so the hash changes with it.
4. **Each agent tool found on PATH** gets the plugin unless its record in
   `<state folder>/agent-plugins.json` says it already has this tree (then no command runs at all)
   or the owner removed it. The copy itself is checked at every start while any tool
   has the plugin, and put back when it was deleted or changed.
5. **Before any command for a tool that had the plugin, the tool's own record is read** (see "Is
   the plugin still there?" below): a plugin the owner took out with the tool's own command is not
   brought back, by a refresh or by the install that follows a failed run.

When the settings cannot be read at start, nothing is installed or refreshed and the error log says
so: the default of the setting would install, and an owner who switched it off must not get the
plugin for that.

With the setting **Install the Mentat plugin into agent tools** (`agentPluginsAutoInstall`,
default on) switched off, nothing is copied, installed or refreshed at start. The card's buttons
still work, and an install whose tree is older than this Mentat's is shown as out of date.
Switching the setting on in the card installs at once; switching it on in Orca's settings takes
effect at the next start.

## Commands

Every command is an argument array with no shell, a 60 second limit, at most 64 KiB kept of each
output stream, no terminal, and `NO_COLOR=1`. It runs with the worker's own environment, so the
plugin goes into the configuration the tool would use for the owner (on a machine with several
agent accounts, the one that is selected when Mentat starts).

The one thing changed in that environment is PATH. The commands run in the state folder, so the
tools are looked up on, and run with, only the PATH folders that are absolute and exist
(`trustedEnvironment` in `src/driver-trusted-path.ts`): an empty or relative entry is dropped, and
on Windows `NoDefaultCurrentDirectoryInExePath` is set so that the current folder supplies no
program. When PATH is set and no folder is left, no tool is found and nothing is run. Folders in
the user's home stay: an account wrapper there (`claude`, `codex`) is found as before.

| | Claude Code (`claude`) | Codex (`codex`) | Antigravity (`agy`) |
| --- | --- | --- | --- |
| Install | `plugin marketplace add <copy> --json`, `plugin marketplace update mentat --json`, `plugin install mentat@mentat --scope user --json`, then `plugin update mentat@mentat --scope user` (an install over an older install changes nothing; the update takes the new version) | `plugin marketplace add <copy>`, then `plugin add mentat@mentat --json` | `plugin install <copy>/mentat` |
| Refresh after the tree changed | `plugin marketplace add <copy> --json` (points a marketplace named mentat at the copy again), `plugin marketplace update mentat --json`, then `plugin update mentat@mentat --scope user` (Claude Code keeps a versioned copy in its own cache; the update fetches the new version) | `plugin add mentat@mentat --json` (replaces its cached copy) | `plugin install <copy>/mentat` (replaces its copy) |
| Remove | `plugin uninstall mentat@mentat --scope user --json`, then `plugin marketplace remove mentat --json` | `plugin remove mentat@mentat --json`, then `plugin marketplace remove mentat --json` | `plugin uninstall mentat` |
| Where it lands | `enabledPlugins` and `extraKnownMarketplaces` in the user `settings.json`, and `plugins/` in the Claude configuration folder | `[marketplaces.mentat]` and `[plugins."mentat@mentat"]` in `config.toml`, and `plugins/cache/mentat/` | `~/.gemini/config/plugins/mentat` and `~/.gemini/config/import_manifest.json` |

A good answer is exit 0 and, where the tool answers in JSON, `outcome: "ok"` (Claude Code) or
`pluginId: "mentat@mentat"` (Codex `plugin add`). Anything else is a failure, recorded with the
command and the start of its output, with secrets and the home folder taken out. A removal that
only says there was nothing to remove counts as done. `codex plugin list` is never called: it
reaches for remote marketplaces and can hang.

These were found out by running each tool in a throwaway configuration folder (Claude Code
2.1.358 with `CLAUDE_CONFIG_DIR`, Codex 0.180.0 with `CODEX_HOME`, Antigravity 1.6.5 with `HOME`),
on Linux. Installing again over an existing install is safe in all three.

## Is the plugin still there?

A refresh is an install for Codex and Antigravity, and what follows a failed run is the whole
install. So before a refresh, and before any start-up command for a tool in whose record the plugin
was seen (also after a failed refresh, a copy that could not be made or a tree that could not be
read), Mentat reads the tool's own local record. It reads a file or looks at a folder; it never
runs the tool for this.

| | Record | The plugin is there when |
| --- | --- | --- |
| Claude Code | `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json` | `plugins["mentat@mentat"]` is a list with an entry: `{"version":2,"plugins":{"mentat@mentat":[{"scope":"user","installPath":"…/plugins/cache/mentat/mentat/0.1.0","version":"0.1.0",…}]}}`. After `claude plugin uninstall` it is `"plugins": {}`. `claude plugin disable` leaves the entry and sets `"enabledPlugins": {"mentat@mentat": false}` in `settings.json`. |
| Codex | `<CODEX_HOME or ~/.codex>/config.toml` | it has the table `[plugins."mentat@mentat"]` (with `enabled = true`). After `codex plugin remove` the table is gone and `[marketplaces.mentat]` stays. With `enabled = false` in the table the plugin is switched off, and `codex plugin add` sets it back to `true`. The file is read by line, not by a TOML parser: the table, a dotted key and an inline table under `[plugins]` are understood, with quoted keys, a comment after the header and a byte order mark. A file that names `mentat@mentat` in any other form outside a comment line is unreadable, never "not there". |
| Antigravity | the folder `~/.gemini/config/plugins/mentat` | the folder exists. `agy plugin disable mentat` keeps it, and an install over a disabled plugin leaves it disabled. After `agy plugin uninstall mentat` it is gone. |

What follows from the read:

- **There:** the refresh runs.
- **Not there, in the record where Mentat saw it after the install:** the owner removed it. The
  tool's record becomes `removed` with `removedByOwner`, no command runs, and it stays out until
  the owner presses Install.
- **Not there, in a record Mentat never saw it in:** no command runs, the record stays `installed`
  and out of date, and the card says that Mentat cannot tell. This is the case of an account
  wrapper that gives the tool another configuration folder than the worker's environment names:
  the folder Mentat can read then says nothing. Reinstall on the card brings such a tool up to
  date; it is not refreshed at start.
- **Switched off in Codex:** no command runs, since the refresh would switch it on again; the card
  says so. Reinstall does both.
- **Unreadable** (no permission, not a file, over 4 MiB, not the expected shape, a relative
  `CLAUDE_CONFIG_DIR` or `CODEX_HOME`): no command runs and the card shows the reason.

Claude Code is refreshed by `plugin marketplace add`, `plugin marketplace update` and `plugin update` (found out 2026-12-30: without them its cache stayed at the old version, although the copy was current). Like Codex, it is not refreshed, and the card says so, when its record cannot show the plugin.
A changed tree always has a command due for every tool, so a record that is unreadable or never
showed the plugin holds the refresh back: the old tree hash stays stored, the card says so, and
the next start tries again. When the tool already has this tree no command is due and nothing is
held back or noted. A plugin gone from the record it was seen in is still recorded as removed by
the owner.

The path where the plugin was seen is kept in the tool's record as `toolRecord`, also through a
run that fails.

## Headless reviews: the allow rule for `review_work`

A headless session cannot be asked for a permission, so Codex and Antigravity refuse the tool that
starts a review. By the owner's decision (2026-12-30, issue #92) Mentat writes one allow rule, for
the one tool `review_work`, into the settings of Codex and of Antigravity. No rule for `pr_open`,
`tickets_publish` or any other tool, none for a whole server, and none for Claude Code.

| | Codex (0.180.0) | Antigravity (1.6.6) |
| --- | --- | --- |
| File | `<CODEX_HOME or ~/.codex>/config.toml` | `~/.gemini/antigravity-cli/settings.json` |
| The rule | the table `[plugins."mentat@mentat".mcp_servers.mentat.tools.review_work]` with the one line `approval_mode = "approve"` | the entry `"mcp(mentat_mentat/review_work)"` in the list `permissions.allow` |
| Documented in | the configuration reference: `plugins.<plugin>.mcp_servers.<server>.tools.<tool>.approval_mode`, one of `auto`, `prompt`, `writes`, `approve` ("Per-tool approval behavior override for a plugin-provided MCP tool") | the tool's own refusal ("Add an allow-rule under permissions.allow in settings.json (e.g. mcp(<server>/<tool>))") and its changelog; the settings reference only names `permissions` |
| Without the rule | `mcp: mentat/review_work (failed)`, "MCP tool call requires approval, but approval policy is never" | "a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied" and no output |
| With the rule | `mcp: mentat/review_work (completed)`, `{"run_id":"…","status":"started"}` | `{"run_id":"…","status":"started"}` |
| Another tool, with the rule | `pr_open` is still refused with the same words | `pr_open` is still denied with the same words |

How this was found out (2026-12-30, Linux), each tool in a throwaway configuration with a copy of
the plugin whose MCP entry pointed at a review configuration without reviewers, so that a permitted
call returns a run id and the run ends `cannot-run`:

- **Codex**, with `CODEX_HOME=<throwaway>` and the plugin installed there by the commands above:
  `codex exec --sandbox read-only -c 'approval_policy="never"' --skip-git-repo-check "<call review_work once>"`.
  The server of a plugin is not under `[mcp_servers]`, so `[mcp_servers.mentat.tools.review_work]`
  is not its rule; the table under `plugins."mentat@mentat"` is. `codex plugin add` over an existing
  install keeps the table. `codex plugin remove` takes it out together with
  `[plugins."mentat@mentat"]`. The table alone, without the plugin's own table, does not load the
  plugin (a session then has no `mentat` tools).
- **Antigravity**, with `HOME=<throwaway>` and the plugin installed there:
  `agy --no-server --print-timeout 240s -p "<call review_work once>"`. Tried one after another:
  the rule in `~/.gemini/settings.json` (not read: still denied), `mcp(mentat/review_work)` in
  `~/.gemini/antigravity-cli/settings.json` (does not match: still denied), and
  `mcp(mentat_mentat/review_work)` in that file (permitted). Antigravity names a plugin's server
  `<plugin>_<server>`. `agy plugin install` over an install and `agy plugin uninstall` both leave
  `settings.json` as it is, so the rule stays until Mentat takes it out. Its changelog says that
  project files under `~/.gemini/config/projects/` take precedence over this file; Mentat does not
  look at them.

Not tried: Windows and macOS, Codex's `[mcp_servers.<name>.tools.<tool>]` form (the plugin does not
use it), and whether Antigravity creates `settings.json` by itself (a throwaway home had none after
a headless run).

What Mentat does with it (`src/agent-plugin-allow-rule.ts`):

- **When.** After a tool's install or refresh went well, after the owner's Install, and at every
  start for a tool that has this Mentat's plugin with the review tools while **Install the Mentat
  plugin into agent tools** is on. So a rule the owner deleted by hand **comes back at the next
  start**, the way a changed copy does. To keep the plugin and have no rule, say so in the file,
  which Mentat then leaves alone: in Codex give the table another value
  (`approval_mode = "prompt"`), in Antigravity put `mcp(mentat_mentat/review_work)` under
  `permissions.deny` or `permissions.ask`. Or switch the setting off.
- **Only for a plugin that is there.** The rule is written only when the tool's own record shows
  the plugin (see above), in Codex only when the file has the table `[plugins."mentat@mentat"]`
  itself (a rule cannot be added to an inline table), and never for a plugin installed without the
  review tools.
- **Remove** takes out the rule Mentat wrote, and only that: in Codex the two lines and the empty
  line before them, in Antigravity the one entry (and a list and a `permissions` that the removal
  leaves empty). It runs after the tool's own removal commands, also when one of them failed. A
  setting of the owner's own for the tool stays, without a word.
- **How the file is changed.** Read, changed in that one place, written to a temporary file in the
  same folder with the file's mode, and renamed over it, only while the file still holds the bytes
  that were read. Codex's file is edited by line and every other byte stays: the table is added at
  the end, in the file's line ends. Antigravity's is parsed and written back with the file's
  indentation, line ends, final newline and escapes (`<`, `>` and `&` as `\u003c`… when the file has
  them so), and only when writing the unchanged settings that way gives the file back byte for
  byte. A compact file, a list on one line, a key twice or a number written `1.0` is therefore not
  changed.
- **What is left untouched.** A file that is missing (Mentat never creates a settings file; for
  Antigravity the card says so), a link, a folder, a file of another user, one over 4 MiB or not
  UTF-8, JSON that cannot be parsed or has another shape, a file that says something else about
  the tool, and a file that changed while Mentat was writing. Each is a problem on that tool's row,
  with the rule to add by hand unless the file already holds the owner's own setting; the plugin stays installed, and the other tools are not held up.
- **A second run writes nothing** while the rule is there.

The same wrapper limit as for the tool's record applies: the file is the one the worker's
environment names. Where an account wrapper gives Codex another `CODEX_HOME`, the file Mentat sees
has no plugin table and no rule is written.

**Found on the way, not changed here:** with `approval_policy="never"` Codex 0.180.0 runs `pr_body`
without any rule (the call reached the server), and refuses `pr_open` and `review_work`. It seems
to ask only for tools marked open-world; `task_create`, `task_update` and `task_plan` are marked
like `pr_body` and were not tried.

## The state file

`<state folder>/agent-plugins.json`, written atomically and readable by the owner only. For each
agent tool: `found`, `executable`, `status` (`installed`, `failed`, `not-found`, `removed`, `off`),
`treeHash`, `pluginVersion`, `hasTools`, `detail` (the last problem), `at`, `toolRecord` and, for
Codex and Antigravity, `headless` (`allowed`, and `detail`: why the allow rule could not be written
or taken out);
`removedByOwner` is set by the card's Remove, or when the plugin was removed in the tool itself,
and cleared by the card's Install.

A missing file is a first run. A file that is there and is not the state Mentat wrote (not a
regular file, over 64 KiB, unreadable, not JSON, without `agents`, or with a record for one of the
three tools that cannot be read) may have said what the owner removed. Start-up then runs no
command, copies nothing and does not write the file, and the card shows the problem. Pressing
Install or Remove for a tool starts the record again: that tool gets its new record, and the other
two are recorded as `removed` with `removedByOwner` and `recordLost`, so that start-up leaves them
alone until the owner presses Install or Remove for them. The card words such a row "Record lost"
and offers both buttons; while the state cannot be read, every row offers Remove too.

A state path that is not a regular file (a folder, a link) cannot be written over. On the owner's
press it is moved aside to `agent-plugins.json.corrupt-<time>`, with what it holds, before any
command runs. When it cannot be moved, no command runs and the card names the path to remove by
hand.

One worker process per state folder is supported. There is no lock between processes: two Orca
instances that share a state folder can each read the state, run their commands and write, and the
later write wins for the tools it looked at. Within one worker every run goes through one queue.

- `failed` is tried again at every start, with the whole install. The card offers Remove too,
  since part of the plugin (a marketplace, an older copy) may be in the tool.
- A tool that is gone from PATH keeps what is known of its plugin, with `found: false`; only a
  tool nothing is known of is `not-found`. When it is back, an install with the same tree needs no
  command.
- `removed`, and a removal that failed, are left alone at every start until the owner presses
  Install.
- Remove pressed while the tool is not on PATH removes nothing and says so, and still sets
  `removedByOwner`: when the tool is back, start-up leaves it alone.
- Remove stores `removedByOwner` at once, when it is pressed, before it waits in the queue and
  before its commands; what the removal did is stored afterwards. A worker that stops with the
  Remove still queued or half done leaves the record saying that Remove was pressed and has not
  finished, and the next start leaves the tool alone.
- A worker that is being deactivated starts no further command and writes nothing more. A run reads
  the stored state again before each tool's commands and before it writes, and never writes over a
  `removedByOwner` that was stored meanwhile, so a run of a worker that is being replaced cannot
  undo a Remove.
- `off`: found, never installed, and the setting is off.

## The card

One row per agent tool: its state in words, the installed plugin version, whether it has the
review tools, for Codex and Antigravity whether headless sessions may start a review, the last
problem, and **Install** (or **Reinstall**) and **Remove**. Remove asks for
a second press. Install on a tool that was not found looks for it on PATH again. The handlers
`agentPlugins.install` and `agentPlugins.remove` take `{ agent }`, one of `claude`, `codex`,
`antigravity`; `agentPlugins.setAutoInstall` takes `{ enabled }`. None takes a path or a command.

## Limits

- Not run on Windows or macOS yet. On Windows a `.cmd` or `.bat` launcher is started through
  `cmd.exe /d /v:off /s /c` with every part quoted, and refused when a part holds `"` or `%`.
- At the time limit the whole process tree is ended, not only the tool: on Linux and macOS the
  tool runs as the leader of its own process group, which gets SIGKILL; on Windows
  `taskkill /PID <pid> /T /F` (not run there yet). A helper that left the group by itself (a
  daemon) is not reached.
- A tool that ends and leaves a helper holding its output is waited for two more seconds, then
  taken by its exit code.
- The real agent tools run only in a worker that Orca activated itself. A worker given injected
  dependencies (every test) has no installer unless the test injects a fake one, and inside Node's
  test runner the real one cannot be built at all.
- A plugin the owner removes with the agent tool's own command is noticed only when a refresh is
  due, and only in the record Mentat saw it in (see above). Until then the card still says
  installed. Claude Code's `plugin disable` and Antigravity's are not looked at: a refresh changes
  neither.
- The owner and mode check of the state folder and the modes of the copy do not exist on Windows.
- Mentat does not uninstall its plugin from the agent tools when Mentat itself is removed from
  Orca: remove it in the card first, or with the commands above.
- The MCP entry starts `node` from PATH.

## Code

- `src/agent-plugin-copy.ts`: the copy, the hash, the MCP entry.
- `src/agent-plugins.ts`: the fixed list of agent tools, the command plan, the state, the runner
  with injectable I/O, the view.
- `src/agent-plugins-view.ts`: the card's view of the stored state.
- `src/agent-plugin-allow-rule.ts`: the allow rule for `review_work`: the rule, the readers and
  editors of the two settings files, the file view.
- `src/agent-plugin-records.ts`: each tool's own record of the plugin: where it is, the parsers.
- `src/agent-plugins-node.ts`: the real PATH lookup and process runner.
- `src/agent-plugins-service.ts`: the worker's side: one queue, the log, the snapshot's view.
- `panel/agent-plugins.js` and `panel/agent-plugins-actions.js`: the card and its controller.
