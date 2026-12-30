/**
 * The command guard of the agent plugin (`agent-plugin/mentat/hooks/command-guard.mjs`, rules in
 * `command-guard-rules.mjs`): a Claude Code PreToolUse hook for the Bash tool that refuses a short list of
 * commands inside an Orca session. The rules are a pure function over the command text; the hook file is
 * run here as Claude Code runs it.
 */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { after, describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

interface Refusal {
  rule: string
  reason: string
}
type Judge = (command: string, place: { cwd?: string | null; roots?: string[]; home?: string | null }) => Refusal | null

const HOOK_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'agent-plugin', 'mentat', 'hooks')
const SCRIPT = path.join(HOOK_DIR, 'command-guard.mjs')
const RULES = path.join(HOOK_DIR, 'command-guard-rules.mjs')
const ORCA = { ORCA_CLI_COMMAND: '/x/orca', ORCA_USER_DATA_PATH: '/x' }

// The rules are plain JavaScript that ships in the plugin, with no type file beside it: loaded by its path.
const rules = (await import(pathToFileURL(RULES).href)) as { judgeCommand: Judge; MAX_EXCERPT_CHARS: number }
const WORKTREE = '/work/tree'
const PLACE: Parameters<Judge>[1] = { cwd: WORKTREE, roots: [WORKTREE], home: '/users/me' }
const ruleOf = (command: string, place = PLACE): string | null => rules.judgeCommand(command, place)?.rule ?? null

/** Every command of a table gets the same answer; the message names the ones that did not. */
function expectAll(commands: string[], rule: string | null, place = PLACE): void {
  const wrong = commands.filter((command) => ruleOf(command, place) !== rule).map((command) => `${command} => ${ruleOf(command, place)}`)
  assert.deepEqual(wrong, [], `expected ${rule ?? 'no refusal'}`)
}

describe('command guard rules: skipping hooks', () => {
  it('refuses --no-verify on the git commands that have it, and -n where it means the same', () => {
    expectAll(
      [
        'git commit --no-verify -m x',
        'git commit -m x --no-verify',
        'git commit -n -m x',
        'git commit -anm x',
        'git commit -nam "x"',
        'git commit --no-veri -m x',
        'git push --no-verify',
        'git push origin main --no-verify',
        'git merge --no-verify topic',
        'git pull --no-verify',
        'git rebase --no-verify main',
        'git am --no-verify patch',
        'git am -n patch'
      ],
      'no-verify'
    )
  })

  it('does not take -n for it where -n means something else', () => {
    expectAll(['git push -n origin main', 'git merge -n topic', 'git pull -n', 'git rebase -n main', 'git commit -m n', 'git commit -m -n'], null)
  })

  it('refuses a git call that moves the hooks folder or injects configuration through the environment', () => {
    expectAll(
      [
        'git -c core.hooksPath=/dev/null commit -m x',
        'git -c CORE.HOOKSPATH= commit -m x',
        'git -c user.name=a -c core.hookspath=/tmp/none push',
        'git -C sub -c core.hooksPath=/dev/null commit -m x',
        'git --config-env=core.hooksPath=NOHOOKS commit -m x',
        'git --config-env core.hooksPath=NOHOOKS commit -m x',
        'git -c "$SETTING" commit -m x',
        'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
        'GIT_CONFIG_PARAMETERS="\'core.hooksPath=/dev/null\'" git commit -m x',
        'env GIT_CONFIG_GLOBAL=/tmp/cfg git commit -m x',
        'export GIT_CONFIG_COUNT=1; git commit -m x',
        'GIT_CONFIG_SYSTEM=/tmp/cfg; git push'
      ],
      'hooks-override'
    )
  })

  it('lets other configuration through', () => {
    expectAll(['git -c user.name=a -c user.email=b@c commit -m x', 'git -c core.quotepath=off status', 'git -c user.name="$NAME" commit -m x', 'GIT_EDITOR=true git rebase --continue', 'git config core.hooksPath'], null)
  })
})

