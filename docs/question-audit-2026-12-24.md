# Question audit, 2026-12-17 to 2026-12-24

What the supervisor and its helper sessions asked the owner in the seven days
before this change, and which of those questions the plugin can stop asking
without giving agents any authority the owner has not granted.

## Method and sources

- **Questions:** every structured question dialog (multiple choice, with a
  recommended option) that supervisor sessions put to the owner between
  2026-12-17 and 2026-12-24, extracted from the session transcripts with a
  script, paired with the owner's recorded answer. One dialog can hold up to
  four questions; each question is one row below.
- **Duplicates removed:** 5 questions appear in two transcripts with the same
  text at the same minute (one dialog recorded twice). They are counted once:
  113 extracted, **108 distinct**.
- **Answers:** 105 of 108 have a recorded answer. 3 have none (one was dropped
  and re-asked as two questions; two had no answer in the transcript).
- **Cross-checks:** the supervisor's backlog log and open-questions file were
  searched for rulings ("chose", "approved", "authorized") to establish when each
  standing rule took effect, because a question asked *after* a rule existed
  is classified differently from the same question asked before it.
- **Not counted:** questions typed as free text in a terminal, and questions
  agents asked each other. The real number of interruptions is therefore
  higher than 108 (estimate, not measured).
- **Classification is by hand**, one reviewer, from the question text, the
  answer and the rule timeline. Boundaries between classes are judgment calls;
  the ones that could go either way are noted.
- Repository names, hosts, people and ticket numbers are replaced with generic
  labels so this file can live in a public repository.

## Classes

| Class | Meaning | Count | Took the recommendation |
|---|---|---:|---|
| **Re-ask** | Same item already answered or asked in another session, a corrected re-ask, or a relay asking the owner to confirm an answer given elsewhere | 12 | 5 of 10 with a recommendation |
| **Rule** | The answer followed from a standing rule or an earlier owner decision that already covered it | 8 | 8 of 8 |
| **Routine** | Low-risk, reversible operational choice within existing authority; the owner always took the recommendation | 18 | 18 of 18 |
| **Grant** | Genuinely new authority: merge or approval outside the rule, deploy, spend, deletion, credentials, permissions, live production changes | 34 | 22 of 29 |
| **Judgment** | Real design, scope or product judgment | 31 | 9 of 29 |
| **Reminder** | A reminder the owner asked for, or a step that needs the owner's hands | 5 | 2 of 4 |
| **Total** | | **108** | **64 of 98 (65%)** |

By day: 2026-12-18: 1, 2026-12-22: 18, 2026-12-23: 76, 2026-12-24 (to 08:00 local): 13.
All 12 re-asks fell on 2026-12-23, the day several supervisor tabs were
running at once.

**Avoidable without new authority: 38 of 108 (35%)** = Re-ask 12 + Rule 8 +
Routine 18. A further 5 reminders do not need an interrupt and can go in the next
batch. That leaves 65 questions (Grant 34, Judgment 31) that the owner must see.

### What the classes show

1. **Re-asks come from several sessions asking independently.** Ten of the
   twelve were the same item asked in a second session (password rotation,
   sandbox technology, branch deletion, deploy pre-approval, owners for unowned
   PRs), a relay asking the owner to confirm what they said in another tab, or a
   question whose first version left out an earlier decision and had to be
   re-asked with a correction. A ledger lookup by item, and by the PRs and
   tickets it names, before asking would have caught most of them (estimate:
   9 of 12 had the earlier question or answer in the ledger or backlog; the
   other three were a dropped question split in two, a premise that turned out
   wrong, and an instruction relayed by another session).
2. **Rule-covered asks continued after the rule existed.** After the owner's
   standing "approve and merge as the owner when the merge rule is met" grant
   (2026-12-23, afternoon), two merges that met the rule were still asked the
   next morning; a merged leftover branch, merged worktrees covered by the
   standing cleanup rule, unpushed commits and an untracked file (both covered
   by the definition of done) and owners for unowned PRs were also asked.
