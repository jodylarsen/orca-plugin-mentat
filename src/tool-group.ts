/**
 * What the `mentat` MCP server (pr-review-mcp.ts) offers beside its review tools: groups of tools, each
 * from a module of its own. Types only, so that a group and the server need not import each other.
 */

export interface ToolDefinition {
  name: string
  title: string
  description: string
  /** What a call may do, for a client that decides from it whether to ask its user first. */
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
  inputSchema: Record<string, unknown>
}

export interface ToolGroup {
  definitions: readonly ToolDefinition[]
  /** A sentence for the server's instructions, which every session of the agent reads. */
  instructions?: string
  /** Runs a call of one of `definitions`. Throws `TaskRefused` with the reason the agent reads. */
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>
}
