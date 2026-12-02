import { randomUUID } from 'crypto';
import type { ServerResponse } from 'http';
import { createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler, type NodeMcpRequestHandler } from '@modelcontextprotocol/node';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createAgentServer } from './agent-server.js';
import type { AgentServerDeps } from './agent-server.js';
import type { ToolCatalogMode } from '../config/schema.js';
import { validateHttpEventRoutingHeaders } from '../events/service.js';
import { childLogger } from '../util/logger.js';
import {
  checkAgentBearerAuth,
  checkBearerAuth,
  checkOrigin,
  currentRequestSecurity,
  hasAgentCredential,
  type RequestSecurityOptions,
} from '../security/request.js';

const log = childLogger('http-server');

/**
 * Streamable HTTP data plane, served statelessly.
 *
 * Every request gets a fresh agent server from the factory and nothing survives between requests:
 * 2026-07-28 clients send the per-request `_meta` envelope, and 2025-era clients are answered by the
 * SDK's stateless legacy fallback (no `Mcp-Session-Id` is ever issued; GET/DELETE answer 405). There
 * is therefore no session table to exhaust, reap, or lose across a restart — the failure mode the
 * old per-agent session cap existed to contain.
 *
 * What a session used to give us is now per-request:
 * - disconnect detection: the request's own abort signal (see `anySignal` in agent-server), which
 *   fires when the client cancels or drops the connection a parked HITL call is waiting on;
 * - session-scoped grants: an agent-supplied session id (`_meta["dev.airlock/session"]`, the
 *   `X-Airlock-Session-Id` header, or `?session=`), resolved through `resolveSessionId`.
 */
