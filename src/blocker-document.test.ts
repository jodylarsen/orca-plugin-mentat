import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  OPTION_ACTIONS,
  buildBlockerDocument,
  issuedActions,
  latestBlockDetail,
  projectRepoDir,
  recommendedOptionIndex,
  restrictionMatch,
  unknownScope,
  type BlockerDocumentInput
} from './blocker-document'
import { mapCommitLines } from './git-commits'
import type { LedgerEvent, MindMapNode, ProjectBriefingStatus } from './protocol'

const INCIDENT_DETAIL =
  'Owner 72b1c385 reports both records imported, no apply. Distinct post-import targeted plan found live TTL 3600 vs ' +
  'configured 300 forces replacement. Prior explicit import instruction does not authorize DNS edits. Owner already ' +
  'asked, do not duplicate. Evaluate only why TTL parity was missed and propose preflight for next briefing. ' +
  'Read-only evidence, no live operations. Independent Mnemobase continues.'
const PADDED_DETAIL = `${INCIDENT_DETAIL} ${'Padding sentence to prove nothing is cut. '.repeat(12)}`.trim()
const AGENT_MESSAGE = '/ / ai-sys-admin-01 · DNS hold · #334 green at awaits review. #337 merged externally'

function brief(project: string, activeBlockers: string[], pendingDrafts: ProjectBriefingStatus['pendingDrafts'] = []): ProjectBriefingStatus {
  return {
    project,
    hasPlan: true,
    cooldownUntil: 0,
    eligible: true,
    pendingDrafts,
    unreportedAudits: [],
    activeBlockers,
    recentEvents: []
  }
}

function node(partial: Partial<MindMapNode> & Pick<MindMapNode, 'id' | 'kind' | 'label'>): MindMapNode {
  return { parentId: null, subtitle: '', state: 'idle', host: 'local', childrenIds: [], ...partial }
}

function block(project: string, id: string, detail: string, at: number): LedgerEvent {
  return { kind: 'block', project, ids: [id], detail, at }
}

function incidentInput(overrides: Partial<BlockerDocumentInput> = {}): BlockerDocumentInput {
  const project = 'lucentworks-infra'
  const nodes: Record<string, MindMapNode> = {
    p1: node({ id: 'p1', kind: 'project', label: 'lucentworks-infra', childrenIds: ['a1'], worktreePath: '/repos/lwi' }),
    a1: node({
      id: 'a1',
      kind: 'agent',
      label: AGENT_MESSAGE,
      lastMessage: AGENT_MESSAGE,
      state: 'waiting',
      terminalHandle: 'term_a1'
    })
  }
  return {
    project,
    brief: brief(project, ['LWI-337-kvm', 'LWI-337-ttl']),
    ledgerEvents: [
      block(project, 'LWI-337-ttl', 'Old superseded detail', 1),
      block(project, 'LWI-337-kvm', 'Approve KVM access for the console so the clock can be fixed.', 2),
      block(project, 'LWI-337-ttl', PADDED_DETAIL, 3)
    ],
    snapshot: {
      nodes,
      messages: [{ id: 'm1', from: 'term_a1', to: 'term_sup', type: 'handoff', subject: AGENT_MESSAGE, body: AGENT_MESSAGE, at: 1 }]
    },
    planLines: [`| LWI-337 | DNS | ${AGENT_MESSAGE} at before in hold |`],
    opIndex: {},
    openprojectUrl: '',
    lookupCommits: async () => ({}),
    ...overrides
  }
}

