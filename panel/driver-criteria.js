// Completion criteria in the Driver tab (pure): their words, the check of a file path, and the editor
// the owner sets them with.
import { driverButton } from './driver-html.js'
import { esc } from './mindmap.js'

/** The completion criteria in the owner's words; a test checks that every kind is here. */
export const CRITERION_LABELS = {
  committed: 'everything is committed',
  pushed: 'the branch is pushed',
  'gates-pass': 'the quality gates pass',
  'pr-open': 'a pull request exists',
  'ci-green': 'CI succeeded',
  'review-clean': 'the review is clean',
  'pr-merged': 'the pull request is merged',
  'merged-to-base': 'the work is in the base branch',
  'file-exists': 'the file it has to deliver exists',
  'owner-accepted': 'you accepted the work'
}
/** What the criteria editor offers. */
export const EDITABLE_CRITERIA = Object.keys(CRITERION_LABELS)

export function criterionLabel(kind) {
  return Object.hasOwn(CRITERION_LABELS, kind) ? CRITERION_LABELS[kind] : String(kind)
}

/** The longest path of a deliverable; `MAX_FILE_PATH` in src/driver-limits.ts (a test compares the two). */
export const MAX_FILE_PATH = 200

/**
 * Why `path` cannot name a deliverable; '' when it can. The same rule as `criteriaProblems` in
 * src/work-item.ts (a test compares the two).
 */
export function filePathProblem(path) {
  if (!path.trim()) return 'Type the path of a file.'
  if (path.length > MAX_FILE_PATH) return `The path is longer than ${MAX_FILE_PATH} characters.`
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(path)) return 'The path has characters nobody can see.'
  const outside = path.includes('\\') || /^[A-Za-z]:/.test(path) || path.split('/').some((part) => part === '' || part === '.' || part === '..')
  return outside ? 'The path must be relative to the worktree, with forward slashes and no "." or "..".' : ''
}

function fileRowHtml(path, index, busy) {
  const remove = driverButton({ action: 'remove-file', label: 'Remove', focus: `remove-file-${index}`, aria: `Remove ${path}`, disabled: busy, data: { index } })
  return `<li class="driver-file"><code>${esc(path)}</code> ${remove}</li>`
}

function filesHtml(editor, busy) {
  if (!editor.kinds.includes('file-exists')) return ''
  const unknown = editor.pathsUnknown
    ? '<div class="ins-k">The paths this work already names are not known here. List every file it has to deliver.</div>'
    : ''
  return `
    <div class="driver-files">
      <div class="ins-k">Files it has to deliver, relative to the worktree:</div>
      ${unknown}
      <ul class="driver-list">${(editor.files ?? []).map((path, i) => fileRowHtml(path, i, busy)).join('')}</ul>
      <div class="ins-actions">
        <input type="text" class="driver-path" data-driver-file-draft data-driver-focus="file-draft" aria-label="Path of a file to deliver" value="${esc(editor.draft ?? '')}"${busy ? ' disabled' : ''}>
        ${driverButton({ action: 'add-file', label: 'Add', focus: 'add-file', disabled: busy })}
      </div>
    </div>`
}

/** The editor of the session with `key`; '' when it is not the one open. */
export function criteriaEditorHtml(key, ui) {
  const editor = ui.editor
  if (editor?.key !== key) return ''
  const boxes = EDITABLE_CRITERIA.map(
    (kind) =>
      `<label class="driver-check"><input type="checkbox" data-driver-criterion="${esc(kind)}" data-driver-focus="criterion-${esc(kind)}"${editor.kinds.includes(kind) ? ' checked' : ''}${ui.busy ? ' disabled' : ''}> ${esc(CRITERION_LABELS[kind])}</label>`
  ).join('')
  return `
    <fieldset class="driver-editor">
      <legend>This work is finished when</legend>
      ${boxes}
      ${filesHtml(editor, ui.busy)}
      ${editor.problem ? `<div class="c-error driver-problem" role="alert">${esc(editor.problem)}</div>` : ''}
      <div class="ins-actions">
        ${driverButton({ action: 'save-criteria', label: 'Save', focus: 'save-criteria', disabled: ui.busy })}
        ${driverButton({ action: 'cancel-criteria', label: 'Cancel', focus: 'cancel-criteria', disabled: ui.busy })}
      </div>
    </fieldset>`
}
