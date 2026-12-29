import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { formatGuardFindings, scanDiff, type GuardFinding, type GuardKind } from './diff-guards'

/** A diff that adds `lines` to `file` from line 10 on. */
const added = (file: string, ...lines: string[]): string =>
  [`diff --git a/${file} b/${file}`, 'index 1111111..2222222 100644', `--- a/${file}`, `+++ b/${file}`, `@@ -9,0 +10,${lines.length} @@ context`, ...lines.map((l) => `+${l}`), ''].join('\n')
const removed = (file: string, line: string): string =>
  [`diff --git a/${file} b/${file}`, 'index 1111111..2222222 100644', `--- a/${file}`, `+++ b/${file}`, '@@ -10 +9,0 @@', `-${line}`, ''].join('\n')
const deleted = (file: string): string =>
  [`diff --git a/${file} b/${file}`, 'deleted file mode 100644', 'index 1111111..0000000', `--- a/${file}`, '+++ /dev/null', '@@ -1 +0,0 @@', '-old', ''].join('\n')
const kinds = (diff: string): GuardKind[] => scanDiff(diff).map((f) => f.kind)

const SKIPS: Array<[string, string]> = [
  ['src/lib.rs', '    #[ignore = "slow"]'],
  ['src/a.ts', "describe.skip('x', () => {})"],
  ['src/a.tsx', "it.only('x', () => {})"],
  ['src/a.js', "xit('x', () => {})"],
  ['src/a.mjs', "  xdescribe('x', () => {})"],
  ['src/a.ts', "it.todo('x')"],
  ['src/a.ts', "test.todo('x')"],
  ['a.py', '@pytest.mark.skip(reason="x")'],
  ['a.py', '@pytest.mark.xfail'],
  ['a.py', '    @unittest.skip("x")'],
  ['a.py', '    pytest.skip("x")'],
  ['a_test.go', '\tt.Skip("x")'],
  ['a.bats', '  skip "not now"']
]
const SUPPRESSIONS: Array<[string, string]> = [
  ['src/lib.rs', '#[allow(dead_code)]'],
  ['src/lib.rs', '#![allow(clippy::all)]'],
  ['src/a.ts', 'foo() // eslint-disable-line no-foo'],
  ['src/a.ts', '/* eslint-disable */'],
  ['src/a.ts', '// @ts-ignore'],
  ['src/a.ts', '// @ts-expect-error old types'],
  ['src/a.ts', '// @ts-nocheck'],
  ['src/a.ts', ' * @ts-ignore'],
  ['src/a.ts', '// biome-ignore lint/style: x'],
  ['a.py', 'import x  # noqa: F401'],
  ['a.py', 'x = y  # type: ignore[attr]'],
  ['a.py', '# pylint: disable=all'],
  ['a.py', 'run(x)  # nosec'],
  ['a.go', 'x() //nolint:errcheck'],
  ['run.sh', '# shellcheck disable=SC2086']
]

