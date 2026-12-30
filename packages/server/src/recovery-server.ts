import Fastify from 'fastify';
import type { LaymanConfig } from './config/schema.js';
import { laymanDbPath } from './config/paths.js';
import { copyClosed } from './db/rebuild.js';
import { closeWithin } from './http-close.js';
import { registerDbBackupRoutes, registerDbRebuildRoutes, registerDbRecoveryRoutes, type RecoveryControl } from './db/recovery-routes.js';
import { registerWebUi } from './web-ui.js';

/** Nothing asked of this server takes long, and the server that replaces it is waited for. */
const STOP_GRACE_MS = 1_000;

/** Posts that are never a recorded event: a model's partial output, and the status line. */
const NOT_EVENTS = new Set(['StreamDelta', 'StatusLine']);

/**
 * The server for a database that cannot be opened: the web app, which shows only the recovery screen,
 * and an answer for every hook. It never opens the database.
 *
 * `{}` is "no opinion" to every harness (Claude Code, Codex, Cline, pi, OpenCode, Open WebUI), so an
 * agent asks its own user as if Layman were not there. Nothing it sends is kept: `missedHooks`
 * counts them for the screen.
 *
 * No CORS here: no other page has business with it.
 */
export async function startRecoveryServer(
  getConfig: () => LaymanConfig,
  control: RecoveryControl,
  { port: firstPort, version }: { port: number; version: string },
): Promise<{ stop(): Promise<void>; getPort(): number }> {
  const fastify = Fastify({ logger: { level: 'warn' } });
  const close = closeWithin(fastify, STOP_GRACE_MS);

  // No body is read, so none may be refused: a tool's output can be of any size, and need not parse.
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser('*', (_request, payload, done) => {
    payload.resume();
    payload.on('end', () => done(null, undefined));
    payload.on('error', done);
  });

  fastify.post<{ Params: { '*': string } }>('/hooks/*', async (request) => {
    if (!NOT_EVENTS.has(request.params['*'])) control.missedHooks++;
    return {};
  });

  // Healthy: containers that wait for Layman (docker-compose.silica.yml) must still start.
  fastify.get('/api/health', async () => ({ status: 'recovery', version }));
  registerDbRecoveryRoutes(fastify, control, { getConfig });
  registerDbBackupRoutes(fastify, control, { getConfig });
  registerDbRebuildRoutes(fastify, control, { getConfig, damaged: () => control.damaged, copy: (dest) => copyClosed(laymanDbPath(), dest) });
  fastify.post('/api/shutdown', async (_request, reply) => {
    reply.send({ ok: true });
    setImmediate(() => process.exit(0));
  });
  fastify.all('/api/*', async (_request, reply) =>
    reply.status(503).send({ error: 'Layman\'s database cannot be opened. Open Layman in a browser to recover it.' }));

  await registerWebUi(fastify);

  const { host } = getConfig();
  for (let port = firstPort; ; port++) {
    try {
      await fastify.listen({ port, host });
      return { stop: close, getPort: () => port };
    } catch (err) {
      if ((err as { code?: string }).code !== 'EADDRINUSE' || port >= firstPort + 9) throw err;
    }
  }
}
