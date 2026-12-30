import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { identityOf, resolveSessionHandle } from './supervisor-handle'

const term = (handle: string, over: Record<string, unknown> = {}) => ({ handle, tabId: 't1', leafId: 'l1', worktreePath: '/w/sup', title: 'sup', connected: true, writable: true, ...over })
const agent = (handle: string, id = 'sess-1') => ({ orcaSessionId: id, terminalHandle: handle })
const KEPT = identityOf('term_old', [agent('term_old')], [term('term_old')])

describe('resolveSessionHandle', () => {
  it('keeps what is seen', () => assert.deepEqual(KEPT, { handle: 'term_old', sessionId: 'sess-1', paneKey: 't1:l1', worktreePath: '/w/sup', title: 'sup' }))
  it('a live handle is taken as it is', () => assert.deepEqual(resolveSessionHandle(KEPT, [], [term('term_old')]), { kind: 'live', handle: 'term_old' }))
  it('a restart with one match follows the session ID', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('term_new')], [term('term_new', { tabId: 'x' })]), { kind: 'moved', handle: 'term_new', by: 'session' }))
  it('follows the pane when the agent row is missing', () => assert.deepEqual(resolveSessionHandle(KEPT, [], [term('term_new')]), { kind: 'moved', handle: 'term_new', by: 'pane' }))
  it('follows worktree and title when only they remain', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [], [term('term_new', { tabId: 'x' })]), { kind: 'moved', handle: 'term_new', by: 'worktree-title' }))
  it('two matches are not chosen between', () =>
    assert.deepEqual(resolveSessionHandle({ handle: 'term_old', worktreePath: '/w/sup', title: 'sup' }, [], [term('a', { tabId: 'x' }), term('b', { tabId: 'y' })]), { kind: 'ambiguous', candidates: 2 }))
  it('a disconnected terminal is no match', () => assert.deepEqual(resolveSessionHandle(KEPT, [agent('n')], [term('n', { connected: false })]), { kind: 'gone' }))
  it('none is gone', () => assert.deepEqual(resolveSessionHandle(KEPT, [], []), { kind: 'gone' }))
})
