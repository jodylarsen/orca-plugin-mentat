import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { esc, renderMindMap } from '../panel/mindmap.js'
import { createDetailController, detailKeyAction } from '../panel/session-detail.js'
import {
  buildDiagramModel,
  expandTransitions,
  isAllowedTransition,
  renderStateDiagramSvg,
  renderStateSection,
  stateLabel,
  type DiagramBox
} from '../panel/state-diagram.js'
import type { MindMapNode, StateMachineView, SupervisorSnapshot } from './protocol'
import { sessionStateMachineView } from './session-states'

const machine = sessionStateMachineView()
const stateIds = machine.states.map((s) => s.id)

function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

const LABEL_GAP = 4

function overlaps(a: DiagramBox, b: DiagramBox): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
}

/** The pill label the panel worked out for a state before the labels moved into the definition. */
function oldDisplayState(state: string): string {
  return state === 'done' ? 'idle' : state
}

describe('state labels in the panel', () => {
  it('keeps the pill label of every state', () => {
    assert.equal(stateIds.length, 7)
    for (const state of stateIds) assert.equal(stateLabel(machine, state), oldDisplayState(state), state)
    // Strings that are not session states (a raw supervisor status) are shown as they are.
    for (const raw of ['shell', 'offline', 'running', '']) assert.equal(stateLabel(machine, raw), oldDisplayState(raw))
    assert.equal(stateLabel(undefined, 'working'), 'working')
  })

  it('keeps the old labels when the snapshot has no definition (an older worker still running)', () => {
    for (const state of [...stateIds, 'shell', '']) assert.equal(stateLabel(undefined, state), oldDisplayState(state), state)
    const snap = fixtureSnapshot('done')
    delete snap.sessionStateMachine
    assert.ok(renderOutline(snap, null).includes('<span class="mm-state-pill">idle</span>'))
  })

  it('shows the same pill text in the session list as before', () => {
    for (const state of stateIds) {
      const html = renderOutline(fixtureSnapshot(state as MindMapNode['state']), null)
      assert.ok(html.includes(`<span class="mm-state-pill">${oldDisplayState(state)}</span>`), state)
    }
  })
})