3. **Routine choices always went the recommended way** (18 of 18): restart the
   app at a quiet point, defer a test case or finding to a ticket, raise the
   review diff cap once for one PR (3 times), ticket batch sizes, sequencing
   ("after X works"), leave a sensitive draft alone. Where the recommended option
   was to wait or do nothing, the question only delayed the report.
4. **Per-PR merge approvals were the largest single pattern before the grant.**
   12 Grant questions were "approve and merge this PR as the owner" for PRs that
   met every other condition of the merge rule. They stopped once the owner
   granted it as a standing rule, which is the right outcome: the owner granted
   it, the plugin did not assume it.
5. **Judgment questions are where the recommendation was usually overridden**
   (20 of 29 not taken). On security-hardening scope the owner chose the more
   thorough option every time (tamper resistance, race resistance, sandbox
   first, microVM first, native helper). On "decline a reviewer's High and
   merge, or fix it" the owner chose "fix" in 4 of 5. These should stay
   questions, but the supervisor's recommendations should be calibrated: lead
   with the thorough option for hardening scope, and do the fix rather than ask
   when the only cost is another review round.

## All questions

Class names as above. "Took rec." is n/a for multi-select questions and those
without a recommended option.

| # | Date (UTC) | Class | Item | Answer | Took rec. |
|---|---|---|---|---|---|
| 1 | 2026-12-18 13:26 | Judgment | model archive compression | Recommended option | yes |
| 2 | 2026-12-22 12:13 | Grant | declined/pre-existing review findings policy | Recommended option | yes |
| 3 | 2026-12-22 12:15 | Judgment | PR over review diff cap | Split the PR | no |
| 4 | 2026-12-22 12:16 | Judgment | voice reply commit on socket close | Commit received replies | no |
| 5 | 2026-12-22 12:17 | Routine | restart host app after upgrade | Recommended option | yes |
| 6 | 2026-12-22 12:18 | Routine | defer one review finding to a ticket | Recommended option | yes |
| 7 | 2026-12-22 12:21 | Grant | which PRs to approve and merge (repo A) | Multi-select: 3 of 4 PRs | n/a |
| 8 | 2026-12-22 12:22 | Grant | which PRs to approve and merge (other repos) | Multi-select: all 3 | n/a |
| 9 | 2026-12-22 12:23 | Grant | which PRs to approve and merge (repo B) | Multi-select: all 3 | n/a |
| 10 | 2026-12-22 12:23 | Grant | approve as the owner or owner clicks | Recommended option | yes |
| 11 | 2026-12-22 12:26 | Grant | merge as the owner (bot not on merge list) | Recommended option | yes |
| 12 | 2026-12-22 12:26 | Grant | approval for owner-authored PRs | Recommended option | yes |
| 13 | 2026-12-22 12:32 | Routine | CI image rebuild: who triggers | Recommended option | yes |
| 14 | 2026-12-22 12:37 | Judgment | story-validation failures: edit prose? | Agents may edit the prose | no |
| 15 | 2026-12-22 12:39 | Routine | defer an untested contract case | Recommended option | yes |
| 16 | 2026-12-22 12:40 | Judgment | CI image rebuild follow-up | Rebuild image, then switch | no |
| 17 | 2026-12-22 13:08 | Grant | reviewer quota outage: what counts as clean | Two clean reviewers count | no |
| 18 | 2026-12-22 13:09 | Grant | standing merge authority | Merge as the owner when the rule is met | no |
| 19 | 2026-12-22 14:57 | Grant | approval for two split PRs | Approve as the owner, these two | no |
| 20 | 2026-12-23 12:26 | Grant | close a superseded PR (no-close rule) | Recommended option | yes |
| 21 | 2026-12-23 12:26 | Re-ask | leftovers bundle (split and re-asked) | (no answer; split into the next two) | n/a |
| 22 | 2026-12-23 12:27 | Grant | approve and merge one PR | Recommended option | yes |
| 23 | 2026-12-23 12:27 | Reminder | degraded disk cable: when | Recommended option | yes |
| 24 | 2026-12-23 12:29 | Judgment | two owners of unsaved state: integrate or split | Recommended option | yes |
| 25 | 2026-12-23 15:06 | Grant | approve and merge one PR | Recommended option | yes |
| 26 | 2026-12-23 15:11 | Rule | unpushed orphan commit: push and open PR | Recommended option | yes |
| 27 | 2026-12-23 15:21 | Rule | untracked audit file: commit via PR | Recommended option | yes |
| 28 | 2026-12-23 15:23 | Reminder | degraded disk cable reminder | Not yet; remind later | no |
| 29 | 2026-12-23 15:24 | Grant | git credential helper identity | Recommended option | yes |
| 30 | 2026-12-23 17:39 | Grant | merge docs PR in repo with no CI | Recommended option | yes |
| 31 | 2026-12-23 17:41 | Grant | flush a production cache | Recommended option | yes |
| 32 | 2026-12-23 17:41 | Re-ask | cache sizing (already chosen) | Recommended option | yes |
| 33 | 2026-12-23 17:42 | Grant | approve and merge one PR | Recommended option | yes |
| 34 | 2026-12-23 17:42 | Judgment | tamper resistance scope | Full tamper resistance | no |
| 35 | 2026-12-23 17:45 | Grant | credential for a second admin host | Give the second host a bot token | no |
| 36 | 2026-12-23 17:45 | Judgment | alert routing design | Also build the consumer | no |
| 37 | 2026-12-23 17:53 | Judgment | sandbox before trust | Sandbox first | no |
| 38 | 2026-12-23 17:55 | Re-ask | conflicting answers in two sessions | Build the consumer now | no |
| 39 | 2026-12-23 17:55 | Grant | approve and merge one PR | Recommended option | yes |
| 40 | 2026-12-23 17:59 | Judgment | race resistance scope | Full race resistance | no |
| 41 | 2026-12-23 18:21 | Judgment | sandbox technology | microVM first | no |
| 42 | 2026-12-23 18:21 | Grant | rotate an exposed password | Recommended option | yes |
| 43 | 2026-12-23 19:04 | Re-ask | unverified pause instruction relayed by another session | Pause, but finish open PRs first | no |
| 44 | 2026-12-23 19:06 | Re-ask | rotate an exposed password (second tab) | Recommended option | yes |
| 45 | 2026-12-23 19:07 | Re-ask | sandbox technology (second tab) | microVM first | no |
| 46 | 2026-12-23 19:09 | Reminder | degraded disk cable reminder | Remind me tomorrow | no |
| 47 | 2026-12-23 19:17 | Grant | approve and merge one PR | Recommended option | yes |
| 48 | 2026-12-23 19:20 | Judgment | who gets alert tickets | Free text: assign to the admin agent role | no |
| 49 | 2026-12-23 19:21 | Judgment | race resistance route | Native helper | no |
| 50 | 2026-12-23 20:47 | Judgment | merge-gate whitelist PR handling | Review now, merge after | no |
| 51 | 2026-12-23 20:48 | Routine | open a dead-letter-topic PR now | Recommended option | yes |
| 52 | 2026-12-23 20:49 | Grant | close a superseded PR | Recommended option | yes |
| 53 | 2026-12-23 20:50 | Judgment | critical alert ticket status | Recommended option | yes |
| 54 | 2026-12-23 21:32 | Routine | who finishes uncommitted fixes | Recommended option | yes |
| 55 | 2026-12-23 21:33 | Routine | fix two review findings now | Recommended option | yes |
| 56 | 2026-12-23 21:35 | Judgment | large PR: review or start an owner | Start an owner now | no |
| 57 | 2026-12-23 21:35 | Judgment | roadmap finish line | Full finish line, all task-level | no |
| 58 | 2026-12-23 21:35 | Judgment | infra scope of roadmap | Recommended option | yes |
| 59 | 2026-12-23 21:35 | Grant | live read-only access for review | Recommended option | yes |
| 60 | 2026-12-23 21:35 | Routine | review team size | Recommended option | yes |
| 61 | 2026-12-23 21:35 | Judgment | roadmap deliverables | Multi-select: 2+ destinations | n/a |
| 62 | 2026-12-23 21:35 | Judgment | who executes roadmap | Recommended option | yes |
| 63 | 2026-12-23 21:35 | Judgment | owner role in roadmap | Recommended option | yes |
| 64 | 2026-12-23 21:35 | Judgment | date and spend limits | Recommended option | yes |
| 65 | 2026-12-23 21:36 | Grant | delete superseded branch after tag | Recommended option | yes |
| 66 | 2026-12-23 21:36 | Judgment | whitelist scope for two repos | Classify them in the PR | no |
| 67 | 2026-12-23 21:37 | Re-ask | delete superseded branch (second tab) | Recommended option | yes |
| 68 | 2026-12-23 21:42 | Grant | pre-approve a deploy | Recommended option | yes |
| 69 | 2026-12-23 21:44 | Routine | raise review diff cap once | Recommended option | yes |
| 70 | 2026-12-23 21:45 | Re-ask | pre-approve a deploy (corrected re-ask) | Pre-approve both, gated | no |
| 71 | 2026-12-23 21:47 | Re-ask | confirm deploy approval relayed by another tab | Yes, I approved that | n/a |
| 72 | 2026-12-23 21:49 | Grant | merge the merge-gate PR | Recommended option | yes |
| 73 | 2026-12-23 21:50 | Grant | merge CI PR without three-provider review | Recommended option | yes |
| 74 | 2026-12-23 21:50 | Grant | merge PRs in an excluded repo | Leave all as drafts | no |
| 75 | 2026-12-23 21:52 | Routine | leave sensitive PR as draft | Recommended option | yes |
| 76 | 2026-12-23 21:52 | Rule | delete merged leftover branch | Recommended option | yes |
| 77 | 2026-12-23 21:52 | Grant | require CI check on main | Recommended option | yes |
| 78 | 2026-12-23 21:53 | Grant | admin setup of a Windows CI account | Free text: do it now (premise stale) | no |
| 79 | 2026-12-23 21:53 | Routine | merge two docs-only drafts | Recommended option | yes |
| 80 | 2026-12-23 21:54 | Routine | type check as CI step | Recommended option | yes |
| 81 | 2026-12-23 21:55 | Re-ask | Windows CI setup (corrected re-ask) | Recommended option | yes |
| 82 | 2026-12-23 21:57 | Judgment | where a CI runner lives | Add label to existing pool | no |
| 83 | 2026-12-23 21:59 | Routine | CI image rebuild sequencing | Recommended option | yes |
| 84 | 2026-12-23 22:00 | Judgment | external-party exit criteria | Drop them from v1.0 | no |
| 85 | 2026-12-23 22:00 | Grant | spend exceptions | Multi-select: some exceptions | n/a |
| 86 | 2026-12-23 22:00 | Grant | merge identity model | Recommended option | yes |
| 87 | 2026-12-23 22:00 | Rule | hosting follows an earlier ticket | Recommended option | yes |
| 88 | 2026-12-23 22:00 | Grant | restart live services | Multi-select: some restarts | n/a |
| 89 | 2026-12-23 22:00 | Grant | history rewrite scope | Free text: remind me tomorrow | no |
| 90 | 2026-12-23 22:00 | Routine | how many tickets to file | Recommended option | yes |
| 91 | 2026-12-23 22:00 | Routine | reconcile old tickets | Recommended option | yes |
| 92 | 2026-12-23 22:23 | Judgment | decline a High and merge | Fix it, then merge | no |
| 93 | 2026-12-23 23:17 | Judgment | decline a High and merge | Recommended option | yes |
| 94 | 2026-12-23 23:40 | Re-ask | docs PR already approved for merge | Free text: fix identity, then approve and merge | no |
| 95 | 2026-12-23 23:40 | Re-ask | start owners on unowned PRs (asked in another tab) | Recommended option | yes |
| 96 | 2026-12-24 00:06 | Routine | raise review diff cap once | Recommended option | yes |
| 97 | 2026-12-24 03:35 | Routine | raise review diff cap once | Recommended option | yes |
| 98 | 2026-12-24 03:41 | Rule | remove merged worktrees (standing cleanup rule) | Recommended option | yes |
| 99 | 2026-12-24 04:14 | Judgment | fix Highs or merge | Fix, then merge | no |
| 100 | 2026-12-24 04:40 | Judgment | fix Highs or merge | Fix all, another round | no |
| 101 | 2026-12-24 04:52 | Rule | start owners on stale PRs | Recommended option | yes |
| 102 | 2026-12-24 04:56 | Routine | merge order of two conflicting PRs | Recommended option | yes |
| 103 | 2026-12-24 04:59 | Rule | merge infra PR as owner when rule met | Recommended option | yes |
| 104 | 2026-12-24 05:01 | Rule | merge infra PR as owner when rule met | Recommended option | yes |
| 105 | 2026-12-24 05:09 | Reminder | history rewrite reminder | Recommended option | yes |
| 106 | 2026-12-24 05:10 | Reminder | degraded disk reminder | (no answer recorded) | n/a |
| 107 | 2026-12-24 05:20 | Judgment | split or fix Highs | (no answer recorded) | n/a |
| 108 | 2026-12-24 10:50 | Judgment | narrow a PR | Recommended option | yes |

