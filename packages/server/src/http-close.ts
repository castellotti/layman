import type { Socket } from 'net';
import type { FastifyInstance } from 'fastify';

/**
 * Closing a Fastify server without waiting on its clients, and without leaving a handler behind.
 * `fastify.close()` alone does neither: a kept-alive connection that was busy when it began holds it
 * until the keep-alive ends (72 s), a body that never ends holds it for good, and requests on the
 * second address of `localhost` (Fastify listens on both 127.0.0.1 and ::1, with a server of its own
 * that `fastify.server` does not reach) are not waited for at all.
 *
 * Call it before any route is added. The function it returns resolves when every request is
 * answered, or cut off after `graceMs`.
 */
export function closeWithin(fastify: FastifyInstance, graceMs: number, onCutOff?: () => void): () => Promise<void> {
  const open = new Set<Socket>();
  let closing = false;
  let idle: (() => void) | null = null;

  fastify.addHook('onRequest', (request, reply, done) => {
    // A WebSocket's response never closes: its owner ends it.
    if (!request.headers.upgrade) {
      const { socket } = request.raw;
      open.add(socket);
      // Also comes when the client went away.
      reply.raw.once('close', () => {
        open.delete(socket);
        if (closing) socket.end();
        if (open.size === 0) idle?.();
      });
    }
    done();
  });

  return async () => {
    closing = true;
    const answered = new Promise<void>((resolve) => {
      if (open.size === 0) resolve();
      else idle = resolve;
    });
    const cutOff = setTimeout(() => {
      fastify.server.closeAllConnections();
      for (const socket of open) socket.destroy();
      onCutOff?.();
    }, graceMs);
    try {
      await Promise.all([fastify.close(), answered]);
    } finally {
      clearTimeout(cutOff);
    }
  };
}
