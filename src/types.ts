export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  agentId: string;
  meta?: Record<string, unknown>;
  /** Aborts when the agent cancels or disconnects; MCP backends pass it on to the upstream call. */
  signal?: AbortSignal;
}

export interface ToolResult {
  success: boolean;
  data?: unknown;
  error?: string;
}