describe('command guard rules: forced pushes and hard resets', () => {
  it('refuses every spelling of a forced push', () => {
    expectAll(
      [
        'git push --force',
        'git push -f origin main',
        'git push origin main -f',
        'git push -uf origin main',
        'git push --force-with-lease',
        'git push --force-with-lease=main:abc origin main',
        'git push --forc origin main',
        'git push origin +main',
        'git push origin +refs/heads/a:refs/heads/b',
        'git push origin HEAD "+topic:topic"',
        'git -C ../other push --force'
      ],
      'force-push'
    )
  })

  it('lets an ordinary push through', () => {
    expectAll(['git push', 'git push -u origin feat/x', 'git push origin HEAD:refs/heads/x', 'git push --follow-tags', 'git push origin "$(git branch --show-current)"', 'git push -o ci.skip origin main', 'git push --tags'], null)
  })

  it('refuses git reset --hard and lets the other resets through', () => {
    expectAll(['git reset --hard', 'git reset --hard HEAD~1', 'git reset HEAD~1 --hard', 'git reset -q --hard origin/main', 'git -C sub reset --hard'], 'reset-hard')
    expectAll(['git reset', 'git reset HEAD~1', 'git reset --soft HEAD~1', 'git reset --keep origin/main', 'git reset -- --hard', 'git reset --mixed'], null)
  })
})

describe('command guard rules: the shared stash', () => {
  it('refuses a stash that is not tagged and everything that takes an entry off the stack', () => {
    expectAll(
      [
        'git stash',
        'git stash -u',
        'git stash push',
        'git stash push -u',
        'git stash push -- src/a.ts',
        'git stash save',
        'git stash save work',
        'git stash pop',
        'git stash pop stash@{1}',
        'git stash drop',
        'git stash drop stash@{0}',
        'git stash clear',
        'git stash apply',
        'git stash apply stash@{0}',
        'git stash apply 1',
        'git stash branch topic',
        'git -C sub stash',
        'git stash "$WHAT"'
      ],
      'stash'
    )
  })

  it('lets the tagged recipe through: push with a message, list, show, apply by commit', () => {
    expectAll(
      [
        'git stash push -m session-1234',
        'git stash push -u -m "session 1234"',
        'git stash push -um session-1234',
        'git stash push --message=session-1234 -- src',
        'git stash push --include-untracked --message session-1234',
        'git stash list',
        "git stash list --format='%H %gs'",
        'git stash show -p stash@{0}',
        'git stash show',
        'git stash apply 3f2a9c1',
        'git stash apply 0123456789abcdef0123456789abcdef01234567',
        'git stash apply "$sha"',
        'git stash create',
        'git stash store -m x abc1234'
      ],
      null
    )
  })
})