## What this change does

Built, all within authority the owner already granted (see `README.md`,
"Asking the owner"):

| Avoidable class | Count | Change |
|---|---:|---|
| Re-ask | 12 | Look-up step before any ask (whole ledger and briefs, by ID and by the PRs and tickets named); each check lists possible earlier answers; one asker |
| Rule | 8 | Decide and report when a rule, earlier answer or standing default settles the choice |
| Routine | 18 | Decide and report; owner-written standing defaults per project; no ask when the recommendation is to wait |
| Reminder | 5 | The next batch carries reminders whose time has come |
| Grant, Judgment | 65 | Unchanged: still asked, but in hourly batches between 07:30 and 22:30 local time unless urgent. Recommendations calibrated (thorough option first for hardening scope; fix rather than ask to decline) |

Settings: `askDigestEnabled` (default on), `askDigestStart` and `askDigestEnd`
(default 07:30 and 22:30, local time), `askDigestIntervalMinutes` (default 60),
`askPolicyForCustomPrompts` (default on). These follow the owner's decisions
of 2026-12-24: keep the policy on for custom prompts, and batch hourly inside
the window, not once a day; questions arising after 22:30 wait for 07:30, and
urgent ones still interrupt at any time. The self-review now looks for
avoidable questions and may propose standing defaults for the owner to add.

