import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpMcpClient } from '../src/pool/http-client.js';

// Exercise the real SDK's distinction between a JSON-RPC error and an HTTP failure.
function sessionProvider(expired: false | 404 | 400, delaySecond?: Promise<void>) {
  let sessions = 0;
  const executed: string[] = [];
  const attempts: (string | null)[] = [];
  vi.stubGlobal('fetch', async (_url: string | URL, init: RequestInit) => {
    if (init.method !== 'POST') return new Response(null, { status: 405 });
    const { id, method, params } = JSON.parse(String(init.body));
    if (method === 'server/discover') return new Response(null, { status: 404 });
    if (method === 'initialize') {
      return Response.json(
        {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'test', version: '1' },
          },
        },
        { headers: { 'Mcp-Session-Id': 'session-' + ++sessions } }
      );
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method !== 'tools/call') throw new Error('Unexpected method: ' + method);

    const session = new Headers(init.headers).get('mcp-session-id');
    attempts.push(session);
    if (session === 'session-1' && params.name === 'send_message') await delaySecond;
    if (expired === 400 && session === 'session-1')
      return new Response('No valid session ID provided', { status: 400 });
    if (expired && session === 'session-1') return new Response('Not Found', { status: 404 });
    executed.push(params.name);
    return Response.json({
      jsonrpc: '2.0',
      id,
      ...(expired
        ? { result: { content: [] } }
        : { error: { code: -32000, message: 'Session not found' } }),
    });
  });
  return { attempts, executed, sessions: () => sessions };
}

describe('HTTP tool session recovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shares a single reconnect across concurrent 404s and executes each write once', async () => {
    const provider = sessionProvider(404);
    const client = new HttpMcpClient('test', 'https://example.invalid/mcp');
    try {
      await client.connect();
      await Promise.all([client.callTool('send_email', {}), client.callTool('send_message', {})]);
      expect(provider.sessions()).toBe(2);
      expect(provider.attempts).toEqual(['session-1', 'session-1', 'session-2', 'session-2']);
      expect(provider.executed.sort()).toEqual(['send_email', 'send_message']);
    } finally {
      await client.stop();
    }
  });

  it('reuses the replacement when a second 404 arrives after recovery', async () => {
    let release!: () => void;
    const provider = sessionProvider(
      404,
      new Promise<void>((resolve) => {
        release = resolve;
      })
    );
    const client = new HttpMcpClient('test', 'https://example.invalid/mcp');
    try {
      await client.connect();
      const late = client.callTool('send_message', {});
      await client.callTool('send_email', {});
      release();
      await late;
      expect(provider.sessions()).toBe(2);
      expect(provider.executed).toEqual(['send_email', 'send_message']);
    } finally {
      release();
      await client.stop();
    }
  });

  it('replaces a stale session after HTTP 400 without retrying the original write', async () => {
    const provider = sessionProvider(400);
    const client = new HttpMcpClient('test', 'https://example.invalid/mcp');
    try {
      await client.connect();
      await expect(client.callTool('send_email', {})).rejects.toThrow(
        'No valid session ID provided'
      );
      expect(provider.attempts).toEqual(['session-1']);
      await expect(client.callTool('get_status', {})).resolves.toMatchObject({ content: [] });
      expect(provider.attempts).toEqual(['session-1', 'session-2']);
    } finally {
      await client.stop();
    }
  });

  it.each([false, 404] as const)(
    'executes a write once (expired transport session: %s)',
    async (expired) => {
      const provider = sessionProvider(expired);
      const client = new HttpMcpClient('test', 'https://example.invalid/mcp');
      try {
        await client.connect();
        const call = client.callTool('send_email', {});
        if (expired) {
          await expect(call).resolves.toMatchObject({ content: [] });
          expect(provider.attempts).toEqual(['session-1', 'session-2']);
        } else {
          await expect(call).rejects.toThrow('Session not found');
          expect(provider.attempts).toEqual(['session-1']);
        }
        expect(provider.executed).toEqual(['send_email']);
      } finally {
        await client.stop();
      }
    }
  );
});
