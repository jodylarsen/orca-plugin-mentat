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
   `hermes config set` (see "Qwen Code and Hermes" under Commands). Cursor reads `.mcp.json` from
   its own copy of the plugin's folder, and opencode reads neither: its entry is written into its
   configuration file (see "Cursor and opencode" under Commands).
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
(`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `QWEN_HOME`, `HERMES_HOME`, and for the tools that get no
command `HOME`, `OPENCODE_CONFIG_DIR` and `XDG_CONFIG_HOME`): `trustedEnvironment` changes PATH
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
only says there was nothing to remove counts as done, and only by the whole answer of that tool
for that operation (`gone` of the step in `src/agent-plugin-commands.ts`): the exit code must be
the recorded one (a run ended by the time limit or a signal, or another code, is a failure
whatever it printed), and what it printed on
each stream must be the recorded answer and nothing else. Blanks and line ends around a line are
taken off (a Windows line end too); no prefix, suffix or further line is allowed, because none
was seen. So the sentence inside a larger failure
(`Error: Extension not found. Failed to read extension registry: EACCES`), beside another line
(a warning, a stack trace), on the other stream, or from another tool's table row is a failure,
as is any other failure of a removal, also one whose words resemble them ("Required dependency
is not installed"). The answers, each from a run in a throwaway configuration with nothing
installed:

| Tool and command | Exit | Output (stdout) | Error stream (stderr) | Counts as already gone by |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.358, `plugin uninstall mentat@mentat --scope user --json` | 1 | one line: `{"command":"uninstall","outcome":"failed",...,"message":"Plugin \"mentat@mentat\" not found in installed plugins","failureCode":"not_installed"}` | `✘ Failed to uninstall plugin "mentat@mentat": Plugin "mentat@mentat" not found in installed plugins` | stdout is one JSON object with `outcome` `failed` and `failureCode` `not_installed`, and stderr is that line |
| Claude Code 2.1.358, `plugin marketplace remove mentat --json` | 1 | one line: `{"command":"marketplace-remove",...,"message":"Marketplace 'mentat' not found","failureCode":"not_configured"}` | `✘ Failed to remove marketplace: Marketplace 'mentat' not found` | the same, with `failureCode` `not_configured` and that line |
| Codex 0.180.0, `plugin remove mentat@mentat --json` | 0 | the plugin's JSON, as after a removal | nothing | nothing: it does not fail |
| Codex 0.180.0, `plugin marketplace remove mentat --json` | 1 | nothing | ``Error: marketplace `mentat` is not configured or installed`` | stdout empty and stderr that line |
| Antigravity 1.6.7, `plugin uninstall mentat` | 1 | nothing | `Error: error uninstalling plugin: plugin "mentat" is not installed` | stdout empty and stderr that line |
| Qwen Code 0.35.1, `extensions uninstall mentat` | 1 | nothing | `Extension not found. Use uninstall --slot to target another installed version.` | stdout empty and stderr that line |
| Hermes, `mcp remove mentat` | 0 | `✗ Server 'mentat' not found in config.` | not seen | nothing: every failure is a failure. Hermes cannot be run here; from its source, `cmd_mcp_remove` in `hermes_cli/mcp_config.py` prints that line and returns in both cases |

In the probe Codex also printed a `WARNING` line about its configuration folder being under
`/tmp`; that line came from the probe's own `CODEX_HOME` and is not allowed beside the answer.

**These answers are from one version of each tool.** A version that words its answer otherwise,
or adds a line, is not recognised: the removal step then counts as failed, the plan stops there,
and nothing is taken as removed (fail closed). What the owner sees: at an install or refresh of
Qwen Code, whose plan starts with the uninstall, the row is `failed` with the command and the
start of the tool's words, and the install that would follow did not run; at Remove, the row is
`failed` with "Not removed: ..." and the same words. Nothing was changed in either case. The
way on is to add the new answer to `GONE` after seeing it in a throwaway configuration.

`codex plugin list` is never called: it reaches for remote marketplaces and can hang.

These were found out by running each tool in a throwaway configuration folder (Claude Code
2.1.358 with `CLAUDE_CONFIG_DIR`, Codex 0.180.0 with `CODEX_HOME`, Antigravity 1.6.5 with `HOME`),
on Linux. Installing again over an existing install is safe in all three.

### Qwen Code and Hermes

| | Qwen Code (`qwen`, id `qwen-code`) | Hermes (`hermes`, id `hermes`) |
| --- | --- | --- |
| Install | `extensions uninstall mentat` (nothing there counts as done), then `extensions install <copy>/mentat --consent` | first, with no command, the link `<HERMES_HOME or ~/.hermes>/skills/mentat` to `<copy>/mentat/skills`. Then, with the review tools: `config set mcp_servers.mentat.args '<JSON list>'` with the arguments of the MCP entry (`--use-system-ca`, the entry file, `--config`, `<state folder>/pr-review.json`) and then `config set mcp_servers.mentat.command node` (the command last: a server with a command and no arguments is one Hermes would start); without them: `mcp remove mentat` |
| Refresh after the tree changed | the same two commands (Qwen Code keeps its own copy of the extension) | the same steps (Hermes reads the skills through the link, so only the server's entry is set again) |
| Remove | `extensions uninstall mentat` | `mcp remove mentat` (left out when Hermes' configuration shows no server `mentat`), then the link is removed when it is a link that leads into the copy |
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
  install record and the server `mentat` of the installed `qwen-extension.json`, for Hermes the
  command and arguments of the entry), and what is there now has exactly that identity; or
- it is exactly what this Mentat writes today: an extension whose install record has
  `"type": "local"` and the plugin's folder in the stable copy as `source`, and whose own server
  `mentat` is the entry Mentat generates for the copy (or which has no such server); a server with `node`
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

**Qwen Code: the installed folder must still be what Mentat's own run left**
(`src/agent-plugin-fingerprint.ts`). The origin and the server are not all the owner can change:
`qwen extensions uninstall mentat` deletes the whole folder `extensions/mentat`, with a second
server the owner added to its manifest, a skill they changed or a file of their own. So what
authorises a removing command (a refresh, a Reinstall, Remove) is the whole folder:

- **The fingerprint** is a sha256 over every folder and file under the installed folder, by
  relative name, kind (folder or file), permission bits (the mode's permission part, of the
  folder itself too) and the bytes of every file, made with the copy's tree hash (`hashTree`)
  through the injectable file view. Nothing is followed: a link or a special file anywhere in
  the folder, a folder that is itself a link, more than 2000 entries, more than 20 MiB, more than
  12 levels, or anything that cannot be read gives no fingerprint. Each file is read through one
  descriptor that goes through no link. It is of what the install left, with the review tools or
  without. Stored as `2:<hash>`. The first version (a bare `<hash>`, without the permission bits)
  is compared in its own version and replaced by the next install that goes well.
- **The gate.** Before any removing command the one gate (`commandBar` in `src/agent-plugins.ts`,
  called by `runInstall` and `removeAgentPlugin`) asks `notMentatsProblem` as before and then
  `qwenFolderBar`, which hashes the folder again in the version of what is stored. Equal: the
  commands run. Different: no command, the extension stays, and the row says "the installed
  extension was changed since Mentat installed it, so Mentat left it as it is; remove or
  reinstall it in Qwen Code yourself". No fingerprint now, or `none` stored: "Mentat cannot tell
  whether the installed extension is still what Mentat installed (why)", and no command; Remove
  then says "Not removed". Nothing there: nothing to lose, the install runs.
- **The allow rule does not go by the fingerprint.** It goes by the server alone, by the table in
  "The order of what is known": an extension with a changed skill and Mentat's own server keeps
  its rule.

**The life of the fingerprint.** One rule: a record without a fingerprint is a record from before
fingerprints, and nothing else. Whenever a run of Mentat's may have put or left a folder there
that it could not verify, and whenever Mentat saw its extension gone, the stored value is `none`:
no command until the owner acts in Qwen Code (uninstall it there; with nothing under the name
an install runs, at the next start or, where the row then says the extension was removed there,
when Install is pressed). "Verified" is the read-back of `qwenReadBack`: the install record names
Mentat's origin, the manifest has the server this attempt installs (none without the review
tools), and two fingerprints of the folder, one before and one after that look, both exist and
agree. What is stored after a run is decided in one place (`qwenSettled`), and both final stores
write it.

**The intent is on record before the first command.** Before the first command of every plan
for Qwen Code that can put the extension there or take it out (a first install, a refresh, a
Reinstall, Remove), `noteIntent` stores `inFlight` in the tool's record, at once and into
whatever is stored now, with the fingerprint of the folder as it was, or `none` when there is no
fingerprint (a first install gets a `failed` record saying "An install of the plugin was started
and has not finished."). What the run settles replaces it. So a record of this version that a
command ran behind always has a fingerprint, and `inFlight` is still there at a start only when
the worker was stopped between the first command and the final store. Then what is under the
name is Mentat's only when it is the folder on record (the run was stopped before its uninstall)
or, file for file, what an install of the present copy leaves (`qwenLanded` in
`src/agent-plugin-qwen-landed.ts`): time has passed, so the origin, the server and two agreeing
hashes are not enough, since none of them sees a file the owner added. Anything else is "Mentat
cannot tell ... a run of Mentat's that put the extension there was not finished, and
<the first difference>: this may be its own unfinished install or your change", and no command
runs, for a start, an Install and a Remove alike.

The fingerprint, the identity (`identity`), the place (`toolRecord`) and the mark of Mentat's own
removal (`selfRemoved`) are about one folder: the one this run verified, the old one that is
untouched, or none of them. `afterRun` stores the four together for a failed run.

| Event | `fingerprint` stored | `identity` stored | `selfRemoved` stored | Record | What the gate does next |
| --- | --- | --- | --- | --- | --- |
| First install, the command went well, the read-back verified | `2:<hash>` of the folder | what this run installed | no | `installed` | equal: commands run; an owner's change: "was changed", none run |
| Refresh or Reinstall went well and verified | the new `2:<hash>` | what this run installed | no | `installed` | the same |
| The command went well, the read-back did not verify: nothing there; no install record; another origin or server; the manifest unreadable, also for a moment; a link or special file in the folder, a manifest that is a link; the folder changed between the two fingerprints | `none` (the old fingerprint only if the old folder is still exactly there) | none (the old one with the old fingerprint) | only when this run's uninstall, or an earlier one of Mentat's, took the extension out and nothing is there now | `failed`, "qwen reported that the extension was installed, but ..."; no allow rule is written | nothing there: the install runs. Something there: cannot tell, no command |
| The install command counted as failed (time limit, exit code, an answer Mentat cannot read) behind an empty place (nothing there before, or this run's uninstall took it out), and the folder is there and verifies | the `2:<hash>` of what landed | what this run installed (the new version's, not the old record's), with the place it is seen in now | no: the folder is there, so its absence later is the owner's doing | `failed`, with the command's problem; the retry is due at the next start by the status | equal: the retry (uninstall, install) and Remove both run, also after the tree changed once more. The owner uninstalls it in Qwen Code: the next start stores removed by the owner and runs nothing |
| The same, and what is there does not verify | `none` | none | no: something is there | `failed` | cannot tell, no command. The owner uninstalls it in Qwen Code: the next start stores removed by the owner; Install installs |
| The same, and nothing is there | `none` | none | yes when this run's uninstall took the old one out, or an earlier mark stood | `failed` | nothing there: the next start installs again (the mark keeps it from being read as the owner's removal) |
| The uninstall failed and the old folder is exactly as it was | the old fingerprint | the old one | no: the folder is there | `failed` | equal: commands run |
| The uninstall failed and the folder is no longer the one on record (half removed), or the record had no fingerprint | `none` | none | no: something is there. (An uninstall that counted as failed and took everything out is the row "nothing is there": the mark) | `failed` | cannot tell, no command |
| The run was refused before its first command (not Mentat's, changed, cannot tell, switched off at a start, the launcher) | what was stored, also nothing for a record from before fingerprints | what was stored | what was stored when nothing is there; no when the tool's record shows something there (the mark says that nothing is) | `failed`; `inFlight` as stored | as before the run |
| **In flight**: the intent was stored and the worker stopped before the final store | the fingerprint as it was before the run, or `none` (a first install, a record without one) | as it was before the run | yes for a refresh or Reinstall of an extension that was seen; no for a first install and for Remove | as stored, with `inFlight`; a first install: `failed`, "An install of the plugin was started and has not finished." | Never taken as up to date. Nothing there: the install runs. The folder on record (stopped before the uninstall): commands run. Another folder that is file for file an install of the copy: verified, the retry (uninstall, install) runs at once and its read-back stores the record; Remove uninstalls. Anything else (an owner's file added, changed or removed, a changed manifest, a copy that moved on): cannot tell, no command, and the record stays as it is |
| Remove took the extension out, or found nothing | `none` | none | no | `removed` | nothing there: Install installs. Something put there since: cannot tell, no command |
| Remove was refused (not Mentat's, changed) and left the extension | what was stored | what was stored | what was stored | `removed`, and why it was left | an Install pressed later is judged by the same record: no command |
| Remove could not tell (unreadable, `none`, an unfinished run) | what was stored | what was stored | what was stored, and `inFlight` | `failed`, "Not removed: ..." | as before |
| Remove's uninstall failed, or reported success and the extension is still there ("Not removed: qwen reported success, but the extension is still there") | the old fingerprint when the folder is exactly as it was, else `none` | the old one with the old fingerprint, none with `none` | no: the owner's Remove settles Mentat's own removal | `failed`, "Not removed: ..." | equal: commands run; else cannot tell |
| Remove pressed while a start was refreshing (only the wish is stored yet) | what the run settled, as above | what the run settled, with `toolRecord` | what the run settled | what the run left, with `removedByOwner` and "You pressed Remove, and it has not finished" | the Remove that follows finds the folder the run verified and uninstalls it |
| The extension was found removed in Qwen Code at a start | `none` | none | no | `removed`, `removedByOwner` | as after Remove |
| The stored value is there and is no fingerprint (damaged: any other text, a number, `null`, a list) | read as `none`; the record is kept, since refusing the whole state would stop every other tool | as stored | as stored | as stored | cannot tell, no command |
| A fingerprint of the first version (bare `<hash>`) | stays until the next install that goes well stores `2:<hash>` | as stored | as stored | as stored | compared without the permission bits: equal runs, different is "was changed" |
| A record from before fingerprints (the property is missing) | nothing, until the first command of Mentat's is due; then `none` with `inFlight`, and one of the rows above | as stored | as stored | as stored | the origin and the server `mentat` as before, and the manifest's `mcpServers` must hold no other key. What else was changed in such a folder is not seen |

The place (`toolRecord`) goes with these rows: a folder that is there and not verified after a
first install, and one an unfinished first install left that a start then refuses, is stored by
the path it was seen at, so that the owner's uninstall is asked about by `heldBack` and recorded
as removed by the owner, with no command.

A row that only said the tool was not found or installation was off becomes a `failed` record
when the intent of an install is stored, and no start and no press replaces a record that has
`inFlight` or a fingerprint (also `none`) by a blank one, whatever its status says and whether
the tool is on PATH or automatic installation is on (`knownRecord`).

Not in the table because no record of Mentat's says anything: an extension with Mentat's origin
and server on a machine where Mentat has no record of Qwen Code at all, a record that only says
the tool was not found or installation is off, a failed record of a first install that never
started a command, or a record that was lost. It is judged like a record from before
fingerprints. A record behind which a command ran is never in that state.

**What `qwenLanded` compares** (Qwen Code 0.35.1, a throwaway `QWEN_HOME`, no model run; the
folder after `qwen extensions install <copy>/mentat --consent` was compared with the copy file
by file). Qwen Code copies every file and folder of the source as it is and writes three files
itself:

| File in the installed folder | What Qwen Code writes |
| --- | --- |
| `.qwen-extension-install.json` | `{"source":"<copy>/mentat","type":"local","originSource":"Claude","externalContent":false}` |
| `qwen-extension.json` | `name`, `version` and `description` of the copy's `.claude-plugin/plugin.json`, and `mcpServers` of the copy's `.mcp.json` when it has one |
| `.claude-plugin/plugin.json` | written again: the copy's object with those `mcpServers` added |

The three are compared as JSON values against what the present copy gives (how they are spaced
and ordered is nothing of the owner's), every other file byte for byte, and no name may be
missing or more; the comparison stands between two fingerprints of the installed folder that
both exist and agree. Permission bits are not compared: the copy is the owner's alone, the
installed folder is not. A version of Qwen Code that writes the three otherwise is not verified:
the row says that Mentat cannot tell, no command runs, and the owner uninstalls the extension in
Qwen Code. The same holds for a folder a stopped run installed from a copy that has changed
since (a new version of Mentat started before the unfinished run was seen).

**The order in `heldBack`.** Mentat's own unfinished removal (`selfRemoved`, with the place the
extension was seen in) is asked before "removed where it was seen". That order is right only
because the mark now stands only with nothing there: it is stored with a failed run when Mentat's
uninstall took the extension out and the record shows it absent afterwards, and with the intent
of a refresh, where a stopped worker leaves either the folder on record or nothing or a folder
judged by `qwenLanded`. Every row that leaves something there stores no mark, so an absence
later is recorded as the owner's removal. One case is left where the mark stands with a folder
there: the worker stopped between the intent of a refresh and its uninstall (see "Not covered"
under "Is the plugin still there?").

A failed run with a folder that verifies stays `failed` and is not turned into `installed`: the
tool said it failed, and the read-back proves where the folder came from, what its server is and
that it held still, not that every file was copied. The fingerprint is stored so that the retry,
which is an uninstall and an install, is allowed to run instead of being refused for ever. The
identity and the place of that folder are stored with it, and the mark of Mentat's own removal is
not: a refresh from one version to the next that landed and counted as failed is refreshed again
by a third version, and removed by Remove, by its own server and not the first version's.

Probe (Qwen Code 0.35.0, and again with the permission bits on 0.35.1; a throwaway `QWEN_HOME`,
no model run): after `qwen extensions install <copy>/mentat --consent` the folder
`extensions/mentat` is a real folder (mode 0700; its folders 0755, its files 0644) with the copy's
files, plus `.qwen-extension-install.json` and `qwen-extension.json`, and with
`.claude-plugin/plugin.json` written again by Qwen Code (reformatted, `mcpServers` added); so the
fingerprint is read back from the installed folder and cannot be worked out from the copy. The
folder was hashed (names, kinds, modes, contents) after the install and again after each of
`qwen extensions list`, `qwen mcp list`, `qwen extensions disable mentat`,
`qwen extensions list`, `qwen extensions enable mentat`, `qwen mcp list`,
`qwen extensions update mentat`, `qwen extensions update --all`,
`qwen extensions settings list mentat` and `qwen --version` (all exit 0): the hash never
changed. Qwen Code keeps its switches outside the folder (`extensions/extension-enablement.json`,
`extension-store/state.json` with `state.previous.json` and `lock`, `installation_id`). So no
name is left out of the fingerprint. Not tried: whether a model session or
`qwen extensions settings set` writes into the folder; if one does, Mentat stops refreshing and
says that the extension was changed, which the owner settles by reinstalling it in Qwen Code.

**Installed only when it is there.** `qwen extensions install` that exits 0 with its success line
is not taken at its word. Before `installed` is stored (`afterRun`, `qwenReadBack`) the tool's
record is read back between two fingerprints of the folder, which must both exist and agree: a
folder that holds a link is not installed, since the record readers follow a link and the hash
does not, and a manifest that is a link to a file elsewhere would decide what runs with the
allow rule. Otherwise the record is `failed` with one of "qwen reported that the extension was
installed, but nothing is there", "... but what is there is not what Mentat installed: ...",
"... but its folder could not be read whole: ..." or "... but the extension's folder was changed
while Mentat read it back", and no allow rule is written for it. `runInstall` reports what its
uninstall took out also when its commands went well, so that a refresh that then finds nothing
there keeps the mark of Mentat's own removal and the next start installs again.

**Hermes: the same question does not arise.** Hermes' commands touch one thing of the owner's,
the entry `mcp_servers.mentat`, and it is compared whole (command, every argument, nothing else
but `enabled`) before every command and before `takeBack`. The skills are not a copy in Hermes'
folder: `skills/mentat` is a link into Mentat's own stable copy, which only Mentat writes, and
the link is removed only when it leads there. There is no folder of Hermes' that a command of
Mentat's deletes, so nothing was changed here.

**Hermes: the skills link at a start with the same tree.** A start that runs no command for
Hermes (the tree is the one installed, automatic installation on, the copy intact) still looks
at the link (`keptSkillLink`): a link that is right is left without any write, whatever the
server is; a link that is missing is made again, and the log names it; a link of Mentat's that
leads elsewhere in the copy (a folder of the copy that is not its skills) is set right. A folder,
a file or a link that leads elsewhere under the name is left, the plugin stays `installed`, and
the row says "The skills of the plugin are not linked into Hermes: ..." until it is gone. No
server command runs. With the review tools installed, both writes, making a link and replacing
one, happen only while Hermes' configuration shows the server `mentat` and it is Mentat's own,
by the test that stands before every command (`foreignProblem` with the stored identity). An
entry that is gone, another's, in a form the reader does not decode, or in a file that cannot be
read may be the owner taking the plugin out or putting their own server there, so the link is
left as it is, missing or stale, and the row says that Mentat cannot tell, with Reinstall and
Remove as the ways on.

**Hermes: Remove runs no command it has no reason for.** Hermes' record is its server entry.
When that record shows no server `mentat` (also when there is no `config.yaml`), Remove leaves
out `hermes mcp remove mentat`: there is nothing for it to take out, and for a Hermes that never
ran it would be Hermes' first command, which sets up its runtime (about 880 MB) and is ended by
the time limit. The link step runs only when something is under the link's name. So Remove on a
Hermes that never ran (no configuration, no `skills` folder, the row failed with the advice to
start Hermes once) runs nothing and stores `removed`. A record that cannot be read is not
"absent", and Mentat cannot tell whose server is there: the server step is left out then too,
only the link step runs, and the row is `failed` with "Not removed: ..." and why the
configuration cannot be read.

**Nothing at a start over what the owner switched off.** An extension that is switched off in
Qwen Code is not installed over by any start, with or without a record of Mentat's, since the
install would switch it on again; the row says so, and the owner's Install does both.

**Hermes' server is written by two commands, and Hermes has no lock.** `config set …args` and
`config set …command` each read, change and write the whole `config.yaml`. Another Hermes session
may save a server `mentat` of its own between them. So Mentat reads Hermes' record again before
the second command and goes on only when the entry is exactly what this attempt wrote so far
(this Mentat's arguments, with the command it had or none), and reads it once more after the
last command: `installed` is stored only when the entry is `node` with this Mentat's arguments.
The comparison is of the whole entry, every key and value under `mcp_servers.mentat`: what was
there before the plan (Mentat's own entry, with the owner's `enabled` if it has one, or nothing)
with this attempt's arguments and, after the second command, `node`. A key another session added
meanwhile (`enabled: false`) makes it another's, as does any key the reader does not decode.
Anything else stops the plan with "the server mentat in Hermes' configuration was changed by
another while Mentat was installing", nothing more is written, and what is there is taken back
only if it is still, key for key, what this attempt wrote. Known and not closed: the time between one
such read and the write of the same step, in which Hermes itself would write over the other's
entry. A single command for the whole entry would not close that either. The source of the
Hermes installed on this machine suggests one (`hermes config set mcp_servers.mentat '<JSON
object>'`, the value being parsed as a mapping); it was not run, since that Hermes refuses every
command at present ("no dependency environment is committed for this install; run `hermes pm
repair`") and the repair would change the real installation, and `hermes mcp add` asks questions
and cancels without a terminal (0.22.5). Mentat therefore keeps the two commands it has run.

Each attempt keeps count of the server-writing commands it ran. Once a read-back finds a
difference, the server is not this attempt's any more: no further write, and nothing of the
server is taken back or put on record, whatever the entry looks like later (the skills link this
attempt made still goes). Without such a refusal, the server is taken back after a failed first
install only when the entry read right before the removal is, key for key, what the commands
that ran would have left: the arguments alone after one, the whole entry after two; a command
that was tried and failed may have written, so both its "before" and its "after" count.

What another Hermes session can do to the entry, and what Mentat then does (first install; each
cell has a test in `src/agent-plugins-ownership.test.ts`):

| The other session | between the two commands | after the last command | after a failed second command |
|---|---|---|---|
| removes the entry | no second write; failed, "changed by another"; nothing taken back | failed, "changed by another"; nothing taken back | nothing there to take back |
| adds a key (`enabled`) | the same | the same | left as it is; failed, "could not be taken back" |
| changes the arguments | the same | the same | left as it is; failed, "could not be taken back" |
| sets `command: node` itself | the same, although the entry now looks finished | the entry is what Mentat wrote: installed | looks like what the failed command would have left: taken back (Mentat cannot tell the two apart) |
| replaces the whole entry | the same | failed, "changed by another"; nothing taken back | left as it is; failed, "could not be taken back" |

In every failed cell the skills link this attempt made is removed and the stored `identity` is
unchanged. On a refresh (a server of Mentat's was there before) the same read-backs stop the
plan, and nothing is ever taken back; `identity` changes only when the entry is what this
attempt's commands would have left. Before the first command there is no read-back beyond the
ownership test: what another session saves between that test and the first command is written
into (the known window, as within any one step).

**Hermes through a `.cmd` launcher (Windows).** Hermes runs on native Windows (its README:
"Native Windows is fully supported"), and its installer publishes `hermes.exe` in
`%LOCALAPPDATA%\hermes\bin`, with a `hermes.cmd` only as the fallback when it cannot make the
executable (`hermes_cli/_launchers.py` of the Hermes installed on this machine; read, not run).
Mentat looks for `.exe` before `.cmd`, so the executable is used when it is there. A `.cmd` is
started through `cmd.exe`, and `spawnPlan` refuses every argument with `"`, `%`, CR or LF, since
`cmd.exe` ends its quoting at `"` and expands `%NAME%` inside it; the server's arguments go as a
JSON list, which has double quotes. So with only a `.cmd` launcher Mentat sends no command at
all and stores a failed record that says: "Hermes is started through a .cmd launcher here, which
cannot be given the server's arguments. Add the server by hand: copy the entry "mentat" of
`<copy>/mentat/.mcp.json` (command and args) to mcp_servers in `<config.yaml>`, then press
Install". Every start says the same and runs nothing. Once the entry is there as Mentat would
write it, the install makes the link, sends no server command, and is stored as installed. Not
tried on a real Windows machine: the tests use the injected runner with a `.cmd` path.

**A plan is checked against the launcher before its first step.** The refusal above is one case
of a rule for every tool: before anything is stored or run, every command of the plan is put to
the launcher guard (`launcherProblem` in `src/agent-plugin-launcher.ts`, the one function
`spawnPlan` refuses by), and a plan with a command it would refuse is not started
(`launcherBlocked`; in `runInstall` before the removal is put on record, and again at the top of
`runPlan` for every plan). Without it a refresh of Qwen Code through `qwen.cmd`, with a `%` in
the path of the state folder, ran its uninstall (no `%`) and was then refused the install, so
that a working extension was lost at every retry. Now the row is a failed record, the same at
every start: "Qwen Code is started through a .cmd launcher here, and "<the argument>" cannot be
passed to a .cmd launcher safely. Mentat ran no command and left what is in Qwen Code as it is",
and the extension stays. The only plan that goes on without the refused commands is Hermes' with
the entry already there by hand.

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

### Cursor and opencode

Mentat runs **no command** of these two tools (`isPlaced` in `src/agent-plugin-commands.ts`). Their
plan is one step that puts Mentat's own files or entries where the tool reads them, and one that
takes them out; the log names it `cursor-agent: put Mentat's plugin where the tool reads it (no
command)`. The step stands behind the same gate, the same intent on record and the same record
as a command of another tool.

| | Cursor (`cursor-agent`, id `cursor`) | opencode (`opencode`, id `opencode`) |
| --- | --- | --- |
| Install | a copy by content of `<copy>/mentat`, without its `hooks` folder, as the folder `~/.cursor/plugins/local/mentat` | two entries in opencode's global configuration file: the server `mcp.servers.mentat` = `{ "type": "local", "command": ["node", <the arguments of the MCP entry>] }` (only with the review tools) and `<copy>/mentat/skills` in the list `skills`. **Only on the owner's press** where the file has neither yet: a start writes no first entries ("Which opencode reads Mentat's entries") |
| Refresh after the tree changed | a new folder is built whole and takes the place of the old one | the server's entry is replaced when it changed (the entry file moves with every Mentat version); the skills are read from the copy, so nothing else changes |
| Remove | the folder is deleted | the two entries are taken out, and the containers Mentat made for them when they are empty |
| Where it lands | `<home>/.cursor/plugins/local/mentat/` | `opencode.json` or `opencode.jsonc` in `OPENCODE_CONFIG_DIR`, else `<XDG_CONFIG_HOME>/opencode`, else `~/.config/opencode` |
| Found by | `cursor-agent` on the trusted PATH | `opencode` on the trusted PATH |

**Cursor.** What was found, with `cursor-agent` 2026.12.29-c9d2c23 on Linux, in a throwaway `HOME`,
not logged in and with no model run. `/usr/bin/cursor-agent` is a wrapper that starts
`/usr/lib/cursor-cli/cursor-agent --disable-auto-update`.

Seen by running it:

- There is no command that installs or removes a plugin from a folder. `cursor-agent plugin` has
  only `marketplace add|list|remove|update`, and a marketplace is a git URL.
- `cursor-agent mcp list` works without a login and shows the servers of `.cursor/mcp.json` and
  `~/.cursor/mcp.json` only; a plugin's servers are not in that list.
- `cli-config.json` is written to `$CURSOR_CONFIG_DIR`, else `$XDG_CONFIG_HOME/cursor`, else
  `~/.cursor` (all three seen). A fresh one has `"permissions": { "allow": ["Shell(ls)"], "deny": [] }`
  and `"approvalMode": "allowlist"`.

Read in the program's bundled source, **not seen running** (it loads plugins only in a session,
which needs a login):

- Local plugins are the folders under `<HOME>/.cursor/plugins/local`, with `HOME` from the
  environment; the folder's name is the plugin's name, and a name that starts with a dot is
  skipped.
- A link there is taken only when its target lies inside `~/.cursor/plugins/local`. A link to
  Mentat's stable copy would therefore not be loaded: this is why Cursor gets a copy by content,
  the one tool that is not pointed at the stable copy itself. The copy is made from the stable
  copy and never from the plugin's own folder.
- The manifest is the first of `.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`,
  `plugin.json`; the MCP servers come from `.mcp.json` or `mcp.json` (`mcpServers`, stdio only);
  the plugin's server is named `plugin-mentat-mentat`.
- The loader maps Claude Code hooks onto Cursor's. Mentat's hooks (the command guard) were written
  for Claude Code's hook input and were not tried in Cursor, so `hooks/` is **left out** of what
  is placed: Cursor sessions get the skills and the review tools, not the command guard.
- Loading of local plugins may depend on a claim of the logged-in account
  (`readUserLocalPluginImportsAllowedForClaim`).

So whether a Cursor session shows the plugin's skills and tools after Mentat placed the folder is
**not verified**; what is verified is what Mentat does to the folder.

The folder is among the owner's own plugins, so it gets what Qwen Code's installed extension has
(see "Only what is Mentat's" and "The life of the fingerprint"): Mentat stores a fingerprint of
the whole folder (every name, kind, permission bits, every file's bytes) after it placed and read
it back, and replaces or removes the folder only while it still has that fingerprint. The gate is
the same one (`commandBar` in `src/agent-plugins-gate.ts`), asked before the intent is stored and
once more right before the folder is touched.

| What is at `plugins/local/mentat` | Mentat's record | What Mentat does |
| --- | --- | --- |
| nothing | anything | places the folder |
| a folder | no fingerprint (Mentat never placed one) | nothing: "a folder named mentat is in Cursor's local plugins that is not Mentat's"; Install fails with that, Remove leaves it |
| a folder with the stored fingerprint | `2:<hash>` | replaces or removes it |
| a folder that differs from the stored fingerprint | `2:<hash>` | nothing: "was changed since Mentat placed it" |
| a folder | `none` | nothing: Mentat cannot tell, and says so |
| a folder | `inFlight` (a run was started and the worker stopped) | its own only when it is, file for file, what that run places from the copy as it is now; otherwise nothing, and the row says that it may be the unfinished run or the owner's change |
| a link or a file | anything | nothing: it is not a folder and not Mentat's |
| the folder is gone where Mentat placed it | `toolRecord` | the owner removed it: `removed`, left out until Install |

How it is placed: the new folder is built whole beside the place as
`.mentat.tmp-<uuid>` (Cursor skips names that start with a dot), compared with what was wanted,
and moved in by a rename. Cursor therefore never reads half a plugin, and a run that stops leaves
the old folder, the new one, or nothing (which the record's `selfRemoved` tells from the owner's
removal). Files are `0600`, folders `0700`. Every folder of the copy is made, one that holds no
file too: the folder is read back against the whole copy, folders included.

**Nothing is deleted under the name the owner's programs know.** A fingerprint and a delete are
two steps, and a file saved into the folder between them would be deleted with it. So, for a
Reinstall, a refresh and a Remove alike (`setAside` in `src/agent-plugin-cursor.ts`):

1. the gate is asked for the folder at its place;
2. the name `.mentat.tmp-<uuid>.old` goes on Mentat's record as *moved, not verified*, and the
   folder is moved to it in one rename;
3. the gate is asked again, for the folder under its new name: it must be Mentat's own by the
   install's fingerprint on record (or, after a run that was stopped, file for file what that run
   places). Only then does the record say *moved and verified*, with that fingerprint. Nothing
   the gate saw before the move, and no hash taken around the move, stands for what was moved;
4. only then is it deleted (a Remove), or deleted after the new folder is in place (a put).

| What happens | What Mentat does |
| --- | --- |
| the folder under its new name is not what it was, or not Mentat's | it is moved back to its place; nothing is deleted; the row says that it was changed |
| it cannot be moved back (the place is taken meanwhile) | it stays as `.mentat.tmp-<uuid>.old`; the row's line begins with that path; Mentat never deletes it |
| the new folder cannot be moved in | the old one is moved back; when that fails too it stays as `.mentat.tmp-<uuid>.old` and the row's line begins with the path |
| the folder set aside cannot be deleted, or changed after the new one was moved in | it stays; the row of the installed plugin names the path and says to delete it by hand |
| the folder the new copy was built in can neither be moved in nor deleted | it stays as `.mentat.tmp-<uuid>`; the row names the path and says to delete it by hand (it holds only Mentat's copy) |

A folder that is not Mentat's goes back to its place **first**, and its name comes off the record
after that. A run that stops between the two leaves a name on the record with no folder, which
the next run takes off; a run that stops before the move back leaves the folder on the record as
*moved, not verified*, and the next run names it to the owner. The other order would leave a
folder with the owner's files that no record and no row names.

A Remove looks at the record of those folders first, as a put does, also when the plugin folder
itself is gone: it may be the first run after one that stopped. It clears what is Mentat's own
by the record, names what it leaves, and with a record it cannot use it removes nothing.

**Where a folder is comes first in the row's line.** A row's line is cut at 400 characters
(`scrubDetail`), and the reason a folder was left can be long by itself. So a problem about the
folder that was in the plugin's place begins with its path ("What was in the plugin's place is now
`<path>`, where Mentat leaves it: …"), the sentences about folders Mentat built or an earlier run
left stand in front of any other problem, and a failed move or delete is said by its error code
(`EPERM`) where the error has one: Node's text of a failed rename carries both paths in full.
What cannot be promised: with several folders left at once (the folder of this run and more than
one of earlier runs), the line can still be cut before the last of them.

**What Mentat made beside the place is told by a record, never by a name or an age.** Another
program, or the owner, can make a folder named `.mentat.tmp-<uuid>`. The names of the folders
Mentat makes there are kept in `<state folder>/agent-plugin-cursor-staging.json`
(`src/agent-plugin-cursor-staging.ts`: `{ "schema": 1, "entries": [{ "dir", "name", "kind":
"staging" | "aside" | "left", "fingerprint"? }] }`, `0600`, written atomically). A name goes on that record
before its folder is made or moved to, and comes off once the folder is gone. What an earlier run
left is cleared at the next put only when the record names it and the state of its record allows
it:

| State on the record | How it comes about | What a later run does |
| --- | --- | --- |
| `staging`, no fingerprint, no folder | the name was recorded and the run stopped before it made the folder | takes the name off the record |
| `staging`, no fingerprint, a folder (*building*) | the run stopped while it wrote the files | deletes it only when every file in it is one Mentat places, with the same bytes; else leaves it |
| `staging` with a fingerprint (*built and verified*) | the folder was built and compared, and the run stopped before it moved it in, or could not | deletes it while it has that fingerprint; else leaves it |
| `aside`, no fingerprint (*moved, not verified*) | the name was recorded, and the run stopped before the move (no folder), after the move and before the gate's second answer, after an answer of "no" and before the folder was moved back, after it was moved back and before the name came off (no folder), or the folder could neither be moved back nor taken off the record | **never deletes it**, whatever it holds, and names it to the owner; with no folder the name comes off the record |
| `aside` with a fingerprint (*moved and verified*) | the gate found the moved folder to be Mentat's by that fingerprint, and the run stopped before the delete, or could not delete | deletes it while it has that fingerprint; else leaves it |
| `left` | a folder of either name that a run could not clear or must not: one that could not be moved back, one that could not be deleted, one of the rows above that a later run left | **never deletes it**; every run names it in the row, until the row that names it is stored; then it comes off the record. With no folder (the owner deleted it) the name comes off without a word |
| not on the record | another's folder of such a name; or one Mentat left and the owner's row named | never touched |

A folder that is left is the owner's from then on, and the row names its path and says to look
into it and delete it by hand (also in the row of a plugin that is installed:
`PlaceResult.note`, carried into the record's `detail`). That holds for the folder a run built
itself and could not clear, too. **What a run says may never be stored**: the worker can stop
between the step and the write of the row. So a folder that is left stays on the record as
`left`, which no run deletes, and comes off only once Cursor's row is stored with its name in
it (`cursorRowStored`, called where the state file is written; a name the 400 characters of the
line cut off stays on the record). Until then every run names it again: a put and a Remove by
their own look at the record, and every other run (one the gate refused, a start with nothing
due) by `withCursorLeft`, which puts the folders the row does not name yet in front of its
line. A record that cannot be
read, or that names anything but a folder of those two forms, is no record: nothing is placed or
removed for Cursor until the owner deletes the file (the row says which). The record is read
only up to 64 folders and 64 KiB, and **never written past either**: a write that would make it
larger is refused before the file is touched, so the record that is there stays readable, and a
put that cannot record the name of its new folder places nothing.

A stop after every single step (each write of the record, each rename, each delete) of a put and
of a Remove is tried in `src/agent-plugin-cursor.test.ts`, with a file saved into the folder
right after the gate's first look: no later run deletes that file, and the first later run
names every folder that is left beside the plugin's place.

**opencode.** What was found, with opencode 2.7.0 on Linux (the runtime Orca bundles; no
`opencode` is on PATH on this machine), in a throwaway `HOME` with throwaway XDG folders, with no
login and no model run.

Seen by running it:

- The global configuration folder is `OPENCODE_CONFIG_DIR` when set, else
  `$XDG_CONFIG_HOME/opencode`, else `~/.config/opencode`: `opencode mcp add --global` wrote
  `opencode.json` into each of the three in turn (tried again 2026-12-31).
- Both `opencode.json` and `opencode.jsonc` are read there; `config.json` is not. Comments and a
  trailing comma are accepted.
- `opencode mcp add --global <name> -- <command...>` writes
  `"mcp": { "servers": { "<name>": { "type": "local", "command": [...] } } }`, keeps the file's
  comments, and makes `opencode.json` when there is no file. There is **no `mcp remove`**.
- With `"skills": ["<folder>"]` in the global file, `opencode api skill.list` listed the plugin's
  17 skills from that folder, and `api mcp.list` showed a server written to `mcp.servers.mentat`.
- `opencode debug config` started a background service (`opencode serve --service`) and wrote a
  `service.json` with a password for it. Even `opencode --version` appends to its log and touches
  its database under `~/.local/share/opencode`.

From the published schema (`https://opencode.ai/config.json`, fetched 2026-12-31): `mcp.servers.<name>`
is the present key and `mcp.<name>` the deprecated one; a local server is
`{ type: "local", command: [...], cwd?, environment?, disabled?, ... }` with no further keys
allowed; `skills` is a list of strings (the object form `{ paths, urls }` is deprecated);
`permissions` is an ordered list of `{ action, resource, effect }`.

#### Which opencode reads Mentat's entries

Mentat writes the present form: the server under `mcp.servers`, and `skills` as a list. Read in
opencode's sources (repository `anomalyco/opencode`, which `sst/opencode` redirects to; tags read
through the GitHub API on 2026-12-31) and in the migration guide
(`https://opencode.ai/docs/migrate-v1.md`); **no older opencode was run**:

| opencode | What it does with `mcp.servers.<name>` and `skills: [...]` | Source |
| --- | --- | --- |
| 2.0.0 and later | reads them: this is its own form | `packages/core/src/config/normalize.ts`; the bundled 2.7.0 was run (above) |
| 1.18.24 to 1.19.x | reads them through a compatibility layer | commit `03afae5b95` "feat(opencode): load supported v2 config in v1 (#45421)", `packages/opencode/src/config/v2-compat.ts` (`normalizeMcp`, `normalizeSkills`); first tag that has the file is v1.18.24 |
| 1.18.23 and older | **refuses the whole configuration**: `mcp` is a record of servers, each `local` or `remote` by its `type`, or `{ enabled }`, and `skills` is `{ paths?, urls? }`; a file that does not fit throws `InvalidError` when it is parsed | `packages/core/src/v1/config/config.ts`, `ConfigParse.schema` at tag v1.18.23. What the owner then sees was not tried |

Both lines are started as `opencode` and read the same files; the migration guide says not to
point version 1 at files in the form of version 2.

**The version of the `opencode` on PATH cannot be told without starting it.** An install from
npm has a `package.json` beside the launcher, but the install script and Orca's runtime put one
program file there (the bundled 2.7.0 is a single binary of about 270 MB with no package file
beside it), and starting opencode is what Mentat does not do (`--version` writes to its log and
its database). So Mentat takes the route that fails closed:

- **A start puts nothing into a configuration that has nothing of Mentat's.** The row is
  `failed` and says so: "Mentat writes its entries in the form opencode 1.18.24 and later read …
  Press Install if yours is 1.18.24 or later", with what to add by hand. No file is made.
  This is decided twice, and the second time **on the very read the edit is made from**
  (`OpencodePutHow.atStart`): a start goes on only when its first look found entries of Mentat's
  (a file that cannot be read then stops it, with why), and its step writes only when a file in
  the read it edits holds something of Mentat's. A file another saved, emptied or deleted
  between the two looks gets no first entries, and none is made.
- **A start does not put back one entry the owner took out by hand.** With the skills folder
  there and the server gone (or the reverse), the entry that is there is kept current and the
  other is left out; the row says "… was taken out of opencode's configuration by hand, so
  Mentat did not put it back. Press Install to have it again", and what was Mentat's stays on
  record, so that the next start leaves it out again. A server goes in at a start only when
  the plugin on record had no review tools and no server of Mentat's is on record: then it is
  new, not removed.
  The record then says what the files have, not what the plugin brings (`PlaceResult.holds`):
  with the skills folder there and the server held back the row is one without the review
  tools (`hasTools: false`, no line about headless reviews). When such a start leaves nothing
  of Mentat's in any file (the skills folder was taken out, and the plugin has no review tools
  any more, so its server goes), the row is `removed` as the owner's removal, with nothing on
  record as Mentat's, and no start writes again until Install.
- **The owner's Install writes**, whatever the version: the owner was told which versions read it.
- **A start keeps entries current that are there** (the server's arguments move with every
  Mentat version): entries of Mentat's in the file are in this form already, by the owner's
  press, so a refresh brings no form in that was not there.
- The panel's row for opencode says the same before anything is pressed.

A file with both forms. An owner's older servers `mcp.<name>` beside `mcp.servers` are still
read: 2.7.0 merges the two (read in the bundled program: on one name `servers` wins, with a
diagnostic), and the compatibility layer of 1.18.24 and later keeps both (there the old-form
entry wins on one name). So a file with old-form servers of other names is edited like any
other; only an old-form entry named `mentat` stops an Install (below). A mixed file was not run.

Decisions that follow:

- **No opencode command is run**, not even `mcp add`: there is none for the removal, none for the
  skills folder, a command may start the background service, and a file edit can be proved where
  a command's effect can only be read back. The tool is still looked up on PATH, as the sign that
  the owner uses it.
- **Only `opencode` on the trusted PATH counts.** The runtime Orca bundles
  (`<Orca's configuration>/agent-runtimes/opencode2/<version>/opencode`) is not looked up: it is
  inside Orca's own versioned folders, which the plugin must not depend on, and its presence does
  not say that the owner uses opencode. It reads the same global configuration, so an owner who
  wants the plugin in Orca's opencode sessions has it as soon as `opencode` is on PATH and
  installed here.
- Not verified: whether opencode passes the worker's environment on to a local server (the
  variables of `MCP_ENV_VARS`), what it reads beside `OPENCODE_CONFIG_DIR` when that is set, and
  anything on Windows or macOS (the folder is taken from the same variables there).

