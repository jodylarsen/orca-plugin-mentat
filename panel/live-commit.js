// The footer line that says which commit the worker runs (src/live-commit.ts). Pure: text only, set with textContent.

/** The footer text and whether it is a warning: the folder moved on, or origin/main is not what runs. A view the worker did not send says nothing. */
export function liveCommitFooter(view) {
  if (!view || typeof view.text !== 'string') return { text: '', warn: false }
  return { text: view.text, warn: view.reloadNeeded === true || view.mainDiffers === true }
}
