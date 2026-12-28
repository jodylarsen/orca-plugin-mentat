import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, it } from 'node:test'
import { proposalsDir, readApprovedRecord, resolveActivePrompt } from './prompt-approval'
import { resolvePromptDirSetting } from './prompt-dir'
import { defaultPaths, withPromptDir } from './supervisor-state'
import { approveCurrentPrompt, promptVersionFile, readPromptVersion, switchPromptVersion } from './prompt-versions'

const tempDirs: string[] = []
const tempDir = (prefix: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  while (tempDirs.length) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

// Fixtures are built under the temp folder, so they are absolute on every platform and name no account.
const HOME = path.resolve(path.join(os.tmpdir(), 'mentat-home-fixture'))
// A neutral root for tests that run POSIX rules whatever the host is (so not os.tmpdir(), which is C:\ on Windows).
const P_ROOT = path.posix.join(path.posix.sep, 'mentat-fixture')
const P_HOME = path.posix.join(P_ROOT, 'home')
// Tests that run Windows rules use literal C:\ paths: they are pure string inputs to path.win32 and touch no file system.
const WIN_HOME = 'C:\\Users\\fixture'
const FIXTURE_DIR = path.resolve(path.join(os.tmpdir(), 'mentat-prompts-fixture'))

describe('defaultPaths prompt folder', () => {
  it('is <home>/prompts/orca-supervisor when no folder is given', () => {
    const paths = defaultPaths(HOME)
    assert.equal(paths.promptDir, path.join(HOME, 'prompts/orca-supervisor'))
    assert.equal(paths.promptFile, path.join(HOME, 'prompts/orca-supervisor', 'current.txt'))
  })

  it('uses a given folder and leaves every other path alone', () => {
    const dir = FIXTURE_DIR
    const paths = defaultPaths(HOME, { promptDir: dir })
    assert.equal(paths.promptDir, dir)
    assert.equal(paths.promptFile, path.join(dir, 'current.txt'))
    assert.deepEqual({ ...paths, promptDir: '', promptFile: '' }, { ...defaultPaths(HOME), promptDir: '', promptFile: '' })
  })

  it('withPromptDir returns a copy and keeps the original', () => {
    const base = defaultPaths(HOME)
    const moved = withPromptDir(base, path.join(FIXTURE_DIR, 'p'))
    assert.equal(moved.promptFile, path.join(path.join(FIXTURE_DIR, 'p'), 'current.txt'))
    assert.equal(base.promptDir, path.join(HOME, 'prompts/orca-supervisor'))
    assert.equal(moved.stateDir, base.stateDir)
  })
})

describe('resolvePromptDirSetting', () => {
  it('uses the default for an unset, empty or blank setting, without an error', () => {
    for (const value of [undefined, null, '', '   ', '\t\n']) {
      assert.deepEqual(resolvePromptDirSetting(value, HOME), { dir: null }, JSON.stringify(value))
    }
  })

  it('takes an absolute path, trimmed and normalised', () => {
    const abs = FIXTURE_DIR
    assert.deepEqual(resolvePromptDirSetting(`  ${abs}  `, HOME), { dir: abs })
    assert.deepEqual(resolvePromptDirSetting(`${abs}${path.sep}.${path.sep}x${path.sep}..`, HOME), { dir: abs })
    assert.deepEqual(resolvePromptDirSetting(`${abs}${path.sep}`, HOME), { dir: abs })
  })

  it('expands ~/ with the home directory', () => {
    assert.deepEqual(resolvePromptDirSetting('~/Developer/prompts', HOME), { dir: path.join(HOME, 'Developer/prompts') })
    assert.deepEqual(resolvePromptDirSetting(' ~/a/../b ', HOME), { dir: path.join(HOME, 'b') })
  })

  it('refuses a relative path and says why', () => {
    for (const value of ['prompts', './prompts', '../prompts', 'a/b', '~user/x', '~', '.']) {
      const res = resolvePromptDirSetting(value, HOME)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /supervisorPromptDir/, value)
      assert.match(res.error ?? '', /absolute|~\//, value)
    }
  })

  it('refuses a NUL byte, a non-string, an over-long value, the home folder and a filesystem root', () => {
    const cases: unknown[] = [path.join(FIXTURE_DIR, 'a') + '\0b', 42, true, {}, `/${'a'.repeat(500)}`, '~/', '~/.', HOME, path.parse(HOME).root]
    for (const value of cases) {
      const res = resolvePromptDirSetting(value, HOME)
      assert.equal(res.dir, null, String(value).slice(0, 20))
      assert.ok(res.error, String(value).slice(0, 20))
    }
  })

  it('never echoes more than the setting name and a short quote of the value', () => {
    const res = resolvePromptDirSetting(`x${'y'.repeat(499)}`, HOME)
    assert.ok((res.error ?? '').length < 400)
  })

  it('handles Windows paths without POSIX assumptions', () => {
    const home = WIN_HOME
    const w = path.win32
    assert.deepEqual(resolvePromptDirSetting('D:\\prompts\\sup', home, w), { dir: 'D:\\prompts\\sup' })
    assert.deepEqual(resolvePromptDirSetting('d:/prompts/./sup/', home, w), { dir: 'd:\\prompts\\sup' })
    assert.deepEqual(resolvePromptDirSetting('\\\\server\\share\\prompts', home, w), { dir: '\\\\server\\share\\prompts' })
    assert.deepEqual(resolvePromptDirSetting('~/prompts', home, w), { dir: `${WIN_HOME}\\prompts` })
    assert.deepEqual(resolvePromptDirSetting('~\\prompts', home, w), { dir: `${WIN_HOME}\\prompts` })
    assert.equal(resolvePromptDirSetting('prompts\\sup', home, w).dir, null)
    assert.equal(resolvePromptDirSetting('C:', home, w).dir, null)
    assert.equal(resolvePromptDirSetting('C:\\', home, w).dir, null)
    assert.equal(resolvePromptDirSetting('/srv/prompts', home, w).dir, null, 'no drive: not absolute on Windows')
  })

  it('does not treat ~\\ as home on POSIX', () => {
    const res = resolvePromptDirSetting('~\\prompts', HOME, path.posix)
    assert.equal(res.dir, null)
  })
})

describe('resolvePromptDirSetting: folders that are too broad or sensitive', () => {
  const posix = path.posix
  const pHome = P_HOME
  const pState = `${P_HOME}/.local/state/orca-supervisor`
  const asLinux = { stateDir: pState, platform: 'linux' as const }

  it('refuses the home folder, every ancestor of it, and the filesystem root', () => {
    for (const value of ['/', P_ROOT, pHome, `${pHome}/`, `${pHome}/sub/..`, `${pHome}/..`, '~/..', '~/', '~/../../']) {
      const res = resolvePromptDirSetting(value, pHome, posix, asLinux)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /home folder/, value)
    }
  })

  it('refuses the Mentat state folder and any folder that contains it', () => {
    for (const value of [pState, `${pState}/`, `${pHome}/.local/state`, `${pHome}/.local`, '~/.local/state/orca-supervisor']) {
      const res = resolvePromptDirSetting(value, pHome, posix, asLinux)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /state folder/, value)
    }
  })

  it('allows a folder inside the state folder only if it is not the state folder itself', () => {
    // Not asked to refuse it: the state folder has its own files, but nothing there is secret.
    assert.deepEqual(resolvePromptDirSetting(`${pState}/prompts`, pHome, posix, asLinux), { dir: `${pState}/prompts` })
  })

  it('refuses the well-known secret folders under home, and anything inside them', () => {
    for (const name of ['.ssh', '.gnupg', '.aws', '.config']) {
      for (const value of [`~/${name}`, `~/${name}/prompts`, `${pHome}/${name}/a/b`]) {
        const res = resolvePromptDirSetting(value, pHome, posix, asLinux)
        assert.equal(res.dir, null, value)
        assert.match(res.error ?? '', new RegExp(`sensitive folder.*${name.replace('.', '\\.')}`), value)
      }
    }
  })

  it('refuses system folders', () => {
    for (const value of ['/etc', '/etc/ssl/private', '/proc', '/proc/1', '/sys', '/dev', '/boot', '/bin', '/sbin', '/lib', '/lib64', '/usr', '/var', '/opt', '/srv', '/root', '/tmp']) {
      const res = resolvePromptDirSetting(value, pHome, posix, asLinux)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /system folder/, value)
    }
    for (const value of ['/System/Library', '/Library', '/Applications', '/private/etc/x', '/Users', '/Volumes']) {
      const res = resolvePromptDirSetting(value, pHome, posix, { stateDir: pState, platform: 'darwin' })
      assert.equal(res.dir, null, value)
    }
  })

  it('allows ordinary folders, including names that only start like a refused one', () => {
    for (const value of ['~/prompts', '~/Developer/prompts', '~/.ssh-notes/p', '~/.configs', '~/.local/share/prompts', `${pHome}/.sshx`, '/etc2/p', '/opt/mentat/prompts', '/srv/mentat/prompts', '/var/lib/mentat-prompts']) {
      const res = resolvePromptDirSetting(value, pHome, posix, asLinux)
      assert.ok(res.dir, `${value}: ${res.error}`)
    }
  })

  it('works without a state folder given', () => {
    assert.equal(resolvePromptDirSetting('~/.local/state', pHome, posix, { platform: 'linux' }).error, undefined)
  })

  const win = path.win32
  const wHome = WIN_HOME
  const wState = `${WIN_HOME}\\.local\\state\\orca-supervisor`
  const asWin = { stateDir: wState, platform: 'win32' as const }

  it('applies the same refusals under Windows rules', () => {
    const cases: Array<[string, RegExp]> = [
      ['C:\\Users', /home folder/],
      ['C:\\Users\\fixture\\..', /home folder/],
      ['C:\\Users\\fixture', /home folder/],
      ['~/..', /home folder/],
      ['C:\\', /home folder|root/],
      ['D:\\', /root/],
      ['\\\\server\\share', /root/],
      [wState, /state folder/],
      ['C:\\Users\\fixture\\.local', /state folder/],
      ['C:\\Users\\fixture\\.ssh', /sensitive folder/],
      ['C:\\Users\\fixture\\.gnupg\\x', /sensitive folder/],
      ['C:\\Users\\fixture\\.aws', /sensitive folder/],
      ['C:\\Users\\fixture\\.config\\y', /sensitive folder/],
      ['C:\\Windows', /system folder/],
      ['C:\\Windows\\System32\\x', /system folder/],
      ['D:\\Windows', /system folder/],
      ['C:\\Program Files\\x', /system folder/],
      ['C:\\Program Files (x86)', /system folder/],
      ['C:\\ProgramData', /system folder/]
    ]
    for (const [value, why] of cases) {
      const res = resolvePromptDirSetting(value, wHome, win, asWin)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', why, value)
    }
    for (const value of ['D:\\prompts', 'C:\\Users\\fixture\\prompts', 'C:\\Users\\fixture\\.sshx', 'C:\\Windows2\\p', '~/Developer/prompts']) {
      const res = resolvePromptDirSetting(value, wHome, win, asWin)
      assert.ok(res.dir, `${value}: ${res.error}`)
    }
  })
})

