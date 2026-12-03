import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createAgentServer, connectAgentServer } from '../src/transport/agent-server.js';
import { generateText } from 'ai';
import { describe, expect, it, vi } from 'vitest';
import { GatewayConfig } from '../src/config/schema.js';
import { ToolRegistry } from '../src/registry/registry.js';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { HitlBatcher } from '../src/hitl/batcher.js';
import { ApprovalPreviewReader } from '../src/hitl/preview.js';
import { buildMiddlewareChain } from '../src/middleware/chain-builder.js';
import { deliveredResult } from '../src/middleware/response.js';
import type { AuditLogger } from '../src/audit/logger.js';

vi.mock('ai', () => ({ generateText: vi.fn(async () => ({ text: 'approved summary' })) }));

const tool = 'mail/search';
const alias = 'mail/find';
const body = 'private message body';
async function setup(readOnlyHint = true) {
  const config = GatewayConfig.parse({
    agents: {
      reader: {
        ask: [tool, alias],
        tool_overrides: { [tool]: { review_result: true }, [alias]: { alias_of: tool } },
        middleware: [],
        approval_mode: 'async',
      },
    },
  });
  const agent = config.agents.reader;
  const allowlist = new AllowlistEngine(config.agents);
  const data = { content: [{ type: 'text', text: body }], structuredContent: { hits: [body] } };
  const call = vi.fn(async () => ({ success: true, data }));
  const registry = new ToolRegistry(
    [
      {
        id: 'mcp:mail',
        listTools: async () => [
          { name: tool, annotations: { readOnlyHint }, inputSchema: { type: 'object' } },
        ],
        call,
        stop: async () => {},
      },
    ],
    allowlist,
    config.agents
  );
  await registry.refresh();
  const log = vi.fn();
  const insertHitl = vi.fn();
  const auditLogger = { log, insertHitl, updateHitlStatus: vi.fn() } as unknown as AuditLogger;
  const provider = { notify: async () => {}, init: async () => {}, stop: async () => {} };
  const engine = new HitlEngine(auditLogger, provider, 2000);
  const batcher = new HitlBatcher(0);
  const preview = new ApprovalPreviewReader({
    getRequest: (id) => engine.getPreviewRequest(id),
    isPending: (id) => engine.hasPending(id),
    getRegistry: () => registry,
    getHooks: () => ({}),
    auditLogger,
  });
  const invoke = (signal?: AbortSignal, args: Record<string, unknown> = {}) =>
    buildMiddlewareChain(agent)(
      {
        callId: 'test-call',
        agentId: 'reader',
        agentConfig: agent,
        toolName: alias,
        args: { ...args, _airlock: { reason: 'Look up the requested messages' } },
        meta: {},
        signal,
        startedAt: Date.now(),
        deps: {
          registry,
          allowlist,
          hitlEngine: engine,
          hitlBatcher: batcher,
          auditLogger,
          securityConfig: config.security,
        },
      },
      () => {
        throw new Error('missing execute');
      }
    );
  const pending = async () => {
    await vi.waitFor(() => expect(engine.pendingCount()).toBe(1));
    return engine.getPending()[0];
  };
  const review = async (id: string) => {
    const result = await preview.readPending(id);
    if (result.status !== 'ready' || !result.reviewToken) throw new Error('Expected held preview');
    return { reviewToken: result.reviewToken };
  };
  return {
    review,
    agent,
    call,
    data,
    engine,
    invoke,
    pending,
    preview,
    log,
    insertHitl,
    allowlist,
    registry,
    batcher,
    auditLogger,
    provider,
  };
}

