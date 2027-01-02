import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { AGENT_FILES, expandIgnored, keptIgnoredEntries, parseRegenerable } from './worktree-ignored'

describe('keptIgnoredEntries', () => {
  // The shapes are those `git ls-files -z --others --ignored --exclude-standard --directory` printed on 2027-01-01.
  it('drops the agent settings files and build output, and keeps everything else', () => {
    assert.deepEqual(keptIgnoredEntries(['.claude/settings.local.json', '.claude/scheduled_tasks.lock', 'target/', 'packages/x/node_modules/']), [])
    assert.deepEqual(keptIgnoredEntries(['notes.local.md', '.env']), ['notes.local.md', '.env'])
  })

  it('knows the agent files only at their own place, and only as files', () => {
    assert.deepEqual(keptIgnoredEntries(['docs/.claude/settings.local.json', '.claude/settings.local.json/', 'build', 'node_modules']), ['docs/.claude/settings.local.json', '.claude/settings.local.json/', 'build', 'node_modules'])
    assert.deepEqual([...AGENT_FILES].sort(), ['.claude/scheduled_tasks.lock', '.claude/settings.local.json'])
  })

  it('drops what the repository declares, whole folders and single files, and nothing above them', () => {
    const declared = ['scripts/ci-k8s/schemas/', 'gen/out.json']
    assert.deepEqual(keptIgnoredEntries(['scripts/ci-k8s/schemas/a.json', 'scripts/ci-k8s/schemas/', 'gen/out.json', 'scripts/ci-k8s/', 'scripts/ci-k8s/schemas-old/x', 'gen/out.json.bak'], declared), ['scripts/ci-k8s/', 'scripts/ci-k8s/schemas-old/x', 'gen/out.json.bak'])
  })
})

describe('parseRegenerable', () => {
  it('reads one relative path a line, with comments and blank lines', () => {
    assert.deepEqual(parseRegenerable('# fetched by validate.py --fetch\nscripts/ci-k8s/schemas/\n\n  gen/out.json  \n'), ['scripts/ci-k8s/schemas/', 'gen/out.json'])
  })

  it('drops every line that could reach outside the worktree or name more than it says', () => {
    const text = ['/etc/', '../x/', 'a/../b', 'a//b', '*', 'a/*.json', 'a?', '[x]', '.git/', 'a/.git/hooks/', 'a\\b', '.', './a', 'ok/'].join('\n')
    assert.deepEqual(parseRegenerable(text), ['ok/'])
  })

  it('reads nothing from a file that is too large or holds a NUL', () => {
    assert.deepEqual(parseRegenerable('a/\n'.repeat(5000)), [])
    assert.deepEqual(parseRegenerable('a/\n\0b/\n'), [])
  })
})

describe('expandIgnored', () => {
  let root = ''
  before(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ignored-')))
    fs.mkdirSync(path.join(root, '.claude'))
    fs.writeFileSync(path.join(root, '.claude', 'settings.local.json'), '{}')
    fs.writeFileSync(path.join(root, '.claude', 'notes.md'), 'n')
    fs.mkdirSync(path.join(root, 'scripts', 'ci-k8s', 'schemas'), { recursive: true })
    fs.writeFileSync(path.join(root, 'scripts', 'ci-k8s', 'schemas', 'a.json'), '1')
    fs.mkdirSync(path.join(root, 'scripts', 'node_modules'), { recursive: true })
    fs.writeFileSync(path.join(root, 'scripts', 'node_modules', 'big'), '1')
    fs.mkdirSync(path.join(root, 'target'))
    fs.mkdirSync(path.join(root, 'loop'))
    fs.symlinkSync('/etc', path.join(root, 'loop', 'out'))
  })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  it('names the files of a whole ignored folder, so an agent file is not hidden behind `.claude/`', () => {
    assert.deepEqual(expandIgnored(root, ['.claude/']), ['.claude/notes.md', '.claude/settings.local.json'])
  })

  it('takes the nested repeats of git\'s listing once, and leaves build output as a folder', () => {
    assert.deepEqual(expandIgnored(root, ['scripts/', 'scripts/ci-k8s/', 'scripts/ci-k8s/schemas/', 'target/']), ['scripts/ci-k8s/schemas/a.json', 'scripts/node_modules/', 'target/'])
  })

  it('leaves a file entry as it is and a link as an entry of its own, so moving it is refused later', () => {
    assert.deepEqual(expandIgnored(root, ['x.log', 'loop/']), ['loop/out', 'x.log'])
  })

  it('keeps the folder whole when it holds more than the limit, or cannot be read', () => {
    assert.deepEqual(expandIgnored(root, ['.claude/'], { maxEntries: 1 }), ['.claude/'])
    assert.deepEqual(expandIgnored(root, ['missing/']), ['missing/'])
  })
})
