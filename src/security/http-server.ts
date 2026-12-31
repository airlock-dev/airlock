import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';

export function createHttpServer({
  max = 1200,
  trustedProxies = [],
}: { max?: number; trustedProxies?: string[] } = {}) {
  const app = Fastify({
    logger: false,
    trustProxy: trustedProxies.length ? trustedProxies : false,
  });
  // Routes can be declared synchronously before the plugin's onRoute hook exists.
  // Attach one shared limiter before parsing bodies, including on unknown routes.
  app.register(rateLimit, { global: false, max, timeWindow: '1 minute' });
  app.after((err) => {
    if (err) throw err;
    app.addHook('onRequest', app.rateLimit());
  });
  return app;
}
