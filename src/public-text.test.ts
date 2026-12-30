import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { forgeTokenOf, publicText, refuseSecrets } from './public-text'

const TOKEN = `ghp_${'a'.repeat(36)}`

describe('text that other people will read', () => {
  it('takes out terminal codes and control characters, and keeps the lines', () => {
    assert.equal(publicText('\u001b[32mok\u001b[0m\r\n\tnext\u0000\u001b]0;title\u0007 end', '/home/ann'), 'ok\n\tnext end')
  })

  it('writes the home folder as ~, and leaves a longer name alone', () => {
    assert.equal(publicText('/home/ann/w and /home/anna/w and /home/ann', '/home/ann'), '~/w and /home/anna/w and ~')
    assert.equal(publicText('C:\\Users\\ann\\w', 'C:\\Users\\ann'), '~\\w')
    assert.equal(publicText('/a/b', '/'), '/a/b')
  })

  it('refuses a secret without repeating it, also one that terminal codes had split', () => {
    const split = publicText(`${TOKEN.slice(0, 12)}\u001b[0m${TOKEN.slice(12)}`)
    assert.throws(() => refuseSecrets(split, 'The body', []), (err: Error) => /The body is not sent out or stored: it contains a GitHub token/.test(err.message) && !err.message.includes('aaaa'))
    assert.throws(() => refuseSecrets('x forge-secret-1 y', 'The body', ['forge-secret-1']), /forge token/)
    refuseSecrets('nothing here', 'The body', ['forge-secret-1'])
  })

  it('knows the configured forge token, and refuses to go on when it cannot be read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-public-'))
    try {
      const config = path.join(dir, 'pr-review.json')
      const token = path.join(dir, 'token')
      assert.deepEqual(forgeTokenOf(config), [])
      fs.writeFileSync(config, JSON.stringify({ settings: { prReviewTokenFile: token } }))
      assert.throws(() => forgeTokenOf(config), /cannot be checked for the forge token/)
      fs.writeFileSync(token, 'forge-secret-1\n')
      assert.deepEqual(forgeTokenOf(config), ['forge-secret-1'])
      fs.writeFileSync(config, JSON.stringify({ settings: { prReviewTokenFile: 'relative' } }))
      assert.throws(() => forgeTokenOf(config), /cannot be checked for the forge token/)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
