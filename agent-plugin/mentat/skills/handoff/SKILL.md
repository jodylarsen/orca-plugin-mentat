---
name: handoff
description: "Compact the current session into a handoff document that a fresh agent can continue from. Use when your context is nearly full, when work is passed to another session or agent, before stopping with work unfinished, or when asked to hand off or hand over."
---

Write a handoff document summarising the current session so a fresh agent can continue the work without asking you or anyone else. Save it to the operating system's temporary directory (`$TMPDIR`, else `/tmp`; `%TEMP%` on Windows), not the current workspace, unless this session's instructions name another place.

Start the document with the date and time you wrote it, and tell the next agent that every claim was true then but may have moved on: check any state (branches, PRs, issues) before acting on it.

Include:

- **Completion criteria**: the checks that say the work is done, as commands, and for each whether it passes now, with the output that shows it.
- **Decisions made**: each choice and its reason, or a pointer to where it is already recorded.
- **Open owner questions**: each question that was asked, where it was asked, and which parts of the work wait for it. Everything else is the next agent's to do, not to ask about.
- **Review state**: the last verdict of the `review-work` skill and the commit it was for, or that a review is still owed.
- **Suggested skills**: which skills the next agent should use.

Do not duplicate content already captured in other artifacts (specs, plans, ADRs, issues, commits, diffs). Reference them by path or URL instead.

Redact any sensitive information, such as API keys, passwords, or personally identifiable information.

If you were told what the next session is for, tailor the document to it. Commit or otherwise save unfinished work before you write the document, so that what it points to exists. Done means the file exists: give its path.
