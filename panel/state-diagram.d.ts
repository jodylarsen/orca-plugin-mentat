import type { MindMapNode, StateMachineView } from '../src/protocol'

export interface DiagramBox {
  x: number
  y: number
  w: number
  h: number
}

export interface DiagramNode extends DiagramBox {
  id: string
  label: string
  meaning: string
  current: boolean
  previous: boolean
}

export interface DiagramEdge {
  from: string
  to: string
  label: string
  /** next: out of the current state. last: the change that led to it. other: any other allowed change. */
  kind: 'next' | 'last' | 'other'
  x1: number
  y1: number
  x2: number
  y2: number
  labelBox?: DiagramBox & { text: string }
}

export interface DiagramModel {
  id: string
  title: string
  width: number
  height: number
  nodes: DiagramNode[]
  edges: DiagramEdge[]
  current: string | null
  currentKnown: boolean
}

export function isSessionNode(node: Pick<MindMapNode, 'kind'> | null | undefined): boolean
export function stateLabel(machine: StateMachineView | undefined, state: unknown): string
export function expandTransitions(machine: StateMachineView | undefined): Array<{ from: string; to: string; label: string }>
export function isAllowedTransition(machine: StateMachineView | undefined, from: string, to: string): boolean
export function buildDiagramModel(
  machine: StateMachineView | undefined,
  marks?: { current?: string; previous?: string; boxWidth?: number }
): DiagramModel
export function renderStateDiagramSvg(model: DiagramModel, opts: { esc: (value: unknown) => string; idPrefix?: string; label?: string }): string
export function renderStateSection(
  node: MindMapNode,
  machine: StateMachineView | undefined,
  opts: { esc: (value: unknown) => string; formatTime?: (ms: number) => string; statesOpen?: boolean }
): string
