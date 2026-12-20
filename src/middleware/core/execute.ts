import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { Middleware, ToolCallContext, ToolCallResponse } from '../types.js';
import { serializeAuditArgs } from '../audit-args.js';
import { resultText } from '../response.js';
import { resolveLimits } from '../../transport/session-limiter.js';

// Concurrently EXECUTING calls per agent. This middleware runs AFTER hitl-gate, so a call parked
// awaiting human approval has not reached here and does not occupy a slot — the cap bounds real
// downstream execution, never the (legitimately long) approval wait.
const executing = new Map<string, number>();

/** For testing */
export function resetExecuteState(): void {
  executing.clear();
}

// Calls that reached the downstream. Kept out of ctx.meta, which is forwarded to the provider.
const dispatchedCalls = new WeakSet<ToolCallContext>();

/** Record that this call got past every gate and is being handed to the downstream. */
export function markDispatched(ctx: ToolCallContext): void {
  dispatchedCalls.add(ctx);
}

/** Whether this call got past every gate and was handed to the downstream. */
export function wasDispatched(ctx: ToolCallContext): boolean {
  return dispatchedCalls.has(ctx);
}

export function executeMiddleware(): Middleware {
  return async (ctx, _next): Promise<ToolCallResponse> => {
    const { registry, auditLogger } = ctx.deps;
    // Re-check live allowlist permission right before dispatch so revoking a permission or
    // removing an agent while a call is parked on HITL approval cannot still execute.
    if (ctx.deps.allowlist?.evaluate?.(ctx.agentId, ctx.toolName) === 'deny') {
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'denied',
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Tool not available: ${ctx.toolName}`
      );
    }
    if (registry.resultReviewTarget?.(ctx.agentId, ctx.toolName) !== ctx.reviewTarget) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        'Result review policy changed. Request this call again.'
      );
    }
    if (ctx.reviewTarget && ctx.signal?.aborted) {
      throw new ProtocolError(ProtocolErrorCode.InvalidRequest, 'Read cancelled before dispatch.');
    }
    const limits = resolveLimits(ctx.agentConfig.limits, ctx.deps.securityConfig?.limits);

    // Per-agent execution concurrency cap — one agent cannot monopolize the upstream pool /
    // event loop and starve the others.
    const inFlight = executing.get(ctx.agentId) ?? 0;
    if (inFlight >= limits.maxConcurrentCallsPerAgent) {
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'error',
        error: 'execution concurrency cap exceeded',
        duration_ms: Date.now() - ctx.startedAt,
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Execution concurrency cap reached for agent (${limits.maxConcurrentCallsPerAgent} concurrent calls). Retry shortly.`
      );
    }
    executing.set(ctx.agentId, inFlight + 1);
    markDispatched(ctx);

    // Last checkpoint before handing off to the downstream. If the downstream hangs, THIS is the
    // final row for the request_id — a 'dispatched' with no matching terminal row means the call is
    // stuck in the downstream (visible even when callExecutionTimeoutMs is 0 and it never returns).
    auditLogger.log({
      agent_id: ctx.agentId,
      request_id: ctx.callId,
      tool: ctx.toolName,
      args: serializeAuditArgs(ctx.args, ctx.meta),
      result: 'dispatched',
    });

    try {
      const callResult = await withExecutionTimeout(
        registry.call(ctx.toolName, ctx.args, ctx.agentId, ctx.meta, ctx.signal),
        limits.callExecutionTimeoutMs,
        ctx.toolName
      );

      const duration = Date.now() - ctx.startedAt;
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'success',
        duration_ms: duration,
      });

      return {
        result: callResult,
        text: resultText(callResult),
      };
    } catch (err) {
      const duration = Date.now() - ctx.startedAt;
      // Provider exceptions can contain the entire private response.
      const error = ctx.reviewTarget
        ? 'Read failed before the result could be reviewed.'
        : err instanceof Error
          ? err.message
          : String(err);
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'error',
        error,
        duration_ms: duration,
      });
      // Preserve an already-typed McpError (e.g. the execution timeout) instead of masking it.
      if (!ctx.reviewTarget && err instanceof ProtocolError) throw err;
      throw new ProtocolError(ProtocolErrorCode.InternalError, error);
    } finally {
      const n = (executing.get(ctx.agentId) ?? 1) - 1;
      if (n <= 0) executing.delete(ctx.agentId);
      else executing.set(ctx.agentId, n);
    }
  };
}

/**
 * Enforce a deadline on a single downstream tool execution. Applies ONLY to the actual upstream
 * call — the HITL approval wait happens in an earlier middleware (hitl-gate) and is never clocked
 * here, so an async task can wait hours for approval and still get its full execution budget.
 * timeoutMs === 0 disables the deadline entirely (the default, so genuinely long downstream calls
 * are never severed).
 */
function withExecutionTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  toolName: string
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(
        new ProtocolError(
          ProtocolErrorCode.InternalError,
          `Tool execution for "${toolName}" exceeded ${timeoutMs}ms and was aborted.`
        )
      );
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    );
  });
}
