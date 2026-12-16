export interface ReconcileBanner {
  kind: 'error'
  text: string
}

export function reconcileBanner(
  result: { ok?: boolean; reason?: string } | null | undefined,
  error: unknown
): ReconcileBanner | null

export function resolvedSinceHtml(
  items: Array<{ id: string; itemKind?: string; resolvedBy?: string; at?: number; detail?: string }> | undefined,
  esc: (value: unknown) => string
): string
