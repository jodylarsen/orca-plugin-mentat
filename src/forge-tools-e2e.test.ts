/**
 * The tools on a Forgejo forge with real processes: Node runs the entry of the `mentat` server without Orca's
 * loader, with the settings in the file Mentat writes, against a local HTTP server.
 */
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { FORGE_TOKEN, startFakeForgejo } from './fixtures/fake-forgejo'
import { writePrReviewConfig } from './pr-review'

describe('the tools on a Forgejo forge: end to end', () => {
  it('publishes with the settings of the config file, as the account they name and no other, and shows the token nowhere', { timeout: 120_000 }, async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-forge-e2e-')))
    const forge = await startFakeForgejo()
    try {
      const [repo, stateDir, tokenFile] = [path.join(root, 'repo'), path.join(root, 'state'), path.join(root, 'token')]
      fs.mkdirSync(repo)
      fs.writeFileSync(tokenFile, `${FORGE_TOKEN}\n`)
      execFileSync('git', ['init', '-q', '-b', 'main', repo])
      execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', `http://127.0.0.1:${forge.port}/Acme/app.git`])
      const { configPath, errors } = writePrReviewConfig(stateDir, { prReviewForgeApiUrl: `http://127.0.0.1:${forge.port}/api/v1`, prReviewTokenFile: tokenFile, prOpenForgeUser: 'some-bot', prOpenMaxOpenPrs: 5 }, null)
      assert.deepEqual(errors, [])

      /** Sends one call to a new server and returns its answer. All it prints is looked through for the token. */
      const publish = (): Promise<{ isError: boolean; text: string }> =>
        new Promise((resolve, reject) => {
          const server = spawn(process.execPath, ['--use-system-ca', path.join(import.meta.dirname, 'pr-review-mcp-cli.ts'), '--config', configPath], { cwd: repo, env: { ...process.env, ORCA_CLI_COMMAND: 'orca', ORCA_USER_DATA_PATH: root, ORCA_WORKTREE_ID: '' } })
          let [out, err] = ['', '']
          server.stdout.on('data', (chunk) => {
            out += chunk
            if (out.includes('\n')) server.stdin.end()
          })
          server.stderr.on('data', (chunk) => (err += chunk))
          server.on('error', reject)
          server.on('close', () => {
            try {
              assert.equal(`${out}${err}`.includes(FORGE_TOKEN), false)
              const { result } = JSON.parse(out)
              resolve({ isError: result.isError === true, text: result.content[0].text })
            } catch (problem) {
              reject(problem)
            }
          })
          const tickets = [{ key: 'a', title: 'First', whatToBuild: 'It works', acceptance: ['npm test'], blockedBy: [] }, { key: 'b', title: 'Second', whatToBuild: 'More', acceptance: ['npm test'], blockedBy: ['a'] }]
          server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tickets_publish', arguments: { target: 'forgejo', slug: 'export', tickets } } })}\n`)
        })

      forge.login = 'owner'
      const refused = await publish()
      assert.equal(refused.isError, true)
      assert.match(refused.text, /belongs to the account "owner", and the setting prOpenForgeUser asks for "some-bot"/)
      assert.deepEqual(forge.posts(), [])
      forge.login = 'some-bot'
      const answer = await publish()
      assert.equal(answer.isError, false, answer.text)
      assert.equal(JSON.parse(answer.text).status, 'published')
      assert.deepEqual(forge.issues.map((i) => i.blockedBy), [[], [10]])
    } finally {
      await forge.close()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