describe('command guard rules: rm -rf outside the worktree', () => {
  it('refuses every spelling of recursive and forced removal of a path outside the worktree', () => {
    expectAll(
      [
        'rm -rf /tmp/x',
        'rm -fr /tmp/x',
        'rm -r -f /tmp/x',
        'rm -f -r /tmp/x',
        'rm -Rf /tmp/x',
        'rm --recursive --force /tmp/x',
        'rm --force -r /tmp/x',
        'rm -rfv /tmp/x',
        'rm /tmp/x -rf',
        'rm -rf ..',
        'rm -rf ../sibling',
        'rm -rf build/../../sibling',
        'rm -rf .',
        'rm -rf ./',
        'rm -rf /work/tree',
        'rm -rf /work/tree-other',
        'rm -rf /',
        'rm -rf ~',
        'rm -rf ~/x',
        'rm -rf build /tmp/x',
        'rm -rf -- /tmp/x',
        'rm -rf ../*',
        '/bin/rm -rf /tmp/x',
        'cd /tmp && rm -rf x',
        'cd .. && rm -rf x',
        'cd build; cd ../..; rm -rf x'
      ],
      'rm-outside'
    )
  })

  it('refuses a path it cannot judge', () => {
    expectAll(
      [
        'rm -rf $DIR',
        'rm -rf "$DIR/build"',
        'rm -rf "${DIR}"',
        'rm -rf $(cat list)',
        'rm -rf `cat list`',
        'rm -rf {a,../b}',
        'rm -rf ~other/x',
        'cd "$DIR" && rm -rf build',
        'cd && rm -rf build',
        'cd - ; rm -rf build',
        'find . -name node_modules | xargs rm -rf',
        'find . -name node_modules -exec rm -rf {} +',
        'find . -name node_modules -exec rm -rf {} \\;'
      ],
      'rm-unjudged'
    )
  })

  it('lets removal inside the worktree through, and removal that is not both recursive and forced', () => {
    expectAll(
      [
        'rm -rf build',
        'rm -rf ./build dist',
        'rm -rf build/*',
        'rm -rf /work/tree/node_modules',
        'rm -rf src/../build',
        'rm -rf -- -odd-name',
        'rm -rf "dir with spaces"',
        'cd sub && rm -rf build',
        'cd /work/tree/sub && rm -rf ../build',
        '(cd /tmp && ls); rm -rf build',
        'rm -r /tmp/x',
        'rm -f /tmp/x',
        'rm /tmp/x',
        'rm -rf',
        'rmdir /tmp/x'
      ],
      null
    )
    expectAll(['rm -rf ~/work/build'], null, { cwd: '/users/me/work', roots: ['/users/me/work'], home: '/users/me' })
  })

  it('judges a path by the worktree, not by the folder the command runs in', () => {
    const place = { cwd: '/work/tree/sub', roots: [WORKTREE], home: null }
    expectAll(['rm -rf ../build', 'rm -rf build'], null, place)
    expectAll(['rm -rf ../..', 'rm -rf ../../other'], 'rm-outside', place)
  })

  it('judges Windows paths by Windows rules', () => {
    const place = { cwd: 'C:\\work\\tree', roots: ['C:\\work\\tree'], home: 'C:\\Users\\me' }
    expectAll(['rm -rf build', 'rm -rf "C:\\work\\tree\\build"', 'rm -rf c:/WORK/Tree/build', 'rm -rf /c/work/tree/build', 'rm -rf ./build/x'], null, place)
    expectAll(['rm -rf "C:\\work"', 'rm -rf D:/work/tree/build', 'rm -rf /c/other', 'rm -rf ..', 'rm -rf "C:\\work\\tree"', 'rm -rf /tmp/x', 'rm -rf "\\\\server\\share\\x"'], 'rm-outside', place)
  })

  it('has no rule about removal when it is not told where the worktree is', () => {
    expectAll(['rm -rf /tmp/x', 'rm -rf $DIR'], null, { cwd: null, roots: [], home: null })
    expectAll(['rm -rf /tmp/x', 'rm -rf $DIR'], null, { cwd: 'relative', roots: ['relative'], home: null })
  })

  it('takes a path inside any of the session\'s worktrees, and reads a relative path from the folder the command starts in', () => {
    const place = { cwd: '/other/tree/sub', roots: ['/other/tree', WORKTREE], home: null }
    expectAll(['rm -rf build', 'rm -rf ../build', 'rm -rf /work/tree/build', 'rm -rf /other/tree/build'], null, place)
    expectAll(['rm -rf ../..', 'rm -rf /other/tree', 'rm -rf /work/tree', 'rm -rf /work/build', 'cd /work && rm -rf build'], 'rm-outside', place)
    expectAll(['cd /work/tree && rm -rf build'], null, place)
  })
})

