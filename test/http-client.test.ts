/**
 * Tests for HttpMcpClient — specifically the OAuth reconnect flow.
 *
 * The bug this guards against: after the user completes the browser OAuth flow,
 * the client tried to call `this.client.connect(this.transport)` on the same
 * transport that was already started, causing:
 *   "StreamableHTTPClientTransport already started!"
 *
 * The fix: call `this.connect()` recursively after the code exchange, which creates
 * a fresh transport with the persisted tokens.
 *
 * Refresh is Airlock-owned (oauth-refresh.ts) and mocked here; its real behaviour is covered by
 * test/oauth-lifecycle.test.ts against an in-process authorization server.
 *
 * Note: the OAuth flow runs in the background (not awaited by connect()) so the
 * gateway can start listening immediately. Tests use vi.waitFor() or flushes to
 * let the background flow settle.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SdkErrorCode, SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';

// ─── Module mocks (hoisted) ──────────────────────────────────────────────────

// Track every StreamableHTTPClientTransport instance created so we can assert
// how many were constructed and that they're distinct objects.
const transportInstances: {
  sessionId?: string;
  finishAuth: ReturnType<typeof vi.fn>;
  onclose: (() => void) | null;
  close: ReturnType<typeof vi.fn>;
  terminateSession: ReturnType<typeof vi.fn>;
}[] = [];

const clientInstances: {
  connect: ReturnType<typeof vi.fn>;
  listTools: ReturnType<typeof vi.fn>;
  callTool: ReturnType<typeof vi.fn>;
  getServerVersion: ReturnType<typeof vi.fn>;
}[] = [];

const authMock = vi.hoisted(() => vi.fn());
const refreshGrantMock = vi.hoisted(() => vi.fn());

vi.mock('../src/pool/oauth-refresh.js', () => ({
  refreshGrant: refreshGrantMock,
  oauthFetch: vi.fn(),
}));

// Client.connect() throws UnauthorizedError only on the very first call.
let clientConnectCallCount = 0;

// v2 ships everything (Client, transport, auth, UnauthorizedError) from one module, so a single
// mock keeps the real exports and overrides only the three symbols HttpMcpClient drives.
vi.mock('@modelcontextprotocol/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@modelcontextprotocol/client')>()),
  auth: authMock,
  StreamableHTTPClientTransport: vi.fn().mockImplementation(function () {
    const t = {
      onclose: null as (() => void) | null,
      finishAuth: vi.fn().mockResolvedValue(undefined),
      close: vi.fn().mockResolvedValue(undefined),
      terminateSession: vi.fn().mockResolvedValue(undefined),
    };
    transportInstances.push(t);
    return t;
  }),
  Client: vi.fn().mockImplementation(function () {
    const client = {
      connect: vi.fn().mockImplementation(async () => {
        clientConnectCallCount++;
        if (clientConnectCallCount === 1) {
          throw new UnauthorizedError('OAuth required');
        }
        // Subsequent connects succeed — tokens are now present
      }),
      listTools: vi.fn().mockResolvedValue({ tools: [] }),
      callTool: vi.fn().mockResolvedValue({ content: [] }),
      getServerVersion: vi.fn(),
    };
    clientInstances.push(client);
    return client;
  }),
}));

// FileOAuthProvider: waitForAuthCode resolves immediately; no file I/O, no browser.
let waitForAuthCodeImpl: () => Promise<string> = () => Promise.resolve('mock-auth-code');
let waitForTokenChangeImpl: (signal: AbortSignal) => Promise<void> = () => new Promise(() => {});
vi.mock('../src/pool/oauth-provider.js', () => {
  return {
    FileOAuthProvider: vi.fn().mockImplementation(function () {
      return {
        storageMode: 'writer',
        tokens: vi.fn().mockResolvedValue(undefined),
        beginAuthorization: vi.fn().mockResolvedValue(undefined),
        waitForAuthCode: vi.fn().mockImplementation(() => waitForAuthCodeImpl()),
        stopCallbackServer: vi.fn(),
        stop: vi.fn(),
        tokenVersion: vi.fn().mockResolvedValue(undefined),
        waitForTokenChange: vi
          .fn()
          .mockImplementation((_previous: unknown, signal: AbortSignal) =>
            waitForTokenChangeImpl(signal)
          ),
        // No refresh_token/expiry in these tests → proactive-refresh scheduling no-ops.
        msUntilRefresh: vi.fn().mockResolvedValue(undefined),
        runExclusive: vi.fn().mockImplementation((fn: () => Promise<unknown>) => fn()),
        persistencePending: false,
        exchangeMarker: undefined,
      };
    }),
  };
});

// ─── Import under test (after mocks are registered) ──────────────────────────

const { HttpMcpClient } = await import('../src/pool/http-client.js');

// ─── Tests ───────────────────────────────────────────────────────────────────

beforeEach(() => {
  transportInstances.length = 0;
  clientInstances.length = 0;
  clientConnectCallCount = 0;
  waitForAuthCodeImpl = () => Promise.resolve('mock-auth-code');
  waitForTokenChangeImpl = () => new Promise(() => {});
  // First auth() call prepares the browser URL; the second exchanges the callback code.
  authMock
    .mockReset()
    .mockImplementation(async (_provider: unknown, opts: { authorizationCode?: string }) =>
      opts.authorizationCode ? 'AUTHORIZED' : 'REDIRECT'
    );
  refreshGrantMock.mockReset().mockResolvedValue({ kind: 'no_grant', reason: 'no refresh token' });
  vi.clearAllMocks();
});

/** Helper: flush microtasks so the background OAuth flow settles. */
async function flushOAuthFlow(): Promise<void> {
  // The background flow chains several awaits (waitForAuthCode → finishAuth →
  // recursive connect). Flushing a few microtask rounds lets them all resolve.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
  }
}