describe('resolvePromptDirSetting: more credential folders under home', () => {
  const home = path.posix.join(path.posix.sep, 'mentat-fixture', 'home')
  const winHome = 'C:\\Users\\fixture' // a pure string input to path.win32
  const folders = (names: string[], base: string, api: typeof path.posix | typeof path.win32, platform: NodeJS.Platform) => {
    for (const name of names) {
      for (const value of [api.join(base, name), api.join(base, name, 'prompts'), `~/${name.split(/[\\/]/).join('/')}`]) {
        const res = resolvePromptDirSetting(value, base, api, { platform, hostname: 'ws01' })
        assert.equal(res.dir, null, value)
        assert.match(res.error ?? '', /sensitive folder/, value)
      }
    }
  }

  it('refuses .kube, .docker, .netrc, .password-store and the keyrings folder everywhere', () => {
    const names = ['.kube', '.docker', '.netrc', '.password-store', path.posix.join('.local', 'share', 'keyrings')]
    folders(names, home, path.posix, 'linux')
    folders(names, home, path.posix, 'darwin')
    folders(names, winHome, path.win32, 'win32')
  })

  it('refuses AppData on Windows only', () => {
    folders(['AppData', 'AppData\\Roaming\\x'], winHome, path.win32, 'win32')
    assert.ok(resolvePromptDirSetting(path.posix.join(home, 'AppData'), home, path.posix, { platform: 'linux' }).dir)
  })

  it('refuses Library/Keychains on macOS only', () => {
    folders([path.posix.join('Library', 'Keychains')], home, path.posix, 'darwin')
    assert.ok(resolvePromptDirSetting(path.posix.join(home, 'Library', 'Keychains'), home, path.posix, { platform: 'linux' }).dir)
    assert.ok(resolvePromptDirSetting(path.posix.join(home, 'Library', 'Prompts'), home, path.posix, { platform: 'darwin' }).dir, 'the rest of ~/Library is allowed')
  })

  it('allows names that only start like one of these', () => {
    for (const name of ['.kubernetes', '.docker-notes', '.netrc2/x', '.password-store-old', '.local/share/keyrings-old', '.local/share/prompts']) {
      assert.ok(resolvePromptDirSetting(path.posix.join(home, name), home, path.posix, { platform: 'linux' }).dir, name)
    }
    assert.ok(resolvePromptDirSetting('C:\\Users\\fixture\\AppDataX', winHome, path.win32, { platform: 'win32', hostname: 'ws01' }).dir)
  })
})

