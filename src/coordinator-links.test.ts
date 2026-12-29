import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { coordinatorLinks, isPausedWithCoordinator, LIST_EXTRA_PAGES, readPages, withProjects } from './coordinator-links'

describe('whose workers there are', () => {
  it('is read from the newest row of each terminal, and leaves the supervisor out', () => {
    const workers = [
      { terminal: 'w1', coordinatedFrom: 'c2' },
      { terminal: 'w1', coordinatedFrom: 'c1' },
      { agentTerminalHandle: 'w2', projection: { parent: 'c1' } },
      { resource: { terminalHandle: 'w3' }, runId: 'r1' },
      { terminal: 'w4', coordinatedFrom: 'sup' },
      { terminal: 'w5', coordinatedFrom: 'w5' },
      { terminal: 'w6' },
      null
    ]
    assert.deepEqual([...coordinatorLinks([{ id: 'r1', coordinator_handle: 'c3' }, null], workers, new Set(['sup']))], [['w1', 'c2'], ['w2', 'c1'], ['w3', 'c3']])
  })

  it('pauses through any number of coordinators, and ends when they go round', () => {
    const links = withProjects(new Map([['a', 'b'], ['b', 'c'], ['c', 'a'], ['x', 'y']]), (h) => (h === 'c' ? ['example'] : []))
    const paused = (handle: string, what: string) => isPausedWithCoordinator(handle, links, (c) => c.handle === what || c.projects.includes(what))
    assert.deepEqual([paused('a', 'c'), paused('a', 'example'), paused('a', 'y'), paused('x', 'c'), paused('n', 'c')], [true, true, false, false, false])
  })
})

describe('the pages of a list', () => {
  const pages = (count: number, over: (page: number) => unknown = () => undefined) => async (args: string[]) => {
    const page = Number(args[args.indexOf('--cursor') + 1]) || 0
    return over(page) ?? { rows: [page], ...(page + 1 < count ? { page: { nextCursor: String(page + 1) } } : {}) }
  }

  it('are read up to a limit, which is said', async () => {
    assert.deepEqual(await readPages(pages(3), ['list'], 'rows'), { rows: [0, 1, 2], failed: false, hasMore: false })
    const many = await readPages(pages(99), ['list'], 'rows')
    assert.deepEqual([many.rows.length, many.hasMore, many.failed], [LIST_EXTRA_PAGES + 1, true, false])
  })

  it('are failed when one of them could not be read, with the rows of the others', async () => {
    assert.deepEqual(await readPages(pages(3, (p) => (p === 1 ? {} : undefined)), ['list'], 'rows'), { rows: [0], failed: true, hasMore: false })
    assert.equal((await readPages(async () => null, ['list'], 'rows')).failed, true)
  })
})