describe('blocker document', () => {
  it('keeps the LWI-337-ttl incident scope verbatim and never builds options from unrelated text', async () => {
    // Arrange
    const input = incidentInput()
    assert.ok(PADDED_DETAIL.length > 600)

    // Act
    const doc = await buildBlockerDocument(input)

    // Assert
    const ttl = doc.blockers.find((b) => b.id === 'LWI-337-ttl')
    assert.ok(ttl)
    assert.equal(ttl.id, 'LWI-337-ttl')
    assert.equal(ttl.scope, PADDED_DETAIL)
    assert.ok(ttl.options.length > 0)
    for (const opt of ttl.options) {
      assert.ok(opt.key, 'option has a key')
      assert.ok(OPTION_ACTIONS.includes(opt.action), `action ${opt.action} is allowed`)
      for (const banned of ['#334', 'ai-sys-admin-01', '…', '...']) {
        assert.ok(!opt.label.includes(banned), `label "${opt.label}" contains ${banned}`)
      }
    }
    for (const banned of ['#334', 'ai-sys-admin-01', '…', '...']) {
      assert.ok(!ttl.recommendation.includes(banned), `recommendation contains ${banned}`)
    }
    assert.doesNotMatch(ttl.recommendation, /^\s*(?:approve|yes|proceed)\b/i)
    assert.match(ttl.recommendation, /restricts action/)
    assert.equal(ttl.options[0].action, 'hold')
    const proceed = ttl.options.find((o) => o.action === 'proceed')
    assert.ok(proceed?.label.includes(`"${PADDED_DETAIL}"`), 'proceed label quotes the whole request verbatim')
    assert.ok(!ttl.businessTitle.includes('334'))
  })

  it('gives every blocker its own scope and labels quoting only its own request', async () => {
    const doc = await buildBlockerDocument(incidentInput())

    const kvm = doc.blockers.find((b) => b.id === 'LWI-337-kvm')
    assert.ok(kvm)
    assert.equal(kvm.scope, 'Approve KVM access for the console so the clock can be fixed.')
    assert.ok(kvm.options.every((o) => o.label.includes('LWI-337-kvm')))
    const grant = kvm.options.find((o) => o.action === 'proceed')
    assert.equal(
      grant?.label,
      'Grant the permission, access or sign-off that LWI-337-kvm asks for, and resume it: ' +
        '"Approve KVM access for the console so the clock can be fixed."'
    )
    assert.ok(kvm.options.every((o) => !o.label.includes('LWI-337-ttl') && !o.label.includes('TTL')))
  })

  it('carries the full question as scope and keyed proceed options for decision drafts', async () => {
    const question = `Should the cluster adopt the new backup schedule? ${'Long context. '.repeat(40)}`
    const input = incidentInput({
      brief: brief('lucentworks-infra', [], [
        { id: 'D7', tasks: ['T1'], evidence: 'ev', question, options: ['Adopt now', 'Wait a week'], recommendation: 'Adopt now', impact: 'low', parallel: 'yes' }
      ])
    })

    const doc = await buildBlockerDocument(input)

    const d7 = doc.decisions[0]
    assert.equal(d7.id, 'D7')
    assert.equal(d7.scope, question)
    assert.deepEqual(d7.options.map((o) => [o.key, o.action, o.label]), [
      ['option-1', 'proceed', 'Adopt now'],
      ['option-2', 'proceed', 'Wait a week']
    ])
    assert.equal(d7.options[0].confidence, 'Recommended')
    assert.deepEqual([...(issuedActions(doc).get('D7') ?? [])], ['proceed'])
  })

  it('puts hold first and never recommends proceeding for common restrictive wording', async () => {
    const details: Record<string, string> = {
      R1: 'Deploy the DNS change. Dry-run only; owner sign-off pending for live.',
      R2: 'Approve the credential rotation. Never apply to production without a second key.',
      R3: 'Approve access for the release. Plan only, nothing is approved for apply yet.',
      R4: 'G0 NO-GO: Omni decommission plan; approve deploy of the new cluster when ready.',
      R5: 'Rotate the key without approval from the security owner.'
    }
    const ids = Object.keys(details)
    const input = incidentInput({
      brief: brief('lucentworks-infra', ids),
      ledgerEvents: ids.map((id, i) => block('lucentworks-infra', id, details[id], i))
    })

    const doc = await buildBlockerDocument(input)

    for (const card of doc.blockers) {
      assert.equal(card.scope, details[card.id])
      assert.equal(card.options[0].action, 'hold', card.id)
      assert.match(card.recommendation, /restricts action/, card.id)
    }
  })

  it('puts hold first for restrictive wording with curly quotes, odd spaces and approval phrasings', async () => {
    const details: Record<string, string> = {
      Q1: 'Don’t rotate the key yet.',
      Q2: 'Do not apply the DNS change.',
      Q3: 'Cutover is NO GO for now.',
      Q4: 'The rotation is not yet approved.',
      Q5: 'Rotation awaiting approval from the owner.',
      Q6: 'This requires sign-off from security.',
      Q7: 'Rotate the key. Approval: pending.',
      Q8: 'Rotate the key, sign off pending.',
      Q9: 'Rotate the key; plan-only.',
      Q10: 'Rotate the key, pending sign off.',
      Q11: 'Rotate the key, awaiting signoff.',
      Q12: 'You may not rotate the key.',
      Q13: 'Rotate it. Never touch production.'
    }
    const ids = Object.keys(details)
    const input = incidentInput({
      brief: brief('lucentworks-infra', ids),
      ledgerEvents: ids.map((id, i) => block('lucentworks-infra', id, details[id], i))
    })

    const doc = await buildBlockerDocument(input)

    for (const card of doc.blockers) {
      assert.equal(card.options[0].action, 'hold', `${card.id}: ${details[card.id]}`)
      assert.match(card.recommendation, /restricts action/, card.id)
    }
  })

  it("puts hold first when the item's tracker or plan description restricts action", async () => {
    const input = incidentInput({
      brief: brief('lucentworks-infra', ['LWI-9']),
      ledgerEvents: [block('lucentworks-infra', 'LWI-9', 'Rotate the DNS signing key.', 1)],
      planLines: ['| LWI-9 requires owner sign-off; plan-only until the review |']
    })

    const doc = await buildBlockerDocument(input)

    assert.equal(doc.blockers[0].options[0].action, 'hold')
    assert.match(doc.blockers[0].recommendation, /restricts action/)
  })

  it('marks no decision option Recommended when the evidence restricts action', async () => {
    const draft = {
      id: 'D9', tasks: [], evidence: 'Owner: NO-GO until sign-off; dry-run only.', question: 'Which route for the cutover?',
      options: ['Route A', 'Route B'], recommendation: 'Route A', impact: '', parallel: ''
    }
    const doc = await buildBlockerDocument(incidentInput({ brief: brief('lucentworks-infra', [], [draft]) }))

    assert.deepEqual(doc.decisions[0].options.filter((o) => o.confidence === 'Recommended'), [])
  })

  it('checks restrictive wording on a 100 KB adversarial text quickly', () => {
    const inputs = [
      'not '.repeat(25_000),
      `${'sign '.repeat(20_000)}x`,
      `${'awaiting '.repeat(11_000)}x`,
      `${'pending  '.repeat(11_000)}x`,
      `${'a'.repeat(100_000)}`,
      `${'requires   '.repeat(9_000)}x`
    ]
    for (const text of inputs) {
      const started = performance.now()
      restrictionMatch(text)
      const elapsed = performance.now() - started
      assert.ok(elapsed < 100, `${text.slice(0, 12)}… took ${elapsed.toFixed(1)} ms`)
    }
    assert.equal(restrictionMatch('Proceed with the rotation.'), null)
    assert.equal(restrictionMatch('Don’t'), "don't")
  })

  it('gives an item with no ledger detail or tracker row a fixed scope that keeps it on hold', async () => {
    const input = incidentInput({ brief: brief('lucentworks-infra', ['OP12']), ledgerEvents: [] })

    const doc = await buildBlockerDocument(input)

    const card = doc.blockers[0]
    assert.equal(card.scope, unknownScope('OP12'))
    assert.equal(card.options[0].action, 'hold')
  })

  it('marks at most one decision option Recommended, and none when the question restricts action', async () => {
    const draft = (id: string, question: string, options: string[], recommendation: string) => ({
      id, tasks: [], evidence: '', question, options, recommendation, impact: '', parallel: ''
    })
    const input = incidentInput({
      brief: brief('lucentworks-infra', [], [
        draft('D1', 'Should we migrate?', ['Proceed now', 'Do nothing'], 'No'),
        draft('D2', 'Should we migrate?', ['Adopt now', 'Wait a week'], 'Adopt now, because the window is open.'),
        draft('D3', 'Do not apply yet: should we schedule the migration?', ['Adopt now', 'Wait a week'], 'Adopt now'),
        draft('D4', '', ['Adopt now'], 'Adopt now')
      ])
    })

    const doc = await buildBlockerDocument(input)

    const recommended = (id: string) => doc.decisions.find((d) => d.id === id)!.options.filter((o) => o.confidence === 'Recommended').map((o) => o.label)
    assert.deepEqual(recommended('D1'), [])
    assert.deepEqual(recommended('D2'), ['Adopt now'])
    assert.deepEqual(recommended('D3'), [])
    assert.equal(doc.decisions.find((d) => d.id === 'D4')!.scope, unknownScope('D4'))
    assert.equal(recommendedOptionIndex(['Option A', 'Option AB'], 'Option A'), 0)
  })

  it('does not throw for regex-special ids', async () => {
    const input = incidentInput({
      brief: brief('lucentworks-infra', ['A-(b', 'X-[1']),
      planLines: ['A ( b X [ 1 unrelated'],
      opIndex: { 'A-(b': ['lucentworks-infra', 'Paren ticket', 'On hold'], 'X-[1': ['lucentworks-infra', 'Bracket', 'Blocked'] }
    })

    const doc = await buildBlockerDocument(input)

    assert.deepEqual(doc.blockers.map((b) => b.id), ['A-(b', 'X-[1'])
    assert.ok(doc.blockers.every((b) => b.scope.length > 0))
  })

  it('tolerates non-array index rows and a failing commit lookup', async () => {
    const input = incidentInput({
      opIndex: { '12': { not: 'an array' } as unknown as unknown[], '13': ['lucentworks-infra', 'Real', 'In progress'] },
      ledgerEvents: [block('lucentworks-infra', 'LWI-337-ttl', 'See commit abc1234f for details', 1)],
      lookupCommits: async () => {
        throw new Error('git missing')
      }
    })

    const doc = await buildBlockerDocument(input)

    assert.equal(doc.roadmap.inFlight.some((r) => r.id === 'OP13'), true)
    assert.match(doc.taskDescriptions.abc1234f, /Short identifier/)
  })

  it('uses commit descriptions from the injected lookup', async () => {
    const seen: string[][] = []
    const input = incidentInput({
      ledgerEvents: [block('lucentworks-infra', 'LWI-337-ttl', 'Fixed in abc1234f', 1)],
      lookupCommits: async (hashes) => {
        seen.push(hashes)
        return { abc1234f: 'Git commit abc1234: fix ttl (2 days ago)' }
      }
    })

    const doc = await buildBlockerDocument(input)

    assert.deepEqual(seen, [['abc1234f']])
    assert.equal(doc.taskDescriptions.abc1234f, 'Git commit abc1234: fix ttl (2 days ago)')
  })

  it('picks the latest block event and the worktree path for the repo', () => {
    const events = incidentInput().ledgerEvents
    assert.equal(latestBlockDetail(events, 'LWI-337-ttl'), PADDED_DETAIL)
    assert.equal(projectRepoDir(incidentInput().snapshot.nodes, 'lucentworks-infra', '/home/u'), '/repos/lwi')
    assert.equal(projectRepoDir({}, 'other', '/home/u'), '/home/u/Developer/other')
  })

  it('maps batched git log lines back to the requested short hashes', () => {
    const out = mapCommitLines('abc1234ff00\tabc1234: one (1 day ago)\nnot a line\n', ['abc1234', 'def5678'])
    assert.deepEqual(out, { abc1234: 'Git commit abc1234: one (1 day ago)' })
  })
})
