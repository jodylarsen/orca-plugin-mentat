---
name: implement
description: "Implement a piece of work from a spec, a ticket or a set of tickets, through to committed and reviewed. Use when you are given a ticket, an issue reference, a spec or a task to build, fix or change, including when a supervisor assigns it."
---

Implement the work described in the spec or tickets you were given, and finish it without waiting for anyone.

1. **Fetch the work.** If you were given a ticket reference, fetch it (and its spec, if any) from the project's issue tracker and state its title. If the reference is ambiguous, resolve it yourself from the branch name, recent commits and a search of the tracker, and record which one you took and why.
2. **State the completion criteria** before changing anything: what will be true when the work is done, as checks that can be run (a test, a command, a file that exists). Take them from the ticket's acceptance criteria where it has them. Done means those checks pass, shown by their output.
3. **Before you change behaviour, use the `tdd` skill.**
4. Run type checking regularly, single test files regularly, and the full test suite once at the end.
5. **Commit** the work to the current branch once the completion criteria pass.
6. Use the `code-review` skill on all commits made in this session. Commit any fixes on top.
7. Use the `review-work` skill and follow what it returns. Do not end by asking someone to look at the change.

## Working unattended

Never stop to ask. A fact you lack is looked up (code, tests, docs, the issue, git history). A choice is decided by reversibility, the smallest change that meets the completion criteria and the repo's existing conventions; record the decision and its reason in the PR body or a comment on the issue, and continue.

Only an owner-only decision becomes a question: something irreversible or destructive, spending money, credentials or access, or a change of scope. Ask it once, with options and a recommendation, the way this session's instructions give for asking the owner, and keep doing every part of the work that does not depend on the answer.
