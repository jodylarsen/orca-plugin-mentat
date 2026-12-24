export const DETAIL_PANEL_ID: string

export function isTextField(el: unknown): boolean

export function detailKeyAction(input: {
  key: string
  onNodeItem: boolean
  inField: boolean
  open: boolean
  repeat: boolean
}): 'open' | 'close' | null

export interface DetailViewToken {
  focus: { kind: 'panel'; key: string } | { kind: 'node'; id: string } | null
  view: { forId: string; scrollTop: number } | null
}

export interface DetailController {
  noteOpened(nodeId: string): void
  close(): void
  handleKeydown(ev: KeyboardEvent): void
  capture(): DetailViewToken
  restore(token: DetailViewToken | null): void
  render(): void
}

export function createDetailController(deps: {
  getSelectedId: () => string | null
  setSelectedId: (id: string | null) => void
  render: () => void
  root: () => ParentNode | null
  getActiveElement: () => Element | null
  hasFocus: () => boolean
}): DetailController
