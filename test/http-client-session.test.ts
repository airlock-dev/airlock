import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpMcpClient } from '../src/pool/http-client.js';

// Exercise the real SDK's distinction between a JSON-RPC error and an HTTP failure.
function sessionProvider(expired: boolean) {
  let sessions = 0;
  let executions = 0;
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
    if (expired && session === 'session-1') return new Response('Not Found', { status: 404 });
    executions++;
    return Response.json({
      jsonrpc: '2.0',
      id,
      ...(expired
        ? { result: { content: [] } }
        : { error: { code: -32000, message: 'Session not found' } }),
    });
  });
  return { attempts, executions: () => executions };
}

describe('HTTP tool session recovery', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([false, true])(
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
        expect(provider.executions()).toBe(1);
      } finally {
        await client.stop();
      }
    }
  );
});
