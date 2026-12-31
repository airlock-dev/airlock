import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { rememberAllow } from '../config/mutator.js';
import { childLogger } from '../util/logger.js';
import { VERSION } from '../version.js';
import type { ApprovalStreamHub } from './approval-stream.js';
import type { ApprovalApi, HitlNotification } from './providers/types.js';
import type { ApprovalPreviewReader } from './preview.js';
import { GrantSpecError, ResultReviewRequiredError } from './engine.js';
import { parseGrantSpecInput, rememberToGrantSpec, serializeGrant } from './grant-api.js';

const log = childLogger('hitl-dashboard');

let latestVersionCache: { version: string; fetchedAt: number } | null = null;
const CACHE_TTL_MS = 60 * 60 * 1000;

export class ApprovalDashboardRoutes {
  constructor(
    private approvalApi: ApprovalApi,
    private stream: ApprovalStreamHub,
    private previews?: ApprovalPreviewReader
  ) {}

  registerRoutes(app: FastifyInstance, configPath?: string): void {
    app.get('/events', (request, reply) => this.handleEvents(request, reply));
    app.post('/approve', async (request, reply) => this.handleApprove(request, reply, configPath));
    app.post('/deny', (request, reply) => this.handleDeny(request, reply));
    this.registerGrantRoutes(app);
    this.registerPreviewRoute(app);
    app.get('/version', () => ({ version: VERSION }));
    app.get('/version/latest', async (_request, reply) => this.handleLatestVersion(reply));
  }

  private registerGrantRoutes(app: FastifyInstance): void {
    app.get('/api/grants', (request) => {
      if (!this.approvalApi.listGrants) {
        return { grants: [], canRevoke: false };
      }
      const { agent } = request.query as { agent?: string };
      const agentFilter = typeof agent === 'string' && agent.trim() ? agent.trim() : undefined;
      return {
        grants: this.approvalApi.listGrants(agentFilter).map(serializeGrant),
        canRevoke: this.approvalApi.revokeGrant !== undefined,
      };
    });

    app.delete('/api/grants/:id', (request, reply) => {
      if (!this.approvalApi.revokeGrant) {
        reply.code(501);
        return { error: 'Grant revocation is not available' };
      }
      const { id } = request.params as { id: string };
      if (!this.approvalApi.revokeGrant(id)) {
        reply.code(404);
        return { error: 'No active grant found' };
      }
      log.info({ id }, 'Revoked grant via dashboard');
      return { ok: true };
    });
  }

