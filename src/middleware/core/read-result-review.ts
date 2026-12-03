import type { AirlockCallContext } from '../../airlock/context.js';
import { isCallToolResult, resultText } from '../response.js';
import { isRecord } from '../../util/is-record.js';
import type { Middleware } from '../types.js';
import { wasDispatched } from './execute.js';
import { waitForDecision } from './hitl-gate.js';

// A pending review retains the complete, immutable payload. Never offer a partial preview.
const MAX_REVIEW_BYTES = 128 * 1024;
const MAX_PENDING_REVIEWS = 128;

/** Plain MCP text stays readable. For anything richer, show every field of the snapshot. */
function displayResult(value: unknown, json: string): string {
  if (typeof value === 'string') return value;
  if (isCallToolResult(value) && Object.keys(value).length === 1 && value.content.length === 1) {
    const [block] = value.content;
    if (
      isRecord(block) &&
      block.type === 'text' &&
      typeof block.text === 'string' &&
      Object.keys(block).length === 2
    ) {
      return block.text;
    }
  }
  return json;
}

export function readResultReviewMiddleware(): Middleware {
  return async (ctx, next) => {
    const { registry, allowlist, hitlEngine, hitlBatcher, auditLogger } = ctx.deps;
    const target = registry.resultReviewTarget?.(ctx.agentId, ctx.toolName);
    if (target === null)
      throw new Error('Result review requires an available read-only provider tool.');
    if (target === undefined) return next();
    ctx.reviewTarget = target;
    const response = await next();
    // An independent input check can still deny the call or park it for a pre-execution decision.
    if (!wasDispatched(ctx)) return response;
    const withhold = (message: string, code?: string) => {
      auditLogger.log({
        agent_id: ctx.agentId,
        request_id: ctx.callId,
        tool: ctx.toolName,
        args: '{}',
        result: 'result_withheld',
        hitl_code: code,
      });
      return {
        result: { isError: true, content: [{ type: 'text', text: message }] },
        text: message,
      };
    };
    if (ctx.signal?.aborted)
      return withhold('Read result withheld because the caller disconnected.');

    // Media and embedded blobs need a renderer of their own. A base64 dump is not a review.
    if (
      isCallToolResult(response.result) &&
      response.result.content.some((block) => {
        if (!isRecord(block)) return false;
        return (
          block.type === 'image' ||
          block.type === 'audio' ||
          (block.type === 'resource' && isRecord(block.resource) && 'blob' in block.resource)
        );
      })
    ) {
      return withhold('Read result withheld because it contains media that cannot be reviewed.');
    }
    const json = JSON.stringify(response.result, null, 2);
    if (json === undefined || Buffer.byteLength(json) > MAX_REVIEW_BYTES) {
      return withhold('Read result withheld because the complete result could not fit in review.');
    }
    if (hitlEngine.pendingCount() >= MAX_PENDING_REVIEWS) {
      return withhold('Read result withheld because the approval queue is full.');
    }

    const snapshot: unknown = JSON.parse(json);
    const ticket = hitlEngine.create({
      agentId: ctx.agentId,
      tool: ctx.toolName,
      args: (ctx.meta.hitlArgs as Record<string, unknown> | undefined) ?? ctx.args,
      context: ctx.meta.airlockContext as AirlockCallContext | undefined,
      kind: 'result',
      mode: 'sync',
      reviewText: displayResult(snapshot, json),
    });
    const notification = hitlEngine.buildNotification(ticket.id);
    if (notification) hitlBatcher.add(notification);

    const decision = await waitForDecision(ctx, ticket);
    if (decision === 'denied') {
      return withhold(
        'The operator withheld this result. Ask the user how to proceed before retrying.',
        ticket.code
      );
    }
    if (decision === 'timeout')
      return withhold('Read result withheld because approval timed out.', ticket.code);
    if (decision !== 'approved' || ctx.signal?.aborted) {
      return withhold('Read result withheld because the pending call was cancelled.', ticket.code);
    }
    if (
      allowlist.evaluate(ctx.agentId, ctx.toolName) === 'deny' ||
      registry.resultReviewTarget(ctx.agentId, ctx.toolName) !== target
    ) {
      return withhold(
        'Read result withheld because the tool permission or review policy changed.',
        ticket.code
      );
    }
    auditLogger.log({
      agent_id: ctx.agentId,
      request_id: ctx.callId,
      tool: ctx.toolName,
      args: '{}',
      result: 'result_shared',
      hitl_code: ticket.code,
    });
    return { result: snapshot, text: resultText(snapshot) };
  };
}
