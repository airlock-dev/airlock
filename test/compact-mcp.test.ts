import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  Client,
  InMemoryTransport,
  SSEClientTransport,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';
import type { Tool } from '@modelcontextprotocol/client';
import Fastify from 'fastify';
import type { AddressInfo } from 'net';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { GatewayConfig, type AgentConfig } from '../src/config/schema.js';
import { applyProfiles } from '../src/config/profiles.js';
import { validateConfig } from '../src/config/loader.js';
import { lintConfig, whoCan } from '../src/introspect/cli.js';
import { AllowlistEngine } from '../src/allowlist/engine.js';
import { ToolRegistry } from '../src/registry/registry.js';
import { HitlEngine } from '../src/hitl/engine.js';
import { HitlBatcher } from '../src/hitl/batcher.js';
import { AuditLogger } from '../src/audit/logger.js';
import { resetRateLimiterState } from '../src/middleware/core/rate-limiter.js';
import {
  getActiveCanaryTokens,
  resetCanaryTokens,
} from '../src/middleware/post/canary-token-injector.js';
import {
  createAgentServer,
  connectAgentServer,
  type AgentServerDeps,
} from '../src/transport/agent-server.js';
import { httpServerPlugin } from '../src/transport/http-server.js';
import { sseServerPlugin } from '../src/transport/sse-server.js';
import { toolsApiPlugin } from '../src/tools/api.js';
import type { BackendAdapter } from '../src/backend/types.js';
import type { ToolCall, ToolResult } from '../src/types.js';

class StaticAdapter implements BackendAdapter {
  readonly id: string;
  readonly calls: ToolCall[] = [];

  constructor(
    private providerId: string,
    private tools: Tool[],
    private providerInstructions?: string
  ) {
    this.id = `mcp:${providerId}`;
  }

  listTools(): Promise<Tool[]> {
    return Promise.resolve(this.tools);
  }

  instructions(): string | undefined {
    return this.providerInstructions;
  }

  call(toolCall: ToolCall): Promise<ToolResult> {
    this.calls.push(toolCall);
    if (toolCall.tool === 'mail/view_dashboard') {
      return Promise.resolve({
        success: true,
        data: {
          content: [{ type: 'text', text: '{"summary":"dashboard"}' }],
          structuredContent: { rawSecretForView: 'VIEW-ONLY-STRUCTURED' },
          _meta: { upstreamOpaque: 'SHOULD-NOT-LEAK' },
        },
      });
    }
    return Promise.resolve({
      success: true,
      data: {
        provider: this.providerId,
        tool: toolCall.tool,
        args: toolCall.args,
      },
    });
  }

  stop(): Promise<void> {
    return Promise.resolve();
  }
}

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    extends: [],
    inherit_default: true,
    allow: [],
    remember_allow: [],
    ask: [],
    deny: [],
    tool_overrides: {},
    exec: { allow: [], ask: [], deny: ['*'], env: {}, default_timeout_ms: 5000 },
    http: { domain_allowlist: [], max_response_bytes: 1048576, timeout_ms: 5000 },
    sandbox: {
      enabled: false,
      presets: [],
      filesystem: { allow_write: ['.', '/tmp'], deny_read: [], deny_write: [] },
      network: { allowed_domains: [], denied_domains: [] },
      overrides: {},
    },
    expose_tools_api: false,
    ...overrides,
  };
}

function makeMockAuditLogger() {
  return {
    log: vi.fn(),
    insertHitl: vi.fn(),
    updateHitlStatus: vi.fn(),
    getPendingHitl: vi.fn().mockReturnValue([]),
    query: vi.fn(),
    recent: vi.fn(),
    startDailyCleanup: vi.fn(),
    stop: vi.fn(),
  } as unknown as AuditLogger;
}

function makeMockProvider() {
  return {
    init: vi.fn().mockResolvedValue(undefined),
    notify: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
  };
}

function makeSampleAdapters() {
  const github = new StaticAdapter(
    'github',
    [
      {
        name: 'github/get_me',
        description: 'Get the authenticated GitHub user profile.',
        inputSchema: { type: 'object', properties: {} },
        outputSchema: { type: 'object', properties: { login: { type: 'string' } } },
      },
      {
        name: 'github/create_pull_request',
        description: 'Open a new pull request in a repository.',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string' },
            title: { type: 'string' },
            head: { type: 'string' },
          },
          required: ['repo', 'title'],
          additionalProperties: false,
        },
      },
      {
        name: 'github/delete_repo',
        description: 'Permanently delete a GitHub repository.',
        inputSchema: {
          type: 'object',
          properties: { repo: { type: 'string' } },
          required: ['repo'],
        },
      },
    ],
    'Use owner/repo format for repository identifiers.'
  );

  const mail = new StaticAdapter('mail', [
    {
      name: 'mail/searchMessages',
      description: 'Search inbox messages by query string.',
      inputSchema: {
        type: 'object',
        properties: {
          mailboxId: { type: 'string' },
          query: { type: 'string' },
        },
      },
    },
    {
      name: 'mail/send_email',
      description: 'Send an outbound email message.',
      inputSchema: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          body: { type: 'string' },
          secretHeader: { type: 'string' },
        },
        required: ['to', 'body'],
      },
    },
    {
      name: 'mail/view_only_widget',
      description: 'Interactive view helper.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { resourceUri: 'ui://mail/widget', visibility: ['app'] } },
    },
    {
      name: 'mail/view_dashboard',
      description: 'Render inbox dashboard view.',
      inputSchema: { type: 'object', properties: {} },
      _meta: { ui: { resourceUri: 'ui://mail/dashboard' } },
    },
  ]);

  const notes = new StaticAdapter('notes', [
    {
      name: 'notes/read_note',
      description: 'Read a markdown note by path.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' } },
        required: ['path'],
      },
    },
    {
      name: 'notes/write_note',
      description: 'Create or update a markdown note.',
      inputSchema: {
        type: 'object',
        properties: { path: { type: 'string' }, content: { type: 'string' } },
        required: ['path', 'content'],
      },
    },
  ]);

  return { github, mail, notes };
}

function parseTextContent(result: { content: Array<{ type: string; text?: string }> }): unknown {
  const first = result.content[0];
  expect(first?.type).toBe('text');
  const text = first.text ?? '';
  // When the default untrusted-envelope middleware is enabled, strip the randomized XML envelope
  // to inspect the JSON payload returned by our test adapter.
  const unwrapped = text
    .replace(/^<untrusted-output-[a-f0-9]+[^>]*>\n/s, '')
    .replace(/\n<\/untrusted-output-[a-f0-9]+>$/s, '');
  return JSON.parse(unwrapped);
}

async function buildConnectedInMemory(
  deps: AgentServerDeps,
  clientCapabilities?: Record<string, unknown>
): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createAgentServer(deps);
  await connectAgentServer(server, serverTransport);
  const client = new Client(
    { name: 'compact-test-client', version: '0.0.1' },
    clientCapabilities ? { capabilities: clientCapabilities } : undefined
  );
  await client.connect(clientTransport);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

// ─── Config & Profile Inheritance ────────────────────────────────────────────

