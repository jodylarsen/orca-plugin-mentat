// Completion criteria in the Driver tab (pure): their words and the editor the owner sets them with.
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
/** What the criteria editor offers: `file-exists` needs a path, which this tab cannot ask for. */
export const EDITABLE_CRITERIA = Object.keys(CRITERION_LABELS).filter((k) => k !== 'file-exists')

export function criterionLabel(kind) {
  return Object.hasOwn(CRITERION_LABELS, kind) ? CRITERION_LABELS[kind] : String(kind)
}

export function criteriaEditorHtml(s, ui) {
  if (ui.editor?.key !== s.key) return ''
  const boxes = EDITABLE_CRITERIA.map(
    (kind) =>
      `<label class="driver-check"><input type="checkbox" data-driver-criterion="${esc(kind)}" data-driver-focus="criterion-${esc(kind)}"${ui.editor.kinds.includes(kind) ? ' checked' : ''}${ui.busy ? ' disabled' : ''}> ${esc(CRITERION_LABELS[kind])}</label>`
  ).join('')
  const file = s.criteria.some((c) => c.kind === 'file-exists')
    ? '<div class="ins-k">This work also has to deliver a file. Saving here removes that criterion.</div>'
    : ''
  return `
    <fieldset class="driver-editor">
      <legend>This work is finished when</legend>
      ${boxes}
      ${file}
      <div class="ins-actions">
        ${driverButton({ action: 'save-criteria', label: 'Save', focus: 'save-criteria', disabled: ui.busy })}
        ${driverButton({ action: 'cancel-criteria', label: 'Cancel', focus: 'cancel-criteria', disabled: ui.busy })}
      </div>
    </fieldset>`
}