describe('resolvePromptDirSetting: folders that contain a credential folder', () => {
  const home = P_HOME
  const winHome = WIN_HOME // a pure string input to path.win32
  const linux = { platform: 'linux' as const }

  it('refuses the folders above ~/.local/share/keyrings as well as inside it', () => {
    for (const value of ['~/.local', '~/.local/share', '~/.local/share/keyrings', '~/.local/share/keyrings/x', `${home}/.local/share/`]) {
      const res = resolvePromptDirSetting(value, home, path.posix, linux)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /sensitive folder .*\.local\/share\/keyrings/, value)
    }
  })

  it('allows a sibling that holds no credential folder', () => {
    for (const value of ['~/.local/share/prompts', '~/.local/share/keyrings-old', '~/.local/bin', '~/.local/share/prompts/keyrings']) {
      const res = resolvePromptDirSetting(value, home, path.posix, linux)
      assert.ok(res.dir, `${value}: ${res.error}`)
    }
  })

  it('refuses ~/Library, which holds Keychains, on macOS only', () => {
    const mac = { platform: 'darwin' as const }
    for (const value of ['~/Library', '~/Library/Keychains', '~/Library/Keychains/x']) {
      assert.equal(resolvePromptDirSetting(value, home, path.posix, mac).dir, null, value)
    }
    for (const value of ['~/Library/Application Support/prompts', '~/Library/Prompts']) {
      assert.ok(resolvePromptDirSetting(value, home, path.posix, mac).dir, value)
    }
    assert.ok(resolvePromptDirSetting('~/Library', home, path.posix, linux).dir, 'an ordinary folder on Linux')
  })

  it('refuses AppData and everything inside it on Windows, and allows its siblings', () => {
    const win = { platform: 'win32' as const, hostname: 'ws01' }
    for (const value of ['~/AppData', '~/AppData/Local/prompts', `${winHome}\\AppData\\Roaming`]) {
      assert.equal(resolvePromptDirSetting(value, winHome, path.win32, win).dir, null, value)
    }
    for (const value of ['~/AppDataX', '~/Documents/prompts']) {
      assert.ok(resolvePromptDirSetting(value, winHome, path.win32, win).dir, value)
    }
  })
})