## Proposals that need a grant

Each item below would give agents **new standing authority**. None is built
in, and none is on by default. The plugin's standing-defaults file (see
`README.md`, "Asking the owner") refuses entries that would grant these,
so each one needs the owner to grant it in their own rules first.

| # | Proposal | Evidence in this window | Status |
|---|---|---|---|
| P2 | Close a PR whose whole content is verified merged elsewhere (equal tree hash), as an exception to the never-close rule | 2 asks, recommendation taken 2 of 2 | **GRANT-NEEDED** |
| P4 | Rotate a credential that is known to have been exposed, through the normal PR and deploy path, and report it | 1 item asked in two tabs, taken both times | **GRANT-NEEDED** |
| P5 | Restart a stalled stateless service (no data, no schema change) after a read-only diagnosis, and report it | 1 multi-select ask; the owner allowed one of the two restarts offered | **GRANT-NEEDED** (weak evidence) |

Superseded (was P1): a per-PR raise of the review tool's diff cap. The owner raised the
cap permanently to 1 MB on 2026-12-23 at 22:38 EST (`prReviewMaxDiffKb` 1024),
and does not want a standing per-PR raise above that. All three diff-cap asks in
this window came before (16:44, 19:06 and 22:35 EST), so their classes stand.

Already granted (was P3), so not a proposal: deleting a remote branch that has no commit
the default branch lacks, older than 24 hours, not in a live worktree and not
reserved, after writing a restore record. This is step (4) of the hourly branch
and worktree cleanup in the deployed prompt (v39, approved by the owner on
2026-12-23; the time is not recorded). Of the three branch asks in this window,
two concern one branch asked in two tabs. That branch still held commits the
default branch lacked (superseded, not merged), so step (4) would not cover it,
and those two stay a Grant and a Re-ask. The third, a branch at a merged head,
is already counted as Rule. No class count changes.

