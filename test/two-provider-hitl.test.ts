import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { Tool } from '@modelcontextprotocol/client';
import { Server } from '@modelcontextprotocol/server';
import type { AgentConfig, SecurityConfig } from '../src/config/schema.js';
import { AuditLogger } from '../src/audit/logger.js';
import type { BackendAdapter } from '../src/backend/types.js';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import { HitlBatcher } from '../src/hitl/batcher.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { GrantStore } from '../src/hitl/grants.js';
import { TelegramHitlProvider } from '../src/hitl/providers/telegram.js';
import { wireBatcher } from '../src/hitl/runtime.js';
import type { ToolCall, ToolResult } from '../src/types.js';
import { ToolRegistry } from '../src/registry/registry.js';
import { connectAgentServer, createAgentServer } from '../src/transport/agent-server.js';

const AGENT_CONFIG: AgentConfig = {
  allow: ['mail/read_*', 'mail/send_*', 'calendar/read_*', 'calendar/update_*'],
  ask: ['mail/send_*', 'calendar/update_*'],
  deny: [],
  tool_overrides: {},
  exec: { allow: [], ask: [], deny: ['*'], env: {}, default_timeout_ms: 5000 },
  http: { domain_allowlist: [], max_response_bytes: 1048576, timeout_ms: 5000 },
  middleware: [],
};

const SECURITY_CONFIG: SecurityConfig = {
  blocked_hosts: ['localhost', '127.0.0.1', '::1', '*.local', '10.*', '192.168.*', '172.16.*'],
  allowed_local: [],
};

const PROVIDER_TOOLS: Record<string, Tool[]> = {
  mail: [
    { name: 'read_inbox', annotations: { readOnlyHint: true } },
    { name: 'send_email', annotations: { destructiveHint: true } },
    { name: 'delete_all', annotations: { destructiveHint: true } },
    { name: 'new_admin_action' },
  ].map((tool) => ({
    description: `Synthetic mail ${tool.name}`,
    inputSchema: { type: 'object', properties: {} },
    ...tool,
  })),
  calendar: [
    { name: 'read_events', annotations: { readOnlyHint: true } },
    { name: 'update_event', annotations: { destructiveHint: false } },
    { name: 'delete_event', annotations: { destructiveHint: true } },
    { name: 'new_admin_action' },
  ].map((tool) => ({
    description: `Synthetic calendar ${tool.name}`,
    inputSchema: { type: 'object', properties: {} },
    ...tool,
  })),
};

class SyntheticMcpAdapter implements BackendAdapter {
  readonly id: string;

  constructor(
    private provider: string,
    private client: Client
  ) {
    this.id = `mcp:${provider}`;
  }

  async listTools(): Promise<Tool[]> {
    const { tools } = await this.client.listTools();
    return tools.map((tool) => ({ ...tool, name: `${this.provider}/${tool.name}` }));
  }