describe('resolvePromptDirSetting: letter case', () => {
  it('ignores case under Windows rules and keeps the case the owner typed', () => {
    const home = WIN_HOME
    const opts = { stateDir: `${home}\\.local\\state\\orca-supervisor`, platform: 'win32' as const }
    for (const value of ['c:\\USERS\\FIXTURE', 'c:\\users', 'C:\\Users\\FIXTURE\\.SSH', '~/.Gnupg', 'c:\\windows\\system32', 'C:\\PROGRAM FILES', 'c:\\USERS\\fixture\\.LOCAL\\State', 'D:\\']) {
      assert.equal(resolvePromptDirSetting(value, home, path.win32, opts).dir, null, value)
    }
    assert.deepEqual(resolvePromptDirSetting('d:\\Prompts\\Sup', home, path.win32, opts), { dir: 'd:\\Prompts\\Sup' })
    assert.deepEqual(resolvePromptDirSetting('C:\\USERS\\FIXTURE\\Prompts', home, path.win32, opts), { dir: 'C:\\USERS\\FIXTURE\\Prompts' })
  })

  it('ignores case on macOS', () => {
    const opts = { stateDir: '/Users/fixture/.local/state/orca-supervisor', platform: 'darwin' as const }
    for (const value of ['/users/FIXTURE', '/USERS', '/Users/Fixture/.SSH/x', '/system/library', '/USERS/fixture/.LOCAL/state']) {
      assert.equal(resolvePromptDirSetting(value, '/Users/fixture', path.posix, opts).dir, null, value)
    }
  })

  it('is case-sensitive on Linux, where a differently cased home is another folder', () => {
    const opts = { stateDir: `${P_HOME}/.local/state/orca-supervisor`, platform: 'linux' as const }
    for (const value of [P_HOME.toUpperCase(), `${P_ROOT.toUpperCase()}/home/prompts`, '/ETC', `${P_HOME}/.SSH`, `${P_HOME.toUpperCase()}/.ssh`]) {
      assert.ok(resolvePromptDirSetting(value, P_HOME, path.posix, opts).dir, value)
    }
  })
})