describe('state diagram model', () => {
  it('expands a transition from any state into one edge per other state', () => {
    const edges = expandTransitions(machine)
    assert.equal(edges.length, stateIds.length * (stateIds.length - 1))
    assert.ok(edges.every((e) => e.from !== e.to && stateIds.includes(e.from) && stateIds.includes(e.to)))
    assert.equal(new Set(edges.map((e) => `${e.from}>${e.to}`)).size, edges.length)
    assert.equal(isAllowedTransition(machine, 'working', 'done'), true)
    assert.equal(isAllowedTransition(machine, 'working', 'working'), false)
    assert.equal(isAllowedTransition(machine, 'working', 'merged'), false)
  })

  it('keeps named edges of a machine that has real transitions', () => {
    const pr: StateMachineView = {
      id: 'pr',
      title: 'PR',
      initial: 'local',
      anyState: '*',
      states: ['local', 'ci_pending', 'ci_red', 'merged'].map((id) => ({ id, label: id, meaning: id, enterWhen: id })),
      transitions: [
        { from: 'local', to: 'ci_pending', label: 'PR opened' },
        { from: 'ci_pending', to: 'ci_red', label: 'CI failed' },
        { from: 'ci_red', to: 'ci_pending', label: 'fix pushed' },
        { from: 'ci_pending', to: 'merged', label: 'merged' }
      ]
    }
    assert.equal(expandTransitions(pr).length, 4)
    assert.equal(isAllowedTransition(pr, 'local', 'merged'), false)
    const model = buildDiagramModel(pr, { current: 'ci_pending', previous: 'local' })
    assert.deepEqual(model.nodes.filter((n) => n.current).map((n) => n.id), ['ci_pending'])
    assert.deepEqual(model.edges.filter((e) => e.kind === 'next').map((e) => e.to).sort(), ['ci_red', 'merged'])
    assert.deepEqual(model.edges.filter((e) => e.kind === 'last').map((e) => `${e.from}>${e.to}`), ['local>ci_pending'])
  })

  it('marks the current state exactly once for each possible state', () => {
    for (const current of stateIds) {
      const model = buildDiagramModel(machine, { current })
      assert.equal(model.nodes.length, stateIds.length)
      assert.deepEqual(model.nodes.filter((n) => n.current).map((n) => n.id), [current])
      assert.equal(model.currentKnown, true)
      // Every arrow out of the current state is drawn as a possible next change, with its label.
      const next = model.edges.filter((e) => e.kind === 'next')
      assert.deepEqual(next.map((e) => e.to).sort(), stateIds.filter((s) => s !== current).sort())
      assert.ok(next.every((e) => e.from === current && e.labelBox))

      const svg = renderStateDiagramSvg(model, { esc })
      assert.equal(count(svg, 'aria-current="true"'), 1, current)
      assert.equal(count(svg, '>current</text>'), 1, current)
      assert.match(svg, new RegExp(`data-state="${current}"[^>]*aria-current="true"`))
      assert.equal(count(svg, 'class="sd-state '), stateIds.length)
    }
  })

  it('marks nothing as current for a state the machine does not have', () => {
    const model = buildDiagramModel(machine, { current: 'merged' })
    assert.equal(model.currentKnown, false)
    assert.equal(model.nodes.filter((n) => n.current).length, 0)
    assert.equal(count(renderStateDiagramSvg(model, { esc }), 'aria-current'), 0)
  })

  it('draws every allowed transition once and marks the last change', () => {
    const model = buildDiagramModel(machine, { current: 'done', previous: 'working' })
    assert.equal(model.edges.length, expandTransitions(machine).length)
    assert.deepEqual(model.edges.filter((e) => e.kind === 'last').map((e) => `${e.from}>${e.to}`), ['working>done'])
    assert.deepEqual(model.nodes.filter((n) => n.previous).map((n) => n.id), ['working'])
    const svg = renderStateDiagramSvg(model, { esc })
    assert.equal(count(svg, '>previous</text>'), 1)
    // Every arrow carries its label, visibly or as a tooltip.
    assert.equal(count(svg, '<title>'), 1 + stateIds.length + model.edges.length)
  })

  it('lays the states out without overlap for every current and previous state', () => {
    for (const current of stateIds) {
      for (const previous of [undefined, ...stateIds.filter((s) => s !== current)]) {
        const model = buildDiagramModel(machine, { current, previous })
        const frame = { x: 0, y: 0, w: model.width, h: model.height }
        const inside = (b: DiagramBox) => b.x >= frame.x && b.y >= frame.y && b.x + b.w <= frame.w && b.y + b.h <= frame.h
        for (const [i, a] of model.nodes.entries()) {
          assert.ok(inside(a), `${a.id} inside the frame`)
          for (const b of model.nodes.slice(i + 1)) assert.ok(!overlaps(a, b), `${a.id} overlaps ${b.id}`)
        }
        const labels = model.edges.flatMap((e) => (e.labelBox ? [{ ...e.labelBox, id: `${e.from}>${e.to}` }] : []))
        for (const [i, a] of labels.entries()) {
          assert.ok(inside(a), `label ${a.id} inside the frame (current ${current})`)
          for (const n of model.nodes) assert.ok(!overlaps(a, n), `label ${a.id} covers state ${n.id} (current ${current})`)
          // Labels keep a clear gap between them, so two side by side do not read as one.
          const roomy = { ...a, x: a.x - LABEL_GAP, y: a.y - LABEL_GAP, w: a.w + 2 * LABEL_GAP, h: a.h + 2 * LABEL_GAP }
          for (const b of labels.slice(i + 1)) assert.ok(!overlaps(roomy, b), `labels ${a.id} and ${b.id} crowd (current ${current})`)
        }
      }
    }
  })
})

describe('state section in the session detail view', () => {
  const session = (over: Partial<MindMapNode> = {}): MindMapNode => ({
    id: 'agent:local:tab1:leaf1',
    parentId: 'project:alpha',
    kind: 'agent',
    label: 'Fix <the> thing',
    subtitle: 'codex · alpha',
    state: 'working',
    host: 'local',
    terminalHandle: 'term_1',
    childrenIds: [],
    ...over
  })
  const opts = { esc, formatTime: (ms: number) => `T${ms}` }

  it('names the current state, its meaning and where it came from', () => {
    const html = renderStateSection(session({ state: 'done', previousState: 'working', stateSince: 42 }), machine, opts)
    assert.match(html, /Current state: <b>done<\/b>/)
    assert.ok(html.includes(esc(machine.states.find((s) => s.id === 'done')!.meaning)))
    assert.match(html, /Changed from <b>working<\/b> at T42/)
    assert.equal(count(html, '<svg'), 1 + count(html, 'class="sd-key-line'))
    // The table of states repeats the mark for readers who do not get the drawing.
    assert.equal(count(html, '<tr aria-current="true"'), 1)
    assert.match(html, /<tr aria-current="true"[^>]*>\s*<td><b>done<\/b> <span class="sd-here">current<\/span>/)
  })

  it('says when no change has been seen yet', () => {
    const html = renderStateSection(session({ stateSince: 7 }), machine, opts)
    assert.match(html, /No change seen since Mentat started watching this session at T7/)
    assert.equal(html.includes('Changed from'), false)
  })

  it('says so when the state is not in the definition', () => {
    const html = renderStateSection(session({ state: 'merged' as MindMapNode['state'] }), machine, opts)
    assert.match(html, /not one of the states below/)
    assert.equal(count(html, 'aria-current'), 0)
  })

  it('renders nothing for a project node or without a definition', () => {
    assert.equal(renderStateSection(session({ kind: 'project' }), machine, opts), '')
    assert.equal(renderStateSection(session(), undefined, opts), '')
  })
})

