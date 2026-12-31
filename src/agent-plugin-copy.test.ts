/**
 * The stable copy of the agent plugin: what is copied, what a second run leaves alone, the hash of
 * the whole tree and the MCP entry that is written only when the server's entry file exists.
 */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  MCP_FILES,
  folderRefusal,
  folderVerdict,
  hashTree,
  mcpServerEntry,
  nodeTreeFs,
  prepareStableCopy,
  wantedTree,
  type McpEntry,
  type TreeFs
} from './agent-plugin-copy'

const tempDirs: string[] = []
const tempDir = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-agent-copy-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

const put = (root: string, rel: string, text: string): void => {
  const file = path.join(root, ...rel.split('/'))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}
const get = (root: string, rel: string): string => fs.readFileSync(path.join(root, ...rel.split('/')), 'utf8')
const has = (root: string, rel: string): boolean => fs.existsSync(path.join(root, ...rel.split('/')))

/** A small plugin tree with the shape of `agent-plugin/`. */
function sourceTree(): string {
  const dir = path.join(tempDir(), 'agent-plugin')
  put(dir, '.claude-plugin/marketplace.json', '{"name":"mentat"}')
  put(dir, 'mentat/plugin.json', '{"name":"mentat","version":"0.1.0"}')
  put(dir, 'mentat/skills/tdd/SKILL.md', '# tdd\n')
  put(dir, 'mentat/skills/tdd/agents/openai.yaml', 'policy:\n')
  return dir
}

const ENTRY: McpEntry = { command: 'node', args: ['--use-system-ca', '/plugin/src/pr-review-mcp-cli.ts', '--config', '/state/pr-review.json'] }

/** The real files, with every write and removal counted. */
function countingFs(): { fs: TreeFs; writes: string[]; removals: string[] } {
  const writes: string[] = []
  const removals: string[] = []
  return {
    writes,
    removals,
    fs: {
      ...nodeTreeFs,
      write: (file, data, how) => {
        writes.push(file)
        nodeTreeFs.write(file, data, how)
      },
      remove: (target) => {
        removals.push(target)
        nodeTreeFs.remove(target)
      }
    }
  }
}

