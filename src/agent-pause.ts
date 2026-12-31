const usableHost = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(id)

/** Use the stable environment ID for holds, even when the mind map labels the host by name. */
export function pairedHost(env: { id?: unknown; name?: unknown; isLocal?: unknown }): string | undefined {
  if (env.isLocal === true || env.id === 'local' || env.name === 'local') return 'local'
  return [env.id, env.name].find(usableHost)
}

/** A paired session or terminal in the hold memory. The local keys predate paired hosts. */
export function holdName(host: string | undefined, name: string): string {
  return !host || host === 'local' ? name : `${host}:${name}`
}

/**
 * Orchestration, owner question drafts and the supervisor prompt know only the global terminal
 * handle. Match a terminal pause with or without its host, never a pane or session ID.
 */
export function terminalPauseName(key: string): string {
  return /^[^:]+:(term_[^:]+)$/.exec(key)?.[1] ?? key
}

export function terminalPaused(keys: ReadonlySet<string> | undefined, handle: string): boolean {
  if (!keys) return false
  if (keys.has(handle)) return true
  for (const key of keys) if (terminalPauseName(key) === handle) return true
  return false
}
