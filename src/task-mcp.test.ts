import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { createMcpServer, TOOLS, type McpIo } from './pr-review-mcp'
import { TASK_TOOL_DEFINITIONS, branchOf, createTaskTools, inOrca, outwardProblem, pluginCopyFolders, projectOf, scopeFor, sessionDir } from './task-mcp'
import { readTaskFile, taskFilePath, workKeyOf, type TaskScope } from './task-store'

const dirs: string[] = []
const tmp = (): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-task-mcp-'))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

const scope: TaskScope = { host: 'local', project: 'acme/app', worktreePath: '/w/app', branch: 'feat/a' }

function serverFor(options: { tasks?: boolean; scope?: TaskScope; agent?: string } = {}) {
  const stateDir = tmp()
  let clock = 1_000
  const named = { value: options.agent ?? 'claude-code' }
  const io: McpIo = {
    stateDir,
    configPath: path.join(stateDir, 'pr-review.json'),
    now: () => clock++,
    sleep: async () => undefined,
    newRunId: () => 'a'.repeat(32),
    startReview: () => {
      throw new Error('no review in this test')
    },
    isProcessAlive: () => false,
    inspectRepo: async () => null,
    log: () => undefined,
    onClient: (name) => {
      named.value = name
    },
    groups: options.tasks === false ? [] : [createTaskTools({ stateDir, scope: async () => options.scope ?? scope, now: () => clock++, agent: () => named.value })]
  }
  const server = createMcpServer(io)
  let id = 0
  const request = async (method: string, params: Record<string, unknown> = {}) => {
    const line = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }))
    return JSON.parse(line as string)
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const answer = await request('tools/call', { name, arguments: args })
    const text = answer.result.content[0].text as string
    return { isError: answer.result.isError === true, text, json: answer.result.isError ? null : JSON.parse(text) }
  }
  return { stateDir, request, call }
}

