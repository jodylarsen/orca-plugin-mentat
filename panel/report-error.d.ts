/** Send an error the view shows to the worker error log; best effort, never throws. */
export function reportError(source: string, err: unknown): void
