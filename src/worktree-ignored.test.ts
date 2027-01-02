import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, before, describe, it } from 'node:test'
import { AGENT_FILES, expandIgnored, keptIgnoredEntries, keptNotBuildOutput, parseRegenerable } from './worktree-ignored'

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

describe('keptNotBuildOutput', () => {
  it('is what a review worktree keeps: the agent files and declared paths are moved like any other file', () => {
    assert.deepEqual(keptNotBuildOutput(['.claude/settings.local.json', 'reports/', 'target/', 'packages/x/node_modules/', 'build']), ['.claude/settings.local.json', 'reports/', 'build'])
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

  it('counts the size of the declaration in bytes, not characters', () => {
    assert.deepEqual(parseRegenerable(`gen/\n# ${'\u20ac'.repeat(3000)}\n`), [])
    assert.deepEqual(parseRegenerable(`gen/\n# ${'a'.repeat(3000)}\n`), ['gen/'])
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
    fs.mkdirSync(path.join(root, '.worktrees', 'x'), { recursive: true })
    fs.writeFileSync(path.join(root, '.worktrees', 'x', '.git'), 'gitdir: /elsewhere')
    fs.mkdirSync(path.join(root, 'empties', 'a', 'b', 'c'), { recursive: true })
    fs.writeFileSync(path.join(root, 'x.log'), 'l')
    fs.mkdirSync(path.join(root, 'scratch', 'build', 'repo'), { recursive: true })
    fs.writeFileSync(path.join(root, 'scratch', 'build', 'repo', '.git'), 'gitdir: /elsewhere')
    fs.mkdirSync(path.join(root, 'okscratch', 'node_modules', '.bin'), { recursive: true })
    fs.symlinkSync('/etc/hostname', path.join(root, 'okscratch', 'node_modules', '.bin', 'tool'))
    fs.writeFileSync(path.join(root, 'linked.json'), '{}')
    fs.symlinkSync('/etc/hostname', path.join(root, 'link.json'))
  })
  after(() => fs.rmSync(root, { recursive: true, force: true }))

  it('names the files of a whole ignored folder, so an agent file is not hidden behind `.claude/`', () => {
    assert.deepEqual(expandIgnored(root, ['.claude/']), { entries: ['.claude/notes.md', '.claude/settings.local.json'], opaque: [] })
  })

  it('takes the nested repeats of git\'s listing once, and leaves build output as a folder', () => {
    assert.deepEqual(expandIgnored(root, ['scripts/', 'scripts/ci-k8s/', 'scripts/ci-k8s/schemas/', 'target/']), { entries: ['scripts/ci-k8s/schemas/a.json', 'scripts/node_modules/', 'target/'], opaque: [] })
  })

  it('leaves a file entry as it is', () => {
    assert.deepEqual(expandIgnored(root, ['x.log']), { entries: ['x.log'], opaque: [] })
  })

  it('cannot judge a folder with a link, another checkout, too many paths or no read: it is opaque, never a plain entry', () => {
    const opaque = (e: string, limits?: { maxEntries?: number }): string[] => expandIgnored(root, [e], limits).opaque.map((o) => o.entry)
    assert.deepEqual(opaque('loop/'), ['loop/'])
    assert.deepEqual(opaque('.worktrees/'), ['.worktrees/'])
    assert.deepEqual(opaque('.claude/', { maxEntries: 1 }), ['.claude/'])
    assert.deepEqual(opaque('missing/'), ['missing/'])
    assert.deepEqual(expandIgnored(root, ['loop/']).entries, [])
  })

  it('searches a build-output folder inside a walked folder for another checkout before it counts as discardable', () => {
    assert.deepEqual(expandIgnored(root, ['scratch/']).opaque.map((o) => o.entry), ['scratch/'])
    assert.match(expandIgnored(root, ['scratch/']).opaque[0].why, /another checkout/)
    // links inside build output are normal and go with it
    assert.deepEqual(expandIgnored(root, ['okscratch/']), { entries: ['okscratch/node_modules/'], opaque: [] })
  })

  it('judges a plain entry by its name only when it is a regular file: a link is opaque', () => {
    assert.deepEqual(expandIgnored(root, ['link.json']).opaque.map((o) => o.entry), ['link.json'])
    assert.deepEqual(expandIgnored(root, ['linked.json']).entries, ['linked.json'])
  })

  it('keeps an empty folder as an entry to move, and a name with a byte that is no text opaque', () => {
    fs.mkdirSync(path.join(root, 'hollow', 'inner'), { recursive: true })
    assert.deepEqual(expandIgnored(root, ['hollow/']), { entries: ['hollow/inner/'], opaque: [] })
    fs.mkdirSync(path.join(root, 'odd'))
    fs.writeFileSync(Buffer.concat([Buffer.from(`${root}/odd/`), Buffer.from([0xff])]), 'x')
    assert.equal(expandIgnored(root, ['odd/']).opaque.length, 1)
    assert.equal(expandIgnored(root, ['odd/\uFFFD']).opaque.length, 1)
  })

  it('searches a build folder by names that cannot read alike: a raw byte beside a real U+FFFD is opaque', () => {
    fs.mkdirSync(path.join(root, 'twin', 'build'), { recursive: true })
    fs.mkdirSync(Buffer.concat([Buffer.from(`${root}/twin/build/`), Buffer.from([0xff])]))
    assert.equal(expandIgnored(root, ['twin/']).opaque.length, 1)
  })

  it('looks a few levels into a build folder that git lists by itself, and reads a huge one only so far', () => {
    fs.mkdirSync(path.join(root, 'build', 'repo'), { recursive: true })
    fs.writeFileSync(path.join(root, 'build', 'repo', '.git'), 'gitdir: /elsewhere')
    assert.deepEqual(expandIgnored(root, ['build/']).opaque.map((o) => o.entry), ['build/'])
    assert.deepEqual(expandIgnored(root, ['target/']), { entries: ['target/'], opaque: [] })
    assert.deepEqual(expandIgnored(root, ['okscratch/node_modules/']), { entries: ['okscratch/node_modules/'], opaque: [] })
  })

  it('charges every path looked at to one budget, empty folders and failed walks included', () => {
    assert.deepEqual(expandIgnored(root, ['empties/'], { maxEntries: 2 }).opaque.map((o) => o.entry), ['empties/'])
    const two = expandIgnored(root, ['.claude/', 'scripts/'], { maxEntries: 3 })
    assert.deepEqual(two.opaque.map((o) => o.entry), ['scripts/'], 'the second folder finds the budget of the first spent')
  })
})
