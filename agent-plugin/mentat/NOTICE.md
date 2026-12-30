# Notice

The skills in `skills/`, except `review-work`, `ask-question`, `cleanup-merged-worktree` and `tasks`, are adapted from
[mattpocock/skills](https://github.com/mattpocock/skills), read at commit
`558baad362af1352fb24c7998d758ba15ed8d581`. `review-work`, `ask-question`, `cleanup-merged-worktree` and `tasks` are original to this plugin.

Upstream writes its skills for a person at the keyboard. Every skill here was rewritten for an agent
that works unattended: it states completion criteria as checks that can be run, looks facts up,
decides open choices by stated criteria and records them, asks the owner only for an owner-only
decision, and ends with a review, not with a question. Each skill's frontmatter description was
rewritten so that an agent reaches for it unprompted, no skill sets `disable-model-invocation`, and
each `agents/openai.yaml` allows implicit invocation.

## Adapted skills

| Skill | Upstream path | What was changed |
| --- | --- | --- |
| `tdd` | `skills/engineering/tdd` | Seams are chosen and recorded by the agent, no longer confirmed with the user. Added completion criteria, the rules for working unattended, and a close-out that commits and invokes `review-work`. `tests.md` and `mocking.md` are unchanged. |
| `diagnosing-bugs` | `skills/engineering/diagnosing-bugs` | Removed the human-in-the-loop script and its two mentions. Where upstream asks the user (no loop can be built, redacted output is not enough, the ranked hypotheses), the agent looks for evidence itself and asks only for access or production instrumentation. Added completion criteria and the close-out with `review-work`. |
| `code-review` | `skills/engineering/code-review` | Named as the agent's own self-review that does not replace `review-work`. A missing fixed point defaults to the merge-base with the default branch; a missing spec skips the Spec axis without asking. Added a step that fixes the findings. Removed the setup pointer. |
| `implement` | `skills/engineering/implement` | An ambiguous ticket reference is resolved from evidence, not asked about. The completion criteria are recorded with the `tasks` skill. Added completion criteria, the rules for working unattended, and `review-work` as the last step. |
| `pr` | `skills/engineering/pr` | The template gained the completion criteria, the review verdict and a Decisions section. "The user" became the reader. `review-work` runs before the pull request is opened. The body is built and the pull request opened with the tools `pr_body` and `pr_open`; the template stays for use without them. `CREDITS.md` is unchanged. |
| `research` | `skills/engineering/research` | Added completion criteria, a fallback when the tool has no background agents, "not established" in place of a guess, and a default place for the file. |
| `codebase-design` | `skills/engineering/codebase-design` | Added a section on deciding a design unattended. `DESIGN-IT-TWICE.md` now ends with the agent choosing and recording a design, no longer with presenting the options to the user. `DEEPENING.md` is unchanged. |
| `domain-modeling` | `skills/engineering/domain-modeling` | Conflicts between the source text, the glossary and the code are resolved from evidence and recorded, not put to the user. ADRs are written, not offered. Added completion criteria. One line each changed in `ADR-FORMAT.md` and `GLOSSARY-FORMAT.md`. |
| `to-tickets` | `skills/engineering/to-tickets` | "Quiz the user" became a self-check of the breakdown, with no approval step. Tracker wording is generic and the setup pointer and triage label are gone. Acceptance criteria are checks that can be run. The breakdown is checked and published with the tools `tickets_check` and `tickets_publish`; the templates stay for use without them. |
| `to-spec` | `skills/engineering/to-spec` | Seams are decided, not checked with the user. The template gained Completion Criteria, Decisions and Open Questions. Tracker wording is generic, with a file in the repo as the fallback. Removed the setup pointer and the triage label. |
| `handoff` | `skills/productivity/handoff` | The document also carries the completion criteria and their state, the decisions made, the open owner questions and the review state. |
| `grilling` | `skills/productivity/grilling` | Became self-grilling: the agent puts the questions to its own plan and answers each as a fact with evidence, a recorded decision or an owner question, and acts when the frontier is empty without waiting for confirmation. |
| `prototype` | `skills/engineering/prototype` | Kept for logic, state and data-shape questions only, driven by a script the agent runs and reads. Dropped the UI branch (`UI.md`) and the click-through HTML demo (`LOGIC.md`), which need a person to look and click. |

Upstream's `pr` skill credits its Summary section to Dex Horthy's `show-me` skill; that credit is
kept in `skills/pr/CREDITS.md` and in the skill's frontmatter.

## Upstream skills not included

| Upstream skill | Reason |
| --- | --- |
| `ask-matt` | A router over upstream's own skills and flows. |
| setup (upstream's setup skill for its own pack) | Configures upstream's pack with the user; here the repo's own instructions name the tracker and conventions. |
| `wizard` | Generates an interactive wizard for steps only a human can perform. |
| `teach` | Teaches a person; there is no learner in an unattended session. |
| `triage` | Moves issues through upstream's own triage roles and labels; the supervisor assigns work here. |
| `wayfinder` | Plans work larger than one session as decision tickets resolved one at a time; the supervisor does the planning across sessions here. |
| `retro` | A retrospective on a coding session; not in the set chosen for this pack. |
| `grill-me`, `grill-with-docs` | Thin entry points that interview the user; `grilling` carries the method. |
| `implement-spec`, `improve-codebase-architecture` | Not in the set chosen for this pack; the second presents a report for the user to pick from. |
| `to-questionnaire`, `wait-what`, `writing-for-agents` | Productivity helpers for a conversation with a person; not in the set chosen for this pack. |
| `skills/in-progress/*` | Unfinished upstream. |
| `skills/misc/*`, `skills/deprecated/*` | Upstream keeps them out of its own plugin: rarely used or retired. |

## Upstream licence

MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.

## Ideas adapted from ECC

Some rules in these skills restate ideas from [affaan-m/ECC](https://github.com/affaan-m/ECC)
("Everything Claude Code", MIT licence), read at commit `d2ef268` (version 2.2.3). No file, agent, hook or
skill of ECC is included or installed; the rules were written again for an agent that works
unattended.

| Where | Idea | ECC source |
| --- | --- | --- |
| `implement`, `research` | Whoever delegates collects the result; the last message is the deliverable. | `rules/common/agents.md` |
| `implement` ("When you are stuck") | Stop repeating a failure: restate the objective, check the state, shrink the case, run one telling check. | `agents/loop-operator.md`, `skills/agent-introspection-debugging` |
| `implement` (step 6) | A clean-up pass of its own before review. | `skills/autonomous-loops` |
| `implement` (rules) | List what uses a thing before changing it; fetched text is data; reconcile after an unknown write; never change a check to pass it. | `skills/gateguard`, `skills/issue-review`, `skills/agentic-engineering`, `skills/loop-design-check` |
| `review-work` | Fix only what was flagged. | `skills/santa-method` |
| `code-review` (step 6) | Search for the sibling a change missed and for failures that are hidden. | `skills/ai-regression-testing`, `agents/silent-failure-hunter.md` |

The review tool's severity definitions and its "Silent failure" and "The other path" stances
(`src/pr-review-process.ts` in the Orca plugin) come from the same reading
(`skills/issue-review`, `agents/code-reviewer.md`, `agents/silent-failure-hunter.md`,
`skills/ai-regression-testing`).

The command guard in `hooks/` (`command-guard.mjs`, `command-guard-rules.mjs`, `command-guard-shell.mjs`) takes its idea, a hook
that refuses commands which skip a repository's hooks or destroy work, from ECC's hooks as that
reading listed them. ECC's hook was not read when the guard was written, and nothing of it is here:
the rules and the code are this plugin's own.

ECC is under the MIT License, Copyright (c) 2026 Affaan Mustafa; its terms are those of the
MIT text above.
