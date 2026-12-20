import { describe, expect, it, vi } from 'vitest';
import { McpBackendAdapter } from '../src/backend/mcp-adapter.js';
import { executeMiddleware } from '../src/middleware/core/execute.js';
import type { ToolCallContext } from '../src/middleware/types.js';

// A provider may itself wait for an approval, so it has to learn that the agent left.
const httpConfig = { type: 'http', url: 'http://p/mcp' } as any;
const call = (extra: Record<string, unknown> = {}) =>
  ({ tool: 'p/t', args: { a: 1 }, agentId: 'agent-a', meta: {}, ...extra }) as any;

describe('abort reaches the upstream MCP call', () => {
  it('execute hands the signal on', async () => {
    const registryCall = vi.fn().mockResolvedValue({ content: [] });
    const signal = new AbortController().signal;
    const ctx = {
      callId: 'c',
      agentId: 'agent-a',
      agentConfig: {},
      toolName: 'p/t',
      args: {},
      meta: { x: 1 },
      signal,
      startedAt: Date.now(),
      deps: {
        registry: { call: registryCall },
        auditLogger: { log: () => {} },
        securityConfig: {},
      },
    } as unknown as ToolCallContext;
    await executeMiddleware()(ctx, async () => {
      throw new Error('unused');
    });
    expect(registryCall.mock.calls[0]![3]).toEqual({ x: 1 });
    expect(registryCall.mock.calls[0]![4]).toBe(signal);
  });

  it('adapter gives it to the client and never to the provider', async () => {
    const callTool = vi.fn().mockResolvedValue({ content: [] });
    const signal = new AbortController().signal;
    await new McpBackendAdapter('p', { callTool } as any, httpConfig).call(call({ signal }));
    const [, , , requestMeta, , given] = callTool.mock.calls[0]!;
    expect(given).toBe(signal);
    expect(requestMeta).not.toHaveProperty('signal');
    expect(requestMeta).toMatchObject({ authenticatedAgentId: 'agent-a' });
  });

  it('without a signal the call is unchanged', async () => {
    const callTool = vi.fn().mockResolvedValue({ content: [] });
    await new McpBackendAdapter('p', { callTool } as any, httpConfig).call(call());
    expect(callTool.mock.calls[0]).toHaveLength(4);
  });
});
