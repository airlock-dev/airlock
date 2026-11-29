import { SSEServerTransport } from '@modelcontextprotocol/server-legacy/sse';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { createAgentServer, connectAgentServer } from './agent-server.js';
import type { AgentServerDeps } from './agent-server.js';
import type { ToolCatalogMode } from '../config/schema.js';
import { childLogger } from '../util/logger.js';
import {
  checkAgentBearerAuth,
  checkBearerAuth,
  checkOrigin,
  currentRequestSecurity,
  hasAgentCredential,
  type RequestSecurityOptions,
} from '../security/request.js';
import type { SessionLimiter } from './session-limiter.js';

const log = childLogger('sse-server');

/** Interval between SSE keep-alive pings (ms). Keeps connections alive through NAT/firewalls. */
const PING_INTERVAL_MS = 30_000;

// eslint-disable-next-line @typescript-eslint/require-await
export async function sseServerPlugin(
  app: FastifyInstance,
  opts: {
    getDeps: (agentId: string) => AgentServerDeps | undefined;
    secret?: string;
    authRequired?: boolean;
    allowedOrigins?: string[];
    getRequestSecurity?: () => RequestSecurityOptions;
    sessionLimiter?: SessionLimiter;
  }
): Promise<void> {
  const sessions = new Map<string, { transport: SSEServerTransport; profileId: string }>();
  const limiter = opts.sessionLimiter;

  // Don't parse request bodies — handlePostMessage reads the raw stream
  // and fails with "stream encoding should not be set" if Fastify parses first.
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
    // No per-agent token — fall back to global api_secret
    return checkBearerAuth(request, reply, {
      secret: requestSecurity.secret,
      authRequired: requestSecurity.authRequired,
    });
  }

  // An open SSE channel never goes idle, so Fastify's close() would wait on it forever. End every
  // session before the listener closes.
  app.addHook('preClose', async () => {
    await Promise.allSettled([...sessions.values()].map(({ transport }) => transport.close()));
  });

  async function handleSseConnect(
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

    // Per-agent bulkheads: reject a flooding client before opening a long-lived SSE channel.
    const admit = limiter?.tryOpen(profileId);
    if (admit && !admit.ok) {
      return reply.status(admit.status).send({ error: admit.message });
    }

    log.info({ profileId, ...(toolCatalogMode ? { toolCatalogMode } : {}) }, 'New SSE connection');

    // Prevent Fastify from finalising the response when the handler returns —
    // the SSE connection must stay open until the client disconnects.
    reply.hijack();

    // Per-session abort controller — signals middlewares (e.g. hitl-gate)
    // that the transport is gone so they don't execute into the void.
    const sessionAc = new AbortController();

    const transport = new SSEServerTransport('/agents/' + profileId + '/messages', reply.raw);
    sessions.set(transport.sessionId, { transport, profileId });
    let pingTimer: NodeJS.Timeout | undefined;
    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = undefined;
      }
      sessionAc.abort();
      sessions.delete(transport.sessionId);
      limiter?.close(transport.sessionId);
    };

    limiter?.register(transport.sessionId, profileId, () => {
      cleanup();
      void transport.close().catch(() => {});
    });
    // An SSE channel is long-lived by design (kept alive by pings; ended only by socket close),
    // so mark it persistently in-flight — it counts toward caps/ceilings but the idle reaper
    // must never sever an agent that is merely holding an open channel without recent activity.
    limiter?.beginRequest(transport.sessionId);

    transport.onclose = () => {
      cleanup();
      log.info({ profileId, sessionId: transport.sessionId }, 'SSE session closed');
    };

    const rawForwardedHost = request.headers['x-forwarded-host'];
    const rawHost = request.headers.host;
    const requestHost =
      (Array.isArray(rawForwardedHost)
        ? typeof rawForwardedHost[0] === 'string'
          ? rawForwardedHost[0]
          : undefined
        : typeof rawForwardedHost === 'string'
          ? rawForwardedHost
          : undefined) ?? (typeof rawHost === 'string' ? rawHost : undefined);

    const server = createAgentServer({
      ...deps,
      era: 'legacy',
      downstreamSessionId: transport.sessionId,
      signal: sessionAc.signal,
      ...(toolCatalogMode ? { toolCatalogMode } : {}),
      ...(requestHost ? { requestHost } : {}),
    });
    await connectAgentServer(server, transport);

    if (reply.raw.destroyed || reply.raw.writableEnded || sessionAc.signal.aborted) {
      cleanup();
      void transport.close().catch(() => {});
      return;
    }

    // Send periodic SSE comments to keep the connection alive through
    // NAT gateways, firewalls, and load balancers that kill idle TCP connections.
    pingTimer = setInterval(() => {
      if (reply.raw.destroyed || reply.raw.writableEnded) {
        cleanup();
        return;
      }
      reply.raw.write(': ping\n\n');
    }, PING_INTERVAL_MS);
    pingTimer.unref();

    // Clean up when client disconnects — listen on the response socket,
    // not the request, because request 'close' fires immediately on GET
    // once the body is consumed (which is instant for GET requests).
    reply.raw.once('close', () => {
      cleanup();
      transport.close().catch(() => {});
    });
  }

  app.get('/agents/:profileId/sse', (request, reply) => handleSseConnect(request, reply));
  app.get('/agents/:profileId/sse/compact', (request, reply) =>
    handleSseConnect(request, reply, 'compact')
  );
  app.get('/agents/:profileId/sse/full', (request, reply) =>
    handleSseConnect(request, reply, 'full')
  );

  app.post('/agents/:profileId/messages', async (request: FastifyRequest, reply: FastifyReply) => {
    const { profileId } = request.params as { profileId: string };
    const { sessionId } = request.query as { sessionId?: string };

    if (!sessionId) {
      return reply.status(400).send({ error: 'sessionId query param required' });
    }

    const session = sessions.get(sessionId);
    if (!session) {
      return reply.status(404).send({ error: `Session not found: ${sessionId}` });
    }

    // Verify the session belongs to the profile in the URL
    if (session.profileId !== profileId) {
      return reply.status(403).send({ error: 'Session does not belong to this agent' });
    }

    // Check auth on message posts too
    const deps = opts.getDeps(profileId);
    if (!deps) {
      return reply.status(404).send({ error: `Unknown agent profile: ${profileId}` });
    }
    if (!checkAgentAuth(request, reply, deps)) return;

    limiter?.touch(sessionId);
    await session.transport.handlePostMessage(request.raw, reply.raw);
  });
}