  async call(toolCall: ToolCall): Promise<ToolResult> {
    const name = toolCall.tool.slice(this.provider.length + 1);
    try {
      const result = await this.client.callTool({ name, arguments: toolCall.args });
      return { success: true, data: result };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async stop(): Promise<void> {
    await this.client.close();
  }
}

interface SyntheticStack {
  testClient: Client;
  engine: HitlEngine;
  telegram: TelegramHitlProvider;
  registry: ToolRegistry;
  calls: string[];
  downstreamServers: Server[];
  agentServer: Server;
  adapters: SyntheticMcpAdapter[];
  teardown: () => Promise<void>;
}

interface SyntheticTelegramMessage {
  chat_id: string;
  text: string;
  reply_markup?: {
    inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
  };
}

async function buildStack(auditLogger: AuditLogger): Promise<SyntheticStack> {
  const downstreamServers: Server[] = [];
  const adapters: SyntheticMcpAdapter[] = [];
  const calls: string[] = [];

  for (const [provider, tools] of Object.entries(PROVIDER_TOOLS)) {
    const downstream = new Server(
      { name: `${provider}-synthetic-mcp`, version: '1.0.0' },
      { capabilities: { tools: {} } }
    );
    downstream.setRequestHandler('tools/list', async () => ({ tools }));
    downstream.setRequestHandler('tools/call', async (request) => {
      const name = request.params.name;
      calls.push(`${provider}/${name}`);
      return { content: [{ type: 'text', text: `${provider}:${name}` }] };
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: `${provider}-airlock-client`, version: '1.0.0' });
    await downstream.connect(serverTransport);
    await client.connect(clientTransport);
    downstreamServers.push(downstream);
    adapters.push(new SyntheticMcpAdapter(provider, client));
  }

  const agents = { agent: AGENT_CONFIG };
  const allowlist = new AllowlistEngine(agents);
  const registry = new ToolRegistry(adapters, allowlist, agents);
  await registry.refresh();

  let engine!: HitlEngine;
  const telegram = new TelegramHitlProvider(
    { bot_token: 'synthetic-test-token', chat_id: '12345' },
    {
      approve: vi.fn(),
      deny: vi.fn(),
      approveByCode: (code, options) => engine.approveByCode(code, options),
      denyByCode: (code, reason) => engine.denyByCode(code, reason),
      listGrants: (agentId) => engine.listGrants(agentId),
      revokeGrant: (id) => engine.revokeGrant(id),
    }
  );
  const grants = new GrantStore(auditLogger);
  grants.load();
  engine = new HitlEngine(auditLogger, telegram, 30_000, { grants });
  const batcher = new HitlBatcher(10);
  wireBatcher(batcher, engine, telegram);
  await telegram.init();

  const agentServer = createAgentServer({
    agentId: 'agent',
    agentConfig: AGENT_CONFIG,
    registry,
    allowlist,
    hitlEngine: engine,
    hitlBatcher: batcher,
    hitlProvider: telegram,
    auditLogger,
    securityConfig: SECURITY_CONFIG,
  });
  const [testTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await connectAgentServer(agentServer, serverTransport);
  const testClient = new Client({ name: 'two-provider-test', version: '1.0.0' });
  await testClient.connect(testTransport);

  return {
    testClient,
    engine,
    telegram,
    registry,
    calls,
    downstreamServers,
    agentServer,
    adapters,
    teardown: async () => {
      await telegram.stop();
      await testClient.close();
      await agentServer.close();
      await Promise.all(adapters.map((adapter) => adapter.stop()));
      await Promise.all(downstreamServers.map((server) => server.close()));
    },
  };
}

function sendTelegramUpdate(
  provider: TelegramHitlProvider,
  text: string,
  chatId = 12345,
  updateId = 1
): Promise<void> {
  // The provider unit tests cover Telegram polling. This integration injects its synthetic update
  // at the same chat authorization and command parser boundary, without any real Telegram call.
  const internal = provider as unknown as {
    handleUpdate(update: {
      update_id: number;
      message: { text: string; chat: { id: number } };
    }): Promise<void>;
  };
  return internal.handleUpdate({ update_id: updateId, message: { text, chat: { id: chatId } } });
}

function sendTelegramCallbackUpdate(
  provider: TelegramHitlProvider,
  data: string,
  chatId = 12345,
  updateId = 1,
  messageId = 1
): Promise<void> {
  const internal = provider as unknown as {
    handleUpdate(update: {
      update_id: number;
      callback_query: {
        id: string;
        data: string;
        message: { message_id: number; chat: { id: number } };
      };
    }): Promise<void>;
  };
  return internal.handleUpdate({
    update_id: updateId,
    callback_query: {
      id: `callback-${updateId}`,
      data,
      message: { message_id: messageId, chat: { id: chatId } },
    },
  });
}

function syntheticWriteArgs(id: string): Record<string, unknown> {
  return { id, _airlock: { reason: 'Synthetic two-provider approval test.' } };
}

async function waitForPending(engine: HitlEngine, tool: string) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const request = engine.getPending().find((pending) => pending.tool === tool);
    if (request) return request;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for pending approval: ${tool}`);
}

async function waitForMessages(
  sentMessages: Array<{ chat_id: string; text: string }>,
  count: number
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (sentMessages.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for Telegram notification ${count}`);
}

describe('synthetic two-provider MCP HITL', () => {
  it('enforces catalog, default-deny, provider-scoped Telegram grants, expiry, revocation and restart', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'airlock-two-provider-'));
    const auditLogger = new AuditLogger({
      db_path: join(workDir, 'audit.db'),
      retention_days: 90,
      redact_fields: [],
    });
    const sentMessages: SyntheticTelegramMessage[] = [];
    const callbackAnswers: Array<{ text?: string; show_alert?: boolean }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/sendMessage')) {
        sentMessages.push(JSON.parse(String(init?.body)) as SyntheticTelegramMessage);
      }
      if (String(input).endsWith('/answerCallbackQuery')) {
        callbackAnswers.push(
          JSON.parse(String(init?.body)) as { text?: string; show_alert?: boolean }
        );
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, result: [] }),
      } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);

    let stack: SyntheticStack | undefined;
    let restarted: SyntheticStack | undefined;
    try {
      stack = await buildStack(auditLogger);

      const completeCatalog = stack.registry
        .getAllTools()
        .map((tool) => tool.name)
        .sort();
      expect(completeCatalog).toEqual([
        'calendar/delete_event',
        'calendar/new_admin_action',
        'calendar/read_events',
        'calendar/update_event',
        'mail/delete_all',
        'mail/new_admin_action',
        'mail/read_inbox',
        'mail/send_email',
      ]);
      const visibleTools = (await stack.testClient.listTools()).tools
        .map((tool) => tool.name)
        .sort();
      expect(visibleTools).toEqual([
        'calendar_read_events',
        'calendar_update_event',
        'mail_read_inbox',
        'mail_send_email',
      ]);

      const mailRead = await stack.testClient.callTool({ name: 'mail/read_inbox', arguments: {} });
      const calendarRead = await stack.testClient.callTool({
        name: 'calendar/read_events',
        arguments: {},
      });
      expect(mailRead.content[0]).toMatchObject({ text: 'mail:read_inbox' });
      expect(calendarRead.content[0]).toMatchObject({ text: 'calendar:read_events' });
      expect(AGENT_CONFIG.ask).toContain('mail/send_*');
      expect(PROVIDER_TOOLS.mail[1].annotations).toMatchObject({ destructiveHint: true });
      await expect(
        stack.testClient.callTool({ name: 'mail/new_admin_action', arguments: {} })
      ).rejects.toThrow('Tool not available');
      await expect(
        stack.testClient.callTool({ name: 'calendar/delete_event', arguments: {} })
      ).rejects.toThrow('Tool not available');

      await stack.telegram.notify([
        {
          id: 'synthetic-call-a',
          code: 'CALL1111',
          agentId: 'agent',
          tool: 'mail/send_email',
          args: {},
          timeoutMs: 30_000,
          batchCode: 'BATCH111',
        },
        {
          id: 'synthetic-call-b',
          code: 'CALL2222',
          agentId: 'agent',
          tool: 'calendar/update_event',
          args: {},
          timeoutMs: 30_000,
          batchCode: 'BATCH111',
        },
      ]);
      expect(
        sentMessages[0].reply_markup?.inline_keyboard.flat().map((button) => button.callback_data)
      ).toEqual(expect.arrayContaining(['approve-all:BATCH111', 'deny-all:BATCH111']));

      await stack.telegram.notify([
        {
          id: 'synthetic-call',
          code: 'CALL1234',
          agentId: 'agent',
          tool: 'mail/send_email',
          args: {},
          timeoutMs: 30_000,
          batchCode: 'BATCH123',
        },
        {
          id: 'synthetic-plan',
          code: 'PLAN1234',
          agentId: 'agent',
          tool: 'calendar/update_event',
          args: {},
          timeoutMs: 30_000,
          kind: 'plan',
          batchCode: 'BATCH123',
        },
      ]);
      expect(sentMessages[1].reply_markup).toBeUndefined();
      await stack.telegram.notify([
        {
          id: 'synthetic-call-2',
          code: 'CALL5678',
          agentId: 'agent',
          tool: 'mail/send_email',
          args: {},
          timeoutMs: 30_000,
          escalated: true,
          batchCode: 'BATCH678',
        },
        {
          id: 'synthetic-call-3',
          code: 'CALL9012',
          agentId: 'agent',
          tool: 'mail/send_email',
          args: {},
          timeoutMs: 30_000,
          batchCode: 'BATCH678',
        },
      ]);
      expect(sentMessages[2].reply_markup).toBeUndefined();
      sentMessages.length = 0;

      const mailWrite = stack.testClient.callTool({
        name: 'mail/send_email',
        arguments: syntheticWriteArgs('synthetic'),
      });
      void mailWrite.catch(() => {});
      const mailRequest = await waitForPending(stack.engine, 'mail/send_email');
      await waitForMessages(sentMessages, 1);
      expect(sentMessages[0].chat_id).toBe('12345');
      expect(sentMessages[0].text).toContain('mail/send_email');
      expect(sentMessages[0].text).toContain(mailRequest.code);
      const mailButtonData = sentMessages[0].reply_markup?.inline_keyboard
        .flat()
        .map((button) => button.callback_data);
      expect(mailButtonData).toEqual(
        expect.arrayContaining([
          `approve:${mailRequest.code}`,
          `provider:${mailRequest.code}`,
          `deny:${mailRequest.code}`,
        ])
      );
      await sendTelegramCallbackUpdate(stack.telegram, `provider:${mailRequest.code}`, 777);
      expect(stack.engine.hasPending(mailRequest.id)).toBe(true);
      expect(callbackAnswers.at(-1)?.text).toBe('Nicht autorisiert.');
      await sendTelegramCallbackUpdate(stack.telegram, `provider:${mailRequest.code}`);
      expect(callbackAnswers.at(-1)?.text).toBe('Provider-Freigabe übermittelt (2 Min.).');
      await mailWrite;

      const mailGrant = stack.engine
        .listGrants('agent')
        .find((grant) => grant.scope.kind === 'provider' && grant.scope.provider === 'mail');
      expect(mailGrant).toBeDefined();
      const mailGrantExpiry = Date.parse(mailGrant!.expiresAt);
      expect(mailGrantExpiry).toBeGreaterThan(Date.now());
      expect(mailGrantExpiry).toBeLessThanOrEqual(Date.now() + 120_000);

      const mailCallCount = stack.calls.length;
      await stack.testClient.callTool({
        name: 'mail/send_email',
        arguments: syntheticWriteArgs('synthetic-2'),
      });
      expect(stack.engine.getPending()).toHaveLength(0);
      expect(stack.calls).toHaveLength(mailCallCount + 1);

      const calendarWrite = stack.testClient.callTool({
        name: 'calendar/update_event',
        arguments: syntheticWriteArgs('synthetic'),
      });
      void calendarWrite.catch(() => {});
      const calendarRequest = await waitForPending(stack.engine, 'calendar/update_event');
      await sendTelegramCallbackUpdate(
        stack.telegram,
        `provider:${calendarRequest.code}`,
        12345,
        2
      );
      expect(callbackAnswers.at(-1)?.text).toBe('Provider-Freigabe übermittelt (2 Min.).');
      await calendarWrite;
      const calendarGrant = stack.engine
        .listGrants('agent')
        .find((grant) => grant.scope.kind === 'provider' && grant.scope.provider === 'calendar');
      expect(calendarGrant).toBeDefined();

      await stack.teardown();
      stack = undefined;
      restarted = await buildStack(auditLogger);
      expect(
        restarted.engine
          .listGrants('agent')
          .map((grant) => grant.id)
          .sort()
      ).toEqual([mailGrant!.id, calendarGrant!.id].sort());
      await restarted.testClient.callTool({
        name: 'mail/send_email',
        arguments: syntheticWriteArgs('after-restart'),
      });
      await restarted.testClient.callTool({
        name: 'calendar/update_event',
        arguments: syntheticWriteArgs('after-restart'),
      });
      expect(restarted.engine.getPending()).toHaveLength(0);

      expect(restarted.engine.revokeGrant(mailGrant!.id)).toBe(true);
      const revokedCall = restarted.testClient.callTool({
        name: 'mail/send_email',
        arguments: syntheticWriteArgs('after-revoke'),
      });
      void revokedCall.catch(() => {});
      const revokedRequest = await waitForPending(restarted.engine, 'mail/send_email');
      await sendTelegramCallbackUpdate(restarted.telegram, `deny:${revokedRequest.code}`, 12345, 3);
      expect((await revokedCall).isError).toBe(true);
      expect(callbackAnswers.at(-1)?.text).toBe('Ablehnung übermittelt.');

      await sendTelegramCallbackUpdate(restarted.telegram, `deny:${revokedRequest.code}`, 12345, 4);
      expect(callbackAnswers.at(-1)).toMatchObject({
        text: 'Anfrage abgelaufen oder bereits erledigt.',
        show_alert: true,
      });

      expect(restarted.engine.revokeGrant(calendarGrant!.id)).toBe(true);
      const shortCalendarGrantCall = restarted.testClient.callTool({
        name: 'calendar/update_event',
        arguments: syntheticWriteArgs('short-grant'),
      });
      void shortCalendarGrantCall.catch(() => {});
      const shortCalendarGrantRequest = await waitForPending(
        restarted.engine,
        'calendar/update_event'
      );
      await sendTelegramUpdate(
        restarted.telegram,
        `approve ${shortCalendarGrantRequest.code} 5s provider`,
        12345,
        5
      );
      await shortCalendarGrantCall;
      const shortCalendarGrant = restarted.engine
        .listGrants('agent')
        .find((grant) => grant.scope.kind === 'provider' && grant.scope.provider === 'calendar');
      expect(shortCalendarGrant).toBeDefined();

      await new Promise((resolve) => setTimeout(resolve, 5100));
      const expiredCall = restarted.testClient.callTool({
        name: 'calendar/update_event',
        arguments: syntheticWriteArgs('after-expiry'),
      });
      void expiredCall.catch(() => {});
      const expiredRequest = await waitForPending(restarted.engine, 'calendar/update_event');
      expect(
        restarted.engine.listGrants('agent').some((grant) => grant.id === shortCalendarGrant!.id)
      ).toBe(false);
      await sendTelegramUpdate(
        restarted.telegram,
        `deny ${expiredRequest.code} synthetic test`,
        12345,
        6
      );
      expect((await expiredCall).isError).toBe(true);
    } finally {
      await stack?.teardown();
      await restarted?.teardown();
      vi.unstubAllGlobals();
      auditLogger.stop();
      rmSync(workDir, { recursive: true, force: true });
    }
  }, 15_000);
});
