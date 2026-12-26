import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, it } from 'node:test'
import { reportError as editorReportError } from '../editor/report-error.js'
import { reportError as panelReportError } from '../panel/report-error.js'

const root = path.join(path.dirname(new URL(import.meta.url).pathname), '..')
const CLIENT_DIRS = ['panel', 'editor']
const HELPER = 'report-error.js'
/** A catch that is not an error path says so with this marker. */
const NOT_AN_ERROR = '// not an error:'

/** Text from `open` (an opening bracket) to its matching close; good enough for this code base. */
function balanced(src: string, open: number): string {
  const pairs: Record<string, string> = { '(': ')', '{': '}' }
  const close = pairs[src[open]]
  let depth = 0
  for (let i = open; i < src.length; i++) {
    if (src[i] === src[open]) depth++
    else if (src[i] === close && --depth === 0) return src.slice(open, i + 1)
  }
  return src.slice(open)
}

/** Every catch block and .catch() handler in a client file, with its line number. */
export function catchSites(src: string): { line: number; body: string }[] {
  const sites: { line: number; body: string }[] = []
  const lineOf = (i: number) => src.slice(0, i).split('\n').length
  for (const m of src.matchAll(/\bcatch\s*(?:\([^)]*\)\s*)?\{/g)) {
    if (src.slice(0, m.index).endsWith('.')) continue
    sites.push({ line: lineOf(m.index!), body: balanced(src, m.index! + m[0].length - 1) })
  }
  for (const m of src.matchAll(/\.catch\s*\(/g)) {
    sites.push({ line: lineOf(m.index!), body: balanced(src, m.index! + m[0].length - 1) })
  }
  return sites
}

describe('client error paths', () => {
  const files = CLIENT_DIRS.flatMap((dir) =>
    fs
      .readdirSync(path.join(root, dir))
      .filter((f) => f.endsWith('.js') && f !== HELPER)
      .map((f) => path.join(dir, f))
  )

  it('finds the catch sites it is meant to check', () => {
    const count = (f: string) => catchSites(fs.readFileSync(path.join(root, f), 'utf8')).length
    assert.equal(count('panel/app.js'), 22)
    assert.equal(count('panel/launch.js'), 3)
    assert.equal(count('editor/editor.js'), 7)
  })

  it('sends every error the panel or editor catches to the worker error log', () => {
    const missing: string[] = []
    for (const f of files) {
      const src = fs.readFileSync(path.join(root, f), 'utf8')
      for (const site of catchSites(src)) {
        if (!site.body.includes('reportError(') && !site.body.includes(NOT_AN_ERROR)) missing.push(`${f}:${site.line}`)
      }
    }
    assert.deepEqual(missing, [], 'catch sites that never call reportError')
  })

  it('reports through mentat.logClientError and never throws', () => {
    for (const [dir, reportError] of [['panel', panelReportError], ['editor', editorReportError]] as const) {
      const calls: unknown[] = []
      const g = globalThis as any
      g.orca = { plugin: { request: (name: string, data: unknown) => (calls.push([name, data]), Promise.reject(new Error('worker gone'))) } }
      try {
        assert.doesNotThrow(() => reportError(`${dir}:x`, new Error('boom')))
        g.orca = undefined
        assert.doesNotThrow(() => reportError(`${dir}:y`, 'plain'))
      } finally {
        delete g.orca
      }
      assert.deepEqual(calls, [['mentat.logClientError', { source: `${dir}:x`, message: 'boom' }]])
    }
  })
})
