import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  agentBlockerGaps,
  BRIEF_RULES_MARKER,
  briefInstructions,
  briefProblems,
  buildBlockerView,
  classifySource,
  findMessageIds,
  formatBriefGapNote,
  normalizeOptions,
  verifySources,
  type SourceMessage
} from './blocker-brief'
import { DEFAULT_SUPERVISOR_PROMPT } from './default-supervisor'
import type { DecisionDraft, LedgerEvent } from './protocol'

const MESSAGE: SourceMessage = {
  id: 'msg_b907b003f594',
  subject: 'demo-proj hourly briefing: #42 merge-gate policy',
  body: 'B1. When another reviewer refutes a high finding, what happens to the original rejection?\n  1. ...',
  from: 'term_sup',
  to: 'term_coord',
  at: Date.parse('2026-12-15T15:58:27Z')
}

const BLOCK_DETAIL = 'Waiting on the owner since 10:59 ET (sent as msg_b907b003f594, #42 merge-gate policy); no answer.'

function ev(kind: LedgerEvent['kind'], ids: string[], detail: string): LedgerEvent {
  return { kind, project: 'demo-proj', ids, detail, at: 1_000 } as LedgerEvent
}

const FULL_BRIEF = {
  id: 'DEMO-42-B1',
  title: 'Refutation rule for the merge gate',
  summary: 'The merge gate in #42 cannot be finalised until the refutation rule is chosen.',
  context: 'Three reviewers reviewed #42; two raised this question, one found nothing.',
  question: 'When another reviewer refutes a high finding, what happens to the original rejection?',
  options: [
    { label: 'Refutation clears the finding; original reviewer re-approves', pros: 'Keeps unanimity', cons: 'Extra review round' },
    { label: 'Refutation replaces the verdict', pros: 'Faster', cons: 'Weaker guarantee' },
    { label: 'Refutations only escalate to the owner', pros: 'Owner sees every case', cons: 'More owner load' }
  ],
  recommendation: 'Option 1: keeps the unanimity rule already decided.',
  tasks: ['#42 merge gate pass rule'],
  evidence: 'review queue demo-42; owner msg_c31356618b07',
  impact: 'Defines when the gate passes',
  parallel: 'Other #42 questions continue',
  waiting_on: 'owner',
  since: '2026-12-15T15:59:00Z',
  sources: ['msg_b907b003f594', 'abc1234def', 'reports/review-queue/demo-42.md'],
  verified_at: '2026-12-15T16:30:00Z'
} as unknown as DecisionDraft

