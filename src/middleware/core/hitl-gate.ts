import { ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { HitlTicket } from '../../hitl/engine.js';
import type { AirlockCallContext } from '../../airlock/context.js';
import type { SandboxDisplayInfo } from '../../sandbox/index.js';
import type { Middleware, ToolCallContext, ToolCallResponse } from '../types.js';
import { serializeAuditArgs } from '../audit-args.js';
import { fingerprintCall, type ApprovalSubject } from '../../hitl/grants.js';
import {
  fingerprintCallWithUploads,
  type UploadFingerprintBinding,
} from '../../uploads/resolve.js';
import { providerIdForTool } from '../../util/tool-name.js';
import { classifierFor, evaluateRisk } from '../../risk.js';

const MAX_ESCALATION_REASON_LENGTH = 240;

function sanitizeEscalationReason(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // Strip control characters and collapse whitespace so untrusted detector reasoning
  // (e.g. LLM classifier output) cannot spoof formatting or inject newlines into notifications.
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? ' ' : raw[i];
  }
  const cleaned = out.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  return cleaned.length > MAX_ESCALATION_REASON_LENGTH
    ? `${cleaned.slice(0, MAX_ESCALATION_REASON_LENGTH - 3)}...`
    : cleaned;
}

function errorResponse(message: string): ToolCallResponse {
  return {
    result: { content: [{ type: 'text', text: message }], isError: true },
    text: message,
  };
}

/** What the grant store and approval UIs need to know about this call. */
export function approvalSubjectFor(ctx: ToolCallContext): ApprovalSubject {
  const { downstreamSessionId: sessionId, agentSuppliedSessionId } = ctx.meta;
  const uploadBindings = ctx.meta.uploadFingerprintBindings as
    | UploadFingerprintBinding[]
    | undefined;
  const fingerprint =
    uploadBindings && uploadBindings.length > 0
      ? fingerprintCallWithUploads(ctx.toolName, ctx.args, uploadBindings)
      : fingerprintCall(ctx.toolName, ctx.args);
  const detectorEscalated = Boolean(
    ctx.meta.detectorEscalated === true && uploadBindings && uploadBindings.length > 0
  );
  return {
    agentId: ctx.agentId,
    tool: ctx.toolName,
    fingerprint,
    provider: providerIdForTool(ctx.toolName),
    tier: ctx.deps.registry.toolTier?.(ctx.agentId, ctx.toolName) ?? 'destructive',
    ...(typeof sessionId === 'string' ? { sessionId } : {}),
    ...(typeof agentSuppliedSessionId === 'string' ? { agentSuppliedSessionId } : {}),
    escalated: ctx.meta.needsApproval === true,
    ...(detectorEscalated ? { detectorEscalated: true } : {}),
  };
}

/**
 * What an agent learns about a pending approval. Never the approval code: that is what the operator
 * types to approve ("approve ABC123"), and an agent that can post into the approval chat would be
 * able to approve itself. The opaque id is only good for airlock_await_approval.
 */
function pendingResponse(tool: string, ticket: { id: string }): ToolCallResponse {
  const text =
    `Approval pending: Airlock asked the user to approve ${tool} (approval id ${ticket.id}). ` +
    'Nothing was executed. Once the user approves, retry this exact call with identical arguments. ' +
    'To wait for the decision, call airlock_await_approval with {"id": "' +
    ticket.id +
    '"} if that tool is available. Do not re-request it in the meantime.';
  return { result: { content: [{ type: 'text', text }], isError: true }, text };
}

const PROGRESS_INTERVAL_MS = 15_000;

/** Keep a held-open call alive for clients that reset their timeout on progress notifications. */
function startProgressKeepalive(ctx: ToolCallContext): () => void {
  const send = ctx.sendProgress;
  if (!send) return () => {};
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
    try {
      // No approval code here either: progress messages reach the agent's client.
      send(ticks, 'Waiting for human approval');
    } catch {
      /* best effort */
    }
  }, PROGRESS_INTERVAL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** Wait on the original session and discard the ticket when that session goes away. */
export async function waitForDecision(ctx: ToolCallContext, ticket: HitlTicket) {
  const stopKeepalive = startProgressKeepalive(ctx);
  const cancel = () => {
    ctx.deps.hitlBatcher.remove(ticket.id);
    ctx.deps.hitlEngine.cancel(ticket.id);
  };
  try {
    if (ctx.signal?.aborted) cancel();
    else ctx.signal?.addEventListener('abort', cancel, { once: true });
    const result = await ticket.result;
    return ctx.signal?.aborted ? 'disconnected' : result;
  } finally {
    ctx.signal?.removeEventListener('abort', cancel);
    stopKeepalive();
  }
}