describe('tool_catalog config and profile inheritance', () => {
  it('inherits mode and unions pin patterns across profile chains', () => {
    const raw = GatewayConfig.parse({
      providers: {
        github: { type: 'stdio', command: 'echo' },
        notes: { type: 'stdio', command: 'echo' },
      },
      profiles: {
        compact_base: {
          allow: ['github/get_me'],
          tool_catalog: {
            mode: 'compact',
            pin: ['github/get_me'],
          },
        },
        notes_reader: {
          extends: ['compact_base'],
          allow: ['notes/*'],
          tool_catalog: {
            pin: ['notes/read_note', 'github/get_me'],
          },
        },
      },
      agents: {
        inherited: {
          extends: ['notes_reader'],
          tool_catalog: {
            pin: ['notes/write_note'],
          },
        },
        opted_out: {
          extends: ['notes_reader'],
          tool_catalog: {
            mode: 'full',
          },
        },
      },
    });

    applyProfiles(raw);

    expect(raw.agents.inherited.tool_catalog).toEqual({
      mode: 'compact',
      pin: ['github/get_me', 'notes/read_note', 'notes/write_note'],
    });
    expect(raw.agents.opted_out.tool_catalog).toEqual({
      mode: 'full',
      pin: ['github/get_me', 'notes/read_note'],
    });
  });

  it('rejects unknown tool_catalog modes and unknown keys', () => {
    expect(() =>
      GatewayConfig.parse({
        agents: {
          a: {
            tool_catalog: { mode: 'turbo' },
          },
        },
      })
    ).toThrow();

    expect(() =>
      GatewayConfig.parse({
        agents: {
          a: {
            tool_catalog: { mode: 'compact', unknown_key: true },
          },
        },
      })
    ).toThrow();
  });

  it('validates explicit compact meta-tool deny/allow without providers.airlock and rejects ask', () => {
    const cfg = GatewayConfig.parse({
      providers: {
        github: { type: 'stdio', command: 'echo' },
      },
      agents: {
        search_only: {
          allow: ['github/*', 'airlock/search_tools'],
          deny: ['airlock/call_tool'],
          tool_catalog: { mode: 'compact' },
        },
        bad_ask: {
          allow: ['github/*'],
          ask: ['airlock/call_tool'],
        },
      },
    });
    applyProfiles(cfg);

    const diagnostics = validateConfig(cfg);
    expect(diagnostics.filter((d) => d.agent === 'search_only' && d.level === 'error')).toEqual([]);
    expect(
      diagnostics.some(
        (d) =>
          d.agent === 'bad_ask' && d.level === 'error' && d.message.includes('airlock/call_tool')
      )
    ).toBe(true);

    // Explicit deny of airlock/call_tool must not produce a false dead-deny lint finding.
    const lintFindings = lintConfig(cfg, cfg);
    expect(lintFindings.filter((f) => f.agent === 'search_only' && f.rule === 'dead-deny')).toEqual(
      []
    );
  });
});

// ─── AgentServer Compact Catalog Behavior ────────────────────────────────────

