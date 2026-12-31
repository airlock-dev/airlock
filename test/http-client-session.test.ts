import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HttpMcpClient } from '../src/pool/http-client.js';

// Exercise the real SDK's distinction between a JSON-RPC error and an HTTP failure.
function sessionProvider(expired: false | 404 | 400) {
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

  it.each([
    [400, 'success'],
    [404, 'late 404'],
    [404, 'stream'],
  ] as const)('lets a slower sibling finish after HTTP %i (%s)', async (status, sibling) => {
    let sessions = 0;
    const executed: string[] = [];
    const slowStarted = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') return res.writeHead(405).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      const reply = (result: unknown) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
      };
      if (method === 'initialize') {
        res.setHeader('Mcp-Session-Id', 'session-' + ++sessions);
        return reply({
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'test', version: '1' },
        });
      }
      if (method === 'notifications/initialized') return res.writeHead(202).end();
      if (method !== 'tools/call') return res.writeHead(404).end();
      if (req.headers['mcp-session-id'] === 'session-1') {
        if (params.name === 'slow') {
          if (sibling === 'stream') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            res.write(': connected\n\n');
          }
          slowStarted.resolve();
          await release.promise;
          if (sibling === 'stream') {
            executed.push(params.name);
            const data = JSON.stringify({ jsonrpc: '2.0', id, result: { content: [] } });
            return res.end('event: message\ndata: ' + data + '\n\n');
          }
        }
        if (params.name !== 'slow' || sibling === 'late 404')
          return res.writeHead(status).end('No valid session ID provided');
      }
      executed.push(params.name);
      reply({ content: [] });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    const client = new HttpMcpClient('test', `http://127.0.0.1:${port}/mcp`);
    try {
      await client.connect();
      const slow = Promise.allSettled([client.callTool('slow', {})]);
      await slowStarted.promise;
      const fast = client.callTool('fast', {});
      if (status === 404) await fast;
      else await expect(fast).rejects.toThrow('No valid session ID provided');
      release.resolve();
      expect((await slow)[0]).toMatchObject({ status: 'fulfilled' });
      expect(sessions).toBe(2);
      expect(executed).toEqual(status === 404 ? ['fast', 'slow'] : ['slow']);
    } finally {
      release.resolve();
      await client.stop();
      server.close();
      server.closeAllConnections();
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
