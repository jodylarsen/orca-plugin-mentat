/** The `pr` and `to-tickets` skills must name the tools and arguments the `mentat` MCP server has. */
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { PR_TOOL_DEFINITIONS } from './pr-mcp'
import { TICKET_TOOL_DEFINITIONS } from './ticket-mcp'
import { issueBody, localTickets } from './ticket-text'
import type { ToolDefinition } from './tool-group'

const skill = (name: string): string => fs.readFileSync(path.join(import.meta.dirname, '..', 'agent-plugin', 'mentat', 'skills', name, 'SKILL.md'), 'utf8')
const part = (text: string, from: string, to: string): string => {
  const [start, end] = [text.indexOf(from), text.indexOf(to, text.indexOf(from))]
  assert.ok(start >= 0 && end > start, `${from} ... ${to}`)
  return text.slice(start, end)
}
const schemaOf = (tools: readonly ToolDefinition[], name: string) => tools.find((t) => t.name === name)?.inputSchema as { properties: Record<string, any>; required: string[] }

describe('the pr skill', () => {
  const text = skill('pr')

  it('lists every argument of pr_body, and says which are required', () => {
    const { properties, required } = schemaOf(PR_TOOL_DEFINITIONS, 'pr_body')
    const listed = [...part(text, '2. Call `pr_body`', '3. Read').matchAll(/^ {3}- `(\w+)` \((required|optional)\)/gm)]
    assert.deepEqual(listed.map((m) => m[1]).sort(), Object.keys(properties).sort())
    assert.deepEqual(listed.filter((m) => m[2] === 'required').map((m) => m[1]).sort(), [...required].sort())
    for (const field of [...Object.keys(properties.mergeDanger.properties), ...Object.keys(properties.criteria.items.properties), ...Object.keys(properties.decisions.items.properties)]) assert.ok(text.includes(field), field)
  })

  it('opens with pr_open, whose arguments it names, and keeps the template for use without the tools', () => {
    for (const name of Object.keys(schemaOf(PR_TOOL_DEFINITIONS, 'pr_open').properties)) assert.match(part(text, '5. Call `pr_open`', 'After every new commit'), new RegExp(`\`${name}`))
    assert.match(part(text, '## Template', '**Blast Radius:**'), /## Summary[^]*## Evidence[^]*## Decisions[^]*## Merge Danger/)
  })
})

describe('the to-tickets skill', () => {
  const text = skill('to-tickets')

  it('lists every field of a ticket, and every argument and target of tickets_publish', () => {
    const { properties } = schemaOf(TICKET_TOOL_DEFINITIONS, 'tickets_publish')
    const listed = [...part(text, 'Give it `tickets`', 'and, when the breakdown').matchAll(/^- `(\w+)`:/gm)].map((m) => m[1])
    assert.deepEqual(listed, Object.keys(properties.tickets.items.properties))
    const publish = part(text, '### 5. Publish', 'Work the **frontier**')
    for (const name of Object.keys(properties)) assert.ok(publish.includes(`\`${name}`), name)
    for (const target of properties.target.enum) assert.ok(publish.includes(`target: "${target}"`), target)
  })

  it('says what to do with every status of tickets_publish that is no plain success', () => {
    const publish = part(text, '### 5. Publish', 'Work the **frontier**')
    assert.match(publish, /`status: "incomplete"`, do what its `next` says: call it again/)
    assert.match(publish, /`status: "published_with_problems"`.*`failed_edges` for good: do not call it again/)
  })

  it('shows the templates the tools write', () => {
    const ticket = { key: 'a', title: 'T', whatToBuild: 'W', acceptance: ['C'], blockedBy: [] }
    const labels = (s: string): string[] => [...s.matchAll(/^(\*\*[^*]+:\*\*|## [A-Z][a-z ]+)/gm)].map((m) => m[1].trim())
    assert.deepEqual(labels(part(text, '<local-ticket-template>', '</local-ticket-template>')), labels(localTickets([ticket])[0].text))
    assert.deepEqual(labels(part(text, '<issue-template>', '</issue-template>')), labels(issueBody(ticket, [], '', 'P')))
  })
})