The file is the owner's, edited by hand and by opencode, with comments. So it is **never written
again from what was parsed**:

1. Both files are read once each: a regular file of the user's own, never through a link, at most
   1 MiB, UTF-8. The reader (`src/agent-plugin-jsonc.ts`) takes JSON with `//` and `/* */`
   comments and one trailing comma, white space of space, tab and line ends only, and at most 64
   levels; it is one pass by position with no pattern that can be tried again. A line ends at a
   line feed, with or without a carriage return in front, and at nothing else. Other readers
   (`jsonc-parser`, which opencode 1.x uses; JavaScript's own rules) also end a line, and a `//`
   comment with it, at a carriage return by itself and at U+2028 and U+2029; U+0085 is a line end
   in Unicode. Text behind one of those would be comment to Mentat and a key (`"mcp"`, a second
   `"command"`) to opencode. So **the file is not read at all**, and so not edited, when it has a
   carriage return that no line feed follows, anywhere, or one of U+2028, U+2029 and U+0085
   inside a `//` comment. Inside a text and inside a `/* */` comment those three end nothing and
   are read.
2. The change is worked out as text edits (`src/agent-plugin-jsonc-edit.ts`,
   `src/agent-plugin-opencode-edit.ts`): a member is inserted behind the last one of its
   container, in the file's own indentation and line ends, or taken out with its comma and its
   line. Every other byte stays, the byte order mark and Windows line ends included.
3. **Every edit is proved before it is used**: the new text is read again, its settings must be
   the old settings plus or minus exactly Mentat's entries (compared as canonical JSON), and its
   comments must be the same ones in the same order. An edit that cannot be proved is refused.
4. What is Mentat's is put on record **before** the write (`identity`: the servers and skills
   folders it wrote, as `s:<canonical JSON>` and `k:<path>`), and after a write that was read back
   the record is exactly what is there, with the containers Mentat made, **for each file by
   itself, by its path** (`m:<path of the file>:mcp`, `…:mcp.servers`, `…:skills`): a container
   of the same name in the other file, or in a file of another configuration folder, is the
   owner's, and Remove leaves it. A mark that names no file says nothing.
