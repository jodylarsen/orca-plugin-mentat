// Opening and closing the detail view (the inspector) of the Agents tab, and keeping keyboard focus
// through the panel's re-renders. The DOM is reached only through the functions passed in, so the
// node:test suite can drive it with stand-in elements.

export const DETAIL_PANEL_ID = 'mm-inspector'

const FIELD_TAGS = ['INPUT', 'TEXTAREA', 'SELECT']

export function isTextField(el) {
  return Boolean(el) && (FIELD_TAGS.includes(el.tagName) || el.isContentEditable === true)
}

/**
 * What a key press does: 'open' the detail view of the focused session row, 'close' the open view,
 * or nothing. Escape in a text field is left to the field.
 */
export function detailKeyAction({ key, onNodeItem, inField, open, repeat }) {
  if ((key === 'Enter' || key === ' ') && onNodeItem && !repeat) return 'open'
  if (key === 'Escape' && open && !inField) return 'close'
  return null
}

/**
 * @param {object} deps
 * @param {() => string | null} deps.getSelectedId   id of the node whose detail view is open
 * @param {(id: string | null) => void} deps.setSelectedId
 * @param {() => void} deps.render                   re-render the tab from the current state
 * @param {() => ParentNode | null} deps.root        element that holds the rows and the detail view
 * @param {() => Element | null} deps.getActiveElement
 * @param {() => boolean} deps.hasFocus              whether the panel's frame has keyboard focus now
 */
export function createDetailController({ getSelectedId, setSelectedId, render, root, getActiveElement, hasFocus }) {
  // The row that opened the view, so closing can hand focus back to it.
  let openerId = null
  // True while a key press is opening the view.
  let openingByKey = false

  const nodeItem = (id) => {
    if (!id) return null
    return Array.from(root()?.querySelectorAll('[data-node-id]') || []).find((el) => el.dataset.nodeId === id) || null
  }
  const panel = () => root()?.querySelector(`#${DETAIL_PANEL_ID}`) || null

  /**
   * Call after the click that opened the view has rendered it. Focus moves into the view only when a
   * key opened it: a mouse click also switches Orca to the session's terminal, and typing belongs there.
   */
  function noteOpened(nodeId) {
    openerId = nodeId
    if (openingByKey) panel()?.focus()
  }

  function close() {
    const returnTo = openerId || getSelectedId()
    if (!getSelectedId()) return
    openerId = null
    setSelectedId(null)
    render()
    nodeItem(returnTo)?.focus()
  }

  function handleKeydown(ev) {
    const target = ev.target
    const item = target?.closest?.('[data-node-id]') || null
    const action = detailKeyAction({
      key: ev.key,
      onNodeItem: Boolean(item) && item === target,
      inField: isTextField(target),
      open: Boolean(getSelectedId()),
      repeat: Boolean(ev.repeat)
    })
    if (!action) return
    ev.preventDefault()
    if (action === 'close') {
      close()
      return
    }
    openingByKey = true
    try {
      item.click()
    } finally {
      openingByKey = false
    }
  }

  /** Remember where focus is and how far the detail view is scrolled, in terms that survive a re-render. */
  function capture() {
    const openPanel = panel()
    const view = openPanel ? { forId: openPanel.dataset?.detailFor || '', scrollTop: openPanel.scrollTop || 0 } : null
    // A frame keeps its active element after keyboard focus has left it (for the terminal, say).
    // Focus is remembered only while the frame has it, so a re-render never takes it back.
    const active = hasFocus() ? getActiveElement() : null
    let focus = null
    if (active && openPanel && openPanel.contains(active)) {
      focus = { kind: 'panel', key: active.getAttribute?.('data-focus-key') || '' }
    } else if (active && active.dataset?.nodeId !== undefined && nodeItem(active.dataset.nodeId) === active) {
      focus = { kind: 'node', id: active.dataset.nodeId }
    }
    return { focus, view }
  }

  /** Put back what `capture` saw. Focus is restored without scrolling the page. */
  function restore(token) {
    if (!token) return
    const openPanel = panel()
    if (token.focus?.kind === 'node') {
      nodeItem(token.focus.id)?.focus({ preventScroll: true })
    } else if (token.focus?.kind === 'panel' && openPanel) {
      const keyed = token.focus.key
        ? Array.from(root()?.querySelectorAll('[data-focus-key]') || []).find(
            (el) => el.getAttribute('data-focus-key') === token.focus.key && openPanel.contains(el)
          )
        : null
      ;(keyed || openPanel).focus({ preventScroll: true })
    }
    // Keep the reader's place only while the view still shows the same node.
    if (openPanel && token.view && token.view.scrollTop && token.view.forId === (openPanel.dataset?.detailFor || '')) {
      openPanel.scrollTop = token.view.scrollTop
    }
  }

  return { noteOpened, close, handleKeydown, capture, restore, render }
}
