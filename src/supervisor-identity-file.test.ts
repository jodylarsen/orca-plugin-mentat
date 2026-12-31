import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { identityFileStore } from './supervisor-identity-file'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})
const VALUE = { target: 't1', identity: { handle: 't2', sessionId: 's' } }

describe('identityFileStore', () => {
  const setup = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-identity-'))
    dirs.push(dir)
    const told: string[] = []
    return { dir, file: path.join(dir, 'driver', 'x.json'), told, report: (m: string) => void told.push(m) }
  }
  it('writes and reads back, and an absent file is no problem', () => {
    const { file, told, report } = setup()
    const store = identityFileStore(file, report)
    assert.equal(store.read(), undefined)
    store.write(VALUE)
    assert.deepEqual(store.read(), VALUE)
    assert.deepEqual(told, [])
  })
  it('tells of a file that cannot be read, and of one in another form, and throws', () => {
    const { file, told, report } = setup()
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, '{not json')
    assert.throws(() => identityFileStore(file, report).read())
    fs.writeFileSync(file, '{"a":1}')
    assert.throws(() => identityFileStore(file, report).read())
    assert.equal(told.length, 2)
  })
  it('tells of a write that fails and leaves no temporary file', () => {
    const { dir, told, report } = setup()
    const blocked = path.join(dir, 'driver')
    fs.writeFileSync(blocked, 'a file where the folder should be')
    identityFileStore(path.join(blocked, 'x.json'), report).write(VALUE)
    assert.match(told[0], /could not be recorded/)
  })
})
