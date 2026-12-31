import type { FastifyInstance } from 'fastify';
import type { HitlEngine } from './engine.js';
import { approveWithGrant, parseGrantSpecInput, registerGrantRoutes } from './grant-api.js';
import { checkRequestSecurity, type RequestSecurityOptions } from '../security/request.js';

// eslint-disable-next-line @typescript-eslint/require-await
export async function hitlApiPlugin(
  app: FastifyInstance,
  opts: {
    engine: HitlEngine;
    secret?: string;
    authRequired?: boolean;
    allowedOrigins?: string[];
    getRequestSecurity?: () => RequestSecurityOptions;
  }
): Promise<void> {
  const { engine } = opts;

  app.addHook('preHandler', async (request, reply) => {
    if (!checkRequestSecurity(request, reply, opts)) {
      return;
    }
  });

  app.post('/hitl/confirm/:id', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return (
      engine.beginConfirmation((request.params as { id: string }).id) ??
      reply.code(409).send({ error: 'Confirmation unavailable' })
    );
  });
  app.post('/hitl/approve/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!engine.hasPending(id)) {
      reply.code(404);
      return { error: 'No pending approval found for id' };
    }
    const body = request.body as { grant?: unknown; reviewToken?: string } | undefined;
    const grant = parseGrantSpecInput(body?.grant);
    if (grant.error) {
      reply.code(400);
      return { error: grant.error };
    }
    return approveWithGrant(engine, id, grant.spec, reply, body?.reviewToken);
  });

  app.post('/hitl/deny/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    if (!engine.hasPending(id)) {
      reply.code(404);
      return { error: 'No pending approval found for id' };
    }
    const body = request.body as { reason?: string } | undefined;
    engine.deny(id, body?.reason);
    return reply.send({ ok: true });
  });

  app.get('/hitl/pending', async (_request, reply) => {
    return reply.send(engine.getPending());
  });

  registerGrantRoutes(app, engine, '/hitl');
}