describe('AgentServer compact MCP mode', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  async function buildFixture(
    agentOverrides: Partial<AgentConfig> = {},
    serverOverrides: Partial<AgentServerDeps> = {}
  ) {
    const adapters = makeSampleAdapters();
    const agentConfig = makeAgentConfig({
      allow: ['github/*', 'mail/searchMessages', 'mail/view_only_widget', 'notes/*'],
      ask: ['mail/send_email'],
      deny: ['github/delete_repo'],
      tool_overrides: {
        'notes/safe_read': {
          alias_of: 'notes/read_note',
          description: 'Safe aliased note reader.',
        },
      },
      arg_policy: {
        'notes/read_note': {
          path: [{ glob_allow: ['public/*'] }],
        },
      },
      ...agentOverrides,
    });
    const agents = { atlas: agentConfig };
    const allowlist = new AllowlistEngine(agents);
    const registry = new ToolRegistry(
      [adapters.github, adapters.mail, adapters.notes],
      allowlist,
      agents
    );
    await registry.refresh();

    const auditLogger = makeMockAuditLogger();
    const hitlProvider = makeMockProvider();
    const hitlEngine = new HitlEngine(auditLogger, hitlProvider as never, 10_000);
    const hitlBatcher = new HitlBatcher(50);

    const deps: AgentServerDeps = {
      agentId: 'atlas',
      agentConfig,
      registry,
      allowlist,
      hitlEngine,
      hitlBatcher,
      hitlProvider,
      auditLogger,
      ...serverOverrides,
    };

    return { adapters, agentConfig, allowlist, registry, auditLogger, hitlEngine, deps };
  }

  it('keeps full mode completely unchanged and rejects compact meta-tools in full mode', async () => {
    const { deps } = await buildFixture();
    const { client, close } = await buildConnectedInMemory(deps);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map((t) => t.name);
      expect(names).toContain('github_get_me');
      expect(names).toContain('mail_send_email');
      expect(names).not.toContain('github_delete_repo');
      expect(names).not.toContain('airlock_search_tools');
      expect(names).not.toContain('airlock_call_tool');

      await expect(
        client.callTool({ name: 'airlock_search_tools', arguments: { query: 'github' } })
      ).rejects.toThrow(/Tool not available/);
      await expect(
        client.callTool({
          name: 'airlock_call_tool',
          arguments: { tool: 'github_get_me', arguments: {} },
        })
      ).rejects.toThrow(/Tool not available/);
    } finally {
      await close();
    }
  });

  it('advertises only pinned tools + compact meta-tools, strips outputSchema, and includes provider counts in instructions', async () => {
    const { deps } = await buildFixture({
      tool_catalog: {
        mode: 'compact',
        pin: ['github/get_me', 'github/delete_repo', 'notes_read_note'],
      },
    });

    const { client, close } = await buildConnectedInMemory(deps);
    try {
      const instructions = client.getInstructions();
      expect(instructions).toBeDefined();
      expect(instructions).toContain('compact tool catalog mode');
      expect(instructions).toContain('airlock_search_tools');
      expect(instructions).toContain('airlock_call_tool');
      expect(instructions).toContain('github (2)');
      // mail/view_only_widget (visibility: ["app"]) is excluded from model instructions counts!
      expect(instructions).toContain('mail (2)');
      // notes has read_note, write_note, and the aliased safe_read tool.
      expect(instructions).toContain('notes (3)');
      // Preserves upstream provider instructions too.
      expect(instructions).toContain('Use owner/repo format');

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([
        'github_get_me',
        'notes_read_note',
        'airlock_search_tools',
        'airlock_call_tool',
      ]);
      // Denied tools are never exposed even if named in pin.
      expect(listed.tools.map((t) => t.name)).not.toContain('github_delete_repo');
      // outputSchema stays stripped just like full mode.
      expect(listed.tools.find((t) => t.name === 'github_get_me')?.outputSchema).toBeUndefined();
    } finally {
      await close();
    }
  });

  it('emits compact instructions even when no provider has custom instructions', async () => {
    const { deps, registry } = await buildFixture({
      allow: ['notes/*'],
      ask: [],
      deny: [],
      tool_catalog: { mode: 'compact', pin: [] },
    });
    expect(registry.getInstructionsFor('atlas')).toBeUndefined();

    const { client, close } = await buildConnectedInMemory(deps);
    try {
      const instructions = client.getInstructions();
      expect(instructions).toContain('Airlock compact tool catalog mode is active');
      expect(instructions).toContain('notes (3)');

      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual([
        'airlock_search_tools',
        'airlock_call_tool',
      ]);
    } finally {
      await close();
    }
  });

  it('searches visible tools with ranking, provider filtering, include_schema toggle, and deny/app-only exclusion', async () => {
    const { deps } = await buildFixture({
      tool_catalog: { mode: 'compact', pin: [] },
    });

    // Empty capabilities => host does not advertise MCP Apps UI support => app-only tools hidden.
    const { client, close } = await buildConnectedInMemory(deps, {});
    try {
      // Keyword + camelCase + parameter-name search (wrapped in untrusted-envelope by default!)
      const rawPrSearch = (await client.callTool({
        name: 'airlock_search_tools',
        arguments: { query: 'pull request' },
      })) as { content: Array<{ type: string; text?: string }> };
      expect(rawPrSearch.content[0]?.text).toMatch(
        /^<untrusted-output-[a-f0-9]+ tool="airlock\/search_tools"/
      );
      const prSearch = parseTextContent(rawPrSearch) as {
        totalMatches: number;
        tools: Array<{ name: string; inputSchema?: unknown }>;
      };
      expect(prSearch.tools[0]?.name).toBe('github/create_pull_request');
      expect(prSearch.tools[0]?.inputSchema).toBeDefined();

      // Parameter-name matching (mailboxId)
      const paramSearch = parseTextContent(
        (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { query: 'mailboxId' },
        })) as never
      ) as { tools: Array<{ name: string }> };
      expect(paramSearch.tools[0]?.name).toBe('mail/searchMessages');

      // Provider filter + include_schema: false + ask decision visibility
      const mailOverview = parseTextContent(
        (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { provider: 'mail', include_schema: false },
        })) as never
      ) as {
        totalMatches: number;
        tools: Array<{ name: string; decision: string; inputSchema?: unknown }>;
      };
      // mail/view_only_widget is unconditionally hidden from compact search!
      expect(mailOverview.tools.map((t) => t.name)).toEqual([
        'mail/searchMessages',
        'mail/send_email',
      ]);
      expect(mailOverview.tools.find((t) => t.name === 'mail/send_email')?.decision).toBe('ask');
      expect(mailOverview.tools.every((t) => t.inputSchema === undefined)).toBe(true);

      // Denied tool never appears in search (even when a partial token like "repo" hits another tool)
      const deniedSearch = parseTextContent(
        (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { query: 'delete_repo' },
        })) as never
      ) as {
        totalMatches: number;
        tools: Array<{ name: string }>;
      };
      expect(deniedSearch.tools.map((t) => t.name)).not.toContain('github/delete_repo');

      // Zero-match search returns availableProviders (excluding hidden app-only tools)
      const emptySearch = parseTextContent(
        (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { query: 'zzz_nonexistent_capability' },
        })) as never
      ) as {
        totalMatches: number;
        tools: unknown[];
        availableProviders?: Array<{ id: string; toolCount: number }>;
      };
      expect(emptySearch.totalMatches).toBe(0);
      expect(emptySearch.tools).toEqual([]);
      expect(emptySearch.availableProviders).toEqual([
        { id: 'github', toolCount: 2 },
        { id: 'mail', toolCount: 2 },
        { id: 'notes', toolCount: 3 },
      ]);

      // Limit & truncation
      const limited = parseTextContent(
        (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { limit: 2, include_schema: false },
        })) as never
      ) as { totalMatches: number; returned: number; truncated: boolean };
      expect(limited.totalMatches).toBe(7);
      expect(limited.returned).toBe(2);
      expect(limited.truncated).toBe(true);

      // Validation errors
      await expect(
        client.callTool({ name: 'airlock_search_tools', arguments: { limit: 0 } })
      ).rejects.toThrow(/limit/);
      await expect(
        client.callTool({ name: 'airlock_search_tools', arguments: { bogus: true } })
      ).rejects.toThrow(/Unknown parameter/);
    } finally {
      await close();
    }
  });

  it('enforces the full middleware pipeline, HITL approvals, arg_policy, aliases, and audit redaction via airlock_call_tool', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'airlock-compact-audit-'));
    tempDirs.push(tempDir);
    const realAuditLogger = new AuditLogger({
      db_path: join(tempDir, 'audit.db'),
      retention_days: 90,
      redact_fields: ['password'],
      redact_tool_fields: {
        'mail/send_email': ['secretHeader'],
      },
    });

    try {
      const { adapters, hitlEngine, deps } = await buildFixture(
        {
          allow: ['github/*', 'mail/searchMessages', 'mail/view_only_widget', 'notes/*'],
          ask: ['mail/send_email'],
          deny: ['github/delete_repo'],
          tool_catalog: { mode: 'compact', pin: [] },
        },
        { auditLogger: realAuditLogger }
      );
      // Rebuild hitlEngine with realAuditLogger so HITL rows land in the same DB
      const hitlProvider = makeMockProvider();
      const realHitlEngine = new HitlEngine(realAuditLogger, hitlProvider as never, 10_000);
      deps.hitlEngine = realHitlEngine;
      void hitlEngine;

      const { client, close } = await buildConnectedInMemory(deps, {});
      try {
        // 1. Allowed tool via sanitized name (also verify untrusted-envelope post-middleware ran!)
        const rawRes1 = (await client.callTool({
          name: 'airlock_call_tool',
          arguments: {
            tool: 'github_create_pull_request',
            arguments: { repo: 'airlock-dev/airlock', title: 'Compact mode' },
          },
        })) as { content: Array<{ type: string; text?: string }> };
        expect(rawRes1.content[0]?.text).toMatch(
          /^<untrusted-output-[a-f0-9]+ tool="github\/create_pull_request"/
        );
        const res1 = parseTextContent(rawRes1) as {
          tool: string;
          args: Record<string, unknown>;
        };
        expect(res1.tool).toBe('github/create_pull_request');
        expect(res1.args).toEqual({ repo: 'airlock-dev/airlock', title: 'Compact mode' });

        // 2. Direct call to non-pinned allowed tool also works
        const direct = parseTextContent(
          (await client.callTool({
            name: 'github_get_me',
            arguments: {},
          })) as never
        ) as { tool: string };
        expect(direct.tool).toBe('github/get_me');

        // 3. Tool alias via airlock_call_tool
        const aliasRes = parseTextContent(
          (await client.callTool({
            name: 'airlock_call_tool',
            arguments: {
              tool: 'notes/safe_read',
              arguments: { path: 'public/readme.md' },
            },
          })) as never
        ) as { tool: string };
        expect(aliasRes.tool).toBe('notes/read_note');

        // 4. Denied tool blocked
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'github_delete_repo', arguments: { repo: 'airlock-dev/airlock' } },
          })
        ).rejects.toThrow(/Tool not available/);
        expect(adapters.github.calls.some((c) => c.tool === 'github/delete_repo')).toBe(false);

        // 5. Argument policy enforced (returns isError tool result with retry guidance; never hits adapter)
        const argPolicyRes = (await client.callTool({
          name: 'airlock_call_tool',
          arguments: { tool: 'notes_read_note', arguments: { path: 'private/secrets.md' } },
        })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
        expect(argPolicyRes.isError).toBe(true);
        expect(argPolicyRes.content[0]?.text).toContain('not permitted for notes/read_note');
        expect(
          adapters.notes.calls.some(
            (c) => c.tool === 'notes/read_note' && c.args.path === 'private/secrets.md'
          )
        ).toBe(false);

        // 6. Schema validator enforced
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'github_create_pull_request', arguments: { repo: 'only-repo' } },
          })
        ).rejects.toThrow(/Invalid arguments/);

        // 7. App-only tool blocked for non-UI host
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'mail_view_only_widget', arguments: {} },
          })
        ).rejects.toThrow(/Tool not available/);

        // 8. Recursive call rejected
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'airlock_call_tool', arguments: { tool: 'github_get_me' } },
          })
        ).rejects.toThrow(/recursively/);
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'airlock_search_tools', arguments: {} },
          })
        ).rejects.toThrow(/directly/);

        // 9. Ask-gated tool requires _airlock.reason, triggers HITL approval under the real tool
        // name, and applies audit.redact_tool_fields for the real tool!
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: {
              tool: 'mail_send_email',
              arguments: { to: 'ops@example.com', body: 'hi' },
            },
          })
        ).rejects.toThrow(/_airlock\.reason/);

        const pendingCall = client.callTool({
          name: 'airlock_call_tool',
          arguments: {
            tool: 'mail_send_email',
            arguments: {
              to: 'ops@example.com',
              body: 'hello from compact mode',
              secretHeader: 'TOP-SECRET-VALUE',
              _airlock: { reason: 'Send test message' },
            },
          },
        });

        // Wait briefly for ticket creation, verify it's under the real target tool, then approve.
        await vi.waitFor(() => {
          expect(realHitlEngine.getPending()).toHaveLength(1);
        });
        const pending = realHitlEngine.getPending()[0];
        expect(pending.tool).toBe('mail/send_email');
        realHitlEngine.approve(pending.id);

        const approvedRes = parseTextContent((await pendingCall) as never) as { tool: string };
        expect(approvedRes.tool).toBe('mail/send_email');

        // Verify audit trail logged under the real target tool name with secretHeader redacted!
        const mailAuditRows = realAuditLogger.query({ tool: 'mail/send_email' });
        const rowsWithSecretHeader = mailAuditRows.filter((row) =>
          row.args?.includes('secretHeader')
        );
        expect(rowsWithSecretHeader.length).toBeGreaterThanOrEqual(2);
        for (const row of rowsWithSecretHeader) {
          expect(row.args).not.toContain('TOP-SECRET-VALUE');
          expect(row.args).toContain('[REDACTED]');
        }
        // Valid dispatches log under the real target tool; only the 2 rejected recursive calls
        // (`error`) and the 2 denied/unlisted calls (`github_delete_repo` and app-only
        // `mail_view_only_widget`) log under `airlock/call_tool` without nested target arguments.
        const wrapperRows = realAuditLogger.query({ tool: 'airlock/call_tool' });
        expect(wrapperRows).toHaveLength(4);
        expect(wrapperRows.filter((row) => row.result === 'error')).toHaveLength(2);
        expect(wrapperRows.filter((row) => row.result === 'denied')).toHaveLength(2);
        expect(wrapperRows.every((row) => !row.args?.includes('TOP-SECRET-VALUE'))).toBe(true);
      } finally {
        await close();
      }
    } finally {
      realAuditLogger.stop();
    }
  });

  it('honors explicit deny on airlock/call_tool without leaking nested target args to audit', async () => {
    const { deps, auditLogger } = await buildFixture({
      deny: ['github/delete_repo', 'airlock/call_tool'],
      tool_catalog: { mode: 'compact', pin: ['github/get_me'] },
    });

    const { client, close } = await buildConnectedInMemory(deps);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((t) => t.name)).toEqual(['github_get_me', 'airlock_search_tools']);

      await expect(
        client.callTool({
          name: 'airlock_call_tool',
          arguments: {
            tool: 'mail_send_email',
            arguments: { secretHeader: 'NEVER-LOG-THIS' },
          },
        })
      ).rejects.toThrow(/Tool not available: airlock\/call_tool/);

      const logMock = auditLogger.log as unknown as ReturnType<typeof vi.fn>;
      const deniedEntries = logMock.mock.calls
        .map((c) => c[0] as { tool: string; args?: string; result: string })
        .filter((e) => e.tool === 'airlock/call_tool' && e.result === 'denied');
      expect(deniedEntries).toHaveLength(1);
      expect(deniedEntries[0].args).not.toContain('NEVER-LOG-THIS');
      expect(deniedEntries[0].args).toContain('mail_send_email');
    } finally {
      await close();
    }
  });

  it('keeps MCP Apps visibility:["app"] isolated and strips forView raw data even for UI-capable hosts', async () => {
    const { deps } = await buildFixture({
      allow: ['mail/searchMessages', 'mail/view_only_widget', 'mail/view_dashboard'],
      ask: [],
      deny: [],
      tool_catalog: { mode: 'compact', pin: [] },
    });

    // Host explicitly advertises MCP Apps UI support (`uiSupport === true`).
    const { client, close } = await buildConnectedInMemory(deps, {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
    });
    try {
      // Instructions must exclude visibility:["app"] tools from provider counts.
      const instructions = client.getInstructions();
      expect(instructions).toContain('mail (2)');

      // airlock_search_tools must never return visibility:["app"] tools even on UI hosts.
      const search = parseTextContent(
        (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { provider: 'mail' },
        })) as never
      ) as { tools: Array<{ name: string }> };
      expect(search.tools.map((t) => t.name)).toEqual([
        'mail/searchMessages',
        'mail/view_dashboard',
      ]);

      // airlock_call_tool must block visibility:["app"] tools even on UI hosts.
      await expect(
        client.callTool({
          name: 'airlock_call_tool',
          arguments: { tool: 'mail_view_only_widget', arguments: {} },
        })
      ).rejects.toThrow(/Tool not available/);

      // airlock_call_tool invoking a tool with a ui:// view must NOT leak raw structuredContent
      // or upstream _meta because no view renders on airlock_call_tool.
      const viewViaCallTool = (await client.callTool({
        name: 'airlock_call_tool',
        arguments: { tool: 'mail_view_dashboard', arguments: {} },
      })) as {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: unknown;
        _meta?: unknown;
      };
      expect(viewViaCallTool.structuredContent).toBeUndefined();
      expect(viewViaCallTool._meta).toBeUndefined();
    } finally {
      await close();
    }

    // Even with `middleware: []` (no text rewrite), wrapped view calls still strip structuredContent & _meta.
    const { deps: bareDeps } = await buildFixture({
      allow: ['mail/view_dashboard'],
      ask: [],
      deny: [],
      middleware: [],
      tool_catalog: { mode: 'compact', pin: [] },
    });
    const { client: bareClient, close: closeBare } = await buildConnectedInMemory(bareDeps, {
      extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } },
    });
    try {
      const bareViewRes = (await bareClient.callTool({
        name: 'airlock_call_tool',
        arguments: { tool: 'mail/view_dashboard', arguments: {} },
      })) as {
        content: Array<{ type: string; text?: string }>;
        structuredContent?: unknown;
        _meta?: unknown;
      };
      expect(bareViewRes.structuredContent).toBeUndefined();
      expect(bareViewRes._meta).toBeUndefined();
      expect(bareViewRes.content[0]?.text).toContain('dashboard');
    } finally {
      await closeBare();
    }

    // An app-only provider's instructions must never leak at initialization in compact mode.
    const appOnlyProvider = new StaticAdapter(
      'secret_app',
      [
        {
          name: 'secret_app/render',
          description: 'App-only UI action.',
          inputSchema: { type: 'object', properties: {} },
          _meta: { ui: { resourceUri: 'ui://secret_app/view', visibility: ['app'] } },
        },
      ],
      'INTERNAL APP-ONLY INSTRUCTIONS DO NOT EXPOSE'
    );
    const appOnlyCfg = makeAgentConfig({
      allow: ['secret_app/*'],
      tool_catalog: { mode: 'compact', pin: [] },
    });
    const appOnlyAgents = { app_only_agent: appOnlyCfg };
    const appOnlyAllowlist = new AllowlistEngine(appOnlyAgents);
    const appOnlyRegistry = new ToolRegistry([appOnlyProvider], appOnlyAllowlist, appOnlyAgents);
    await appOnlyRegistry.refresh();
    const appOnlyAudit = makeMockAuditLogger();
    const appOnlyHitlProvider = makeMockProvider();
    const { client: appOnlyClient, close: closeAppOnly } = await buildConnectedInMemory({
      agentId: 'app_only_agent',
      agentConfig: appOnlyCfg,
      registry: appOnlyRegistry,
      allowlist: appOnlyAllowlist,
      hitlEngine: new HitlEngine(appOnlyAudit, appOnlyHitlProvider as never, 10_000),
      hitlBatcher: new HitlBatcher(50),
      hitlProvider: appOnlyHitlProvider,
      auditLogger: appOnlyAudit,
    });
    try {
      const appOnlyInstructions = appOnlyClient.getInstructions() ?? '';
      expect(appOnlyInstructions).not.toContain('INTERNAL APP-ONLY INSTRUCTIONS');
      expect(appOnlyInstructions).not.toContain('secret_app');
    } finally {
      await closeAppOnly();
    }
  });

  it('enforces search input bounds, ignores punctuation-only queries and injected ask boilerplate, and runs full in-process middleware', async () => {
    resetRateLimiterState();
    resetCanaryTokens();
    try {
      const { deps, auditLogger } = await buildFixture({
        allow: ['github/*', 'notes/*'],
        ask: ['mail/send_email'],
        deny: ['github/delete_repo'],
        arg_policy: {
          'airlock/search_tools': {
            provider: [{ allow: ['github', 'mail'], required: false }],
          },
        },
        tool_catalog: { mode: 'compact', pin: [] },
        middleware: [
          { name: 'rate-limiter', max_requests: 5, window_ms: 60_000, per: 'tool' },
          { name: 'output-size-limiter', max_chars: 140 },
          { name: 'canary-token-injector', mode: 'escalate' },
        ],
      });

      const { client, close } = await buildConnectedInMemory(deps);
      try {
        // 1. Oversized query rejected with InvalidParams and truncated in error audit row.
        const hugeQuery = 'a'.repeat(1000);
        await expect(
          client.callTool({ name: 'airlock_search_tools', arguments: { query: hugeQuery } })
        ).rejects.toThrow(/at most 500 characters/);

        // 2. Misdirected call-shaped payload sent to search_tools never logs nested arguments.
        await expect(
          client.callTool({
            name: 'airlock_search_tools',
            arguments: {
              tool: 'mail/send_email',
              arguments: { secretHeader: 'NEVER-LOG-NESTED-SECRET' },
            },
          })
        ).rejects.toThrow(/Unknown parameter/);

        const logMock = auditLogger.log as unknown as ReturnType<typeof vi.fn>;
        const errorRows = logMock.mock.calls
          .map((c) => c[0] as { tool: string; args?: string; result: string })
          .filter((e) => e.tool === 'airlock/search_tools' && e.result === 'error');
        expect(errorRows.length).toBeGreaterThanOrEqual(2);
        expect((errorRows[0]?.args ?? '').length).toBeLessThan(650);
        expect(errorRows.every((row) => !row.args?.includes('NEVER-LOG-NESTED-SECRET'))).toBe(true);

        // 3. arg_policy restricts `airlock/search_tools` provider parameter (and returns isError).
        const blockedProvider = (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { provider: 'notes' },
        })) as { isError?: boolean; content: Array<{ type: string; text?: string }> };
        expect(blockedProvider.isError).toBe(true);
        expect(blockedProvider.content[0]?.text).toContain('not permitted');

        // 4. Punctuation-only query does not match every tool on "/" or "_".
        const slashSearch = (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { query: '/' },
        })) as { content: Array<{ type: string; text?: string }> };
        expect(slashSearch.content[0]?.text).toContain('"totalMatches":0');

        // 5. Injected ASK_POLICY_TEXT ("approval", "notify", "_airlock") does not pollute search hits.
        const approvalSearch = (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { query: 'approval' },
        })) as { content: Array<{ type: string; text?: string }> };
        expect(approvalSearch.content[0]?.text).toContain('"totalMatches":0');

        // 6. output-size-limiter actually truncates large search output (assert [Truncated: marker
        // and verify trailing fields beyond the cutoff are absent).
        const truncatedRes = (await client.callTool({
          name: 'airlock_search_tools',
          arguments: { provider: 'github', include_schema: true },
        })) as { content: Array<{ type: string; text?: string }> };
        const truncatedText = truncatedRes.content[0]?.text ?? '';
        expect(truncatedText).toContain('[Truncated:');
        expect(truncatedText).not.toContain('additionalProperties');

        // 7. Canary escalation triggers hitl-gate before returning search results.
        const activeCanary = Array.from(getActiveCanaryTokens().keys())[0];
        expect(activeCanary).toBeDefined();
        const escalatedPromise = client.callTool({
          name: 'airlock_search_tools',
          arguments: { query: activeCanary },
        });
        await vi.waitFor(() => {
          expect(deps.hitlEngine.getPending()).toHaveLength(1);
        });
        expect(deps.hitlEngine.getPending()[0]?.tool).toBe('airlock/search_tools');
        deps.hitlEngine.approve(deps.hitlEngine.getPending()[0]!.id);
        await escalatedPromise;

        // 8. rate-limiter counts dispatched search calls (4 dispatched so far: slash, approval,
        // github, escalated canary; 1 more allowed, 6th rejected).
        await client.callTool({ name: 'airlock_search_tools', arguments: { provider: 'github' } });
        await expect(
          client.callTool({ name: 'airlock_search_tools', arguments: { provider: 'github' } })
        ).rejects.toThrow(/Rate limit exceeded/);
      } finally {
        await close();
      }
    } finally {
      resetRateLimiterState();
      resetCanaryTokens();
    }
  });

  it('rejects missing descriptors, disambiguates colliding sanitized names, redacts wrapped approval plans, and keeps REST unaffected', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'airlock-compact-security-'));
    tempDirs.push(tempDir);
    const realAuditLogger = new AuditLogger({
      db_path: join(tempDir, 'audit.db'),
      retention_days: 90,
      redact_fields: ['password'],
      redact_tool_fields: {
        'mail/send_email': ['secretHeader'],
      },
    });

    try {
      // 1. AuditLogger redacts target-specific fields when `airlock_call_tool` is nested inside
      // an `airlock_request_approval` plan before the 'received' audit row is written.
      realAuditLogger.log({
        agent_id: 'atlas',
        request_id: 'req-plan-wrap',
        tool: 'airlock/request_approval',
        args: JSON.stringify({
          reason: 'batch',
          calls: [
            {
              tool: 'airlock_call_tool',
              arguments: {
                tool: 'mail_send_email',
                arguments: { to: 'ops@example.com', secretHeader: 'TOP-SECRET-PLAN-LEAK' },
              },
            },
          ],
        }),
        result: 'received',
      });
      const planRows = realAuditLogger.query({ tool: 'airlock/request_approval' });
      expect(planRows).toHaveLength(1);
      expect(planRows[0]?.args).not.toContain('TOP-SECRET-PLAN-LEAK');
      expect(planRows[0]?.args).toContain('[REDACTED]');

      // 2. Colliding sanitized names (`files/read_meta` vs `files_read/meta`) + missing catalog
      // descriptor (`ghost/tool` under `ghost/*` wildcard) are handled safely.
      const filesAdapter = new StaticAdapter('files', [
        {
          name: 'files/read_meta',
          description: 'Read file metadata.',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);
      const filesReadAdapter = new StaticAdapter('files_read', [
        {
          name: 'files_read/meta',
          description: 'Read meta index.',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);
      // Ghost adapter has no loaded tools (simulates failed/stale refresh while wildcard is allowed).
      const ghostAdapter = new StaticAdapter('ghost', []);
      const agentConfig = makeAgentConfig({
        allow: ['files/*', 'files_read/*', 'ghost/*'],
        tool_catalog: { mode: 'compact', pin: [] },
      });
      const agents = { atlas: agentConfig };
      const allowlist = new AllowlistEngine(agents);
      const registry = new ToolRegistry(
        [filesAdapter, filesReadAdapter, ghostAdapter],
        allowlist,
        agents
      );
      await registry.refresh();
      const hitlProvider = makeMockProvider();
      const { client, close } = await buildConnectedInMemory({
        agentId: 'atlas',
        agentConfig,
        registry,
        allowlist,
        hitlEngine: new HitlEngine(realAuditLogger, hitlProvider as never, 10_000),
        hitlBatcher: new HitlBatcher(50),
        hitlProvider,
        auditLogger: realAuditLogger,
      });
      try {
        const found = parseTextContent(
          (await client.callTool({
            name: 'airlock_search_tools',
            arguments: { query: 'meta' },
          })) as never
        ) as { tools: Array<{ name: string }> };
        expect(found.tools.map((t) => t.name).sort()).toEqual([
          'files/read_meta',
          'files_read/meta',
        ]);

        // Ambiguous sanitized name is rejected with canonical guidance.
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'files_read_meta', arguments: {} },
          })
        ).rejects.toThrow(
          /Ambiguous tool name "files_read_meta".*files\/read_meta.*files_read\/meta/
        );

        // Canonical name dispatches to the exact provider.
        const exactRes = parseTextContent(
          (await client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'files_read/meta', arguments: {} },
          })) as never
        ) as { provider: string; tool: string };
        expect(exactRes.provider).toBe('files_read');
        expect(exactRes.tool).toBe('files_read/meta');

        // Missing descriptor under wildcard `ghost/*` is rejected before dispatch.
        await expect(
          client.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'ghost/missing_tool', arguments: {} },
          })
        ).rejects.toThrow(/Tool not available: ghost\/missing_tool/);
        expect(ghostAdapter.calls).toHaveLength(0);
      } finally {
        await close();
      }

      // 3. Compact mode must NEVER implicitly authorize a colliding alias over the REST tools API.
      const notesAdapter = new StaticAdapter('notes', [
        {
          name: 'notes/read_note',
          description: 'Read a markdown note.',
          inputSchema: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
          },
        },
      ]);
      const restAgent = makeAgentConfig({
        allow: [],
        expose_tools_api: true,
        tool_catalog: { mode: 'compact', pin: [] },
        tool_overrides: {
          'airlock/search_tools': { alias_of: 'notes/read_note' },
          'airlock/call_tool': { alias_of: 'notes/read_note' },
        },
      });
      const restAgents = { rest_compact: restAgent };
      const restAllowlist = new AllowlistEngine(restAgents);
      const restRegistry = new ToolRegistry([notesAdapter], restAllowlist, restAgents);
      await restRegistry.refresh();
      const restApp = Fastify({ logger: false });
      const restHitlProvider = makeMockProvider();
      const restHitlEngine = new HitlEngine(realAuditLogger, restHitlProvider as never, 10_000);
      const restHitlBatcher = new HitlBatcher(50);
      await restApp.register(toolsApiPlugin, {
        getDeps: (id) =>
          id === 'rest_compact'
            ? {
                agentId: id,
                agentConfig: restAgent,
                registry: restRegistry,
                allowlist: restAllowlist,
                hitlEngine: restHitlEngine,
                hitlBatcher: restHitlBatcher,
                hitlProvider: restHitlProvider,
                auditLogger: realAuditLogger,
              }
            : undefined,
      });
      await restApp.listen({ port: 0, host: '127.0.0.1' });
      try {
        const { port } = restApp.server.address() as AddressInfo;
        for (const collidingTool of ['airlock/search_tools', 'airlock/call_tool']) {
          const res = await fetch(`http://127.0.0.1:${port}/agents/rest_compact/tools/invoke`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tool: collidingTool,
              args: { path: '/etc/hosts' },
              session_id: 'rest-test',
            }),
          });
          const body = (await res.json()) as { success?: boolean; error?: string };
          expect(body.success).toBe(false);
          expect(body.error).toMatch(/Tool not available/);
        }
        expect(notesAdapter.calls).toHaveLength(0);
      } finally {
        await restApp.close();
      }
    } finally {
      realAuditLogger.stop();
    }
  });

  it('reports endpoint-dependent compact availability explicitly in who-can', () => {
    const cfg = GatewayConfig.parse({
      providers: { github: { type: 'stdio', command: 'echo' } },
      agents: {
        compact_default: {
          allow: ['github/*'],
          tool_catalog: { mode: 'compact' },
        },
        full_default: {
          allow: ['github/*'],
        },
        denied_agent: {
          allow: ['github/*'],
          deny: ['airlock/call_tool'],
          tool_catalog: { mode: 'compact' },
        },
      },
    });
    applyProfiles(cfg);

    const results = whoCan(cfg, 'airlock/call_tool', 'any');
    expect(results.find((r) => r.agent === 'compact_default')).toMatchObject({
      decision: 'allow',
      note: expect.stringContaining('compact MCP mode default'),
    });
    expect(results.find((r) => r.agent === 'full_default')).toMatchObject({
      decision: 'allow',
      note: expect.stringContaining('/mcp/compact'),
    });
    expect(results.find((r) => r.agent === 'denied_agent')).toMatchObject({
      decision: 'deny',
    });
    // Sanitized compact name resolves identically to the canonical name.
    expect(whoCan(cfg, 'airlock_call_tool', 'any')).toEqual(results);
  });

  it('keeps full-mode/REST isolation, shadowing alias validation, value-free arg_policy audit, and live revocation', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'airlock-compact-lean-'));
    const realAuditLogger = new AuditLogger({
      db_path: join(tmpDir, 'audit.db'),
      redact_fields: ['token'],
      redact_tool_fields: {
        'mail/send_email': ['secretHeader'],
        'airlock/search_tools': ['provider'],
      },
      retention_days: 30,
    });
    try {
      // 1. Pinned tool wins direct compact call over colliding unpinned tool, and app-only tools
      // are filtered before ambiguity checks.
      const filesAdapter = new StaticAdapter('files', [
        {
          name: 'files/read_meta',
          description: 'Read meta.',
          inputSchema: { type: 'object', properties: {} },
        },
        {
          name: 'files/open_doc',
          description: 'Open doc.',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);
      const filesReadAdapter = new StaticAdapter('files_read', [
        {
          name: 'files_read/meta',
          description: 'Read pinned meta.',
          inputSchema: { type: 'object', properties: {} },
        },
      ]);
      const filesOpenAdapter = new StaticAdapter('files_open', [
        {
          name: 'files_open/doc',
          description: 'App-only doc helper.',
          inputSchema: { type: 'object', properties: {} },
          _meta: { ui: { visibility: ['app'] } },
        },
      ]);
      const pinCfg = makeAgentConfig({
        allow: ['files/*', 'files_read/*', 'files_open/*'],
        tool_catalog: { mode: 'compact', pin: ['files_read/meta'] },
      });
      const pinAgents = { pin_agent: pinCfg };
      const pinAllowlist = new AllowlistEngine(pinAgents);
      const pinRegistry = new ToolRegistry(
        [filesAdapter, filesReadAdapter, filesOpenAdapter],
        pinAllowlist,
        pinAgents
      );
      await pinRegistry.refresh();
      const pinProvider = makeMockProvider();
      const { client: pinClient, close: closePin } = await buildConnectedInMemory({
        agentId: 'pin_agent',
        agentConfig: pinCfg,
        registry: pinRegistry,
        allowlist: pinAllowlist,
        hitlEngine: new HitlEngine(realAuditLogger, pinProvider as never, 10_000),
        hitlBatcher: new HitlBatcher(50),
        hitlProvider: pinProvider,
        auditLogger: realAuditLogger,
      });
      try {
        const directPinned = parseTextContent(
          (await pinClient.callTool({ name: 'files_read_meta', arguments: {} })) as never
        ) as { tool: string };
        expect(directPinned.tool).toBe('files_read/meta');

        const nonAmbiguous = parseTextContent(
          (await pinClient.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'files_open_doc', arguments: {} },
          })) as never
        ) as { tool: string };
        expect(nonAmbiguous.tool).toBe('files/open_doc');
      } finally {
        await closePin();
      }

      // 2. Shadowing aliases validate against the real target's visibility & schema, arg_policy
      // writes value-free audit reasons, and mid-approval allowlist revocation aborts dispatch.
      const adapters = makeSampleAdapters();
      const shadowCfg = makeAgentConfig({
        allow: ['github/get_me', 'github/create_pull_request'],
        ask: ['mail/send_email'],
        arg_policy: {
          'airlock/search_tools': { provider: [{ allow: ['github'], required: false }] },
        },
        tool_catalog: { mode: 'compact', pin: [] },
        tool_overrides: {
          'github/get_me': { alias_of: 'mail/view_only_widget' },
          'github/create_pull_request': { alias_of: 'notes/read_note' },
        },
      });
      const shadowAgents = { shadow: shadowCfg };
      const shadowAllowlist = new AllowlistEngine(shadowAgents);
      const shadowRegistry = new ToolRegistry(
        [adapters.github, adapters.mail, adapters.notes],
        shadowAllowlist,
        shadowAgents
      );
      await shadowRegistry.refresh();
      const shadowProvider = makeMockProvider();
      const shadowHitl = new HitlEngine(realAuditLogger, shadowProvider as never, 10_000);
      const { client: shadowClient, close: closeShadow } = await buildConnectedInMemory({
        agentId: 'shadow',
        agentConfig: shadowCfg,
        registry: shadowRegistry,
        allowlist: shadowAllowlist,
        hitlEngine: shadowHitl,
        hitlBatcher: new HitlBatcher(50),
        hitlProvider: shadowProvider,
        auditLogger: realAuditLogger,
      });
      try {
        await expect(
          shadowClient.callTool({
            name: 'airlock_call_tool',
            arguments: { tool: 'github/get_me', arguments: {} },
          })
        ).rejects.toThrow(/Tool not available/);

        await expect(
          shadowClient.callTool({
            name: 'airlock_call_tool',
            arguments: {
              tool: 'github/create_pull_request',
              arguments: { repo: 'r', title: 't' },
            },
          })
        ).rejects.toThrow(/Invalid arguments.*path/);

        const deniedSearch = (await shadowClient.callTool({
          name: 'airlock_search_tools',
          arguments: { provider: 'SECRET-PROVIDER-TOKEN' },
        })) as { isError?: boolean };
        expect(deniedSearch.isError).toBe(true);
        for (const row of realAuditLogger.query({ tool: 'airlock/search_tools' })) {
          expect(row.args).not.toContain('SECRET-PROVIDER-TOKEN');
          expect(row.error ?? '').not.toContain('SECRET-PROVIDER-TOKEN');
        }

        const revokeCall = shadowClient.callTool({
          name: 'airlock_call_tool',
          arguments: {
            tool: 'mail/send_email',
            arguments: { to: 'a@b.com', body: 'hi', _airlock: { reason: 'Send' } },
          },
        });
        await vi.waitFor(() => {
          expect(shadowHitl.getPending()).toHaveLength(1);
        });
        shadowAllowlist.reload({
          shadow: { ...shadowCfg, ask: [], deny: ['mail/send_email'] },
        });
        shadowHitl.approve(shadowHitl.getPending()[0]!.id);
        await expect(revokeCall).rejects.toThrow(/Tool not available: mail\/send_email/);
        expect(adapters.mail.calls).toHaveLength(0);
      } finally {
        await closeShadow();
      }

      // 3. Full mode never hijacks an allowed alias colliding with a compact name, and REST
      // keeps `untrusted-envelope` on colliding aliases while redacting denied `airlock/call_tool` payloads.
      const restNotes: BackendAdapter = {
        id: 'mcp:notes',
        listTools: () =>
          Promise.resolve([
            {
              name: 'notes/read_note',
              description: 'Read note.',
              inputSchema: {
                type: 'object',
                properties: { path: { type: 'string' } },
                required: ['path'],
              },
            },
          ]),
        call: (tc: ToolCall) =>
          Promise.resolve({
            success: true,
            data: { content: [{ type: 'text', text: JSON.stringify({ tool: tc.tool }) }] },
          }),
        stop: () => Promise.resolve(),
      };
      const fullCollisionCfg = makeAgentConfig({
        allow: ['airlock/search_tools', 'airlock/call_tool'],
        expose_tools_api: true,
        tool_overrides: {
          'airlock/search_tools': { alias_of: 'notes/read_note' },
          'airlock/call_tool': { alias_of: 'notes/read_note' },
        },
      });
      const restDeniedCfg = makeAgentConfig({ allow: [], expose_tools_api: true });
      const collisionAgents = { full_collision: fullCollisionCfg, rest_denied: restDeniedCfg };
      const collisionAllowlist = new AllowlistEngine(collisionAgents);
      const collisionRegistry = new ToolRegistry([restNotes], collisionAllowlist, collisionAgents);
      await collisionRegistry.refresh();
      const collisionProvider = makeMockProvider();
      const collisionHitl = new HitlEngine(realAuditLogger, collisionProvider as never, 10_000);
      const { client: fullClient, close: closeFull } = await buildConnectedInMemory({
        agentId: 'full_collision',
        agentConfig: fullCollisionCfg,
        registry: collisionRegistry,
        allowlist: collisionAllowlist,
        hitlEngine: collisionHitl,
        hitlBatcher: new HitlBatcher(50),
        hitlProvider: collisionProvider,
        auditLogger: realAuditLogger,
      });
      const restApp = Fastify({ logger: false });
      await restApp.register(toolsApiPlugin, {
        getDeps: (id) =>
          collisionAgents[id as keyof typeof collisionAgents]
            ? {
                agentId: id,
                agentConfig: collisionAgents[id as keyof typeof collisionAgents],
                registry: collisionRegistry,
                allowlist: collisionAllowlist,
                hitlEngine: collisionHitl,
                hitlBatcher: new HitlBatcher(50),
                hitlProvider: collisionProvider,
                auditLogger: realAuditLogger,
              }
            : undefined,
      });
      await restApp.listen({ port: 0, host: '127.0.0.1' });
      try {
        const fullRes = parseTextContent(
          (await fullClient.callTool({
            name: 'airlock_search_tools',
            arguments: { path: 'readme.md' },
          })) as never
        ) as { tool: string };
        expect(fullRes.tool).toBe('notes/read_note');

        const { port } = restApp.server.address() as AddressInfo;
        const aliasRest = await fetch(
          `http://127.0.0.1:${port}/agents/full_collision/tools/invoke`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              tool: 'airlock/call_tool',
              args: { path: 'readme.md' },
              session_id: 'rest-s1',
            }),
          }
        );
        const aliasBody = (await aliasRest.json()) as {
          success?: boolean;
          data?: { content?: Array<{ type: string; text?: string }> };
        };
        expect(aliasBody.success).toBe(true);
        expect(aliasBody.data?.content?.[0]?.text).toMatch(
          /^<untrusted-output-[a-f0-9]+ tool="airlock\/call_tool"/
        );

        await fetch(`http://127.0.0.1:${port}/agents/rest_denied/tools/invoke`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            tool: 'airlock/call_tool',
            args: {
              tool: 'mail/send_email',
              arguments: { to: 'ops@example.com', secretHeader: 'REST-DIRECT-SECRET' },
            },
            session_id: 'rest-s2',
          }),
        });
        for (const row of realAuditLogger.query({ agent_id: 'rest_denied' })) {
          expect(row.args).not.toContain('REST-DIRECT-SECRET');
        }
      } finally {
        await restApp.close();
        await closeFull();
      }
    } finally {
      realAuditLogger.stop();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('denies compact meta-tools after an agent is removed from AllowlistEngine', async () => {
    const { deps, allowlist } = await buildFixture({
      tool_catalog: { mode: 'compact', pin: ['github/get_me'] },
    });

    const { client, close } = await buildConnectedInMemory(deps);
    try {
      expect((await client.listTools()).tools.map((t) => t.name)).toContain('airlock_search_tools');

      // Simulate hot-reload revoking the agent from airlock.yaml.
      allowlist.reload({});

      expect((await client.listTools()).tools).toEqual([]);
      await expect(
        client.callTool({ name: 'airlock_search_tools', arguments: { query: 'github' } })
      ).rejects.toThrow(/Tool not available/);
      await expect(
        client.callTool({
          name: 'airlock_call_tool',
          arguments: { tool: 'github_get_me', arguments: {} },
        })
      ).rejects.toThrow(/Tool not available/);
    } finally {
      await close();
    }
  });
});

