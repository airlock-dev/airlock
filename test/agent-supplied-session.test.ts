import Fastify from 'fastify';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import type { AuditLogger } from '../src/audit/logger.js';
import type { BackendAdapter } from '../src/backend/types.js';
import { GatewayConfig } from '../src/config/schema.js';
import { HitlBatcher } from '../src/hitl/batcher.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { ToolRegistry } from '../src/registry/registry.js';
import { toolsApiPlugin } from '../src/tools/api.js';
import {
  connectAgentServer,
  createAgentServer,
  type AgentServerDeps,
} from '../src/transport/agent-server.js';

// The approver sees the session id the agent sent. Grants only ever match the id Airlock resolved.
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function setup() {
  const config = GatewayConfig.parse({ agents: { worker: { ask: ['tv/*'] } } });
  const allowlist = new AllowlistEngine(config.agents);
  const dispatched = vi.fn().mockResolvedValue({ success: true, data: { content: [] } });
  const registry = new ToolRegistry(
    [
      {
        id: 'mcp:tv',
        listTools: async () => [{ name: 'tv/install', inputSchema: { type: 'object' } }],
        call: dispatched,
        stop: async () => {},
      } satisfies BackendAdapter,
    ],
    allowlist,
    config.agents
  );
  await registry.refresh();
  const auditLogger = {
    log: vi.fn(),
    insertHitl: vi.fn(),
    updateHitlStatus: vi.fn(),
    getHitlById: vi.fn(),
    getPendingHitl: vi.fn().mockReturnValue([]),
  } as unknown as AuditLogger;
  const provider = {
    init: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockResolvedValue(undefined),
    updateApprovalStatus: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
  const engine = new HitlEngine(auditLogger, provider, 5000);
  const deps: AgentServerDeps = {
    agentId: 'worker',
    agentConfig: config.agents.worker,
    registry,
    allowlist,
    hitlEngine: engine,
    hitlBatcher: new HitlBatcher(50),
    hitlProvider: provider,
    auditLogger,
  };
  const pending = async () => {
    await vi.waitFor(() => expect(engine.pendingCount()).toBe(1));
    return engine.getPending()[0];
  };
  return { deps, dispatched, engine, pending };
}

const args = { _airlock: { reason: 'Install the app the user asked for' } };
type Invoke = (session?: string) => Promise<unknown>;

async function overMcp(deps: AgentServerDeps): Promise<Invoke> {
  const server = createAgentServer({ ...deps, resolveSessionId: (id) => `resolved:${id}` });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await connectAgentServer(server, serverTransport);
  const client = new Client({ name: 'agent', version: '0.0.1' });
  await client.connect(clientTransport);
  cleanups.push(() => client.close());
  return (session) =>
    client.callTool({
      name: 'tv_install',
      arguments: args,
      ...(session ? { _meta: { 'dev.airlock/session': session } } : {}),
    });
}

async function overToolsApi(deps: AgentServerDeps): Promise<Invoke> {
  const app = Fastify({ logger: false });
  await app.register(toolsApiPlugin, {
    getDeps: (_agentId, sessionKey) => ({
      ...deps,
      ...(sessionKey ? { downstreamSessionId: `resolved:${sessionKey}` } : {}),
    }),
  });
  cleanups.push(() => app.close());
  return async (session) =>
    app.inject({
      method: 'POST',
      url: '/agents/worker/tools/invoke',
      payload: { tool: 'tv/install', args, ...(session ? { session_id: session } : {}) },
    });
}

describe.each([
  ['MCP', overMcp, 'resolved:chat-7'],
  ['the tools API', overToolsApi, 'resolved:worker:chat-7'],
] as const)('agent-supplied session id over %s', (_name, connect, resolvedId) => {
  it('is shown to the approver under a name that says where it comes from', async () => {
    const t = await setup();
    const invoke = await connect(t.deps);
    const call = invoke('chat-7');
    const request = await t.pending();
    expect(request.agentSuppliedSessionId).toBe('chat-7');
    expect(t.engine.buildNotification(request.id)?.agentSuppliedSessionId).toBe('chat-7');
    t.engine.approve(request.id);
    await call;
  });

  it('is left out when the agent sends none or a malformed one', async () => {
    const t = await setup();
    const invoke = await connect(t.deps);
    for (const session of [undefined, 'not a session id']) {
      const call = invoke(session);
      const request = await t.pending();
      expect(request).not.toHaveProperty('agentSuppliedSessionId');
      expect(t.engine.buildNotification(request.id)).not.toHaveProperty('agentSuppliedSessionId');
      t.engine.approve(request.id);
      await call;
    }
  });

  it('does not decide what a session-only grant covers', async () => {
    const t = await setup();
    const invoke = await connect(t.deps);
    const first = invoke('chat-7');
    const outcome = t.engine.approve((await t.pending()).id, {
      grant: { scope: 'tool', sessionOnly: true },
    });
    await first;
    expect(outcome?.grant?.sessionId).toBe(resolvedId);

    await invoke('chat-7');
    expect(t.dispatched).toHaveBeenCalledTimes(2);

    // Same label, but Airlock resolved another session: the grant must not apply.
    const subject = {
      agentId: 'worker',
      tool: 'tv/install',
      fingerprint: 'any',
      provider: 'tv',
      tier: 'destructive' as const,
      escalated: false,
      agentSuppliedSessionId: 'chat-7',
    };
    expect(t.engine.consumeGrant({ ...subject, sessionId: 'resolved:other' })).toBeUndefined();
    expect(t.engine.consumeGrant({ ...subject, sessionId: resolvedId })).toBeDefined();
  });
});
