export const AIRLOCK_ASK_USER_TOOL = 'airlock/ask_user';
export const AIRLOCK_NOTIFY_USER_TOOL = 'airlock/notify_user';
export const AIRLOCK_LOG_TOOL = 'airlock/log';
export const AIRLOCK_STATUS_TOOL = 'airlock/status';
export const AIRLOCK_LIST_PROVIDER_TOOLS_TOOL = 'airlock/list_provider_tools';
export const AIRLOCK_REQUEST_APPROVAL_TOOL = 'airlock/request_approval';
export const AIRLOCK_AWAIT_APPROVAL_TOOL = 'airlock/await_approval';
export const AIRLOCK_PREPARE_UPLOAD_TOOL = 'airlock/prepare_upload';
export const AIRLOCK_DELETE_UPLOAD_TOOL = 'airlock/delete_upload';
export const AIRLOCK_SEARCH_TOOLS_TOOL = 'airlock/search_tools';
export const AIRLOCK_CALL_TOOL_TOOL = 'airlock/call_tool';

export const AIRLOCK_TOOL_NAMES = [
  AIRLOCK_ASK_USER_TOOL,
  AIRLOCK_NOTIFY_USER_TOOL,
  AIRLOCK_LOG_TOOL,
  AIRLOCK_STATUS_TOOL,
  AIRLOCK_LIST_PROVIDER_TOOLS_TOOL,
  AIRLOCK_REQUEST_APPROVAL_TOOL,
  AIRLOCK_AWAIT_APPROVAL_TOOL,
  AIRLOCK_PREPARE_UPLOAD_TOOL,
  AIRLOCK_DELETE_UPLOAD_TOOL,
  AIRLOCK_SEARCH_TOOLS_TOOL,
  AIRLOCK_CALL_TOOL_TOOL,
] as const;

export const AIRLOCK_UPLOAD_TOOLS = [
  AIRLOCK_PREPARE_UPLOAD_TOOL,
  AIRLOCK_DELETE_UPLOAD_TOOL,
] as const;

export function isAirlockUploadTool(toolName: string): boolean {
  return (AIRLOCK_UPLOAD_TOOLS as readonly string[]).includes(toolName);
}

/**
 * Compact-catalog meta-tools. Exposed only when an agent or endpoint runs in compact MCP mode
 * (`tool_catalog.mode: compact`, `/agents/:id/mcp/compact`, `/agents/:id/sse/compact`, or
 * `airlock --agent <id> --compact`). Implicitly available in compact mode unless explicitly denied.
 */
export const AIRLOCK_COMPACT_TOOLS = [AIRLOCK_SEARCH_TOOLS_TOOL, AIRLOCK_CALL_TOOL_TOOL] as const;

export function isAirlockCompactTool(toolName: string): boolean {
  return (AIRLOCK_COMPACT_TOOLS as readonly string[]).includes(toolName);
}

/**
 * Approval-plumbing tools. Any agent whose config can route a call to approval (an `ask` rule, an
 * exec or command policy, or a middleware that escalates) can use them without an explicit allow
 * (an explicit deny still wins): they only ever create or read approvals, never grant anything.
 */
export const AIRLOCK_APPROVAL_TOOLS = [
  AIRLOCK_REQUEST_APPROVAL_TOOL,
  AIRLOCK_AWAIT_APPROVAL_TOOL,
] as const;

export function isAirlockApprovalTool(toolName: string): boolean {
  return (AIRLOCK_APPROVAL_TOOLS as readonly string[]).includes(toolName);
}

export function isAirlockTool(toolName: string): boolean {
  return (AIRLOCK_TOOL_NAMES as readonly string[]).includes(toolName);
}

export const AIRLOCK_NON_ASK_TOOLS = [
  AIRLOCK_ASK_USER_TOOL,
  AIRLOCK_NOTIFY_USER_TOOL,
  AIRLOCK_LOG_TOOL,
  AIRLOCK_REQUEST_APPROVAL_TOOL,
  AIRLOCK_AWAIT_APPROVAL_TOOL,
  AIRLOCK_SEARCH_TOOLS_TOOL,
  AIRLOCK_CALL_TOOL_TOOL,
] as const;

export function isAirlockNonAskTool(toolName: string): boolean {
  return (AIRLOCK_NON_ASK_TOOLS as readonly string[]).includes(toolName);
}