describe('scanDiff: added lines', () => {
  for (const [kind, rows] of [['skip-marker', SKIPS], ['suppression', SUPPRESSIONS]] as const) {
    for (const [file, line] of rows) {
      it(`reports ${kind} for ${line.trim()} in ${file}`, () => {
        assert.deepEqual(scanDiff(added(file, 'plain', line)), [{ kind, file, line: 11, text: line.trim() }])
      })
      it(`does not report the removal of ${line.trim()} in ${file}`, () => {
        assert.deepEqual(scanDiff(removed(file, line)), [])
      })
    }
  }

  const harmless: Array<[string, string]> = [
    ['a.py', '# the noqa comment is gone, and so is nosec'],
    ['a.py', 'text = "noqa"'],
    ['a.go', '// we use nolint sparingly'],
    ['src/lib.rs', 'let rest = items.iter().skip(1);'],
    ['src/lib.rs', '// please ignore this and allow that'],
    ['src/a.ts', 'process.exit(1)'],
    ['src/a.ts', 'const note = "ts-ignore is not allowed"'],
    ['src/a.ts', '// tests that skip (or only run) sometimes'],
    ['docs/guide.md', 'Write `# noqa` or `// @ts-ignore` to silence it.'],
    ['a.sh', 'skip "x"']
  ]
  for (const [file, line] of harmless) {
    it(`leaves alone ${line} in ${file}`, () => assert.deepEqual(scanDiff(added(file, line)), []))
  }

  it('numbers lines over several hunks and files', () => {
    const diff =
      ['diff --git a/a.py b/a.py', '--- a/a.py', '+++ b/a.py', '@@ -3 +3 @@', '-old', '+x  # noqa', '@@ -20,2 +20,3 @@ def f():', '-a', '-b', '+c', '+d', '+y  # noqa', '\\ No newline at end of file', ''].join('\n') +
      added('b.go', '// nolint')
    assert.deepEqual(scanDiff(diff).map((f) => [f.file, f.line]), [['a.py', 3], ['a.py', 22], ['b.go', 10]])
  })

  it('reads added and removed lines that look like headers as content', () => {
    const diff = ['diff --git a/a.py b/a.py', '--- a/a.py', '+++ b/a.py', '@@ -1 +1,2 @@', '--- a/tests/x.py', '+++ b/other.py', '+x  # noqa', ''].join('\n')
    assert.deepEqual(scanDiff(diff), [{ kind: 'suppression', file: 'a.py', line: 2, text: 'x  # noqa' }])
  })

  it('caps the quoted text at 200 characters', () => {
    assert.equal(scanDiff(added('a.py', `x = "${'y'.repeat(500)}"  # noqa`))[0].text.length, 200)
  })
})

describe('scanDiff: deleted tests', () => {
  for (const file of ['src/a.test.ts', 'src/a.spec.js', 'pkg/a_test.go', 'pkg/test_a.py', 'tests/a.rs', 'x/test/a.sh', 'x/__tests__/a.js', 'e2e/flow.ts', 'tests/with space.rs']) {
    it(`reports ${file}`, () => {
      const found = scanDiff(deleted(file))
      assert.deepEqual(found.map((f) => [f.kind, f.file, f.line]), [['deleted-test', file, null]])
    })
  }
  it('leaves other deletions alone', () => {
    for (const file of ['src/a.ts', 'src/latest.ts', 'src/contest/a.ts', 'attest_a.py']) assert.deepEqual(scanDiff(deleted(file)), [], file)
  })
  it('reports an empty or binary test file, which has no --- line', () => {
    assert.deepEqual(kinds('diff --git a/tests/a b.rs b/tests/a b.rs\ndeleted file mode 100644\nindex 1111111..0000000\n'), ['deleted-test'])
    assert.deepEqual(kinds('diff --git a/tests/a.png b/tests/a.png\ndeleted file mode 100644\nBinary files a/tests/a.png and /dev/null differ\n'), ['deleted-test'])
  })
  const renamed = (from: string, to: string): string => `diff --git a/${from} b/${to}\nsimilarity index 100%\nrename from ${from}\nrename to ${to}\n`
  for (const [from, to] of [
    ['src/pay.test.ts', 'src/pay.ts.bak'],
    ['src/pay.test.ts', 'src/pay.test.ts.bak'],
    ['tests/a.test.ts', 'tests/a.txt'],
    ['tests/a.rs', 'tests/a.rs.off'],
    ['tests/a.rs', 'src/b.rs']
  ]) {
    it(`reports a test renamed away: ${from} to ${to}`, () => {
      assert.deepEqual(scanDiff(renamed(from, to)), [{ kind: 'deleted-test', file: from, line: null, text: `test file renamed to ${to}` }])
    })
  }
  for (const [from, to] of [
    ['src/a.test.ts', 'src/b.test.ts'],
    ['src/a.test.ts', 'web/a.spec.tsx'],
    ['tests/a.rs', 'tests/sub/b.rs'],
    ['tests/data.txt', 'tests/data.csv'],
    ['src/a.ts', 'src/b.ts']
  ]) {
    it(`does not read a rename as a deletion: ${from} to ${to}`, () => assert.deepEqual(scanDiff(renamed(from, to)), []))
  }
  it('decodes a path git quoted', () => {
    const found = scanDiff('diff --git "a/tests/\\303\\251 \\"q\\".rs" "b/tests/\\303\\251 \\"q\\".rs"\ndeleted file mode 100644\n')
    assert.deepEqual(found.map((f) => f.file), ['tests/\u00e9 "q".rs'])
  })
})