describe('resolvePromptDirSetting: Windows spellings that name a folder another way', () => {
  // These are pure string inputs to path.win32; nothing here touches a Windows file system.
  const home = 'C:\\Users\\fixture'
  const opts = { stateDir: `${home}\\.local\\state\\orca-supervisor`, platform: 'win32' as const, hostname: 'WS01' }
  const resolve = (value: string) => resolvePromptDirSetting(value, home, path.win32, opts)

  it('refuses extended-length and device paths, in both slash spellings', () => {
    for (const value of ['\\\\?\\C:\\Users\\fixture\\.ssh', '//?/C:/Users/fixture/.ssh', '\\\\.\\C:\\Users\\fixture\\.ssh', '//./C:/prompts', '\\\\?\\D:\\prompts', '\\\\?\\UNC\\server\\share\\p']) {
      const res = resolve(value)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /extended-length|device/, value)
    }
  })

  it('refuses a UNC path to this machine or an administrative share', () => {
    for (const value of ['\\\\localhost\\C$\\Users\\fixture\\.ssh', '\\\\LOCALHOST\\share\\p', '\\\\127.0.0.1\\share\\p', '\\\\::1\\share\\p', '\\\\[::1]\\share\\p', '\\\\ws01\\share\\p', '\\\\WS01.corp.example\\share\\p', '\\\\server\\C$\\p', '\\\\server\\ADMIN$\\p', '//server/d$/p']) {
      const res = resolve(value)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /UNC|share/, value)
    }
  })

  it('refuses 8.3 short names', () => {
    for (const value of ['C:\\Users\\FIXTU~1\\.ssh', 'C:\\PROGRA~1\\x', 'D:\\prompts\\SUPERV~2', '~/PROMPT~1']) {
      const res = resolve(value)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /short name|8\.3/, value)
    }
  })

  it('refuses a component that ends in a dot or a space, which Windows drops', () => {
    for (const value of ['C:\\Users\\fixture\\.ssh.', 'C:\\Users\\fixture\\.ssh \\keys', 'D:\\prompts.\\x', '~/.ssh.', 'D:\\a \\b']) {
      const res = resolve(value)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /ends in a dot or a space/, value)
    }
  })

  it('still accepts ordinary drive, home, other-drive and server-share folders', () => {
    const accepted: Array<[string, string]> = [
      ['C:\\Users\\fixture\\prompts', 'C:\\Users\\fixture\\prompts'],
      ['D:\\prompts', 'D:\\prompts'],
      ['d:/prompts/sup', 'd:\\prompts\\sup'],
      ['~/Developer/prompts', 'C:\\Users\\fixture\\Developer\\prompts'],
      ['\\\\server\\share\\prompts', '\\\\server\\share\\prompts'],
      ['\\\\fileserver.corp.example\\team\\prompts', '\\\\fileserver.corp.example\\team\\prompts'],
      ['C:\\Users\\fixture\\.hidden.d\\x', 'C:\\Users\\fixture\\.hidden.d\\x'],
      ['C:\\Users\\fixture\\a..b', 'C:\\Users\\fixture\\a..b'],
      ['C:\\Users\\fixture\\x\\..\\prompts', 'C:\\Users\\fixture\\prompts']
    ]
    for (const [value, dir] of accepted) assert.deepEqual(resolve(value), { dir }, value)
  })

  it('applies none of these rules under POSIX rules, where such names are ordinary', () => {
    const base = path.posix.join(path.posix.sep, 'mentat-fixture')
    const res = resolvePromptDirSetting(path.posix.join(base, 'prompts.d', 'SUPERV~2', 'x '), path.posix.join(base, 'home'), path.posix, { platform: 'linux' })
    assert.ok(res.dir, res.error)
  })
})

