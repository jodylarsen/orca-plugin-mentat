import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileIdentity, leadsInto, readLink, realPath, type PathView } from './driver-worktree-paths'

const dirs: string[] = []
after(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
})

describe('leadsInto: links followed one at a time', () => {
  /** Paths and links that exist only here. What the links lead to in the end is given as well. */
  const view = (pathApi: path.PlatformPath, links: Record<string, string>, real: Record<string, string> = {}, ids: Record<string, string> = {}): PathView => ({
    pathApi,
    readLink: (p) => links[p] ?? null,
    realPath: (p) => real[p] ?? p,
    identity: (p) => ids[p] ?? `id of ${p}`
  })
  const posix = (links: Record<string, string>, end: string, ids?: Record<string, string>) => leadsInto('/work/repo', '/opt/bin/tool', view(path.posix, links, { '/opt/bin/tool': end }, ids))
  const win = (links: Record<string, string>, end: string) => leadsInto('C:\\work\\repo', 'C:\\npm\\tool', view(path.win32, links, { 'C:\\npm\\tool': end }))

  const rows: Array<[string, boolean, boolean]> = [
    ['a chain that passes through the worktree', posix({ '/opt/bin/tool': '/work/repo/dist/cli.js', '/work/repo/dist/cli.js': '/srv/x.sh' }, '/srv/x.sh'), true],
    ['a relative link, read from the folder it is in', posix({ '/opt/bin': '/usr/lib/bin', '/usr/lib/bin/tool': '../../../work/repo/cli.js', '/work/repo/cli.js': '/srv/x.sh' }, '/srv/x.sh'), true],
    ['a folder on the way that is a link through the worktree', posix({ '/opt/bin': '/work/repo/bin', '/work/repo/bin': '/srv/bin' }, '/srv/bin/tool'), true],
    ['a second link that goes through the worktree', posix({ '/opt/bin/tool': '/opt/a', '/opt/a': '/work/repo/a', '/work/repo/a': '/srv/x' }, '/srv/x'), true],
    ['a place on the way that is the worktree under another name', posix({ '/opt/bin/tool': '/mnt/copy/cli.js', '/mnt/copy/cli.js': '/srv/x.sh' }, '/srv/x.sh', { '/mnt/copy': 'W', '/work/repo': 'W' }), true],
    ['a chain that never touches the worktree', posix({ '/opt/bin/tool': '../lib/a', '/opt/lib/a': '/srv/x.sh' }, '/srv/x.sh'), false],
    ['no link at all', posix({}, '/opt/bin/tool'), false],
    ['Windows: a junction through the worktree', win({ 'C:\\npm': 'c:\\WORK\\repo\\bin\\', 'c:\\WORK\\repo\\bin': 'D:\\x' }, 'D:\\x\\tool'), true],
    ['Windows: a target with the long prefix', win({ 'C:\\npm\\tool': '\\\\?\\C:\\work\\repo\\tool', 'C:\\work\\repo\\tool': 'D:\\x' }, 'D:\\x'), true],
    ['Windows: a target from the root of the drive', win({ 'C:\\npm\\tool': '\\work\\repo\\tool', 'C:\\work\\repo\\tool': 'D:\\x' }, 'D:\\x'), true],
    ['Windows: a chain on a share that never touches it', win({ 'C:\\npm\\tool': '\\\\server\\share\\a', '\\\\server\\share\\a': 'D:\\x' }, 'D:\\x'), false]
  ]
  for (const [name, got, wanted] of rows) it(`${wanted ? 'finds' : 'lets pass'}: ${name}`, () => assert.equal(got, wanted))

  it('refuses a loop, and more links than a system follows', () => {
    assert.throws(() => posix({ '/opt/bin/tool': '/opt/a', '/opt/a': '/opt/bin/tool' }, '/opt/a'), /more than 40 links/)
    const chain = (n: number): Record<string, string> => Object.fromEntries(Array.from({ length: n }, (_, i) => [i === 0 ? '/opt/bin/tool' : `/opt/${i}`, `/opt/${i + 1}`]))
    assert.equal(posix(chain(40), '/opt/40'), false)
    assert.throws(() => posix(chain(41), '/opt/41'), /more than 40 links/)
  })

  it('refuses a place that cannot be followed', () => {
    const broken: PathView = { ...view(path.posix, {}), readLink: () => { throw new Error('EACCES') } }
    assert.throws(() => leadsInto('/work/repo', '/opt/bin/tool', broken), /EACCES/)
  })

  it('follows real links on this machine', () => {
    const root = realPath(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-links-')))
    dirs.push(root)
    for (const dir of ['repo', 'out', 'other']) fs.mkdirSync(path.join(root, dir))
    const at = (...parts: string[]): string => path.join(root, ...parts)
    fs.symlinkSync(at('out'), at('repo', 'dist'), 'junction')
    fs.symlinkSync(at('repo', 'dist'), at('through'), 'junction')
    fs.symlinkSync(at('other'), at('hop'), 'junction')
    fs.symlinkSync(at('hop'), at('around'), 'junction')
    const machine: PathView = { pathApi: path, readLink, realPath, identity: fileIdentity }
    assert.deepEqual([leadsInto(at('repo'), at('through'), machine), leadsInto(at('repo'), at('around'), machine)], [true, false])
  })
})