// eslint-disable-next-line @typescript-eslint/require-await
export async function httpServerPlugin(
  app: FastifyInstance,
  opts: {
    getDeps: (agentId: string) => AgentServerDeps | undefined;
    /** Map an agent-supplied session id to the opaque downstream session id for that agent. */
    resolveSessionId?: (agentId: string, explicitSessionId: string) => string;
    secret?: string;
    authRequired?: boolean;
    allowedOrigins?: string[];
    getRequestSecurity?: () => RequestSecurityOptions;
  }
): Promise<void> {
  // One SDK handler per (agent profile, catalog mode override), created on first use. The handler
  // holds no per-client state (only the subscriptions/listen bus), so caching it is safe across
  // config reloads: the factory reads live deps on every request.
  const handlers = new Map<string, { handler: McpHttpHandler; node: NodeMcpRequestHandler }>();
  const shutdownAc = new AbortController();
  const activeResponses = new Set<ServerResponse>();

  function handlerFor(profileId: string, toolCatalogMode?: ToolCatalogMode): NodeMcpRequestHandler {
    const cacheKey = `${profileId}:${toolCatalogMode ?? 'default'}`;
    const existing = handlers.get(cacheKey);
    if (existing) return existing.node;

    const handler = createMcpHandler(
      (reqCtx) => {
        const deps = opts.getDeps(profileId);
        // The route checked the profile before dispatching; it can only vanish in a reload race.
        if (!deps) throw new Error(`Unknown agent profile: ${profileId}`);
        const { resolveSessionId } = opts;
        return createAgentServer({
          ...deps,
          era: reqCtx.era,
          signal: shutdownAc.signal,
          ...(toolCatalogMode ? { toolCatalogMode } : {}),
          ...(resolveSessionId
            ? { resolveSessionId: (id: string) => resolveSessionId(profileId, id) }
            : {}),
        });
      },
      {
        legacy: 'stateless',
        // Open the SSE response right away so its keepalive runs while a call waits for approval.
        // The default ('auto') sends nothing, not even headers, until the result is ready, and
        // proxies with a first-byte timeout (nginx, ALB, Cloudflare) cut the parked call.
        responseMode: 'sse',
        onerror: (err) => log.warn({ profileId, err }, 'MCP handler error'),
      }
    );
    // Pre-dispatch SEP-3415 routing header check (`Mcp-Name` & `Mcp-Param-*`) so missing or
    // mismatched headers return HTTP 400 + JSON-RPC -32020 before `createMcpHandler` opens SSE.
    const wrappedHandler = {
      fetch: async (
        webReq: Request,
        reqOpts?: Parameters<McpHttpHandler['fetch']>[1]
      ): Promise<Response> => {
        const deps = opts.getDeps(profileId);
        if (deps?.eventService?.shouldAdvertiseFor(profileId, deps.agentConfig)) {
          const eventService = deps.eventService;
          const headerError = await validateHttpEventRoutingHeaders(webReq, (eventName) =>
            eventService.getEventInputSchemaForAgent(profileId, eventName)
          );
          if (headerError) return headerError;
        }
        return handler.fetch(webReq, reqOpts);
      },
    };
    const node = toNodeHandler(wrappedHandler, {
      onerror: (err) => log.error({ profileId, err }, 'MCP node adapter error'),
    });
    handlers.set(cacheKey, { handler, node });
    return node;
  }

  // preClose, not onClose: a call parked on approval holds its SSE response open, and Fastify's
  // close() waits for in-flight responses before onClose hooks ever run. Abort shutdownAc first so
  // parked 2025 legacy-stateless calls (which @modelcontextprotocol/server does not track in its
  // inflight set) cancel immediately, then close handlers and end any remaining hijacked streams.
  app.addHook('preClose', async () => {
    shutdownAc.abort();
    await Promise.allSettled([...handlers.values()].map(({ handler }) => handler.close()));
    for (const res of activeResponses) {
      if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // Best-effort during shutdown.
        }
      }
    }
    activeResponses.clear();
    handlers.clear();
  });

  // Don't parse request bodies — the SDK handler reads the raw stream.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser(
    '*',
    (_req: FastifyRequest, _payload: unknown, done: (err: null) => void) => {
      done(null);
    }
  );

  function checkAgentAuth(
    request: FastifyRequest,
    reply: FastifyReply,
    deps: AgentServerDeps
  ): boolean {
    const requestSecurity = currentRequestSecurity(opts);
    if (!checkOrigin(request, reply, requestSecurity.allowedOrigins)) return false;

    if (hasAgentCredential(deps.agentConfig)) {
      return checkAgentBearerAuth(request, reply, deps.agentConfig);
    }
    return checkBearerAuth(request, reply, {
      secret: requestSecurity.secret,
      authRequired: requestSecurity.authRequired,
    });
  }

  async function handleMcpRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    toolCatalogMode?: ToolCatalogMode
  ): Promise<void> {
    const { profileId } = request.params as { profileId: string };

    const deps = opts.getDeps(profileId);
    if (!deps) {
      return reply.status(404).send({ error: `Unknown agent profile: ${profileId}` });
    }

    if (!checkAgentAuth(request, reply, deps)) return;

    const node = handlerFor(profileId, toolCatalogMode);

    // Hand off raw Node.js req/res — Fastify must not touch the response after this.
    reply.hijack();

    // Transport-level request log, one layer BELOW the tool pipeline's audit trail. A 'request in'
    // with no matching 'request done' (same reqId) is a request that never returned — the tool call
    // never reached the pipeline (no 'received' audit row). The MCP method comes from the
    // 2026-07-28 `Mcp-Method` routing header when the client sends it.
    const reqId = randomUUID().slice(0, 8);
    const mcpMethod = request.headers['mcp-method'];
    const reqLog = {
      profileId,
      reqId,
      httpMethod: request.method,
      ...(typeof mcpMethod === 'string' ? { mcpMethod } : {}),
      ...(toolCatalogMode ? { toolCatalogMode } : {}),
    };
    const startedAt = Date.now();
    activeResponses.add(reply.raw);
    log.info(reqLog, 'MCP transport: request in');
    try {
      await node(request.raw, reply.raw);
    } finally {
      activeResponses.delete(reply.raw);
      log.info({ ...reqLog, ms: Date.now() - startedAt }, 'MCP transport: request done');
    }
  }

  function registerMcpRoutes(path: string, toolCatalogMode?: ToolCatalogMode): void {
    const handler = (request: FastifyRequest, reply: FastifyReply) =>
      handleMcpRequest(request, reply, toolCatalogMode);
    app.post(path, handler);
    app.get(path, handler);
    app.delete(path, handler);
  }

  registerMcpRoutes('/agents/:profileId/mcp');
  registerMcpRoutes('/agents/:profileId/mcp/compact', 'compact');
  registerMcpRoutes('/agents/:profileId/mcp/full', 'full');
}