describe('read, then ask to share', () => {
  it('shares the reviewed snapshot once through an alias, even if the source changes', async () => {
    const h = await setup();
    const original = structuredClone(h.data);
    const response = h.invoke();
    const ticket = await h.pending();
    expect(ticket).toMatchObject({ kind: 'result', mode: 'sync' });
    expect(h.call).toHaveBeenCalledTimes(1);
    h.data.content[0].text = 'later change';
    for (let i = 0; i < 2; i++)
      expect(await h.preview.readPending(ticket.id)).toMatchObject({
        status: 'ready',
        text: JSON.stringify(original, null, 2),
        truncated: false,
      });
    expect(
      JSON.stringify([
        h.engine.buildNotification(ticket.id),
        ticket,
        h.insertHitl.mock.calls,
        h.log.mock.calls,
      ])
    ).not.toContain(body);
    h.engine.approve(ticket.id, await h.review(ticket.id));
    expect(deliveredResult(await response)).toEqual(original);
    expect(h.call).toHaveBeenCalledTimes(1);
    expect((await h.preview.readPending(ticket.id)).status).toBe('error');
  });

  it('binds share to one held preview even after another operator opens it', async () => {
    const h = await setup();
    const first = h.invoke();
    const ticket = await h.pending();
    expect(() => h.engine.approve(ticket.id)).toThrow(/approval details/);
    const firstPreview = await h.review(ticket.id);
    expect(() => h.engine.approveByCode(ticket.code)).toThrow(/approval details/);
    expect(
      JSON.stringify([
        h.engine.getPending(),
        h.engine.buildNotification(ticket.id),
        h.insertHitl.mock.calls,
        h.log.mock.calls,
      ])
    ).not.toContain(firstPreview.reviewToken);
    h.engine.deny(ticket.id);
    expect((await first).text).toContain('withheld');
    const second = h.invoke();
    const next = await h.pending();
    expect(() => h.engine.approveByCode(next.code, firstPreview)).toThrow(/approval details/);
    expect(h.engine.hasPending(next.id)).toBe(true);
    const ordinary = h.engine.create({ agentId: 'reader', tool: 'records/update', args: {} });
    const batch = h.engine.registerBatch([ordinary.id, next.id])!;
    expect(() => h.engine.approve(ordinary.id, firstPreview)).toThrow(/approval details/);
    expect(() => h.engine.approveByCode(batch.batchCode, firstPreview)).toThrow(/approval details/);
    expect(h.engine.hasPending(ordinary.id)).toBe(true);
    h.engine.deny(ordinary.id);
    h.engine.approveByCode(next.code, await h.review(next.id));
    expect(deliveredResult(await second)).toEqual(h.data);
  });

  it.each(['denied', 'timeout', 'disconnected', 'revoked'] as const)(
    'withholds every result channel on %s',
    async (outcome) => {
      const h = await setup();
      if (outcome === 'timeout') h.engine.setTimeoutMs(180);
      const controller = new AbortController();
      const response = h.invoke(controller.signal);
      const ticket = await h.pending();
      if (outcome === 'denied') h.engine.deny(ticket.id);
      if (outcome === 'disconnected') controller.abort();
      if (outcome === 'revoked') {
        h.allowlist.reload({});
        h.engine.approve(ticket.id, await h.review(ticket.id));
      }
      const held = await response;
      const messages = {
        denied: 'Ask the user',
        timeout: 'timed out',
        disconnected: 'cancelled',
        revoked: 'policy changed',
      };
      expect(held.text).toContain(messages[outcome]);
      expect(held.result).toMatchObject({ isError: true });
      expect(JSON.stringify(held)).not.toContain(body);
      expect(h.engine.pendingCount()).toBe(0);
      expect(h.call).toHaveBeenCalledTimes(1);
    }
  );

  it.each(['mail/*', 'airlock/search_tools'])(
    'rejects unsupported review target %s in the config',
    (name) => {
      expect(
        GatewayConfig.safeParse({
          agents: { reader: { tool_overrides: { [name]: { review_result: true } } } },
        }).success
      ).toBe(false);
    }
  );

  it('requires disclosure on an allowed read and blocks a denied read before fetching', async () => {
    const h = await setup();
    h.agent.allow = [alias];
    h.agent.ask = [];
    const response = h.invoke();
    const ticket = await h.pending();
    expect(ticket.kind).toBe('result');
    h.engine.deny(ticket.id);
    expect((await response).text).toContain('withheld');
    h.agent.deny = [alias];
    await expect(h.invoke()).rejects.toThrow('Tool not available');
    expect(h.call).toHaveBeenCalledOnce();
  });

  it('excludes result reviews from broad grants, individual grant creation, and bulk approval', async () => {
    const h = await setup();
    h.engine.createOperatorGrant({ agentId: 'reader', scope: { kind: 'tool', tool: alias } });
    const response = h.invoke();
    const ticket = await h.pending();
    expect(h.engine.approveMany([ticket.id], { includeEscalated: true }).skipped).toEqual([
      ticket.id,
    ]);
    const reviewed = await h.review(ticket.id);
    expect(() => h.engine.approve(ticket.id, { ...reviewed, grant: { scope: 'tool' } })).toThrow(
      /grant/
    );
    h.engine.createOperatorGrant({
      agentId: 'reader',
      scope: { kind: 'provider', provider: 'mail' },
    });
    expect(h.engine.hasPending(ticket.id)).toBe(true);
    h.engine.deny(ticket.id);
    expect((await response).text).toContain('withheld');
  });

  it('rejects a non-read before dispatch and leaves the normal ask flow intact without opt-in', async () => {
    const h = await setup(false);
    h.agent.tool_overrides[tool].tier = 'read';
    await expect(h.invoke()).rejects.toThrow(/read-only/);
    expect(h.call).not.toHaveBeenCalled();
    delete h.agent.tool_overrides[tool].review_result;
    expect((await h.invoke()).text).toContain('Nothing was executed');
    expect((await h.pending()).kind).toBe('call');
    expect(h.call).not.toHaveBeenCalled();
  });

  it.each(['full', 'compact'] as const)(
    'holds the %s MCP result until an individual decision',
    async (mode) => {
      const h = await setup();
      const server = createAgentServer({
        agentId: 'reader',
        agentConfig: h.agent,
        registry: h.registry,
        allowlist: h.allowlist,
        auditLogger: h.auditLogger,
        hitlProvider: h.provider,
        hitlEngine: h.engine,
        hitlBatcher: h.batcher,
        toolCatalogMode: mode,
      });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await connectAgentServer(server, serverTransport);
      const client = new Client({ name: 'review-test', version: '1' });
      try {
        await client.connect(clientTransport);
        const args = { _airlock: { reason: 'Review search hits' } };
        const response = client.callTool(
          mode === 'full'
            ? { name: 'mail_find', arguments: args }
            : { name: 'airlock_call_tool', arguments: { tool: 'mail_find', arguments: args } }
        );
        const ticket = await h.pending();
        expect(ticket.kind).toBe('result');
        if (mode === 'full') h.engine.approve(ticket.id, await h.review(ticket.id));
        else h.engine.deny(ticket.id);
        const result = await response;
        expect(JSON.stringify(result).includes(body)).toBe(mode === 'full');
        expect(h.call).toHaveBeenCalledOnce();
      } finally {
        await client.close();
        await server.close();
      }
    }
  );

  it('honors an independent input escalation before reading and still reviews the output', async () => {
    const h = await setup();
    h.agent.approval_mode = 'sync';
    h.agent.command_policy = { [alias]: { query: { ask: ['*'], allow: [], deny: [] } } };
    const response = h.invoke(undefined, { query: 'workshop' });
    const before = await h.pending();
    expect(before.kind).toBe('call');
    expect(h.call).not.toHaveBeenCalled();
    h.engine.approve(before.id);
    const after = await h.pending();
    expect(after.kind).toBe('result');
    expect(h.call).toHaveBeenCalledOnce();
    h.engine.deny(after.id);
    expect(JSON.stringify(await response)).not.toContain(body);
  });

  it('keeps provider exception text out of errors and audit logs', async () => {
    const h = await setup();
    h.call.mockRejectedValueOnce(new Error(body));
    await expect(h.invoke()).rejects.toThrow('Read failed before the result could be reviewed.');
    expect(JSON.stringify(h.log.mock.calls)).not.toContain(body);
    expect(h.engine.pendingCount()).toBe(0);
  });

  it('keeps the private body away from the output summarizer until share', async () => {
    const h = await setup();
    h.agent.middleware = [
      { name: 'output-summarizer', enabled: true, model: 'fixture', threshold_chars: 1 },
    ];
    const summarize = vi.mocked(generateText);
    summarize.mockClear();
    const denied = h.invoke();
    h.engine.deny((await h.pending()).id);
    await denied;
    expect(JSON.stringify(summarize.mock.calls)).not.toContain(body);
    const shared = h.invoke();
    const ticket = await h.pending();
    expect(JSON.stringify(summarize.mock.calls)).not.toContain(body);
    h.engine.approve(ticket.id, await h.review(ticket.id));
    await shared;
    expect(JSON.stringify(summarize.mock.calls)).toContain(body);
  });

  it('withholds media that the operator cannot inspect', async () => {
    const h = await setup();
    const media = { type: 'image', data: 'AA==', mimeType: 'image/png' };
    h.call.mockImplementationOnce(async () => ({
      success: true,
      data: { ...h.data, content: [{ ...media, text: '' }] },
    }));
    expect((await h.invoke()).text).toContain('media');
    expect(h.engine.pendingCount()).toBe(0);
  });

  it('withholds oversized results instead of offering a partial review', async () => {
    const h = await setup();
    h.data.content[0].text = body.repeat(20000);
    expect((await h.invoke()).text).toContain('complete result');
    expect(h.engine.pendingCount()).toBe(0);
  });
});