describe('supervisor prompt carries the brief rules', () => {
  it('includes the brief instructions and keeps the required placeholders', () => {
    assert.ok(DEFAULT_SUPERVISOR_PROMPT.includes(BRIEF_RULES_MARKER))
    assert.ok(DEFAULT_SUPERVISOR_PROMPT.includes('{cycle}'))
    assert.ok(DEFAULT_SUPERVISOR_PROMPT.includes('{completed_path}'))
    assert.ok(DEFAULT_SUPERVISOR_PROMPT.includes('{decisions_dir}'))
  })

  it('names no machine, account or operating-system specifics', () => {
    // The built-in default ships to every owner on every platform; local details go in a prompt version.
    for (const banned of [/\/home\//, /~\//, /\/proc\//, /\bfree -m\b/, /\bnproc\b/, /\bflock\b/]) {
      assert.doesNotMatch(DEFAULT_SUPERVISOR_PROMPT, banned)
    }
  })

  it('forbids fabricated content and requires verified sources', () => {
    const rules = briefInstructions('/x/decisions')
    assert.match(rules, /No fabricated content/)
    assert.match(rules, /"sources"/)
    assert.match(rules, /"verified_at"/)
    assert.match(rules, /\/x\/decisions\/<project>\.json/)
  })
})

describe('findMessageIds and classifySource', () => {
  it('finds each message id once', () => {
    assert.deepEqual(findMessageIds('msg_b907b003f594, msg_c31356618b07 and msg_b907b003f594'), [
      'msg_b907b003f594',
      'msg_c31356618b07'
    ])
  })

  it('classifies cited references', () => {
    assert.equal(classifySource('msg_b907b003f594'), 'message')
    assert.equal(classifySource('68fddd8'), 'commit')
    assert.equal(classifySource('https://example.test/pr/1'), 'url')
    assert.equal(classifySource('OP448'), 'ticket')
    assert.equal(classifySource('LWI-342'), 'ticket')
    assert.equal(classifySource('reports/queue/a.md'), 'file')
    assert.equal(classifySource('the owner'), 'other')
  })

  it('classifies forge PR and issue references as tickets, not files', () => {
    assert.equal(classifySource('lucentworks/lucentworks-infra#349'), 'ticket')
    assert.equal(classifySource('owner/repo!12'), 'ticket')
    assert.equal(classifySource('my.org/my_repo#7'), 'ticket')
  })

  it('leaves forge references unchecked rather than not found', async () => {
    const result = await verifySources(['lucentworks/lucentworks-infra#342'], {
      messageExists: () => false,
      commitExists: async () => false,
      fileExists: () => false,
      ticketExists: () => false
    })
    assert.equal(result.get('lucentworks/lucentworks-infra#342'), 'unchecked')
  })

  it('tells the supervisor which reference forms are accepted', () => {
    assert.match(briefInstructions('/x'), /owner\/repo#N/)
  })
})

describe('normalizeOptions', () => {
  it('marks the option the recommendation names and invents no pros or cons', () => {
    const opts = normalizeOptions(['Keep it', 'Change it', 'Escalate'], 'Option 2: because the test shows it')
    assert.deepEqual(opts.map((o) => o.recommended), [false, true, false])
    for (const o of opts) {
      assert.equal(o.pros, undefined)
      assert.equal(o.cons, undefined)
      assert.equal(o.action, 'proceed')
    }
  })

  it('keeps an explicit close action only when the brief sets it', () => {
    const opts = normalizeOptions([{ label: 'Close it', action: 'close' }, { label: 'Keep open', action: 'hold' }])
    assert.equal(opts[0].action, 'close')
    assert.equal(opts[1].action, 'proceed')
  })

  it('leaves every option unmarked when the recommendation names none', () => {
    const opts = normalizeOptions(['A', 'B'], 'Ask again next week')
    assert.ok(opts.every((o) => !o.recommended))
  })
})

describe('buildBlockerView', () => {
  it('shows a complete brief verbatim with its sources and the referenced message', () => {
    const status = new Map([
      ['msg_b907b003f594', 'found' as const],
      ['abc1234def', 'found' as const],
      ['reports/review-queue/demo-42.md', 'found' as const]
    ])
    const view = buildBlockerView({
      id: 'DEMO-42-B1',
      draft: FULL_BRIEF,
      blockDetail: BLOCK_DETAIL,
      ledgerEvents: [ev('block', ['DEMO-42-B1'], BLOCK_DETAIL)],
      messages: new Map([[MESSAGE.id, MESSAGE]]),
      sourceStatus: status
    })
    assert.equal(view.briefStatus, 'complete')
    assert.deepEqual(view.problems, [])
    assert.equal(view.summary, (FULL_BRIEF as any).summary)
    assert.equal(view.context, (FULL_BRIEF as any).context)
    assert.equal(view.options.length, 3)
    assert.equal(view.options[0].recommended, true)
    assert.equal(view.options[1].pros, 'Faster')
    assert.deepEqual(view.sourceMessages.map((m) => m.id), ['msg_b907b003f594'])
    assert.deepEqual(
      view.facts.map((f) => f.label),
      ['Waiting on', 'Since', 'Affected tasks', 'Impact', 'Parallel work', 'Evidence']
    )
  })

  it('flags a brief whose cited sources were not found', () => {
    const view = buildBlockerView({
      id: 'DEMO-42-B1',
      draft: FULL_BRIEF,
      ledgerEvents: [],
      messages: new Map(),
      sourceStatus: new Map([['abc1234def', 'not-found' as const]])
    })
    assert.equal(view.briefStatus, 'incomplete')
    assert.ok(view.problems.some((p) => p.includes('sources not found: abc1234def')))
  })

  it('shows a missing brief as missing, with the raw note and original message, and no options', () => {
    const view = buildBlockerView({
      id: 'DEMO-42-B2',
      blockDetail: 'Waiting on the owner; no answer.',
      ledgerEvents: [ev('sent', ['DEMO-42-B1', 'DEMO-42-B2'], 'msg_b907b003f594 to term_coord at 10:59 ET.')],
      messages: new Map([[MESSAGE.id, MESSAGE]])
    })
    assert.equal(view.briefStatus, 'missing')
    assert.deepEqual(view.options, [])
    assert.equal(view.summary, undefined)
    assert.equal(view.recommendation, undefined)
    assert.equal(view.blockDetail, 'Waiting on the owner; no answer.')
    assert.equal(view.sourceMessages[0]?.body, MESSAGE.body)
    assert.equal(view.history.length, 1)
  })

  it('shows a legacy draft but lists the brief fields it lacks', () => {
    const legacy = {
      id: 'DEMO-42-B1',
      tasks: ['#42'],
      evidence: 'review queue',
      question: 'Which rule?',
      options: ['A', 'B', 'C'],
      recommendation: 'Option 1, plus tests',
      impact: 'gate',
      parallel: 'other work'
    } as DecisionDraft
    const view = buildBlockerView({ id: 'DEMO-42-B1', draft: legacy, ledgerEvents: [], messages: new Map() })
    assert.equal(view.briefStatus, 'incomplete')
    assert.deepEqual(view.problems, ['no summary', 'no context', 'no verified at', 'no sources'])
    assert.equal(view.question, 'Which rule?')
    assert.equal(view.options[0].recommended, true)
  })
})

describe('briefProblems', () => {
  it('reports a missing brief', () => {
    assert.deepEqual(briefProblems(undefined), ['no brief written'])
  })

  it('accepts a complete brief', () => {
    assert.deepEqual(briefProblems(FULL_BRIEF), [])
  })
})

describe('verifySources', () => {
  it('checks messages, commits, files and tickets, and leaves URLs and globs unchecked', async () => {
    const result = await verifySources(
      ['msg_aaaaaa1', 'msg_bbbbbb2', 'abc1234', 'reports/a.md', 'reports/*-42', 'https://x.test', 'OP12'],
      {
        messageExists: (id) => id === 'msg_aaaaaa1',
        commitExists: async (sha) => sha === 'abc1234',
        fileExists: (p) => p === 'reports/a.md',
        ticketExists: (r) => r === 'OP12'
      }
    )
    assert.equal(result.get('msg_aaaaaa1'), 'found')
    assert.equal(result.get('msg_bbbbbb2'), 'not-found')
    assert.equal(result.get('abc1234'), 'found')
    assert.equal(result.get('reports/a.md'), 'found')
    assert.equal(result.get('reports/*-42'), 'unchecked')
    assert.equal(result.get('https://x.test'), 'unchecked')
    assert.equal(result.get('OP12'), 'found')
  })

  it('treats a checker error as unchecked rather than found', async () => {
    const result = await verifySources(['abc1234'], {
      messageExists: () => true,
      commitExists: async () => {
        throw new Error('git missing')
      },
      fileExists: () => true,
      ticketExists: () => true
    })
    assert.equal(result.get('abc1234'), 'unchecked')
  })
})

describe('formatBriefGapNote', () => {
  it('is empty when every brief is complete', () => {
    assert.equal(formatBriefGapNote([]), '')
  })

  it('lists each gap and points at the brief rules', () => {
    const note = formatBriefGapNote([{ project: 'demo-proj', id: 'DEMO-42-B1', problems: ['no summary', 'no sources'] }])
    assert.match(note, /demo-proj DEMO-42-B1: no summary; no sources/)
    assert.ok(note.includes(BRIEF_RULES_MARKER))
  })
})

describe('agent-reported blockers', () => {
  const AGENT = {
    handle: 'term_cc9c12e5',
    host: 'local',
    label: 'the-farther-shore backlog implementation',
    state: 'blocked' as const,
    message: 'PR #31 cleared the runner failure.\n\n**Blocked on the owner\u2019s TFS-PERF calibration** (see msg_b907b003f594).'
  }

  it('shows a blocked agent without a brief as missing, with its own message verbatim', () => {
    const view = buildBlockerView({
      id: `agent-${AGENT.handle}`,
      kind: 'agent',
      agent: AGENT,
      ledgerEvents: [],
      messages: new Map([[MESSAGE.id, MESSAGE]])
    })
    assert.equal(view.kind, 'agent')
    assert.equal(view.briefStatus, 'missing')
    assert.deepEqual(view.options, [])
    assert.equal(view.agent?.message, AGENT.message)
    assert.deepEqual(view.sourceMessages.map((m) => m.id), ['msg_b907b003f594'])
  })

  it('uses a brief linked to the agent by terminal handle', () => {
    const draft = { ...(FULL_BRIEF as any), id: 'TFS-PERF', terminal: AGENT.handle } as DecisionDraft
    const view = buildBlockerView({ id: 'TFS-PERF', kind: 'agent', agent: AGENT, draft, ledgerEvents: [], messages: new Map() })
    assert.equal(view.id, 'TFS-PERF')
    assert.equal(view.briefStatus, 'complete')
    assert.equal(view.summary, (FULL_BRIEF as any).summary)
    assert.equal(view.agent?.handle, AGENT.handle)
  })

  it('lists blocked agents that no brief names, and skips linked or waiting ones', () => {
    const gaps = agentBlockerGaps(
      [
        AGENT,
        { ...AGENT, handle: 'term_linked', label: 'linked' },
        { ...AGENT, handle: 'term_wait', state: 'waiting' as const }
      ],
      [{ ...(FULL_BRIEF as any), terminal: 'term_linked' } as DecisionDraft]
    )
    assert.equal(gaps.length, 1)
    assert.equal(gaps[0].id, 'term_cc9c12e5')
    assert.match(gaps[0].problems.join(' '), /reports it is blocked/)
    assert.match(gaps[0].problems.join(' '), /"terminal"/)
  })

  it('tells the supervisor to link agent briefs by terminal handle', () => {
    assert.match(briefInstructions('/x'), /"terminal"/)
  })
})

describe('blockedAgentRefs', () => {
  it('finds blocked agents by state or their own message, excluding the supervisor', async () => {
    const { blockedAgentRefs } = await import('./supervisor-state')
    const terminals = [
      { tabId: 't1', leafId: 'l1', handle: 'term_a' },
      { tabId: 't2', leafId: 'l2', handle: 'term_b' },
      { tabId: 't3', leafId: 'l3', handle: 'term_sup' },
      { tabId: 't4', leafId: 'l4', handle: 'term_c' }
    ]
    const agents = [
      { paneKey: 't1:l1', title: 'worker A', state: 'done', lastAssistantMessage: 'Blocked on the owner’s calibration.' },
      { paneKey: 't2:l2', title: 'worker B', state: 'working', lastAssistantMessage: 'Running tests.' },
      { paneKey: 't3:l3', title: 'Orca backlog supervisor', state: 'done', lastAssistantMessage: 'Blocked on Jody for B1.' },
      { paneKey: 't4:l4', title: 'worker C', state: 'blocked', lastAssistantMessage: 'Need input.' }
    ]
    const refs = blockedAgentRefs(agents, terminals, 'term_sup')
    assert.deepEqual(refs.map((r) => r.handle), ['term_a', 'term_c'])
    assert.equal(refs[0].message, 'Blocked on the owner’s calibration.')
  })
})

describe('separateDecisionCount', () => {
  it('does not count a brief written for an active blocker as a separate decision', async () => {
    const { separateDecisionCount } = await import('./blocker-brief')
    const briefings = [
      { activeBlockers: ['TFS-PERF'], pendingDrafts: [{ id: 'TFS-PERF' }, { id: 'TFS-Q9' }] },
      { activeBlockers: [], pendingDrafts: [{ id: 'A-1' }] },
      { activeBlockers: ['B-1'], pendingDrafts: [] }
    ]
    assert.equal(separateDecisionCount(briefings), 2)
  })
})
