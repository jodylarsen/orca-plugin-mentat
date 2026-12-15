# Orca Supervisor Plugin — Implementation Plan & Requirements

## Goal
Create a self-contained Orca plugin (`local.supervisor` at `/home/jodylarsen/Developer/orca-supervisor-plugin`) that:
1. **Handles all supervisor-related work** currently split across external Python scripts (`~/scripts/orca-supervisor-tick.py`, `~/scripts/orca-supervisor-precheck.py`, `~/scripts/orca-brief.py`, `~/scripts/orca-plan-coverage.py`, `~/scripts/orca-plan-index.py`, `~/orca/workspaces/chief-of-staff/backlog-next/orca_coverage.py`) while staying 100% compatible with the canonical state files on disk (`~/.local/state/orca-supervisor/`, `~/reports/orca-plans/`, `~/prompts/orca-supervisor/`, `~/reports/orca-supervisor-reviews.md`).
2. **Includes a Regia-inspired visualization** (terminal-mint/amber/blue/red/green palette, Classic/Orca/Terminal/High-Contrast themes, auto light/dark, glance bar, footer ticker) featuring an **expandable vertical mind-map** of all agents and their relationships across `local` and paired Orca hosts (`admin-01`, etc.).

## Requirements Breakdown

### 1. Self-Contained Supervisor Capabilities (`src/supervisor-state.ts`, `src/worker.ts`)
- **Clock & Precheck**:
  - Track `completed`, `requested`, `self-review-requested`, `compaction-requested`.
  - Built-in optional 10-minute supervisor tick loop (`clockEnabled` setting, default `false` to avoid colliding with external clock; must enforce real `flock` or lock-PID check on `~/.local/state/orca-supervisor/clock.lock`).
  - Manual trigger buttons: `Run Tick Now`, `Trigger 6-Cycle Self-Review`, `Send /compact`.
  - Precheck parity: detect active supervisor runs / working supervisor terminals before dispatching.
- **Briefings & Ledger (`briefings/ledger.jsonl`)**:
  - Compute per-project status (`hasPlan`, 1-hour rolling cooldown `eligible`/`cooldownUntil`, `pendingDrafts` from `decisions/<project>.json`, `unreportedAudits` from `audits/<project>-<id>.md`, `activeBlockers`).
  - Actions:
    - `sent`: validate cooldown, plan existence, and valid pending draft IDs; append atomically with `fsync`.
    - `answer`: record user decision and evidence.
    - `block`: validate safe incident ID, deduplicate, append to `ledger.jsonl`, and launch an independent read-only Orca evaluator (`orca agent launch`).
    - `reported`: mark an audit recommendation as delivered in the next briefing.
- **OpenProject & Plan Coverage**:
  - Refresh `openproject.json` index (invoking OpenProject CLI script if present, or surfacing clear status).
  - Compute plan coverage (`mappedOpenProject` vs `totalOpenProject`, `awaitingPlans`, `unmappedByScope`, `crossProjectRefs`).
  - Compute live multi-host agent coverage (`local` + paired hosts), deduplicating canonical git remotes and respecting exclusions (`itmc`, `itmcold`, `nasdtec`, `mars-demo`, `mars_demo`).
- **Orca Actions**:
  - Open any agent's workspace or focus its terminal in Orca.
  - Send `orchestration send` dispatches/mail from the inspector.

### 2. Expandable Vertical Mind-Map Visualization (`panel/mindmap.js`, `panel/views.js`, `panel/app.js`)
- **Top-to-Bottom Hierarchy**:
  - Tier 0: `Jody` (Human · Final Decision Authority)
  - Tier 1: `Orca Backlog Supervisor` (Cycle #, Automation/Clock status, Terminal state)
  - Tier 2: `Projects` (and `Workspace & Folder Agents` for unassigned/folder agents), showing host badges, coverage/working/waiting counts, pending drafts, and active blockers.
  - Tier 3+: `Coordinators / Lead Agents / Standalone Agents` -> nested `Supervised Workers / Subagents / Audit Evaluators`.
- **Interactive Expand / Collapse**:
  - Every node with children has a `[−]` / `[+ N]` toggle pill (collapsed nodes show child count and status summary).
  - Toolbar: `Expand All`, `Collapse to Projects`, `Active Only` filter, `Search`, `Show Relationships` toggle (`Mail / Dispatch / Blockers`), `Zoom - / 100% / +`.
- **Relationship Overlay**:
  - SVG cubic Bezier tree connectors (`M x1,y1 C x1,midY x2,midY x2,y2`) colored by state (`working` blue, `waiting` amber).
  - Toggleable curved dashed relationship arcs for `orchestration` mail, dispatches, decision gates, and blocker escalations, with animated dashflow when active and edge labels (`N msgs`, `blocker`).
- **Node Inspector**:
  - Clicking any node opens an inspector panel with metadata, last assistant message, recent orchestration messages for that node, `Open Workspace / Focus Terminal`, and quick `Send Dispatch / Mail`.

### 3. Plugin Packaging & Verification
- Validated with `orca plugin validate`.
- Unit/integration tested with `orca plugin test` (Vitest/Node tests for `supervisor-state.ts`, `orca-collector.ts`, and `mindmap` layout).
- Loaded and visually verified in Orca (`orca plugin dev load` / `install` + `orca plugin shot`).

## Current Implementation Status
Already drafted in `/home/jodylarsen/Developer/orca-supervisor-plugin`:
- `orca-plugin.json`
- `src/protocol.ts`
- `src/supervisor-state.ts`
- `src/orca-collector.ts`
- `src/worker.ts`
- `panel/index.html`
- `panel/supervisor.css`

Remaining to implement:
- `panel/mindmap.js`
- `panel/views.js`
- `panel/app.js`
- `src/worker.test.ts` (and panel/collector tests)
- Any fixes/improvements identified by the Council of Agents review.