describe('agent plugin copy: the tree', () => {
  it('copies every file of a new tree and reports them', () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'state', 'agent-plugin')
    const res = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.deepEqual(res.written, ['.claude-plugin/marketplace.json', 'mentat/plugin.json', 'mentat/skills/tdd/SKILL.md', 'mentat/skills/tdd/agents/openai.yaml'])
    assert.deepEqual(res.removed, [])
    assert.equal(get(stable, 'mentat/skills/tdd/SKILL.md'), '# tdd\n')
    assert.match(res.version, /^0\.1\.0-t[0-9a-f]{12}$/)
    assert.equal(res.hasTools, false)
  })

  it('writes nothing on a second run over an unchanged tree', () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    const first = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    const counted = countingFs()
    const second = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, counted.fs)
    assert.deepEqual(second.written, [])
    assert.deepEqual(second.removed, [])
    assert.deepEqual(counted.writes, [])
    assert.deepEqual(counted.removals, [])
    assert.equal(second.treeHash, first.treeHash)
  })

  it('rewrites only a file whose content changed', () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    const first = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    put(source, 'mentat/skills/tdd/SKILL.md', '# tdd, changed\n')
    const second = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.deepEqual(second.written, ['mentat/plugin.json', 'mentat/skills/tdd/SKILL.md'], 'the manifest too: its stamped version follows the tree')
    assert.equal(get(stable, 'mentat/skills/tdd/SKILL.md'), '# tdd, changed\n')
    assert.notEqual(second.treeHash, first.treeHash)
  })

  it('stamps every manifest of the copy with a version that follows the tree, and leaves the source alone', () => {
    const source = sourceTree()
    put(source, 'mentat/.claude-plugin/plugin.json', '{"name":"mentat","version":"0.1.0"}')
    put(source, 'mentat/.codex-plugin/plugin.json', '{"name":"mentat","version":"0.1.0"}')
    const a = wantedTree(source, null, nodeTreeFs)
    const stamped = (rel: string): string => JSON.parse(a.files.get(rel)!.toString('utf8')).version
    const manifests = ['mentat/plugin.json', 'mentat/.claude-plugin/plugin.json', 'mentat/.codex-plugin/plugin.json']
    assert.deepEqual(new Set(manifests.map(stamped)).size, 1)
    assert.equal(stamped('mentat/plugin.json'), a.version)
    assert.match(a.version, /^0\.1\.0-t[0-9a-f]{12}$/)
    assert.equal(get(source, 'mentat/plugin.json'), '{"name":"mentat","version":"0.1.0"}')
    assert.equal(wantedTree(source, null, nodeTreeFs).version, a.version, 'the same tree, the same version')
    put(source, 'mentat/skills/tdd/SKILL.md', '# tdd, edited\n')
    const b = wantedTree(source, null, nodeTreeFs)
    assert.notEqual(b.version, a.version, 'a change that leaves the source version alone is a new version in the copy')
    assert.match(b.version, /^0\.1\.0-t/)
  })

  it('stamps a version with more digits, within the version length the copy reads back', () => {
    const source = sourceTree()
    put(source, 'mentat/plugin.json', '{"name":"mentat","version":"0.10.123"}')
    const res = wantedTree(source, null, nodeTreeFs)
    assert.match(res.version, /^0\.10\.123-t[0-9a-f]{12}$/)
  })

  it('refuses a source version it cannot stamp, with a message, instead of leaving the copy unstamped', () => {
    const source = sourceTree()
    put(source, 'mentat/plugin.json', `{"name":"mentat","version":"1.2.3-${'a'.repeat(30)}"}`)
    assert.throws(() => wantedTree(source, null, nodeTreeFs), /is not 1 to 24 characters/)
  })

  it('stamps in place: nothing else in the manifest changes, not even a number JavaScript cannot hold', () => {
    const source = sourceTree()
    put(source, 'mentat/plugin.json', '{"name":"mentat","version":"0.1.0","metadata":{"id":9007199254740993},"description":"a  b"}')
    const text = wantedTree(source, null, nodeTreeFs).files.get('mentat/plugin.json')!.toString('utf8')
    assert.match(text, /"metadata":\{"id":9007199254740993\},"description":"a  b"\}$/)
    assert.match(text, /^\{"name":"mentat","version":"0\.1\.0-t[0-9a-f]{12}"/)
  })

  it('stamps the top-level version when a nested one of the same value comes first', () => {
    const source = sourceTree()
    put(source, 'mentat/plugin.json', '{"name":"mentat","metadata":{"version":"0.1.0"},"version":"0.1.0"}')
    const manifest = JSON.parse(wantedTree(source, null, nodeTreeFs).files.get('mentat/plugin.json')!.toString('utf8'))
    assert.match(manifest.version, /^0\.1\.0-t[0-9a-f]{12}$/)
    assert.equal(manifest.metadata.version, '0.1.0')
  })

  it('refuses a manifest whose version is not a string', () => {
    for (const bad of ['123', 'null']) {
      const source = sourceTree()
      put(source, 'mentat/.claude-plugin/plugin.json', `{"name":"mentat","version":${bad}}`)
      assert.throws(() => wantedTree(source, null, nodeTreeFs), /is not a string/, bad)
    }
  })

  it('removes a file and a folder that are gone from the source', () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    put(source, 'mentat/skills/old/SKILL.md', '# old\n')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    fs.rmSync(path.join(source, 'mentat', 'skills', 'old'), { recursive: true })
    fs.rmSync(path.join(source, 'mentat', 'skills', 'tdd', 'agents', 'openai.yaml'))
    const res = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.deepEqual(res.removed.sort(), ['mentat/skills/old', 'mentat/skills/tdd/agents'])
    assert.equal(has(stable, 'mentat/skills/old'), false)
    assert.equal(has(stable, 'mentat/skills/tdd/agents'), false)
    assert.equal(has(stable, 'mentat/skills/tdd/SKILL.md'), true)
  })

  it('leaves no temporary file in the copy or beside it', () => {
    const source = sourceTree()
    const state = tempDir()
    const stable = path.join(state, 'agent-plugin')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    const all = fs.readdirSync(state, { recursive: true }).map(String)
    assert.deepEqual(all.filter((name) => /tmp/i.test(name)), [])
  })

  it('removes a link in the copy without following it, and leaves its target alone', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    const outside = tempDir()
    put(outside, 'keep.txt', 'keep')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    fs.symlinkSync(outside, path.join(stable, 'mentat', 'linked'))
    const res = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.deepEqual(res.removed, ['mentat/linked'])
    assert.equal(get(outside, 'keep.txt'), 'keep')
  })

  it('refuses a copy folder that is a link', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    const outside = tempDir()
    const stable = path.join(tempDir(), 'agent-plugin')
    fs.symlinkSync(outside, stable)
    assert.throws(() => prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs), /is not a folder/)
    assert.deepEqual(fs.readdirSync(outside), [])
  })

  it('does not write through a link planted where its temporary files go', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    const outside = tempDir()
    const stable = path.join(tempDir(), 'agent-plugin')
    // A folder nothing can be created in: a write that went through the link would fail.
    fs.chmodSync(outside, 0o555)
    fs.symlinkSync(outside, `${stable}.tmp`)
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    fs.chmodSync(outside, 0o755)
    assert.deepEqual(fs.readdirSync(outside), [])
    assert.equal(has(stable, 'mentat/plugin.json'), true)
    assert.equal(fs.existsSync(`${stable}.tmp`), false)
  })

  it('replaces a file through a temporary one and leaves only the file, with the mode asked for', { skip: process.platform === 'win32' }, () => {
    const dir = tempDir()
    nodeTreeFs.write(path.join(dir, 'a.json'), Buffer.from('1'), { tmpDir: dir, mode: 0o600 })
    nodeTreeFs.write(path.join(dir, 'a.json'), Buffer.from('2'), { tmpDir: dir, mode: 0o600 })
    assert.equal(fs.readFileSync(path.join(dir, 'a.json'), 'utf8'), '2')
    assert.deepEqual(fs.readdirSync(dir), ['a.json'])
    assert.equal(fs.statSync(path.join(dir, 'a.json')).mode & 0o777, 0o600)
  })

  it('keeps the copy to the owner: folders 0700 and files 0600, also ones that were there with wider modes', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    const mode = (rel: string) => fs.statSync(path.join(stable, ...rel.split('/'))).mode & 0o777
    assert.deepEqual([mode('.'), mode('mentat'), mode('mentat/skills/tdd'), mode('mentat/plugin.json'), mode('mentat/.mcp.json')], [0o700, 0o700, 0o700, 0o600, 0o600])
    fs.chmodSync(path.join(stable, 'mentat', 'skills'), 0o755)
    fs.chmodSync(path.join(stable, 'mentat', 'plugin.json'), 0o644)
    fs.chmodSync(stable, 0o755)
    const again = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    assert.deepEqual(again.written, [], 'a mode is put right without writing the file again')
    assert.deepEqual([mode('.'), mode('mentat/skills'), mode('mentat/plugin.json')], [0o700, 0o700, 0o600])
  })

  it('takes group and other write off its own state folder and goes on, as a umask of 0002 leaves it', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    for (const [mode, after] of [[0o775, 0o755], [0o757, 0o755], [0o777, 0o755], [0o770, 0o750], [0o755, 0o755], [0o700, 0o700]] as const) {
      const state = tempDir()
      fs.chmodSync(state, mode)
      const stable = path.join(state, 'agent-plugin')
      assert.doesNotThrow(() => prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs), mode.toString(8))
      assert.equal(fs.statSync(state).mode & 0o777, after, mode.toString(8))
      assert.equal(fs.existsSync(path.join(stable, 'mentat', 'plugin.json')), true, mode.toString(8))
    }
  })

  it('refuses a state folder that is a link, copies nothing and changes nothing', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    const real = tempDir()
    fs.chmodSync(real, 0o775)
    const link = path.join(tempDir(), 'state')
    fs.symlinkSync(real, link)
    assert.throws(() => prepareStableCopy({ sourceDir: source, stableDir: path.join(link, 'agent-plugin'), mcp: null }, nodeTreeFs), /state is a link, so the plugin is not copied there/)
    assert.deepEqual([fs.readdirSync(real), fs.statSync(real).mode & 0o777], [[], 0o775])
  })

  it('refuses with the command to run when the state folder cannot be made safe', () => {
    const source = sourceTree()
    const state = tempDir()
    const refusing: TreeFs = { ...nodeTreeFs, secureFolder: (dir) => folderRefusal(dir, { verdict: 'repair', error: 'EPERM: operation not permitted' }) }
    assert.throws(
      () => prepareStableCopy({ sourceDir: source, stableDir: path.join(state, 'agent-plugin'), mcp: null }, refusing),
      (err: Error) => err.message === `${state} can be written by other users and Mentat could not change that (EPERM: operation not permitted), so the plugin is not copied there. Run: chmod go-w ${state}`
    )
    assert.deepEqual(fs.readdirSync(state), [])
  })

  it('judges a folder by its owner, its kind and its mode', () => {
    const dir = { mode: 0o40755, uid: 1000, isLink: false }
    assert.equal(folderVerdict(dir, 1000), 'ok')
    assert.equal(folderVerdict({ ...dir, mode: 0o40700 }, 1000), 'ok')
    assert.equal(folderVerdict({ ...dir, mode: 0o40775 }, 1000), 'repair')
    assert.equal(folderVerdict({ ...dir, mode: 0o40702 }, 1000), 'repair')
    assert.equal(folderVerdict({ ...dir, mode: 0o40777, uid: 0 }, 1000), 'other-owner', 'never repaired: it is not ours')
    assert.equal(folderVerdict({ ...dir, uid: 0 }, 1000), 'other-owner')
    assert.equal(folderVerdict({ ...dir, isLink: true }, 1000), 'link')
    assert.equal(folderVerdict({ ...dir, mode: 0o40777, uid: 5 }, undefined), 'ok', 'no user numbers on this system: nothing to judge')
  })

  it('words each refusal, and quotes a folder name the shell would split', () => {
    assert.equal(folderRefusal('/s/state', { verdict: 'other-owner' }), '/s/state belongs to another user, so the plugin is not copied there. Only a folder of your own is used.')
    assert.equal(folderRefusal('/s/state', { verdict: 'link' }), '/s/state is a link, so the plugin is not copied there. Mentat uses a real folder only.')
    assert.match(folderRefusal("/s/my state's", { verdict: 'repair', error: 'EROFS' }), /Run: chmod go-w '\/s\/my state'\\''s'$/)
  })

  it('writes through a temporary folder of its own for each run, and removes it', () => {
    const source = sourceTree()
    const state = tempDir()
    const stable = path.join(state, 'agent-plugin')
    const seen: string[] = []
    const spy: TreeFs = { ...nodeTreeFs, write: (file, data, how) => (seen.push(how.tmpDir), nodeTreeFs.write(file, data, how)) }
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, spy)
    const first = new Set(seen)
    seen.length = 0
    put(source, 'mentat/plugin.json', '{"name":"mentat","version":"0.1.1"}')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, spy)
    assert.equal(first.size, 1)
    assert.equal(new Set(seen).size, 1)
    assert.match([...first][0], /agent-plugin\.tmp-[0-9a-f-]{36}$/)
    assert.notEqual(seen[0], [...first][0])
    assert.deepEqual(fs.readdirSync(state), ['agent-plugin'])
  })

  it('clears away a temporary folder a run left long ago, and leaves one that may be in use', () => {
    const source = sourceTree()
    const state = tempDir()
    const stable = path.join(state, 'agent-plugin')
    const old = `${stable}.tmp-old-run`
    const fresh = `${stable}.tmp-other-run`
    fs.mkdirSync(old)
    fs.mkdirSync(fresh)
    const hoursAgo = new Date(Date.now() - 3 * 3600_000)
    fs.utimesSync(old, hoursAgo, hoursAgo)
    put(state, 'agent-plugin.txt', 'not a temporary folder')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.deepEqual(fs.readdirSync(state).sort(), ['agent-plugin', 'agent-plugin.tmp-other-run', 'agent-plugin.txt'])
  })

  it('does not copy a link found in the source', { skip: process.platform === 'win32' }, () => {
    const source = sourceTree()
    const outside = tempDir()
    put(outside, 'secret.txt', 'secret')
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(source, 'mentat', 'link.txt'))
    const stable = path.join(tempDir(), 'agent-plugin')
    const res = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.equal(res.written.includes('mentat/link.txt'), false)
    assert.equal(has(stable, 'mentat/link.txt'), false)
  })

  it('fails with a clear message when the source has no plugin', () => {
    const empty = tempDir()
    assert.throws(() => prepareStableCopy({ sourceDir: empty, stableDir: path.join(tempDir(), 'x'), mcp: null }, nodeTreeFs), /no plugin/)
  })
})