describe('HttpMcpClient — OAuth reconnect', () => {
  it('creates a new transport after OAuth (does not reuse the already-started one)', async () => {
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();

    // Should have created exactly two transports:
    //   1st: used for initial connect → UnauthorizedError → finishAuth
    //   2nd: created by the recursive connect() → succeeds
    expect(transportInstances).toHaveLength(2);
    expect(transportInstances[0]).not.toBe(transportInstances[1]);
  });

  it('is ready after a successful OAuth flow', async () => {
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    expect(client.isReady()).toBe(true);
    expect(client.getConnectionStatus()).toEqual({ status: 'up' });
  });

  it('reports auth_required while waiting for browser OAuth', async () => {
    let resolveAuth!: (code: string) => void;
    waitForAuthCodeImpl = () => new Promise((resolve) => (resolveAuth = resolve));
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    expect(client.getConnectionStatus()).toEqual({
      status: 'auth_required',
      reason: 'OAuth authorization required',
    });
    resolveAuth('mock-auth-code');
    await flushOAuthFlow();
  });

  it('notifies listeners after OAuth reconnect becomes ready', async () => {
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    const onReady = vi.fn();
    client.onReady(onReady);

    await client.connect();
    expect(onReady).not.toHaveBeenCalled();

    await flushOAuthFlow();
    expect(onReady).toHaveBeenCalledTimes(1);
  });

  it('exchanges the code from waitForAuthCode', async () => {
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    expect(authMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        serverUrl: 'https://mcp.supabase.com/mcp',
        authorizationCode: 'mock-auth-code',
      })
    );
  });

  it('prepares the browser authorization without letting the SDK refresh or drop the grant', async () => {
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    expect(authMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ forceReauthorization: true })
    );
    // Airlock tried its own refresh first.
    expect(refreshGrantMock).toHaveBeenCalled();
  });

  it('reconnects without a browser when the refresh at auth-required time succeeds', async () => {
    refreshGrantMock.mockResolvedValue({ kind: 'refreshed', issuer: 'https://as.example' });
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    expect(client.isReady()).toBe(true);
    expect(authMock).not.toHaveBeenCalled();
  });

  it('awaitingAuth is false after OAuth flow completes', async () => {
    // If awaitingAuth stayed true, any subsequent connect() call would be silently
    // skipped (the guard at the top of connect()). Verify it creates a new transport
    // when connect() is called again after the OAuth flow finishes.
    const client = new HttpMcpClient('supabase', 'https://mcp.supabase.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    expect(client.isReady()).toBe(true);

    const countBefore = transportInstances.length;
    // If awaitingAuth were still true this would silently return without creating a transport
    await client.connect();
    expect(transportInstances.length).toBeGreaterThan(countBefore);
  });

  it('recovers when another OAuth helper replaces credentials during the browser flow', async () => {
    let credentialsChanged!: () => void;
    waitForAuthCodeImpl = () => new Promise(() => {});
    waitForTokenChangeImpl = () => new Promise<void>((resolve) => (credentialsChanged = resolve));

    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    credentialsChanged();
    await flushOAuthFlow();

    expect(client.isReady()).toBe(true);
    expect(client.getConnectionStatus()).toEqual({ status: 'up' });
    expect(transportInstances).toHaveLength(2);
  });

  it('records callback failure, keeps recovery polling alive during backoff, and aborts it on stop', async () => {
    const pollAborted = vi.fn();
    waitForTokenChangeImpl = (signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener('abort', () => {
          pollAborted();
          resolve();
        });
      });
    waitForAuthCodeImpl = () => Promise.reject(new Error('OAuth error: access_denied'));

    const client = new HttpMcpClient('spliit', 'https://mcp.example.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();

    expect(authMock).toHaveBeenCalledTimes(1);
    expect(authMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ forceReauthorization: true })
    );
    expect(client.getConnectionStatus()).toEqual({
      status: 'auth_required',
      reason: 'OAuth error: access_denied',
    });

    await client.stop();
    expect(pollAborted).toHaveBeenCalledOnce();
  });

  it('cancels credential polling on stop and ignores a concurrent credential update', async () => {
    let pollSignal!: AbortSignal;
    let credentialsChanged!: () => void;
    waitForAuthCodeImpl = () => new Promise(() => {});
    waitForTokenChangeImpl = (signal) => {
      pollSignal = signal;
      return new Promise<void>((resolve) => (credentialsChanged = resolve));
    };

    const client = new HttpMcpClient('spliit', 'https://mcp.example.com/mcp', undefined, true);
    await client.connect();
    await flushOAuthFlow();
    credentialsChanged();
    await client.stop();
    await flushOAuthFlow();

    expect(pollSignal.aborted).toBe(true);
    expect(authMock).toHaveBeenCalledTimes(1);
    expect(authMock).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ authorizationCode: expect.anything() })
    );
    expect(transportInstances[0].finishAuth).not.toHaveBeenCalled();
    expect(transportInstances).toHaveLength(1);
  });
});

