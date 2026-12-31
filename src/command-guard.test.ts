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
type Judge = (command: string, place: { cwd?: string | null; roots?: string[]; home?: string | null; worktrees?: string[]; worktreeAt?: (path: string) => string | null; nestedIn?: (folder: string) => string[] | null }) => Refusal | null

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

  it('reads what is written onto -u and -S as their value, not as more options', () => {
    expectAll(['git commit -uno -m x', 'git commit -unormal -m x', 'git commit -Snobody -m x', 'git commit -auno -m x', 'git merge -Sn topic', 'git commit -u -m x'], null)
    expectAll(['git commit -u -n -m x', 'git commit -nuno -m x', 'git commit -uno -n', 'git commit -S -n -m x'], 'no-verify')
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
        'GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null git commit -m x',
        'GIT_CONFIG_PARAMETERS="\'core.hooksPath=/dev/null\'" git commit -m x',
        'env GIT_CONFIG_GLOBAL=/tmp/cfg git commit -m x',
        'export GIT_CONFIG_COUNT=1; git commit -m x',
        'GIT_CONFIG_SYSTEM=/tmp/cfg; git push'
      ],
      'hooks-override'
    )
  })

  it('refuses setting the hooks folder with git config, and lets reading and unsetting it through', () => {
    expectAll(
      [
        'git config core.hooksPath /dev/null',
        'git config --local core.hookspath .none',
        'git config --global core.hooksPath x',
        'git config --worktree core.hooksPath x',
        'git config --file .git/config core.hooksPath x',
        'git config -f x core.hooksPath y',
        'git config --file=x CORE.HOOKSPATH y',
        'git config set core.hooksPath x',
        'git config set --local core.hooksPath x',
        'git config --add core.hooksPath x',
        'git config --replace-all core.hooksPath x',
        'git -C sub config core.hooksPath x',
        'cd sub && git config core.hooksPath ""'
      ],
      'hooks-override'
    )
    expectAll(
      [
        'git config core.hooksPath',
        'git config --get core.hooksPath',
        'git config --get-all core.hooksPath',
        'git config get core.hooksPath',
        'git config --unset core.hooksPath',
        'git config --unset-all core.hooksPath',
        'git config unset core.hooksPath',
        'git config --list',
        'git config list',
        'git config user.name x',
        'git config --global user.email a@b',
        'git config set user.name core.hooksPath',
        'git config --get-regexp hooks',
        'git config --default x --get core.hooksPath',
      ],
      null
    )
  })

  it('lets other configuration through', () => {
    expectAll(['git -c user.name=a -c user.email=b@c commit -m x', 'git -c core.quotepath=off status', 'GIT_EDITOR=true git rebase --continue', 'git config core.hooksPath'], null)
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
    expectAll(['git push', 'git push -u origin feat/x', 'git push origin HEAD:refs/heads/x', 'git push --follow-tags', 'git push -o ci.skip origin main', 'git push --tags'], null)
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
      ],
      'stash'
    )
  })

  it('refuses a push whose message is empty', () => {
    expectAll(['git stash push -m ""', "git stash push -m ' '", 'git stash push --message=', 'git stash push --message ""', 'git stash push -m', 'git stash push -u --message', "git stash push -um ''"], 'stash')
    expectAll(['git stash push -m "session 1"'], null)
  })

  it('judges the last message of a push, which is the one git takes', () => {
    expectAll(["git stash push -m tag --message=''", 'git stash push --message=tag -m ""', 'git stash push -m tag -m " "', 'git stash push -m tag --message', 'git stash push -um tag -m'], 'stash')
    expectAll(['git stash push --message="" -m tag', "git stash push -m '' -m tag", 'git stash push -m a -m b'], null)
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
        'git stash show',
        'git stash apply 3f2a9c1',
        'git stash apply 0123456789abcdef0123456789abcdef01234567',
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
        'cd .. && rm -rf x'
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
        'rm -rf -- -odd-name',
        'rm -rf "dir with spaces"',
        'cd sub && rm -rf build',
        'cd /work/tree/sub && rm -rf build',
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
    expectAll(['rm -rf /tmp/x', 'rm -rf build'], null, { cwd: null, home: null })
  })

  it('refuses every removal for a session that is in no worktree', () => {
    for (const roots of [[], ['relative']]) {
      const place = { cwd: '/users/me', roots, home: '/users/me' }
      expectAll(['rm -rf /tmp/x', 'rm -rf Documents', 'rm -rf /users/me/x', 'rm -rf ~/x', 'cd /tmp && rm -rf x'], 'rm-outside', place)
      expectAll(['rm -rf $DIR'], 'rm-unjudged', place)
      expectAll(['rm -r Documents', 'rm -rf'], null, place)
    }
    expectAll(['rm -rf /tmp/x'], 'rm-outside', { cwd: null, roots: [], home: null })
    expectAll(['rm -rf Documents'], 'rm-unjudged', { cwd: null, roots: [], home: null })
  })

  it('trusts a cd only for what is joined to it by &&: after anything else the folder is not known', () => {
    expectAll(
      [
        'cd missing; rm -rf ../build',
        'cd sub; rm -rf x',
        'cd sub\nrm -rf x',
        'cd sub || rm -rf x',
        'cd sub | rm -rf x',
        'cd sub & rm -rf x',
        'if cd sub; then rm -rf x; fi',
        'cd sub || (rm -rf x)',
        'cd sub || echo $(rm -rf x)',
        '! cd sub && rm -rf x',
        'cd sub && true; rm -rf x',
        'cd sub && make\nrm -rf x',
        'cd sub || exit 1; rm -rf x',
        'cd build; cd ../..; rm -rf x',
        'pushd sub; rm -rf x',
        'pushd sub && rm -rf x',
        'cd sub && popd && rm -rf x',
        'cd sub && (true); rm -rf x'
      ],
      'rm-unjudged'
    )
    expectAll(['cd sub && rm -rf build', 'cd sub && make && rm -rf build', 'cd sub &&\n  rm -rf build', 'cd sub; rm -rf /work/tree/build', 'cd sub && cd deeper && rm -rf build'], null)
  })

  it('takes the folder of an rm -rf for certain only after plain cds joined to it by an unbroken chain of &&', () => {
    expectAll(
      [
        'true | cd sub && rm -rf build',
        'echo | cd a/b && rm -rf x',
        'true || cd sub && rm -rf build',
        'true |& cd sub && rm -rf build',
        'true & cd sub && rm -rf build',
        'cd /tmp && cd /work/tree; rm -rf build',
        'cd /tmp && cd /work/tree\nrm -rf build',
        'cd .; rm -rf build',
        'cd /work/tree; rm -rf build',
        'cd sub; cd /work/tree/sub && rm -rf build',
        '(cd /tmp && ls); rm -rf build',
        '(cd sub) && rm -rf build',
        'x=$(cd /tmp && ls); rm -rf build',
        'cd sub && x=$(cd /tmp && ls) && rm -rf build',
        'echo `cd sub` && rm -rf build',
        'if true; then cd sub && rm -rf build; fi',
        'for d in a b; do cd sub && rm -rf build; done',
        'while true; do rm -rf build; cd ..; done',
        'until false; do rm -rf build && cd ..; done',
        '{ cd sub && rm -rf build; }',
        'f() { cd ..; }; f; rm -rf build',
        'function f { cd ..; }; f && rm -rf build',
        'source env.sh && rm -rf build',
        '. ./env.sh; rm -rf build',
        'cd sub && source env.sh && rm -rf build',
        'cd sub && rm -rf ../build',
        'cd /work/tree/sub && rm -rf ../build',
        'rm -rf sub/../build',
        'rm -rf src/../build',
        'rm -rf build/../../sibling',
        'rm -rf /work/tree/sub/../build',
        'CDPATH=/tmp cd sub && rm -rf build',
        'export CDPATH=/tmp; cd sub && rm -rf build',
        'cd s* && rm -rf build',
        'cd sub? && rm -rf build',
        'cd {a,b} && rm -rf build',
        'true || eval "cd sub" && rm -rf build',
        'cd sub | cat && rm -rf build'
      ],
      'rm-unjudged'
    )
    expectAll(['for f in a b; do rm -rf build; done', 'if true; then rm -rf build; fi', 'while read f; do rm -rf build; done', '(ls); rm -rf build', 'ls | cat; rm -rf build', 'rm -rf ./build', 'rm -rf sub/./build'], null)
    expectAll(['rm -rf ../sibling', 'rm -rf ../../x', 'cd .. && rm -rf x', 'cd ../.. && rm -rf x'], 'rm-outside')
    const atHome = { cwd: '/users/me/work', roots: ['/users/me/work'], home: '/users/me' }
    expectAll(['HOME=/tmp; rm -rf ~/work/build', 'export HOME=/tmp && rm -rf ~/work/build', 'env HOME=/tmp rm -rf ~/work/build'], 'rm-unjudged', atHome)
    expectAll(['rm -rf ~/work/build', 'cd ~/work/sub && rm -rf build'], null, atHome)
  })

  it('carries an unknown folder into the shell that find starts beside each match', () => {
    expectAll(["find /tmp/example -execdir sh -c 'rm -rf build' \\;", 'find . -okdir rm -rf build \\;', "find . -execdir bash -c 'cd sub && rm -rf build' \\;", 'find . -execdir rm -rf build +'], 'rm-unjudged')
    expectAll(["find . -exec sh -c 'rm -rf build' \\;", "find . -execdir sh -c 'rm -rf /work/tree/build' \\;"], null)
  })

  it('keeps the folder unknown through a subshell or a substitution that moves by itself', () => {
    expectAll(['cd "$DIR" && x=$(cd /work/tree && ls) && rm -rf build', 'cd "$DIR" && (cd /work/tree && ls) && rm -rf build', 'cd "$DIR" && echo `cd /work/tree` && rm -rf build'], 'rm-unjudged')
  })

  it('leaves the shell where it is after a program was started in another folder', () => {
    expectAll(['env -C /tmp true; rm -rf build', 'sudo -D /tmp true && rm -rf build', 'env --chdir=/tmp ls && rm -rf build'], null)
    expectAll(['env -C /tmp rm -rf x', 'sudo -D /tmp rm -rf x', 'env --chdir /tmp rm -rf x', 'sudo --chdir=/tmp rm -rf x'], 'rm-unjudged')
  })

  it('follows a cd that eval runs in the shell itself, and none that a shell of its own runs', () => {
    expectAll(['eval "cd /tmp" && rm -rf x', "eval 'cd ..' && rm -rf x", 'command cd /tmp && rm -rf x', 'builtin cd /tmp && rm -rf x'], 'rm-outside')
    expectAll(['eval "$SETUP" && rm -rf build', 'eval "cd sub; true" && rm -rf build'], 'rm-unjudged')
    expectAll(['eval "echo hi" && rm -rf build'], null)
  })

  it('refuses a worktree folder itself and what holds one, also when another worktree holds it', () => {
    const place = { cwd: '/work/tree', roots: ['/work/tree/nested', '/work/tree'], home: null }
    expectAll(['rm -rf /work/tree/nested', 'rm -rf nested', 'rm -rf nested/', 'rm -rf /work/tree', 'rm -rf /work', 'rm -rf .', 'rm -rf /'], 'rm-outside', place)
    expectAll(['rm -rf /work/tree/nested/x', 'rm -rf nested/x', 'rm -rf build', 'rm -rf nested-other'], null, place)
    expectAll(['rm -rf /work/tree/nested'], 'rm-outside', { ...place, roots: ['/work/tree', '/work/tree/nested'] })
  })

  it('takes a path inside another worktree of the session\'s repository, which it is told by a look-up', () => {
    const others = ['/work/other', '/work/tree/.worktrees/a']
    const worktreeAt = (target: string): string | null => [...others, '/work/tree'].reverse().find((root) => target === root || target.startsWith(`${root}/`)) ?? (target.startsWith('/work/lying/') ? '/work/elsewhere' : null)
    const place = { cwd: '/work/tree', roots: ['/work/tree'], home: null, worktrees: ['/work/tree', ...others], worktreeAt }
    expectAll(['rm -rf /work/other/build', 'cd /work/other && rm -rf build', 'cd /work/other/sub && rm -rf build x', 'rm -rf .worktrees/a/build', 'rm -rf /work/tree/.worktrees/a/build', 'rm -rf .github', 'rm -rf sub/.gitx'], null, place)
    expectAll(
      [
        'rm -rf /work/other',
        'rm -rf /work/other/',
        'cd /work/other && rm -rf .',
        'rm -rf /work/tree/.worktrees',
        'rm -rf .worktrees',
        'rm -rf .worktrees/a',
        'rm -rf /work/other/.git',
        'rm -rf /work/other/.git/worktrees/x',
        'rm -rf .git',
        'rm -rf .git/hooks',
        'rm -rf sub/.git',
        'rm -rf sub/.git/objects',
        'cd .git && rm -rf hooks',
        'rm -rf /work/stranger/build',
        'rm -rf /work/lying/build',
        'rm -rf /work',
        'rm -rf build /work/other'
      ],
      'rm-outside',
      place
    )
    expectAll(['cd /work/other; rm -rf build', 'cd /work/other && rm -rf $X'], 'rm-unjudged', place)
    expectAll(['rm -rf /work/other', 'cd /work/other && rm -rf .'], 'rm-outside', { ...place, worktrees: [] })
    expectAll(['rm -rf /work/other/build'], null, { ...place, worktrees: [] })
    expectAll(['rm -rf /work/other/build'], 'rm-outside', { ...place, worktreeAt: undefined })
    expectAll(['rm -rf /work/other/build'], 'rm-outside', { ...place, worktreeAt: () => { throw new Error('unreadable') } })
    const windows = { cwd: 'C:\\work\\tree', roots: ['C:\\work\\tree'], home: null, worktrees: ['C:\\work\\tree', 'C:\\work\\other'], worktreeAt: (target: string) => (target.toLowerCase().startsWith('c:\\work\\other') ? 'C:\\work\\other' : null) }
    expectAll(['rm -rf /c/work/other/build', 'rm -rf "C:\\work\\other\\build"', 'cd /c/work/other && rm -rf build'], null, windows)
    expectAll(['rm -rf /c/work/other', 'rm -rf "C:\\WORK\\OTHER"', 'rm -rf .GIT', 'rm -rf /c/work/other/.Git/x', 'rm -rf /c/work/third/build'], 'rm-outside', windows)
  })

  it('judges a pattern by what it can match: a worktree, a folder that holds one, a repository, .git', () => {
    const worktrees = ['/work/tree', '/work/tree/.worktrees/a', '/work/tree/deep/x/wt']
    const worktreeAt = (target: string): string | null => [...worktrees].reverse().find((root) => target === root || target.startsWith(`${root}/`)) ?? null
    const nestedIn = (parent: string): string[] | null => (parent === '/work/tree/vendor' ? ['clone'] : parent === '/work/tree/unreadable' ? null : [])
    const place = { cwd: '/work/tree', roots: ['/work/tree'], home: null, worktrees, worktreeAt, nestedIn }
    expectAll(
      [
        'rm -rf .worktrees/*',
        'rm -rf .worktrees/a*',
        'rm -rf .worktrees/?',
        'rm -rf /work/tree/.worktrees/*',
        'cd .worktrees && rm -rf *',
        'rm -rf .*',
        'rm -rf .g*',
        'rm -rf .gi?',
        'rm -rf .G*',
        'rm -rf sub/.g*',
        'rm -rf sub/.*',
        'rm -rf d*',
        'rm -rf *',
        'rm -rf ./*',
        'rm -rf vendor/*',
        'rm -rf vendor/c*',
        'rm -rf vendor/clon?',
        'rm -rf ../*',
        'rm -rf /tmp/*',
        'rm -rf /work/tr*',
        'rm -rf build *'
      ],
      'rm-outside',
      place
    )
    expectAll(['rm -rf */build', 'rm -rf .worktrees/*/build', 'rm -rf sub*/x', 'rm -rf unreadable/*', 'rm -rf build/[[:alpha:]]*', 'rm -rf build/{a,b}', 'shopt -s dotglob; rm -rf build/*', 'shopt -s dotglob && rm -rf build/*', 'GLOBIGNORE=x; rm -rf build/*', 'cd sub && rm -rf ../b*'], 'rm-unjudged', place)
    expectAll(
      ['rm -rf build/*', 'rm -rf *.log', 'rm -rf build/*.o dist/?', 'rm -rf "build/*"', "rm -rf '.g*'", 'rm -rf \\*', 'rm -rf vendor/x*', 'rm -rf .worktrees/a/*', 'rm -rf .worktrees/b*', 'cd sub && rm -rf *', 'rm -rf deep/x/wt/*', 'rm -rf g*', 'rm -rf *git'],
      null,
      place
    )
    expectAll(['rm -rf *', 'rm -rf build/*', 'rm -rf .worktrees/*'], null, { ...place, worktrees: ['/work/tree'], nestedIn: () => [] })
    expectAll(['rm -rf build/*', 'rm -rf *'], 'rm-unjudged', { ...place, worktrees: ['/work/tree'], nestedIn: () => { throw new Error('unreadable') } })
    expectAll(['rm -rf *', 'rm -rf build/*'], null, PLACE)
    expectAll(['rm -rf .*', 'rm -rf .g*', 'rm -rf ../*'], 'rm-outside', PLACE)
    const windows = { cwd: 'C:\\work\\tree', roots: ['C:\\work\\tree'], home: null, worktrees: ['C:\\work\\tree', 'C:\\work\\tree\\Trees\\A'] }
    expectAll(['rm -rf trees/*', 'rm -rf TREES/a*', 'rm -rf t*', 'rm -rf .GI*'], 'rm-outside', windows)
    expectAll(['rm -rf build/*', 'rm -rf trees/b*'], null, windows)
  })

  it('does not put a path without a drive onto a drive when the folder is unknown', () => {
    const place = { cwd: 'C:\\work\\tree', roots: ['C:\\work\\tree'], home: null }
    expectAll(['cd "$X" && rm -rf /work/tree/build', 'cd sub; rm -rf /work/tree/build', 'cd "$X" && rm -rf "\\work\\tree\\build"'], 'rm-unjudged', place)
    expectAll(['rm -rf /work/tree/build', 'cd sub && rm -rf /work/tree/build'], null, place)
  })

  it('reads a bare drive of Git Bash as the drive, from a subfolder too', () => {
    const place = { cwd: 'C:\\work\\tree\\sub', roots: ['C:\\work\\tree'], home: null }
    expectAll(['rm -rf /c', 'rm -rf /c/', 'rm -rf /C', 'rm -rf /c/work', 'rm -rf /d'], 'rm-outside', place)
    expectAll(['rm -rf /c/work/tree/build', 'rm -rf build', 'rm -rf ../build'], null, place)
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

  it('reads the options of a wrapper from the left, a value written onto its option included', () => {
    expectAll(['sudo -uroot git push --force', 'sudo -Eubuilder git push --force', 'env -uFOO git push --force', 'nice -n5 git push --force', 'timeout -k5 30 git push --force', "xargs -d'\\n' git push --force", 'xargs -I{} git push --force'], 'force-push')
    assert.equal(ruleOf('sudo -ubuilder rm -rf /tmp/x'), 'rm-outside')
    assert.equal(ruleOf("find . | xargs -d'\\n' rm -rf"), 'rm-unjudged')
    assert.equal(ruleOf('sudo -uD rm -rf build'), null, 'a user called D is no change of folder')
  })

  it('takes a quoted assignment after env and export for one', () => {
    assert.equal(ruleOf('env "GIT_SSH_COMMAND=ssh -i k" git push --force'), 'force-push')
    assert.equal(ruleOf('env "GIT_CONFIG_COUNT=1" git commit -m x'), 'hooks-override')
    assert.equal(ruleOf('export "GIT_CONFIG_COUNT=1"; git commit -m x'), 'hooks-override')
    assert.equal(ruleOf("export 'GIT_CONFIG_GLOBAL'=/tmp/x"), 'hooks-override')
    assert.equal(ruleOf('"GIT_CONFIG_COUNT=1" git commit -m x'), null, 'in front of a command a quoted one is the name of a program')
  })

  it('ends a quoted backtick substitution at its backtick, after a redirection too', () => {
    expectAll(['echo "`cat x 2>/dev/null`"; git push --force', 'echo "`cat <x`"; git push --force', 'x=`cat x >out`; git push --force', 'echo "`cat x 2>/dev/null`" && echo "`ls`"; git push --force'], 'force-push')
    expectAll(['echo "`cat x 2>/dev/null`"; git push', 'echo "`echo git push >/dev/null`"'], null)
    // Refused since delta review 2: a text with a backtick or `case`, or not read to its end, counts every name in it.
    expectAll(['echo "`echo git push --force >/dev/null`"'], 'not-read')
    assert.equal(ruleOf('echo "`git push --force 2>/dev/null`"'), 'force-push')
  })

  it('does not take a shift in arithmetic for a here-document', () => {
    expectAll(['echo $((1<<4))\ngit push --force', '((x = 1 << 4))\ngit push --force', 'echo $(( (1<<2) + 1 ))\ngit push --force', 'x=$((y<<EOF))\ngit push --force\nEOF'], 'force-push')
    expectAll(['echo $((1<<4))\ngit push', '((x = 1 << 4)); echo "git push --force"'], null)
    assert.equal(ruleOf('((git fetch) && git push --force)'), 'force-push', 'two brackets written together are still read')
    assert.equal(ruleOf('echo $((git push --force) | (cat))'), 'force-push', 'and a substitution that starts with a bracket')
  })

  it('judges every command find is told to run', () => {
    assert.equal(ruleOf('find . -exec echo {} \\; -exec rm -rf /tmp/x \\;'), 'rm-outside')
    assert.equal(ruleOf('find . -exec echo {} \\; -execdir git push --force \\;'), 'force-push')
    assert.equal(ruleOf('find . -ok echo {} \\; -okdir git stash \\;'), 'stash')
    assert.equal(ruleOf('find . -exec echo {} + -exec grep -l x {} +'), null)
  })

  it('applies every rule behind a wrapper, not only one', () => {
    assert.equal(ruleOf('cd sub && git commit -n -m x'), 'no-verify')
    assert.equal(ruleOf('bash -c "git reset --hard"'), 'reset-hard')
    assert.equal(ruleOf("sh -c 'git stash'"), 'stash')
    assert.equal(ruleOf('sudo rm -rf /tmp/x'), 'rm-outside')
    assert.equal(ruleOf('bash -c "cd /tmp && rm -rf x"'), 'rm-outside')
    assert.equal(ruleOf('bash -c "cd /tmp"; rm -rf build'), 'rm-unjudged')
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
        'cat > notes.md <<EOF\ngit push --force\ngit stash\nEOF',
        'git commit -F - <<-EOF\n\tgit push --force\n\tEOF',
        'cat <<"END" | tee out.txt\nrm -rf /tmp/x\nEND'
      ],
      null
    )
    assert.equal(ruleOf('cat <<EOF\nsome text\nEOF\ngit push --force'), 'force-push', 'a command after the here-document is still judged')
    // Refused since delta review 2: a text with a backtick or `case`, or not read to its end, counts every name in it.
    assert.equal(ruleOf('git commit -m "$(cat <<\'EOF\'\nfix: don\'t allow `git push --force`\nEOF\n)"'), 'not-read', 'a message with a backtick that names a refused command')
  })

  it('judges what a here-document runs when its end word is not quoted', () => {
    assert.equal(ruleOf('cat <<EOF\n$(git reset --hard)\nEOF'), 'reset-hard')
    assert.equal(ruleOf('cat <<EOF\ntext `git push --force` text\nEOF'), 'force-push')
    assert.equal(ruleOf('cat <<-EOF\n\tnow: $(git stash)\n\tEOF'), 'stash')
    expectAll(['cat <<"EOF"\n`git status`\nEOF', 'cat <<EOF\n$(date) $((1<<2))\nEOF'], null)
    assert.equal(ruleOf('cat <<EOF\n$(date)\nEOF\ngit push --force'), 'force-push')
    // Refused since delta review 2: a text with a backtick or `case`, or not read to its end, counts every name in it.
    assert.equal(ruleOf('cat <<"EOF"\n`git push --force`\nEOF'), 'not-read')
  })

  it('takes a command it cannot read to its end for what it could read, without failing', () => {
    for (const command of ["echo 'unfinished", 'echo $(unfinished', 'echo `unfinished', 'cat <<EOF\nno end', '', '   ', '\\', '$(', '${', ')))', 'a | | b', '\u0000']) {
      assert.doesNotThrow(() => rules.judgeCommand(command, PLACE), command)
    }
    assert.doesNotThrow(() => rules.judgeCommand(`${'bash -c "'.repeat(40)}git status`, PLACE))
    assert.doesNotThrow(() => rules.judgeCommand('('.repeat(20_000), PLACE))
  })

  it('reads ${ } with its quotes, and judges what it runs', () => {
    assert.equal(ruleOf('echo "${X:-$(git reset --hard)}"'), 'reset-hard')
    assert.equal(ruleOf('echo ${X:-`git push --force`}'), 'force-push')
    assert.equal(ruleOf('echo "${X:+"$(git stash)"}"'), 'stash')
    expectAll(['echo "${x:-"}"}"; git push --force', 'echo "${x:-\\}}"; git push --force', "echo ${x:-'}'}; git push --force", 'echo ${x:-"a}b"} && git push --force', 'echo ${a[@]} ${#b} ${c//x/y}; git push --force', 'echo "${x:-${y:-}}"; git push --force'], 'force-push')
    expectAll(['echo ${#arr[@]} ${x//a/b} ${x:0:3} "${y%%.*}"', 'echo "${x:-"}"}"; git push'], null)
  })

  it('ends a here-document at the bracket that closes the substitution it is in', () => {
    assert.equal(ruleOf('echo $(cat <<EOF\ntext\nEOF) && git push --force'), 'force-push')
    assert.equal(ruleOf('x=$(cat <<EOF\ntext\nEOF)\ngit reset --hard'), 'reset-hard')
    assert.equal(ruleOf('x=`cat <<EOF\ntext\nEOF`; git stash'), 'stash')
    assert.equal(ruleOf('x=$(cat <<EOF\nsome text\nEOF)\necho done'), null)
  })
})