Already granted (listed as P5 in the first draft), so not a proposal: merging a licence-only or docs-only PR in
a repository with no CI on a clean three-provider review. The owner decided it
on 2026-12-23 at 17:24 EST; PRs that change code or scripts still need green
CI first. Both questions in this window that it would cover were asked before
that time: the docs PR in a repository without CI (asked 12:39 EST, a Grant the
owner answered) and the two docs-only drafts (16:53 EST, Routine; those had
green CI). No later question falls under it, so no class count changes.

Not proposed, because the evidence points the other way: declining a
reviewer's High finding and merging (the owner chose to fix in 4 of 5), and
any choice of security-hardening scope (the owner overrode the
recommendation every time).

## Suggested changes to the deployed custom prompt (v42)

Suggestions only; this change does not touch any deployed prompt.

1. **Remove the per-PR approval ask.** Note (tt) says to ask the owner for an
   approval "at the moment the PR is first clean". Since the owner's
   2026-12-23 standing grant (approve and merge as the owner when the merge
   rule is met), that ask is covered by the rule; keep it only for PRs the
   rule does not cover (no CI, excluded repositories, sensitive classes).
2. **Make (uu) a hard gate and widen it.** The lookup exists but searches only
   the last 24 hours. Search the whole ledger for the item ID and for every PR,
   branch and ticket the question names, and if any session already asked the
   same item and is still waiting, do not ask again: append to that item.
