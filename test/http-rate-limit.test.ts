import { expect, it } from 'vitest';
import { createHttpServer } from '../src/security/http-server.js';

it('limits requests across routes by socket IP before parsing, independently per listener', async () => {
  const app = createHttpServer({ max: 2 });
  const other = createHttpServer({ max: 2 });
  app.get('/a', () => 'ok');
  app.post('/b', () => 'ok');
  other.get('/a', () => 'ok');
  try {
    expect((await app.inject('/a')).statusCode).toBe(200);
    expect((await app.inject('/missing')).statusCode).toBe(404);
    const blocked = await app.inject({
      method: 'POST',
      url: '/b',
      payload: '{',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.1' },
    });
    expect(blocked.statusCode).toBe(429);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect((await app.inject({ url: '/a', remoteAddress: '192.0.2.2' })).statusCode).toBe(200);
    expect((await other.inject('/a')).statusCode).toBe(200);
  } finally {
    await Promise.all([app.close(), other.close()]);
  }
});

it('isolates clients behind an explicitly trusted proxy and ignores forged earlier hops', async () => {
  const app = createHttpServer({ max: 1, trustedProxies: ['192.0.2.10'] });
  app.get('/', (req, reply) =>
    req.headers.authorization === 'Bearer example' ? 'ok' : reply.code(401).send()
  );
  const request = (ip: string, authenticated = false) =>
    app.inject({
      url: '/',
      remoteAddress: '192.0.2.10',
      headers: {
        'x-forwarded-for': ip,
        ...(authenticated ? { authorization: 'Bearer example' } : {}),
      },
    });
  try {
    expect((await request('192.0.2.11')).statusCode).toBe(401);
    expect((await request('192.0.2.12, 192.0.2.11')).statusCode).toBe(429);
    expect((await request('192.0.2.12', true)).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});
