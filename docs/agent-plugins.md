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
   key for it, and by Qwen Code) and to `mentat/mcp_config.json` (read by Antigravity, which
   ignores `.mcp.json`). Hermes reads neither: its entry is set in its own configuration with
   `hermes config set` (see "Qwen Code and Hermes" under Commands).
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
agent accounts, the one that is selected when Mentat starts). The record reader, the allow rule
and the skills link take the configuration folder from that same environment
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `QWEN_HOME`, `HERMES_HOME`): `trustedEnvironment` changes PATH
and nothing else, so what Mentat reads is what the tool it starts uses (a test holds this).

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

### Qwen Code and Hermes

| | Qwen Code (`qwen`, id `qwen-code`) | Hermes (`hermes`, id `hermes`) |
| --- | --- | --- |
| Install | `extensions uninstall mentat` (nothing there counts as done), then `extensions install <copy>/mentat --consent` | first, with no command, the link `<HERMES_HOME or ~/.hermes>/skills/mentat` to `<copy>/mentat/skills`. Then, with the review tools: `config set mcp_servers.mentat.args '<JSON list>'` with the arguments of the MCP entry (`--use-system-ca`, the entry file, `--config`, `<state folder>/pr-review.json`) and then `config set mcp_servers.mentat.command node` (the command last: a server with a command and no arguments is one Hermes would start); without them: `mcp remove mentat` |
| Refresh after the tree changed | the same two commands (Qwen Code keeps its own copy of the extension) | the same steps (Hermes reads the skills through the link, so only the server's entry is set again) |
| Remove | `extensions uninstall mentat` | `mcp remove mentat`, then the link is removed when it is a link that leads into the copy |
| Where it lands | `<QWEN_HOME or ~/.qwen>/extensions/mentat/` (a copy of the folder, with `.qwen-extension-install.json`) and an entry in `extensions/extension-enablement.json` | `mcp_servers.mentat` in `<HERMES_HOME or ~/.hermes>/config.yaml`, and the link in `skills/` |

What each command did, by hand on Linux on 2026-12-30, Qwen Code 0.35.0 with `QWEN_HOME=<throwaway>`
and Hermes Agent 0.22.5 with `HERMES_HOME=<throwaway>` (both variables move the whole
configuration; nothing under the real `~/.qwen` or `~/.hermes` was written):

- **`qwen extensions install <folder> --consent`** takes a Claude Code plugin folder as it is
  (its record of the install says `"originSource": "Claude"`; the skills and the server of
  `.mcp.json` were there afterwards), copies it and prints
  `Extension "mentat" installed successfully and enabled.` (exit 0). The skills appear as
  `mentat:<skill>` and the server's tools as `mcp__mentat__<tool>`. **Without `--consent` and
  without a terminal it prints its question (`[Y/n]`), installs nothing and still exits 0**, so
  exit 0 is no proof: a good answer is the sentence above.
- **An install over an install is refused**: exit 1, `Extension "mentat" is already installed.
  Please uninstall it first.` Hence the uninstall before every install.
- **`qwen extensions update mentat` does not refresh an extension installed from a folder**: it
  answers that the extension is already up to date and the copy under `extensions/` stays old.
  The refresh is therefore uninstall and install. This switches an extension the owner switched
  off on again, which is why a switched-off extension is not refreshed (below).
- **`qwen extensions uninstall mentat`** prints `Extension "mentat" successfully uninstalled.`;
  when there is none: exit 1, `Extension not found. Use uninstall --slot to target another
  installed version.`, which counts as done.
- **`qwen extensions disable mentat`** writes `{"mentat":{"overrides":["!<home>/*"]}}` into
  `extensions/extension-enablement.json`; `enable` leaves `["<home>/*"]`; an uninstall empties the
  file to `{}`. `qwen extensions link` needs a `qwen-extension.json` and asks for consent on a
  terminal; it is not used.
- **`hermes config set mcp_servers.mentat.command node`** prints
  `✓ Set mcp_servers.mentat.command = node in <home>/config.yaml` (exit 0). The `args` value given
  as a JSON list is stored as a YAML list. The file then holds
  `mcp_servers:` / `  mentat:` / `    command: node` / `    args:` / `      - --use-system-ca` ….
  **A key Hermes does not know also exits 0**, prints "Did you mean …" and, for a mistyped
  section, writes the mistyped key: a good answer is the line `Set <the key> = `.
- **`hermes mcp add` is never run**: it asks questions, and without a terminal prints
  `Cancelled.`, writes nothing and exits 0.
- **`hermes mcp remove mentat`** without a terminal prints `✓ Removed 'mentat' from config`
  (exit 0; the key `mcp_servers` goes with its last server); when there is none it prints
  `✗ Server 'mentat' not found in config.` and also exits 0. Either sentence is a good answer;
  anything else (`Cancelled.`) is a failure.
- **The skills link.** A symbolic link `skills/mentat` to the copy's `skills` folder makes the
  skills show in `hermes skills list` under the category `mentat`. Hermes makes its `skills`
  folder when it first runs. Mentat makes no folder: without `skills/` the install fails with the
  advice to start Hermes once.
- **Arguments first.** `config set mcp_servers.mentat.args …` on a configuration without the
  server makes the entry with `args` alone; `mcp remove mentat` takes such an entry out too. A
  value with a colon or a `#` is written in single quotes (`- '/x/a: b.ts'`), a Windows path as it
  is inside them; `enabled false` is written `enabled: false`. The install record of Qwen Code
  names the folder it was given, character for character, as `source`, with `"type": "local"`.
- The first command under a new `HERMES_HOME` installs Hermes' runtime there (about 880 MB, about
  a minute, which is the time limit of a command). This is why the link comes before the commands:
  a Hermes that never ran has no `skills` folder, so the install stops there and no command of
  Hermes is run. A headless Hermes run leaves an idle gateway process behind for a while.