describe('resolvePromptDirSetting: Windows alternate data streams and loopback spellings', () => {
  // Pure string inputs to path.win32; nothing here touches a Windows file system.
  const home = WIN_HOME
  const opts = { stateDir: `${home}\\.local\\state\\orca-supervisor`, platform: 'win32' as const, hostname: 'WS01' }
  const resolve = (value: string) => resolvePromptDirSetting(value, home, path.win32, opts)

  it('refuses a colon in a component below the drive or the share (NTFS stream syntax)', () => {
    for (const value of [`${home}\\.ssh::$INDEX_ALLOCATION`, `${home}\\.ssh:$I30:$INDEX_ALLOCATION`, 'D:\\prompts:stream', 'D:\\a\\b:c\\d', '\\\\server\\share\\dir:stream', '~/.ssh::$INDEX_ALLOCATION']) {
      const res = resolve(value)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /colon|stream/, value)
    }
  })

  it('refuses a UNC host that is a trailing-dot, numeric or ipv6-literal spelling of this machine', () => {
    for (const value of ['\\\\localhost.\\C$\\x', '\\\\localhost.\\share\\p', '\\\\LOCALHOST..\\share\\p', '\\\\ws01.\\share\\p',
      '\\\\127.0.0.1\\share\\p', '\\\\127.1\\share\\p', '\\\\127.255.0.3\\share\\p', '\\\\127.0.0.1.\\share\\p', '\\\\0\\share\\p', '\\\\0.0.0.0\\share\\p',
      '\\\\2130706433\\share\\p', '\\\\0x7f000001\\share\\p', '\\\\0x7f.1\\share\\p', '\\\\017700000001\\share\\p',
      '\\\\0--1.ipv6-literal.net\\share\\p', '\\\\FE80--1s2.IPV6-LITERAL.NET\\share\\p']) {
      const res = resolve(value)
      assert.equal(res.dir, null, value)
      assert.match(res.error ?? '', /UNC/, value)
    }
  })

  it('still accepts ordinary folders', () => {
    for (const value of ['D:\\prompts', '\\\\server\\share\\prompts', 'C:\\x\\v1.2\\prompts', '\\\\10.1.2.3\\share\\p', '\\\\128.0.0.1\\share\\p', '\\\\files.corp.example\\team\\p', '\\\\1270.example\\share\\p', '\\\\0day\\share\\p']) {
      const res = resolve(value)
      assert.ok(res.dir, `${value}: ${res.error}`)
    }
  })
})

