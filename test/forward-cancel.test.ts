import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import Fastify from 'fastify';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { Server, createMcpHandler } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import type { AuditLogger } from '../src/audit/logger.js';
import { McpBackendAdapter } from '../src/backend/mcp-adapter.js';
import { GatewayConfig } from '../src/config/schema.js';
import { HitlBatcher } from '../src/hitl/batcher.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { ClientPool } from '../src/pool/pool.js';
import { ToolRegistry } from '../src/registry/registry.js';
import { httpServerPlugin } from '../src/transport/http-server.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A real MCP server over HTTP whose only tool answers nothing until its request is cancelled. */
async function startDelayedUpstream() {
  const dispatched = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const handler = createMcpHandler(
    () => {
      const server = new Server(
        { name: 'delayed', version: '0.0.1' },
        { capabilities: { tools: {} } }
      );
      server.setRequestHandler('tools/list', () => ({
        tools: [{ name: 'wait', inputSchema: { type: 'object' as const } }],
      }));
      server.setRequestHandler('tools/call', async (_request, ctx) => {
        const aborted = new Promise<void>((resolve) => {
          ctx.mcpReq.signal.addEventListener('abort', () => resolve(), { once: true });
        });
        dispatched.resolve();
        await aborted;
        cancelled.resolve();
        return { content: [] };
      });
      return server;
    },
    { legacy: 'stateless', responseMode: 'sse' }
  );
  const nodeHandler = toNodeHandler(handler);
  const http = createServer((req, res) => void nodeHandler(req, res));
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await handler.close();
    http.closeAllConnections();
    http.close();
  });
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    dispatched: dispatched.promise,
    cancelled: cancelled.promise,
  };
}

/** Airlock's data plane in front of one HTTP provider, with the real pool, registry and pipeline. */
async function startAirlock(providerUrl: string) {
  const config = GatewayConfig.parse({
    providers: { delayed: { type: 'http', url: providerUrl } },
    agents: { worker: { allow: ['delayed/*'] } },
  });
  const pool = new ClientPool(config.providers, {
    healthCheck: false,
    retryFailedConnections: false,
  });
  await pool.initialize();
  cleanups.push(() => pool.stop());

  const allowlist = new AllowlistEngine(config.agents);
  const registry = new ToolRegistry(
    [new McpBackendAdapter('delayed', pool, config.providers.delayed)],
    allowlist,
    config.agents
  );
  await registry.refresh();
  const audit = vi.fn();
  const auditLogger = {
    log: audit,
    getPendingHitl: vi.fn().mockReturnValue([]),
  } as unknown as AuditLogger;
  const hitlProvider = {
    init: () => Promise.resolve(),
    notify: () => Promise.resolve(),
    stop: () => Promise.resolve(),
  };
  const app = Fastify({ logger: false, forceCloseConnections: true });
  await app.register(httpServerPlugin, {
    getDeps: (agentId) => ({
      agentId,
      agentConfig: config.agents.worker,
      registry,
      allowlist,
      hitlEngine: new HitlEngine(auditLogger, hitlProvider as never, 5000),
      hitlBatcher: new HitlBatcher(50),
      hitlProvider: hitlProvider as never,
      auditLogger,
    }),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  cleanups.push(() => app.close());
  const { port } = app.server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}/agents/worker/mcp`, audit };
}

describe('cancelling a dispatched call', () => {
  it('reaches the upstream server when a real SDK client aborts', async () => {
    const upstream = await startDelayedUpstream();
    const airlock = await startAirlock(upstream.url);
    const client = new Client(
      { name: 'agent', version: '0.0.1' },
      { versionNegotiation: { mode: 'auto' } }
    );
    await client.connect(new StreamableHTTPClientTransport(new URL(airlock.url)));
    cleanups.push(() => client.close());

    const abort = new AbortController();
    const call = client.callTool({ name: 'delayed_wait', arguments: {} }, { signal: abort.signal });
    const outcome = expect(call).rejects.toThrow();
    await upstream.dispatched;
    abort.abort();

    await outcome;
    await upstream.cancelled;
    await vi.waitFor(() =>
      expect(airlock.audit.mock.calls.map(([entry]) => entry.result)).toEqual([
        'received',
        'dispatched',
        'error',
      ])
    );
  });

  it('never shows the signal to the provider', async () => {
    const callTool = vi.fn().mockResolvedValue({ content: [] });
    const { signal } = new AbortController();
    await new McpBackendAdapter('p', { callTool } as unknown as ClientPool).call({
      tool: 'p/t',
      args: { a: 1 },
      agentId: 'worker',
      signal,
    });
    expect(callTool).toHaveBeenCalledExactlyOnceWith(
      'p',
      't',
      { a: 1 },
      { agentId: 'worker', authenticatedAgentId: 'worker' },
      undefined,
      signal
    );
  });
});
