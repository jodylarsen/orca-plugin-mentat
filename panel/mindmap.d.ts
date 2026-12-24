import type { SupervisorSnapshot } from '../src/protocol'

export interface MindMapViewState {
  expanded: Set<string>
  selectedId: string | null
  search: string
  showActive: boolean
  showRelationships: boolean
  layoutMode: 'auto' | 'graph' | 'outline'
  zoom: number
  /** Whether the table of states in a session's detail view is open. */
  statesOpen?: boolean
}

export function esc(value: unknown): string
export function renderMindMap(container: HTMLElement, snapshot: SupervisorSnapshot, state: MindMapViewState): void