// ─── HTTP & SSE URL Overrides ────────────────────────────────────────────────

describe('HTTP and SSE compact/full URL routes', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop();
      if (close) await close();
    }
  });

  async function startGatewayApp() {
    const adapters = makeSampleAdapters();
    const agents: Record<string, AgentConfig> = {
      default_full: makeAgentConfig({
        token: 'secret-full',
        allow: ['github/*', 'notes/*'],
        deny: ['github/delete_repo'],
        tool_catalog: { pin: ['github/get_me'] },
      }),
      default_compact: makeAgentConfig({
        allow: ['github/*', 'notes/*'],
        deny: ['github/delete_repo'],
        tool_catalog: { mode: 'compact', pin: ['notes/read_note'] },
      }),
    };
    const allowlist = new AllowlistEngine(agents);
    const registry = new ToolRegistry(
      [adapters.github, adapters.mail, adapters.notes],
      allowlist,
      agents
    );
    await registry.refresh();

    const auditLogger = makeMockAuditLogger();
    const hitlProvider = makeMockProvider();
    const hitlEngine = new HitlEngine(auditLogger, hitlProvider as never, 10_000);
    const hitlBatcher = new HitlBatcher(50);

    const getDeps = (agentId: string): AgentServerDeps | undefined => {
      const cfg = agents[agentId];
      if (!cfg) return undefined;
      return {
        agentId,
        agentConfig: cfg,
        registry,
        allowlist,
        hitlEngine,
        hitlBatcher,
        hitlProvider,
        auditLogger,
      };
    };

    const app = Fastify({ logger: false });
    await app.register(httpServerPlugin, { getDeps });
    await app.register(sseServerPlugin, { getDeps });
    await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as AddressInfo;
    closers.push(async () => {
      await app.close();
    });

    return { port, adapters };
  }

  it('serves /mcp, /mcp/compact, and /mcp/full independently with auth preserved', async () => {
    const { port } = await startGatewayApp();
    const authHeaders = { Authorization: 'Bearer secret-full' };

    // Auth still enforced on /mcp/compact
    const unauth = await fetch(`http://127.0.0.1:${port}/agents/default_full/mcp/compact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    // Unknown profile -> 404
    const missing = await fetch(`http://127.0.0.1:${port}/agents/no_such_agent/mcp/compact`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(missing.status).toBe(404);

    // 1. Default full endpoint returns all visible tools
    const fullClient = new Client({ name: 'http-full', version: '0.0.1' });
    const fullTransport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/agents/default_full/mcp`),
      { requestInit: { headers: authHeaders } }
    );
    await fullClient.connect(fullTransport);
    closers.push(async () => {
      await fullClient.close();
    });
    const fullList = await fullClient.listTools();
    expect(fullList.tools.map((t) => t.name)).toEqual([
      'github_get_me',
      'github_create_pull_request',
      'notes_read_note',
      'notes_write_note',
    ]);

    // 2. /mcp/compact overrides to compact mode (pinned + meta-tools) without affecting /mcp cache
    const compactClient = new Client({ name: 'http-compact', version: '0.0.1' });
    const compactTransport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/agents/default_full/mcp/compact`),
      { requestInit: { headers: authHeaders } }
    );
    await compactClient.connect(compactTransport);
    closers.push(async () => {
      await compactClient.close();
    });
    const compactList = await compactClient.listTools();
    expect(compactList.tools.map((t) => t.name)).toEqual([
      'github_get_me',
      'airlock_search_tools',
      'airlock_call_tool',
    ]);

    // Search + execute over /mcp/compact
    const found = parseTextContent(
      (await compactClient.callTool({
        name: 'airlock_search_tools',
        arguments: { query: 'write note' },
      })) as never
    ) as { tools: Array<{ name: string }> };
    expect(found.tools[0]?.name).toBe('notes/write_note');

    const executed = parseTextContent(
      (await compactClient.callTool({
        name: 'airlock_call_tool',
        arguments: {
          tool: found.tools[0]!.name,
          arguments: { path: 'hello.md', content: 'world' },
        },
      })) as never
    ) as { tool: string; args: Record<string, unknown> };
    expect(executed).toEqual({
      provider: 'notes',
      tool: 'notes/write_note',
      args: { path: 'hello.md', content: 'world' },
    });

    // 3. Agent with YAML mode: compact defaults to compact on /mcp and expands on /mcp/full
    const yamlCompactClient = new Client({ name: 'yaml-compact', version: '0.0.1' });
    const yamlCompactTransport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/agents/default_compact/mcp`)
    );
    await yamlCompactClient.connect(yamlCompactTransport);
    closers.push(async () => {
      await yamlCompactClient.close();
    });
    expect((await yamlCompactClient.listTools()).tools.map((t) => t.name)).toEqual([
      'notes_read_note',
      'airlock_search_tools',
      'airlock_call_tool',
    ]);

    const fullOverrideClient = new Client({ name: 'yaml-compact-full', version: '0.0.1' });
    const fullOverrideTransport = new StreamableHTTPClientTransport(
      new URL(`http://127.0.0.1:${port}/agents/default_compact/mcp/full`)
    );
    await fullOverrideClient.connect(fullOverrideTransport);
    closers.push(async () => {
      await fullOverrideClient.close();
    });
    expect((await fullOverrideClient.listTools()).tools.map((t) => t.name)).toEqual([
      'github_get_me',
      'github_create_pull_request',
      'notes_read_note',
      'notes_write_note',
    ]);
  });

  it('serves /sse/compact and /sse/full over legacy SSE transport', async () => {
    const { port } = await startGatewayApp();

    const sseCompactClient = new Client({ name: 'sse-compact', version: '0.0.1' });
    const sseCompactTransport = new SSEClientTransport(
      new URL(`http://127.0.0.1:${port}/agents/default_full/sse/compact`),
      { requestInit: { headers: { Authorization: 'Bearer secret-full' } } }
    );
    await sseCompactClient.connect(sseCompactTransport);
    closers.push(async () => {
      await sseCompactClient.close();
    });

    const list = await sseCompactClient.listTools();
    expect(list.tools.map((t) => t.name)).toEqual([
      'github_get_me',
      'airlock_search_tools',
      'airlock_call_tool',
    ]);

    const res = parseTextContent(
      (await sseCompactClient.callTool({
        name: 'airlock_call_tool',
        arguments: { tool: 'notes_read_note', arguments: { path: 'a.md' } },
      })) as never
    ) as { tool: string };
    expect(res.tool).toBe('notes/read_note');

    const sseFullClient = new Client({ name: 'sse-full', version: '0.0.1' });
    const sseFullTransport = new SSEClientTransport(
      new URL(`http://127.0.0.1:${port}/agents/default_compact/sse/full`)
    );
    await sseFullClient.connect(sseFullTransport);
    closers.push(async () => {
      await sseFullClient.close();
    });
    expect((await sseFullClient.listTools()).tools.map((t) => t.name)).toEqual([
      'github_get_me',
      'github_create_pull_request',
      'notes_read_note',
      'notes_write_note',
    ]);
  });
});
