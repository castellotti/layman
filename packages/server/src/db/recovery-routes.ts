import { statSync } from 'fs';
import { join } from 'path';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { laymanDbPath } from '../config/paths.js';
import type { LaymanConfig } from '../config/schema.js';
import { tildeHostPath } from '../netobs/discovery.js';
import { backupsDirOf, lastSwap, undoable, type LastSwap, type RecordedCounts, type SwapOp } from './swap.js';

/** `retry`: open the database again as it is, for a user who mended the file themselves. */
export type RecoveryAction = SwapOp | 'retry';

/** What the routes ask of the supervisor, which restarts the server around a swap. */
export interface RecoveryControl {
  mode: 'running' | 'recovery';
  /** Changes at each start of a server: a page that asked for a restart waits for another. */
  instance: number;
  /** Why the database could not be opened, in recovery mode. */
  error: string | null;
  /** Why the last action did not happen, or null. */
  actionError: string | null;
  /** Hooks answered but not recorded, in recovery mode. */
  missedHooks: number;
  busy(): boolean;
  /** Runs after the reply has left; the outcome shows in the next server's status. */
  request(action: RecoveryAction): void;
}

/** Mirrored in packages/web/src/lib/db-recovery.ts. Paths are the host's. */
export interface DbRecoveryStatus {
  mode: 'running' | 'recovery';
  instance: number;
  busy: boolean;
  error: string | null;
  actionError: string | null;
  missedHooks: number;
  /** The database file and its size, or null when it is not there. */
  file: string;
  bytes: number | null;
  syncRole: LaymanConfig['sync']['role'];
  /** The database an Undo would put back. */
  undo: { file: string; bytes: number | null; at: number } | null;
  /** The last change made: what was moved away, and when. */
  last: { op: SwapOp; at: number; file: string; counts: RecordedCounts | null } | null;
}

const sizeOf = (path: string): number | null => {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
};

function status(control: RecoveryControl, config: LaymanConfig): DbRecoveryStatus {
  const dbPath = laymanDbPath();
  const kept = (s: LastSwap) => join(backupsDirOf(dbPath), s.file);
  const undo = undoable(dbPath);
  const last = lastSwap(dbPath);
  return {
    mode: control.mode,
    instance: control.instance,
    busy: control.busy(),
    error: control.error,
    actionError: control.actionError,
    missedHooks: control.missedHooks,
    file: tildeHostPath(dbPath),
    bytes: sizeOf(dbPath),
    syncRole: config.sync.role,
    undo: undo && { file: tildeHostPath(kept(undo)), bytes: sizeOf(kept(undo)), at: undo.at },
    last: last && { op: last.op, at: last.at, file: tildeHostPath(kept(last)), counts: last.counts },
  };
}

/**
 * A browser names the page a POST comes from, and any site can post to localhost. Changing the
 * database is only for Layman's own page (or a program, which sends no Origin).
 */
export function fromOwnPage(request: Pick<FastifyRequest, 'headers'>, publicUrl?: string): boolean {
  const { origin, host } = request.headers;
  if (origin === undefined) return true;
  try {
    const { host: from, origin: full } = new URL(origin);
    return from === host || (!!publicUrl && full === new URL(publicUrl).origin);
  } catch {
    return false;
  }
}

export function registerDbRecoveryRoutes(
  fastify: FastifyInstance,
  control: RecoveryControl,
  { getConfig }: { getConfig: () => LaymanConfig },
): void {
  fastify.get('/api/db/recovery', async () => status(control, getConfig()));

  fastify.post<{ Params: { action: string } }>('/api/db/recovery/:action', async (request, reply) => {
    const { action } = request.params;
    if (action !== 'start-empty' && action !== 'undo' && action !== 'retry') return reply.status(404).send({ error: 'Not found' });
    if (!fromOwnPage(request, getConfig().publicUrl)) return reply.status(403).send({ error: 'This can only be done from Layman\'s own page.' });
    if (control.busy()) return reply.status(409).send({ error: 'The database is already being changed.' });
    // A database that opens still holds readable history, which starting empty would hide.
    if (action !== 'undo' && control.mode !== 'recovery') return reply.status(409).send({ error: 'The database is open: there is nothing to recover.' });
    if (action === 'undo' && !undoable(laymanDbPath())) return reply.status(409).send({ error: 'There is nothing to undo.' });
    control.request(action);
    return reply.status(202).send({ instance: control.instance });
  });
}