describe('scanDiff: gate configuration', () => {
  for (const file of [
    '.github/workflows/ci.yml', '.forgejo/workflows/ci.yml', '.gitea/workflows/ci.yml', '.eslintrc.json', 'web/eslint.config.mjs', 'biome.jsonc', 'clippy.toml',
    '.clippy.toml', 'rustfmt.toml', 'deny.toml', 'ruff.toml', '.ruff.toml', '.gitleaks.toml', '.pre-commit-config.yaml', 'web/tsconfig.build.json', 'typos.toml', '.ansible-lint', '.shellcheckrc', '.gitattributes', 'web/.gitattributes'
  ]) {
    it(`reports ${file} once`, () => {
      assert.deepEqual(scanDiff(added(file, 'a', 'b')).map((f) => [f.kind, f.file, f.line]), [['gate-config', file, null]])
    })
  }
  it('reports a removal, and a rename away from the configured name', () => {
    assert.deepEqual(kinds(deleted('clippy.toml')), ['gate-config'])
    const renamed = scanDiff('diff --git a/deny.toml b/old.toml\nsimilarity index 100%\nrename from deny.toml\nrename to old.toml\n')
    assert.deepEqual(renamed.map((f) => [f.kind, f.file]), [['gate-config', 'deny.toml']])
  })
  it('leaves build files alone', () => {
    for (const file of ['Makefile', 'justfile', 'Cargo.toml', 'package.json']) assert.deepEqual(scanDiff(added(file, 'x')), [], file)
  })
})

describe('scanDiff: changes git does not show as text', () => {
  const binary = (file: string): string => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\nBinary files a/${file} and b/${file} differ\n`
  const patch = (file: string): string => `diff --git a/${file} b/${file}\nindex 1111111..2222222 100644\nGIT binary patch\nliteral 3\nabc\n\n`
  for (const file of ['src/a.py', 'src/a.ts', 'src/lib.rs', 'run.sh', 'tests/data.bin', 'deny.toml']) {
    it(`reports ${file}`, () => {
      for (const diff of [binary(file), patch(file)]) {
        const found = scanDiff(diff)
        assert.deepEqual(found.map((f) => [f.file, f.line, f.text]), [[file, null, `the change to ${file} cannot be read as text`]])
      }
    })
  }
  it('leaves other binary files alone', () => assert.deepEqual(scanDiff(binary('docs/logo.png')), []))
})

describe('scanDiff: odd input', () => {
  for (const text of ['', '\n\n', 'garbage', '+x # noqa', '@@ -1 +1 @@\n+x # noqa', 'diff --git ', 'diff --git "a/\\', '--- \n+++ \n@@ nope @@\n+x  # noqa', 'diff --git a/a.py b/a.py\n@@ -x +y @@\n+z  # noqa']) {
    it(`gives nothing for ${JSON.stringify(text)}`, () => assert.deepEqual(scanDiff(text), []))
  }
})

describe('formatGuardFindings', () => {
  const finding = (n: number): GuardFinding => ({ kind: 'suppression', file: 'a.py', line: n, text: 'x  # noqa' })
  it('writes one line per finding', () => {
    assert.equal(formatGuardFindings([finding(3), { kind: 'gate-config', file: 'deny.toml', line: null, text: 'changed' }]), 'suppression a.py:3: x  # noqa\ngate-config deny.toml: changed')
    assert.equal(formatGuardFindings([]), '')
  })
  it('says how many it left out', () => {
    assert.equal(formatGuardFindings([1, 2, 3].map(finding), 1), 'suppression a.py:1: x  # noqa\n... and 2 more')
  })
  it('keeps a finding on one line', () => {
    assert.equal(formatGuardFindings([{ kind: 'deleted-test', file: 'tests/a\nb', line: null, text: 'deleted' }]).split('\n').length, 1)
  })
})
