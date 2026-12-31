/**
 * Whether an installed folder is what an install of the copy leaves. The folders here are made as
 * Qwen Code 0.35.1 made them in a throwaway `QWEN_HOME`; no test starts an agent tool.
 */
import { afterEach, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { nodeTreeFs } from './agent-plugin-copy'
import { qwenLanded } from './agent-plugin-qwen-landed'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const SERVERS = { mentat: { command: 'node', args: ['--use-system-ca', '/p/cli.ts'], env_vars: ['A'] } }
const CLAUDE = { name: 'mentat', version: '0.1.7-t0123', description: 'Skills', license: 'MIT', author: { name: 'Mentat' } }

/** The copy, and the folder Qwen Code makes of it. */
function pair(tools = true): { copy: string; installed: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-landed-'))
  tempDirs.push(root)
  const copy = path.join(root, 'state', 'agent-plugin', 'mentat')
  fs.mkdirSync(path.join(copy, 'skills', 'tdd'), { recursive: true })
  fs.mkdirSync(path.join(copy, '.claude-plugin'))
  fs.mkdirSync(path.join(copy, 'hooks'))
  fs.writeFileSync(path.join(copy, 'skills', 'tdd', 'SKILL.md'), '# tdd\n')
  fs.writeFileSync(path.join(copy, 'plugin.json'), '{"name":"mentat"}')
  fs.writeFileSync(path.join(copy, '.claude-plugin', 'plugin.json'), `${JSON.stringify(CLAUDE, null, 2)}\n`)
  if (tools) fs.writeFileSync(path.join(copy, '.mcp.json'), JSON.stringify({ mcpServers: SERVERS }))
  const installed = path.join(root, 'qwen', 'extensions', 'mentat')
  fs.cpSync(copy, installed, { recursive: true })
  const more = tools ? { mcpServers: SERVERS } : {}
  fs.writeFileSync(path.join(installed, '.qwen-extension-install.json'), JSON.stringify({ source: copy, type: 'local', originSource: 'Claude', externalContent: false }, null, 2))
  fs.writeFileSync(path.join(installed, 'qwen-extension.json'), JSON.stringify({ name: CLAUDE.name, version: CLAUDE.version, description: CLAUDE.description, ...more }, null, 2))
  fs.writeFileSync(path.join(installed, '.claude-plugin', 'plugin.json'), JSON.stringify({ ...CLAUDE, ...more }, null, 2))
  return { copy, installed }
}
const landed = (at: { copy: string; installed: string }): string => qwenLanded(at.installed, at.copy, nodeTreeFs)
const rewrite = (file: string, change: (value: Record<string, any>) => unknown): void => fs.writeFileSync(file, JSON.stringify(change(JSON.parse(fs.readFileSync(file, 'utf8')))))

describe('what an install of the copy leaves in Qwen Code', () => {
  it('is the copy file for file, with the three files Qwen Code writes, with the review tools and without', () => {
    assert.equal(landed(pair()), '')
    assert.equal(landed(pair(false)), '')
    // Written another way, and with other permission bits, is the same.
    const at = pair()
    for (const name of ['.qwen-extension-install.json', 'qwen-extension.json', path.join('.claude-plugin', 'plugin.json')]) rewrite(path.join(at.installed, name), (value) => Object.fromEntries(Object.entries(value).reverse()))
    if (process.platform !== 'win32') fs.chmodSync(path.join(at.installed, 'skills', 'tdd', 'SKILL.md'), 0o600)
    assert.equal(landed(at), '')
  })

  it('is not a folder with anything added, changed or missing', () => {
    const changes: Array<[RegExp, (dir: string, copy: string) => void]> = [
      [/^mine\.md is not in what Mentat installs$/, (dir) => fs.writeFileSync(path.join(dir, 'mine.md'), '')],
      [/^notes is not in what Mentat installs$/, (dir) => fs.mkdirSync(path.join(dir, 'notes'))],
      [/^skills\/tdd\/SKILL\.md is not as Mentat installs it$/, (dir) => fs.appendFileSync(path.join(dir, 'skills', 'tdd', 'SKILL.md'), 'x')],
      [/^plugin\.json is missing$/, (dir) => fs.rmSync(path.join(dir, 'plugin.json'))],
      [/^hooks is missing$/, (dir) => fs.rmdirSync(path.join(dir, 'hooks'))],
      [/^\.qwen-extension-install\.json is missing$/, (dir) => fs.rmSync(path.join(dir, '.qwen-extension-install.json'))],
      [/^qwen-extension\.json is not what an install of Mentat's leaves$/, (dir) => rewrite(path.join(dir, 'qwen-extension.json'), (value) => ({ ...value, mcpServers: { ...value.mcpServers, github: { command: 'npx' } } }))],
      [/^qwen-extension\.json is not what an install of Mentat's leaves$/, (dir) => rewrite(path.join(dir, 'qwen-extension.json'), (value) => ({ ...value, contextFileName: 'MINE.md' }))],
      [/^qwen-extension\.json is not what an install of Mentat's leaves$/, (dir) => rewrite(path.join(dir, 'qwen-extension.json'), (value) => ({ ...value, mcpServers: { mentat: { ...value.mcpServers.mentat, command: 'python3' } } }))],
      [/^qwen-extension\.json is not what an install of Mentat's leaves$/, (dir) => fs.writeFileSync(path.join(dir, 'qwen-extension.json'), '{not json')],
      [/^\.claude-plugin\/plugin\.json is not what an install of Mentat's leaves$/, (dir) => rewrite(path.join(dir, '.claude-plugin', 'plugin.json'), (value) => ({ ...value, hooks: './mine.json' }))],
      [/^\.qwen-extension-install\.json is not what an install of Mentat's leaves$/, (dir) => rewrite(path.join(dir, '.qwen-extension-install.json'), (value) => ({ ...value, source: '/elsewhere' }))],
      [/^\.qwen-extension-install\.json is not what an install of Mentat's leaves$/, (dir) => rewrite(path.join(dir, '.qwen-extension-install.json'), (value) => ({ ...value, autoUpdate: true }))],
      [/linked\.md is a link or a special file/, (dir, copy) => fs.symlinkSync(path.join(copy, 'plugin.json'), path.join(dir, 'linked.md'))],
      // The copy moved on since: the folder is an install of another tree.
      [/^skills\/tdd\/SKILL\.md is not as Mentat installs it$/, (_dir, copy) => fs.writeFileSync(path.join(copy, 'skills', 'tdd', 'SKILL.md'), '# tdd 2\n')],
      [/ is not (what an install of Mentat's leaves|in what Mentat installs)$/, (_dir, copy) => fs.rmSync(path.join(copy, '.mcp.json'))],
      [/cannot be compared .*the Claude manifest of the copy is missing/, (_dir, copy) => fs.rmSync(path.join(copy, '.claude-plugin', 'plugin.json'))]
    ]
    for (const [why, change] of changes) {
      const at = pair()
      change(at.installed, at.copy)
      assert.match(landed(at), why)
    }
    const none = pair()
    fs.rmSync(none.installed, { recursive: true })
    assert.match(landed(none), /is not there/)
  })

  it('is not a folder that changes while it is compared', () => {
    const at = pair()
    let lists = 0
    const moving = { ...nodeTreeFs, list: (dir: string) => ((lists += 1) === 12 ? fs.writeFileSync(path.join(at.installed, 'late.md'), '') : undefined, nodeTreeFs.list(dir)) }
    assert.notEqual(qwenLanded(at.installed, at.copy, moving), '')
    assert.equal(fs.existsSync(path.join(at.installed, 'late.md')), true)
  })
})
