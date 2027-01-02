/** Which finished sessions the driver closes, and which it keeps open and why (items E and F). */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { judgeClose, type CloseCandidate } from './driver-close-finished'
import type { SessionFacts } from './driver-types'
import { MIN, NOW, facts, git, holds, identity, role, session } from './session-driver-fixtures'

const SETTINGS = { idleMinutes: 10, closeHandStarted: false }

/** A session that should close: idle 30 minutes, done, no work, nothing unsent, a clean pushed tree, launched by an agent. */
function candidate(over: Partial<CloseCandidate> = {}, factsOver: Partial<SessionFacts> = {}): CloseCandidate {
  return {
    identity: { ...identity, handle: 'term_a' },
    facts: facts({ session: session(), git: git({ branch: 'x', mainCheckout: false, aheadOfBase: 0, mergedIntoBase: true, upstream: 'origin/x', ahead: 0 }), ...factsOver }),
    rule: 'no-work',
    provenance: 'agent',
    observed: false,
    stashes: 0,
    coordinator: false,
    ...over
  }
}
const verdict = (c: CloseCandidate, settings = SETTINGS) => judgeClose(c, settings, NOW)

describe('judgeClose', () => {
  it('closes an idle, clean agent-launched session with no work item', () => {
    assert.deepEqual(verdict(candidate()), { close: true, reason: 'no-work' })
  })
  it('closes a session in no repository (no tree to check)', () => {
    assert.equal(verdict(candidate({}, { git: null, noRepository: true })).close, true)
  })
  it('closes a duplicate that another session of the worktree carries', () => {
    assert.deepEqual(verdict(candidate({ shadowedBy: 'the carrier' })), { close: true, reason: 'duplicate' })
  })

  const kept: Array<[string, CloseCandidate, string]> = [
    ['work is still due', candidate({ rule: 'commit' as never }), 'has-work'],
    ['observe mode or a project the driver does not act in', candidate({ observed: true }), 'observed'],
    ['Orca says working', candidate({}, { session: session({ status: 'working', rawState: 'working' }) }), 'not-done'],
    ['Orca says waiting', candidate({}, { session: session({ status: 'waiting', rawState: 'waiting' }) }), 'not-done'],
    ['idle shorter than driverIdleMinutes', candidate({}, { session: session({ statusSince: NOW - 5 * MIN }) }), 'idle-time'],
    ['unsent typed text', candidate({}, { session: session({ ownerDraft: true }) }), 'draft'],
    ['parked on a prompt', candidate({}, { session: session({ permissionWait: true }) }), 'prompt'],
    ['prompt not looked at', candidate({}, { session: session({ permissionWait: null }) }), 'prompt'],
    ['an open question to the owner', candidate({}, { holds: holds({ ownerQuestionOpen: true }) }), 'question'],
    ['its last message asks the owner something', candidate({}, { session: session({ lastMessage: 'Should I delete the old branch?' }) }), 'question'],
    ['its last message is cut short', candidate({}, { session: session({ messageMayBeCut: true } as never) }), 'question'],
    ['it is the supervisor', candidate({}, { role: role({ supervisor: true }) }), 'role'],
    ['its role is unknown', candidate({}, { role: role({ unknown: true }) }), 'role'],
    ['it is a coordinator', candidate({ coordinator: true }), 'coordinator'],
    ['coordinators were not read', candidate({ coordinator: null }), 'coordinator'],
    ['its project is excluded', candidate({}, { holds: holds({ projectExcluded: true }) }), 'excluded'],
    ['its project is paused', candidate({}, { holds: holds({ projectPaused: true }) }), 'paused'],
    ['its agent is paused', candidate({}, { holds: holds({ agentPaused: true }) }), 'paused'],
    ['uncommitted changes', candidate({}, { git: git({ dirty: 1, mainCheckout: true }) }), 'tree'],
    ['untracked files', candidate({}, { git: git({ untracked: 2, mainCheckout: true }) }), 'tree'],
    ['tree unknown under a filter', candidate({}, { git: git({ treeUnknown: 'filter' }) }), 'tree'],
    ['git not read while it has a repository', candidate({}, { git: null }), 'tree'],
    ['commits origin lacks', candidate({}, { git: git({ branch: 'x', ahead: 2, aheadOfBase: 2, mergedIntoBase: false }) }), 'unpushed'],
    ['no remote branch and not merged', candidate({}, { git: git({ branch: 'x', upstream: null, ahead: null, aheadOfBase: 1, mergedIntoBase: false }) }), 'unpushed'],
    ['a stash entry', candidate({ stashes: 1 }), 'stash'],
    ['stash count not read', candidate({ stashes: null }), 'stash'],
    ['a chat has no terminal to close', candidate({ identity: { ...identity, kind: 'chat' } }, { session: session({ kind: 'chat' }) }), 'no-terminal'],
    ['a terminal with no handle', candidate({ identity: { ...identity, handle: undefined } }), 'no-terminal'],
    ['hand-started, setting off', candidate({ provenance: 'hand' }), 'hand-started'],
    ['hand-started duplicate, setting off', candidate({ provenance: 'hand', shadowedBy: 'carrier' }), 'hand-started']
  ]
  for (const [name, c, why] of kept) {
    it(`keeps it open: ${name}`, () => assert.deepEqual(verdict(c), { close: false, why }))
  }

  it('closes a hand-started session once the setting is on, and only then', () => {
    const c = candidate({ provenance: 'hand' })
    assert.deepEqual(verdict(c, { ...SETTINGS, closeHandStarted: true }), { close: true, reason: 'no-work' })
    assert.deepEqual(verdict(c, SETTINGS), { close: false, why: 'hand-started' })
  })
  it('a main checkout git knows of is hand-started whatever the worktree record says', () => {
    const c = candidate({}, { git: git({ branch: 'main', mainCheckout: true, aheadOfBase: 0, mergedIntoBase: true, upstream: 'origin/main', ahead: 0 }) })
    assert.deepEqual(verdict(c), { close: false, why: 'hand-started' })
    assert.equal(verdict(c, { ...SETTINGS, closeHandStarted: true }).close, true)
  })
  it('an unread draft goes on to the close, which reads the screen and stops unless it is sure', () => {
    assert.equal(verdict(candidate({}, { session: session({ ownerDraft: null }) })).close, true)
  })
  it('commits origin lacks are unpushed even when the branch is merged into a local base', () => {
    const c = candidate({}, { git: git({ branch: 'main', mainCheckout: true, upstream: 'origin/main', ahead: 1, aheadOfBase: 0, mergedIntoBase: true }) })
    assert.deepEqual(verdict(c), { close: false, why: 'unpushed' })
  })
  it('a merged branch with nothing on origin counts as pushed', () => {
    const c = candidate({}, { git: git({ branch: 'done', upstream: null, ahead: null, mergedIntoBase: true, aheadOfBase: 0 }) })
    assert.equal(verdict(c).close, true)
  })
})
