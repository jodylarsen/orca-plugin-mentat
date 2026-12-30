import test from 'node:test'
import assert from 'node:assert/strict'
import { createReviewProcessController } from './review-process-actions.js'

const process = () => ({
  schema: 1,
  lenses: [],
  reviewers: { codex: true, claude: true, google: true },
  minReviewers: 1,
  wholeRoundCap: 3,
  deltaReviewCap: 5,
  blocking: { beforeCap: ['critical', 'high', 'medium', 'low'], atCap: ['critical', 'high'], delta: ['critical', 'high'] },
  extraInstructions: ''
})

/** The controller with a document that only records its listeners: an event is handed to them as the page would. */
function harness() {
  const h = { sent: [], toasts: [], listeners: {} }
  let snapshot = {
    review: {
      process: process(),
      defaults: process(),
      errors: [],
      stored: true,
      revision: 'r1',
      reviewers: [{ name: 'codex', label: 'Codex', configured: true }],
      limits: { lenses: 8, lensTitleChars: 80, lensInstructionChars: 1200, extraInstructionChars: 2000, wholeRoundCap: 10, deltaReviewCap: 20, reviewers: 3 }
    }
  }
  const form = { dataset: { revision: 'r1' }, querySelector: () => null, querySelectorAll: () => [] }
  globalThis.document = { querySelector: () => form }
  h.controller = createReviewProcessController({
    api: { plugin: { request: async (method, data) => (h.sent.push([method, data]), null) } },
    getSnapshot: () => snapshot,
    setSnapshot: (s) => (snapshot = s),
    render: () => {},
    showToast: (msg, isError) => h.toasts.push([msg, Boolean(isError)])
  })
  h.controller.init({ addEventListener: (type, fn) => (h.listeners[type] = fn) })
  h.fire = (type, target) => h.listeners[type]({ type, target })
  return h
}

test('review actions: every number box of the form reaches the draft and the save, the delta review cap too', async () => {
  const h = harness()
  h.fire('input', { type: 'number', value: '7', dataset: { reviewField: 'delta-cap' } })
  assert.equal(h.controller.ui.draft.deltaReviewCap, 7)
  h.fire('input', { type: 'number', value: '2', dataset: { reviewField: 'round-cap' } })
  assert.deepEqual([h.controller.ui.draft.wholeRoundCap, h.controller.ui.draft.deltaReviewCap, h.controller.ui.baseRevision], [2, 7, 'r1'])
  // A number box reports on `input`, not on `change`.
  h.fire('change', { type: 'number', value: '9', dataset: { reviewField: 'delta-cap' } })
  assert.equal(h.controller.ui.draft.deltaReviewCap, 7)
  h.fire('click', { closest: () => ({ disabled: false, dataset: { reviewAction: 'save' } }) })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(h.sent, [['review.saveProcess', { process: { ...process(), wholeRoundCap: 2, deltaReviewCap: 7 }, revision: 'r1' }]])
  assert.equal(h.controller.ui.draft, null)
  delete globalThis.document
})