5. The file is written only in the place of the very bytes that were read
   (`SettingsFiles.replace`, the same compare-before-replace as the allow rule's files, keeping
   the file's mode), or made where nothing was (`create`). It is read back afterwards.
6. An edit whose result would be larger than the 1 MiB Mentat reads is refused before anything is
   put on record or written: Mentat could not read its own file afterwards.

How a file is made (`create` in `src/agent-plugin-allow-rule.ts`): the file's own name is never
opened, written or removed, because another program can put its file there at any moment and a
name cannot be proved to be still Mentat's. The content is written whole to a temporary file
under a random name in the same folder, made exclusively with mode `0600`, and that file gets the
name by a **hard link**, which fails when anything has the name (a link included) and replaces
nothing. Whatever happens, only the temporary name is removed. Node's `link` makes hard links for
files on NTFS too. Where the file system makes none (FAT, exFAT, some network shares) no file is
made and the row says why, with what to add by hand: a copy or a rename there could write over
another's file. Not tried on Windows.

Two files, one write. Mentat writes one file in a run. When the other file holds an entry of
Mentat's too (the owner copied it), that entry is not brought up to date, and what makes it
Mentat's stays on record for as long as that file holds it: the server it has there (`s:`), the
skills folder (`k:`) and the containers Mentat made in that file. So after the review tool moved
and the first file was refreshed, the older entry in the second file is still Mentat's: it does
not stop a Reinstall, and Remove takes it out. (Refreshing both files in one run was the other
choice; a run stopped or refused between the two writes would need the same kept record, so the
record alone is used.)

One exception: **a plugin without the review tools has no server in any file.** When the wanted
tree has none, Mentat's server is taken out of the other file too (its skills folder there is
left as it is). One that cannot be taken out (a comment inside it, a write that fails) makes
the run fail with that file's name, and stays Mentat's on record.

