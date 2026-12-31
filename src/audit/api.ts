import type { FastifyInstance } from 'fastify';
import type { AuditQuery } from './db.js';
import type { AuditLogger } from './logger.js';
import { checkRequestSecurity, type RequestSecurityOptions } from '../security/request.js';

const MAX_REQUEST_IDS = 200;

/** `?before=<id>` (keyset paging) and `?request_id=<id>[,<id>…]` (rows of these calls). */
function parsePage(
  query: Record<string, unknown>
): Pick<AuditQuery, 'before' | 'requestIds'> | { error: string } {
  const out: Pick<AuditQuery, 'before' | 'requestIds'> = {};
  if (query.before !== undefined) {
    const before =
      typeof query.before === 'string' && /^\d+$/.test(query.before) ? +query.before : 0;
    if (before < 1 || !Number.isSafeInteger(before)) {
      return { error: 'before must be a positive integer' };
    }
    out.before = before;
  }
  if (query.request_id !== undefined) {
    const ids = typeof query.request_id === 'string' ? query.request_id.split(',') : [];
    if (ids.length === 0 || ids.length > MAX_REQUEST_IDS || ids.some((id) => id === '')) {
      return { error: `request_id must list 1 to ${MAX_REQUEST_IDS} ids` };
    }
    out.requestIds = ids;
  }
  return out;
}

// eslint-disable-next-line @typescript-eslint/require-await
export async function auditApiPlugin(
  app: FastifyInstance,
  opts: {
    auditLogger: AuditLogger;
    secret?: string;
    authRequired?: boolean;
    allowedOrigins?: string[];
    getRequestSecurity?: () => RequestSecurityOptions;
  }
): Promise<void> {
  const { auditLogger } = opts;

  app.addHook('preHandler', async (request, reply) => {
    if (!checkRequestSecurity(request, reply, opts)) {
      return;
    }
  });

  app.get('/audit', async (request, reply) => {
    const { agent, tool, since, limit } = request.query as Record<string, string>;
    const page = parsePage(request.query as Record<string, unknown>);
    if ('error' in page) return reply.code(400).send(page);
    const entries = auditLogger.query({
      agent,
      tool,
      since,
      limit: limit ? parseInt(limit, 10) : 100,
      ...page,
    });
    return reply.send(entries);
  });
}
