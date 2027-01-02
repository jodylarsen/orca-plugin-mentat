import test from 'node:test'
import assert from 'node:assert/strict'
import { liveCommitFooter } from './live-commit.js'

test('warns when the folder moved on and shows the reload command', () => {
  const view = { text: 'worker runs aaaaaaa; the folder is at bbbbbbb: reload to run it (orca plugin dev reload /x)', reloadNeeded: true }
  assert.deepEqual(liveCommitFooter(view), { text: view.text, warn: true })
})
test('warns when only origin/main moved on', () => {
  assert.equal(liveCommitFooter({ text: 'x', reloadNeeded: false, mainDiffers: true }).warn, true)
})
test('is quiet when the folder matches', () => {
  assert.equal(liveCommitFooter({ text: 'worker runs aaaaaaa; the folder matches what runs', reloadNeeded: false, mainDiffers: false }).warn, false)
})
test('says nothing for a snapshot without the view', () => {
  assert.deepEqual(liveCommitFooter(undefined), { text: '', warn: false })
  assert.deepEqual(liveCommitFooter({ text: 5 }), { text: '', warn: false })
})
