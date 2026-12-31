import { expect, it } from 'vitest';
import { createHttpServer } from '../src/security/http-server.js';

it('limits requests across routes by socket IP before parsing, independently per listener', async () => {
  const app = createHttpServer(2);
  const other = createHttpServer(2);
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
