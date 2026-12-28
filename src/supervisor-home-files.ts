/** The text of the files Mentat creates in the supervisor home. Nothing here names a machine, a user or a site. */

/** Lines of the folder's `.gitignore`: the machine-specific settings, and Python's byte-code caches. */
export const SUPERVISOR_GITIGNORE = [
  '# Machine-specific permissions; not committed.',
  '.claude/settings.local.json',
  '__pycache__/',
  ''
].join('\n')

/** The skeleton of `.claude/settings.local.json`: an empty object the owner fills in for this machine. */
export const SUPERVISOR_LOCAL_SETTINGS_SKELETON = '{}\n'

/** The README of a supervisor home Mentat created. */
export function supervisorReadme(): string {
  return [
    '# supervisor',
    '',
    'The working folder of the Orca supervisor Claude session. The Mentat plugin created this folder',
    'and its git repository (branch `main`, no remote). The first commit holds only this file; the',
    'second holds the files Mentat created beside it. Mentat never overwrites a file that is already',
    'here.',
    '',
    '## Layout',
    '',
    '- `.claude/settings.json`: the shared permissions of the supervisor session, committed. A Claude',
    '  Code session started in this folder reads them without extra flags. They are generic: an',
    '  Orca-orchestration, read-only-git and `gh` allow list on top of a `dontAsk` mode, with everything',
    '  else denied.',
    '- `.claude/settings.local.json`: permissions that belong to this machine only (a helper script you',
    '  use, a folder to keep the session out of). It is listed in `.gitignore`, so it is never committed.',
    '  Mentat creates it as an empty object and never overwrites it. Claude Code merges it with',
    '  `settings.json`, so the supervisor profile gets both: the shared list and your local additions.',
    '- `prompts/`: the supervisor prompt files, `proposals/` for the supervisor\'s self-review proposals,',
    '  and the briefing prompt. The folder is the default value of the Mentat setting',
    '  `supervisorPromptDir`.',
    '',
    '## Commits',
    '',
    'Mentat commits here as `Mentat <mentat@localhost>`, after the supervisor\'s self-review and after',
    'you approve, reject or switch a prompt in the panel, but only when the prompt folder is inside',
    'this repository. It never touches the approval record: that lives in Mentat\'s state folder, outside',
    'this repository, holds the hash of the approved prompt, and only you can change it.',
    '',
    'Review `.claude/settings.local.json` whenever you change it: an addition there can widen what the',
    'supervisor session may do.',
    ''
  ].join('\n')
}
