import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parse as parseYaml } from 'yaml';
import {
  annotationTags,
  assertSafeWebBindHost,
  createConfigureWebApp,
  createEntity,
  deleteProvider,
  readAuditLogs,
  readCommandCenterStatus,
  readState,
  recommendedDecision,
  saveRules,
  toolFingerprint,
  upsertProvider,
} from '../src/configure-web/cli.js';
import { AuditDb } from '../src/audit/db.js';
import { sha256Hex } from '../src/security/request.js';
import { ApprovalDashboardRoutes } from '../src/hitl/approval-dashboard.js';
import { ApprovalStreamHub } from '../src/hitl/approval-stream.js';

describe('configure-web config helpers', () => {
  let dir: string;
  let configPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'airlock-web-'));
    configPath = join(dir, 'airlock.yaml');
    writeFileSync(
      configPath,
      `
providers:
  exec: builtin
  old:
    type: stdio
    enabled: false
    command: echo
profiles:
  readonly:
    allow:
      - exec/run
    deny:
      - exec/danger
  writer:
    extends:
      - readonly
    allow:
      - exec/write
agents:
  dev:
    extends:
      - readonly
    allow: []
    ask: []
    deny: []
approvals:
  provider:
    type: stdio
`
    );
  });

  it('requires an explicit insecure flag for non-loopback web UI binds', () => {
    expect(() => assertSafeWebBindHost('127.0.0.1', false)).not.toThrow();
    expect(() => assertSafeWebBindHost('localhost', false)).not.toThrow();
    expect(() => assertSafeWebBindHost('0.0.0.0', false)).toThrow(/insecure-remote-bind/);
    expect(() => assertSafeWebBindHost('0.0.0.0', true)).not.toThrow();
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads editable agents and profiles without applying inheritance', () => {
    const state = readState(configPath);

    expect(state.providers.exec).toEqual({ type: 'builtin', enabled: true });
    expect(state.providers.old).toMatchObject({ type: 'stdio', enabled: false, command: 'echo' });
    expect(state.agents.dev.extends).toEqual(['readonly']);
    expect(state.profiles.readonly.allow).toEqual(['exec/run']);
    expect(state.profiles.readonly.deny).toEqual(['exec/danger']);
    expect(state.profiles.writer.extends).toEqual(['readonly']);
  });

  it('does not report false-location arg_policy wildcard warnings on inherited profiles in readState', () => {
    const inheritedPath = join(dir, 'inherited-wildcard.yaml');
    writeFileSync(
      inheritedPath,
      `
providers:
  github: builtin
value_sets:
  acme_repos:
    - acme/web
arg_dimensions:
  github_repo:
    bindings:
      "github/*": repo
profiles:
  base:
    arg_policy:
      "github/*":
        repo:
          glob_allow: ["acme/*"]
  child:
    extends:
      - base
agents:
  a:
    extends:
      - child
    arg_scope:
      github_repo: acme_repos
    allow:
      - github/create_pull_request
  b:
    extends:
      - base
    allow:
      - github/create_pull_request
`
    );

    const state = readState(inheritedPath);
    const wildcardWarns = state.diagnostics.filter((d) => d.message.includes('wildcard'));
    expect(wildcardWarns).toEqual([]);
  });

  it('saves only editable agent rule fields and keeps backups', () => {
    saveRules(configPath, {
      kind: 'agent',
      id: 'dev',
      extends: [],
      allow: ['exec/run'],
      ask: [],
      deny: ['exec/danger'],
    });

    const parsed = parseYaml(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const agents = parsed.agents as Record<string, Record<string, unknown>>;

    expect(agents.dev.allow).toEqual(['exec/run']);
    expect(agents.dev.deny).toEqual(['exec/danger']);
    expect(readFileSync(join(dir, 'airlock.bak'), 'utf8')).toContain('readonly');
  });

  it('creates empty profiles', () => {
    const state = createEntity(configPath, { kind: 'profile', id: 'release' });

    expect(state.profiles.release).toEqual({ extends: [], allow: [], ask: [], deny: [] });
  });

  it('creates agents with a secure bearer token stored only as a hash', () => {
    const state = createEntity(configPath, {
      kind: 'agent',
      id: 'codex',
      profileIds: ['readonly'],
    }) as ReturnType<typeof createEntity> & {
      createdToken?: { agentId: string; token: string };
    };

    const parsed = parseYaml(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const agents = parsed.agents as Record<string, Record<string, unknown>>;

    expect(state.createdToken?.agentId).toBe('codex');
    expect(state.createdToken?.token).toMatch(/^airlock_agent_[A-Za-z0-9_-]{43}$/);
    expect(agents.codex.token).toBeUndefined();
    expect(agents.codex.token_sha256).toBe(sha256Hex(state.createdToken!.token));
    expect(readFileSync(configPath, 'utf8')).not.toContain(state.createdToken!.token);
    expect(agents.codex.extends).toEqual(['readonly']);
    expect(state.agents.codex.hasToken).toBe(true);
  });

  it('does not reuse a cloned agent token', () => {
    const first = createEntity(configPath, { kind: 'agent', id: 'codex' }) as ReturnType<
      typeof createEntity
    > & { createdToken?: { token: string } };
    const second = createEntity(configPath, {
      kind: 'agent',
      id: 'cursor',
      baseId: 'codex',
    }) as ReturnType<typeof createEntity> & { createdToken?: { token: string } };

    const parsed = parseYaml(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    const agents = parsed.agents as Record<string, Record<string, unknown>>;

    expect(second.createdToken?.token).toMatch(/^airlock_agent_[A-Za-z0-9_-]{43}$/);
    expect(second.createdToken?.token).not.toBe(first.createdToken?.token);
    expect(agents.cursor.token_sha256).toBe(sha256Hex(second.createdToken!.token));
    expect(agents.cursor.token_sha256).not.toBe(agents.codex.token_sha256);
  });

  it('saves profile inheritance and deny rules', () => {
    const state = saveRules(configPath, {
      kind: 'profile',
      id: 'writer',
      extends: ['readonly'],
      allow: ['exec/write'],
      ask: [],
      deny: ['exec/danger'],
    });

    expect(state.profiles.writer.extends).toEqual(['readonly']);
    expect(state.profiles.writer.deny).toEqual(['exec/danger']);
  });

  it('adds and disables providers without dropping connection fields', () => {
    const added = upsertProvider(configPath, {
      id: 'echo',
      type: 'stdio',
      enabled: true,
      command: 'node',
      args: ['server.js'],
    });
    expect(added.providers.echo).toMatchObject({
      type: 'stdio',
      enabled: true,
      command: 'node',
      args: ['server.js'],
    });

    const disabled = upsertProvider(configPath, {
      id: 'echo',
      type: 'stdio',
      enabled: false,
    });
    expect(disabled.providers.echo).toMatchObject({
      type: 'stdio',
      enabled: false,
      command: 'node',
      args: ['server.js'],
    });
  });

  it('saves and updates env vars and HTTP headers on providers including env placeholders', () => {
    const stdioState = upsertProvider(configPath, {
      id: 'gh',
      type: 'stdio',
      enabled: true,
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: '${UNSET_GITHUB_TOKEN_FOR_TEST}' },
    });
    expect(stdioState.providers.gh.env).toEqual({
      GITHUB_TOKEN: '${UNSET_GITHUB_TOKEN_FOR_TEST}',
    });

    const httpState = upsertProvider(configPath, {
      id: 'linear',
      type: 'http',
      enabled: true,
      url: 'https://mcp.linear.app/mcp',
      headers: { Authorization: 'Bearer ${UNSET_LINEAR_KEY_FOR_TEST}' },
      oauth: false,
    });
    expect(httpState.providers.linear.headers).toEqual({
      Authorization: 'Bearer ${UNSET_LINEAR_KEY_FOR_TEST}',
    });
  });

  it('deletes providers', () => {
    const state = deleteProvider(configPath, 'old');

    expect(state.providers.old).toBeUndefined();
  });

  it('reports command center provider status without connecting disabled providers', async () => {
    const status = await readCommandCenterStatus(configPath);

    expect(status.summary.ok).toBe(1);
    expect(status.summary.disabled).toBe(1);
    expect(status.summary.tools).toBeGreaterThanOrEqual(1);
    expect(status.summary.pendingApprovals).toBe(0);
    expect(status.providers.find((provider) => provider.id === 'exec')).toMatchObject({
      type: 'builtin',
      enabled: true,
      status: 'ok',
      toolCount: 1,
      toolFingerprint: 'exec/run',
    });
    expect(status.providers.find((provider) => provider.id === 'old')).toMatchObject({
      type: 'stdio',
      enabled: false,
      status: 'disabled',
      toolCount: 0,
      toolFingerprint: '',
    });
  });

  it('keeps provider config errors scoped to the broken provider', async () => {
    writeFileSync(
      configPath,
      `
providers:
  exec: builtin
  broken:
    type: stdio
    command: \${MISSING_AIRLOCK_TEST_COMMAND}
agents:
  dev:
    allow: []
approvals:
  provider:
    type: stdio
`
    );

    const status = await readCommandCenterStatus(configPath);

    expect(status.providers.find((provider) => provider.id === 'exec')).toMatchObject({
      status: 'ok',
      toolFingerprint: 'exec/run',
    });
    expect(status.providers.find((provider) => provider.id === 'broken')).toMatchObject({
      status: 'down',
    });
  });

  it('reads audit logs from the configured audit database', () => {
    const auditPath = join(dir, 'audit.db');
    writeFileSync(
      configPath,
      readFileSync(configPath, 'utf8') +
        `
audit:
  db_path: ${JSON.stringify(auditPath)}
`
    );
    const db = new AuditDb(auditPath);
    db.insertAudit({
      ts: '2026-05-24T10:00:00.000Z',
      agent_id: 'dev',
      tool: 'exec/run',
      args: '{"command":"pwd"}',
      result: 'success',
    });
    db.insertHitl({
      id: 'req-1',
      code: 'ABC123',
      agent_id: 'dev',
      tool: 'exec/run',
      args: '{"command":"git status"}',
      status: 'pending',
      created_at: '2026-05-24T10:01:00.000Z',
    });
    db.close();

    const logs = readAuditLogs(configPath, { agent: 'dev', limit: 10 });

    expect(logs.dbPath).toBe(auditPath);
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries[0]).toMatchObject({ agent_id: 'dev', tool: 'exec/run' });
    expect(logs.pending).toHaveLength(1);
  });

  it('fingerprints tool names so renames are detected even when counts match', () => {
    expect(toolFingerprint(['github/create_issue', 'github/create_pr'])).toBe(
      toolFingerprint(['github/create_pr', 'github/create_issue'])
    );
    expect(toolFingerprint(['github/create_pr'])).not.toBe(toolFingerprint(['github/merge_pr']));
  });

  it('matches configure-agent recommendation rules', () => {
    expect(recommendedDecision({ destructiveHint: true })).toBe('ask');
    expect(recommendedDecision({ openWorldHint: true })).toBe('ask');
    expect(recommendedDecision({ readOnlyHint: true })).toBe('allow');
    expect(recommendedDecision({}, ['override\\s+(all\\s+)?instructions?'])).toBe('deny');
    expect(
      annotationTags({ readOnlyHint: true, openWorldHint: true }, [
        'override\\s+(all\\s+)?instructions?',
      ])
    ).toEqual(['readonly', 'open-world', 'injection']);
  });
});

