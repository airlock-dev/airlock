import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ClientPool } from '../src/pool/pool.js';
import type { McpServerConfig } from '../src/config/schema.js';
import type { ResolvedSandboxConfig } from '../src/sandbox/index.js';

// Mock sandbox-runtime
vi.mock('@anthropic-ai/sandbox-runtime', () => ({
  SandboxManager: {
    wrapWithSandbox: vi
      .fn()
      .mockImplementation((cmd: string) => Promise.resolve(`sandbox-wrap(${cmd})`)),
  },
}));

// Mock MCP SDK transports and client
const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockCallTool = vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'result' }] });
const mockTransportClose = vi.fn().mockResolvedValue(undefined);

vi.mock('@modelcontextprotocol/client', () => ({
  Client: vi.fn().mockImplementation(function () {
    return {
      connect: mockConnect,
      callTool: mockCallTool,
    };
  }),
}));

vi.mock('@modelcontextprotocol/client/stdio', () => ({
  StdioClientTransport: vi.fn().mockImplementation(function () {
    return {
      close: mockTransportClose,
    };
  }),
}));

function makePool(overrides: Partial<ClientPool> = {}): ClientPool {
  return {
    listTools: vi.fn().mockResolvedValue([]),
    callTool: vi.fn().mockResolvedValue({ content: [] }),
    getMcpIds: vi.fn().mockReturnValue([]),
    isReady: vi.fn().mockReturnValue(true),
    stop: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as ClientPool;
}

const stdioConfig: McpServerConfig = {
  type: 'stdio',
  command: 'node',
  args: ['server.js'],
};

const sseConfig: McpServerConfig = {
  type: 'sse',
  url: 'https://example.com/sse',
};

const baseSandbox: ResolvedSandboxConfig = {
  filesystem: {
    allow_write: ['/tmp'],
    deny_read: ['/secret'],
    deny_write: ['/sys'],
  },
  network: {
    allowed_domains: ['api.com'],
    denied_domains: ['evil.com'],
  },
};

describe('McpBackendAdapter sandbox', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('uses pool for call without sandbox config', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool({
      callTool: vi.fn().mockResolvedValue({ content: [{ type: 'text', text: 'pool result' }] }),
    });
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    const result = await adapter.call({
      tool: 'github/create_pr',
      args: { repo: 'test' },
      agentId: 'agent1',
    });

    expect(result.success).toBe(true);
    expect(pool.callTool).toHaveBeenCalledWith(
      'github',
      'create_pr',
      { repo: 'test' },
      { agentId: 'agent1', authenticatedAgentId: 'agent1' },
      undefined,
      undefined
    );
  });

  it('uses pool for call with empty meta', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool({
      callTool: vi.fn().mockResolvedValue({ content: [] }),
    });
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    const result = await adapter.call({
      tool: 'github/create_pr',
      args: {},
      agentId: 'agent1',
      meta: {},
    });

    expect(result.success).toBe(true);
    expect(pool.callTool).toHaveBeenCalled();
  });

  it('uses pool for call with meta.sandbox undefined', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool({
      callTool: vi.fn().mockResolvedValue({ content: [] }),
    });
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    const result = await adapter.call({
      tool: 'github/create_pr',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: undefined },
    });

    expect(result.success).toBe(true);
    expect(pool.callTool).toHaveBeenCalled();
  });

  it('spawns ephemeral sandboxed instance for stdio with sandbox config', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');

    const pool = makePool();
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    const result = await adapter.call({
      tool: 'github/create_pr',
      args: { repo: 'test' },
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(result.success).toBe(true);
    // Pool should NOT be used
    expect(pool.callTool).not.toHaveBeenCalled();
    // Ephemeral transport should be created
    expect(StdioClientTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        command: '/bin/sh',
        args: ['-c', 'sandbox-wrap(node server.js)'],
      })
    );
    // Client should connect and call tool
    expect(mockConnect).toHaveBeenCalled();
    expect(mockCallTool).toHaveBeenCalledWith(
      {
        name: 'create_pr',
        arguments: { repo: 'test' },
        _meta: { agentId: 'agent1', authenticatedAgentId: 'agent1' },
      },
      { signal: undefined }
    );
  });

  it('passes the cancellation signal to the ephemeral client', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const { signal } = new AbortController();
    await new McpBackendAdapter('github', makePool(), stdioConfig).call({
      tool: 'github/create_pr',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
      signal,
    });

    expect(mockCallTool.mock.calls[0][1].signal).toBe(signal);
  });

  it('tears down ephemeral transport after successful call', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool();
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    await adapter.call({
      tool: 'github/create_pr',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(mockTransportClose).toHaveBeenCalled();
  });

  it('tears down ephemeral transport on error', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    mockCallTool.mockRejectedValueOnce(new Error('tool failed'));

    const pool = makePool();
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    const result = await adapter.call({
      tool: 'github/create_pr',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('tool failed');
    // Transport should still be closed in finally block
    expect(mockTransportClose).toHaveBeenCalled();
  });

  it('strips tool prefix correctly for ephemeral call', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool();
    const adapter = new McpBackendAdapter('myserver', pool, stdioConfig);

    await adapter.call({
      tool: 'myserver/deep/tool_name',
      args: { x: 1 },
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    // The tool name passed to MCP client should have the prefix stripped
    expect(mockCallTool).toHaveBeenCalledWith(
      {
        name: 'deep/tool_name',
        arguments: { x: 1 },
        _meta: { agentId: 'agent1', authenticatedAgentId: 'agent1' },
      },
      { signal: undefined }
    );
  });

  it('stamps ephemeral sandboxed calls with downstream agent metadata', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool();
    const adapter = new McpBackendAdapter('messages', pool, { ...stdioConfig, forward_meta: true });

    await adapter.call({
      tool: 'messages/get_chat_messages',
      args: { chat_guid: 'chat-1' },
      agentId: 'agent1',
      meta: {
        sandbox: baseSandbox,
        downstreamSessionId: 'session-agent-1',
        mcpRequestMeta: { progressToken: 'progress-1' },
      },
    });

    expect(mockCallTool).toHaveBeenCalledWith(
      {
        name: 'get_chat_messages',
        arguments: { chat_guid: 'chat-1' },
        _meta: {
          progressToken: 'progress-1',
          agentId: 'session-agent-1',
          authenticatedAgentId: 'agent1',
        },
      },
      { signal: undefined }
    );
  });

  it('overwrites forged identity fields in ephemeral sandboxed calls', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool();
    const adapter = new McpBackendAdapter('messages', pool, { ...stdioConfig, forward_meta: true });

    await adapter.call({
      tool: 'messages/get_chat_messages',
      args: { chat_guid: 'chat-1' },
      agentId: 'agent1',
      meta: {
        sandbox: baseSandbox,
        mcpRequestMeta: {
          progressToken: 'progress-1',
          agentId: 'forged',
          authenticatedAgentId: 'forged-admin',
        },
      },
    });

    expect(mockCallTool).toHaveBeenCalledWith(
      {
        name: 'get_chat_messages',
        arguments: { chat_guid: 'chat-1' },
        _meta: {
          progressToken: 'progress-1',
          agentId: 'agent1',
          authenticatedAgentId: 'agent1',
        },
      },
      { signal: undefined }
    );
  });

  it('drops agent-supplied request metadata in ephemeral sandboxed calls with forward_meta: false', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const adapter = new McpBackendAdapter('messages', makePool(), {
      ...stdioConfig,
      forward_meta: false,
    });

    await adapter.call({
      tool: 'messages/get_chat_messages',
      args: { chat_guid: 'chat-1' },
      agentId: 'agent1',
      meta: {
        sandbox: baseSandbox,
        downstreamSessionId: 'session-agent-1',
        mcpRequestMeta: { progressToken: 'progress-1', 'vendor.example/override': true },
      },
    });

    expect(mockCallTool).toHaveBeenCalledWith(
      {
        name: 'get_chat_messages',
        arguments: { chat_guid: 'chat-1' },
        _meta: { agentId: 'session-agent-1', authenticatedAgentId: 'agent1' },
      },
      { signal: undefined }
    );
  });

  it('does not use ephemeral spawn for SSE servers even with sandbox', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool({
      callTool: vi.fn().mockResolvedValue({ content: [] }),
    });
    const adapter = new McpBackendAdapter('remote', pool, sseConfig);

    const result = await adapter.call({
      tool: 'remote/action',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(result.success).toBe(true);
    // Should use pool, not ephemeral
    expect(pool.callTool).toHaveBeenCalled();
  });

  it('wraps command with sandbox runtime for ephemeral spawn', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');
    const { SandboxManager } = await import('@anthropic-ai/sandbox-runtime');

    const pool = makePool();
    const config: McpServerConfig = {
      type: 'stdio',
      command: 'python3',
      args: ['-m', 'myserver'],
    };
    const adapter = new McpBackendAdapter('py', pool, config);

    await adapter.call({
      tool: 'py/run',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(SandboxManager.wrapWithSandbox).toHaveBeenCalledWith(
      'python3 -m myserver',
      undefined,
      expect.objectContaining({
        filesystem: expect.objectContaining({
          allowWrite: ['/tmp'],
          denyRead: ['/secret'],
        }),
      })
    );
  });

  it('uses pool when serverConfig is undefined (no config)', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool({
      callTool: vi.fn().mockResolvedValue({ content: [] }),
    });
    // No serverConfig passed
    const adapter = new McpBackendAdapter('legacy', pool);

    const result = await adapter.call({
      tool: 'legacy/action',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(result.success).toBe(true);
    // Should use pool since there's no server config for sandboxing
    expect(pool.callTool).toHaveBeenCalled();
  });

  it('includes env from server config in ephemeral transport', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');
    const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio');

    const configWithEnv: McpServerConfig = {
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { MY_VAR: 'value' },
    };

    const pool = makePool();
    const adapter = new McpBackendAdapter('envtest', pool, configWithEnv);

    await adapter.call({
      tool: 'envtest/action',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(StdioClientTransport).toHaveBeenCalledWith(
      expect.objectContaining({
        env: { MY_VAR: 'value' },
      })
    );
  });

  it('prefixes tool names with mcpId on listTools', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool({
      listTools: vi.fn().mockResolvedValue([
        { name: 'tool_a', inputSchema: { type: 'object' } },
        { name: 'tool_b', inputSchema: { type: 'object' } },
      ]),
    });
    const adapter = new McpBackendAdapter('myns', pool, stdioConfig);

    const tools = await adapter.listTools();
    expect(tools.map((t) => t.name)).toEqual(['myns/tool_a', 'myns/tool_b']);
  });

  it('returns error for wrong prefix tool call', async () => {
    const { McpBackendAdapter } = await import('../src/backend/mcp-adapter.js');

    const pool = makePool();
    const adapter = new McpBackendAdapter('github', pool, stdioConfig);

    const result = await adapter.call({
      tool: 'other/tool',
      args: {},
      agentId: 'agent1',
      meta: { sandbox: baseSandbox },
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('does not belong to adapter');
  });
});