describe('command guard rules: the ways a command is wrapped', () => {
  it('sees the command behind chains, pipes, prefixes and wrappers', () => {
    expectAll(
      [
        'cd sub && git push --force',
        'git fetch; git push --force',
        'git fetch || git push --force',
        'git fetch | git push --force',
        'git fetch & git push --force',
        'git fetch\ngit push --force',
        'env GIT_TRACE=1 git push --force',
        'env -i PATH=/usr/bin git push --force',
        'env -u FOO git push --force',
        'command git push --force',
        'command -p git push --force',
        'git -C dir push --force',
        'git --git-dir=.git --work-tree . push --force',
        'git --no-pager -c user.name=a push --force',
        'FOO=bar BAZ="q x" git push --force',
        'sudo git push --force',
        'sudo -u builder -E git push --force',
        'bash -c "git push --force"',
        "sh -c 'git fetch && git push --force'",
        'bash -lc "git push --force"',
        'bash -e -c "git push --force" name',
        'bash -c "bash -c \'git push --force\'"',
        'sudo env X=1 bash -c "cd sub && git push --force"',
        'eval "git push --force"',
        'git push \\\n  --force',
        'git \\\npush --force',
        '/usr/bin/git push --force',
        '"git" push --force',
        '\\git push --force',
        '(git push --force)',
        '{ git push --force; }',
        'if true; then git push --force; fi',
        'for b in a; do git push --force; done',
        '! git push --force',
        'time git push --force',
        'nohup git push --force',
        'timeout 30 git push --force',
        'timeout -k 5 30s git push --force',
        'exec git push --force',
        'echo x > out.txt; git push --force',
        'git status 2>&1 && git push --force',
        'echo $(git push --force)',
        'echo "now: `git push --force`"',
        'x="$(git push --force 2>&1)"',
        'ls | xargs git push --force',
        'git push --force # the last resort',
        'git   push\t--force',
        'doas git push --force',
        'builtin command git push --force',
        'time -p git push --force',
        'setsid nice -n 5 ionice -c 3 stdbuf -oL git push --force',
        'diff <(git push --force) out.txt',
        'git push --for origin main',
        'git push --force-with-l origin main'
      ],
      'force-push'
    )
  })

  it('applies every rule behind a wrapper, not only one', () => {
    assert.equal(ruleOf('cd sub && git commit -n -m x'), 'no-verify')
    assert.equal(ruleOf('bash -c "git reset --hard"'), 'reset-hard')
    assert.equal(ruleOf("sh -c 'git stash'"), 'stash')
    assert.equal(ruleOf('sudo rm -rf /tmp/x'), 'rm-outside')
    assert.equal(ruleOf('bash -c "cd /tmp && rm -rf x"'), 'rm-outside')
    assert.equal(ruleOf('bash -c "cd /tmp"; rm -rf build'), null)
    assert.equal(ruleOf('env -C /tmp rm -rf x'), 'rm-unjudged')
    assert.equal(ruleOf('sudo -D /tmp rm -rf x'), 'rm-unjudged')
  })
})

