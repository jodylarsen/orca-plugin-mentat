You are an adversarial reviewer on a Council of Agents reviewing the implementation plan and drafted code for the self-contained Orca Supervisor plugin (`local.supervisor`).

Read and audit:
1. `/home/jodylarsen/Developer/orca-supervisor-plugin/DESIGN_PLAN.md`
2. All files currently in `/home/jodylarsen/Developer/orca-supervisor-plugin/` (`orca-plugin.json`, `src/protocol.ts`, `src/supervisor-state.ts`, `src/orca-collector.ts`, `src/worker.ts`, `panel/index.html`, `panel/supervisor.css`).
3. Cross-check against the existing supervisor scripts & docs it replaces/integrates:
   - `/home/jodylarsen/scripts/orca-supervisor-tick.py`
   - `/home/jodylarsen/scripts/orca-supervisor-precheck.py`
   - `/home/jodylarsen/scripts/orca-brief.py`
   - `/home/jodylarsen/scripts/orca-plan-coverage.py`
   - `/home/jodylarsen/scripts/orca-plan-index.py`
   - `/home/jodylarsen/reports/orca-plans/README.md`
   - `/home/jodylarsen/orca/workspaces/chief-of-staff/backlog-next/orca_coverage.py`
4. Cross-check against Regia (`/home/jodylarsen/.config/orca/plugins/cryptosecco.regia/deee23424ba49a9f45221cef753396abc242e9fa61117fa54f679445f101729d/orca-plugin.json`, `src/worker.ts`, `panel/regia.js`, `panel/viste.js`) for Orca plugin API correctness (`globalThis.orca`, `orca.host.request`, `ui: "html"`, theme sync, XSS/CSP safety) and visual alignment.

Do NOT edit any files. Perform a thorough, adversarial review and report concrete, actionable findings prioritized by severity (Critical / High / Medium / Low), covering:
- Behavioral parity & gaps with the existing supervisor scripts (clock lock, precheck, self-review grace period, ledger locking, coverage edge cases, OpenProject index, evaluator launch, etc.)
- Orca CLI & Worker/Panel API correctness (check actual `orca` CLI flags and `.orca/types/`!)
- Concurrency, race conditions, file-locking, and error handling
- Security (XSS in HTML panel, command injection, path traversal, capability minimalism)
- Vertical expandable mind-map architecture & scalability (handling many projects/agents, parent-child vs peer mail/dispatch/blocker relationships, narrow sidebar vs wide panel)
- Missing requirements or tests needed before `orca plugin validate` / `orca plugin test`.
