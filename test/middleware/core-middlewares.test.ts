import { describe, it, expect, vi, beforeEach } from 'vitest';
import { allowlistMiddleware } from '../../src/middleware/core/allowlist.js';
import { execPolicyMiddleware } from '../../src/middleware/core/exec-policy.js';
import { hitlGateMiddleware } from '../../src/middleware/core/hitl-gate.js';
import { HitlEngine } from '../../src/hitl/engine.js';
import { markDispatched } from '../../src/middleware/core/execute.js';
import {
  rateLimiterMiddleware,
  resetRateLimiterState,
} from '../../src/middleware/core/rate-limiter.js';
import type { ToolCallContext, ToolCallResponse } from '../../src/middleware/types.js';

const okResponse: ToolCallResponse = { result: 'ok', text: 'ok' };
const okNext = async () => okResponse;

function makeCtx(overrides: Partial<ToolCallContext> = {}): ToolCallContext {
  return {
    callId: 'test',
    agentId: 'agent1',
    agentConfig: {
      allow: [],
      ask: [],
      deny: [],
      tool_overrides: {},
      middleware: [],
      exec: { allow: [], ask: [], deny: ['*'], env: {}, default_timeout_ms: 5000 },
      http: { domain_allowlist: [], max_response_bytes: 1048576, timeout_ms: 5000 },
    },
    toolName: 'github/create_pr',
    args: {},
    meta: {},
    deps: {
      registry: {} as any,
      allowlist: { evaluate: vi.fn().mockReturnValue('allow') } as any,
      hitlEngine: {} as any,
      hitlBatcher: {} as any,
      auditLogger: { log: vi.fn() } as any,
      securityConfig: { blocked_hosts: [], allowed_local: [] },
    },
    startedAt: Date.now(),
    ...overrides,
  };
}

describe('allowlistMiddleware', () => {
  it('passes through when allowed', async () => {
    const mw = allowlistMiddleware();
    const ctx = makeCtx();
    const result = await mw(ctx, okNext);
    expect(result.text).toBe('ok');
  });

  it('throws when denied', async () => {
    const mw = allowlistMiddleware();
    const ctx = makeCtx();
    (ctx.deps.allowlist.evaluate as any).mockReturnValue('deny');
    await expect(mw(ctx, okNext)).rejects.toThrow('Tool not available');
  });

  it('records a policy ask for an ask decision', async () => {
    const mw = allowlistMiddleware();
    const ctx = makeCtx({ args: { _airlock: { reason: 'Need to test approval gating.' } } });
    (ctx.deps.allowlist.evaluate as any).mockReturnValue('ask');
    await mw(ctx, okNext);
    expect(ctx.meta.policyAsk).toBe(true);
    expect(ctx.meta.needsApproval).toBeUndefined();
    expect(ctx.meta.airlockContext).toEqual({ reason: 'Need to test approval gating.' });
    expect(ctx.args).toEqual({});
  });

  it('rejects ask decisions without an Airlock reason', async () => {
    const mw = allowlistMiddleware();
    const ctx = makeCtx();
    (ctx.deps.allowlist.evaluate as any).mockReturnValue('ask');
    await expect(mw(ctx, okNext)).rejects.toThrow('_airlock.reason');
  });

  it('rejects recursive ask configuration for Airlock attention tools', async () => {
    const mw = allowlistMiddleware();
    const ctx = makeCtx({
      toolName: 'airlock/notify_user',
      args: { _airlock: { reason: 'Need a recursive ask.' } },
    });
    (ctx.deps.allowlist.evaluate as any).mockReturnValue('ask');
    await expect(mw(ctx, okNext)).rejects.toThrow('cannot be configured with ask');
  });
});

