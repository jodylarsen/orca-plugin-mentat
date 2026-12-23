// Send an error this view shows (or swallows) to the worker's error log
// (orca.log plus errors.jsonl). Never throws and never blocks the UI.
export function reportError(source, err) {
  const message = err?.message || String(err)
  try {
    const pending = globalThis.orca?.plugin?.request?.('mentat.logClientError', { source, message })
    pending?.catch?.(() => {})
  } catch {
    // the log is best effort
  }
}