**Marks of containers do not outlive the entries.** A file that holds nothing of Mentat's when
an Install writes into it has no container of Mentat's, whatever the record says it once made
there (the owner wrote the file again): only what that Install makes is on record. And after a
Remove that failed in one file, the record keeps the containers only of the files that may
still hold something of Mentat's; a file that was cleared has none.

Mentat writes into the file that holds its entries already, else `opencode.json` when it is
there, else `opencode.jsonc` when it is there, else a new `opencode.json`.

| What the file holds | What Mentat does |
| --- | --- |
| no server `mentat` | Install adds its entries |
| the server Mentat wrote (by its record) or writes today | Install replaces it when it changed; Remove takes it out |
| a server `mentat` that is neither, under `mcp.servers` or the old key `mcp.mentat`, in either file | **never changed, never removed.** Install fails: "A server named mentat is in <file> that Mentat did not write". Remove still takes Mentat's skills folder out and the row says which entry was left, in which file, and why |
| an entry `mcp.servers.mentat` with a key twice inside it, at any depth | another's, whatever it reads as: read as JSON the later key wins, so it could compare as Mentat's and go with the value the owner wrote before it. Never changed, never removed; the row says "a key is there twice inside it" |
| an entry under the old key `mcp.mentat` beside Mentat's own `mcp.servers.mentat` | the two are judged each by itself: Remove takes Mentat's own entry and its skills folder out and leaves the old-key entry, and the row says so ("the old key, which Mentat never writes"). Install beside it is still refused |
| Mentat's skills folder in `skills` | Remove takes that entry out, and no other |
| a file that is no JSON with comments, not UTF-8, over 1 MiB, a link, a folder, another user's, or one with a line end Mentat does not read as one (a carriage return by itself; U+2028, U+2029 or U+0085 in a `//` comment) | nothing: the row says which file and why, with what to add by hand |
| a layout the edits do not cover: any key twice in the object `mcp`, `servers`, `mentat` or `skills` is looked up in, the empty name `""` included (opencode's reader would take one of them, and Mentat does not guess which), `mcp`, `mcp.servers` that is no object, `skills` that is no list of text (the older object form included), an entry of Mentat's own with a comment inside, more than eight skills folders of Mentat's own in the list, the folder of today counted among them | nothing, with the reason, from Install and from Remove alike |
| Mentat's skills folder in `skills` more than once, up to eight times, older folders of its own included | Install leaves one: the first that is the folder of today, else the first of its own, which becomes the folder of today in its place; the others are taken out. Remove takes all of them out |

What is added by hand, in the nested form the file has (a key written `"mcp.servers.mentat"`
would be one property of that name, which opencode does not read):

```jsonc
{
  "mcp": {
    "servers": {
      "mentat": { "type": "local", "command": ["node", /* the args of "mentat" in <copy>/mentat/.mcp.json, each a text of its own */] }
    }
  },
  "skills": ["<copy>/mentat/skills"]
}
```

Merged into a file that has an `mcp`, a `servers` or a `skills` already, only the member that is
missing is added inside it: the `mentat` member inside the `servers` that is there, the folder in
the `skills` list that is there. Entries the owner added that way are equal to what Mentat
writes today, so Mentat treats them as its own. A row whose install failed (not one whose Remove
failed: the owner asked for the entries to go) shows this snippet
with the paths of the machine (`opencodeByHand`, the view's `byHand`; the arguments stay a
placeholder with the path of `.mcp.json`, since a row writes the home folder as `~`), and the
failure's own line only says that the row shows it: a line is cut at 400 characters.

Whether the plugin is still there (see "Is the plugin still there?") is told by these entries:
`present` with Mentat's server or its skills folder in either file, `absent` with neither (the
owner took them out: left out until Install), and not readable when a file is not.

## Is the plugin still there?

A refresh is an install for Codex and Antigravity, and what follows a failed run is the whole
install. So before a refresh, and before any start-up command for a tool in whose record the plugin
was seen (also after a failed refresh, a copy that could not be made or a tree that could not be
read), Mentat reads the tool's own local record. It reads a file or looks at a folder; it never
runs the tool for this.

