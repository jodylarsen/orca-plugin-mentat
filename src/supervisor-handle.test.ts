import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { followSession, identityOf, resolveSessionHandle, type StoredSupervisorIdentity } from './supervisor-handle'

const term = (handle: string, over: Record<string, unknown> = {}) => ({ handle, tabId: 't1', leafId: 'l1', worktreePath: '/w/sup', title: 'sup', connected: true, writable: true, ...over })
const agent = (handle: string, id = 'sess-1') => ({ orcaSessionId: id, terminalHandle: handle })
const KEPT = identityOf('term_old', [agent('term_old')], [term('term_old')])

describe('resolveSessionHandle', () => {
  it('keeps what is seen', () => assert.deepEqual(KEPT, { handle: 'term_old', sessionId: 'sess-1', paneKey: 't1:l1', worktreePath: '/w/sup', title: 'sup' }))
  it('a live handle is taken as it is', () => assert.deepEqual(resolveSessionHandle(KEPT, [], [term('term_old')]), { kind: 'live', handle: 'term_old' }))
  it('a restart with one match follows the session ID', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('term_new')], [term('term_new', { tabId: 'x' })]), { kind: 'moved', handle: 'term_new', by: 'session' }))
  it('follows the pane when the agent row is missing', () => assert.deepEqual(resolveSessionHandle(KEPT, [], [term('term_new')]), { kind: 'moved', handle: 'term_new', by: 'pane' }))
  it('follows worktree and title when no session was recorded', () =>
    assert.deepEqual(resolveSessionHandle({ handle: 'term_old', worktreePath: '/w/sup', title: 'sup' }, [], [term('term_new', { tabId: 'x' })]), { kind: 'moved', handle: 'term_new', by: 'worktree-title' }))
  it('two matches are not chosen between', () =>
    assert.deepEqual(resolveSessionHandle({ handle: 'term_old', worktreePath: '/w/sup', title: 'sup' }, [], [term('a', { tabId: 'x' }), term('b', { tabId: 'y' })]), { kind: 'ambiguous', candidates: 2 }))
  it('a disconnected terminal that a mark identifies is unavailable, not replaced', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('n')], [term('n', { connected: false })]), { kind: 'unavailable', handle: 'n' }))
  it('none is gone', () => assert.deepEqual(resolveSessionHandle(KEPT, [], []), { kind: 'gone' }))
  it('an ambiguous stronger step is not overridden by a weaker unique one', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('a'), agent('b')], [term('a', { tabId: 'x' }), term('b', { tabId: 'y' }), term('c')]), { kind: 'ambiguous', candidates: 2 }))
  it('a terminal with another role is never a candidate', () => assert.deepEqual(resolveSessionHandle(KEPT, [], [term('q')], new Set(['q'])), { kind: 'gone' }))
  it('a lookalike of another session is no candidate of the title step', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('w', 'other')], [term('w', { tabId: 'x' })]), { kind: 'gone' }))
})

describe('a handle that now belongs to another session', () => {
  it('is not the recorded one: the recorded session is followed by its ID', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('term_old', 'B'), agent('term_new')], [term('term_old', { tabId: 'q' }), term('term_new', { tabId: 'x' })]), { kind: 'moved', handle: 'term_new', by: 'session' }))
})

describe('exact marks outrank a recycled handle', () => {
  it('a handle with no agent row loses to the recorded session listed elsewhere', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('t2')], [term('term_old', { tabId: 'q' }), term('t2', { tabId: 'x' })]), { kind: 'moved', handle: 't2', by: 'session' }))
  it('a new agent in the recorded pane, the recorded session listed nowhere, is the same terminal', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('term_old', 'B')], [term('term_old')]), { kind: 'live', handle: 'term_old' }))
  it('an identified supervisor that cannot be sent to is named, whatever else the handle now is', () => {
    const followed = followSession('term_old', { read: () => ({ target: 'term_old', identity: KEPT }), write: () => {} }, [agent('t2'), agent('term_old', 'B')], [term('t2', { tabId: 'x', writable: false }), term('term_old', { tabId: 'q' })])
    assert.deepEqual([followed.handle, followed.identified], ['', 't2'])
  })
})

describe('what a lookalike cannot do', () => {
  it('a terminal with no agent row is not the session by worktree and title once a session is recorded', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [], [term('shell', { tabId: 'x' })]), { kind: 'gone' }))
  it('the recorded session on a terminal with another role withholds sending', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [agent('t2')], [term('t2', { tabId: 'x' }), term('w', { tabId: 'y' })], new Set(['t2'])), { kind: 'unavailable', handle: 't2', reserved: true }))
  it('with a cut list only the last confirmed handle counts', () => {
    const store = { read: () => ({ target: 'term_old', identity: KEPT }), write: () => assert.fail('no write') }
    assert.equal(followSession('term_old', store, [agent('n')], [term('n', { tabId: 'x' })], new Set(), false).handle, '')
    assert.equal(followSession('term_old', store, [agent('term_old')], [term('term_old')], new Set(), false).handle, 'term_old')
  })
  it('the last confirmed handle beats the picked one when that was given to another terminal', () => {
    const store = { read: () => ({ target: 't1', identity: { ...KEPT, handle: 't2', paneKey: 'p:2' } }), write: () => {} }
    assert.equal(followSession('t1', store, [], [term('t1', { tabId: 'q' }), term('t2', { tabId: 'p', leafId: '2' })]).handle, 't2')
  })
})