3. **One asking session.** Notes (l) and v25 already say which tab owns an item.
   Add: only the tab that owns an item asks the owner about it; other tabs send
   it the facts by mail. This alone covers 7 of the 12 re-asks (estimate).
4. **Decide and report.** Add the plugin's rule: when an existing rule or a
   standing default settles a choice, act, log the rule as the reason, and put
   it in the report instead of asking. When the recommended option is to wait
   or do nothing, record that and report it; do not ask.
5. **Hourly batches.** Replace interrupts for non-urgent asks with one
   batched question set each hour from 07:30 to 22:30 local time, including
   reminders whose time has come ("remind me tomorrow"). After 22:30 hold
   them for 07:30. Keep interrupts for urgent items only, at any hour: a
   security exposure, risk of data loss, a live outage, or a deadline today.
6. **Recommendation calibration.** For hardening scope, lead with the thorough
   option; for "decline a High or fix it", fix it and do not ask unless the
   review-round cap applies.
7. **State the no-CI docs rule.** The prompt does not yet state the owner's
   2026-12-23 17:24 EST rule: a licence-only or docs-only PR in a repository
   with no CI may merge as the owner on a clean three-provider review, and a
   PR that changes code or scripts needs green CI first. Add it next to the
   merge rule so these PRs are merged, not asked about.
8. **Host restart.** "If the host restarted, ask the owner whether to resume
   owners" asks the same question after every restart. Make resuming the
   owners that were working before the restart the standing default, unless a
   pause is in effect.
