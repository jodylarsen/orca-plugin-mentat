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
   copied.
2. **The MCP entry.** When `src/pr-review-mcp-cli.ts` exists beside the worker, the copy gets the
   server `mentat`, started as
   `node --use-system-ca <plugin folder>/src/pr-review-mcp-cli.ts --config <state folder>/pr-review.json`.
   It is written to `mentat/.mcp.json` (read by Claude Code and by Codex, which needs no manifest
   key for it) and to `mentat/mcp_config.json` (read by Antigravity, which ignores `.mcp.json`).
   Without the entry file the plugin is installed with its skills only, and the card says so. The
   source tree never ships an MCP file: the entry names a path on this machine.
3. **The tree hash.** sha256 over the sorted relative paths and contents of everything the copy
   holds. The entry file's path changes when Mentat is updated, so the hash changes with it.
4. **Each agent tool found on PATH** gets the plugin unless its record in
   `<state folder>/agent-plugins.json` says it already has this tree (then no command runs at all)
   or the owner removed it in the card. The copy itself is checked at every start while any tool
   has the plugin, and put back when it was deleted or changed: Claude Code reads it in place.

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

| | Claude Code (`claude`) | Codex (`codex`) | Antigravity (`agy`) |
| --- | --- | --- | --- |
| Install | `plugin marketplace add <copy> --json`, then `plugin install mentat@mentat --scope user --json` | `plugin marketplace add <copy>`, then `plugin add mentat@mentat --json` | `plugin install <copy>/mentat` |
| Refresh after the tree changed | none: it reads the plugin from the copy in place | `plugin add mentat@mentat --json` (replaces its cached copy) | `plugin install <copy>/mentat` (replaces its copy) |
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

## The state file

`<state folder>/agent-plugins.json`, written atomically and readable by the owner only. For each
agent tool: `found`, `executable`, `status` (`installed`, `failed`, `not-found`, `removed`, `off`),
`treeHash`, `pluginVersion`, `hasTools`, `detail` (the last problem) and `at`; `removedByOwner`
is set by the card's Remove and cleared by its Install. A file that cannot be read is treated as
empty: every tool is then installed again, which all three allow.

- `failed` is tried again at every start, with the whole install. The card offers Remove too,
  since part of the plugin (a marketplace, an older copy) may be in the tool.
- A tool that is gone from PATH keeps what is known of its plugin, with `found: false`; only a
  tool nothing is known of is `not-found`. When it is back, an install with the same tree needs no
  command.
- `removed`, and a removal that failed, are left alone at every start until the owner presses
  Install.
- `off`: found, never installed, and the setting is off.

## The card

One row per agent tool: its state in words, the installed plugin version, whether it has the
review tools, the last problem, and **Install** (or **Reinstall**) and **Remove**. Remove asks for
a second press. Install on a tool that was not found looks for it on PATH again. The handlers
`agentPlugins.install` and `agentPlugins.remove` take `{ agent }`, one of `claude`, `codex`,
`antigravity`; `agentPlugins.setAutoInstall` takes `{ enabled }`. None takes a path or a command.

## Limits

- Not run on Windows or macOS yet. On Windows a `.cmd` or `.bat` launcher is started through
  `cmd.exe /d /v:off /s /c` with every part quoted, and refused when a part holds `"` or `%`; a
  time limit there ends `cmd.exe` but may leave the tool it started.
- A tool that ends and leaves a helper holding its output is waited for two more seconds, then
  taken by its exit code.
- The real agent tools run only in a worker that Orca activated itself. A worker given injected
  dependencies (every test) has no installer unless the test injects a fake one, and inside Node's
  test runner the real one cannot be built at all.
- A plugin the owner removes with the agent tool's own command, outside the card, is not noticed:
  the record still says installed. Reinstall puts it back.
- Mentat does not uninstall its plugin from the agent tools when Mentat itself is removed from
  Orca: remove it in the card first, or with the commands above.
- The MCP entry starts `node` from PATH.

## Code

- `src/agent-plugin-copy.ts`: the copy, the hash, the MCP entry.
- `src/agent-plugins.ts`: the fixed list of agent tools, the command plan, the state, the runner
  with injectable I/O, the view.
- `src/agent-plugins-node.ts`: the real PATH lookup and process runner.
- `src/agent-plugins-service.ts`: the worker's side: one queue, the log, the snapshot's view.
- `panel/agent-plugins.js` and `panel/agent-plugins-actions.js`: the card and its controller.