describe('what the review of round 5 found', () => {
  const memory = () => {
    const box: { value?: StoredSupervisorIdentity } = {}
    return { box, store: { read: () => box.value, write: (v: StoredSupervisorIdentity) => { box.value = v } } }
  }
  it('a worktree and title match is used but never stored', () => {
    const { box, store } = memory()
    followSession('t1', store, [], [term('t1')])
    const before = JSON.stringify(box.value)
    assert.equal(box.value?.identity.sessionId, undefined)
    assert.equal(followSession('t1', store, [agent('w', 'B')], [term('w', { tabId: 'x' })]).handle, 'w')
    assert.equal(followSession('t1', store, [], [term('w', { tabId: 'x' })]).handle, 'w')
    assert.equal(JSON.stringify(box.value), before)
  })
  it('an unconfirmed handle in another pane is not the recorded session', () =>
    assert.deepEqual(resolveSessionHandle(KEPT, [], [term('term_old', { tabId: 'q' }), term('t2')]), { kind: 'moved', handle: 't2', by: 'pane' }))
  it('a record that cannot be read withholds sending', () => {
    const followed = followSession('t1', { read: () => { throw new Error('damaged') }, write: () => assert.fail('no write') }, [agent('t1', 'B')], [term('t1')])
    assert.match(followed.why ?? '', /cannot be read.*damaged/)
    assert.equal(followed.handle, '')
  })
  it('a role conflict is named as one', () =>
    assert.match(followSession('t2', { read: () => ({ target: 't2', identity: { handle: 't2', sessionId: 'sess-1' } }), write: () => {} }, [agent('t2')], [term('t2')], new Set(['t2'])).why ?? '', /another role/))
  it('the recorded session stays while it is among several agent rows of the terminal', () => {
    const { box, store } = memory()
    box.value = { target: 't1', identity: { ...KEPT, handle: 't1' } }
    followSession('t1', store, [agent('t1', 'B'), agent('t1')], [term('t1')])
    assert.equal(box.value.identity.sessionId, 'sess-1')
  })
})

describe('followSession', () => {
  const memory = () => {
    const box: { value?: StoredSupervisorIdentity; writes: number } = { writes: 0 }
    return { box, store: { read: () => box.value, write: (v: StoredSupervisorIdentity) => { box.value = v; box.writes++ } } }
  }
  it('keeps the session ID through a pass that lacks its agent row, and survives the target being re-picked', () => {
    const { box, store } = memory()
    followSession('t1', store, [agent('t1')], [term('t1')])
    followSession('t1', store, [], [term('t1')])
    assert.equal(box.value?.identity.sessionId, 'sess-1')
    assert.equal(followSession('t1', store, [agent('t2')], [term('t2', { tabId: 'x' })]).handle, 't2')
    followSession('t2', store, [agent('t2')], [term('t2', { tabId: 'x' })])
    assert.equal(box.value?.target, 't2')
    assert.equal(followSession('t2', store, [agent('t3')], [term('t3', { tabId: 'z' })]).handle, 't3')
  })
  it('does not store a match made by worktree and title alone', () => {
    const { box, store } = memory()
    followSession('t1', store, [agent('t1')], [term('t1')])
    const w = box.writes
    assert.equal(followSession('t1', store, [agent('w', 'other')], [term('w', { tabId: 'x' })]).handle, '')
    assert.equal(followSession('t1', store, [], [term('w', { tabId: 'x' }), ]).handle, '')
    assert.equal(box.writes, w)
  })
  it('says why there is none', () => {
    const { store } = memory()
    assert.match(followSession('t1', store, [], []).why ?? '', /not listed any more/)
    assert.match(followSession('t1', store, [], [term('t1', { connected: false })]).why ?? '', /not connected and writable/)
  })
  it('keeps the session ID through a restart that lacks the agent row, and finds the session by it later', () => {
    const { box, store } = memory()
    followSession('t1', store, [agent('t1')], [term('t1')])
    assert.equal(followSession('t1', store, [], [term('t2')]).handle, 't2')
    assert.equal(box.value?.identity.sessionId, 'sess-1')
    assert.equal(followSession('t1', store, [agent('t3')], [term('t3', { tabId: 'z', title: 'x' })]).handle, 't3')
  })
  it('does not take a handle given to another session', () => {
    const { store } = memory()
    followSession('t1', store, [agent('t1')], [term('t1')])
    assert.equal(followSession('t1', store, [agent('t1', 'B'), agent('t9')], [term('t1', { tabId: 'q' }), term('t9', { tabId: 'z' })]).handle, 't9')
  })
})
