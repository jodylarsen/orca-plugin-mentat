import assert from 'node:assert/strict'
import { it } from 'node:test'
import { hostCountsHtml } from './host-counts.js'

const row = (host, extra = {}) => ({ host, totalAgents: 9, working: 4, waiting: 3, idle: 2, errors: 0, runningSubagents: 0, ...extra })

it('shows nothing without a paired host', () => {
  assert.equal(hostCountsHtml(undefined), '')
  assert.equal(hostCountsHtml([]), '')
})

it('shows the numbers in order, a zero as 0, for each host in the order given', () => {
  const html = hostCountsHtml([row('local'), row('admin-01', { working: 0, idle: 27 })])
  assert.match(html, /local <b>4<\/b>\/<b>3<\/b>\/<b>2<\/b>\/<b>0<\/b>/)
  assert.ok(html.includes('admin-01') && html.indexOf('local') < html.indexOf('admin-01'))
  assert.match(html, /admin-01 <b>0<\/b>\/<b>3<\/b>\/<b>27<\/b>\/<b>0<\/b>/)
})

it('escapes a host name in text and in the title', () => {
  const html = hostCountsHtml([row('a<b"c')])
  assert.ok(!html.includes('a<b"c'))
  assert.match(html, /a&lt;b&quot;c/)
})

it('marks a host whose subagent counts are incomplete', () => {
  const html = hostCountsHtml([row('admin-01'), row('other')], ['admin-01'])
  assert.match(html, /admin-01 <b>4\+<\/b>/)
  assert.match(html, /subagent counts incomplete/)
  assert.match(html, /other <b>4<\/b>/)
})
