import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { AuditLogger } from '../src/audit/logger.js';
import { mobileApiPlugin } from '../src/mobile/api.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { ActivityStream } from '../src/activity/stream.js';
import { ApprovalPreviewConfig, type AuditConfig } from '../src/config/schema.js';
import { ApprovalPreviewReader } from '../src/hitl/preview.js';
import type { ToolRegistry } from '../src/registry/registry.js';

function makeProvider() {
  return {
    init: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
}

describe('mobileApiPlugin', () => {
  let dir: string;
  let app: FastifyInstance;
  let auditLogger: AuditLogger;
  let engine: HitlEngine;
  let activityStream: ActivityStream;
  let approvalStream: { addClient: ReturnType<typeof vi.fn> };
  let configPath: string;
  let previewCall: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'airlock-mobile-test-'));
    configPath = join(dir, 'config.yaml');
    writeFileSync(configPath, 'agents:\n  dev:\n    ask: [exec/run]\n');
    const config: AuditConfig = {
      db_path: join(dir, 'audit.db'),
      retention_days: 90,
      redact_fields: ['token', 'secret'],
    };
    auditLogger = new AuditLogger(config);
    engine = new HitlEngine(auditLogger, makeProvider(), 300000);
    activityStream = new ActivityStream();
    approvalStream = {
      addClient: vi.fn((_request: FastifyRequest, reply: FastifyReply) => {
        reply.send({ stream: true });
      }),
    };
    app = Fastify({ logger: false });
    previewCall = vi
      .fn()
      .mockResolvedValue({ content: [{ type: 'text', text: 'Operator-only record' }] });
    const approvalPreviews = new ApprovalPreviewReader({
      getHooks: () => ({
        'records/update': ApprovalPreviewConfig.parse({
          tool: 'records/read',
          args_from: { id: 'record_id' },
        }),
      }),
      getRegistry: () =>
        ({
          call: previewCall,
          getAllTools: () => [{ name: 'records/read', annotations: { readOnlyHint: true } }],
          resolveToolName: (name: string) => name,
        }) as unknown as ToolRegistry,
      isPending: (id) => engine.hasPending(id),
      getRequest: (id) => engine.getPreviewRequest(id),
      auditLogger,
    });
    await app.register(mobileApiPlugin, {
      auditLogger,
      engine,
      activityStream,
      secret: 'admin-secret',
      authRequired: true,
      approvalStream,
      configPath,
      approvalPreviews,
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
    auditLogger.stop();
    rmSync(dir, { recursive: true });
  });

  it('only starts a risk challenge on an explicit first action and never remembers it', async () => {
    const ticket = engine.create({
      agentId: 'dev',
      tool: 'bank/pay',
      args: {},
      subject: {
        agentId: 'dev',
        tool: 'bank/pay',
        provider: 'bank',
        tier: 'write',
        fingerprint: 'example',
        escalated: true,
        risk: { level: 'high', delayMs: 0, confirm: true, reasons: ['Policy · high'] },
      },
    });
    const headers = { authorization: 'Bearer admin-secret' };
    const post = (part: string, payload: object) =>
      app.inject({
        method: 'POST',
        url: `/mobile/approvals/${ticket.id}/${part}`,
        headers,
        payload,
      });
    expect((await post('preview', {})).json()).not.toHaveProperty('reviewToken');
    expect((await post('decision', { decision: 'approved' })).statusCode).toBe(409);
    const { reviewToken } = (await post('preview', { confirm: true })).json();
    expect(reviewToken).toBeTruthy();
    expect(
      (await post('decision', { decision: 'approved', reviewToken, remember: 'always' })).statusCode
    ).toBe(400);
    expect((await post('decision', { decision: 'approved', reviewToken })).statusCode).toBe(200);
    expect(await ticket.result).toBe('approved');
  });

  it('requires the held preview token on a mobile share, even after fetching it', async () => {
    const ticket = engine.create({
      agentId: 'reader',
      tool: 'records/read',
      args: {},
      kind: 'result',
      reviewText: 'Synthetic result',
    });
    const headers = { authorization: 'Bearer admin-secret' };
    const url = `/mobile/approvals/${ticket.id}`;
    const share = (reviewToken?: string) =>
      app.inject({
        method: 'POST',
        url: url + '/decision',
        headers,
        payload: { decision: 'approved', reviewToken },
      });
    expect((await share()).statusCode).toBe(409);
    const preview = await app.inject({ method: 'POST', url: url + '/preview', headers });
    const { reviewToken } = preview.json<{ reviewToken: string }>();
    expect(reviewToken).toBeTruthy();
    expect((await share()).statusCode).toBe(409);
    expect((await share(reviewToken)).statusCode).toBe(200);
    expect(await ticket.result).toBe('approved');
  });

  it('shares pending previews across authenticated companion reads without publishing content', async () => {
    const registered = (
      await app.inject({
        method: 'POST',
        url: '/mobile/devices/register',
        headers: { authorization: 'Bearer admin-secret' },
        payload: { name: 'Test companion', platform: 'ios', pushToken: 'synthetic-apns-token' },
      })
    ).json<{ token: string }>();
    const ticket = engine.create({
      agentId: 'researcher',
      tool: 'records/update',
      args: { record_id: 'opaque-17' },
    });
    const url = `/mobile/approvals/${ticket.id}/preview`;
    expect((await app.inject({ method: 'POST', url })).statusCode).toBe(401);
    expect(previewCall).not.toHaveBeenCalled();
    const response = await app.inject({
      method: 'POST',
      url,
      headers: { authorization: `Bearer ${registered.token}` },
      payload: { tool: 'records/delete', args: { id: 'other' } },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ status: 'ready', text: 'Operator-only record' });
    expect(previewCall).toHaveBeenCalledWith(
      'records/read',
      { id: 'opaque-17' },
      'researcher',
      expect.any(Object)
    );
    expect(
      (
        await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer admin-secret' } })
      ).json()
    ).toEqual(response.json());
    expect(previewCall).toHaveBeenCalledOnce();
    const queue = await app.inject({
      method: 'GET',
      url: '/mobile/approvals',
      headers: { authorization: 'Bearer admin-secret' },
    });
    expect(queue.body).not.toContain('Operator-only record');
    expect(JSON.stringify(auditLogger.getHitlById(ticket.id))).not.toContain(
      'Operator-only record'
    );
    await app.inject({
      method: 'DELETE',
      url: '/mobile/device',
      headers: { authorization: `Bearer ${registered.token}` },
    });
    expect(
      (
        await app.inject({
          method: 'POST',
          url,
          headers: { authorization: `Bearer ${registered.token}` },
        })
      ).statusCode
    ).toBe(401);
    engine.approve(ticket.id);
    await expect(ticket.result).resolves.toBe('approved');
    expect(
      (await app.inject({ method: 'POST', url, headers: { authorization: 'Bearer admin-secret' } }))
        .statusCode
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: `/mobile/approvals/${ticket.code}/preview`,
          headers: { authorization: 'Bearer admin-secret' },
        })
      ).statusCode
    ).toBe(409);
  });

  it('discards a companion preview resolved while its lookup is in flight', async () => {
    const ticket = engine.create({
      agentId: 'researcher',
      tool: 'records/update',
      args: { record_id: 'opaque-17' },
    });
    let complete!: (value: unknown) => void;
    previewCall.mockImplementation(
      () =>
        new Promise((resolve) => {
          complete = resolve;
        })
    );
    const pending = app.inject({
      method: 'POST',
      url: `/mobile/approvals/${ticket.id}/preview`,
      headers: { authorization: 'Bearer admin-secret' },
    });
    await vi.waitFor(() => expect(previewCall).toHaveBeenCalledOnce());
    engine.deny(ticket.id);
    complete({ content: [{ type: 'text', text: 'Operator-only record' }] });
    const response = await pending;
    expect(response.statusCode).toBe(409);
    expect(response.body).not.toContain('Operator-only record');
    await expect(ticket.result).resolves.toBe('denied');
  });

  it('offers exact calls to companions and binds the decision to the pending arguments', async () => {
    const headers = { authorization: 'Bearer admin-secret' };
    const subject = {
      agentId: 'dev',
      tool: 'exec/run',
      provider: 'exec',
      tier: 'read' as const,
      escalated: false,
      fingerprint: 'original',
    };
    const ticket = engine.create({
      agentId: 'dev',
      tool: subject.tool,
      args: { cmd: 'pwd' },
      subject,
    });
    const pending = await app.inject({ method: 'GET', url: '/mobile/approvals', headers });
    const [option] = pending.json().approvals[0].grantOptions;
    expect(option).toEqual({ scope: 'call', label: 'Same tool and arguments' });
    const decision = await app.inject({
      method: 'POST',
      url: `/mobile/approvals/${ticket.id}/decision`,
      headers,
      payload: { decision: 'approved', grant: { scope: option.scope, duration_ms: 900_000 } },
    });
    expect(decision.statusCode).toBe(200);
    expect(engine.consumeGrant({ ...subject, fingerprint: 'different' })).toBeUndefined();
    expect(engine.consumeGrant(subject)?.scope.kind).toBe('call');
  });

  it('registers an iOS device and accepts approval decisions from its token', async () => {
    const register = await app.inject({
      method: 'POST',
      url: '/mobile/devices/register',
      headers: { authorization: 'Bearer admin-secret' },
      payload: {
        name: 'Charles iPhone',
        platform: 'ios',
        pushToken: 'apns-token',
      },
    });
    expect(register.statusCode).toBe(200);
    const registered = register.json<{ id: string; token: string }>();
    expect(registered.token).toMatch(/^airlock_mobile_/);

    const ticket = engine.create({
      agentId: 'codex',
      tool: 'exec/run',
      args: { cmd: 'git status' },
      context: {
        reason: 'Need to verify the working tree before pushing.',
        note: 'Read-only command.',
      },
    });

    const pending = await app.inject({
      method: 'GET',
      url: '/mobile/approvals',
      headers: { authorization: `Bearer ${registered.token}` },
    });
    expect(pending.statusCode).toBe(200);
    const pendingBody = pending.json<{
      approvals: Array<{ timeoutMs?: number; expiresAt?: string; reason?: string; note?: string }>;
    }>();
    expect(pendingBody.approvals).toHaveLength(1);
    expect(pendingBody.approvals[0].timeoutMs).toBe(300000);
    expect(pendingBody.approvals[0].expiresAt).toEqual(expect.any(String));
    expect(pendingBody.approvals[0].reason).toBe('Need to verify the working tree before pushing.');
    expect(pendingBody.approvals[0].note).toBe('Read-only command.');

    const codeDecision = await app.inject({
      method: 'POST',
      url: `/mobile/approvals/${ticket.code}/decision`,
      headers: { authorization: `Bearer ${registered.token}` },
      payload: { decision: 'approved' },
    });
    expect(codeDecision.statusCode).toBe(404);

    const decision = await app.inject({
      method: 'POST',
      url: `/mobile/approvals/${ticket.id}/decision`,
      headers: { authorization: `Bearer ${registered.token}` },
      payload: { decision: 'approved' },
    });
    expect(decision.statusCode).toBe(200);
    await expect(ticket.result).resolves.toBe('approved');
  });

  it('fails closed when the DB row is pending but the engine has no active request', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    auditLogger.insertHitl({
      id,
      code: 'ABCD1234',
      agent_id: 'codex',
      tool: 'exec/run',
      args: '{}',
      status: 'pending',
      created_at: new Date().toISOString(),
    });

    const decision = await app.inject({
      method: 'POST',
      url: `/mobile/approvals/${id}/decision`,
      headers: { authorization: 'Bearer admin-secret' },
      payload: { decision: 'approved' },
    });

    expect(decision.statusCode).toBe(409);
    expect(auditLogger.getHitlById(id)?.status).toBe('pending');
  });

  it.each(['approved', 'denied', 'cancelled', 'timeout'] as const)(
    'rejects every stale notification action after %s without changing decisions or permissions',
    async (resolution) => {
      vi.useFakeTimers();
      const ticket = engine.create({ agentId: 'dev', tool: 'exec/run', args: {} });
      if (resolution === 'approved') engine.approve(ticket.id);
      if (resolution === 'denied') engine.deny(ticket.id, 'Resolved elsewhere');
      if (resolution === 'cancelled') engine.cancel(ticket.id);
      if (resolution === 'timeout') vi.advanceTimersByTime(300000);
      await expect(ticket.result).resolves.toBe(resolution);
      vi.useRealTimers();

      const originalRow = auditLogger.getHitlById(ticket.id);
      const originalConfig = readFileSync(configPath, 'utf8');
      const approve = vi.spyOn(engine, 'approve');
      const deny = vi.spyOn(engine, 'deny');
      for (const payload of [
        { decision: 'approved' },
        { decision: 'denied' },
        { decision: 'approved', remember: 'always' },
        { decision: 'approved', remember: 'temporary', duration_ms: 3600000 },
      ]) {
        const response = await app.inject({
          method: 'POST',
          url: `/mobile/approvals/${ticket.id}/decision`,
          headers: { authorization: 'Bearer admin-secret' },
          payload,
        });
        expect(response.statusCode).toBe(409);
        expect(response.json()).toEqual({
          error: 'Approval already resolved',
          code: 'approval_resolved',
        });
      }
      expect(approve).not.toHaveBeenCalled();
      expect(deny).not.toHaveBeenCalled();
      expect(auditLogger.getHitlById(ticket.id)).toEqual(originalRow);
      expect(readFileSync(configPath, 'utf8')).toBe(originalConfig);
    }
  );

  it('rejects unauthenticated mobile requests', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/mobile/approvals',
    });
    expect(response.statusCode).toBe(401);
  });

  it('lets a mobile token revoke its own device', async () => {
    const register = await app.inject({
      method: 'POST',
      url: '/mobile/devices/register',
      headers: { authorization: 'Bearer admin-secret' },
      payload: {
        name: 'Charles iPhone',
        platform: 'ios',
        pushToken: 'apns-token',
      },
    });
    const registered = register.json<{ token: string }>();

    const revoke = await app.inject({
      method: 'DELETE',
      url: '/mobile/device',
      headers: { authorization: `Bearer ${registered.token}` },
    });
    expect(revoke.statusCode).toBe(200);

    const pending = await app.inject({
      method: 'GET',
      url: '/mobile/approvals',
      headers: { authorization: `Bearer ${registered.token}` },
    });
    expect(pending.statusCode).toBe(401);
  });

  it('returns recent Airlock activity to mobile clients', async () => {
    activityStream.emit({
      kind: 'notification',
      agentId: 'codex',
      title: 'Heads up',
      body: 'The agent needs your attention.',
    });

    const response = await app.inject({
      method: 'GET',
      url: '/mobile/activity',
      headers: { authorization: 'Bearer admin-secret' },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      events: [
        {
          kind: 'notification',
          agentId: 'codex',
          title: 'Heads up',
          body: 'The agent needs your attention.',
          severity: 'info',
        },
      ],
    });
  });

  it('authenticates the mobile approval stream with admin or device tokens', async () => {
    const unauthorized = await app.inject({
      method: 'GET',
      url: '/mobile/approvals/stream',
    });
    expect(unauthorized.statusCode).toBe(401);
    expect(approvalStream.addClient).not.toHaveBeenCalled();

    const adminStream = await app.inject({
      method: 'GET',
      url: '/mobile/approvals/stream',
      headers: { authorization: 'Bearer admin-secret' },
    });
    expect(adminStream.statusCode).toBe(200);
    expect(adminStream.json()).toEqual({ stream: true });
    expect(approvalStream.addClient).toHaveBeenCalledOnce();
    approvalStream.addClient.mockClear();

    const register = await app.inject({
      method: 'POST',
      url: '/mobile/devices/register',
      headers: { authorization: 'Bearer admin-secret' },
      payload: {
        name: 'Charles iPhone',
        platform: 'ios',
        pushToken: 'apns-token',
      },
    });
    const registered = register.json<{ token: string }>();

    const deviceStream = await app.inject({
      method: 'GET',
      url: '/mobile/approvals/stream',
      headers: { authorization: `Bearer ${registered.token}` },
    });
    expect(deviceStream.statusCode).toBe(200);
    expect(deviceStream.json()).toEqual({ stream: true });
    expect(approvalStream.addClient).toHaveBeenCalledOnce();
  });

  it('refuses to remember a plan, so approving one can never allow request_approval itself', async () => {
    const plan = engine.create({
      agentId: 'dev',
      tool: 'airlock/request_approval',
      args: { reason: 'x' },
      kind: 'plan',
      plan: [{ tool: 'exec/run', fingerprint: 'f', args: {} }],
    });
    for (const remember of ['always', 'temporary']) {
      const response = await app.inject({
        method: 'POST',
        url: `/mobile/approvals/${plan.id}/decision`,
        headers: { authorization: 'Bearer admin-secret' },
        payload: { decision: 'approved', remember },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(readFileSync(configPath, 'utf8')).not.toContain('request_approval');
    expect(engine.hasPending(plan.id)).toBe(true);
  });
});