describe('HttpMcpClient — plain header auth (no OAuth)', () => {
  it('connects successfully with a static auth header', async () => {
    clientConnectCallCount = 1; // skip the UnauthorizedError — no OAuth flow
    const client = new HttpMcpClient(
      'posthog',
      'https://mcp.posthog.com/mcp',
      { Authorization: 'Bearer test-token' },
      false
    );
    const onReady = vi.fn();
    client.onReady(onReady);

    await client.connect();
    expect(client.isReady()).toBe(true);
    expect(onReady).toHaveBeenCalledTimes(1);
    expect(transportInstances).toHaveLength(1);
  });

  it('does not start OAuth flow for non-401 errors', async () => {
    // Make connect throw a generic error (not UnauthorizedError)
    const { Client } = await import('@modelcontextprotocol/client');
    (Client as ReturnType<typeof vi.fn>).mockImplementationOnce(function () {
      return {
        connect: vi.fn().mockRejectedValue(new Error('Network error')),
        listTools: vi.fn(),
        callTool: vi.fn(),
        getServerVersion: vi.fn(),
      };
    });

    const { FileOAuthProvider } = await import('../src/pool/oauth-provider.js');
    const client = new HttpMcpClient('posthog', 'https://mcp.posthog.com/mcp', undefined, true);
    await expect(client.connect()).rejects.toThrow('Network error');
    // waitForAuthCode should never have been called
    const providerInstance = (FileOAuthProvider as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    expect(providerInstance?.waitForAuthCode).not.toHaveBeenCalled();
  });
});

describe('HttpMcpClient — reconnect backoff', () => {
  it('schedules reconnect after disconnect', async () => {
    clientConnectCallCount = 1; // first connect succeeds
    const client = new HttpMcpClient('railway', 'https://example.com/mcp');
    await client.connect();
    expect(client.isReady()).toBe(true);

    // Trigger onclose to simulate the server dropping the connection
    const firstTransport = transportInstances[0];
    clientConnectCallCount = 1; // next connect also succeeds
    firstTransport.onclose?.();

    await new Promise((r) => setTimeout(r, 1100)); // wait past first backoff step (1000ms)
    expect(transportInstances.length).toBeGreaterThanOrEqual(2);
  });

  it('does not reconnect after stop()', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('railway', 'https://example.com/mcp');
    await client.connect();

    await client.stop();
    const countBefore = transportInstances.length;

    // Onclose fires after stop — should be ignored
    transportInstances[0].onclose?.();
    await new Promise((r) => setTimeout(r, 50));
    expect(transportInstances.length).toBe(countBefore);
  });

  it('terminates the server-side session on stop() so the server can reclaim the slot', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('icloud-calendar', 'https://example.com/mcp');
    await client.connect();

    await client.stop();

    // close() alone only tears down our end; without the DELETE that terminateSession() sends,
    // session-capped servers leak a slot on every restart until they refuse all new sessions.
    expect(transportInstances[0].terminateSession).toHaveBeenCalledTimes(1);
    expect(transportInstances[0].close).toHaveBeenCalled();
  });

  it('still shuts down cleanly when the server cannot be reached to terminate', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('icloud-calendar', 'https://example.com/mcp');
    await client.connect();
    transportInstances[0].terminateSession.mockRejectedValueOnce(new Error('ECONNREFUSED'));

    // A dead server must never block or fail shutdown.
    await expect(client.stop()).resolves.toBeUndefined();
    expect(transportInstances[0].close).toHaveBeenCalled();
  });

  it('keeps retrying after the fast attempts are spent, and reports down meanwhile', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('icloud-calendar', 'https://example.com/mcp');
    await client.connect();
    const transport = transportInstances[0];

    vi.useFakeTimers();
    try {
      // Drop the connection more times than MAX_RECONNECT_ATTEMPTS (6). Previously the client
      // latched off permanently at the cap, so a provider that later recovered stayed dead until
      // someone noticed and restarted the whole gateway.
      for (let i = 0; i < 8; i++) transport.onclose?.();

      // Still down — a pending retry timer must not be reported as `connecting`.
      expect(client.getConnectionStatus().status).toBe('down');

      const countBefore = transportInstances.length;
      clientConnectCallCount = 1; // the provider has come back
      await vi.advanceTimersByTimeAsync(31_000); // past the capped backoff step (30s)
      expect(transportInstances.length).toBeGreaterThan(countBefore);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('HttpMcpClient — stale Streamable HTTP session recovery', () => {
  it('reconnects and retries listTools once when the server rejects the cached session', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp');
    await client.connect();

    clientInstances[0].listTools.mockRejectedValueOnce(
      new Error('Bad Request: No valid session ID provided')
    );

    await expect(client.listTools()).resolves.toEqual([]);
    expect(transportInstances).toHaveLength(2);
    expect(transportInstances[0].close).toHaveBeenCalledTimes(1);
    expect(clientInstances[0].listTools).toHaveBeenCalledTimes(1);
    expect(clientInstances[1].listTools).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['session-1', new Error('Session not found: stale-id')],
    [
      'session-1',
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Invalid arguments', {
        status: 400,
      }),
    ],
    [
      'session-1',
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Session not found', { status: 500 }),
    ],
    [
      undefined,
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Session not found', { status: 404 }),
    ],
  ] as const)('does not replay a tool on ambiguous failure (%s, %s)', async (sessionId, error) => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('plain', 'https://mcp.example.com/mcp');
    await client.connect();
    transportInstances[0].sessionId = sessionId;
    clientInstances[0].callTool.mockRejectedValueOnce(error);

    await expect(client.callTool('send_email', {})).rejects.toBe(error);
    expect(clientInstances[0].callTool).toHaveBeenCalledTimes(1);
    expect(transportInstances).toHaveLength(1);
  });

  it('preserves the original session 400 if reconnect fails', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('plain', 'https://mcp.example.com/mcp');
    await client.connect();
    transportInstances[0].sessionId = 'session-1';
    const error = new SdkHttpError(
      SdkErrorCode.ClientHttpNotImplemented,
      'No valid session ID provided',
      { status: 400 }
    );
    clientInstances[0].callTool.mockRejectedValueOnce(error);
    const reconnect = vi.spyOn(client, 'connect').mockRejectedValueOnce(new Error('offline'));
    await expect(client.callTool('send_email', {})).rejects.toBe(error);
    expect(reconnect).toHaveBeenCalledTimes(1);
    expect(clientInstances[0].callTool).toHaveBeenCalledTimes(1);
  });

  it('reconnects and retries callTool once on a transport 404 with a session', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp');
    await client.connect();

    transportInstances[0].sessionId = 'stale-id';
    clientInstances[0].callTool.mockRejectedValueOnce(
      new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, 'Not Found', { status: 404 })
    );

    await expect(client.callTool('health_get_health_status', {})).resolves.toEqual({
      content: [],
    });
    expect(transportInstances).toHaveLength(2);
    expect(transportInstances[0].close).toHaveBeenCalledTimes(1);
    expect(clientInstances[1].callTool).toHaveBeenCalledWith(
      {
        name: 'health_get_health_status',
        arguments: {},
      },
      { timeout: 60_000 }
    );
  });

  it('does not reconnect for non-session tool errors', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp');
    await client.connect();

    clientInstances[0].callTool.mockRejectedValueOnce(new Error('Bad Request: invalid payload'));

    await expect(client.callTool('health_get_health_status', {})).rejects.toThrow(
      'Bad Request: invalid payload'
    );
    expect(transportInstances).toHaveLength(1);
    expect(transportInstances[0].close).not.toHaveBeenCalled();
  });

  it('marks an OAuth provider auth_required when a tool call returns Unauthorized', async () => {
    clientConnectCallCount = 1;
    waitForAuthCodeImpl = () => new Promise(() => {});
    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp', undefined, true);
    await client.connect();
    clientInstances[0].callTool.mockRejectedValueOnce(new Error('Unauthorized'));

    await expect(client.callTool('health_get_health_status', {})).rejects.toThrow('Unauthorized');
    await flushOAuthFlow();
    expect(client.isReady()).toBe(false);
    expect(client.getConnectionStatus()).toEqual({
      status: 'auth_required',
      reason: 'OAuth authorization required',
    });
    expect(authMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        serverUrl: 'https://mcp.amoura.io/mcp',
        forceReauthorization: true,
      })
    );
  });

  it('keeps a working connection up and retries when the issuer rejects a proactive refresh', async () => {
    clientConnectCallCount = 1;
    refreshGrantMock.mockResolvedValue({
      kind: 'rejected',
      code: 'invalid_grant',
      message: 'invalid_grant: refresh token expired',
      issuer: 'https://as.example',
    });
    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp', undefined, true);
    await client.connect();

    await (client as unknown as { proactiveRefresh(): Promise<void> }).proactiveRefresh();

    // No browser flow, no dropped connection: the access token may still be valid.
    expect(client.isReady()).toBe(true);
    expect(authMock).not.toHaveBeenCalled();
    const status = client.getConnectionStatus();
    expect(status.status).toBe('up');
    expect(status.oauth).toMatchObject({
      state: 'grant_rejected',
      consecutiveFailures: 1,
      lastError: expect.stringContaining('invalid_grant'),
    });
    expect(status.oauth?.nextRetryAt).toBeDefined();
    await client.stop();
  });

  it('starts the browser flow from proactive refresh only when there is no grant at all', async () => {
    clientConnectCallCount = 1;
    waitForAuthCodeImpl = () => new Promise(() => {});
    const client = new HttpMcpClient('amoura', 'https://mcp.amoura.io/mcp', undefined, true);
    await client.connect();
    (client as unknown as { ready: boolean }).ready = false;

    await (client as unknown as { proactiveRefresh(): Promise<void> }).proactiveRefresh();
    await flushOAuthFlow();

    expect(client.getConnectionStatus()).toEqual({
      status: 'auth_required',
      reason: 'OAuth authorization required',
    });
    await client.stop();
  });

  it('passes the configured request timeout to listTools and callTool', async () => {
    clientConnectCallCount = 1;
    const client = new HttpMcpClient(
      'amoura',
      'https://mcp.amoura.io/mcp',
      undefined,
      false,
      18432,
      undefined,
      undefined,
      undefined,
      undefined,
      110_000
    );
    await client.connect();

    await client.listTools();
    await client.callTool('health_get_health_status', {});

    expect(clientInstances[0].listTools).toHaveBeenCalledWith(undefined, { timeout: 110_000 });
    expect(clientInstances[0].callTool).toHaveBeenCalledWith(
      { name: 'health_get_health_status', arguments: {} },
      { timeout: 110_000 }
    );
  });
});
