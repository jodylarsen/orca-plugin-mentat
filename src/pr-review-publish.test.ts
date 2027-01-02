import assert from 'node:assert/strict'
import { it } from 'node:test'
import { publishEnvFor, publishStance } from './pr-review-publish'

it('an allowed run is enabled and a missing variable names the server that is older than the CLI', () => {
  assert.deepEqual(publishStance(publishEnvFor(null)), { enabled: true })
  const old = publishStance({})
  assert.equal(old.enabled, false)
  assert.match((old as { reason: string }).reason, /not set at all.*older than this CLI.*restart the agent session/)
})

it('a refused run carries the false condition, as one bounded line', () => {
  const env = publishEnvFor('repo_dir /a/b is not the session worktree /a\nsecond line ' + 'x'.repeat(1000))
  assert.equal(env.MENTAT_REVIEW_PUBLISH, 'no')
  assert.equal(env.MENTAT_REVIEW_PUBLISH_WHY.includes('\n'), false)
  assert.ok(env.MENTAT_REVIEW_PUBLISH_WHY.length <= 400)
  const stance = publishStance(env)
  assert.equal(stance.enabled, false)
  assert.match((stance as { reason: string }).reason, /not the session worktree \/a/)
  assert.doesNotMatch((stance as { reason: string }).reason, /not set at all/)
})

it('tells an older server (no reason) and an unsupported value from a missing variable', () => {
  const old = publishStance({ MENTAT_REVIEW_PUBLISH: 'no' })
  assert.match((old as { reason: string }).reason, /older than this CLI.*restart.*standalone run/)
  const odd = publishStance({ MENTAT_REVIEW_PUBLISH: 'true' })
  assert.match((odd as { reason: string }).reason, /"true".*only "yes" or "no"/)
  assert.doesNotMatch((odd as { reason: string }).reason, /not set at all/)
})

it('never sends a blank reason', () => {
  const env = publishEnvFor('  ')
  assert.equal(env.MENTAT_REVIEW_PUBLISH_WHY, 'no reason was given')
  assert.match((publishStance(env) as { reason: string }).reason, /no reason was given/)
})
