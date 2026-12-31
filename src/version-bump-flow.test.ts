/**
 * The workflow's own shell step, run for real against a local bare repository and a stub `gh`:
 * what a bump does to main, the tags and the branches in the ordinary case and in the ones that
 * went wrong (a lost tag, a commit that slips in under the bump, a refused merge, a refused tag).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath } from 'node:url'

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..')
const WORKFLOW = readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf8')
const COPIED = ['orca-plugin.json', 'agent-plugin/mentat/plugin.json', 'agent-plugin/mentat/.claude-plugin/plugin.json', 'agent-plugin/mentat/.codex-plugin/plugin.json', 'src/version-bump.ts', 'src/version-bump-cli.ts']

/** The script of the step "Bump, check and publish", taken out of the workflow text. */
function publishScript(): string {
  const lines = WORKFLOW.split('\n')
  const start = lines.findIndex((line) => line.includes('name: Bump, check and publish'))
  const run = lines.findIndex((line, i) => i > start && line.trim() === 'run: |')
  const body: string[] = []
  for (const line of lines.slice(run + 1)) {
    if (line.trim() !== '' && !line.startsWith(' '.repeat(10))) break
    body.push(line.slice(10))
  }
  return body.join('\n')
}

// The stub does what GitHub does with a rebase merge: the bump commit is replayed onto main.
const STUB_GH = `#!/bin/bash
S="$SIM"; O="$SIM/origin.git"; A="$*"
git_in() { git -c user.name=gh -c user.email=gh@example.com "$@"; }
# A file named "count" holds how many more times the switch of that name fires.
fires() { [ -e "$S/$1" ] || return 1; n=$(cat "$S/$1"); [ "$n" -gt 0 ] || return 1; echo $((n - 1)) > "$S/$1"; }
case "$1 $2" in
  "workflow run")
    # The check counts on a pull request only when it is dispatched after the pull request exists.
    while [ $# -gt 0 ]; do [ "$1" = --ref ] && ref="$2"; shift; done
    [ -e "$S/head" ] && [ "$(cat "$S/head")" = "$ref" ] || { echo "dispatched before its pull request existed" >&2; exit 1; }
    exit 0;;
  "pr close") exit 0;;
  "run list") echo 99;;
  "run watch") exit \${SIM_CI_EXIT:-0};;
  "pr create") while [ $# -gt 0 ]; do [ "$1" = --head ] && echo "$2" > "$S/head"; shift; done; echo OPEN > "$S/state"; rm -f "$S/merged"; echo "https://example.com/pull/5";;
  "pr merge")
    fires refuse && exit 1
    rm -rf "$S/gh-clone"; git clone -q "$O" "$S/gh-clone"; cd "$S/gh-clone"
    if [ -e "$S/slip" ]; then git_in commit -q --allow-empty -m slipped-in; rm "$S/slip"; fi
    git fetch -q origin "$(cat "$S/head")"; git_in cherry-pick FETCH_HEAD >/dev/null
    git rev-parse HEAD > "$S/merged"; git push -q origin HEAD:main; echo MERGED > "$S/state"
    fires lose_response && exit 1
    exit 0;;
  "pr view")
    case "$A" in
      *mergeCommit*) cat "$S/merged";;
      *) if [ -e "$S/state_unreadable" ]; then exit 1; fi; cat "$S/state" 2>/dev/null || echo OPEN;;
    esac;;
esac
`
const REJECT_TAGS = `#!/bin/bash
# "notags" refuses every push of a tag; "tagfails" holds how many such pushes are refused before one is let through.
tags=''
while read -r old new ref; do case "$ref" in refs/tags/*) tags=yes;; esac; done
[ -n "$tags" ] || exit 0
if [ -e "$SIM/tagfails" ] && [ "$(cat "$SIM/tagfails")" -gt 0 ]; then
  echo $(( $(cat "$SIM/tagfails") - 1 )) > "$SIM/tagfails"; echo "tag refused" >&2; exit 1
fi
[ -e "$SIM/notags" ] && { echo "tag refused" >&2; exit 1; }
exit 0
`