describe('command guard rules: text that only mentions a refused command', () => {
  it('lets a command through whose words name a refused one without running it', () => {
    expectAll(
      [
        'echo "git push --force"',
        "echo 'git reset --hard'",
        'echo git push --force',
        'printf "%s\\n" "rm -rf /"',
        'grep -- --no-verify file',
        'grep -rn "git stash" docs',
        'grep -n -e --force -e "reset --hard" notes.md',
        'git commit -m "never use --no-verify or git push --force"',
        'git commit -m "explain git reset --hard" -m "and rm -rf /tmp/x and git stash"',
        'git commit --message="--no-verify"',
        'git commit --message "--no-verify"',
        'git commit -am "-n"',
        'git commit -F msg.txt --author "A --no-verify <a@b>"',
        'git log --grep="--force"',
        'git log --oneline -- --no-verify',
        'git grep -n "core.hooksPath"',
        'git show HEAD:docs/force-push.md',
        'gh pr create --title "refuse git push --force" --body "git stash and rm -rf /"',
        'gh issue comment 89 --body "GIT_CONFIG_COUNT=1 is refused"',
        'echo GIT_CONFIG_COUNT=1',
        'ls # git push --force',
        'cat docs/git-push--force.md',
        'git commit -m "x" && echo "do not git push --force"',
        'git merge -m "--no-verify" topic'
      ],
      null
    )
  })

  it('lets the text of a here-document through, in the shape Claude Code writes a commit message', () => {
    expectAll(
      [
        'git commit -m "$(cat <<\'EOF\'\nfix: don\'t allow `git push --force`\n\ngit reset --hard and rm -rf / are refused (see the guard).\nEOF\n)"',
        'cat > notes.md <<EOF\ngit push --force\ngit stash\nEOF',
        'git commit -F - <<-EOF\n\tgit push --force\n\tEOF',
        'cat <<"END" | tee out.txt\nrm -rf /tmp/x\nEND'
      ],
      null
    )
    assert.equal(ruleOf('cat <<EOF\nsome text\nEOF\ngit push --force'), 'force-push', 'a command after the here-document is still judged')
  })

  it('takes a command it cannot read to its end for what it could read, without failing', () => {
    for (const command of ['git commit -m "unfinished', "echo 'unfinished", 'echo $(unfinished', 'echo `unfinished', 'cat <<EOF\nno end', '', '   ', '\\', '$(', '${', ')))', 'a | | b', '\u0000']) {
      assert.doesNotThrow(() => rules.judgeCommand(command, PLACE), command)
    }
    assert.doesNotThrow(() => rules.judgeCommand(`${'bash -c "'.repeat(40)}git status`, PLACE))
    assert.doesNotThrow(() => rules.judgeCommand('('.repeat(20_000), PLACE))
  })
})

describe('command guard rules: what a refusal says', () => {
  const REFUSED: Record<string, string> = {
    'no-verify': 'git commit --no-verify -m x',
    'hooks-override': 'git -c core.hooksPath=/dev/null commit -m x',
    'force-push': 'git push --force',
    'reset-hard': 'git reset --hard',
    stash: 'git stash',
    'rm-outside': 'rm -rf /tmp/x',
    'rm-unjudged': 'rm -rf $DIR'
  }

  it('names the rule and a safe way to go on, for every rule', () => {
    const SAFE: Record<string, RegExp> = {
      'no-verify': /without it.*ask the owner/s,
      'hooks-override': /repository's own hooks.*ask the owner/s,
      'force-push': /Push normally.*ask the owner/s,
      'reset-hard': /Commit.*git restore.*ask the owner/s,
      stash: /git stash push -u -m "<unique-tag>".*git stash list --format='%H %gs'.*git stash apply <sha>/s,
      'rm-outside': /inside the worktree.*ask the owner/s,
      'rm-unjudged': /literal path/
    }
    for (const [rule, command] of Object.entries(REFUSED)) {
      const refusal = rules.judgeCommand(command, PLACE)
      assert.equal(refusal?.rule, rule)
      assert.match(refusal?.reason ?? '', new RegExp(`rule ${rule}\\b`), rule)
      assert.match(refusal?.reason ?? '', SAFE[rule], rule)
    }
  })

  it('quotes no more of the command than a short excerpt, with nothing in it that is not printable', () => {
    const secret = 'S'.repeat(5000)
    const refusal = rules.judgeCommand(`git push --force origin main\u001b[31m ${secret}`, PLACE)
    const fixed = rules.judgeCommand('git push --force', PLACE)
    assert.ok(refusal && fixed)
    assert.ok(rules.MAX_EXCERPT_CHARS <= 80)
    assert.ok(refusal.reason.length <= fixed.reason.length + rules.MAX_EXCERPT_CHARS, `${refusal.reason.length} characters`)
    assert.equal(refusal.reason.includes('S'.repeat(rules.MAX_EXCERPT_CHARS)), false)
    assert.doesNotMatch(refusal.reason, /[\u0000-\u001f\u007f]/)
    assert.match(refusal.reason, /git push --force origin main/)
  })

  it('quotes the part of a chain that was refused, not its start', () => {
    assert.match(rules.judgeCommand('cd sub && npm test && git reset --hard origin/main', PLACE)?.reason ?? '', /"git reset --hard origin\/main"/)
  })
})