**The link is the owner's name in the owner's folder** (`src/agent-plugin-skill-link.ts`). Mentat
makes it only where nothing is, leaves a link that already leads to the copy's skills, and
replaces or removes only a link whose target, as written, lies inside the stable copy. A real
folder, a file, or a link that leads anywhere else is never replaced and never removed: on Install
that is a failed install with the reason, on Remove it stays and the removal counts as done. On
Windows the link is a junction, which needs no special right; when a link cannot be made at all,
the install is a `failed` record that says so. When the new link cannot be made after the old one
of Mentat's was taken away, the old target is put back and the row says so; when that fails too,
the row names the target that is gone.

**Only what is Mentat's** (`src/agent-plugin-ownership.ts`). Both tools know the thing by the bare
name `mentat`, and their commands replace or delete whatever has that name. So before any command
of an install, a refresh or a removal Mentat reads the tool's record, and goes on only when
nothing of that name is there or when it is its own:

- it is what Mentat's last install that went well put there: Mentat stores the identity of what
  it installs with its record of the tool (`identity`: for Qwen Code the type and source of the
  install record, for Hermes the command and arguments of the entry), and what is there now has
  exactly that identity; or
- it is exactly what this Mentat writes today: an extension whose install record has
  `"type": "local"` and the plugin's folder in the stable copy as `source`; a server with `node`
  as its command and the arguments of this Mentat's MCP entry (or those arguments and no command
  yet, which is an install that was cut short after its first key).

Where the plugin was seen (`toolRecord`) proves nothing here: the owner may have put something
else under the name in the same place. A new version of Mentat, whose plugin folder and so whose
arguments differ, still finds its entry by the stored identity and sets it again. An entry the
reader cannot decode has no identity.

Anything else is the owner's: no command runs, nothing changes, the install is recorded as failed
with "a server named mentat is already in Hermes' configuration and is not Mentat's" (or the same
of an extension in Qwen Code), and Remove leaves it and says so, taking out only the skills link,
which is judged by itself. While the record cannot be read Mentat cannot tell, and runs nothing
either. The price: after Mentat's own record was lost *and* the plugin folder moved (a new
version), Hermes' entry is neither what Mentat stored nor what this Mentat writes and is taken
for the owner's; `hermes mcp remove mentat`, then Install, sets it again.

**Nothing at a start over what the owner switched off.** An extension that is switched off in
Qwen Code is not installed over by any start, with or without a record of Mentat's, since the
install would switch it on again; the row says so, and the owner's Install does both.