const sh = (cwd: string, ...args: string[]): string => execFileSync('git', ['-c', 'user.name=o', '-c', 'user.email=o@example.com', ...args], { cwd, encoding: 'utf8' }).trim()

interface Sim {
  readonly dir: string
  readonly origin: string
  readonly work: string
  run(env?: Record<string, string>): { status: number | null; out: string }
  land(message: string): void
  tags(): string[]
  tagTarget(tag: string): string
  head(): string
  /** What a new run's fresh checkout looks like: no tag made by an earlier run is left in the work tree. */
  freshCheckout(): void
  branches(): string[]
  version(): string
  subjects(): string[]
}

function makeSim(): Sim {
  const dir = mkdtempSync(join(tmpdir(), 'bump-flow-'))
  const origin = join(dir, 'origin.git')
  const work = join(dir, 'work')
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  writeFileSync(join(bin, 'gh'), STUB_GH)
  writeFileSync(join(bin, 'sleep'), '#!/bin/bash\nexit 0\n')
  chmodSync(join(bin, 'gh'), 0o755)
  chmodSync(join(bin, 'sleep'), 0o755)
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  mkdirSync(join(origin, 'hooks'), { recursive: true })
  writeFileSync(join(origin, 'hooks/pre-receive'), REJECT_TAGS)
  chmodSync(join(origin, 'hooks/pre-receive'), 0o755)
  execFileSync('git', ['clone', '-q', origin, work], { stdio: 'ignore' })
  sh(work, 'checkout', '-q', '-b', 'main')
  for (const file of COPIED) {
    mkdirSync(dirname(join(work, file)), { recursive: true })
    cpSync(join(REPO, file), join(work, file))
    // A fixed starting version, so that the tests do not depend on how often the real one was bumped.
    if (file.endsWith('.json')) writeFileSync(join(work, file), readFileSync(join(work, file), 'utf8').replace(/^(\s*"version"\s*:\s*")[^"]*(")/m, '$10.1.7$2'))
  }
  sh(work, 'add', '-A')
  sh(work, 'commit', '-q', '-m', 'init')
  // Its subject looks like a bump, but it is no bump: nothing may be tagged or counted from it.
  sh(work, 'commit', '-q', '--allow-empty', '-m', 'chore: bump version to 0.1.7')
  mkdirSync(join(work, '.github/workflows'), { recursive: true })
  // The marker the first bump counts from: the commit that added this file (it is gone from the real repo, its history stays).
  writeFileSync(join(work, '.github/workflows/version-bump.yml'), '# marker\n')
  sh(work, 'add', '-A')
  sh(work, 'commit', '-q', '-m', 'Merge: add the workflow')
  sh(work, 'commit', '-q', '--allow-empty', '-m', 'merge after the workflow')
  sh(work, 'push', '-q', 'origin', 'main')
  const script = join(dir, 'step.sh')
  writeFileSync(script, `set -euo pipefail\n${publishScript()}`)
  let runs = 0
  const gitOrigin = (...args: string[]): string => execFileSync('git', ['--git-dir', origin, ...args], { encoding: 'utf8' }).trim()
  return {
    dir, origin, work,
    run: (env = {}) => {
      runs += 1
      const result = spawnSync('bash', [script], {
        cwd: work, encoding: 'utf8',
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, SIM: dir, BUMP_PART: 'minor', GITHUB_RUN_ID: String(runs), GITHUB_RUN_ATTEMPT: '1', GH_TOKEN: 'x', ...env }
      })
      return { status: result.status, out: `${result.stdout}${result.stderr}` }
    },
    land: (message) => {
      sh(work, 'fetch', '-q', 'origin')
      sh(work, 'switch', '-q', '--detach', 'origin/main')
      sh(work, 'commit', '-q', '--allow-empty', '-m', message)
      sh(work, 'push', '-q', 'origin', 'HEAD:main')
    },
    freshCheckout: () => { for (const tag of sh(work, 'tag', '-l').split('\n').filter(Boolean)) sh(work, 'tag', '-d', tag) },
    tagTarget: (tag) => gitOrigin('rev-parse', `${tag}^{commit}`),
    head: () => gitOrigin('rev-parse', 'main'),
    tags: () => gitOrigin('tag', '-l').split('\n').filter(Boolean).sort(),
    branches: () => gitOrigin('branch', '--format=%(refname:short)').split('\n').filter((name) => name !== 'main' && name !== ''),
    version: () => (JSON.parse(gitOrigin('show', 'main:orca-plugin.json')) as { version: string }).version,
    subjects: () => gitOrigin('log', '--first-parent', '--format=%s', 'main').split('\n')
  }
}

/** A commit by the bot on main that bumps the manifests one minor step, as a hand squash-merge or a forgery would leave it. */
function forgeBump(sim: Sim, subject: string, trailer?: string): string {
  sh(sim.work, 'fetch', '-q', 'origin')
  sh(sim.work, 'switch', '-q', '--detach', 'origin/main')
  execFileSync(process.execPath, [join(REPO, 'src/version-bump-cli.ts'), '--part', 'minor', '--root', sim.work], { cwd: sim.work })
  sh(sim.work, '-c', 'user.name=github-actions[bot]', 'commit', '-q', '-a', '-m', subject, ...(trailer ? ['-m', trailer] : []))
  sh(sim.work, 'push', '-q', 'origin', 'HEAD:main')
  return sh(sim.work, 'rev-parse', 'HEAD')
}

function inSim(test: (sim: Sim) => void): () => void {
  return () => {
    const sim = makeSim()
    try { test(sim) } finally { rmSync(sim.dir, { recursive: true, force: true }) }
  }
}

describe('the version-bump step, run against a local remote', { skip: process.platform === 'win32' }, () => {
  it('bumps once for the commits since the workflow was added, tags the merged commit and leaves no branch', inSim((sim) => {
    const result = sim.run()
    assert.equal(result.status, 0, result.out)
    assert.equal(sim.version(), '0.3.0') // the workflow's own merge and the one after it: two steps from 0.1.7
    assert.deepEqual(sim.tags(), ['v0.3.0'])
    assert.equal(sim.subjects()[0], 'chore: bump version to 0.3.0')
    assert.equal(sim.tagTarget('v0.3.0'), sim.head(), 'the tag is on the commit the pull request put on main')
    assert.deepEqual(sim.branches(), [])
  }))

  it('does nothing on a rerun, and one step per new commit afterwards', inSim((sim) => {
    sim.run()
    assert.match(sim.run().out, /already carries the bump/)
    sim.land('another merge')
    sim.land('and one more')
    assert.equal(sim.run().status, 0)
    assert.equal(sim.version(), '0.5.0')
    assert.deepEqual(sim.tags(), ['v0.3.0', 'v0.5.0'])
  }))

  it('counts a commit that slipped in under the bump at the next run', inSim((sim) => {
    sim.run()
    sim.land('merge that comes just before the next bump')
    writeFileSync(join(sim.dir, 'slip'), '')
    assert.equal(sim.run().status, 0)
    assert.equal(sim.version(), '0.4.0') // one step for the merge in front of the run
    assert.equal(sim.run().status, 0) // the slipped one, found by the trailer
    assert.equal(sim.version(), '0.5.0')
    assert.match(sim.run().out, /already carries the bump/)
  }))

  it('tags a bump that lost its tag before it bumps again, and fails while it cannot', inSim((sim) => {
    writeFileSync(join(sim.dir, 'notags'), '')
    const refused = sim.run()
    assert.notEqual(refused.status, 0)
    assert.equal(sim.version(), '0.3.0') // the bump landed
    assert.deepEqual(sim.tags(), []) // but the tag was refused
    sim.land('a merge')
    sim.freshCheckout()
    const stillRefused = sim.run()
    assert.notEqual(stillRefused.status, 0)
    assert.match(stillRefused.out, /has no tag and the tag could not be pushed/)
    assert.equal(sim.version(), '0.3.0', 'nothing moves past an untagged bump')
    rmSync(join(sim.dir, 'notags'))
    sim.freshCheckout()
    assert.equal(sim.run().status, 0)
    assert.deepEqual(sim.tags(), ['v0.3.0', 'v0.4.0'])
  }))

  it('changes nothing and fails when the pull request is refused every time', inSim((sim) => {
    writeFileSync(join(sim.dir, 'refuse'), '99')
    const before = sim.subjects()
    const result = sim.run()
    assert.notEqual(result.status, 0)
    assert.match(result.out, /no bump was made after 3 attempts/)
    assert.deepEqual(sim.subjects(), before)
    assert.deepEqual(sim.tags(), [])
    assert.deepEqual(sim.branches(), [])
  }))

  it('fails and changes nothing when CI fails on the bump commit', inSim((sim) => {
    const before = sim.subjects()
    assert.notEqual(sim.run({ SIM_CI_EXIT: '1' }).status, 0)
    assert.deepEqual(sim.subjects(), before)
    assert.deepEqual(sim.branches(), [])
  }))

  it('tries a merge again while GitHub is not ready, and bumps once', inSim((sim) => {
    writeFileSync(join(sim.dir, 'refuse'), '3') // the merge is refused three times: only the tries inside one attempt can get past that
    const result = sim.run()
    assert.equal(result.status, 0, result.out)
    assert.equal(sim.version(), '0.3.0')
    assert.deepEqual(sim.tags(), ['v0.3.0'])
    assert.equal(sim.subjects().filter((line) => line === 'chore: bump version to 0.3.0').length, 1)
  }))

  it('goes on when the merge landed although the command reported a failure', inSim((sim) => {
    writeFileSync(join(sim.dir, 'lose_response'), '1')
    assert.equal(sim.run().status, 0)
    assert.equal(sim.version(), '0.3.0')
    assert.deepEqual(sim.tags(), ['v0.3.0'])
    assert.equal(sim.subjects().filter((line) => line === 'chore: bump version to 0.3.0').length, 1)
  }))

  it('leaves the pull request and its branch alone when it cannot tell whether the merge landed', inSim((sim) => {
    writeFileSync(join(sim.dir, 'refuse'), '9')
    writeFileSync(join(sim.dir, 'state_unreadable'), '')
    const before = sim.subjects()
    const result = sim.run()
    assert.notEqual(result.status, 0)
    assert.match(result.out, /could not tell whether the bump pull request/)
    assert.deepEqual(sim.subjects(), before)
    assert.equal(sim.branches().length, 1, 'the branch is kept')
  }))

  it('pushes a tag again after a refusal and fails clearly when it stays refused', inSim((sim) => {
    writeFileSync(join(sim.dir, 'tagfails'), '2')
    assert.equal(sim.run().status, 0)
    assert.deepEqual(sim.tags(), ['v0.3.0'])
    const dir = mkdtempSync(join(tmpdir(), 'bump-flow-second-'))
    try {
      writeFileSync(join(sim.dir, 'tagfails'), '99')
      sim.land('one more merge')
      const result = sim.run()
      assert.notEqual(result.status, 0)
      assert.match(result.out, /could not be pushed/)
      assert.equal(sim.version(), '0.4.0', 'main advanced, and the next run tags it first')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  }))

  it('stops when the tag of the latest bump is on another commit', inSim((sim) => {
    writeFileSync(join(sim.dir, 'notags'), '')
    sim.run()
    rmSync(join(sim.dir, 'notags'))
    sim.freshCheckout()
    sh(sim.work, 'tag', '-a', 'v0.3.0', '-m', 'wrong', 'HEAD~1')
    sh(sim.work, 'push', '-q', 'origin', 'refs/tags/v0.3.0')
    sim.freshCheckout()
    sim.land('a merge')
    const result = sim.run()
    assert.notEqual(result.status, 0)
    assert.match(result.out, /tag v0\.3\.0 is on .*not on the bump commit/)
    assert.equal(sim.version(), '0.3.0')
  }))

  it('never tags a commit that only looks like a bump: the one before the workflow, before the first bump', inSim((sim) => {
    assert.equal(sim.run().status, 0)
    assert.deepEqual(sim.tags(), ['v0.3.0'])
  }))

  it('does not take an empty commit with a bump subject for a bump, before the first bump or after one', inSim((sim) => {
    sim.land('a merge')
    sh(sim.work, '-c', 'user.name=github-actions[bot]', 'commit', '-q', '--allow-empty', '-m', 'chore: bump version to 0.1.7')
    sh(sim.work, 'push', '-q', 'origin', 'HEAD:main')
    assert.equal(sim.run().status, 0)
    assert.equal(sim.version(), '0.5.0')
    sh(sim.work, 'fetch', '-q', 'origin')
    sh(sim.work, 'switch', '-q', '--detach', 'origin/main')
    sh(sim.work, '-c', 'user.name=github-actions[bot]', 'commit', '-q', '--allow-empty', '-m', 'chore: bump version to 0.5.0')
    sh(sim.work, 'push', '-q', 'origin', 'HEAD:main')
    sim.land('another merge')
    assert.equal(sim.run().status, 0)
    assert.deepEqual(sim.tags(), ['v0.5.0', 'v0.7.0'].sort())
  }))

  it('takes a hand squash-merged bump (subject with a pull request number) for the last bump and tags it', inSim((sim) => {
    assert.equal(sim.run().status, 0)
    sim.land('a merge')
    const squash = forgeBump(sim, 'chore: bump version to 0.4.0 (#9)')
    sim.freshCheckout()
    sim.land('another merge')
    assert.equal(sim.run().status, 0, 'run')
    assert.equal(sim.tagTarget('v0.4.0'), squash, 'the missing tag is made on the squash commit')
    assert.equal(sim.version(), '0.5.0')
    assert.deepEqual(sim.tags(), ['v0.3.0', 'v0.4.0', 'v0.5.0'])
  }))

  it('stops when a bump says it counted through a commit that cannot be checked', inSim((sim) => {
    assert.equal(sim.run().status, 0)
    forgeBump(sim, 'chore: bump version to 0.4.0', 'Counted-through: 0000000000000000000000000000000000000001')
    sim.freshCheckout()
    sim.land('a merge')
    const before = sim.subjects()
    const result = sim.run()
    assert.notEqual(result.status, 0)
    assert.match(result.out, /counted through/)
    assert.deepEqual(sim.subjects(), before)
  }))

  it('does not take a commit for a bump because of its author and subject alone', inSim((sim) => {
    sim.land('a merge')
    sh(sim.work, '-c', 'user.name=github-actions[bot]', 'commit', '-q', '--allow-empty', '-m', 'chore: bump version to 9.9.9')
    sh(sim.work, 'push', '-q', 'origin', 'HEAD:main')
    const result = sim.run()
    assert.equal(result.status, 0, result.out)
    assert.deepEqual(sim.tags(), ['v0.5.0'], 'counted from the start of the workflow: its merge, the one after, a merge and the decoy')
    assert.equal(sim.version(), '0.5.0')
  }))

  it('stops when the next version already has a tag on the remote', inSim((sim) => {
    sh(sim.work, 'tag', '-a', 'v0.3.0', '-m', 'taken', 'HEAD~1')
    sh(sim.work, 'push', '-q', 'origin', 'refs/tags/v0.3.0')
    sim.freshCheckout()
    const before = sim.subjects()
    const result = sim.run()
    assert.notEqual(result.status, 0)
    assert.match(result.out, /tag v0\.3\.0 already exists/)
    assert.deepEqual(sim.subjects(), before)
  }))
})