export function hitlGateMiddleware(): Middleware {
  return async (ctx, next) => {
    const registry = ctx.deps.registry;
    const base = registry.resolveToolName?.(ctx.toolName, ctx.agentId) ?? ctx.toolName;
    const risk = await evaluateRisk(
      ctx.agentConfig,
      [base, ctx.toolName],
      ctx.args,
      () => ctx.deps.hitlEngine.redact(ctx.args, [base, ctx.toolName], ctx.agentId),
      ctx.agentConfig.risk_options?.annotations
        ? registry.getAllTools().find((t) => t.name === base)?.annotations
        : undefined,
      ctx.meta.needsApproval === true
    );
    if (risk && (risk.level !== 'low' || risk.confirm)) {
      ctx.meta.needsApproval = true;
      ctx.meta.approvalReason = [
        ctx.meta.approvalReason,
        risk.level + ' risk: ' + risk.reasons.join(', '),
      ]
        .filter(Boolean)
        .join(' · ');
    }
    // A repeat classification can vary. Check the original decision before an allow
    // or a broad grant can short-circuit a pending or recently denied call.
    const { hitlEngine, hitlBatcher, auditLogger } = ctx.deps;
    const classified = classifierFor(ctx.agentConfig, [base, ctx.toolName])
      ? approvalSubjectFor(ctx)
      : undefined;
    if (classified) {
      hitlEngine.grants.retireChangedRetries(ctx.agentId, classified.fingerprint, risk);
      const existing = hitlEngine.findPendingCall(ctx.agentId, classified.fingerprint);
      if (existing) return pendingResponse(ctx.toolName, existing);
      if (hitlEngine.wasRecentlyDenied(ctx.agentId, classified.fingerprint))
        return errorResponse('Request denied by operator. Do not retry this call.');
    }
    if (!ctx.meta.needsApproval && (!ctx.meta.policyAsk || ctx.reviewTarget)) return next();

    const sandboxInfo = ctx.meta.sandbox_info as SandboxDisplayInfo | undefined;
    const airlockContext = ctx.meta.airlockContext as AirlockCallContext | undefined;
    const subject = classified ?? approvalSubjectFor(ctx);
    if (risk) subject.risk = risk;

    const grant = hitlEngine.consumeGrant(subject);
    if (grant) {
      ctx.meta.approvalGrantId = grant.id;
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'hitl_granted',
      });
      return next();
    }

    const mode = ctx.agentConfig.approval_mode ?? hitlEngine.defaultMode;
    if (mode === 'async') {
      if (hitlEngine.wasRecentlyDenied(subject.agentId, subject.fingerprint)) {
        auditLogger.log({
          agent_id: ctx.agentId,
          request_id: ctx.callId,
          tool: ctx.toolName,
          args: serializeAuditArgs(ctx.args, ctx.meta),
          result: 'hitl_denied',
        });
        return errorResponse(
          'Request denied by operator. Do not retry this call; ask the user how to proceed.'
        );
      }
      const existing = hitlEngine.findPendingCall(subject.agentId, subject.fingerprint);
      if (existing) return pendingResponse(ctx.toolName, existing);
    }

    // The engine redacts args before they are stored or shown to the operator.
    const displayArgs = (ctx.meta.hitlArgs as Record<string, unknown> | undefined) ?? ctx.args;
    const escalationReason = sanitizeEscalationReason(ctx.meta.approvalReason);
    const ticket = hitlEngine.create({
      agentId: ctx.agentId,
      tool: ctx.toolName,
      args: displayArgs,
      ...(airlockContext ? { context: airlockContext } : {}),
      ...(escalationReason ? { escalationReason } : {}),
      sandbox: sandboxInfo,
      kind: 'call',
      mode,
      subject,
    });

    const notification = hitlEngine.buildNotification(ticket.id);
    if (notification) hitlBatcher.add(notification);

    if (mode === 'async') {
      // The approval outlives this call: on approval the engine leaves a single-use grant that the
      // agent's retry consumes, so neither a client timeout nor a reconnect loses the decision.
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'hitl_pending',
        hitl_code: ticket.code,
      });
      return pendingResponse(ctx.toolName, ticket);
    }

    const result = await waitForDecision(ctx, ticket);
    if (result === 'disconnected') {
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'hitl_disconnected',
      });
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        'Session disconnected while awaiting approval'
      );
    }

    if (result === 'denied' || result === 'cancelled') {
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: result === 'cancelled' ? 'hitl_cancelled' : 'hitl_denied',
      });
      return errorResponse(
        result === 'cancelled' ? 'Approval request was cancelled.' : 'Request denied by operator'
      );
    }
    if (result === 'timeout') {
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'hitl_timeout',
      });
      return errorResponse('Approval timed out. Re-request when operator is available.');
    }
    // Fail closed: only an explicit approval may execute, never a result this gate does not know.
    if (result !== 'approved') {
      const error = `Unexpected approval result: ${String(result)}`;
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: serializeAuditArgs(ctx.args, ctx.meta),
        result: 'error',
        error,
      });
      return errorResponse(`${error}. Nothing was executed.`);
    }

    return next();
  };
}