describe('configure-web API', () => {
  it('serves state and builtin tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airlock-web-api-'));
    const configPath = join(dir, 'airlock.yaml');
    writeFileSync(
      configPath,
      `
providers:
  exec: builtin
  disabled-bad:
    type: stdio
    enabled: false
    command: definitely-not-a-command
agents:
  dev:
    allow: []
approvals:
  provider:
    type: stdio
`
    );

    const app = createConfigureWebApp(configPath);
    await app.ready();

    const stateRes = await app.inject('/api/state');
    expect(stateRes.statusCode).toBe(200);
    expect(stateRes.json().agents.dev).toBeTruthy();
    expect(stateRes.json().providers.exec).toEqual({ type: 'builtin', enabled: true });

    const toolsRes = await app.inject('/api/tools');
    expect(toolsRes.statusCode).toBe(200);
    expect(toolsRes.json().tools.map((tool: { name: string }) => tool.name)).toContain('exec/run');
    expect(toolsRes.json().errors).not.toContain(expect.stringContaining('disabled-bad'));
    expect(
      toolsRes.json().tools.find((tool: { name: string }) => tool.name === 'exec/run')
    ).toMatchObject({
      tags: [],
      recommended: 'allow',
      suspiciousPatterns: [],
    });

    const statusRes = await app.inject('/api/status');
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().summary).toMatchObject({ pendingApprovals: 0 });
    expect(statusRes.json().providers).toContainEqual(
      expect.objectContaining({
        id: 'exec',
        status: 'ok',
        toolCount: 1,
        toolFingerprint: 'exec/run',
      })
    );
    expect(statusRes.json().providers).toContainEqual(
      expect.objectContaining({ id: 'disabled-bad', status: 'disabled' })
    );

    const logsRes = await app.inject('/api/logs');
    expect(logsRes.statusCode).toBe(200);
    expect(logsRes.json()).toMatchObject({ entries: [], pending: [] });

    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('can host live approval routes alongside the command center', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airlock-web-approvals-'));
    const configPath = join(dir, 'airlock.yaml');
    writeFileSync(
      configPath,
      `
providers:
  exec: builtin
agents:
  dev:
    allow: []
approvals:
  provider:
    type: dashboard
`
    );

    const approved: string[] = [];
    const denied: string[] = [];
    const stream = new ApprovalStreamHub();
    const approvals = new ApprovalDashboardRoutes(
      {
        approve: () => {},
        deny: () => {},
        approveByCode: (code) => approved.push(code),
        denyByCode: (code) => denied.push(code),
      },
      stream
    );
    await stream.notify([
      {
        id: 'req-1',
        code: 'ABC123',
        agentId: 'dev',
        tool: 'exec/run',
        args: { command: 'pwd' },
        timeoutMs: 300000,
      },
      {
        id: 'req-2',
        code: 'DEF456',
        agentId: 'dev',
        tool: 'exec/run',
        args: { command: 'ls' },
        timeoutMs: 300000,
      },
    ]);
    const app = createConfigureWebApp(configPath, { approvals });
    await app.ready();

    const pageRes = await app.inject('/classic');
    expect(pageRes.statusCode).toBe(200);
    expect(pageRes.body).toContain('Airlock Command Center');
    expect(pageRes.body).toContain('id="providerIssues"');
    expect(pageRes.body).toContain('function providerIssueCount()');

    const approveRes = await app.inject({
      method: 'POST',
      url: '/approve?code=ABC123&remember=always',
    });
    expect(approveRes.statusCode).toBe(200);
    expect(approved).toEqual(['ABC123']);
    expect(denied).toEqual([]);
    expect(readFileSync(configPath, 'utf8')).toContain('remember_allow');

    const denyRes = await app.inject({ method: 'POST', url: '/deny?code=DEF456' });
    expect(denyRes.statusCode).toBe(200);
    expect(denied).toEqual(['DEF456']);

    // A code nobody was shown is refused rather than reported as decided.
    const unknownRes = await app.inject({ method: 'POST', url: '/deny?code=NOPE9999' });
    expect(unknownRes.statusCode).toBe(404);
    expect(denied).toEqual(['DEF456']);

    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('can run as a remote dashboard client while mutating local config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airlock-web-remote-'));
    const configPath = join(dir, 'airlock.yaml');
    writeFileSync(
      configPath,
      `
providers:
  exec: builtin
agents:
  dev:
    allow: []
    ask:
      - exec/run
approvals:
  provider:
    type: stdio
`
    );

    const calls: Array<{ url: string; auth?: string; method?: string }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, auth: headers.get('authorization') ?? undefined, method: init?.method });
      if (url.endsWith('/health')) {
        return Response.json({ mcpHealth: {}, pendingApprovals: 1 });
      }
      if (url.includes('/audit')) {
        return Response.json([]);
      }
      if (url.endsWith('/hitl/pending')) {
        return Response.json([
          {
            id: 'req-1',
            code: 'ABC123',
            agentId: 'dev',
            tool: 'exec/run',
            args: { command: 'pwd' },
            context: { reason: 'Inspect the working directory', note: 'Agent supplied context' },
          },
        ]);
      }
      if (url.endsWith('/admin/tools')) {
        return Response.json({
          tools: [{ name: 'exec/run', inputSchema: { type: 'object' } }],
          errors: [],
        });
      }
      if (url.includes('/approve?')) {
        return Response.json({ ok: true });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    });

    const app = createConfigureWebApp(configPath, {
      remoteGateway: { url: 'http://gateway:4113', secret: 'admin-secret' },
    });
    await app.ready();

    expect((await app.inject('/api/status')).json()).toMatchObject({
      summary: { pendingApprovals: 1 },
    });
    expect((await app.inject('/api/logs')).json()).toMatchObject({
      dbPath: 'gateway:http://gateway:4113',
      pending: [
        expect.objectContaining({
          code: 'ABC123',
          agent_id: 'dev',
          args: JSON.stringify({
            command: 'pwd',
            _airlock: {
              reason: 'Inspect the working directory',
              note: 'Agent supplied context',
            },
          }),
        }),
      ],
    });
    expect((await app.inject('/api/tools')).json()).toMatchObject({
      tools: [
        expect.objectContaining({
          name: 'exec/run',
          provider: 'exec',
          shortName: 'run',
          tags: expect.any(Array),
          suspiciousPatterns: expect.any(Array),
          recommended: 'allow',
        }),
      ],
    });

    const approveRes = await app.inject({
      method: 'POST',
      url: '/approve?code=ABC123&remember=always',
    });
    expect(approveRes.statusCode).toBe(200);
    expect(readFileSync(configPath, 'utf8')).toContain('remember_allow');
    expect(calls.every((call) => call.auth === 'Bearer admin-secret')).toBe(true);

    await app.close();
    fetchSpy.mockRestore();
    rmSync(dir, { recursive: true, force: true });
  });

  it('blocks DNS rebinding Host headers, cross-site CSRF, and event:* remember=always, and strips HTTP fields on transport switch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'airlock-web-hardening-'));
    const configPath = join(dir, 'airlock.yaml');
    const tokenFile = join(dir, 'token.txt');
    writeFileSync(tokenFile, 'secret-token-value\n', { mode: 0o600 });
    writeFileSync(
      configPath,
      `
providers:
  exec: builtin
  remote_http:
    type: http
    url: https://mcp.example.com/mcp
    bearer_token_file: ${tokenFile}
    request_timeout_ms: 15000
agents:
  dev:
    allow: ['exec/run']
approvals:
  provider:
    type: dashboard
    host: 127.0.0.1
    port: 4112
`
    );

    const stream = new ApprovalStreamHub();
    stream.notify([
      {
        id: 'evt-req-1',
        code: 'EVTCODE1',
        agentId: 'dev',
        tool: 'event:pd/incident.created',
        args: {},
        createdAt: new Date().toISOString(),
        timeoutMs: 60_000,
      },
    ]);
    const approvals = new ApprovalDashboardRoutes(
      {
        approve: () => undefined,
        deny: () => false,
        approveByCode: () => undefined,
        denyByCode: () => false,
      },
      stream
    );
    const app = createConfigureWebApp(configPath, { approvals, bindHost: '127.0.0.1' });
    await app.ready();

    try {
      // DNS rebinding Host blocked
      const rebind = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { host: 'attacker.example:4112' },
      });
      expect(rebind.statusCode).toBe(403);

      // Cross-site CSRF blocked on /approve and /api/*
      const csrfFetchSite = await app.inject({
        method: 'POST',
        url: '/approve?code=EVTCODE1',
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      expect(csrfFetchSite.statusCode).toBe(403);

      const csrfOrigin = await app.inject({
        method: 'POST',
        url: '/approve?code=EVTCODE1',
        headers: { host: '127.0.0.1:4112', origin: 'https://evil.example' },
      });
      expect(csrfOrigin.statusCode).toBe(403);

      // Same-origin /api/state sets no-store and exposes bearerTokenFile path
      const stateRes = await app.inject({
        method: 'GET',
        url: '/api/state',
        headers: { host: '127.0.0.1:4112' },
      });
      expect(stateRes.statusCode).toBe(200);
      expect(stateRes.headers['cache-control']).toBe('no-store');
      expect(stateRes.json().providers.remote_http.bearerTokenFile).toBe(tokenFile);

      // event:* approvals cannot use remember=always
      const eventRemember = await app.inject({
        method: 'POST',
        url: '/approve?code=EVTCODE1&remember=always',
        headers: { host: '127.0.0.1:4112', origin: 'http://127.0.0.1:4112' },
      });
      expect(eventRemember.statusCode).toBe(400);
      expect(readFileSync(configPath, 'utf8')).not.toContain('event:pd/incident.created');

      // Switching HTTP provider with bearer_token_file & request_timeout_ms to stdio passes strict schema
      const switched = upsertProvider(configPath, {
        id: 'remote_http',
        type: 'stdio',
        command: 'echo',
        args: ['ok'],
      });
      expect(switched.providers.remote_http.type).toBe('stdio');
      expect(switched.providers.remote_http.bearerTokenFile).toBeUndefined();
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
