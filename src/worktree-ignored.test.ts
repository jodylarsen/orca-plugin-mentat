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

  it('reads every path that fits the byte limit', () => {
    const letters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
    const paths = [...letters].flatMap((x) => [...letters].map((y) => `${x}${y}`))
    const text = paths.join('\n')
    assert.ok(text.length <= 8192 && paths.length > 2500)
    assert.equal(parseRegenerable(text).length, paths.length)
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

  it('takes the nested repeats of git\'s listing once, and leaves a listed build folder as it is', () => {
    assert.deepEqual(expandIgnored(root, ['scripts/', 'scripts/ci-k8s/', 'scripts/ci-k8s/schemas/', 'target/']), { entries: ['scripts/ci-k8s/schemas/a.json', 'scripts/node_modules/big', 'target/'], opaque: [] })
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

  it('walks a build-named folder inside a walked folder like any other: its files are judged, a checkout makes it opaque', () => {
    assert.deepEqual(expandIgnored(root, ['okscratch/']).opaque.map((o) => o.entry), ['okscratch/'], 'a link inside node_modules is a link')
    assert.match(expandIgnored(root, ['scratch/']).opaque[0].why, /another checkout/)
    fs.mkdirSync(path.join(root, 'bare', 'build', 'repo.git', 'objects'), { recursive: true })
    fs.writeFileSync(path.join(root, 'bare', 'build', 'repo.git', 'HEAD'), 'ref: refs/heads/main')
    // a bare repository has empty folders git needs (refs/heads): it is never moved file by file
    fs.mkdirSync(path.join(root, 'bare', 'build', 'repo.git', 'refs', 'heads'), { recursive: true })
    assert.match(expandIgnored(root, ['bare/']).opaque[0].why, /bare repository/)
    assert.deepEqual(expandIgnored(root, ['bare/']).entries, [])
  })

  it('judges a plain entry by its name only when it is a regular file: a link is opaque', () => {
    assert.deepEqual(expandIgnored(root, ['link.json']).opaque.map((o) => o.entry), ['link.json'])
    assert.deepEqual(expandIgnored(root, ['linked.json']).entries, ['linked.json'])
  })

  it('leaves an empty folder out (it holds nothing, and a move would leave one behind), and a name with a byte that is no text opaque', () => {
    fs.mkdirSync(path.join(root, 'hollow', 'inner'), { recursive: true })
    assert.deepEqual(expandIgnored(root, ['hollow/']), { entries: [], opaque: [] })
    fs.mkdirSync(path.join(root, 'odd'))
    fs.writeFileSync(Buffer.concat([Buffer.from(`${root}/odd/`), Buffer.from([0xff])]), 'x')
    assert.equal(expandIgnored(root, ['odd/']).opaque.length, 1)
    assert.equal(expandIgnored(root, ['odd/\uFFFD']).opaque.length, 1)
  })

  it('takes a build folder that git lists by itself as build output, unopened', () => {
    assert.deepEqual(expandIgnored(root, ['target/', 'build/']), { entries: ['build/', 'target/'], opaque: [] })
  })

  it('counts what git hands in against the limit, and shares it with the walks', () => {
    const many = Array.from({ length: 5001 }, (_, i) => `f${i}.log`)
    assert.equal(expandIgnored(root, many).opaque.length, 1)
    assert.deepEqual(expandIgnored(root, many).entries, [])
    // the listing and the walk draw on one budget: 2 listed + a folder of 2 files needs 2 + 2, and the limit is 3
    assert.equal(expandIgnored(root, ['x.log', 'linked.json', '.claude/'], { maxEntries: 4 }).opaque.length, 1)
    assert.equal(expandIgnored(root, ['x.log', 'linked.json', '.claude/'], { maxEntries: 5 }).opaque.length, 0)
  })

  it('refuses a listed build folder that is a regular file now, or cannot be read', () => {
    fs.writeFileSync(path.join(root, '.next'), 'unique notes')
    assert.deepEqual(expandIgnored(root, ['.next/']).opaque.map((o) => o.entry), ['.next/'])
    fs.writeFileSync(path.join(root, 'plain'), 'x')
    // a path under a file cannot be looked at: ENOTDIR is not absence (Windows says ENOENT there, so the folders above are looked at too)
    assert.deepEqual(expandIgnored(root, ['plain/build/']).opaque.map((o) => o.entry), ['plain/build/'])
    assert.deepEqual(expandIgnored(root, ['plain/a/b/build/']).opaque.map((o) => o.entry), ['plain/a/b/build/'], 'however deep')
  })

  it('refuses a listed build folder when a folder above it became a link, whether or not the target has it', () => {
    fs.mkdirSync(path.join(root, 'elsewhere', 'b', 'build'), { recursive: true })
    fs.mkdirSync(path.join(root, 'elsewhere-empty', 'b'), { recursive: true })
    fs.symlinkSync(path.join(root, 'elsewhere'), path.join(root, 'a'))
    fs.symlinkSync(path.join(root, 'elsewhere-empty'), path.join(root, 'c'))
    assert.deepEqual(expandIgnored(root, ['a/b/build/']).opaque.map((o) => o.entry), ['a/b/build/'], 'the target has it')
    assert.deepEqual(expandIgnored(root, ['c/b/build/']).opaque.map((o) => o.entry), ['c/b/build/'], 'the target lacks it')
    assert.deepEqual(expandIgnored(root, ['elsewhere/b/missing/build/']), { entries: ['elsewhere/b/missing/build/'], opaque: [] }, 'gone below real folders')
  })

  it('looks at every part of a plain entry and of an ordinary folder, and at `.Git` in any case', () => {
    fs.mkdirSync(path.join(root, 'real'), { recursive: true })
    fs.writeFileSync(path.join(root, 'real', 'notes.local'), 'n')
    fs.mkdirSync(path.join(root, 'real', 'folder'))
    fs.writeFileSync(path.join(root, 'real', 'folder', 'f.txt'), 'f')
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'viaLink'))
    assert.deepEqual(expandIgnored(root, ['viaLink/notes.local']).opaque.map((o) => o.entry), ['viaLink/notes.local'])
    assert.deepEqual(expandIgnored(root, ['viaLink/folder/']).opaque.map((o) => o.entry), ['viaLink/folder/'])
    assert.deepEqual(expandIgnored(root, ['real/notes.local']), { entries: ['real/notes.local'], opaque: [] })
    fs.mkdirSync(path.join(root, 'upper', 'repo', '.Git'), { recursive: true })
    assert.match(expandIgnored(root, ['upper/']).opaque[0].why, /another checkout/)
  })

  it('refuses a listed build folder that is a link now, and accepts one that is gone', () => {
    fs.symlinkSync(path.join(root, '.claude'), path.join(root, 'dist'))
    assert.deepEqual(expandIgnored(root, ['dist/']).opaque.map((o) => o.entry), ['dist/'])
    assert.deepEqual(expandIgnored(root, ['coverage/']), { entries: ['coverage/'], opaque: [] })
  })

  it('refuses a listed folder that is a link now, and a build folder that git listed with entries beneath it is walked', () => {
    fs.symlinkSync(path.join(root, '.claude'), path.join(root, 'gen-link'))
    assert.deepEqual(expandIgnored(root, ['gen-link/']).opaque.map((o) => o.entry), ['gen-link/'])
    fs.mkdirSync(path.join(root, 'collapsed', 'build'), { recursive: true })
    fs.writeFileSync(path.join(root, 'collapsed', 'build', 'notes.local'), 'n')
    assert.deepEqual(expandIgnored(root, ['collapsed/build/', 'collapsed/build/notes.local']), { entries: ['collapsed/build/notes.local'], opaque: [] })
    assert.deepEqual(expandIgnored(root, ['collapsed/', 'collapsed/build/', 'collapsed/build/notes.local']), { entries: ['collapsed/build/notes.local'], opaque: [] })
  })

  it('leaves a build folder that git listed inside a listed parent unopened, links and all', () => {
    fs.mkdirSync(path.join(root, 'leftover', 'node_modules', '.bin'), { recursive: true })
    fs.symlinkSync('/etc/hostname', path.join(root, 'leftover', 'node_modules', '.bin', 'tool'))
    fs.writeFileSync(path.join(root, 'leftover', 'note.md'), 'n')
    assert.deepEqual(expandIgnored(root, ['leftover/', 'leftover/node_modules/']), { entries: ['leftover/node_modules/', 'leftover/note.md'], opaque: [] })
  })

  it('charges every path looked at to one budget, empty folders and failed walks included', () => {
    assert.deepEqual(expandIgnored(root, ['empties/'], { maxEntries: 2 }).opaque.map((o) => o.entry), ['empties/'])
    const two = expandIgnored(root, ['.claude/', 'scripts/'], { maxEntries: 5 })
    assert.deepEqual(two.opaque.map((o) => o.entry), ['scripts/'], 'the second folder finds the budget of the first spent')
  })
})