// --- The Agents tab with a stand-in for the DOM: enough to render into and to move focus ---

interface FakeEl {
  id?: string
  scrollTop?: number
  dataset: Record<string, string>
  tagName: string
  parent?: FakeEl
  clicked: number
  focus(): void
  click(): void
  closest(selector: string): FakeEl | null
  contains(el: FakeEl | null): boolean
  getAttribute(name: string): string | null
}

function fixtureSnapshot(state: MindMapNode['state'] = 'working'): SupervisorSnapshot {
  const nodes: Record<string, MindMapNode> = {
    'supervisor:main': {
      id: 'supervisor:main',
      parentId: null,
      kind: 'supervisor',
      label: 'Mentat',
      subtitle: '',
      state: 'unknown',
      host: 'local',
      childrenIds: ['project:alpha']
    },
    'project:alpha': {
      id: 'project:alpha',
      parentId: 'supervisor:main',
      kind: 'project',
      label: 'Alpha',
      subtitle: '',
      state: 'working',
      host: 'local',
      childrenIds: ['agent:1']
    },
    'agent:1': {
      id: 'agent:1',
      parentId: 'project:alpha',
      kind: 'agent',
      label: 'Worker one',
      subtitle: 'codex · alpha',
      state,
      host: 'local',
      terminalHandle: 'term_1',
      stateSince: 1000,
      childrenIds: []
    }
  }
  return { nodes, rootId: 'supervisor:main', relationships: [], messages: [], briefings: [], sessionStateMachine: machine } as unknown as SupervisorSnapshot
}

function renderOutline(snap: SupervisorSnapshot, selectedId: string | null): string {
  const container = { clientWidth: 320, innerHTML: '', querySelector: () => null }
  renderMindMap(container as unknown as HTMLElement, snap, {
    expanded: new Set(Object.keys(snap.nodes)),
    selectedId,
    search: '',
    showActive: false,
    showRelationships: false,
    layoutMode: 'outline',
    zoom: 1
  })
  return container.innerHTML
}