describe('task tools of the mentat MCP server', () => {
  it('lists the five task tools after the review tools, and nothing of the kind outside Orca', async () => {
    const inside = await serverFor().request('tools/list')
    assert.deepEqual(inside.result.tools.map((t: { name: string }) => t.name), [...TOOLS.map((t) => t.name), 'task_create', 'task_get', 'task_list', 'task_update', 'task_plan'])
    const outside = await serverFor({ tasks: false }).request('tools/list')
    assert.deepEqual(outside.result.tools.map((t: { name: string }) => t.name), TOOLS.map((t) => t.name))
  })

  it('refuses a task tool outside Orca as an unknown tool', async () => {
    const answer = await serverFor({ tasks: false }).request('tools/call', { name: 'task_create', arguments: { subject: 'a' } })
    assert.equal(answer.error.code, -32602)
  })

  it('tells the agent in the server instructions to use these tools and not its own', async () => {
    const { result } = await serverFor().request('initialize', { protocolVersion: '2025-06-18' })
    assert.match(result.instructions, /task_\* tools, not with a task or todo tool of your own/)
    const without = await serverFor({ tasks: false }).request('initialize', { protocolVersion: '2025-06-18' })
    assert.doesNotMatch(without.result.instructions, /task_\*/)
  })

  it('creates, reads, updates and lists a task, and stores it under the project with the work key', async () => {
    const { stateDir, call } = serverFor()
    const created = await call('task_create', { subject: 'Fix login', description: 'details', activeForm: 'Fixing login' })
    assert.deepEqual(created.json, { task: { id: '1', subject: 'Fix login', status: 'pending' } })
    const got = await call('task_get', { taskId: '1' })
    assert.equal(got.json.task.workKey, workKeyOf(scope))
    assert.equal(got.json.task.branch, 'feat/a')
    assert.equal('scope' in got.json.task, false, 'the server-side scope is shown as the work key and branch only')
    const updated = await call('task_update', { taskId: '1', status: 'in_progress' })
    assert.deepEqual(updated.json, { success: true, taskId: '1', updatedFields: ['status'], status: 'in_progress' })
    const listed = await call('task_list')
    assert.deepEqual(listed.json.tasks.map((t: { id: string; status: string }) => [t.id, t.status]), [['1', 'in_progress']])
    assert.equal(readTaskFile(taskFilePath(stateDir, 'acme/app'), 'acme/app').tasks[0].createdBy, 'claude-code')
  })

  it('records which agent tool made a task, from initialize or from the _meta of a stateless request', async () => {
    const stateless = serverFor({ agent: '' })
    await stateless.request('tools/call', { name: 'task_create', arguments: { subject: 'a' }, _meta: { 'io.modelcontextprotocol/clientInfo': { name: 'claude-code' } } })
    assert.equal(readTaskFile(taskFilePath(stateless.stateDir, 'acme/app'), 'acme/app').tasks[0].createdBy, 'claude-code')
    const stateful = serverFor({ agent: '' })
    await stateful.request('initialize', { protocolVersion: '2025-06-18', clientInfo: { name: 'codex-mcp-client' } })
    await stateful.call('task_create', { subject: 'b' })
    assert.equal(readTaskFile(taskFilePath(stateful.stateDir, 'acme/app'), 'acme/app').tasks[0].createdBy, 'codex-mcp-client')
  })

  it('takes the project and the work key from the server, and refuses them as arguments', async () => {
    const { call } = serverFor()
    const refused = await call('task_create', { subject: 'a', workKey: 'local:/elsewhere#main' })
    assert.equal(refused.isError, true)
    assert.match(refused.text, /no argument "workKey"/)
  })

  it('replaces the whole list with task_plan and keeps the task of a step still listed', async () => {
    const { call } = serverFor()
    await call('task_plan', { steps: [{ subject: 'a', status: 'pending' }, { subject: 'b', status: 'pending' }] })
    const second = await call('task_plan', { explanation: 'b done', steps: [{ subject: 'b', status: 'done' }] })
    assert.deepEqual(second.json.tasks.map((t: { id: string; status: string }) => [t.id, t.status]), [['2', 'completed']])
    assert.deepEqual((await call('task_list')).json.tasks.map((t: { id: string }) => t.id), ['2'])
  })

  it('takes the plan the implement skill asks for: the check of each step in its description', async () => {
    const skill = fs.readFileSync(new URL('../agent-plugin/mentat/skills/implement/SKILL.md', import.meta.url), 'utf8')
    assert.match(skill, /one `task_plan` with a step for each criterion and each stage below, the check in each step's description/)
    const { call } = serverFor()
    const steps = [{ subject: 'Export works', description: 'npm test -- export prints 0 failures', status: 'in_progress' }, { subject: 'Commit', description: 'git status is clean', status: 'pending' }]
    const planned = await call('task_plan', { steps })
    assert.equal(planned.isError, false, planned.text)
    assert.equal((await call('task_get', { taskId: '2' })).json.task.description, 'git status is clean')
    const items = (TASK_TOOL_DEFINITIONS.find((t) => t.name === 'task_plan')?.inputSchema as any).properties.steps.items
    for (const field of Object.keys(steps[0])) assert.ok(field in items.properties, field)
  })

  it("lists one session's tasks by default and the whole project's with scope project", async () => {
    const a = serverFor()
    await a.call('task_create', { subject: 'mine' })
    const stateDir = a.stateDir
    // A second session of the same project writes into the same state folder.
    const io2 = createTaskTools({ stateDir, scope: async () => ({ ...scope, worktreePath: '/w/app-2', branch: 'feat/b' }), now: () => 5_000, agent: () => 'codex' })
    await io2.call('task_create', { subject: 'theirs' })
    assert.deepEqual((await a.call('task_list')).json.tasks.map((t: { subject: string }) => t.subject), ['mine'])
    assert.deepEqual((await a.call('task_list', { scope: 'project' })).json.tasks.map((t: { subject: string }) => t.subject), ['mine', 'theirs'])
  })

  it('answers a refusal as a tool error the agent reads, not as a protocol error', async () => {
    const { call } = serverFor()
    const missing = await call('task_get', { taskId: '9' })
    assert.equal(missing.isError, true)
    assert.match(missing.text, /there is no task 9/)
    const loop = await call('task_update', { taskId: '9' })
    assert.equal(loop.isError, true)
  })

  it('names every field of the tools it replaces, so no field of the agent tools is lost', () => {
    const props = (name: string): string[] => Object.keys((TASK_TOOL_DEFINITIONS.find((t) => t.name === name)?.inputSchema.properties ?? {}) as object)
    // TaskCreate: subject, description, activeForm, metadata
    for (const field of ['subject', 'description', 'activeForm', 'metadata']) assert.ok(props('task_create').includes(field), field)
    // TaskUpdate: taskId, status, subject, description, activeForm, addBlocks, addBlockedBy, owner, metadata
    for (const field of ['taskId', 'status', 'subject', 'description', 'activeForm', 'addBlocks', 'addBlockedBy', 'owner', 'metadata']) assert.ok(props('task_update').includes(field), field)
    assert.deepEqual(props('task_get'), ['taskId'])
    assert.ok(props('task_list').includes('scope'))
    // update_plan: plan[{step,status}], explanation; update_steps: steps[{title,status}]; TodoWrite: todos[{content,status,activeForm}]
    assert.deepEqual(props('task_plan').sort(), ['explanation', 'steps'])
  })
})

describe('where a session works', () => {
  it('recognises an Orca session by the variables Orca sets for terminals and chats alike', () => {
    assert.equal(inOrca({ ORCA_CLI_COMMAND: '/x/orca', ORCA_USER_DATA_PATH: '/x' }), true)
    assert.equal(inOrca({ ORCA_CLI_COMMAND: '/x/orca' }), false)
    assert.equal(inOrca({ ORCA_CLI_COMMAND: '', ORCA_USER_DATA_PATH: '/x' }), false)
    assert.equal(inOrca({}), false)
  })

  it('reads the branch of a work tree and of a linked work tree without running git', () => {
    const top = tmp()
    fs.mkdirSync(path.join(top, '.git'))
    fs.writeFileSync(path.join(top, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n')
    assert.equal(branchOf(top), 'feat/x')
    const linked = tmp()
    const gitDir = path.join(top, '.git', 'worktrees', 'l')
    fs.mkdirSync(gitDir, { recursive: true })
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feat/linked\n')
    fs.writeFileSync(path.join(linked, '.git'), `gitdir: ${gitDir}\n`)
    assert.equal(branchOf(linked), 'feat/linked')
    fs.writeFileSync(path.join(top, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n')
    assert.equal(branchOf(top), '', 'a detached head has no branch')
    assert.equal(branchOf(path.join(top, 'missing')), '')
  })

  /** A folder that is a git work tree as far as this module looks. */
  const workTree = (): string => {
    const dir = fs.realpathSync(tmp())
    fs.mkdirSync(path.join(dir, '.git'))
    fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    return dir
  }
  const env = (dir: string) => ({ ORCA_WORKTREE_ID: `0000::${dir}` })

  it('works where the agent was started, also when its Orca terminal belongs to another repository', () => {
    const [a, b] = [workTree(), workTree()]
    assert.equal(sessionDir({ env: env(a), cwd: b, pluginFolders: [] }), b)
    const below = path.join(b, 'src', 'deep')
    fs.mkdirSync(below, { recursive: true })
    assert.equal(sessionDir({ env: env(a), cwd: below, pluginFolders: [] }), below)
    assert.equal(sessionDir({ env: {}, cwd: b, pluginFolders: [] }), b)
  })

  it('takes the worktree of the terminal when the server was started in a copy of the plugin, as Antigravity does', () => {
    const terminal = workTree()
    // A home folder that is a repository itself makes every folder below it part of a work tree.
    const home = workTree()
    const stateDir = path.join(home, '.local', 'state', 'mentat')
    const pluginFolders = pluginCopyFolders(stateDir, home)
    for (const cwd of [path.join(home, '.gemini', 'config', 'plugins', 'mentat'), path.join(stateDir, 'agent-plugin', 'mentat')]) {
      fs.mkdirSync(cwd, { recursive: true })
      assert.equal(sessionDir({ env: env(terminal), cwd, pluginFolders }), terminal)
      const link = path.join(tmp(), 'link')
      fs.symlinkSync(cwd, link)
      assert.equal(sessionDir({ env: env(terminal), cwd: link, pluginFolders }), terminal, 'through a link')
      assert.equal(sessionDir({ env: {}, cwd, pluginFolders }), cwd, 'nothing better is known')
    }
    assert.equal(sessionDir({ env: env(terminal), cwd: home, pluginFolders }), home)
  })

  it('takes the worktree of the terminal when the server was started outside any work tree, if it names a folder', () => {
    const [terminal, cwd] = [workTree(), tmp()]
    fs.mkdirSync(path.join(cwd, '.git')) // an empty folder of that name makes no repository
    const at = (ORCA_WORKTREE_ID?: string): string => sessionDir({ env: { ORCA_WORKTREE_ID }, cwd, pluginFolders: [] })
    assert.equal(at(`0000::${terminal}`), terminal)
    for (const id of ['0000::/no/such/folder', 'no-separator', '0000::relative/path', '', undefined]) assert.equal(at(id), cwd, String(id))
  })

  it('lets nothing out when the session and its terminal are in two known repositories', async () => {
    const [a, b, second] = [workTree(), workTree(), workTree()]
    const origins: Record<string, string | null> = { [a]: 'Acme/a', [b]: 'Acme/b', [second]: 'acme/A' }
    const inspect = async (dir: string) => (dir in origins ? { top: dir, origin: origins[dir] } : null)
    const ask = (terminal: string, cwd: string, pluginFolders: string[] = []) => outwardProblem({ env: env(terminal), cwd, pluginFolders }, inspect)
    assert.match((await ask(a, b)) ?? '', /works in acme\/b, and its Orca terminal belongs to a worktree of acme\/a/)
    assert.equal(await ask(a, second), null, 'another worktree of the same repository')
    assert.equal(await ask(a, a), null)
    assert.equal(await ask(a, b, [b]), null, 'the plugin folder is no place of work')
    assert.equal(await ask(a, tmp()), null, 'the session is in no repository of its own')
    assert.equal(await ask('/no/such/folder', b), null, 'the repository of the terminal is not known')
    assert.equal(await outwardProblem({ env: {}, cwd: b, pluginFolders: [] }, inspect), null)
    origins[a] = null
    assert.match((await ask(a, b)) ?? '', /belongs to a worktree of/, 'a repository without an origin is another one too')
  })

  it('names the project by its origin, else its folder, else (none)', () => {
    assert.equal(projectOf('/w/App', 'Acme/App'), 'acme/app')
    assert.equal(projectOf('/w/App', null), 'app')
    assert.equal(projectOf(null, null), '(none)')
  })

  it('works out a scope outside a repository without failing', async () => {
    const dir = tmp()
    const found = await scopeFor(dir, async () => null)
    assert.equal(found.project, '(none)')
    assert.equal(found.worktreePath, fs.realpathSync(dir))
    assert.equal(found.branch, '')
    const failing = await scopeFor(dir, async () => {
      throw new Error('git is gone')
    })
    assert.equal(failing.project, '(none)')
  })
})
