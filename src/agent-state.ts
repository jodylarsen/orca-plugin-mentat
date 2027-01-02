/** The state of one agent session. Its own file so driver modules need not import protocol.ts. */
export type AgentState = 'working' | 'waiting' | 'blocked' | 'done' | 'idle' | 'error' | 'unknown'
