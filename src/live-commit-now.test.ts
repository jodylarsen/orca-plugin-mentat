/** The view the worker puts in its snapshot and its wake log. It reads this checkout, so only its shape is asserted. */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { currentLiveCommit, liveCommitAt } from './live-commit-now'
import { checkoutCommit } from './live-commit'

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
  it('sees a folder that moved on after the worker loaded, and keeps what runs', () => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-live-now-'))
    try {
      fs.mkdirSync(path.join(d, '.git'))
      fs.writeFileSync(path.join(d, '.git/HEAD'), `${'a'.repeat(40)}\n`)
      const running = checkoutCommit(d)
      assert.equal(running, 'a'.repeat(40))
      assert.equal(liveCommitAt(d, running).reloadNeeded, false)
      fs.writeFileSync(path.join(d, '.git/HEAD'), `${'b'.repeat(40)}\n`)
      const view = liveCommitAt(d, running)
      assert.equal(view.running, 'a'.repeat(40))
      assert.equal(view.checkout, 'b'.repeat(40))
      assert.equal(view.reloadNeeded, true)
      assert.ok(view.command.includes(d.includes(' ') ? `'${d}'` : d))
    } finally {
      fs.rmSync(d, { recursive: true, force: true })
    }
  })
  it('says the commit is not known when the code was not loaded from a folder', () => {
    assert.match(liveCommitAt(null, null).text, /not known/)
  })
})
