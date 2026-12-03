import type { ToolRegistry } from '../registry/registry.js';
import type { AllowlistEngine } from '../allowlist/engine.js';
import type { HitlEngine } from '../hitl/engine.js';
import type { HitlBatcher } from '../hitl/batcher.js';
import type { AuditLogger } from '../audit/logger.js';
import type { AgentConfig, SecurityConfig } from '../config/schema.js';
import type { UploadStore } from '../uploads/store.js';

export interface ToolCallContext {
  callId: string;
  agentId: string;
  agentConfig: AgentConfig;
  toolName: string;
  args: Record<string, unknown>;
  meta: Record<string, unknown>;
  deps: MiddlewareDeps;
  startedAt: number;
  /** Resolved provider tool bound to this read review, never forwarded upstream. */
  reviewTarget?: string;
  /** Signals that the transport/session has been closed. */
  signal?: AbortSignal;
  /** Sends an MCP progress notification, when the client asked for progress on this call. */
  sendProgress?: (progress: number, message: string) => void;
}

export interface ToolCallResponse {
  result: unknown;
  text: string;
  truncated?: boolean;
  fullOutputPath?: string;
  /**
   * Set by the untrusted-envelope middleware: the markers it wrapped `text` in. Lets delivery tell
   * a result that was only enveloped from one whose content a middleware changed (mangled,
   * truncated, summarised, …).
   */
  envelope?: { prefix: string; suffix: string };
}

export type Middleware = (
  ctx: ToolCallContext,
  next: () => Promise<ToolCallResponse>
) => Promise<ToolCallResponse>;

export interface MiddlewareDeps {
  registry: ToolRegistry;
  allowlist: AllowlistEngine;
  hitlEngine: HitlEngine;
  hitlBatcher: HitlBatcher;
  auditLogger: AuditLogger;
  securityConfig: SecurityConfig;
  uploadStore?: UploadStore;
}