| | Record | The plugin is there when |
| --- | --- | --- |
| Claude Code | `<CLAUDE_CONFIG_DIR or ~/.claude>/plugins/installed_plugins.json` | `plugins["mentat@mentat"]` is a list with an entry: `{"version":2,"plugins":{"mentat@mentat":[{"scope":"user","installPath":"…/plugins/cache/mentat/mentat/0.1.0","version":"0.1.0",…}]}}`. After `claude plugin uninstall` it is `"plugins": {}`. `claude plugin disable` leaves the entry and sets `"enabledPlugins": {"mentat@mentat": false}` in `settings.json`. |
| Codex | `<CODEX_HOME or ~/.codex>/config.toml` | it has the table `[plugins."mentat@mentat"]` (with `enabled = true`). After `codex plugin remove` the table is gone and `[marketplaces.mentat]` stays. With `enabled = false` in the table the plugin is switched off, and `codex plugin add` sets it back to `true`. The file is read by line, not by a TOML parser: the table, a dotted key and an inline table under `[plugins]` are understood, with quoted keys, a comment after the header and a byte order mark. A line ends at LF or CRLF, as in TOML; a file with a CR alone is unreadable (and the allow rule's editor refuses it). Only the space and the tab are white space: a Unicode space beside the plugin's name, or in a line of its table, makes the file unreadable. The trust Codex records for the plugin's hook, a table `[hooks.state."mentat@mentat:<file>:<event>:<n>:<n>"]`, is read past: it says nothing of the plugin, so alone it is "not there" (seen in a real `config.toml`, 2026-12-31). A file that names `mentat@mentat` in any other form outside a comment line is unreadable, never "not there". |
| Antigravity | the folder `~/.gemini/config/plugins/mentat` | the folder exists. `agy plugin disable mentat` keeps it, and an install over a disabled plugin leaves it disabled. After `agy plugin uninstall mentat` it is gone. |
| Qwen Code | `<QWEN_HOME or ~/.qwen>/extensions/mentat/.qwen-extension-install.json` | the file is a JSON object (`{"source":"<copy>/mentat","type":"local","originSource":"Claude","externalContent":false}`). After `qwen extensions uninstall mentat` the folder is gone. Anything named `extensions/mentat` (a folder, a link, a file) without the install record is unreadable, not "not there": Qwen Code 0.35.0 loads such a folder as the extension `mentat` and its uninstall deletes it (a link is removed, its target stays; seen by hand, throwaway `QWEN_HOME`), and Mentat did not install it. It is switched off when `extensions/extension-enablement.json` has an entry that starts with `!` under `mentat.overrides`; an enablement file that is there and is not that shape makes the record unreadable. |
| Hermes | `<HERMES_HOME or ~/.hermes>/config.yaml` | the block `mcp_servers:` at the left margin has the key `mentat:` one level under it, plain or quoted. After `hermes mcp remove mentat` it is gone. A server with `enabled: false` is there (and said to be switched off). The file is read by line, not by a YAML parser (`src/agent-plugin-hermes-record.ts`); a line ends at LF, at CRLF and at a CR alone, as in YAML, and only the space and the tab are white space, in indentation, around a key, a value and a list item, and before a comment: the reader uses no `trim()` and no `\s`, which in JavaScript also take U+00A0, U+2003, U+3000 and U+FEFF. PyYAML keeps those as characters, so `command: node` followed by U+00A0 is the command `node\u00A0` and not Mentat's entry. Unreadable, never "not there", is whatever may name the mapping or the server in a form the reader does not decode: `mcp_servers` with a value on its own line other than `{}`, `null` or `~` (a flow mapping, an alias, an anchor, a tag); a quoted key with an escape in it, a merge key, a complex key (`? mentat`), a key behind a tag, an anchor or an alias (`!!str mentat:`, `&a mentat:`) or a flow mapping at the left margin or among the servers; `mentat` with a colon and no space after it (`"mentat":{…}`); an entry with more than 64 arguments (Mentat writes four); the name twice; a tab in the indentation; a dotted `mcp_servers.…` key; a second document (a `---` after the first line), a document's end mark (`...`) or `mcp_servers` twice at the left margin; any of NEL (U+0085), LS (U+2028) or PS (U+2029), which PyYAML takes as line breaks, a byte order mark past the start, a control character other than tab, or U+FFFD and above, anywhere in the file (a comment included); a mapping whose first key does not start at the left margin (the whole file indented); a list item at the left margin that is not under a top-level key with an empty value, or that is under `mcp_servers:` itself. List items at the margin under another key (`toolsets:` followed by `- web`) are followed and skipped. Hermes 0.22.5 itself writes its lists indented under their key and keeps a long path with spaces on one plain line, without folding (seen by hand, throwaway `HERMES_HOME`). The entry itself is read too: `command`, the list `args` and `enabled`, each plain or in quotes without an escape; anything more or anything else makes the entry "not exactly what Mentat writes". |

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
  took the plugin out and leaves nothing: the mark stays, the next start finds the plugin gone
  where it was seen, and installs again. That holds for a start with the same tree too (a
  Reinstall cut short): a record with the mark is never taken as up to date;
- a removal step that failed (a time limit, an error code) may have taken effect all the same:
  Mentat reads the tool's record again, and there before, gone now, is this run's removal;
- the removal step could not be started or found nothing to take out ("Extension not found"), and
  no earlier run left the mark: the failed record has no mark, and an absence at the next start is
  read as the owner's removal, as for every other tool;
- Qwen Code, a failed run that leaves something there (the folder that landed and verified, a
  folder that does not verify, the old folder untouched): the failed record has no mark, whatever
  was stored before. The mark says "Mentat took it out and nothing is there"; with something
  there, an absence later is the owner's uninstall, and the next start stores removed by the
  owner and runs nothing. A record of Qwen Code's that cannot be read right after the run does
  not show that nothing is there, so the mark goes then too;
- for the other tools, anything that fails before or after (the copy cannot be made, the install
  fails again): the mark, the place the plugin was seen in and the stored identity are carried
  into every failed record by one function (`failedWith`), until an install goes well or the
  owner presses Remove. For Qwen Code `afterRun` stores them with the fingerprint by the table in
  "The life of the fingerprint". A Remove that fails keeps the place and the identity (for Qwen
  Code the identity only with a fingerprint that is not `none`) and drops the mark: the owner's
  wish settles it;
- the install goes well: the new record has no mark.

Not covered: a worker that dies after the mark was stored and before the removal ran leaves the
mark with the plugin still there. If the owner then removes the plugin in the tool before Mentat
starts again, that start installs it once more.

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
  "Mentat cannot tell whether headless sessions may start a review", never "cannot" (also for a
  record that only carries what Mentat wrote and was written without a look at the rule, as for
  a tool gone from PATH or a failed install: it is stored as `unknown` with "Mentat wrote an
  allow rule for headless reviews in this tool and did not look at it this time", `NOT_ASSESSED`), since the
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
- **Another server named `mentat` in the settings.** Tried by hand on 2026-12-31 (Qwen Code
  0.35.0, `QWEN_HOME=<throwaway>`, no model run; the servers were scripts that exit at once):
  with the extension installed and its server in `extensions/mentat/qwen-extension.json`,
  `qwen mcp list` showed one server, `mentat: node <the extension's script>`. After adding
  `"mcpServers":{"mentat":{"command":"node","args":["<another script>"]}}` to the user
  `settings.json`, `qwen mcp list` showed one server again, `mentat: node <the settings'
  script>`: the server of the settings takes the name, and the extension's is not listed. With a
  third `mentat` in the working folder's `.qwen/settings.json`, the list showed only that one,
  as "Pending approval" (`qwen mcp approve`), with and without the user-level one. Running the
  list also rewrote the user `settings.json` (it added `"$version": 4`). Which server a model
  session calls was not run; the list is what Qwen Code says it has configured.
  So the rule `mcp__mentat__review_work` would approve a tool of the owner's own server. The
  allow-rule code judges `mcpServers` on the very text it read to edit the rule (`forbiddenBy`
  in `src/agent-plugin-allow-rule.ts`): one read of the settings decides whether the rule is
  added, kept, reported as allowing, or taken out, and the write is made only while the file
  still holds that text, so a server Qwen Code saves after the read gets no rule. (After a
  write that failed, the file is read once more, only to settle what stays on record.) With a
  `mentat` there, no rule is
  written, a rule Mentat wrote is taken out, and the row says "Headless Qwen Code sessions
  cannot start a review with Mentat's tools: another server named mentat is defined in <file>,
  and Qwen Code runs that one under the name"; a rule the owner wrote stays. A file that is not
  JSON, or whose `mcpServers` is not an object, is `unknown` and nothing is changed. The check
  stays whatever a later version does with the precedence.
  **Known and not protected:** a server named `mentat` in a project's own `.qwen/settings.json`
  or in the system's settings, which Mentat cannot know. Qwen Code 0.35.0 listed a project's
  server as pending approval, so it does not run before the owner approves it; after that the
  user-level rule names its `review_work` too.
- Antigravity's rule is `mcp(mentat_mentat/review_work)`: the name carries the plugin's name
  before the server's, so a server the owner defines as `mentat` in Antigravity's own settings
  is not what the rule names. Whether a server the owner names `mentat_mentat` would answer to
  it was not tried; nothing was changed for Antigravity.
- Qwen Code writes its settings with two spaces and no final newline, which Mentat writes back the
  same way. After `qwen mcp remove` it leaves an empty object as `{` and `}` on two lines, which
  `JSON.stringify` does not reproduce: Mentat then writes nothing and the row says how to add the
  entry by hand.
- **No rule against the owner's word.** An entry in `permissions.deny` or `permissions.ask` that
  is `mcp__mentat__review_work`, `mcp__mentat`, or a pattern with `*` whose part before the star
  both begin with (`mcp__mentat__*`, `mcp__*`, `*`) decides against the rule: nothing is written
  and the row names the entry. Which patterns Qwen Code itself follows was not tried; an entry that
  may cover the tool is taken as covering it.

**Taking the rule out works on every layout** (Antigravity and Qwen Code, which share the JSON
rule code in `src/agent-plugin-allow-rule-json.ts`). The rule is added only to a settings file
that Mentat can write back byte for byte (two-space, tab or other indentation, LF or CRLF, with
or without a final newline, Go's escapes): a compact file, a list on one line, a number written
`1.0` or `1e2`, a `\u` escape Mentat would write otherwise, or a key written twice gets no rule
and the row says how to add it by hand. Taking the rule out of such a file used to be refused for
the same reason, which left a rule in force that Mentat reported as gone. Now the entry's own
bytes are cut out of the text and every other byte stays: the entry with the comma and space up
to the next one, the last entry with the comma before it, the only entry with all between the
brackets. The result is proved before the write, on the text alone: outside the list every byte
is as it was, and the list has the entries it had, byte for byte, less that one. The proof never
goes down into a value, so nothing in the rest of the file (tens of thousands of nested lists)
can make it fail. Such a file keeps a list or a `permissions` that the cut leaves empty.
Whenever the rule Mentat wrote was seen in the file and could not be taken out (the write
failed, the proof failed), the row begins "The allow rule Mentat wrote for headless … reviews is
still active in <file>" and ends "Remove this line by hand: …"; it does not read as "cannot start
a review" (the record says `unknown`, also after the owner's Remove), what Mentat wrote stays on
record, and the next start tries again: also for a row the owner removed (`ruleRetried` in
`src/agent-plugins.ts`, with or without automatic installation), where the start takes the rule
out through the allow-rule code alone, runs no command, and leaves the row removed. Codex's rule is
taken out by whole lines of `config.toml` and never rewrote the rest of the file, so it has no
such refusal; a rule in a form its reader does not follow was and is reported as possibly still
there.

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

### Cursor and opencode

**No rule is written for either tool**, and the row says "Mentat cannot tell whether headless
sessions may start a review" with the reason. The owner's decision was a rule for `review_work`
and nothing broader, and a rule is written only where it is known what a headless session does
without one and that the rule is enough. Neither could be established without running a model:

- **Cursor.** From the bundled source: a permission entry has the form `Mcp(<server>:<tool>)`, so
  the rule would be `Mcp(plugin-mentat-mentat:review_work)` in `permissions.allow` of
  `cli-config.json`, and with `approvalMode` `allowlist` a call of an MCP tool that is not allowed
  "needs approval". But a plugin's MCP server also needs an approval in each project
  (`mcp-approvals.json`; `--approve-mcps`, `mcp enable`), which a rule does not give and which
  Mentat cannot give for projects it does not know. So the rule alone cannot be shown to let a
  headless session start a review, and none of this was seen running.
- **opencode.** `permissions` is an ordered list of `{ action, resource, effect }`, and
  `opencode run --auto` "auto-approves permissions that are not explicitly denied". Which action
  and resource a call of an MCP server's tool has, and what a headless `opencode run` does with
  it when no rule is there, is in neither the schema nor anything that could be run without a
  model.

The texts are fixed ones (`NO_RULE_WRITTEN` in `src/agent-plugins-headless.ts`); no settings file
of either tool is read or written for this, and nothing of the allow-rule code runs for them.

### The order of what is known

What a row says of headless reviews, and what happens to the rule, is decided by one ordered
list (`HEADLESS_ORDER` in `src/agent-plugin-headless-order.ts`, run by `withHeadless`); the
first row that applies decides. The rule of the order: **what is known to make the rule wrong
takes it out, whatever else is not known; only when nothing is known to be wrong does something
unknown leave things as they are**, and the row then says `unknown`.

| # | What is known | Kind | The rule Mentat wrote | The row says |
|---|---|---|---|---|
| 0 | The owner removed the plugin (Remove, or found removed in the tool) | certain | taken out by Remove; tried again at every start while it is still on record | removed |
| 0 | Mentat's own record cannot be read, or the worker is stopping | (nothing is done) | untouched: what Mentat wrote is not known | as before |
| 1 | What is named `mentat` in the tool is not Mentat's (another source or kind in a readable install record, whatever the enablement file is, readable or not; a folder with no install record) | certain | taken out | cannot start a review with Mentat's tools, and why |
| 1 | The extension's server is one Mentat did not install: not the one on Mentat's record and not the one it generates today (Qwen Code, behind an origin of Mentat's) | certain | taken out; and no command of Mentat's removes or replaces the extension | cannot start a review with Mentat's tools: the extension's server was changed since Mentat installed it |
| 2 | The installed extension's own server is not the one Mentat generates today (Qwen Code: also Mentat's own of an older version, until the refresh that is due went well); also a server that is there and is another behind an install record or an enablement file that cannot be read | certain | taken out | the same |
| 3 | The plugin is not in the tool's record (Qwen Code, Hermes) | certain | taken out | nothing of headless reviews |
| 4 | The plugin is installed without the review tools (Qwen Code, Hermes) | certain | taken out | nothing |
| S | The settings file defines a server `mentat` itself (Qwen Code) | certain | taken out, in rows 5 to 9 alike | cannot start a review with Mentat's tools, and why |
| 5 | Hermes' entry is in a form the reader does not decode | unknown | (Hermes has none) | cannot tell |
| 6 | The tool's own record cannot be read: for Qwen Code the install record (the origin), with or without an enablement file that says switched off, or the enablement file behind an origin that is Mentat's | unknown | left | cannot tell, and why |
| 7 | The installed extension's manifest cannot be read (Qwen Code) | unknown | left | cannot tell, and why |
| 8 | Not installed with the tools by Mentat's record (a failed install: a tree that cannot be read, a copy that cannot be made, a refused run), or the tool is off PATH | not looked at | left, none written | cannot tell: Mentat wrote a rule and did not look at it this time (nothing, when it wrote none) |
| 9 | None of the above, and the plugin is switched off in the tool (Qwen Code's enablement file) | as installed, off | a rule that was there before stays; none is written, and one written in this run is taken out again | does not say allowed |
| 9 | None of the above | all as installed | looked at; written when missing; with `mcpServers` not understood (S, unknown): left, cannot tell | may start, or why not |

Qwen Code's record is three facts, each told by itself (`qwenRecord` in
`src/agent-plugin-records.ts`): the origin (the install record), what runs as `mentat` (the
manifest) and the switch (the enablement file). Each file is read in a try of its own, so that
one that cannot be opened (a folder or a FIFO in its place, no permission, too large) or
understood makes the record `unreadable` and does not take the others along: a readable origin that is another's is row 1,
a readable server that is another's is row 2.

Row S is read with the settings file and so cannot stand in the list with the others: it is
judged inside the allow-rule code on the text the rule is edited in, and applied in every row
that would leave the rule in (5 to 9). Rows 1 to 4 take the rule out without it. Each pair of a
certainty with something unknown has a test in `src/agent-plugins-ownership.test.ts` ("round
6"), but for the pairs where the unknown hides the certainty itself: a changed server in a
manifest that cannot be read, or behind an install record that cannot be read, is not known to
be changed. A rule that is known to be wrong and cannot be taken out (a settings file that is
not JSON, a write that fails) stays on record and is said to be still active.

## The state file

`<state folder>/agent-plugins.json`, written atomically and readable by the owner only. For each
agent tool: `found`, `executable`, `status` (`installed`, `failed`, `not-found`, `removed`, `off`),
`treeHash`, `pluginVersion`, `hasTools`, `detail` (the last problem), `at`, `toolRecord`,
`identity` (Qwen Code and Hermes: what Mentat's last install that went well put there, see "Only
what is Mentat's"; opencode: the servers and skills folders Mentat wrote into the configuration files and, for each file, the containers it made in it, as `s:`, `k:` and `m:<path of the file>:<container>` parts, stored before the file is written), `fingerprint` (Qwen Code and Cursor: `2:<hash>` of the installed folder as Mentat's own run left and verified it, a bare `<hash>` of the first version, or `none`; missing only in a record from before fingerprints, and a value that is there and is none of these reads as `none`; see "The life of the fingerprint"), `inFlight` (Qwen Code and Cursor: a plan that can put the extension or the folder there or take it out was started and has not been settled; stored before its first command and gone with what the run settles, see "The intent is on record before the first command"), `selfRemoved` (Mentat took the plugin out itself to put it in again and nothing is there, see above) and, for
Codex, Antigravity, Qwen Code, and Hermes, Cursor and opencode (which have no `wrote`), `headless` (`allowed`: `true`, `false` or `"unknown"`; `detail`: why the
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
(for Hermes that they may, without a rule; for Cursor and opencode that Mentat cannot tell, with the reason), for Cursor and opencode a line that says how the plugin gets there with no command, the last problem, and **Install** (or **Reinstall**) and **Remove**. Remove asks for
a second press. Install on a tool that was not found looks for it on PATH again. The handlers
`agentPlugins.install` and `agentPlugins.remove` take `{ agent }`, one of `claude`, `codex`,
`antigravity`, `qwen-code`, `hermes`, `cursor`, `opencode`; `agentPlugins.setAutoInstall` takes `{ enabled }`. None takes a path or a command.

## The command guard

The plugin carries a second Claude Code hook beside the one for the task tools (`docs/tasks.md`): a
`PreToolUse` hook with matcher `Bash`, `hooks/command-guard.mjs`, started like the first one as
`node "${CLAUDE_PLUGIN_ROOT}/hooks/command-guard.mjs"`. The owner decided on 2026-12-30 (issue #89) to
build it for sessions inside Orca only.

**It is a guard against an agent's mistakes and shortcuts, not a sandbox.** It reads the command text
the way a shell would in the ordinary cases. An agent that wants to get around it can (the ways that
are known are listed below), so it protects nothing against a hostile command and replaces neither
branch protection nor the review.

### Where it applies

Only inside an Orca session: `ORCA_CLI_COMMAND` and `ORCA_USER_DATA_PATH` are both set, the same test
as the task hook's (`inOrca`; a test holds the two files to the same lines). The plugin is installed
for the user, so the hook also runs in sessions the owner starts by hand: there it prints nothing and
every command goes on.

### What it refuses

| Rule | Refused | Goes on |
|---|---|---|
| `no-verify` | `--no-verify` on `git commit`, `push`, `merge`, `pull`, `rebase`, `am` (also abbreviated, from `--no-veri`); `-n` on `commit` and `am`, alone or in a group such as `-anm`. | `-n` on `push`, `merge`, `pull`, `rebase`, where it means something else; what is written onto `-u` and `-S` (`git commit -uno`). |
| `hooks-override` | `git -c core.hooksPath=...` (any case), `--config-env` for it, a `-c` or `--config-env` whose setting name holds a pattern character, and any assignment of `GIT_CONFIG` or `GIT_CONFIG_*` in the command: in front of a command, after `env`, with `export`/`declare`/`local`/`readonly`/`typeset`, or alone (after `env` and `export` also when it is quoted). Setting the hooks folder with `git config`: `git config [--local\|--global\|--worktree\|--file ...] core.hooksPath <value>`, `git config set ...`, `--add`, `--replace-all`, and a setting whose name holds a pattern character (one with a variable is `not-read`). In all three places (`-c`, `--config-env`, `git config` that sets) also a setting whose name, in any case of letters, starts with `alias.`, `include.` or `includeIf.`: an alias makes git run something else than its words say (`git -c alias.p='push --force' p`), and an included file can set the hooks folder. | Every other `-c` setting and every other variable. Reading or unsetting the hooks folder, an alias or an include (`git config core.hooksPath`, `--get`, `get`, `-l`, `--unset`, `unset`). |
| `force-push` | `git push` with `--force`, `-f` (also in a group), `--force-with-lease` with or without a value, their abbreviations from `--for`, or an operand that starts with `+`. | Every other push, `--delete` and `:branch` included. |
| `reset-hard` | `git reset --hard` (from `--ha`), wherever the option stands. | Every other reset. |
| `stash` | `git stash` alone or with options, `push` without `-m`/`--message` or whose last message (the one git takes) is written out and empty, `save`, `pop`, `drop`, `clear`, `branch`, `apply` without a commit (none, `stash@{n}` or a number). A variable anywhere in it is `not-read`. | `git stash push ... -m <tag>`, `list`, `show`, `create`, `store`, and `apply <sha>` (7 to 40 hex digits). |
| `rm-outside` | `rm` with both recursive and force, in any spelling (`-rf`, `-fr`, `-r -f`, `-Rf`, `--recursive --force`, options after the paths), when a path is certain and is not inside a worktree of the session's repository. Outside are also: a worktree folder itself (the main checkout included), a folder that holds one, a folder that is a repository of its own and everything in it, a `.git` entry with everything in it (in any case of letters), what a link leads to outside the worktree, and a pattern that can match any of these. A session in no repository has no worktree: every such removal is refused. | `rm -rf` of paths inside a worktree of the session's repository; `rm` that is not both recursive and forced. |
| `rm-unjudged` | The same `rm` when it is not certain from the text what it removes or which folder it runs in (below), and every `rm`, recursive and forced or not, with a word that holds a variable, a substitution or a brace expansion. | |
| `not-read` | A git command with a word that is built when it runs (a variable, a substitution, a brace expansion), but for the message after `-m` or `-F`; `coproc`; a text the reader did not read as a shell does that mentions `git` or `rm` at all; a text with `$`, a backtick or `{` that names something a rule refuses anywhere, quoted text, comments and here-documents included (below). | `git commit -m "$MSG"`; a command without git or rm in it that names nothing refused. |

**The stash.** The stash stack is one for all worktrees of a repository. The recipe the refusal gives is
`git stash push -u -m "<unique-tag>"`, then `git stash list --format='%H %gs'`, then
`git stash apply <sha>`. `drop` is refused in every form, as the owner listed it, because it takes an
entry by its position, which another session can change at any moment. So an entry stays on the stack
after it was applied, and the refusal tells the agent to say so. A WIP commit avoids all of it and is
what the refusal recommends first.

### The rule about `rm -rf`

**Principle: certain, or refused.** The guard is no shell. The folder a recursive forced `rm` runs in,
and the names it removes, must be certain from the text of the command. Whatever is not is refused as
`rm-unjudged`: a false refusal is preferred to a guess. Three review rounds each found a new way to
fool this rule, so after round 3 it was not taught more: what it allows was made narrower. It now
refuses a good many harmless commands, which are listed at the end of this section.

**The session's repository and its worktrees.** The repository is that of the folder Claude Code was
started in, which it gives the hook as `CLAUDE_PROJECT_DIR`, or of the folder the shell is in (`cwd`
of the hook input) when no start folder is known. Every worktree of that repository is inside (the
owner's decision after review round 1: a subagent's shell is put back to the start folder for every
command, and each subagent works in a worktree of its own), the main checkout included. For each path
the hook finds the nearest `.git` entry at or above it and takes the path only when that entry leads
to the session's repository: it compares the git folder the worktrees share, read from the files
alone (`.git`, `commondir` in a linked worktree's git folder, the git folder itself for a submodule
or a checkout whose git folder is elsewhere) and never by running git. A `.git` entry counts only
when it leads to a git folder with a `HEAD`. So a path in another repository is outside, also a
clone or a submodule inside a worktree, and so is a path whose repository cannot be read, or one in
no repository at all. The folder a path lies in is resolved with its links: a path that a link leads
out of the worktree is outside (removing the link itself goes on). The list of the repository's
worktrees is read from `<git folder>/worktrees/*/gitdir`, to refuse a folder that holds one.

**Real paths.** Every comparison is made on the real path of what is named: the deepest folder at
or above it that exists, with its links resolved, and the rest of the path behind it. So a link to
`.git` or to a folder outside does not hide where a path leads, and neither does a link above the
repository. The last part of a path is resolved too when the word ends in `/` or `.` (`rm -rf link/`
removes what the link leads to; `rm -rf link` removes the link, and goes on). A path that cannot be
resolved is `rm-unjudged`. A part called `.git` is refused in the path as written and in the real
path, and so is everything at or below the repository's real git folder, whatever it is called.

**The names.** A path is certain when it is written out. It is not when it holds a variable, a
command substitution, braces or `~user`; `~` after the command set `HOME`; a `..` behind a name or
`~` (`a/../b`: `a` may be a link; looked for in the word as written), behind a `cd`, or in an
absolute path; a relative path while the folder is not certain; on Windows a path without a drive
then; or when the paths come from `xargs` or `find`. Only an unquoted `*` and `?` are patterns that
are judged, only in the last part of a path, and only in a word of plain ASCII. A word with a
pattern and an unquoted `[`, a pattern before the last part, a pattern with `/` or `/.` behind it
(`*/`), and a pattern in a word with any other character are `rm-unjudged`, as is every pattern after
`shopt`, `setopt` or `GLOBIGNORE=`. For a pattern that is judged, the folder it stands in must be
inside, and it is refused when it can match `.git`, a worktree or a folder on the way to one
(`rm -rf .worktrees/*`, `rm -rf .*`, `rm -rf .g*`), or a name in that folder that is a repository of
its own, for which the hook reads that one folder (not the tree below it; a folder too large or
unreadable is `rm-unjudged`). Names are compared without case, which refuses all that a comparison
by case would and more. As in a shell without further options a pattern matches a name that starts
with a dot only when it starts with one. `rm -rf build/*` goes on when `build` holds no worktree and
no repository.

**The folder.** A relative path is read from `cwd`. A recursive forced `rm` with a relative path is
taken only when the whole command has one of two shapes:

- nothing in it can change the shell's folder; or
- it starts with plain `cd`s, each to a path that is certain and each joined by `&&`, and nothing
  else in it can change the folder. Then the `rm` must be a command of that first shell itself,
  joined to the `cd`s by an unbroken chain of `&&`: not in brackets, in `if` or a loop, behind `sudo`
  or `env`, or in `bash -c`.

What can change the folder is counted wherever it stands, before or after the `rm`, also where it
could not reach it (inside `bash -c`, behind `env`): any other `cd`, `chdir`, `pushd`, `popd`, `source` or `.`,
`trap`, `alias`, `CDPATH=`, an `eval` of a variable, and a `cd` that follows `;`, `||`, a pipe or `!`,
stands in brackets, `if`, a loop, `{ }` or a function body, or carries a substitution or a
redirection (the shell runs those before it moves, so `cd dir 2>/dev/null` counts too). A command
started with `env -C` or `sudo -D`, and what `find` runs with `-execdir` or `-okdir`, run in a folder
that is not followed: a relative `rm -rf` there is `rm-unjudged`. An absolute path is judged the
same everywhere.

On Windows, paths are judged by Windows rules (drive letters, either slash, no case), and `/c/...`
of Git Bash is read as drive C.

### What it sees through

Chains and lists (`&&`, `||`, `;`, `&`, new lines), pipes, brackets and `{ }`, `if`/`then`/`do` and
`!`, line continuations, comments, redirections, quoting (`$'...'` with its numbered escapes),
variable assignments in front of a command, `sudo`, `doas`, `env`, `command`, `builtin`, `exec`,
`time`, `nohup`, `setsid`, `nice`, `ionice`, `stdbuf`, `timeout`, `xargs` (their options read from
the left, a value written onto its option included), every `-exec`, `-execdir`, `-ok` and `-okdir` of
`find`, git's own options before the command (`-C dir`, `-c`, `--git-dir`, ...), a path in front of
the program (`/usr/bin/git`), its name in any case of letters and with a Windows ending (`Git.EXE`,
`git.cmd`), and the text given to `bash`/`sh`/`zsh`/`dash`/`ksh` `-c` and to `eval` (after `--` or `-` too),
to eight levels. Which word after `-c` is the script depends on the options between, so every word
after `-c` is judged as a script. Commands inside `$( )`, backticks, `<( )` and `${ }` are judged too, also those in
the text of a here-document whose end word is not quoted. A `<<` inside `$(( ))` or `(( ))` is a
shift, not a here-document, and a here-document inside a substitution also ends at `EOF)`.

Text that only names a refused command goes on: an argument of `echo`, `grep` or `gh`, the value of
`-m`, `--message`, `--author`, `-F` and the other options that take one, a comment, and the text of a
here-document (the shape Claude Code writes a commit message in).

### Literal words, and a command that is not read (`not-read`)

**The owner's rule: git and rm commands are written in literal words.** A shell builds words when a
command runs: from a variable or a substitution (`$`, a backtick) and from a brace expansion
(`{a,b}`, `{1..3}`). Eight reviews each found another spelling in which such a word turned into a
refused option, subcommand or program name (`$(x)-f`, `git$(x) push`, `{--f,--f}orce`,
`$()--fo$()rce`). The guard does not tell the harmless ones from the others, and the rule must not
be loosened into a list of spellings: a word of a git or rm command that is built when the command
runs is refused, wherever it stands and whatever it would become. Four rules follow.

**1. A git command** (the program is `git` in any case, with a Windows ending, behind a path or a
wrapper; one of git's own programs, `git-push` or `/usr/lib/git-core/git-reset`, is judged as
`git push` and `git reset` with the same words, so that `git-lfs` is a subcommand no rule refuses). Every word of it that holds a variable, a substitution or a brace expansion is refused
as `not-read`: `git push origin "$BRANCH"`, `git -C "$dir" status`, `git checkout "$b"`,
`git commit -m"$MSG"`, `git add {a,b}.ts`. One exception, the message: in `git commit`, `git merge`
and `git tag`, the word of its own directly after `-m`, `--message`, `-F` or `--file`, when it is
that option's value, and the part behind `=` of `--message=` and `--file=`. So
`git commit -m "$(cat <<'EOF' ... EOF)"`, `git commit -m "$MSG"` and `git commit -F "$FILE"` go on.
The exception is narrower than its words in four ways, each of which closes a hole: the word must
be one that a shell cannot make several words of, since the further ones would be options (every
expansion in it inside double quotes, no `"$@"` or array in them, no brace expansion:
`git commit -m $MSG`, `git commit -m $(printf 'x -%s' n)`, `git commit -m "$@"` and
`git commit -m {x,-}n` are refused); only those
three commands take a message (`git rebase -m "$X"` and `git am -m "$X"` are refused, where `-m` is
a switch and `$X` could be `--no-verify`); the word must be the value as git reads the options
(`git commit -m -m "$X"` is refused: the second `-m` is the message and `$X` is free); and `-m`
must be a word of its own (`git commit -am "$MSG"` is refused: write `-a -m "$MSG"`). A pattern
character (`*`, `?`, `[`) in the subcommand or in a word that starts with `-` or `+` is refused
as well (`git push --forc?`); in another word it goes on (`git add src/*.ts`). A brace expansion
is an unquoted `{` and `}` with an unquoted `,` or `..` between them: `HEAD@{1}`, `@{u}..HEAD`
and `HEAD@{1}:a,b.txt` are none. `$"..."` is read as a double quote.

**2. An rm command.** Every word of it that holds a variable, a substitution or a brace expansion,
before or after `--`, with or without `-rf`, is refused as `rm-unjudged`: `rm "$TMP"`,
`rm -rf "$TMP/x"`, `rm $()-$()rf /tmp/x`, `rm -r {-,-}f /tmp/x`. A pattern in a word in front of
`--` that starts with `-` is refused too. `{}` behind `find -exec` is no brace expansion. (A
session whose place has no rule about rm at all, see above, has none of this either.)

**3. `coproc`** as a command word is refused outright as `not-read`, with or without a name,
whatever follows: it runs what follows in a shell of its own after an optional name, the reader
does not read that, and nobody needs it in an agent's command.

**4. A text the reader did not read as a shell does** is refused as `not-read` when it mentions
`git` or `rm` as a word at all (in any case of letters, with a Windows ending, also across a joined
line; `git-<name>` counts as git, `.gitignore` is no such word), or names anything of the search below. These
count as "the reader did not read":

- what the reader itself reports: a quote, a bracket, a `${` or a here-document without its end, a
  bracket that closes nothing or the wrong thing, a bracket written onto a word (`!(x)`), an escape
  in `$'...'` it does not know, a backslash inside a backtick substitution (a shell takes it off
  there before it reads the rest; backticks in single quotes and `\`` in double quotes are no
  substitution), shells nested deeper than the reader follows, or a text passed on through more
  than eight levels of `eval` and `bash -c`;
- `case` as the word of a command (also across a joined line, behind `if`, `then`, `time`, in a
  substitution or a `bash -c` text): the syntax of its patterns is not read. The word in a message,
  a path or an argument is nothing (`git commit -m "handle the empty case"`, `git grep case`);
- a program name that holds a pattern, braces or an expansion (`*/git status`, `r$()m x`,
  `$CMD git`; `[` and `[[` are no pattern): it may be any program. When another word of that command
  is built as well, it is refused at once (`$CMD "$@"`, `r{m,} -r{f,} /tmp/x`), since nothing is
  left to search for.

A `$'...'` with `\c` in front of its closing quote is read both ways, since shells differ on
whether that quote ends it (bash 5.3 ends it there); a refusal of either reading stands.

A plain group (`{ git status; git diff; } > out.txt`) is read like any list: `{` is no built word,
and the commands inside are judged (`{ git push --force; }` is refused).

**The search, a second net.** The plain presence of `$`, a backtick or `{` in a text that the
reader read to its end does not make rule 4 apply. Such a text is only searched, as before, for the
names the rules refuse: `rm` (any program, when a program name is built) with recursive (also
`--r`) and force letters, `push` with `-f`, `--for...` or a `+`, `commit` or `am` with `-n`,
`--ha...`, `--no-veri...`, `stash`, `hooksPath`, `GIT_CONFIG`. The search skips nothing: quoted
text, comments and the text of here-documents are searched too. Quotes and backslashes are taken
out first, a backtick and a backslash at the end of a line count both as nothing and as the end of
a name (inside a Windows ending too: `rm.e\`+new line+`xe`), and an option counts after anything
that is not part of a word and after a variable (`$X-f`). With a name the command is refused as
`not-read`; without one it goes on: `echo "$(git rev-parse HEAD)"`,
`cd "$(git rev-parse --show-toplevel)" && npm test`, `"$EDITOR" file`.

What the reader did read is judged by the rules first, and a refusal there stands; rules 1 to 3
are part of that. A setting or variable whose name is built outside a git command
(`export GIT_CON$()FIG_GLOBAL=...`, also after `env` and `declare`) is `hooks-override`.

**The cost, which the owner accepted.** Git and rm commands with a variable in them are refused,
however harmless, and so is every command that holds `$`, a backtick or `{` and names something a
rule refuses anywhere in its text: a commit whose message in a here-document mentions
`git push --force` or the stash, an `rm -rf build` beside `echo $?`. The refusal names the ways
out: put the value into the command yourself and run the git or rm command as a plain command of
its own with literal words; put text that only mentions a refused name into a file with the Write
tool and pass the file (`git commit -F <file>`); for a stash use a literal tag and the commit of
the entry written out.

A command with none of `$`, a backtick and `{`, read to its end, is never searched:
there `echo "git push --force"` and `git commit -m "never use the stash"` go on.

### When it cannot tell

- **The hook input is no Bash call with a command** (no JSON, another tool, no command text), or the
  session is outside Orca: the hook exits 0 and prints nothing.
- **The session's place cannot be worked out** (a folder or a `.git` file cannot be read, the input
  names no folder): the rules about git need no folder and apply as always, and every `rm -rf` is
  refused.
- **The judging itself fails** (a fault in the guard): a command that names something a rule refuses
  is refused as `not-read`; any other goes on. A broken guard must not stop every Bash call of every
  session, and must not let the refused ones through either.
- **A git or rm command that is not written in literal words** is refused with a reason
  (`not-read`, `rm-unjudged`), as is an `rm -rf` whose folder or paths are not certain.
- **A command that is not git or rm as written** goes on, also when a variable could make it one
  (`bash -c "$CMD"`, `$GIT status`, `"$RUNNER" file`). The guard does not guess what a variable
  holds: such a command is refused only by the search of its text, or when a built program name
  stands beside another built word.

### The refusal

The hook answers with `permissionDecision: "deny"` and a reason: `Refused by the Mentat command guard
(rule <rule>), at "<excerpt>": <fixed text>`. The fixed text names what the rule protects and the way
to go on (for a push: push normally, merge the remote branch in first, or ask the owner). The excerpt
is at most 60 characters of the refused part of the command, with everything unprintable replaced.

### Ways around it that are known and left open

- A shell function or alias that was defined before this command (one written in the command is
  judged where its body stands: `f() { git push --force; }; f` is refused, `f() { git status; }; f`
  goes on), a git alias, a script or a Makefile target that runs a refused command,
  and a program that runs a command itself (`npm`, `python -c`, `ssh host '...'`, `git rebase -x '...'`,
  `watch`, `parallel`, `busybox rm`).
- A word that starts with a pattern character and matches a file whose name is an option
  (`git push origin ?f` beside a file called `-f`, `git push *` beside one called `--force`). A
  pattern in a git subcommand, in a word that starts with `-` or `+`, and in an option of `rm` is
  refused.
- An alias or an included file that the configuration already has (the guard refuses setting one,
  it does not read the configuration), editing `.git/config` or `.git/hooks` with another tool,
  `HUSKY=0` and other switches of hook managers.
- A command that a shell reads from a file or from its input (`bash script.sh`, `bash <<EOF`,
  `... | sh`), and a program that is told what to run by other means (the input of `xargs`).
- A shell function or alias that was defined before this command and changes folder, and `CDPATH`,
  `HOME` or a shell option (`dotglob`, `extglob`) that the session's environment already has: the
  guard sees one command, not the shell's state.
- Other ways to lose work or to remove files: `git checkout -f`, `git checkout -- .`, `git restore .`,
  `git clean -fd`, `git branch -D`, `git push --delete`, `git push --mirror`, `git update-ref`,
  `find -delete`, `rm -r` without `-f`, `mv`, `rsync --delete`, `shutil.rmtree`.
- A repository of its own deeper inside a folder that is removed (`rm -rf vendor` with a clone at
  `vendor/a/clone`): only the folder named, and for a pattern the names in its folder, are looked at.
- A worktree that the repository's own list does not name (moved by hand) inside a folder that is
  removed, and a link put in place between the hook's look and the command's run.
- An escape inside `$'...'` that spells `git`, `rm` or a refused name in a part the reader does not
  read (behind the pattern of a `case` inside double quotes), and names in shells nested deeper than
  the eight levels that are read: the searches look at the text as it is written.
- A variable that holds a whole command, where no other word is built and the text names nothing
  (`$CMD` alone, `bash -c "$CMD"`), and a variable given to a program that is neither git nor rm.
- The other tools: only the Bash tool is guarded.
- Spellings that only someone who means to get past the guard writes, found by the tenth delta
  review and left open by the owner's decision (2026-12-31; each is listed in issue #120):
  - a brace word whose first `}` closes nothing for bash (`git commit -m {msg},--no-v}erify`,
    `rm {a},-}rf /tmp/x`): bash expands it, the guard reads it as a literal word;
  - an option shortened to two letters before the message (`git merge --in -m "$X$Y" -m merged topic`):
    git takes `-m` as that option's value, the guard takes the built word as the message;
  - a quoted indirect expansion as the message (`git commit -m "${!r}"` with `r='a[@]'`), which can
    become several words;
  - a built name in shells nested deeper than the eight levels that are read (nine `eval` around
    `g$()it pu$()sh --fo$()rce`), and behind a backslash inside backticks or a `$'...'` inside
    `${...}` that the reader takes for a quote that stays open;
  - `for x do git push --force; done` (a `for` without `in` and without `;` before `do`);
  - a NUL escape inside `$'...'` (`$'g\0x'it`): bash ends the word there, the guard does not;
  - a pattern in the program's path together with an alias or include setting
    (`/usr/bin/g?t -c include.path=... commit`), and `function` split by a line continuation.

The opposite also happens: a refusal of a harmless command. Known cases:

- Every git command with a variable, a substitution or a brace expansion that is not a message:
  `git push origin "$BRANCH"`, `git push -u origin "$(git branch --show-current)"`,
  `git -C "$dir" status`, `git checkout "$b"`, `git log --format="%H $x"`, `git add {a,b}.ts`,
  `git config user.name "$NAME"`, `git "$@"`, and a message that is not the word of its own after
  its option (`git commit -am "$MSG"`, `git commit -m"$MSG"`: write `-a -m "$MSG"`), or of another
  command than commit, merge and tag (`git stash push -m "$TAG"`, `git notes add -m "$NOTE"`). Put
  the value into the command yourself.
- Every rm with a variable, a substitution or a brace expansion, recursive and forced or not:
  `rm "$tmpfile"`, `rm -f "$TMP/x"`, `rm -rf "$TMP/x"`, `rm -- {a,b}`, `for f in *.o; do rm "$f"; done`.
- Every `coproc`.
- A quoted message whose `${...}` holds an `@` that is no array (`git commit -m "${MSG:-Contact
  dev@example.com}"`), and a git command beside a `bash -c` script that gets the word `case` as an
  argument (`bash -c 'printf "%s\n" "$1"' _ case && git status`).
- A command the reader did not read as a shell does that mentions git or rm at all, whatever it
  does: `case $x in a) git status;; esac`, ``echo `true #`; git push``, `git commit -m "unfinished`
  (a quote left open), `ls !(x); git status`, `$TOOL --help | grep git`.
- `rm -rf` of a scratch folder under `/tmp`, in a loop, behind `xargs` or `find`.
- A relative `rm -rf` in a command that changes folder anywhere but in plain `cd`s at its start:
  `cd sub; rm -rf build`, `make && cd sub && rm -rf build`, `rm -rf build && cd sub && make`,
  `(cd sub && make); rm -rf build`, `pushd sub && rm -rf build`, `cd sub 2>/dev/null && rm -rf build`,
  `bash -c "cd /tmp"; rm -rf build`, a `cd` inside `if` or a loop, and after `source .venv/bin/activate`.
  After `cd`s at the start also one that is not a plain command of the shell: `cd sub && sudo rm -rf
  build`, `cd sub && (rm -rf build)`, `cd sub && if ...; then rm -rf build; fi`. Written as
  `cd sub && rm -rf build`, as a command of its own, or with an absolute path, it goes on.
- A path with `..` behind a name or a `cd` (`cd sub && rm -rf ../build`, `rm -rf src/../build`):
  write the path out.
- A pattern that could match a worktree, a repository or `.git` although nothing there does today
  (`rm -rf .*`, `rm -rf *` in a folder that holds a worktree), a pattern before the last part of a
  path (`rm -rf */build`), every pattern with a bracket (`rm -rf build/[ab]*`, `rm -rf a[1]`), with a
  slash behind it (`rm -rf */`), or in a word with a character that is not plain ASCII, and any
  pattern after `shopt`.
- `rm -rf` of a path that a link leads to another repository, to `.git` or out of the worktree, also
  when the session reached its own worktree that way, and of a path that cannot be resolved.
- Every command that holds `$`, a backtick, `{` or `case` and names something a rule refuses
  anywhere in its text, whatever it does with it. A list that is not complete:
  - a commit whose message, in the usual `git commit -m "$(cat <<'EOF' ... EOF)"`, mentions
    `git push --force`, `--hard`, `--no-verify`, `rm -rf` or the stash: write the message into a file
    and use `git commit -F <file>`. The same commit with a message that names none of them goes on;
  - a stash beside anything with `$` or `{`: `git stash show -p stash@{0}`,
    `git stash list | awk '{print $1}'`. A literal tag and the commit written out go on
    (`git stash push -u -m wip-1234`, `git stash apply 0123abc`);
  - an `rm -rf` that the rule itself allows, beside anything with `$` or `{`: `rm -rf build && echo
    $?`, `{ rm -rf build; }`, `x=$(ls) && rm -rf build`. Run the `rm -rf` as a command of its own;
  - a program given by a variable with another word that is built (`"$EDITOR" "$file"`,
    `$CMD "$@"`);
  - a mention in an `echo`, a comment or a here-document: ``echo `date` # then git stash``,
    `echo "${x:-git push --force}"`.
- `bash -c '...' name "<text that names a refused command>"`: every word after `-c` is judged.
- Every `rm -rf` of a session that was started outside a repository, every one in another repository
  than the session's own (a clone under `vendor/` or a submodule of the session's repository
  included), and of anything in a `.git` folder (a stale `.git/worktrees/x`: `git worktree prune`).
- `rm -rf` of a whole worktree folder, also one the session made itself: `git worktree remove`.
- `git stash drop` of the session's own tagged entry.
- `git config core.hooksPath <folder>` where the repository's own setup asks for it (a hook manager's
  install step run by hand).

### Codex and Antigravity

Not built, and not in the plugin tree: the Codex manifest (`.codex-plugin/plugin.json`) names only the
skills, and no file of the tree is a hook for either tool. What was found for the task tools
(`docs/tasks.md`) holds here too: Antigravity runs a `PreToolUse` hook only from the user's
`~/.gemini/config/hooks.json`, which a plugin install does not write, and Codex was not looked at for
a hook of this kind. Sessions of those two tools are not guarded.

### What is verified

The rules by tables in `src/command-guard.test.ts`, and the hook file by running it there with Node as
Claude Code does: input on stdin, the answer on stdout. Not run: the hook in a real Claude Code
session (the task hook, registered the same way, was), a subagent's Bash calls, and Windows or macOS.
That Claude Code gives a plugin's hook `CLAUDE_PROJECT_DIR` is taken from its hooks reference as read
on 2026-12-30 ("your script can read the `CLAUDE_PROJECT_DIR` environment variable"); without it the
repository of `cwd` counts. The hook file was also run by hand against three real worktrees of this
repository (the main checkout and two made by `git worktree add`), with the same answers as for the
folders the tests lay out. One finding of review round 2 did not hold on Node 26: `statSync` with
`throwIfNoEntry: false` answers nothing, and does not fail, for a path below a regular file, so a path
that names a file never made the look-up fail; the test for it is kept.

## Limits

- **Qwen Code: the fingerprint and the uninstall are two steps.** Qwen Code has no command that
  removes an extension only if it is a given one. A change to the installed folder between the
  hash and `qwen extensions uninstall mentat`, or between the install and its read-back, is not
  seen; the read-back's two hashes only make sure that the record checked and the folder stored
  are the same. A record without a fingerprint (from before this, a tool Mentat has no record of,
  a first install that failed before any command, or after Mentat's record was lost) sees a
  second server in the manifest and nothing else. The
  permission bits are read by name, not through the descriptor the bytes are read through.

- **Qwen Code: an unfinished run and a newer copy.** A folder that a stopped run installed is
  recognised only against the present copy and the three files Qwen Code 0.35.1 writes. When
  Mentat was updated before the unfinished run was seen, or Qwen Code writes its files otherwise,
  the row says that Mentat cannot tell and nothing runs until the owner uninstalls the extension
  in Qwen Code. A worker stopped after the uninstall of a Remove and before the store is seen as
  nothing there, which every plan may act on.

- **The already-gone answers are from one version of each tool** (see "Commands"): another
  wording is a failed removal, never a silent success.

- **Qwen Code: what authorises a command.** Mentat's commands for Qwen Code remove the extension
  (a refresh and a Reinstall are an uninstall and an install; Remove is an uninstall), so one
  test stands before every plan, the owner's Install and Remove included (`commandBar`: first
  `notMentatsProblem` through `foreignProblem`, then the fingerprint of the installed folder,
  see "the installed folder must still be what Mentat's install left"; called by `runInstall`
  and `removeAgentPlugin`). The first part: the origin in the
  install record must be Mentat's, **and** the server `mentat` in the installed
  `qwen-extension.json` must be one Mentat installed, that is the one on Mentat's record of its
  last install that went well (`identity`, now kind, source and server) or the one it generates
  today; an extension with no such server has nothing of the owner's to lose. A record from
  before the server was kept is judged by today's alone, and every install that goes well
  stores it. With another server no command runs, the extension stays, the rule goes, and the
  row says "the extension's server was changed since Mentat installed it, so Mentat left it as
  it is; remove or reinstall it in Qwen Code yourself". With a manifest that cannot be read
  Mentat cannot tell, and does nothing. There is no way for the owner to override this in
  Mentat. Hermes' entry was already judged whole by the same function (command and every
  argument, in an entry with nothing else but `enabled`), also before `takeBack`, which only
  ever removes a Hermes entry that is key for key what the attempt's commands left.

- **Qwen Code's rule and what it is for are two files, checked and written in two steps.** Qwen
  Code has no permission bound to what a server is, and no way to check and grant in one step,
  so this is narrowed, not closed, like Hermes' two commands. The tool's record and the
  extension's manifest are read when the decision is made, again right before the rule is
  written (after the settings were read and everything else was decided; with a change found
  there nothing is written and what is there is judged again from the top of the table), and
  once more right after a rule was written in this run: if what is there is then no longer
  exactly Mentat's own extension with its own server, or cannot be read, the rule goes out
  again at once and the row says why. A rule that was there before the run follows the table
  as it is. **The window that stays:** a change to the extension after that last read, and one
  between the read before the write and the write itself (a record of the intent is stored in
  between). Every start with automatic installation on, and every Install, checks again and
  takes the rule out when the server is not Mentat's.
- **Hermes' server entry is written by two commands**, and Hermes has no lock: the entry is read
  back before the second command and after the last (see "Hermes" above). The window that
  stays: what another session saves between the ownership test and the first command, and
  between a read-back and the command after it.

- A record of an agent tool and a settings file are read through one descriptor
  (`readRegularFile` in `src/agent-plugin-bounded-read.ts`): one open that does not wait
  (`O_NONBLOCK`), `fstat` on what was opened (a regular file, at most 4 MiB), and a read of at
  most that from the descriptor. So a file replaced between a look and a read by a FIFO or a
  larger file neither blocks the worker nor is read. A settings file is opened without following
  a link (`O_NOFOLLOW`); a tool's record is read through a link, as before, since it is only
  read. Windows has neither flag (Node leaves them out of `fs.constants`): the open is a plain
  one there, which meets no FIFO in the file system, and what was opened is still judged by
  `fstat`. Not run on Windows. Before, the record was looked at by name and then read by name;
  the settings file was opened once already, but with an open that waits at a FIFO.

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
- **Cursor: not seen running.** That Cursor loads `~/.cursor/plugins/local/mentat`, what it makes
  of the manifest and the MCP file, and whether it writes anything into that folder is read from
  its source only. If a Cursor version writes into the folder, the fingerprint no longer matches
  and every refresh and Remove is refused as "changed since Mentat placed it" until the owner
  deletes the folder. Cursor sessions do not get the command guard (`hooks/` is left out).
- **Cursor: what is left of the window.** A file saved into the folder up to the rename that sets
  it aside is seen there and the folder is put back. Not seen: a write into the folder after it
  was compared under its `.mentat.tmp-<uuid>.old` name and before the delete, by a program that
  holds the folder open or looks its new name up; and a folder (it can only be an empty one) put at
  the place between the look that found it free and the rename that moves the new folder in.
- **Cursor: the folders Mentat leaves.** A folder set aside that could not be put back or deleted,
  and one a stopped run moved and never verified (also when it is in fact Mentat's own), stays as
  `.mentat.tmp-<uuid>.old` in Cursor's local plugins until the owner deletes it; Cursor does not
  load it (the name starts with a dot). The row names it until a row with its name is stored,
  and not after that: the next run's line replaces it, and Mentat does not find the folder again.
  The same for a folder `.mentat.tmp-<uuid>` a run built and could not delete. With several such
  folders left at once the row's line (400 characters) may not have room for all their paths;
  those it cuts off stay on the record and are named by the next run.
- **Cursor: a run that was stopped and a tree that changed since.** The folder such a run left is
  taken for Mentat's only when it is what the copy places now. After an update of Mentat in
  between it is not, and the owner deletes the folder and presses Install.
- **opencode: the version is not known.** Mentat writes the form opencode 1.18.24 and later
  read and cannot tell the version of the `opencode` on PATH without starting it. A start
  therefore writes no first entries; the owner's Install does, also for an older opencode, which
  then does not load its configuration until the entries are taken out again (Remove). What an
  older opencode does was read in its source, not tried.
- **opencode: one file is written.** When both configuration files hold entries of Mentat's (the
  owner copied them), Install brings only the first up to date; the entry in the other stays as it
  is and stays Mentat's by the record; Remove takes them out of both.
- **opencode: the containers Mentat made** (`mcp`, `mcp.servers`, `skills`) are taken out again
  only when they are empty, hold no comment and are on record as made in that file; one that holds
  a comment stays, empty, with its comment. After a run that was stopped between its write and
  its record they stay as empty containers.
- **opencode: a file that cannot be made.** On a file system without hard links Mentat makes no
  `opencode.json`; the owner makes it (an empty `{}` is enough) and presses Install.
- **opencode: what is not found by the write.** As for the allow rule's files: a program that
  puts a new file in the place between the last look and the rename.
- Cursor and opencode were tried on Linux only, and never with a login or a model.
- Remove with `hermes` not on PATH removes nothing, the link included.
- The skills link is looked at and then changed: a program that puts something else under the name
  between the two is not noticed. The removal itself removes a link only, never a folder.

## Code

Codex's table: a Unicode space that is no TOML white space makes a line of the plugin's table
unreadable only where TOML reads structure; inside a string and behind `#` it is a character
like any other (`oddSpaceInStructure`, one scan by position).

Patterns in the readers: the readers by line (`src/agent-plugin-hermes-record.ts`,
`codexRecordState`) use no pattern in which an unanchored, repeated class is followed by
something that can fail and is then tried again at every position of a long run. `blankEnds`
(both readers) scans once from each end, `opensKey` reads a key by position, and the
indentation is counted by a loop. In the allow rule's editors: the line ends at the end of a JSON settings file are found by a
scan from the end (`newlineTail`; the pattern `(\r?\n)*$` was tried again at every line end of
a run that is not at the end), and the names of a TOML list are read by position (`toolNames`
ran a pattern on a new copy of the rest of the text at every name). Looked at and left there:
the indentation pattern and the single-character tests of the JSON code, and `rawLines`, the
CR test and the line-end cut of the TOML scanner.

Looked at and left, since each is anchored at the start of
the line with classes that cannot give back to each other, or does a fixed amount of work at
each position: the key patterns (`SERVERS`, `SERVER`, `SERVER_LIKE`, `ENTRY_KEY`), the scalar
patterns, the comment cut `(^|[ \t])#.*$`, the list item, `ODD`, `ESCAPED_KEY`, Codex's table and
key patterns, its header comment cut `\][ \t]*#.*$` and `OFF_INLINE` (their runs of blanks do not
overlap), and the launcher's `\.(cmd|bat)$` and its character class. The skill-link code has no
pattern.

- `src/agent-plugin-copy.ts`: the copy, the hash, the MCP entry.
- `src/agent-plugin-commands.ts`: the fixed list of agent tools, the command plan of each, what a
  good answer is.
- `src/agent-plugins.ts`: the runner.
- `src/agent-plugins-setup.ts`: what the runner works on (`AgentPluginSetup`, the injectable I/O) and the reads its parts share: the stored state, the tool's record, the MCP entry, `foreignProblem`.
- `src/agent-plugins-headless.ts`: what a record says of headless reviews, and the allow rule with it (`withHeadless`, `withoutHeadless`, `ruleRetried`).
- `src/agent-plugin-state.ts`: the record of one tool, the state file, `scrubDetail`.
- `src/agent-plugin-run.ts`: runs a plan step by step, says what was tried, what a removal took
  out and what an install made, and takes back what a failed first install made.
- `src/agent-plugin-ownership.ts`: whose the extension or server named `mentat` is, and what is
  said of headless reviews in a tool that asks for no approval.
- `src/agent-plugin-fingerprint.ts`: the fingerprint of a folder Mentat stands behind (Qwen
  Code's installed extension, the folder placed for Cursor), what it authorises (`folderBar`,
  `qwenFolderBar`) and the read-back after an install (`qwenReadBack`).
- `src/agent-plugin-qwen-landed.ts`: whether Qwen Code's installed folder is, file for file, what
  an install of the copy leaves (`qwenLanded`), for a run that was started and never settled.
- `src/agent-plugins-gate.ts`: the one gate before every act that removes or replaces
  (`commandBar`), the intent stored first (`noteIntent`, `noteIdentity`), `knownRecord`.
- `src/agent-plugins-placed.ts`: the steps of the tools Mentat runs no command of (`placeAct`).
- `src/agent-plugin-cursor.ts`: Cursor's plugin folder: where it is, what goes into it, the gate
  in Cursor's words, how it is built, moved in, read back and removed (set aside under a name of
  the run's own, verified there, then deleted).
- `src/agent-plugin-cursor-staging.ts`: the record of the folders Mentat makes beside that place
  (`agent-plugin-cursor-staging.json`).
- `src/agent-plugin-opencode.ts`: opencode's configuration on disk: which file, the read, the
  write in the place of what was read, the record of what is Mentat's.
- `src/agent-plugin-opencode-edit.ts`: Mentat's two entries put in and taken out of a JSONC text,
  with the proof of each edit (pure).
- `src/agent-plugin-jsonc.ts` and `src/agent-plugin-jsonc-edit.ts`: the reader of JSON with
  comments that keeps every position, and the edits that keep every other byte (pure).
- `src/agent-plugin-held-back.ts`: what a start does about a tool that had the plugin, before any
  command (`heldBack`, pure).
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
- `agent-plugin/mentat/hooks/`: `command-guard-shell.mjs` (reads a command's text and says whether it
  read all of it), `command-guard-git.mjs` (the rules about git, and how options are read),
  `command-guard-rm.mjs` (the rule about `rm -rf` and the shell's folder) and `command-guard-rules.mjs`
  (what a command really runs, `judgeCommand`), all pure; `command-guard-place.mjs` (the session's
  repository and worktrees from files, and `decide`, the answer to one hook input) and
  `command-guard.mjs` (the hook Claude Code runs: stdin to stdout). Tests in `src/command-guard.test.ts`.
- `panel/agent-plugins.js` and `panel/agent-plugins-actions.js`: the card and its controller.
