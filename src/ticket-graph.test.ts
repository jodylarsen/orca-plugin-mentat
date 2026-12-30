import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { MAX_ACCEPTANCE, MAX_TICKETS, MAX_TITLE_CHARS, checkTickets, type TicketCheck } from './ticket-graph'

const ticket = (key: string, blockedBy: string[] = [], more: Record<string, unknown> = {}) => ({ key, title: `Title of ${key}`, whatToBuild: 'A thing that works', acceptance: ['npm test passes'], blockedBy, ...more })
const problemsOf = (check: TicketCheck): string[] => (check.ok ? [] : check.problems)
const refuses = (input: unknown, what: RegExp): void => {
  const problems = problemsOf(checkTickets(input))
  assert.ok(problems.some((p) => what.test(p)), `${what} not in ${JSON.stringify(problems)}`)
}

describe('ticket graph: order', () => {
  const orderOf = (tickets: unknown[]): string[] => {
    const check = checkTickets({ tickets })
    assert.ok(check.ok, JSON.stringify(problemsOf(check)))
    return check.breakdown.tickets.map((t) => t.key)
  }

  it('puts blockers first and otherwise keeps the order given', () => {
    assert.deepEqual(orderOf([ticket('a'), ticket('b'), ticket('c')]), ['a', 'b', 'c'])
    assert.deepEqual(orderOf([ticket('ui', ['api']), ticket('docs'), ticket('api', ['db']), ticket('db')]), ['docs', 'db', 'api', 'ui'])
    assert.deepEqual(orderOf([ticket('join', ['left', 'right']), ticket('right', ['root']), ticket('left', ['root']), ticket('root')]), ['root', 'right', 'left', 'join'])
  })

  it('returns the tickets as they were given, and the parent', () => {
    const check = checkTickets({ tickets: [ticket('a')], parent: 'Export (#12)' })
    assert.ok(check.ok)
    assert.deepEqual(check.breakdown, { tickets: [ticket('a')], parent: 'Export (#12)' })
  })
})

describe('ticket graph: refusals', () => {
  it('refuses a shape that is no breakdown', () => {
    for (const input of [null, [], 'x', {}, { tickets: 'x' }, { tickets: [] }]) assert.equal(checkTickets(input).ok, false, JSON.stringify(input))
    refuses({ tickets: ['x'] }, /ticket 1 must be an object/)
    refuses({ tickets: [ticket('a')], extra: 1 }, /no field "extra"/)
    refuses({ tickets: [ticket('a', [], { labels: [] })] }, /no field "labels"/)
  })

  it('refuses a missing, badly formed or repeated key', () => {
    refuses({ tickets: [ticket('a'), ticket('a')] }, /key "a" is used by more than one ticket/)
    refuses({ tickets: [ticket('')] }, /ticket 1: key/)
    refuses({ tickets: [ticket('../x')] }, /ticket 1: key/)
  })

  it('refuses an unknown blocker, a ticket that blocks itself and a repeated blocker', () => {
    refuses({ tickets: [ticket('a', ['zzz'])] }, /a: blockedBy names "zzz", which is no ticket/)
    refuses({ tickets: [ticket('a', ['a'])] }, /a: a ticket cannot block itself/)
    refuses({ tickets: [ticket('a'), ticket('b', ['a', 'a'])] }, /b: blockedBy names "a" twice/)
  })

  it('names the tickets of a cycle, and not one that only waits for it', () => {
    const problems = problemsOf(checkTickets({ tickets: [ticket('after', ['a']), ticket('a', ['b']), ticket('b', ['c']), ticket('c', ['a'])] }))
    assert.deepEqual(problems, ['the tickets block each other in a circle: a is blocked by b, b is blocked by c, c is blocked by a'])
  })

  it('refuses an empty title or text and a ticket without a criterion', () => {
    refuses({ tickets: [ticket('a', [], { title: '  ' })] }, /a: title is required/)
    refuses({ tickets: [ticket('a', [], { whatToBuild: '' })] }, /a: whatToBuild is required/)
    refuses({ tickets: [ticket('a', [], { acceptance: [] })] }, /a: at least one acceptance criterion/)
    refuses({ tickets: [ticket('a', [], { acceptance: ['ok', ' '] })] }, /a: acceptance criterion 2 is required/)
    refuses({ tickets: [{ key: 'a', title: 't', whatToBuild: 'w', acceptance: ['x'] }] }, /a: blockedBy must be a list/)
  })

  it('refuses a title or criterion of several lines, and control characters', () => {
    refuses({ tickets: [ticket('a', [], { title: 'x\ny' })] }, /a: title must be one line/)
    refuses({ tickets: [ticket('a', [], { acceptance: ['x\n- [x] y'] })] }, /criterion 1 must be one line/)
    refuses({ tickets: [ticket('a', [], { whatToBuild: 'x\u001b[2J' })] }, /a: whatToBuild has control characters/)
    refuses({ tickets: [ticket('a')], parent: 'x\ny' }, /parent must be one line/)
  })

  it('holds the size limits at their edge', () => {
    const many = (n: number) => ({ tickets: Array.from({ length: n }, (_, i) => ticket(`t${i}`)) })
    assert.equal(checkTickets(many(MAX_TICKETS)).ok, true)
    refuses(many(MAX_TICKETS + 1), /at most/)
    assert.equal(checkTickets({ tickets: [ticket('a', [], { title: 'x'.repeat(MAX_TITLE_CHARS) })] }).ok, true)
    refuses({ tickets: [ticket('a', [], { title: 'x'.repeat(MAX_TITLE_CHARS + 1) })] }, /title is longer than/)
    refuses({ tickets: [ticket('a', [], { acceptance: Array(MAX_ACCEPTANCE + 1).fill('x') })] }, /at most .* acceptance criteria/)
  })

  it('reports every problem at once', () => {
    assert.equal(problemsOf(checkTickets({ tickets: [ticket('a', ['x'], { title: '' }), ticket('b', [], { acceptance: [] })] })).length, 3)
  })
})
