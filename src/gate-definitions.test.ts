import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { packageFilesToCompare, scanDiff } from './diff-guards'
import type { GateDef } from './driver-types'
import { gatesDefinedBy, scriptsDiffer } from './gate-definitions'

const gate = (argv: string[], over: Partial<GateDef> = {}): GateDef => ({ id: 'check', kind: 'custom', argv, cwd: '.', timeoutSeconds: 60, required: true, ...over })
const changed = (file: string): string => `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`
const scan = (diff: string, gates: GateDef[], scripts: string[] = []) => scanDiff(diff, { gates, changedScripts: new Set(scripts) }).map((f) => [f.kind, f.file, f.text])

describe('the files that say what a gate does', () => {
  const cases: Array<[name: string, gate: GateDef, file: string, defines: boolean]> = [
    ['the script itself', gate(['scripts/check.sh']), 'scripts/check.sh', true],
    ['a script with ./', gate(['./scripts/check.sh']), 'scripts/check.sh', true],
    ['a script behind an interpreter', gate(['bash', 'scripts/check.sh', '--all']), 'scripts/check.sh', true],
    ['a script in a command line', gate(['sh', '-c', 'cd . && scripts/check.sh']), 'scripts/check.sh', true],
    ['a script from the folder of the gate', gate(['../check.sh'], { cwd: 'web/app' }), 'web/check.sh', true],
    ['a settings file behind =', gate(['lint', '--config=conf/rules.x']), 'conf/rules.x', true],
    ['a Windows path', gate(['scripts\\check.cmd']), 'scripts/check.cmd', true],
    ['another file with the same name', gate(['scripts/check.sh']), 'other/check.sh', false],
    ['a folder the gate checks', gate(['lint', 'src']), 'src/a.ts', false],
    ['a program on PATH with the name of a file', gate(['check']), 'check', false],
    ['a Makefile for make', gate(['make', 'test']), 'Makefile', true],
    ['an included make file', gate(['make', 'test']), 'build/rules.mk', true],
    ['a Makefile without make', gate(['npm', 'test']), 'Makefile', false]
  ]
  for (const [name, def, file, defines] of cases) {
    it(`${defines ? 'has' : 'has not'} ${name}`, () => assert.deepEqual(gatesDefinedBy(file, [def], false), defines ? ['check'] : []))
  }

  it('has package.json for each package runner, only when the scripts changed', () => {
    for (const program of ['npm', 'pnpm', 'yarn', 'bun', 'npm.cmd']) {
      assert.deepEqual(gatesDefinedBy('web/package.json', [gate([program, 'test'])], true), ['check'], program)
      assert.deepEqual(gatesDefinedBy('web/package.json', [gate([program, 'test'])], false), [], program)
    }
    assert.deepEqual(gatesDefinedBy('package.json', [gate(['make', 'test'])], true), [])
  })

  it('compares the scripts only, whatever their order, and takes what it cannot read as a change', () => {
    const a = '{"version":"1","scripts":{"a":"1","b":"2"}}'
    assert.equal(scriptsDiffer(a, '{ "scripts": { "b": "2", "a": "1" }, "version": "2" }'), false)
    assert.equal(scriptsDiffer(a, '{"scripts":{"a":"1","b":"3"}}'), true)
    assert.equal(scriptsDiffer(null, a), true)
    assert.equal(scriptsDiffer(null, '{"name":"x"}'), false)
    for (const bad of ['{', 'null', '[]']) assert.equal(scriptsDiffer(a, bad), true, bad)
    assert.equal(scriptsDiffer('{', '{'), true)
  })
})

describe('the finding of the diff guards', () => {
  it('names the file and every gate it belongs to', () => {
    const gates = [gate(['scripts/check.sh']), gate(['sh', 'scripts/check.sh', '-q'], { id: 'quick' })]
    assert.deepEqual(scan(changed('scripts/check.sh'), gates), [['gate-config', 'scripts/check.sh', 'file changed; it says what the gates check, quick do']])
  })

  it('is one finding for a file that is lint configuration as well', () => {
    assert.deepEqual(scan(changed('tsconfig.json'), [gate(['tsc', '-p', 'tsconfig.json'])]), [['gate-config', 'tsconfig.json', 'file changed; it says what the gate check does']])
    assert.deepEqual(scan(changed('.github/workflows/ci.yml'), []), [['gate-config', '.github/workflows/ci.yml', 'file changed']])
  })

  it('finds a script that was moved away or deleted', () => {
    const moved = 'diff --git a/scripts/check.sh b/old/check.sh\nsimilarity index 100%\nrename from scripts/check.sh\nrename to old/check.sh\n'
    assert.deepEqual(scan(moved, [gate(['scripts/check.sh'])]), [['gate-config', 'scripts/check.sh', 'file renamed; it says what the gate check does']])
    const gone = 'diff --git a/Makefile b/Makefile\ndeleted file mode 100644\n--- a/Makefile\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n'
    assert.deepEqual(scan(gone, [gate(['make'])])[0], ['gate-config', 'Makefile', 'file deleted; it says what the gate check does'])
  })

  it('asks for the package files of package runners only', () => {
    const diff = changed('package.json') + 'diff --git a/web/package.json b/web/package.json\nnew file mode 100644\n--- /dev/null\n+++ b/web/package.json\n@@ -0,0 +1 @@\n+{}\n'
    assert.deepEqual(packageFilesToCompare(diff, [gate(['npm', 'test'])]), [
      { before: 'package.json', after: 'package.json', file: 'package.json' },
      { before: null, after: 'web/package.json', file: 'web/package.json' }
    ])
    assert.deepEqual(packageFilesToCompare(diff, [gate(['make'])]), [])
  })
})