describe('the command guard hook as Claude Code runs it', () => {
  const dirs: string[] = []
  after(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
  })
  /** A worktree on disk: a folder with a `.git` entry and a subfolder. */
  function worktree(): string {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-guard-')))
    dirs.push(root)
    fs.writeFileSync(path.join(root, '.git'), 'gitdir: elsewhere\n')
    fs.mkdirSync(path.join(root, 'sub'))
    return root
  }
  const run = (input: unknown, env: Record<string, string>) =>
    spawnSync(process.execPath, [SCRIPT], { input: typeof input === 'string' ? input : JSON.stringify(input), env: { PATH: process.env.PATH ?? '', ...env }, encoding: 'utf8' })
  const bash = (command: string, cwd: string, more: Record<string, unknown> = {}) => ({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, cwd, ...more })

  it('refuses a listed command inside Orca, as the hook protocol asks', () => {
    const result = run(bash('git push --force', worktree()), ORCA)
    assert.equal(result.status, 0)
    assert.equal(result.stderr, '')
    const answer = JSON.parse(result.stdout)
    assert.equal(answer.hookSpecificOutput.hookEventName, 'PreToolUse')
    assert.equal(answer.hookSpecificOutput.permissionDecision, 'deny')
    assert.match(answer.hookSpecificOutput.permissionDecisionReason, /rule force-push/)
  })

  it('says nothing about any other command inside Orca', () => {
    const root = worktree()
    for (const command of ['git push', 'git status', 'rm -rf build', 'echo "git push --force"']) {
      const result = run(bash(command, root), ORCA)
      assert.equal(result.status, 0, command)
      assert.equal(result.stdout, '', command)
    }
  })

  it('refuses nothing outside Orca, so the owner\'s own sessions are not restricted', () => {
    const root = worktree()
    const outside: Record<string, string>[] = [{}, { ORCA_CLI_COMMAND: '/x/orca' }, { ORCA_USER_DATA_PATH: '/x' }, { ORCA_CLI_COMMAND: '', ORCA_USER_DATA_PATH: '/x' }]
    for (const env of outside) {
      for (const command of ['git push --force', 'git reset --hard', 'git stash', 'rm -rf /tmp/x', 'git commit --no-verify -m x']) {
        const result = run(bash(command, root), env)
        assert.equal(result.status, 0, command)
        assert.equal(result.stdout, '', `${command} with ${JSON.stringify(env)}`)
      }
    }
  })

  it('tells inside from outside Orca exactly as the task hook does', () => {
    const test = (file: string): string[] => fs.readFileSync(path.join(HOOK_DIR, file), 'utf8').split('\n').filter((line) => /^const (ORCA_VARIABLES|inOrca) = /.test(line))
    assert.equal(test('block-builtin-tasks.mjs').length, 2)
    assert.deepEqual(test('command-guard.mjs'), test('block-builtin-tasks.mjs'))
  })

  it('finds the worktree from the folder the session works in, and judges rm -rf by it', () => {
    const root = worktree()
    const sub = path.join(root, 'sub')
    assert.equal(run(bash('rm -rf ../build', sub), ORCA).stdout, '', 'a sibling of the folder, inside the worktree')
    assert.match(run(bash('rm -rf ../../x', sub), ORCA).stdout, /rule rm-outside/)
    assert.match(run(bash(`rm -rf ${root}`, sub), ORCA).stdout, /rule rm-outside/, 'the worktree itself')
    assert.equal(run(bash(`rm -rf ${path.join(root, 'build')}`, sub), ORCA).stdout, '')
  })

  it('also takes the worktree of the folder Claude Code was started in, which it names', () => {
    const root = worktree()
    const other = worktree()
    const third = worktree()
    const env = { ...ORCA, CLAUDE_PROJECT_DIR: path.join(root, 'sub') }
    assert.match(run(bash(`rm -rf ${path.join(root, 'build')}`, other), ORCA).stdout, /rule rm-outside/, 'not named: only the worktree the shell is in')
    assert.equal(run(bash(`rm -rf ${path.join(root, 'build')}`, other), env).stdout, '', 'the worktree the session was started in')
    assert.equal(run(bash('rm -rf build', other), env).stdout, '', 'the worktree the shell is in')
    assert.match(run(bash(`rm -rf ${path.join(third, 'build')}`, other), env).stdout, /rule rm-outside/, 'a worktree the session is not in')
    assert.match(run(bash(`cd ${third} && rm -rf build`, other), env).stdout, /rule rm-outside/, 'nor one the command moves into')
  })

  it('reaches the worktree through a link', { skip: process.platform === 'win32' }, () => {
    const root = worktree()
    const link = `${root}-link`
    fs.symlinkSync(root, link)
    dirs.push(link)
    assert.equal(run(bash('rm -rf build', link), ORCA).stdout, '')
    assert.match(run(bash('rm -rf ../x', link), ORCA).stdout, /rule rm-outside/)
  })

  it('leaves every other tool alone, and a Bash call without a command', () => {
    const root = worktree()
    for (const tool of ['Read', 'Write', 'TaskCreate', 'mcp__plugin_mentat_mentat__task_create']) {
      assert.equal(run({ ...bash('git push --force', root), tool_name: tool }, ORCA).stdout, '', tool)
    }
    for (const toolInput of [{}, { command: 7 }, { command: null }, null, 'git push --force']) {
      const result = run({ ...bash('', root), tool_input: toolInput }, ORCA)
      assert.equal(result.status, 0)
      assert.equal(result.stdout, '', JSON.stringify(toolInput))
    }
  })

  it('never stops the agent on input it cannot read', () => {
    for (const input of ['not json', '', '[]', 'null', '"text"', '{"tool_name":"Bash"}']) {
      const result = run(input, ORCA)
      assert.equal(result.status, 0, input)
      assert.equal(result.stdout, '', input)
    }
  })

  it('still refuses the git rules when the input names no folder, and has no rule about removal then', () => {
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' } }
    assert.match(run(input, ORCA).stdout, /rule force-push/)
    assert.equal(run({ ...input, tool_input: { command: 'rm -rf /tmp/x' } }, ORCA).stdout, '')
    assert.equal(run({ ...input, cwd: 'relative/folder', tool_input: { command: 'rm -rf /tmp/x' } }, ORCA).stdout, '')
  })

  it('is registered for the Bash tool, beside the task hook and started the same way', () => {
    const entries = JSON.parse(fs.readFileSync(path.join(HOOK_DIR, 'hooks.json'), 'utf8')).hooks.PreToolUse
    const entry = entries.find((one: { matcher: string }) => one.matcher === 'Bash')
    assert.ok(entry, 'an entry with matcher Bash')
    assert.equal(entry.hooks.length, 1)
    assert.equal(entry.hooks[0].type, 'command')
    assert.equal(entry.hooks[0].command, 'node "${CLAUDE_PLUGIN_ROOT}/hooks/command-guard.mjs"')
    assert.equal(entry.hooks[0].command.replace('command-guard', 'block-builtin-tasks'), entries[0].hooks[0].command)
    assert.equal(entry.hooks[0].timeout, entries[0].hooks[0].timeout)
  })

  it('imports nothing but Node itself and its own rules', () => {
    const imports = (file: string): string[] => [...fs.readFileSync(path.join(HOOK_DIR, file), 'utf8').matchAll(/^import .* from '([^']+)'$/gm)].map((match) => match[1])
    assert.deepEqual(imports('command-guard-rules.mjs').filter((name) => !name.startsWith('node:')), [])
    assert.deepEqual(imports('command-guard.mjs').filter((name) => !name.startsWith('node:')), ['./command-guard-rules.mjs'])
  })
})