  registerPreviewRoute(app: FastifyInstance): void {
    app.post('/approval-preview/:id', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const { id } = request.params as { id: string };
      const pending = this.stream.getPendingById(id);
      if (this.previews ? !this.previews.isPending(id) : !pending) {
        return reply.code(409).send({ error: 'Approval has resolved or is unavailable.' });
      }
      if ((request.body as { confirm?: boolean } | undefined)?.confirm === true)
        return (
          this.approvalApi.beginConfirmation?.(id) ??
          reply.code(409).send({ error: 'Confirmation unavailable' })
        );
      const preview = this.previews
        ? await this.previews.readPending(id)
        : { status: 'unavailable' };
      if (this.previews && !this.previews.isPending(id)) {
        return reply.code(409).send({ error: 'Approval has resolved.' });
      }
      return preview;
    });
  }

  private handleEvents(request: FastifyRequest, reply: FastifyReply): void {
    this.stream.addClient(request, reply);
  }

  private handleApprove(
    request: FastifyRequest,
    reply: FastifyReply,
    configPath?: string
  ): { ok: true } | { error: string } {
    const query = request.query as Record<string, unknown>;
    const code = typeof query.code === 'string' ? query.code : '';
    const unknown = this.checkCode(code);
    if (unknown) {
      reply.code(unknown.status);
      return { error: unknown.error };
    }

    const pendingRequest = this.stream.getPendingByCode(code);
    const remember = typeof query.remember === 'string' ? query.remember : undefined;
    // `grant_scope=call|tool|tier|provider|profile` (+ grant_tier, grant_profile, duration_ms, max_uses)
    // widens the approval into a grant. Legacy `remember=temporary` is a tool grant.
    const grant =
      typeof query.grant_scope === 'string'
        ? parseGrantSpecInput({
            scope: query.grant_scope,
            tier: query.grant_tier,
            profile: query.grant_profile,
            duration_ms: query.duration_ms,
            max_uses: query.max_uses,
          })
        : rememberToGrantSpec(remember, query.duration_ms);
    if (grant.error) {
      reply.code(400);
      return { error: grant.error };
    }
    const persistRemember = remember !== undefined && remember !== 'temporary';
    if (persistRemember) {
      const invalid = this.validateRemember(configPath, pendingRequest, remember);
      if (invalid) {
        reply.code(invalid.status);
        return { error: invalid.error };
      }
    }

    // Approve (validating any grant) before persisting an "always" rule, so a rejected grant never
    // leaves a permanent config change behind.
    try {
      const reviewToken = (request.body as { reviewToken?: string } | undefined)?.reviewToken;
      const options = grant.spec || reviewToken ? { grant: grant.spec, reviewToken } : undefined;
      this.approvalApi.approveByCode(code, options);
    } catch (err) {
      if (err instanceof ResultReviewRequiredError) {
        reply.code(409);
        return { error: err.message };
      }
      if (err instanceof GrantSpecError) {
        reply.code(400);
        return { error: err.message };
      }
      throw err;
    }
    log.info({ code, grant: grant.spec }, 'Approved via dashboard');

    if (persistRemember) {
      const result = this.rememberDecision(configPath, pendingRequest);
      if (result.error) {
        reply.code(result.status);
        return { error: result.error };
      }
    }
    return { ok: true };
  }

  private handleDeny(
    request: FastifyRequest,
    reply: FastifyReply
  ): { ok: true } | { error: string } {
    const query = request.query as Record<string, unknown>;
    const code = typeof query.code === 'string' ? query.code : '';
    const unknown = this.checkCode(code);
    if (unknown) {
      reply.code(unknown.status);
      return { error: unknown.error };
    }
    this.approvalApi.denyByCode(code, 'Denied via dashboard');
    log.info({ code }, 'Denied via dashboard');
    return { ok: true };
  }

  /** A decision needs a code the operator could have been shown: a pending request or batch. */
  private checkCode(code: string): { status: number; error: string } | undefined {
    if (!code) return { status: 400, error: 'code is required' };
    if (!this.stream.hasPendingCode(code)) {
      return { status: 404, error: 'No pending approval found for code' };
    }
    return undefined;
  }

  private async handleLatestVersion(
    reply: FastifyReply
  ): Promise<{ latest?: string; error?: string }> {
    const now = Date.now();
    if (latestVersionCache && now - latestVersionCache.fetchedAt < CACHE_TTL_MS) {
      return { latest: latestVersionCache.version };
    }

    try {
      const response = await fetch('https://registry.npmjs.org/airlock-bot/latest');
      const data = (await response.json()) as { version?: string };
      if (!data.version) throw new Error('Registry response did not include a version');
      latestVersionCache = { version: data.version, fetchedAt: now };
      return { latest: data.version };
    } catch (err) {
      log.warn({ err }, 'Failed to fetch latest version from npm');
      reply.code(502);
      return { error: 'Failed to fetch latest version' };
    }
  }

  private validateRemember(
    configPath: string | undefined,
    pendingRequest: HitlNotification | undefined,
    remember: string
  ): { status: number; error: string } | undefined {
    if (!configPath) return { status: 400, error: 'Config mutation is not available' };
    if (remember !== 'always') {
      return { status: 400, error: 'Invalid remember mode' };
    }
    if (!pendingRequest) return { status: 404, error: 'No pending request found for code' };
    if ((pendingRequest.kind ?? 'call') !== 'call' || pendingRequest.escalated) {
      return { status: 400, error: 'Only a routine tool call can be remembered' };
    }
    if (pendingRequest.tool.startsWith('event:')) {
      return {
        status: 400,
        error:
          'Event subscription approvals cannot be persisted as tool allow rules; add them under events.allow in airlock.yaml',
      };
    }
    return undefined;
  }

  /** Persist an "always allow" rule. Inputs were validated before the approval was made. */
  private rememberDecision(
    configPath: string | undefined,
    pendingRequest: HitlNotification | undefined
  ): { status: number; error?: string } {
    if (!configPath || !pendingRequest) {
      return { status: 400, error: 'Config mutation is not available' };
    }

    try {
      const result = rememberAllow({
        configPath,
        agentId: pendingRequest.agentId,
        tool: pendingRequest.tool,
        mode: 'always',
      });
      log.info(result, 'Updated config from approval decision');
      return { status: 200 };
    } catch (err) {
      log.error(
        { err, code: pendingRequest.code },
        'Failed to update config from approval decision'
      );
      return { status: 500, error: 'Failed to update config' };
    }
  }
}