describe('session list and detail view', () => {
  it('makes every session row focusable and shows no detail view until one is opened', () => {
    const html = renderOutline(fixtureSnapshot(), null)
    assert.equal(count(html, 'data-node-id='), 3)
    assert.equal(count(html, 'class="ol-row'), count(html, 'tabindex="0" aria-controls="mm-inspector"'))
    assert.equal(html.includes('id="mm-inspector"'), false)
    assert.equal(html.includes('<svg class="sd-svg"'), false)
  })

  it('opens the state diagram for the selected session with its state marked', () => {
    const html = renderOutline(fixtureSnapshot('waiting'), 'agent:1')
    assert.match(html, /<aside class="mm-inspector[^"]*" id="mm-inspector" tabindex="-1" role="region" aria-label="Details for Worker one" data-detail-for="agent:1"/)
    assert.equal(count(html, '<svg class="sd-svg"'), 1)
    assert.match(html, /data-state="waiting"[^>]*aria-current="true"/)
    assert.match(html, /<button type="button" class="mm-btn ins-close" data-action="close-inspector" data-focus-key="close" aria-label="Close details"/)
    assert.match(html, /role="treeitem" aria-selected="true"/)
  })

  it('follows the session when its state changes while the view is open', () => {
    const before = renderOutline(fixtureSnapshot('working'), 'agent:1')
    const snap = fixtureSnapshot('blocked')
    snap.nodes['agent:1'] = { ...snap.nodes['agent:1'], previousState: 'working', stateSince: 2000 }
    const after = renderOutline(snap, 'agent:1')
    assert.match(before, /data-state="working"[^>]*aria-current="true"/)
    assert.match(after, /data-state="blocked"[^>]*aria-current="true"/)
    assert.equal(count(after, 'aria-current="true"'), 2, 'one in the drawing, one in the table')
    assert.match(after, /Changed from <b>working<\/b>/)
  })

  it('shows a project without a state diagram', () => {
    const html = renderOutline(fixtureSnapshot(), 'project:alpha')
    assert.ok(html.includes('id="mm-inspector"'))
    assert.equal(html.includes('<svg class="sd-svg"'), false)
  })

  it('decides what a key does', () => {
    const base = { onNodeItem: true, inField: false, open: false, repeat: false }
    assert.equal(detailKeyAction({ ...base, key: 'Enter' }), 'open')
    assert.equal(detailKeyAction({ ...base, key: ' ' }), 'open')
    assert.equal(detailKeyAction({ ...base, key: 'Enter', repeat: true }), null)
    assert.equal(detailKeyAction({ ...base, key: 'Enter', onNodeItem: false }), null)
    assert.equal(detailKeyAction({ ...base, key: 'a' }), null)
    assert.equal(detailKeyAction({ ...base, key: 'Escape' }), null, 'nothing to close')
    assert.equal(detailKeyAction({ ...base, key: 'Escape', open: true }), 'close')
    assert.equal(detailKeyAction({ ...base, key: 'Escape', open: true, inField: true }), null, 'Escape in a field is left to the field')
  })

  it('opens on click, Enter and Space, closes on Escape and the close button, and returns focus', () => {
    // The stand-in page. Its elements are replaced on every render, as innerHTML replacement does.
    const ui = {
      selectedId: null as string | null,
      active: null as FakeEl | null,
      // Whether the panel's frame has keyboard focus. A frame keeps its active element after focus leaves it.
      frameFocused: true,
      renders: 0,
      rows: [] as FakeEl[],
      panel: null as FakeEl | null,
      closeBtn: null as FakeEl | null
    }
    const make = (over: Partial<FakeEl>): FakeEl => {
      const el: FakeEl = {
        dataset: {},
        tagName: 'DIV',
        clicked: 0,
        focus() {
          ui.active = el
        },
        click() {
          el.clicked += 1
          // What the panel's click handler does for a session row.
          ui.selectedId = el.dataset.nodeId ?? null
          controller.render()
          controller.noteOpened(el.dataset.nodeId as string)
        },
        closest(selector: string) {
          if (selector !== '[data-node-id]') throw new Error(`unexpected selector ${selector}`)
          let cur: FakeEl | undefined = el
          while (cur && cur.dataset.nodeId === undefined) cur = cur.parent
          return cur ?? null
        },
        contains(other: FakeEl | null) {
          let cur: FakeEl | undefined = other ?? undefined
          while (cur && cur !== el) cur = cur.parent
          return cur === el
        },
        getAttribute: () => null,
        ...over
      }
      return el
    }
    const rebuild = () => {
      ui.rows = ['agent:1', 'agent:2'].map((id) => make({ dataset: { nodeId: id } }))
      ui.panel = ui.selectedId ? make({ id: 'mm-inspector', scrollTop: 0, dataset: { detailFor: ui.selectedId } }) : null
      ui.closeBtn = ui.panel
        ? make({
            parent: ui.panel,
            tagName: 'BUTTON',
            getAttribute: (name: string) => (name === 'data-focus-key' ? 'close' : null)
          })
        : null
    }
    const root = {
      querySelectorAll: (selector: string) => {
        if (selector === '[data-node-id]') return ui.rows
        if (selector === '[data-focus-key]') return ui.closeBtn ? [ui.closeBtn] : []
        throw new Error(`unexpected selector ${selector}`)
      },
      querySelector: (selector: string) => {
        if (selector !== '#mm-inspector') throw new Error(`unexpected selector ${selector}`)
        return ui.panel
      }
    }
    const controller = createDetailController({
      getSelectedId: () => ui.selectedId,
      setSelectedId: (id: string | null) => {
        ui.selectedId = id
      },
      render: () => {
        ui.renders += 1
        rebuild()
      },
      root: () => root as unknown as ParentNode,
      getActiveElement: () => ui.active as unknown as Element | null,
      hasFocus: () => ui.frameFocused
    })
    rebuild()
    const press = (key: string, target: FakeEl | null) => {
      const ev = {
        key,
        target,
        repeat: false,
        defaultPrevented: false,
        preventDefault() {
          ev.defaultPrevented = true
        }
      }
      controller.handleKeydown(ev as unknown as KeyboardEvent)
      return ev
    }

    // Enter on a focused row opens the view and moves focus into it.
    ui.rows[1].focus()
    assert.equal(press('Enter', ui.rows[1]).defaultPrevented, true)
    assert.equal(ui.selectedId, 'agent:2')
    assert.ok(ui.panel)
    assert.equal(ui.active, ui.panel)

    // A live refresh re-renders: focus stays in the view, on the same control, at the same scroll position.
    ui.closeBtn?.focus()
    if (ui.panel) ui.panel.scrollTop = 120
    const token = controller.capture()
    controller.render()
    controller.restore(token)
    assert.ok(ui.closeBtn)
    assert.equal(ui.active, ui.closeBtn)
    assert.equal(ui.panel?.scrollTop, 120)
    assert.equal(ui.selectedId, 'agent:2')

    // The scroll position is kept without focus in the view, but not when another session is opened.
    ui.active = null
    const unfocused = controller.capture()
    controller.render()
    controller.restore(unfocused)
    assert.equal(ui.panel?.scrollTop, 120)
    assert.equal(ui.active, null)
    const other = controller.capture()
    ui.selectedId = 'agent:1'
    controller.render()
    controller.restore(other)
    assert.equal(ui.panel?.scrollTop, 0)
    ui.selectedId = 'agent:2'
    controller.render()
    controller.noteOpened('agent:2')

    // Escape closes it and focus goes back to the row that opened it.
    assert.equal(press('Escape', ui.closeBtn).defaultPrevented, true)
    assert.equal(ui.selectedId, null)
    assert.equal(ui.panel, null)
    assert.equal(ui.active, ui.rows[1])

    // Space opens it too; Escape while typing in a field is left alone.
    press(' ', ui.rows[0])
    assert.equal(ui.selectedId, 'agent:1')
    const field = make({ parent: ui.panel ?? undefined, tagName: 'INPUT' })
    assert.equal(press('Escape', field).defaultPrevented, false)
    assert.equal(ui.selectedId, 'agent:1')

    // A key on a button inside a row belongs to that button.
    const inner = make({ parent: ui.rows[1], tagName: 'BUTTON' })
    const before = ui.renders
    assert.equal(press('Enter', inner).defaultPrevented, false)
    assert.equal(ui.renders, before)

    // The close button closes and returns focus as well.
    controller.close()
    assert.equal(ui.selectedId, null)
    assert.equal(ui.active, ui.rows[0])

    // With nothing open, Escape and close do nothing.
    assert.equal(press('Escape', ui.rows[0]).defaultPrevented, false)
    const idle = ui.renders
    controller.close()
    assert.equal(ui.renders, idle)

    // A mouse click opens the view without taking focus: the click also switches Orca to the terminal.
    // Read through a function: the compiler otherwise keeps `ui.panel` narrowed to null from the asserts above.
    const openPanel = (): FakeEl | null => ui.panel
    ui.active = null
    ui.rows[0].click()
    assert.equal(ui.selectedId, 'agent:1')
    assert.ok(openPanel())
    assert.equal(ui.active, null)

    // Focus has moved to the terminal, but the frame still names the close button as its active
    // element. A refresh must not pull focus back; it still keeps the scroll position.
    ui.closeBtn?.focus()
    const scrolled = openPanel()
    if (scrolled) scrolled.scrollTop = 80
    const stale = ui.active
    ui.frameFocused = false
    const away = controller.capture()
    assert.equal(away.focus, null)
    controller.render()
    controller.restore(away)
    assert.equal(ui.active, stale, 'no element was focused')
    assert.notEqual(ui.active, ui.closeBtn)
    assert.equal(openPanel()?.scrollTop, 80)
    // The same holds for a row that is the frame's stale active element.
    ui.rows[1].focus()
    const staleRow = ui.active
    const awayRow = controller.capture()
    controller.render()
    controller.restore(awayRow)
    assert.equal(ui.active, staleRow)
    assert.notEqual(ui.active, ui.rows[1])
    ui.frameFocused = true
    controller.close()

    // Focus on a row survives a refresh.
    ui.rows[1].focus()
    const rowToken = controller.capture()
    controller.render()
    controller.restore(rowToken)
    assert.equal(ui.active, ui.rows[1])
  })
})