describe('a prompt folder that is a symlink', () => {
  /** A real folder holding v1 with current.txt as a relative link, and a link to that folder. */
  function linkedFolder(): { real: string; link: string } | null {
    const root = tempDir('mentat-promptdir-')
    const real = path.join(root, 'repo', 'prompts')
    const link = path.join(root, 'linked')
    fs.mkdirSync(real, { recursive: true })
    try {
      fs.symlinkSync(real, link, 'dir')
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code === 'EPERM' || (err as NodeJS.ErrnoException).code === 'EACCES') return null
      throw err
    }
    return { real, link }
  }

  it('passes the realpath containment checks of approval and version switching', (t) => {
    const folders = linkedFolder()
    if (!folders) return t.skip('symlink creation is not permitted here')
    const home = tempDir('mentat-promptdir-home-')
    const paths = defaultPaths(home, { promptDir: folders.link })
    fs.mkdirSync(paths.briefingsDir, { recursive: true })
    const v1 = 'One. Check {cycle}, then write {completed_path}.'
    const v2 = 'Two. Check {cycle}, then write {completed_path}.'
    fs.writeFileSync(path.join(folders.real, 'supervisor-prompt-v1.txt'), v1, 'utf8')
    fs.writeFileSync(path.join(folders.real, 'supervisor-prompt-v2.txt'), v2, 'utf8')
    fs.symlinkSync('supervisor-prompt-v1.txt', path.join(folders.real, 'current.txt'))

    // The first look adopts the file current.txt links to; it is read through the linked folder.
    assert.equal(resolveActivePrompt(paths).text, v1)
    assert.equal(readApprovedRecord(paths).record?.fileName, 'supervisor-prompt-v1.txt')

    // An edit made outside Mentat is not used until the owner approves it (the containment check
    // compares the real folder with the real folder of the file current.txt resolves to).
    const edited = `${v1}\nEdited.`
    fs.writeFileSync(path.join(folders.real, 'supervisor-prompt-v1.txt'), edited, 'utf8')
    assert.equal(resolveActivePrompt(paths).text, v1)
    assert.ok(resolveActivePrompt(paths).warning)
    approveCurrentPrompt(shaOf(edited), paths)
    assert.equal(resolveActivePrompt(paths).text, edited)

    // Switching goes through promptVersionPath's containment check on the linked folder.
    const view = readPromptVersion('supervisor-prompt-v2', paths)
    switchPromptVersion('supervisor-prompt-v2', view.sha256, paths)
    assert.equal(fs.readlinkSync(path.join(folders.real, 'current.txt')), 'supervisor-prompt-v2.txt')
    assert.equal(resolveActivePrompt(paths).text, v2)
    assert.equal(promptVersionFile('supervisor-prompt-v1', paths), path.join(folders.link, 'supervisor-prompt-v1.txt'))
  })

  it('proposals live inside the linked folder', (t) => {
    const folders = linkedFolder()
    if (!folders) return t.skip('symlink creation is not permitted here')
    const paths = defaultPaths(tempDir('mentat-promptdir-home-'), { promptDir: folders.link })
    assert.equal(proposalsDir(paths), path.join(folders.link, 'proposals'))
  })

  it('a current.txt that leaves the folder is still refused when the folder is a link', (t) => {
    const folders = linkedFolder()
    if (!folders) return t.skip('symlink creation is not permitted here')
    const paths = defaultPaths(tempDir('mentat-promptdir-home-'), { promptDir: folders.link })
    const elsewhere = tempDir('mentat-promptdir-else-')
    fs.writeFileSync(path.join(elsewhere, 'v9.txt'), 'Nine. {cycle} {completed_path}', 'utf8')
    fs.symlinkSync(path.join(elsewhere, 'v9.txt'), path.join(folders.real, 'current.txt'))
    assert.throws(() => approveCurrentPrompt(shaOf('Nine. {cycle} {completed_path}'), paths), /outside the prompt directory/)
  })
})

function shaOf(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}
