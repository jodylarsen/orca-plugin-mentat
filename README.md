# Mentat (`local.mentat`)

Self-contained Orca plugin that handles all backlog supervisor workflows and visualizes all agents and their relationships in an **expandable vertical mind-map** following the active Orca theme.

![Mentat Orca Plugin UI](docs/screenshot.png)

## New agents

On the Mentat tab, select an agent tool, model and reasoning effort, then choose **Save**. **Default** follows Orca at launch. Custom effort requires an explicit model. Changing tools resets both dependent choices. Use the top-right refresh button to reload installed tools and models.

Mentat saves these choices in `~/.local/state/orca-supervisor/mentat-launch.json`. It passes the flags directly to new local blocker evaluators and includes them in built-in clock dispatches for the supervisor to apply on the target host. Existing sessions and independent schedulers keep their settings.

## Features
- **Expandable Vertical Mind-Map**:
  - Hierarchy: `User -> Orca Backlog Supervisor -> Projects -> Coordinators / Agents -> Supervised Workers`
  - Responsive layout: top-down vertical SVG/HTML graph in wide panels and indented outline tree in narrow sidebars
  - Relationship arcs: live `dispatch`, `mail`, `decision_gate`, and `blocker` edges with collapsed-node edge bubbling
  - Node inspector with quick `Focus in Orca` and `Send dispatch / mail`
- **Supervisor Clock & Precheck**:
  - Enforces OS-level `flock` on `~/.local/state/orca-supervisor/clock.lock`
  - 6-cycle self-review + 30s grace period + `/compact` cadence
  - Active supervisor precheck parity (`orca-backlog.md`, automation runs, active supervisor panes)
- **Briefings, Blockers & OpenProject Coverage**:
  - `flock`-protected `briefings/ledger.jsonl` (`sent`, `answer`, `block`, `reported`)
  - Copyable consolidated hourly digest
  - Read-only evaluator launch on new blockers
  - Multi-host (`local` + paired hosts) coverage & OpenProject plan mapping