describe('execPolicyMiddleware', () => {
  it('skips non-exec tools', async () => {
    const mw = execPolicyMiddleware();
    const ctx = makeCtx({ toolName: 'github/list' });
    const result = await mw(ctx, okNext);
    expect(result.text).toBe('ok');
  });

  it('throws when command is missing', async () => {
    const mw = execPolicyMiddleware();
    const ctx = makeCtx({ toolName: 'exec/run', args: {} });
    await expect(mw(ctx, okNext)).rejects.toThrow('exec/run requires a string command');
  });

  it('rejects per-call exec timeouts above the configured default', async () => {
    const mw = execPolicyMiddleware();
    const ctx = makeCtx({
      toolName: 'exec/run',
      args: { command: 'echo ok', timeout_ms: 10_000 },
      agentConfig: {
        ...makeCtx().agentConfig,
        exec: { allow: ['echo*'], ask: [], deny: [], env: {}, default_timeout_ms: 5000 },
      },
    });

    await expect(mw(ctx, okNext)).rejects.toThrow('timeout_ms');
  });

  it('rejects invalid cwd values before execution', async () => {
    const mw = execPolicyMiddleware();
    const ctx = makeCtx({
      toolName: 'exec/run',
      args: { command: 'echo ok', cwd: 'bad\0path' },
      agentConfig: {
        ...makeCtx().agentConfig,
        exec: { allow: ['echo*'], ask: [], deny: [], env: {}, default_timeout_ms: 5000 },
      },
    });

    await expect(mw(ctx, okNext)).rejects.toThrow('cwd');
  });

  it('denies matching deny pattern', async () => {
    const mw = execPolicyMiddleware();
    const ctx = makeCtx({
      toolName: 'exec/run',
      args: { command: 'sudo rm -rf /' },
      agentConfig: {
        ...makeCtx().agentConfig,
        exec: { allow: [], ask: [], deny: ['sudo*'], env: {}, default_timeout_ms: 5000 },
      },
    });
    await expect(mw(ctx, okNext)).rejects.toThrow('Command denied by policy');
  });

  it('applies exec policy to aliases that resolve to exec/run', async () => {
    const mw = execPolicyMiddleware();
    const ctx = makeCtx({
      toolName: 'python/sandboxed',
      args: { command: 'curl https://example.com' },
      agentConfig: {
        ...makeCtx().agentConfig,
        tool_overrides: {
          'python/sandboxed': { alias_of: 'exec/run' },
        },
        exec: { allow: ['python*'], ask: [], deny: [], env: {}, default_timeout_ms: 5000 },
      },
    });

    await expect(mw(ctx, okNext)).rejects.toThrow('Command denied by policy');
  });
});