describe('command guard rules: a command that could not be read to its end', () => {
  it('refuses one that names what a rule refuses, and says to run that part alone', () => {
    expectAll(
      [
        'echo "unfinished; git push --force',
        'echo ${x; git push --force',
        'echo $(ls; echo "a) ; git stash pop',
        'rm -rf build/!(keep)',
        'ls @(a|b) "&& git commit --no-verify -m x',
        "git push $'\\cM--force'",
        "echo $'\\cA'; echo \"rm -rf /tmp/x",
        'case $x in a) echo "git config core.hooksPath $y;; esac',
        'echo $(case x in x) git push --force ;; esac)',
        'echo "git push --force" $(ls',
        'echo "git stash" `ls',
        'x=`case a in a) echo 1;; esac`; echo "rm -rf /tmp/x"',
        'cat <<EOF\ntext\nGIT_CONFIG_COUNT=1 git commit',
        `${'('.repeat(300)}echo "rm -rf /tmp/x"`,
        Array.from({ length: 12 }).reduce<string>((inner) => `bash -c ${JSON.stringify(inner)}`, 'git push --force')
      ],
      'not-read'
    )
    assert.equal(ruleOf(Array.from({ length: 6 }).reduce<string>((inner) => `bash -c ${JSON.stringify(inner)}`, 'git push --force')), 'force-push')
    assert.match(rules.judgeCommand('echo "unfinished; git push --force', PLACE)?.reason ?? '', /rule not-read\b.*plain command of its own/s)
  })

  it('still refuses by the rule itself what it did read', () => {
    assert.equal(ruleOf('git push --force; echo "unfinished'), 'force-push')
    assert.equal(ruleOf('case x in a) git push --force;; esac'), 'force-push')
    assert.equal(ruleOf('echo $(git stash'), 'stash')
    assert.equal(ruleOf('echo `ls; git reset --hard'), 'reset-hard')
    assert.equal(ruleOf('x=`case a in a) echo 1;; esac` && git push --force'), 'force-push')
    assert.equal(ruleOf("git push $'\\x2d\\x2dforce'"), 'force-push')
    assert.equal(ruleOf("rm $'\\x2drf' $'\\057tmp\\u002fx'"), 'rm-outside')
  })

  it('lets one through that names nothing a rule refuses, and refuses one that names it anywhere, quoted text included', () => {
    // Refused since delta review 2: a text with a backtick or `case`, or not read to its end, counts every name in it.
    expectAll(["echo 'git push --force' \"unfinished", "echo 'rm -rf /' $(ls", "cat <<'EOF'\ngit push --force\nEOF\necho \"unfinished", 'echo "unfinished # git stash'], 'not-read')
    expectAll(
      [
        'echo "unfinished',
        'case x in a) echo hi;; esac',
        "echo $'\\cA'",
        'ls build/!(keep)',
      ],
      null
    )
  })

  it('reads the escapes it knows in $\'...\' and does not call the command unread for them', () => {
    assert.equal(ruleOf("git commit -m $'line one\\nline two\\tand three'"), null)
    assert.equal(ruleOf("git push $'--force'"), 'force-push')
    assert.equal(ruleOf("echo $'it\\'s' && git push --force"), 'force-push')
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
    'rm-unjudged': 'rm -rf $DIR',
    'not-read': 'echo "unfinished; git push --force'
  }

  it('names the rule and a safe way to go on, for every rule', () => {
    const SAFE: Record<string, RegExp> = {
      'no-verify': /without it.*ask the owner/s,
      'hooks-override': /repository's own hooks.*ask the owner/s,
      'force-push': /Push normally.*ask the owner/s,
      'reset-hard': /Commit.*git restore.*ask the owner/s,
      stash: /git stash push -u -m "<unique-tag>".*git stash list --format='%H %gs'.*git stash apply <sha>/s,
      'rm-outside': /inside a worktree.*ask the owner/s,
      'rm-unjudged': /literal path/,
      'not-read': /plain command of its own/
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
  const folder = (): string => {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mentat-guard-')))
    dirs.push(dir)
    return dir
  }
  /** The main worktree of a repository on disk, as git lays it out: a folder with a `.git` folder, and a subfolder. */
  function worktree(): string {
    const root = folder()
    fs.mkdirSync(path.join(root, '.git'))
    fs.writeFileSync(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    fs.mkdirSync(path.join(root, 'sub'))
    return root
  }
  /** Whether the folders these tests make are inside a repository of the machine's own, which would be theirs too. */
  const tempIsInRepository = (): boolean => {
    for (let dir = fs.realpathSync(os.tmpdir()); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git', 'HEAD')) || fs.statSync(path.join(dir, '.git'), { throwIfNoEntry: false })?.isFile()) return true
      if (path.dirname(dir) === dir) return false
    }
  }
  /** A second worktree of the repository `main`, as `git worktree add` lays it out; `how` damages it. */
  function linked(main: string, how: 'whole' | 'no-commondir' | 'no-gitdir' | 'relative' = 'whole', at?: string): string {
    const root = at ?? folder()
    fs.mkdirSync(root, { recursive: true })
    const name = path.basename(root)
    const gitDir = path.join(main, '.git', 'worktrees', name)
    if (how !== 'no-gitdir') fs.mkdirSync(gitDir, { recursive: true })
    if (how !== 'no-gitdir') fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/topic\n')
    if (how === 'whole' || how === 'relative') fs.writeFileSync(path.join(gitDir, 'commondir'), '../..\n')
    if (how !== 'no-gitdir') fs.writeFileSync(path.join(gitDir, 'gitdir'), `${how === 'relative' ? path.relative(gitDir, path.join(root, '.git')) : path.join(root, '.git')}\n`)
    fs.writeFileSync(path.join(root, '.git'), `gitdir: ${how === 'relative' ? path.relative(root, gitDir) : gitDir}\n`)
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

  it('lets the commands an agent types every day through the real hook', () => {
    const root = worktree()
    const daily = [
      `git commit -m "$(cat <<'EOF'\nfix: handle the empty case\n\nCo-Authored-By: Someone <x@example.com>\nEOF\n)"`,
      "git log --format='%h %s'",
      'git log --oneline -5',
      'git diff main...HEAD',
      'git show HEAD~1:src/a.ts',
      'git stash push -u -m "tag"',
      'rm -rf node_modules dist',
      `git -C ${root} status`,
      `git commit -m "it's a {draft}"`,
      "git log -S'case'",
      'git commit -m "fix: handle the empty case"',
      'git grep "case"',
      'git log --grep="edge case"',
      'git add src/case/index.ts',
      'rm src/case/index.ts',
      "git commit -m 'Match `\\d+` in ids'",
      "git commit -m 'Fix `foo` in C:\\src and `bar`'",
      "echo `date` && printf 'a\\n' && git status && echo `pwd`",
      'git commit -m "rename \\`parse\\` helper"',
      'git log @{u}..HEAD',
      'git diff @{u}...HEAD',
      'git diff HEAD@{1}..HEAD',
      'git rev-list --count @{upstream}..',
      'git show HEAD@{1}:a,b.txt',
      '{ git status; git diff; } > out.txt',
      'test -d .git || { echo none; git init; }',
      '{ echo "$x"; }',
      'git add -A && git commit -m "$MSG" && git push origin main',
      'git status --short | head -5',
      'git fetch origin && git merge --ff-only origin/main',
      'git branch --show-current',
      'git worktree add .worktrees/x -b feat/x origin/main',
      'git checkout -b feat/x',
      'git push -u origin feat/x',
      'git diff --stat HEAD~3',
      'git rebase origin/main',
      'cd sub && git status',
      'npm test 2>&1 | tail -20',
      'rm -f build/*.o',
      'rm -rf build && npm run build'
    ]
    for (const command of daily) {
      const result = run(bash(command, root), ORCA)
      assert.equal(result.status, 0, command)
      assert.equal(result.stdout, '', command)
    }
    const refused: [string, RegExp][] = [
      ['git commit -m {x,-}n', /rule not-read/],
      ["git commit -m $(printf 'x -%s' n)", /rule not-read/],
      ["echo $'\\c''; g$()it pu$()sh --fo$()rce", /rule not-read/],
      ['git -c $"include.path=/tmp/c" commit -m x', /rule hooks-override/],
      ['case $x in a) git push --force;; esac', /rule force-push/],
      ['{ git push --force; }', /rule force-push/]
    ]
    for (const [command, rule] of refused) {
      const result = run(bash(command, root), ORCA)
      assert.match(JSON.parse(result.stdout).hookSpecificOutput.permissionDecisionReason, rule, command)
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
    assert.deepEqual(test('command-guard-place.mjs'), test('block-builtin-tasks.mjs'))
  })

  it('finds the worktree from the folder the session works in, and judges rm -rf by it', () => {
    const root = worktree()
    const sub = path.join(root, 'sub')
    assert.equal(run(bash('rm -rf ../build', sub), ORCA).stdout, '', 'a sibling of the folder, inside the worktree')
    assert.match(run(bash('rm -rf ../../x', sub), ORCA).stdout, /rule rm-outside/)
    assert.match(run(bash(`rm -rf ${root}`, sub), ORCA).stdout, /rule rm-outside/, 'the worktree itself')
    assert.equal(run(bash(`rm -rf ${path.join(root, 'build')}`, sub), ORCA).stdout, '')
  })

  it('also takes the worktree Claude Code was started in, and the shell\'s only when it is of the same repository', () => {
    const main = worktree()
    const second = linked(main)
    const stranger = worktree()
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: path.join(main, 'sub') }
    assert.equal(run(bash(`rm -rf ${path.join(main, 'build')}`, stranger), started).stdout, '', 'the worktree the session was started in, from anywhere')
    assert.equal(run(bash('rm -rf build', second), started).stdout, '', 'a second worktree of the same repository that the shell is in')
    assert.equal(run(bash('rm -rf build', path.join(second, 'sub')), started).stdout, '', 'and a subfolder of it')
    assert.equal(run(bash('rm -rf build', linked(main, 'relative')), started).stdout, '', 'one whose git folder is named by a relative path')
    assert.equal(run(bash(`rm -rf ${path.join(second, 'build')}`, main), { ...ORCA, CLAUDE_PROJECT_DIR: path.join(second, 'sub') }).stdout, '', 'started in the second worktree, the shell in the main one')
    assert.match(run(bash('rm -rf build', stranger), started).stdout, /rule rm-outside/, 'a worktree of another repository that the shell is in')
    assert.match(run(bash(`rm -rf ${path.join(stranger, 'build')}`, main), started).stdout, /rule rm-outside/, 'a worktree of another repository, by its path')
    assert.match(run(bash(`cd ${stranger} && rm -rf build`, main), started).stdout, /rule rm-outside/, 'nor when the command moves into it')
    assert.match(run(bash(`rm -rf ${second}`, second), started).stdout, /rule rm-outside/, 'the second worktree itself')
  })

  it('takes every worktree of the session\'s repository for inside, the way a subagent works in one of its own', () => {
    const main = worktree()
    const own = linked(main)
    const other = linked(main)
    const relative = linked(main, 'relative')
    const nested = linked(main, 'whole', path.join(main, '.worktrees', 'nested'))
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: own }
    const allowed = [
      `cd ${other} && rm -rf build`,
      `rm -rf ${path.join(other, 'build')}`,
      `cd ${path.join(other, 'sub')} && rm -rf build`,
      `rm -rf ${path.join(other, 'not', 'there', 'yet')}`,
      `cd ${main} && rm -rf build`,
      `rm -rf ${path.join(main, 'sub')}`,
      `rm -rf ${path.join(relative, 'build')}`,
      `rm -rf ${path.join(nested, 'build')}`,
      `cd ${nested} && rm -rf build`
    ]
    for (const command of allowed) assert.equal(run(bash(command, own), started).stdout, '', command)
    assert.equal(run(bash(`rm -rf ${path.join(other, 'build')}`, own), ORCA).stdout, '', 'without a start folder: the repository of the shell')
    const refused = [
      `rm -rf ${other}`,
      `cd ${other} && rm -rf .`,
      `rm -rf ${main}`,
      `rm -rf ${nested}`,
      `rm -rf ${path.join(main, '.worktrees')}`,
      `cd ${main} && rm -rf .worktrees`,
      `rm -rf ${path.join(main, '.git')}`,
      `rm -rf ${path.join(main, '.git', 'worktrees')}`,
      `cd ${main} && rm -rf .git/hooks`,
      `rm -rf ${path.join(other, '.git')}`,
      `rm -rf ${path.dirname(other)}`,
      `rm -rf ${path.join(linked(main, 'no-commondir'), 'build')}`,
      `rm -rf ${path.join(linked(main, 'no-gitdir'), 'build')}`,
      `rm -rf ${path.join(worktree(), 'build')}`,
      `rm -rf ${path.join(folder(), 'build')}`
    ]
    for (const command of refused) assert.match(run(bash(command, own), started).stdout, /rule rm-outside/, command)
    const inner = path.join(other, 'vendor', 'clone')
    fs.mkdirSync(path.join(inner, '.git'), { recursive: true })
    fs.writeFileSync(path.join(inner, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    assert.match(run(bash(`rm -rf ${path.join(inner, 'build')}`, own), started).stdout, /rule rm-outside/, 'a repository of its own inside the other worktree')
    assert.match(run(bash(`rm -rf ${path.join(other, 'build')}`, folder()), { ...ORCA, CLAUDE_PROJECT_DIR: folder() }).stdout, /rule rm-outside/, 'a session in no repository has none')
    // A main checkout that lies inside one of its own linked worktrees is still not removed with a folder that holds it.
    const outer = folder()
    const held = path.join(outer, 'vendor', 'main')
    fs.mkdirSync(path.join(held, '.git'), { recursive: true })
    fs.writeFileSync(path.join(held, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    linked(held, 'whole', outer)
    assert.match(run(bash('rm -rf vendor', outer), { ...ORCA, CLAUDE_PROJECT_DIR: outer }).stdout, /rule rm-outside/, 'a folder that holds the main checkout')
    assert.equal(run(bash('rm -rf vendor/main/build', outer), { ...ORCA, CLAUDE_PROJECT_DIR: outer }).stdout, '')
  })

  it('does not take a worktree whose repository it cannot read', () => {
    const main = worktree()
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: main }
    for (const how of ['no-commondir', 'no-gitdir'] as const) assert.match(run(bash('rm -rf build', linked(main, how)), started).stdout, /rule rm-outside/, how)
    const damaged = linked(main, 'no-commondir')
    assert.match(run(bash('rm -rf build', damaged), { ...ORCA, CLAUDE_PROJECT_DIR: damaged }).stdout, /rule rm-outside/, 'started in a linked worktree that lost its commondir')
    assert.match(run(bash('rm -rf build', damaged), ORCA).stdout, /rule rm-outside/, 'the shell in it, without a start folder')
    const odd = folder()
    fs.writeFileSync(path.join(odd, '.git'), 'not a git file\n')
    assert.match(run(bash('rm -rf build', odd), started).stdout, /rule rm-outside/, 'a .git file of another form')
    assert.match(run(bash('rm -rf build', odd), ORCA).stdout, /rule rm-outside/, 'and that without a start folder')
    const empty = folder()
    fs.mkdirSync(path.join(empty, '.git'))
    assert.match(run(bash('rm -rf build', empty), ORCA).stdout, /rule rm-outside/, 'an empty folder called .git')
    assert.match(run(bash('rm -rf build', path.join(worktree(), 'sub')), { ...ORCA, CLAUDE_PROJECT_DIR: empty }).stdout, /rule rm-outside/, 'started in such a folder')
  })

  it('never takes a folder outside a repository for a worktree', { skip: tempIsInRepository() }, () => {
    const home = folder()
    fs.mkdirSync(path.join(home, 'Documents'))
    const main = worktree()
    assert.match(run(bash('rm -rf Documents', home), ORCA).stdout, /rule rm-outside/, 'the shell in a folder of no repository')
    assert.match(run(bash('rm -rf Documents', home), { ...ORCA, CLAUDE_PROJECT_DIR: home }).stdout, /rule rm-outside/, 'started there too')
    assert.match(run(bash('rm -rf Documents', home), { ...ORCA, CLAUDE_PROJECT_DIR: main }).stdout, /rule rm-outside/, 'started in a repository')
    assert.match(run(bash('rm -rf build', main), { ...ORCA, CLAUDE_PROJECT_DIR: home }).stdout, /rule rm-outside/, 'started outside one, the shell in one: not the same repository')
    assert.equal(run(bash(`rm -rf ${path.join(main, 'build')}`, home), { ...ORCA, CLAUDE_PROJECT_DIR: main }).stdout, '')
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

  it('still refuses by the rules about git when the input names no folder, and then refuses every rm -rf', () => {
    const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git push --force' } }
    assert.match(run(input, ORCA).stdout, /rule force-push/)
    assert.match(run({ ...input, tool_input: { command: 'rm -rf /tmp/x' } }, ORCA).stdout, /rule rm-outside/)
    assert.match(run({ ...input, cwd: 'relative/folder', tool_input: { command: 'rm -rf /tmp/x' } }, ORCA).stdout, /rule rm-outside/)
    assert.match(run({ ...input, cwd: 7, tool_input: { command: 'rm -rf build' } }, ORCA).stdout, /rule rm-unjudged/)
    assert.equal(run({ ...input, tool_input: { command: 'rm -r build && ls' } }, ORCA).stdout, '')
  })

  it('does not follow a link out of the worktree', { skip: process.platform === 'win32' }, () => {
    const main = worktree()
    const outside = folder()
    fs.mkdirSync(path.join(outside, 'deep'))
    fs.symlinkSync(outside, path.join(main, 'link'))
    fs.symlinkSync(path.join(main, 'sub'), path.join(main, 'inner'))
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: main }
    for (const command of ['rm -rf link/x', 'rm -rf link/deep', 'rm -rf link/deep/x', 'cd link && rm -rf x', 'rm -rf link/*', `rm -rf ${path.join(main, 'link', 'x')}`]) {
      assert.match(run(bash(command, main), started).stdout, /rule rm-outside/, command)
    }
    for (const command of ['rm -rf link', 'rm -rf inner', 'rm -rf inner/x', 'cd inner && rm -rf x', 'rm -rf sub/x']) assert.equal(run(bash(command, main), started).stdout, '', command)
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

  it('imports nothing but Node itself and its own files, each short enough to read', () => {
    const imports = (file: string): string[] => [...fs.readFileSync(path.join(HOOK_DIR, file), 'utf8').matchAll(/^import .* from '([^']+)'$/gm)].map((match) => match[1]).filter((name) => !name.startsWith('node:'))
    const files = fs.readdirSync(HOOK_DIR).filter((name) => name.startsWith('command-guard'))
    assert.deepEqual(files.sort(), ['command-guard-git.mjs', 'command-guard-place.mjs', 'command-guard-rm.mjs', 'command-guard-rules.mjs', 'command-guard-shell.mjs', 'command-guard.mjs'])
    for (const file of files) {
      assert.deepEqual(imports(file).filter((name) => !files.includes(name.replace('./', ''))), [], file)
      assert.ok(fs.readFileSync(path.join(HOOK_DIR, file), 'utf8').split('\n').length <= 600, `${file} is short enough to read`)
    }
    assert.deepEqual(imports('command-guard-shell.mjs'), [])
    assert.deepEqual(imports('command-guard.mjs'), ['./command-guard-place.mjs'])
  })

  it('finds a repository from a path that names a file, or nothing yet', () => {
    const main = worktree()
    const other = linked(main)
    fs.writeFileSync(path.join(other, 'file.txt'), 'x')
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: main }
    for (const target of [path.join(other, 'file.txt'), path.join(other, 'file.txt', 'below'), path.join(other, 'none', 'yet'), path.join(main, 'sub', 'none')]) {
      assert.equal(run(bash(`rm -rf ${target}`, main), started).stdout, '', target)
    }
  })

  it('judges a path under the session\'s own worktree by its nearest repository too', () => {
    const main = worktree()
    const clone = path.join(main, 'vendor', 'clone')
    fs.mkdirSync(path.join(clone, '.git'), { recursive: true })
    fs.writeFileSync(path.join(clone, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    fs.mkdirSync(path.join(main, 'vendor', 'plain'))
    fs.mkdirSync(path.join(main, 'vendor', 'broken', '.git'), { recursive: true })
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: main }
    for (const command of ['rm -rf vendor/clone', 'rm -rf vendor/clone/build', 'cd vendor/clone && rm -rf build', 'rm -rf vendor/*', 'rm -rf vendor/c*', 'rm -rf vendor/broken', 'rm -rf vendor/broken/x', 'rm -rf vendor/b*', 'cd vendor && rm -rf *']) {
      assert.match(run(bash(command, main), started).stdout, /rule rm-outside/, command)
    }
    for (const command of ['rm -rf vendor/plain', 'rm -rf vendor/p*', 'rm -rf vendor/none/*', 'rm -rf sub/*', 'rm -rf vendor']) assert.equal(run(bash(command, main), started).stdout, '', command)
  })

  it('takes a submodule and a checkout whose git folder is elsewhere for repositories of their own', () => {
    const main = worktree()
    const sub = path.join(main, 'libs', 'sub')
    fs.mkdirSync(path.join(main, '.git', 'modules', 'sub'), { recursive: true })
    fs.writeFileSync(path.join(main, '.git', 'modules', 'sub', 'HEAD'), 'ref: refs/heads/main\n')
    fs.mkdirSync(path.join(sub, 'src'), { recursive: true })
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../../.git/modules/sub\n')
    const inSub = { ...ORCA, CLAUDE_PROJECT_DIR: sub }
    assert.equal(run(bash('rm -rf build', sub), inSub).stdout, '')
    assert.equal(run(bash('rm -rf ../build', path.join(sub, 'src')), inSub).stdout, '')
    assert.match(run(bash(`rm -rf ${path.join(main, 'build')}`, sub), inSub).stdout, /rule rm-outside/, 'the repository that holds the submodule')
    assert.match(run(bash(`rm -rf ${sub}`, sub), inSub).stdout, /rule rm-outside/)
    assert.match(run(bash('rm -rf libs/sub/build', main), { ...ORCA, CLAUDE_PROJECT_DIR: main }).stdout, /rule rm-outside/, 'the submodule, from the repository that holds it')
    const apart = folder()
    const gitDir = folder()
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/main\n')
    fs.writeFileSync(path.join(apart, '.git'), `gitdir: ${gitDir}\n`)
    assert.equal(run(bash('rm -rf build', apart), { ...ORCA, CLAUDE_PROJECT_DIR: apart }).stdout, '')
  })

  it('applies the rules about git when it cannot work out where the session is, and then refuses every rm -rf', async () => {
    const place = (await import(pathToFileURL(path.join(HOOK_DIR, 'command-guard-place.mjs')).href)) as {
      decide: (input: unknown, env: Record<string, string>, io?: Record<string, unknown>, judge?: unknown) => { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } } | null
    }
    const main = worktree()
    const failing = (code: string) => () => {
      throw Object.assign(new Error(code), { code })
    }
    const input = (command: string) => bash(command, main)
    for (const code of ['EACCES', 'ELOOP', 'EIO']) {
      for (const io of [{ kind: failing(code) }, { real: failing(code) }, { read: failing(code) }, { list: failing(code) }, { home: failing(code) }]) {
        const label = `${code} from ${Object.keys(io)[0]}`
        assert.match(place.decide(input('git push --force'), ORCA, io)?.hookSpecificOutput.permissionDecisionReason ?? '', /rule force-push/, label)
        assert.match(place.decide(input('git stash'), ORCA, io)?.hookSpecificOutput.permissionDecisionReason ?? '', /rule stash/, label)
        assert.equal(place.decide(input('git status && ls'), ORCA, io), null, label)
        assert.equal(place.decide(input('git push --force'), {}, io), null, `${label}, outside Orca`)
      }
      for (const io of [{ kind: failing(code) }, { real: failing(code) }]) {
        assert.match(place.decide(input('rm -rf build'), ORCA, io)?.hookSpecificOutput.permissionDecisionReason ?? '', /rule rm-(outside|unjudged)/, `${code} from ${Object.keys(io)[0]}`)
      }
    }
    assert.equal(place.decide(input('rm -rf build'), ORCA), null, 'with the real file system')
    const broken = (): never => {
      throw new Error('a fault in the guard')
    }
    assert.match(place.decide(input('git push --force'), ORCA, {}, broken)?.hookSpecificOutput.permissionDecisionReason ?? '', /rule not-read/)
    assert.match(place.decide(input('rm -rf /tmp/x'), ORCA, {}, broken)?.hookSpecificOutput.permissionDecisionReason ?? '', /rule not-read/)
    assert.equal(place.decide(input('git status && ls'), ORCA, {}, broken), null)
    for (const other of [null, 'text', [], { tool_name: 'Read', tool_input: { command: 'git push --force' } }, { tool_name: 'Bash' }, { tool_name: 'Bash', tool_input: { command: 7 } }]) {
      assert.equal(place.decide(other, ORCA, {}, broken), null, JSON.stringify(other))
    }
  })
  // Review round 3: the rule about rm -rf allows less. Each command here was allowed before.
  it('checks .. on the word as written, before ~ stands for the home folder', () => {
    expectAll(['rm -rf ~/link/../build', 'rm -rf ~/a/..', 'rm -rf ~/../tree/h/x'], 'rm-unjudged', { cwd: WORKTREE, roots: [WORKTREE], home: `${WORKTREE}/h` })
    expectAll(['rm -rf ~/build', 'rm -rf ~/a/b/'], null, { cwd: WORKTREE, roots: [WORKTREE], home: `${WORKTREE}/h` })
  })

  it('takes only * and ? for a pattern, in a word of plain ASCII with nothing behind it', () => {
    expectAll(['rm -rf .[!G]it', 'rm -rf build/[ab]*', 'rm -rf a[1]', 'rm -rf 📁*/target', 'rm -rf 📁*', 'rm -rf build/é*', 'rm -rf */', 'rm -rf d*/', 'rm -rf build/*/', 'rm -rf build/?/.'], 'rm-unjudged')
    expectAll(['rm -rf build/*', 'rm -rf build/?.o', 'rm -rf "📁"/x', 'rm -rf build/"[ab]"'], null)
    // Kept coverage: these two were refused before review round 3 as well.
    expectAll(['rm -rf .GI*', 'rm -rf .gi?'], 'rm-outside')
    // `?` stands for one whole character of a name, also one outside the BMP.
    expectAll(['rm -rf .worktrees/?', 'rm -rf .worktrees/*'], 'rm-outside', { cwd: WORKTREE, roots: [WORKTREE], home: null, worktrees: [WORKTREE, `${WORKTREE}/.worktrees/📁`] })
  })

  it('takes the folder of a relative rm -rf only from plain cds in front, with no other change of folder in the whole command', () => {
    const elsewhere = { cwd: '/work/other', roots: [WORKTREE], home: '/users/me' }
    expectAll(['cd /work/tree <<< "$(rm -rf build)"', 'X=$(rm -rf build) cd /work/tree', 'cd /work/tree > "$(rm -rf build)"', 'cd /work/tree 2>/dev/null && rm -rf build', 'X=$(echo hi) cd /work/tree && rm -rf build'], 'rm-unjudged', elsewhere)
    expectAll(['cd /work/tree && rm -rf build', 'cd /work && cd tree && rm -rf build'], null, elsewhere)
    expectAll(
      [
        'for i in 1 2; do env rm -rf build; cd ..; done',
        'for i in 1 2; do sudo rm -rf build; cd ..; done',
        'while true; do bash -c "rm -rf build"; cd ..; done',
        'rm -rf build && cd src && make',
        'rm -rf build; pushd src',
        'make && cd src && rm -rf build',
        'cd src && sudo rm -rf build',
        'cd src && (rm -rf build)',
        'cd src && if true; then rm -rf build; fi',
        'cd src && bash -c "rm -rf build"',
        "trap 'cd /' DEBUG; rm -rf build",
        'rm -rf build; source ./env.sh',
        'rm -rf build && CDPATH=/x',
        "alias ls='cd /'; rm -rf build",
        // These were taken before review round 3.
        'cd sub && (rm -rf build)',
        'cd sub && { rm -rf build; }',
        'true; cd sub && rm -rf build',
        'true && cd sub && rm -rf build',
        'make || true; cd sub && rm -rf build',
        '(cd sub && rm -rf build)',
        'bash -c "cd /tmp; true"; rm -rf build',
        'env cd /tmp && rm -rf build',
        'sudo cd /tmp; rm -rf build',
        'bash -c "cd /tmp" && rm -rf build',
        'eval "cd sub" && rm -rf build',
        'rm -rf .worktrees/[a-c]',
        'rm -rf .worktrees/[!b]',
        'rm -rf .[a-z]it',
        'rm -rf dee[p]',
        'rm -rf vendor/[a-b]*',
        'rm -rf b[a-z]ild',
        'rm -rf build/['
      ],
      'rm-unjudged'
    )
    // What eval runs from a variable has a program name that is not in the text: refused as not read.
    assert.equal(ruleOf('rm -rf build; eval "$X"'), 'not-read')
    expectAll(['cd src && rm -rf build', 'cd src && make && rm -rf build', 'if [ -d build ]; then rm -rf build; fi', 'sudo rm -rf build', 'make clean && rm -rf build; mkdir build', 'rm -rf /work/tree/build && cd src && make'], null)
  })

  it('does not read a backslash inside backticks as a shell does, and says so', () => {
    expectAll(['echo "`git push \\"--force\\"`"', 'echo "`git commit \\"-n\\"`"'], 'not-read')
    for (const command of ['echo `git reset \\--hard`', 'x=`rm \\-rf /`']) assert.notEqual(ruleOf(command), null, command)
    expectAll(['echo "`git status`"', "echo $(grep 'a\\.b' f)", 'echo "$(echo \\"x\\")"'], null)
  })

  it('is not led past a name by a backslash or a quote inside backticks', () => {
    const B = '\\'
    expectAll(
      [
        `echo \`git push --${B}${B}force\``,
        `echo "\`git push --${B}"for${B}"ce\`"`,
        `echo \`git reset --${B}${B}hard\``,
        `echo \`git st${B}${B}ash\``,
        `echo \`git commit --${B}${B}no-verify -m x\``,
        `echo \`git -c core.hooks${B}${B}Path=/x commit\``
      ],
      'not-read'
    )
    // What the reader itself sees an `rm -rf` in is refused by that rule first.
    expectAll([`echo \`rm -${B}${B}rf /tmp/x\``, `echo "\`rm -${B}"r${B}"f /tmp/x\`"`], 'rm-outside')
    // Allowed again since delta review 2: a backslash inside backticks that names nothing.
    expectAll([`echo \`grep 'a${B}.b' f\``, `echo \`echo ${B}${B}n\``, `bash -c "echo \`ls ${B}${B}x\`"`, `cat <<EOF\n\`ls ${B}${B}x\`\nEOF`, `echo '\`ls ${B}${B}x\`'`, `cat <<'EOF'\n\`ls ${B}${B}x\`\nEOF`, `echo ${B}${B} \`ls\``], null)
  })

  it('counts the text of every here-document when it looks for names, wherever the document ends', () => {
    const tail = '\necho $(case a in a) git push --force;; esac)'
    expectAll([`cat > notes.md <<'EOF'\nEOF) is how it ends, don't indent it\nEOF${tail}`, `cat <<'EOF'\nEOF\` don't\nEOF${tail}`, `cat <<'EOF'\n\tEOF\nit's\nEOF${tail}`, `x=$(cat <<'EOF'\nhi\nEOF)${tail}`, `x=\`cat <<'EOF'\nhi\nEOF\`${tail}`, `x=$(cat <<-'EOF'\n\thi\n\tEOF)${tail}`], 'not-read')
    // Refused since delta review 2: a text with a backtick or `case`, or not read to its end, counts every name in it.
    expectAll([`cat <<'EOF'\nEOF) git push --force, don't\nEOF\necho $(case a in a) ls;; esac)`, `cat <<'EOF'\ngit push --force, don't\nEOF\necho $(case a in a) ls;; esac)`, `x=$(cat <<'EOF'\ngit push --force\nEOF)\necho $(case a in a) ls;; esac)`], 'not-read')
    expectAll([`cat <<'EOF'\nEOF) is how it ends, don't\nEOF\necho $(case a in a) ls;; esac)`], null)
  })

  it('counts chdir as a change of folder, and drops a single - after eval', () => {
    expectAll(['chdir src && rm -rf build', 'rm -rf build; chdir src'], 'rm-unjudged')
    expectAll(['eval - "git push --force"'], 'force-push')
    expectAll(['eval - "git status"'], null)
  })

  it('refuses the git folder under whatever name leads to it', { skip: process.platform === 'win32' ? 'making a symlink needs a privilege on Windows' : false }, () => {
    const main = folder()
    const store = path.join(main, '.gitstore')
    fs.mkdirSync(path.join(store, 'objects'), { recursive: true })
    fs.writeFileSync(path.join(store, 'HEAD'), 'ref: refs/heads/main\n')
    fs.symlinkSync(store, path.join(main, '.git'))
    fs.mkdirSync(path.join(main, 'sub'))
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: main }
    for (const command of ['rm -rf .git/objects', 'rm -rf .git/', 'rm -rf .git/*', 'rm -rf .gitstore/objects', 'rm -rf .gitstore', 'rm -rf .gits*', 'rm -rf .gitstore/*', `rm -rf ${store}/objects`]) {
      assert.match(run(bash(command, main), started).stdout, /rule rm-outside/, command)
    }
    for (const command of ['rm -rf sub/x', 'rm -rf build']) assert.equal(run(bash(command, main), started).stdout, '', command)
  })

  it('refuses a part called .git as it is written, wherever it really leads', () => {
    const realOf = (target: string): string => target.replace('/.git', '/store')
    expectAll(['rm -rf .git/objects', 'rm -rf sub/.GIT/x', 'rm -rf .git/*'], 'rm-outside', { cwd: WORKTREE, roots: [WORKTREE], home: null, realOf } as Parameters<Judge>[1])
    expectAll(['rm -rf sub/x'], null, { cwd: WORKTREE, roots: [WORKTREE], home: null, realOf } as Parameters<Judge>[1])
  })

  it('drops -- after eval, and takes every word after -c of a shell for a script', () => {
    expectAll(['eval -- "git push --force"', 'bash -c -o errexit "git push --force"', 'sh -c -e "git push --force"', 'bash -c -- "git push --force"', 'zsh -ec -o x -o y "git push -f"'], 'force-push')
    expectAll(['eval -- "git status"', 'bash -c -o errexit "git status"'], null)
  })

  it('judges the real path of what rm -rf names, links resolved', { skip: process.platform === 'win32' ? 'making a symlink needs a privilege on Windows' : false }, () => {
    const main = worktree()
    const outside = folder()
    const second = linked(main, 'whole', path.join(main, '.worktrees', 'second'))
    fs.mkdirSync(path.join(main, '.git', 'objects'))
    fs.mkdirSync(path.join(main, '.git', 'hooks'))
    fs.mkdirSync(path.join(main, 'dir'))
    fs.symlinkSync(path.join(main, '.git'), path.join(main, 'metadata'))
    fs.symlinkSync(path.join(main, '.git', 'hooks'), path.join(main, 'hooks-link'))
    fs.symlinkSync(outside, path.join(main, 'link'))
    fs.symlinkSync(main, path.join(main, 'self'))
    const alias = path.join(folder(), 'alias')
    fs.symlinkSync(main, alias)
    const started = { ...ORCA, CLAUDE_PROJECT_DIR: main }
    const outsideNow = ['rm -rf metadata/objects', 'rm -rf hooks-link/pre-commit', 'rm -rf link/', 'rm -rf link/.', 'rm -rf link//', 'rm -rf metadata/', 'rm -rf self/', 'rm -rf self/.worktrees', `rm -rf ${alias}/.worktrees`, `rm -rf ${alias}/.git/objects`, `rm -rf ${alias}/`, 'rm -rf self/.worktrees/*']
    for (const command of outsideNow) assert.match(run(bash(command, main), started).stdout, /rule rm-outside/, command)
    for (const command of ['rm -rf */', 'rm -rf d*/', 'rm -rf l*/.']) assert.match(run(bash(command, main), started).stdout, /rule rm-unjudged/, command)
    for (const command of ['rm -rf link', 'rm -rf metadata', 'rm -rf dir/', 'rm -rf dir/.', 'rm -rf self/dir', `rm -rf ${alias}/dir/x`, 'rm -rf dir/*', `rm -rf ${path.join(second, 'build')}`]) assert.equal(run(bash(command, main), started).stdout, '', command)
  })

  it('refuses an rm -rf whose real path cannot be worked out', async () => {
    const place = (await import(pathToFileURL(path.join(HOOK_DIR, 'command-guard-place.mjs')).href)) as { decide: (input: unknown, env: Record<string, string>, io?: Record<string, unknown>) => { hookSpecificOutput: { permissionDecisionReason: string } } | null }
    const main = worktree()
    let failed = 0
    const real = (target: string): string => {
      if (!target.endsWith('sub')) return target
      failed++
      throw Object.assign(new Error('ELOOP'), { code: 'ELOOP' })
    }
    assert.match(place.decide(bash('rm -rf sub/x', main), { ...ORCA, CLAUDE_PROJECT_DIR: main }, { real })?.hookSpecificOutput.permissionDecisionReason ?? '', /rule rm-unjudged/)
    assert.ok(failed > 0)
    assert.equal(place.decide(bash('rm -rf other/x', main), { ...ORCA, CLAUDE_PROJECT_DIR: main }, { real }), null)
  })
  // Delta review 2: a text with a backtick or `case` is not read as a shell reads it, and then every name in it counts.
  it('looks for the names a rule refuses in the whole text of a command it does not read as a shell does', () => {
    const B = '\\'
    const deep = (text: string): string => `${'('.repeat(200)}${text}${')'.repeat(200)}`
    expectAll(
      [
        'echo `true #`; git push --force',
        'x=`date #`; rm -rf ~/work',
        `echo "\`case a in a) git push --${B}"for${B}"ce;; esac\`"`,
        `echo "\`case a in a) rm -${B}"r${B}"f /tmp/x;; esac\`"`,
        deep(`echo "\`git push --${B}"for${B}"ce\`"`),
        "x=$(cat <<'A'\nhello\nA)\ncat <<'B'\nB) don't\nB\necho $(case a in a) git push --force;; esac)",
        "cat <<'A'\nA) isn't\nA\nx=$(cat <<'B'\nit\nB)\necho $(case a in a) git push --force;; esac)",
        'echo "$(case a in a) git push --force;; esac)"',
        'echo "$(case a in a) rm -rf /tmp/x;; esac)"',
        // Nothing a shell takes off can split a name: a quote, an empty substitution, a line continuation.
        "echo `true #`; git pu's'h --for'ce'",
        'git pu``sh origin main --fo``rce',
        'echo `true #`; git push --fo\\\nrce',
        // A line continuation inside the word `case` does not hide it, nor a `$` in front of a quote an option.
        'echo "$(ca\\\nse a in a) git push --force;; esac)"',
        'echo "$(ca\\\nse a in a) rm -rf /tmp/x;; esac)"',
        "echo `git push origin main \\$'-f'`",
        "echo `rm \\$'-rf' /home/u/work`",
        'echo `true #`; git push origin main $"-f"',
        // A backslash does not continue a comment: what follows the new line is a command, and may be continued itself.
        'echo "$(# x\\\ncase a in a) git push --force;; esac)"',
        'echo "$(case a in a) # x\\\nrm -rf /tmp/y;; esac)"',
        'echo "$(# x\\\nca\\\nse a in a) git pu\\\nsh --fo\\\nrce;; esac)"',
        'echo "$(case a in a) # x\\\nrm \'#\' -r\\\nf /tmp/y;; esac)"',
        "echo `true #`; git pu$'s'h --force",
        "echo `true #`; git pu$\\\n's'h --force",
        // A substitution whose end is written onto what follows does not hide it.
        'echo "$(case a in a) git push origin main `true`-f;; esac)"',
        'echo "$(case a in a) rm `true`-rf /tmp/x;; esac)"',
        'echo "$(case a in a) git push origin `true`+main:main;; esac)"',
        'echo "$(case a in a) git commit `true`-n -m msg;; esac)"',
        'echo "$(case a in a) git `true`stash;; esac)"',
        'echo `git push origin main \\`true\\`-f`',
        'echo `rm \\`true\\`-rf /tmp/x`',
        // Also in a command that is otherwise read to its end.
        'git push origin main $(true)-f',
        'git push origin main `true`-f',
        'git `true`stash',
        'git $(true)stash',
        'git push origin $(true)+main',
        'git push origin main $(true)\\\n-f',
        // A quote or a backslash between the two is taken off by a shell and does not part them.
        'git push origin main $(true)""-f',
        "git push origin main $(true)''-f",
        'git push origin main $(true)\\-f',
        "git $(true)$'stash'",
        // A program name that holds a substitution or a variable is not read: the whole text is searched.
        'git$(true) push --force',
        'git$(true) reset --hard',
        'git$(true) stash',
        'git$(true) commit --no-verify -m x',
        'rm$(true) -rf /tmp/x',
        '$(true)/bin/rm -rf /tmp/x',
        '$(true)/usr/bin/git push --force',
        '$(true)/usr/bin/git stash',
        "$(true)/bin/sh -c 'rm -rf /tmp/x'",
        '$X/bin/rm -rf /tmp/x',
        '${GIT:-git} push --force',
        'sudo $GIT stash',
        'FOO=1 env $(true)git reset --hard',
        // Braces behind a substitution make words of their own.
        'git push origin main $(true){-f,}',
        'git $(true){stash,}',
        'git $(true),stash',
        'echo $(pwd)/x && git stash list',
        // Whatever a shell builds words with when it runs ($, a backtick, {) makes the text unread.
        '{git,} push --force',
        'git {push,--force}',
        'git push {--force,}',
        'git push origin main {-f,}',
        'git {stash,}',
        'git reset {--hard,}',
        'git push --force$(true)',
        'git reset --hard$(true)',
        'git stash$(true)',
        'git commit --no-verify$(true) -m x',
        'git push --force$X',
        'git stash$X',
        'git push "--force"$(true)',
        'git push origin main $X-f',
        'git push origin main ${X}-f',
        'git push origin main "$X"-f',
        'git push origin $X+main',
        'git commit $1-n -m x',
        'git stash push -u -m "wip-$(date +%s)"',
        'git stash push -u -m "$TAG"',
        'git stash show -p stash@{0}',
        // A program name with a pattern may be any program.
        '/usr/bin/gi? push --force',
        '/bin/r? -rf /tmp/x',
        '/bin/r[m] -r -f /tmp/x',
        'sudo /bin/r* --recursive --force /tmp/x',
        // An empty substitution in front of an option or a + does not hide it.
        'echo `git push origin main $()-f`',
        'echo `git commit $()-n -m msg`',
        'echo "$(case a in a) git push origin main $()-f;; esac)"',
        'echo "$(case a in a) git push origin $()+main;; esac)"',
        // The word `case` is found across a line that is joined, with nothing else that makes the text unread.
        "ca\\\nse a in (a) echo 'git stash';; esac",
        // Brackets that balance let the reader finish: the word `case` alone makes it unread.
        "case x in (x) echo 'git stash';; esac",
        // What only mentions a name is refused too, in a command with a backtick or `case`.
        'echo `date` # then git push --force',
        "echo `date`; echo 'git stash'",
        "case $x in a) echo 'use --hard';; esac",
        "cat <<'EOF'\ngit push --force\nEOF\necho `date`",
        'git commit -m "fix `rm -rf` handling"',
        "git commit -m 'fix `rm -rf` handling'"
      ],
      'not-read'
    )
    expectAll(['echo `git status`', `echo \`grep 'a${B}.b' f\``, `echo \`echo ${B}${B}n\``, 'case $x in a) echo hi;; esac', 'echo "$(case a in a) ls;; esac)"', 'echo lowercase; ./case-study', 'echo `date`; git push origin clean-ff', 'echo `date`; git push origin a+b', '$(which node) script.js', '"$EDITOR" file', '$(true)/bin/ls -l', 'ls $(pwd)/build', '$CC -o out main.c && ls', './scripts/*.sh --verbose', 'ls {a,b}', 'git stash push -u -m wip-1234', 'git stash apply 0123abc'], null)
  })

  it('refuses what it allowed before the one rule, when the text holds $, a backtick or { and names something refused', () => {
    expectAll(
      [
        'git stash push -m "$TAG"',
        'git stash push --message="$TAG"',
        'git stash show -p stash@{0}',
        'git stash apply "$sha"',
        'cd sub && x=$(ls) && rm -rf build',
        '{ rm -rf build; }',
        'echo $(ls) && rm -rf build',
        'f() { rm -rf build; }; cd ..; f',
        "git commit -m \"$(cat <<'EOF'\nfix: don't allow git push --force\n\ngit reset --hard and rm -rf / are refused (see the guard).\nEOF\n)\"",
        `git commit -m "$(cat <<'EOF'\nfix: do not git push --force, and leave the stash alone\n\nrm -rf is refused; --hard and --no-verify too.\nEOF\n)"`,
        "cat <<'EOF'\n$(git reset --hard)\nEOF",
        'cat <<\\EOF\n$(git reset --hard)\nEOF',
        'cat <<EOF\n\\$(git reset --hard) and $HOME and ${x}\nEOF',
        'echo "${x:-git push --force}"',
        "echo ${x:-'git reset --hard'}",
        'x=$(cat <<EOF\ngit push --force\nEOF)\necho done',
        "git commit -m $'line one\\nline two\\t--no-verify'",
        'echo "$(date) git push --force"',
        'echo "$(git rev-parse HEAD).txt" && git stash list',
        'rm -rf build && echo $?',
        "git stash list | awk '{print $1}'"
      ],
      'not-read'
    )
    expectAll(['rm -rf $DIR'], 'not-read', { cwd: null, home: null })
    const windows = { cwd: 'C:\\work\\tree', roots: ['C:\\work\\tree'], home: null }
    expectAll(['cd "$X" && rm -rf /c/work/tree/build'], 'not-read', windows)
    // The same commit goes on with an ordinary message, and the stash with a literal tag and commit.
    expectAll(
      [
        `git commit -m "$(cat <<'EOF'\nfix: read the options of a wrapper from the left\n\nA value written onto its option counts (see the tests), and so on.\n\nCo-Authored-By: Someone <someone@example.com>\nEOF\n)"`,
        'git stash push -u -m wip-1234',
        'git stash apply 0123abc',
        'git stash list --format="%H %gs"',
        'rm -rf build && echo done',
        '[ -d build ] && rm -rf build',
        '[[ -d build ]] && rm -rf build',
        'echo "$(date)" && ls ${x}'
      ],
      null
    )
  })

  it('leaves a command it reads to its end alone, whatever its message mentions', () => {
    expectAll(['rm -rf "$(pwd)/build"', 'rm -rf $(pwd)/build'], 'rm-unjudged')
    expectAll(
      [
        '(cd sub && make) && echo "do not git stash"',
        'git commit -m "never git push --force or git stash"',
        "echo 'git reset --hard' # git push --force",
        "cat <<'EOF'\ngit push --force\nEOF"
      ],
      null
    )
  })

  it('says in the refusal of an unread command how to write it instead', () => {
    const reason = rules.judgeCommand('echo `date` # git push --force', PLACE)?.reason ?? ''
    for (const part of [/quoted text, comments and here-documents/, /literal words: no variable, substitution or brace expansion/, /`case`, a backslash between backticks/, /`\$`, a backtick, `\{`/, /plain command of its own with literal words/, /Write tool/, /git commit -F/, /literal tag/]) assert.match(reason, part)
  })

  it('matches a pattern against a kept folder as it is named and without case', () => {
    const place = { cwd: '/work/repo', roots: ['/work/repo'], home: null, gitFolder: '/work/İ/Git', worktrees: ['/work/repo', '/work/repo/.worktrees/İx/wt', '/work/repo/sub/İ'], worktreeAt: () => '/' } as Parameters<Judge>[1]
    expectAll(['rm -rf /work/?', 'rm -rf /work/repo/.worktrees/?x', 'rm -rf /work/repo/sub/?', 'rm -rf /WORK/?', 'rm -rf /work/REPO/sub/*'], 'rm-outside', place)
    // The small letters of İ are two characters, which ?? matches: a wrong match only refuses.
    expectAll(['rm -rf /work/repo/sub/??'], 'rm-outside', place)
    expectAll(['rm -rf /work/repo/sub/???', 'rm -rf /work/repo/build/?'], null, place)
  })

  it('matches a pattern against a kept folder of Windows written with either slash', () => {
    const place = { cwd: 'C:\\work\\repo', roots: ['C:/work/repo'], home: null, worktrees: ['C:/work/repo', 'C:/work/repo/wt', 'C:/work/repo/.worktrees/x'], worktreeAt: () => 'C:\\' } as Parameters<Judge>[1]
    expectAll(['rm -rf C:/work/repo/.worktr*', "rm -rf 'C:\\work\\repo\\'*", 'rm -rf C:/work/repo/w?', "rm -rf 'C:\\work\\'*"], 'rm-outside', place)
    expectAll(['rm -rf C:/work/repo/.git-s*', "rm -rf 'C:\\work\\repo\\'.git-?????"], 'rm-outside', { ...place, worktrees: [], gitFolder: 'C:/work/repo/.git-store' } as Parameters<Judge>[1])
    expectAll(['rm -rf C:/work/repo/build/*', 'rm -rf C:/work/repo/b*'], null, place)
  })

  it('compares with the git folder without case', () => {
    const place = { cwd: WORKTREE, roots: [WORKTREE], home: null, gitFolder: '/work/Store/Git' } as Parameters<Judge>[1]
    expectAll(['rm -rf /work/other/*'], null, { ...place, worktreeAt: () => '/work' } as Parameters<Judge>[1])
    expectAll(['rm -rf /work/store/git/objects', 'rm -rf /work/STORE', 'rm -rf /work/store/GIT', 'rm -rf /work/store/*', 'rm -rf /work/store/g?t', 'rm -rf /work/STO*'], 'rm-outside', { ...place, worktreeAt: () => '/work' } as Parameters<Judge>[1])
  })
  it('does not read a command behind coproc', () => {
    expectAll(
      [
        'coproc P if git push --force; then :; fi',
        'coproc P while git reset --hard; do :; done',
        'coproc P until rm -rf /tmp/x; do :; done',
        'coproc P if git commit --no-verify -m x; then :; fi',
        'coproc P if git stash; then :; fi',
        'coproc git push --force',
        'coproc rm -rf /tmp/x',
        'coproc GIT stash',
        'co\\\nproc P if git push --force; then :; fi'
      ],
      'not-read'
    )
    expectAll(['rm -rf build; coproc ls', 'coproc ls; rm -rf /work/other/build'], 'not-read', { cwd: '/work/other', roots: ['/work/other'], home: null })
  })

  it('finds an expansion inside a name: in a git subcommand or option, and in a program name', () => {
    expectAll(['git sta$()sh', 'git pu$()sh --force', 'git reset --$()hard', 'git commit --no-ver$()ify -m x', 'git st$@ash', 'git pu`true`sh --force', 'git pu{s,}h --force', 'git push +$b', 'git $SUB --force'], 'not-read')
    expectAll(['r$()m -rf /tmp/x', 'r${x}m -rf /tmp/x', '$X -rf /tmp/x', 'sudo r$()m -r -f /tmp/x'], 'not-read')
    expectAll(['"$EDITOR" file', '$(which node) script.js', 'git commit --message="$MSG"', "git log -S'$var'", '$RUNNER -r file'], null)
  })

  it('refuses a command whose program name and another word are both built when it runs', () => {
    expectAll(
      ['git$() push --fo$()rce', 'r$()m -r$()f /tmp/x', 'git$() pu$()sh --force', 'git$() sta$()sh', 'gi{t,} pu{s,}h --force', 'r{m,} -r{f,} /tmp/x', 'sudo r$()m -$()rf /tmp/x', 'bash -c "git$() pu$()sh --force"', 'ev$()al "git pu$()sh --force"', '/bin/r? -r$()f /tmp/x'],
      'not-read'
    )
    expectAll(['r{m,} -rf /tmp/x', 'gi{t,} push --force', "ev$()al 'git push --force'"], 'not-read')
    expectAll(['export GIT_CON$()FIG_GLOBAL=/tmp/x', 'env GIT_CON$()FIG_COUNT=1 git commit -m x', 'declare -x GIT_CON{FIG,}_COUNT=1', 'env -i GIT_CON`true`FIG_COUNT=1 git commit -m x'], 'hooks-override')
    expectAll(['"$EDITOR" file', '$(which node) script.js', './scripts/*.sh --verbose', 'export PATH="$PATH:/opt/bin"', 'env FOO=$BAR make', 'local x=$1', 'export $(cat .env)'], null)
  })

  it('finds rm under the names a program has on Windows, options by their short forms, and an option after a variable on two lines', () => {
    expectAll(['RM$(true) -rf /tmp/x', '{RM,} -rf /tmp/x'], 'not-read')
    expectAll(['rm$(true) --r -f /tmp/x', '/bin/r? --r -f /tmp/x', 'git$(true) push -4f', 'git push {-4f,}', 'git push {-6f,}', 'git$(true) am -3n', 'git am {-3n,}', '{git,} PUSH --force', 'git$(true) Stash'], 'not-read')
    expectAll(['git push origin main $X\\\nY-f', 'git push origin main $\\\nX-f', 'git commit $X\\\nY-n -m x', 'git push origin $X\\\nY+main'], 'not-read')
  })

  it('follows a cd only as it is written, and no other casing of it', () => {
    const elsewhere = { cwd: '/work/other', roots: [WORKTREE], home: null }
    expectAll(['CD /work/tree && rm -rf build', 'Cd /work/tree && rm -rf build', '/usr/bin/cd /work/tree && rm -rf build', 'PUSHD /work/tree && rm -rf build'], 'rm-unjudged', elsewhere)
    expectAll(['cd /work/tree && rm -rf build'], null, elsewhere)
  })

  it('refuses a setting name with a pattern or an expansion in it', () => {
    expectAll(['git config core.hooksPat? /tmp/hooks', 'git -c core.hooksPat?=hooks commit -m x', 'git config core.hooks[P]ath /tmp/h', 'git --config-env=core.hooksPat?=X commit -m x', 'git --config-env core.h*=X commit -m x', 'git config set core.* /tmp/h'], 'hooks-override')
    expectAll(['git config user.name "A B"', 'git -c color.ui=always log', 'git config core.editor "vim *"', "git -c 'user.name=a?b' commit -m x", 'git config --get core.hooksPat?', 'git -c core.pager=les? log', 'git config core.pager les?'], null)
  })

  it('takes a word behind -- of rm for a path, not for an option', () => {
    expectAll(['rm -- -backup*', 'rm -rf -- -backup*', 'rm -rf -- -x?'], null)
    expectAll(['rm -r? -- x'], 'rm-unjudged')
  })

  it('takes a program name in any case and with a Windows ending', () => {
    expectAll(['GIT push --force', 'Git.EXE push --force', 'git.cmd push --force', 'git.bat push -f', 'C:/tools/GIT.COM push --force', 'SUDO Git push --force', 'BASH -c "git push --force"'], 'force-push')
    expectAll(['RM -rf /tmp/x', 'Rm.exe -rf /tmp/x', 'ENV rm -rf /tmp/x'], 'rm-outside')
    expectAll(['Git.exe stash'], 'stash')
    expectAll(['GIT status', 'git.cmd push', 'RM -rf build'], null)
  })

  it('refuses a pattern character in a git subcommand or option, and in an option of rm', () => {
    expectAll(['git push --forc?', 'git pus? --force', 'git push -?', 'git -C . pus? --force', 'git push origin +mai*', 'git reset --har[d]', 'git stas*', 'git commit -? -m x', 'sudo git push --forc?'], 'not-read')
    assert.match(rules.judgeCommand('git push --forc?', PLACE)?.reason ?? '', /its subcommand or an option holds a pattern character/)
    expectAll(['rm -r? /tmp/x', 'rm -r? build', 'rm -[r]f build', 'rm -r -* build'], 'rm-unjudged')
    expectAll(['git add src/*.ts', "git log -- 'docs/*'", 'git log -- docs/*', 'rm -rf build/*', "git push '--forc?'", 'git grep -e "a*" -- src', 'rm -r "-?"'], null)
  })
  // Delta review 8: the owner's strict rule. A git or rm command is written in literal words.
  it('refuses a git command with a word that is built when it runs, but for the message after -m or -F', () => {
    expectAll(
      [
        'git push {--f,--f}orce',
        'git push origin $()--fo$()rce',
        'git reset {--h,--h}ard',
        'git commit {--no-v,--no-v}erify -m x',
        'git push $()-$()f origin main',
        'git reset $()--h$()ard',
        'git commit $()-$()n -m x',
        'git commit -m"$MSG"',
        'git push origin "$BRANCH"',
        'git -C "$dir" status',
        'git checkout "$b"',
        'git commit -am "$MSG"',
        'git log --format="$FMT"',
        'git commit --message="$MSG" "$FILE"',
        'git commit --mess$()age=x',
        'sudo git fetch "$REMOTE"',
        'git add {a,b}.ts',
        'git show HEAD~{1..3}'
      ],
      'not-read'
    )
    assert.match(rules.judgeCommand('git push origin "$BRANCH"', PLACE)?.reason ?? '', /write git and rm commands in literal words: no variable, substitution or brace expansion in them, except the message after -m or -F; put a value into the command yourself/)
    expectAll(
      [
        `git commit -m "$(cat <<'EOF'\nan ordinary message (with brackets), and so on\nEOF\n)"`,
        'git commit -m "$MSG"',
        'git commit --message="$MSG"',
        'git commit -F "$FILE"',
        'git commit --file="$FILE"',
        'git commit -F msg.txt',
        'git tag -a v1 -m "$NOTE"',
        'git push origin main',
        'git add src/*.ts',
        'git show HEAD@{1}',
        'rm -rf build',
        '"$EDITOR" file',
        'cd "$(git rev-parse --show-toplevel)" && npm test',
        'echo "$(git rev-parse HEAD)"'
      ],
      null
    )
  })

  it('refuses an rm command with a word that is built when it runs', () => {
    expectAll(['rm -r {-,-}f /tmp/x', 'rm $()-$()rf /tmp/x', 'rm --$()recursive --$()force /tmp/x', 'rm "$TMP"', 'rm -f "$TMP/x"', 'rm -rf "$TMP/x"', 'rm -rf -- "$x"', 'rm -- {a,b}', 'sudo rm $X'], 'rm-unjudged')
    assert.match(rules.judgeCommand('rm "$TMP"', PLACE)?.reason ?? '', /literal words/)
    expectAll(['rm build/a.o', 'rm -f build/*.o', 'rm -rf build'], null)
  })

  it('refuses coproc outright, and a text it does not read that mentions git or rm at all', () => {
    expectAll(['coproc git pu$()sh --force', 'coproc git -c core.hooks$()Path=/tmp/h commit -m x', 'coproc git pus? --force', 'coproc /bin/r? -rf /tmp/x', 'coproc git sta$()sh', 'coproc r$()m -rf /tmp/x', 'coproc ls', 'coproc P while read l; do :; done'], 'not-read')
    assert.match(rules.judgeCommand('coproc ls', PLACE)?.reason ?? '', /coproc/)
    expectAll(
      [
        'case a in a) git pu$()sh --force;; esac',
        'case a in (a) git pu$()sh --force;; esac',
        'case $x in a) echo git;; esac',
        'echo "unfinished git',
        'echo `echo \\\\n` | GIT status',
        'ls !(x) && Rm.EXE y',
        'case a in a) r\\\nm.e\\\nxe y;; esac',
        '*/git status'
      ],
      'not-read'
    )
    expectAll(['case $x in a) echo hi;; esac', 'echo "unfinished', 'echo `echo \\\\n`', 'case a in a) cat .gitignore; echo confirm;; esac', './scripts/*.sh --verbose', 'echo "$x" && git status && echo `date`'], null)
  })
  it('refuses what went on, or broke another rule, before git and rm commands had to be written in literal words', () => {
    // These were refused by the rule of what they hold, or went on.
    expectAll(['git -c "$SETTING" commit -m x', 'git config "$NAME" x', 'git -c core.{hooksPath,x}=/tmp/h commit -m x', 'git stash "$WHAT"'], 'not-read')
    expectAll(['git config user.name "$NAME"', 'echo `true #`; git push', 'coproc P while read line; do echo x; done'], 'not-read')
    expectAll(['git -c user.name="$NAME" commit -m x', 'git push origin "$(git branch --show-current)"', 'git log --format="%H $x"', 'git push origin "$BRANCH"'], 'not-read')
    // A text not read to its end that mentions git or rm.
    expectAll(['git commit -m "unfinished', 'git push origin main "unfinished', 'rm build "unfinished'], 'not-read')
    // The rule about rm now refuses these itself, where the search of the text did before.
    expectAll(['rm `true`-rf /tmp/x', 'rm $(true)-rf /tmp/x', 'rm $(true){-rf,} /tmp/x', 'rm {-rf,} /tmp/x', 'rm {-rf,/tmp/x}', 'rm ${X}-rf /tmp/x', 'rm $X-rf /tmp/x', 'echo `rm $()-rf /tmp/x`', 'rm.exe {-rf,} /tmp/x', 'rm.exe $X-rf /tmp/x', 'Rm.CMD {-rf,} /tmp/x', 'rm.e\\\nxe {-rf,} /tmp/x', 'rm --r {-f,} /tmp/x', 'rm $X\\\nY-rf /tmp/x'], 'rm-unjudged')
    // Behind coproc nothing is judged any more.
    expectAll(['coproc cd /work/tree && rm -rf build', 'coproc ls; rm -rf build', 'coproc ls; rm -r build'], 'not-read', { cwd: '/work/other', roots: ['/work/other'], home: null })
    // The search knows the Windows endings with a line joined inside them.
    expectAll(['echo "$x rm.e\\\nxe -rf /tmp/x"', 'echo "$x r\\\nm.c\\\nmd -rf /tmp/x"', 'echo "$x rm\\\n.exe -rf /tmp/x"'], 'not-read')
    // A message is one only where the command takes one, and only as the value of its option.
    expectAll(['git commit -m -m "$X"', 'git commit --author -m "$X"', 'git rebase -m "$X"', 'git am -m "$X"', 'git checkout -m "$X"', 'git commit -m x -- "$FILE"', 'git "$SUB" -m "$X"', 'git --file="$X" commit -m x', 'git -C "$dir" commit -m "$X"'], 'not-read')
    expectAll(['git merge -m "$MSG" topic', 'git merge -F "$FILE" topic', 'git commit -m "$A" -m "$B"', 'git -C /work/tree commit -m "$MSG"', 'find . -name x.tmp -exec rm {} +'], null)
  })
  it('refuses a setting that changes what git runs: an alias or an included file', () => {
    expectAll(
      [
        "git -c alias.p='push --force' p",
        "git -c alias.x='!rm -rf /tmp/x' x",
        'git -c include.path=/tmp/c commit -m x',
        'git -c includeIf.gitdir:/x.path=/tmp/c status',
        'git -c ALIAS.p=status p',
        'git --config-env alias.p=VAR p',
        'git --config-env=include.path=VAR status',
        "git config alias.p 'push --force'",
        'git config --global alias.co checkout',
        'git config set alias.co checkout',
        'git config include.path /tmp/c',
        'git config --add includeIf.gitdir:/x.path /tmp/c',
        'git-config alias.co checkout'
      ],
      'hooks-override'
    )
    assert.match(rules.judgeCommand('git -c alias.p=status p', PLACE)?.reason ?? '', /alias/)
    expectAll(['git config --get alias.x', 'git config alias.x', 'git config -l', 'git config --unset alias.x', 'git config get include.path', 'git -c aliases.x=y status', 'git -c branch.alias.remote=origin status', 'git -c user.name=alias.x status', 'git config user.name include.path'], null)
  })

  it('judges a dashed git program as git with that subcommand', () => {
    expectAll(['/usr/lib/git-core/git-push --force', 'git-push -f origin main', 'Git-Push.EXE --force', 'sudo git-push origin +main', 'case a in a) git-push --force;; esac'], 'force-push')
    expectAll(['git-reset --hard', '/usr/lib/git-core/git-reset --hard HEAD~1'], 'reset-hard')
    expectAll(['git-stash', 'git-stash pop'], 'stash')
    expectAll(['git-commit --no-verify -m x', 'git-commit -n -m x', 'git-am -n'], 'no-verify')
    expectAll(['git-push origin "$BRANCH"', 'git-pus? --force', 'case a in a) git-pull;; esac', 'git-pu$()sh --force', 'echo "unfinished git-status'], 'not-read')
    expectAll(['git-lfs pull', 'git-crypt unlock', 'git-push origin main', 'git-commit -m "$MSG"', 'git-stash list', 'ls git-hooks', 'case a in a) cat .gitignore; echo confirm;; esac'], null)
  })
  // Delta review 9.
  it('takes a built message only when it cannot become several words', () => {
    expectAll(
      [
        'git commit -m {x,-}n',
        'git commit -m {msg,--no-v}erify',
        'git commit --message={x,--no-{v,v}erify}',
        "git commit -m $(printf 'x -%s' n)",
        "git merge -m $(printf 'x --no-%s' verify) topic",
        "A='x -'; B=n; git commit -m $A$B",
        'git commit -m $MSG',
        'git commit -m "$@"',
        'git commit -m "${a[@]}"',
        'git commit -m "${a[*]}"',
        'git commit -m "${@}"',
        'git commit -m "x"$Y',
        'git commit -m `cat msg`',
        'git commit --message=$MSG',
        'git commit -- --message="$X"',
        'git commit --author --message="$X"',
        'git commit -F $FILE'
      ],
      'not-read'
    )
    expectAll(
      [
        `git commit -m "$(cat <<'EOF'\nan ordinary message\nEOF\n)"`,
        'git commit -m "$MSG"',
        'git commit -m "fix: $(date) and ${X:-y}"',
        'git commit --message="$MSG"',
        'git commit -F "$FILE"',
        'git commit --file="$FILE"',
        'git tag -a v1 -m "$NOTE"',
        'git merge -m "$MSG" topic',
        `git commit -m "it's a {draft}"`,
        'git commit -m "a {x,y} b"'
      ],
      null
    )
  })

  // bash 5.3.20 ends $'\c' at the quote after \c (it prints the two characters \c) and takes the next quote
  // for the start of another text; a shell that takes \c with the character after it for one escape ends the
  // text one quote later. The guard reads such a text both ways, and a refusal of either stands.
  it("reads a text with \\c before the quote of $'...' both ways", () => {
    expectAll(["echo $'\\c''; g$()it pu$()sh --fo$()rce", "echo $'\\c''; r$()m -r$()f /tmp/x", "echo $'\\c''; git push --force", "echo $'\\c''; echo 'git status"], 'not-read')
    expectAll(["echo $'\\c''; echo x'; git push --force"], 'force-push')
    expectAll(["echo $'\\c''; echo hello'", "echo $'a\\c'; echo done"], null)
  })

  it('reads $"..." as a double quote', () => {
    expectAll(['git -c $"include.path=/tmp/c" commit -m x', 'git config $"alias.co" checkout', 'git -c $"core.hooksPath=/tmp/h" status'], 'hooks-override')
    expectAll(['git $"push" --force'], 'force-push')
    expectAll(['echo $"hello"', 'git commit -m $"a message"'], null)
  })

  it('refuses a text nested deeper than it reads when it mentions git or rm at all', () => {
    const deep = (text: string) => `${'eval '.repeat(9)}${text}`
    expectAll([deep('git status'), deep('rm x'), deep('git push --force')], 'not-read')
    expectAll([deep('ls'), `${'eval '.repeat(8)}git status`], null)
  })

  it('takes case for unread only where it is the word of a command', () => {
    expectAll(
      [
        'git commit -m "fix: handle the empty case"',
        `git commit -m "$(cat <<'EOF'\nfix: an edge case in the reader\nEOF\n)"`,
        'git grep "case"',
        'git grep case',
        'git log --grep="edge case"',
        "git log -S'case'",
        'git add src/case/index.ts',
        'rm src/case/index.ts',
        'echo case; git status',
        './case-study && git status'
      ],
      null
    )
    expectAll(['case $x in a) git status;; esac', 'if true; then case $x in a) git status;; esac; fi', 'ca\\\nse $x in a) rm x;; esac', 'echo "$(case a in a) git status;; esac)"', "bash -c 'case a in a) git status;; esac'", 'time case a in a) git status;; esac'], 'not-read')
    expectAll(['case $x in a) git push --force;; esac'], 'force-push')
  })

  it('takes a backslash for unread only inside a backtick substitution', () => {
    expectAll(
      [
        "git commit -m 'Match `\\d+` in ids'",
        "git commit -m 'Fix `foo` in C:\\src and `bar`'",
        "echo `date` && printf 'a\\n' && git status && echo `pwd`",
        'git commit -m "rename \\`parse\\` helper"',
        "echo `date` 'a\\b' `pwd`; git status"
      ],
      null
    )
    expectAll(['echo `echo \\\\n`; git status', "echo `echo 'a\\\\b'`; git status", 'echo "`echo \\\\n`"; rm x'], 'not-read')
  })

  it('takes braces for an expansion only as a pair with a comma or two dots inside', () => {
    expectAll(['git log @{u}..HEAD', 'git diff @{u}...HEAD', 'git diff HEAD@{1}..HEAD', 'git rev-list --count @{upstream}..', 'git show HEAD@{1}:a,b.txt', 'git diff HEAD@{2}..HEAD@{1}', 'rm a{b}', 'git add "{a,b}.ts"', "git add '{'a,b'}'"], null)
    expectAll(['git add {a,b}.ts', 'git add {a,{b,c}}', 'git show HEAD~{1..3}', 'git push {--f,--f}orce', 'git add {a,b"{"c}', 'git add "{"{-n,x}', 'git add a{$x,y}'], 'not-read')
    expectAll(['rm {a,b}', 'rm -r{f,} x'], 'rm-unjudged')
  })

  it('judges the commands of a plain group, which is no built word', () => {
    expectAll(['{ git status; git diff; } > out.txt', 'test -d .git || { echo none; git init; }', '{ echo "$x"; }', '{ rm build/a.o; }'], null)
    expectAll(['{ git push --force; }', 'test -d .git || { git push -f; }'], 'force-push')
    expectAll(['{ git stash; }'], 'stash')
    // A function is a documented way around; one written in the command itself is judged where it is defined.
    expectAll(['f() { git status; }; f'], null)
    expectAll(['f() { git push --force; }; f'], 'force-push')
  })
})