**Hermes' server is written by two commands, and Hermes has no lock.** `config set …args` and
`config set …command` each read, change and write the whole `config.yaml`. Another Hermes session
may save a server `mentat` of its own between them. So Mentat reads Hermes' record again before
the second command and goes on only when the entry is exactly what this attempt wrote so far
(this Mentat's arguments, with the command it had or none), and reads it once more after the
last command: `installed` is stored only when the entry is `node` with this Mentat's arguments.
Anything else stops the plan with "the server mentat in Hermes' configuration was changed by
another while Mentat was installing", nothing more is written, and what is there is taken back
only if it is still exactly what this attempt wrote. Known and not closed: the time between one
such read and the write of the same step, in which Hermes itself would write over the other's
entry. A single command for the whole entry would not close that either. The source of the
Hermes installed on this machine suggests one (`hermes config set mcp_servers.mentat '<JSON
object>'`, the value being parsed as a mapping); it was not run, since that Hermes refuses every
command at present ("no dependency environment is committed for this install; run `hermes pm
repair`") and the repair would change the real installation, and `hermes mcp add` asks questions
and cancels without a terminal (0.22.5). Mentat therefore keeps the two commands it has run.

A refresh that fails after it wrote its arguments leaves an entry that is Mentat's and matches
neither the version before nor a later one: what this attempt wrote is then stored as the
record's `identity`, when the entry there is still exactly that.

**A first install that fails takes back what it made** (`takeBack` in `src/agent-plugin-run.ts`).
When Hermes had no server `mentat` before the attempt and a step fails, Mentat reads Hermes'
record again and runs `hermes mcp remove mentat` only when the entry there is what this attempt
wrote (this Mentat's arguments, with or without the command). No entry means nothing to take
back; an entry that is another's (a second Hermes session made it meanwhile) or that cannot be
read stays, and the row says that the taking back is incomplete. The link is removed if this
attempt put it where nothing was, also when a server of Mentat's was there before (a Reinstall
with the link missing). What was there before the attempt, a link that already led to the copy
or an entry of Mentat's, is never taken back. When the taking back fails too, the row says so.

**What the log lists.** A step is listed when it is tried, after the check that Mentat is not
stopping: nothing is listed after the step that failed, and what a failed install took back is
listed too.

Hermes has no plugin record of its own, so **the MCP entry for Hermes is in Hermes' own
`config.yaml`**, not only in the copy: it names the entry file in Mentat's plugin folder, as the
copy's `.mcp.json` does, and is set again with every changed tree.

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
| Qwen Code | `<QWEN_HOME or ~/.qwen>/extensions/mentat/.qwen-extension-install.json` | the file is a JSON object (`{"source":"<copy>/mentat","type":"local","originSource":"Claude","externalContent":false}`). After `qwen extensions uninstall mentat` the folder is gone. Anything named `extensions/mentat` (a folder, a link, a file) without the install record is unreadable, not "not there": Qwen Code 0.35.0 loads such a folder as the extension `mentat` and its uninstall deletes it (a link is removed, its target stays; seen by hand, throwaway `QWEN_HOME`), and Mentat did not install it. It is switched off when `extensions/extension-enablement.json` has an entry that starts with `!` under `mentat.overrides`; an enablement file that is there and is not that shape makes the record unreadable. |
| Hermes | `<HERMES_HOME or ~/.hermes>/config.yaml` | the block `mcp_servers:` at the left margin has the key `mentat:` one level under it, plain or quoted. After `hermes mcp remove mentat` it is gone. A server with `enabled: false` is there (and said to be switched off). The file is read by line, not by a YAML parser (`src/agent-plugin-hermes-record.ts`). Unreadable, never "not there", is whatever may name the mapping or the server in a form the reader does not decode: `mcp_servers` with a value on its own line other than `{}`, `null` or `~` (a flow mapping, an alias, an anchor, a tag); a quoted key with an escape in it, a merge key, a complex key (`? mentat`), a key behind a tag, an anchor or an alias (`!!str mentat:`, `&a mentat:`) or a flow mapping at the left margin or among the servers; `mentat` with a colon and no space after it (`"mentat":{…}`); an entry with more than 64 arguments (Mentat writes four); the name twice; a tab in the indentation; a dotted `mcp_servers.…` key; a second document (a `---` after the first line); a mapping whose first key does not start at the left margin (the whole file indented); a list item at the left margin that is not under a top-level key with an empty value, or that is under `mcp_servers:` itself. List items at the margin under another key (`toolsets:` followed by `- web`) are followed and skipped. Hermes 0.22.5 itself writes its lists indented under their key and keeps a long path with spaces on one plain line, without folding (seen by hand, throwaway `HERMES_HOME`). The entry itself is read too: `command`, the list `args` and `enabled`, each plain or in quotes without an escape; anything more or anything else makes the entry "not exactly what Mentat writes". |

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
- **Switched off in Codex or Qwen Code:** no command runs, since the refresh would switch it on
  again; the card says so. Reinstall does both.
- **Unreadable** (no permission, not a file, over 4 MiB, not the expected shape, a relative
  `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `QWEN_HOME` or `HERMES_HOME`): no command runs and the card
  shows the reason.

Claude Code is refreshed by `plugin marketplace add`, `plugin marketplace update` and `plugin update` (found out 2026-12-30: without them its cache stayed at the old version, although the copy was current). Like Codex, it is not refreshed, and the card says so, when its record cannot show the plugin.
A changed tree always has a command due for every tool, so a record that is unreadable or never
showed the plugin holds the refresh back: the old tree hash stays stored, the card says so, and
the next start tries again. When the tool already has this tree no command is due and nothing is
held back or noted. A plugin gone from the record it was seen in is still recorded as removed by
the owner.

The path where the plugin was seen is kept in the tool's record as `toolRecord`, also through a
run that fails.

**Mentat's own removal is not the owner's** (`selfRemoved`). Qwen Code's refresh takes the
extension out before it puts it in, and Hermes' server is taken out when the review tools go.
Before such a plan runs for a tool in whose record the plugin was seen, Mentat stores
`selfRemoved` in that tool's record, at once and into whatever is stored now (the owner's Remove
wish included, which still wins: a tool the owner removed is left alone whatever else is stored).
Then:

- the worker dies between the removal and the install, or the install fails behind a removal that
  took the plugin out: the mark stays, the next start finds the plugin gone where it was seen,
  and installs again. That holds for a start with the same tree too (a Reinstall cut short): a
  record with the mark is never taken as up to date;
- a removal step that failed (a time limit, an error code) may have taken effect all the same:
  Mentat reads the tool's record again, and there before, gone now, is this run's removal;
- the removal step could not be started or found nothing to take out ("Extension not found"), and
  no earlier run left the mark: the failed record has no mark, and an absence at the next start is
  read as the owner's removal, as for every other tool;
- anything fails before or after (the copy cannot be made, the install fails again): the mark, the
  place the plugin was seen in and the stored identity are carried into every failed record by one
  function (`failedWith`), until an install goes well or the owner presses Remove. A Remove that
  fails keeps the place and the identity and drops the mark: the owner's wish settles it;
- the install goes well: the new record has no mark.

Not covered: a worker that dies after the mark was stored and before the removal ran leaves the
mark with the plugin still there. If the owner then removes the plugin in the tool before Mentat
starts again with something due, that start installs it once more.

Hermes' record is the server's entry, which is there only with the review tools. For a Hermes
that has the skills only and no stored place of a server, the absence of the entry therefore says nothing and holds nothing back:
a changed tree is set again at start, and when the review tools appear the server is set (unless
a server of that name is there that is not Mentat's). After a run that leaves no server, no place
is kept where the plugin was seen. A server the owner took out with `hermes mcp remove mentat`
while the stored record says the plugin has the tools, or has the place a server was seen in (a
failed record says nothing of the tools), is recorded as removed by the owner; the
skills link stays until the owner presses Remove.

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

What Mentat does with it (`src/agent-plugin-allow-rule.ts`, and `src/agent-plugin-allow-rule-toml.ts`
for Codex's file):

- **When.** After a tool's install or refresh went well, after the owner's Install (also the one
  that follows a Remove, and with the setting off), and at every start for a tool that has this
  Mentat's plugin with the review tools while **Install the Mentat plugin into agent tools** is on.
  So a rule the owner deleted by hand **comes back at the next start**, the way a changed copy
  does. To keep the plugin and have no rule, say so in the file, which Mentat then leaves alone:
  in Codex give the table another value (`approval_mode = "prompt"`), in Antigravity put
  `mcp(mentat_mentat/review_work)` under `permissions.deny` or `permissions.ask`. Or switch the
  setting off. A Remove pressed while an Install runs wins: no rule is written.
- **Only for a plugin that is there.** The rule is written only when the tool's own record shows
  the plugin (see above), in Codex only when the file has the table `[plugins."mentat@mentat"]`
  itself, and never for a plugin installed without the review tools. The card says "may start a
  review" only with the rule in the file **and** the plugin seen in the tool. A record that cannot
  be read is said on the row with its reason, and nothing is written or taken out; a plugin that
  is switched off gets no rule. A refresh that is held back (the plugin switched off, or a record
  that cannot be read) looks at the rule again without writing, so the row never goes on saying
  "may start a review" for a plugin that is not seen.
- **Not for a server or a tool that is switched off.** When Codex's file has `enabled = false` in
  `[plugins."mentat@mentat".mcp_servers.mentat]`, names `review_work` in that table's
  `disabled_tools`, or has an `enabled_tools` there without it, an approval allows nothing: no
  rule is written, the row says "cannot start a review" with that reason, also with the rule in
  the file. The names in the two lists are decoded as Codex decodes them (`"review\u005fwork"` is
  the tool); a list Mentat cannot decode with certainty (a string over lines, an escape JSON does
  not have, anything that is not a string) makes the file one Mentat cannot tell about, and
  nothing is written. (Codex 0.180.0 knows the three keys in that table: `codex mcp list` in a throwaway
  `CODEX_HOME` refuses a wrong type for each and accepts a key it does not know.)
- **When Mentat cannot tell.** A file it cannot read or follow, a form it does not write (below),
  another setting in the rule's own table, and a tool's record that cannot be read: the row says
  "Mentat cannot tell whether headless sessions may start a review", never "cannot", since the
  approval may well be in effect. Nothing is written.
- **Whose rule it is.** Mentat's record of the tool lists the rules Mentat wrote, each **bound to
  the settings file it is in** (`headless.wrote`: `file`, and for Antigravity `made`, which of
  `permissions` and `permissions.allow` it had to make). A rule that was there before Mentat (the
  install found it and wrote nothing) is the owner's, in Codex's file as in Antigravity's, and is
  never on that list. An entry is never applied to another file: with the same state folder and
  another `CODEX_HOME`, the other account's own identical rule is not Mentat's. An entry goes
  only when its own file was read and the rule is not in it. A file that is missing, cannot be
  read, or is not the one the tool uses now leaves the entry as it is, and Remove then says on
  the row that a rule Mentat wrote may remain in that file. The list is carried through records
  written without it (a failed install, a tool gone from PATH, a Remove wish). At most 8 files are
  kept; with that many on record Mentat writes into no further one.
- **On record before the file changes.** The order of a write is: the intent is stored in the
  state file (the entry with `pending`), the settings file is replaced, the entry is confirmed.
  The intent is stored at once and by itself, also while the worker is stopping and into a record
  that carries the owner's Remove; when it cannot be stored, nothing is written. A stop at any
  point therefore leaves either no change, or a rule with an entry for it. An entry that is still
  `pending` is settled at the next look at the file, and at every start: the rule is there, so it
  is Mentat's; it is not, so the entry goes. A write that **failed** is another matter, since the
  row then tells the owner how to add the rule by hand: the file is read again at once, and when
  it is without the rule the intent is taken back, so a rule added later is the owner's. Otherwise
  (the file cannot be read then, or the rule is in it) the entry stays, marked `unsure`: a rule
  found there later is never confirmed as Mentat's and never taken out; so too when taking the
  intent back could not be stored, and then the row gives no advice to add the rule by hand; Remove says that it is still there and may be
  the owner's. No rule is written or taken out while Mentat's own
  record cannot be read. A Remove pressed while the owner's Install runs stays stored when the
  Install ends, whether it went well or failed, so the next start leaves the tool alone.
- **Taken out** is only a rule Mentat wrote: in Codex the lines from the rule's header to its key
  (with a comment the owner put between them) and the empty line before them, in Antigravity one
  entry (the first; an identical one beside it is the owner's and stays), and a list or a `permissions` only when Mentat made it and
  the removal leaves it empty. This happens on the owner's **Remove**, after the tool's own
  commands, also when one of them failed and also when the tool is gone from PATH (the rule needs
  no command); and when a start finds the plugin **gone from the tool's own record** (`agy plugin
  uninstall` leaves the settings as they are, so a later plugin of the same names would find its
  approval waiting). A rule of the owner's against the tool (`permissions.deny`, `permissions.ask`)
  and the allow entry are judged each by itself: the owner's rule stays, Mentat's entry goes, and
  while both are there the card says "cannot start a review". When Remove finds the rule with no
  record of who wrote it (the record was lost), it leaves it and says that it is still there.
  When the rule Mentat wrote was changed into a form Mentat does not follow (another key added to
  its table), Mentat leaves it, keeps the entry and says that the rule may still be there and has
  to be taken out by hand.
- **Codex removes more than Mentat does.** `codex plugin remove` deletes the plugin's whole table
  from `config.toml`, with every table under it: Mentat's rule, and **any approval for the
  plugin's tools that the owner set there**. Mentat does not put such a rule back for a plugin
  that is gone. So "a rule the owner had stays through Remove" holds for Antigravity, and for
  Codex only while Codex is not on PATH (no command runs). The card says so before the second
  press of Remove for Codex.
- **How the file is changed.** Read, changed in that one place, written to a temporary file in the
  same folder and renamed over it, only while the file still holds the bytes that were read. A
  change that would make the file larger than Mentat reads (4 MiB) is not made. The
  temporary file is created exclusively and given the file's mode before a byte of the settings
  is written to it; when anything fails it is removed, and a file that was already there under
  its name is not. Antigravity's file is parsed and written back with the file's indentation, line
  ends, final newline and escapes (`<`, `>` and `&` as `\u003c`… when the file has them so), and
  only when writing the unchanged settings that way gives the file back byte for byte. A compact
  file, a list on one line, a key twice or a number written `1.0` is therefore not changed.
- **Another program saving the file meanwhile.** A rename cannot be made to depend on what it
  replaces, and the tools take no lock of Mentat's. What Mentat does: it compares the file's
  bytes with what it read, takes a second name for the file (a hard link, kept until the end),
  looks once more in the last moment (the same file by inode, size and modification time, and
  the second name still a name of it), renames, and then checks through the second name that
  what it replaced is still what it read. A save made **in place** in that last moment shows there:
  the other program's version is put back under the file's name, Mentat's change is not made, and
  the row says so. After Mentat's rename the second name is removed only when that check passed.
  When the check itself fails, the other save cannot be put back, or the name cannot be removed,
  the file is kept and the row begins with its path; the rule then counts as written (or taken
  out), since Mentat's content is in the file. The next look at the settings clears that message;
  the kept file stays until the owner deletes it. A save found at either look stops the write. **Not found, and so a known
  limit:** a program that saves by putting a new file in the place (write and rename, as
  many programs do) in the moment between the last look and Mentat's rename, a few system
  calls long, loses that save; and where the file system makes no hard links (FAT, some network
  shares) the two looks are all there is, so an in-place save in that moment is lost too. Whatever
  happens, the intent on record is settled against the file at the next look.
- **The rule with the owner's notes.** Mentat's rule is read as its own also with a comment on
  the header's line, on the key's line or between them, with empty lines between them, and with
  the value in single quotes; another tool's approval in a table of its own is nothing of the
  rule's. Another key in the rule's table is the owner's own setting.
- **Codex's `config.toml`** is the dangerous one: a file Codex cannot parse stops every Codex
  session. There is no TOML parser here, so the file is read line by line by a reader that knows
  what each line is: a table header, a key, a comment, or the rest of a value that began earlier
  (a string in `"""` or `'''`, a list or an inline table over several lines). A header or a rule
  quoted inside such a string is text, and no line of it is ever taken out. A file whose strings
  or brackets do not end, or with a key the reader does not follow, is not changed. The rule's
  table is added at the end, in the file's line ends, and only when nothing else in the file makes
  a table or a value on the way from the plugin to the tool. Not changed, with the setting to make
  by hand named on the row: an inline table (`mcp_servers = { … }` in the plugin's table,
  `tools = { … }` in the server's), a dotted key (`mcp_servers.mentat.enabled = true`), the plugin
  itself as an inline table or a dotted key, an array of tables on the way, another spelling of
  the rule's header, a table under the tool's. Codex 0.180.0 refuses the first two with the table
  behind them (`codex mcp list` in a throwaway `CODEX_HOME`: "cannot extend value of type inline
  table with a dotted key", exit 1) and accepts the dotted-key form; Mentat leaves all of them
  alone. **Before the file is replaced the change is proven**: the new text is read again by the
  same reader and must show the rule there (or gone), and every other line must be byte for byte
  the line it was and be read as what it was. A change that fails the proof is not written. What
  Mentat writes, and what its Remove leaves, was loaded by Codex 0.180.0 for a plain file, one with
  a table of the server, one with the rule quoted inside a `"""` string, and one with Windows line
  ends and no last line end (exit 0 each).
- **What is left untouched.** A file that is missing (Mentat never creates a settings file; for
  Antigravity the card says so), a link, a folder, a file of another user, one over 4 MiB or not
  UTF-8, JSON that cannot be parsed or has another shape, a file that says something else about
  the tool, and a file that changed while Mentat was writing. Each is a problem on that tool's row,
  with the rule to add by hand unless the file already holds the owner's own setting; the plugin
  stays installed, and the other tools are not held up.
- **A second run writes nothing** while the rule is there.

The same wrapper limit as for the tool's record applies: the file is the one the worker's
environment names. Where an account wrapper gives Codex another `CODEX_HOME`, the file Mentat sees
has no plugin table and no rule is written.

Known limits: the reader of the tool's record (`codexRecordState`) is the older by-line one and
does not know multi-line strings; it decides only whether the plugin is seen, never what is
written. A plugin removed in the tool itself is still shown as installed until a refresh is due
(see "Limits"), though its rule is taken out at the next start.

**Found on the way, not changed here:** with `approval_policy="never"` Codex 0.180.0 runs `pr_body`
without any rule (the call reached the server), and refuses `pr_open` and `review_work`. It seems
to ask only for tools marked open-world; `task_create`, `task_update` and `task_plan` are marked
like `pr_body` and were not tried.

### Qwen Code and Hermes

**Qwen Code** refuses a tool call in a headless run without a rule ("requires user approval but
cannot execute in non-interactive mode"). Mentat writes the one entry
`"mcp__mentat__review_work"` into `permissions.allow` of `<QWEN_HOME or ~/.qwen>/settings.json`,
through the same code as Antigravity's entry (`src/agent-plugin-allow-rule-json.ts`): the file is
never created, the entry is written only when the file can be written back byte for byte, what
Mentat wrote is on record by file before the write, and exactly one entry, and only the containers
Mentat made, are taken out again. Everything under "What Mentat does with it" above holds for it.

- Tried by hand (Qwen Code 0.35.0, `QWEN_HOME=<throwaway>`, a model endpoint on this machine that
  answers with one tool call): an MCP tool of the server `mentat` was refused without a rule and
  ran with `"permissions":{"allow":["mcp__mentat__<tool>"]}` in the user `settings.json`, for a
  server from `mcpServers` and for the extension's server alike. The server-wide `mcp__mentat`
  allows every tool of the server; Mentat never writes it. `"trust": true` on the server alone did
  not allow the call in a folder that is not trusted. The tool tried was a test tool, not
  `review_work` itself: the entry for `review_work` follows the same naming and was not run.
- Qwen Code writes its settings with two spaces and no final newline, which Mentat writes back the
  same way. After `qwen mcp remove` it leaves an empty object as `{` and `}` on two lines, which
  `JSON.stringify` does not reproduce: Mentat then writes nothing and the row says how to add the
  entry by hand.
- **No rule against the owner's word.** An entry in `permissions.deny` or `permissions.ask` that
  is `mcp__mentat__review_work`, `mcp__mentat`, or a pattern with `*` whose part before the star
  both begin with (`mcp__mentat__*`, `mcp__*`, `*`) decides against the rule: nothing is written
  and the row names the entry. Which patterns Qwen Code itself follows was not tried; an entry that
  may cover the tool is taken as covering it.

**Hermes** gets no rule. Its headless runs (`hermes -z`, `hermes chat -q`) called an MCP tool of
the server `mentat` with no approval and no setting (Hermes Agent 0.22.5, `HERMES_HOME=<throwaway>`).
Whether they may is still told from Hermes' own record, looked at after an install and again at
every start: with the server there and switched on, the row of an installed Hermes with the review
tools says that headless sessions may start a review and that Mentat writes no allow rule for this
tool; with `enabled: false` on the server, or an entry without a command or without arguments, it
says that they cannot, and why; while `config.yaml` cannot be read, or the entry is in a form the
reader does not decode, it says that Mentat cannot tell. An empty list of arguments counts as none.

For both tools, before a rule is written or anything is said to be allowed, at every start with
automatic installation on (also when no command is due) and at every Install, what is named
`mentat` in the tool must be Mentat's by the test under "Only what is Mentat's". The test needs
neither the tree nor the copy: it also runs for the failed record of a start or an Install whose
copy could not be made, whose tree could not be read, or that was refused. When the thing is
another's, Mentat writes no rule, takes out the rule its record says it wrote for its own server
(never one the owner added), and the row says that headless sessions cannot start a review with
Mentat's tools, and why. A folder, link or file named `extensions/mentat` without Qwen Code's
install record counts as another's here. While the tool's record cannot be read otherwise, or
Hermes' entry is in a form the reader does not decode, nothing is changed and the row says that
Mentat cannot tell, on every one of these paths. With automatic installation off, a start looks
at nothing.

**The rule is there only while Mentat's own plugin is, with its review tools.** For Qwen Code the
rule Mentat wrote is taken out, through the allow-rule code, when the tool's record no longer
shows the extension (a refresh whose uninstall went well and whose install failed; an extension
found gone on the path of a tree that cannot be read or a copy that cannot be made) and when the
plugin is installed without the review tools. The next install that goes well writes it again.
While Mentat's own extension is there, or its record cannot be read, a failed copy or a failed run
leaves the rule where it is, and on record. For Codex and Antigravity nothing changed here: their
rule goes when the plugin is found removed or the owner presses Remove.

**What runs as `mentat` in the installed extension** (Qwen Code). The install record says where
the extension came from, not what it runs now. Qwen Code 0.35.0 copies the server entries of the
installed folder's `.mcp.json` into `extensions/mentat/qwen-extension.json` at the install, every
key as it is (`command`, `args`, `env_vars`), and starts the server from there; a change to the
copied `.mcp.json` in that folder changes nothing (seen by hand: `qwen mcp list` after changing
each file, throwaway `QWEN_HOME`). Before the rule is written or kept, Mentat compares
`mcpServers.mentat` of that file, key order aside, with the entry it generated for the stable
copy. A difference, or no such server while the plugin has the review tools, is "not the one
Mentat installed": the rule Mentat wrote goes and the row says so. A file that cannot be read
changes nothing and the row says that Mentat cannot tell. No command is run for either. The
price: after a refresh that failed while the copy already holds a newer entry (a new version of
Mentat), the rule is out until an install goes well.

An extension the owner uninstalled in Qwen Code loses the rule at the next start with automatic
installation on, also with an unchanged tree. Its record stays `installed` until a refresh is
due, which then records the removal as the owner's.

**A tool gone from PATH** keeps what is known of its plugin, and no command can run. What its
record said of headless reviews is not said again while it is gone (only what Mentat wrote stays
on record). At a start
with automatic installation on and on Install, Mentat still reads the tool's record: a thing
named `mentat` that is another's loses the rule Mentat wrote and is said not to be allowed, an
extension that is gone loses the rule too, and for Mentat's own nothing is changed and no rule is
written.

What Mentat wrote (`headless.wrote`) is changed only by the code that looked for the rule: its
results are marked (`toldWrote`; the mark is in memory only), and every record is stored through
`keepHeadless`, which puts the stored list into any record without the mark, whatever list that
record carries along from an older one. What a record says of headless reviews (`allowed`,
`detail`) is never handed on from an older record by a start or an Install either: it is said
again from what is read now, or left out. Mentat edits no settings file of Hermes;
`config.yaml` is changed only by Hermes' own commands.

## The state file

`<state folder>/agent-plugins.json`, written atomically and readable by the owner only. For each
agent tool: `found`, `executable`, `status` (`installed`, `failed`, `not-found`, `removed`, `off`),
`treeHash`, `pluginVersion`, `hasTools`, `detail` (the last problem), `at`, `toolRecord`,
`identity` (Qwen Code and Hermes: what Mentat's last install that went well put there, see "Only
what is Mentat's"), `selfRemoved` (Mentat is taking the plugin out itself to put it in again, see above) and, for
Codex, Antigravity, Qwen Code and Hermes (which has no `wrote`), `headless` (`allowed`: `true`, `false` or `"unknown"`; `detail`: why the
allow rule could not be written or taken out, or why Mentat cannot tell; `wrote`: the rules Mentat
wrote, each with its `file`, the containers it `made` there, and `pending` until confirmed);
`removedByOwner` is set by the card's Remove, or when the plugin was removed in the tool itself,
and cleared by the card's Install.

A missing file is a first run. A file that is there and is not the state Mentat wrote (not a
regular file, over 64 KiB, unreadable, not JSON, without `agents`, or with a record for one of the
tools that cannot be read) may have said what the owner removed. Start-up then runs no
command, copies nothing and does not write the file, and the card shows the problem. Pressing
Install or Remove for a tool starts the record again: that tool gets its new record, and the other
tools are recorded as `removed` with `removedByOwner` and `recordLost`, so that start-up leaves them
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
review tools, for Codex, Antigravity and Qwen Code whether headless sessions may start a review
(for Hermes that they may, without a rule), the last problem, and **Install** (or **Reinstall**) and **Remove**. Remove asks for
a second press. Install on a tool that was not found looks for it on PATH again. The handlers
`agentPlugins.install` and `agentPlugins.remove` take `{ agent }`, one of `claude`, `codex`,
`antigravity`, `qwen-code`, `hermes`; `agentPlugins.setAutoInstall` takes `{ enabled }`. None takes a path or a command.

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
- Qwen Code and Hermes were run on Linux only. Not tried: the junction on Windows and how
  `fs.readlink` names its target there, the JSON list of `hermes config set … args` through a
  `.cmd` launcher (a part with `"` is refused by Mentat's own launcher rule, so the install would
  fail with that reason), and macOS.
- Remove with `hermes` not on PATH removes nothing, the link included.
- The skills link is looked at and then changed: a program that puts something else under the name
  between the two is not noticed. The removal itself removes a link only, never a folder.

## Code

- `src/agent-plugin-copy.ts`: the copy, the hash, the MCP entry.
- `src/agent-plugin-commands.ts`: the fixed list of agent tools, the command plan of each, what a
  good answer is.
- `src/agent-plugins.ts`: the runner with injectable I/O.
- `src/agent-plugin-state.ts`: the record of one tool, the state file, `scrubDetail`.
- `src/agent-plugin-run.ts`: runs a plan step by step, says what was tried, what a removal took
  out and what an install made, and takes back what a failed first install made.
- `src/agent-plugin-ownership.ts`: whose the extension or server named `mentat` is, and what is
  said of headless reviews in a tool that asks for no approval.
- `src/agent-plugin-hermes-record.ts`: the line reader of Hermes' `config.yaml`.
- `src/agent-plugin-skill-link.ts`: Hermes' skills link: where it is, when it is made, replaced
  and removed, the real link calls.
- `src/agent-plugins-view.ts`: the card's view of the stored state.
- `src/agent-plugin-allow-rule.ts`: the allow rule for `review_work`: the rule of each tool, whose
  rule it is, the file view.
- `src/agent-plugin-allow-rule-json.ts`: a rule that is one entry of `permissions.allow` in a JSON
  settings file (Antigravity, Qwen Code): the reader, the byte-for-byte writer.
- `src/agent-plugin-allow-rule-toml.ts`: Codex's `config.toml`: the line reader, the rule's forms,
  the proof of an edit.
- `src/agent-plugin-records.ts`: each tool's own record of the plugin: where it is, the parsers.
- `src/agent-plugins-node.ts`: the real PATH lookup and process runner.
- `src/agent-plugins-service.ts`: the worker's side: one queue, the log, the snapshot's view.
- `panel/agent-plugins.js` and `panel/agent-plugins-actions.js`: the card and its controller.
