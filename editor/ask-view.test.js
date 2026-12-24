import test from 'node:test'
import assert from 'node:assert/strict'
import { priorAnswersHtml, standingDefaultsHtml } from './ask-view.js'

const esc = (v) =>
  String(v ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')

const EVIL = '<img src=x onerror=alert(1)>'

test('prior answers: empty input renders nothing', () => {
  assert.equal(priorAnswersHtml(undefined, esc), '')
  assert.equal(priorAnswersHtml([], esc), '')
})

test('prior answers: escapes every field from the untrusted file', () => {
  const html = priorAnswersHtml(
    [{ id: EVIL, answeredProject: EVIL, answeredId: EVIL, at: 1, sharedRef: EVIL, detail: EVIL }],
    esc
  )
  assert.ok(!html.includes('<img'))
  assert.match(html, /Possibly answered already \(1\)/)
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/)
})

test('standing defaults: lists accepted and refused entries, escaped', () => {
  const html = standingDefaultsHtml(
    {
      path: '/p/alpha.json',
      defaults: [{ id: 'order', rule: EVIL, since: '2026-12-24', source: EVIL }],
      refused: [{ id: EVIL, reason: 'mentions "merge"' }],
      error: EVIL
    },
    esc
  )
  assert.ok(!html.includes('<img'))
  assert.match(html, /Standing defaults \(1\)/)
  assert.match(html, /<details open>/, 'refused entries open the section')
  assert.match(html, /Refused \(they would grant reserved authority/)
  assert.match(html, /<code>\/p\/alpha\.json<\/code>/)
})

test('standing defaults: an empty file says how to add one; no input renders nothing', () => {
  assert.match(standingDefaultsHtml({ path: '/p/a.json', defaults: [], refused: [] }, esc), /None yet/)
  assert.equal(standingDefaultsHtml(undefined, esc), '')
})
