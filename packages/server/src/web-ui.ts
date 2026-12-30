import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import staticPlugin from '@fastify/static';
import type { FastifyInstance } from 'fastify';

const here = dirname(fileURLToPath(import.meta.url));

/** Serve the built web app, when there is one, on every path that is the app's to route. */
export async function registerWebUi(fastify: FastifyInstance): Promise<void> {
  const root = [join(here, '..', '..', '..', 'web-dist'), join(here, '..', 'web-dist')].find((p) => existsSync(p));
  if (!root) return;
  await fastify.register(staticPlugin, { root, prefix: '/', decorateReply: true });

  // SPA fallback: deep links like /s/<id>/t/<id> are client-side routes, so
  // any unmatched GET that isn't an API/hook/ws path serves index.html and
  // lets the app resolve it. Without this, reloading a deep link 404s.
  fastify.setNotFoundHandler((request, reply) => {
    const path = request.url.split('?')[0];
    const isAppRoute =
      request.method === 'GET' &&
      !path.startsWith('/api/') &&
      !path.startsWith('/hooks/') &&
      !path.startsWith('/styx/') &&
      path !== '/ws';

    if (isAppRoute) return reply.sendFile('index.html');
    return reply.status(404).send({ error: 'Not found' });
  });
}