describe('hitlGateMiddleware', () => {
  it('passes through when needsApproval is false', async () => {
    const mw = hitlGateMiddleware();
    const ctx = makeCtx();
    const result = await mw(ctx, okNext);
    expect(result.text).toBe('ok');
  });

  it('redacts approval args before they are stored and batched, leaving the call args intact', async () => {
    const mw = hitlGateMiddleware();
    const auditLogger = {
      log: vi.fn(),
      insertHitl: vi.fn(),
      updateHitlStatus: vi.fn(),
      redactArgs: vi.fn().mockReturnValue({ token: '[REDACTED]', command: 'deploy' }),
    } as any;
    const provider = { init: vi.fn(), notify: vi.fn(), stop: vi.fn() } as any;
    const hitlEngine = new HitlEngine(auditLogger, provider, 5000);
    const hitlBatcher = { add: vi.fn() } as any;
    const ctx = makeCtx({
      args: { token: 'secret-token', command: 'deploy' },
      meta: { policyAsk: true },
      deps: { ...makeCtx().deps, registry: {} as any, hitlEngine, hitlBatcher, auditLogger },
    });

    const pending = mw(ctx, okNext);
    await vi.waitFor(() => expect(hitlEngine.getPending()).toHaveLength(1));
    const redacted = { token: '[REDACTED]', command: 'deploy' };
    expect(hitlEngine.getPending()[0].args).toEqual(redacted);
    expect(JSON.parse(auditLogger.insertHitl.mock.calls[0][0].args)).toEqual(redacted);
    expect(hitlBatcher.add.mock.calls[0][0].args).toEqual(redacted);
    hitlEngine.approve(hitlEngine.getPending()[0].id);
    await pending;
    expect(ctx.args).toEqual({ token: 'secret-token', command: 'deploy' });
  });

  // The ticket is resolved by hand: no current engine path hands a waiting gate these results.
  function gateWithTicketResult(result: unknown) {
    const ticket = { id: 'ticket-1', code: 'ABC123', result: Promise.resolve(result) };
    const auditLogger = { log: vi.fn() } as any;
    const ctx = makeCtx({
      args: { repo: 'test' },
      meta: { policyAsk: true },
      deps: {
        ...makeCtx().deps,
        hitlEngine: {
          defaultMode: 'sync',
          consumeGrant: vi.fn(),
          create: vi.fn().mockReturnValue(ticket),
          buildNotification: vi.fn(),
        } as any,
        auditLogger,
      },
    });
    const next = vi.fn(okNext);
    return { response: hitlGateMiddleware()(ctx, next), next, auditLogger };
  }

  it('executes an approved call', async () => {
    const { response, next } = gateWithTicketResult('approved');
    expect((await response).text).toBe('ok');
    expect(next).toHaveBeenCalledOnce();
  });

  it.each([
    ['cancelled', { result: 'hitl_cancelled' }, 'Approval request was cancelled.'],
    ...['something-new', undefined].map((result) => [
      result,
      { result: 'error', error: `Unexpected approval result: ${String(result)}` },
      `Unexpected approval result: ${String(result)}. Nothing was executed.`,
    ]),
  ])('fails closed when the ticket resolves as %s', async (result, audited, message) => {
    const { response, next, auditLogger } = gateWithTicketResult(result);
    const { result: callResult, text } = await response;
    expect(next).not.toHaveBeenCalled();
    expect(callResult).toMatchObject({ isError: true });
    expect(text).toBe(message);
    expect(auditLogger.log).toHaveBeenCalledOnce();
    expect(auditLogger.log).toHaveBeenCalledWith({
      agent_id: 'agent1',
      request_id: 'test',
      tool: 'github/create_pr',
      args: JSON.stringify({ repo: 'test' }),
      ...(audited as object),
    });
  });
});

describe('rateLimiterMiddleware', () => {
  beforeEach(() => resetRateLimiterState());

  // A call that reached the downstream, as executeMiddleware marks it.
  const executedNext = async (ctx: ToolCallContext) => {
    markDispatched(ctx);
    return okResponse;
  };

  it('refunds calls that never reach the downstream', async () => {
    const mw = rateLimiterMiddleware({ max_requests: 1, window_ms: 60000 });
    const deniedNext = async () => {
      throw new Error('denied by policy');
    };

    await expect(mw(makeCtx(), deniedNext)).rejects.toThrow('denied by policy');
    await expect(mw(makeCtx(), okNext)).resolves.toBe(okResponse);
    const executed = makeCtx();
    await mw(executed, () => executedNext(executed));
    await expect(mw(makeCtx(), okNext)).rejects.toThrow('Rate limit exceeded');
  });

  it('allows requests within limit', async () => {
    const mw = rateLimiterMiddleware({ max_requests: 3, window_ms: 1000 });
    const ctx = makeCtx();

    await mw(ctx, () => executedNext(ctx));
    await mw(ctx, () => executedNext(ctx));
    await mw(ctx, () => executedNext(ctx));
  });

  it('rejects when limit exceeded', async () => {
    const mw = rateLimiterMiddleware({ max_requests: 2, window_ms: 60000 });
    const ctx = makeCtx();

    await mw(ctx, () => executedNext(ctx));
    await mw(ctx, () => executedNext(ctx));
    await expect(mw(ctx, () => executedNext(ctx))).rejects.toThrow('Rate limit exceeded');
  });

  it('separates limits per-tool', async () => {
    const mw = rateLimiterMiddleware({ max_requests: 1, window_ms: 60000, per: 'tool' });
    const ctx1 = makeCtx({ toolName: 'tool/a' });
    const ctx2 = makeCtx({ toolName: 'tool/b' });

    await mw(ctx1, () => executedNext(ctx1));
    await mw(ctx2, () => executedNext(ctx2));
    await expect(mw(ctx1, () => executedNext(ctx1))).rejects.toThrow('Rate limit exceeded');
  });
});
