import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { runDriverPass } from './driver-runner'
import { cleanText } from './driver-scrub'
import { driverPaths } from './driver-store'
import { FakeWorld, T0, passDeps, recordOf, session, tree } from './fixtures/driver-fakes'
import { driverNote } from './session-driver'

const TOKEN = 'MARKERTOKEN0123456789'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

/** Everything between the slashes and the `@` of a web address. */
describe('cleanText: who a URL signs in as', () => {
  const cases: Array<[name: string, text: string, clean: string]> = [
    ['a token alone', `https://${TOKEN}@forge.example/owner/repo.git`, 'https://[REDACTED]@forge.example/owner/repo.git'],
    ['a user and a token', `https://user:${TOKEN}@forge.example/x`, 'https://[REDACTED]@forge.example/x'],
    ['a token with an empty password', `https://${TOKEN}:@forge.example/x`, 'https://[REDACTED]@forge.example/x'],
    ['a token in the place of the user', `https://${TOKEN}:x-oauth-basic@forge.example/x`, 'https://[REDACTED]@forge.example/x'],
    ['an empty user', `http://:${TOKEN}@forge.example:3000/x`, 'http://[REDACTED]@forge.example:3000/x'],
    ['percent-encoded text', `https://a%40b:${TOKEN}%2F%3A@forge.example/x`, 'https://[REDACTED]@forge.example/x'],
    ['an @ that is not encoded', `https://me@example.com:${TOKEN}@forge.example/x`, 'https://[REDACTED]@forge.example/x'],
    ['capital letters', `HTTPS://${TOKEN}@forge.example/x`, 'HTTPS://[REDACTED]@forge.example/x'],
    ['slashes escaped in JSON', `"https:\\/\\/${TOKEN}@forge.example\\/x"`, '"https:\\/\\/[REDACTED]@forge.example\\/x"'],
    ['the middle of a sentence', `The push to https://${TOKEN}@forge.example/x failed, ask me@example.com.`, 'The push to https://[REDACTED]@forge.example/x failed, ask me@example.com.'],
    ['several in one text', `https://${TOKEN}@a.example/x then https://u:${TOKEN}@b.example/y\nhttp://${TOKEN}@c.example`, 'https://[REDACTED]@a.example/x then https://[REDACTED]@b.example/y\nhttp://[REDACTED]@c.example'],
    ['a very long token', `https://${TOKEN.repeat(300)}@forge.example/x`, 'https://[REDACTED]@forge.example/x']
  ]
  for (const [name, text, clean] of cases) {
    it(`redacts ${name}`, () => {
      assert.equal(cleanText(text), clean)
      assert.equal(cleanText(clean), clean, 'a second time changes nothing')
    })
  }

  const unchanged = [
    'ssh://git@forge.example/owner/repo.git', 'git@forge.example:owner/repo.git', 'https://forge.example/@scope/pkg', 'https://forge.example?by=me@example.com',
    'see https://forge.example/x and me@example.com', '{"url":"https://forge.example","mail":"me@example.com"}', '<https://forge.example><me@example.com>'
  ]
  for (const text of unchanged) it(`leaves ${text}`, () => assert.equal(cleanText(text), text))
})

describe('cleanText: the value after a command-line flag', () => {
  const cases: Array<[text: string, clean: string]> = [
    ['tool --token abc123 --all', 'tool --token [REDACTED] --all'],
    ["tool --password 'a b' next", "tool --password '[REDACTED]' next"],
    ['tool --password "a \\" b" next', 'tool --password "[REDACTED]" next'],
    ["tool --password='a b' next", "tool --password='[REDACTED]' next"],
    ['tool --password=X next', 'tool --password=[REDACTED] next'],
    ['tool --password "never closed', 'tool --password "[REDACTED]'],
    ['{"cmd":"tool --token \\"a b\\" next"}', '{"cmd":"tool --token \\"[REDACTED]\\" next"}'],
    ["spawnargs: [ '--token', 'abc123', '--all' ]", "spawnargs: [ '--token', '[REDACTED]', '--all' ]"],
    ['["--api-key","abc123"]', '["--api-key","[REDACTED]"]'],
    ['tool --auth-token\tabc123', 'tool --auth-token\t[REDACTED]'],
    ['tool --accessToken abc123', 'tool --accessToken [REDACTED]'],
    ['tool -token abc123', 'tool -token [REDACTED]'],
    ['tool --pass abc123 --client-secret def456', 'tool --pass [REDACTED] --client-secret [REDACTED]'],
    ['sshpass -p abc123 ssh host', 'sshpass -p [REDACTED] ssh host'],
    ['sshpass -pabc123 ssh host', 'sshpass -p[REDACTED] ssh host'],
    ['docker login -u me -p abc123 forge.example', 'docker login -u me -p [REDACTED] forge.example'],
    ['mysql -u root -pabc123 shop', 'mysql -u root -p[REDACTED] shop']
  ]
  for (const [text, clean] of cases) {
    it(`redacts it in ${text}`, () => {
      assert.equal(cleanText(text), clean)
      assert.equal(cleanText(clean), clean, 'a second time changes nothing')
    })
  }

  const unchanged = [
    'tool --token-file path/to/file', 'tool --no-password word', 'tool --tokenizer fast', 'tool --passes 3', 'tool --max-tokens 4096', 'tool --bypass cache', 'tool --password --user me',
    'tool --password-stdin next', 'the option --token is missing', "error: '--token' is required", 'mkdir -p dir/sub', 'tsc -p tsconfig.json', 'cargo test -p core', 'docker run -p 8080:80 web', 'mysql -p shop',
    'the access-token test'
  ]
  for (const text of unchanged) it(`leaves ${text}`, () => assert.equal(cleanText(text), text))
})

describe('a token in a URL, over a whole pass', () => {
  // The second one is longer than what is kept of a reason, so that a cut before the redaction would leave a piece of the token.
  for (const before of ['', 'x '.repeat(58)]) {
    it(`is in no notification, journal line, record, view or note${before ? ', also when the text is cut there' : ''}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-scrub-'))
      dirs.push(dir)
      const world = new FakeWorld()
      world.add([session('s1', { message: `BLOCKED: ${before}no access to https://${TOKEN}@forge.example/owner/repo.git` }), tree()])
      const { view } = await runDriverPass(passDeps(world, dir))
      const { journalPath } = driverPaths(dir)
      const places: Record<string, string> = {
        notification: world.notes.join('\n'),
        journal: fs.readFileSync(journalPath, 'utf8'),
        record: JSON.stringify(recordOf(dir, 's1')),
        view: JSON.stringify(view),
        note: driverNote(view.sessions, { now: T0, stallMinutes: 120 })
      }
      for (const [place, text] of Object.entries(places)) {
        assert.match(text, /no access to/, `${place} has the message`)
        assert.doesNotMatch(text, /MARKER/, place)
      }
    })
  }
})
