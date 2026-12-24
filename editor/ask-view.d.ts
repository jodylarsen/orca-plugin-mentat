export function priorAnswersHtml(
  items:
    | Array<{ id: string; answeredProject?: string; answeredId?: string; at?: number; sharedRef?: string; detail?: string }>
    | undefined,
  esc: (value: unknown) => string
): string

export function standingDefaultsHtml(
  sd:
    | {
        path?: string
        defaults?: Array<{ id: string; rule: string; since?: string; source?: string }>
        refused?: Array<{ id: string; reason: string }>
        error?: string
      }
    | undefined,
  esc: (value: unknown) => string
): string
