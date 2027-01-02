/** The view the worker puts in its snapshot and its wake log. It reads this checkout, so only its shape is asserted. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { currentLiveCommit } from './live-commit-now'

describe('currentLiveCommit', () => {
  it('says what runs and the one command that loads the folder', () => {
    const view = currentLiveCommit()
    assert.match(view.text, /^worker runs /)
    assert.match(view.command, /^orca plugin dev reload /)
  })
  it('finds a commit for this checkout, so a reload is never judged by a guess', () => {
    const view = currentLiveCommit()
    // A source tree without a readable repository (an archive, another object format) has no commit; that is the designed answer.
    if (view.running === null) return assert.match(view.text, /not known/)
    assert.match(view.running, /^[0-9a-f]{40}$/)
    assert.equal(view.reloadNeeded, false)
  })
})
