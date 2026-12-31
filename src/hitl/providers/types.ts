import type { ApproveOptions } from '../engine.js';
import type { SandboxDisplayInfo } from '../../sandbox/index.js';
import type { AirlockCallContext } from '../../airlock/context.js';
import type { AirlockActivityEvent } from '../../activity/stream.js';
import type { Grant, GrantOption, ToolTier } from '../grants.js';

export interface HitlNotification {
  id: string;
  code: string;
  agentId: string;
  tool: string;
  args: Record<string, unknown>;
  timeoutMs: number;
  /** ISO time the request was created; survives restarts and reconnects. */
  createdAt?: string;
  /** ISO time the request times out; absent when approvals never time out. */
  expiresAt?: string;
  badgeCount?: number;
  sandbox?: SandboxDisplayInfo;
  context?: AirlockCallContext;
  /** call (default) = one gated tool call; plan = several calls approved together; question = ask_user; result = share a held read. */
  kind?: 'call' | 'plan' | 'question' | 'result';
  /** sync = caller waits for decision; async = caller got immediate pending response and retries. */
  mode?: 'sync' | 'async';
  risk?: import('../../risk.js').Risk;
  tier?: ToolTier;
  provider?: string;
  /** Flagged by a detector or command policy: excluded from approve-all and grants. */
  escalated?: boolean;
  /** Sanitized reason why a detector or security check escalated this request. */
  escalationReason?: string;
  /** Session id as the agent sent it: unverified, for display only. Grants never match on it. */
  agentSuppliedSessionId?: string;
  /** For kind=plan: the calls being approved up front. */
  plan?: Array<{ tool: string; args: Record<string, unknown> }>;
  /** Grant scopes the operator can pick to also allow similar future calls. */
  grantOptions?: GrantOption[];
  /** Set when this request was notified together with others; approve/deny the batch by code. */
  batchId?: string;
  batchCode?: string;
  batchSize?: number;
}

export interface HitlProvider {
  init(): Promise<void>;
  notify(requests: HitlNotification[]): Promise<void>;
  updateApprovalStatus?(status: {
    id: string;
    code: string;
    result: 'approved' | 'denied' | 'timeout' | 'cancelled';
    badgeCount: number;
    /** Present when the request was part of a notified batch. */
    batchId?: string;
    /** Members of that batch still pending after this resolution. */
    batchPending?: number;
  }): Promise<void>;
  notifyActivity?(event: AirlockActivityEvent): Promise<void>;
  stop(): Promise<void>;
}

export interface ApprovalApi {
  beginConfirmation?(
    id: string
  ): { status: string; reviewToken: string; delayMs: number } | undefined;
  approve(id: string, options?: ApproveOptions): void;
  deny(id: string, reason?: string): void;
  approveByCode(code: string, options?: ApproveOptions): void;
  denyByCode(code: string, reason?: string): void;
  listGrants?(agentId?: string): Grant[];
  revokeGrant?(id: string): boolean;
}