describe('agent plugin copy: the hash', () => {
  const files = (entries: Record<string, string>) => new Map(Object.entries(entries).map(([k, v]) => [k, Buffer.from(v)]))

  it('is the same whatever order the files were read in', () => {
    assert.equal(hashTree(files({ 'a/x': '1', 'b/y': '2' })), hashTree(files({ 'b/y': '2', 'a/x': '1' })))
  })

  it('changes with a content, with a path, and when content moves between two files', () => {
    const base = hashTree(files({ a: 'one', b: 'two' }))
    assert.notEqual(hashTree(files({ a: 'one', b: 'twO' })), base)
    assert.notEqual(hashTree(files({ a: 'one', c: 'two' })), base)
    assert.notEqual(hashTree(files({ a: 'onet', b: 'wo' })), base)
    assert.match(base, /^[0-9a-f]{64}$/)
  })
})

describe('agent plugin copy: the MCP entry', () => {
  it('names node, the system CA switch, the entry file and the review config of the state folder', () => {
    const entry = mcpServerEntry('/plugins/mentat-1.2.3/src/pr-review-mcp-cli.ts', '/home/u/state', path.posix)
    assert.deepEqual(entry, {
      command: 'node',
      args: ['--use-system-ca', '/plugins/mentat-1.2.3/src/pr-review-mcp-cli.ts', '--config', '/home/u/state/pr-review.json']
    })
  })

  it('writes the entry for each agent tool when there is one, under the server name mentat', () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    const res = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    assert.equal(res.hasTools, true)
    assert.deepEqual(MCP_FILES, ['mentat/.mcp.json', 'mentat/mcp_config.json'])
    for (const rel of MCP_FILES) assert.deepEqual(JSON.parse(get(stable, rel)), { mcpServers: { mentat: { ...ENTRY, env_vars: ['ORCA_CLI_COMMAND', 'ORCA_USER_DATA_PATH', 'ORCA_WORKTREE_ID'] } } })
  })

  it('writes no entry without one, and removes an entry written before', () => {
    const source = sourceTree()
    const stable = path.join(tempDir(), 'agent-plugin')
    const withTools = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    const without = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.equal(without.hasTools, false)
    for (const rel of MCP_FILES) assert.equal(has(stable, rel), false)
    assert.deepEqual(without.removed.sort(), [...MCP_FILES])
    assert.notEqual(without.treeHash, withTools.treeHash)
  })

  it('gives a different hash when the entry file moved, so that each agent tool is refreshed', () => {
    const source = sourceTree()
    const a = wantedTree(source, ENTRY, nodeTreeFs)
    const b = wantedTree(source, { ...ENTRY, args: ['--use-system-ca', '/plugin-2/src/pr-review-mcp-cli.ts', '--config', '/state/pr-review.json'] }, nodeTreeFs)
    assert.notEqual(a.treeHash, b.treeHash)
  })

  it('replaces an MCP file the source ships with the generated one', () => {
    const source = sourceTree()
    put(source, 'mentat/.mcp.json', '{"mcpServers":{"other":{}}}')
    const stable = path.join(tempDir(), 'agent-plugin')
    prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: ENTRY }, nodeTreeFs)
    assert.deepEqual(Object.keys(JSON.parse(get(stable, 'mentat/.mcp.json')).mcpServers), ['mentat'])
  })
})

describe('agent plugin copy: the repository tree', () => {
  it('copies the real agent-plugin folder and reads its version', () => {
    const source = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent-plugin')
    const stable = path.join(tempDir(), 'agent-plugin')
    const res = prepareStableCopy({ sourceDir: source, stableDir: stable, mcp: null }, nodeTreeFs)
    assert.match(res.version, /^\d+\.\d+\.\d+-t[0-9a-f]{12}$/)
    assert.ok(res.written.includes('mentat/skills/review-work/SKILL.md'))
    assert.ok(res.written.includes('.agents/plugins/marketplace.json'))
  })
})
