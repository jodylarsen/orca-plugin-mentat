---
name: domain-modeling
description: "Build and sharpen a project's domain model: challenge terms against the glossary and the code, and write the glossary and decisions down as they settle. Use when a spec, ticket or your own plan uses a term loosely or against the glossary, when naming a new concept, when writing or editing a GLOSSARY.md, or when recording or editing an ADR."
---

# Domain Modeling

Actively build and sharpen the project's domain model as you design. This is the *active* discipline: challenging terms, inventing edge-case scenarios, and writing the glossary and decisions down the moment they crystallise. (Merely *reading* `GLOSSARY.md` for vocabulary is not this skill: that's a one-line habit any skill can do. This skill is for when you're changing the model, not just consuming it.)

## File structure

Most repos have a single [bounded context](https://martinfowler.com/bliki/BoundedContext.html), in the DDD sense:

```
/
├── GLOSSARY.md
├── docs/
│   └── adr/
│       ├── 0001-event-sourced-orders.md
│       └── 0002-postgres-for-write-model.md
└── src/
```

If a `GLOSSARY-MAP.md` exists at the root, the repo has multiple contexts. The map points to where each one lives:

```
/
├── GLOSSARY-MAP.md
├── docs/
│   └── adr/                          ← system-wide decisions
├── src/
│   ├── ordering/
│   │   ├── GLOSSARY.md
│   │   └── docs/adr/                 ← context-specific decisions
│   └── billing/
│       ├── GLOSSARY.md
│       └── docs/adr/
```

Create files lazily: only when you have something to write. If no `GLOSSARY.md` exists, create one when the first term is resolved. If no `docs/adr/` exists, create it when the first ADR is needed.

## During the work

Nobody is there to say what a term means: you find out. The sources are the spec or ticket, the glossary, the code, the tests and the git history. Where they disagree you resolve it and write the result down; you never stop to ask which was meant.

### Challenge against the glossary

When a spec, a ticket or your own plan uses a term that conflicts with the existing language in `GLOSSARY.md`, settle it at once: the glossary's meaning stands and the text is read, and rewritten, in its terms. Only when the code and the recent history show the glossary is the stale one do you change the glossary, and record that as a decision with the evidence.

### Sharpen fuzzy language

When the source uses vague or overloaded terms, pick the precise canonical term. "Account" may be the Customer or the User, and those are different things: read the code path the work touches to see which it is, and use that term from then on.

### Qualify generic nouns

When a generic noun (action, event, status, type) would mean two things in one context, **qualify** it with the concept that owns it: **Message Action**, not **Action**. Across contexts, leave it bare: the context already **qualifies** it.

### Test with concrete scenarios

Stress-test domain relationships with specific scenarios. Invent scenarios that probe edge cases, and answer each from the code and the tests, so that the boundaries between concepts are exact.

### Cross-reference with code

When the spec or ticket states how something works, check whether the code agrees. If the code cancels entire Orders and the spec says partial cancellation is possible, one of them is wrong: when the spec describes the behaviour wanted, the gap is work to do; when it describes the present, the code is the fact. Record which reading you took and why. If closing the gap would change the scope of the work, that is an owner-only decision: ask it once, with options and a recommendation, the way this session's instructions give for asking the owner, and keep doing the part that does not depend on the answer.

### Update GLOSSARY.md inline

When a term is resolved, update `GLOSSARY.md` right there. Don't batch these up: capture them as they happen. Use the format in [GLOSSARY-FORMAT.md](./GLOSSARY-FORMAT.md).

`GLOSSARY.md` should be totally devoid of implementation details. Do not treat `GLOSSARY.md` as a spec, a scratch pad, or a repository for implementation decisions. It is a glossary and nothing else.

### Write ADRs sparingly

Write an ADR, without asking first, when all three are true:

1. **Hard to reverse**: the cost of changing your mind later is meaningful
2. **Surprising without context**: a future reader will wonder "why did they do it this way?"
3. **The result of a real trade-off**: there were genuine alternatives and you picked one for specific reasons

If any of the three is missing, skip the ADR and record the decision in the spec's `## Decisions` section or the PR body instead. Use the format in [ADR-FORMAT.md](./ADR-FORMAT.md).

## Done

State the completion criteria before you start and show them at the end: every term the work introduced or changed has an entry in `GLOSSARY.md`, no two terms in the changed text name one concept (`grep` for the rejected synonyms), and each decision that met the three tests has an ADR file.
